/**
 * notebook-graph-live.ts - Pure force-directed layout engine for the
 * interactive Notebook Knowledge Graph viewer.
 *
 *   - Verlet-integrated force simulation (spring + repulsion + centering).
 *   - Deterministic initial layout, seeded from node id hashes.
 *   - Bounded spatial-grid repulsion for large graphs; exact pairs for small graphs.
 *   - No Obsidian or DOM imports; consumers (the graph modal) handle
 *     rendering.
 *
 * The engine intentionally re-exports the existing graph data types so the
 * interactive modal and downstream tests can import everything from a single
 * module.
 */
import type {
  NotebookGraph,
  NotebookGraphNode,
  NotebookGraphRelation,
  NotebookGraphRelationKind,
  NotebookGraphLink,
  NotebookGraphRole,
  NotebookGraphState,
  NotebookGraphSummary,
  NotebookNoteFact,
} from "./notebook-graph";

export type {
  NotebookGraph,
  NotebookGraphNode,
  NotebookGraphRelation,
  NotebookGraphRelationKind,
  NotebookGraphLink,
  NotebookGraphRole,
  NotebookGraphState,
  NotebookGraphSummary,
  NotebookNoteFact,
};

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export interface ForceLayoutOptions {
  /** Hooke spring constant. Higher = stiffer connected pairs. */
  springStrength?: number;
  /** Spring rest length, in canvas pixels. */
  springRestLength?: number;
  /** Coulomb-like repulsion coefficient. Pair force = repulsion / (d^2 + eps). */
  repulsion?: number;
  /** Gentle inward pull toward (0,0); keeps the graph from drifting. */
  centerStrength?: number;
  /** Per-tick velocity damping (0..1, applied multiplicatively). */
  damping?: number;
  /** Maximum displacement per tick in any axis, to keep the sim numerically stable. */
  maxStep?: number;
  /** Minimum separation distance used to clamp 1/r^2 explosions. */
  minSeparation?: number;
  /** Spatial-grid cell size in pixels. Defaults to ~rest/3. */
  gridCellSize?: number;
  /** Threshold above which the engine switches to grid repulsion. */
  gridThreshold?: number;
  /** Deterministic seed for the initial layout. */
  seed?: number;
}

export interface LiveNode {
  /** Stable id; matches NotebookGraphNode.id from the canonical builder. */
  id: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  fixed: boolean;
  /** Originating model node, kept verbatim for hover/click consumers. */
  data: NotebookGraphNode;
}

export interface LiveEdge {
  source: string;
  target: string;
  kind?: string;
  label?: string;
}

export interface PositionSnapshot {
  id: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  fixed: boolean;
}

/**
 * Persistent snapshot of a curated force-layout. Captured when the user closes
 * the live graph modal and replayed on the next open so dragged-and-pinned
 * nodes return to their saved positions instead of re-running the simulation
 * from scratch.
 *
 * Sparse by design: only nodes the user actually moved (`fixed === true`) are
 * persisted. Newly-added nodes between sessions get auto-positioned by the
 * engine's deterministic disc seed.
 */
export interface SerializedForceLayout {
  /** Schema version. Bump if the shape ever changes; consumers should ignore unknown versions. */
  version: 1;
  /** Per-node positions for the nodes the user has manually placed. */
  nodes: Array<{ id: string; x: number; y: number; fixed: boolean }>;
  /** Optional list of role keys the user has hidden. */
  roles?: string[];
}

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────

const DEFAULTS: Required<ForceLayoutOptions> = {
  // Enough pull for connected nodes to cluster within ~30 ticks; weaker would leave them drifting.
  springStrength: 0.06,
  springRestLength: 180,
  repulsion: 12000,
  // Very gentle pull toward (0,0) so the graph doesn't drift; weaker = no anchor.
  centerStrength: 0.02,
  // 15% velocity decay per tick — tuned with spring/center to settle in ~30 ticks.
  damping: 0.85,
  // Clamp per-tick displacement to avoid explosions on first frames.
  maxStep: 50,
  // Minimum allowed inter-node distance before repulsion kicks in (matches typical node radius).
  minSeparation: 24,
  // Cell size > minSep so neighbours stay in adjacent cells when repulsion uses neighbour lookup.
  gridCellSize: 60,
  // Below this, dense O(N²) is faster due to lower per-pair overhead; above, the spatial grid wins.
  gridThreshold: 200,
  // Deterministic seed for repeatable layouts.
  seed: 0xc0ffee,
};

// Large grid layouts can retain a small velocity floor indefinitely. Fade
// their forces to zero so even an imperfect grid approximation has a finite
// settling time; small layouts keep their existing energy-based behavior.
export const LARGE_GRAPH_COOLING_TICKS = 360;
const FORCE_LAYOUT_SLICE_NODES = 512;

function fnv1aHash(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

const EMPTY_NEIGHBORS: ReadonlySet<string> = new Set<string>();

/** Deterministic mulberry32 PRNG so test layouts are reproducible. */
function makeRng(seed: number): () => number {
  let state = (seed | 0) || 1;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clampStep(value: number, max: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value > max) return max;
  if (value < -max) return -max;
  return value;
}

// ────────────────────────────────────────────────────────────────────────────
// ForceLayout — public engine class
// ────────────────────────────────────────────────────────────────────────────

export class ForceLayout {
  private readonly opts: Required<ForceLayoutOptions>;
  private readonly nodes: LiveNode[] = [];
  private readonly nodeIndex = new Map<string, number>();
  private readonly edges: LiveEdge[] = [];
  private readonly edgePairs: Array<{ source: number; target: number }> = [];
  private readonly adjacency = new Map<string, Set<string>>();
  private rng: () => number;
  /** Total kinetic energy snapshot from the last tick (sum of v^2). */
  private lastKineticEnergy = 0;
  /** Smoothed running average kinetic energy used for convergence. */
  private smoothedKineticEnergy = 0;
  /** Highest kinetic energy seen since last reset; serves as the denominator. */
  private peakKineticEnergy = 1;
  /** Tick counter, mostly for diagnostics. */
  private tickCount = 0;
  /** Reused cell buckets keep grid allocation costs low across frames. */
  private readonly gridBuckets = new Map<number | string, {
    indices: number[]; x: number; y: number;
  }>();

  constructor(options?: ForceLayoutOptions) {
    this.opts = { ...DEFAULTS, ...(options ?? {}) };
    this.rng = makeRng(this.opts.seed);
  }

  /**
   * Add nodes to the simulation.  Existing nodes (matched by id) keep their
   * positions so callers can stream additions without resetting motion.
   * The initial position for new nodes is a deterministic disc layout that
   * avoids the classic explode-then-settle behaviour even before the warmup
   * ticks run.
   */
  addNodes(nodes: readonly NotebookGraphNode[]): void {
    if (!nodes.length) return;
    for (const data of nodes) {
      if (!data?.id) continue;
      if (this.nodeIndex.has(data.id)) {
        // Refresh the model snapshot so role/state changes propagate.
        const existing = this.nodes[this.nodeIndex.get(data.id)!];
        existing.data = data;
        continue;
      }
      const seedHash = fnv1aHash(`${this.opts.seed}:${data.id}`);
      // 36000 = 360° × 100 — quantize seed-derived angle to 0.01° precision (deterministic spread).
      const angle = (seedHash % 36000) / 36000 * Math.PI * 2;
      const ringIndex = Math.floor(this.nodes.length / 12);
      const radius = this.opts.springRestLength * (1.2 + ringIndex * 0.65);
      // Tiny jitter to break perfect symmetry without visible noise.
      const jitter = (this.rng() - 0.5) * 8;
      const node: LiveNode = {
        id: data.id,
        x: Math.cos(angle) * radius + jitter,
        y: Math.sin(angle) * radius + jitter,
        vx: 0,
        vy: 0,
        fixed: false,
        data,
      };
      this.nodeIndex.set(data.id, this.nodes.length);
      this.nodes.push(node);
      if (!this.adjacency.has(data.id)) this.adjacency.set(data.id, new Set());
    }
    this.peakKineticEnergy = Math.max(this.peakKineticEnergy, 1);
    this.reheat();
  }

  /**
   * Register edges. Both endpoints must already have been added via
   * addNodes(); orphan edges are silently dropped so callers can pre-filter
   * roles without surprise.
   */
  addEdges(edges: readonly LiveEdgeInput[]): void {
    if (!edges.length) return;
    for (const raw of edges) {
      const view = raw as Record<string, unknown>;
      const source = pickEndpoint(view, "source", "from", "fromPath");
      const target = pickEndpoint(view, "target", "to", "toPath");
      if (!source || !target || source === target) continue;
      const sourceIndex = this.nodeIndex.get(source);
      const targetIndex = this.nodeIndex.get(target);
      if (sourceIndex === undefined || targetIndex === undefined) continue;
      const kind = typeof view.kind === "string" ? view.kind : undefined;
      const label = typeof view.label === "string" ? view.label : undefined;
      this.edges.push({ source, target, kind, label });
      this.edgePairs.push({ source: sourceIndex, target: targetIndex });
      this.adjacency.get(source)?.add(target);
      this.adjacency.get(target)?.add(source);
    }
    this.reheat();
  }

  /** Remove a small set of nodes and edges without replacing the simulation. */
  removeNodes(ids: ReadonlySet<string>): void {
    if (ids.size === 0) return;
    for (let index = this.nodes.length - 1; index >= 0; index--) {
      if (ids.has(this.nodes[index].id)) this.nodes.splice(index, 1);
    }
    this.nodeIndex.clear();
    this.nodes.forEach((node, index) => this.nodeIndex.set(node.id, index));
    this.removeEdges((edge) => ids.has(edge.source) || ids.has(edge.target));
    for (const id of ids) this.adjacency.delete(id);
  }

  /** Remove matching edges and refresh the compact endpoint index. */
  removeEdges(predicate: (edge: Readonly<LiveEdge>) => boolean): void {
    for (let index = this.edges.length - 1; index >= 0; index--) {
      if (predicate(this.edges[index])) this.edges.splice(index, 1);
    }
    this.edgePairs.length = 0;
    for (const neighbors of this.adjacency.values()) neighbors.clear();
    for (const edge of this.edges) {
      const source = this.nodeIndex.get(edge.source);
      const target = this.nodeIndex.get(edge.target);
      if (source === undefined || target === undefined) continue;
      this.edgePairs.push({ source, target });
      this.adjacency.get(edge.source)?.add(edge.target);
      this.adjacency.get(edge.target)?.add(edge.source);
    }
  }

  /** Number of registered nodes. */
  get nodeCount(): number {
    return this.nodes.length;
  }

  /** Number of registered edges (after orphan filtering). */
  get edgeCount(): number {
    return this.edges.length;
  }

  /** Returns the current registered edges as a defensive copy. */
  getEdges(): LiveEdge[] {
    return this.edges.map((edge) => ({ ...edge }));
  }

  /**
   * Ids of the nodes that share an edge with `id`. Returns the engine's own
   * adjacency set without copying, so renderers can test membership every
   * frame without allocating; callers must not mutate it. Unknown ids get an
   * empty set.
   */
  neighbors(id: string): ReadonlySet<string> {
    return this.adjacency.get(id) ?? EMPTY_NEIGHBORS;
  }

  /**
   * Step the simulation by `deltaSec` seconds (~1/60 typical for 60fps).
   *
   * Internally the engine integrates with unit-step semantics (so the
   * constants behave like d3-force defaults): per micro-step the force
   * accumulator is added to velocity, velocity is damped, and position
   * advances by velocity. `deltaSec` chooses the number of micro-steps:
   * 1/60 = 1 step, larger gaps run a small number of substeps to stay
   * numerically stable.
   *
   * Returns positions for the calling renderer so it can draw without
   * holding an internal reference to the engine state.
   */
  tick(deltaSec: number): PositionSnapshot[] {
    if (this.nodes.length === 0) {
      this.lastKineticEnergy = 0;
      this.smoothedKineticEnergy = 0;
      return [];
    }
    const safeDt = Math.max(0, Math.min(deltaSec, 0.25));
    if (safeDt === 0) return this.snapshot();
    const targetFrame = 1 / 60;
    const substeps = Math.max(1, Math.min(4, Math.round(safeDt / targetFrame)));
    for (let step = 0; step < substeps; step++) this.runMicroStep();
    return this.snapshot();
  }

  /** Limit catch-up work on large canvases so a delayed frame cannot schedule
   * four expensive repulsion passes and delay the next frame in turn. */
  tickWithBudget(deltaSec: number, budgetMs = 4, now: () => number = () => performance.now()): PositionSnapshot[] {
    if (this.nodes.length <= 300) return this.tick(deltaSec);
    if (this.nodes.length === 0 || deltaSec <= 0) return this.snapshot();
    const substeps = Math.max(1, Math.min(4, Math.round(Math.min(deltaSec, 0.25) * 60)));
    const start = now();
    for (let step = 0; step < substeps; step++) {
      if (step > 0 && now() - start >= budgetMs) break;
      this.runMicroStep();
    }
    return this.snapshot();
  }

  /** Yield during large-graph repulsion without changing force accumulation order. */
  async tickSliced(
    yieldToBrowser: () => Promise<void>,
    onSlice?: (durationMs: number) => void,
    shouldContinue: () => boolean = () => true,
  ): Promise<boolean> {
    if (this.nodes.length === 0) return true;
    if (!shouldContinue()) return false;
    this.tickCount += 1;
    const accel = new Float64Array(this.nodes.length * 2);
    if (this.nodes.length > 300 && this.tickCount >= LARGE_GRAPH_COOLING_TICKS) {
      this.finishMicroStep(accel);
      return true;
    }
    let sliceStart = performance.now();
    if (this.nodes.length > this.opts.gridThreshold) {
      for (const _ of this.repulsionGridSteps(accel)) {
        if (!shouldContinue()) return false;
        onSlice?.(performance.now() - sliceStart);
        await yieldToBrowser();
        sliceStart = performance.now();
        if (!shouldContinue()) return false;
      }
    } else {
      this.applyRepulsionDense(accel);
    }
    if (!shouldContinue()) return false;
    this.applySprings(accel);
    this.applyCentering(accel);
    this.finishMicroStep(accel);
    onSlice?.(performance.now() - sliceStart);
    return true;
  }

  /** Run a single fixed-step physics integration. */
  private runMicroStep(): void {
    this.tickCount += 1;
    const accel = new Float64Array(this.nodes.length * 2);
    if (this.nodes.length <= 300 || this.tickCount < LARGE_GRAPH_COOLING_TICKS) {
      this.applyRepulsion(accel);
      this.applySprings(accel);
      this.applyCentering(accel);
    }

    this.finishMicroStep(accel);
  }

  private finishMicroStep(accel: Float64Array): void {
    const damping = this.opts.damping;
    const maxStep = this.opts.maxStep;
    const alpha = this.nodes.length > 300
      ? Math.max(0, 1 - this.tickCount / LARGE_GRAPH_COOLING_TICKS)
      : 1;
    let kineticEnergy = 0;

    for (let i = 0; i < this.nodes.length; i++) {
      const node = this.nodes[i];
      if (node.fixed) {
        node.vx = 0;
        node.vy = 0;
        continue;
      }
      // Unit-step Verlet-style update: v += F; v *= damping; x += v.
      node.vx = (node.vx + accel[i * 2] * alpha) * damping;
      node.vy = (node.vy + accel[i * 2 + 1] * alpha) * damping;
      const dx = clampStep(node.vx, maxStep);
      const dy = clampStep(node.vy, maxStep);
      node.x += dx;
      node.y += dy;
      kineticEnergy += node.vx * node.vx + node.vy * node.vy;
    }

    this.lastKineticEnergy = kineticEnergy;
    // IIR low-pass: 0.85 prior + 0.15 current → smooth out frame-to-frame jitter for stability check.
    this.smoothedKineticEnergy = this.smoothedKineticEnergy === 0
      ? kineticEnergy
      : this.smoothedKineticEnergy * 0.85 + kineticEnergy * 0.15;
    this.peakKineticEnergy = Math.max(this.peakKineticEnergy, this.smoothedKineticEnergy, 1);
  }

  /** Inspect a node by id. Returns undefined when the id is unknown. */
  getNode(id: string): LiveNode | undefined {
    const index = this.nodeIndex.get(id);
    return index !== undefined ? this.nodes[index] : undefined;
  }

  /**
   * Pin a node to a specific canvas position. Used by drag interaction; the
   * node stays fixed until unfix(id) is called.
   */
  setNodePosition(id: string, x: number, y: number, options: { reheat?: boolean } = {}): void {
    const node = this.getNode(id);
    if (!node) return;
    node.x = Number.isFinite(x) ? x : node.x;
    node.y = Number.isFinite(y) ? y : node.y;
    node.vx = 0;
    node.vy = 0;
    node.fixed = true;
    if (options.reheat !== false) {
      this.reheat();
      // Pinning a node injects energy into the system, so bump the smoothed
      // kinetic energy up enough that convergedRatio drops back below 1.
      // Inject 5% of peak energy when stuck to escape pathological local minima.
      this.smoothedKineticEnergy = Math.max(this.smoothedKineticEnergy, this.peakKineticEnergy * 0.05);
    }
  }

  /** Release a previously-pinned node back to free motion. */
  unfix(id: string): void {
    const node = this.getNode(id);
    if (!node) return;
    node.fixed = false;
    this.reheat();
  }

  /** Convenience: same as setNodePosition but keeps node mobile after the move. */
  moveNode(id: string, x: number, y: number): void {
    const node = this.getNode(id);
    if (!node) return;
    if (Number.isFinite(x)) node.x = x;
    if (Number.isFinite(y)) node.y = y;
    node.vx = 0;
    node.vy = 0;
    this.reheat();
  }

  /** Restart cooling after a graph edit or a real node move. */
  reheat(): void {
    if (this.nodes.length <= 300) return;
    this.tickCount = 0;
    this.smoothedKineticEnergy = Math.max(this.smoothedKineticEnergy, this.peakKineticEnergy * 0.05);
  }

  /**
   * Return how stable the layout is right now, expressed as 0..1.
   *   0   = high kinetic energy (just started or just disturbed)
   *   1   = essentially at rest
   * Renderers can stop animating once this exceeds a high threshold for
   * several consecutive frames.
   */
  convergedRatio(): number {
    if (this.nodes.length === 0) return 1;
    if (this.peakKineticEnergy <= 0) return 1;
    const ratio = 1 - this.smoothedKineticEnergy / this.peakKineticEnergy;
    if (!Number.isFinite(ratio)) return 1;
    if (ratio < 0) return 0;
    if (ratio > 1) return 1;
    return ratio;
  }

  /** Snapshot of every node's current position; defensively copied. */
  snapshot(): PositionSnapshot[] {
    return this.nodes.map((node) => ({
      id: node.id,
      x: node.x,
      y: node.y,
      vx: node.vx,
      vy: node.vy,
      fixed: node.fixed,
    }));
  }

  /**
   * Capture a sparse layout snapshot suitable for persistence across sessions.
   * Only nodes the user has manually placed (`fixed === true`) are recorded;
   * everything else stays subject to the deterministic disc seeding on the
   * next open.
   *
   * `roles` is an optional companion list — typically the role-filter chips
   * the user has currently hidden — so consumers can persist filter state in
   * the same blob.
   */
  serializeLayout(roles?: readonly string[]): SerializedForceLayout {
    const out: SerializedForceLayout = {
      version: 1,
      nodes: [],
    };
    for (const node of this.nodes) {
      if (!node.fixed) continue;
      if (!Number.isFinite(node.x) || !Number.isFinite(node.y)) continue;
      out.nodes.push({ id: node.id, x: node.x, y: node.y, fixed: true });
    }
    if (roles && roles.length) {
      out.roles = [...roles];
    }
    return out;
  }

  /**
   * Pre-position nodes from a saved snapshot. Call this **before** the first
   * tick(): for any node id present in both the snapshot and the engine, the
   * stored (x,y) becomes the new initial position; if `fixed` was true in the
   * snapshot, the node is also re-pinned.
   *
   * Stale ids (deleted notes between sessions) are dropped silently. Nodes
   * not mentioned in the snapshot keep their existing (deterministic) seed
   * position so callers don't have to special-case partial coverage.
   */
  applySerializedLayout(snapshot: SerializedForceLayout | null | undefined): void {
    if (!snapshot || snapshot.version !== 1 || !Array.isArray(snapshot.nodes)) return;
    for (const entry of snapshot.nodes) {
      if (!entry || typeof entry.id !== "string") continue;
      const index = this.nodeIndex.get(entry.id);
      if (index === undefined) continue;
      // Reject the whole entry on any non-finite coordinate. Half-updating
      // (writing only a valid x while keeping the seeded y, or vice versa)
      // would land the node in an unexpected diagonal place; safer to leave
      // both axes alone and let the deterministic seed stand.
      if (!Number.isFinite(entry.x) || !Number.isFinite(entry.y)) continue;
      const node = this.nodes[index];
      node.x = entry.x;
      node.y = entry.y;
      node.vx = 0;
      node.vy = 0;
      node.fixed = entry.fixed === true;
    }
    // Re-applying a curated layout does not inject kinetic energy; reset the
    // smoothed energy so convergedRatio reads as fully settled until something
    // (a drag, a filter change) actually disturbs the system.
    this.lastKineticEnergy = 0;
    this.smoothedKineticEnergy = 0;
  }

  /** All known nodes. Returned reference is stable; do not mutate. */
  getNodes(): readonly LiveNode[] {
    return this.nodes;
  }

  /** Bounding box helper for renderers fitting the camera. */
  bounds(): { minX: number; maxX: number; minY: number; maxY: number } {
    if (this.nodes.length === 0) {
      return { minX: -1, maxX: 1, minY: -1, maxY: 1 };
    }
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const node of this.nodes) {
      if (node.x < minX) minX = node.x;
      if (node.x > maxX) maxX = node.x;
      if (node.y < minY) minY = node.y;
      if (node.y > maxY) maxY = node.y;
    }
    return { minX, maxX, minY, maxY };
  }

  /** Last raw kinetic energy summed across nodes (for diagnostics/tests). */
  get kineticEnergy(): number {
    return this.lastKineticEnergy;
  }

  // ──────────────────────────────────────────────────────────────────────
  // Internals
  // ──────────────────────────────────────────────────────────────────────

  private applyRepulsion(accel: Float64Array): void {
    if (this.nodes.length < 2) return;
    if (this.nodes.length > this.opts.gridThreshold) {
      this.applyRepulsionGrid(accel);
      return;
    }
    this.applyRepulsionDense(accel);
  }

  private applyRepulsionDense(accel: Float64Array): void {
    const repulsion = this.opts.repulsion;
    const minSep = this.opts.minSeparation;
    const minSepSq = minSep * minSep;
    for (let i = 0; i < this.nodes.length; i++) {
      const a = this.nodes[i];
      for (let j = i + 1; j < this.nodes.length; j++) {
        const b = this.nodes[j];
        let dx = a.x - b.x;
        let dy = a.y - b.y;
        let distSq = dx * dx + dy * dy;
        if (distSq < 1e-6) {
          // Co-located nodes: nudge apart with a deterministic micro-vector.
          dx = ((fnv1aHash(a.id + b.id) % 1000) / 1000 - 0.5) * 0.5;
          dy = ((fnv1aHash(b.id + a.id) % 1000) / 1000 - 0.5) * 0.5;
          distSq = dx * dx + dy * dy + 1e-3;
        }
        const clampedSq = distSq < minSepSq ? minSepSq : distSq;
        const force = repulsion / clampedSq;
        const dist = Math.sqrt(distSq);
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        accel[i * 2] += fx;
        accel[i * 2 + 1] += fy;
        accel[j * 2] -= fx;
        accel[j * 2 + 1] -= fy;
      }
    }
  }

  private applyRepulsionGrid(accel: Float64Array): void {
    for (const _ of this.repulsionGridSteps(accel)) { /* Synchronous animation tick. */ }
  }

  private *repulsionGridSteps(accel: Float64Array): Generator<void> {
    const cellSize = Math.max(20, this.opts.gridCellSize);
    const repulsion = this.opts.repulsion;
    const minSep = this.opts.minSeparation;
    const minSepSq = minSep * minSep;
    const cellX = new Float64Array(this.nodes.length);
    const cellY = new Float64Array(this.nodes.length);
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < this.nodes.length; i++) {
      const cx = Math.floor(this.nodes[i].x / cellSize);
      const cy = Math.floor(this.nodes[i].y / cellSize);
      cellX[i] = cx;
      cellY[i] = cy;
      if (cx < minX) minX = cx;
      if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy;
      if (cy > maxY) maxY = cy;
      if ((i + 1) % FORCE_LAYOUT_SLICE_NODES === 0) yield;
    }
    const stride = maxY - minY + 3;
    const numericKeys = stride * (maxX - minX + 3) < Number.MAX_SAFE_INTEGER;
    const cellKey = (cx: number, cy: number): number | string => numericKeys
      ? (cx - minX) * stride + cy - minY
      : `${cx}:${cy}`;
    const grid = this.gridBuckets;
    for (const [key, bucket] of grid) {
      if (bucket.indices.length > 0) {
        bucket.indices.length = 0;
        bucket.x = 0;
        bucket.y = 0;
      }
      else grid.delete(key);
    }

    for (let i = 0; i < this.nodes.length; i++) {
      const node = this.nodes[i];
      const key = cellKey(cellX[i], cellY[i]);
      let bucket = grid.get(key);
      if (!bucket) {
        bucket = { indices: [], x: 0, y: 0 };
        grid.set(key, bucket);
      }
      bucket.indices.push(i);
      bucket.x += node.x;
      bucket.y += node.y;
      if ((i + 1) % FORCE_LAYOUT_SLICE_NODES === 0) yield;
    }

    yield;

    // No seen-pairs Set: the `j > i` filter alone guarantees each unordered
    // pair is visited exactly once. For pair (a, b) with a < b: when scanning
    // i=a we may find b in our 3×3 neighbourhood and process it; when scanning
    // i=b we may find a but j=a <= i=b skips the duplicate.
    for (let i = 0; i < this.nodes.length; i++) {
      const a = this.nodes[i];
      const cx = cellX[i];
      const cy = cellY[i];
      for (let dxCell = -1; dxCell <= 1; dxCell++) {
        for (let dyCell = -1; dyCell <= 1; dyCell++) {
          const key = cellKey(cx + dxCell, cy + dyCell);
          const bucket = grid.get(key);
          if (!bucket) continue;
          if (bucket.indices.length > 2) {
            const ownCell = dxCell === 0 && dyCell === 0;
            const mass = bucket.indices.length - (ownCell ? 1 : 0);
            if (mass === 0) continue;
            let dx = a.x - (bucket.x - (ownCell ? a.x : 0)) / mass;
            let dy = a.y - (bucket.y - (ownCell ? a.y : 0)) / mass;
            let distSq = dx * dx + dy * dy;
            if (distSq < 1e-6) {
              dx = ((fnv1aHash(a.id + key) % 1000) / 1000 - 0.5) * 0.5;
              dy = ((fnv1aHash(key + a.id) % 1000) / 1000 - 0.5) * 0.5;
              distSq = dx * dx + dy * dy + 1e-3;
            }
            const force = repulsion * mass / Math.max(distSq, minSepSq) / Math.sqrt(distSq);
            accel[i * 2] += dx * force;
            accel[i * 2 + 1] += dy * force;
            continue;
          }
          for (let bi = 0; bi < bucket.indices.length; bi++) {
            const j = bucket.indices[bi];
            if (j <= i) continue;
            const b = this.nodes[j];
            let dx = a.x - b.x;
            let dy = a.y - b.y;
            let distSq = dx * dx + dy * dy;
            if (distSq < 1e-6) {
              dx = ((fnv1aHash(a.id + b.id) % 1000) / 1000 - 0.5) * 0.5;
              dy = ((fnv1aHash(b.id + a.id) % 1000) / 1000 - 0.5) * 0.5;
              distSq = dx * dx + dy * dy + 1e-3;
            }
            const clampedSq = distSq < minSepSq ? minSepSq : distSq;
            const force = repulsion / clampedSq;
            const dist = Math.sqrt(distSq);
            const fx = (dx / dist) * force;
            const fy = (dy / dist) * force;
            accel[i * 2] += fx;
            accel[i * 2 + 1] += fy;
            accel[j * 2] -= fx;
            accel[j * 2 + 1] -= fy;
          }
        }
      }
      if ((i + 1) % FORCE_LAYOUT_SLICE_NODES === 0) yield;
    }
  }

  private applySprings(accel: Float64Array): void {
    const k = this.opts.springStrength;
    const rest = this.opts.springRestLength;
    for (const pair of this.edgePairs) {
      const i = pair.source;
      const j = pair.target;
      const a = this.nodes[i];
      const b = this.nodes[j];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dist = Math.sqrt(dx * dx + dy * dy) || 1e-3;
      const ux = dx / dist;
      const uy = dy / dist;
      // Hooke's law: F = -k * (dist - rest); positive force pulls A toward B.
      const magnitude = k * (dist - rest);
      const fx = ux * magnitude;
      const fy = uy * magnitude;
      accel[i * 2] += fx;
      accel[i * 2 + 1] += fy;
      accel[j * 2] -= fx;
      accel[j * 2 + 1] -= fy;
    }
  }

  private applyCentering(accel: Float64Array): void {
    const c = this.opts.centerStrength;
    if (c <= 0) return;
    for (let i = 0; i < this.nodes.length; i++) {
      const node = this.nodes[i];
      accel[i * 2] -= node.x * c;
      accel[i * 2 + 1] -= node.y * c;
    }
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Edge input helpers
// ────────────────────────────────────────────────────────────────────────────

/**
 * Edge input is intentionally permissive: callers can pass `LiveEdge`
 * directly, the existing `NotebookGraphRelation` shape (`fromPath/toPath`),
 * or any custom shape that uses source/target/from/to.
 *
 * The engine resolves the endpoint id via the precedence:
 *   `source` > `from` > `fromPath` > `sourceId`  (and the symmetric pair)
 */
type LiveEdgeInput =
  | LiveEdge
  | NotebookGraphRelation
  | {
      source?: string;
      target?: string;
      from?: string;
      to?: string;
      fromPath?: string;
      toPath?: string;
      kind?: string;
      label?: string;
    };

function pickEndpoint(
  raw: Record<string, unknown>,
  primary: string,
  alt: string,
  alt2: string,
): string {
  const value = (raw[primary] ?? raw[alt] ?? raw[alt2]) as unknown;
  return typeof value === "string" ? value : "";
}

// ────────────────────────────────────────────────────────────────────────────
// High-level helper for the modal
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build a ForceLayout pre-populated from an existing NotebookGraph. Edge
 * endpoints in the canonical model use `fromPath`/`toPath`, so we map them
 * onto node ids via the supplied node list.
 */
export function buildForceLayoutFromGraph(
  graph: NotebookGraph,
  options?: ForceLayoutOptions,
): ForceLayout {
  const layout = new ForceLayout(options);
  layout.addNodes(graph.nodes);
  const pathToId = new Map<string, string>();
  for (const node of graph.nodes) {
    pathToId.set(node.path, node.id);
  }
  layout.addEdges(graph.relations.map((relation) => ({
    source: pathToId.get(relation.fromPath) ?? "",
    target: pathToId.get(relation.toPath) ?? "",
    kind: relation.kind,
    label: relation.label,
  })));
  return layout;
}

// ────────────────────────────────────────────────────────────────────────────
// Presentation helpers shared by the Knowledge graph and Connections Center
// ────────────────────────────────────────────────────────────────────────────

const SURROGATE = /[\uD800-\uDFFF]/;

/**
 * Shorten `value` to at most `max` characters by replacing its middle with
 * "…", so both the start and the distinguishing end survive
 * ("MSA_Built-in_pro…MSA_2026-09-19"). Counts code points, so a surrogate
 * pair is never split.
 */
export function middleTruncate(value: string, max: number): string {
  if (!value) return "";
  if (value.length <= max) return value;
  if (max <= 1) return "…";
  const keep = max - 1;
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  // Plain UTF-16 text (the common case) slices directly; text with surrogate
  // pairs is split by code point.
  if (!SURROGATE.test(value)) {
    return `${value.slice(0, head).trimEnd()}…${value.slice(value.length - tail).trimStart()}`;
  }
  const chars = Array.from(value);
  if (chars.length <= max) return value;
  return `${chars.slice(0, head).join("").trimEnd()}…${chars.slice(chars.length - tail).join("").trimStart()}`;
}

/**
 * Split a label into a head that CSS may ellipsize and a tail of the last
 * `tailChars` characters that always shows. Rendered as two spans, this gives
 * a middle ellipsis at any container width. Short labels keep an empty tail.
 */
export function splitLabelForMiddleEllipsis(
  value: string,
  tailChars = 14,
): { head: string; tail: string } {
  const chars = Array.from(value ?? "");
  if (chars.length <= tailChars + 8) return { head: value ?? "", tail: "" };
  return {
    head: chars.slice(0, chars.length - tailChars).join(""),
    tail: chars.slice(chars.length - tailChars).join(""),
  };
}

/**
 * For every node whose title repeats in `nodes`, the text that tells it
 * apart from its namesakes: the folder path, or the full path without ".md"
 * when two namesakes share a folder. Nodes with unique titles are absent
 * from the result. Values are untruncated; callers shorten them for display.
 */
export function titleDisambiguators(
  nodes: Iterable<{ id: string; title?: string; path?: string }>,
): Map<string, string> {
  const groups = new Map<string, Array<{ id: string; path: string }>>();
  for (const node of nodes) {
    const title = (node.title || node.id).trim();
    let group = groups.get(title);
    if (!group) {
      group = [];
      groups.set(title, group);
    }
    group.push({ id: node.id, path: node.path ?? "" });
  }
  const result = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const folders = group.map((entry) => {
      const slash = entry.path.lastIndexOf("/");
      return slash > 0 ? entry.path.slice(0, slash) : "";
    });
    const foldersDiffer = new Set(folders).size === group.length;
    group.forEach((entry, index) => {
      const context = foldersDiffer
        ? folders[index] || "Vault root"
        : entry.path.replace(/\.md$/i, "") || entry.id;
      result.set(entry.id, context);
    });
  }
  return result;
}

/**
 * CSS custom property that colours a graph role. Roles read the shared
 * `--molbio-color-<role>` palette, except "source": `--molbio-color-source`
 * is also the GenBank source-feature colour, so the role has its own token.
 */
export function roleColorToken(role: string): string {
  return role === "source" ? "--molbio-color-role-source" : `--molbio-color-${role}`;
}

/** Alpha for nodes and edges outside the focused neighbourhood. */
export const NEIGHBORHOOD_DIM_ALPHA = 0.15;
/** Duration of the dim fade when focus is gained or lost. */
export const NEIGHBORHOOD_FADE_MS = 140;

/**
 * Neighbourhood focus for a live graph canvas. While a node is focused
 * (hovered or selected), that node, its neighbours, and the edges touching
 * it draw at full strength; every other node and edge fades to
 * NEIGHBORHOOD_DIM_ALPHA. The neighbour set is the engine's adjacency set
 * (ForceLayout.neighbors), so a frame allocates nothing.
 */
export class NeighborhoodFocus {
  private focusId: string | null = null;
  private neighborIds: ReadonlySet<string> = EMPTY_NEIGHBORS;
  /** 0 = nothing dimmed, 1 = non-neighbours fully dimmed. */
  private mix = 0;
  private fadeFrom = 0;
  private fadeTarget = 0;
  private fadeStart = 0;
  private fadeInstant = false;

  /**
   * Focus `id` (null clears focus) for the frame painted at `now`.
   * `neighbors` is the engine's adjacency for `id`, passed every frame so a
   * rebuilt layout never leaves a stale set behind. Moving focus from one
   * node to another switches at once; only gaining or losing focus fades,
   * and `reducedMotion()` (read once per fade) makes that instant too.
   * Returns true while the fade still needs frames.
   */
  update(
    id: string | null,
    neighbors: ReadonlySet<string> | null,
    now: number,
    reducedMotion: () => boolean,
  ): boolean {
    if (id !== null) {
      this.focusId = id;
      this.neighborIds = neighbors ?? EMPTY_NEIGHBORS;
    }
    const target = id !== null ? 1 : 0;
    if (target !== this.fadeTarget) {
      this.fadeTarget = target;
      this.fadeFrom = this.mix;
      this.fadeStart = now;
      this.fadeInstant = reducedMotion();
    }
    if (this.fadeInstant) {
      this.mix = target;
    } else {
      const t = Math.max(0, Math.min(1, (now - this.fadeStart) / NEIGHBORHOOD_FADE_MS));
      this.mix = this.fadeFrom + (target - this.fadeFrom) * t;
    }
    if (target === 0 && this.mix <= 0) {
      this.mix = 0;
      this.focusId = null;
      this.neighborIds = EMPTY_NEIGHBORS;
    }
    return this.mix !== target;
  }

  /** True while any dimming is drawn (including a fade-out). */
  get active(): boolean {
    return this.focusId !== null && this.mix > 0;
  }

  /** True when `id` is the focused node or one of its neighbours. */
  includes(id: string): boolean {
    return this.focusId !== null && (id === this.focusId || this.neighborIds.has(id));
  }

  /** Alpha multiplier for a node: 1 inside the neighbourhood or without focus. */
  nodeAlpha(id: string): number {
    if (!this.active || this.includes(id)) return 1;
    return this.dimmedAlpha();
  }

  /** Alpha multiplier for an edge: 1 when it touches the focused node. */
  edgeAlpha(source: string, target: string): number {
    if (!this.active || source === this.focusId || target === this.focusId) return 1;
    return this.dimmedAlpha();
  }

  /** Drop focus at once, e.g. when the graph is rebuilt. */
  reset(): void {
    this.focusId = null;
    this.neighborIds = EMPTY_NEIGHBORS;
    this.mix = 0;
    this.fadeFrom = 0;
    this.fadeTarget = 0;
  }

  private dimmedAlpha(): number {
    return NEIGHBORHOOD_DIM_ALPHA + (1 - this.mix) * (1 - NEIGHBORHOOD_DIM_ALPHA);
  }
}
