/**
 * notebook-connections.ts — Pure unified connections engine.
 *
 * Takes pre-built outputs from the five typed-graph engines —
 * `notebook-graph`, `lineage-canvas`, `construct-deps`, `similarity-graph`,
 * and `notebook-provenance-timeline` — and merge them into a single
 * `NotebookConnectionsView` rooted at a target construct path. This is the
 * data layer that powers the "Connections Center" modal: deduplicated
 * nodes, faithfully-preserved sub-graph edges, BFS depth from the target,
 * and per-lens slices for filtered views.
 *
 * Pure module: NO Obsidian, NO DOM, NO fs, NO network, NO new dependencies.
 * The five underlying engine modules are imported only for their TYPES and
 * for the lineage parent extractor. Connections joins use vault paths.
 *
 * Design notes
 * ────────────
 * - Path is the unified id key. A node that appears in lineage AND deps is
 *   one node with `sources: ["lineage", "deps"]`.
 * - Each engine has its own role/kind taxonomy. We aggregate by priority
 *   (construct > plasmid > operation > primer > part > raw-sequence >
 *   source > note > experiment > report > trace > artifact > evidence >
 *   material > protein).
 * - Cross-engine edge labels are preserved verbatim. We do NOT translate
 *   "primer-of" into something else; the modal can render the label as-is.
 * - Edge dedup: NONE across sub-graphs. If the same `(from, relation, to)`
 *   triple appears in two sub-graphs (rare), it is kept TWICE — once in
 *   each sub-graph slice — and the combined `edges` array shows both. This
 *   keeps `byLens` slices faithful: switching to "Lineage" never silently
 *   drops an edge that was deduplicated against a different lens. Within a
 *   single sub-graph the upstream engine has already deduped.
 * - BFS depth is computed across the COMBINED, undirected edge set so a
 *   user sees how many hops separate any node from the target regardless
 *   of which lens contributed the edge.
 * - Determinism: every sort uses tuple keys (`[path]`, `[fromId, toId,
 *   source, relation]`) so the output is byte-stable across runs.
 */

import type {
  NotebookGraph,
  NotebookGraphNode,
  NotebookGraphRelation,
} from "./notebook-graph";
import type {
  LineageCanvasNote,
} from "./plasmid/lineage-canvas";
import {
  extractLineageParentReferences,
  extractLineageParentAssertions,
  normalizeLineageName,
} from "./plasmid/lineage-canvas";
import {
  buildVaultPathResolver,
  unresolvedVaultPath,
  type VaultPathResolver,
} from "./vault-path-resolver";
import type {
  ConstructDepGraph,
  ConstructDepNode,
  ConstructDepEdge,
} from "./construct-deps";
import type {
  SimilarityGraph,
  SimilarityGraphNode,
  SimilarityGraphEdge,
} from "./plasmid/similarity-graph";
import type {
  ProvenanceTimeline,
  ProvenanceTimelineNode,
} from "./notebook-provenance-timeline";

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export type ConnectionsLens =
  | "notebook"
  | "lineage"
  | "deps"
  | "similarity"
  | "provenance";

export interface NotebookConnectionsInput {
  /** Target construct path (vault-relative). The "center" of the neighborhood. */
  targetPath: string;
  /** Pre-built notebook-graph (relationships across all notes). */
  notebookGraph?: NotebookGraph;
  /** Pre-built lineage-canvas notes (plasmid genealogy). */
  lineageNotes?: readonly LineageCanvasNote[];
  /** Shared note-index path + ID lookup for lineage links. */
  pathResolver?: VaultPathResolver;
  /** Pre-built construct-deps graph (rooted at targetPath). */
  constructDeps?: ConstructDepGraph;
  /** Pre-built similarity graph (sequence-level). */
  similarity?: SimilarityGraph;
  /** Pre-built provenance timeline. */
  provenance?: ProvenanceTimeline;
  /** Optional max BFS depth for combined graph (default 3). */
  maxDepth?: number;
}

export interface ConnectionsNode {
  id: string;
  path: string;
  title: string;
  /** Which sub-graph(s) this node appeared in. */
  sources: ConnectionsLens[];
  /**
   * Aggregate role across sub-graphs. Most-specific wins per
   * `ROLE_PRIORITY` (construct > plasmid > operation > primer > …). Falls
   * back to "note" when no engine provided a usable role label.
   */
  role: string;
  /** True when this path is a retained reference to a note that was not found. */
  missing?: boolean;
  /** Distance from `targetPath` in BFS hops across the combined edge set. */
  depth: number;
}

export interface ConnectionsEdge {
  fromId: string;
  toId: string;
  /** Which sub-graph this edge came from. */
  source: ConnectionsLens;
  /** Sub-graph-specific relation type (e.g., "derived_from", "primer-of"). */
  relation: string;
  /** Optional weight (similarity score, branch length, etc.). */
  weight?: number;
  /**
   * Optional provenance pointer answering "why does this edge exist?".
   * Populated by ingest functions when the upstream engine carries enough
   * detail. Used by the Connections Center detail panel to show users the
   * exact source of every relationship.
   */
  evidence?: ConnectionsEdgeEvidence;
}

export interface ConnectionsEdgeEvidence {
  /** Vault path of the note that originated this edge (typically the "from" side). */
  sourceFile: string;
  /** Frontmatter key that produced the link, e.g. "molbio-parent-notes". */
  frontmatterKey?: string;
  /** 1-based line range in the source file's body that carries the link, when known. */
  lineRange?: readonly [number, number];
  /**
   * For sequence-related edges (similarity, restriction overlap), the
   * biological coordinate span on the source plasmid. Optional, sparse.
   */
  biologicalCoords?: { start: number; end: number };
  /** Optional ISO timestamp when the relation was created/observed (provenance lens). */
  timestamp?: string;
  /** Optional actor (e.g., "user", an op id). Useful for provenance lens edges. */
  actor?: string;
}

export interface ConnectionsLensSlice {
  nodes: ConnectionsNode[];
  edges: ConnectionsEdge[];
}

export interface NotebookConnectionsView {
  targetPath: string;
  /** Unified node + edge list (deduplicated across sub-graphs). */
  nodes: ConnectionsNode[];
  edges: ConnectionsEdge[];
  /** Per-sub-graph slices for "filtered view" UI. */
  byLens: {
    lineage: ConnectionsLensSlice;
    deps: ConnectionsLensSlice;
    notebook: ConnectionsLensSlice;
    similarity: ConnectionsLensSlice;
    provenance: ConnectionsLensSlice;
  };
  summary: {
    nodeCount: number;
    edgeCount: number;
    perLens: Record<ConnectionsLens, { nodes: number; edges: number }>;
    /** Sub-graphs that had data; "lineage" + "notebook" usually present. */
    populatedLenses: ConnectionsLens[];
  };
  warnings: string[];
}

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

const LENS_ORDER: readonly ConnectionsLens[] = [
  "notebook",
  "lineage",
  "deps",
  "similarity",
  "provenance",
];

const ROLE_PRIORITY: readonly string[] = [
  "construct",
  "plasmid",
  "operation",
  "primer",
  "part",
  "raw-sequence",
  "source",
  "note",
  "experiment",
  "report",
  "trace",
  "artifact",
  "evidence",
  "material",
  "protein",
];

const FALLBACK_ROLE = "note";

// ────────────────────────────────────────────────────────────────────────────
// Public builder
// ────────────────────────────────────────────────────────────────────────────

export function buildNotebookConnections(
  input: NotebookConnectionsInput,
): NotebookConnectionsView {
  const targetPath = normalizePath((input.targetPath ?? "").trim());
  const maxDepth = clampMaxDepth(input.maxDepth);
  const warnings: string[] = [];

  // Per-sub-graph collectors. Each entry is the slice the user sees when
  // they toggle to that lens — never depth-filtered, just whatever the
  // upstream engine produced, mapped onto unified ids.
  const slices: Record<ConnectionsLens, {
    nodes: Map<string, ConnectionsNode>;
    edges: ConnectionsEdge[];
  }> = {
    notebook: { nodes: new Map(), edges: [] },
    lineage: { nodes: new Map(), edges: [] },
    deps: { nodes: new Map(), edges: [] },
    similarity: { nodes: new Map(), edges: [] },
    provenance: { nodes: new Map(), edges: [] },
  };

  // Combined collectors. Nodes are deduplicated by path; edges keep their
  // `source` so the lens slices stay faithful (see header comment).
  const combinedNodes = new Map<string, ConnectionsNode>();
  const combinedEdges: ConnectionsEdge[] = [];

  // Always seed the target node. If no sub-graph mentions it the user
  // still sees the centre of the neighbourhood.
  if (targetPath) {
    upsertNode(combinedNodes, targetPath, "construct", "notebook", warnings, {
      registerSource: false,
    });
  }

  // ── Notebook graph ─────────────────────────────────────────────────────
  if (input.notebookGraph) {
    ingestNotebookGraph(
      input.notebookGraph,
      slices.notebook,
      combinedNodes,
      combinedEdges,
      warnings,
    );
  }

  // ── Lineage canvas ─────────────────────────────────────────────────────
  if (input.lineageNotes && input.lineageNotes.length > 0) {
    ingestLineageGraph(
      input.lineageNotes,
      slices.lineage,
      combinedNodes,
      combinedEdges,
      warnings,
      input.pathResolver,
    );
  }

  // ── Construct deps ─────────────────────────────────────────────────────
  if (input.constructDeps) {
    ingestConstructDeps(
      input.constructDeps,
      slices.deps,
      combinedNodes,
      combinedEdges,
      warnings,
    );
  }

  // ── Similarity graph ───────────────────────────────────────────────────
  if (input.similarity) {
    ingestSimilarityGraph(
      input.similarity,
      slices.similarity,
      combinedNodes,
      combinedEdges,
      warnings,
    );
  }

  // ── Provenance timeline ────────────────────────────────────────────────
  if (input.provenance) {
    ingestProvenanceTimeline(
      input.provenance,
      slices.provenance,
      combinedNodes,
      combinedEdges,
      warnings,
    );
  }

  // ── Compute BFS depth from target across the COMBINED edge set ─────────
  // One id → path lookup serves both edge passes (BFS adjacency and the
  // depth filter below). Scanning the node store for every edge endpoint
  // made a 10,000-note projection take seconds.
  const pathByNodeId = buildIdToPathLookup(combinedNodes);
  const depthByPath = computeBfsDepth(combinedNodes, combinedEdges, targetPath, pathByNodeId);
  for (const node of combinedNodes.values()) {
    const d = depthByPath.get(node.path);
    node.depth = d != null ? d : -1;
  }

  // Flag unreachable nodes (non-target, depth = -1) so the modal can hint.
  // Only nodes sourced from structural lenses (lineage/deps/notebook/provenance)
  // — the lenses that *promise* connectivity — warn when unreachable; a
  // lens-decorative node (similarity-only, inventory facet, etc.) would
  // otherwise drown the panel with false-positives. The count is capped at a
  // budget with a +N tail.
  const STRUCTURAL_WARNING_BUDGET = 8;
  let structuralWarned = 0;
  let structuralSuppressed = 0;
  for (const node of combinedNodes.values()) {
    if (node.path === targetPath) continue;
    if (node.depth !== -1) continue;
    const wasStructural = node.sources.some(
      (s) => s === "lineage" || s === "deps" || s === "notebook" || s === "provenance",
    );
    if (!wasStructural) continue;
    if (structuralWarned >= STRUCTURAL_WARNING_BUDGET) {
      structuralSuppressed += 1;
      continue;
    }
    warnings.push(
      `"${node.title}" is not reachable from the target via lineage/deps/notebook/provenance edges (path: ${node.path}).`,
    );
    structuralWarned += 1;
  }
  if (structuralSuppressed > 0) {
    warnings.push(
      `+${structuralSuppressed} more unreachable structural ${structuralSuppressed === 1 ? "node" : "nodes"} suppressed.`,
    );
  }

  // Sub-graph slice nodes carry depth 0 placeholder until we look it up;
  // we copy the canonical depth from the combined graph so a user toggling
  // a lens sees consistent depths even if the slice is unfiltered.
  for (const lens of LENS_ORDER) {
    const slice = slices[lens];
    for (const node of slice.nodes.values()) {
      const canonical = combinedNodes.get(node.path);
      node.depth = canonical?.depth ?? -1;
      node.sources = [...node.sources];
    }
  }

  // ── Apply maxDepth filter to the combined view ─────────────────────────
  const filteredNodePaths = new Set<string>();
  for (const node of combinedNodes.values()) {
    if (node.path === targetPath) {
      filteredNodePaths.add(node.path);
      continue;
    }
    if (node.depth >= 0 && node.depth <= maxDepth) {
      filteredNodePaths.add(node.path);
    }
    // Unreachable nodes (depth = -1) are kept so the modal can offer
    // "show disconnected" — they pass through the filter.
    if (node.depth === -1) filteredNodePaths.add(node.path);
  }

  const filteredNodes = sortNodes(
    [...combinedNodes.values()].filter((node) =>
      filteredNodePaths.has(node.path),
    ),
  );
  const filteredEdges = sortEdges(
    combinedEdges.filter(
      (edge) =>
        filteredNodePaths.has(pathByNodeId.get(edge.fromId) ?? "")
        && filteredNodePaths.has(pathByNodeId.get(edge.toId) ?? ""),
    ),
  );

  // ── Build view ─────────────────────────────────────────────────────────
  const populatedLenses = LENS_ORDER.filter(
    (lens) => slices[lens].nodes.size > 0 || slices[lens].edges.length > 0,
  );
  const perLens: Record<ConnectionsLens, { nodes: number; edges: number }> = {
    notebook: lensSize(slices.notebook),
    lineage: lensSize(slices.lineage),
    deps: lensSize(slices.deps),
    similarity: lensSize(slices.similarity),
    provenance: lensSize(slices.provenance),
  };

  const view: NotebookConnectionsView = {
    targetPath,
    nodes: filteredNodes,
    edges: filteredEdges,
    byLens: {
      notebook: materializeSlice(slices.notebook),
      lineage: materializeSlice(slices.lineage),
      deps: materializeSlice(slices.deps),
      similarity: materializeSlice(slices.similarity),
      provenance: materializeSlice(slices.provenance),
    },
    summary: {
      nodeCount: filteredNodes.length,
      edgeCount: filteredEdges.length,
      perLens,
      populatedLenses,
    },
    warnings: dedupeStrings(warnings).sort((a, b) => a.localeCompare(b)),
  };

  return view;
}

// ────────────────────────────────────────────────────────────────────────────
// Sub-graph ingestion
// ────────────────────────────────────────────────────────────────────────────

function ingestNotebookGraph(
  graph: NotebookGraph,
  slice: { nodes: Map<string, ConnectionsNode>; edges: ConnectionsEdge[] },
  combinedNodes: Map<string, ConnectionsNode>,
  combinedEdges: ConnectionsEdge[],
  warnings: string[],
): void {
  const titleByPath = new Map<string, string>();
  for (const node of graph.nodes) {
    const path = normalizePath(node.path);
    if (!path) continue;
      titleByPath.set(path, node.title);
      upsertNode(slice.nodes, path, node.role, "notebook", warnings, {
        title: node.title,
        missing: node.missing,
      });
      upsertNode(combinedNodes, path, node.role, "notebook", warnings, {
        title: node.title,
        missing: node.missing,
      });
  }
  for (const relation of graph.relations) {
    const fromPath = normalizePath(relation.fromPath);
    const toPath = normalizePath(relation.toPath);
    if (!fromPath || !toPath) continue;
    if (fromPath === toPath) {
      warnings.push(
        `Notebook self-edge ignored on ${fromPath} (relation: ${relation.label}).`,
      );
      continue;
    }
    // Ensure both endpoints exist (notebook-graph already adds referenced-only
    // nodes, but we re-assert defensively for foreign callers).
    if (!slice.nodes.has(fromPath)) {
      upsertNode(slice.nodes, fromPath, "note", "notebook", warnings, {
        title: titleByPath.get(fromPath),
      });
      upsertNode(combinedNodes, fromPath, "note", "notebook", warnings, {
        title: titleByPath.get(fromPath),
      });
    }
    if (!slice.nodes.has(toPath)) {
      upsertNode(slice.nodes, toPath, "note", "notebook", warnings, {
        title: titleByPath.get(toPath),
      });
      upsertNode(combinedNodes, toPath, "note", "notebook", warnings, {
        title: titleByPath.get(toPath),
      });
    }
    const fromId = idForPath(fromPath);
    const toId = idForPath(toPath);
    // Notebook edges carry evidence pointing at the originating
    // file. The relation kind names the canonical frontmatter key family
    // that produced the link.
    const frontmatterKey = relation.kind === "derivative"
      ? "molbio-parent-notes"
      : relation.kind === "source"
        ? "molbio-source-note"
        : relation.kind === "report"
          ? "molbio-verification-report"
          : relation.kind === "trace"
            ? "molbio-verification-trace"
            : relation.kind === "protein"
              ? "molbio-protein-note"
              : relation.kind === "artifact"
                ? "molbio-artifacts"
                : relation.kind === "evidence"
                  ? "molbio-evidence"
                  : undefined;
    const edge: ConnectionsEdge = {
      fromId,
      toId,
      source: "notebook",
      relation: relation.label,
      evidence: {
        sourceFile: relation.sourcePath ?? fromPath,
        frontmatterKey: relation.sourcePath ? relation.frontmatterKey : frontmatterKey,
      },
    };
    slice.edges.push(edge);
    combinedEdges.push(edge);
  }
}

function ingestLineageGraph(
  inputNotes: readonly LineageCanvasNote[],
  slice: { nodes: Map<string, ConnectionsNode>; edges: ConnectionsEdge[] },
  combinedNodes: Map<string, ConnectionsNode>,
  combinedEdges: ConnectionsEdge[],
  warnings: string[],
  sharedPathResolver?: VaultPathResolver,
): void {
  const paths = new Set(inputNotes.map((note) => normalizePath(note.path)));
  const localIdentities = lineageIdentityLookup(inputNotes);
  const pathResolver = sharedPathResolver
    ?? buildVaultPathResolver([...paths], (reference) => localIdentities(reference));
  for (const note of inputNotes) {
    const path = normalizePath(note.path);
    upsertNode(slice.nodes, path, "plasmid", "lineage", warnings, { title: note.name?.trim() || normalizeLineageName(path) });
    upsertNode(combinedNodes, path, "plasmid", "lineage", warnings, { title: note.name?.trim() || normalizeLineageName(path) });
  }
  for (const note of inputNotes) {
    const toPath = normalizePath(note.path);
    const seenParents = new Set<string>();
    for (const { reference, frontmatterKey } of extractLineageParentAssertions(note)) {
      const resolution = pathResolver.resolve(reference);
      if (resolution === "ambiguous") {
        warnings.push(`Ambiguous lineage parent ${reference} in ${toPath}; use a vault path.`);
        continue;
      }
      const fromPath = normalizePath(
        resolution === "unresolved" ? unresolvedVaultPath(reference) : resolution,
      );
      if (!fromPath || seenParents.has(fromPath)) continue;
      seenParents.add(fromPath);
      if (fromPath === toPath) {
        warnings.push(`Lineage self-edge ignored on ${fromPath} (parent ${reference}).`);
        continue;
      }
      if (!paths.has(fromPath)) {
        const title = normalizeLineageName(reference);
        const missing = resolution === "unresolved";
        upsertNode(slice.nodes, fromPath, "plasmid", "lineage", warnings, { title, missing });
        upsertNode(combinedNodes, fromPath, "plasmid", "lineage", warnings, { title, missing });
      }
      // Evidence points at the child note that declared the parent.
      const connection: ConnectionsEdge = {
        fromId: idForPath(fromPath),
        toId: idForPath(toPath),
        source: "lineage",
        relation: "derived_from",
        evidence: {
          sourceFile: toPath,
          frontmatterKey,
        },
      };
      slice.edges.push(connection);
      combinedEdges.push(connection);
    }
  }
}

function lineageIdentityLookup(notes: readonly LineageCanvasNote[]): (reference: string) => readonly string[] {
  const pathsById = new Map<string, Set<string>>();
  for (const note of notes) {
    const fm = note.frontmatter;
    if (!fm) continue;
    const values = [fm.molbio_id, fm["molbio-id"]];
    if (String(fm["molbio-kind"] ?? "").trim().toLowerCase() === "inventory") {
      values.push(fm.id, fm.inventoryId, fm["inventory-id"], fm.inventory_id, fm.uid);
    }
    for (const raw of values) {
      for (const value of Array.isArray(raw) ? raw : [raw]) {
        if (typeof value !== "string" || !value.trim()) continue;
        const key = value.trim().toLocaleLowerCase();
        const paths = pathsById.get(key) ?? new Set<string>();
        paths.add(note.path);
        pathsById.set(key, paths);
      }
    }
  }
  return (reference) => [...(pathsById.get(reference.trim().toLocaleLowerCase()) ?? [])];
}

function ingestConstructDeps(
  graph: ConstructDepGraph,
  slice: { nodes: Map<string, ConnectionsNode>; edges: ConnectionsEdge[] },
  combinedNodes: Map<string, ConnectionsNode>,
  combinedEdges: ConnectionsEdge[],
  warnings: string[],
): void {
  // Construct-deps uses opaque ids derived from path; remap to path-based
  // unified ids so a `pUC19.md` node lines up across lenses.
  const pathById = new Map<string, string>();
  for (const node of graph.nodes) {
    const path = normalizePath(node.path || `${node.title}.md`);
    if (!path) continue;
    pathById.set(node.id, path);
    upsertNode(slice.nodes, path, node.kind, "deps", warnings, {
      title: node.title,
      missing: node.missing,
    });
    upsertNode(combinedNodes, path, node.kind, "deps", warnings, {
      title: node.title,
      missing: node.missing,
    });
  }
  for (const edge of graph.edges) {
    const fromPath = pathById.get(edge.fromId);
    const toPath = pathById.get(edge.toId);
    if (!fromPath || !toPath) continue;
    if (fromPath === toPath) {
      warnings.push(
        `Construct-deps self-edge ignored on ${fromPath} (relation: ${edge.relation}).`,
      );
      continue;
    }
    const connection: ConnectionsEdge = {
      fromId: idForPath(fromPath),
      toId: idForPath(toPath),
      source: "deps",
      relation: edge.relation,
    };
    slice.edges.push(connection);
    combinedEdges.push(connection);
  }
}

function ingestSimilarityGraph(
  graph: SimilarityGraph,
  slice: { nodes: Map<string, ConnectionsNode>; edges: ConnectionsEdge[] },
  combinedNodes: Map<string, ConnectionsNode>,
  combinedEdges: ConnectionsEdge[],
  warnings: string[],
): void {
  // Similarity nodes have no canonical vault path. Mirror the convention
  // already used by `similarityGraphForceNodes`: synthesize `${name}.md`.
  const pathById = new Map<string, string>();
  for (const node of graph.nodes) {
    const path = normalizePath(`${node.name}.md`);
    if (!path) continue;
    pathById.set(node.id, path);
    upsertNode(slice.nodes, path, "construct", "similarity", warnings, {
      title: node.name,
    });
    upsertNode(combinedNodes, path, "construct", "similarity", warnings, {
      title: node.name,
    });
  }
  for (const edge of graph.edges) {
    const fromPath = pathById.get(edge.fromId);
    const toPath = pathById.get(edge.toId);
    if (!fromPath || !toPath) continue;
    if (fromPath === toPath) {
      warnings.push(
        `Similarity self-edge ignored on ${fromPath} (similarity ${edge.similarity}).`,
      );
      continue;
    }
    const connection: ConnectionsEdge = {
      fromId: idForPath(fromPath),
      toId: idForPath(toPath),
      source: "similarity",
      relation: "similar_to",
      weight: edge.similarity,
    };
    slice.edges.push(connection);
    combinedEdges.push(connection);
  }
}

function ingestProvenanceTimeline(
  timeline: ProvenanceTimeline,
  slice: { nodes: Map<string, ConnectionsNode>; edges: ConnectionsEdge[] },
  combinedNodes: Map<string, ConnectionsNode>,
  combinedEdges: ConnectionsEdge[],
  warnings: string[],
): void {
  // Provenance nodes are individual events; we collapse them onto the
  // notePath they affect. An edge becomes (parentEvent.notePath ->
  // childEvent.notePath) labelled with the child event's `kind`.
  const eventById = new Map<string, ProvenanceTimelineNode>();
  for (const node of timeline.nodes) {
    eventById.set(node.event.id, node);
  }
  // Register one connection node per unique path.
  for (const node of timeline.nodes) {
    const path = normalizePath(node.event.notePath);
    if (!path) continue;
    upsertNode(slice.nodes, path, "note", "provenance", warnings, {
      title: titleFromPath(path),
    });
    upsertNode(combinedNodes, path, "note", "provenance", warnings, {
      title: titleFromPath(path),
    });
  }
  for (const node of timeline.nodes) {
    const childPath = normalizePath(node.event.notePath);
    if (!childPath) continue;
    for (const parentId of node.parents) {
      const parentNode = eventById.get(parentId);
      if (!parentNode) continue;
      const parentPath = normalizePath(parentNode.event.notePath);
      if (!parentPath) continue;
      if (parentPath === childPath) {
        // Same-path chains collapse: the modal already shows the timeline
        // for that note via the provenance lens itself, so we skip these
        // self-edges on the unified graph and warn so the caller knows.
        warnings.push(
          `Provenance self-edge ignored on ${childPath} (event ${node.event.kind} on the same note).`,
        );
        continue;
      }
      // Provenance edges carry the original event's timestamp
      // and actor as evidence so the detail panel can show "edge created
      // at YYYY-MM-DD by <user>" with a click-through to the source note.
      const eventTs = parentNode.event.timestamp;
      const connection: ConnectionsEdge = {
        fromId: idForPath(parentPath),
        toId: idForPath(childPath),
        source: "provenance",
        relation: node.event.kind,
        evidence: {
          sourceFile: childPath,
          timestamp: typeof eventTs === "number"
            ? new Date(eventTs).toISOString()
            : (typeof eventTs === "string" ? eventTs : undefined),
          actor: parentNode.event.actor,
        },
      };
      slice.edges.push(connection);
      combinedEdges.push(connection);
    }
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Node upsert + role aggregation
// ────────────────────────────────────────────────────────────────────────────

interface UpsertOptions {
  /** Optional title; first non-empty wins. */
  title?: string;
  /** Mark a retained path reference that has no source note. */
  missing?: boolean;
  /** When false, skip pushing the lens onto `sources`. Used for the auto-seeded target placeholder so it does not lie about which engine "owned" it. */
  registerSource?: boolean;
}

function upsertNode(
  store: Map<string, ConnectionsNode>,
  path: string,
  candidateRole: string | undefined,
  lens: ConnectionsLens,
  warnings: string[],
  options: UpsertOptions = {},
): ConnectionsNode {
  const normalized = normalizePath(path);
  const id = idForPath(normalized);
  const existing = store.get(normalized);
  const role = normalizeRole(candidateRole);
  if (existing) {
    if (options.registerSource !== false && !existing.sources.includes(lens)) {
      existing.sources = [...existing.sources, lens].sort((a, b) => a.localeCompare(b));
    }
    if (options.title && !existing.title) {
      existing.title = options.title;
    }
    if (options.missing) {
      existing.missing = true;
    }
    existing.role = aggregateRole(existing.role, role);
    return existing;
  }
  const node: ConnectionsNode = {
    id,
    path: normalized,
    title: options.title?.trim() || titleFromPath(normalized),
    sources: options.registerSource === false ? [] : [lens],
    role: role || FALLBACK_ROLE,
    depth: 0,
    ...(options.missing ? { missing: true } : {}),
  };
  store.set(normalized, node);
  return node;
}

function aggregateRole(current: string, candidate: string): string {
  const a = priorityOf(current);
  const b = priorityOf(candidate);
  // Lower index = higher priority. If candidate is more specific, take it.
  if (b < a) return candidate;
  return current;
}

function priorityOf(role: string): number {
  const idx = ROLE_PRIORITY.indexOf(role);
  return idx >= 0 ? idx : ROLE_PRIORITY.length + 1;
}

function normalizeRole(raw: string | undefined): string {
  if (!raw) return FALLBACK_ROLE;
  return raw.trim().toLowerCase().replace(/\s+/g, "-") || FALLBACK_ROLE;
}

// ────────────────────────────────────────────────────────────────────────────
// BFS depth
// ────────────────────────────────────────────────────────────────────────────

function computeBfsDepth(
  nodes: ReadonlyMap<string, ConnectionsNode>,
  edges: readonly ConnectionsEdge[],
  targetPath: string,
  pathByNodeId: ReadonlyMap<string, string>,
): Map<string, number> {
  const depth = new Map<string, number>();
  if (!targetPath || !nodes.has(targetPath)) return depth;
  // Build undirected adjacency keyed by path.
  const adjacency = new Map<string, Set<string>>();
  for (const node of nodes.values()) adjacency.set(node.path, new Set());
  for (const edge of edges) {
    const fromPath = pathByNodeId.get(edge.fromId);
    const toPath = pathByNodeId.get(edge.toId);
    if (!fromPath || !toPath) continue;
    if (fromPath === toPath) continue; // self-edges already filtered, defensive
    adjacency.get(fromPath)?.add(toPath);
    adjacency.get(toPath)?.add(fromPath);
  }
  depth.set(targetPath, 0);
  const queue: string[] = [targetPath];
  let head = 0;
  while (head < queue.length) {
    const current = queue[head++];
    const currentDepth = depth.get(current) ?? 0;
    const neighbors = adjacency.get(current);
    if (!neighbors) continue;
    // Sort neighbors lexicographically so traversal order is stable;
    // depths only depend on graph structure but stability avoids
    // surprises when callers stringify the depth map.
    for (const next of [...neighbors].sort((a, b) => a.localeCompare(b))) {
      if (depth.has(next)) continue;
      depth.set(next, currentDepth + 1);
      queue.push(next);
    }
  }
  return depth;
}

// ────────────────────────────────────────────────────────────────────────────
// Slice materialization + ordering
// ────────────────────────────────────────────────────────────────────────────

function materializeSlice(slice: {
  nodes: Map<string, ConnectionsNode>;
  edges: ConnectionsEdge[];
}): ConnectionsLensSlice {
  return {
    nodes: sortNodes([...slice.nodes.values()]),
    edges: sortEdges(slice.edges),
  };
}

function sortNodes(nodes: readonly ConnectionsNode[]): ConnectionsNode[] {
  return [...nodes].sort((a, b) => {
    if (a.path !== b.path) return a.path.localeCompare(b.path);
    return a.id.localeCompare(b.id);
  });
}

function sortEdges(edges: readonly ConnectionsEdge[]): ConnectionsEdge[] {
  return [...edges].sort((a, b) => {
    if (a.fromId !== b.fromId) return a.fromId.localeCompare(b.fromId);
    if (a.toId !== b.toId) return a.toId.localeCompare(b.toId);
    if (a.source !== b.source) return a.source.localeCompare(b.source);
    if (a.relation !== b.relation) return a.relation.localeCompare(b.relation);
    const aw = a.weight ?? Number.NEGATIVE_INFINITY;
    const bw = b.weight ?? Number.NEGATIVE_INFINITY;
    if (aw !== bw) return aw - bw;
    return 0;
  });
}

function lensSize(slice: {
  nodes: Map<string, ConnectionsNode>;
  edges: ConnectionsEdge[];
}): { nodes: number; edges: number } {
  return { nodes: slice.nodes.size, edges: slice.edges.length };
}

// ────────────────────────────────────────────────────────────────────────────
// Path/id normalization
// ────────────────────────────────────────────────────────────────────────────

function normalizePath(raw: string): string {
  if (!raw) return "";
  let value = String(raw).trim();
  if (!value) return "";
  value = value.replace(/^\[\[/, "").replace(/\]\]$/, "");
  value = value.split("|")[0];
  value = value.split("#")[0];
  value = value.replace(/^\/+/, "");
  if (!value) return "";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value;
  const basename = value.split("/").pop() ?? value;
  if (!/\.[^./\\]+$/.test(basename)) value = `${value}.md`;
  return value;
}

function titleFromPath(path: string): string {
  if (!path) return "(untitled)";
  const basename = path.split("/").filter(Boolean).pop() ?? path;
  return basename.replace(/\.[^.]+$/, "") || basename;
}

/**
 * Build a deterministic, collision-resistant id for a vault path.
 *
 * Why a hash + slug, not slug-only?
 * Slug-only ids collapse separators: `Plasmids/pET28a (verified).md` and
 * `Plasmids/pET28a-verified.md` both become `conn-plasmids-pet28a-verified`.
 * A ForceLayout silently drops duplicate ids (overwriting the
 * second node onto the first), losing data without an error. Hashing the
 * full path before slugifying makes the id unique-by-construction; the
 * slug suffix is purely cosmetic — it keeps console traces scannable.
 */
function idForPath(rawPath: string): string {
  const path = normalizePath(rawPath);
  if (!path) return "conn-empty";
  const hash = fnv1aHash(path).toString(36);
  const slug = path
    .toLowerCase()
    .replace(/\.md$/i, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 16);
  return `conn-${hash}-${slug || "node"}`;
}

/** FNV-1a 32-bit hash. Cheap, deterministic, well-distributed for short strings. */
function fnv1aHash(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Build a Map<id, path> from a ConnectionsNode store. Build it once per
 * projection rather than calling idToPath for every edge endpoint — for
 * large graphs that O(n) walk dominated BFS time. When two nodes share an
 * id the first in the store's order wins, exactly as idToPath's scan does.
 */
export function buildIdToPathLookup(
  nodes: ReadonlyMap<string, ConnectionsNode>,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const node of nodes.values()) {
    if (!out.has(node.id)) out.set(node.id, node.path);
  }
  return out;
}

function idToPath(
  id: string,
  nodes: ReadonlyMap<string, ConnectionsNode>,
): string {
  // Backwards-compatible O(n) fallback retained for in-engine callers that
  // do not have an id-lookup map at hand. Hot paths should construct one
  // via buildIdToPathLookup() instead.
  for (const node of nodes.values()) {
    if (node.id === id) return node.path;
  }
  return "";
}

function clampMaxDepth(value: number | undefined): number {
  if (value == null || !Number.isFinite(value)) return 3;
  if (value < 0) return 0;
  if (value > 100) return 100;
  return Math.floor(value);
}

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}
