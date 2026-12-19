/** Source-backed inventory indexing shared by UI and authenticated transports. */
import {App,TFile} from "obsidian";
import {assertStrictInventoryLocation,isInventoryListingKnownPath,stockRetry} from "./inventory-stock-constraints";
import {
  buildInventoryIndex,
  hasInventoryIndexPath,
  isInventoryReservedNamespacePath,
  parseInventoryFrontmatterMarkdown,
  type InventoryIndexResult,
  updateInventoryIndexPaths,
} from "./notebook-inventory";
import {isCanonicalInventoryStockPath} from "./inventory-canonical-scope";
import {isTeamInventoryKnownStockPath,teamInventoryAccessMode} from "./team-inventory-access";
import {vaultExportRoots} from "./vault-scope";

const teamStocks = (app: App) => teamInventoryAccessMode(app.vault) === "single" ? undefined : (path: string, id: string) => isInventoryListingKnownPath(app.vault, path, id);
function canonicalScope(app: App, canonical = teamInventoryAccessMode(app.vault) !== "single", paths?: readonly {path:string}[]): (path: string) => boolean {
  const roots = canonical ? vaultExportRoots(app, paths) : undefined;
  return path => !canonical || isCanonicalInventoryStockPath(path, roots) || isTeamInventoryKnownStockPath(app.vault, path);
}

/** Use Inventory's scope and identity rules with the note index's existing source snapshots. */
export function collectInventoryFromIndexedNotes(
  app: App,
  notes: readonly { path: string; frontmatter: Record<string, unknown> | null; sourceText?: string }[],
): InventoryIndexResult {
  const inScope = canonicalScope(app, undefined, notes);
  const candidates = notes.flatMap(({ path, frontmatter, sourceText }) => {
    if (!/\.md$/i.test(path) || !frontmatter || !hasInventoryKind(frontmatter["molbio-kind"])
      || isInventoryReservedNamespacePath(path) || !inScope(path)) return [];
    const candidate = sourceText === undefined
      ? { path, frontmatter }
      : readInventoryListingCandidate(sourceText, path);
    return candidate ? [candidate] : [];
  });
  return buildCollectedInventoryIndex(app, candidates);
}

function buildCollectedInventoryIndex(
  app: App,
  candidates: Parameters<typeof buildInventoryIndex>[0]["candidates"],
  strict = false,
): InventoryIndexResult {
  return buildInventoryIndex({
    candidates,
    member: teamInventoryAccessMode(app.vault) === "follower",
    knownStock: strict ? undefined : teamStocks(app),
  });
}

function readInventoryListingCandidate(source: string, path: string): { path: string; frontmatter: Record<string, unknown> } | null {
  try {
    const frontmatter = parseInventoryFrontmatterMarkdown(source, path);
    if (!hasInventoryKind(frontmatter["molbio-kind"])) return null;
    assertStrictInventoryLocation(frontmatter, path);
    return { path, frontmatter };
  } catch {
    return null;
  }
}
const INVENTORY_IO_CONCURRENCY = 64;
const INVENTORY_YIELD_EVERY = 512;

type CachedVerifiedCandidate = { source: string; frontmatter: Record<string, unknown> | null };
const verifiedCandidateByPath = new WeakMap<object, Map<string, CachedVerifiedCandidate>>();
const unverifiedFallbackPathsByIndex = new WeakMap<InventoryIndexResult, ReadonlySet<string>>();
const EMPTY_UNVERIFIED_PATHS: ReadonlySet<string> = new Set();

/** Paths whose frontmatter came from a metadata-cache fallback after an unreadable vault read. */
export function getInventoryIndexUnverifiedPaths(index: InventoryIndexResult): ReadonlySet<string> {
  return unverifiedFallbackPathsByIndex.get(index) ?? EMPTY_UNVERIFIED_PATHS;
}

function getVerifiedCandidateCache(app: App): Map<string, CachedVerifiedCandidate> | null {
  const vaultKey = app?.vault;
  if (!vaultKey || typeof vaultKey !== "object") return null;
  let cache = verifiedCandidateByPath.get(vaultKey);
  if (!cache) {
    cache = new Map();
    verifiedCandidateByPath.set(vaultKey, cache);
  }
  return cache;
}

async function mapWithBoundedConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  yieldPeriodically = false,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  if (items.length === 0) return results;
  let nextIndex = 0;
  let processedSinceYield = 0;
  let aborted = false;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  const runWorker = async (): Promise<void> => {
    while (!aborted && nextIndex < items.length) {
      const current = nextIndex++;
      try {
        results[current] = await worker(items[current], current);
      } catch (error) {
        aborted = true;
        throw error;
      }
      if (yieldPeriodically && !aborted) {
        processedSinceYield++;
        if (processedSinceYield >= INVENTORY_YIELD_EVERY) {
          processedSinceYield = 0;
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

function readCachedListingCandidate(
  cache: Map<string, CachedVerifiedCandidate> | null,
  source: string,
  path: string,
): { path: string; frontmatter: Record<string, unknown> } | null {
  const hit = cache?.get(path);
  if (hit && hit.source === source) {
    return hit.frontmatter ? { path, frontmatter: hit.frontmatter } : null;
  }
  const candidate = readInventoryListingCandidate(source, path);
  cache?.set(path, { source, frontmatter: candidate ? candidate.frontmatter : null });
  return candidate;
}

/**
 * Read an ordinary stock header once for both privacy and listing. Never use a
 * previous result for disclosure decisions. The listing cache matches the full
 * source text, so an intervening edit still forces a fresh parse.
 */
export function captureStockListingHeader(app: App, source: string, path: string): Record<string, unknown> | null {
  // The general privacy reader retains the last YAML newline. Keep using it
  // for block scalars, unusual line separators and all ambiguous documents.
  if (!source.includes("molbio-kind")) return null;
  const end = /\n---[ \t]*(?:\r?\n|$)/u.exec(source);
  if (!end || /[|>\u2028\u2029]|\r(?!\n)/u.test(source.slice(0, end.index + 1))) return null;
  const candidate = readInventoryListingCandidate(source, path);
  if (!candidate) return null;
  getVerifiedCandidateCache(app)?.set(path, { source, frontmatter: candidate.frontmatter });
  return candidate.frontmatter;
}

/** Read a batch of changed notes from vault bytes and commit in one index transition. */
export async function updateInventoryIndexForPaths(
  app: App,
  index: InventoryIndexResult,
  paths: readonly string[],
  exactSources: ReadonlyMap<string, string> = new Map(),
): Promise<InventoryIndexResult> {
  const uniquePaths = Array.from(new Set(paths));
  if (uniquePaths.length === 0) return index;
  const inScope = canonicalScope(app, undefined, uniquePaths.map((path) => ({ path })));
  const cache = getVerifiedCandidateCache(app);

  const resolved = await mapWithBoundedConcurrency(
    uniquePaths,
    INVENTORY_IO_CONCURRENCY,
    async (path): Promise<[string, Record<string, unknown> | null] | null> => {
      const wasIndexed = hasInventoryIndexPath(index, path);
      if (isInventoryReservedNamespacePath(path) || !inScope(path) || !path.toLowerCase().endsWith(".md")) {
        cache?.delete(path);
        return wasIndexed ? [path, null] : null;
      }
      const exactSource = exactSources.get(path);
      const file = exactSource === undefined ? app.vault.getAbstractFileByPath(path) : null;
      if (exactSource === undefined && !(file instanceof TFile)) {
        cache?.delete(path);
        return wasIndexed ? [path, null] : null;
      }
      let source: string;
      try {
        source = exactSource ?? await app.vault.read(file as TFile);
      } catch (error) {
        cache?.delete(path);
        // A transient read error must not silently remove an existing row.
        throw new Error(`Could not refresh inventory note ${path}: ${error instanceof Error ? error.message : String(error)}`);
      }
      const hit = cache?.get(path);
      if (hit && hit.source === source && hit.frontmatter !== null) {
        return [path, hit.frontmatter];
      }
      let fm: Record<string, unknown>;
      try {
        fm = parseInventoryFrontmatterMarkdown(source, path);
      } catch {
        cache?.delete(path);
        return wasIndexed ? [path, null] : null;
      }
      if (!hasInventoryKind(fm["molbio-kind"])) {
        cache?.set(path, { source, frontmatter: null });
        return wasIndexed ? [path, null] : null;
      }
      try {
        assertStrictInventoryLocation(fm, path);
        cache?.set(path, { source, frontmatter: fm });
      } catch {
        cache?.delete(path);
        return wasIndexed ? [path, null] : null;
      }
      return [path, fm];
    },
    true,
  );

  const updates = new Map<string, Record<string, unknown> | null>();
  for (const entry of resolved) {
    if (entry) updates.set(entry[0], entry[1]);
  }
  if (updates.size === 0) return index;
  return updateInventoryIndexPaths(index, updates);
}

/** Read one changed note from vault bytes; deletion and kind removal drop it. */
export async function updateInventoryIndexForPath(
  app: App,
  index: InventoryIndexResult,
  path: string,
  exactSource?: string,
): Promise<InventoryIndexResult> {
  return updateInventoryIndexForPaths(
    app,
    index,
    [path],
    exactSource === undefined ? undefined : new Map([[path, exactSource]]),
  );
}

/**
 * Walk every markdown file, read its metadata-cache frontmatter, keep
 * only those that declare `molbio-kind: inventory`, and feed the
 * candidate list into the pure engine. Tolerant: a vault without an
 * Inventory folder still works — the engine returns an empty index.
 *
 * It uses `getMarkdownFiles()` so binary/PDF/canvas files are never opened,
 * and accepts array-valued `molbio-kind` (YAML allows `molbio-kind:
 * [inventory, freezer]`) so a user who tags an item with multiple kinds
 * still appears in the inventory.
 */
export function collectInventoryIndex(
  app: App,
  exactSources: ReadonlyMap<string, string> = new Map(),
): InventoryIndexResult {
  const candidates: Array<{
    path: string;
    frontmatter: Record<string, unknown> | null | undefined;
  }> = [];
  const visited = new Set<string>();
  const inScope = canonicalScope(app);
  for (const file of app.vault.getMarkdownFiles()) {
    if (isInventoryReservedNamespacePath(file.path) || !inScope(file.path)) continue;
    visited.add(file.path);
    const exactSource = exactSources.get(file.path);
    const fm = exactSource === undefined
      ? (app.metadataCache.getFileCache(file)?.frontmatter ?? null)
      : parseInventoryFrontmatterMarkdown(exactSource, file.path);
    if (!fm) continue;
    if (!hasInventoryKind(fm["molbio-kind"])) continue;
    candidates.push({ path: file.path, frontmatter: fm });
  }
  // `vault.create()` updates the vault immediately, but callers must not
  // depend on metadata-cache delivery (or even the next getMarkdownFiles()
  // snapshot) before painting a successful write. Include authoritative
  // post-write bytes that have not appeared in the scan yet.
  for (const [path, source] of exactSources) {
    if (visited.has(path) || isInventoryReservedNamespacePath(path) || !inScope(path) || !path.toLowerCase().endsWith(".md")) continue;
    const fm = parseInventoryFrontmatterMarkdown(source, path);
    if (!hasInventoryKind(fm["molbio-kind"])) continue;
    candidates.push({ path, frontmatter: fm });
  }
  return buildCollectedInventoryIndex(app, candidates);
}

/**
 * Authoritative async collector used when opening the modal. Metadata-cache
 * frontmatter is a useful fast path for synchronous refreshes, but it can lag
 * behind an external agent or a just-created note. Reading the current vault
 * bytes here lets the bootstrap discover newly-added inventory notes and
 * reflect status/amount edits before the cache has converged.
 *
 * Perf: a metadata-cache pre-filter skips the authoritative read for notes
 * whose converged cache record already rules out `molbio-kind: inventory`.
 * Inventory-kind notes, notes with no cache entry (cold-start fallback), and
 * recently-modified notes (where metadataCache itself may lag an external
 * writer) are always read, so the result for real inventory notes is
 * unchanged.
 *
 * If an adapter cannot read a file, the metadata cache remains a best-effort
 * fallback so one unavailable note does not prevent the modal from opening.
 * `strict` is for mutation validation: read all non-reserved Markdown notes,
 * reject read/YAML errors and quarantined records, and never trust the cache
 * to exclude a possible occupant. Plain notes without frontmatter are ignored.
 */
export async function collectInventoryIndexAsync(
  app: App,
  exactSources: ReadonlyMap<string, string> = new Map(),
  options: { strict?: boolean; canonical?: boolean; failClosedOnReadError?: boolean } = {},
): Promise<InventoryIndexResult> {
  await stockRetry.get(app.vault)?.();
  const files = app.vault.getMarkdownFiles();
  const inScope = canonicalScope(app, options.canonical);
  const cache = getVerifiedCandidateCache(app);
  const unverifiedFallbackPaths = new Set<string>();
  const candidates = (await mapWithBoundedConcurrency(
    files,
    INVENTORY_IO_CONCURRENCY,
    async (file) => {
      if (isInventoryReservedNamespacePath(file.path) || !inScope(file.path)) return null;
      // Mutation checks cannot trust negative cache entries or cached fallbacks.
      if (options.strict) {
        const source = exactSources.get(file.path) ?? await app.vault.read(file);
        const cached = app.metadataCache.getFileCache(file)?.frontmatter;
        if (!/^\uFEFF?---[ \t]*\r?\n/u.test(source) && !hasInventoryKind(cached?.["molbio-kind"])) return null;
        const hit = cache?.get(file.path);
        if (hit && hit.source === source && hit.frontmatter !== null) {
          return { path: file.path, frontmatter: hit.frontmatter };
        }
        const fm = parseInventoryCandidateFrontmatter(source, file.path);
        if (hasInventoryKind(fm["molbio-kind"])) {
          assertStrictInventoryLocation(fm, file.path);
          cache?.set(file.path, { source, frontmatter: fm });
          return { path: file.path, frontmatter: fm };
        }
        return null;
      }
      const exactSource = exactSources.get(file.path);
      if (exactSource !== undefined) {
        return readCachedListingCandidate(cache, exactSource, file.path);
      }

      const cached = (app.metadataCache.getFileCache(file)?.frontmatter ?? null);
      if (typeof app.vault.read !== "function") {
        if (options.failClosedOnReadError) return null;
        if (cached && hasInventoryKind(cached["molbio-kind"])) {
          unverifiedFallbackPaths.add(file.path);
          return { path: file.path, frontmatter: cached };
        }
        return null;
      }

      // Perf pre-filter (mirrors the sync collector plus vault-utils' recent-
      // file rule): the metadata cache already knows which notes declare
      // `molbio-kind: inventory`. Spend the authoritative read only on notes
      // the converged cache cannot already rule out — inventory-kind notes,
      // notes with no cache entry (cold-start fallback), and recently-modified
      // notes (metadataCache can lag an external writer in the same window).
      // A converged non-inventory cache record can never pass the kind check
      // below, so skipping its read cannot change the resulting index.
      if (
        cached !== null
        && !hasInventoryKind(cached["molbio-kind"])
        && !isRecentlyModifiedVaultFile(file)
      ) {
        return null;
      }

      let source: string;
      try {
        // Correctness-sensitive inventory state must come from the exact file
        // bytes, not Obsidian's content cache. The cache can lag an external
        // writer during the same window in which metadataCache also lags.
        source = await app.vault.read(file);
      } catch {
        cache?.delete(file.path);
        if (options.failClosedOnReadError) return null;
        if (cached && hasInventoryKind(cached["molbio-kind"])) {
          unverifiedFallbackPaths.add(file.path);
          return { path: file.path, frontmatter: cached };
        }
        return null;
      }
      // The readable source also decides whether a malformed note is excluded.
      return readCachedListingCandidate(cache, source, file.path);
    },
    !options.strict,
  )).filter((candidate): candidate is {
    path: string;
    frontmatter: Record<string, unknown>;
  } => candidate !== null);

  if (cache && !options.strict && cache.size > files.length) {
    const activePaths = new Set(files.map((file) => file.path));
    for (const key of cache.keys()) {
      if (!activePaths.has(key) && !exactSources.has(key)) cache.delete(key);
    }
  }

  const visited = new Set(options.strict ? files.map((file) => file.path) : candidates.map((candidate) => candidate.path));
  for (const [path, source] of exactSources) {
    if (visited.has(path) || isInventoryReservedNamespacePath(path) || !inScope(path) || !path.toLowerCase().endsWith(".md")) continue;
    try {
      const fm = options.strict ? parseInventoryCandidateFrontmatter(source, path) : parseInventoryFrontmatterMarkdown(source, path);
      if (hasInventoryKind(fm["molbio-kind"])) {
        if (options.strict) assertStrictInventoryLocation(fm, path);
        candidates.push({ path, frontmatter: fm });
      }
    } catch (error) {
      if (options.strict) throw error;
      /* An explicit source override that is malformed is not indexable. */
    }
  }
  const index = buildCollectedInventoryIndex(app, candidates, options.strict);
  if (unverifiedFallbackPaths.size > 0) {
    unverifiedFallbackPathsByIndex.set(index, unverifiedFallbackPaths);
  }
  if (options.strict && index.items.length !== candidates.length) {
    throw new Error(`Inventory records need review: ${index.quarantined.map((record) => record.path).join(", ") || index.warnings.join("; ")}`);
  }
  return index;
}

/**
 * Same 2-minute convergence window vault-utils applies to its plasmid parse
 * cache: a note modified this recently may not be reflected in metadataCache
 * yet, so collectors must not trust a negative (non-inventory) cache record.
 */
const RECENT_FILE_CACHE_BYPASS_MS = 2 * 60 * 1000;

function isRecentlyModifiedVaultFile(file: { stat?: { mtime?: number } }): boolean {
  return Date.now() - (file.stat?.mtime ?? 0) < RECENT_FILE_CACHE_BYPASS_MS;
}

export function hasInventoryKind(value: unknown): boolean {
  if (typeof value === "string") {
    return value.trim().toLowerCase() === "inventory";
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (typeof entry === "string" && entry.trim().toLowerCase() === "inventory") return true;
    }
  }
  return false;
}

/** Empty YAML documents are ordinary notes, not unreadable inventory records. */
function parseInventoryCandidateFrontmatter(source: string, path: string): Record<string, unknown> {
  // Limit the exception to an actually empty (possibly commented) document.
  // Scalars, explicit null, missing fences, and malformed YAML still go
  // through the strict parser so a possible occupant cannot disappear.
  if (/^\uFEFF?---[ \t]*\r?\n(?:[ \t]*(?:#[^\r\n]*)?\r?\n)*---[ \t]*(?:\r?\n|$)/u.test(source)) return {};
  return parseInventoryFrontmatterMarkdown(source, path);
}
