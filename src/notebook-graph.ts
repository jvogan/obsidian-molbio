/**
 * notebook-graph.ts - Pure JSON Canvas builder for Notebook Home relationships.
 *
 * The input is a flat list of notebook note facts. The output is Obsidian JSON
 * Canvas data with deterministic ids, file-backed nodes, labeled relationship
 * edges, missing-link warnings, and compact summary metadata for callers.
 */

import type {
  JsonCanvasData,
  JsonCanvasEdge,
  JsonCanvasFileNode,
  JsonCanvasLinkNode,
  JsonCanvasNode,
  JsonCanvasSide,
  JsonCanvasTextNode,
} from "./plasmid/cloning-canvas";
// @ts-expect-error TS5097 -- test-runtime-compatible explicit TypeScript path.
import { isDefaultScopePath } from "./vault-scope.ts";

export type NotebookGraphRole =
  | "source"
  | "experiment"
  | "construct"
  | "protein"
  | "analysis"
  | "report"
  | "trace"
  | "artifact"
  | "material"
  | "evidence"
  | "stock"
  | "primer"
  | "note"
  | string;

export type NotebookGraphState =
  | "planned"
  | "active"
  | "running"
  | "complete"
  | "review"
  | "archived"
  | "unknown"
  | string;

export type NotebookGraphRelationKind =
  | "source"
  | "report"
  | "trace"
  | "artifact"
  | "protein"
  | "derivative"
  | "evidence"
  | "material"
  | "stock"
  | "primer"
  | "entry-part"
  | "output-part"
  | "child-level"
  | "verification"
  | "reference"
  | "wikilink";

export interface NotebookGraphLink {
  /** Actual key on the asserting note, independent of edge direction. */
  frontmatterKey?: string;
  /** Vault-relative file path, e.g. "Notebook/Samples/Amplicon.md". */
  path: string;
  /** Target existed in the collector's vault snapshot, including non-indexed files. */
  exists?: boolean;
  /** Optional display title. Falls back to path basename without extension. */
  title?: string;
  /** Optional subtype used to refine labels for artifacts/evidence links. */
  kind?: NotebookGraphRelationKind | string;
  /** Optional explicit edge label. */
  label?: string;
  /** True when the reference matched multiple note identities and was withheld. */
  ambiguous?: boolean;
}

export interface NotebookNoteFact {
  path: string;
  /** Stored molbio-kind; inventory history is excluded from graph nodes and links. */
  kind?: string;
  title?: string;
  role?: NotebookGraphRole;
  state?: NotebookGraphState;
  tags?: readonly string[];
  parents?: readonly (string | NotebookGraphLink)[];
  artifacts?: readonly (string | NotebookGraphLink)[];
  evidence?: readonly (string | NotebookGraphLink)[];
  references?: readonly (string | NotebookGraphLink)[];
  sources?: readonly (string | NotebookGraphLink)[];
  sourceLinks?: readonly (string | NotebookGraphLink)[];
  reports?: readonly (string | NotebookGraphLink)[];
  traces?: readonly (string | NotebookGraphLink)[];
  proteins?: readonly (string | NotebookGraphLink)[];
  /** Inventory stocks owned by this construct (`inventory-stocks` etc). */
  stocks?: readonly (string | NotebookGraphLink)[];
  /** Plasmid targeted by an inventory note's `plasmid-path` relation. */
  plasmidLinks?: readonly (string | NotebookGraphLink)[];
  /** Primers used to assemble this construct (`molbio-primers-used` etc). */
  primers?: readonly (string | NotebookGraphLink)[];
  /** Parts consumed by this assembly-level note (`entry-parts` etc). */
  entryParts?: readonly (string | NotebookGraphLink)[];
  /** Parts or constructs produced by this assembly-level note (`output-parts` etc). */
  outputParts?: readonly (string | NotebookGraphLink)[];
  /** Downstream assembly-level notes (`child-levels` etc). */
  childLevels?: readonly (string | NotebookGraphLink)[];
  /** MSA / trace-review notes that verify this construct (`verifications` etc). */
  verifications?: readonly (string | NotebookGraphLink)[];
  /** Construct this MSA / verification note was built against (`built_against` etc). */
  builtAgainst?: readonly (string | NotebookGraphLink)[];
  /** Resolved links and embeds in the Markdown body. */
  bodyLinks?: readonly (string | NotebookGraphLink)[];
  /** Relationship-resolution diagnostics from the vault fact collector. */
  warnings?: readonly string[];
}

export interface BuildNotebookGraphInput {
  notes: readonly NotebookNoteFact[];
  includeGroupHeaders?: boolean;
  /** Optional selected row path/name used by UI callers for focused canvases. */
  selectedPath?: string;
  /** `connected-component` exports only notes related to the selected row. Defaults to all. */
  scope?: "all" | "connected-component";
}

export interface NotebookGraphNode {
  id: string;
  path: string;
  title: string;
  role: string;
  state: string;
  tags: string[];
  referencedOnly: boolean;
  missing?: boolean;
}

export interface NotebookGraphRelation {
  sourcePath?: string;
  frontmatterKey?: string;
  fromPath: string;
  toPath: string;
  kind: NotebookGraphRelationKind;
  label: string;
}

export interface NotebookGraph {
  nodes: NotebookGraphNode[];
  relations: NotebookGraphRelation[];
  warnings: string[];
}

export interface NotebookGraphLayoutNode {
  id: string;
  path: string;
  title: string;
  role: string;
  state: string;
  selected: boolean;
  nodeType: "file" | "link";
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NotebookGraphSummary {
  scope: "all" | "connected-component";
  selectedPath: string | null;
  selectedComponentSize: number | null;
  nodeCount: number;
  fileNodeCount: number;
  edgeCount: number;
  warningCount: number;
  referencedOnlyCount: number;
  roleCounts: Record<string, number>;
  stateCounts: Record<string, number>;
  relationCounts: Record<string, number>;
  warnings: string[];
}

export interface NotebookGraphBuildResult {
  canvas: JsonCanvasData;
  graph: NotebookGraph;
  layout: NotebookGraphLayoutNode[];
  summary: NotebookGraphSummary;
}

const FILE_W = 360;
const FILE_H = 220;
const GROUP_W = 360;
const GROUP_H = 90;
const WARNING_W = 360;
const WARNING_H = 150;
const COLUMN_GAP = 480;
const ROW_GAP = 300;
const HEADER_Y = -150;
const WARNING_X = -520;

const ROLE_ORDER = [
  "source",
  "material",
  "part",
  "assembly-level",
  "experiment",
  "construct",
  "primer",
  "protein",
  "analysis",
  "trace",
  "report",
  "artifact",
  "evidence",
  "stock",
  "note",
];

const STATE_ORDER = ["planned", "active", "running", "review", "complete", "archived", "unknown"];

export function buildNotebookGraphCanvas(input: BuildNotebookGraphInput): NotebookGraphBuildResult {
  const fullGraph = buildNotebookGraph(input.notes);
  const scope = input.scope ?? "all";
  const selectedPath = resolveGraphPath(fullGraph, input.selectedPath);
  const graph = scope === "connected-component" && selectedPath
    ? selectNotebookGraphComponent(fullGraph, selectedPath)
    : fullGraph;
  const layout = layoutNotebookGraph(graph.nodes, selectedPath);
  const includeGroupHeaders = input.includeGroupHeaders ?? true;
  const nodesByPath = new Map(layout.map((node) => [node.path, node]));
  const canvasNodes: JsonCanvasNode[] = [];

  if (includeGroupHeaders) {
    canvasNodes.push(...buildGroupHeaderNodes(layout));
  }
  canvasNodes.push(...layout.map((node) => graphNodeToCanvasNode(node)));
  canvasNodes.push(...buildWarningNodes(graph.warnings, layout));

  const canvasEdges = graph.relations
    .map((relation, index) => relationToCanvasEdge(relation, index, nodesByPath))
    .filter((edge): edge is JsonCanvasEdge => edge !== null);

  return {
    canvas: { nodes: canvasNodes, edges: canvasEdges },
    graph,
    layout,
    summary: summarizeNotebookGraph(graph, canvasNodes, canvasEdges, scope, selectedPath),
  };
}

export function buildNotebookGraph(notes: readonly NotebookNoteFact[], knownPathsInput?: ReadonlySet<string>): NotebookGraph {
  const historyPaths = new Set(notes
    .filter((note) => ["inventory-transaction", "inventory-operation"].includes(note.kind?.trim().toLowerCase() ?? ""))
    .map((note) => normalizePath(note.path)));
  const scopedNotes = notes.filter((note) => isDefaultScopePath(note.path) && !historyPaths.has(normalizePath(note.path)))
    .sort((a, b) => a.path.localeCompare(b.path));
  const nodesByPath = new Map<string, NotebookGraphNode>();
  const warnings = new Set<string>();
  // Pre-build the set of normalized note paths so the
  // missing-link warning check (`notesContainPath`) is O(1) instead of
  // an O(N) linear scan per link, which would make
  // `buildNotebookGraph` O(N+E*N) — at 5k notes with ~5 links each that
  // is a 2.5s pure-JS scan per call. With the Set lookup it is
  // O(N+E) — ~5ms for the same workload.
  const knownPaths = knownPathsInput ?? new Set(scopedNotes.map((note) => normalizePath(note.path)).filter(Boolean));

  for (const note of scopedNotes) {
    const path = normalizePath(note.path);
    if (!path) continue;
    const existing = nodesByPath.get(path);
    nodesByPath.set(path, {
      id: stableId("note", path),
      path,
      title: note.title?.trim() || titleFromPath(path),
      role: normalizeRole(note.role),
      state: normalizeState(note.state),
      tags: uniqueSorted(note.tags ?? []),
      referencedOnly: existing?.referencedOnly ?? false,
    });
  }

  const relations: NotebookGraphRelation[] = [];
  const bodyRelations: NotebookGraphRelation[] = [];
  for (const note of scopedNotes) {
    for (const warning of note.warnings ?? []) warnings.add(warning);
  }
  for (const note of scopedNotes) {
    const fromPath = normalizePath(note.path);
    if (!fromPath || !nodesByPath.has(fromPath)) continue;
    const add = (raw: string | NotebookGraphLink, kind: NotebookGraphRelationKind, reverse = false) => {
      const link = normalizeLink(raw);
      if (!link.path || link.path === fromPath || historyPaths.has(link.path) || !isDefaultScopePath(link.path)) return;
      if (link.ambiguous) {
        warnings.add(`Ambiguous note reference: ${link.title?.trim() || titleFromPath(link.path)}.`);
        return;
      }
      const label = relationLabel(kind, link);
      const missing = shouldWarnForMissing(kind, link.path) && !(knownPaths.has(link.path) || link.exists === true);
      ensureReferencedNode(nodesByPath, link, inferredRole(kind), missing);
      const from = reverse ? link.path : fromPath;
      const to = reverse ? fromPath : link.path;
      relations.push({ fromPath: from, toPath: to, kind, label, sourcePath: fromPath, ...(link.frontmatterKey ? { frontmatterKey: link.frontmatterKey } : {}) });
      // O(1) Set membership against the precomputed `knownPaths`.
      if (shouldWarnForMissing(kind, link.path) && !(knownPaths.has(link.path) || link.exists === true)) {
        warnings.add(`Missing linked note: ${link.path} (${label} link from ${fromPath}).`);
      }
    };

    const noteRole = normalizeRole(note.role);
    const parentRelationKind: NotebookGraphRelationKind = noteRole === "construct"
      ? "derivative"
      : noteRole === "report"
        ? "report"
        : "source";
    for (const parent of note.parents ?? []) add(parent, parentRelationKind, true);
    for (const source of [...(note.sources ?? []), ...(note.sourceLinks ?? [])]) add(source, "source", true);
    for (const report of note.reports ?? []) add(report, "report");
    for (const trace of note.traces ?? []) add(trace, "trace");
    for (const protein of note.proteins ?? []) add(protein, "protein");
    for (const artifact of note.artifacts ?? []) {
      const link = normalizeLink(artifact);
      const kind = artifactKind(link, "artifact");
      add(link, kind === "report" || kind === "trace" || kind === "protein" ? kind : "artifact");
    }
    for (const evidence of note.evidence ?? []) {
      const link = normalizeLink(evidence);
      add(link, artifactKind(link, "evidence"));
    }
    for (const reference of note.references ?? []) add(reference, "reference", true);
    for (const stock of note.stocks ?? []) add(stock, "stock");
    for (const plasmid of note.plasmidLinks ?? []) add(plasmid, "stock", true);
    for (const primer of note.primers ?? []) add(primer, "primer");
    for (const entryPart of note.entryParts ?? []) add(entryPart, "entry-part", true);
    for (const outputPart of note.outputParts ?? []) add(outputPart, "output-part");
    for (const childLevel of note.childLevels ?? []) add(childLevel, "child-level");
    for (const verification of note.verifications ?? []) add(verification, "verification", true);
    for (const builtAgainst of note.builtAgainst ?? []) add(builtAgainst, "verification");
    for (const raw of note.bodyLinks ?? []) {
      const link = normalizeLink(raw);
      if (!link.path || link.path === fromPath || historyPaths.has(link.path) || !isDefaultScopePath(link.path)) continue;
      // Body links have already been resolved to existing, in-scope Markdown
      // files by collectNotebookFacts. A target can still be absent from the
      // candidate fact set (for example a plain Primers.md note).
      ensureReferencedNode(nodesByPath, link, "note");
      bodyRelations.push({ fromPath, toPath: link.path, kind: "wikilink", label: "links to", sourcePath: fromPath });
    }
  }

  // A typed relation owns the pair even when its direction is reversed.
  const occupiedPairs = new Set(relations.map((relation) => relationPair(relation.fromPath, relation.toPath)));
  for (const relation of bodyRelations.sort(compareRelations)) {
    const pair = relationPair(relation.fromPath, relation.toPath);
    if (occupiedPairs.has(pair)) continue;
    occupiedPairs.add(pair);
    relations.push(relation);
  }

  const nodes = [...nodesByPath.values()].sort(compareGraphNodes);
  const dedupedRelations = dedupeRelations(relations).sort(compareRelations);
  return { nodes, relations: dedupedRelations, warnings: [...warnings].sort((a, b) => a.localeCompare(b)) };
}

export interface NotebookGraphPathChange {
  path: string;
  previous: NotebookNoteFact | null;
  next: NotebookNoteFact | null;
}

/** Rebuild only the changed paths and their direct referrers. The caller owns
 * the current fact map and applies the changes before calling this helper. */
export function applyNotebookGraphPathChanges(
  graph: NotebookGraph,
  facts: ReadonlyMap<string, NotebookNoteFact>,
  changes: readonly NotebookGraphPathChange[],
): NotebookGraph | null {
  if (changes.length === 0) return graph;
  const changedPaths = new Set(changes.map((change) => normalizePath(change.path)));
  const affectedPaths = new Set(changedPaths);
  for (const change of changes) {
    for (const fact of [change.previous, change.next]) {
      if (fact) for (const path of notebookReferencedPaths(fact)) affectedPaths.add(path);
    }
  }
  const largeDelta = Math.max(1, Math.ceil(graph.nodes.length * 0.1));
  if (affectedPaths.size > largeDelta) return null;
  const owners = new Set(changedPaths);
  for (const fact of facts.values()) {
    if (notebookReferencedPaths(fact).some((path) => affectedPaths.has(path))) owners.add(normalizePath(fact.path));
  }
  // Dense hubs can make a local rebuild larger than the complete graph.
  if (owners.size > largeDelta) return null;
  const localFacts = [...facts.values()]
    .filter((fact) => owners.has(normalizePath(fact.path)) || affectedPaths.has(normalizePath(fact.path)))
    .sort((a, b) => a.path.localeCompare(b.path));
  const local = buildNotebookGraph(localFacts, new Set(facts.keys()));
  const localNodes = new Map(local.nodes.map((node) => [node.path, node]));
  const nodes = graph.nodes.filter((node) => !affectedPaths.has(node.path));
  for (const path of affectedPaths) {
    const node = localNodes.get(path);
    if (node) nodes.push(node);
  }
  nodes.sort(compareGraphNodes);
  const relations = graph.relations.filter((relation) =>
    !changedPaths.has(relation.fromPath) && !changedPaths.has(relation.toPath));
  relations.push(...local.relations.filter((relation) =>
    changedPaths.has(relation.fromPath) || changedPaths.has(relation.toPath)));
  relations.sort(compareRelations);
  const belongsToOwner = (warning: string) => {
    const marker = " link from ";
    const start = warning.lastIndexOf(marker);
    return start >= 0 && owners.has(warning.slice(start + marker.length, -2));
  };
  const warnings = graph.warnings.filter((warning) => !belongsToOwner(warning));
  warnings.push(...local.warnings.filter(belongsToOwner));
  warnings.sort((a, b) => a.localeCompare(b));
  return { nodes, relations, warnings };
}

function notebookReferencedPaths(fact: NotebookNoteFact): string[] {
  const fields = ["parents", "artifacts", "evidence", "references", "sources", "sourceLinks",
    "reports", "traces", "proteins", "stocks", "plasmidLinks", "primers", "entryParts", "outputParts",
    "childLevels", "verifications", "builtAgainst", "bodyLinks"] as const;
  const paths: string[] = [];
  for (const field of fields) {
    for (const raw of fact[field] ?? []) {
      const path = normalizeLink(raw).path;
      if (path && isDefaultScopePath(path)) paths.push(path);
    }
  }
  return paths;
}

function relationPair(a: string, b: string): string {
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

export function layoutNotebookGraph(
  nodes: readonly NotebookGraphNode[],
  selectedPath: string | null = null,
): NotebookGraphLayoutNode[] {
  const grouped = [...nodes].sort(compareGraphNodes);
  const roleOrder = orderedValues(grouped.map((node) => node.role), ROLE_ORDER);
  const roleIndex = new Map(roleOrder.map((role, index) => [role, index]));
  const rowCounters = new Map<string, number>();

  return grouped.map((node) => {
    const stateRank = stateRankFor(node.state);
    const key = `${node.role}\u0000${node.state}`;
    const rowOffset = rowCounters.get(key) ?? 0;
    rowCounters.set(key, rowOffset + 1);
    const x = (roleIndex.get(node.role) ?? roleOrder.length) * COLUMN_GAP;
    const y = stateRank * ROW_GAP + rowOffset * (FILE_H + 40);
    return {
      id: node.id,
      path: node.path,
      title: notebookNodeTitle(node),
      role: node.role,
      state: node.state,
      selected: selectedPath === node.path,
      nodeType: isExternalUrl(node.path) ? "link" : "file",
      x,
      y,
      width: FILE_W,
      height: FILE_H,
    };
  });
}

function buildGroupHeaderNodes(layout: readonly NotebookGraphLayoutNode[]): JsonCanvasTextNode[] {
  const groups = new Map<string, NotebookGraphLayoutNode[]>();
  for (const node of layout) {
    const key = `${node.role}\u0000${node.state}`;
    const group = groups.get(key) ?? [];
    group.push(node);
    groups.set(key, group);
  }
  return [...groups.entries()].sort((a, b) => {
    const left = a[1][0];
    const right = b[1][0];
    return left.x - right.x || left.y - right.y || a[0].localeCompare(b[0]);
  }).map(([key, group]) => {
    const [role, state] = key.split("\u0000");
    const first = group[0];
    return textNode(
      stableId("group", key),
      `**${titleCase(role)}**\n${titleCase(state)} - ${group.length} item${group.length === 1 ? "" : "s"}`,
      first.x,
      first.y + HEADER_Y,
      GROUP_W,
      GROUP_H,
    );
  });
}

function buildWarningNodes(
  warnings: readonly string[],
  layout: readonly NotebookGraphLayoutNode[],
): JsonCanvasTextNode[] {
  if (warnings.length === 0) return [];
  const minY = layout.reduce((acc, node) => Math.min(acc, node.y), 0);
  return warnings.map((warning, index) => textNode(
    stableId("warning", warning),
    `**Missing link**\n\n${warning}`,
    WARNING_X,
    minY + index * (WARNING_H + 40),
    WARNING_W,
    WARNING_H,
  ));
}

function relationToCanvasEdge(
  relation: NotebookGraphRelation,
  index: number,
  nodesByPath: ReadonlyMap<string, NotebookGraphLayoutNode>,
): JsonCanvasEdge | null {
  const from = nodesByPath.get(relation.fromPath);
  const to = nodesByPath.get(relation.toPath);
  if (!from || !to) return null;
  const sameColumn = from.x === to.x;
  const horizontal = from.x < to.x;
  // Opposite anchors in one column route through intervening note cards and
  // hide the relationship label. Keep both anchors on the column's right
  // edge so Obsidian routes the curve outside those cards.
  const fromSide: JsonCanvasSide = sameColumn || horizontal ? "right" : "left";
  const toSide: JsonCanvasSide = sameColumn || !horizontal ? "right" : "left";
  return {
    id: stableId("edge", `${index}:${relation.fromPath}->${relation.toPath}:${relation.label}`),
    fromNode: from.id,
    toNode: to.id,
    fromSide,
    toSide,
    label: relation.label,
  };
}

function summarizeNotebookGraph(
  graph: NotebookGraph,
  canvasNodes: readonly JsonCanvasNode[],
  canvasEdges: readonly JsonCanvasEdge[],
  scope: "all" | "connected-component",
  selectedPath: string | null,
): NotebookGraphSummary {
  const roleCounts = new Map<string, number>();
  const stateCounts = new Map<string, number>();
  const relationCounts = new Map<string, number>();
  for (const node of graph.nodes) {
    roleCounts.set(node.role, (roleCounts.get(node.role) ?? 0) + 1);
    stateCounts.set(node.state, (stateCounts.get(node.state) ?? 0) + 1);
  }
  for (const relation of graph.relations) {
    relationCounts.set(relation.label, (relationCounts.get(relation.label) ?? 0) + 1);
  }
  return {
    scope,
    selectedPath,
    selectedComponentSize: selectedPath && graph.nodes.some((node) => node.path === selectedPath)
      ? graph.nodes.length
      : null,
    nodeCount: canvasNodes.length,
    fileNodeCount: canvasNodes.filter((node) => node.type === "file").length,
    edgeCount: canvasEdges.length,
    warningCount: graph.warnings.length,
    referencedOnlyCount: graph.nodes.filter((node) => node.referencedOnly).length,
    roleCounts: Object.fromEntries(roleCounts),
    stateCounts: Object.fromEntries(stateCounts),
    relationCounts: Object.fromEntries(relationCounts),
    warnings: [...graph.warnings],
  };
}

function resolveGraphPath(graph: NotebookGraph, raw: string | undefined): string | null {
  const key = graphLookupKey(raw ?? "");
  if (!key) return null;
  for (const node of graph.nodes) {
    const keys = [
      node.path,
      node.path.replace(/\.md$/i, ""),
      node.title,
      titleFromPath(node.path),
    ].map(graphLookupKey);
    if (keys.includes(key)) return node.path;
  }
  return null;
}

function selectNotebookGraphComponent(graph: NotebookGraph, selectedPath: string): NotebookGraph {
  const paths = new Set(graph.nodes.map((node) => node.path));
  if (!paths.has(selectedPath)) return graph;

  const adjacent = new Map<string, Set<string>>();
  for (const path of paths) adjacent.set(path, new Set());
  for (const relation of graph.relations) {
    if (!paths.has(relation.fromPath) || !paths.has(relation.toPath)) continue;
    adjacent.get(relation.fromPath)?.add(relation.toPath);
    adjacent.get(relation.toPath)?.add(relation.fromPath);
  }

  const included = new Set<string>();
  const queue = [selectedPath];
  for (let i = 0; i < queue.length; i++) {
    const path = queue[i];
    if (included.has(path)) continue;
    included.add(path);
    for (const next of adjacent.get(path) ?? []) {
      if (!included.has(next)) queue.push(next);
    }
  }

  return {
    nodes: graph.nodes.filter((node) => included.has(node.path)),
    relations: graph.relations.filter((relation) => included.has(relation.fromPath) && included.has(relation.toPath)),
    warnings: graph.warnings.filter((warning) => [...included].some((path) => warning.includes(path))),
  };
}

function ensureReferencedNode(
  nodesByPath: Map<string, NotebookGraphNode>,
  link: NotebookGraphLink,
  role: string,
  missing = false,
): void {
  const existing = nodesByPath.get(link.path);
  if (existing) {
    if (missing) {
      existing.missing = true;
    }
    return;
  }
  const title = link.title?.trim() || titleFromPath(link.path);
  nodesByPath.set(link.path, {
    id: stableId("note", link.path),
    path: link.path,
    title,
    role,
    state: "unknown",
    tags: [],
    referencedOnly: true,
    ...(missing ? { missing: true } : {}),
  });
}

function dedupeRelations(relations: readonly NotebookGraphRelation[]): NotebookGraphRelation[] {
  const seen = new Set<string>();
  const out: NotebookGraphRelation[] = [];
  for (const relation of relations) {
    const key = `${relation.fromPath}\u0000${relation.toPath}\u0000${relation.label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(relation);
  }
  return out;
}

function normalizeLink(raw: string | NotebookGraphLink): NotebookGraphLink {
  if (typeof raw === "string") return { path: normalizePath(raw) };
  return {
    ...raw,
    path: normalizePath(raw.path),
    title: raw.title?.trim() || undefined,
    label: raw.label?.trim() || undefined,
    kind: raw.kind?.trim() || undefined,
    ambiguous: raw.ambiguous === true,
  };
}

function normalizePath(raw: string): string {
  const clean = raw
    .trim()
    .replace(/^\[\[/, "")
    .replace(/\]\]$/, "")
    .split("|")[0]
    .split("#")[0]
    .replace(/^\/+/, "");
  if (!clean) return "";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(clean)) return clean;
  const basename = clean.split("/").pop() ?? clean;
  return /\.[^./\\]+$/.test(basename) ? clean : `${clean}.md`;
}

function relationLabel(kind: NotebookGraphRelationKind, link: NotebookGraphLink): string {
  if (link.label) return link.label;
  if (kind === "derivative") return "derivative";
  if (kind === "material") return "materials";
  if (kind === "stock") return "stocked as";
  if (kind === "primer") return "primer";
  if (kind === "entry-part") return "entry part";
  if (kind === "output-part") return "output part";
  if (kind === "child-level") return "child level";
  if (kind === "verification") return "verification";
  if (kind === "reference") return "references";
  return kind;
}

function artifactKind(link: NotebookGraphLink, fallback: NotebookGraphRelationKind): NotebookGraphRelationKind {
  const kind = link.kind?.toLowerCase();
  if (kind === "report" || kind === "trace" || kind === "protein" || kind === "material" || kind === "evidence") {
    return kind;
  }
  return fallback;
}

function inferredRole(kind: NotebookGraphRelationKind): string {
  if (kind === "derivative") return "construct";
  if (kind === "source") return "source";
  if (kind === "reference") return "source";
  if (kind === "material") return "material";
  if (kind === "stock") return "stock";
  if (kind === "primer") return "primer";
  if (kind === "entry-part" || kind === "output-part") return "part";
  if (kind === "child-level") return "assembly-level";
  if (kind === "verification") return "evidence";
  return kind;
}

function shouldWarnForMissing(kind: NotebookGraphRelationKind, path: string): boolean {
  if (isExternalUrl(path)) return false;
  return kind === "derivative"
    || kind === "source"
    || kind === "report"
    || kind === "trace"
    || kind === "artifact"
    || kind === "protein"
    || kind === "evidence"
    || kind === "material"
    || kind === "stock"
    || kind === "primer"
    || kind === "entry-part"
    || kind === "output-part"
    || kind === "child-level"
    || kind === "verification"
    || kind === "reference";
}

function normalizeRole(role: NotebookGraphRole | undefined): string {
  return (role?.trim().toLowerCase() || "note").replace(/\s+/g, "-");
}

function normalizeState(state: NotebookGraphState | undefined): string {
  return (state?.trim().toLowerCase() || "unknown").replace(/\s+/g, "-");
}

function orderedValues(values: readonly string[], preferred: readonly string[]): string[] {
  const unique = uniqueSorted(values);
  return [
    ...preferred.filter((value) => unique.includes(value)),
    ...unique.filter((value) => !preferred.includes(value)),
  ];
}

function stateRankFor(state: string): number {
  const index = STATE_ORDER.indexOf(state);
  return index >= 0 ? index : STATE_ORDER.length;
}

function compareGraphNodes(a: NotebookGraphNode, b: NotebookGraphNode): number {
  return roleRank(a.role) - roleRank(b.role)
    || stateRankFor(a.state) - stateRankFor(b.state)
    || a.title.localeCompare(b.title)
    || a.path.localeCompare(b.path);
}

function compareRelations(a: NotebookGraphRelation, b: NotebookGraphRelation): number {
  return a.fromPath.localeCompare(b.fromPath)
    || a.toPath.localeCompare(b.toPath)
    || a.label.localeCompare(b.label);
}

function roleRank(role: string): number {
  const index = ROLE_ORDER.indexOf(role);
  return index >= 0 ? index : ROLE_ORDER.length;
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

function titleFromPath(path: string): string {
  const basename = path.split("/").filter(Boolean).pop() ?? path;
  return basename.replace(/\.[^.]+$/, "");
}

function graphLookupKey(value: string): string {
  return value
    .trim()
    .replace(/^\[\[/, "")
    .replace(/\]\]$/, "")
    .split("|")[0]
    .replace(/\.md$/i, "")
    .split("/")
    .filter(Boolean)
    .pop()
    ?.toLowerCase() ?? "";
}

function titleCase(value: string): string {
  return value.replace(/(^|-)([a-z])/g, (_, prefix: string, char: string) => `${prefix ? " " : ""}${char.toUpperCase()}`);
}

function stableId(prefix: string, value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${prefix}-${(hash >>> 0).toString(36)}`;
}

function graphNodeToCanvasNode(node: NotebookGraphLayoutNode): JsonCanvasFileNode | JsonCanvasLinkNode {
  return node.nodeType === "link"
    ? linkNode(node.id, node.path, node.x, node.y, node.width, node.height)
    : fileNode(node.id, node.path, node.x, node.y, node.width, node.height);
}

function fileNode(
  id: string,
  file: string,
  x: number,
  y: number,
  width: number,
  height: number,
): JsonCanvasFileNode {
  return { id, type: "file", file, x, y, width, height };
}

function linkNode(
  id: string,
  url: string,
  x: number,
  y: number,
  width: number,
  height: number,
): JsonCanvasLinkNode {
  return { id, type: "link", url, x, y, width, height };
}

function textNode(
  id: string,
  text: string,
  x: number,
  y: number,
  width: number,
  height: number,
): JsonCanvasTextNode {
  return { id, type: "text", text, x, y, width, height };
}

function isExternalUrl(path: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(path);
}

/** Format a missing target once at the presentation boundary. */
export function notebookNodeTitle(node: { title: string; missing?: boolean }): string {
  return node.missing ? `Missing: ${node.title.replace(/^(?:Missing:\s*)+/i, "")}` : node.title;
}
