import { inventoryBarcodeYamlText, isInventoryReservedNamespacePath, normalizeInventoryIdentity, normalizeInventoryWell, parseInventoryDocument, parseInventoryFrontmatterMarkdown, parseInventoryItemMarkdown, preserveInventoryBarcodeYamlText, readInventoryOwnershipClaims, type InventoryItem } from "./notebook-inventory";
import { isAlias, isMap, isScalar, isSeq, parseDocument } from "./plasmid/yaml-browser";
import { OperationRefusalError } from "./operation-refusal";
import { vaultPathLockIdentity, vaultPathLockKey, withVaultPathLocks } from "./vault-write-lock";
import { assertTeamInventoryWriteAllowed, isTeamInventoryKnownStockPath, teamInventoryAccessMode } from "./team-inventory-access";
import {isCanonicalInventoryStockPath} from "./inventory-canonical-scope";
import {vaultExportRoots} from "./vault-scope";
import { readStoredCloningNoteMetadata } from "./cloning-note-metadata";
import { isInventoryStartupRecoveryPending } from "./inventory-operation-journal";
import { NOTEBOOK_KIND_ORDER } from "./notebook-classify";

/** Claim only the identities this write can occupy; disjoint batches stay independent. */
export function inventoryStockWriteKeys(item: InventoryItem): string[] {
  const keys = [vaultPathLockKey(`Inventory/.identity/${normalizeInventoryIdentity(item.id)}`)];
  if (item.barcode?.trim()) keys.push(vaultPathLockKey(`Inventory/.barcode/${barcodeIdentity(item.barcode)}`));
  const well = inventoryStockWellKey(item);
  if (well) keys.push(vaultPathLockKey(`Inventory/.well/${well}`));
  return keys;
}

/** A barcode is one printed value: case and outer spaces do not make another, but a slash is part of it. */
function barcodeIdentity(value: string | undefined): string {
  return (value ?? "").trim().normalize("NFC").toLocaleLowerCase("en-US");
}

/** Reuse the write-time identity when reporting claims received through sync. */
export function inventoryStockBarcodeKey(item: Pick<InventoryItem, "barcode">): string | null {
  return barcodeIdentity(item.barcode) || null;
}

export class InventoryStockConflictError extends Error {
  constructor(
    readonly field: "id" | "barcode" | "well",
    message: string,
    readonly owner?: { id: string; path: string },
    readonly needsRepair = false,
    readonly redacted = false,
  ) { super(message); }
}

export interface InventoryStockCheckOptions {
  /** Return true when a conflicting owner path belongs to a private stock whose identity must not be disclosed. */
  redactPrivateOwners?: (path: string, source?: string) => boolean;
}

export function inventoryBarcodeConflictMessage(barcode: string | undefined, owner: { id: string; path: string }): string {
  return `Barcode "${barcode}" is already used by ${owner.id} (${owner.path}); choose another barcode.`;
}

/** Import presents a claimed well as a duplicate, rather than an invalid well. */
export function inventoryImportConflictMessage(error: unknown, well?: string): string {
  if (error instanceof InventoryStockConflictError && error.redacted) return error.message;
  return error instanceof InventoryStockConflictError && error.field === "well" && error.owner && !error.needsRepair
    ? `Already in inventory: ${error.owner.id} (${well}). Choose another well.`
    : error instanceof Error ? error.message : String(error);
}

/** Ownership could not be checked against current vault bytes; repair/read the named notes before retrying. */
export class InventoryStockOwnershipError extends Error {
  constructor(message: string, readonly unreadablePaths: string[]) {
    super(message);
    this.name = "InventoryStockOwnershipError";
  }
}

const STOCK_DETAILS_REPAIR = "This note has stock details in more than one place. Keep one properties block, or put examples in a code block.";

type StockClaims = ReturnType<typeof readInventoryOwnershipClaims> & { quarantined?: boolean; unknownBox?: boolean; pending?: boolean; previous?: StockClaims[]; ctime?: number; ids?: string[] };

export function inventoryStockWellKey(item: Pick<InventoryItem, "location">): string | null {
  const location = item.location;
  const well = location?.well?.trim();
  if (!well) return null;
  const normalized = normalizeInventoryWell(well) ?? well.toUpperCase();
  return JSON.stringify([location?.freezer, location?.shelf, location?.box].map(value => normalizeInventoryIdentity(value ?? "")).concat(normalized));
}

type StockFile = { path: string; stat?: { ctime?: number; mtime?: number; size?: number } };
type StockVault = {
  getFiles?: () => readonly StockFile[];
  getMarkdownFiles?: () => readonly StockFile[];
  read?: (file: unknown) => Promise<string>;
  cachedRead?: (file: unknown) => Promise<string>;
  on?: (event: string, callback: (file: StockFile, oldPath?: string) => void) => unknown;
  offref?: (ref: unknown) => void;
  trigger?: (event: string) => void;
  getAbstractFileByPath?: (path: string) => StockFile | null;
  createFolder?: (path: string) => Promise<unknown>;
  create?: (path: string, source: string) => Promise<unknown>;
  process?: (file: unknown, transform: (source: string) => string) => Promise<unknown>;
};
/** Minimal in-memory adapters expose their current bytes on the file instead of read(). */
async function readStockBytes(vault: StockVault, file: StockFile): Promise<string | undefined> {
  const reader = vault.read ?? vault.cachedRead;
  if (reader) return reader.call(vault, file);
  const attached = file as StockFile & { body?: unknown; content?: unknown };
  return typeof attached.body === "string" ? attached.body : typeof attached.content === "string" ? attached.content : undefined;
}

/** A stock check could not fully read this note; `rawId` is its id line, if any. */
export type UnreadableStockNote = { path: string; reason: string; rawId: string | null; locationField?: string; ordinary?: boolean; readFailure?: boolean };
type StockEntry = { file: StockFile; stamp: string; version: number; item: InventoryItem | null; source?: string | null; claims?: StockClaims; alternateClaims?: StockClaims[]; tokens?: string[]; unreadable?: UnreadableStockNote };
// A projected row inserted by the planner is never proof of how its source parses.
const parsedStockEntries = new WeakSet<StockEntry>();
/** Optional metadata supplied by callers; negative cache entries cannot prove current stock ownership. */
export type StockMetadataCache = { getFileCache?: (file: never) => unknown };
/** A failed read is safe to skip only when readable metadata identifies an ordinary note. */
export function inventoryNoteReadFailure(file: StockFile, metadata: StockMetadataCache | undefined, error?: unknown): UnreadableStockNote {
  let frontmatter: unknown;
  let knownAbsent = false;
  try {
    const cached = metadata?.getFileCache?.(file as never);
    if (cached && typeof cached === "object" && !Array.isArray(cached)) {
      frontmatter = (cached as { frontmatter?: unknown }).frontmatter;
      // A parsed cache without front matter is an ordinary Markdown note;
      // no cache at all leaves ownership unknown.
      knownAbsent = frontmatter == null;
    }
  } catch { /* Unknown front matter must remain conservative. */ }
  const fm = frontmatter && typeof frontmatter === "object" && !Array.isArray(frontmatter) ? frontmatter as Record<string, unknown> : undefined;
  const kinds = fm && (Array.isArray(fm["molbio-kind"]) ? fm["molbio-kind"] : [fm["molbio-kind"]]);
  const declaresInventory = kinds?.some(kind => typeof kind === "string" && kind.trim().toLowerCase() === "inventory");
  const stockPath = /(?:^|[/ _-])(?:inventory|stocks?|tubes?|strains?)(?:[/ _.-]|$)/i.test(file.path);
  return { path: file.path, rawId: null, readFailure: true, ordinary: (knownAbsent || !!fm) && !declaresInventory && !stockPath,
    reason: error instanceof Error ? error.message : "the note could not be read" };
}

export class InventoryStockIndex extends Map<string, StockEntry> {
  readonly identities = new Map<string, string[]>();
  readonly byBarcode = new Map<string, Set<string>>();
  readonly byWell = new Map<string, Set<string>>();
  readonly ambiguousOrUnreadablePaths = new Set<string>();
  private readonly unreadablePaths = new Set<string>();
  private readonly entryOrder = new Map<string, number>();
  private nextOrder = 0;
  private trackedSize = 0;
  /**
   * An atomic batch that rewrites stocks sets what each will be when the batch ends (by exact vault path),
   * so a stock that is about to vacate a well or barcode does not block the stock moving into it.
   */
  pendingFinal?: ReadonlyMap<string, InventoryItem>;
  /** Only the reviewed pre-image can be treated as about to vacate a claim. */
  pendingSources?: ReadonlyMap<string, string | null>;
  constructor(readonly metadata?: StockMetadataCache) { super(); }
  private addToSetMap(map: Map<string, Set<string>>, key: string, path: string): void {
    let paths = map.get(key);
    if (!paths) {
      paths = new Set<string>();
      map.set(key, paths);
    }
    paths.add(path);
  }
  private removeFromSetMap(map: Map<string, Set<string>>, key: string, path: string): void {
    const paths = map.get(key);
    if (!paths) return;
    paths.delete(path);
    if (paths.size === 0) map.delete(key);
  }
  private indexEntry(path: string, entry: StockEntry): void {
    const claimsList = entry.alternateClaims?.length
      ? [entry.claims, ...entry.alternateClaims]
      : entry.claims ? [entry.claims] : [];
    const seenIds = claimsList.length > 1 ? new Set<string>() : undefined;
    let ambiguous = !!entry.unreadable || !!entry.tokens?.length;
    if (entry.unreadable) this.unreadablePaths.add(path);
    for (const claims of claimsList) {
      if (!claims) continue;
      if (claims.id) {
        const idKey = normalizeInventoryIdentity(claims.id);
        if (!seenIds || !seenIds.has(idKey)) {
          seenIds?.add(idKey);
          const existing = this.identities.get(idKey);
          this.identities.set(idKey, existing ? [...existing, path] : [path]);
        }
        if (!idKey) ambiguous = true;
      } else {
        ambiguous = true;
      }
      if (claims.quarantined || claims.unknownBox || claims.path !== path) {
        ambiguous = true;
      }
      if (inventoryStockHoldsTube(claims)) {
        const barcode = barcodeIdentity(claims.barcode);
        if (barcode) this.addToSetMap(this.byBarcode, barcode, path);
        const well = inventoryStockWellKey(claims);
        if (well) this.addToSetMap(this.byWell, well, path);
      }
    }
    if (ambiguous) this.ambiguousOrUnreadablePaths.add(path);
    this.entryOrder.set(path, ++this.nextOrder);
  }
  private deindexEntry(path: string, entry: StockEntry): void {
    const claimsList = entry.alternateClaims?.length
      ? [entry.claims, ...entry.alternateClaims]
      : entry.claims ? [entry.claims] : [];
    const seenIds = claimsList.length > 1 ? new Set<string>() : undefined;
    for (const claims of claimsList) {
      if (!claims) continue;
      if (claims.id) {
        const idKey = normalizeInventoryIdentity(claims.id);
        if (!seenIds || !seenIds.has(idKey)) {
          seenIds?.add(idKey);
          const existing = this.identities.get(idKey);
          if (existing) {
            if (existing.length === 1 && existing[0] === path) {
              this.identities.delete(idKey);
            } else {
              const remaining = existing.filter(candidate => candidate !== path);
              if (remaining.length) this.identities.set(idKey, remaining);
              else this.identities.delete(idKey);
            }
          }
        }
      }
      if (inventoryStockHoldsTube(claims)) {
        const barcode = barcodeIdentity(claims.barcode);
        if (barcode) this.removeFromSetMap(this.byBarcode, barcode, path);
        const well = inventoryStockWellKey(claims);
        if (well) this.removeFromSetMap(this.byWell, well, path);
      }
    }
    this.ambiguousOrUnreadablePaths.delete(path);
    this.unreadablePaths.delete(path);
    this.entryOrder.delete(path);
  }
  /** Rebuild auxiliary ownership maps if entries were mutated outside set/delete/clear. */
  ensureAuxiliaryIndexesSynced(): void {
    if (this.size === this.trackedSize) return;
    this.identities.clear();
    this.byBarcode.clear();
    this.byWell.clear();
    this.ambiguousOrUnreadablePaths.clear();
    this.unreadablePaths.clear();
    this.entryOrder.clear();
    this.nextOrder = 0;
    for (const [path, rawEntry] of super.entries()) {
      const entry = rawEntry.claims !== undefined || !rawEntry.item
        ? rawEntry
        : { ...rawEntry, claims: rawEntry.item };
      if (entry !== rawEntry) super.set(path, entry);
      this.indexEntry(path, entry);
    }
    this.trackedSize = this.size;
  }
  orderOf(path: string): number {
    return this.entryOrder.get(path) ?? Number.MAX_SAFE_INTEGER;
  }
  unreadableNotes(): UnreadableStockNote[] {
    this.ensureAuxiliaryIndexesSynced();
    if (this.unreadablePaths.size === 0) return [];
    const notes: UnreadableStockNote[] = [];
    for (const path of this.unreadablePaths) {
      const unreadable = this.get(path)?.unreadable;
      if (unreadable) notes.push(unreadable);
    }
    return notes;
  }
  override set(path: string, entry: StockEntry): this {
    if (this.has(path)) this.delete(path);
    entry = { ...entry, claims: entry.claims ?? entry.item ?? undefined };
    super.set(path, entry);
    this.indexEntry(path, entry);
    this.trackedSize = this.size;
    return this;
  }
  override delete(path: string): boolean {
    const entry = this.get(path);
    if (entry) this.deindexEntry(path, entry);
    const removed = super.delete(path);
    this.trackedSize = this.size;
    return removed;
  }
  override clear(): void {
    this.identities.clear();
    this.byBarcode.clear();
    this.byWell.clear();
    this.ambiguousOrUnreadablePaths.clear();
    this.unreadablePaths.clear();
    this.entryOrder.clear();
    this.nextOrder = 0;
    super.clear();
    this.trackedSize = 0;
  }
}
// Protection witnesses for every stock an index or write saw intact, keyed by stock identity. A witness
// protects only bytes that still carry its identity; its path is a hint for notes the Markdown scan cannot see.
const OWNERSHIP_PATH = "_molbio/inventory-ownership.json";
const ownershipFailures = new WeakMap<object, InventoryStockOwnershipError>();
const ownershipUnverified = new WeakSet<object>();
const verifiedStockOwners = new WeakMap<object, Map<string, StockClaims>>();
const durableOwnershipVaults = new WeakSet<object>();
// Retain the version-1 completion marker for existing readers; metadata remains identity evidence.
const completeOwnership = new WeakSet<object>();
const deferredOwnershipVaults = new WeakSet<object>();
const deferredVerificationInFlight = new WeakMap<object, Promise<void>>();

/** Mark a vault as deferring full inventory ownership verification until idle or first inventory write. */
export function markInventoryOwnershipDeferred(vaultObject: object): void {
  const identity = vaultPathLockIdentity(vaultObject);
  if (completeOwnership.has(identity)) return;
  deferredOwnershipVaults.add(identity);
}

/** Run any deferred full inventory ownership verification before an inventory check or write proceeds. */
export function ensureDeferredInventoryOwnershipVerified(vaultObject: object): Promise<void> {
  const identity = vaultPathLockIdentity(vaultObject);
  if (!deferredOwnershipVaults.has(identity) || completeOwnership.has(identity)) {
    deferredOwnershipVaults.delete(identity);
    return Promise.resolve();
  }
  const inFlight = deferredVerificationInFlight.get(identity);
  if (inFlight) return inFlight;
  let pending!: Promise<void>;
  pending = (async () => {
    try {
      await refreshInventoryStockIndex(identity, undefined, undefined, true, true);
    } finally {
      if (deferredVerificationInFlight.get(identity) === pending) {
        deferredVerificationInFlight.delete(identity);
      }
    }
  })();
  deferredVerificationInFlight.set(identity, pending);
  return pending;
}
function isStockRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseStockOwnership(source: string) {
  const stored: unknown = JSON.parse(source);
  if (!isStockRecord(stored) || stored.version !== 1 || !Array.isArray(stored.owners)) throw new Error();
  function validate(owner: unknown, previous = false): asserts owner is StockClaims {
    if (!isStockRecord(owner) || typeof owner.path !== "string" || typeof owner.id !== "string" || typeof owner.status !== "string"
      || !owner.location || typeof owner.location !== "object" || Array.isArray(owner.location)
      || owner.barcode !== undefined && typeof owner.barcode !== "string"
      || owner.ctime !== undefined && !Number.isFinite(owner.ctime)
      || owner.ids !== undefined && (!Array.isArray(owner.ids) || owner.ids.some(id => typeof id !== "string"))
      || owner.pending !== undefined && typeof owner.pending !== "boolean"
      || Object.values(owner.location).some(value => typeof value !== "string")) throw new Error();
    if (owner.previous !== undefined) {
      if (previous || !Array.isArray(owner.previous)) throw new Error();
      for (const candidate of owner.previous) {
        validate(candidate, true);
        if (normalizeInventoryIdentity(candidate.id) !== normalizeInventoryIdentity(owner.id)) throw new Error();
      }
    }
  }
  const owners = new Map<string, StockClaims>();
  for (const owner of stored.owners) {
    validate(owner);
    owners.set(normalizeInventoryIdentity(owner.id), owner);
  }
  return { owners, complete: stored.complete === true, stamp: stored.revision ?? stored.updatedAt ?? stored.time };
}
const listingOwners = new WeakMap<object, { joined: () => boolean; paths: Map<string, StockClaims> }>();
export function isInventoryListingKnownPath(vault: object, path: string, id: string) {
  const key = vaultPathLockIdentity(vault), state = listingOwners.get(key);
  return state?.joined()
    ? state.paths.get(normalizeInventoryIdentity(id))?.path === path && !!(key as StockVault).getAbstractFileByPath?.(path)
    : isTeamInventoryKnownStockPath(key, path);
}
export function watchInventoryOwners(vault: object, joined: () => boolean) {
  const key = vaultPathLockIdentity(vault), live = key as StockVault, state = { joined, paths: new Map<string, StockClaims>() };
  listingOwners.set(key, state);
  let version = 0, last = -Infinity;
  const read = async () => {
    if (teamInventoryAccessMode(key) === "authority") return;
    const turn = ++version;
    state.paths = new Map();
    let paths = state.paths, stamp = last;
    try {
      const file = live.getAbstractFileByPath?.(OWNERSHIP_PATH);
      if (file) {
        const stored = parseStockOwnership(await readStockBytes(live, file) ?? "");
        const value = stored.stamp;
        stamp = value === undefined ? last : Number.isFinite(Number(value)) ? Number(value) : Date.parse(String(value));
        if (value === undefined || (Number.isFinite(stamp) && stamp >= last)) paths = stored.owners;
      }
    } catch {
      // Leave the listing empty until a readable ownership record arrives.
    }
    if (turn === version) { last = stamp > last ? stamp : last; state.paths = paths; if (state.joined()) live.trigger?.("molbio:inventory-changed"); }
  };
  const refs = ["create", "modify", "delete", "rename"].map(event => live.on?.(event, (file, oldPath) => {
    if (file.path === OWNERSHIP_PATH || oldPath === OWNERSHIP_PATH) void read();
  }));
  void read();
  return () => { ++version; for (const ref of refs) if (ref !== undefined) live.offref?.(ref); if (listingOwners.get(key) === state) listingOwners.delete(key); };
}
async function withStockOwnership<T>(vaultObject: object, update: (owners: Map<string, StockClaims>) => Promise<T>, persist = false): Promise<T> {
  const identity = vaultPathLockIdentity(vaultObject);
  const vault = identity as StockVault;
  return withVaultPathLocks(identity, [vaultPathLockKey(OWNERSHIP_PATH)], async () => {
    const failure = ownershipFailures.get(identity);
    if (failure) throw failure;
    let file: StockFile | null | undefined;
    let source: string | null | undefined;
    let owners = verifiedStockOwners.get(identity) ?? new Map<string, StockClaims>();
    try {
      file = vault.getAbstractFileByPath?.(OWNERSHIP_PATH);
      source = file ? await readStockBytes(vault, file) : null;
      ownershipUnverified.delete(identity);
      if (file) {
        const stored = parseStockOwnership(source ?? "");
        if (stored.complete === true) completeOwnership.add(identity);
        owners = stored.owners;
      }
    } catch (error) {
      const failure = new InventoryStockOwnershipError("Inventory stock ownership records cannot be read; repair _molbio/inventory-ownership.json before writing stocks.", [OWNERSHIP_PATH]);
      if (source === undefined) {
        ownershipUnverified.add(identity);
        Object.assign(failure, { code: (error as { code?: unknown })?.code });
      } else ownershipFailures.set(identity, failure);
      throw failure;
    }
    const before = source ?? JSON.stringify({ version: 1, owners: [] });
    const result = await update(owners);
    verifiedStockOwners.set(identity, owners);
    const next = JSON.stringify({ version: 1, owners: [...owners.values()], ...completeOwnership.has(identity) ? { complete: true } : {} });
    if (["follower", "unavailable"].includes(teamInventoryAccessMode(identity))) persist = false;
    if (!persist || before === next || !file && !owners.size || !vault.create || !vault.process || !vault.getAbstractFileByPath) return result;
    if (file) await vault.process(file, (latest) => {
      if (latest !== source) throw new InventoryStockOwnershipError("Inventory ownership witnesses changed; refresh inventory and retry.", [OWNERSHIP_PATH]);
      return next;
    });
    else {
      if (!vault.getAbstractFileByPath("_molbio")) await vault.createFolder?.("_molbio");
      await vault.create(OWNERSHIP_PATH, next);
    }
    return result;
  });
}

// Files the index accepted as stocks, by file object: an in-place edit keeps the protection, a deleted
// file's ends with it, and a note created at the same path starts without it.
const stockFiles = new WeakMap<object, WeakSet<object>>();
function ignoredTeamSnapshot(vault: object, path: string, file: StockFile, owners?: ReadonlyMap<string, StockClaims>, roots?: ReadonlySet<string>): boolean {
  const identity = vaultPathLockIdentity(vault);
  return teamInventoryAccessMode(identity) !== "single" && !isCanonicalInventoryStockPath(path, roots)
    && !isTeamInventoryKnownStockPath(identity, path) && !stockFiles.get(identity)?.has(file)
    && !(owners && lookupFor(owners).paths.has(path));
}
function markStockFile(vault: object, file: unknown, stock: boolean): void {
  if (!file || typeof file !== "object") return;
  const files = stockFiles.get(vault) ?? new WeakSet<object>();
  stockFiles.set(vault, files);
  if (stock) files.add(file); else files.delete(file);
}

/** The accepted stock these bytes are, unless they explicitly became another kind. */
function witnessFor(owners: ReadonlyMap<string, StockClaims> | undefined, source: string, path: string, file?: StockFile): StockClaims | undefined {
  const owner = recordedStock(owners, source, path, file);
  return owner && !explicitlyDemotedStock(source) ? owner : undefined;
}

type OwnershipLookup = { ids: Map<string, StockClaims[]>; paths: Map<string, StockClaims[]>; barcodes: Map<string, StockClaims[]>; wells: Map<string, StockClaims[]> };
const ownershipLookups = new WeakMap<ReadonlyMap<string, StockClaims>, OwnershipLookup>();
function evidenceKeys(claim: StockClaims): [keyof OwnershipLookup, string][] {
  return [...[claim.id, ...claim.ids ?? []].map(id => ["ids", normalizeInventoryIdentity(id)] as [keyof OwnershipLookup, string]), ["paths", claim.path], ["barcodes", barcodeIdentity(claim.barcode)], ["wells", inventoryStockWellKey(claim) ?? ""]];
}
function lookupFor(owners: ReadonlyMap<string, StockClaims>): OwnershipLookup {
  let lookup = ownershipLookups.get(owners);
  if (!lookup) {
    lookup = { ids: new Map(), paths: new Map(), barcodes: new Map(), wells: new Map() };
    for (const owner of owners.values()) for (const candidate of [owner, ...owner.previous ?? []]) {
      for (const [field, key] of evidenceKeys(candidate)) if (key) lookup[field].set(key, [...lookup[field].get(key) ?? [], candidate]);
    }
    ownershipLookups.set(owners, lookup);
  }
  return lookup;
}

/** Keep lookup proportional to changed records, rather than scanning all stocks for every note. */
function setOwner(owners: Map<string, StockClaims>, key: string, owner?: StockClaims): void {
  const lookup = ownershipLookups.get(owners);
  if (lookup) {
    const previous = owners.get(key);
    if (previous) for (const candidate of [previous, ...previous.previous ?? []]) for (const [field, value] of evidenceKeys(candidate)) {
      if (!value) continue;
      const remaining = lookup[field].get(value)?.filter(claim => normalizeInventoryIdentity(claim.id) !== key) ?? [];
      if (remaining.length) lookup[field].set(value, remaining); else lookup[field].delete(value);
    }
    if (owner) for (const candidate of [owner, ...owner.previous ?? []]) for (const [field, value] of evidenceKeys(candidate)) {
      if (value) lookup[field].set(value, [...lookup[field].get(value) ?? [], candidate]);
    }
  }
  if (owner) owners.set(key, owner); else owners.delete(key);
}

/** Any retained identity signal is enough. An unchanged file at its recorded path
 * also keeps protection when one edit changes all of its visible identity fields. */
function recordedClaims(owners: ReadonlyMap<string, StockClaims>, variants: readonly StockClaims[], path: string, file?: StockFile): StockClaims | undefined {
  const lookup = lookupFor(owners);
  for (const claims of variants) {
    const owner = owners.get(normalizeInventoryIdentity(claims.id))
      ?? lookup.ids.get(normalizeInventoryIdentity(claims.id))?.[0]
      ?? lookup.barcodes.get(barcodeIdentity(claims.barcode))?.[0]
      ?? lookup.wells.get(inventoryStockWellKey(claims) ?? "")?.[0];
    if (owner) return owner;
  }
  return lookup.paths.get(path)?.find(candidate => candidate.ctime !== undefined && candidate.ctime === file?.stat?.ctime);
}
function recordedStock(owners: ReadonlyMap<string, StockClaims> | undefined, source: string, path: string, file?: StockFile): StockClaims | undefined {
  if (!owners?.size) return undefined;
  const continuous = lookupFor(owners).paths.get(path)?.find(candidate => candidate.ctime !== undefined && candidate.ctime === file?.stat?.ctime);
  if (continuous) return continuous.barcode || inventoryStockWellKey(continuous) ? continuous
    : owners.get(normalizeInventoryIdentity(continuous.id)) ?? continuous;
  return recordedClaims(owners, sourceClaimVariants(source, path), path, file);
}

async function holdsTeamOwner(vault: object, owner: StockClaims, path: string): Promise<boolean> {
  // A pending owner is held too (a team hub never settles pending), except against the paths of its own
  // prepared operation; and a path the record knew once (an old path a sync service brings back) does not take over.
  if (!(owner.pending && [owner, ...owner.previous ?? []].some(form => form.path === path)) && teamInventoryAccessMode(vault) === "authority"
    && isTeamInventoryKnownStockPath(vault, owner.path)) {
    const held = (vault as StockVault).getAbstractFileByPath?.(owner.path);
    if (held) try {
      const text = await readStockBytes(vault, held);
      return normalizeInventoryIdentity(sourceClaims(text ?? "", owner.path)?.id) === normalizeInventoryIdentity(owner.id);
    } catch { return true; }
  }
  return false;
}

async function moveWitness(vault: object, owners: Map<string, StockClaims>, witness: StockClaims, path: string) {
  const key = normalizeInventoryIdentity(witness.id), owner = owners.get(key)!;
  if (await holdsTeamOwner(vault, owner, path)) return;
  setOwner(owners, key, relocatedOwner(owner, witness.path, path));
}

function relocatedOwner(owner: StockClaims, from: string, to: string): StockClaims {
  return { ...owner, path: owner.path === from ? to : owner.path,
    ...(owner.previous ? { previous: owner.previous.map(candidate => candidate.path === from ? { ...candidate, path: to } : candidate) } : {}) };
}

/** Review and replay use the same durable claims. Only the post-receipt pass changes them. */
export async function reconcileInventoryStockOwner(vault: object, id: string, from: string, to: string, source: string, mode: "check" | "write") {
  await ensureDeferredInventoryOwnershipVerified(vault);
  await withStockOwnership(vault, async owners => {
    const key = normalizeInventoryIdentity(id);
    const owner = owners.get(key);
    const competing = lookupFor(owners).paths.get(to)?.find(candidate => normalizeInventoryIdentity(candidate.id) !== key);
    if (competing) throw new Error(`The ownership record holds ${to} for ${competing.id}. Review the competing stock path before retrying.`);
    if (owner?.path === to) return;
    if (owner && (owner.path !== from || await holdsTeamOwner(vault, owner, to))) {
      throw new Error(`The ownership record holds ${id} at ${owner.path}. Review the competing stock path before retrying.`);
    }
    const next = owner ? relocatedOwner(owner, from, to) : sourceClaims(source, to);
    if (!next || normalizeInventoryIdentity(next.id) !== key) throw new Error("The reviewed evidence does not identify this stock.");
    if (mode === "write") setOwner(owners, key, next);
  }, mode === "write");
}


function hasStockMetadata(source: string): boolean {
  return !!readStoredCloningNoteMetadata(source)["molbio-inventory-timestamp-displays"];
}


/** Generic outputs may never replace a stock, including damaged inventory notes. */
export function assertNonInventoryOutputTarget(vault: object, path: string, source: string | null): void {
  const identity = vaultPathLockIdentity(vault);
  if (isInventoryStartupRecoveryPending()) throw new OperationRefusalError(409, "INVENTORY_OUTPUT_CONFLICT", "Inventory recovery is still running; wait for it to finish before replacing notes.");
  if (vaultPathLockKey(path) === vaultPathLockKey(OWNERSHIP_PATH)) throw new OperationRefusalError(409, "INVENTORY_OUTPUT_CONFLICT", "Cannot replace inventory ownership records with an operation output; choose another path.");
  if (ownershipFailures.has(identity) || ownershipUnverified.has(identity)) throw new OperationRefusalError(409, "INVENTORY_OUTPUT_CONFLICT", "Inventory ownership could not be verified; reopen the vault and repair its ownership records before replacing notes.");
  // An explicit new kind releases the note now; the next index retires its stock's record.
  const demoted = source !== null && explicitlyDemotedStock(source);
  const file = (identity as StockVault).getAbstractFileByPath?.(path);
  if (demoted) markStockFile(identity, file, false);
  let inventory = !!file && stockFiles.get(identity)?.has(file) === true;
  const unreadable = source === null;
  if (source !== null) {
    // A broken kind token can still be legal YAML (for example inventory]). Damaged stock
    // bytes stay protected by the recorded identity they still carry, whatever their path.
    inventory ||= rawFrontmatterBlocks(source).length > 1 || rawFrontmatterDeclaresInventory(source) || !!witnessFor(verifiedStockOwners.get(identity), source, path, file ?? undefined)
      || !demoted && hasStockMetadata(source);
    try {
      const kind = parseInventoryFrontmatterMarkdown(source, path)["molbio-kind"];
      inventory ||= (Array.isArray(kind) ? kind : [kind]).some(value => typeof value === "string" && value.trim().toLowerCase() === "inventory");
    } catch {
      // Declaration recovery above also covers unreadable front matter.
    }
  }
  if (inventory && source !== null && rawFrontmatterBlocks(source).length > 1) {
    throw new OperationRefusalError(409, "INVENTORY_OUTPUT_CONFLICT", `Cannot replace inventory record ${path}. ${STOCK_DETAILS_REPAIR}${hasGitConflict(source) ? ` ${gitConflictVariants(source).refusal ?? "Resolve the conflict before retrying"}.` : ""}`);
  }
  if (inventory && hasGitConflict(source ?? "")) {
    throw new OperationRefusalError(409, "INVENTORY_OUTPUT_CONFLICT", `Cannot replace inventory record ${path}. ${STOCK_DETAILS_REPAIR} ${gitConflictVariants(source ?? "").refusal ?? "Resolve the conflict before retrying"}.`);
  }
  if (inventory) {
    throw new OperationRefusalError(409, "INVENTORY_OUTPUT_CONFLICT", `Cannot replace inventory record ${path} with a non-inventory output; repair molbio-kind, explicitly set another note kind, or choose another output path.`);
  }
  if (unreadable) {
    throw new OperationRefusalError(409, "OUTPUT_UNREADABLE", `Cannot verify whether ${path} is an inventory record; repair the note or choose another output path.`);
  }
}

/** A missing or misspelled kind alone is damage, not evidence that a stock was released. */
function explicitlyDemotedStock(source: string, frontmatter?: Record<string, unknown>): boolean {
  // A new properties block cannot demote stock details displaced below it,
  // including a stock whose own kind was already damaged.
  if (rawFrontmatterDeclaresInventory(source) || rawFrontmatterBlocks(source).length > 1) return false;
  try {
    const kind = (frontmatter ?? parseInventoryFrontmatterMarkdown(source))["molbio-kind"];
    const kinds = Array.isArray(kind) ? kind : [kind];
    return kinds.length > 0 && kinds.every(value => typeof value === "string"
      && value.trim().toLowerCase() !== "inventory"
      && NOTEBOOK_KIND_ORDER.includes(value.trim().toLowerCase() as typeof NOTEBOOK_KIND_ORDER[number]));
  } catch {
    return false;
  }
}

const writeVersions = new WeakMap<object, Map<string, number>>();
const vaultMutationGenerations = new WeakMap<object, number>();
const vaultInvalidationObservers = new WeakMap<object, Set<(path: string) => void>>();
// Shared entries accelerate planning only. Final ownership checks reread every candidate,
// including ordinary notes: external writes can preserve size and mtime without emitting events.
const verifiedNonstocks = new WeakMap<object, Map<string, StockEntry>>();
export const stockRetry=new WeakMap<object,()=>Promise<void>>();
const stockRetryPaths = new WeakMap<object, Set<string>>();
const nonstockListeners = new WeakMap<object, unknown[]>();
type BatchOwnershipSuspensionState = { depth: number; dirtyPaths: Set<string> };
const batchOwnershipSuspensions = new WeakMap<object, BatchOwnershipSuspensionState>();

async function reconcileDirtyInventoryOwnershipPaths(identity: object, dirtyPaths: readonly string[]): Promise<void> {
  if (!dirtyPaths.length || !durableOwnershipVaults.has(identity)) return;
  const live = identity as StockVault;
  const retry = stockRetryPaths.get(identity);
  try {
    const roots = vaultExportRoots({
      vault: {
        getMarkdownFiles: () => [...(live.getMarkdownFiles?.() ?? [])],
        getAbstractFileByPath: live.getAbstractFileByPath?.bind(live),
      },
    });
    await withStockOwnership(identity, async (owners) => {
      let sliceStarted = performance.now();
      for (const path of dirtyPaths) {
        if (performance.now() - sliceStarted >= 8) {
          await new Promise<void>(resolve => setTimeout(resolve, 0));
          sliceStarted = performance.now();
        }
        if (path === OWNERSHIP_PATH || isInventoryReservedNamespacePath(path)) continue;
        const file = live.getAbstractFileByPath?.(path);
        if (!file || "children" in file) continue;
        if (ignoredTeamSnapshot(identity, path, file, owners, roots)) continue;
        if (!STOCK_TEXT_FILE.test(path) && !lookupFor(owners).paths.has(path)) continue;
        let source: string | undefined;
        try { source = await readStockBytes(live, file); }
        catch { retry?.add(path); continue; }
        if (typeof source !== "string" || live.getAbstractFileByPath?.(path) !== file) continue;
        if (!ID_LINE.test(rawFrontmatterBlock(source) ?? "")) continue;
        // The next index retires the record of an explicitly demoted stock.
        if (!explicitlyDemotedStock(source)) {
          const witness = witnessFor(owners, source, path, file);
          if (witness) {
            await moveWitness(identity, owners, witness, path);
            markStockFile(identity, file, true);
          }
          try {
            const fm = parseInventoryFrontmatterMarkdown(source, path);
            assertStrictInventoryLocation(fm, path);
            parseInventoryItemMarkdown(source, path.toLowerCase().endsWith(".md") ? path : `${path}.md`);
            await acceptWitness(identity, owners, source, path, false, file, readInventoryOwnershipClaims(fm, path));
          } catch {
            if (witness) await retainDamagedWitness(identity, owners, source, path, witness, file);
          }
        }
      }
    }, true);
  } catch {
    // Background indexing is best effort. Writes verify ownership again.
  }
}

/**
 * Suspend per-file background ownership persistence while a batch writes many
 * stock notes, preserving immediate version invalidation and reconciling dirty
 * paths into `_molbio/inventory-ownership.json` in a single pass on exit.
 */
export async function withBatchInventoryOwnershipSuspension<T>(vaultObject: object, run: () => Promise<T>): Promise<T> {
  const identity = vaultPathLockIdentity(vaultObject);
  let state = batchOwnershipSuspensions.get(identity);
  if (!state) {
    state = { depth: 0, dirtyPaths: new Set<string>() };
    batchOwnershipSuspensions.set(identity, state);
  }
  state.depth++;
  try {
    return await run();
  } finally {
    state.depth--;
    if (state.depth === 0) {
      const dirty = [...state.dirtyPaths];
      state.dirtyPaths.clear();
      if (batchOwnershipSuspensions.get(identity) === state) {
        batchOwnershipSuspensions.delete(identity);
      }
      if (dirty.length > 0 && durableOwnershipVaults.has(identity)) {
        await reconcileDirtyInventoryOwnershipPaths(identity, dirty);
      }
    }
  }
}

function nonstockIndex(vault: object): Map<string, StockEntry> {
  const identity = vaultPathLockIdentity(vault);
  let entries = verifiedNonstocks.get(identity);
  if (!entries) {
    entries = new Map();
    verifiedNonstocks.set(identity, entries);
    const retry=new Set<string>(),latest=new Map<string,object>(),live=identity as StockVault;
    stockRetryPaths.set(identity, retry);
    stockRetry.set(identity,async()=>{for(const path of [...retry])if(retry.delete(path)){
      const file=live.getAbstractFileByPath?.(path);if(file)await changed("modify",file);
    }});
    const changed = async (event: string, file: StockFile, oldPath?: string) => {
      // A stock renamed while its read was failing is retried under its new path.
      if (retry.delete(oldPath??file.path) && event === "rename") retry.add(file.path);
      invalidateInventoryStockIndex(identity, file.path);
      if (oldPath) invalidateInventoryStockIndex(identity, oldPath);
      if (event === "delete") {
        batchOwnershipSuspensions.get(identity)?.dirtyPaths.delete(file.path);
        markStockFile(identity, file, false);
      }
      if (event === "delete" && /\.md$/i.test(file.path)
        && teamInventoryAccessMode(identity) === "authority" && !isTeamInventoryKnownStockPath(identity, file.path)) {
        await withStockOwnership(identity, async owners => {
          for (const owner of owners.values()) if (owner.path === file.path && !owner.pending)
            for (const held of live.getMarkdownFiles?.() ?? []) if (isTeamInventoryKnownStockPath(identity, held.path)) try {
              const text = await readStockBytes(live, held);
              if (text && normalizeInventoryIdentity(parseInventoryItemMarkdown(text, held.path).id) === normalizeInventoryIdentity(owner.id)) {
                await acceptWitness(identity, owners, text, held.path, false, held); break;
              }
            } catch {
              // Another known path may still contain the matching stock.
            }
        }, true).catch(() => {});
      }
      // A rename moves only the path hint; bytes decide which stock a witness protects.
      if (event === "rename" && oldPath && oldPath !== OWNERSHIP_PATH && file.path !== OWNERSHIP_PATH) {
        const suspension = batchOwnershipSuspensions.get(identity);
        if (suspension && suspension.depth > 0 && suspension.dirtyPaths.delete(oldPath)) {
          suspension.dirtyPaths.add(file.path);
        }
        const from = oldPath, to = file.path;
        void withStockOwnership(identity, async (owners) => {
          for (const owner of owners.values()) for (const claims of [owner, ...owner.previous ?? []]) {
            if (claims.path === from || claims.path.startsWith(from + "/")) await moveWitness(identity, owners, claims, to + claims.path.slice(from.length));
          }
        }, durableOwnershipVaults.has(identity)).catch(() => {});
      }
      if (durableOwnershipVaults.has(identity) && (event === "modify" || event === "create")
        && file.path !== OWNERSHIP_PATH && !isInventoryReservedNamespacePath(file.path) && !("children" in file)) {
        const suspension = batchOwnershipSuspensions.get(identity);
        if (suspension && suspension.depth > 0) {
          suspension.dirtyPaths.add(file.path);
          return;
        }
        const path = file.path;
        // Only the newest read of a path may queue it again, so a late failure does not requeue a recorded stock.
        const turn = {}; latest.set(path, turn);
        // Every stock has a witness, so the file is large: only text with an id line takes the ownership lock.
        try {
          const roots = vaultExportRoots({vault:{getMarkdownFiles:()=>[...live.getMarkdownFiles?.()??[]],getAbstractFileByPath:live.getAbstractFileByPath?.bind(live)}});
          if (ignoredTeamSnapshot(identity, path, file, verifiedStockOwners.get(identity), roots)) return;
          if (!STOCK_TEXT_FILE.test(path) && ![...verifiedStockOwners.get(identity)?.values() ?? []].some(owner => [owner, ...owner.previous ?? []].some(candidate => candidate.path === path))) return;
          let peek: unknown;
          try { peek = await readStockBytes(live, file); } catch { if (latest.get(path) === turn) retry.add(path); return; }
          if (typeof peek === "string" && !ID_LINE.test(rawFrontmatterBlock(peek) ?? "")) return;
          await withStockOwnership(identity, async (owners) => {
            if (live.getAbstractFileByPath?.(path) !== file) return;
            let source: string | undefined;
            try { source = await readStockBytes(live, file); }
            catch { if (latest.get(path) === turn) retry.add(path); return; }
            if (typeof source !== "string" || live.getAbstractFileByPath?.(path) !== file) return;
            // The next index retires the record of an explicitly demoted stock.
            if (!explicitlyDemotedStock(source)) {
              const witness = witnessFor(owners, source, path, file);
              if (witness) {
                await moveWitness(identity, owners, witness, path);
                markStockFile(identity, file, true);
              }
              try {
                assertStrictInventoryLocation(parseInventoryFrontmatterMarkdown(source, path), path);
                parseInventoryItemMarkdown(source, path.toLowerCase().endsWith(".md") ? path : `${path}.md`);
                await acceptWitness(identity, owners, source, path, false, file);
              } catch {
                if (witness) await retainDamagedWitness(identity, owners, source, path, witness, file);
              }
            }
          }, true);
        } catch {
          // Background indexing is best effort. Writes verify ownership again.
        } finally { if (latest.get(path) === turn) latest.delete(path); }
      }
    };
    nonstockListeners.set(identity, ["create", "modify", "delete", "rename"].map(event => live.on?.(event, (file, oldPath) => {
      void changed(event, file, oldPath).catch(error => {
        console.warn("[molbio] Could not refresh inventory ownership after a vault change.", error);
      });
    })).filter(ref => ref !== undefined));
  }
  return entries;
}

/** Detach the per-vault cache when the plugin unloads. */
export function disposeInventoryStockIndex(vault: object): void {
  const identity = vaultPathLockIdentity(vault);
  for (const ref of nonstockListeners.get(identity) ?? []) (identity as StockVault).offref?.(ref);
  stockRetry.delete(identity);
  stockRetryPaths.delete(identity);
  batchOwnershipSuspensions.delete(identity);
  nonstockListeners.delete(identity);
  verifiedNonstocks.delete(identity);
  writeVersions.delete(identity);
  vaultMutationGenerations.delete(identity);
  vaultInvalidationObservers.delete(identity);
  stockFiles.delete(identity);
  verifiedStockOwners.delete(identity);
  durableOwnershipVaults.delete(identity);
  completeOwnership.delete(identity);
  deferredOwnershipVaults.delete(identity);
  deferredVerificationInFlight.delete(identity);
  ownershipFailures.delete(identity);
  ownershipUnverified.delete(identity);
}

/** In-process writes invalidate indexes even if the adapter preserves mtime. */
export function invalidateInventoryStockIndex(vault: object, path: string): void {
  const identity = vaultPathLockIdentity(vault);
  const versions = writeVersions.get(identity) ?? new Map<string, number>();
  versions.set(path, (versions.get(path) ?? 0) + 1);
  verifiedNonstocks.get(identity)?.delete(path);
  writeVersions.set(identity, versions);
  vaultMutationGenerations.set(identity, (vaultMutationGenerations.get(identity) ?? 0) + 1);
  const observers = vaultInvalidationObservers.get(identity);
  if (observers) {
    for (const observer of observers) observer(path);
  }
}

/** Monotonic counter incremented whenever any path in this vault is invalidated. */
export function inventoryStockVaultMutationGeneration(vault: object): number {
  return vaultMutationGenerations.get(vaultPathLockIdentity(vault)) ?? 0;
}

/** Subscribe to per-path stock index invalidations (including vault create/modify/delete/rename events). */
export function observeInventoryStockInvalidations(vault: object, listener: (path: string) => void): () => void {
  const identity = vaultPathLockIdentity(vault);
  // Ensure vault event listeners are attached so external edits trigger invalidations.
  nonstockIndex(identity);
  let observers = vaultInvalidationObservers.get(identity);
  if (!observers) {
    observers = new Set();
    vaultInvalidationObservers.set(identity, observers);
  }
  observers.add(listener);
  return () => {
    observers?.delete(listener);
    if (observers && observers.size === 0 && vaultInvalidationObservers.get(identity) === observers) {
      vaultInvalidationObservers.delete(identity);
    }
  };
}

/** Content-write generation, including adapters whose file stats are unchanged by an event. */
export function inventoryStockFileVersion(vault: object, path: string): number {
  return writeVersions.get(vaultPathLockIdentity(vault))?.get(path) ?? 0;
}

function claimSignature(claims: StockClaims): string {
  return JSON.stringify([claims.id, claims.path, claims.status, claims.barcode ?? "", ...["freezer", "shelf", "box", "well"].map(key => claims.location[key as keyof typeof claims.location] ?? "")]);
}

/** Accept current claims; a full persisted index also settles pending operation intent. */
async function acceptWitness(vault: object, owners: Map<string, StockClaims>, source: string, path: string, settle = false, file?: StockFile, retained?: StockClaims) {
  const claims: StockClaims = { ...(retained ?? readInventoryOwnershipClaims(parseInventoryFrontmatterMarkdown(source, path), path)),
    ...(Number.isFinite(file?.stat?.ctime) ? { ctime: file!.stat!.ctime } : {}) };
  if (!claims.id) return;
  const key = normalizeInventoryIdentity(claims.id), owner = owners.get(key);
  if (owner?.ids?.length) claims.ids = owner.ids;
  // A prepared operation can stop on either side of any stock write. Keep both witnessed
  // forms until a full index settles intent; row checks and events must not rewrite the batch.
  if (!settle && owner?.pending && [owner, ...owner.previous ?? []].some(candidate => claimSignature(candidate) === claimSignature(claims))) return;
  if (owner && await holdsTeamOwner(vault, owner, path)) return;
  setOwner(owners, key, claims);
}

/** A damaged header cannot prove that prior identity evidence was released. Keep every recovered
 * form until a clean stock scan reconciles it, without treating absent records as occupied tubes. */
async function retainDamagedWitness(vault: object, owners: Map<string, StockClaims>, source: string, path: string, witness: StockClaims, file: StockFile) {
  const key = normalizeInventoryIdentity(witness.id), owner = owners.get(key);
  if (!owner) return;
  const recovered = [damagedClaims(source, path, witness), ...sourceClaimVariants(source, path)];
  const ids = [...new Set([...owner.ids ?? [], ...recovered.map(claim => claim.id)]
    .filter(id => !!id && normalizeInventoryIdentity(id) !== key))];
  const variants = new Map((owner.previous ?? []).map(claim => [claimSignature(claim), claim]));
  for (const claim of recovered) {
    const { previous: _previous, pending: _pending, ids: _ids, ...fields } = claim;
    const candidate = { ...fields, id: owner.id, path: claim.path || path,
      ...(Number.isFinite(file.stat?.ctime) ? { ctime: file.stat!.ctime } : {}) };
    if (claimSignature(candidate) !== claimSignature(owner)) variants.set(claimSignature(candidate), candidate);
  }
  const next = { ...owner, ...(ids.length ? { ids } : {}), ...(variants.size ? { previous: [...variants.values()] } : {}),
    ...(owner.path === path && Number.isFinite(file.stat?.ctime) ? { ctime: file.stat!.ctime } : {}) };
  if (JSON.stringify(next) !== JSON.stringify(owner)) setOwner(owners, key, next);
  // A readable template may retain only its parent's well. Record its own ID and current
  // tube fields, so later notes carrying that ID do not inherit the absent parent's tube.
  try {
    const fm = parseInventoryFrontmatterMarkdown(source, path);
    assertStrictInventoryLocation(fm, path);
    const current = readInventoryOwnershipClaims(fm, path);
    if (current.id && normalizeInventoryIdentity(current.id) !== key) {
      const prior = owners.get(normalizeInventoryIdentity(current.id)) ?? witness;
      await acceptWitness(vault, owners, source, path, false, file, { ...current,
        barcode: current.barcode || prior.barcode,
        location: inventoryStockWellKey(current) ? current.location : prior.location });
    }
  } catch { /* Unreadable headers retain all prior evidence above. */ }
}

/** Persist the whole operation's intent before its first stock write. Missing notes reserve nothing.
 * Old claims remain witnessed until a full index reconciles interrupted/rolled-back operations. */
export async function prepareInventoryStockOwnership(vaultObject: object, items: readonly InventoryItem[], verifyOnly = false): Promise<void> {
  if (!items.length) return;
  await ensureDeferredInventoryOwnershipVerified(vaultObject);
  const identity = vaultPathLockIdentity(vaultObject), vault = identity as StockVault;
  await withStockOwnership(identity, async owners => {
    for (const item of items) {
      const claims: StockClaims = { id: item.id, path: item.path, status: item.status, location: { ...item.location }, ...(item.barcode ? { barcode: item.barcode } : {}) };
      const key = normalizeInventoryIdentity(item.id), owner = owners.get(key);
      if (owner?.ids?.length) claims.ids = owner.ids;
      const file = vault.getAbstractFileByPath?.(item.path);
      if (Number.isFinite(file?.stat?.ctime)) claims.ctime = file!.stat!.ctime;
      let previous: StockClaims | undefined;
      if (file) {
        const source = await readStockBytes(vault, file);
        if (typeof source !== "string") throw new InventoryStockOwnershipError(`Cannot read ${item.path} before recording stock protection.`, [item.path]);
        previous = readInventoryOwnershipClaims(parseInventoryFrontmatterMarkdown(source, item.path), item.path);
        if (owner && claimSignature(owner) === claimSignature(claims)
          && [owner, ...owner.previous ?? []].some(candidate => claimSignature(candidate) === claimSignature(previous!))) continue;
        if (normalizeInventoryIdentity(previous.id) !== key || claimSignature(previous) === claimSignature(claims)) previous = undefined;
      } else if (owner && claimSignature(owner) === claimSignature(claims)) continue;
      if (verifyOnly) throw new InventoryStockOwnershipError(`Stock protection changed for ${item.path}; preview the import again before saving.`, [item.path]);
      // A competing plan may name this id at another path before its final duplicate check.
      // Retain all witnessed forms until reconciliation, including earlier unwritten intent.
      const candidates = [previous, ...(owner ? [owner, ...owner.previous ?? []] : [])];
      const retained = new Map<string, StockClaims>();
      for (const candidate of candidates) {
        if (!candidate || normalizeInventoryIdentity(candidate.id) !== key || claimSignature(candidate) === claimSignature(claims)) continue;
        const { pending: _pending, previous: _previous, ...plain } = candidate;
        retained.set(claimSignature(plain), plain);
      }
      setOwner(owners, key, { ...claims, pending: true, ...(retained.size ? { previous: [...retained.values()] } : {}) });
    }
  }, !verifyOnly);
  durableOwnershipVaults.add(identity);
}

/** A recorded stock outside its intact form claims what its current bytes say; only when its front matter
 * cannot be parsed does the record fill the barcode and well the bytes no longer show. */
function damagedClaims(source: string, path: string, witness: StockClaims): StockClaims {
  let read: StockClaims | null;
  try { read = readInventoryOwnershipClaims(parseInventoryFrontmatterMarkdown(source, path), path); }
  catch { read = sourceClaims(source, path); }
  return { ...witness, ...read, id: read?.id || witness.id, path,
    barcode: read?.barcode || witness.barcode,
    location: read && inventoryStockWellKey(read) ? read.location : witness.location,
    quarantined: true };
}

/** Fresh bytes by default; only planning and preview may opt into cache reuse. */
export async function refreshInventoryStockIndex(vaultObject: object, index?: InventoryStockIndex, desired?: InventoryItem, verifyBytes = true, persistOwnership = index === undefined && desired === undefined && verifyBytes): Promise<InventoryStockIndex> {
  if (!(index === undefined && desired === undefined && verifyBytes)) {
    await ensureDeferredInventoryOwnershipVerified(vaultObject);
  }
  // Validation with a supplied index or desired stock is read-only. Direct
  // indexing accepts legacy stocks and persists their protection witnesses.
  const currentIndex = index ?? new InventoryStockIndex();
  if (persistOwnership) durableOwnershipVaults.add(vaultPathLockIdentity(vaultObject));
  return withStockOwnership(vaultObject, async (owners) => {
    const vault = vaultObject as StockVault;
    const nonstocks = nonstockIndex(vaultObject);
    const identity = vaultPathLockIdentity(vaultObject);
    // Namespace classification depends only on the raw path. A refresh can
    // inspect the same path several times, including across bounded retries.
    const reservedPaths = new Map<string, boolean>();
    const isReserved = (path: string): boolean => {
      let reserved = reservedPaths.get(path);
      if (reserved === undefined) {
        reserved = isInventoryReservedNamespacePath(path);
        reservedPaths.set(path, reserved);
      }
      return reserved;
    };
    const read = async (file: StockFile): Promise<{ source: string | null; error?: unknown }> => {
      try {
        const text = await readStockBytes(vault, file);
        return { source: typeof text === "string" ? text : null };
      } catch (error) { return { source: null, error }; }
    };
    for (let rescans = 0; ;) {
      const demotions: { source: string; path: string }[] = [];
      const snapshot = (vault.getMarkdownFiles?.() ?? []).map(file => ({ file, path: file.path,
        reserved: isReserved(file.path),
        stamp: `${file.stat?.mtime}:${file.stat?.size}`,
        version: writeVersions.get(identity)?.get(file.path) ?? 0 }));
      const scanned = new Set(snapshot.filter(({ reserved }) => !reserved).map(({ path }) => path));
      const roots = vaultExportRoots({vault:{getAbstractFileByPath:vault.getAbstractFileByPath?.bind(vault)}}, snapshot.map(({file})=>file));
      let sliceStarted = performance.now();
      for (const { file, path, reserved } of snapshot) {
        // The byte-level ownership check must inspect every note, but a vault
        // adapter can resolve reads synchronously. Yield between bounded batches
        // so the saving state and other input can paint during a cold scan.
        if (performance.now() - sliceStarted >= 8) {
          await new Promise<void>(resolve => setTimeout(resolve, 0));
          sliceStarted = performance.now();
        }
        if (reserved) continue;
        if (ignoredTeamSnapshot(identity, path, file, owners, roots)) { currentIndex.delete(path); nonstocks.delete(path); continue; }
        const stamp = `${file.stat?.mtime}:${file.stat?.size}`;
        const version = writeVersions.get(vaultPathLockIdentity(vaultObject))?.get(path) ?? 0;
        const cached = currentIndex.get(path) ?? nonstocks.get(path);
        // Re-read an apparent owner as well: stale cache data cannot authorize a collision.
        const owns = !verifyBytes && desired && cached?.claims && (normalizeInventoryIdentity(cached.claims.id) === normalizeInventoryIdentity(desired.id)
          || (desired.barcode && barcodeIdentity(cached.claims.barcode) === barcodeIdentity(desired.barcode))
          || (inventoryStockWellKey(desired) && inventoryStockWellKey(cached.claims) === inventoryStockWellKey(desired)));
        if (!verifyBytes && cached && typeof file.stat?.mtime === "number" && cached.file === file && cached.stamp === stamp && cached.version === version && !owns) {
          if (!currentIndex.has(path)) currentIndex.set(path, cached);
          continue;
        }
        const { source, error: readError } = await read(file);
        // Only the parse is reusable. A second writer may change a note without
        // changing its stats or delivering an event. Read its bytes every time,
        // and reconcile the witness even when the valid stock is unchanged.
        if (verifyBytes && !persistOwnership && source !== null && cached?.source === source
          && cached.item && cached.claims && !cached.unreadable && cached.file === file
          && cached.version === version && cached.stamp === stamp && parsedStockEntries.has(cached)
          && owners.get(normalizeInventoryIdentity(cached.claims.id))?.path === path) {
          await acceptWitness(identity, owners, source, path, false, file, cached.claims);
          markStockFile(identity, file, true);
          continue;
        }
        const entry = await classifyStockMarkdownEntry(
          identity,
          owners,
          currentIndex,
          file,
          path,
          stamp,
          version,
          source,
          readError,
          persistOwnership,
          demotions,
        );
        currentIndex.set(path, entry);
        if (entry.item) parsedStockEntries.add(currentIndex.get(path)!);
        if (!entry.item && !entry.unreadable) nonstocks.set(path, entry);
        else nonstocks.delete(path);
      }
      // A note renamed, deleted or replaced while it was read leaves a stale entry: read again.
      const live = vault.getMarkdownFiles?.() ?? [];
      const moved = snapshot.filter(({ file, path }) => file.path !== path && (vault.getAbstractFileByPath?.(file.path) === file || live.includes(file)));
      for (const { file } of moved) {
        // A stock moved out of Markdown keeps its witness: follow it to the new path.
        const claims = [...currentIndex.values()].find(entry => entry.file === file)?.claims;
        const owner = claims && owners.get(normalizeInventoryIdentity(claims.id));
        const witness = owner && ([owner, ...owner.previous ?? []].find(candidate => claimSignature(candidate) === claimSignature(claims)) ?? owner);
        if (witness && !file.path.endsWith(".md")) await moveWitness(identity, owners, witness, file.path);
      }
      // Adapters that build a new file object per lookup must not rescan forever.
      const replaced = snapshot.some(({ file, path }) => file.path === path && vault.getAbstractFileByPath?.(path) && vault.getAbstractFileByPath(path) !== file);
      if (moved.length || replaced && ++rescans < 3) continue;
      const present = new Set(live.map(file => file.path));
      // Outside moves and restores may have no rename/create event, and the old hint may still be .md.
      // Rediscover witnessed identities in text files and at hints; adapters without getFiles can still follow hints.
      const hints = new Set([...owners.values()].flatMap(owner => [owner.path, ...owner.previous?.map(candidate => candidate.path) ?? []]));
      const candidates = owners.size ? vault.getFiles?.() ?? [...hints].flatMap(hint => {
        const file = vault.getAbstractFileByPath?.(hint);
        return file ? [file] : [];
      }) : [];
      for (const file of candidates) {
        const hint = file.path;
        if (present.has(hint) || hint === OWNERSHIP_PATH || isReserved(hint) || "children" in file) continue;
        if (ignoredTeamSnapshot(identity, hint, file, owners, roots)) continue;
        // Attachments are never stocks: a vault of papers and gel images is not read for every stock write.
        // A copy can satisfy an owner's Markdown hint while the original tube is in a text
        // file. Discover both; unchanged ordinary text exports use the negative cache below.
        if (!hints.has(hint) && !STOCK_TEXT_FILE.test(hint)) continue;
        const stamp = `${file.stat?.ctime}:${file.stat?.mtime}:${file.stat?.size}`;
        const version = writeVersions.get(identity)?.get(hint) ?? 0;
        const cached = nonstocks.get(hint);
        if (!hints.has(hint) && cached?.file === file && typeof file.stat?.mtime === "number" && cached.stamp === stamp && cached.version === version) continue;
        const { source } = await read(file);
        if (file.path !== hint || vault.getAbstractFileByPath && vault.getAbstractFileByPath(hint) !== file) continue;
        if (source !== null && explicitlyDemotedStock(source)) { demotions.push({ source, path: hint }); markStockFile(identity, file, false); continue; }
        const witness = source === null ? [...owners.values()].flatMap(owner => [owner, ...owner.previous ?? []]).find(owner => owner.path === hint) : witnessFor(owners, source, hint, file);
        if (!witness) {
          if (source !== null) nonstocks.set(hint, { file, stamp, version, item: null });
          continue;
        }
        let item: InventoryItem | null = null;
        let claims: StockClaims = source === null ? { ...witness, path: hint, quarantined: true } : damagedClaims(source, hint, witness);
        let reason = source === null ? "the stock note could not be read" : "Stock is stored outside Markdown; restore its .md extension and repair its stock details before editing";
        try {
          if (source !== null && hasGitConflict(source)) {
            throw new Error(`${hint} has a Git conflict; ${gitConflictVariants(source).refusal ?? "resolve the conflict before editing stock details"}.`);
          }
          assertStrictInventoryLocation(parseInventoryFrontmatterMarkdown(source ?? "", hint), hint);
          if (hint.toLowerCase().endsWith(".md")) {
            item = parseInventoryItemMarkdown(source ?? "", hint);
            claims = item;
          }
          if (source !== null) {
            // A text stock can be read cleanly under the same schema even though actions require Markdown.
            parseInventoryItemMarkdown(source, hint.toLowerCase().endsWith(".md") ? hint : `${hint}.md`);
            await acceptWitness(identity, owners, source, hint, persistOwnership, file);
          }
        } catch (error) {
          reason = error instanceof Error ? error.message : String(error);
          if (source !== null) await retainDamagedWitness(identity, owners, source, hint, witness, file);
        }
        present.add(hint);
        await moveWitness(identity, owners, witness, hint);
        markStockFile(identity, file, true);
        currentIndex.set(hint, { file, stamp: "", version: 0, item, source, claims,
          alternateClaims: item || source === null ? undefined : sourceClaimVariants(source, hint).map(claim => ({ ...claim, quarantined: true })),
          unreadable: item ? undefined : { path: hint, rawId: witness.id, readFailure: source === null || hasGitConflict(source) && !!gitConflictVariants(source).refusal, reason } });
      }
      for (const path of currentIndex.keys()) if (!present.has(path)) currentIndex.delete(path);
      for (const path of nonstocks.keys()) if (!present.has(path) && !vault.getAbstractFileByPath?.(path)) nonstocks.delete(path);
      // An explicit new kind on the stock's own note (at its recorded path) releases its record, unless
      // another note is still that stock. A demoted copy elsewhere releases nothing: the stock may be in the trash.
      for (const { source, path } of owners.size ? demotions : []) {
        // A demotion changes an owner only at its current or previous path.
        // Avoid re-parsing the many ordinary notes outside those paths.
        if (!lookupFor(owners).paths.has(path)) continue;
        if (performance.now() - sliceStarted >= 8) {
          await new Promise<void>(resolve => setTimeout(resolve, 0));
          sliceStarted = performance.now();
        }
        const witness = recordedStock(owners, source, path, vault.getAbstractFileByPath?.(path) ?? undefined);
        const key = normalizeInventoryIdentity(witness?.id ?? sourceClaims(source, path)?.id);
        const owner = key && owners.get(key);
        const aliases = new Set(owner ? [owner.id, ...owner.ids ?? []].map(normalizeInventoryIdentity) : []);
        if (owner && ![...currentIndex].some(([other, entry]) => other !== path && entry.claims?.id && aliases.has(normalizeInventoryIdentity(entry.claims.id)))) {
          if (owner.path === path) setOwner(owners, key);
          else if (owner.previous?.some(candidate => candidate.path === path)) {
            setOwner(owners, key, { ...owner, previous: owner.previous.filter(candidate => candidate.path !== path) });
          }
        }
      }
      // Yielding lets vault events run during the scan. Retry rather than
      // authorizing a write from a snapshot that visibly changed while read.
      const livePaths = new Set((vault.getMarkdownFiles?.() ?? []).filter(file => !isReserved(file.path)).map(file => file.path));
      const changed = scanned.size !== livePaths.size || [...scanned].some(path => !livePaths.has(path))
        || snapshot.some(({ file, path, reserved, stamp, version }) => !reserved
          && (stamp !== `${file.stat?.mtime}:${file.stat?.size}` || version !== (writeVersions.get(identity)?.get(path) ?? 0)));
      if (changed) {
        if (++rescans >= 3) throw new Error("Inventory notes kept changing during the ownership check. Retry after they settle.");
        continue;
      }
      // Absence cannot distinguish permanent deletion from trash or a sync move. Retain witnesses
      // until explicit demotion; missing files have no index entry and reserve no barcode or well.
      if (persistOwnership) {
        completeOwnership.add(identity);
        deferredOwnershipVaults.delete(identity);
      }
      return currentIndex;
    }
  }, persistOwnership);
}

async function classifyStockMarkdownEntry(
  identity: object,
  owners: Map<string, StockClaims>,
  currentIndex: InventoryStockIndex,
  file: StockFile,
  path: string,
  stamp: string,
  version: number,
  source: string | null,
  readError: unknown,
  persistOwnership: boolean,
  demotions: { source: string; path: string }[],
): Promise<StockEntry> {
  let item: InventoryItem | null = null;
  let claims: StockClaims | undefined;
  let unreadable: UnreadableStockNote | undefined;
  let alternateClaims: StockClaims[] | undefined;
  let demoted = false;
  if (source === null) {
    unreadable = inventoryNoteReadFailure(file, currentIndex.metadata, readError);
    // Unreadable bytes cannot name their identity; the hint is the only evidence left.
    let metadataClaims: StockClaims[] = [];
    try {
      const fm = (currentIndex.metadata?.getFileCache?.(file as never) as { frontmatter?: Record<string, unknown> } | undefined)?.frontmatter;
      if (fm) metadataClaims = [readInventoryOwnershipClaims(fm, path)];
    } catch { /* Unknown cache remains subject to the existing unreadable-note refusal. */ }
    const hinted = recordedClaims(owners, metadataClaims, path, file) ?? lookupFor(owners).paths.get(path)?.[0];
    if (hinted) {
      claims = { ...hinted, quarantined: true };
      unreadable.ordinary = false;
    }
  } else {
    let declaresInventory = false;
    let frontmatter: Record<string, unknown> | undefined;
    const witness = witnessFor(owners, source, path, file);
    if (witness) await moveWitness(identity, owners, witness, path);
    // MolBio stock metadata remains identity evidence, including copied templates.
    const adopted = !witness && hasStockMetadata(source) && !explicitlyDemotedStock(source);
    try {
      if (hasGitConflict(source) && (witness || adopted || rawFrontmatterDeclaresInventory(source) || rawFrontmatterBlocks(source).length > 1)
        && (rawFrontmatterBlocks(source).length < 2 || gitConflictVariants(source).refusal)) {
        const limit = gitConflictVariants(source).refusal;
        throw new Error(`${path}: ${limit ? `${limit}. ` : ""}${STOCK_DETAILS_REPAIR}${limit ? "" : " Resolve the conflict before retrying."}`);
      }
      if (rawFrontmatterBlocks(source).length > 1) {
        throw new Error(`${path}: ${STOCK_DETAILS_REPAIR}${hasGitConflict(source) ? " Resolve the conflict before retrying." : ""}`);
      }
      const parsed = parseInventoryDocument(source, path);
      const fm = frontmatter = parsed.frontmatter;
      const kinds = Array.isArray(fm["molbio-kind"]) ? fm["molbio-kind"] : [fm["molbio-kind"]];
      declaresInventory = kinds.some(kind => typeof kind === "string" && kind.trim().toLowerCase() === "inventory");
      if (declaresInventory) {
        claims = readInventoryOwnershipClaims(fm, path);
        // Keep the known claims even when a location field cannot be read.
        assertStrictInventoryLocation(fm, path);
        item = parsed.readItem();
      } else if (rawFrontmatterDeclaresInventory(source) || witness || adopted) {
        // The bytes name the barcode and well the stock holds now; its record may predate them.
        assertStrictInventoryLocation(fm, path);
        claims = witness ? damagedClaims(source, path, witness) : { ...(sourceClaims(source, path) ?? readInventoryOwnershipClaims(fm, path)), quarantined: true };
        if (adopted && claims.id) setOwner(owners, normalizeInventoryIdentity(claims.id), { ...claims, ...(Number.isFinite(file.stat?.ctime) ? { ctime: file.stat!.ctime } : {}) });
        alternateClaims = sourceClaimVariants(source, path).map(value => ({ ...value, quarantined: true }));
        unreadable = { path: path, rawId: claims.id || null, reason: rawFrontmatterDeclaresInventory(source)
          ? "Inventory kind declaration is damaged; repair molbio-kind before editing"
          : `molbio-kind is not inventory, but this note has ${witness ? `stock ${witness.id}'s identity` : "MolBio's stock metadata"}; add molbio-kind: inventory, or set another note kind` };
      }
    } catch (error) {
      // A damaged terminal record cannot establish that its tube was released.
      if (claims) claims.quarantined = true;
      // Unreadable notes retain any recorded identity or stock metadata they still carry.
      const declares = declaresInventory || rawFrontmatterDeclaresInventory(source) || rawFrontmatterBlocks(source).length > 1;
      if (declares || witness || adopted) {
        // Keep every readable identity variant and the prior witness until repair.
        claims ??= witness ? damagedClaims(source, path, witness) : sourceClaims(source, path) ?? undefined;
        alternateClaims = [...sourceClaimVariants(source, path), ...witness ? [{ ...witness,
          ...hasGitConflict(source) && !witness.location.box ? { unknownBox: true } : {} }] : []].map(value => ({ ...value, path, quarantined: true }));
        if (claims) claims = { ...claims, quarantined: true };
        unreadable = { path: path, reason: error instanceof Error ? error.message : String(error), rawId: sourceClaims(source, path)?.id || null, locationField: error instanceof InventoryStockLocationError ? error.field : undefined,
          readFailure: hasGitConflict(source) && !!gitConflictVariants(source).refusal };
      }
    }
    if (item) await acceptWitness(identity, owners, source, path, persistOwnership, file, claims);
    else {
      demoted = explicitlyDemotedStock(source, frontmatter);
      if (witness && claims && !demoted) {
        // A readable edit retains the current tube evidence for a later move or restore.
        // Duplicate-key YAML never replaces a prior verified record.
        await retainDamagedWitness(identity, owners, source, path, witness, file);
      } else if (demoted) demotions.push({ source, path });
    }
  }
  const tokens = unreadable && source ? damagedPropertyValues(source) : [];
  const entry: StockEntry = { file, stamp, version, item, alternateClaims, tokens, source: claims || unreadable ? source : undefined, claims, unreadable };
  // Outside damage keeps a verified stock file protected; only an explicit new kind releases it.
  if (item || claims || unreadable && !unreadable.ordinary) markStockFile(identity, file, true);
  else if (demoted) markStockFile(identity, file, false);
  return entry;
}

/**
 * Incrementally refresh only the specified dirty paths in an already-verified
 * stock index, reading fresh vault bytes for each affected note in O(|paths|).
 */
export async function refreshInventoryStockIndexPaths(
  vaultObject: object,
  index: InventoryStockIndex,
  paths: Iterable<string>,
): Promise<void> {
  const uniquePaths = [...new Set(paths)].filter(path => path && path !== OWNERSHIP_PATH && !isInventoryReservedNamespacePath(path));
  if (uniquePaths.length === 0) return;
  // A moved stock remains protected even if its destination is no longer
  // Markdown. Only the full scan follows ownership witnesses through backups.
  if (uniquePaths.some(path => !/\.md$/i.test(path) && STOCK_TEXT_FILE.test(path)
    || index.get(path)?.claims && !(vaultObject as StockVault).getAbstractFileByPath?.(path))) {
    await refreshInventoryStockIndex(vaultObject, index, undefined, true);
    return;
  }
  await ensureDeferredInventoryOwnershipVerified(vaultObject);
  const identity = vaultPathLockIdentity(vaultObject);
  const vault = vaultObject as StockVault;
  const nonstocks = nonstockIndex(vaultObject);
  await withStockOwnership(vaultObject, async (owners) => {
    const roots = teamInventoryAccessMode(identity) === "single"
      ? undefined
      : vaultExportRoots({
          vault: {
            getMarkdownFiles: () => [...(vault.getMarkdownFiles?.() ?? [])],
            getAbstractFileByPath: vault.getAbstractFileByPath?.bind(vault),
          },
        });
    const demotions: { source: string; path: string }[] = [];
    for (const path of uniquePaths) {
      const file = vault.getAbstractFileByPath?.(path);
      if (!file || "children" in file || !path.toLowerCase().endsWith(".md")) {
        index.delete(path);
        nonstocks.delete(path);
        continue;
      }
      if (ignoredTeamSnapshot(identity, path, file, owners, roots)) {
        index.delete(path);
        nonstocks.delete(path);
        continue;
      }
      let source: string | null = null;
      let readError: unknown;
      try {
        const text = await readStockBytes(vault, file);
        source = typeof text === "string" ? text : null;
      } catch (error) {
        readError = error;
      }
      const stamp = `${file.stat?.mtime}:${file.stat?.size}`;
      const version = writeVersions.get(identity)?.get(path) ?? 0;
      const entry = await classifyStockMarkdownEntry(
        identity,
        owners,
        index,
        file,
        path,
        stamp,
        version,
        source,
        readError,
        false,
        demotions,
      );
      index.set(path, entry);
      if (!entry.item && !entry.unreadable) nonstocks.set(path, entry);
      else nonstocks.delete(path);
    }
  }, false);
}

function hasGitConflict(source: string): boolean {
  const markers = /^(?:<{7}(?: .*)?|={7}|\|{7}(?: .*)?|>{7}(?: .*)?)\r?$/m;
  return markers.test(source) && markers.test(unfencedStockText(source));
}

/** Fenced examples never supply stock fields or conflict markers. */
function unfencedStockText(source: string): string {
  let code: string | undefined;
  return source.split(/\r?\n/).map(line => {
    const marker = /^[ \t]*(`{3,}|~{3,})/.exec(line)?.[1];
    if (code) {
      if (marker && marker[0] === code[0] && marker.length >= code.length && /^[ \t]*$/.test(line.slice(line.indexOf(marker) + marker.length))) code = undefined;
      return "";
    }
    if (marker) { code = marker; return ""; }
    return line;
  }).join("\n");
}

/** Expand coherent conflict sides, including nested and diff3 regions. Bound both stack
 * depth and Cartesian growth; an incomplete recovery must never authorize a free tube. */
function gitConflictVariants(source: string): { sources: string[]; refusal?: string } {
  source = unfencedStockText(source);
  type Frame = { prefix: string[]; sides: string[] };
  const stack: Frame[] = [];
  let current = [""];
  const refuse = (reason: string) => ({ sources: [], refusal: `${reason}; resolve the conflict before editing stock details` });
  for (const line of source.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const marker = /^(<{7}|={7}|\|{7}|>{7})(?: .*)?\r?\n?$/.exec(line)?.[1];
    if (marker === "<<<<<<<") {
      if (stack.length === 4) return refuse("Git conflict nesting exceeds 4 levels");
      stack.push({ prefix: current, sides: [] }); current = [""];
    } else if (marker && stack.length) {
      const frame = stack[stack.length - 1];
      frame.sides.push(...current);
      if (frame.sides.length > 32) return refuse("Git conflict recovery exceeds 32 variants");
      if (marker === ">>>>>>>") {
        stack.pop();
        if (frame.prefix.length * frame.sides.length > 32) return refuse("Git conflict recovery exceeds 32 variants");
        current = frame.prefix.flatMap(prefix => frame.sides.map(side => prefix + side));
      } else current = [""];
    } else if (marker) return refuse("Git conflict markers are incomplete");
    else current = current.map(prefix => prefix + line);
  }
  return stack.length ? refuse("Git conflict markers are incomplete") : { sources: current };
}

function rawFrontmatterBlock(source: string): string | null {
  const blocks = rawFrontmatterBlocks(source);
  return blocks.length ? blocks.join("\n") : null;
}

/** Unfenced stock details belong to the whole note, regardless of YAML shape or prose.
 * A protocol with only a barcode example has no stock identity; code fences are examples. */
type StockBlocks = string[] & { document?: ReturnType<typeof parseDocument> };
const stockBlockCache = new Map<string, StockBlocks>();
function stockDocument(block: string) {
  const cached = rawFrontmatterBlocks(block);
  return cached.document ??= parseDocument(block, { stringKeys: true, logLevel: "silent" });
}

function damagedStockBlock(block: string) {
  const document = stockDocument(block);
  return document.errors.length || document.contents != null && !isMap(document.contents);
}

/** Value reservations use closed properties blocks, never body prose or healthy maps. */
function damagedPropertyValues(source: string): string[] {
  const text = unfencedStockText(source.replace(/^\uFEFF/gm, ""));
  const blocks = text.split(/^[ \t]*---[ \t]*(?:\n|$)/m);
  if (blocks.length < 3 || !blocks[0] && !damagedStockBlock(blocks[1])) return [];
  return blocks.slice(1, -1).filter((block, index) => index % 2 === 0 && damagedStockBlock(block)).map(block => block
    .replace(/"(?:\\[\s\S]|[^"\\])*"/g, quoted => String(parseDocument(quoted).toJS())).replace(/\s+/g, " "));
}

function rawFrontmatterBlocks(source: string): StockBlocks {
  const cached = stockBlockCache.get(source);
  if (cached) return cached;
  const blocks = scanStockBlocks(source);
  // Cache recovery work only, by exact freshly read bytes; never ownership or file metadata.
  // Keep at most 64 inputs of 32K characters; leave larger notes uncached.
  if (source.length <= 32_768) {
    if (stockBlockCache.size >= 64) stockBlockCache.clear();
    stockBlockCache.set(source, blocks);
  }
  return blocks;
}

function scanStockBlocks(source: string): string[] {
  const text = source.replace(/^\uFEFF/gm, "");
  const signals = /(?:^[ \t]*|[,{][ \t]*)["']?(?:id|molbio_id|molbio-id|inventoryId|uid|barcode|qr|qrCode|qr_code|location|freezer|shelf|box|well|position|slot|molbio-kind|molbio-knd)["']?[ \t]*:/m;
  const opening = /^---[ \t]*\r?\n/.exec(text);
  if (opening) {
    const rest = text.slice(opening[0].length), closing = /^---[ \t]*(?:\r?\n|$)/m.exec(rest);
    // Ordinary one-header notes need no body scan beyond detecting a possible property key.
    if (closing && !signals.test(rest.slice(closing.index + closing[0].length))) return [rest.slice(0, closing.index)];
  }
  const identity = /(?:^[ \t]*|[,{][ \t]*)["']?(?:id|molbio_id|molbio-id|inventoryId|uid)["']?[ \t]*:/m;
  const stockKind = /(?:^[ \t]*|[,{][ \t]*)["']?molbio-k(?:ind|nd)["']?[ \t]*:[ \t]*[["' \t]*inventory\b/im;
  const record = /(?:^[ \t]*|[,{][ \t]*)["']?(?:id|molbio_id|molbio-id|inventoryId|uid|barcode|qr|qrCode|qr_code|box|well|position|slot)["']?[ \t]*:/m;
  const blocks: string[] = [];
  let lines: string[] = [];
  const flush = () => {
    const block = lines.join("\n"); lines = [];
    if (signals.test(block)) blocks.push(block);
  };
  for (const line of unfencedStockText(text).split("\n")) {
    if (/^[ \t]*---[ \t]*$/.test(line)) flush();
    else lines.push(line);
  }
  flush();
  if (blocks.length < 2) return blocks;
  // A kind-only protocol header does not turn a quoted barcode or packaging box into a stock.
  // Once either block carries a record identity, every later signal is retained, without
  // guessing whether the scientist intended an example.
  const first = blocks[0];
  return record.test(first) || blocks.filter(block => record.test(block)).length > 1
    || blocks.slice(1).some(block => identity.test(block) || stockKind.test(block)) ? blocks : [first];
}

/** True when the note's front matter says `molbio-kind: inventory`, even if the rest does not parse. */
export function rawFrontmatterDeclaresInventory(source: string): boolean {
  // An unfenced example is ordinary unless a recorded signal identifies it; sourceClaims can
  // still recover a known stock after both fences disappear.
  if (!/^---[ \t]*(?:\r?\n|$)/m.test(source.replace(/^\uFEFF/, ""))) return false;
  const block = rawFrontmatterBlock(source);
  if (block === null) return false;
  // Recover decoded keys, block/flow lists, folded strings and aliases even
  // when a different property is damaged. Inspect every duplicate declaration.
  const document = stockDocument(block);
  const declares = (node: unknown): boolean => {
    const resolved = isAlias(node) ? node.resolve(document) : node;
    return isScalar(resolved) ? typeof resolved.value === "string" && resolved.value.trim().toLowerCase() === "inventory"
      : isSeq(resolved) && resolved.items.some(item => {
        const value = isAlias(item) ? item.resolve(document) : item;
        return isScalar(value) && typeof value.value === "string" && value.value.trim().toLowerCase() === "inventory";
      });
  };
  if (isMap(document.contents) && document.contents.items.some(pair =>
    isScalar(pair.key) && pair.key.value === "molbio-kind" && declares(pair.value))) return true;
  const quotedLines = new Set<number>();
  if (isMap(document.contents)) for (const pair of document.contents.items) {
    const node = pair.value;
    if (isScalar(pair.key) && pair.key.value === "molbio-kind" && pair.key.range && isScalar(node)
      && (node.type === "QUOTE_DOUBLE" || node.type === "QUOTE_SINGLE") && node.range
      && !parseDocument(block.slice(node.range[0], node.range[1]), { logLevel: "silent" }).errors.length) {
      quotedLines.add(block.slice(0, pair.key.range[0]).split(/\r?\n/).length - 1);
    }
  }
  return block.split(/\r?\n/).some((line, index) => {
    if (quotedLines.has(index)) return false;
    const field = line.match(/^(?:molbio-kind|"molbio-kind"|'molbio-kind')(?:\s*:\s*|\s+)(.*?)\s*$/);
    if (!field) return false;
    const value = field[1].trim();
    // A complete quoted scalar retains its type, even if another property
    // is malformed. In particular "[inventory]" is ordinary text, not a list.
    const parsed = parseDocument(value, { logLevel: "silent" });
    if (!parsed.errors.length && isScalar(parsed.contents) && parsed.contents.type !== "PLAIN") {
      return parsed.contents.value === "inventory";
    }
    // Recover a clearly damaged inventory token, including an unmatched
    // quote/bracket or stray list punctuation, without matching inventory-guide.
    return /^[["'\s]*inventory[\]\s,"']*(?:#.*)?$/i.test(value);
  });
}

// The id keys in the order the inventory parser reads them.
const ID_KEYS = ["id", "molbio_id", "molbio-id", "inventoryId", "uid"];
const BARCODE_KEYS = ["barcode", "qr", "qrCode", "qr_code"];
const ID_LINE = /^["']?(?:id|molbio_id|molbio-id|inventoryId|uid)["']?\s*:/m;
/** Text files a stock can be moved to (Markdown, text, no extension, backups); never an attachment. */
const STOCK_TEXT_FILE = /(?:^|\/)(?:[^/.]+|[^/]*\.(?:md|markdown|txt|text|bak|old|orig)|[^/]*~)$/i;

/** The stock id and claims these bytes parse to, read as the inventory parser reads them (`id: 0042` is 42).
 * Front matter that does not parse is read leniently, then by its id lines in the parser's key order. */
function sourceClaims(source: string, path: string): StockClaims | null {
  return sourceClaimVariants(source, path)[0] ?? null;
}

/** Preserve each duplicate identity field: YAML's last-key-wins recovery cannot release a tube. */
function sourceClaimVariants(source: string, path: string, protectedUnit = false): StockClaims[] {
  if (hasGitConflict(source)) {
    const recovered = gitConflictVariants(source);
    if (!recovered.refusal) return uniqueClaims(recovered.sources.flatMap(resolved => sourceClaimVariants(resolved, path, true)));
  }
  const blocks = rawFrontmatterBlocks(source);
  if (blocks.length > 1) {
    const variants = blocks.flatMap(block => sourceClaimVariants(`---\n${block}\n---\n`, path, true));
    // A well-only or box-only fragment still belongs to this note's tube. Reserve all
    // anchored combinations; an independent parse must not detach it from its container.
    return uniqueClaims(variants.flatMap(claim => {
      if (!Object.keys(claim.location).length) return [claim];
      const anchors = variants.filter(base => Object.keys(base.location).length
        && Object.keys(base.location).some(key => !(key in claim.location)));
      return anchors.length ? anchors.map(base => ({
        ...claim, id: claim.id || base.id, location: { ...base.location, ...claim.location },
      })) : [claim];
    }));
  }
  const block = blocks[0];
  if (block === undefined) return [];
  const document = stockDocument(block);
  let fm: Record<string, unknown> = {};
  try {
    const initial: unknown = document.toJS({ maxAliasCount: 50 });
    if (isStockRecord(initial)) fm = initial;
  } catch { /* Recover readable fields individually below. */ }
  preserveInventoryBarcodeYamlText(fm, document);
  const claimsFor = (value: Record<string, unknown>): StockClaims => {
    const claim: StockClaims = readInventoryOwnershipClaims(value, path);
    const direct = value.location;
    const present = direct != null && !(typeof direct === "string" && !direct.trim());
    const location = present && typeof direct === "object" && !Array.isArray(direct) ? direct as Record<string, unknown> : value;
    const box = location.box;
    if (present && (typeof direct !== "object" || Array.isArray(direct))
      || box != null && typeof box !== "string" && !(typeof box === "number" && Number.isFinite(box))) claim.unknownBox = true;
    return claim;
  };
  const variants = [claimsFor(fm)];
  const fields = [...ID_KEYS, ...BARCODE_KEYS, "location", "freezer", "fridge", "shelf", "drawer", "rack", "box", "well", "position", "slot"];
  const retainLocationField = (key: string, value: unknown, base: StockClaims): void => {
    if (!protectedUnit || !fields.includes(key) || ID_KEYS.includes(key) || BARCODE_KEYS.includes(key) || key === "location") return;
    const fragment = claimsFor({ location: { [key]: value } });
    variants.push({ ...base, ...fragment.unknownBox ? { unknownBox: true } : {}, location: { ...base.location, ...fragment.location } });
  };
  let salvaged: Record<string, unknown> | undefined;
  const add = (key: string, value: unknown, base = fm): void => {
    if (salvaged) salvaged[key] = value;
    const aliases = ID_KEYS.includes(key) ? ID_KEYS : BARCODE_KEYS.includes(key) ? BARCODE_KEYS : [];
    variants.push(claimsFor({ ...base, ...Object.fromEntries(aliases.map(alias => [alias, undefined])), [key]: value }));
  };
  const readPairs = (parsed: typeof document, root: unknown = parsed.contents): void => {
    if (isSeq(root)) { return root.items.forEach(node => readPairs(parsed, node)); }
    if (!isMap<unknown, typeof document.contents>(root)) return;
    for (const pair of root.items) {
      if (!isScalar(pair.key) || typeof pair.key.value !== "string" || !fields.includes(pair.key.value)) continue;
      const key = pair.key.value;
      try {
        const node = isAlias(pair.value) ? pair.value.resolve(parsed) : pair.value;
        add(key, (BARCODE_KEYS.includes(key) ? inventoryBarcodeYamlText(node) : undefined) ?? node?.toJSON());
        if (protectedUnit) retainLocationField(key, node?.toJSON(), claimsFor(fm));
        // A conflict may duplicate a field within a block-style location, too.
        if (key === "location" && isMap(node)) for (const part of node.items) {
          if (isScalar(part.key) && typeof part.key.value === "string" && fields.includes(part.key.value)) {
            const value = isAlias(part.value) ? part.value.resolve(parsed) : part.value;
            if (isScalar(value)) {
              add("location", { ...node.toJSON(), [part.key.value]: value.value });
              if (protectedUnit) retainLocationField(part.key.value, value.value, claimsFor({ location: node.toJSON() }));
            }
          }
        }
      } catch { /* Other readable fields and the prior witness still protect this note. */ }
    }
  };
  readPairs(document);
  if (damagedStockBlock(block) || hasGitConflict(source)) {
    // YAML folds conflict markers into the following key. Read the unmarked fields
    // independently as well, retaining both sides rather than YAML's recovered winner.
    const recovered = block.replace(/^(?:<{7}(?: .*)?|={7}|>{7}(?: .*)?)\r?$/gm, "");
    const parsed = stockDocument(recovered);
    try {
      const base: unknown = parsed.toJS({ maxAliasCount: 50 });
      if (isStockRecord(base)) {
        fm = base;
        preserveInventoryBarcodeYamlText(fm, parsed);
      }
    } catch { /* Individual fields below remain usable. */ }
    readPairs(parsed);
    salvaged = {};
    let valueEnd = 0;
    // Inspect unevenly indented keys independently, preserving nested values and
    // scalar text. A damaged plain value must not consume the following claim.
    for (const field of recovered.matchAll(/(?=^([ \t]*)([^\s:#][^\r\n]*:.*(?:\r?\n\1[ \t]+[^\r\n]*)*))/gm)) {
      if (field.index < valueEnd) continue;
      // A pasted list marker does not release a claim. Parse the key/value line
      // independently of its damaged YAML container, but retain value boundaries.
      const line = field[2].replace(/^(?:[-*?][ \t]+)+/, "");
      const offset = field.index + field[1].length + field[2].length - line.length;
      const head = parseDocument(line.split("\n")[0], { logLevel: "silent" });
      const first = isMap(head.contents) ? head.contents.items[0]?.value : null;
      // An empty mapping key owns its indented children, even if a pasted list
      // marker makes those children invalid YAML.
      if (isMap(head.contents) && (first == null || isScalar(first) && first.value == null)) valueEnd = offset + line.length;
      const text = (isMap(first) || isSeq(first)) && first.flow || isScalar(first) && first.type?.startsWith("QUOTE")
        ? recovered.slice(offset) : line;
      const fragment = parseDocument(text.replace(/\t/g, " "), { version: "1.2", logLevel: "silent" });
      readPairs(fragment);
      if (isScalar(first) && first.value != null && first.type === "PLAIN") { readPairs(head); continue; }
      const value = isMap(fragment.contents) ? fragment.contents.items[0]?.value : null;
      if (value?.range && (isMap(value) || isSeq(value) || isScalar(value) && value.type !== "PLAIN")) {
        valueEnd = offset + value.range[1];
      }
    }
    // Combine the independently recovered location fields before dropping fragments.
    variants.push(claimsFor(salvaged));
    // A recovered fragment without a box cannot name a container. Keep identity
    // claims, but do not manufacture an unknown container from partial YAML.
    for (const claim of variants) if (!claim.location.box) claim.location = {};
  }
  if (hasGitConflict(source)) for (const resolved of gitConflictVariants(source).sources) {
    if (resolved !== source) variants.push(...sourceClaimVariants(resolved, path));
  }
  return uniqueClaims(variants);
}

function uniqueClaims(variants: StockClaims[]): StockClaims[] {
  return [...new Map(variants.filter(claim => claim.id || claim.barcode || claim.unknownBox || Object.keys(claim.location).length)
    .map(claim => [claimSignature(claim) + (claim.unknownBox ? ":unknown-box" : ""), claim])).values()];
}

export function inventoryStockIdentityPaths(index: InventoryStockIndex): Map<string, string[]> {
  if (index instanceof InventoryStockIndex) index.ensureAuxiliaryIndexesSynced();
  return index.identities;
}

/** A valid depleted or archived stock no longer holds a tube, so it holds no barcode and no well. A lost
 * stock keeps both: the guide says it may still be somewhere in the freezer. */
const RELEASED_STATUSES: ReadonlySet<string> = new Set(["depleted", "archived"]);

export function inventoryStockHoldsTube(item: { status?: string; quarantined?: boolean } | null | undefined): boolean {
  return !!item && (item.quarantined === true || !RELEASED_STATUSES.has(item.status ?? "in-stock"));
}

function claimedBarcode(item: StockClaims | null | undefined): string {
  return item && inventoryStockHoldsTube(item) ? barcodeIdentity(item.barcode) : "";
}

function claimedWell(item: StockClaims | null | undefined): string | null {
  return item && inventoryStockHoldsTube(item) ? inventoryStockWellKey(item) : null;
}

/** A reactivated tube takes its barcode and well again even if neither cell was edited. */
export function inventoryStockAddsClaims(desired: InventoryItem, previous?: InventoryItem | null): boolean {
  if (!previous || normalizeInventoryIdentity(desired.id) !== normalizeInventoryIdentity(previous.id)) return true;
  const barcode = claimedBarcode(desired), well = claimedWell(desired);
  return (!!barcode && barcode !== claimedBarcode(previous)) || (!!well && well !== claimedWell(previous));
}

/** Missing coordinates in damaged stock details cannot establish that a proposed well is free. */
function reservedLocationOverlaps(existing: StockClaims, desired: InventoryItem): boolean {
  if (!existing.quarantined) return inventoryStockWellKey(existing) === inventoryStockWellKey(desired);
  const keys = ["freezer", "shelf", "box", "well"] as const;
  return keys.some(key => !!existing.location[key]) && keys.every(key => {
    const value = existing.location[key];
    if (!value || key === "box" && existing.unknownBox) return true;
    return key === "well" ? (normalizeInventoryWell(value) ?? value.toUpperCase())
      === (normalizeInventoryWell(desired.location.well ?? "") ?? desired.location.well?.toUpperCase())
      : normalizeInventoryIdentity(value) === normalizeInventoryIdentity(desired.location[key] ?? "");
  });
}

/**
 * Check live stock ownership immediately before create/process while holding the shared lease.
 * `previous` is the stock as it stands now: a write that keeps its barcode or well is not checked for it,
 * so stocks that already share a barcode or well remain editable.
 * Returns the stock notes the check had to skip because they could not be read, so the caller can name them.
 * A skipped note whose id line matches `desired` still refuses: that note may be the other copy of this stock.
 */
export async function assertInventoryStockAvailable(
  vault: object,
  desired: InventoryItem,
  index?: InventoryStockIndex,
  previous?: InventoryItem | null,
  options?: InventoryStockCheckOptions,
): Promise<UnreadableStockNote[]> {
  const current = await refreshInventoryStockIndex(vault, index, desired, true);
  return assertInventoryStockClaimsAvailable(desired, current, previous, options);
}

type PendingFinalIndex = {
  size: number;
  byId: Map<string, Set<string>>;
  byBarcode: Map<string, Set<string>>;
  byWell: Map<string, Set<string>>;
  ambiguousPaths: Set<string>;
};
const pendingFinalIndexes = new WeakMap<ReadonlyMap<string, InventoryItem>, PendingFinalIndex>();

function addPendingPath(map: Map<string, Set<string>>, key: string, path: string): void {
  let paths = map.get(key);
  if (!paths) {
    paths = new Set<string>();
    map.set(key, paths);
  }
  paths.add(path);
}

function pendingFinalIndexFor(pendingFinal: ReadonlyMap<string, InventoryItem>): PendingFinalIndex {
  const cached = pendingFinalIndexes.get(pendingFinal);
  if (cached && cached.size === pendingFinal.size) return cached;
  const built: PendingFinalIndex = {
    size: pendingFinal.size,
    byId: new Map(),
    byBarcode: new Map(),
    byWell: new Map(),
    ambiguousPaths: new Set(),
  };
  for (const [path, item] of pendingFinal) {
    const claims = item as StockClaims;
    const idKey = claims.id ? normalizeInventoryIdentity(claims.id) : "";
    if (idKey) addPendingPath(built.byId, idKey, path);
    else built.ambiguousPaths.add(path);
    if (claims.quarantined || claims.unknownBox) built.ambiguousPaths.add(path);
    if (inventoryStockHoldsTube(claims)) {
      const barcode = barcodeIdentity(claims.barcode);
      if (barcode) addPendingPath(built.byBarcode, barcode, path);
      const well = inventoryStockWellKey(claims);
      if (well) addPendingPath(built.byWell, well, path);
    }
  }
  pendingFinalIndexes.set(pendingFinal, built);
  return built;
}

/** Preview uses the same ownership rules on its planned snapshot; only the lease check authorizes writes. */
export function assertInventoryStockClaimsAvailable(
  desired: InventoryItem,
  current: InventoryStockIndex,
  previous?: InventoryItem | null,
  options?: InventoryStockCheckOptions,
): UnreadableStockNote[] {
  const isPrivateOwner = (path: string): boolean => options?.redactPrivateOwners?.(path, current.get(path)?.source ?? undefined) === true;
  const useFastIndex = current instanceof InventoryStockIndex
    && current.byBarcode instanceof Map
    && current.byWell instanceof Map
    && current.ambiguousOrUnreadablePaths instanceof Set;
  if (useFastIndex) current.ensureAuxiliaryIndexesSynced();
  const skipped = current.unreadableNotes();
  const blocked = skipped.filter(note => note.readFailure && !note.ordinary);
  const unreadableContext = blocked.length ? ` ${describeSkippedStockNotes(blocked, options)}` : "";
  const identity = normalizeInventoryIdentity(desired.id);
  for (const note of skipped) {
    const entry = current.get(note.path);
    const ids = [entry?.claims, ...entry?.alternateClaims ?? []].map(claim => normalizeInventoryIdentity(claim?.id));
    const reviewedRepair = note.path === desired.path && previous?.repairStub === true;
    if (!reviewedRepair && (ids.includes(identity) || note.rawId && normalizeInventoryIdentity(note.rawId) === identity)) {
      if (isPrivateOwner(note.path)) {
        throw new InventoryStockConflictError("id", `Inventory ID "${desired.id}" is already claimed by another stock (private); choose another ID.`, undefined, true, true);
      }
      const visibleBlocked = blocked.map(entry => entry.path).filter(path => !isPrivateOwner(path));
      throw new InventoryStockOwnershipError(`Cannot verify inventory identity for ${note.path}: ${note.reason}${note.path !== desired.path ? `; inventory ID "${desired.id}" would be duplicated` : ""}. Open this note and repair its stock details, then retry.${unreadableContext}`, [...new Set([note.path, ...visibleBlocked])]);
    }
  }
  const copies = current.identities.get(identity) ?? [];
  if (copies.length > 1) {
    if (copies.some(isPrivateOwner)) {
      throw new InventoryStockConflictError("id", `Inventory ID "${desired.id}" is already claimed by another stock (private); choose another ID.`, undefined, false, true);
    }
    throw new InventoryStockConflictError("id", `Inventory ID "${desired.id}" is duplicated in ${copies.length} notes: ${copies.join("; ")}. Remove or merge the copy, then retry.`);
  }
  const barcode = claimedBarcode(desired);
  const well = claimedWell(desired);
  const checkId = identity !== normalizeInventoryIdentity(previous?.id);
  const checkBarcode = !!barcode && barcode !== claimedBarcode(previous);
  const checkWell = !!well && well !== claimedWell(previous);
  const checkEntry = (entry: StockEntry): void => {
    const claimsList = entry.alternateClaims?.length
      ? [entry.claims, ...entry.alternateClaims]
      : entry.claims ? [entry.claims] : [];
    for (const stored of claimsList) {
      if (!stored || stored.path === desired.path) continue;
      const reviewed = !current.pendingSources || current.pendingSources.get(stored.path) === entry.source;
      const existing: StockClaims = reviewed ? current.pendingFinal?.get(stored.path) ?? stored : stored;
      const conflictingId = normalizeInventoryIdentity(existing.id) === identity;
      const conflictingBarcode = inventoryStockHoldsTube(existing) && checkBarcode && barcodeIdentity(existing.barcode) === barcode;
      const conflictingWell = inventoryStockHoldsTube(existing) && checkWell && reservedLocationOverlaps(existing, desired);
      const privateOwner = isPrivateOwner(existing.path);
      if (existing.quarantined && (conflictingId || conflictingBarcode || conflictingWell)) {
        const field = conflictingId ? "id" : conflictingBarcode ? "barcode" : "well";
        if (privateOwner) {
          const subject = conflictingId ? `Inventory ID "${desired.id}"`
            : conflictingBarcode ? `Barcode "${desired.barcode}"` : `Location ${desired.location?.well}`;
          const choice = conflictingId ? "ID" : conflictingBarcode ? "barcode" : "well";
          throw new InventoryStockConflictError(field, `${subject} is already claimed by another stock (private); choose another ${choice}.`, undefined, true, true);
        }
        const reason = entry.unreadable?.reason ?? "stock details cannot be read cleanly";
        const subject = conflictingId ? `Inventory ID "${desired.id}" would be duplicated`
          : conflictingBarcode ? `Barcode "${desired.barcode}" is already used` : `Location ${desired.location?.well} is already occupied`;
        throw new InventoryStockConflictError(field, `${subject} by ${existing.id} (${existing.path}): ${reason}. Open this note and repair its stock details, then retry.${unreadableContext}`, existing, true);
      }
      if (conflictingId) {
        if (privateOwner) {
          throw new InventoryStockConflictError("id", `Inventory ID "${desired.id}" is already claimed by another stock (private); choose another ID.`, undefined, false, true);
        }
        throw new InventoryStockConflictError("id", `Inventory ID "${desired.id}" would be duplicated; it is already used by ${existing.id} (${existing.path}); choose another ID.`);
      }
      if (!inventoryStockHoldsTube(existing)) continue;
      if (checkBarcode && barcodeIdentity(existing.barcode) === barcode) {
        if (privateOwner) {
          throw new InventoryStockConflictError("barcode", `Barcode "${desired.barcode}" is already claimed by another stock (private); choose another barcode.`, undefined, false, true);
        }
        throw new InventoryStockConflictError("barcode", inventoryBarcodeConflictMessage(desired.barcode, existing));
      }
      if (checkWell && inventoryStockWellKey(existing) === well) {
        if (privateOwner) {
          throw new InventoryStockConflictError("well", `Location ${desired.location?.well} is already claimed by another stock (private); choose another well.`, undefined, false, true);
        }
        throw new InventoryStockConflictError("well", `Location ${desired.location?.well} is already occupied by ${existing.id} (${existing.path}); choose another well.`, existing);
      }
    }
    if (entry.file.path !== desired.path && entry.tokens?.some(token =>
      checkId && mentionsValue(normalizeInventoryIdentity(token), identity, true)
      || checkBarcode && mentionsValue(barcodeIdentity(token), barcode))) {
      if (isPrivateOwner(entry.file.path)) {
        const field = checkId ? "id" : "barcode";
        const subject = checkId ? `Inventory ID "${desired.id}"` : `Barcode "${desired.barcode}"`;
        throw new InventoryStockConflictError(field, `${subject} is already claimed by another stock (private); choose another ${field}.`, undefined, true, true);
      }
      throw new InventoryStockOwnershipError(`Fix or fence the damaged properties in ${entry.file.path} first. ${STOCK_DETAILS_REPAIR}`, [entry.file.path]);
    }
  };
  if (useFastIndex) {
    const candidates = new Set<string>();
    const addPaths = (paths: Iterable<string> | undefined): void => {
      if (!paths) return;
      for (const path of paths) candidates.add(path);
    };
    addPaths(current.identities.get(identity));
    if (checkBarcode) addPaths(current.byBarcode.get(barcode));
    if (checkWell && well) addPaths(current.byWell.get(well));
    if (current.ambiguousOrUnreadablePaths.size > 0) addPaths(current.ambiguousOrUnreadablePaths);
    if (current.pendingFinal?.size) {
      const pending = pendingFinalIndexFor(current.pendingFinal);
      addPaths(pending.byId.get(identity));
      if (checkBarcode) addPaths(pending.byBarcode.get(barcode));
      if (checkWell && well) addPaths(pending.byWell.get(well));
      if (pending.ambiguousPaths.size > 0) addPaths(pending.ambiguousPaths);
    }
    if (candidates.size === 1) {
      for (const path of candidates) {
        const entry = current.get(path);
        if (entry) checkEntry(entry);
      }
    } else if (candidates.size > 1) {
      const ordered = [...candidates].sort((a, b) => current.orderOf(a) - current.orderOf(b));
      for (const path of ordered) {
        const entry = current.get(path);
        if (entry) checkEntry(entry);
      }
    }
  } else {
    for (const entry of current.values()) {
      checkEntry(entry);
    }
  }
  if (blocked.length) {
    throw new InventoryStockOwnershipError(
      `Cannot verify stock ownership. ${describeSkippedStockNotes(blocked, options)}`,
      blocked.map(note => note.path).filter(path => !isPrivateOwner(path)),
    );
  }
  return skipped;
}

function mentionsValue(text: string, value: string, id = false): boolean {
  const slash = id ? "/*" : "";
  return new RegExp(`(?:^|[\\s[\\]{},:"'\x60|>#?])${slash}${value.replace(/\s+/g, " ").replace(/\W/g, "\\$&")}${slash}(?=$|[\\s[\\]{},:"'\x60|>#?])`).test(text);
}

/** One line naming the notes a stock check skipped, or "" when it skipped none. */
export function describeSkippedStockNotes(skipped: readonly UnreadableStockNote[], options?: InventoryStockCheckOptions): string {
  if (!skipped.length) return "";
  const isPrivateOwner = (path: string): boolean => options?.redactPrivateOwners?.(path) === true;
  const ordinary = skipped.filter(note => note.ordinary);
  const stocks = skipped.filter(note => !note.ordinary);
  const describe = (notes: readonly UnreadableStockNote[]) => notes.map(note => {
    if (isPrivateOwner(note.path)) return "a private note";
    const reason = note.reason.split("\n")[0];
    return `${note.path} (${reason.includes(STOCK_DETAILS_REPAIR) ? reason : reason.slice(0, 120)})`;
  }).join("; ");
  return [
    stocks.length ? `The barcode and well check could not fully check ${stocks.length} inventory or unclassified note${stocks.length === 1 ? "" : "s"}: ${describe(stocks)}. Open these notes and check that their stock details can be read.` : "",
    ordinary.length ? `Could not read ${ordinary.length} ordinary note${ordinary.length === 1 ? "" : "s"}: ${describe(ordinary)}. Their cached metadata does not identify inventory; the stock check continued.` : "",
  ].filter(Boolean).join(" ");
}

export function withInventoryStockWrite<T>(vault: object, item: InventoryItem, operation: () => Promise<T>): Promise<T> {
  assertTeamInventoryWriteAllowed(vault);
  return ensureDeferredInventoryOwnershipVerified(vault)
    .then(() => withVaultPathLocks(vault, inventoryStockWriteKeys(item), operation));
}

class InventoryStockLocationError extends Error {
  constructor(readonly field: string, path: string) {
    super(`${path} has an unreadable inventory location field: ${field}; ${field === "location"
      ? "location must be a map, for example location: {box: Box 3}"
      : `${field} must be text, for example ${field === "well" || field === "position" || field === "slot" ? "A1" : "Box 3"}`}.`);
  }
}

/** Match parseLocation's nested/legacy precedence; unrelated metadata never decides a well. */
export function assertStrictInventoryLocation(fm: Record<string, unknown>, path: string): void {
  const direct = fm.location;
  const absent = direct == null || (typeof direct === "string" && !direct.trim());
  if (!absent && (typeof direct !== "object" || Array.isArray(direct))) {
    throw new InventoryStockLocationError("location", path);
  }
  const nested = !absent;
  const location = nested ? direct as Record<string, unknown> : fm;
  const fields = [
    nested ? ["freezer", "fridge", "facility", "room"] : ["freezer", "fridge"],
    nested ? ["shelf", "drawer", "rack"] : ["shelf", "drawer"],
    ["box"], ["well", "position", "slot"],
  ];
  for (const aliases of fields) {
    let invalid: string | undefined;
    let effective = false;
    for (const key of aliases) {
      const value = location[key];
      if (value == null || (typeof value === "string" && !value.trim())) continue;
      if (typeof value === "string" || (typeof value === "number" && Number.isFinite(value))) {
        effective = true;
        break; // Match parseLocation: the first parseable alias owns this slot.
      }
      invalid ??= key;
    }
    if (!effective && invalid) throw new InventoryStockLocationError(invalid, path);
  }
}
