import { readFirstString, readStringList } from "./graph-frontmatter-values";
import { noteReferencePath, type NoteReferenceLookup } from "./note-references";
/**
 * molbio-graph-delta.ts — per-path fact extractors and
 * incremental delta application for the cached vault facts that
 * `MolBioGraphIndex` serves.
 *
 * Why this module exists
 * ──────────────────────
 * Without it, every `vault.on('modify')` event on a markdown file would
 * trigger a full re-walk of every file in the vault by the four collectors
 * in `connections-vault-facts.ts::collectVaultFacts`. On a 5k-note vault
 * that's ~2800ms of pure-JS work per single-file edit — fine on a small
 * notebook, but the modify event fires on every keystroke in some
 * Obsidian configurations.
 *
 * A per-file extract cache under the index makes the frontmatter+body
 * re-read for non-edited files a cache hit. That shaves the per-file I/O
 * but the O(N) loops inside each collector would still walk every entry —
 * and 4 collectors x 5k files x ~100µs/file is the irreducible floor.
 *
 * This module attacks that floor: instead of re-running collectors over
 * every file, we maintain per-path "slice" maps — one entry per file
 * recording its contribution to each of the four derived structures
 * (`notebookGraph`, `lineageNotes`, `constructDepNotes`,
 * `provenanceEvents`). When a single file changes, we re-extract ONLY
 * that file's slice, update the maps, and defer flat-list materialization
 * until a consumer reads a projection. Two key invariants survive:
 *
 *   1. The first rebuild after init is still a FULL walk — necessary to
 *      seed every slice. After that, deltas can run incrementally.
 *   2. A delta with no full-list consumer does not assemble the complete
 *      graph. Existing consumers that request `notebookGraph` still cause
 *      a full graph projection; the notebook graph modal can avoid that by
 *      consuming path-level deltas.
 *
 * Fallback to full rebuild
 * ────────────────────────
 * Modify and structural deltas apply against a seeded snapshot. The
 * following scenarios force a full rebuild via `invalidate()`:
 *
 *   - First load / no prior snapshot.
 *   - Synchronous legacy-provenance sidecar events, which need an async
 *     source read before the owning note can be selected.
 *   - A delta error or a stale snapshot detected during application.
 *
 * Lineage two-pass semantics
 * ──────────────────────────
 * `collectLineageNotes` (in `connections-vault-facts.ts`) has a subtle
 * two-pass shape: the first pass collects every note that contributes a
 * parent, the second re-includes referenced root plasmids (notes whose path resolves
 * from a parent reference, even if they have no parents themselves). To
 * preserve that semantics incrementally we keep raw parent references in
 * `parentRefs` and resolve their candidate paths with the shared, mutable
 * vault-path resolver.
 *
 * Notebook-graph lookup reuse
 * ────────────────────────────
 * `notebook-graph-facts.ts::collectNotebookFacts` builds a `PathLookup`
 * over every candidate-path so wikilinks resolve to canonical vault
 * paths. The lookup itself is O(N) to construct, so the snapshot retains
 * it, updates exact paths and basenames on structural deltas, and uses a
 * reverse reference index to re-project affected notes.
 */
import type { App, TAbstractFile, TFile } from "obsidian";
import {
  type LineageCanvasNote,
  extractLineageParentsFromBody,
} from "./plasmid/lineage-canvas";
import {
  type ConstructDepNote,
  sequenceNoteDepKind,
} from "./construct-deps";
import {
  type NotebookGraph,
  type NotebookNoteFact,
  type NotebookGraphPathChange,
  buildNotebookGraph,
} from "./notebook-graph";
import {
  buildPathLookup,
  collectFreshNotebookFacts,
  type PathLookup,
} from "./notebook-graph-facts";
import { buildVaultPathResolver, type VaultPathResolver } from "./vault-path-resolver";
import {
  PROVENANCE_FOLDER,
  provenancePathFromFrontmatter,
  readActivityAsync,
  type ActivityEntry,
} from "./view/activity-log";
import {
  PARENT_KEYS,
  PRIMER_KEYS,
  OP_INPUT_KEYS,
  OP_OUTPUT_KEYS,
  SOURCE_KEYS,
  KIND_KEYS,
  OPERATION_KEYS,
  REPORT_KEYS,
  TRACE_KEYS,
  ARTIFACT_KEYS,
  EVIDENCE_KEYS,
  MATERIAL_KEYS,
  PROTEIN_KEYS,
  REFERENCE_KEYS,
  STOCK_KEYS,
  ENTRY_PART_KEYS,
  OUTPUT_PART_KEYS,
  CHILD_LEVEL_KEYS,
  VERIFICATIONS_KEYS,
  BUILT_AGAINST_KEYS,
  MSA_VERIFICATION_SNAPSHOT_KEYS,
} from "./molbio-relation-keys";
import {
  type ProvenanceEvent,
  type ConnectionsVaultFacts,
  appendNotePropertyEvent,
  isNotebookCandidate,
} from "./connections-vault-facts";
import {
  activityDateOnly,
  normalizeProvenanceKind as normalizeKind,
  notePropertyEventResolvesLinks,
  type NoteOperationActivityEntry,
} from "./notebook-graph-note-events";
import { isRepairStubFrontmatter } from "./notebook-repair-policy";
import { classifyNotebookKind } from "./notebook-classify";
// @ts-expect-error TS5097 -- test-runtime-compatible explicit TypeScript path.
import { exportRootsFromPaths, isDefaultScopePath, isLegacyProvenanceSidecarPath, vaultExportRoots } from "./vault-scope.ts";
import { getVaultNoteIndex } from "./vault-note-index";
import { VaultFactsPerFileCache } from "./vault-facts-per-file-cache";

// ────────────────────────────────────────────────────────────────────────────
// Per-path slice types
// ────────────────────────────────────────────────────────────────────────────

/**
 * The slice for one path. `notebook` is null when the file isn't a
 * notebook-graph candidate; `constructDep` is null when no construct-dep
 * signal was found; `lineage` is always populated for `.md` files but the
 * `parents` array may be empty (root plasmids); `provenance` is the list
 * of events this file CONTRIBUTES (events about itself, OR — if it's a
 * sidecar — the events for its source).
 *
 * `path` is the file's vault path. `basename` is path without the
 * extension; we cache it so the lineage second-pass refcount lookup
 * doesn't have to re-split the path on every delta.
 */
interface PerPathSlice {
  path: string;
  basename: string;
  /** Lineage candidate. parents=[] means the file would only be included
   * as a root plasmid (referenced by other notes). */
  lineage: { note: LineageCanvasNote; parents: readonly string[] };
  /** Notebook-graph fact contribution, or null when the file fails
   * `isNotebookCandidate`. */
  notebook: NotebookNoteFact | null;
  /** Construct-deps note contribution, or null when the file has no
   * construct-deps signal. */
  constructDep: ConstructDepNote | null;
  /** True when the note is explicitly quarantined as a repair stub. */
  quarantined: boolean;
  /** Provenance events contributed by this file (events about itself,
   * OR the events read from a sidecar this file IS). */
  provenance: readonly ProvenanceEvent[];
  /** For an operation report, the parts of its activity entries that decide
   * whether its properties add an event. A structural delta on a note the
   * report links to rebuilds only that event from these and the report's
   * frontmatter, without extracting the whole report again. */
  notePropertyEntries?: readonly NoteOperationActivityEntry[];
}

/**
 * Snapshot of per-path slices for the entire vault, plus the auxiliary
 * structures needed to keep deltas correct.
 *
 * Lives alongside `cache: ConnectionsVaultFacts` on the index — when the
 * cache is reset (unload, app-mismatch reset), the snapshot is dropped
 * too.
 */
export interface FactsSnapshot {
  byPath: Map<string, PerPathSlice>;
  /** Raw parent reference → set of paths that cite it. */
  parentRefs: Map<string, Set<string>>;
  /** Shared parent resolver, updated as structural paths enter or leave. */
  lineagePathResolver: VaultPathResolver;
  /** Match the host resolver: stable IDs are enabled when a note index is present. */
  resolveIdentities?: boolean;
  /** Map of normalized notebook-reference key → paths that mention it.
   * Structural deltas use this reverse index to re-resolve only affected
   * notebook facts instead of scanning every note body. */
  notebookReferenceRefs: Map<string, Set<string>>;
  /** Pre-built event-id dedupe set for cross-file provenance. The flat
   * `provenanceEvents` array dedupes by id; we keep this map so each
   * event also knows which path it came from, for the (rare) case where
   * a delta needs to remove only one path's contribution. */
  provenanceById: Map<string, { event: ProvenanceEvent; sourcePath: string }>;
  /** Event contributions by id and owning note, used for bounded deltas. */
  provenanceEventsById: Map<string, Map<string, ProvenanceEvent>>;
  /** All source paths that currently contribute each event id. Explicit
   * Episode ids are expected to be globally unique; keeping this side index
   * lets incremental updates report a cross-note collision even when the
   * canonical `provenanceById` projection retains only one event. */
  provenanceIdPaths: Map<string, Set<string>>;
  /** Stable source-note ordering for canonical provenance selection. */
  pathOrder: Map<string, number>;
  /** Duplicate-id diagnostics keyed by ids a delta needs to revisit. */
  provenanceDuplicateWarningsById: Map<string, { collector: readonly string[]; canonical: readonly string[] }>;
  /** Partial errors that are not derived from the current provenance event
   * set. Duplicate-id diagnostics are recomputed after every delta so they
   * cannot remain stale after a collision is introduced or removed. */
  provenanceBaseErrors: readonly string[];
  /**
   * All markdown paths in the vault at snapshot time (excluding the
   * `__test_` / `__fixture_` shims that the collectors filter out). Used
   * to seed the `lookupPaths` of `collectNotebookFacts` so per-file
   * delta extractions get the SAME path-lookup resolution as the
   * full-rebuild collector. Structural deltas keep this list current.
   */
  allMarkdownPaths: readonly string[];
  /** Export roots derived from the same full-vault file snapshot. */
  exportRoots: ReadonlySet<string>;
  /** Shared persisted export scope captured with the graph snapshot. */
  includeExports: boolean;
  /**
   * pre-built path lookup for the notebook-graph
   * collector. Cached so per-delta `collectNotebookFacts` calls don't
   * rebuild the 5k-entry path map every time. Structural deltas update
   * its exact-path and basename indexes in place.
   */
  pathLookup: PathLookup;
  /** Partial-error strings carried over from the last full rebuild.
   * Deltas may append provenance-integrity warnings (for example, an
   * explicit Episode id reused by two note paths), so this is a mutable
   * diagnostic snapshot rather than a strict error-only list. */
  partialErrors: readonly string[];
}

// ────────────────────────────────────────────────────────────────────────────
// Public helpers consumed by MolBioGraphIndex
// ────────────────────────────────────────────────────────────────────────────

const DERIVED_FROM_RE = /Derived from \[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g;

/**
 * Build the cold snapshot directly from one vault file listing. Each
 * source note is read once to seed every projection; notebook facts use
 * the path lookup captured from that same file set.
 */
export async function buildFactsSnapshot(
  app: App,
  cache?: VaultFactsPerFileCache,
): Promise<FactsSnapshot> {
  const byPath = new Map<string, PerPathSlice>();
  const parentRefs = new Map<string, Set<string>>();
  const notebookReferenceRefs = new Map<string, Set<string>>();
  const provenanceById = new Map<string, { event: ProvenanceEvent; sourcePath: string }>();
  const provenanceIdPaths = new Map<string, Set<string>>();
  const provenanceEventsById = new Map<string, Map<string, ProvenanceEvent>>();
  const pathOrder = new Map<string, number>();
  const provenanceBaseErrors: readonly string[] = [];
  const noteIndex = getVaultNoteIndex(app);
  if (noteIndex) {
    await noteIndex.ensureReady();
    await noteIndex.settle();
  }
  const allVaultFiles = noteIndex ? noteIndex.allEntries().map((entry) => entry.file) : app.vault.getFiles();
  const includeExports = noteIndex?.includeExports ?? false;
  const exportRoots = noteIndex?.getExportRoots() ?? exportRootsFromPaths(allVaultFiles.map((file) => file.path));
  const markdownFiles = allVaultFiles.filter((file) => file.extension.toLowerCase() === "md");
  const sourceFiles = markdownFiles.filter((file) =>
    isDefaultScopePath(file.path, { exportRoots, includeExports }) && !isLegacyProvenanceSidecarPath(file.path));
  const sidecarFiles = markdownFiles.filter((file) => isLegacyProvenanceSidecarPath(file.path));
  const allMarkdownPaths = sourceFiles.map((file) => file.path);
  const pathLookup = buildPathLookup(app, allMarkdownPaths, exportRoots, { includeExports });
  const perFileCache = cache ?? new VaultFactsPerFileCache();
  if (noteIndex) {
    for (const file of markdownFiles) {
      const sourceText = noteIndex.get(file.path)?.sourceText;
      if (sourceText !== undefined) perFileCache.primeSource(file, sourceText);
    }
  }
  const frontmatterByPath = new Map<string, Record<string, unknown> | null>();
  const contentByPath = new Map<string, string>();
  const candidatePaths: string[] = [];
  // The per-file slice is the common source for lineage, construct and
  // provenance. Notebook facts use that same exact source frontmatter and
  // the lookup built from this vault listing, so the candidate pass only
  // projects captured data and does not re-read source notes.
  for (let fileIndex = 0; fileIndex < sourceFiles.length; fileIndex++) {
    const file = sourceFiles[fileIndex];
    const slice = await extractPerPathSlice(app, file, perFileCache, undefined, undefined, exportRoots, includeExports);
    byPath.set(file.path, slice);
    addSliceNotebookReferences(notebookReferenceRefs, file.path, slice);
    pathOrder.set(file.path, fileIndex);
    const fm = slice.lineage.note.frontmatter ?? null;
    frontmatterByPath.set(file.path, fm);
    if (slice.lineage.note.content !== undefined) contentByPath.set(file.path, slice.lineage.note.content);
    if (!slice.quarantined && isNotebookCandidate(fm)) candidatePaths.push(file.path);
    for (const parent of slice.lineage.parents) {
      let refs = parentRefs.get(parent);
      if (!refs) parentRefs.set(parent, refs = new Set<string>());
      refs.add(file.path);
    }
  }

  const notebookFacts = (await collectFreshNotebookFacts(app, {
    paths: candidatePaths,
    pathLookup,
    frontmatterByPath,
    contentByPath,
    exportRoots,
    includeExports,
  }, perFileCache)).facts;
  for (const fact of notebookFacts) {
    const slice = byPath.get(fact.path);
    if (slice && !slice.quarantined) slice.notebook = fact;
  }

  // Sidecars are read through the same path cache and attributed to their
  // owner note. Build the sidecar slices once, then restore the collector's
  // vault order when combining provenance below.
  const sidecarSlices = new Map<string, PerPathSlice>();
  for (const file of sidecarFiles) {
    sidecarSlices.set(file.path, await extractPerPathSlice(app, file, perFileCache, undefined, undefined, exportRoots, includeExports));
  }

  const eventsByNotePath = new Map<string, ProvenanceEvent[]>();
  const seenPerNoteId = new Map<string, Set<string>>();
  const allProvenance: ProvenanceEvent[] = [];
  for (const file of markdownFiles) {
    const slice = isLegacyProvenanceSidecarPath(file.path)
      ? sidecarSlices.get(file.path)
      : byPath.get(file.path);
    if (!slice) continue;
    for (const event of slice.provenance) {
      const seen = seenPerNoteId.get(event.notePath) ?? new Set<string>();
      if (seen.has(event.id)) continue;
      seen.add(event.id);
      seenPerNoteId.set(event.notePath, seen);
      const sourceEvents = eventsByNotePath.get(event.notePath) ?? [];
      sourceEvents.push(event);
      eventsByNotePath.set(event.notePath, sourceEvents);
      allProvenance.push(event);
      const paths = provenanceIdPaths.get(event.id) ?? new Set<string>();
      paths.add(event.notePath);
      provenanceIdPaths.set(event.id, paths);
      const eventsForId = provenanceEventsById.get(event.id) ?? new Map<string, ProvenanceEvent>();
      if (!eventsForId.has(event.notePath)) eventsForId.set(event.notePath, event);
      provenanceEventsById.set(event.id, eventsForId);
      if (!provenanceById.has(event.id)) {
        provenanceById.set(event.id, { event, sourcePath: event.notePath });
      }
    }
  }

  for (const slice of byPath.values()) {
    const events = eventsByNotePath.get(slice.path) ?? [];
    (slice as { provenance: readonly ProvenanceEvent[] }).provenance = Object.freeze(events);
  }

  const provenanceDuplicateWarningsById = buildProvenanceDuplicateWarningsById(allProvenance);
  return {
    byPath,
    parentRefs,
    resolveIdentities: Boolean(noteIndex),
    lineagePathResolver: noteIndex
      ? noteIndex.buildPathResolver([...byPath.keys()])
      : buildVaultPathResolver([...byPath.keys()]),
    notebookReferenceRefs,
    provenanceById,
    provenanceIdPaths,
    provenanceEventsById,
    pathOrder,
    provenanceDuplicateWarningsById,
    provenanceBaseErrors,
    allMarkdownPaths,
    exportRoots,
    includeExports,
    pathLookup,
    partialErrors: [...provenanceBaseErrors, ...flattenWarnings(provenanceDuplicateWarningsById)],
  };
}

async function buildFactsSnapshotLegacy(
  app: App,
  facts: ConnectionsVaultFacts,
  cache?: VaultFactsPerFileCache,
): Promise<FactsSnapshot> {
  const byPath = new Map<string, PerPathSlice>();
  const parentRefs = new Map<string, Set<string>>();
  const notebookReferenceRefs = new Map<string, Set<string>>();
  const provenanceById = new Map<string, { event: ProvenanceEvent; sourcePath: string }>();
  const provenanceIdPaths = new Map<string, Set<string>>();
  const provenanceEventsById = new Map<string, Map<string, ProvenanceEvent>>();
  const provenanceBaseErrors = (facts.partialErrors ?? [])
    .filter((error) => !isProvenanceDuplicateWarning(error));
  const partialErrors = [...provenanceBaseErrors];

  // Filter out PROVENANCE_FOLDER sidecars from byPath.
  // Their slices contribute nothing meaningful to derived structures
  // (sidecars have empty lineage, are not notebook candidates, carry no
  // construct-deps signal). More importantly, including them in byPath
  // would break the sourcePath invariant: a sidecar delta would store
  // events under `sourcePath = sidecar.path` while every other code path
  // keys by `sourcePath = source.path`.
  // Sidecar modifies are routed through the SOURCE's slice via
  // `MolBioGraphIndex.onModifyFile` (which resolves sidecar→source).
  const noteIndex = getVaultNoteIndex(app);
  if (noteIndex) await noteIndex.ensureReady();
  const includeExports = noteIndex?.includeExports ?? false;
  const exportRoots = noteIndex?.getExportRoots() ?? vaultExportRoots(app);
  const allFiles = noteIndex
    ? noteIndex.query({ includeExports }).filter((entry) => entry.file.extension.toLowerCase() === "md"
      && !isLegacyProvenanceSidecarPath(entry.path)).map((entry) => entry.file)
    : app.vault.getFiles().filter(
        (f) => f.extension.toLowerCase() === "md"
          && isDefaultScopePath(f.path, { exportRoots, includeExports })
          && !isLegacyProvenanceSidecarPath(f.path),
      );
  const allMarkdownPaths = allFiles.map((f) => f.path);
  const pathOrder = new Map(allFiles.map((file, index) => [file.path, index]));

  // Index existing provenance events by source path for the
  // snapshot-by-path assembly below. The full-rebuild path already
  // de-dupes; we re-use those events keyed by their `notePath`.
  //
  // INVARIANT: `provenanceById[ev.id].sourcePath` ALWAYS
  // equals `ev.notePath`. This holds at initial-snapshot build (here)
  // and must be preserved by `applySnapshotDelta`. Sidecar paths never
  // appear as `sourcePath` — only source-note paths do.
  const eventsByNotePath = new Map<string, ProvenanceEvent[]>();
  for (const ev of facts.provenanceEvents) {
    const arr = eventsByNotePath.get(ev.notePath) ?? [];
    arr.push(ev);
    eventsByNotePath.set(ev.notePath, arr);
    const paths = provenanceIdPaths.get(ev.id) ?? new Set<string>();
    paths.add(ev.notePath);
    provenanceIdPaths.set(ev.id, paths);
    const eventsForId = provenanceEventsById.get(ev.id) ?? new Map<string, ProvenanceEvent>();
    if (!eventsForId.has(ev.notePath)) eventsForId.set(ev.notePath, ev);
    provenanceEventsById.set(ev.id, eventsForId);
    const existing = provenanceById.get(ev.id);
    if (!existing) {
      provenanceById.set(ev.id, { event: ev, sourcePath: ev.notePath });
    }
  }

  partialErrors.push(...buildProvenanceDuplicateWarnings(facts.provenanceEvents));

  // ── Notebook facts via the canonical collector ─────────────────────
  // Mirror `collectNotebookGraph` in connections-vault-facts.ts: the
  // collector takes `paths` for facts to build and `lookupPaths` for
  // path-lookup seeding. Only NOTEBOOK CANDIDATES go into `paths` (the
  // collector emits a fact per path; if we pass everything, non-
  // candidates end up as graph nodes). The
  // lookup seeds from ALL paths so wikilinks targeting non-candidates
  // still resolve canonically.
  //
  // The lookup is built ONCE here and cached on the snapshot so
  // per-delta `extractDeltaNotebookFact` calls don't pay the O(N)
  // lookup-construction cost on every modify.
  const pathLookup = buildPathLookup(app, allMarkdownPaths, exportRoots, { includeExports });
  const candidatePaths: string[] = [];
  const frontmatterByPath = cache
    ? new Map<string, Record<string, unknown> | null>()
    : undefined;
  const contentByPath = cache ? new Map<string, string>() : undefined;
  for (const file of allFiles) {
    let fm: Record<string, unknown> | null;
    if (cache) {
      // Candidate detection and fact extraction must observe the same source
      // snapshot. metadataCache may still describe the previous revision
      // while a modify event is converging.
      // Snapshot the body too so the notebook frontmatter and the other
      // per-file slices all come from one cache entry/source read.
      const entry = await cache.getOrExtract(app, file, { includeContent: true });
      fm = entry.frontmatter;
      frontmatterByPath!.set(file.path, fm);
      if (entry.content !== undefined) contentByPath!.set(file.path, entry.content);
    } else {
      const meta = app.metadataCache.getFileCache(file);
      fm = meta?.frontmatter ?? null;
    }
    if (isNotebookCandidate(fm)) {
      candidatePaths.push(file.path);
    }
  }
  const notebookFactsResult = await collectFreshNotebookFacts(app, {
    paths: candidatePaths,
    pathLookup,
    frontmatterByPath,
    contentByPath,
  }, cache);
  const notebookFactByPath = new Map<string, NotebookNoteFact>();
  for (const fact of notebookFactsResult.facts) {
    notebookFactByPath.set(fact.path, fact);
  }

  for (const file of allFiles) {
    const slice = await extractPerPathSlice(app, file, cache, notebookFactByPath.get(file.path));
    byPath.set(file.path, slice);
    addSliceNotebookReferences(notebookReferenceRefs, file.path, slice);
    // Lineage refcount: every parent name that this file cites adds a
    // ref. The path is recorded so removal on delta is O(1).
    for (const parent of slice.lineage.parents) {
      let set = parentRefs.get(parent);
      if (!set) {
        set = new Set<string>();
        parentRefs.set(parent, set);
      }
      set.add(file.path);
    }
  }

  // Provenance events that came from the cross-file (sidecar) path are
  // stored on the SOURCE's slice, not the sidecar's. The collector flow
  // already attributes them via `notePath` — we look them up in
  // `eventsByNotePath` keyed by each file's path.
  for (const slice of byPath.values()) {
    const events = eventsByNotePath.get(slice.path) ?? [];
    (slice as { provenance: readonly ProvenanceEvent[] }).provenance = Object.freeze(events);
  }

  return {
    byPath,
    parentRefs,
    resolveIdentities: Boolean(noteIndex),
    lineagePathResolver: noteIndex
      ? noteIndex.buildPathResolver([...byPath.keys()])
      : buildVaultPathResolver([...byPath.keys()]),
    notebookReferenceRefs,
    provenanceById,
    provenanceEventsById,
    pathOrder,
    provenanceDuplicateWarningsById: buildProvenanceDuplicateWarningsById(facts.provenanceEvents),
    allMarkdownPaths,
    exportRoots,
    includeExports,
    pathLookup,
    partialErrors,
    provenanceIdPaths,
    provenanceBaseErrors,
  };
}

/**
 * Re-extract one file's per-path slice. Called both during initial
 * snapshot build and during delta application. Uses the per-file cache
 * when supplied so the body/frontmatter read is amortized against the
 * cache.
 */
export async function extractPerPathSlice(
  app: App,
  file: TFile,
  cache?: VaultFactsPerFileCache,
  precomputedNotebookFact?: NotebookNoteFact,
  sidecarPath?: string,
  exportRoots?: ReadonlySet<string>,
  includeExports = getVaultNoteIndex(app)?.includeExports ?? false,
): Promise<PerPathSlice> {
  // ── 1. Frontmatter + body (single round-trip via cache when wired) ─
  let fm: Record<string, unknown> | null;
  let cachedBody: string | undefined;
  let sourceFrontmatterFromSource = false;

  if (cache) {
    // Use includeContent: true here since construct-deps + lineage both
    // need the body. One round-trip beats two.
    const entry = await cache.getOrExtract(app, file, { includeContent: true });
    fm = entry.frontmatter;
    cachedBody = entry.content;
    sourceFrontmatterFromSource = entry.content !== undefined;
  } else {
    const meta = app.metadataCache.getFileCache(file);
    fm = meta?.frontmatter ?? null;
    try {
      cachedBody = await app.vault.cachedRead(file);
    } catch {
      cachedBody = undefined;
    }
  }

  // A source note's activity may live in a managed sidecar. When a
  // per-file cache is available, read that sidecar from its source bytes as
  // well; readActivity's metadata-cache fallback can otherwise lag a sidecar
  // modify event even though the source note itself was freshly captured.
  let sidecarFrontmatter: Record<string, unknown> | null | undefined;
  let sidecarText: string | undefined;
  let sidecarFrontmatterFromSource = false;
  if (!isLegacyProvenanceSidecarPath(file.path)) {
    const resolvedSidecarPath = sidecarPath ?? provenancePathFromFrontmatter(fm);
    if (resolvedSidecarPath) {
      const sidecar = app.vault.getAbstractFileByPath(resolvedSidecarPath);
      if (isFileLike(sidecar)) {
        if (cache) {
          const sidecarEntry = await cache.getOrExtract(app, sidecar, {
            includeContent: true,
          });
          sidecarFrontmatter = sidecarEntry.frontmatter;
          sidecarText = sidecarEntry.content;
          sidecarFrontmatterFromSource = sidecarEntry.content !== undefined;
        } else {
          sidecarFrontmatter = (app.metadataCache.getFileCache(sidecar)?.frontmatter ?? null);
          sidecarText = await app.vault.cachedRead(sidecar).catch(() => undefined);
        }
      } else {
        // An explicit pointer to a missing sidecar is authoritative: prevent
        // the async reader from falling through to a stale generated-path lookup.
        sidecarFrontmatter = null;
      }
    }
  }

  const quarantined = isRepairStubFrontmatter(fm);

  // ── 2. Lineage candidate ────────────────────────────────────────────
  // Parent refcounts and the cold Lineage projection must include the same
  // prose parents, even when frontmatter already names another parent.
  const lineageParents = quarantined
    ? []
    : extractLineageParentsFromBody([], fm, cachedBody ?? "");
  const lineageNote: LineageCanvasNote = {
    path: file.path,
    name: file.basename,
    frontmatter: fm ?? undefined,
    // The graph builder merges this body with the frontmatter fast-path.
    content: cachedBody,
    parents: lineageParents,
  };

  // ── 3. Notebook-graph fact (skip when not a candidate) ─────────────
  // When called from the full snapshot build, the caller supplies the
  // pre-computed fact from `collectNotebookFacts` (which uses the
  // canonical path lookup). Deltas pass undefined and we fall back to a
  // single-path collector call — slightly more expensive due to lookup
  // construction, but correct.
  let notebookFact: NotebookNoteFact | null = quarantined ? null : precomputedNotebookFact ?? null;
  if (!notebookFact && !quarantined && isNotebookCandidate(fm)) {
    // The delta caller is expected to pass a `precomputedNotebookFact`
    // OR null — we don't call into `collectNotebookFacts` here because
    // the lookup is expensive and the delta runner manages it via
    // `extractDeltaNotebookFact`. Leave null if no precomputed fact was
    // provided: assembleFactsFromSnapshot tolerates missing entries.
    //
    // Extraction must use the path lookup: a local extractor without it
    // produces unresolved-link nodes that drift from the full-rebuild graph.
  }

  // ── 4. Construct-deps note (skip when no signal) ───────────────────
  const constructDep = quarantined ? null : extractConstructDepNote(file, fm, cachedBody);

  // ── 5. Provenance events ───────────────────────────────────────────
  // We build the per-path provenance list LAZILY (here we set [] — the
  // full snapshot pass overwrites with the collector-attributed list
  // because cross-file sidecar events need vault-wide context). Delta
  // application re-derives this for the specific path.
  const { events: provenance, entries: activityEntries } = await collectProvenanceForPath(
    app,
    file,
    fm,
    sidecarFrontmatter,
    cachedBody,
    sidecarText,
    cache,
    sourceFrontmatterFromSource,
    sidecarFrontmatterFromSource,
    exportRoots,
    includeExports,
  );

  return {
    path: file.path,
    basename: file.basename,
    lineage: { note: lineageNote, parents: lineageParents },
    notebook: notebookFact,
    constructDep,
    quarantined,
    provenance,
    ...(activityEntries && notePropertyEventResolvesLinks(fm)
      ? { notePropertyEntries: activityEntries.map(notePropertyEntryParts) }
      : {}),
  };
}

function notePropertyEntryParts(entry: NoteOperationActivityEntry): NoteOperationActivityEntry {
  const metadata = entry.metadata;
  return {
    action: entry.action,
    time: entry.time,
    metadata: metadata ? {
      operationId: metadata.operationId,
      outputNotePath: metadata.outputNotePath,
      reportPath: metadata.reportPath,
      fullOutputName: metadata.fullOutputName,
    } : metadata,
  };
}

/**
 * True when an operation report's event can depend on one of these notes: its
 * source or one of its artifacts names it. A mention in the report's prose
 * does not change the event.
 */
function reportEventNamesAny(frontmatter: Record<string, unknown> | null | undefined, keys: ReadonlySet<string>): boolean {
  if (!frontmatter) return false;
  const named = new Set<string>();
  for (const key of ["molbio-source-note", "source_note", "source_plasmid", "artifacts"]) {
    const value = frontmatter[key];
    for (const item of Array.isArray(value) ? value : [value]) {
      if (typeof item === "string") addReferenceKeys(item, named);
    }
  }
  for (const key of named) if (keys.has(key)) return true;
  return false;
}

function isNotePropertyEvent(event: ProvenanceEvent, path: string): boolean {
  return event.source === "from note properties" && event.id.startsWith(`note-property:${path}:`);
}

function sameProvenanceEvent(a: ProvenanceEvent, b: ProvenanceEvent): boolean {
  const aArtifacts = a.artifacts ?? [];
  const bArtifacts = b.artifacts ?? [];
  return a.id === b.id && a.timestamp === b.timestamp && a.dateOnly === b.dateOnly && a.kind === b.kind
    && a.actor === b.actor && a.notePath === b.notePath && a.summary === b.summary && a.source === b.source
    && aArtifacts.length === bArtifacts.length && aArtifacts.every((artifact, index) => artifact === bArtifacts[index]);
}

/**
 * An operation report's slice with its note-property event rebuilt against
 * the current vault (its artifact links may resolve differently after a
 * linked note was created, deleted or renamed). Returns the same slice when
 * the event is unchanged, and undefined when the slice kept no entries to
 * rebuild from.
 */
function sliceWithCurrentNotePropertyEvent(app: App, file: TFile, slice: PerPathSlice): PerPathSlice | undefined {
  if (!slice.notePropertyEntries) return undefined;
  const rebuilt: ProvenanceEvent[] = [];
  appendNotePropertyEvent(rebuilt, file, slice.lineage.note.frontmatter ?? null, slice.notePropertyEntries, app);
  const next = rebuilt[0];
  const priorIndex = slice.provenance.findIndex((event) => isNotePropertyEvent(event, file.path));
  const prior = priorIndex >= 0 ? slice.provenance[priorIndex] : undefined;
  if (!prior && !next) return slice;
  if (prior && next && sameProvenanceEvent(prior, next)) return slice;
  const provenance = [...slice.provenance];
  if (prior && next) provenance[priorIndex] = next;
  else if (prior) provenance.splice(priorIndex, 1);
  else if (next) provenance.push(next);
  return { ...slice, provenance: Object.freeze(provenance) };
}

/**
 * extract a single file's notebook fact via the canonical
 * `collectNotebookFacts` collector, using the snapshot's
 * `allMarkdownPaths` for the lookup so wikilinks resolve consistently
 * with the full-rebuild collector.
 *
 * Returns null when the file isn't a notebook-graph candidate (the
 * collector returns no fact for non-candidates). Built as a separate
 * helper so the delta runner can compose extractPerPathSlice with the
 * per-delta lookup; the snapshot build uses the bulk per-path map
 * instead.
 */
export async function extractDeltaNotebookFact(
  app: App,
  path: string,
  pathLookup: PathLookup,
  cache?: VaultFactsPerFileCache,
  exportRoots?: ReadonlySet<string>,
): Promise<NotebookNoteFact | null> {
  // Mirror `collectNotebookGraph`: only candidates get facts. Without
  // this filter, a delta on a non-candidate file would still produce a
  // fact, and `assembleFactsFromSnapshot` would include it in the
  // `notebookGraph` — drifting from the full-rebuild output.
  const file = app.vault.getAbstractFileByPath(path);
  if (!isFileLike(file)) return null;
  let fm: Record<string, unknown> | null;
  let content: string | undefined;
  if (cache) {
    const entry = await cache.getOrExtract(app, file, { includeContent: true });
    fm = entry.frontmatter;
    content = entry.content;
  } else {
    const meta = app.metadataCache.getFileCache(file);
    fm = meta?.frontmatter ?? null;
    content = await app.vault.cachedRead(file).catch(() => undefined);
  }
  return collectDeltaNotebookFact(app, path, pathLookup, fm, content, exportRoots, cache);
}

async function collectDeltaNotebookFact(
  app: App,
  path: string,
  pathLookup: PathLookup,
  fm: Record<string, unknown> | null,
  content?: string,
  exportRoots?: ReadonlySet<string>,
  cache?: VaultFactsPerFileCache,
  includeExports = pathLookup.includeExports ?? getVaultNoteIndex(app)?.includeExports ?? false,
): Promise<NotebookNoteFact | null> {
  if (!isNotebookCandidate(fm)) return null;
  // the cached lookup is the win — single-path collector calls
  // skip the O(N) `buildPathLookup` rebuild when the lookup matches the
  // snapshot's vault state.
  const result = await collectFreshNotebookFacts(app, {
    paths: [path],
    pathLookup,
    frontmatterByPath: new Map([[path, fm]]),
    contentByPath: content === undefined ? undefined : new Map([[path, content]]),
    ...(exportRoots ? { exportRoots } : {}),
    includeExports,
  }, cache);
  return result.facts[0] ?? null;
}

/**
 * Apply a single-file delta to a snapshot, mutating it in place. Returns
 * the new flat-list facts (notebookGraph, lineageNotes, constructDepNotes,
 * provenanceEvents) ready to be written to `MolBioGraphIndex.cache`.
 * When supplied, notebookChanges also receives changed reciprocal facts.
 *
 * The caller is responsible for evicting the per-file cache before
 * calling (so this slice extract reads fresh data). The path must
 * already be known to the snapshot — i.e. this is a modify, not a
 * create/delete/rename.
 */
export async function applySnapshotDelta(
  app: App,
  snapshot: FactsSnapshot,
  path: string,
  cache?: VaultFactsPerFileCache,
  sidecarPath?: string,
  notebookChanges?: NotebookGraphPathChange[],
): Promise<ConnectionsVaultFacts> {
  const file = app.vault.getAbstractFileByPath(path);
  // Duck-typing: production code uses `instanceof TFile`, but the test
  // harnesses use a stub Obsidian module where TFile is empty, so
  // `instanceof TFile` would always fail. We check the file
  // SHAPE (path+basename+extension strings) instead — equivalent for
  // real TFile instances and friendly to tests.
  if (!isFileLike(file)) {
    throw new Error(`applySnapshotDelta: ${path} not a file (delete?)`);
  }
  const tfile = file;
  if (tfile.extension.toLowerCase() !== "md") {
    throw new Error(`applySnapshotDelta: ${path} not markdown`);
  }
  const noteIndex = getVaultNoteIndex(app);
  if (noteIndex) {
    await noteIndex.settle();
    const sourceText = noteIndex.get(path)?.sourceText;
    if (sourceText !== undefined) (cache ??= new VaultFactsPerFileCache()).primeSource(tfile, sourceText);
  }
  if (!isDefaultScopePath(path, { exportRoots: snapshot.exportRoots, includeExports: snapshot.includeExports })) {
    throw new Error(`applySnapshotDelta: ${path} is outside the current scope`);
  }
  const prevSlice = snapshot.byPath.get(path);
  if (!prevSlice) {
    throw new Error(`applySnapshotDelta: no prior slice for ${path}`);
  }

  // ── Build the new slice for this file ───────────────────────────────
  // The notebook fact uses the cached snapshot lookup so the
  // single-file `collectNotebookFacts` call is constant-time wrt vault
  // size (the lookup was built once during snapshot construction).
  const perFileCache = cache ?? new VaultFactsPerFileCache();
  const notebookFact = await extractDeltaNotebookFact(app, path, snapshot.pathLookup, perFileCache, snapshot.exportRoots);
  const nextSlice = await extractPerPathSlice(
    app,
    tfile,
    perFileCache,
    notebookFact ?? undefined,
    sidecarPath,
    snapshot.exportRoots,
    snapshot.includeExports,
  );
  const priorIdentityKeys = collectSliceIdentityReferenceKeys(prevSlice);
  const nextIdentityKeys = collectSliceIdentityReferenceKeys(nextSlice);
  const changedIdentityKeys = new Set(
    [...priorIdentityKeys, ...nextIdentityKeys].filter((key) =>
      priorIdentityKeys.has(key) !== nextIdentityKeys.has(key)),
  );
  const identityDependentPaths = new Set<string>();
  const sourceKeys = new Set([...priorIdentityKeys, ...nextIdentityKeys]);
  addReferenceKeys(path, sourceKeys);
  for (const key of sourceKeys) {
    for (const dependent of snapshot.notebookReferenceRefs.get(key) ?? []) {
      const fm = snapshot.byPath.get(dependent)?.lineage.note.frontmatter;
      if (dependent !== path && fm && (hasMsaReviewEvidenceHash(fm) || VERIFICATIONS_KEYS.some(key => fm[key]))) identityDependentPaths.add(dependent);
    }
  }
  for (const key of changedIdentityKeys) {
    for (const dependentPath of snapshot.notebookReferenceRefs.get(key) ?? []) {
      if (dependentPath !== path) identityDependentPaths.add(dependentPath);
    }
  }

  removeSliceNotebookReferences(snapshot.notebookReferenceRefs, path, prevSlice);
  addSliceNotebookReferences(snapshot.notebookReferenceRefs, path, nextSlice);

  // ── Update parentRefs to reflect the lineage shift ─────────────────
  const prevParents = new Set(prevSlice.lineage.parents);
  const nextParents = new Set(nextSlice.lineage.parents);
  // Removed parents: drop this path from their ref set.
  for (const parent of prevParents) {
    if (nextParents.has(parent)) continue;
    const refs = snapshot.parentRefs.get(parent);
    if (refs) {
      refs.delete(path);
      if (refs.size === 0) snapshot.parentRefs.delete(parent);
    }
  }
  // Added parents: add this path to their ref set.
  for (const parent of nextParents) {
    if (prevParents.has(parent)) continue;
    let refs = snapshot.parentRefs.get(parent);
    if (!refs) {
      refs = new Set<string>();
      snapshot.parentRefs.set(parent, refs);
    }
    refs.add(path);
  }

  // Update provenance only for IDs contributed by the changed note. Event
  // order follows the cold build's stable source-path order, including when
  // an edit introduces a duplicate id in an earlier note.
  const affectedIds = new Set<string>();
  for (const event of prevSlice.provenance) {
    affectedIds.add(event.id);
    const eventsForId = snapshot.provenanceEventsById.get(event.id);
    eventsForId?.delete(event.notePath);
    if (!eventsForId?.size) snapshot.provenanceEventsById.delete(event.id);
  }
  for (const event of nextSlice.provenance) {
    affectedIds.add(event.id);
    const eventsForId = snapshot.provenanceEventsById.get(event.id) ?? new Map<string, ProvenanceEvent>();
    eventsForId.set(event.notePath, event);
    snapshot.provenanceEventsById.set(event.id, eventsForId);
  }

  // ── Commit the slice swap ──────────────────────────────────────────
  snapshot.byPath.set(path, nextSlice);
  const recordNotebookChange = (path: string, previous: NotebookNoteFact | null, next: NotebookNoteFact | null): void => {
    if (notebookChanges && JSON.stringify(previous) !== JSON.stringify(next)) notebookChanges.push({ path, previous, next });
  };
  recordNotebookChange(path, prevSlice.notebook, nextSlice.notebook);
  for (const dependentPath of identityDependentPaths) {
    const dependentSlice = snapshot.byPath.get(dependentPath);
    if (!dependentSlice) continue;
    const dependentFact = await extractDeltaNotebookFact(
      app,
      dependentPath,
      snapshot.pathLookup,
      perFileCache,
      snapshot.exportRoots,
    );
    const notebook = dependentSlice.quarantined ? null : dependentFact;
    snapshot.byPath.set(dependentPath, { ...dependentSlice, notebook });
    // Reciprocal verification facts can change even when their source note
    // did not. Mounted graphs must receive those same refreshed facts.
    recordNotebookChange(dependentPath, dependentSlice.notebook, notebook);
  }
  refreshProvenanceDiagnostics(snapshot, affectedIds);

  // ── Re-derive the four flat lists from the snapshot ────────────────
  return assembleFactsFromSnapshot(snapshot);
}

export type SnapshotPathEvent =
  | { kind: "create"; path: string }
  | { kind: "delete"; path: string }
  | { kind: "rename"; path: string; oldPath: string };

export interface SnapshotPathDeltaResult {
  snapshot: FactsSnapshot;
  facts: ConnectionsVaultFacts;
  /** Paths whose slices were extracted while reconciling this structure. */
  extractedPaths: ReadonlySet<string>;
}

const NOTEBOOK_REFERENCE_KEYS = [
  ...PARENT_KEYS,
  ...SOURCE_KEYS,
  ...REPORT_KEYS,
  ...TRACE_KEYS,
  ...ARTIFACT_KEYS,
  ...EVIDENCE_KEYS,
  ...MATERIAL_KEYS,
  ...PROTEIN_KEYS,
  ...REFERENCE_KEYS,
  "sanger_compared_to",
  "molbio-verification-reference-id",
  ...STOCK_KEYS,
  ...PRIMER_KEYS,
  ...ENTRY_PART_KEYS,
  ...OUTPUT_PART_KEYS,
  ...CHILD_LEVEL_KEYS,
  ...VERIFICATIONS_KEYS,
  ...BUILT_AGAINST_KEYS,
];

function normalizeReferencePath(value: string): string {
  return value
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .trim();
}

function addReferenceKeys(raw: string, keys: Set<string>): void {
  let target = raw.trim().replace(/^\[\[/, "").replace(/\]\]$/, "").split("|")[0].trim();
  if (!target || /^[a-z][a-z0-9+.-]*:\/\//i.test(target)) return;
  target = normalizeReferencePath(target.replace(/#.*$/, "").replace(/\^.*$/, "").trim());
  if (!target) return;
  const lower = target.toLowerCase();
  const stripped = lower.replace(/\.md$/i, "");
  const basename = stripped.split("/").filter(Boolean).pop() ?? stripped;
  keys.add(lower);
  keys.add(stripped);
  keys.add(basename);
}

function collectSliceIdentityReferenceKeys(slice: PerPathSlice): Set<string> {
  const keys = new Set<string>();
  for (const identity of [
    ...(slice.constructDep?.molbioIds ?? []),
    ...(slice.constructDep?.inventoryIds ?? []),
  ]) {
    addReferenceKeys(identity, keys);
  }
  return keys;
}

function visitReferenceValue(value: unknown, keys: Set<string>): void {
  if (typeof value === "string") {
    const wikiLinks = [...value.matchAll(/\[\[([^\]]+)\]\]/g)];
    if (wikiLinks.length) {
      for (const match of wikiLinks) addReferenceKeys(match[1] ?? "", keys);
      const remainder = value.replace(/\[\[[^\]]+\]\]/g, "");
      const remainderTrimmed = remainder.replace(/^[,;\s]+|[,;\s]+$/g, "");
      if (!remainderTrimmed) return;
      addReferenceKeys(remainderTrimmed, keys);
      for (const part of remainder.split(/[,;\n]+/)) {
        const trimmedPart = part.trim();
        if (trimmedPart) addReferenceKeys(trimmedPart, keys);
      }
      return;
    }
    const trimmed = value.trim();
    if (trimmed) addReferenceKeys(trimmed, keys);
    for (const part of value.split(/[,;\n]+/)) {
      const trimmedPart = part.trim();
      if (trimmedPart) addReferenceKeys(trimmedPart, keys);
    }
  } else if (Array.isArray(value)) {
    for (const entry of value) visitReferenceValue(entry, keys);
  } else if (value && typeof value === "object") {
    for (const entry of Object.values(value as Record<string, unknown>)) visitReferenceValue(entry, keys);
  }
}

function isNonEmptyEvidenceHash(value: unknown): boolean {
  return typeof value === "string" ? value.trim().length > 0 : Boolean(value);
}

function hasMsaReviewEvidenceHash(fm: Record<string, unknown> | undefined): boolean {
  if (!fm) return false;
  if (isNonEmptyEvidenceHash(fm["molbio-msa-review-evidence-hash"])) return true;
  if (Object.keys(fm).some((key) =>
    /^molbio-msa-review-block-\d+-evidence-hash$/.test(key) && isNonEmptyEvidenceHash(fm[key]),
  )) {
    return true;
  }
  for (const snapshotKey of MSA_VERIFICATION_SNAPSHOT_KEYS) {
    const snapshot = fm[snapshotKey];
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) continue;
    const rec = snapshot as Record<string, unknown>;
    for (const hashKey of ["evidence-hash", "evidenceHash", "evidence_hash"] as const) {
      if (isNonEmptyEvidenceHash(rec[hashKey])) return true;
    }
  }
  return false;
}

function visitExactPathReferenceValue(value: unknown, keys: Set<string>): void {
  if (typeof value === "string") {
    const wikiLinks = [...value.matchAll(/\[\[([^\]]+)\]\]/g)];
    if (wikiLinks.length) {
      for (const match of wikiLinks) addReferenceKeys(match[1] ?? "", keys);
      return;
    }
    addReferenceKeys(value, keys);
  } else if (Array.isArray(value)) {
    for (const entry of value) visitExactPathReferenceValue(entry, keys);
  } else if (value && typeof value === "object") {
    for (const entry of Object.values(value as Record<string, unknown>)) visitExactPathReferenceValue(entry, keys);
  }
}

function collectSliceNotebookReferenceKeys(slice: PerPathSlice): Set<string> {
  const keys = new Set<string>();
  const frontmatter = slice.lineage.note.frontmatter;
  if (frontmatter) {
    for (const key of NOTEBOOK_REFERENCE_KEYS) {
      visitReferenceValue(frontmatter[key], keys);
    }
    for (const key of Object.keys(frontmatter)) {
      if (/^molbio-msa-review-(?:block-\d+-)?(?:source-\d+|reference)-path$/.test(key)) {
        visitExactPathReferenceValue(frontmatter[key], keys);
      }
    }
    for (const snapshotKey of MSA_VERIFICATION_SNAPSHOT_KEYS) {
      const snapshot = frontmatter[snapshotKey];
      if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) continue;
      const rec = snapshot as Record<string, unknown>;
      for (const sourcesKey of ["reviewed-sources", "reviewedSources", "reviewed_sources"] as const) {
        const sources = rec[sourcesKey];
        if (!Array.isArray(sources)) continue;
        for (const item of sources) {
          if (item && typeof item === "object" && !Array.isArray(item)) {
            visitExactPathReferenceValue((item as Record<string, unknown>).path, keys);
          } else if (typeof item === "string") {
            visitExactPathReferenceValue(item, keys);
          }
        }
      }
    }
  }
  const content = slice.lineage.note.content ?? "";
  for (const match of content.matchAll(/\[\[([^\]]+)\]\]/g)) {
    addReferenceKeys(match[1] ?? "", keys);
  }
  return keys;
}

export function reviewedSourceDependents(snapshot: FactsSnapshot, path: string, descendants = false): string[] {
  const keys = new Set<string>();
  addReferenceKeys(path, keys);
  if (descendants) {
    const normalized = normalizeReferencePath(path).replace(/\/+$/, "").toLowerCase();
    if (normalized) {
      const prefix = normalized + "/";
      for (const key of snapshot.notebookReferenceRefs.keys()) if (key.startsWith(prefix)) keys.add(key);
    }
  }
  return [...new Set([...keys].flatMap(key => [...snapshot.notebookReferenceRefs.get(key) ?? []]))]
    .filter(review => hasMsaReviewEvidenceHash(snapshot.byPath.get(review)?.lineage.note.frontmatter));
}

function addSliceNotebookReferences(
  references: Map<string, Set<string>>,
  path: string,
  slice: PerPathSlice,
  writableKeys?: Set<string>,
): void {
  for (const key of collectSliceNotebookReferenceKeys(slice)) {
    let paths = references.get(key);
    if (paths && writableKeys && !writableKeys.has(key)) {
      paths = new Set(paths);
      references.set(key, paths);
      writableKeys.add(key);
    }
    if (!paths) references.set(key, paths = new Set<string>());
    paths.add(path);
  }
}

function removeSliceNotebookReferences(
  references: Map<string, Set<string>>,
  path: string,
  slice: PerPathSlice,
  writableKeys?: Set<string>,
): void {
  for (const key of collectSliceNotebookReferenceKeys(slice)) {
    let paths = references.get(key);
    if (!paths) continue;
    if (writableKeys && !writableKeys.has(key)) {
      paths = new Set(paths);
      references.set(key, paths);
      writableKeys.add(key);
    }
    paths.delete(path);
    if (paths.size === 0) references.delete(key);
  }
}

/**
 * Apply a create, delete, or rename against the seeded per-path snapshot.
 * The shared vault-note index supplies the settled path set and source bytes
 * when available. Existing slices are retained; only paths entering or
 * leaving scope are extracted, while notebook links are re-resolved against
 * the updated path lookup so references to renamed/created files stay exact.
 */
export async function applySnapshotPathDelta(
  app: App,
  snapshot: FactsSnapshot,
  event: SnapshotPathEvent,
  cache?: VaultFactsPerFileCache,
  canCommit: () => boolean = () => true,
  additionalRefreshPaths: readonly string[] = [],
): Promise<SnapshotPathDeltaResult> {
  const noteIndex = getVaultNoteIndex(app);
  if (noteIndex) await noteIndex.settle();

  const vaultFiles = noteIndex
    ? noteIndex.allEntries().map((entry) => entry.file)
    : app.vault.getFiles();
  const markdownFiles = vaultFiles.filter((file) => file.extension.toLowerCase() === "md");
  const exportRoots = noteIndex
    ? new Set(noteIndex.getExportRoots())
    : exportRootsFromPaths(vaultFiles.map((file) => file.path));
  const includeExports = noteIndex?.includeExports ?? snapshot.includeExports;
  const sourceFiles = markdownFiles.filter((file) =>
    isDefaultScopePath(file.path, { exportRoots, includeExports })
    && !isLegacyProvenanceSidecarPath(file.path));
  const sourcePaths = sourceFiles.map((file) => file.path);
  const currentPaths = new Set(sourcePaths);
  const fileByPath = new Map(sourceFiles.map((file) => [file.path, file]));
  const eventPaths = event.kind === "rename" ? [event.oldPath, event.path] : [event.path];
  const removedPaths = [...snapshot.byPath.keys()].filter((path) => !currentPaths.has(path));
  const addedPaths = sourceFiles.filter((file) => !snapshot.byPath.has(file.path)).map((file) => file.path);
  const requestedRefreshPaths = new Set([
    ...(event.kind === "create" || event.kind === "rename" ? [event.path] : []),
    ...additionalRefreshPaths,
  ]);
  const refreshedPaths = [...requestedRefreshPaths].filter((path) =>
    currentPaths.has(path) && snapshot.byPath.has(path));
  const changedPaths = new Set([...removedPaths, ...addedPaths, ...refreshedPaths]);
  const perFileCache = cache ?? new VaultFactsPerFileCache();
  for (const path of [...new Set([...eventPaths, ...removedPaths, ...requestedRefreshPaths])]) perFileCache.evict(path);
  const changedSlices = new Map<string, PerPathSlice>();
  for (const path of new Set([...addedPaths, ...refreshedPaths])) {
    const entry = noteIndex?.get(path);
    const file = fileByPath.get(path);
    if (entry?.sourceText !== undefined && file) perFileCache.primeSource(file, entry.sourceText);
    if (!file) continue;
    changedSlices.set(path, await extractPerPathSlice(app, file, perFileCache, undefined, undefined, exportRoots, includeExports));
  }
  if (!canCommit()) throw new Error("applySnapshotPathDelta: structural event superseded");

  const structuralPaths = new Set([...eventPaths, ...removedPaths, ...addedPaths, ...refreshedPaths]);
  const targetKeys = new Set<string>();
  for (const path of structuralPaths) {
    addReferenceKeys(path, targetKeys);
  }
  const changedIdentityKeys = new Set<string>();
  for (const path of new Set([...removedPaths, ...addedPaths, ...refreshedPaths])) {
    const prior = snapshot.byPath.get(path);
    const next = changedSlices.get(path);
    for (const key of prior ? collectSliceIdentityReferenceKeys(prior) : []) changedIdentityKeys.add(key);
    for (const key of next ? collectSliceIdentityReferenceKeys(next) : []) changedIdentityKeys.add(key);
  }
  const identityDependentPaths = new Set<string>();
  for (const key of changedIdentityKeys) {
    for (const dependentPath of snapshot.notebookReferenceRefs.get(key) ?? []) {
      if (currentPaths.has(dependentPath)) identityDependentPaths.add(dependentPath);
    }
  }
  const notebookPaths = new Set([
    ...[...changedPaths].filter((path) => currentPaths.has(path)),
    ...identityDependentPaths,
  ]);
  const notebookReferenceRefs = new Map(snapshot.notebookReferenceRefs);
  const writableReferenceKeys = new Set<string>();
  for (const path of changedPaths) {
    const slice = snapshot.byPath.get(path);
    if (slice) removeSliceNotebookReferences(notebookReferenceRefs, path, slice, writableReferenceKeys);
  }
  for (const [path, slice] of changedSlices) {
    addSliceNotebookReferences(notebookReferenceRefs, path, slice, writableReferenceKeys);
  }
  for (const key of targetKeys) {
    for (const path of notebookReferenceRefs.get(key) ?? []) notebookPaths.add(path);
  }
  // An operation report's provenance event lists artifacts after resolving
  // its links, so a report that links to a created, deleted or renamed note
  // gets that one event rebuilt from its kept frontmatter and activity entries
  // (no read, no whole-note extraction); a report whose event is unchanged is
  // left alone. It is not reported as freshly extracted, so a pending edit to
  // that report still gets its own delta.
  for (const path of notebookPaths) {
    if (changedPaths.has(path)) continue;
    const slice = snapshot.byPath.get(path);
    const file = fileByPath.get(path);
    if (!slice || !file || !notePropertyEventResolvesLinks(slice.lineage.note.frontmatter)) continue;
    if (!reportEventNamesAny(slice.lineage.note.frontmatter, targetKeys)) continue;
    if (!canCommit()) throw new Error("applySnapshotPathDelta: structural event superseded");
    const refreshed = sliceWithCurrentNotePropertyEvent(app, file, slice)
      ?? await extractPerPathSlice(app, file, perFileCache, undefined, undefined, exportRoots, includeExports);
    if (refreshed === slice) continue;
    changedSlices.set(path, refreshed);
    changedPaths.add(path);
  }
  if (!canCommit()) throw new Error("applySnapshotPathDelta: structural event superseded");
  let pathLookup: PathLookup;
  if (snapshot.pathLookup.addPath && snapshot.pathLookup.removePath && snapshot.pathLookup.setScope) {
    pathLookup = snapshot.pathLookup;
    pathLookup.setScope!(exportRoots, includeExports);
    for (const path of new Set([...eventPaths, ...removedPaths, ...refreshedPaths])) pathLookup.removePath!(path);
    for (const path of new Set([...addedPaths, ...refreshedPaths])) {
      const file = fileByPath.get(path);
      if (file) pathLookup.addPath!(path, file);
    }
  } else {
    pathLookup = buildPathLookup(app, sourcePaths, exportRoots, { includeExports });
  }
  const byPath = new Map<string, PerPathSlice>();
  const parentRefs = new Map(snapshot.parentRefs);
  const writableParentRefs = new Set<string>();
  const provenanceEventsById = new Map(snapshot.provenanceEventsById);
  const writableProvenanceEvents = new Set<string>();
  const provenanceIdPaths = new Map(snapshot.provenanceIdPaths);
  const provenanceById = new Map(snapshot.provenanceById);
  const provenanceDuplicateWarningsById = new Map(snapshot.provenanceDuplicateWarningsById);
  const pathOrder = new Map(sourcePaths.map((path, index) => [path, index]));
  const affectedProvenanceIds = new Set<string>();

  const writableParents = (parent: string): Set<string> => {
    let refs = parentRefs.get(parent);
    if (!writableParentRefs.has(parent)) {
      refs = new Set(refs ?? []);
      parentRefs.set(parent, refs);
      writableParentRefs.add(parent);
    }
    if (!refs) {
      refs = new Set<string>();
      parentRefs.set(parent, refs);
    }
    return refs;
  };
  const writableEventsForId = (id: string): Map<string, ProvenanceEvent> => {
    let events = provenanceEventsById.get(id);
    if (!writableProvenanceEvents.has(id)) {
      events = new Map(events ?? []);
      provenanceEventsById.set(id, events);
      writableProvenanceEvents.add(id);
    }
    if (!events) {
      events = new Map<string, ProvenanceEvent>();
      provenanceEventsById.set(id, events);
    }
    return events;
  };

  const removeSliceContribution = (path: string, slice: PerPathSlice | undefined): void => {
    if (!slice) return;
    for (const parent of new Set(slice.lineage.parents)) {
      const refs = writableParents(parent);
      refs.delete(path);
      if (refs.size === 0) parentRefs.delete(parent);
    }
    for (const event of slice.provenance) {
      affectedProvenanceIds.add(event.id);
      const events = writableEventsForId(event.id);
      events.delete(event.notePath);
      if (!events.size) provenanceEventsById.delete(event.id);
    }
  };

  for (const path of changedPaths) removeSliceContribution(path, snapshot.byPath.get(path));

  for (const file of sourceFiles) {
    let slice = changedSlices.get(file.path) ?? snapshot.byPath.get(file.path);
    if (!slice) {
      throw new Error(`applySnapshotPathDelta: no slice or file for ${file.path}`);
    }
    byPath.set(file.path, slice);
    if (changedPaths.has(file.path)) {
      for (const eventEntry of slice.provenance) {
        const events = writableEventsForId(eventEntry.id);
        events.set(eventEntry.notePath, eventEntry);
        affectedProvenanceIds.add(eventEntry.id);
      }
      for (const parent of new Set(slice.lineage.parents)) {
        const refs = writableParents(parent);
        refs.add(file.path);
      }
    }
  }

  const frontmatterByPath = new Map<string, Record<string, unknown> | null>();
  const contentByPath = new Map<string, string>();
  const candidatePaths: string[] = [];
  for (const path of notebookPaths) {
    const slice = byPath.get(path);
    if (!slice) continue;
    const fm = slice.lineage.note.frontmatter ?? null;
    if (!slice.quarantined && isNotebookCandidate(fm)) {
      candidatePaths.push(path);
      frontmatterByPath.set(path, fm);
      if (slice.lineage.note.content !== undefined) contentByPath.set(path, slice.lineage.note.content);
    }
  }
  const notebookFacts = (await collectFreshNotebookFacts(app, {
    paths: candidatePaths,
    pathLookup,
    frontmatterByPath,
    contentByPath,
    exportRoots,
    includeExports,
  }, perFileCache)).facts;
  const notebookByPath = new Map(notebookFacts.map((fact) => [fact.path, fact]));
  for (const path of notebookPaths) {
    const slice = byPath.get(path);
    if (!slice) continue;
    byPath.set(path, { ...slice, notebook: slice.quarantined ? null : notebookByPath.get(path) ?? null });
  }

  if (!canCommit()) throw new Error("applySnapshotPathDelta: structural event superseded");

  const lineagePathResolver = snapshot.lineagePathResolver;
  const renamedIntoScope = event.kind === "rename" && currentPaths.has(event.path);
  if (renamedIntoScope) lineagePathResolver.renamePath(event.oldPath, event.path);
  for (const path of removedPaths) {
    if (renamedIntoScope && path === event.oldPath) continue;
    lineagePathResolver.removePath(path);
  }
  for (const path of addedPaths) {
    if (renamedIntoScope && path === event.path) continue;
    lineagePathResolver.addPath(path);
  }

  const nextSnapshot: FactsSnapshot = {
    ...snapshot,
    byPath,
    parentRefs,
    lineagePathResolver,
    notebookReferenceRefs,
    provenanceById,
    provenanceEventsById,
    provenanceIdPaths,
    pathOrder,
    provenanceDuplicateWarningsById,
    allMarkdownPaths: sourcePaths,
    exportRoots,
    includeExports,
    pathLookup,
  };
  refreshProvenanceDiagnostics(nextSnapshot, affectedProvenanceIds);
  return {
    snapshot: nextSnapshot,
    facts: assembleFactsFromSnapshot(nextSnapshot),
    extractedPaths: new Set([...addedPaths, ...refreshedPaths]),
  };
}

/**
 * Reconstruct the `ConnectionsVaultFacts` from a snapshot. Pure: no I/O,
 * no app reads. The output is what `MolBioGraphIndex.cache` becomes
 * after a delta apply.
 */
export function assembleFactsFromSnapshot(
  snapshot: FactsSnapshot,
): ConnectionsVaultFacts {
  // Deltas mutate the working maps. Keep lazy facets bound to the slices that
  // were committed together, even if a later delta is paused before publishing.
  const byPath = new Map(snapshot.byPath);
  let committedResolver: VaultPathResolver | undefined;
  const resolver = (): VaultPathResolver => {
    if (committedResolver) return committedResolver;
    const identities = new Map<string, string[]>();
    for (const slice of snapshot.resolveIdentities ? byPath.values() : []) {
      const fm = slice.lineage.note.frontmatter;
      const keys = classifyNotebookKind({ frontmatter: fm, path: slice.path, content: slice.lineage.note.content }) === "inventory"
        ? ["molbio_id", "molbio-id", "id", "inventoryId", "inventory-id", "inventory_id", "uid"]
        : ["molbio_id", "molbio-id"];
      for (const key of keys) {
        const value = fm?.[key];
        for (const id of Array.isArray(value) ? value : [value]) {
          if (typeof id !== "string" || !id.trim()) continue;
          const normalized = id.trim().toLocaleLowerCase();
          identities.set(normalized, [...(identities.get(normalized) ?? []), slice.path]);
        }
      }
    }
    committedResolver = buildVaultPathResolver([...byPath.keys()], (reference) => identities.get(reference.trim().toLocaleLowerCase()) ?? []);
    return committedResolver;
  };
  snapshot = {
    ...snapshot,
    byPath,
    parentRefs: new Map(snapshot.parentRefs),
    provenanceById: new Map(snapshot.provenanceById),
    get lineagePathResolver() { return resolver(); },
  };
  const out = {} as ConnectionsVaultFacts;
  let parentCandidatePaths: Set<string> | undefined;
  let notebookGraphReady = false;
  let notebookGraphValue: NotebookGraph | null = null;
  let lineageNotesValue: LineageCanvasNote[] | undefined;
  let constructDepNotesValue: ConstructDepNote[] | undefined;
  let provenanceEventsValue: ProvenanceEvent[] | undefined;

  Object.defineProperties(out, {
    sourceNotes: {
      enumerable: false,
      get: () => [...snapshot.byPath.values()]
        .filter((slice) => !slice.quarantined)
        .map((slice) => slice.lineage.note),
    },
    pathResolver: {
      enumerable: true,
      get: () => snapshot.lineagePathResolver,
    },
    notebookGraph: {
      enumerable: true,
      get: () => {
        if (!notebookGraphReady) {
          const notebookFacts: NotebookNoteFact[] = [];
          for (const slice of snapshot.byPath.values()) {
            if (!slice.quarantined && slice.notebook) notebookFacts.push(slice.notebook);
          }
          notebookFacts.sort((a, b) => a.path.localeCompare(b.path));
          notebookGraphValue = notebookFacts.length > 0 ? buildNotebookGraph(notebookFacts) : null;
          notebookGraphReady = true;
        }
        return notebookGraphValue;
      },
    },
    lineageNotes: {
      enumerable: true,
      get: () => {
        if (!lineageNotesValue) {
          parentCandidatePaths ??= resolveLineageParentCandidatePaths(snapshot);
          const notes: LineageCanvasNote[] = [];
          for (const slice of snapshot.byPath.values()) {
            if (slice.quarantined) continue;
            if (slice.lineage.parents.length > 0 || parentCandidatePaths.has(slice.path)) {
              notes.push(slice.lineage.note);
            }
          }
          notes.sort((a, b) => a.path.localeCompare(b.path));
          lineageNotesValue = notes;
        }
        return lineageNotesValue;
      },
    },
    constructDepNotes: {
      enumerable: true,
      get: () => {
        if (!constructDepNotesValue) {
          const notes: ConstructDepNote[] = [];
          for (const slice of snapshot.byPath.values()) {
            if (!slice.quarantined && slice.constructDep) notes.push(slice.constructDep);
          }
          notes.sort((a, b) => a.path.localeCompare(b.path));
          constructDepNotesValue = notes;
        }
        return constructDepNotesValue;
      },
    },
    provenanceEvents: {
      enumerable: true,
      get: () => {
        if (!provenanceEventsValue) {
          const events = [...snapshot.provenanceById.values()].map((entry) => entry.event);
          events.sort((a, b) => b.timestamp !== a.timestamp
            ? b.timestamp - a.timestamp
            : a.id.localeCompare(b.id));
          provenanceEventsValue = events;
        }
        return provenanceEventsValue;
      },
    },
    ...(snapshot.partialErrors.length > 0
      ? { partialErrors: { enumerable: true, get: () => snapshot.partialErrors } }
      : {}),
  });
  return out;
}

function resolveLineageParentCandidatePaths(snapshot: FactsSnapshot): Set<string> {
  const paths = new Set<string>();
  for (const reference of snapshot.parentRefs.keys()) {
    for (const candidate of snapshot.lineagePathResolver.candidates(reference)) paths.add(candidate);
  }
  return paths;
}

function isProvenanceDuplicateWarning(value: string): boolean {
  return value.startsWith("provenanceEvents: Duplicate explicit Episode id ")
    && (value.endsWith("both events retained for review.")
      || value.includes("; retained canonical event from "));
}

function buildProvenanceDuplicateWarnings(
  events: readonly ProvenanceEvent[],
): string[] {
  return flattenWarnings(buildProvenanceDuplicateWarningsById(events));
}

function buildProvenanceDuplicateWarningsById(
  events: readonly ProvenanceEvent[],
): Map<string, { collector: readonly string[]; canonical: readonly string[] }> {
  const eventsById = new Map<string, ProvenanceEvent[]>();
  for (const event of events) {
    if (!event.explicitId) continue;
    const sameId = eventsById.get(event.id) ?? [];
    sameId.push(event);
    eventsById.set(event.id, sameId);
  }
  const warnings = new Map<string, { collector: readonly string[]; canonical: readonly string[] }>();
  for (const [id, sameId] of eventsById) {
    const value = warningForProvenanceId(id, sameId);
    if (value.collector.length > 0) warnings.set(id, value);
  }
  return warnings;
}

function warningForProvenanceId(
  id: string,
  events: readonly ProvenanceEvent[],
): { collector: readonly string[]; canonical: readonly string[] } {
  const [first, ...rest] = events.filter((event) => event.explicitId);
  if (!first) return { collector: [], canonical: [] };
  const collector: string[] = [];
  const canonical: string[] = [];
  for (const event of rest) {
    if (first.notePath === event.notePath) continue;
    collector.push(
      `provenanceEvents: Duplicate explicit Episode id "${id}" across note paths "${first.notePath}" and "${event.notePath}"; both events retained for review.`,
    );
    canonical.push(
      `provenanceEvents: Duplicate explicit Episode id "${id}" across note paths "${first.notePath}" and "${event.notePath}"; retained canonical event from "${first.notePath}".`,
    );
  }
  return { collector, canonical };
}

function flattenWarnings(
  warningsById: ReadonlyMap<string, { collector: readonly string[]; canonical: readonly string[] }>,
): string[] {
  const collector: string[] = [];
  const canonical: string[] = [];
  for (const warnings of warningsById.values()) collector.push(...warnings.collector);
  for (const warnings of warningsById.values()) canonical.push(...warnings.canonical);
  return [...dedupeStrings(collector), ...dedupeStrings(canonical)];
}

function refreshProvenanceDiagnostics(
  snapshot: FactsSnapshot,
  affectedIds: ReadonlySet<string>,
): void {
  for (const id of affectedIds) {
    const eventsByPath = snapshot.provenanceEventsById.get(id);
    if (!eventsByPath?.size) {
      snapshot.provenanceDuplicateWarningsById.delete(id);
      snapshot.provenanceIdPaths.delete(id);
      snapshot.provenanceById.delete(id);
      continue;
    }
    const events = [...eventsByPath.values()].sort((a, b) =>
      (snapshot.pathOrder.get(a.notePath) ?? Number.MAX_SAFE_INTEGER)
      - (snapshot.pathOrder.get(b.notePath) ?? Number.MAX_SAFE_INTEGER));
    eventsByPath.clear();
    for (const event of events) eventsByPath.set(event.notePath, event);
    const warnings = warningForProvenanceId(id, events);
    if (warnings.collector.length > 0) snapshot.provenanceDuplicateWarningsById.set(id, warnings);
    else snapshot.provenanceDuplicateWarningsById.delete(id);
    const paths = new Set(eventsByPath.keys());
    snapshot.provenanceIdPaths.set(id, paths);
    snapshot.provenanceById.set(id, { event: events[0], sourcePath: events[0].notePath });
  }
  snapshot.partialErrors = [
    ...snapshot.provenanceBaseErrors,
    ...flattenWarnings(snapshot.provenanceDuplicateWarningsById),
  ];
}

function dedupeStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

// ────────────────────────────────────────────────────────────────────────────
// Per-file extractors (duplicated logic from the collectors, adapted to
// take pre-fetched frontmatter + body)
// ────────────────────────────────────────────────────────────────────────────

/** Extract a construct-deps note for a single file, or null when no
 *  construct-deps signal is present. Mirrors
 *  `collectConstructDepNotes` body-loop. */
function extractConstructDepNote(
  file: TFile,
  fm: Record<string, unknown> | null,
  body: string | undefined,
): ConstructDepNote | null {
  const parents: string[] = [];
  const primersUsed: string[] = [];
  const operationInputs: string[] = [];
  const sources: string[] = [];
  const molbioIds = fm ? readStringList(fm.molbio_id ?? fm["molbio-id"]) : [];
  const inventoryKind = fm && [fm["molbio-kind"], fm.type]
    .some((value) => typeof value === "string" && value.trim().toLowerCase() === "inventory");
  const inventoryIds = inventoryKind && fm
    ? readStringList(fm.id ?? fm.inventoryId ?? fm["inventory-id"] ?? fm.inventory_id ?? fm.uid)
    : [];
  let operationOutput: string | undefined;
  let operationKind: string | undefined;
  let kind: string | undefined;

  if (fm) {
    for (const key of PARENT_KEYS) parents.push(...readStringList(fm[key]));
    for (const key of PRIMER_KEYS) primersUsed.push(...readStringList(fm[key]));
    for (const key of OP_INPUT_KEYS) operationInputs.push(...readStringList(fm[key]));
    for (const key of SOURCE_KEYS) sources.push(...readStringList(fm[key]));
    for (const key of OP_OUTPUT_KEYS) {
      const out = readFirstString(fm[key]);
      if (out) {
        operationOutput = out;
        break;
      }
    }
    for (const key of OPERATION_KEYS) {
      const op = readFirstString(fm[key]);
      if (op) {
        operationKind = op;
        break;
      }
    }
    for (const key of KIND_KEYS) {
      const k = readFirstString(fm[key]);
      if (k) {
        kind = k;
        break;
      }
    }
    if (!kind && operationKind) kind = "operation";
    if (!kind
      && (fm["molbio-features"] != null || fm["molbio-length"] != null || fm.kind === "plasmid")) {
      kind = "construct";
    }
  }

  if (body) {
    for (const match of body.matchAll(DERIVED_FROM_RE)) {
      const parent = match[1];
      if (parent && !parents.includes(parent)) parents.push(parent);
    }
  }

  const hasAnySignal =
    parents.length > 0
    || primersUsed.length > 0
    || operationInputs.length > 0
    || sources.length > 0
    || operationOutput
    || kind != null
    || molbioIds.length > 0
    || inventoryIds.length > 0;
  if (!hasAnySignal) return null;
  kind = sequenceNoteDepKind(kind, parents.length > 0, fm?.["molbio-topology"] ?? fm?.topology);

  // Folder-based kind inference fallback.
  if (!kind) {
    const folder = file.path.split("/")[0]?.toLowerCase() ?? "";
    if (folder.startsWith("primer")) kind = "primer";
    else if (folder.startsWith("source") || folder.startsWith("addgene")) kind = "source";
    else if (folder.startsWith("part")) kind = "part";
    else if (folder.startsWith("construct")) kind = "construct";
    else kind = "plasmid";
  }

  return {
    path: file.path,
    title: file.basename,
    kind,
    parents: parents.length > 0 ? parents : undefined,
    primersUsed: primersUsed.length > 0 ? primersUsed : undefined,
    operationKind,
    operationInputs: operationInputs.length > 0 ? operationInputs : undefined,
    operationOutput,
    sources: sources.length > 0 ? sources : undefined,
    molbioIds: molbioIds.length > 0 ? molbioIds : undefined,
    inventoryIds: inventoryIds.length > 0 ? inventoryIds : undefined,
  };
}

/**
 * Collect provenance events for a single file. For non-sidecar files we
 * call `readActivity` (inline activity from the source's frontmatter).
 * For sidecar files (path under `PROVENANCE_FOLDER/`) we resolve the
 * source via `source_note` and call `readActivity` for the source —
 * matching the collector flow.
 */
async function collectProvenanceForPath(
  app: App,
  file: TFile,
  fm: Record<string, unknown> | null,
  sidecarFrontmatter?: Record<string, unknown> | null,
  sourceText?: string,
  sidecarText?: string,
  cache?: VaultFactsPerFileCache,
  sourceFrontmatterFromSource = false,
  sidecarFrontmatterFromSource = false,
  exportRoots?: ReadonlySet<string>,
  includeExports = getVaultNoteIndex(app)?.includeExports ?? false,
): Promise<{ events: readonly ProvenanceEvent[]; entries?: readonly NoteOperationActivityEntry[] }> {
  const out: ProvenanceEvent[] = [];
  const seenIds = new Set<string>();

  if (isLegacyProvenanceSidecarPath(file.path)) {
    const sourcePath = sourceNoteFromSidecarFm(fm, app, file.path);
    if (!sourcePath || (exportRoots && !isDefaultScopePath(sourcePath, { exportRoots, includeExports }))) return { events: [] };
    const sourceFile = app.vault.getAbstractFileByPath(sourcePath);
    if (isFileLike(sourceFile)) {
      const tfile = sourceFile;
      const sourceEntry = cache
        ? await cache.getOrExtract(app, tfile, { includeContent: true })
        : undefined;
      const entries = await readActivityAsync(app, tfile, {
        sidecarFrontmatter: fm,
        sidecarFrontmatterFromSource: sourceText !== undefined,
        ...(sourceEntry ? {
          sourceFrontmatter: sourceEntry.frontmatter,
          sourceFrontmatterFromSource: sourceEntry.content !== undefined,
          sourceText: sourceEntry.content,
        } : {}),
        sidecarText: sidecarText ?? sourceText,
      });
      appendEventsForPath(out, seenIds, tfile.path, tfile.path, entries);
    } else {
      const entries = await readActivityAsync(app, file, {
        sourceFrontmatter: fm,
        sourceFrontmatterFromSource,
        sourceText: sourceText ?? undefined,
      });
      appendEventsForPath(out, seenIds, sourcePath, file.path, entries);
    }
    return { events: out };
  }

  // Regular note: read inline activity from frontmatter.
  const entries = await readActivityAsync(app, file, {
    sourceFrontmatter: fm,
    sourceFrontmatterFromSource,
    ...(sidecarFrontmatter !== undefined ? { sidecarFrontmatter } : {}),
    ...(sidecarFrontmatter !== undefined ? { sidecarFrontmatterFromSource } : {}),
    ...(sourceText !== undefined ? { sourceText } : {}),
    ...(sidecarText !== undefined ? { sidecarText } : {}),
  });
  appendEventsForPath(out, seenIds, file.path, file.path, entries);
  // Operation properties (an import or an operation report) are events too;
  // the standalone Provenance timeline builds them with the same function.
  appendNotePropertyEvent(out, file, fm, entries, app);
  return { events: out, entries };
}

/**
 * Duck-typing helper: detect a `TFile`-shaped value without
 * `instanceof TFile`. Used so the delta module is testable against the
 * fake-TFile stub used in test harnesses.
 *
 * Real `TFile` instances always have string `path`/`basename`/`extension`
 * fields. Folders carry only `path`. A null check + the three field
 * checks unambiguously distinguishes files from folders without
 * importing the Obsidian runtime class.
 *
 * Exported so the index can re-use it for the same purpose without
 * re-importing the Obsidian shim.
 */
export function isFileLike(value: TAbstractFile | null): value is TFile;
export function isFileLike(value: unknown): value is Pick<TFile, "path" | "basename" | "extension">;
export function isFileLike(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const obj: { path?: unknown; basename?: unknown; extension?: unknown } = value;
  return typeof obj.path === "string"
    && typeof obj.basename === "string"
    && typeof obj.extension === "string";
}

/**
 * exported so `MolBioGraphIndex.onModifyFile` can detect
 * sidecar paths and route them through the source's slice.
 */
export const PROVENANCE_FOLDER_PUBLIC = PROVENANCE_FOLDER;

/** Resolve the source note named by one provenance sidecar. */
export function sourceNoteFromSidecarFm(
  fm: Record<string, unknown> | null | undefined,
  findPath?: NoteReferenceLookup,
  sourcePath = "",
): string | null {
  if (!fm) return null;
  const raw = fm.source_note;
  if (typeof raw !== "string") return null;
  const path = noteReferencePath(raw, findPath, sourcePath);
  return path || null;
}

function appendEventsForPath(
  out: ProvenanceEvent[],
  seenIds: Set<string>,
  notePath: string,
  fallbackContext: string,
  entries: readonly ActivityEntry[],
): void {
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const ts = parseTimestamp(entry.time);
    if (ts == null) continue;
    // prefer the Episode id stamped by `logEpisode` when
    // present so the delta path emits the same id as the collector
    // path (`connections-vault-facts.ts`) and the on-demand modal
    // walker (`provenance-timeline-modal-bootstrap.ts`). Older entries
    // without an explicit Episode id fall through to the
    // deterministic `stableEventId` synthetic hash.
    const id = entry.id && entry.id.length > 0
      ? entry.id
      : stableEventId(notePath, entry, i, fallbackContext);
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    const summary = entry.detail || entry.action.replace(/-/g, " ");
    const dateOnly = activityDateOnly(entry.time);
    out.push({
      id,
      explicitId: entry.id != null && entry.id.length > 0,
      timestamp: ts,
      ...(dateOnly ? { dateOnly } : {}),
      kind: normalizeKind(entry.action),
      actor: entry.by,
      notePath,
      checksum: undefined,
      parentChecksum: undefined,
      summary,
      artifacts: entry.metadata?.artifactPaths?.slice(),
      validFrom: entry.valid_from ? parseTimestamp(entry.valid_from) ?? undefined : undefined,
      invalidatedBy: readActivityString(entry.invalidated_by),
      source: readActivityString(entry.source),
    });
  }
}

function readActivityString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseTimestamp(value: string): number | null {
  const t = Date.parse(value);
  if (Number.isNaN(t)) return null;
  return t;
}

function stableEventId(
  notePath: string,
  entry: ActivityEntry,
  index: number,
  fallbackContext: string,
): string {
  const operationId = entry.metadata?.operationId;
  if (operationId) return `op:${operationId}`;
  const seed = [notePath, entry.time, entry.action, entry.detail || index, entry.by, fallbackContext].join("|");
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `ev:${(hash >>> 0).toString(36)}`;
}


// ────────────────────────────────────────────────────────────────────────────
// Debug surface — used by `MolBioGraphIndex.getDebugSnapshot()` and the
// Index Health modal.
// ────────────────────────────────────────────────────────────────────────────

export function snapshotStats(snapshot: FactsSnapshot): Readonly<{
  pathCount: number;
  notebookFactCount: number;
  lineageNoteCount: number;
  constructDepCount: number;
  provenanceEventCount: number;
  parentRefCount: number;
}> {
  const parentCandidatePaths = resolveLineageParentCandidatePaths(snapshot);
  let notebookFactCount = 0;
  let lineageNoteCount = 0;
  let constructDepCount = 0;
  let provenanceEventCount = 0;
  for (const slice of snapshot.byPath.values()) {
    if (slice.notebook) notebookFactCount += 1;
    if (slice.constructDep) constructDepCount += 1;
    if (slice.lineage.parents.length > 0 || parentCandidatePaths.has(slice.path)) {
      lineageNoteCount += 1;
    }
    provenanceEventCount += slice.provenance.length;
  }
  return {
    pathCount: snapshot.byPath.size,
    notebookFactCount,
    lineageNoteCount,
    constructDepCount,
    provenanceEventCount,
    parentRefCount: snapshot.parentRefs.size,
  };
}
