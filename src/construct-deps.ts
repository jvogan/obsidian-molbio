/**
 * construct-deps.ts - Pure construct dependency DAG engine.
 *
 * Walks backwards from a target construct note through plasmid parents,
 * cloning operation reports (Gibson, ligation, PCR, etc.), referenced
 * primers, parts, raw sequences, and external sources to produce a typed,
 * cycle-free dependency graph.
 *
 * Pure module, no Obsidian imports. Callers (the bootstrap
 * for the modal, HTTP/MCP bridges, tests) supply a flat list of
 * `ConstructDepNote` records harvested from the vault. The builder owns
 * resolution, edge typing, depth limiting, and cycle detection — surfaces
 * such as the modal viewer and reports stay free of graph-walk logic.
 *
 * The shape mirrors `notebook-graph.ts`/`lineage-canvas.ts`: typed nodes,
 * typed edges, defensive copies, deterministic ordering, and a `warnings`
 * channel for missing-target/cycle/depth-cap diagnostics.
 */

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { buildVaultPathResolver, cleanVaultPathReference, type VaultPathIdentityLookup, type VaultPathResolver } from "./vault-path-resolver.ts";

/** Stable kinds the builder understands. Callers may pass through other strings; the engine treats unknown kinds as opaque labels. */
export type ConstructDepKind =
  | "construct"
  | "plasmid"
  | "primer"
  | "part"
  | "operation"
  | "raw-sequence"
  | "source";

/** Stable edge labels emitted by the builder. */
export type ConstructDepRelation =
  | "parent-of"
  | "primer-of"
  | "input-of"
  | "output-of"
  | "source-of"
  | "part-of";

export interface ConstructDepNote {
  /** Vault-relative path to the note. Required; used as the canonical id key. */
  path: string;
  /** Display title; falls back to the path basename. */
  title?: string;
  /** Node kind. Strings like "construct"/"plasmid"/"primer" preferred; unknowns pass through. */
  kind?: ConstructDepKind | string;
  /** Plasmid parents from "Derived from [[…]]" or frontmatter molbio-parent-notes. */
  parents?: readonly string[];
  /** Primers referenced in operation reports tied to this construct. */
  primersUsed?: readonly string[];
  /** Operation kind: gibson, ligation, pcr, golden-gate, sdm, codon-opt, etc. */
  operationKind?: string;
  /** Inputs of this operation (when kind = "operation"). */
  operationInputs?: readonly string[];
  /** Output of this operation (the resulting construct). */
  operationOutput?: string;
  /** Optional sources (Addgene URLs, NCBI accessions, partsregistry IDs). */
  sources?: readonly string[];
  /** Stable note identities read from `molbio_id` / `molbio-id`. */
  molbioIds?: readonly string[];
  /** Stable inventory identities read from inventory `id` fields. */
  inventoryIds?: readonly string[];
}

export interface ConstructDepNode {
  /** Stable id derived from the note path. Safe to use as a layout/canvas key. */
  id: string;
  /** Vault-relative path. Empty string for notes/sources that resolve to nothing. */
  path: string;
  /** Display label. */
  title: string;
  /** Resolved kind. Known kinds use the union; unknown kinds pass through. */
  kind: ConstructDepKind | string;
  /** True for an unresolved note reference retained for review. */
  missing?: boolean;
}

export interface ConstructDepEdge {
  fromId: string;
  toId: string;
  /** "parent-of" | "primer-of" | "input-of" | "output-of" | "source-of" | "part-of" */
  relation: ConstructDepRelation | string;
}

export interface ConstructDepGraph {
  /** The note path passed to `buildConstructDepGraph`, normalized. */
  targetPath: string;
  /** Ordered for stability: target first, then BFS order, with deterministic ties. */
  nodes: ConstructDepNode[];
  /** Sorted by `(fromId, toId, relation)` for deterministic output. */
  edges: ConstructDepEdge[];
  /** Diagnostics: missing target, depth-cap hits, detected cycles. */
  warnings: string[];
}

/**
 * Node kind for a sequence note, as the Lineage legend names it: a plasmid
 * note with parents is a construct, and a linear one without is a part,
 * because linear DNA is not a plasmid. Every collector calls this.
 */
export function sequenceNoteDepKind(
  kind: ConstructDepKind | string | undefined,
  hasParents: boolean,
  topology: unknown,
): ConstructDepKind | string | undefined {
  if (kind !== "plasmid") return kind;
  if (hasParents) return "construct";
  return String(topology ?? "").trim().toLowerCase() === "linear" ? "part" : kind;
}

/** Stable, top-down positions for the artifact-only dependency view. */
export function layoutConstructDependencyTree(
  nodes: readonly ConstructDepNode[],
  edges: readonly ConstructDepEdge[],
): { positions: Array<{ id: string; x: number; y: number }>; generations: number } {
  const ids = new Set(nodes.map((node) => node.id));
  const incoming = new Map(nodes.map((node) => [node.id, [] as string[]]));
  const outgoing = new Map(nodes.map((node) => [node.id, [] as string[]]));
  for (const edge of edges) {
    if (!ids.has(edge.fromId) || !ids.has(edge.toId)) continue;
    incoming.get(edge.toId)!.push(edge.fromId);
    outgoing.get(edge.fromId)!.push(edge.toId);
  }
  const labels = new Map(nodes.map((node) => [node.id, node.title]));
  const byLabel = (a: string, b: string): number =>
    (labels.get(a) ?? a).localeCompare(labels.get(b) ?? b) || a.localeCompare(b);
  const indegree = new Map([...incoming].map(([id, parents]) => [id, parents.length]));
  const rank = new Map(nodes.map((node) => [node.id, 0]));
  const ready = nodes.map((node) => node.id).filter((id) => indegree.get(id) === 0).sort(byLabel);
  let visited = 0;
  while (ready.length) {
    const id = ready.shift()!;
    visited++;
    for (const child of outgoing.get(id) ?? []) {
      rank.set(child, Math.max(rank.get(child) ?? 0, (rank.get(id) ?? 0) + 1));
      indegree.set(child, (indegree.get(child) ?? 0) - 1);
      if (indegree.get(child) === 0) {
        ready.push(child);
        ready.sort(byLabel);
      }
    }
  }
  // Cyclic input keeps deterministic positions; the graph builder reports it.
  if (visited < nodes.length) {
    for (const node of nodes) if ((indegree.get(node.id) ?? 0) > 0) rank.set(node.id, 0);
  }
  const generations = nodes.length ? Math.max(...rank.values()) + 1 : 0;
  const rows = Array.from({ length: generations }, (_, level) =>
    nodes.map((node) => node.id).filter((id) => rank.get(id) === level).sort(byLabel));
  // Barycentric sweeps keep related inputs over their products.
  for (let sweep = 0; sweep < 3; sweep++) {
    for (let level = 1; level < generations; level++) {
      const previous = new Map(rows[level - 1].map((id, index) => [id, index]));
      rows[level].sort((a, b) => {
        const center = (id: string): number => {
          const parents = (incoming.get(id) ?? []).map((parent) => previous.get(parent)).filter((index): index is number => index !== undefined);
          return parents.length ? parents.reduce((sum, index) => sum + index, 0) / parents.length : Number.MAX_SAFE_INTEGER;
        };
        return center(a) - center(b) || byLabel(a, b);
      });
    }
    for (let level = generations - 2; level >= 0; level--) {
      const next = new Map(rows[level + 1].map((id, index) => [id, index]));
      rows[level].sort((a, b) => {
        const center = (id: string): number => {
          const children = (outgoing.get(id) ?? []).map((child) => next.get(child)).filter((index): index is number => index !== undefined);
          return children.length ? children.reduce((sum, index) => sum + index, 0) / children.length : Number.MAX_SAFE_INTEGER;
        };
        return center(a) - center(b) || byLabel(a, b);
      });
    }
  }
  return {
    generations,
    positions: rows.flatMap((row, level) => row.map((id, index) => ({
      id, x: (index - (row.length - 1) / 2) * 140, y: (level - (generations - 1) / 2) * 130,
    }))),
  };
}

export interface BuildConstructDepGraphInput {
  targetPath: string;
  notes: readonly ConstructDepNote[];
  /** Defaults to 10. Negative values clamp to 0; values ≥ 100 clamp to 100. */
  maxDepth?: number;
  /** Optional shared identity lookup from the vault note index. */
  identityLookup?: VaultPathIdentityLookup;
  /** Optional prebuilt resolver for callers that already own the path set. */
  pathResolver?: VaultPathResolver;
}

// ────────────────────────────────────────────────────────────────────────────
// Public builder
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build a typed dependency DAG rooted at the target construct note.
 *
 * Algorithm:
 *   1. Index notes by canonical id (path basename) and full path so wikilinks
 *      and explicit paths resolve to the same node.
 *   2. BFS backwards from the target. At each step, for the current note we
 *      add edges for: parents → current (parent-of), operation that produced
 *      current (output-of), inputs of that operation (input-of), primers
 *      used (primer-of), and external sources (source-of).
 *   3. We track depth per node and stop expanding once depth >= maxDepth.
 *      Edges to already-discovered nodes are still recorded, but we do not
 *      re-enqueue them — that is what guarantees a DAG even when the input
 *      contains accidental cycles.
 *   4. After the walk we run a directed-cycle detector across the edges.
 *      Cycles are reported as warnings; edges remain in the graph so the
 *      caller can still display them, but no infinite recursion happens.
 */
export function buildConstructDepGraph(
  input: BuildConstructDepGraphInput,
): ConstructDepGraph {
  const targetPath = (input.targetPath ?? "").trim();
  const maxDepth = clampDepth(input.maxDepth ?? 10);
  const warnings = new Set<string>();

  if (!targetPath) {
    return {
      targetPath: "",
      nodes: [],
      edges: [],
      warnings: ["No target construct path supplied."],
    };
  }

  const pathResolver = input.pathResolver ?? buildVaultPathResolver(
    input.notes.map((note) => note.path),
    input.identityLookup ?? identityLookupFromNotes(input.notes),
  );
  const nodeIdForPath = createNodeIdForPath(input.notes.map((note) => note.path));
  const index = indexNotes(input.notes, pathResolver, nodeIdForPath);
  const targetEntry = resolveEntry(index, targetPath, pathResolver);

  if (!targetEntry) {
    warnings.add(`Target note not found: ${targetPath}`);
    // Synthesize a placeholder node so callers always have a root to render.
    const fallbackId = nodeIdForPath(targetPath);
    const fallbackTitle = titleFromPath(targetPath);
    return {
      targetPath,
      nodes: [{
        id: fallbackId,
        path: targetPath,
        title: fallbackTitle,
        kind: "construct",
      }],
      edges: [],
      warnings: [...warnings].sort((a, b) => a.localeCompare(b)),
    };
  }

  const nodesById = new Map<string, ConstructDepNode>();
  const edgeSet = new Map<string, ConstructDepEdge>();
  const depthByPath = new Map<string, number>();
  const queue: { path: string; depth: number }[] = [];

  const enqueue = (path: string, depth: number): void => {
    const normalizedPath = normalizePathInput(path);
    if (!normalizedPath) return;
    const seenDepth = depthByPath.get(normalizedPath);
    if (seenDepth !== undefined && seenDepth <= depth) return;
    depthByPath.set(normalizedPath, depth);
    queue.push({ path: normalizedPath, depth });
  };

  const ensureNode = (
    note: ConstructDepNote | null,
    fallbackPath: string,
    fallbackKind: ConstructDepKind | string,
    missing = false,
  ): ConstructDepNode => {
    const path = (note?.path ?? fallbackPath ?? "").trim();
    const id = nodeIdForPath(path || fallbackPath);
    const existing = nodesById.get(id);
    if (existing) {
      if (missing) existing.missing = true;
      // Promote kind if a richer record now resolves it.
      if (note?.kind && existing.kind !== note.kind) {
        existing.kind = note.kind;
      }
      if (note?.title && existing.title !== note.title) {
        existing.title = note.title;
      }
      if (note?.path && !existing.path) {
        existing.path = note.path;
      }
      return existing;
    }
    const node: ConstructDepNode = {
      id,
      path: note?.path ?? path,
      title: note?.title ?? titleFromPath(path || fallbackPath),
      kind: note?.kind ?? fallbackKind,
      ...(missing ? { missing: true } : {}),
    };
    nodesById.set(id, node);
    return node;
  };

  const addEdge = (from: ConstructDepNode, to: ConstructDepNode, relation: string): void => {
    if (!from || !to) return;
    if (from.id === to.id) return; // self-edges are dropped silently
    const key = `${from.id}\u0000${to.id}\u0000${relation}`;
    if (edgeSet.has(key)) return;
    edgeSet.set(key, { fromId: from.id, toId: to.id, relation });
  };

  // Seed the walk from the target. The target node is always tagged as
  // "construct" so the modal can render it distinctly even if the caller
  // forgot to set a kind.
  const targetNode = ensureNode(targetEntry.note, targetEntry.note.path, "construct");
  if (targetEntry.note.kind == null) targetNode.kind = "construct";

  enqueue(targetEntry.canonicalPath, 0);

  while (queue.length > 0) {
    const current = queue.shift()!;
    const entry = resolveEntry(index, current.path, pathResolver);
    if (!entry) {
      // Reference to a note that does not exist in the supplied facts; keep
      // it as a placeholder so the caller can flag it. We do NOT push a
      // warning here — missing parents are a normal display state.
      continue;
    }
    const note = entry.note;
    const node = ensureNode(note, note.path, defaultKindForNote(note));

    if (current.depth >= maxDepth) {
      // Record the depth cap once per terminal so the modal can show a hint.
      warnings.add(`Depth limit ${maxDepth} reached at ${node.title}.`);
      continue;
    }

    const nextDepth = current.depth + 1;

    // ── Parents (parent-of) ─────────────────────────────────────────────────
    for (const parent of note.parents ?? []) {
      const parentResolution = pathResolver.resolve(parent);
      if (parentResolution === "ambiguous") {
        warnings.add(`Ambiguous parent reference ${parent} in ${note.path}; use a vault path.`);
        continue;
      }
      const parentEntry = resolveEntry(index, parent, pathResolver);
      const parentNote = parentEntry?.note ?? null;
      const parentPath = parentEntry?.note.path
        ?? (parentResolution === "unresolved" ? unresolvedReferencePath(parent) : parentResolution);
      const parentNode = ensureNode(parentNote, parentPath, "plasmid", parentResolution === "unresolved");
      addEdge(parentNode, node, "parent-of");
      enqueue(parentEntry?.canonicalPath ?? parentPath, nextDepth);
    }

    // ── Operation produced this construct (output-of from op → node) ────────
    // If THIS note declares an operationOutput, treat it as the operation
    // and the listed output as the produced construct. If THIS note IS an
    // output, we walk via reverse-lookup below.
    if (note.kind === "operation" && note.operationOutput) {
      const outEntry = resolveEntry(index, note.operationOutput, pathResolver);
      const outNode = ensureNode(outEntry?.note ?? null, outEntry?.note.path ?? note.operationOutput, "construct");
      addEdge(node, outNode, "output-of");
      enqueue(outEntry?.canonicalPath ?? note.operationOutput, nextDepth);
    }

    // ── Reverse lookup: which operation produced the current note? ──────────
    // For non-operation notes, find any operation whose output points back here.
    if (note.kind !== "operation") {
      const producers = index.operationsByOutputId.get(nodeIdForPath(entry.canonicalPath)) ?? [];
      for (const producerEntry of producers) {
        const opNote = producerEntry.note;
        const opNode = ensureNode(opNote, opNote.path, "operation");
        addEdge(opNode, node, "output-of");
        enqueue(producerEntry.canonicalPath, nextDepth);
      }
    }

    // ── Operation inputs (input-of from each input → operation node) ────────
    if (note.kind === "operation") {
      for (const rawInput of note.operationInputs ?? []) {
        const inEntry = resolveEntry(index, rawInput, pathResolver);
        const inNote = inEntry?.note ?? null;
        const inPath = inEntry?.note.path ?? rawInput;
        const fallbackKind = guessInputKind(inNote);
        const inNode = ensureNode(inNote, inPath, fallbackKind);
        addEdge(inNode, node, "input-of");
        enqueue(inEntry?.canonicalPath ?? rawInput, nextDepth);
      }
    }

    // ── Primers (primer-of from primer → owning construct/op) ───────────────
    for (const primer of note.primersUsed ?? []) {
      const primerEntry = resolveEntry(index, primer, pathResolver);
      const primerNote = primerEntry?.note ?? null;
      const primerPath = primerEntry?.note.path ?? primer;
      const primerNode = ensureNode(primerNote, primerPath, "primer");
      // Primers feed the construct that uses them — the relation flows from
      // primer → construct (or primer → operation) as a dependency.
      addEdge(primerNode, node, "primer-of");
      enqueue(primerEntry?.canonicalPath ?? primer, nextDepth);
    }

    // ── External sources (source-of from source → construct) ────────────────
    for (const source of note.sources ?? []) {
      const sourceEntry = resolveEntry(index, source, pathResolver);
      const sourceNote = sourceEntry?.note ?? null;
      const sourcePath = sourceEntry?.note.path ?? source;
      const sourceNode = ensureNode(sourceNote, sourcePath, "source");
      addEdge(sourceNode, node, "source-of");
      // External sources are leaves; do not descend further.
    }
  }

  // ── Cycle detection ─────────────────────────────────────────────────────
  const cycleNames = detectCycles(nodesById, [...edgeSet.values()]);
  if (cycleNames.length > 0) {
    warnings.add(`Construct dependency cycle detected involving ${cycleNames.join(", ")}.`);
  }

  // ── Order outputs deterministically ─────────────────────────────────────
  const nodes = orderNodes(nodesById, targetNode.id);
  const edges = orderEdges([...edgeSet.values()]);

  return {
    targetPath,
    nodes,
    edges,
    warnings: [...warnings].sort((a, b) => a.localeCompare(b)),
  };
}

/** Remove redundant transitive parent links for the Simple tree view. */
export function reduceSimpleTreeEdges(edges: readonly ConstructDepEdge[]): ConstructDepEdge[] {
  const parentEdges = edges.filter((edge) => edge.relation === "parent-of");
  const adjacency = new Map<string, string[]>();
  for (const edge of parentEdges) {
    const next = adjacency.get(edge.fromId) ?? [];
    next.push(edge.toId);
    adjacency.set(edge.fromId, next);
  }
  if (hasDirectedCycle(adjacency)) return [...edges];

  const redundant = new Set<string>();
  for (const candidate of parentEdges) {
    const visited = new Set<string>();
    const queue = [candidate.fromId];
    let found = false;
    while (queue.length > 0 && !found) {
      const current = queue.shift()!;
      if (visited.has(current)) continue;
      visited.add(current);
      for (const next of adjacency.get(current) ?? []) {
        if (current === candidate.fromId && next === candidate.toId) continue;
        if (next === candidate.toId) {
          found = true;
          break;
        }
        if (!visited.has(next)) queue.push(next);
      }
    }
    if (found) redundant.add(edgeKey(candidate));
  }
  return edges.filter((edge) => !redundant.has(edgeKey(edge)));
}

export function constructDepEdgeKey(edge: Pick<ConstructDepEdge, "fromId" | "toId" | "relation">): string {
  return `${edge.fromId}\u0000${edge.toId}\u0000${edge.relation}`;
}

function edgeKey(edge: ConstructDepEdge): string {
  return constructDepEdgeKey(edge);
}

function hasDirectedCycle(adjacency: ReadonlyMap<string, readonly string[]>): boolean {
  const visited = new Set<string>();
  const active = new Set<string>();
  const visit = (node: string): boolean => {
    if (active.has(node)) return true;
    if (visited.has(node)) return false;
    visited.add(node);
    active.add(node);
    for (const next of adjacency.get(node) ?? []) if (visit(next)) return true;
    active.delete(node);
    return false;
  };
  for (const node of adjacency.keys()) if (visit(node)) return true;
  return false;
}

// ────────────────────────────────────────────────────────────────────────────
// Internal: indexing, resolution, helpers
// ────────────────────────────────────────────────────────────────────────────

interface IndexedEntry {
  note: ConstructDepNote;
  /** The note's path normalized (no leading folder mangling). */
  canonicalPath: string;
}

interface NoteIndex {
  byCanonicalPath: Map<string, IndexedEntry>;
  /** Lookup by lowercased basename, for resolving wikilinks and bare names. */
  byBasenameLower: Map<string, IndexedEntry | null>;
  /** Lookup by lowercased path-without-extension. */
  byPathLower: Map<string, IndexedEntry>;
  /** Operation-output reverse index: target id → operation entries. */
  operationsByOutputId: Map<string, IndexedEntry[]>;
}

function indexNotes(
  notes: readonly ConstructDepNote[],
  pathResolver: VaultPathResolver,
  nodeIdForPath: (path: string) => string,
): NoteIndex {
  const byCanonicalPath = new Map<string, IndexedEntry>();
  const byBasenameLower = new Map<string, IndexedEntry | null>();
  const byPathLower = new Map<string, IndexedEntry>();
  const operationsByOutputId = new Map<string, IndexedEntry[]>();

  for (const note of notes) {
    const path = (note.path ?? "").trim();
    if (!path) continue;
    const entry: IndexedEntry = { note, canonicalPath: path };
    byCanonicalPath.set(path, entry);
    const basename = basenameNoExt(path).toLowerCase();
    if (basename) {
      // A bare wikilink is usable only while its basename is unique. Keep an
      // explicit ambiguity sentinel so input order can never select one of
      // two same-named notes by accident.
      if (!byBasenameLower.has(basename)) byBasenameLower.set(basename, entry);
      else byBasenameLower.set(basename, null);
    }
    const pathLower = path.replace(/\.md$/i, "").toLowerCase();
    if (pathLower && !byPathLower.has(pathLower)) byPathLower.set(pathLower, entry);
  }

  // Build reverse index of operations → produced output id.
  for (const entry of byCanonicalPath.values()) {
    if (entry.note.kind !== "operation") continue;
    const out = entry.note.operationOutput;
    if (!out) continue;
    const resolved = resolveEntry(
      { byCanonicalPath, byBasenameLower, byPathLower, operationsByOutputId },
      out,
      pathResolver,
    );
    const outputId = nodeIdForPath(resolved?.canonicalPath ?? out);
    const bucket = operationsByOutputId.get(outputId) ?? [];
    bucket.push(entry);
    operationsByOutputId.set(outputId, bucket);
  }

  return { byCanonicalPath, byBasenameLower, byPathLower, operationsByOutputId };
}

function resolveEntry(index: NoteIndex, raw: string, pathResolver: VaultPathResolver): IndexedEntry | null {
  const resolution = pathResolver.resolve(raw);
  if (resolution === "unresolved" || resolution === "ambiguous") return null;
  return index.byCanonicalPath.get(resolution)
    ?? index.byPathLower.get(resolution.replace(/\.md$/i, "").toLowerCase())
    ?? null;
}

function identityLookupFromNotes(notes: readonly ConstructDepNote[]): VaultPathIdentityLookup {
  const pathsById = new Map<string, Set<string>>();
  for (const note of notes) {
    const path = (note.path ?? "").trim();
    if (!path) continue;
    for (const rawId of [...(note.molbioIds ?? []), ...(note.inventoryIds ?? [])]) {
      const id = String(rawId ?? "").trim().toLocaleLowerCase();
      if (!id) continue;
      const paths = pathsById.get(id) ?? new Set<string>();
      paths.add(path);
      pathsById.set(id, paths);
    }
  }
  return (reference) => [...(pathsById.get(String(reference ?? "").trim().toLocaleLowerCase()) ?? [])];
}

function unresolvedReferencePath(reference: string): string {
  return cleanVaultPathReference(reference);
}

/**
 * Strip wikilink wrappers and pipe display labels so callers can pass raw
 * frontmatter strings or user-typed names through the same lookup.
 */
function normalizePathInput(raw: string): string {
  return String(raw ?? "")
    .trim()
    .replace(/^\[\[/, "")
    .replace(/\]\]$/, "")
    .split("|")[0]
    .trim();
}

function basenameNoExt(path: string): string {
  return path
    .replace(/\.md$/i, "")
    .split("/")
    .filter(Boolean)
    .pop() ?? "";
}

function titleFromPath(path: string): string {
  return basenameNoExt(path) || path.trim() || "(untitled)";
}

/** Keep existing IDs when unique; encode full paths when legacy slugs collide. */
function createNodeIdForPath(paths: readonly string[]): (rawPath: string) => string {
  const uniquePaths = [...new Set(paths.map((path) => (path ?? "").trim()).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b));
  const legacyCounts = new Map<string, number>();
  for (const path of uniquePaths) {
    const legacyId = legacyIdForPath(path);
    legacyCounts.set(legacyId, (legacyCounts.get(legacyId) ?? 0) + 1);
  }

  const idByPath = new Map<string, string>();
  const pathById = new Map<string, string>();
  const encodedId = (path: string) => `dep-${encodeURIComponent(path)}`;
  for (const path of uniquePaths) {
    const legacyId = legacyIdForPath(path);
    const id = legacyCounts.get(legacyId) === 1 ? legacyId : encodedId(path);
    idByPath.set(path, id);
    pathById.set(id, path);
  }

  return (rawPath: string): string => {
    const path = (rawPath ?? "").trim();
    if (!path) return "dep-empty";
    const existing = idByPath.get(path);
    if (existing) return existing;
    const legacyId = legacyIdForPath(path);
    let id = legacyCounts.get(legacyId) === 1 && !pathById.has(legacyId)
      ? legacyId
      : encodedId(path);
    let suffix = 1;
    while (pathById.has(id) && pathById.get(id) !== path) id = `${encodedId(path)}~${suffix++}`;
    idByPath.set(path, id);
    pathById.set(id, path);
    return id;
  };
}

function legacyIdForPath(rawPath: string): string {
  const path = (rawPath ?? "").trim();
  if (!path) return "dep-empty";
  const slug = path
    .toLowerCase()
    .replace(/\.md$/i, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `dep-${slug || "node"}`;
}

function defaultKindForNote(note: ConstructDepNote): ConstructDepKind | string {
  if (note.kind) return note.kind;
  if (note.operationKind || note.operationOutput || (note.operationInputs?.length ?? 0) > 0) {
    return "operation";
  }
  if ((note.primersUsed?.length ?? 0) > 0) return "construct";
  return "plasmid";
}

function guessInputKind(note: ConstructDepNote | null): ConstructDepKind | string {
  if (!note) return "part";
  return defaultKindForNote(note);
}

function clampDepth(value: number): number {
  if (!Number.isFinite(value)) return 10;
  if (value < 0) return 0;
  if (value > 100) return 100;
  return Math.floor(value);
}

// ────────────────────────────────────────────────────────────────────────────
// Cycle detection (directed)
// ────────────────────────────────────────────────────────────────────────────

function detectCycles(
  nodesById: Map<string, ConstructDepNode>,
  edges: readonly ConstructDepEdge[],
): string[] {
  const adjacency = new Map<string, string[]>();
  for (const id of nodesById.keys()) adjacency.set(id, []);
  for (const edge of edges) {
    const bucket = adjacency.get(edge.fromId);
    if (bucket) bucket.push(edge.toId);
  }

  const visited = new Set<string>();
  const inStack = new Set<string>();
  const stack: string[] = [];
  const cycles = new Set<string>();

  const visit = (nodeId: string): void => {
    if (inStack.has(nodeId)) {
      const start = stack.indexOf(nodeId);
      const slice = start >= 0 ? stack.slice(start) : [nodeId];
      for (const id of slice) {
        const node = nodesById.get(id);
        if (node) cycles.add(node.title);
      }
      return;
    }
    if (visited.has(nodeId)) return;
    visited.add(nodeId);
    inStack.add(nodeId);
    stack.push(nodeId);
    for (const next of adjacency.get(nodeId) ?? []) visit(next);
    stack.pop();
    inStack.delete(nodeId);
  };

  for (const id of nodesById.keys()) visit(id);
  return [...cycles].sort((a, b) => a.localeCompare(b));
}

// ────────────────────────────────────────────────────────────────────────────
// Output ordering
// ────────────────────────────────────────────────────────────────────────────

function orderNodes(
  nodesById: Map<string, ConstructDepNode>,
  rootId: string,
): ConstructDepNode[] {
  const all = [...nodesById.values()];
  all.sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
  if (!nodesById.has(rootId)) return all;
  const rootNode = nodesById.get(rootId)!;
  const rest = all.filter((node) => node.id !== rootId);
  return [rootNode, ...rest];
}

function orderEdges(edges: readonly ConstructDepEdge[]): ConstructDepEdge[] {
  return [...edges].sort((a, b) => {
    if (a.fromId !== b.fromId) return a.fromId.localeCompare(b.fromId);
    if (a.toId !== b.toId) return a.toId.localeCompare(b.toId);
    return a.relation.localeCompare(b.relation);
  });
}
