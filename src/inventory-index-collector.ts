/** Source-backed inventory indexing shared by UI and authenticated transports. */
import {App,TFile} from "obsidian";
import {assertStrictInventoryLocation,isInventoryListingKnownPath,stockRetry} from "./inventory-stock-constraints";
import {buildInventoryIndex,isInventoryReservedNamespacePath,parseInventoryFrontmatterMarkdown,type InventoryIndexResult,updateInventoryIndexPath} from "./notebook-inventory";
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
/** Read one changed note from vault bytes; deletion and kind removal drop it. */
export async function updateInventoryIndexForPath(
  app: App,
  index: InventoryIndexResult,
  path: string,
  exactSource?: string,
): Promise<InventoryIndexResult> {
  if (isInventoryReservedNamespacePath(path) || !canonicalScope(app, undefined, [{path}])(path) || !path.toLowerCase().endsWith(".md")) {
    return updateInventoryIndexPath(index, path, null);
  }
  const wasIndexed = index.identityResolutions.some((entry) => entry.path === path);
  const file = exactSource === undefined ? app.vault.getAbstractFileByPath(path) : null;
  if (exactSource === undefined && !(file instanceof TFile)) {
    return wasIndexed ? updateInventoryIndexPath(index, path, null) : index;
  }
  let source: string;
  try {
    source = exactSource ?? await app.vault.read(file as TFile);
  } catch (error) {
    // A transient read error must not silently remove an existing row.
    throw new Error(`Could not refresh inventory note ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let fm: Record<string, unknown>;
  try {
    fm = parseInventoryFrontmatterMarkdown(source, path);
  } catch {
    return wasIndexed ? updateInventoryIndexPath(index, path, null) : index;
  }
  if (!hasInventoryKind(fm["molbio-kind"]) && !wasIndexed) return index;
  return updateInventoryIndexPath(index, path, hasInventoryKind(fm["molbio-kind"]) ? fm : null);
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
      ? (app.metadataCache.getFileCache(file)?.frontmatter ?? null) as Record<string, unknown> | null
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
  options: { strict?: boolean; canonical?: boolean } = {},
): Promise<InventoryIndexResult> {
  await stockRetry.get(app.vault)?.();
  const files = app.vault.getMarkdownFiles();
  const inScope = canonicalScope(app, options.canonical);
  const candidates = (await Promise.all(files.map(async (file) => {
    if (isInventoryReservedNamespacePath(file.path) || !inScope(file.path)) return null;
    // Mutation checks cannot trust negative cache entries or cached fallbacks.
    if (options.strict) {
      const source = exactSources.get(file.path) ?? await app.vault.read(file);
      const cached = app.metadataCache.getFileCache(file)?.frontmatter;
      if (!/^\uFEFF?---[ \t]*\r?\n/u.test(source) && !hasInventoryKind(cached?.["molbio-kind"])) return null;
      const fm = parseInventoryCandidateFrontmatter(source, file.path);
      if (hasInventoryKind(fm["molbio-kind"])) {
        assertStrictInventoryLocation(fm, file.path);
        return { path: file.path, frontmatter: fm };
      }
      return null;
    }
    const exactSource = exactSources.get(file.path);
    if (exactSource !== undefined) {
      try {
        const fm = parseInventoryFrontmatterMarkdown(exactSource, file.path);
        return hasInventoryKind(fm["molbio-kind"]) ? { path: file.path, frontmatter: fm } : null;
      } catch {
        return null;
      }
    }

    const cached = (app.metadataCache.getFileCache(file)?.frontmatter ?? null) as Record<string, unknown> | null;
    if (typeof app.vault.read !== "function") {
      return cached && hasInventoryKind(cached["molbio-kind"])
        ? { path: file.path, frontmatter: cached }
        : null;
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
      return cached && hasInventoryKind(cached["molbio-kind"])
        ? { path: file.path, frontmatter: cached }
        : null;
    }
    // The readable source also decides whether a malformed note is excluded.
    return readInventoryListingCandidate(source, file.path);
  }))).filter((candidate): candidate is {
    path: string;
    frontmatter: Record<string, unknown>;
  } => candidate !== null);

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
