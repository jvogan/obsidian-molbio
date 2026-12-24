/**
 * Parse Obsidian YAML frontmatter from the exact Markdown source bytes that a
 * caller already captured.
 *
 * MetadataCache is intentionally not involved here. Obsidian can deliver a
 * vault modify event before its metadata cache has converged; consumers that
 * make correctness-sensitive graph/index decisions must derive frontmatter
 * from the same source snapshot as the body they are inspecting.
 */
import { createHash, randomUUID } from "crypto";
import { readFileSync, renameSync } from "fs";
import { lstat, open, readFile, realpath, rename, rm } from "fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "path";
import type { App, TFile } from "obsidian";
import { OperationRefusalError } from "../operation-refusal";
import { isAlias, isMap, isScalar, isSeq, parseDocument } from "../plasmid/yaml-browser";

type DesktopVaultAdapter = {
  getBasePath?: () => string;
  stat?: (path: string) => Promise<{
    ctime: number;
    mtime: number;
    size: number;
  } | null>;
};

const atomicTextQueues = new WeakMap<object, Map<string, Promise<unknown>>>();
const atomicBinaryQueues = new WeakMap<object, Map<string, Promise<unknown>>>();

type DesktopBinaryCasVault = App["vault"] & {
  modifyBinaryIfRevision?: (
    file: TFile,
    bytes: ArrayBuffer | Uint8Array,
    expectedRevision: string,
  ) => Promise<boolean>;
  trigger?: (name: "modify", file: TFile) => void;
};

type DesktopFsEntry = Awaited<ReturnType<typeof lstat>> & {
  /** Node versions/platform shims may expose a Windows reparse marker here. */
  isReparsePoint?: () => boolean;
  reparsePoint?: boolean;
  attributes?: number;
  win32Attributes?: number;
};

function hasUnsafeDesktopLink(entry: DesktopFsEntry): boolean {
  if (entry.isSymbolicLink()) return true;
  if (entry.isReparsePoint?.() === true || entry.reparsePoint === true) return true;
  // FILE_ATTRIBUTE_REPARSE_POINT.  Node does not expose this consistently
  // across supported Electron versions, so recognize either shim spelling
  // when it is present and fail closed for the ancestor.
  const attributes = entry.win32Attributes ?? entry.attributes;
  return process.platform === "win32"
    && typeof attributes === "number"
    && (attributes & 0x400) !== 0;
}

function normalizedDesktopPath(path: string): string {
  const resolved = resolve(path);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isContainedDesktopPath(root: string, candidate: string): boolean {
  const normalizedRoot = normalizedDesktopPath(root).replace(/[\\/]$/, "");
  const normalizedCandidate = normalizedDesktopPath(candidate);
  return normalizedCandidate === normalizedRoot
    || normalizedCandidate.startsWith(`${normalizedRoot}${process.platform === "win32" ? "\\" : "/"}`);
}

/**
 * Resolve every existing path component with lstat + realpath before a
 * desktop-vault read/write. Junctions, symlinks, and Windows reparse points
 * are rejected rather than trusted to remain inside the lexical vault root.
 * This is intentionally fail-closed when the platform cannot expose a
 * reliable real path or entry type.
 */
async function assertSafeDesktopVaultPath(vaultRoot: string, targetPath: string): Promise<DesktopFsEntry> {
  const rootEntry = await lstat(vaultRoot) as DesktopFsEntry;
  if (!rootEntry.isDirectory() || hasUnsafeDesktopLink(rootEntry)) {
    throw new Error(`Refusing atomic vault access through an unsafe vault root: ${vaultRoot}`);
  }
  const realVaultRoot = await realpath(vaultRoot);

  const relativeTarget = relative(vaultRoot, targetPath);
  if (!relativeTarget || isAbsolute(relativeTarget) || relativeTarget === ".." || relativeTarget.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)) {
    throw new Error(`Refusing atomic vault access outside the vault root: ${targetPath}`);
  }
  const components = relativeTarget.split(/[\\/]+/).filter(Boolean);
  let cursor = vaultRoot;
  let targetEntry: DesktopFsEntry | null = null;
  for (const [index, component] of components.entries()) {
    cursor = join(cursor, component);
    const entry = await lstat(cursor) as DesktopFsEntry;
    if (hasUnsafeDesktopLink(entry)) {
      let reason = "links outside the vault";
      try {
        if (isContainedDesktopPath(realVaultRoot, await realpath(cursor))) reason = "is a link";
      } catch {
        reason = "is a link that cannot be resolved";
      }
      throw new OperationRefusalError(422, "UNSAFE_OUTPUT_PATH", `Output path "${relativeTarget.replace(/\\/g, "/")}" is not a safe vault-relative path: it or a folder in it ${reason}.`);
    }
    const realCursor = await realpath(cursor);
    if (!isContainedDesktopPath(realVaultRoot, realCursor)) {
      throw new Error(`Refusing atomic vault access outside the real vault root: ${cursor}`);
    }
    const isTarget = index === components.length - 1;
    if (isTarget) {
      if (!entry.isFile()) throw new Error(`Refusing atomic vault access to a non-file target: ${cursor}`);
      targetEntry = entry;
    } else if (!entry.isDirectory()) {
      throw new Error(`Cannot open a path through ${cursor}: it is a file, not a folder.`);
    }
  }
  if (!targetEntry) throw new Error(`Refusing atomic vault access to an empty target: ${targetPath}`);
  return targetEntry;
}

const WINDOWS_RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const WINDOWS_RENAME_ATTEMPTS = 5;
const WINDOWS_RENAME_RETRY_STEP_MS = 100;

/** Test seams for {@link replaceFileIfCurrent}; production passes none. */
export interface ReplaceFileHooks {
  platform?: string;
  rename?: (from: string, to: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Rename `temporaryPath` over `destinationPath` once `isCurrent` confirms the
 * destination still holds the bytes the caller read and is still a safe path.
 * Returns false, without renaming, when `isCurrent` returns false.
 *
 * On Windows an antivirus scanner, the search indexer, or a sync client can
 * briefly hold the destination open, and rename then fails with EPERM, EBUSY,
 * or EACCES. Retry those up to five attempts over about one second, running
 * `isCurrent` again before each attempt so the check stays adjacent to the
 * replacement. Other errors, other platforms, and the last failure throw the
 * original error.
 */
export async function replaceFileIfCurrent(
  temporaryPath: string,
  destinationPath: string,
  isCurrent: () => Promise<boolean>,
  hooks: ReplaceFileHooks = {},
): Promise<boolean> {
  const platform = hooks.platform ?? process.platform;
  const move = hooks.rename ?? rename;
  const sleep = hooks.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  for (let attempt = 1; ; attempt += 1) {
    if (!(await isCurrent())) return false;
    try {
      await move(temporaryPath, destinationPath);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (
        platform !== "win32"
        || attempt >= WINDOWS_RENAME_ATTEMPTS
        || !code
        || !WINDOWS_RENAME_RETRY_CODES.has(code)
      ) {
        throw error;
      }
    }
    await sleep(attempt * WINDOWS_RENAME_RETRY_STEP_MS);
  }
}

export class AtomicVaultTextConflictError extends Error {
  readonly code = "VAULT_REVISION_CONFLICT";

  constructor(readonly path: string) {
    super(`Refusing to overwrite a newer vault revision: ${path}`);
    this.name = "AtomicVaultTextConflictError";
  }
}

export class AtomicVaultTextUnavailableError extends Error {
  readonly code = "SAFE_VAULT_WRITE_UNAVAILABLE";

  constructor(readonly path: string) {
    super(`This vault does not support safe note saving: ${path}`);
    this.name = "AtomicVaultTextUnavailableError";
  }
}

export class AtomicVaultTextVerificationError extends Error {
  readonly code = "VAULT_WRITE_VERIFICATION_FAILED";

  constructor(readonly path: string) {
    super(`The committed vault bytes could not be verified: ${path}`);
    this.name = "AtomicVaultTextVerificationError";
  }
}

export class AtomicVaultBinaryUnavailableError extends Error {
  readonly code = "SAFE_BINARY_WRITE_UNAVAILABLE";

  constructor(readonly path: string) {
    super(`This vault does not support safe binary file saving: ${path}`);
    this.name = "AtomicVaultBinaryUnavailableError";
  }
}

export class AtomicVaultBinaryVerificationError extends Error {
  readonly code = "VAULT_BINARY_WRITE_VERIFICATION_FAILED";

  constructor(readonly path: string) {
    super(`The committed binary vault bytes could not be verified: ${path}`);
    this.name = "AtomicVaultBinaryVerificationError";
  }
}

function revisionForBinaryBytes(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function binaryBytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index++) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

/**
 * Install the production desktop implementation consumed by export-package
 * binary overwrites. The extension is deliberately absent on non-filesystem
 * adapters, keeping those vaults fail-closed rather than emulating CAS with a
 * racy read followed by Vault.modifyBinary().
 */
export function installDesktopVaultBinaryCas(app: App): () => void {
  const vault = app.vault as DesktopBinaryCasVault;
  if (typeof vault.modifyBinaryIfRevision === "function") return () => undefined;
  const adapter = vault.adapter as unknown as DesktopVaultAdapter;
  if (!adapter?.getBasePath?.()) return () => undefined;

  const implementation = async (
    file: TFile,
    bytes: ArrayBuffer | Uint8Array,
    expectedRevision: string,
  ): Promise<boolean> => {
    if (!/^sha256:[0-9a-f]{64}$/i.test(expectedRevision)) return false;
    const sourcePath = file.path;
    const sourceName = file.name;
    const owner = vault as unknown as object;
    let queues = atomicBinaryQueues.get(owner);
    if (!queues) {
      queues = new Map();
      atomicBinaryQueues.set(owner, queues);
    }
    const previous = queues.get(sourcePath) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(async (): Promise<boolean> => {
      const basePath = adapter.getBasePath?.();
      if (!basePath) throw new AtomicVaultBinaryUnavailableError(sourcePath);
      const vaultRoot = resolve(basePath);
      const absolutePath = resolve(vaultRoot, ...sourcePath.split("/").filter(Boolean));
      const relativePath = relative(vaultRoot, absolutePath);
      if (
        !relativePath
        || isAbsolute(relativePath)
        || relativePath === ".."
        || relativePath.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)
      ) {
        throw new AtomicVaultBinaryUnavailableError(sourcePath);
      }

      const originalStat = await assertSafeDesktopVaultPath(vaultRoot, absolutePath);
      const original = new Uint8Array(await readFile(absolutePath));
      await assertSafeDesktopVaultPath(vaultRoot, absolutePath);
      if (revisionForBinaryBytes(original).toLowerCase() !== expectedRevision.toLowerCase()) return false;

      const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      const next = new Uint8Array(input);
      const temporaryPath = join(
        dirname(absolutePath),
        `.${sourceName}.molbio-${randomUUID()}.tmp`,
      );
      let handle: Awaited<ReturnType<typeof open>> | null = null;
      try {
        handle = await open(temporaryPath, "wx", Number(originalStat.mode) & 0o777);
        await handle.writeFile(next);
        await handle.sync();
        await handle.close();
        handle = null;

        // Re-read at the final practical boundary. No application work is
        // awaited between the last path-safety check and atomic replacement,
        // including before each Windows rename retry.
        const replaced = await replaceFileIfCurrent(temporaryPath, absolutePath, async () => {
          const current = new Uint8Array(await readFile(absolutePath));
          if (revisionForBinaryBytes(current).toLowerCase() !== expectedRevision.toLowerCase()) {
            return false;
          }
          await assertSafeDesktopVaultPath(vaultRoot, absolutePath);
          return true;
        });
        if (!replaced) return false;

        await assertSafeDesktopVaultPath(vaultRoot, absolutePath);
        const committed = new Uint8Array(await readFile(absolutePath));
        if (!binaryBytesEqual(committed, next)) {
          throw new AtomicVaultBinaryVerificationError(sourcePath);
        }
        try {
          const directory = await open(dirname(absolutePath), "r");
          try {
            await directory.sync();
          } finally {
            await directory.close();
          }
        } catch {
          // Directory fsync is a best-effort durability enhancement.
        }

        const nextStat = await adapter.stat?.(sourcePath).catch(() => null);
        if (nextStat && file.stat) Object.assign(file.stat, nextStat);
        vault.trigger?.("modify", file);
        return true;
      } finally {
        if (handle) await handle.close().catch(() => undefined);
        // There is no portable unlink-at-directory-fd primitive in Node. An
        // assert-then-rm cleanup would reopen an ancestor replacement race:
        // a junction/symlink could be introduced after validation but before
        // path-based removal. Successful rename consumes the temp path. On a
        // failed CAS, leave the uniquely named private temp file for explicit
        // review/cleanup rather than risking deletion outside the vault.
      }
    });
    queues.set(sourcePath, run);
    try {
      return await run;
    } finally {
      if (queues.get(sourcePath) === run) queues.delete(sourcePath);
      if (queues.size === 0) atomicBinaryQueues.delete(owner);
    }
  };

  Object.defineProperty(vault, "modifyBinaryIfRevision", {
    configurable: true,
    value: implementation,
    writable: true,
  });
  return () => {
    if (vault.modifyBinaryIfRevision === implementation) {
      delete vault.modifyBinaryIfRevision;
    }
  };
}

export interface SourceFrontmatterParse {
  /** Whether the source started with a frontmatter fence. */
  present: boolean;
  /** Parsed mapping, or null when absent/malformed/non-mapping. */
  frontmatter: Record<string, unknown> | null;
}

/**
 * Read, transform, and replace one desktop-vault text file without ever
 * exposing a truncated destination path to direct filesystem readers.
 *
 * Obsidian's logical `Vault.process()` transaction can briefly implement an
 * overwrite as truncate-then-write at the filesystem layer. That is normally
 * invisible inside Obsidian, but this plugin explicitly supports external
 * agents that read vault files directly. A reader landing in that interval
 * can otherwise observe an empty or partial note.
 *
 * The desktop adapter exposes its vault root, so write the complete next
 * source to a same-directory temporary file, fsync it, and atomically rename
 * it over the destination. Same-directory rename is the filesystem commit
 * boundary. Undo/Redo can give a clean, open Markdown editor ownership of its
 * own save so keystrokes during the write follow the editor's autosave ordering.
 * Non-desktop/test adapters fall back to `Vault.process()`.
 *
 * Calls made through this helper are serialized per app/path. A failed
 * transform or rename leaves the original source untouched and removes the
 * temporary file.
 */
export async function atomicProcessVaultText(
  app: App,
  file: TFile,
  transform: (source: string) => string,
  options: {
    skipUnchanged?: boolean;
    beforeWrite?: (source: string, next: string) => Promise<void>;
    /** Synchronous guard at the final replacement, after all async preparation. */
    beforeCommit?: () => void;
    /** A desktop replay may be saved by the editor already displaying the file.
     * The handler must start the save synchronously or return undefined for ordinary atomic replacement. */
    commitInEditor?: (source: string, next: string, readCommitted: () => Promise<string>) => Promise<void> | undefined;
  } = {},
): Promise<string> {
  const owner = app.vault as unknown as object;
  // TFile.path is mutable across a vault rename. Capture the queue identity
  // and destination name before any await so a queued write cannot silently
  // follow a later rename while remaining registered under its old key.
  const sourcePath = file.path;
  const sourceName = file.name;
  let queues = atomicTextQueues.get(owner);
  if (!queues) {
    queues = new Map();
    atomicTextQueues.set(owner, queues);
  }
  const previous = queues.get(sourcePath) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(async () => {
    const adapter = app.vault.adapter as unknown as DesktopVaultAdapter;
    const basePath = adapter?.getBasePath?.();
    if (!basePath) {
      if (typeof app.vault.process !== "function") {
        throw new AtomicVaultTextUnavailableError(sourcePath);
      }
      if (options.beforeWrite) {
        const source = await app.vault.read(file);
        const next = transform(source);
        if (next === source) return source;
        await options.beforeWrite(source, next);
        return app.vault.process(file, (current) => {
          if (current !== source) throw new AtomicVaultTextConflictError(sourcePath);
          options.beforeCommit?.();
          return next;
        });
      }
      if (options.skipUnchanged) {
        const source = await app.vault.read(file);
        const next = transform(source);
        if (next === source) return source;
        return app.vault.process(file, (current) => {
          const updated = current === source ? next : transform(current);
          options.beforeCommit?.();
          return updated;
        });
      }
      return app.vault.process(file, (current) => {
        const next = transform(current);
        options.beforeCommit?.();
        return next;
      });
    }

    // The file is replaced by path, so the note opened must still own that path. A moved note keeps its object under a new
    // path, and a copy that took the old path is another object with the same bytes, which the byte check cannot tell apart.
    const assertSameNote = () => {
      const current = app.vault.getAbstractFileByPath?.(sourcePath);
      if (file.path !== sourcePath || (current && current !== file)) throw new AtomicVaultTextConflictError(sourcePath);
    };
    const vaultRoot = resolve(basePath);
    const absolutePath = resolve(vaultRoot, ...sourcePath.split("/").filter(Boolean));
    const relativePath = relative(vaultRoot, absolutePath);
    if (
      !relativePath
      || isAbsolute(relativePath)
      || relativePath === ".."
      || relativePath.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)
    ) {
      throw new Error(`Refusing atomic vault write outside the vault root: ${sourcePath}`);
    }

    // lstat each ancestor and compare realpaths before touching source bytes.
    // A lexical `relative()` check alone is insufficient when a vault folder
    // contains a symlink, junction, or Windows reparse point.
    const safeOriginal = await assertSafeDesktopVaultPath(vaultRoot, absolutePath);
    const source = await readFile(absolutePath, "utf8");
    // Re-check after the read so an editor/sync provider that swaps an entry
    // during the read cannot turn the later replacement into an out-of-root
    // write. The destination is required to remain a regular file.
    const safeAfterRead = await assertSafeDesktopVaultPath(vaultRoot, absolutePath);
    assertSameNote();
    const next = transform(source);
    if (next === source) return source;
    // Registered operations carry this guard on their vault facade. Desktop
    // replacement bypasses Vault.process, so it must honor the same transport hooks.
    const guard = (app.vault as unknown as Record<symbol, {
      beforeWrite: (file: TFile, source: string, next: string) => Promise<void>;
      afterWrite: (file: TFile, next: string) => Promise<void>;
    } | undefined>)[Symbol.for("molbio.atomic-text-write-guard")];
    await guard?.beforeWrite(file, source, next);
    await options.beforeWrite?.(source, next);

    const originalStat = safeAfterRead ?? safeOriginal;
    const temporaryPath = join(
      dirname(absolutePath),
      `.${sourceName}.molbio-${randomUUID()}.tmp`,
    );
    let handle: Awaited<ReturnType<typeof open>> | null = null;
    try {
      handle = await open(temporaryPath, "wx", Number(originalStat.mode) & 0o777);
      await handle.writeFile(next, "utf8");
      await handle.sync();
      await handle.close();
      handle = null;

      // The process-local queue cannot serialize an editor, sync provider, or
      // another plugin. Re-read the authoritative destination at the last
      // practical point before replacement and fail closed if it drifted.
      // Check the path first, then compare and rename synchronously so no
      // same-process task can run between them. Another process can still
      // write in that interval. A Windows retry repeats the checks first.
      for (let attempt = 1; ; attempt += 1) {
        await assertSafeDesktopVaultPath(vaultRoot, absolutePath);
        if (readFileSync(absolutePath, "utf8") !== source) throw new AtomicVaultTextConflictError(sourcePath);
        options.beforeCommit?.();
        assertSameNote();
        const editorSave = options.commitInEditor?.(source, next, async () => {
          await assertSafeDesktopVaultPath(vaultRoot, absolutePath);
          return readFile(absolutePath, "utf8");
        });
        if (editorSave) {
          await editorSave;
          await guard?.afterWrite(file, next);
          return next; // The host already sent its modify event and updated the editor's saved baseline.
        }
        try {
          renameSync(temporaryPath, absolutePath);
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | null)?.code;
          if (
            process.platform !== "win32"
            || attempt >= WINDOWS_RENAME_ATTEMPTS
            || !code
            || !WINDOWS_RENAME_RETRY_CODES.has(code)
          ) {
            throw error;
          }
        }
        await new Promise<void>((done) => setTimeout(done, attempt * WINDOWS_RENAME_RETRY_STEP_MS));
      }
      await guard?.afterWrite(file, next);

      await assertSafeDesktopVaultPath(vaultRoot, absolutePath);
      const committed = await readFile(absolutePath, "utf8");
      if (committed !== next) {
        throw new AtomicVaultTextVerificationError(sourcePath);
      }

      // Persist the directory entry when the platform permits directory
      // fsync. Some Windows filesystems reject it; the atomic rename has
      // already completed, so that durability enhancement is best-effort.
      try {
        const directory = await open(dirname(absolutePath), "r");
        try {
          await directory.sync();
        } finally {
          await directory.close();
        }
      } catch {
        // Best-effort durability only.
      }

      // Direct filesystem replacement deliberately avoids the adapter's
      // truncate/write behavior, so publish the resulting stat + modify event
      // for MetadataCache and other vault listeners. Native filesystem
      // watchers may emit a duplicate modify event; consumers are required to
      // be idempotent and this explicit event avoids a stale-cache window.
      const nextStat = await adapter.stat?.(sourcePath).catch(() => null);
      if (nextStat && file.stat) {
        Object.assign(file.stat, nextStat);
      }
      const trigger = (app.vault as unknown as {
        trigger?: (name: string, changed: TFile) => void;
      }).trigger;
      if (typeof trigger === "function") {
        trigger.call(app.vault, "modify", file);
      }
      return next;
    } finally {
      if (handle) await handle.close().catch(() => undefined);
      // Do not clean up through a path whose parent became unsafe. Leaving a
      // uniquely named temp file is safer than allowing cleanup to follow a
      // newly introduced junction/reparse point outside the vault.
      try {
        await assertSafeDesktopVaultPath(vaultRoot, temporaryPath);
        await rm(temporaryPath, { force: true });
      } catch {
        // Missing temp files (successful rename) and unsafe paths are both
        // intentionally ignored; the latter is a fail-closed residual for a
        // future explicit cleanup rather than a destructive filesystem walk.
      }
    }
  });
  queues.set(sourcePath, run);
  try {
    return await run;
  } finally {
    if (queues.get(sourcePath) === run) queues.delete(sourcePath);
    if (queues.size === 0) atomicTextQueues.delete(owner);
  }
}

/**
 * Mutate YAML frontmatter inside one already-captured Markdown source.
 *
 * The YAML CST retains comments and ordering for untouched keys. Only keys
 * whose values actually changed are replaced; the note body and surrounding
 * fence bytes remain intact. This is intended for use inside `vault.process`
 * when a caller needs a full-source compare-and-swap rather than a separate
 * metadata-cache/frontmatter write.
 */
export function mutateSourceFrontmatter(
  source: string,
  mutator: (frontmatter: Record<string, unknown>) => void,
  options: { preserveAppendedListItems?: boolean } = {},
): string {
  const match = source.match(
    /^(\uFEFF?---[ \t]*\r?\n)(?:(---[ \t]*(?:\r?\n|$))|([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$)))/,
  );
  // An opening fence is a metadata boundary even when the source is
  // truncated or otherwise missing its closing fence. Do not silently
  // prepend a second block: that would leave the original restricted bytes
  // in the body while making the new, editable block look authoritative.
  if (!match && startsWithUnterminatedFrontmatter(source)) {
    throw new Error("Cannot update frontmatter with an unterminated metadata fence.");
  }
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  // The newline before the closing fence belongs to YAML (notably |+).
  const body = match?.[3] !== undefined ? match[3] + (match[4].startsWith("\r\n") ? "\r\n" : "\n") : "";
  const document = parseDocument(body, {
    version: "1.2",
    uniqueKeys: true,
    stringKeys: true,
    prettyErrors: true,
    logLevel: "silent",
  });
  if (document.errors.length > 0) {
    throw new Error("Cannot update malformed YAML frontmatter.");
  }
  const value = document.toJS({ maxAliasCount: 50 });
  const frontmatter = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const before = new Map(
    Object.entries(frontmatter).map(([key, entry]) => [key, stableFrontmatterValue(entry)]),
  );
  mutator(frontmatter);

  const changedKeys = new Set<string>();
  for (const key of before.keys()) {
    if (!Object.prototype.hasOwnProperty.call(frontmatter, key) || before.get(key) !== stableFrontmatterValue(frontmatter[key])) {
      changedKeys.add(key);
    }
  }
  for (const key of Object.keys(frontmatter)) {
    if (!before.has(key)) changedKeys.add(key);
  }
  if (changedKeys.size === 0) return source;
  // Privacy actions should not round-trip unrelated YAML through the
  // serializer. In particular, serializing a |+ scalar can drop a trailing
  // newline and flow maps/comments can be reformatted. Replace only the YAML
  // value token for the one managed key.
  if (match && changedKeys.size === 1 && changedKeys.has("private") && typeof frontmatter.private === "boolean") {
    return validateSourceFrontmatterMutation(
      patchSourceFrontmatterPrivateValue(source, match, document, frontmatter.private, newline), frontmatter,
    );
  }
  // A write that only adds keys (registering a note, a first molbio_id) must
  // not re-render keys it never touched: the serializer respaces flow
  // collections such as `[a, b]`. Append the new pairs after the existing YAML
  // text, and keep that only when it parses back to the intended mapping.
  if (match?.[3] !== undefined && [...changedKeys].every((key) => !before.has(key))) {
    const appended = appendSourceFrontmatterKeys(source, match, document, frontmatter, changedKeys, newline);
    if (appended !== null) return validateSourceFrontmatterMutation(appended, frontmatter);
  }

  for (const key of before.keys()) {
    if (!Object.prototype.hasOwnProperty.call(frontmatter, key)) document.delete(key);
  }
  for (const [key, entry] of Object.entries(frontmatter)) {
    if (!before.has(key) || before.get(key) !== stableFrontmatterValue(entry)) {
      // A caller appending to a user's list can keep the original YAML nodes,
      // including each row's comments, anchors and flow/block representation.
      const node = options.preserveAppendedListItems ? document.get(key, true) : undefined;
      if (isSeq(node) && Array.isArray(entry) && entry.length > node.items.length
        && stableFrontmatterValue(entry.slice(0, node.items.length)) === before.get(key)) {
        for (const value of entry.slice(node.items.length)) node.add(document.createNode(value));
        continue;
      }
      document.set(key, entry);
    }
  }

  let rendered = document.toString({ lineWidth: 0 }).replace(/\n$/, "");
  if (newline === "\r\n") rendered = rendered.replace(/\n/g, "\r\n");
  if (match) {
    const closing = match[2] ? newline + match[2] : match[4];
    return validateSourceFrontmatterMutation(match[1] + rendered + closing + source.slice(match[0].length), frontmatter);
  }
  const bom = source.startsWith("\uFEFF") ? "\uFEFF" : "";
  const bodySource = bom ? source.slice(1) : source;
  return validateSourceFrontmatterMutation(`${bom}---${newline}${rendered}${newline}---${newline}${bodySource}`, frontmatter);
}

/**
 * {@link mutateSourceFrontmatter} for a mapping the serializer would restyle:
 * one written as `{…}`, anchored, or with a merge key. Only the text of the
 * changed string values is replaced. Throws when any other change is asked for.
 */
export function patchSourceFrontmatterStrings(
  source: string,
  mutator: (frontmatter: Record<string, unknown>) => void,
): string {
  const match = /^(\uFEFF?---[ \t]*\r?\n)([\s\S]*?\r?\n)---[ \t]*(?:\r?\n|$)/.exec(source);
  const document = match && parseDocument(match[2], { version: "1.2", uniqueKeys: true, stringKeys: true, logLevel: "silent" });
  if (!document || document.errors.length > 0 || !isMap(document.contents)) {
    throw new Error("Cannot update malformed YAML frontmatter.");
  }
  const before = document.toJS({ maxAliasCount: 50 }) as Record<string, unknown>;
  const frontmatter = document.toJS({ maxAliasCount: 50 }) as Record<string, unknown>;
  mutator(frontmatter);
  const edits: Array<{ start: number; end: number; text: string }> = [];
  const visit = (node: unknown, from: unknown, to: unknown): void => {
    // An alias follows the value it names; the check at the end confirms it.
    if (stableFrontmatterValue(from) === stableFrontmatterValue(to) || isAlias(node)) return;
    if (isMap(node) && to && typeof to === "object") {
      for (const { key, value } of node.items) {
        const name = isScalar(key) ? String(key.value) : "";
        visit(value, (from as Record<string, unknown>)[name], (to as Record<string, unknown>)[name]);
      }
    } else if (isSeq(node) && Array.isArray(to)) {
      node.items.forEach((item, index) => visit(item, (from as unknown[])[index], to[index]));
    } else if (isScalar(node) && typeof to === "string" && node.range && !node.tag
      && ["PLAIN", "QUOTE_SINGLE", "QUOTE_DOUBLE"].includes(node.type ?? "")) {
      edits.push({ start: match![1].length + node.range[0], end: match![1].length + node.range[1], text: JSON.stringify(to) });
    }
  };
  visit(document.contents, before, frontmatter);
  let next = source;
  for (const { start, end, text } of edits.sort((a, b) => b.start - a.start)) next = next.slice(0, start) + text + next.slice(end);
  return validateSourceFrontmatterMutation(next, frontmatter);
}

/** Reparse the emitted mapping independently of the edited CST/ranges. */
function validateSourceFrontmatterMutation(source: string, expected: Record<string, unknown>): string {
  const parsed = parseSourceFrontmatter(source);
  if (!parsed.frontmatter || stableFrontmatterValue(parsed.frontmatter) !== stableFrontmatterValue(expected)) {
    throw new Error("Cannot update frontmatter: resulting YAML mapping does not match the intended values.");
  }
  return source;
}

function appendSourceFrontmatterKeys(
  source: string,
  match: RegExpMatchArray,
  document: ReturnType<typeof parseDocument>,
  frontmatter: Record<string, unknown>,
  addedKeys: ReadonlySet<string>,
  newline: string,
): string | null {
  const contents = document.contents;
  // A flow mapping (`{a: 1}`) cannot take a trailing block pair.
  if (!isMap(contents) || contents.flow) return null;
  const addition = parseDocument("", { version: "1.2" });
  for (const key of addedKeys) addition.set(key, frontmatter[key]);
  let rendered = addition.toString({ lineWidth: 0 }).replace(/\n$/, "");
  if (newline === "\r\n") rendered = rendered.replace(/\n/g, "\r\n");
  const yaml = `${match[3]}${newline}${rendered}`;
  const check = parseDocument(yaml + newline, {
    version: "1.2",
    uniqueKeys: true,
    stringKeys: true,
    prettyErrors: true,
    logLevel: "silent",
  });
  if (check.errors.length > 0) return null;
  const parsed = check.toJS({ maxAliasCount: 50 }) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const result = parsed as Record<string, unknown>;
  const expectedKeys = Object.keys(frontmatter);
  if (Object.keys(result).length !== expectedKeys.length) return null;
  for (const key of expectedKeys) {
    if (stableFrontmatterValue(result[key]) !== stableFrontmatterValue(frontmatter[key])) return null;
  }
  return match[1] + yaml + match[4] + source.slice(match[0].length);
}

function patchSourceFrontmatterPrivateValue(
  source: string,
  match: RegExpMatchArray,
  document: ReturnType<typeof parseDocument>,
  isPrivate: boolean,
  newline: string,
): string {
  const body = match[3] ?? "";
  const bodyStart = match[1].length;
  const contents = document.contents;
  if (isMap(contents)) {
    const pair = contents.items.find((item) => isScalar(item.key) && item.key.value === "private");
    if (pair) {
      const valueNode = pair.value as { range?: number[] } | null | undefined;
      const range = valueNode?.range;
      if (range) {
        const currentValue = pair.value && isScalar(pair.value) ? pair.value.value : undefined;
        if (currentValue === isPrivate) return source;
        const start = bodyStart + range[0];
        const end = bodyStart + range[1];
        // Block scalar ranges consume their final line break, which also
        // separates the next key (or closing fence) from the new boolean.
        const terminatingBreak = source.slice(start, end).match(/\r?\n$/)?.[0] ?? "";
        const separator = start === end && source[start - 1] === ":" ? " " : "";
        const commentSeparator = start === end && source[end] === "#" ? " " : "";
        return source.slice(0, start) + separator + String(isPrivate) + commentSeparator + terminatingBreak + source.slice(end);
      }
      // `private:` with no explicit value parses as null and has an empty
      // source range. Insert the boolean after the existing mapping colon.
      const keyEnd = (pair.key as { range?: number[] } | null | undefined)?.range?.[1];
      if (typeof keyEnd === "number") {
        const insertAt = bodyStart + keyEnd;
        return source.slice(0, insertAt) + ` ${String(isPrivate)}` + source.slice(insertAt);
      }
    }

    if (contents.flow && contents.range) {
      const last = contents.items.at(-1);
      const lastNode = (last?.value ?? last?.key) as { range?: number[] } | undefined;
      const closingBrace = bodyStart + contents.range[1] - 1;
      // Start after the last node and require a bare comma, so a comma in a comment is not a delimiter.
      const trailingComma = source.slice(bodyStart + (lastNode?.range?.[2] ?? 0), closingBrace)
        .match(/(?:^|\n)[ \t]*,(\s*)$/);
      const insertAt = trailingComma ? closingBrace - trailingComma[1].length : source.lastIndexOf("}", bodyStart + body.length);
      if (insertAt >= bodyStart) {
        const separator = trailingComma ? " " : contents.items.length > 0 ? ", " : "";
        return source.slice(0, insertAt) + `${separator}private: ${String(isPrivate)}` + source.slice(insertAt);
      }
    }
  }

  // Insert after the complete YAML boundary, keeping trailing scalar newlines
  // intact just as the general additive-key path does.
  const boundaryLength = match[3] !== undefined ? (match[4].startsWith("\r\n") ? 2 : 1) : 0;
  const insertAt = bodyStart + body.length + boundaryLength;
  return source.slice(0, insertAt) + `private: ${String(isPrivate)}${newline}` + source.slice(insertAt);
}

function stableFrontmatterValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableFrontmatterValue).join(",")}]`;
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => (
      `${JSON.stringify(key)}:${stableFrontmatterValue(object[key])}`
    )).join(",")}}`;
  }
  return JSON.stringify(value) ?? String(value);
}

/**
 * Parse the first Obsidian frontmatter fence in `source`.
 *
 * A present but malformed frontmatter block deliberately returns
 * `{ present: true, frontmatter: null }`: callers must not fall back to a
 * potentially stale MetadataCache snapshot after a successful source read.
 */
export function parseSourceFrontmatter(source: string): SourceFrontmatterParse {
  const match = source.match(
    /^\uFEFF?---[ \t]*\r?\n(?:(---[ \t]*(?:\r?\n|$))|([\s\S]*?\r?\n)---[ \t]*(?:\r?\n|$))/,
  );
  if (!match) {
    // Preserve the distinction between a source with no metadata and a
    // source whose opening metadata fence is present but truncated. The
    // latter is not evidence of a public note; privacy-sensitive callers
    // must fail closed instead of treating the source as ordinary Markdown.
    return {
      // A document may legitimately begin with a Markdown thematic break.
      // Only an opening line followed by metadata-like content is evidence
      // of an unterminated frontmatter block; a bare `---` followed by normal
      // Markdown must remain ordinary body text.
      present: startsWithUnterminatedFrontmatter(source),
      frontmatter: null,
    };
  }

  try {
    const document = parseDocument(match[2] ?? "", {
      version: "1.2",
      uniqueKeys: true,
      stringKeys: true,
      prettyErrors: true,
      logLevel: "silent",
    });
    if (document.errors.length > 0) {
      return { present: true, frontmatter: null };
    }
    const value = document.toJS({ maxAliasCount: 50 });
    // An empty fenced block is valid YAML and represents an empty mapping for
    // Obsidian frontmatter purposes. Keep it distinct from malformed YAML or
    // a non-mapping scalar so privacy-sensitive callers fail closed only on
    // genuinely unreadable metadata.
    if (value == null && (match[2] ?? "").trim().length === 0) {
      return { present: true, frontmatter: {} };
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { present: true, frontmatter: null };
    }
    return {
      present: true,
      frontmatter: value as Record<string, unknown>,
    };
  } catch {
    return { present: true, frontmatter: null };
  }
}

/** Return frontmatter keys whose YAML value or key has an attached comment. */
export function sourceFrontmatterInlineCommentKeys(source: string): Set<string> {
  const match = source.match(
    /^\uFEFF?---[ \t]*\r?\n(?:(---[ \t]*(?:\r?\n|$))|([\s\S]*?\r?\n)---[ \t]*(?:\r?\n|$))/,
  );
  if (!match) return new Set();
  try {
    const document = parseDocument(match[2] ?? "", {
      version: "1.2",
      uniqueKeys: true,
      stringKeys: true,
      prettyErrors: true,
      logLevel: "silent",
    });
    if (document.errors.length > 0 || !isMap(document.contents)) return new Set();
    const keys = new Set<string>();
    for (const pair of document.contents.items) {
      if (!isScalar(pair.key) || typeof pair.key.value !== "string") continue;
      if (yamlNodeHasComment(pair.key) || yamlNodeHasComment(pair.value) || yamlNodeHasComment(pair)) {
        keys.add(pair.key.value);
      }
    }
    return keys;
  } catch {
    return new Set();
  }
}

/**
 * Return, per top-level frontmatter key, the text values that sit under a YAML
 * anchor (`&refs`) or come from an alias (`*refs`). A rewrite that edits the
 * source text in place skips these values, because changing one would change
 * every other value that shares it. Comma-separated values are listed by part,
 * the way relation fields read them.
 */
export function sourceFrontmatterAliasedValues(source: string): Record<string, string[]> {
  const result: Record<string, string[]> = Object.create(null);
  const match = source.match(
    /^\uFEFF?---[ \t]*\r?\n(?:(---[ \t]*(?:\r?\n|$))|([\s\S]*?\r?\n)---[ \t]*(?:\r?\n|$))/,
  );
  // Most notes use neither character in their frontmatter; skip the second parse.
  if (!match || !/[&*]/.test(match[2] ?? "")) return result;
  try {
    const document = parseDocument(match[2] ?? "", {
      version: "1.2",
      uniqueKeys: true,
      stringKeys: true,
      prettyErrors: true,
      logLevel: "silent",
    });
    if (document.errors.length > 0 || !isMap(document.contents)) return result;
    const budget = { visits: 5000 };
    for (const pair of document.contents.items) {
      if (!isScalar(pair.key) || typeof pair.key.value !== "string") continue;
      const values = new Set<string>();
      collectAliasedStrings(document, pair.value, false, values, new Set(), budget);
      if (values.size) result[pair.key.value] = [...values];
    }
  } catch {
    return result;
  }
  return result;
}

function collectAliasedStrings(
  document: ReturnType<typeof parseDocument>,
  node: unknown,
  aliased: boolean,
  out: Set<string>,
  resolving: Set<unknown>,
  budget: { visits: number },
): void {
  if (!node || typeof node !== "object" || budget.visits-- <= 0) return;
  if (isAlias(node)) {
    const target = node.resolve(document);
    // An alias of an ancestor would loop; each shared node is walked once per path.
    if (!target || resolving.has(target)) return;
    resolving.add(target);
    collectAliasedStrings(document, target, true, out, resolving, budget);
    resolving.delete(target);
    return;
  }
  const here = aliased || Boolean((node as { anchor?: unknown }).anchor);
  if (isScalar(node)) {
    if (!here || typeof node.value !== "string") return;
    out.add(node.value.trim());
    for (const part of node.value.split(",")) if (part.trim()) out.add(part.trim());
  } else if (isSeq(node)) {
    for (const item of node.items) collectAliasedStrings(document, item, here, out, resolving, budget);
  } else if (isMap(node)) {
    for (const pair of node.items) collectAliasedStrings(document, pair.value, here, out, resolving, budget);
  }
}

function yamlNodeHasComment(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== "object" || depth > 64) return false;
  const node = value as { comment?: unknown; commentBefore?: unknown; items?: unknown[] };
  if ((typeof node.comment === "string" && node.comment.length > 0)
    || (typeof node.commentBefore === "string" && node.commentBefore.length > 0)) return true;
  if (isMap(value)) {
    return value.items.some((pair) => yamlNodeHasComment(pair, depth + 1));
  }
  if (isSeq(value)) return value.items.some((item) => yamlNodeHasComment(item, depth + 1));
  if (Array.isArray(node.items)) return node.items.some((item) => yamlNodeHasComment(item, depth + 1));
  return false;
}

/**
 * Distinguish an unterminated metadata opener from a valid Markdown thematic
 * break. Obsidian frontmatter requires a closing fence, but Markdown also
 * permits `---` as the first line of an otherwise ordinary note. Treat
 * metadata-shaped mappings as a malformed frontmatter boundary (fail closed)
 * while allowing normal Markdown blocks to remain body text.
 */
function startsWithUnterminatedFrontmatter(source: string): boolean {
  const opening = source.match(/^\uFEFF?---[ \t]*(?:\r?\n|$)/);
  if (!opening) return false;
  const rest = source.slice(opening[0].length);
  if (!rest) return false;

  const lines = rest.split(/\r?\n/);
  for (const rawLine of lines.slice(0, 32)) {
    const line = rawLine.trim();
    if (!line) continue;
    // YAML comments may precede the first mapping. Keep looking so a
    // restricted key after a comment is not accidentally treated as body.
    if (line.startsWith("#")) {
      continue;
    }
    // A list item containing a mapping is also a common YAML sequence shape;
    // keep it in the fail-closed branch instead of mistaking restricted
    // `- path: ...` metadata for an ordinary Markdown bullet.
    if (/^(?:[-+*]|\d+[.)])\s+[^:#\s][^:]*:\s*/.test(line)) return true;
    // Lists, headings, block quotes, fences, links, and HTML are ordinary
    // Markdown after a thematic break. A mapping-looking line, on the other
    // hand, is the characteristic shape of a truncated frontmatter block.
    if (/^(?:[-+*]\s|\d+[.)]\s|#{1,6}(?:\s|$)|>|```|~~~|\[|!\[|<)/.test(line)) {
      continue;
    }
    if (/^(?:[A-Za-z_][A-Za-z0-9_.-]*|['"][^'"]+['"]|[^:#\s][^:]*?)\s*:\s*/.test(line)) {
      return true;
    }
    // A plain paragraph is unambiguously Markdown body. If comments were
    // seen first, the same conclusion applies once a non-mapping line starts.
    return false;
  }

  // A file containing only comments after the opener is still ordinary
  // Markdown unless a mapping was observed.
  return false;
}
