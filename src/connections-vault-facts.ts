import { noteReferencePath, type NoteReferenceLookup } from "./note-references";
import { isVerifiedMsaReview, type SangerReviewEvidenceHashes } from "./vault-metadata";
import { readCloningNoteMetadata } from "./cloning-note-metadata";
/**
 * connections-vault-facts.ts — Shared vault scanner that collects every input
 * the Connections Center engine needs from an Obsidian vault, in one place.
 *
 * Why this module exists
 * ──────────────────────
 * The four collectors (notebook graph, lineage, construct deps, provenance)
 * live in this shared module rather than inline in
 * `connections-center-modal.ts`, so the MCP / HTTP bridge layers can use
 * them too. Vault-backed MCP tools then need no caller-supplied sub-graphs,
 * and no caller has to re-implement the scan.
 *
 * `collectLineageNotes` is two-pass: root plasmids referenced as parents
 * stay in the lineage subgraph.
 */

import type { App, TFile } from "obsidian";
import {
  type LineageCanvasNote,
  extractLineageParentsFromFrontmatter,
  extractLineageParentsFromBody,
} from "./plasmid/lineage-canvas";
import {
  type ConstructDepKind,
  type ConstructDepNote,
  buildConstructDepGraph,
  sequenceNoteDepKind,
} from "./construct-deps";
import {
  type NotebookGraph,
  buildNotebookGraph,
} from "./notebook-graph";
import {
  buildNotebookConnections,
  type NotebookConnectionsView,
} from "./notebook-connections";
import type { SimilarityGraph } from "./plasmid/similarity-graph";
import { buildProvenanceTimeline } from "./notebook-provenance-timeline";
import { collectFreshNotebookFacts } from "./notebook-graph-facts";
import {
  PROVENANCE_FOLDER,
  provenancePathFromFrontmatter,
  readActivityAsync,
  type ActivityEntry,
  type ActivityMetadata,
} from "./view/activity-log";
import {
  PARENT_KEYS,
  PRIMER_KEYS,
  OP_INPUT_KEYS,
  OP_OUTPUT_KEYS,
  SOURCE_KEYS,
  KIND_KEYS,
  OPERATION_KEYS,
  BUILT_AGAINST_KEYS,
} from "./molbio-relation-keys";
import type { VaultFactsPerFileCache } from "./vault-facts-per-file-cache";
import { isRepairStubFrontmatter } from "./notebook-repair-policy";
import { parseSourceFrontmatter } from "./util/source-frontmatter";
import {
  exportRootsFromPaths,
  isDefaultScopePath,
  isLegacyProvenanceSidecarPath,
  vaultExportRoots,
} from "./vault-scope";
import { getVaultNoteIndex } from "./vault-note-index";
import { buildVaultPathResolver, type VaultPathResolver } from "./vault-path-resolver";

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

/** Provenance event surface — keep in sync with `notebook-provenance-timeline.ts`. */
export interface ProvenanceEvent {
  id: string;
  /** True when `id` came from an explicit Activity Episode id. */
  explicitId?: boolean;
  timestamp: number;
  kind: string;
  actor: string;
  notePath: string;
  checksum: string | undefined;
  parentChecksum: string | undefined;
  summary: string;
  artifacts: readonly string[] | undefined;
  /** Episode `valid_from`, projected to epoch milliseconds. */
  validFrom?: number;
  /** Episode id that supersedes this event. */
  invalidatedBy?: string;
  /** Tool/operation slug that emitted this event. */
  source?: string;
}

export interface ConnectionsVaultFacts {
  /** All in-scope source snapshots from this committed graph generation. */
  sourceNotes?: readonly LineageCanvasNote[];
  notebookGraph: NotebookGraph | null;
  lineageNotes: readonly LineageCanvasNote[];
  constructDepNotes: readonly ConstructDepNote[];
  provenanceEvents: readonly ProvenanceEvent[];
  /** Shared path + stable-ID resolver from the vault note index. */
  pathResolver?: VaultPathResolver;
  /**
   * per-collector error messages (empty when all four
   * collectors succeeded). The individual `Promise.all` branches each
   * have a `.catch(...)` that returns an empty list rather than
   * rejecting, so `collectVaultFacts` always resolves "green" even on
   * partial failure. Without this field, `MolBioGraphIndex.metrics
   * .lastBuildError` would remain `null` and hide collector failures
   * when diagnosing index issues. Each entry is prefixed by collector name
   * (`notebookGraph:`, `lineageNotes:`, `constructDepNotes:`,
   * `provenanceEvents:`).
   */
  partialErrors?: readonly string[];
}

interface SourceSnapshot {
  content: string;
  frontmatter: Record<string, unknown> | null;
}

interface GraphVaultScope {
  files: TFile[];
  exportRoots: ReadonlySet<string>;
  includeExports: boolean;
}

/** Use the plugin's shared scope and file snapshot in the recovery collectors. */
async function graphVaultScope(app: App, includeLegacySidecars = false): Promise<GraphVaultScope> {
  const noteIndex = getVaultNoteIndex(app);
  const includeExports = noteIndex?.includeExports ?? false;
  if (noteIndex) {
    await noteIndex.ensureReady();
    const files = noteIndex.query({ includeExports, includeLegacyProvenanceSidecars: includeLegacySidecars })
      .filter((entry) => entry.file.extension.toLowerCase() === "md")
      .map((entry) => entry.file);
    return { files, exportRoots: noteIndex.getExportRoots(), includeExports };
  }
  const files = app.vault.getFiles();
  const exportRoots = exportRootsFromPaths(files.map((file) => file.path));
  return {
    files: files.filter((file) => file.extension.toLowerCase() === "md"
      && (includeLegacySidecars && isLegacyProvenanceSidecarPath(file.path)
        || isDefaultScopePath(file.path, { exportRoots, includeExports }))) as TFile[],
    exportRoots,
    includeExports,
  };
}

/** Read body and managed frontmatter from one matching source snapshot. */
async function readSourceSnapshot(app: App, file: TFile): Promise<SourceSnapshot | null> {
  const vault = app.vault as typeof app.vault & {
    read?: (target: TFile) => Promise<string>;
  };
  let content: string | undefined;
  try {
    content = typeof vault.read === "function"
      ? await vault.read.call(vault, file)
      : await app.vault.cachedRead(file);
  } catch {
    if (typeof vault.read === "function") {
      try {
        content = await app.vault.cachedRead(file);
      } catch {
        content = undefined;
      }
    }
  }
  if (content == null) return null;
  const frontmatter = parseSourceFrontmatter(content).frontmatter;
  return { content, frontmatter: frontmatter ? readCloningNoteMetadata(content, frontmatter) : null };
}

/**
 * Shared helper so BOTH the connections-center modal AND the vault-backed
 * MCP tools assemble the unified view via one code path; a sub-graph added
 * to one side then shows up on the other.
 *
 * Wires constructDeps via `buildConstructDepGraph` so the Construction
 * lens populates.
 *
 * The optional `similarity` parameter: the
 * connections-center modal threads in `similarityIndex.getOrInit(app)`
 * here so the Similarity lens populates from STRUCTURAL similarity
 * (shared parents / inventory / linked plasmids / kind) even when the
 * optional Smart Connections plugin isn't installed. The shape is a
 * `SimilarityGraph` slice rooted at `targetPath` — see
 * `buildSimilaritySliceFromMatrix` below for the matrix → slice
 * conversion. When omitted, the lens stays empty unless the user has
 * triggered the legacy on-demand builder.
 */
export function buildConnectionsViewFromVaultFacts(
  facts: ConnectionsVaultFacts,
  targetPath: string,
  maxDepth?: number,
  similarity?: SimilarityGraph,
): NotebookConnectionsView {
  return buildNotebookConnections({
    targetPath,
    notebookGraph: facts.notebookGraph ?? undefined,
    lineageNotes: facts.lineageNotes,
    pathResolver: facts.pathResolver,
    constructDeps: targetPath && facts.constructDepNotes.length
      ? buildConstructDepGraph({
          targetPath,
          notes: facts.constructDepNotes,
          maxDepth: 10,
          pathResolver: facts.pathResolver,
        })
      : undefined,
    similarity,
    provenance: facts.provenanceEvents.length
      ? buildProvenanceTimeline({
          events: facts.provenanceEvents,
          targetPath,
        })
      : undefined,
    maxDepth,
  });
}

/**
 * Convert a `SimilarityMatrix` row (the top-K neighbors of a
 * given source path) into a `SimilarityGraph` slice that
 * `buildNotebookConnections` can ingest.
 *
 * The resulting graph is local — only the target node + its top-K
 * neighbors. We do NOT include neighbor-of-neighbor edges; the modal's
 * BFS depth filter would prune them at depth > 1 anyway, and including
 * them blows up the slice size for no visible benefit.
 *
 * Returns null when:
 *   - the target path has no neighbors (lens stays empty),
 *   - the matrix is empty (vault too small or no tagged notes).
 *
 * Note: SimilarityGraph nodes are keyed by `name` not `path`. The
 * downstream ingest (`ingestSimilarityGraph`) reconstructs the path as
 * `${name}.md`, so we strip `.md` here. Any directory prefix is
 * preserved as part of the name — Obsidian wikilinks survive this
 * round-trip because the renderer treats nodes as paths.
 */
export function buildSimilaritySliceFromMatrix(
  neighbors: ReadonlyArray<{
    path: string;
    score: number;
    sharedKeys: readonly string[];
    /** propagated to SimilarityGraphNode.source. */
    source?: "structural" | "semantic";
  }>,
  targetPath: string,
): SimilarityGraph | null {
  if (!targetPath || neighbors.length === 0) return null;
  const targetName = stripMdSuffix(targetPath);
  const targetId = targetName;
  // Propagate the first neighbor's source to the target node so the
  // lens chip tooltip has one consistent source label per slice.
  const sliceSource: "structural" | "semantic" =
    neighbors[0]?.source === "semantic" ? "semantic" : "structural";
  const nodes: SimilarityGraph["nodes"] = [
    { id: targetId, name: targetName, length: 0, source: sliceSource },
  ];
  const edges: SimilarityGraph["edges"] = [];
  const seenNames = new Set<string>([targetName]);
  for (const neighbor of neighbors) {
    const neighborName = stripMdSuffix(neighbor.path);
    if (!neighborName || neighborName === targetName) continue;
    if (!seenNames.has(neighborName)) {
      nodes.push({
        id: neighborName,
        name: neighborName,
        length: 0,
        source: neighbor.source ?? sliceSource,
      });
      seenNames.add(neighborName);
    }
    edges.push({
      fromId: targetId,
      toId: neighborName,
      similarity: neighbor.score,
    });
  }
  if (edges.length === 0) return null;
  return { nodes, edges, warnings: [] };
}

function stripMdSuffix(path: string): string {
  if (!path) return "";
  return path.replace(/\.md$/i, "");
}

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

const DERIVED_FROM_RE = /Derived from \[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g;

// ────────────────────────────────────────────────────────────────────────────
// Public entry point
// ────────────────────────────────────────────────────────────────────────────

/**
 * Run all four sub-graph collectors concurrently. Each is independently
 * resilient to partial failure (returns an empty list on any error). The
 * resulting `ConnectionsVaultFacts` can be fed straight into
 * `buildNotebookConnections` via `ConnectionsCenterModalInput.vaultFacts`.
 *
 * The optional `cache` parameter routes per-file frontmatter +
 * body lookups through `VaultFactsPerFileCache` so a single-file edit
 * doesn't re-read every file in the vault. When `cache` is omitted
 * (tests, one-shot agent invocations), each collector reads every file fresh.
 */
export async function collectVaultFacts(
  app: App,
  cache?: VaultFactsPerFileCache,
): Promise<ConnectionsVaultFacts> {
  // Keep this one-shot API on the same per-file projection path as the
  // cached graph index. Dynamic import avoids a top-level cycle: the delta
  // helper imports `isNotebookCandidate` from this module.
  try {
    const { assembleFactsFromSnapshot, buildFactsSnapshot } = await import("./molbio-graph-delta");
    return assembleFactsFromSnapshot(await buildFactsSnapshot(app, cache));
  } catch (error) {
    console.warn("[molbio] connections vault facts: single-pass collection failed; using isolated collectors:", error);
    return collectVaultFactsIsolated(app, cache);
  }
}

/** Per-collector recovery for exceptional hosts: one collector failing does not lose the rest. */
async function collectVaultFactsIsolated(
  app: App,
  cache?: VaultFactsPerFileCache,
): Promise<ConnectionsVaultFacts> {
  const partialErrors: string[] = [];
  const fmt = (err: unknown): string => err instanceof Error
    ? (err.message || err.name || "unknown")
    : String(err);
  const [notebookGraph, lineageNotes, constructDepNotes, provenanceResult] = await Promise.all([
    collectNotebookGraph(app, cache).catch((err) => {
      partialErrors.push(`notebookGraph: ${fmt(err)}`);
      console.warn("[molbio] connections vault facts: notebook graph failed:", err);
      return null;
    }),
    collectLineageNotes(app, cache).catch((err) => {
      partialErrors.push(`lineageNotes: ${fmt(err)}`);
      console.warn("[molbio] connections vault facts: lineage failed:", err);
      return [] as readonly LineageCanvasNote[];
    }),
    collectConstructDepNotes(app, cache).catch((err) => {
      partialErrors.push(`constructDepNotes: ${fmt(err)}`);
      console.warn("[molbio] connections vault facts: construct deps failed:", err);
      return [] as readonly ConstructDepNote[];
    }),
    collectProvenanceEvents(app, cache).catch((err) => {
      partialErrors.push(`provenanceEvents: ${fmt(err)}`);
      console.warn("[molbio] connections vault facts: provenance failed:", err);
      return {
        events: [] as readonly ProvenanceEvent[],
        warnings: [] as readonly string[],
      } satisfies ProvenanceCollectionResult;
    }),
  ]);
  for (const warning of provenanceResult.warnings) {
    partialErrors.push(`provenanceEvents: ${warning}`);
  }
  const noteIndex = getVaultNoteIndex(app);
  return {
    notebookGraph,
    lineageNotes,
    constructDepNotes,
    pathResolver: noteIndex?.buildPathResolver(
      noteIndex.allEntries().filter((entry) => entry.file.extension.toLowerCase() === "md").map((entry) => entry.path),
    ),
    provenanceEvents: provenanceResult.events,
    ...(partialErrors.length > 0 ? { partialErrors } : {}),
  };
}

/** Empty-vault placeholder. Same shape, all collectors return their zero values. */
export function emptyVaultFacts(): ConnectionsVaultFacts {
  return {
    notebookGraph: null,
    lineageNotes: [],
    constructDepNotes: [],
    provenanceEvents: [],
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Notebook graph collector
// ────────────────────────────────────────────────────────────────────────────

async function collectNotebookGraph(
  app: App,
  cache?: VaultFactsPerFileCache,
): Promise<NotebookGraph | null> {
  const scope = await graphVaultScope(app);
  const { files, exportRoots, includeExports } = scope;
  const candidatePaths: string[] = [];
  const contentByPath = new Map<string, string>();
  const frontmatterByPath = new Map<string, Record<string, unknown> | null>();
  for (const file of files) {
    if (file.extension.toLowerCase() !== "md") continue;
    if (!isDefaultScopePath(file.path, { exportRoots, includeExports })) continue;
    // Reuse the same captured body for linked-reference freshness.
    let fm: Record<string, unknown> | null;
    if (cache) {
      const entry = await cache.getOrExtract(app, file, { includeContent: true });
      fm = entry.frontmatter;
      if (entry.content !== undefined) contentByPath.set(file.path, entry.content);
      frontmatterByPath?.set(file.path, fm);
    } else {
      const source = await readSourceSnapshot(app, file);
      if (source) contentByPath.set(file.path, source.content);
      fm = source
        ? source.frontmatter
        : ((app.metadataCache.getFileCache(file)?.frontmatter ?? null) as Record<string, unknown> | null);
    }
    frontmatterByPath.set(file.path, fm);
    if (!isNotebookCandidate(fm)) continue;
    candidatePaths.push(file.path);
  }
  if (!candidatePaths.length) return null;
  const facts = (await collectFreshNotebookFacts(app, {
    paths: candidatePaths,
    frontmatterByPath,
  }, cache, contentByPath)).facts;
  if (!facts.length) return null;
  return buildNotebookGraph(facts);
}

export function isNotebookCandidate(fm: Record<string, unknown> | null): boolean {
  if (!fm) return false;
  // Repair-created records are intentionally incomplete.  Keep them out of
  // active graph facts until a user completes the note and removes the
  // explicit quarantine marker; status=needs-review alone is not enough to
  // suppress otherwise valid records.
  if (isRepairStubFrontmatter(fm)) return false;
  if (fm["molbio-id"] || fm.molbio_id) return true;
  if (fm["molbio-research-kind"]) return true;
  if (fm["molbio-node-state"] || fm["molbio-status"]) return true;
  if (fm["molbio-source-note"] || fm["molbio-protein-note"]) return true;
  if (fm["molbio-parent-notes"]) return true;
  if (fm.source_note || fm.source_path) return true;
  if (fm["molbio-operation"]) return true;
  for (const key of Object.keys(fm)) {
    if (key.startsWith("molbio-")) return true;
  }
  return false;
}

// ────────────────────────────────────────────────────────────────────────────
// Reverse-link discovery for MSA verification half-writes.
//
// The Mark Verified flow writes BOTH halves of the MSA ↔ plasmid link:
//   • forward: MSA note's `built_against: <plasmid>` key
//   • reverse: plasmid note's `verifications: [<msa>, ...]` list
//
// These are non-atomic across files (cross-file rollback isn't safe in
// Obsidian's vault layer). If the forward write succeeds and the reverse
// write fails (e.g. plasmid edited externally, write conflict, network
// glitch on sync), the MSA carries `built_against:` pointing at the
// plasmid but the plasmid's `verifications:` doesn't list the MSA. The
// notebook-home counter and plasmid-view "Verified by N MSAs" badge both
// read the plasmid side only — so this half-write is invisible without a
// reverse scan.
//
// This helper exposes that reverse scan: given a plasmid path, return the
// paths of all MSA notes whose `built_against` points at it. The
// asymmetry detector compares this against the plasmid's own
// `verifications:` list — any MSA in the scan that's NOT in the list is
// a dangling pointer the user can repair from the plasmid view.
// ────────────────────────────────────────────────────────────────────────────

/**
 * scan every markdown note in the vault and return the paths
 * of those whose frontmatter `built_against` (or any alias from
 * BUILT_AGAINST_KEYS) equals `plasmidPath`.
 *
 * Cost
 * ----
 * O(N) over markdown files where N is the total number of vault notes.
 * Each lookup is a synchronous metadataCache hit — no disk I/O. On a
 * 1,000-note vault this runs in <5ms. Callers should cache the result
 * if calling repeatedly inside a render loop.
 *
 * Implementation note
 * -------------------
 * We DON'T use `metadataCache.resolvedLinks` because that's wikilink-
 * indexed (markdown body links). `built_against` is a frontmatter scalar,
 * not a wikilink — `resolvedLinks` wouldn't see it. Iterating files +
 * reading their cached frontmatter is the correct primitive.
 */
export function findReverseVerificationLinks(
  app: App,
  plasmidPath: string,
): string[] {
  const trimmed = plasmidPath.trim();
  if (!trimmed) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  // Enumerate markdown files directly to avoid iterating binary attachments;
  // optional-chained for minimal vault test stubs.
  const noteIndex = getVaultNoteIndex(app);
  const candidates = noteIndex?.readyState
    ? noteIndex.query({ includeExports: noteIndex.includeExports }).map((entry) => entry.file)
    : app.vault.getMarkdownFiles?.() ?? app.vault.getFiles();
  const exportRoots = noteIndex?.readyState
    ? noteIndex.getExportRoots()
    : vaultExportRoots(app, candidates);
  for (const file of candidates) {
    if (file.extension.toLowerCase() !== "md") continue;
    if (!isDefaultScopePath(file.path, { exportRoots, includeExports: noteIndex?.includeExports ?? false })) continue;
    const fm = app.metadataCache.getFileCache(file)?.frontmatter as
      | Record<string, unknown>
      | undefined;
    if (!fm) continue;
    for (const key of BUILT_AGAINST_KEYS) {
      const value = fm[key];
      if (typeof value === "string" && value.trim() === trimmed) {
        if (!seen.has(file.path)) {
          seen.add(file.path);
          out.push(file.path);
        }
        break;
      }
    }
  }
  return out;
}

/**
 * Returns the asymmetric set — MSA notes that point at
 * `plasmidPath` via `built_against` but are NOT listed in the plasmid's
 * own `verifications:` list. These are the dangling half-writes the UI
 * surfaces a "Repair" button for.
 *
 * @param app          Obsidian app for the metadata cache scan.
 * @param plasmidPath  Path of the plasmid being audited.
 * @param verifiedMsaPaths  The plasmid's CURRENT `verifications:` list
 *                          (caller fetches via `readVerificationsList`).
 *
 * Returns the path set as `string[]` (not `Set` — keeps it ergonomic for
 * the rendering layer which needs to iterate + count).
 * `referenceFingerprints` is as in isVerifiedMsaReview.
 */
export function findDanglingReverseLinks(
  app: App,
  plasmidPath: string,
  verifiedMsaPaths: readonly string[],
  referenceFingerprints?: () => ReadonlySet<string>,
  evidenceHashes?: SangerReviewEvidenceHashes,
  precomputedReverseLinks?: readonly string[],
): string[] {
  const reverse = precomputedReverseLinks ?? findReverseVerificationLinks(app, plasmidPath);
  const verifiedSet = new Set(verifiedMsaPaths);
  return reverse.filter((p) => !verifiedSet.has(p) && isVerifiedMsaReview(app, p, plasmidPath, undefined, referenceFingerprints, evidenceHashes));
}

// ────────────────────────────────────────────────────────────────────────────
// Lineage collector — two-pass
// ────────────────────────────────────────────────────────────────────────────

async function collectLineageNotes(
  app: App,
  cache?: VaultFactsPerFileCache,
): Promise<readonly LineageCanvasNote[]> {
  // The first pass reads every md file and tracks both (a) notes that
  // contribute parents (kept for the lineage subgraph), and (b) every parent
  // path those notes reference. The second pass re-includes root notes
  // selected by the shared path resolver, including every candidate for an
  // ambiguous bare name. These are the "root" plasmids that have children
  // but no parents themselves; without them the lineage subgraph could only
  // render edges between non-roots.
  const scope = await graphVaultScope(app);
  const { files, exportRoots, includeExports } = scope;
  const pathIndex = getVaultNoteIndex(app);
  if (pathIndex) await pathIndex.ensureReady();
  const lineagePaths = files
    .filter((file) => file.extension.toLowerCase() === "md" && isDefaultScopePath(file.path, { exportRoots, includeExports }))
    .map((file) => file.path);
  const pathResolver = pathIndex
    ? pathIndex.buildPathResolver(lineagePaths)
    : buildVaultPathResolver(lineagePaths);
  const candidates = new Map<
    string,
    { note: LineageCanvasNote; parents: readonly string[] }
  >();
  const referencedParentPaths = new Set<string>();

  for (const file of files) {
    if (file.extension.toLowerCase() !== "md") continue;
    if (!isDefaultScopePath(file.path, { exportRoots, includeExports })) continue;
    // lineage parents come from both frontmatter keys AND prose
    // links, so we need the body.
    // when a cache is wired, prefer the lineage-parents fast-path
    // (`getOrExtractLineageParents`) — it skips the body read when the
    // frontmatter alone resolves at least one parent. The two extractors
    // are passed in by reference so the cache module stays free of
    // plasmid/* imports.
    let fm: Record<string, unknown> | null;
    let content: string | undefined;
    let parents: readonly string[];
    if (cache) {
      // Fast-path: ask the cache for lineageParents. The frontmatter
      // extractor may resolve everything (zero body I/O); the body
      // extractor fires only as a fallback.
      parents = await cache.getOrExtractLineageParents(
        app,
        file,
        (frontmatter) => extractLineageParentsFromFrontmatter([], frontmatter),
        (frontmatter, body) =>
          extractLineageParentsFromBody([], frontmatter, body),
      );
      // Pull whatever the cache loaded in the process so the LineageCanvasNote
      // we keep matches the legacy shape (`frontmatter`, `content`). When the
      // fast-path resolved everything from frontmatter, `content` stays
      // undefined — which is fine, the note's `parents` is what
      // `buildLineageGraph` reads downstream.
      const entry = await cache.getOrExtract(app, file, { includeContent: false });
      fm = entry.frontmatter;
      content = entry.content;
      if (isRepairStubFrontmatter(fm)) continue;
    } else {
      const source = await readSourceSnapshot(app, file);
      fm = source
        ? source.frontmatter
        : ((app.metadataCache.getFileCache(file)?.frontmatter ?? null) as Record<string, unknown> | null);
      if (isRepairStubFrontmatter(fm)) continue;
      // Frontmatter fast-path even without a cache — skip the body read
      // when the frontmatter alone resolves at least one parent.
      const fromFm = extractLineageParentsFromFrontmatter([], fm);
      if (fromFm.length > 0) {
        parents = fromFm;
        content = undefined;
      } else {
        content = source?.content;
        if (content === undefined) {
          try {
            content = await app.vault.cachedRead(file);
          } catch {
            content = undefined;
          }
        }
        parents = extractLineageParentsFromBody([], fm, content ?? "");
      }
    }
    const note: LineageCanvasNote = {
      path: file.path,
      name: file.basename,
      frontmatter: fm ?? undefined,
      content,
      // forward the cached parents so downstream
      // `buildLineageGraph` reads them without re-parsing the note (and
      // without triggering a body re-read inside `extractLineageParents`).
      parents,
    };
    candidates.set(file.path, { note, parents });
    for (const parent of parents) {
      for (const candidatePath of pathResolver.candidates(parent)) referencedParentPaths.add(candidatePath);
    }
  }

  const out: LineageCanvasNote[] = [];
  for (const { note, parents } of candidates.values()) {
    if (parents.length > 0) {
      out.push(note);
      continue;
    }
    if (referencedParentPaths.has(note.path)) {
      out.push(note);
    }
  }
  return out;
}

// ────────────────────────────────────────────────────────────────────────────
// Construct dependency collector
// ────────────────────────────────────────────────────────────────────────────

async function collectConstructDepNotes(
  app: App,
  cache?: VaultFactsPerFileCache,
): Promise<readonly ConstructDepNote[]> {
  const scope = await graphVaultScope(app);
  const { files, exportRoots, includeExports } = scope;
  const notes: ConstructDepNote[] = [];

  for (const file of files) {
    if (file.extension.toLowerCase() !== "md") continue;
    if (!isDefaultScopePath(file.path, { exportRoots, includeExports })) continue;
    // construct-deps reads frontmatter AND body (the `Derived
    // from [[…]]` prose enrichment regex below). Cache both.
    let fm: Record<string, unknown> | null;
    let cachedBody: string | undefined;
    if (cache) {
      const entry = await cache.getOrExtract(app, file, { includeContent: true });
      fm = entry.frontmatter;
      cachedBody = entry.content;
    } else {
      const source = await readSourceSnapshot(app, file);
      fm = source
        ? source.frontmatter
        : ((app.metadataCache.getFileCache(file)?.frontmatter ?? null) as Record<string, unknown> | null);
      cachedBody = source?.content;
    }

    // Repair-created notes are incomplete by contract. Do not let a stub
    // carrying a legacy construct/dependency key become an active edge.
    if (isRepairStubFrontmatter(fm)) continue;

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
    let kind: ConstructDepKind | string | undefined;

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

    // when the cache is in play, `cachedBody` was already
    // populated above by `getOrExtract({ includeContent: true })`. Skip
    // the second `cachedRead` round-trip.
    let body: string | undefined = cachedBody;
    if (body === undefined && cache === undefined) {
      try {
        body = await app.vault.cachedRead(file);
      } catch {
        body = undefined;
      }
    }
    if (body !== undefined) {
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
    if (!hasAnySignal) continue;

    notes.push({
      path: file.path,
      title: file.basename,
      kind: sequenceNoteDepKind(kind, parents.length > 0, fm?.["molbio-topology"] ?? fm?.topology),
      parents: parents.length > 0 ? parents : undefined,
      primersUsed: primersUsed.length > 0 ? primersUsed : undefined,
      operationKind,
      operationInputs: operationInputs.length > 0 ? operationInputs : undefined,
      operationOutput,
      sources: sources.length > 0 ? sources : undefined,
      molbioIds: molbioIds.length > 0 ? molbioIds : undefined,
      inventoryIds: inventoryIds.length > 0 ? inventoryIds : undefined,
    });
  }

  for (const note of notes) {
    if (note.kind) continue;
    const folder = note.path.split("/")[0]?.toLowerCase() ?? "";
    if (folder.startsWith("primer")) (note as ConstructDepNote).kind = "primer";
    else if (folder.startsWith("source") || folder.startsWith("addgene")) (note as ConstructDepNote).kind = "source";
    else if (folder.startsWith("part")) (note as ConstructDepNote).kind = "part";
    else if (folder.startsWith("construct")) (note as ConstructDepNote).kind = "construct";
    else (note as ConstructDepNote).kind = "plasmid";
  }
  return notes;
}

// ────────────────────────────────────────────────────────────────────────────
// Provenance collector
// ────────────────────────────────────────────────────────────────────────────

interface ProvenanceCollectionResult {
  events: readonly ProvenanceEvent[];
  warnings: readonly string[];
}

async function collectProvenanceEvents(
  app: App,
  cache?: VaultFactsPerFileCache,
): Promise<ProvenanceCollectionResult> {
  const out: ProvenanceEvent[] = [];
  const seenIds = new Map<string, { notePath: string; explicit: boolean }>();
  const warnings: string[] = [];
  const scope = await graphVaultScope(app, true);
  const { files, exportRoots, includeExports } = scope;
  // When the per-file cache is in play, pre-extract the sidecar frontmatter
  // snapshots into a path-keyed map. The sidecar branch below reads its FM
  // straight from the map; the non-sidecar branch passes both the source FM
  // (from the cache) and the resolved sidecar FM (from the map) to
  // `readActivity`, so its `metadataCache.getFileCache` calls are skipped. At
  // 5k notes this turns provenance from "2x getFileCache per file" into
  // "1 source cache lookup + 1 map lookup per file".
  const sidecarFmByPath = new Map<string, Record<string, unknown> | null>();
  for (const f of files) {
    if (!isLegacyProvenanceSidecarPath(f.path)) continue;
    if (cache) {
      const entry = await cache.getOrExtract(app, f, { includeContent: false });
      sidecarFmByPath.set(f.path, entry.frontmatter);
    } else {
      const source = await readSourceSnapshot(app, f);
      sidecarFmByPath.set(
        f.path,
        source
          ? source.frontmatter
          : ((app.metadataCache.getFileCache(f)?.frontmatter ?? null) as Record<string, unknown> | null),
      );
    }
  }
  for (const file of files) {
    if (isLegacyProvenanceSidecarPath(file.path)) {
      // sidecar frontmatter projection cached by path. The
      // sidecar lives at a stable PROVENANCE_FOLDER path; the index
      // invalidates on any sidecar modify/create/delete event.
      let sidecarFm: Record<string, unknown> | null;
      if (cache) {
        sidecarFm = sidecarFmByPath.get(file.path) ?? null;
      } else {
        sidecarFm = sidecarFmByPath.get(file.path) ?? null;
      }
      const sourcePath = sourceNoteFromSidecarFm(sidecarFm, app, file.path);
      if (!sourcePath || !isDefaultScopePath(sourcePath, { exportRoots, includeExports })) continue;
      const sourceFile = app.vault.getAbstractFileByPath(sourcePath);
      // Use the same shape guard as the incremental collector. Test vaults
      // and lightweight adapters intentionally provide TFile-shaped records
      // without inheriting Obsidian's runtime class; treating those as a
      // missing source silently drops the merged source/sidecar activity on
      // the full-rebuild path and breaks agreement between delta and full provenance.
      if (isFileLike(sourceFile)) {
        // pass the per-file cache snapshots through. The
        // sidecar FM is already known; the source FM comes from the
        // cache via getOrExtract.
        if (cache) {
          const sourceEntry = await cache.getOrExtract(app, sourceFile, { includeContent: false });
          const entries = await readActivityAsync(app, sourceFile, {
            sourceFrontmatter: sourceEntry.frontmatter,
            sidecarFrontmatter: sidecarFm,
          });
          appendEventsForPath(out, seenIds, warnings, sourceFile.path, sourceFile.path, entries);
        } else {
          const source = await readSourceSnapshot(app, sourceFile);
          const sourceFrontmatter = source
            ? source.frontmatter
            : ((app.metadataCache.getFileCache(sourceFile)?.frontmatter ?? null) as Record<string, unknown> | null);
          const sidecarPath = provenancePathFromFrontmatter(sourceFrontmatter);
          const sidecarFrontmatter = sidecarPath
            ? (sidecarFmByPath.has(sidecarPath) ? sidecarFmByPath.get(sidecarPath) ?? null : null)
            : undefined;
          appendEventsForPath(
            out,
            seenIds,
            warnings,
            sourceFile.path,
            sourceFile.path,
            await readActivityAsync(app, sourceFile, {
              sourceFrontmatter,
              ...(sidecarFrontmatter !== undefined ? { sidecarFrontmatter } : {}),
            }),
          );
        }
      } else {
        const fm = sidecarFm as Record<string, unknown> | null;
        const entries = await readActivityAsync(app, file as TFile, { sourceFrontmatter: fm });
        appendEventsForPath(out, seenIds, warnings, sourcePath, file.path, entries);
      }
      continue;
    }
    // thread the source-FM snapshot through
    // `readActivity` so its first `metadataCache.getFileCache` call is
    // avoided. Explicit managed sidecar pointers also receive the
    // source-backed sidecar snapshot from `sidecarFmByPath`; only legacy
    // generated-path resolution remains metadata-cache based here.
    if (cache) {
      const sourceEntry = await cache.getOrExtract(app, file, { includeContent: false });
      // When the source carries an explicit managed sidecar pointer, thread
      // the same source-backed sidecar snapshot into readActivity. Without
      // this, the source branch can retain an old event while the sidecar
      // branch below has already read the new source bytes.
      const sidecarPath = provenancePathFromFrontmatter(sourceEntry.frontmatter);
      const sidecarFrontmatter = sidecarPath
        ? (sidecarFmByPath.has(sidecarPath) ? sidecarFmByPath.get(sidecarPath) ?? null : null)
        : undefined;
      appendEventsForPath(
        out,
        seenIds,
        warnings,
        file.path,
        file.path,
        await readActivityAsync(app, file, {
          sourceFrontmatter: sourceEntry.frontmatter,
          ...(sidecarFrontmatter !== undefined ? { sidecarFrontmatter } : {}),
        }),
      );
    } else {
      const source = await readSourceSnapshot(app, file);
      const sourceFrontmatter = source
        ? source.frontmatter
        : ((app.metadataCache.getFileCache(file)?.frontmatter ?? null) as Record<string, unknown> | null);
      const sidecarPath = provenancePathFromFrontmatter(sourceFrontmatter);
      const sidecarFrontmatter = sidecarPath
        ? (sidecarFmByPath.has(sidecarPath) ? sidecarFmByPath.get(sidecarPath) ?? null : null)
        : undefined;
      appendEventsForPath(
        out,
        seenIds,
        warnings,
        file.path,
        file.path,
        await readActivityAsync(app, file, {
          sourceFrontmatter,
          ...(sidecarFrontmatter !== undefined ? { sidecarFrontmatter } : {}),
        }),
      );
    }
  }
  return { events: out, warnings: dedupeStrings(warnings) };
}

function isFileLike(value: unknown): value is TFile {
  if (!value || typeof value !== "object") return false;
  const file = value as { path?: unknown; basename?: unknown; extension?: unknown };
  return typeof file.path === "string"
    && typeof file.basename === "string"
    && typeof file.extension === "string";
}

/**
 * Resolve the source note path from a pre-fetched sidecar frontmatter
 * record so cache-aware callers can reuse cached frontmatter.
 */
function sourceNoteFromSidecarFm(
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
  seenIds: Map<string, { notePath: string; explicit: boolean }>,
  warnings: string[],
  notePath: string,
  fallbackContext: string,
  entries: readonly ActivityEntry[],
): void {
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const ts = parseTimestamp(entry.time);
    if (ts == null) continue;
    // prefer the Episode id stamped by `logEpisode` when
    // present so the collector path emits the same id as the
    // on-demand `provenance-timeline-modal-bootstrap` walker and the
    // delta path. Older entries without an explicit Episode id fall
    // through to the deterministic `stableEventId` synthetic hash.
    const explicitId = typeof entry.id === "string" && entry.id.length > 0;
    const id = explicitId
      ? entry.id as string
      : stableEventId(notePath, entry, i, fallbackContext);
    const prior = seenIds.get(id);
    if (prior) {
      if (explicitId && prior.explicit && prior.notePath !== notePath) {
        warnings.push(
          `Duplicate explicit Episode id "${id}" across note paths "${prior.notePath}" and "${notePath}"; both events retained for review.`,
        );
        // Keep both records in the collector output. Downstream timeline
        // sanitization will still surface the duplicate id warning, while
        // the vault-facts layer does not silently lose the second note.
      } else {
        // A source note and its sidecar can expose the same entry. Those
        // same-path duplicates are expected and remain de-duplicated.
        continue;
      }
    } else {
      seenIds.set(id, { notePath, explicit: explicitId });
    }
    const summary = entry.detail || entry.action.replace(/-/g, " ");
    out.push({
      id,
      explicitId,
      timestamp: ts,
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

function dedupeStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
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

function normalizeKind(action: string): string {
  const slug = action.toLowerCase().trim();
  if (slug.startsWith("export-")) return "export";
  if (slug.startsWith("import-")) return "import";
  if (slug.startsWith("create-")) return "create";
  if (slug.startsWith("review-")) return "review";
  if (slug.includes("annotate")) return "annotate";
  if (slug.includes("digest")) return "digest";
  if (slug.includes("ligation")) return "ligation";
  if (slug.includes("pcr")) return "pcr";
  if (slug.includes("assembly") || slug.includes("gibson") || slug.includes("golden")) return "assembly";
  if (slug.includes("verify") || slug.includes("verification")) return "verify";
  if (slug.includes("primer")) return "primer";
  if (slug.includes("rename")) return "rename";
  if (slug.includes("delete")) return "delete";
  if (slug.includes("edit")) return "edit";
  return slug || "other";
}

// ────────────────────────────────────────────────────────────────────────────
// Frontmatter value parsers (shared with the construct-deps collector)
// ────────────────────────────────────────────────────────────────────────────

function readStringList(value: unknown): string[] {
  if (value == null) return [];
  if (typeof value === "string") return parseInlineList(value);
  if (Array.isArray(value)) return value.flatMap((entry) => readStringList(entry));
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const candidate =
      readFirstString(obj.path)
      ?? readFirstString(obj.name)
      ?? readFirstString(obj.note)
      ?? readFirstString(obj.target)
      ?? readFirstString(obj.url)
      ?? readFirstString(obj.value);
    return candidate ? [candidate] : [];
  }
  return [];
}

function parseInlineList(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  return trimmed
    .split(/[,;\n]+/)
    .map((part) => part.trim().replace(/^\[\[/, "").replace(/\]\]$/, "").split("|")[0].trim())
    .filter((part) => part.length > 0);
}

function readFirstString(value: unknown): string | undefined {
  if (typeof value === "string") {
    const cleaned = value.trim().replace(/^\[\[/, "").replace(/\]\]$/, "").split("|")[0].trim();
    return cleaned.length > 0 ? cleaned : undefined;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const candidate = readFirstString(entry);
      if (candidate) return candidate;
    }
    return undefined;
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return (
      readFirstString(obj.path)
      ?? readFirstString(obj.name)
      ?? readFirstString(obj.note)
      ?? readFirstString(obj.target)
      ?? readFirstString(obj.url)
      ?? readFirstString(obj.value)
    );
  }
  return undefined;
}
