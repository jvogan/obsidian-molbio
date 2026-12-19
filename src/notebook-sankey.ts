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
  /** Original `YYYY-MM-DD` local calendar day when the source records a date-only value. */
  dateOnly?: string;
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
    if (!eventMatchesDateRange(ev, fromMs, toMs)) continue;
    if (kindAllow && !kindAllow.has((ev.kind ?? "").trim())) continue;
    surviving.push({ event: ev, ms });
    if (ms < earliestMs) earliestMs = ms;
    if (ms > latestMs) latestMs = ms;
  }

  // ── Step 2 + 3: build nodes and aggregate links ───────────────────────
  let { nodes, links } = buildGraph(surviving);

  // ── Step 4: layer DAG by BFS / longest-path-from-source ───────────────
  // Keep the acyclic fast path unchanged. Only when an operation node lies on
  // a cycle (for example multi-hop assembly chains sharing `op:assembly`) do we
  // split cyclic operation nodes by deterministic, order-independent artifact
  // stage (`op:${opName}`, `op:${opName}#2`, ...).
  const initialColumns = computeColumns(nodes, links);
  if (initialColumns.hadCycle) {
    const cyclicOps = findCyclicOperationNames(nodes, links);
    if (cyclicOps.size > 0) {
      const stagedIds = assignCyclicOperationIds(surviving, cyclicOps);
      if (stagedIds) {
        const rebuilt = buildGraph(surviving, stagedIds);
        computeColumns(rebuilt.nodes, rebuilt.links);
        nodes = rebuilt.nodes;
        links = rebuilt.links;
      }
    }
  }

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

function parseLocalDateOnlySpan(raw: string | undefined): [number, number] | null {
  if (typeof raw !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const start = new Date(year, month - 1, day, 0, 0, 0, 0);
  if (
    !Number.isFinite(start.getTime())
    || start.getFullYear() !== year
    || start.getMonth() !== month - 1
    || start.getDate() !== day
  ) {
    return null;
  }
  const end = new Date(year, month - 1, day, 23, 59, 59, 999);
  return [start.getTime(), end.getTime()];
}

/**
 * Test whether a Sankey event falls within `[fromMs, toMs]`. Date-only events
 * match when their local calendar day overlaps the requested window.
 */
export function eventMatchesDateRange(
  ev: Pick<SankeyEvent, "timestamp" | "dateOnly">,
  fromMs: number,
  toMs: number,
): boolean {
  const ms = parseTimestamp(ev.timestamp);
  if (!Number.isFinite(ms)) return false;
  if (fromMs > toMs) return false;
  const localSpan = parseLocalDateOnlySpan(ev.dateOnly);
  if (localSpan) {
    return localSpan[1] >= fromMs && localSpan[0] <= toMs;
  }
  return ms >= fromMs && ms <= toMs;
}

function buildGraph(
  surviving: ReadonlyArray<{ event: SankeyEvent; ms: number }>,
  opNodeIds?: readonly string[],
): { nodes: Map<string, MutableNode>; links: Map<string, MutableLink> } {
  const nodes = new Map<string, MutableNode>();
  // Link key = `${sourceId}\u0000${targetId}` so commas/colons in ids stay safe.
  const links = new Map<string, MutableLink>();

  for (let i = 0; i < surviving.length; i++) {
    const { event } = surviving[i];
    const opName = event.operation.trim();
    const opNodeId = opNodeIds?.[i] ?? makeOpNodeId(opName);
    const opNode = upsertNode(nodes, opNodeId, opName, "operation");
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
  return { nodes, links };
}

function findCyclicOperationNames(
  nodes: Map<string, MutableNode>,
  links: Map<string, MutableLink>,
): Set<string> {
  const children = new Map<string, string[]>();
  for (const link of links.values()) {
    const list = children.get(link.source);
    if (list) list.push(link.target);
    else children.set(link.source, [link.target]);
  }
  const cyclicOps = new Set<string>();
  for (const node of nodes.values()) {
    if (node.role !== "operation") continue;
    const direct = children.get(node.id);
    if (!direct || direct.length === 0) continue;
    const visited = new Set<string>();
    const queue = [...direct];
    let head = 0;
    while (head < queue.length) {
      const current = queue[head++];
      if (current === node.id) {
        cyclicOps.add(node.id.startsWith("op:") ? node.id.slice(3) : node.label);
        break;
      }
      if (visited.has(current)) continue;
      visited.add(current);
      const next = children.get(current);
      if (next) {
        for (const n of next) {
          if (!visited.has(n)) queue.push(n);
        }
      }
    }
  }
  return cyclicOps;
}

function computeArtifactStages(
  surviving: ReadonlyArray<{ event: SankeyEvent; ms: number }>,
): Map<string, number> {
  const artifacts = new Set<string>();
  const children = new Map<string, Set<string>>();
  const parents = new Map<string, Set<string>>();
  const ensure = (art: string): void => {
    if (!artifacts.has(art)) {
      artifacts.add(art);
      children.set(art, new Set());
      parents.set(art, new Set());
    }
  };
  for (const { event } of surviving) {
    const ins = uniqueClean(event.inputs);
    const outs = uniqueClean(event.outputs);
    for (const a of ins) ensure(a);
    for (const a of outs) ensure(a);
    for (const a of ins) {
      for (const b of outs) {
        if (a === b) continue;
        children.get(a)!.add(b);
        parents.get(b)!.add(a);
      }
    }
  }

  const sortedArtifacts = [...artifacts].sort();
  const stage = new Map<string, number>();
  const incoming = new Map<string, number>();
  const ready: string[] = [];
  for (const art of sortedArtifacts) {
    stage.set(art, 0);
    const inDeg = parents.get(art)!.size;
    incoming.set(art, inDeg);
    if (inDeg === 0) ready.push(art);
  }

  const resolved = new Set<string>();
  const resolveArtifact = (current: string): void => {
    resolved.add(current);
    incoming.set(current, 0);
    const currentStage = stage.get(current) ?? 0;
    const nextIds = [...(children.get(current) ?? [])].sort();
    for (const childId of nextIds) {
      if (resolved.has(childId)) continue;
      const candidate = currentStage + 1;
      if (candidate > (stage.get(childId) ?? 0)) stage.set(childId, candidate);
      const remaining = Math.max(0, (incoming.get(childId) ?? 1) - 1);
      incoming.set(childId, remaining);
      if (remaining === 0) ready.push(childId);
    }
  };

  while (resolved.size < artifacts.size) {
    if (ready.length > 0) {
      ready.sort();
      const next = ready.shift()!;
      if (resolved.has(next)) continue;
      resolveArtifact(next);
      continue;
    }
    let best: string | null = null;
    for (const art of sortedArtifacts) {
      if (resolved.has(art)) continue;
      if (best === null) {
        best = art;
        continue;
      }
      const aStage = stage.get(art) ?? 0;
      const bStage = stage.get(best) ?? 0;
      const aHasParent = aStage > 0 ? 0 : 1;
      const bHasParent = bStage > 0 ? 0 : 1;
      if (aHasParent !== bHasParent) {
        if (aHasParent < bHasParent) best = art;
        continue;
      }
      if (aStage !== bStage) {
        if (aStage < bStage) best = art;
        continue;
      }
      const aIn = incoming.get(art) ?? 0;
      const bIn = incoming.get(best) ?? 0;
      if (aIn !== bIn) {
        if (aIn < bIn) best = art;
      }
    }
    if (best === null) break;
    resolveArtifact(best);
  }
  return stage;
}

function assignCyclicOperationIds(
  surviving: ReadonlyArray<{ event: SankeyEvent; ms: number }>,
  cyclicOps: ReadonlySet<string>,
): string[] | null {
  const artifactStage = computeArtifactStages(surviving);
  const eventStages = new Array<number>(surviving.length).fill(0);
  const stagesByOp = new Map<string, Set<number>>();

  for (let i = 0; i < surviving.length; i++) {
    const opName = surviving[i].event.operation.trim();
    if (!cyclicOps.has(opName)) continue;
    const ins = uniqueClean(surviving[i].event.inputs);
    let maxInStage = 0;
    for (const a of ins) {
      const s = artifactStage.get(a) ?? 0;
      if (s > maxInStage) maxInStage = s;
    }
    eventStages[i] = maxInStage;
    let set = stagesByOp.get(opName);
    if (!set) {
      set = new Set<number>();
      stagesByOp.set(opName, set);
    }
    set.add(maxInStage);
  }

  const stageOrdinals = new Map<string, Map<number, number>>();
  let anySplit = false;
  for (const [opName, stageSet] of stagesByOp) {
    const sorted = [...stageSet].sort((a, b) => a - b);
    if (sorted.length > 1) anySplit = true;
    const ordMap = new Map<number, number>();
    sorted.forEach((s, idx) => ordMap.set(s, idx + 1));
    stageOrdinals.set(opName, ordMap);
  }
  if (!anySplit) return null;

  return surviving.map(({ event }, i) => {
    const opName = event.operation.trim();
    const ord = stageOrdinals.get(opName)?.get(eventStages[i]) ?? 1;
    return ord > 1 ? `${makeOpNodeId(opName)}#${ord}` : makeOpNodeId(opName);
  });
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
): { hadCycle: boolean } {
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

  // Topological sort via Kahn's algorithm.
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

  const resolved = new Set<string>();
  const resolveNode = (current: string): void => {
    resolved.add(current);
    incoming.set(current, 0);
    const node = nodes.get(current);
    if (!node) return;
    const childIds = children.get(current);
    if (!childIds) return;
    for (const childId of childIds) {
      if (resolved.has(childId)) continue;
      const child = nodes.get(childId);
      if (!child) continue;
      // Update child's column to max(current existing, parent + 1).
      const candidate = node.column + 1;
      if (candidate > child.column) child.column = candidate;
      const remaining = Math.max(0, (incoming.get(childId) ?? 1) - 1);
      incoming.set(childId, remaining);
      if (remaining === 0) ready.push(childId);
    }
  };

  while (ready.length > 0) {
    // Sort + pop deterministically each iteration so equal-priority nodes
    // resolve in lex order. This is O(n^2 log n) worst case but n is small
    // for realistic Sankeys (low hundreds at most).
    ready.sort();
    const current = ready.shift()!;
    if (resolved.has(current)) continue;
    resolveNode(current);
  }

  const hadCycle = resolved.size < nodes.size;
  if (hadCycle) {
    // Residual genuine cycle: resolve remaining components deterministically so
    // cyclic subgraphs stay layered left-to-right instead of collapsing to col 0.
    const sortedIds = [...nodes.keys()].sort();
    while (resolved.size < nodes.size) {
      if (ready.length > 0) {
        ready.sort();
        const current = ready.shift()!;
        if (resolved.has(current)) continue;
        resolveNode(current);
        continue;
      }
      let bestId: string | null = null;
      for (const id of sortedIds) {
        if (resolved.has(id)) continue;
        if (bestId === null) {
          bestId = id;
          continue;
        }
        const a = nodes.get(id)!;
        const b = nodes.get(bestId)!;
        const aHasParent = a.column > 0 ? 0 : 1;
        const bHasParent = b.column > 0 ? 0 : 1;
        if (aHasParent !== bHasParent) {
          if (aHasParent < bHasParent) bestId = id;
          continue;
        }
        if (aHasParent === 0 && a.column !== b.column) {
          if (a.column < b.column) bestId = id;
          continue;
        }
        const aRole = a.role === "operation" ? 1 : 0;
        const bRole = b.role === "operation" ? 1 : 0;
        if (aRole !== bRole) {
          if (aRole < bRole) bestId = id;
          continue;
        }
        const aIn = incoming.get(id) ?? 0;
        const bIn = incoming.get(bestId) ?? 0;
        if (aIn !== bIn) {
          if (aIn < bIn) bestId = id;
        }
      }
      if (bestId === null) break;
      resolveNode(bestId);
    }
  }
  return { hadCycle };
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
