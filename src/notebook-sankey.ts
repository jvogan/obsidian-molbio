/**
 * notebook-sankey.ts — Pure Sankey diagram engine for operation flows.
 *
 * Take a flat list of `SankeyEvent` records (operation
 * runs harvested from the operation registry feed, activity logs, etc.) and
 * build a layered DAG suitable for a Sankey/flow visualisation:
 *
 *     [input artifacts] → [operation node] → [output artifacts]
 *
 * Output artifacts can chain into the next operation as inputs, producing a
 * multi-column flow. Link weight = number of times that (source, target)
 * pair was emitted across all (filtered) events.
 *
 * Pure module: no Obsidian, no DOM, no fs, no network. The companion
 * `notebook-sankey-layout.ts` consumes the `SankeyView` produced here and
 * places nodes/links into pixel space for an SVG renderer.
 *
 * Algorithm
 * ─────────
 * 1. Filter events by `fromDate`/`toDate`/`kinds` allowlist.
 * 2. For each surviving event create:
 *      - one operation node keyed by operation name (shared across events
 *        with the same name — a tighter, less noisy Sankey).
 *      - input-artifact nodes (one per distinct input id).
 *      - output-artifact nodes (one per distinct output id).
 * 3. Each occurrence of (input → op) and (op → output) bumps the matching
 *    link's weight by 1.
 * 4. Layer the resulting DAG by Kahn-style BFS:
 *      - sources = nodes with no incoming edges → column 0.
 *      - others get `column = max(parent.column) + 1`.
 *    This deals with chains where an output of op A becomes the input of
 *    op B without forcing the caller to pre-layer.
 * 5. Apply `minWeight` filter to LINKS only (nodes survive even if they
 *    become isolated — the layout layer can either show them or hide them
 *    based on its own policy; we don't lie about which artifacts existed).
 * 6. Apply `rootArtifactId` filter: BFS forward + backward from the named
 *    artifact across the (post-minWeight) graph, keep only reachable
 *    nodes/links. The root may be an input or output id.
 * 7. Sort everything deterministically (nodes by id, links by
 *    source.target) so callers can diff/snapshot.
 *
 * Determinism: all maps that participate in iteration order are walked via
 * `[...map.keys()].sort()` before producing output. Ties are broken by id
 * lex order. Running the builder twice on the same events yields identical
 * `SankeyView` byte-for-byte (modulo the `range` strings which are
 * timestamp-derived).
 */

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export interface SankeyEvent {
  /** ISO timestamp. Parsed via `Date.parse`; non-finite values drop the event. */
  timestamp: string;
  /** Operation name (e.g., "ligation", "digest", "pcr"). */
  operation: string;
  /** Operation kind/category (cloning / analyze / annotate / etc.) — informational. */
  kind?: string;
  /** Input artifact identifiers (e.g., source plasmid paths). */
  inputs: string[];
  /** Output artifact identifiers (e.g., result plasmid path). */
  outputs: string[];
  /** Optional context note path (informational, surfaced by callers; engine does not use). */
  notePath?: string;
  /** Origin of an event reconstructed from durable note metadata. */
  source?: "from note properties";
}

export interface SankeyOptions {
  /** Date range filter (inclusive on both ends). */
  fromDate?: Date;
  toDate?: Date;
  /** Operation kind allowlist (event.kind must be in this set if provided + non-empty). */
  kinds?: string[];
  /** Min link weight (filter low-frequency connections). Inclusive — links with `value >= minWeight` survive. */
  minWeight?: number;
  /** Restrict to lineage of a specific artifact. Both ancestors + descendants are kept. */
  rootArtifactId?: string;
}

export interface SankeyNode {
  id: string;
  label: string;
  /** "input" | "operation" | "output" — used for column layering hints + visual styling. */
  role: "input" | "operation" | "output";
  /** Total throughput (max of incoming and outgoing flow). */
  value: number;
  /** Suggested column index (computed by buildOperationSankey via BFS layering). */
  column?: number;
  /** Original operation event count if role === "operation"; undefined otherwise. */
  events?: number;
}

export interface SankeyLink {
  source: string;  // node id
  target: string;  // node id
  /** Flow weight (count of times this source-target pair appeared). */
  value: number;
  /** Operation kind for color hint (copied from the originating event). */
  kind?: string;
}

export interface SankeyView {
  nodes: SankeyNode[];
  links: SankeyLink[];
  /** Distinct columns identified by BFS layering. Always >= 1 when nodes exist. */
  columnCount: number;
  /** Time range covered by the surviving (post-filter) events. */
  range: { from?: string; to?: string };
}

// ────────────────────────────────────────────────────────────────────────────
// Internal types
// ────────────────────────────────────────────────────────────────────────────

interface MutableNode {
  id: string;
  label: string;
  role: "input" | "operation" | "output";
  events: number;
  /** Sum of incoming link weights (post-aggregation). */
  inflow: number;
  /** Sum of outgoing link weights (post-aggregation). */
  outflow: number;
  column: number;
}

interface MutableLink {
  source: string;
  target: string;
  value: number;
  kind?: string;
}

// ────────────────────────────────────────────────────────────────────────────
// Public builder
// ────────────────────────────────────────────────────────────────────────────

export function buildOperationSankey(
  events: readonly SankeyEvent[],
  options: SankeyOptions = {},
): SankeyView {
  const fromMs = options.fromDate ? options.fromDate.getTime() : Number.NEGATIVE_INFINITY;
  const toMs = options.toDate ? options.toDate.getTime() : Number.POSITIVE_INFINITY;
  const kindAllow = buildKindAllowSet(options.kinds);
  const minWeight = Number.isFinite(options.minWeight) ? Math.max(0, options.minWeight ?? 0) : 0;
  const rootArtifactId = typeof options.rootArtifactId === "string" && options.rootArtifactId.trim().length > 0
    ? options.rootArtifactId.trim()
    : null;

  // ── Step 1: filter events ─────────────────────────────────────────────
  const surviving: Array<{ event: SankeyEvent; ms: number }> = [];
  let earliestMs = Number.POSITIVE_INFINITY;
  let latestMs = Number.NEGATIVE_INFINITY;

  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    if (typeof ev.operation !== "string" || ev.operation.trim().length === 0) continue;
    if (!Array.isArray(ev.inputs) || !Array.isArray(ev.outputs)) continue;
    const ms = parseTimestamp(ev.timestamp);
    if (!Number.isFinite(ms)) continue;
    if (ms < fromMs || ms > toMs) continue;
    if (kindAllow && !kindAllow.has((ev.kind ?? "").trim())) continue;
    surviving.push({ event: ev, ms });
    if (ms < earliestMs) earliestMs = ms;
    if (ms > latestMs) latestMs = ms;
  }

  // ── Step 2 + 3: build nodes and aggregate links ───────────────────────
  const nodes = new Map<string, MutableNode>();
  // Link key = `${sourceId}\u0000${targetId}` so commas/colons in ids stay safe.
  const links = new Map<string, MutableLink>();

  for (const { event } of surviving) {
    const opNodeId = makeOpNodeId(event.operation);
    const opNode = upsertNode(nodes, opNodeId, event.operation.trim(), "operation");
    opNode.events += 1;

    const distinctInputs = uniqueClean(event.inputs);
    const distinctOutputs = uniqueClean(event.outputs);

    for (const input of distinctInputs) {
      const inputId = makeArtifactNodeId(input);
      // An artifact is an input — but if an earlier event already registered
      // it as an output, keep the "output" role (it's a chain-middle node and
      // the "output" role is more informative for the visual: filled by an
      // upstream op). The column-layering pass will compute the actual column
      // anyway, so role is purely a styling hint.
      const existing = nodes.get(inputId);
      if (!existing) {
        upsertNode(nodes, inputId, input, "input");
      }
      bumpLink(links, inputId, opNodeId, 1, event.kind);
    }

    for (const output of distinctOutputs) {
      const outputId = makeArtifactNodeId(output);
      const existing = nodes.get(outputId);
      if (existing && existing.role === "input") {
        // Promote to "output" — this artifact is now known to be produced by
        // an operation, not just consumed.
        existing.role = "output";
      } else if (!existing) {
        upsertNode(nodes, outputId, output, "output");
      }
      bumpLink(links, opNodeId, outputId, 1, event.kind);
    }
  }

  // ── Step 4: layer DAG by BFS / longest-path-from-source ───────────────
  // We compute `column = max(parent.column) + 1`. To do this stably we walk
  // nodes in topological order. The graph is a DAG by construction (links
  // always go input → op or op → output, and an artifact never points back
  // to itself or earlier without breaking the convention). Even so we guard
  // against cycles defensively: any node we cannot resolve gets column 0.
  computeColumns(nodes, links);

  // ── Step 5: minWeight filter on LINKS ─────────────────────────────────
  // Drop low-frequency links but keep their endpoints. Iterating + deleting
  // from a Map mid-walk is fine in modern JS engines but we collect keys
  // first to keep the code obvious.
  if (minWeight > 0) {
    for (const [key, link] of [...links.entries()]) {
      if (link.value < minWeight) {
        // Reverse the inflow/outflow accounting before dropping.
        const src = nodes.get(link.source);
        const dst = nodes.get(link.target);
        if (src) src.outflow -= link.value;
        if (dst) dst.inflow -= link.value;
        links.delete(key);
      }
    }
  }

  // ── Step 6: rootArtifactId filter ─────────────────────────────────────
  if (rootArtifactId) {
    const targetId = makeArtifactNodeId(rootArtifactId);
    if (nodes.has(targetId)) {
      const reachable = computeReachable(nodes, links, targetId);
      // Drop everything outside the reachable set.
      for (const id of [...nodes.keys()]) {
        if (!reachable.has(id)) nodes.delete(id);
      }
      for (const [key, link] of [...links.entries()]) {
        if (!reachable.has(link.source) || !reachable.has(link.target)) {
          links.delete(key);
        }
      }
    } else {
      // Target not present in the graph → empty view (caller asked for a
      // lineage that isn't present, so we honestly say "nothing here").
      nodes.clear();
      links.clear();
    }
  }

  // ── Step 7: assemble the public view in deterministic order ───────────
  const sortedNodeIds = [...nodes.keys()].sort();
  const publicNodes: SankeyNode[] = sortedNodeIds.map((id) => {
    const n = nodes.get(id)!;
    const value = Math.max(n.inflow, n.outflow, 0);
    const node: SankeyNode = {
      id: n.id,
      label: n.label,
      role: n.role,
      value,
      column: n.column,
    };
    if (n.role === "operation") node.events = n.events;
    return node;
  });

  const sortedLinks: SankeyLink[] = [...links.values()]
    .sort(compareLinks)
    .map((l) => {
      const out: SankeyLink = { source: l.source, target: l.target, value: l.value };
      if (l.kind && l.kind.length > 0) out.kind = l.kind;
      return out;
    });

  // Recompute columnCount over surviving nodes (post-root filter).
  let columnCount = 0;
  for (const n of nodes.values()) {
    if (n.column + 1 > columnCount) columnCount = n.column + 1;
  }
  if (publicNodes.length === 0) columnCount = 0;

  const range: SankeyView["range"] = {};
  if (Number.isFinite(earliestMs)) range.from = new Date(earliestMs).toISOString();
  if (Number.isFinite(latestMs)) range.to = new Date(latestMs).toISOString();

  return {
    nodes: publicNodes,
    links: sortedLinks,
    columnCount,
    range,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────

function buildKindAllowSet(kinds: readonly string[] | undefined): Set<string> | null {
  if (!Array.isArray(kinds)) return null;
  const trimmed = kinds.map((k) => (typeof k === "string" ? k.trim() : "")).filter((k) => k.length > 0);
  if (trimmed.length === 0) return null;
  return new Set(trimmed);
}

function parseTimestamp(raw: unknown): number {
  if (typeof raw !== "string") return NaN;
  const trimmed = raw.trim();
  if (!trimmed) return NaN;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : NaN;
}

function uniqueClean(values: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    if (typeof v !== "string") continue;
    const trimmed = v.trim();
    if (!trimmed) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function makeOpNodeId(operation: string): string {
  // Op nodes get an `op:` prefix so they cannot collide with artifact ids.
  return `op:${operation.trim()}`;
}

function makeArtifactNodeId(artifact: string): string {
  return `art:${artifact.trim()}`;
}

function upsertNode(
  store: Map<string, MutableNode>,
  id: string,
  label: string,
  role: "input" | "operation" | "output",
): MutableNode {
  const existing = store.get(id);
  if (existing) {
    if (!existing.label && label) existing.label = label;
    return existing;
  }
  const node: MutableNode = {
    id,
    label: label.trim() || id,
    role,
    events: 0,
    inflow: 0,
    outflow: 0,
    column: 0,
  };
  store.set(id, node);
  return node;
}

function bumpLink(
  store: Map<string, MutableLink>,
  source: string,
  target: string,
  delta: number,
  kind: string | undefined,
): void {
  if (!source || !target || source === target) return;
  const key = `${source}\u0000${target}`;
  const existing = store.get(key);
  if (existing) {
    existing.value += delta;
    // First non-empty kind wins; later kinds are kept on the original link
    // (the visual just needs *a* color hint, not perfect provenance).
  } else {
    store.set(key, {
      source,
      target,
      value: delta,
      kind: kind && kind.trim() ? kind.trim() : undefined,
    });
  }
  // Update inflow/outflow on the cached nodes (look up later in builder).
  // We thread this back via the caller because this helper doesn't own the
  // node store; instead, we do it in a post-pass for correctness.
}

function computeColumns(
  nodes: Map<string, MutableNode>,
  links: Map<string, MutableLink>,
): void {
  // Recompute inflow/outflow from the link store so a single source of
  // truth keeps node.value calculation consistent post-filter.
  for (const node of nodes.values()) {
    node.inflow = 0;
    node.outflow = 0;
  }
  for (const link of links.values()) {
    const src = nodes.get(link.source);
    const dst = nodes.get(link.target);
    if (src) src.outflow += link.value;
    if (dst) dst.inflow += link.value;
  }

  // Build adjacency (parents).
  const parents = new Map<string, Set<string>>();
  for (const id of nodes.keys()) parents.set(id, new Set());
  for (const link of links.values()) {
    parents.get(link.target)?.add(link.source);
  }

  // Topological sort via Kahn's algorithm. For nodes that participate in a
  // cycle (shouldn't happen — DAG by construction — but defensive) we leave
  // them at column 0 so the layout doesn't blow up.
  const incoming = new Map<string, number>();
  for (const [id, ps] of parents) incoming.set(id, ps.size);

  const ready: string[] = [];
  for (const [id, count] of incoming) {
    if (count === 0) ready.push(id);
  }
  ready.sort();

  // Build child adjacency for the topological walk.
  const children = new Map<string, Set<string>>();
  for (const id of nodes.keys()) children.set(id, new Set());
  for (const link of links.values()) {
    children.get(link.source)?.add(link.target);
  }

  // Initialise all columns to 0 (sources start at 0).
  for (const node of nodes.values()) node.column = 0;

  let processed = 0;
  while (ready.length > 0) {
    // Sort + pop deterministically each iteration so equal-priority nodes
    // resolve in lex order. This is O(n^2 log n) worst case but n is small
    // for realistic Sankeys (low hundreds at most).
    ready.sort();
    const current = ready.shift()!;
    processed += 1;
    const node = nodes.get(current);
    if (!node) continue;
    const childIds = children.get(current);
    if (!childIds) continue;
    for (const childId of childIds) {
      const child = nodes.get(childId);
      if (!child) continue;
      // Update child's column to max(current existing, parent + 1).
      const candidate = node.column + 1;
      if (candidate > child.column) child.column = candidate;
      const remaining = (incoming.get(childId) ?? 1) - 1;
      incoming.set(childId, remaining);
      if (remaining === 0) ready.push(childId);
    }
  }

  // If we didn't process every node, there's a cycle. Force the unprocessed
  // nodes to column 0 and warn nobody — silent guard.
  if (processed < nodes.size) {
    for (const [id, count] of incoming) {
      if ((count ?? 0) > 0) {
        const n = nodes.get(id);
        if (n) n.column = 0;
      }
    }
  }
}

function computeReachable(
  nodes: Map<string, MutableNode>,
  links: Map<string, MutableLink>,
  startId: string,
): Set<string> {
  const reachable = new Set<string>();
  if (!nodes.has(startId)) return reachable;

  const fwd = new Map<string, Set<string>>();
  const bwd = new Map<string, Set<string>>();
  for (const id of nodes.keys()) {
    fwd.set(id, new Set());
    bwd.set(id, new Set());
  }
  for (const link of links.values()) {
    fwd.get(link.source)?.add(link.target);
    bwd.get(link.target)?.add(link.source);
  }

  // Forward BFS.
  const fwdQueue: string[] = [startId];
  while (fwdQueue.length > 0) {
    const id = fwdQueue.shift()!;
    if (reachable.has(id)) continue;
    reachable.add(id);
    const next = fwd.get(id);
    if (!next) continue;
    for (const n of next) {
      if (!reachable.has(n)) fwdQueue.push(n);
    }
  }
  // Backward BFS.
  const bwdQueue: string[] = [startId];
  const seenBwd = new Set<string>([startId]);
  while (bwdQueue.length > 0) {
    const id = bwdQueue.shift()!;
    reachable.add(id);
    const prev = bwd.get(id);
    if (!prev) continue;
    for (const p of prev) {
      if (!seenBwd.has(p)) {
        seenBwd.add(p);
        bwdQueue.push(p);
      }
    }
  }
  return reachable;
}

function compareLinks(a: MutableLink, b: MutableLink): number {
  if (a.source !== b.source) return a.source.localeCompare(b.source);
  if (a.target !== b.target) return a.target.localeCompare(b.target);
  return 0;
}
