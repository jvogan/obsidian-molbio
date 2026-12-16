/** Small boundary shared by UI, operation and bridge writes. */
import { createHash } from "crypto";
import { promises as fs } from "fs";
import { homedir } from "os";
import { join, resolve } from "path";
import { vaultPathLockIdentity } from "./vault-write-lock";
import { parseSourceFrontmatter } from "./util/source-frontmatter";
import { isCanonicalInventoryStockPath } from "./inventory-canonical-scope";
import { vaultExportRoots } from "./vault-scope";
import { normalizeInventoryIdentity } from "./notebook-inventory";

export const TEAM_INVENTORY_MARKER = "_molbio/team-inventory.json";
export const TEAM_INVENTORY_REBIND_CONFIRM = "Only do this if this is the same vault, moved here.";
export const teamInventoryRestorableArtifact = (path: string): boolean => /^(?:Inventory\/Transactions|_molbio\/inventory-operations)\//.test(path);
export type TeamInventoryAccessMode = "single" | "authority" | "follower" | "unavailable";
const WRITE_REFUSED = "Stock in a team vault changes only through Team inventory. Open Team inventory to send a request or check this computer's team connection.";
export class TeamInventoryAccessError extends Error {
  notice?: unknown;
  readonly code = "TEAM_INVENTORY_AUTHORITY_REQUIRED";
  constructor(message = WRITE_REFUSED) { super(message); }
}
/** A refused direct stock change; it ends with the device's problem sentence when it has one. */
export function teamInventoryWriteRefusal(problem?: string): TeamInventoryAccessError {
  return new TeamInventoryAccessError(problem ? `${WRITE_REFUSED} ${problem}` : WRITE_REFUSED);
}
type ProjectionSnapshot={ledgerRevision:string;heads:Array<{path:string;source:string;revision:string}>;artifactHeads:Array<{path:string;revision:string;stockList?:string}>};
type ForkResolution={path:string;operationIds:string[];reason:string;reviewedAt:string;requestId:string};
type Access = { mode(): TeamInventoryAccessMode; assertWrite(): void; protectedPaths?(): ReadonlySet<string>; acceptedSnapshot?():Promise<ProjectionSnapshot>;forkResolutions?():Promise<ForkResolution[]>;
  /** True when the vault's marker names a team that was turned off and this device holds nothing for it: the marker file then does not pin the vault. */
  staleMarker?(): boolean;
  /** True on a running team hub once protectedPaths holds every path the team record accepted. */
  recordKnown?(): boolean;
  /** Why this device cannot change stock now, as one sentence; a refused direct write ends with it. */
  problem?(): string | undefined };
const access = new WeakMap<object, Access>();
const pinned = new WeakSet<object>();
const deviceChecks = new WeakMap<object, Promise<boolean>>();
const trackedStockFiles = new WeakMap<object, WeakSet<object>>();
const knownStockPaths = new WeakMap<object, Set<string>>();
const portable = (path: string) => {
  const parts:string[]=[];
  for(const part of path.replace(/\\/g,"/").normalize("NFC").toLocaleLowerCase("en-US").split("/")) {
    if(!part || part===".")continue;if(part==="..")parts.pop();else parts.push(part);
  }
  return parts.join("/");
};
export function teamInventoryKnownPath(vault: object, path: string): string {
  const key = vaultPathLockIdentity(vault);
  if ((key as {getAbstractFileByPath?:(path:string)=>unknown}).getAbstractFileByPath?.(path)) return path;
  const matches = [...access.get(key)?.protectedPaths?.() ?? []].filter(known => portable(known) === portable(path));
  return matches.length === 1 ? matches[0] : path;
}
export function registerTeamInventoryAccess(vault: object, policy: Access): () => void {
  const key = vaultPathLockIdentity(vault);
  if (access.has(key)) throw new Error("Team inventory access is already registered for this vault.");
  access.set(key, policy);
  refreshTeamInventoryKnownStockPaths(key);
  const target = key as { on?:(event:string,callback:(file:{path:string},oldPath?:string)=>void)=>unknown; offref?:(ref:unknown)=>void };
  const refs = ["create", "rename"].map(event => target.on?.(event, (file, oldPath) => {
    if ("extension" in file && knownStockPaths.get(key)?.has(portable(oldPath ?? file.path))) trackedStockFiles.get(key)?.add(file);
  }));
  return () => { for (const ref of refs) if (ref !== undefined) target.offref?.(ref); if (access.get(key) === policy) { access.delete(key); knownStockPaths.delete(key); } };
}
export function refreshTeamInventoryKnownStockPaths(vault: object): void {
  const key = vaultPathLockIdentity(vault), paths = new Set<string>();
  const files = trackedStockFiles.get(key) ?? new WeakSet<object>(); trackedStockFiles.set(key, files);
  for (const path of access.get(key)?.protectedPaths?.() ?? []) {
    const file = (key as {getAbstractFileByPath?:(path:string)=>object|null}).getAbstractFileByPath?.(path); if (file) files.add(file);
    const parts = portable(path).split("/"); while (parts.length) { paths.add(parts.join("/")); parts.pop(); }
  }
  knownStockPaths.set(key, paths);
}
/** Path/file continuity protects an accepted original, never a copy merely
 * because it repeats that original's ID, barcode, well or operation witness. */
export function isTeamInventoryKnownStockPath(vault: object, path: string): boolean {
  const key = vaultPathLockIdentity(vault);
  const files = trackedStockFiles.get(key) ?? new WeakSet<object>(); trackedStockFiles.set(key, files);
  const target = key as {getAbstractFileByPath?:(path:string)=>object|null};
  const file = target.getAbstractFileByPath?.(path);
  if (knownStockPaths.get(key)?.has(portable(path))) { if (file && "extension" in file) files.add(file); return true; }
  if (file && files.has(file)) return true;
  if (file && "extension" in file || !file && /\.md$/i.test(path)) return false;
  const descendants = (key as {getMarkdownFiles?:()=>Array<{path:string}>}).getMarkdownFiles?.() ?? [];
  return descendants.some(file => portable(file.path).startsWith(portable(path) + "/") && files.has(file));
}
/** The request form offers a stock once. Of notes with one item ID it keeps the one the team record knows,
 * else the shorter path, else the first in sort order. On a member (`strict`), where "known" is the note the hub's ownership
 * file names, a stock with several notes and none of them known is not offered, as Inventory does not list it. */
export function teamInventoryFormStocks<T extends { path: string; id: string }>(stocks: T[], known: (path: string, id: string) => boolean, strict = false): T[] {
  const best = new Map<string, T>(), many = new Set<string>(), id = (stock: T) => normalizeInventoryIdentity(stock.id) || stock.path;
  for (const stock of stocks) {
    const held = best.get(id(stock)), a = held && known(stock.path, stock.id), b = held && known(held.path, held.id);
    if (held) many.add(id(stock));
    if (!held || (a !== b ? a : stock.path.length !== held.path.length ? stock.path.length < held.path.length : stock.path < held.path)) best.set(id(stock), stock);
  }
  return stocks.filter(stock => best.get(id(stock)) === stock && !(strict && many.has(id(stock)) && !known(stock.path, stock.id)));
}
export function teamInventoryAccessMode(vault: object): TeamInventoryAccessMode {
  const key = vaultPathLockIdentity(vault), policy = access.get(key);
  const marker = (key as { getAbstractFileByPath?: (path: string) => unknown }).getAbstractFileByPath?.(TEAM_INVENTORY_MARKER);
  if (marker && !policy?.staleMarker?.()) pinned.add(key);
  if (policy) {const mode=policy.mode();return mode==="single" && pinned.has(key)?"unavailable":mode;}
  return pinned.has(key)?"unavailable":"single";
}
export function pinTeamInventoryVault(vault: object): void { pinned.add(vaultPathLockIdentity(vault)); }
/** Only turning team inventory off on the team hub, or leaving it on a member, removes the pin. */
export function unpinTeamInventoryVault(vault: object): void { pinned.delete(vaultPathLockIdentity(vault)); }
/** The one desktop-root getter in this module. */
function desktopVaultRoot(app: { vault: { adapter?: unknown } }): string | undefined {
  return (app.vault.adapter as { getBasePath?: () => string } | undefined)?.getBasePath?.();
}
export function teamInventoryDevicePinKey(app: { vault: { getName?: () => string; adapter?: unknown } }): string {
  const path = desktopVaultRoot(app) ?? app.vault.getName?.() ?? "vault";
  return `molbio-team-inventory:${encodeURIComponent(path)}`;
}
/** Machine-local state root; the runtime names each vault's device folder by the SHA-256 of its real path. */
export async function teamInventoryStateRoot(): Promise<string> {
  return join(homedir(), ".local", "state", "obsidian-molbio", "team-inventory");
}
export async function teamInventoryDeviceDirectory(stateRoot: string, realVaultDirectory: string): Promise<string> {
  return resolve(stateRoot, createHash("sha256").update(realVaultDirectory).digest("hex"));
}
type TeamInventoryStartOptions = {
  open: () => Promise<unknown>;
  paused: (error: unknown) => void;
  notice: (message: string) => void;
  stateRoot?: string;
  vaultDirectory?: string;
};
/** A vault is team-touched when the shared marker or the device pin is present, or when this device already holds
 * a device.json for the vault path. Anything else is a personal vault: one lstat, no folder, no runtime, no pin. */
export async function isTeamInventoryTouched(
  app: { vault: object & { adapter?: unknown } }, options: { stateRoot?: string; vaultDirectory?: string } = {},
): Promise<boolean> {
  if (teamInventoryAccessMode(app.vault) !== "single") return true;
  const raw = options.vaultDirectory ?? desktopVaultRoot(app);
  if (!raw) return false;
  try {
    const directory = await teamInventoryDeviceDirectory(options.stateRoot ?? await teamInventoryStateRoot(), await fs.realpath(raw));
    await fs.lstat(join(directory, "device.json"));
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      console.warn("[molbio] Team inventory device check failed; treating this vault as personal", error);
    }
    return false;
  }
}
/** Plugin start: open the runtime only for a team-touched vault; a failed open pins the vault and tells the user once. */
export async function startTeamInventory(
  app: { vault: object & { adapter?: unknown } }, options: TeamInventoryStartOptions,
): Promise<"single" | "team" | "paused"> {
  // A private policy can be the only evidence of a team. Hold writes until the
  // probe settles, then pin before the runtime's first asynchronous read.
  const key = vaultPathLockIdentity(app.vault);
  const checking = isTeamInventoryTouched(app, options);
  deviceChecks.set(key, checking);
  try {
    if (!await checking) return "single";
    pinTeamInventoryVault(key);
  } finally {
    if (deviceChecks.get(key) === checking) deviceChecks.delete(key);
  }
  // Mobile has no desktop filesystem. Leave the vault pinned without a notice at every start.
  if (!options.vaultDirectory && !desktopVaultRoot(app)) {
    return "paused";
  }
  try {
    const runtime = await options.open() as { takeNotices?(): string[] } | undefined;
    for (const message of runtime?.takeNotices?.() ?? []) options.notice(message);
    return "team";
  } catch (error) {
    pinTeamInventoryVault(app.vault);
    console.error("[molbio] Team inventory is paused pending device review", error);
    options.paused(error);
    return "paused";
  }
}
type InventoryTimer = number | ReturnType<typeof setTimeout>;
interface TeamInventoryHost {
  document?: Pick<Document, "createDocumentFragment">;
  localStorage?: Storage;
  molbioTeamInventoryClosing?: WeakMap<object, Promise<void>>;
  setTimeout(callback: () => void, delay: number): InventoryTimer;
  clearTimeout(timer: InventoryTimer | undefined): void;
  setInterval(callback: () => void, delay: number): InventoryTimer;
  clearInterval(timer: InventoryTimer): void;
}

/** Use the plugin window in Obsidian. A headless caller can expose a separate DOM
 * document whose timers and storage are unrelated to the running inventory host. */
export function teamInventoryHost(): TeamInventoryHost {
  return typeof window !== "undefined" && typeof self !== "undefined" && window === self ? window : globalThis;
}

/** Shared by every plugin bundle loaded in this window, unlike module state, which a reload starts afresh. */
function closingRegistry(): WeakMap<object, Promise<void>> {
  const host = teamInventoryHost();
  host.molbioTeamInventoryClosing ??= new WeakMap();
  return host.molbioTeamInventoryClosing;
}
/** Obsidian does not await onunload, so a plugin reload can reach onload before the old instance released the
 * authority lease. onunload marks the close at its start; the next runtime open waits for it. */
export function markTeamInventoryClosing(vault: object): () => void {
  let done!: () => void;
  const closing = new Promise<void>(resolve => { done = resolve; });
  closingRegistry().set(vault, closing);
  return () => {
    done();
    if (closingRegistry().get(vault) === closing) closingRegistry().delete(vault);
  };
}
export function teamInventoryClosed(vault: object, timeoutMs = 10_000): Promise<void> {
  const closing = closingRegistry().get(vault);
  if (!closing) return Promise.resolve();
  const timers = teamInventoryHost();
  let timer: InventoryTimer | undefined;
  const timeout = new Promise<void>(resolve => { timer = timers.setTimeout(resolve, timeoutMs); });
  return Promise.race([closing, timeout]).finally(() => timers.clearTimeout(timer));
}
export function assertTeamInventoryWriteAllowed(vault: object): void {
  const key = vaultPathLockIdentity(vault), policy = access.get(key);
  if (teamInventoryAccessMode(key) === "unavailable") throw teamInventoryWriteRefusal(policy?.problem?.());
  if (policy) policy.assertWrite();
  else if (teamInventoryAccessMode(key) !== "single") throw new TeamInventoryAccessError();
}
export async function teamInventoryAcceptedProjection(vault:object):Promise<ProjectionSnapshot|null> {
  if(teamInventoryAccessMode(vault)==="single")return null;
  const policy=access.get(vaultPathLockIdentity(vault));
  if(policy?.mode()!=="authority" || !policy.acceptedSnapshot)throw new TeamInventoryAccessError("Only a running team hub can publish team inventory. A member computer's files are synced copies that may be out of date.");
  return policy.acceptedSnapshot();
}
export async function teamInventoryForkResolutions(vault:object):Promise<ForkResolution[]> {
  const policy=access.get(vaultPathLockIdentity(vault));return policy?.mode()==="authority"?await policy.forkResolutions?.()??[]:[];
}
function stockSource(source: string | undefined): boolean {
  if (source === undefined) return false;
  const parsed = parseSourceFrontmatter(source), kind = parsed.frontmatter?.["molbio-kind"];
  if ([kind].flat().some(value => typeof value === "string" && ["inventory", "inventory-transaction", "inventory-operation"].includes(value.trim().toLowerCase()))) return true;
  // Damage to a declaration must not make a plainly stock-bearing note writable.
  return !parsed.frontmatter && /^\s*---(?:\r?\n|$)/.test(source) && /(?:^|\n)\s*(?:molbio-kind|inventoryId|barcode)\s*:/i.test(source.slice(0, 65_536));
}
function stockLinks(source: string | undefined): string {
  if (!source) return "";
  const fm = parseSourceFrontmatter(source).frontmatter;
  const values = [fm?.["inventory-stocks"], fm?.inventoryStocks, fm?.inventory_stocks, fm?.["inventory-stock-notes"]];
  return values.every(value => value == null) ? "" : JSON.stringify(values);
}
export function isTeamInventoryProtectedWrite(vault: object, path: string, before?: string, after?: string): boolean {
  if (teamInventoryAccessMode(vault) === "single") return false;
  const key = portable(path);
  if (isTeamInventoryKnownStockPath(vault, path)) return true;
  if (key === TEAM_INVENTORY_MARKER || key === "inventory" || key.startsWith("inventory/") || key.startsWith("_molbio/inventory-operations/")
    || key.startsWith("inventory/transactions/") || key.startsWith("inventory/operations/")) return true;
  const policy = access.get(vaultPathLockIdentity(vault));
  if (!isCanonicalInventoryStockPath(path, vaultExportRoots({ vault: vaultPathLockIdentity(vault) }, [{path}]))) {
    // A filesystem move can replace its TFile object. Until a missing tracked
    // source is reviewed, do not let an excluded namespace release that stock.
    const target = vaultPathLockIdentity(vault) as {getAbstractFileByPath?:(path:string)=>unknown};
    return [...policy?.protectedPaths?.() ?? []].some(value => !target.getAbstractFileByPath?.(value));
  }
  return stockSource(before) || stockSource(after) || stockLinks(before) !== stockLinks(after);
}

// Vault and adapter methods share part of their signature. Options and return
// values are forwarded unchanged, even when a host adds optional arguments.
type GuardFile = { path: string; children?: unknown };
type GuardBytes = Parameters<TextDecoder["decode"]>[0];
type GuardMethod<Args extends unknown[]> = (...args: Args) => unknown;
type SharedWrites<Source> = {
  process: [source: Source, transform: (before: string) => string, ...rest: unknown[]];
  append: [source: Source, data: string | GuardBytes, ...rest: unknown[]];
  appendBinary: [source: Source, data: string | GuardBytes, ...rest: unknown[]];
  copy: [source: Source, nextPath: string, ...rest: unknown[]];
  rename: [source: Source, nextPath: string, ...rest: unknown[]];
};
type VaultWrites = SharedWrites<GuardFile> & {
  create: [path: string, source: string, ...rest: unknown[]];
  createBinary: [path: string, data: GuardBytes, ...rest: unknown[]];
  delete: [file: GuardFile, ...rest: unknown[]];
  trash: [file: GuardFile, ...rest: unknown[]];
} & Record<"modify" | "modifyBinary" | "modifyBinaryIfRevision", [file: GuardFile, source: string | GuardBytes, ...rest: unknown[]]>;
type AdapterDeletes = Record<"remove" | "rmdir" | "trashLocal" | "trashSystem", [path: string, ...rest: unknown[]]>;
type AdapterWrites = SharedWrites<string> & AdapterDeletes & {
  write: [path: string, source: string, ...rest: unknown[]];
  writeBinary: [path: string, data: GuardBytes, ...rest: unknown[]];
};
type GuardVault = Record<string, unknown> & {
  getMarkdownFiles?(): GuardFile[];
  read?: (file: GuardFile) => Promise<string>;
  cachedRead?: (file: GuardFile) => Promise<string>;
  adapter?: Record<string, unknown> & {
    stat?(path: string): Promise<{type: string} | null>;
    list(path: string): Promise<{files: string[]; folders: string[]}>;
    read(path: string): Promise<string>;
    getFullPath?(path: string): string;
  };
};

/** Guard actual Vault entry points as well as dedicated inventory helpers.
 * Outside filesystem/sync writes are detected by the coordinator's accepted
 * heads. This does not claim to restrict an OS owner or arbitrary executable. */
export function installTeamInventoryVaultWriteGuard(vault: object, notice?: (message: string) => unknown, removeEmptyFolder?: (fullPath: string) => Promise<unknown>): () => void {
  const target = vaultPathLockIdentity(vault) as GuardVault;
  const restores: Array<() => void> = [];
  const check = (path: string, before?: string, after?: string) => {
    if (isTeamInventoryProtectedWrite(target, path, before, after)) assertTeamInventoryWriteAllowed(target);
  };
  // On the team hub, a stock note the team record does not know (a sync service's copy) may be deleted.
  // A hub that has not read the team record knows no unknown note, so it refuses every such delete.
  const copy = (path: string) => teamInventoryAccessMode(target) === "authority" && !!access.get(target)?.recordKnown?.() && /\.md$/i.test(path)
    && !/^(?:_molbio|inventory\/(?:transactions|operations|\.recovery))\//.test(portable(path))
    && isCanonicalInventoryStockPath(path, vaultExportRoots({ vault: target }, [{ path }])) && !isTeamInventoryKnownStockPath(target, path);
  const folderSource = async (path: string): Promise<string | undefined> => {
    if (teamInventoryAccessMode(target) !== "follower") return;
    for (const file of target.getMarkdownFiles?.() ?? []) {
      if (!portable(file.path).startsWith(portable(path) + "/")) continue;
      const source = await read(file, target.cachedRead ?? target.read);
      if (stockSource(source)) return source;
    }
  };
  const read = async (file: GuardFile, reader = target.read ?? target.cachedRead): Promise<string | undefined> => {
    if (!file || typeof file.path !== "string") return;
    if (Array.isArray(file.children)) return folderSource(file.path);
    try { return await reader!.call(target, file); }
    catch { check(file.path); }
  };
  const dispatch = <Args extends unknown[]>(owner: object, name: string, original: GuardMethod<Args>, guarded: GuardMethod<Args>): GuardMethod<Args> => {
    // Personal stock, journals and ownership scans do not imply team access.
    // Only live single mode rules out a pin, a current marker and a team policy.
    // A queued process can run its transform after activation, so keep that check at commit.
    return function invoke(...args: Args): unknown {
      const checking = deviceChecks.get(target);
      if (checking) return checking.then(() => invoke(...args));
      if (name !== "process" && teamInventoryAccessMode(target) === "single") return original.apply(owner, args);
      return guarded(...args);
    };
  };
  const wrap = <Name extends keyof VaultWrites>(name: Name, make: (original: GuardMethod<VaultWrites[Name]>) => GuardMethod<VaultWrites[Name]>) => {
    const original = target[name] as GuardMethod<VaultWrites[Name]> | undefined;
    if (typeof original !== "function") return;
    const replacement = dispatch(target, name, original, make(original));
    target[name] = replacement;
    restores.push(() => { if (target[name] === replacement) target[name] = original; });
  };
  wrap("process", original => function(file, transform, ...rest) {
    return original.call(target, file, (before: string) => {
      const after = transform(before);
      check(file.path, before, after);
      return after;
    }, ...rest);
  });
  wrap("create", original => async function(path, source, ...rest) { check(path, undefined, source); return original.call(target, path, source, ...rest); });
  wrap("createBinary", original => async function(path, data, ...rest) {
    const source = /\.md$/i.test(path) ? new TextDecoder("utf-8", { fatal: true }).decode(data) : undefined;
    check(path, undefined, source); return original.call(target, path, data, ...rest);
  });
  for (const name of ["modify", "modifyBinary", "modifyBinaryIfRevision"] as const) wrap(name, original => async function(file, source, ...rest) {
    const next=typeof source==="string"?source:/\.md$/i.test(file.path)?new TextDecoder("utf-8",{fatal:true}).decode(source):undefined;
    try { check(file.path, await read(file), next); }
    catch (error) { if (name === "modify" && error instanceof TeamInventoryAccessError) error.message = error.message.replace(/\.$/, ""); throw error; }
    return original.call(target, file, source, ...rest);
  });
  for(const name of ["append","appendBinary"] as const)wrap(name,original=>async function(file,data,...rest){
    const before=await read(file),text=typeof data==="string"?data:/\.md$/i.test(file.path)?new TextDecoder("utf-8",{fatal:true}).decode(data):"";
    check(file.path,before,(before??"")+text);return original.call(target,file,data,...rest);
  });
  wrap("copy",original=>async function(file,nextPath,...rest){const source=await read(file);check(nextPath,undefined,source);return original.call(target,file,nextPath,...rest);});
  // A refused delete is told once. Obsidian 1.15's own Delete reaches the adapter without Vault.trash.
  // Refusals within 1.5 s of a Notice (several notes deleted at once) share that Notice, which stays on screen for 2.5 s.
  let last: { message: string; at: number; notice: unknown } | undefined;
  const told = (error: unknown): never => {
    if (error instanceof TeamInventoryAccessError) {
      const at = Date.now();
      if (last?.message !== error.message || at - last.at >= 1500) last = { message: error.message, at, notice: notice?.(error.message) };
      error.notice = last.notice;
    }
    throw error;
  };
  // A folder that holds nothing can be deleted in a team vault, with no Notice; MolBio's own clean-up of a
  // folder it just made is one such delete. The team's own folders stay refused, empty or not; a failed listing refuses.
  // Returns the files that do not count as content (to remove before the folder), or false.
  const empty = async (path: string): Promise<string[] | false> => {
    // A vault without team inventory pays no stat and no listing for this.
    if (teamInventoryAccessMode(target) === "single") return false;
    // The vault root holds the team's folders, so no delete of it passes in a team vault, not even inside
    // Team inventory's own work.
    if (!portable(path)) throw teamInventoryWriteRefusal(access.get(target)?.problem?.());
    let folder = false;
    try {
      if (!target.adapter || (await target.adapter.stat?.(path))?.type !== "folder") return false;
      folder = true;
      if (/^(?:_molbio|inventory\/(?:transactions|operations|\.recovery))(?:\/|$)/.test(portable(path))) { assertTeamInventoryWriteAllowed(target); return false; }
      const { files, folders } = await target.adapter.list(path);
      // Finder and Explorer leave these in a folder a person has opened, and Obsidian shows that folder as empty.
      const junk = files.filter((file: string) => /(?:^|\/)(?:\.DS_Store|Thumbs\.db|desktop\.ini)$/i.test(file));
      if (folders.length || junk.length !== files.length) { check(path, await folderSource(path)); return false; }
      return junk;
    } catch (error) { if (error instanceof TeamInventoryAccessError) throw error; if (folder) check(path); return false; }
  };
  for (const name of ["delete", "trash"] as const) wrap(name, original => async function(file, ...rest) {
    try { if (!await empty(file.path) && !copy(file.path)) check(file.path, await read(file)); }
    catch (error) { told(error); }
    return original.call(target, file, ...rest);
  });
  // Live28: Obsidian shows a refused rename's sentence itself, in its rename tooltip; a refused move (Move file to…, a drag
  // onto a folder) it shows nowhere. So a refusal is told when the folder changes, with the Notice a refused delete shares.
  const folderOf = (path: string) => portable(path).replace(/[^/]*$/, "");
  wrap("rename", original => async function(file, nextPath, ...rest) {
    try { const source = await read(file); check(file.path, source, undefined); check(nextPath, undefined, source); }
    catch (error) { if (folderOf(file.path) !== folderOf(nextPath)) told(error); throw error; }
    return original.call(target, file, nextPath, ...rest);
  });
  const adapter = target.adapter;
  if (adapter && typeof adapter === "object") {
    const wrapAdapter = <Name extends keyof AdapterWrites>(name: Name, make: (original: GuardMethod<AdapterWrites[Name]>) => GuardMethod<AdapterWrites[Name]>) => {
      const original = adapter[name] as GuardMethod<AdapterWrites[Name]> | undefined; if (typeof original !== "function") return;
      const replacement = dispatch(adapter, name, original, make(original));
      adapter[name] = replacement;
      restores.push(() => { if (adapter[name] === replacement) adapter[name] = original; });
    };
    const previous = async (path: string) => { try { return await adapter.read(path); } catch { return folderSource(path); } };
    // DataAdapter.process (Obsidian 1.7.2+) is checked like Vault.process: on the bytes it read and the bytes it would write.
    wrapAdapter("process", original => function(path: string, transform: (before: string) => string, ...rest: unknown[]) {
      return original.call(adapter, path, (before: string) => {
        const after = transform(before);
        check(path, before, after);
        return after;
      }, ...rest);
    });
    wrapAdapter("write", original => async function(path, source, ...rest) { check(path, await previous(path), source); return original.call(adapter, path, source, ...rest); });
    wrapAdapter("writeBinary", original => async function(path, data, ...rest) {
      const source = /\.md$/i.test(path) ? new TextDecoder("utf-8", { fatal: true }).decode(data) : undefined;
      check(path, await previous(path), source); return original.call(adapter, path, data, ...rest);
    });
    for(const name of ["append","appendBinary"] as const)wrapAdapter(name,original=>async function(path,data,...rest){const before=await previous(path),text=typeof data==="string"?data:/\.md$/i.test(path)?new TextDecoder("utf-8",{fatal:true}).decode(data):"";check(path,before,(before??"")+text);return original.call(adapter,path,data,...rest);});
    wrapAdapter("copy",original=>async function(path,nextPath,...rest){const source=await previous(path);check(nextPath,undefined,source);return original.call(adapter,path,nextPath,...rest);});
    const native: Partial<Record<keyof AdapterDeletes, GuardMethod<[path: string, ...rest: unknown[]]>>> = {};
    for (const name of ["remove", "rmdir", "trashLocal", "trashSystem"] as const) wrapAdapter(name, original => (native[name] = original, async function(path, ...rest) {
      let junk: string[] | false = false;
      try { junk = await empty(path); if (!junk && (name === "rmdir" || !copy(path))) check(path, await previous(path)); }
      catch (error) { told(error); }
      // A folder read as empty is removed without recursion, so a note that sync writes into it between the listing
      // and the delete stops the delete. (A trash moves the folder whole, and what it holds stays recoverable.)
      if (junk && name === "rmdir") {
        for (const file of junk) await native.remove?.call(adapter, file);
        // On the desktop, rmdir(path, false) is Node's fs.rm() without recursion, which rejects even an empty folder
        // (EISDIR), so a permanent delete of an empty folder failed in silence. The native call that main.ts passes removes an
        // empty folder in one step and refuses one that has gained a file (as the export's clean-up does).
        const full = removeEmptyFolder && adapter.getFullPath?.(path);
        if (typeof full !== "string") return original.call(adapter, path, false);
        // A folder that gained a file in those milliseconds is not empty any more: it is refused, and said, as any
        // folder with content is. Any other failure is the system's own and goes to the caller as it is.
        try { return await removeEmptyFolder!(full); }
        catch (error) { if ((error as { code?: string } | null)?.code === "ENOTEMPTY") told(teamInventoryWriteRefusal(access.get(target)?.problem?.())); throw error; }
      }
      return original.call(adapter, path, ...rest);
    }));
    wrapAdapter("rename", original => async function(path, nextPath, ...rest) {
      try { const source = await previous(path); check(path, source); check(nextPath, undefined, source); }
      catch (error) { if (folderOf(path) !== folderOf(nextPath)) told(error); throw error; }
      return original.call(adapter, path, nextPath, ...rest);
    });
  }
  return () => { for (const restore of restores.reverse()) restore(); };
}
