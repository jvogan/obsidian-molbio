/**
 * graph-rag-lite.ts — Five retrieval modes over the typed MolBio graph.
 *
 * An agent that wants to ground an answer in the vault
 * shouldn't have to know which sub-graph (lineage, provenance, conflicts)
 * to query — just say "give me what's relevant here." This module is the
 * dispatcher. Each mode returns:
 *
 *   - `facts`   — mode-specific structured payload (typed at the call site)
 *   - `citations` — concrete sourcePath references the agent can cite
 *   - `summary` — short human-readable summary of what's in `facts`
 *
 * Modes:
 *   - `local`     — focal note's frontmatter + direct typed edges
 *   - `lineage`   — ancestor chain via molbio-parent-notes (depth-bounded)
 *   - `workflow`  — operation reports + provenance events on the path
 *   - `global`    — vault-wide aggregates (kinds, recent ops, conflicts)
 *   - `conflicts` — find_conflicts result sliced by the focal path
 *
 * No LLM is bundled. The output is a JSON pack designed to be the
 * input/context to a calling agent's own model. Both the Graph Index
 * and Conflicts Index back the read path so 2nd-call latency stays low.
 */
import type { App } from "obsidian";
import { graphIndex } from "./molbio-graph-index";
import { conflictsIndex } from "./conflicts-index";
import {
  buildConnectionsViewFromVaultFacts,
  type ConnectionsVaultFacts,
  type ProvenanceEvent,
} from "./connections-vault-facts";
import {
  extractLineageParentAssertions,
} from "./plasmid/lineage-canvas";
import { buildVaultPathResolver } from "./vault-path-resolver";
import type { VaultFactsPerFileCache } from "./vault-facts-per-file-cache";

export const GRAPH_RAG_MODES = [
  "local",
  "lineage",
  "workflow",
  "global",
  "conflicts",
] as const;
export type GraphRagMode = (typeof GRAPH_RAG_MODES)[number];

export interface GraphRagLiteInput {
  mode: GraphRagMode;
  /** Focal note path. Required for local/lineage/workflow/conflicts. */
  path?: string;
  /** Max hops for lineage/workflow walks. Defaults are mode-specific. */
  depth?: number;
  /** Max items per facet (recent ops, conflict rows, etc.). Defaults to 20. */
  limit?: number;
}

export interface GraphRagCitation {
  sourcePath: string;
  /** Optional relation chip ("parent", "derived-from", "conflict", …). */
  relation?: string;
  /** Frontmatter key that produced the link, if typed-edge. */
  frontmatterKey?: string;
  /** Short snippet the agent can quote — keep under 200 chars. */
  excerpt?: string;
}

export interface GraphRagLiteResult {
  mode: GraphRagMode;
  /** Echoed input.path for modes that take one. */
  target?: string;
  /** Mode-specific structured payload. Shape varies by `mode`. */
  facts: Record<string, unknown>;
  citations: GraphRagCitation[];
  /** Short human-readable summary suitable for an activity-log entry. */
  summary: string;
}

const DEFAULT_LIMIT = 20;

export async function buildGraphRagLite(
  app: App,
  input: GraphRagLiteInput,
  /** Retained for caller compatibility; retrieval uses only the committed generation. */
  _cache?: VaultFactsPerFileCache,
): Promise<GraphRagLiteResult> {
  if (!input || typeof input !== "object") {
    throw new Error("graph_rag_lite: input must be an object");
  }
  if (!GRAPH_RAG_MODES.includes(input.mode)) {
    throw new Error(
      `graph_rag_lite: mode must be one of ${GRAPH_RAG_MODES.join("|")} (got ${String(input.mode)})`,
    );
  }
  const limit = sanitizeLimit(input.limit);
  const committed = await graphIndex.getOrInit(app);
  // Materialize lazy graph facets together before a mode can await another
  // index (global/conflicts). A later delta must not change half of this pack.
  const facts: ConnectionsVaultFacts = { ...committed, sourceNotes: committed.sourceNotes };
  switch (input.mode) {
    case "local":     return buildLocal(app, facts, input, limit);
    case "lineage":   return buildLineage(facts, input, limit);
    case "workflow":  return buildWorkflow(app, facts, input, limit);
    case "global":    return buildGlobal(app, facts, limit);
    case "conflicts": return buildConflicts(app, input, limit);
  }
}

function sanitizeLimit(raw: number | undefined): number {
  if (!Number.isFinite(raw)) return DEFAULT_LIMIT;
  const n = Math.trunc(raw as number);
  if (n < 1) return 1;
  if (n > 200) return 200;
  return n;
}

function requirePath(input: GraphRagLiteInput): string {
  if (typeof input.path !== "string" || !input.path.trim()) {
    throw new Error(`graph_rag_lite: mode '${input.mode}' requires a path`);
  }
  return input.path.trim();
}

// ── local ──────────────────────────────────────────────────────────────
// Focal note's frontmatter projection (molbio-* keys) + depth-1
// typed edges. Cite only edges whose source carries assertion evidence.

async function buildLocal(
  app: App,
  facts: ConnectionsVaultFacts,
  input: GraphRagLiteInput,
  limit: number,
): Promise<GraphRagLiteResult> {
  const path = requirePath(input);
  const view = buildConnectionsViewFromVaultFacts(facts, path, 1);
  const fm = (facts.sourceNotes ?? facts.lineageNotes).find((note) => note.path === path)?.frontmatter ?? null;
  const frontmatter = projectMolBioFrontmatter(fm);

  const idToPath = new Map<string, string>();
  const idToDepth = new Map<string, number>();
  for (const n of view.nodes) {
    idToPath.set(n.id, n.path);
    idToDepth.set(n.id, n.depth);
  }

  // Only edges incident to the focal note (depth 0) belong
  // in `directEdges`; sibling-to-sibling edges (both endpoints at depth 1)
  // are excluded. The lookup map is O(1) per edge, where a
  // view.nodes.find(...) inside the predicate would be O(E·N).
  const directEdges = view.edges
    .filter((e) => {
      const fromDepth = idToDepth.get(e.fromId) ?? 999;
      const toDepth = idToDepth.get(e.toId) ?? 999;
      return fromDepth === 0 || toDepth === 0;
    })
    .slice(0, limit);

  const citations: GraphRagCitation[] = directEdges.filter((e) => e.evidence?.sourceFile).map((e) => ({
    sourcePath: e.evidence!.sourceFile,
    relation: e.relation,
    frontmatterKey: e.evidence?.frontmatterKey,
  }));

  const neighbors = view.nodes
    .filter((n) => n.depth === 1)
    .slice(0, limit)
    .map((n) => ({
      path: n.path,
      title: n.title,
      role: n.role,
      sources: [...n.sources],
    }));

  return {
    mode: "local",
    target: path,
    facts: {
      path,
      frontmatter,
      directEdges: directEdges.map((e) => ({
        fromPath: idToPath.get(e.fromId) ?? e.fromId,
        toPath: idToPath.get(e.toId) ?? e.toId,
        relation: e.relation,
        source: e.source,
        assertedBy: e.evidence?.sourceFile,
        frontmatterKey: e.evidence?.frontmatterKey,
      })),
      neighbors,
    },
    citations,
    summary: `Local context for ${path}: ${neighbors.length} direct neighbors, ${directEdges.length} typed edges`,
  };
}

// ── lineage ────────────────────────────────────────────────────────────
// Walk molbio-parent-notes recursively. Ancestors carry frontmatter +
// molbio-kind. Citations are the parent edge for each step.

async function buildLineage(
  facts: ConnectionsVaultFacts,
  input: GraphRagLiteInput,
  limit: number,
): Promise<GraphRagLiteResult> {
  const path = requirePath(input);
  const maxDepth = clampDepth(input.depth ?? 5, 1, 20);
  const notes = new Map((facts.sourceNotes ?? facts.lineageNotes).map((note) => [note.path, note]));
  const resolver = facts.pathResolver ?? buildVaultPathResolver([...notes.keys()]);
  const visited = new Set<string>();
  const chain: Array<{ path: string; depth: number; kind: string | undefined; frontmatter: Record<string, unknown> }> = [];
  const citations: GraphRagCitation[] = [];
  const queue = [{ path, depth: 0 }];
  while (queue.length && chain.length < limit) {
    const { path: cur, depth } = queue.shift()!;
    if (visited.has(cur) || depth > maxDepth) continue;
    visited.add(cur);
    const note = notes.get(cur);
    const fm = note?.frontmatter;
    chain.push({ path: cur, depth, kind: typeof fm?.["molbio-kind"] === "string" ? fm["molbio-kind"] : undefined,
      frontmatter: projectMolBioFrontmatter(fm ?? null) });
    if (!note || depth === maxDepth) continue;
    const seen = new Set<string>();
    for (const assertion of extractLineageParentAssertions(note)) {
      const parent = resolver.resolve(assertion.reference);
      if (parent === "unresolved" || parent === "ambiguous" || parent === cur || seen.has(parent)) continue;
      seen.add(parent);
      queue.push({ path: parent, depth: depth + 1 });
      citations.push({ sourcePath: cur, relation: "lineage-parent", frontmatterKey: assertion.frontmatterKey });
    }
  }
  return { mode: "lineage", target: path, facts: { path, maxDepth, chain }, citations,
    summary: `Lineage of ${path}: ${chain.length} ancestor(s) within depth ${maxDepth}` };
}

// ── workflow ───────────────────────────────────────────────────────────
// Provenance events involving the focal note. Surfaces the operation
// chain (create → digest → ligation → verify → …) plus any linked
// operation-report paths.

/**
 * The workflow-mode event-touch test.
 *
 * An event touches the target when its `notePath` equals the path or the
 * path appears in its `artifacts` list. The `ProvenanceEvent` shape in this codebase
 * (see `connections-vault-facts.ts::ProvenanceEvent`) carries
 * `notePath` (required) and `artifacts` (optional) — there is no
 * `outputs` / `source.path` / explicit edge endpoint field, so we match
 * on the two fields we actually have.
 *
 * If the projection grows fields like `outputs` or `source.path`,
 * extend this matcher; the connections-vault-facts.ts collector and the
 * notebook-provenance-timeline.ts projection are the canonical
 * authorities for the event shape.
 */
function eventTouchesTarget(event: ProvenanceEvent, path: string): boolean {
  if (event.notePath === path) return true;
  if (event.artifacts && event.artifacts.includes(path)) return true;
  return false;
}

async function buildWorkflow(
  _app: App,
  facts: ConnectionsVaultFacts,
  input: GraphRagLiteInput,
  limit: number,
): Promise<GraphRagLiteResult> {
  const path = requirePath(input);
  const events: ProvenanceEvent[] = facts.provenanceEvents
    .filter((e) => eventTouchesTarget(e, path))
    .slice()
    .sort((a, b) => a.timestamp - b.timestamp);

  const trimmed = events.slice(-limit);
  const citations: GraphRagCitation[] = [];
  for (const e of trimmed) {
    if (e.artifacts && e.artifacts.length > 0) {
      for (const art of e.artifacts) {
        citations.push({
          sourcePath: e.notePath,
          relation: e.kind,
          excerpt: e.summary?.slice(0, 200),
        });
      }
    }
  }

  return {
    mode: "workflow",
    target: path,
    facts: {
      path,
      eventCount: trimmed.length,
      events: trimmed.map((e) => ({
        id: e.id,
        timestamp: e.timestamp,
        kind: e.kind,
        actor: e.actor,
        summary: e.summary,
        artifacts: e.artifacts ? [...e.artifacts] : [],
        // A calendar-day event, or one rebuilt from note properties, says so.
        ...(e.dateOnly ? { dateOnly: e.dateOnly } : {}),
        ...(e.source ? { source: e.source } : {}),
      })),
    },
    citations,
    summary: `Workflow for ${path}: ${trimmed.length} event(s)`,
  };
}

// ── global ─────────────────────────────────────────────────────────────
// Vault-wide aggregates: kind distribution, recent operations, conflict
// counts, top-degree nodes. Useful as a "what's in this vault?" probe.

async function buildGlobal(
  app: App,
  facts: ConnectionsVaultFacts,
  limit: number,
): Promise<GraphRagLiteResult> {
  const files = facts.sourceNotes ?? facts.lineageNotes;
  // Pull `molbio-kind` counts off the already-collected
  // `facts.lineageNotes` frontmatter snapshots (and the notebook graph's
  // node roles for non-lineage typed notes), rather than walking the
  // full vault re-fetching every file's metadataCache cache and duplicating
  // the work `graphIndex` has already done. Also normalize the kind
  // string (`.toLowerCase()`) so "Plasmid" and "plasmid" land in the
  // same bucket instead of inflating the distribution into two slivers.
  const kindCounts = new Map<string, number>();
  const countedPaths = new Set<string>();
  for (const note of facts.sourceNotes ?? facts.lineageNotes) {
    const fm = note.frontmatter;
    const raw = fm && typeof (fm)["molbio-kind"] === "string"
      ? ((fm)["molbio-kind"])
      : "";
    const kind = raw.trim().toLowerCase() || "(untagged)";
    kindCounts.set(kind, (kindCounts.get(kind) ?? 0) + 1);
    countedPaths.add(note.path);
  }
  // Pick up notebookGraph nodes that aren't in lineageNotes (e.g. primers,
  // inventory items, operation reports). Use the typed `role` as the kind
  // proxy when frontmatter isn't already projected on the lineage side.
  if (!facts.sourceNotes && facts.notebookGraph) {
    for (const node of facts.notebookGraph.nodes) {
      if (countedPaths.has(node.path)) continue;
      const role = (node.role || "").trim().toLowerCase() || "(untagged)";
      kindCounts.set(role, (kindCounts.get(role) ?? 0) + 1);
      countedPaths.add(node.path);
    }
  }
  // Account for vault notes that didn't surface in either `lineageNotes` or
  // `notebookGraph.nodes` (plain markdown notes with no MolBio-typed
  // frontmatter) so that summing `kindDistribution` counts equals
  // `vaultStats.totalNotes`. Otherwise totalNotes is `files.length` while
  // kindDistribution covers only the typed subset, and an agent comparing
  // the two would see arithmetic that doesn't add up.
  const untaggedCount = files.length - countedPaths.size;
  if (untaggedCount > 0) {
    kindCounts.set("(untagged)", (kindCounts.get("(untagged)") ?? 0) + untaggedCount);
  }
  const kindDistribution = [...kindCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([kind, count]) => ({ kind, count }));

  const recentEvents = facts.provenanceEvents
    .slice()
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, limit);

  const conflictsRes = await conflictsIndex.getOrInit(app);

  // Top-degree nodes: count relations per path in the notebook graph.
  // NotebookGraph stores typed edges as `relations` (fromPath/toPath),
  // not `edges` — match the runtime shape.
  const degree = new Map<string, number>();
  const ng = facts.notebookGraph;
  if (ng) {
    for (const rel of (ng.relations ?? [])) {
      const from = rel.fromPath;
      const to = rel.toPath;
      if (typeof from === "string") degree.set(from, (degree.get(from) ?? 0) + 1);
      if (typeof to === "string") degree.set(to, (degree.get(to) ?? 0) + 1);
    }
  }
  const topDegree = [...degree.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([path, deg]) => ({ path, degree: deg }));

  const citations: GraphRagCitation[] = recentEvents.slice(0, Math.min(limit, 5)).map((e) => ({
    sourcePath: e.notePath,
    relation: e.kind,
    excerpt: e.summary?.slice(0, 200),
  }));

  return {
    mode: "global",
    facts: {
      vaultStats: {
        totalNotes: files.length,
        eventCount: facts.provenanceEvents.length,
        edgeCount: ng?.relations?.length ?? 0,
      },
      kindDistribution,
      recentEvents: recentEvents.map((e) => ({
        id: e.id,
        timestamp: e.timestamp,
        kind: e.kind,
        notePath: e.notePath,
        summary: e.summary,
        ...(e.dateOnly ? { dateOnly: e.dateOnly } : {}),
        ...(e.source ? { source: e.source } : {}),
      })),
      topConnectedNotes: topDegree,
      conflictCounts: {
        missingParents: conflictsRes.missingParents.length,
        brokenInventoryLinks: conflictsRes.brokenInventoryLinks.length,
        unbindingPrimers: conflictsRes.unbindingPrimers.length,
        featureOutOfBounds: conflictsRes.featureOutOfBounds.length,
        total: conflictsRes.summary.total,
      },
    },
    citations,
    summary:
      `Vault: ${files.length} notes, ${facts.provenanceEvents.length} events, `
      + `${conflictsRes.summary.total} conflicts`,
  };
}

// ── conflicts ──────────────────────────────────────────────────────────
// Slice the cached find_conflicts result by the focal path. If no path,
// return all conflicts (capped by limit per facet).

async function buildConflicts(
  app: App,
  input: GraphRagLiteInput,
  limit: number,
): Promise<GraphRagLiteResult> {
  const conflicts = await conflictsIndex.getOrInit(app);
  const target = input.path?.trim() || "";
  const targetBasename = target ? target.split("/").pop()!.replace(/\.md$/i, "") : "";
  const matches = (s: string): boolean => {
    if (!target) return true;
    return s === target || s === targetBasename || s === `${targetBasename}.md`;
  };

  const missingParents = conflicts.missingParents
    .filter((e) => matches(e.note) || matches(e.missingParent))
    .slice(0, limit);
  const brokenInventoryLinks = conflicts.brokenInventoryLinks
    .filter((e) => matches(e.plasmid))
    .slice(0, limit);
  const unbindingPrimers = conflicts.unbindingPrimers
    .filter((e) => matches(e.primer) || matches(e.targetPlasmid))
    .slice(0, limit);
  const featureOutOfBounds = conflicts.featureOutOfBounds
    .filter((e) => matches(e.plasmid))
    .slice(0, limit);

  const total =
    missingParents.length
    + brokenInventoryLinks.length
    + unbindingPrimers.length
    + featureOutOfBounds.length;

  const citations: GraphRagCitation[] = [];
  for (const e of missingParents) {
    citations.push({ sourcePath: e.note, relation: "missing-parent" });
  }
  for (const e of brokenInventoryLinks) {
    citations.push({ sourcePath: e.plasmid, relation: "broken-inventory" });
  }
  for (const e of unbindingPrimers) {
    citations.push({ sourcePath: e.primer, relation: "primer-no-bind" });
  }
  for (const e of featureOutOfBounds) {
    citations.push({ sourcePath: e.plasmid, relation: "feature-out-of-bounds" });
  }

  return {
    mode: "conflicts",
    target: target || undefined,
    facts: {
      target: target || null,
      missingParents,
      brokenInventoryLinks,
      unbindingPrimers,
      featureOutOfBounds,
      total,
    },
    citations: citations.slice(0, limit),
    summary: target
      ? `Conflicts touching ${target}: ${total}`
      : `Vault conflicts: ${total}`,
  };
}

// ── helpers ────────────────────────────────────────────────────────────

function projectMolBioFrontmatter(fm: Record<string, unknown> | null): Record<string, unknown> {
  if (!fm) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fm)) {
    if (
      k.startsWith("molbio-")
      || k === "id"
      || k === "kind"
      || k === "status"
      || k === "tags"
      || k === "inventory-stocks"
      || k === "primers"
      || k === "linked-plasmid"
      || k === "target"
      || k === "length"
      || k === "topology"
    ) {
      out[k] = v;
    }
  }
  return out;
}

function clampDepth(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  const v = Math.trunc(n);
  if (v < min) return min;
  if (v > max) return max;
  return v;
}
