/**
 * vault-utils.ts — Shared vault discovery + indexed plasmid summaries.
 *
 * This module keeps a cached per-file index entry with parsed plasmid data plus
 * derived metadata used by library/search/bridge flows:
 *   - stable molbio_id (frontmatter)
 *   - verification status / summary
 *   - folder + tags
 *   - GC%
 *   - unique cutter count
 *
 * The cache is keyed by file path + mtime and invalidated from main.ts on
 * vault events. A background warm-up helper lets the plugin rebuild or refresh
 * entries without blocking modal open flows.
 */

import { App, TFile } from "obsidian";
import type {
  DuplicateFeatureIdentityConflict,
  FeatureIdRepair,
  MolBioVerificationStatus,
} from "./plasmid/identity";
import {
  DuplicateFeatureIdError,
  createMolBioId,
  duplicateFeatureIdentityConflict,
  ensurePlasmidFeatureIds,
  findDuplicatePlasmidIds,
  hydratePlasmidId,
  type DuplicatePlasmidIdGroup,
} from "./plasmid/identity";
import type { Plasmid } from "./plasmid/types";
import { parsePlasmidBlock } from "./plasmid/parse";
import { gcContent } from "./plasmid/bio";
import { COMMON_ENZYMES, findRestrictionSites } from "./plasmid/restrict";
import { readMolBioFrontmatterFromSource, readMolBioFrontmatterRecord } from "./vault-metadata";
import { computeVaultRevision, normalizeVaultRevision, type VaultRevision } from "./vault-revision";
import {
  extractPlasmidBlockBody,
  repairDuplicateFeatureIdsInSource,
} from "./plasmid/feature-yaml";
import { NOTE_SIZE_LIMIT } from "./plasmid/vault-sequence-index";
import { isDefaultScopePath, vaultExportRoots } from "./vault-scope";
import { projectSavedVerification, type SavedReviewStanding } from "./view/direct-review-standing";
import { getMolBioPlugin } from "./plugin-id";
import { withVaultPathLocks } from "./vault-write-lock";
import { parseSourceFrontmatter } from "./util/source-frontmatter";
import { readCloningNoteMetadata } from "./cloning-note-metadata";

/** Keep the identity check and save together across UI and bridge imports. */
export function withImportedPlasmidWrite<T>(
  app: App,
  plasmid: Pick<Plasmid, "id">,
  write: () => Promise<T>,
): Promise<T> {
  const id = plasmid.id?.trim();
  return id ? withVaultPathLocks(app.vault, [`import-construct:${id}`], write) : write();
}

/**
 * An imported construct keeps its portable identity only when no other note
 * owns it. Index both frontmatter and block ids, including hidden notes and
 * legacy body-only ids that the scoped picker cannot resolve. Unchanged files
 * reuse their import identity entry; vault events evict edited paths.
 * The destination is excluded only for an explicitly approved overwrite.
 */
export async function prepareImportedPlasmidIdentity(
  app: App,
  plasmid: Plasmid,
  destinationPath: string,
): Promise<{ plasmid: Plasmid; extraFrontmatter: Record<string, string>; notice: string }> {
  const importedId = plasmid.id?.trim();
  if (!importedId) return { plasmid, extraFrontmatter: {}, notice: "" };
  const occupied = await importedPlasmidIds(app, destinationPath);
  if (!occupied.has(importedId)) return { plasmid, extraFrontmatter: {}, notice: "" };
  let id: string;
  do { id = createMolBioId("mbp"); } while (occupied.has(id) || id === importedId);
  return {
    plasmid: { ...plasmid, id },
    extraFrontmatter: { "molbio-imported-id": importedId },
    notice: "Assigned a new construct ID because another note uses the imported ID.",
  };
}

interface ImportIdentityEntry {
  file: TFile;
  mtime: number;
  size: number;
  ids: string[];
}
let importIdentityCaches = new WeakMap<object, Map<string, ImportIdentityEntry>>();

async function importedPlasmidIds(app: App, destinationPath: string): Promise<Set<string>> {
  // A cold vault must read legacy block-only ids. Bound parallel disk reads;
  // subsequent imports read only added/edited files. Retry if the scan races
  // an edit, rename, deletion, creation, or plugin teardown.
  for (let attempt = 0; attempt < 3; attempt++) {
    const cache = importIdentityCaches.get(app) ?? new Map<string, ImportIdentityEntry>();
    importIdentityCaches.set(app, cache);
    const token = capturePlasmidIdentityToken(app);
    const files = app.vault.getMarkdownFiles().filter((file) => file.path !== destinationPath);
    const snapshots = files.map((file) => ({ file, path: file.path, mtime: file.stat?.mtime, size: file.stat?.size }));
    const occupied = new Set<string>();
    for (let offset = 0; offset < snapshots.length; offset += 8) {
      await Promise.all(snapshots.slice(offset, offset + 8).map(async ({ file, path, mtime, size }) => {
        let entry = cache.get(path);
        if (!entry || entry.file !== file || mtime == null || size == null || entry.mtime !== mtime || entry.size !== size) {
          const generation = parseCacheGenerationFor(app).get(path);
          const source = await freshReadWithDeadline(app, file);
          const ids: string[] = [];
          const metadataId = readMolBioFrontmatterFromSource(source).molbioId?.trim();
          if (metadataId) ids.push(metadataId);
          try {
            const parsed = parsePlasmidBlock(extractPlasmidBlockBody(source));
            const blockId = parsed.ok ? parsed.plasmid.id?.trim() : undefined;
            if (blockId) ids.push(blockId);
          } catch {
            // Ordinary notes still reserve their metadata id; read failures
            // above deliberately stop the import instead of claiming it.
          }
          entry = { file, mtime: mtime ?? 0, size: size ?? 0, ids };
          if (generation === parseCacheGenerationFor(app).get(path) && isCurrentPlasmidIdentityToken(app, token)) cache.set(path, entry);
        }
        for (const id of entry.ids) occupied.add(id);
      }));
    }
    const current = app.vault.getMarkdownFiles().filter((file) => file.path !== destinationPath);
    const byPath = new Map(current.map((file) => [file.path, file]));
    if (isCurrentPlasmidIdentityToken(app, token) && current.length === snapshots.length && snapshots.every(({ file, path, mtime, size }) =>
      byPath.get(path) === file && file.stat?.mtime === mtime && file.stat?.size === size)) {
      const livePaths = new Set(current.map((file) => file.path));
      for (const path of cache.keys()) if (!livePaths.has(path)) cache.delete(path);
      return occupied;
    }
  }
  throw new Error("Notes changed during the import identity check. Review the latest notes and try again.");
}

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export interface VaultPlasmid {
  id?: string;
  /** Complete-note revision from the same read that produced this biology. */
  sourceRevision?: VaultRevision;
  name: string;
  path: string;
  plasmid: Plasmid;
  folder: string;
  tags: string[];
  gc: number | null;
  uniqueCutters: number | null;
  /** Non-enumerable work state: false until this revision's count is requested. */
  readonly uniqueCuttersReady?: boolean;
  verificationStatus: MolBioVerificationStatus;
  verificationSummary?: string;
  verificationNeedsReview?: boolean;
  savedVerificationStatus?: MolBioVerificationStatus;
  verificationStanding?: SavedReviewStanding;
  isPrivate?: boolean;
  /** Parent that changed during a cancelled cloning save. */
  staleProduct?: string;
  hasSequence: boolean;
  /**
   * Present when this note shares its stable construct id with another
   * indexed note. Consumers may still display a path-selected entry, but an
   * id-only resolver must fail closed and ask for an explicit path.
   */
  identityConflict?: {
    code: "duplicate-id";
    id: string;
    paths: string[];
  };
  /**
   * Present when this note contains repeated feature ids. The note remains in
   * list/detail indexes so the user can diagnose it, but mutation workflows
   * must fail closed until the explicit source-preserving repair is approved.
   */
  featureIdentityConflict?: DuplicateFeatureIdentityConflict;
}

export interface DuplicateFeatureIdRepairResult {
  path: string;
  changed: boolean;
  revisionBefore: VaultRevision;
  revisionAfter: VaultRevision;
  repairs: FeatureIdRepair[];
}

/** Raised when an opt-in identity repair is based on an out-of-date note. */
export class DuplicateFeatureIdRepairConflictError extends Error {
  readonly code = "REVISION_CONFLICT" as const;
  readonly expectedRevision: VaultRevision;
  readonly actualRevision: VaultRevision;
  readonly path: string;

  constructor(path: string, expectedRevision: VaultRevision, actualRevision: VaultRevision) {
    super(
      `Cannot repair duplicate feature ids in ${path}: the note changed after it was read. ` +
      `Expected ${expectedRevision}; found ${actualRevision}. Re-read the note and retry.`,
    );
    this.name = "DuplicateFeatureIdRepairConflictError";
    this.path = path;
    this.expectedRevision = expectedRevision;
    this.actualRevision = actualRevision;
  }
}

/** Raised when a caller omits the CAS token for the explicit repair API. */
export class DuplicateFeatureIdRepairRevisionRequiredError extends Error {
  readonly code = "REVISION_REQUIRED" as const;

  constructor(path: string) {
    super(
      `An expected sha256 revision is required before repairing duplicate feature ids in ${path}. ` +
      "Read the note first, then retry with its revision.",
    );
    this.name = "DuplicateFeatureIdRepairRevisionRequiredError";
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Regex — same pattern used across the codebase
// ────────────────────────────────────────────────────────────────────────────

/** Legacy quick hint. Exact extraction must use `extractFirstPlasmidBlock`. */
export const PLASMID_BLOCK_RE = /^(?:`{3,}|~{3,})plasmid(?:[ \t]+[^\r\n]*)?(?:\r?$)/m;

/**
 * Extract the body of the first ```plasmid code block from a markdown string.
 * Returns null if no block is found.
 */
export function extractFirstPlasmidBlock(markdown: string): string | null {
  try {
    return extractPlasmidBlockBody(markdown);
  } catch {
    return null;
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Parse cache
// ────────────────────────────────────────────────────────────────────────────

interface CacheEntry {
  mtime: number;
  size: number;
  plasmid: VaultPlasmid | null;
  /** False only when the underlying vault body could not be read. */
  identityComplete: boolean;
  /** Exact source revision from the read that produced this cache entry. */
  revision?: VaultRevision;
}

/**
 * Parse results are scoped by the actual App object, never by a display name
 * or an optional appId. Two independent vaults can legitimately have the
 * same name and overlapping paths; a human-readable name is not an
 * isolation boundary. WeakMap also lets an Obsidian app/vault be collected
 * after teardown without retaining its notes in this module singleton.
 */
let parseCaches = new WeakMap<object, Map<string, CacheEntry>>();
/**
 * Monotonic per-app/path tokens invalidate in-flight parses as well as the
 * completed cache entry. A delete alone is insufficient: an older
 * `cachedRead()` can resolve after a rename/modify event and repopulate the
 * cache with the stale snapshot.
 */
let parseCacheGenerations = new WeakMap<object, Map<string, number>>();
/** Lifecycle epochs close the gap where clearPlasmidCache() races a read. */
let parseCacheLifecycles = new WeakMap<object, number>();
let parseCacheGlobalLifecycle = 0;

/**
 * Complete duplicate-id reverse indexes are separate from per-path parse
 * entries. They are published only after a full vault pass finishes under the
 * same App lifecycle/index generation that began it, so a modify/rename/delete
 * event cannot leave a stale duplicate diagnostic behind.
 */
interface VaultPlasmidIdentityIndex {
  readonly generation: number;
  readonly lifecycle: number;
  readonly globalLifecycle: number;
  readonly pathsById: ReadonlyMap<string, readonly string[]>;
  /**
   * One exact source identity for every indexed plasmid path, including notes
   * with no construct id. This lets a fresh detail read correct just its own
   * membership without scanning the vault again.
   */
  readonly identityByPath: ReadonlyMap<string, VaultPlasmidIndexedIdentity>;
}

interface VaultPlasmidIndexedIdentity {
  readonly id?: string;
  readonly revision: VaultRevision;
}

/**
 * Opaque state captured before a public detail read awaits vault I/O. A
 * reconciler uses it to avoid overwriting a newer index publication that
 * completed while that read was pending.
 */
export interface VaultPlasmidIdentityReadFence {
  readonly generation: number;
  readonly lifecycle: number;
  readonly globalLifecycle: number;
  readonly indexPresent: boolean;
  readonly indexedIdentity?: Readonly<VaultPlasmidIndexedIdentity>;
}

interface VaultPlasmidIdentityBuild {
  readonly generation: number;
  readonly lifecycle: number;
  readonly globalLifecycle: number;
  readonly promise: Promise<void>;
}

/** A complete duplicate check cannot silently omit an unreadable note. */
export class VaultPlasmidIdentityIndexUnavailableError extends Error {
  readonly code = "IDENTITY_INDEX_UNAVAILABLE" as const;

  constructor() {
    super("Cannot verify duplicate construct identities because one or more vault notes could not be read. Repair the vault read error and retry.");
    this.name = "VaultPlasmidIdentityIndexUnavailableError";
  }
}

let plasmidIdentityIndexes = new WeakMap<object, VaultPlasmidIdentityIndex>();
let plasmidIdentityGenerations = new WeakMap<object, number>();
let plasmidIdentityBuilds = new WeakMap<object, VaultPlasmidIdentityBuild>();
let activeCacheApp: object | null = null;
let refreshTimers = new WeakMap<object, ReturnType<typeof setTimeout>>();
const refreshTimerHandles = new Set<ReturnType<typeof setTimeout>>();
const PLASMID_SCAN_UI_YIELD_INTERVAL = 16;
const PLASMID_FILE_READ_TIMEOUT_MS = 8_000;
const RECENT_FILE_CACHE_BYPASS_MS = 2 * 60 * 1000;

function parseCacheFor(app: App): Map<string, CacheEntry> {
  const key = app as unknown as object;
  activeCacheApp = key;
  let cache = parseCaches.get(key);
  if (!cache) {
    cache = new Map<string, CacheEntry>();
    parseCaches.set(key, cache);
  }
  return cache;
}

function parseCacheGenerationFor(app: App): Map<string, number> {
  const key = app as unknown as object;
  let generations = parseCacheGenerations.get(key);
  if (!generations) {
    generations = new Map<string, number>();
    parseCacheGenerations.set(key, generations);
  }
  return generations;
}

/** Fence an in-flight parse for one path without discarding its fresh cache entry. */
function advanceParseCacheGeneration(app: App, path: string): number {
  const generations = parseCacheGenerationFor(app);
  const next = (generations.get(path) ?? 0) + 1;
  generations.set(path, next);
  return next;
}

/** Fence an in-flight whole-vault publication while retaining a corrected index. */
function advancePlasmidIdentityGeneration(app: App): number {
  const key = app as unknown as object;
  const next = (plasmidIdentityGenerations.get(key) ?? 0) + 1;
  plasmidIdentityGenerations.set(key, next);
  return next;
}

function parseCacheLifecycleFor(app: App): number {
  const key = app as unknown as object;
  return parseCacheLifecycles.get(key) ?? 0;
}

function plasmidIdentityGenerationFor(app: App): number {
  return plasmidIdentityGenerations.get(app as unknown as object) ?? 0;
}

function invalidatePlasmidIdentityIndex(key: object): void {
  plasmidIdentityIndexes.delete(key);
  plasmidIdentityGenerations.set(key, (plasmidIdentityGenerations.get(key) ?? 0) + 1);
}

function capturePlasmidIdentityToken(app: App): Pick<VaultPlasmidIdentityIndex, "generation" | "lifecycle" | "globalLifecycle"> {
  return {
    generation: plasmidIdentityGenerationFor(app),
    lifecycle: parseCacheLifecycleFor(app),
    globalLifecycle: parseCacheGlobalLifecycle,
  };
}

function isCurrentPlasmidIdentityToken(
  app: App,
  token: Pick<VaultPlasmidIdentityIndex, "generation" | "lifecycle" | "globalLifecycle">,
): boolean {
  return token.generation === plasmidIdentityGenerationFor(app)
    && token.lifecycle === parseCacheLifecycleFor(app)
    && token.globalLifecycle === parseCacheGlobalLifecycle;
}

function waitForUiTurn(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function isRecentlyModifiedVaultFile(file: TFile): boolean {
  return Date.now() - (file.stat?.mtime ?? 0) < RECENT_FILE_CACHE_BYPASS_MS;
}

/** Keep one stalled adapter read from leaving a vault-backed workflow waiting
 * forever. Local reads normally resolve in the same tick; the generous
 * deadline only affects pathological adapters or a read orphaned by a plugin
 * hot reload. The late promise is ignored by the caller. */
function readWithDeadline(file: TFile, read: () => Promise<string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out reading ${file.path} after ${PLASMID_FILE_READ_TIMEOUT_MS} ms`));
    }, PLASMID_FILE_READ_TIMEOUT_MS);
    let pending: Promise<string>;
    try {
      pending = read();
    } catch (error) {
      clearTimeout(timer);
      reject(error);
      return;
    }
    pending.then(
      (content) => {
        clearTimeout(timer);
        resolve(content);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function cachedReadWithDeadline(app: App, file: TFile): Promise<string> {
  return readWithDeadline(file, () => app.vault.cachedRead(file));
}

function freshReadWithDeadline(app: App, file: TFile): Promise<string> {
  return readWithDeadline(file, () => app.vault.read(file));
}

/**
 * Remove a single path from the cache. Safe to call for paths not in the cache.
 */
export function invalidatePlasmidCache(path: string, app?: App): void {
  // Callers with an app can evict exactly that vault. The optional argument
  // keeps the helper backwards-compatible for external integrations; those
  // callers should prefer passing their App so another same-path vault is
  // never touched.
  if (app) {
    importIdentityCaches.get(app)?.delete(path);
    parseCacheFor(app).delete(path);
    const generations = parseCacheGenerationFor(app);
    generations.set(path, (generations.get(path) ?? 0) + 1);
    invalidatePlasmidIdentityIndex(app as unknown as object);
  } else if (activeCacheApp) {
    importIdentityCaches.get(activeCacheApp)?.delete(path);
    parseCaches.get(activeCacheApp)?.delete(path);
    const generations = parseCacheGenerations.get(activeCacheApp);
    if (generations) generations.set(path, (generations.get(path) ?? 0) + 1);
    invalidatePlasmidIdentityIndex(activeCacheApp);
  }
}

/** Evict both present and historical children when a folder changes paths. */
export function invalidatePlasmidFolderCache(path: string, app: App): void {
  const prefix = `${path}/`;
  const paths = new Set([
    ...parseCacheFor(app).keys(),
    ...(importIdentityCaches.get(app)?.keys() ?? []),
    ...parseCacheGenerationFor(app).keys(),
  ]);
  // A child read may still be in flight without a cache entry yet.
  parseCacheLifecycles.set(app, parseCacheLifecycleFor(app) + 1);
  for (const child of paths) if (child.startsWith(prefix)) invalidatePlasmidCache(child, app);
}

/**
 * Clear the entire cache. Used on plugin unload / vault teardown.
 */
export function clearPlasmidCache(app?: App): void {
  // A plugin unload should only clear its own App bucket when multiple
  // plugin/test instances share this module. Keep the no-argument form as a
  // deliberate global reset for legacy callers and isolated test teardown.
  if (app) {
    const key = app as unknown as object;
    importIdentityCaches.delete(key);
    parseCaches.delete(key);
    parseCacheLifecycles.set(key, parseCacheLifecycleFor(app) + 1);
    parseCacheGenerations.delete(key);
    plasmidIdentityIndexes.delete(key);
    plasmidIdentityGenerations.delete(key);
    plasmidIdentityBuilds.delete(key);
    if (activeCacheApp === key) activeCacheApp = null;
    cancelRefreshTimer(key);
  } else {
    // Replacing the WeakMap drops every app-scoped map without retaining any
    // App object.
    parseCaches = new WeakMap<object, Map<string, CacheEntry>>();
    importIdentityCaches = new WeakMap<object, Map<string, ImportIdentityEntry>>();
    parseCacheGenerations = new WeakMap<object, Map<string, number>>();
    parseCacheLifecycles = new WeakMap<object, number>();
    plasmidIdentityIndexes = new WeakMap<object, VaultPlasmidIdentityIndex>();
    plasmidIdentityGenerations = new WeakMap<object, number>();
    plasmidIdentityBuilds = new WeakMap<object, VaultPlasmidIdentityBuild>();
    parseCacheGlobalLifecycle++;
    activeCacheApp = null;
    for (const timer of refreshTimerHandles) clearTimeout(timer);
    refreshTimerHandles.clear();
    refreshTimers = new WeakMap<object, ReturnType<typeof setTimeout>>();
  }
}

/**
 * Read-only peek into the plasmid parse cache for one file.
 *
 * Returns the cached {@link VaultPlasmid} only when a cache entry exists AND
 * its recorded mtime matches the file's current stat mtime — i.e. the entry
 * is provably fresh under the same contract `getCachedOrParse` uses. A fresh
 * entry whose plasmid is `null` (the note has no parsable plasmid block)
 * also returns `null`, so callers simply fall back to their own read+parse
 * path in that case.
 *
 * This never mutates the cache, never creates the per-app map (unlike
 * `parseCacheFor`, which also flips `activeCacheApp`), and never touches
 * disk. It exists so read-only surfaces like the plasmid hover preview can
 * reuse the warm parse cache instead of re-reading + re-parsing the note on
 * every event.
 */
export function peekCachedVaultPlasmid(app: App, file: TFile): VaultPlasmid | null {
  // Teardown defense-in-depth, same as the other cache entry points.
  if (!app || !file?.path) return null;
  const cached = parseCaches.get(app as unknown as object)?.get(file.path);
  if (!cached || cached.mtime !== (file.stat?.mtime ?? 0) || cached.size !== (file.stat?.size ?? 0)) return null;
  return cached.plasmid;
}

/**
 * Cheap pre-filter checks.
 *
 * `loadVaultPlasmids` is hit by 20+ modal opens. Reading the full body of
 * every .md file via `cachedRead` just to test for the substring
 * "```plasmid" would waste I/O for the typical vault where most notes have
 * no plasmid block.
 *
 * A metadata-cache pre-filter short-circuits the read:
 *
 *   **Metadata-cache `sections` check** — Obsidian's metadata cache
 *      already knows the structural section list of every parsed note
 *      (headings, code blocks, paragraphs, etc.). If the cache reports no
 *      `type === "code"` section, the file cannot contain a plasmid block.
 *
 * There is deliberately no minimum-size shortcut here: a valid plasmid block
 * can be smaller than any useful conservative floor. The metadata sections
 * check is the only safe structural pre-filter.
 *
 * Cold-start safety: the metadata cache may not be populated immediately
 * after vault load. When `getFileCache(file)` returns `undefined` we
 * conservatively fall through to the original `cachedRead` path so we
 * don't drop real plasmid notes during startup.
 *
 * Returns `true` if the file is worth reading, `false` if we can skip it.
 *
 * Exported so other legacy body-scans (`strategy-canvas-modal` plasmid
 * picker) reuse the identical prefilter contract instead of re-deriving it.
 */
export function shouldReadFileForPlasmid(app: App, file: TFile): boolean {
  // Defense-in-depth: cache may outlive its `app` during plugin
  // reload teardown. Skip the read rather than dereference null.
  if (!app) return false;
  // Obsidian's metadata-cache `sections` can lag behind a just-created or
  // externally modified note. Read fresh files directly so new plasmids show
  // up immediately in workflow selectors instead of being cached as null.
  if (isRecentlyModifiedVaultFile(file)) return true;
  const cache = app.metadataCache.getFileCache(file);
  // Cold-start fallback — if the cache isn't populated yet, conservatively
  // fall through to the read path so we don't miss real plasmid notes
  // during early vault load.
  if (!cache) return true;

  const sections = cache.sections;
  if (!sections) {
    // Metadata cached but no `sections` array — same conservative fallback.
    return true;
  }

  // If no section is a code block, the file cannot contain a plasmid block.
  for (const sec of sections) {
    if (sec.type === "code") return true;
  }
  return false;
}

interface ReadAndParseResult {
  readonly plasmid: VaultPlasmid | null;
  /** The outcome was based on a complete source read or a trusted prefilter. */
  readonly identityComplete: boolean;
  /** Present only when a note body was read and hashed for this result. */
  readonly revision?: VaultRevision;
}

async function readAndParse(
  app: App,
  file: TFile,
): Promise<ReadAndParseResult> {
  // Defense-in-depth: this is the chief async cache populator. If
  // the plugin tore down while we were queued, bail before any deref.
  if (!app) return { plasmid: null, identityComplete: false };
  try {
    // Cheap pre-filter via metadata-cache `sections`
    // so we skip cachedRead entirely on files that clearly cannot contain a
    // plasmid block.
    if (!shouldReadFileForPlasmid(app, file)) {
      return { plasmid: null, identityComplete: true };
    }

    const content = await cachedReadWithDeadline(app, file);
    return {
      plasmid: parseVaultPlasmidContent(app, file, content),
      identityComplete: true,
      revision: computeVaultRevision(content),
    };
  } catch {
    return { plasmid: null, identityComplete: false };
  }
}

/**
 * Load one selected plasmid note from its current vault body.
 *
 * Unlike `loadVaultPlasmids`, this path does not enumerate the vault, consult
 * `parseCache`, use metadata-cache section prefilters, or call `cachedRead`.
 * It is intended for execution-time revalidation after a workflow has held a
 * picker snapshot open: the selected `TFile` is read through `vault.read`,
 * reparsed, and projected into the same `VaultPlasmid` shape as the indexed
 * loader. The selected note must also stay within the indexed
 * `NOTE_SIZE_LIMIT` before any body read; missing paths, folders, oversized,
 * unreadable files, and invalid/non-plasmid notes fail closed with `null`.
 * An optional prior entry reuses DNA metrics only after the fresh read proves
 * that its complete source revision is unchanged.
 */
export async function loadFreshVaultPlasmidByPath(
  app: App,
  path: string,
  previous?: VaultPlasmid,
): Promise<VaultPlasmid | null> {
  if (!app || !path) return null;
  try {
    for (;;) {
      const file = app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) return null;
      // Match VaultSequenceIndex's pre-read note budget. This is deliberately a
      // stat-only guard: a selected path must not make the execution path
      // allocate/read an unbounded markdown body. Unknown or malformed sizes
      // fail closed just like a missing or unreadable file.
      const size = file.stat?.size;
      if (!Number.isSafeInteger(size) || size < 0 || size > NOTE_SIZE_LIMIT) return null;
      const mtime = file.stat?.mtime ?? 0;
      const content = await freshReadWithDeadline(app, file);
      if (file.path !== path || app.vault.getAbstractFileByPath(path) !== file) return null;
      // A sync can finish rewriting after the read captured its bytes, without
      // emitting another event. Only a read with stable stats may be published.
      if ((file.stat?.mtime ?? 0) !== mtime || file.stat?.size !== size) continue;
      const revision = previous ? computeVaultRevision(content) : undefined;
      // A metadata catch-up event still reads source, but unchanged biology
      // keeps its parsed model and computed DNA metrics.
      if (previous?.path === path && previous.sourceRevision === revision) return previous;
      return parseVaultPlasmidContent(app, file, content, revision);
    }
  } catch {
    return null;
  }
}

/**
 * Explicitly repair repeated feature ids in one vault note.
 *
 * This is deliberately not called from parsing, indexing, or normal UI reads.
 * The caller must supply the sha256 revision obtained from a prior read. The
 * live `vault.process` callback checks that same token immediately before
 * returning the source-preserving repair, so a stale picker cannot overwrite
 * a newer user/agent edit. Only the affected `id:` scalar is changed; all
 * comments, unknown qualifiers, ordering, and surrounding prose survive.
 */
export async function repairDuplicateFeatureIdsInVault(
  app: App,
  path: string,
  opts: { expectedRevision?: string; beforeWrite?: (source: string, next: string) => Promise<void> } = {},
): Promise<DuplicateFeatureIdRepairResult> {
  const cleanPath = String(path ?? "").trim();
  if (!app || !cleanPath) throw new Error("A vault-relative plasmid path is required.");
  const expected = normalizeVaultRevision(opts.expectedRevision);
  if (!expected) {
    throw new DuplicateFeatureIdRepairRevisionRequiredError(cleanPath);
  }

  const file = app.vault.getAbstractFileByPath(cleanPath);
  if (!(file instanceof TFile)) {
    throw new Error(`Could not find plasmid note "${cleanPath}".`);
  }

  const initialSource = await freshReadWithDeadline(app, file);
  const initialRevision = computeVaultRevision(initialSource);
  if (initialRevision !== expected) {
    throw new DuplicateFeatureIdRepairConflictError(cleanPath, expected, initialRevision);
  }

  const initialParsed = parsePlasmidSourceForIdentityRepair(initialSource, cleanPath);
  const initialRepair = repairDuplicateFeatureIdsInSource(initialSource, initialParsed);
  if (initialRepair.repairs.length === 0) {
    return {
      path: cleanPath,
      changed: false,
      revisionBefore: initialRevision,
      revisionAfter: initialRevision,
      repairs: [],
    };
  }

  await opts.beforeWrite?.(initialSource, initialRepair.source);
  let revisionBefore = initialRevision;
  let revisionAfter = initialRevision;
  let repairs: FeatureIdRepair[] = [];
  await app.vault.process(file, (liveSource) => {
    const liveRevision = computeVaultRevision(liveSource);
    if (liveRevision !== expected) {
      throw new DuplicateFeatureIdRepairConflictError(cleanPath, expected, liveRevision);
    }
    revisionBefore = liveRevision;
    const liveParsed = parsePlasmidSourceForIdentityRepair(liveSource, cleanPath);
    const liveRepair = repairDuplicateFeatureIdsInSource(liveSource, liveParsed);
    repairs = liveRepair.repairs;
    revisionAfter = computeVaultRevision(liveRepair.source);
    return liveRepair.source;
  });

  return {
    path: cleanPath,
    changed: repairs.length > 0,
    revisionBefore,
    revisionAfter,
    repairs,
  };
}

function parsePlasmidSourceForIdentityRepair(source: string, path: string): Plasmid {
  const block = extractFirstPlasmidBlock(source);
  if (!block) throw new Error(`"${path}" no longer contains a plasmid block.`);
  const parsed = parsePlasmidBlock(block);
  if (!parsed.ok) {
    throw new Error(
      `Could not parse "${path}" before identity repair: ${parsed.errors.map((error) => error.message).join("; ")}`,
    );
  }
  return parsed.plasmid;
}

function parseVaultPlasmidContent(
  app: App,
  file: TFile,
  content: string,
  revision?: VaultRevision,
): VaultPlasmid | null {
  const block = extractFirstPlasmidBlock(content);
  if (!block) return null;
  const result = parsePlasmidBlock(block);
  if (!result.ok) return null;

  const sourceFrontmatter = parseSourceFrontmatter(content).frontmatter;
  const frontmatter = readMolBioFrontmatterRecord(readCloningNoteMetadata(content, sourceFrontmatter));
  const sourceTags = sourceFrontmatter?.tags;
  // Full-note reads use frontmatter as the authoritative stable identity.
  // The optional block id is the portable fallback for standalone blocks.
  let normalized = result.plasmid;
  let featureIdentityConflict: DuplicateFeatureIdentityConflict | undefined;
  try {
    // Legacy notes with missing ids still receive the existing lazy ids. An
    // explicit duplicate is different: preserve the parsed rows in the index
    // so the user can see and repair the conflict, but never normalize or
    // mutate it on an ordinary read.
    normalized = ensurePlasmidFeatureIds(result.plasmid, { rejectDuplicates: true });
  } catch (error) {
    if (!(error instanceof DuplicateFeatureIdError)) throw error;
    featureIdentityConflict = duplicateFeatureIdentityConflict(error.groups);
    normalized = result.plasmid;
  }
  normalized = hydratePlasmidId(normalized, frontmatter.molbioId);

  let uniqueCutters: number | null | undefined = normalized.sequence ? undefined : null;
  // Readiness is local work state, not source data for snapshots or exports.
  return Object.defineProperty({
    id: normalized.id,
    sourceRevision: revision ?? computeVaultRevision(content),
    name: normalized.name || file.basename,
    path: file.path,
    plasmid: normalized,
    folder: file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : "/",
    // YAML tags belong to this source revision. Inline tags come from
    // MetadataCache and may arrive later, without a new DNA revision.
    get tags() { return extractTags(app, file, sourceTags); },
    gc: normalized.sequence ? gcContent(normalized.sequence) : null,
    get uniqueCuttersReady() { return uniqueCutters !== undefined; },
    get uniqueCutters() {
      if (uniqueCutters === undefined) uniqueCutters = countUniqueCutters(normalized.sequence!, normalized.topology);
      return uniqueCutters;
    },
    ...projectSavedVerification(frontmatter.verification, normalized),
    verificationSummary: frontmatter.verification?.summary,
    verificationNeedsReview: frontmatter.verification?.needsReview ?? false,
    isPrivate: frontmatter.isPrivate,
    staleProduct: sourceFrontmatter?.["molbio-stale-product"] ? String(sourceFrontmatter["molbio-stale-product"]) : undefined,
    hasSequence: normalized.sequence != null,
    featureIdentityConflict,
  }, "uniqueCuttersReady", { enumerable: false });
}

async function getCachedOrParse(
  app: App,
  file: TFile,
  requireCompleteIdentity = false,
): Promise<ReadAndParseResult> {
  // Defense-in-depth: timer / queued scan fires after teardown.
  // Don't poison the cache with a parse that ran against a null app.
  if (!app) return { plasmid: null, identityComplete: false };
  const parseCache = parseCacheFor(app);
  const cachePath = file.path;
  const mtime = file.stat?.mtime ?? 0;
  const size = file.stat?.size ?? 0;
  const generation = parseCacheGenerationFor(app).get(cachePath) ?? 0;
  const lifecycle = parseCacheLifecycleFor(app);
  const globalLifecycle = parseCacheGlobalLifecycle;
  const cached = parseCache.get(cachePath);
  if (cached && cached.mtime === mtime && cached.size === size) {
    if (cached.plasmid === null && isRecentlyModifiedVaultFile(file)) {
      parseCache.delete(cachePath);
    } else if (requireCompleteIdentity && !cached.identityComplete) {
      parseCache.delete(cachePath);
    } else {
      return {
        plasmid: cached.plasmid,
        identityComplete: cached.identityComplete,
        revision: cached.revision,
      };
    }
  }
  const parsed = await readAndParse(app, file);
  const currentGeneration = parseCacheGenerationFor(app).get(cachePath) ?? 0;
  const stillCurrent = currentGeneration === generation
    && parseCacheLifecycleFor(app) === lifecycle
    && parseCacheGlobalLifecycle === globalLifecycle
    && file.path === cachePath
    && (file.stat?.mtime ?? 0) === mtime
    && (file.stat?.size ?? 0) === size;
  if (!stillCurrent) {
    if (currentGeneration === generation
      && parseCacheLifecycleFor(app) === lifecycle
      && parseCacheGlobalLifecycle === globalLifecycle
      && file.path === cachePath) {
      // Stats changed without an invalidation event. Retry this file rather
      // than let a full bridge projection cache an incomplete scan.
      return getCachedOrParse(app, file, requireCompleteIdentity);
    }
    // The result belongs to an old path/mtime generation. Do not expose that
    // stale snapshot under the new path to the caller that awaited this scan;
    // the next scan will read the current file. Returning null also keeps a
    // rename/modify event fail-closed instead of briefly displaying OLD data.
    return { plasmid: null, identityComplete: false };
  }
  if (parsed.plasmid !== null || !isRecentlyModifiedVaultFile(file)) {
    parseCache.set(cachePath, {
      mtime,
      size,
      plasmid: parsed.plasmid,
      identityComplete: parsed.identityComplete,
      revision: parsed.revision,
    });
  } else {
    parseCache.delete(cachePath);
  }
  return parsed;
}

// ────────────────────────────────────────────────────────────────────────────
// Vault scan
// ────────────────────────────────────────────────────────────────────────────

/**
 * Scan the vault for all markdown files containing a ```plasmid block,
 * parse each, and return sorted VaultPlasmid entries. Uses the module-level
 * cache — repeat calls for unchanged files skip cachedRead + parse.
 */
export async function loadVaultPlasmids(app: App): Promise<VaultPlasmid[]> {
  const key = app as unknown as object;
  pickerLoads.set(key, (pickerLoads.get(key) ?? 0) + 1);
  warmupCancels.get(key)?.();
  try {
    return await loadVaultPlasmidsInternal(app, false);
  } finally {
    pickerLoads.set(key, (pickerLoads.get(key) ?? 1) - 1);
  }
}

const pickerLoads = new WeakMap<object, number>();

export interface VaultPlasmidCandidate {
  file: TFile;
  /** The shared note index's source snapshot, when already read. */
  sourceText?: string;
  mtime?: number;
  size?: number;
}

/** Load only plasmid candidates selected by the shared vault note index. */
export async function loadVaultPlasmidsFromCandidates(
  app: App,
  candidates: readonly VaultPlasmidCandidate[],
): Promise<VaultPlasmid[]> {
  if (!app) return [];
  const files = candidates.flatMap((candidate) => {
    const file = candidate.file;
    if (!file || file.extension.toLowerCase() !== "md") return [];
    const mtime = file.stat?.mtime ?? 0;
    const size = file.stat?.size ?? 0;
    if ((candidate.mtime !== undefined && candidate.mtime !== mtime)
      || (candidate.size !== undefined && candidate.size !== size)) return [];
    if (candidate.sourceText !== undefined) {
      const cache = parseCacheFor(app);
      const revision = computeVaultRevision(candidate.sourceText);
      const cached = cache.get(file.path);
      if (cached?.mtime === mtime && cached.size === size && cached.revision === revision) return [file];
      const plasmid = parseVaultPlasmidContent(app, file, candidate.sourceText);
      cache.set(file.path, {
        mtime,
        size,
        plasmid,
        identityComplete: true,
        revision,
      });
    }
    return [file];
  });
  const key = app as unknown as object;
  pickerLoads.set(key, (pickerLoads.get(key) ?? 0) + 1);
  warmupCancels.get(key)?.();
  try {
    return await loadVaultPlasmidsInternal(app, false, {
      candidateFiles: files,
      scopeAlreadyApplied: true,
      publishIdentityIndex: false,
    });
  } finally {
    pickerLoads.set(key, (pickerLoads.get(key) ?? 1) - 1);
  }
}

/**
 * A strict identity rebuild retries only entries whose previous parse failed.
 * Ordinary picker scans retain their current best-effort behavior; the public
 * duplicate diagnostic must instead fail closed if any vault body is unreadable.
 */
async function loadVaultPlasmidsInternal(
  app: App,
  requireCompleteIdentity: boolean,
  options: {
    candidateFiles?: readonly TFile[];
    scopeAlreadyApplied?: boolean;
    publishIdentityIndex?: boolean;
  } = {},
): Promise<VaultPlasmid[]> {
  // Defense-in-depth: bridge / MCP / background warm-up may call us
  // after the plugin has begun teardown. Return an empty index rather than
  // crash on the null vault deref below.
  if (!app) return [];
  const parseCache = parseCacheFor(app);
  const identityToken = capturePlasmidIdentityToken(app);
  // Filter out test fixtures so they never appear in PCR/ligation/Gibson/etc. modals
  const includeUiFixtures = Boolean((globalThis as any).__molbioIncludeUiFixtures);
  const notebookTemplatesFolder = getMolBioPlugin<{ settings?: { notebookTemplatesFolder?: string } }>(
    (app as unknown as { plugins?: { plugins?: Record<string, { settings?: { notebookTemplatesFolder?: string } }> } }).plugins?.plugins,
  )?.settings?.notebookTemplatesFolder;
  const markdownFiles = options.candidateFiles ?? app.vault.getMarkdownFiles();
  const exportRoots = options.scopeAlreadyApplied ? new Set<string>() : vaultExportRoots(app, markdownFiles);
  const files = options.scopeAlreadyApplied
    ? [...markdownFiles]
    : markdownFiles.filter((f) => isDefaultScopePath(f.path, { includeUiFixtures, exportRoots, notebookTemplatesFolder }));
  // Fast path: when every candidate file is already in
  // `parseCache` with a matching mtime, skip the per-16-file `waitForUiTurn`
  // yields entirely. On warm-cache modal opens this eliminates ~313
  // microtasks per call on the typical 5K-markdown / 50-plasmid vault, so
  // the modal can paint in the same animation frame the user clicked.
  let allWarm = true;
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const cached = parseCache.get(file.path);
    if (
      !cached
      || cached.mtime !== (file.stat?.mtime ?? 0)
      || cached.size !== (file.stat?.size ?? 0)
      || (cached.plasmid === null && isRecentlyModifiedVaultFile(file))
      || (requireCompleteIdentity && !cached.identityComplete)
    ) {
      allWarm = false;
      break;
    }
  }
  if (allWarm) {
    const fastResults: VaultPlasmid[] = [];
    for (let i = 0; i < files.length; i++) {
      const vp = parseCache.get(files[i].path)!.plasmid;
      if (vp) fastResults.push(vp);
    }
    fastResults.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
    const identityComplete = files.every((file) => parseCache.get(file.path)?.identityComplete === true);
    return options.publishIdentityIndex === false
      ? annotateDuplicatePlasmidIds(fastResults)
      : publishCompletePlasmidIdentityIndex(app, annotateDuplicatePlasmidIds(fastResults), identityToken, identityComplete, requireCompleteIdentity);
  }

  // Slow path: at least one entry is missing or stale — read/parse with
  // periodic UI yields so we don't jank the main thread on cold vaults.
  const results: VaultPlasmid[] = [];
  let identityComplete = true;
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const parsed = await getCachedOrParse(app, file, requireCompleteIdentity);
    if (parsed.plasmid) results.push(parsed.plasmid);
    // A successfully read ordinary note may deliberately remain uncached.
    // Its actual read outcome, not cache presence, establishes completeness.
    if (!parsed.identityComplete) identityComplete = false;
    if (i > 0 && i % PLASMID_SCAN_UI_YIELD_INTERVAL === 0) {
      await waitForUiTurn();
    }
  }
  results.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
  return options.publishIdentityIndex === false
    ? annotateDuplicatePlasmidIds(results)
    : publishCompletePlasmidIdentityIndex(app, annotateDuplicatePlasmidIds(results), identityToken, identityComplete, requireCompleteIdentity);
}

/**
 * Return every current vault path with `id`, sharing one full rebuild when
 * the reverse index is absent or invalidated. Once warm this never enumerates
 * markdown files or reads another note body.
 *
 * The selected caller still owns its fresh source read. This index only
 * contributes the complete set of other path identities, and never returns a
 * partial cache as evidence that an id is unique.
 */
export async function getVaultDuplicatePlasmidIdPaths(
  app: App,
  id: string,
): Promise<readonly string[]> {
  const cleanId = String(id ?? "").trim();
  if (!app || !cleanId) return EMPTY_PLASMID_ID_PATHS;

  for (;;) {
    const index = currentPlasmidIdentityIndex(app);
    if (index) return index.pathsById.get(cleanId) ?? EMPTY_PLASMID_ID_PATHS;

    const token = capturePlasmidIdentityToken(app);
    const key = app as unknown as object;
    const pending = plasmidIdentityBuilds.get(key);
    if (
      pending
      && pending.generation === token.generation
      && pending.lifecycle === token.lifecycle
      && pending.globalLifecycle === token.globalLifecycle
    ) {
      await pending.promise;
    } else {
      const promise = loadVaultPlasmidsInternal(app, true).then(() => undefined);
      const build: VaultPlasmidIdentityBuild = { ...token, promise };
      plasmidIdentityBuilds.set(key, build);
      try {
        await promise;
      } finally {
        if (plasmidIdentityBuilds.get(key) === build) plasmidIdentityBuilds.delete(key);
      }
    }
    // An event can invalidate the index while its shared build is pending.
    // Loop and await the next generation rather than publishing stale paths.
  }
}

const EMPTY_PLASMID_ID_PATHS: readonly string[] = Object.freeze([]);

/**
 * Capture the one-path index state before a detail reader awaits `vault.read`.
 * A later reconciliation may update that same path only when no newer
 * publication replaced the path's identity in the meantime.
 */
export function captureVaultPlasmidIdentityReadFence(
  app: App,
  path: string,
): VaultPlasmidIdentityReadFence {
  const index = currentPlasmidIdentityIndex(app);
  const token = capturePlasmidIdentityToken(app);
  const indexedIdentity = index?.identityByPath.get(path);
  return Object.freeze({
    ...token,
    indexPresent: index !== null,
    ...(indexedIdentity ? {
      indexedIdentity: Object.freeze({ ...indexedIdentity }),
    } : {}),
  });
}

/**
 * Apply an exact selected-path detail read to a still-current duplicate-id
 * index. This is deliberately local: it neither reads nor enumerates the
 * vault, and it yields if a rebuild published a different identity for the
 * path while the detail read was pending.
 */
export function reconcileFreshVaultPlasmidIdentityPath(
  app: App,
  fence: VaultPlasmidIdentityReadFence,
  fresh: {
    path: string;
    source: string;
    revision: VaultRevision;
    file: TFile;
    mtime: number;
  },
): boolean {
  if (!app || !fence || !fresh?.path || !fresh.revision) return false;
  if (!isCurrentPlasmidIdentityToken(app, fence)) return false;

  const key = app as unknown as object;
  const index = currentPlasmidIdentityIndex(app);
  // A published index that arrived after the read began is authoritative. If
  // no index exists yet, the exact source may still refresh the parse cache
  // for the upcoming shared rebuild.
  if (fence.indexPresent && !index) return false;
  if (!fence.indexPresent && index) return false;

  const indexedIdentity = index?.identityByPath.get(fresh.path);
  if (index && !sameIndexedIdentity(indexedIdentity, fence.indexedIdentity)) return false;

  // The complete index already has this exact source revision. Its cached
  // projection is therefore current too; avoid parsing the same detail body
  // twice on ordinary unchanged detail reads.
  if (indexedIdentity?.revision === fresh.revision) return true;

  if (
    fresh.file.path !== fresh.path
    || app.vault.getAbstractFileByPath(fresh.path) !== fresh.file
    || (fresh.file.stat?.mtime ?? 0) !== fresh.mtime
  ) {
    return false;
  }
  const freshPlasmid = parseVaultPlasmidContent(app, fresh.file, fresh.source);
  if (!freshPlasmid) return false;

  const parseCache = parseCacheFor(app);
  const cachedIdentity = parseCache.get(fresh.path);
  const revisionChanged = cachedIdentity?.revision !== fresh.revision;
  const id = cleanPlasmidIdentityId(freshPlasmid.id);
  parseCache.set(fresh.path, {
    mtime: fresh.mtime,
    size: fresh.file.stat?.size ?? 0,
    plasmid: freshPlasmid,
    identityComplete: true,
    revision: fresh.revision,
  });

  let pathsById: ReadonlyMap<string, readonly string[]> | undefined;
  let identityByPath: ReadonlyMap<string, VaultPlasmidIndexedIdentity> | undefined;
  if (index) {
    const nextPathsById = new Map(index.pathsById);
    if (indexedIdentity?.id) {
      const remaining = (nextPathsById.get(indexedIdentity.id) ?? [])
        .filter((path) => path !== fresh.path);
      if (remaining.length === 0) nextPathsById.delete(indexedIdentity.id);
      else nextPathsById.set(indexedIdentity.id, Object.freeze(remaining));
    }
    if (id) {
      const paths = new Set(nextPathsById.get(id) ?? []);
      paths.add(fresh.path);
      nextPathsById.set(id, Object.freeze([...paths].sort((a, b) => a.localeCompare(b))));
    }

    const nextIdentityByPath = new Map(index.identityByPath);
    nextIdentityByPath.set(fresh.path, Object.freeze({
      ...(id ? { id } : {}),
      revision: fresh.revision,
    }));
    pathsById = nextPathsById;
    identityByPath = nextIdentityByPath;
  }

  if (revisionChanged) {
    advanceParseCacheGeneration(app, fresh.path);
    const generation = advancePlasmidIdentityGeneration(app);
    if (index) {
      plasmidIdentityIndexes.set(key, {
        ...index,
        generation,
        pathsById: pathsById!,
        identityByPath: identityByPath!,
      });
    }
  } else if (index) {
    plasmidIdentityIndexes.set(key, {
      ...index,
      pathsById: pathsById!,
      identityByPath: identityByPath!,
    });
  }
  return true;
}

function currentPlasmidIdentityIndex(app: App): VaultPlasmidIdentityIndex | null {
  const index = plasmidIdentityIndexes.get(app as unknown as object);
  return index && isCurrentPlasmidIdentityToken(app, index) ? index : null;
}

function sameIndexedIdentity(
  left: VaultPlasmidIndexedIdentity | undefined,
  right: Readonly<VaultPlasmidIndexedIdentity> | undefined,
): boolean {
  return left?.id === right?.id && left?.revision === right?.revision;
}

function cleanPlasmidIdentityId(id: string | undefined): string | undefined {
  const clean = id?.trim();
  return clean || undefined;
}

function publishCompletePlasmidIdentityIndex(
  app: App,
  entries: VaultPlasmid[],
  token: Pick<VaultPlasmidIdentityIndex, "generation" | "lifecycle" | "globalLifecycle">,
  identityComplete: boolean,
  requireCompleteIdentity: boolean,
): VaultPlasmid[] {
  if (!isCurrentPlasmidIdentityToken(app, token)) return entries;

  const key = app as unknown as object;
  if (!identityComplete) {
    plasmidIdentityIndexes.delete(key);
    // Storage can recover without a note event. Reject this strict attempt,
    // then allow the next lookup to retry instead of caching the failure.
    if (requireCompleteIdentity) throw new VaultPlasmidIdentityIndexUnavailableError();
    return entries;
  }

  const pathsById = new Map<string, string[]>();
  const identityByPath = new Map<string, VaultPlasmidIndexedIdentity>();
  const parseCache = parseCacheFor(app);
  for (const entry of entries) {
    const revision = parseCache.get(entry.path)?.revision;
    if (!revision) {
      // A complete reverse index needs an exact source revision for every
      // member so a later fresh detail read can safely repair its membership.
      // Do not publish an index with an untracked path as uniqueness evidence.
      plasmidIdentityIndexes.delete(key);
      if (requireCompleteIdentity) throw new VaultPlasmidIdentityIndexUnavailableError();
      return entries;
    }
    const id = cleanPlasmidIdentityId(entry.id);
    identityByPath.set(entry.path, Object.freeze({
      ...(id ? { id } : {}),
      revision,
    }));
    if (id) {
      const paths = pathsById.get(id) ?? [];
      paths.push(entry.path);
      pathsById.set(id, paths);
    }
  }
  const readonlyPathsById = new Map<string, readonly string[]>();
  for (const [id, paths] of pathsById) {
    readonlyPathsById.set(id, Object.freeze(paths.sort((a, b) => a.localeCompare(b))));
  }
  plasmidIdentityIndexes.set(key, {
    ...token,
    pathsById: readonlyPathsById,
    identityByPath,
  });
  return entries;
}

/**
 * Annotate every member of a duplicate-id group with the complete set of
 * paths.  Keeping all path-selected entries visible makes the conflict
 * diagnosable in pickers and dashboards; the resolver helper in identity.ts
 * is the only supported way to turn an id into one entry.
 */
export function annotateDuplicatePlasmidIds(entries: VaultPlasmid[]): VaultPlasmid[] {
  const cleanEntries = entries.map((entry) => {
    if (!entry.identityConflict) return entry;
    const clean = Object.defineProperties({}, Object.getOwnPropertyDescriptors(entry)) as VaultPlasmid;
    delete clean.identityConflict;
    return clean;
  });
  const groups = findDuplicatePlasmidIds(cleanEntries);
  if (groups.length === 0) return cleanEntries;
  const byId = new Map<string, DuplicatePlasmidIdGroup>(groups.map((group) => [group.id, group]));
  return cleanEntries.map((entry) => {
    const id = entry.id?.trim();
    const group = id ? byId.get(id) : undefined;
    if (!group) return entry;
    const duplicate = Object.defineProperties({}, Object.getOwnPropertyDescriptors(entry)) as VaultPlasmid;
    duplicate.identityConflict = { code: "duplicate-id", id: group.id, paths: [...group.paths] };
    return duplicate;
  });
}

/**
 * Schedule a background refresh of one path or the whole plasmid index.
 * Used by main.ts so large-vault opens stay warm after modify/rename/create.
 */
export function schedulePlasmidIndexRefresh(app: App, path?: string): void {
  // Defense-in-depth: refresh may be scheduled mid-teardown by a
  // trailing vault event. Cancel any pending timer and bail.
  if (!app) {
    for (const timer of refreshTimerHandles) clearTimeout(timer);
    refreshTimerHandles.clear();
    refreshTimers = new WeakMap<object, ReturnType<typeof setTimeout>>();
    return;
  }
  const appKey = app as unknown as object;
  cancelRefreshTimer(appKey);
  const timer = setTimeout(() => {
    if (refreshTimers.get(appKey) === timer) refreshTimers.delete(appKey);
    refreshTimerHandles.delete(timer);
    // The timer fired after schedule; re-check `app` here too because the
    // 75ms gap is exactly the teardown race window.
    if (!app) return;
    if (path) {
      const maybeFile = app.vault.getAbstractFileByPath(path);
      if (maybeFile instanceof TFile) {
        void getCachedOrParse(app, maybeFile);
      }
      return;
    }
    void loadVaultPlasmids(app);
  }, 75);
  refreshTimers.set(appKey, timer);
  refreshTimerHandles.add(timer);
}

/** Delay used when `requestIdleCallback` is unavailable (tests, old runtimes). */
const PLASMID_WARMUP_FALLBACK_DELAY_MS = 500;
const warmupCancels = new WeakMap<object, () => void>();

/**
 * Warm the plasmid index once the workspace is restored and the renderer is
 * idle, instead of 75 ms into plugin load.
 *
 * At load time the full-vault warm-up competed with Obsidian's own layout
 * restore and with the first paint of any restored MolBio view, and on a
 * cold metadata cache `shouldReadFileForPlasmid` conservatively read every
 * note. By layout-ready the persisted metadata cache is normally populated,
 * so the sections prefilter skips notes that cannot hold a plasmid block.
 * Vault events before then still schedule their own single-file refreshes,
 * and any consumer that needs the index earlier loads it on demand.
 *
 * Returns a cancel function for plugin unload.
 */
export function warmPlasmidIndexWhenIdle(app: App): () => void {
  let cancelled = false;
  let idleHandle: number | null = null;
  let timerHandle: ReturnType<typeof setTimeout> | null = null;
  let files: TFile[] | undefined;
  let cursor = 0;
  let identityToken: ReturnType<typeof capturePlasmidIdentityToken> | undefined;
  let identityComplete = true;
  const results: VaultPlasmid[] = [];
  const notebookTemplatesFolder = getMolBioPlugin<{ settings?: { notebookTemplatesFolder?: string } }>(
    (app as unknown as { plugins?: { plugins?: Record<string, { settings?: { notebookTemplatesFolder?: string } }> } }).plugins?.plugins,
  )?.settings?.notebookTemplatesFolder;
  const exportRoots = new Set<string>();
  const seenFolders = new Set<string>();
  const schedule = (delay = 0): void => {
    if (cancelled) return;
    const idle = (globalThis as {
      requestIdleCallback?: (cb: (deadline: { timeRemaining(): number }) => void) => number;
    }).requestIdleCallback;
    if (typeof idle === "function") idleHandle = idle(run);
    else timerHandle = setTimeout(() => run(), delay);
  };
  const run = (idleDeadline?: { timeRemaining(): number }): void => {
    idleHandle = null;
    timerHandle = null;
    if (cancelled || !app) return;
    if (pickerLoads.get(app as unknown as object)) {
      // The picker uses entries already parsed by this warm-up and owns the
      // remaining scan. Do not restart a second background walk afterward.
      cancelled = true;
      return;
    }
    if (!files) {
      identityToken = capturePlasmidIdentityToken(app);
      files = app.vault.getMarkdownFiles();
    }
    const deadline = performance.now() + 8;
    const processSlice = async (): Promise<void> => {
      while (!cancelled && cursor < files!.length && performance.now() < deadline
        && (idleDeadline?.timeRemaining() ?? 8) > 0) {
        if (pickerLoads.get(app as unknown as object)) {
          cancelled = true;
          break;
        }
        const file = files![cursor++];
        const parts = file.path.split("/");
        parts.pop();
        for (let depth = 1; depth <= parts.length; depth++) {
          const folder = parts.slice(0, depth).join("/");
          if (seenFolders.has(folder)) continue;
          seenFolders.add(folder);
          if (app.vault.getAbstractFileByPath(`${folder}/ro-crate-metadata.json`)) exportRoots.add(folder);
        }
        if (!isDefaultScopePath(file.path, { exportRoots, notebookTemplatesFolder })) continue;
        const parsed = await getCachedOrParse(app, file);
        if (parsed.plasmid) results.push(parsed.plasmid);
        if (!parsed.identityComplete) identityComplete = false;
      }
      if (cancelled) return;
      if (cursor < files!.length) {
        schedule();
      } else if (identityToken && !pickerLoads.get(app as unknown as object)) {
        results.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
        publishCompletePlasmidIdentityIndex(
          app, annotateDuplicatePlasmidIds(results), identityToken, identityComplete, false,
        );
        warmupCancels.delete(app as unknown as object);
      }
    };
    void processSlice();
  };
  const onLayoutReady = (): void => {
    if (cancelled) return;
    schedule(PLASMID_WARMUP_FALLBACK_DELAY_MS);
  };
  const cancel = (): void => {
    cancelled = true;
    warmupCancels.delete(app as unknown as object);
    if (idleHandle !== null) {
      const cancelIdle = (globalThis as { cancelIdleCallback?: (handle: number) => void }).cancelIdleCallback;
      if (typeof cancelIdle === "function") cancelIdle(idleHandle);
      idleHandle = null;
    }
    if (timerHandle !== null) {
      clearTimeout(timerHandle);
      timerHandle = null;
    }
  };
  warmupCancels.set(app as unknown as object, cancel);
  const workspace = app?.workspace as { onLayoutReady?: (cb: () => void) => void } | undefined;
  if (workspace && typeof workspace.onLayoutReady === "function") {
    workspace.onLayoutReady(onLayoutReady);
  } else {
    onLayoutReady();
  }
  return cancel;
}

/**
 * Give one freshly loaded plasmid the same duplicate-id `identityConflict`
 * the indexed listing would carry, using only the in-memory parse cache: no
 * reads, no UI yields. Response builders that already hold a fresh
 * single-file entry (bridge create/rename) use this instead of paying a
 * vault pass just for the flag. Best effort by design: notes the cache has
 * not seen yet cannot contribute a conflict.
 */
export function annotateFreshPlasmidAgainstCache(app: App, fresh: VaultPlasmid): VaultPlasmid {
  if (!app) return fresh;
  const entries: VaultPlasmid[] = [];
  for (const cached of parseCacheFor(app).values()) {
    if (!cached.plasmid || cached.plasmid.path === fresh.path) continue;
    const file = app.vault.getAbstractFileByPath(cached.plasmid.path);
    if (!(file instanceof TFile) || (file.stat?.mtime ?? 0) !== cached.mtime || (file.stat?.size ?? 0) !== cached.size) continue;
    entries.push(cached.plasmid);
  }
  entries.push(fresh);
  return annotateDuplicatePlasmidIds(entries).find((entry) => entry.path === fresh.path) ?? fresh;
}

function cancelRefreshTimer(app: object): void {
  const timer = refreshTimers.get(app);
  if (timer == null) return;
  clearTimeout(timer);
  refreshTimers.delete(app);
  refreshTimerHandles.delete(timer);
}

// ────────────────────────────────────────────────────────────────────────────
// Derived metadata helpers
// ────────────────────────────────────────────────────────────────────────────

function countUniqueCutters(
  sequence: string,
  topology: "circular" | "linear",
): number {
  const sites = findRestrictionSites(sequence, COMMON_ENZYMES, topology);
  const enzymeCounts = new Map<string, number>();
  for (const s of sites) {
    enzymeCounts.set(s.enzyme.name, (enzymeCounts.get(s.enzyme.name) ?? 0) + 1);
  }
  let uniqueCount = 0;
  for (const count of enzymeCounts.values()) {
    if (count === 1) uniqueCount++;
  }
  return uniqueCount;
}

function extractTags(app: App, file: TFile, sourceTags: unknown): string[] {
  // Defense-in-depth: teardown race — caller is in the parse path,
  // which is itself guarded, but stay defensive at the leaf too.
  if (!app) return [];
  const cache = app.metadataCache.getFileCache(file);
  const tagsSet = new Set<string>();
  const fm = sourceTags;
  if (Array.isArray(fm)) {
    for (const t of fm) {
      if (typeof t === "string") tagsSet.add(t.replace(/^#/, "").toLowerCase());
    }
  } else if (typeof fm === "string") {
    for (const t of fm.split(/[,\s]+/)) {
      if (t) tagsSet.add(t.replace(/^#/, "").toLowerCase());
    }
  }
  if (cache?.tags) {
    for (const entry of cache.tags) {
      const clean = entry.tag.replace(/^#/, "").toLowerCase();
      if (clean) tagsSet.add(clean);
    }
  }
  return [...tagsSet].sort();
}
