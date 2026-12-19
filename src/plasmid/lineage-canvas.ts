/**
 * lineage-canvas.ts - Pure graph and JSON Canvas builders for plasmid lineage.
 *
 * Inputs are plain note records. The builder parses structured parent metadata
 * and "Derived from [[...]]" prose links, then returns a root-left,
 * child-right JSON Canvas model. Missing parents are represented as warning
 * text nodes so the canvas remains auditable instead of silently dropping
 * unresolved provenance.
 */

import type {
  JsonCanvasData,
  JsonCanvasEdge,
  JsonCanvasFileNode,
  JsonCanvasNode,
  JsonCanvasTextNode,
} from "./cloning-canvas";
import {
  PARENT_KEYS,
  DERIVED_KEYS,
  readAllRelationFromKeys,
} from "../molbio-relation-keys";
import {
  buildVaultPathResolver,
  cleanVaultPathReference,
  unresolvedVaultPath,
  type VaultPathIdentityLookup,
  type VaultPathResolution,
} from "../vault-path-resolver";

/**
 * Frontmatter keys that contribute parent/derivation links to the lineage
 * graph. PARENT_KEYS handles the canonical lineage relation (`molbio-parent-notes`,
 * `parents`, `parent`, `molbio-parent-plasmid`, `molbio-parent-ids`); DERIVED_KEYS
 * handles construct-derivation pointers (`molbio-derived-from`, `derivedFrom`,
 * `derived`). Both feed into the same edge set because, for lineage rendering,
 * "parent" and "derived from" are the same relationship semantically.
 */
const LINEAGE_FRONTMATTER_KEYS: readonly string[] = [
  ...PARENT_KEYS,
  ...DERIVED_KEYS,
];

/** Regex alternation of every lineage key for body-text frontmatter scans. */
const LINEAGE_FRONTMATTER_KEY_RE = new RegExp(
  `^(${LINEAGE_FRONTMATTER_KEYS.map((k) => k.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")).join("|")}):\\s*(.*)$`,
);

export interface LineageCanvasNote {
  /** Vault-relative note path, e.g. "Plasmids/pUC19.md". */
  path: string;
  /** Optional canonical display name. Falls back to path basename without ".md". */
  name?: string;
  /** Optional raw markdown content used to parse frontmatter and prose links. */
  content?: string;
  /** Optional already-resolved parent note names or paths. */
  parents?: readonly string[];
  /** Optional parsed frontmatter from a caller that already has metadata cache output. */
  frontmatter?: Record<string, unknown>;
}

export interface BuildLineageCanvasInput {
  notes: readonly LineageCanvasNote[];
  /** Shared note-index identity lookup; note frontmatter IDs are also indexed locally. */
  identityLookup?: VaultPathIdentityLookup;
  /** Include plasmids with no parents and no children. Defaults to true for complete canvases. */
  includeOrphans?: boolean;
}

export interface LineageGraphNode {
  /** Display label; identity and graph joins use `path`. */
  name: string;
  /** Vault path, or the unresolved reference path for a warning node. */
  path: string;
  /** Parent path identities. */
  parents: string[];
  /** Child path identities. */
  children: string[];
  missing: boolean;
}

export interface LineageGraphEdge {
  /** Vault path identity of the parent (or unresolved warning reference). */
  parent: string;
  /** Vault path identity of the child. */
  child: string;
}

export interface LineageGraph {
  nodes: LineageGraphNode[];
  edges: LineageGraphEdge[];
  /** Vault path identities for unresolved parents. */
  missingParents: string[];
  warnings: string[];
}

export interface LineageCanvasLayoutNode {
  name: string;
  id: string;
  missing: boolean;
  path: string;
  depth: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LineageCanvasSummary {
  repairStatus: "clean" | "needs-repair";
  nodeCount: number;
  edgeCount: number;
  rootCount: number;
  orphanCount: number;
  orphanNames: string[];
  missingParentCount: number;
  missingParentNames: string[];
  cycleCount: number;
  cycleNames: string[];
  multiParentCount: number;
  maxDepth: number;
  warnings: string[];
}

export interface LineageCanvasBuildResult {
  canvas: JsonCanvasData;
  graph: LineageGraph;
  layout: LineageCanvasLayoutNode[];
  summary: LineageCanvasSummary;
}

const FILE_W = 360;
const FILE_H = 240;
const WARNING_W = 320;
const WARNING_H = 160;
const COLUMN_GAP = 500;
const ROW_GAP = 310;

/**
 * Build a JSON Canvas lineage model from note records. The returned canvas is
 * ready to stringify into an Obsidian `.canvas` file.
 */
export function buildLineageCanvas(input: BuildLineageCanvasInput): LineageCanvasBuildResult {
  const graph = buildLineageGraph(input.notes, input.identityLookup);
  const includeOrphans = input.includeOrphans ?? true;
  const included = includedLineagePaths(graph, includeOrphans);
  const layout = layoutLineageGraph(graph, included);
  const layoutByPath = new Map(layout.map((node) => [node.path, node]));
  const nodesByPath = new Map(graph.nodes.map((candidate) => [candidate.path, candidate]));
  const canvasNodes = layout.map((node): JsonCanvasNode => {
    if (node.missing) {
      const graphNode = graph.nodes.find((candidate) => candidate.path === node.path);
      return textNode(
        node.id,
        missingParentText(
          node.name,
          node.path,
          (graphNode?.children ?? []).map((childPath) => nodesByPath.get(childPath)?.name ?? childPath),
        ),
        node.x,
        node.y,
        node.width,
        node.height,
      );
    }
    return fileNode(node.id, node.path, node.x, node.y, node.width, node.height);
  });
  const canvasEdges = buildLineageCanvasEdges(graph.edges, layoutByPath);
  const canvas = { nodes: canvasNodes, edges: canvasEdges };

  return {
    canvas,
    graph,
    layout,
    summary: summarizeLineageCanvas(graph, included, layout, canvasEdges),
  };
}

export function buildLineageGraph(
  notes: readonly LineageCanvasNote[],
  identityLookup?: VaultPathIdentityLookup,
): LineageGraph {
  const nodesByPath = new Map<string, LineageGraphNode>();
  const localIdentities = identityLookupFromLineageNotes(notes);
  const pathResolver = buildVaultPathResolver(notes.map((note) => note.path), (reference) => [
    ...localIdentities(reference),
    ...(identityLookup?.(reference) ?? []),
  ]);
  const warnings = new Set<string>();

  for (const note of notes) {
    const name = noteDisplayName(note);
    const path = normalizeLineagePath(note.path);
    ensureGraphNode(nodesByPath, path, name, false);
  }

  for (const note of notes) {
    const childName = noteDisplayName(note);
    const childPath = normalizeLineagePath(note.path);
    const childNode = ensureGraphNode(nodesByPath, childPath, childName, false);
    const rawParents = extractLineageParentReferences(note);
    const wikiProtected = new Set(
      rawParents
        .filter((parent) => parent.includes("[["))
        .map((parent) => cleanVaultPathReference(parent).toLowerCase()),
    );
    const parents = rawParents.flatMap((rawParent) =>
      wikiProtected.has(cleanVaultPathReference(rawParent).toLowerCase())
        ? [rawParent]
        : expandResolvableLineageParentReference(rawParent, (target) => pathResolver.resolve(target)),
    );

    for (const rawParent of parents) {
      const resolution = pathResolver.resolve(rawParent);
      if (resolution === "ambiguous") {
        warnings.add(`Ambiguous lineage parent ${rawParent} in ${childPath}; use a vault path.`);
        continue;
      }
      const parentPath = normalizeLineagePath(
        resolution === "unresolved" ? unresolvedVaultPath(rawParent) : resolution,
      );
      const parentName = nodesByPath.get(parentPath)?.name || normalizeLineageName(rawParent);
      if (!parentPath || parentPath === childPath) continue;
      // MolBio writers can store machine source/provenance slugs in legacy
      // parent fields or prose. They describe how a note was created, not a
      // vault note. Keep real notes with these names, but do not manufacture
      // missing lineage nodes for unresolved MolBio labels.
      if (resolution === "unresolved" && /^molbio[-_]/i.test(parentName)
        && !isExplicitParentId(note, rawParent)) continue;
      const parentNode = ensureGraphNode(nodesByPath, parentPath, parentName, resolution === "unresolved");

      pushUnique(childNode.parents, parentPath);
      pushUnique(parentNode.children, childPath);
      if (parentNode.missing) {
        warnings.add(`Missing parent note: ${parentNode.path} (referenced by ${childName}).`);
      }
    }
  }

  const nodes = [...nodesByPath.values()].map((node) => ({
    ...node,
    parents: [...node.parents].sort((a, b) => a.localeCompare(b)),
    children: [...node.children].sort((a, b) => a.localeCompare(b)),
  }));
  nodes.sort((a, b) => a.path.localeCompare(b.path));

  const edges: LineageGraphEdge[] = [];
  for (const node of nodes) {
    for (const parent of node.parents) {
      edges.push({ parent, child: node.path });
    }
  }
  edges.sort((a, b) => `${a.parent}\u0000${a.child}`.localeCompare(`${b.parent}\u0000${b.child}`));
  const cyclePaths = findLineageCyclePaths(nodes);
  if (cyclePaths.length > 0) {
    const namesByPath = new Map(nodes.map((node) => [node.path, node.name]));
    warnings.add(`Lineage cycle detected involving ${cyclePaths.map((path) => namesByPath.get(path) ?? path).join(", ")}.`);
  }

  return {
    nodes,
    edges,
    missingParents: nodes.filter((node) => node.missing).map((node) => node.path),
    warnings: [...warnings].sort((a, b) => a.localeCompare(b)),
  };
}

export function extractLineageParents(note: LineageCanvasNote): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const reference of extractLineageParentReferences(note)) {
    const name = normalizeLineageName(reference);
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    names.push(name);
  }
  return names;
}

function hasMatchingWikiClose(value: string, openIndex: number): boolean {
  const closeIndex = value.indexOf("]]", openIndex + 2);
  if (closeIndex < 0) return false;
  const nextOpenIndex = value.indexOf("[[", openIndex + 2);
  return nextOpenIndex < 0 || closeIndex < nextOpenIndex;
}

/** Split a delimited list while keeping commas and semicolons inside `[[...]]` intact. */
function splitWikiAwareList(value: string): string[] {
  const out: string[] = [];
  let current = "";
  let inWiki = false;
  for (let i = 0; i < value.length; i++) {
    if (!inWiki && value[i] === "[" && value[i + 1] === "[" && hasMatchingWikiClose(value, i)) {
      if (current.trim().endsWith("]]")) {
        out.push(current.trim());
        current = "";
      }
      inWiki = true;
      current += "[[";
      i++;
      continue;
    }
    if (inWiki && value[i] === "]" && value[i + 1] === "]") {
      inWiki = false;
      current += "]]";
      i++;
      continue;
    }
    if (!inWiki && (value[i] === "," || value[i] === ";" || value[i] === "\n")) {
      if (current.trim()) out.push(current.trim());
      current = "";
      continue;
    }
    current += value[i];
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

/**
 * Split an unresolved non-wikilink parent reference on `,`, `;`, or newlines only
 * when at least one split part resolves to a vault note, leaving missing paths
 * with literal commas intact.
 */
export function expandResolvableLineageParentReference(
  rawParent: string,
  resolvePath: (target: string) => VaultPathResolution,
): string[] {
  if (
    !rawParent.includes("[[")
    && /[,;\n]/.test(rawParent)
    && resolvePath(rawParent) === "unresolved"
  ) {
    const splitParts = rawParent.split(/[,;\n]+/).map((part) => part.trim()).filter(Boolean);
    if (splitParts.length > 1 && splitParts.some((part) => resolvePath(part) !== "unresolved")) {
      return splitParts;
    }
  }
  return [rawParent];
}

/** Expand strings containing wikilinks while preserving single paths (including paths with commas). */
function expandLineageParentReferences(values: readonly string[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed) continue;
    const wikiLinks = [...trimmed.matchAll(/\[\[[^[\]]+\]\]/g)].map((match) => match[0]);
    if (wikiLinks.length > 0 && !/^\[\[[^[\]]+\]\]$/.test(trimmed)) {
      for (const part of splitWikiAwareList(trimmed)) {
        const partLinks = [...part.matchAll(/\[\[[^[\]]+\]\]/g)].map((match) => match[0]);
        if (partLinks.length > 1) out.push(...partLinks);
        else out.push(part);
      }
    } else {
      out.push(trimmed);
    }
  }
  return out;
}

/** Parent references before basename normalization, for path-based graph joins. */
export function extractLineageParentReferences(note: LineageCanvasNote): string[] {
  const parents: string[] = [];
  for (const parent of note.parents ?? []) parents.push(parent);
  // Read across the full lineage vocabulary (PARENT_KEYS + DERIVED_KEYS) so
  // notes carrying `parent`, `molbio-parent-plasmid`, `molbio-derived-from`,
  // etc. all contribute lineage edges.
  if (note.frontmatter) {
    parents.push(
      ...readAllRelationFromKeys(note.frontmatter, LINEAGE_FRONTMATTER_KEYS),
    );
  }
  if (note.content) {
    parents.push(...readParentNotesFromFrontmatterBlock(note.content));
    parents.push(...readDerivedFromLinks(note.content));
  }
  return expandLineageParentReferences(parents);
}

/** Keep the assertion's key separate from the parent endpoint. */
export function extractLineageParentAssertions(note: LineageCanvasNote): Array<{ reference: string; frontmatterKey?: string }> {
  const assertions: Array<{ reference: string; frontmatterKey?: string }> = [];
  for (const key of LINEAGE_FRONTMATTER_KEYS) {
    for (const reference of expandLineageParentReferences(readAllRelationFromKeys(note.frontmatter ?? {}, [key]))) {
      assertions.push({ reference, frontmatterKey: key });
    }
  }
  const known = new Set(assertions.map((assertion) => assertion.reference));
  for (const reference of extractLineageParentReferences(note)) {
    if (!known.has(reference)) assertions.push({ reference });
  }
  return assertions;
}

/**
 * Frontmatter-only fast path for the lineage walker.
 *
 * Returns parents resolvable from the (caller-supplied) frontmatter alone,
 * skipping the body. The lineage walker uses this to decide whether it
 * needs a `cachedRead` at all: when the frontmatter resolves at least one
 * parent, the body adds no NEW edges that aren't already implied by the
 * frontmatter projection (the body-text scanner only re-parses YAML keys
 * the metadata cache already projected).
 *
 * Caveat: a note that carries lineage ONLY in body prose ("Derived from
 * [[X]]" with no frontmatter key) will return [] here. The caller MUST
 * fall back to `extractLineageParentsFromBody` for such notes.
 *
 * Inputs:
 *   - `parents`: any already-resolved parent strings the caller wants to
 *     fold in (the legacy `LineageCanvasNote.parents` channel). Pass `[]`
 *     when there are no caller-supplied parents.
 *   - `frontmatter`: the projected frontmatter from `metadataCache`.
 */
export function extractLineageParentsFromFrontmatter(
  parents: readonly string[],
  frontmatter: Record<string, unknown> | null | undefined,
): string[] {
  const all: string[] = [];
  for (const parent of parents) all.push(parent);
  if (frontmatter) {
    all.push(...readAllRelationFromKeys(frontmatter, LINEAGE_FRONTMATTER_KEYS));
  }
  return dedupeAndNormalize(expandLineageParentReferences(all));
}

/**
 * Body-aware fallback for the lineage walker.
 *
 * Same parser as `extractLineageParents` but with the body kept separate
 * from the frontmatter so the walker can pass them in independently
 * (the body comes from a cached body read; the frontmatter comes from
 * `metadataCache.getFileCache`).
 */
export function extractLineageParentsFromBody(
  parents: readonly string[],
  frontmatter: Record<string, unknown> | null | undefined,
  content: string,
): string[] {
  const all: string[] = [];
  for (const parent of parents) all.push(parent);
  if (frontmatter) {
    all.push(...readAllRelationFromKeys(frontmatter, LINEAGE_FRONTMATTER_KEYS));
  }
  if (content) {
    all.push(...readParentNotesFromFrontmatterBlock(content));
    all.push(...readDerivedFromLinks(content));
  }
  return dedupeAndNormalize(expandLineageParentReferences(all));
}

function dedupeAndNormalize(parents: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const parent of parents) {
    const reference = cleanVaultPathReference(parent);
    const key = reference.toLowerCase();
    if (!reference || seen.has(key)) continue;
    seen.add(key);
    out.push(reference);
  }
  return out;
}

export function normalizeLineageName(raw: string): string {
  const cleaned = cleanVaultPathReference(raw);
  return cleaned
    .replace(/\.md$/i, "")
    .split("/")
    .filter(Boolean)
    .pop()
    ?.trim() ?? "";
}

function identityLookupFromLineageNotes(notes: readonly LineageCanvasNote[]): VaultPathIdentityLookup {
  const pathsById = new Map<string, Set<string>>();
  for (const note of notes) {
    const frontmatter = note.frontmatter;
    if (!frontmatter) continue;
    const values = [frontmatter.molbio_id, frontmatter["molbio-id"]];
    if (String(frontmatter["molbio-kind"] ?? "").trim().toLowerCase() === "inventory") {
      values.push(frontmatter.id, frontmatter.inventoryId, frontmatter["inventory-id"], frontmatter.inventory_id, frontmatter.uid);
    }
    for (const value of values) {
      const candidates = Array.isArray(value) ? value : [value];
      for (const candidate of candidates) {
        if (typeof candidate !== "string" || !candidate.trim()) continue;
        const key = candidate.trim().toLocaleLowerCase();
        const paths = pathsById.get(key) ?? new Set<string>();
        paths.add(note.path);
        pathsById.set(key, paths);
      }
    }
  }
  return (reference) => [...(pathsById.get(reference.trim().toLocaleLowerCase()) ?? [])];
}

function isExplicitParentId(note: LineageCanvasNote, reference: string): boolean {
  if (!note.frontmatter) return false;
  const key = cleanVaultPathReference(reference).toLocaleLowerCase();
  return readAllRelationFromKeys(note.frontmatter, ["molbio-parent-ids"])
    .some((candidate) => cleanVaultPathReference(candidate).toLocaleLowerCase() === key);
}

function includedLineagePaths(graph: LineageGraph, includeOrphans: boolean): Set<string> {
  const included = new Set<string>();
  for (const node of graph.nodes) {
    const linked = node.parents.length > 0 || node.children.length > 0 || node.missing;
    if (includeOrphans || linked) included.add(node.path);
  }
  return included;
}

function layoutLineageGraph(graph: LineageGraph, included: Set<string>): LineageCanvasLayoutNode[] {
  const graphByPath = new Map(graph.nodes.map((node) => [node.path, node]));
  const nodeIdByPath = allocateNodeIds([...included].sort((a, b) => a.localeCompare(b)));
  const depthByPath = computeDepths(graphByPath, included);
  const pathsByDepth = new Map<number, string[]>();

  for (const path of included) {
    const depth = depthByPath.get(path) ?? 0;
    const group = pathsByDepth.get(depth) ?? [];
    group.push(path);
    pathsByDepth.set(depth, group);
  }

  const layout: LineageCanvasLayoutNode[] = [];
  const yByPath = new Map<string, number>();
  const maxDepth = Math.max(0, ...depthByPath.values());
  for (let depth = 0; depth <= maxDepth; depth++) {
    const paths = pathsByDepth.get(depth) ?? [];
    paths.sort((a, b) => compareByParentY(a, b, graphByPath, yByPath));
    paths.forEach((path, row) => {
      const node = graphByPath.get(path);
      if (!node) return;
      const missing = node.missing;
      const width = missing ? WARNING_W : FILE_W;
      const height = missing ? WARNING_H : FILE_H;
      const y = row * ROW_GAP;
      yByPath.set(path, y);
      layout.push({
        name: node.name,
        id: nodeIdByPath.get(path) ?? uniqueSlug(path),
        missing,
        path,
        depth,
        x: depth * COLUMN_GAP,
        y,
        width,
        height,
      });
    });
  }

  return layout.sort((a, b) => a.depth - b.depth || a.y - b.y || a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
}

function computeDepths(
  graphByPath: Map<string, LineageGraphNode>,
  included: Set<string>,
): Map<string, number> {
  const memo = new Map<string, number>();

  const depthFor = (path: string, stack: Set<string>): number => {
    const cached = memo.get(path);
    if (cached != null) return cached;
    if (stack.has(path)) {
      memo.set(path, 0);
      return 0;
    }

    const node = graphByPath.get(path);
    if (!node) {
      memo.set(path, 0);
      return 0;
    }
    const parentPaths = node.parents.filter((parent) => included.has(parent));
    if (parentPaths.length === 0) {
      memo.set(path, 0);
      return 0;
    }

    const nextStack = new Set(stack);
    nextStack.add(path);
    let maxParentDepth = 0;
    for (const parentPath of parentPaths) {
      maxParentDepth = Math.max(maxParentDepth, depthFor(parentPath, nextStack));
    }
    const depth = maxParentDepth + 1;
    memo.set(path, depth);
    return depth;
  };

  for (const path of included) depthFor(path, new Set());
  return memo;
}

function compareByParentY(
  a: string,
  b: string,
  graphByPath: Map<string, LineageGraphNode>,
  yByPath: Map<string, number>,
): number {
  const ay = averageParentY(graphByPath.get(a), yByPath);
  const by = averageParentY(graphByPath.get(b), yByPath);
  if (ay != null && by != null && ay !== by) return ay - by;
  if (ay != null && by == null) return -1;
  if (ay == null && by != null) return 1;
  return a.localeCompare(b);
}

function averageParentY(node: LineageGraphNode | undefined, yByPath: Map<string, number>): number | null {
  if (!node) return null;
  const ys = node.parents
    .map((parent) => yByPath.get(parent))
    .filter((value): value is number => value != null);
  if (ys.length === 0) return null;
  return ys.reduce((sum, value) => sum + value, 0) / ys.length;
}

function buildLineageCanvasEdges(
  graphEdges: readonly LineageGraphEdge[],
  layoutByPath: Map<string, LineageCanvasLayoutNode>,
): JsonCanvasEdge[] {
  const usedIds = new Set<string>();
  const edges: JsonCanvasEdge[] = [];
  for (const graphEdge of graphEdges) {
    const from = layoutByPath.get(graphEdge.parent);
    const to = layoutByPath.get(graphEdge.child);
    if (!from || !to) continue;
    const leftToRight = from.x <= to.x;
    const id = uniqueId(`e-${from.id}-${to.id}`, usedIds);
    edges.push({
      id,
      fromNode: from.id,
      toNode: to.id,
      fromSide: leftToRight ? "right" : "left",
      toSide: leftToRight ? "left" : "right",
      label: "derived",
    });
  }
  return edges;
}

function summarizeLineageCanvas(
  graph: LineageGraph,
  included: Set<string>,
  layout: readonly LineageCanvasLayoutNode[],
  edges: readonly JsonCanvasEdge[],
): LineageCanvasSummary {
  const graphByPath = new Map(graph.nodes.map((node) => [node.path, node]));
  let rootCount = 0;
  let orphanCount = 0;
  const orphanNames: string[] = [];
  let multiParentCount = 0;

  for (const path of included) {
    const node = graphByPath.get(path);
    if (!node) continue;
    const includedParents = node.parents.filter((parent) => included.has(parent));
    const includedChildren = node.children.filter((child) => included.has(child));
    if (includedParents.length === 0) rootCount++;
    if (!node.missing && includedParents.length === 0 && includedChildren.length === 0) {
      orphanCount++;
      orphanNames.push(node.name);
    }
    if (includedParents.length > 1) multiParentCount++;
  }

  orphanNames.sort((a, b) => a.localeCompare(b));
  const missingParentNames = graph.missingParents
    .filter((path) => included.has(path))
    .map((path) => graphByPath.get(path)?.name ?? path)
    .sort((a, b) => a.localeCompare(b));
  const cycleNames = findLineageCyclePaths(graph.nodes)
    .filter((path) => included.has(path))
    .map((path) => graphByPath.get(path)?.name ?? path)
    .sort((a, b) => a.localeCompare(b));
  const maxDepth = layout.length > 0
    ? Math.max(...layout.map((node) => node.depth)) + 1
    : 0;

  return {
    repairStatus: missingParentNames.length > 0 || cycleNames.length > 0 ? "needs-repair" : "clean",
    nodeCount: layout.length,
    edgeCount: edges.length,
    rootCount,
    orphanCount,
    orphanNames,
    missingParentCount: missingParentNames.length,
    missingParentNames,
    cycleCount: cycleNames.length,
    cycleNames,
    multiParentCount,
    maxDepth,
    warnings: graph.warnings,
  };
}

function findLineageCyclePaths(nodes: readonly LineageGraphNode[]): string[] {
  const byPath = new Map(nodes.map((node) => [node.path, node]));
  const visited = new Set<string>();
  const inStack = new Set<string>();
  const stack: string[] = [];
  const cyclePaths = new Set<string>();

  const visit = (path: string) => {
    if (inStack.has(path)) {
      const index = stack.indexOf(path);
      for (const cyclePath of index >= 0 ? stack.slice(index) : [path]) cyclePaths.add(cyclePath);
      return;
    }
    if (visited.has(path)) return;
    visited.add(path);
    inStack.add(path);
    stack.push(path);
    const node = byPath.get(path);
    for (const childPath of node?.children ?? []) {
      if (byPath.has(childPath)) visit(childPath);
    }
    stack.pop();
    inStack.delete(path);
  };

  for (const node of nodes) visit(node.path);
  return [...cyclePaths].sort((a, b) => a.localeCompare(b));
}

function noteDisplayName(note: LineageCanvasNote): string {
  const explicit = note.name?.trim();
  if (explicit) return explicit;
  return normalizeLineageName(note.path) || note.path.trim();
}

function ensureGraphNode(
  nodesByPath: Map<string, LineageGraphNode>,
  path: string,
  name: string,
  missing: boolean,
): LineageGraphNode {
  const existing = nodesByPath.get(path);
  if (existing) {
    if (!missing) {
      existing.name = name;
      existing.missing = false;
    }
    return existing;
  }
  const node: LineageGraphNode = {
    name,
    path,
    parents: [],
    children: [],
    missing,
  };
  nodesByPath.set(path, node);
  return node;
}

function normalizeLineagePath(path: string): string {
  return (path ?? "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

function readParentNotesFromMetadata(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item));
  if (typeof value === "string") return parseYamlScalarOrList(value);
  return [];
}

function readParentNotesFromFrontmatterBlock(content: string): string[] {
  const normalized = content.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines[0]?.trim() !== "---") return [];

  const out: string[] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "---") break;
    // Match any lineage key (PARENT_KEYS + DERIVED_KEYS) so this body-text
    // scanner stays consistent with the metadata-cache reader. Used as a
    // fallback for notes that don't have their frontmatter pre-parsed.
    const match = line.match(LINEAGE_FRONTMATTER_KEY_RE);
    if (!match) continue;

    const inline = match[2].trim();
    if (inline) {
      out.push(...parseYamlScalarOrList(inline));
      continue;
    }

    for (let j = i + 1; j < lines.length; j++) {
      const listLine = lines[j];
      if (listLine.trim() === "---") break;
      if (/^\S/.test(listLine)) break;
      const item = listLine.match(/^\s*-\s*(.*)$/);
      if (item) out.push(stripYamlQuote(item[1].trim()));
    }
  }
  return out;
}

function readDerivedFromLinks(content: string): string[] {
  const out: string[] = [];
  const derivedRegex = /Derived from \[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g;
  for (const match of content.matchAll(derivedRegex)) {
    out.push(match[1]);
  }
  return out;
}

function parseYamlScalarOrList(value: string): string[] {
  const trimmed = value.trim();
  if (!trimmed) return [];
  const isBareWikilink = trimmed.startsWith("[[") && !trimmed.startsWith("[[[");
  if (!isBareWikilink && trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    const items: string[] = [];
    let current = "";
    let quote: "\"" | "'" | null = null;
    let inWiki = false;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (quote) {
        if (quote === "\"" && ch === "\\" && i + 1 < inner.length) {
          current += ch + inner[i + 1];
          i++;
          continue;
        }
        if (quote === "'" && ch === "'" && inner[i + 1] === "'") {
          current += "''";
          i++;
          continue;
        }
        if (ch === quote) quote = null;
        current += ch;
        continue;
      }
      if ((ch === "\"" || ch === "'") && current.trim().length === 0) {
        quote = ch;
        current += ch;
        continue;
      }
      if (!inWiki && ch === "[" && inner[i + 1] === "[" && hasMatchingWikiClose(inner, i)) {
        inWiki = true;
        current += "[[";
        i++;
        continue;
      }
      if (inWiki && ch === "]" && inner[i + 1] === "]") {
        inWiki = false;
        current += "]]";
        i++;
        continue;
      }
      if (!inWiki && ch === ",") {
        const item = stripYamlQuote(current.trim());
        if (item) items.push(item);
        current = "";
        continue;
      }
      current += ch;
    }
    const last = stripYamlQuote(current.trim());
    if (last) items.push(last);
    return items;
  }
  return [stripYamlQuote(trimmed)];
}

function stripYamlQuote(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith("\"") && trimmed.endsWith("\""))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function pushUnique(values: string[], value: string): void {
  if (!values.includes(value)) values.push(value);
}

function allocateNodeIds(names: readonly string[]): Map<string, string> {
  const used = new Set<string>();
  const out = new Map<string, string>();
  for (const name of names) {
    out.set(name, uniqueId(`lineage-${uniqueSlug(name)}`, used));
  }
  return out;
}

function uniqueId(base: string, used: Set<string>): string {
  let id = base || "lineage-node";
  let suffix = 2;
  while (used.has(id)) {
    id = `${base}-${suffix}`;
    suffix++;
  }
  used.add(id);
  return id;
}

function uniqueSlug(value: string): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "node";
}

function missingParentText(name: string, path: string, children: readonly string[]): string {
  const childText = children.length > 0 ? children.join(", ") : "unknown child";
  return [
    "**Missing parent**",
    "",
    `Parent note: [[${path}]] (${name})`,
    `Referenced by: ${childText}`,
    "",
    "Add or rename the parent note to repair lineage.",
  ].join("\n");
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
