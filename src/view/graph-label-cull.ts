/**
 * src/view/graph-label-cull.ts
 *
 * Graph label cull-or-cluster heuristic.
 *
 * Pure helpers used by the Knowledge Graph (NotebookGraphModal) and the
 * Connections Center to keep label density readable at the default zoom.
 *
 * Two complementary strategies are exported:
 *   1. `cullLabelsByDensity` — bucket nodes into 100×100 px (configurable)
 *      cells and cap how many labels can render per cell. Lower-priority
 *      labels in over-stuffed cells are culled so dense clusters degrade to
 *      "the most important N" instead of an unreadable hairball.
 *   2. `resolveLabelOverlaps` — given candidate label rectangles in priority
 *      order, returns the subset that fit without overlap. The connections
 *      center already used a private version of this; it now lives here so
 *      both surfaces share one definition.
 *
 * The module is intentionally framework-free (no DOM, no Obsidian) so it can
 * be unit tested without a renderer.
 */

// ────────────────────────────────────────────────────────────────────────────
// Density culling
// ────────────────────────────────────────────────────────────────────────────

export interface LabelDensityNode {
  /** Stable id used to flag this node as "label culled". */
  readonly id: string;
  /** Screen-space x. Cells are quantized in screen px so pan/zoom is honored. */
  readonly x: number;
  readonly y: number;
  /**
   * Higher = more important = retained over peers in the same cell.
   * Typical inputs: degree, recency, "pinned" boost for hovered/selected/target.
   */
  readonly priority: number;
}

export interface CullByDensityOptions {
  /** Cell width in screen pixels. Defaults to 100. */
  cellW?: number;
  /** Cell height in screen pixels. Defaults to 100. */
  cellH?: number;
  /**
   * Maximum labels rendered per cell. Excess labels (lowest priority first)
   * are added to the culled set. Defaults to 5.
   */
  thresholdPerCell?: number;
  /**
   * Node ids that must never be culled regardless of cell density. Use this
   * for hovered / selected / dragging / target / list-highlighted nodes so
   * user-affordance labels never disappear under the heuristic.
   */
  pinned?: ReadonlySet<string>;
}

export interface CullByDensityResult {
  /** Node ids whose labels should be hidden. */
  culled: Set<string>;
  /**
   * Per-cell metadata so callers can render "+N more" cluster pills.
   * Only includes cells that exceeded the threshold (i.e. produced culls).
   */
  clusters: Array<{
    cellKey: string;
    cellX: number;
    cellY: number;
    kept: string[];
    hiddenIds: string[];
    hiddenCount: number;
  }>;
}

/**
 * Cull labels using a uniform spatial grid. Pure & deterministic — does not
 * read DOM or mutate inputs.
 *
 * Algorithm:
 *   1. Bucket each node into a (floor(x/cellW), floor(y/cellH)) cell.
 *   2. For each cell with more than `thresholdPerCell` nodes, sort by priority
 *      desc and put the lower-priority tail into the culled set.
 *   3. Pinned ids are protected — they always render, and they don't consume
 *      a slot from the threshold budget (so pinning a node won't push a
 *      different important label out).
 *
 * Complexity: O(n) bucketing + O(k log k) per overflowing cell.
 */
export function cullLabelsByDensity(
  nodes: ReadonlyArray<LabelDensityNode>,
  options: CullByDensityOptions = {},
): CullByDensityResult {
  const cellW = options.cellW ?? 100;
  const cellH = options.cellH ?? 100;
  const threshold = Math.max(1, options.thresholdPerCell ?? 5);
  const pinned = options.pinned ?? EMPTY_SET;

  if (cellW <= 0 || cellH <= 0) {
    throw new Error(
      `cullLabelsByDensity: cellW (${cellW}) and cellH (${cellH}) must be positive`,
    );
  }

  // Group node ids by cell. Use string keys so negative cell coords work.
  const cellMap = new Map<string, LabelDensityNode[]>();
  for (const node of nodes) {
    const cx = Math.floor(node.x / cellW);
    const cy = Math.floor(node.y / cellH);
    const key = `${cx},${cy}`;
    const bucket = cellMap.get(key);
    if (bucket) bucket.push(node);
    else cellMap.set(key, [node]);
  }

  const culled = new Set<string>();
  const clusters: CullByDensityResult["clusters"] = [];

  for (const [cellKey, bucket] of cellMap) {
    // Pinned ids always survive AND don't consume slots from the threshold
    // budget. Splitting them up front keeps the heuristic stable across
    // hover/selection state changes.
    const pinnedInCell: LabelDensityNode[] = [];
    const candidates: LabelDensityNode[] = [];
    for (const n of bucket) {
      if (pinned.has(n.id)) pinnedInCell.push(n);
      else candidates.push(n);
    }

    if (candidates.length <= threshold) continue;

    // Higher priority first; ties broken by id for determinism (so the same
    // input always produces the same kept/culled split — important for tests
    // and for avoiding label flicker when state churns).
    candidates.sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

    const kept = candidates.slice(0, threshold);
    const dropped = candidates.slice(threshold);
    for (const n of dropped) culled.add(n.id);

    const [cxStr, cyStr] = cellKey.split(",");
    clusters.push({
      cellKey,
      cellX: Number(cxStr) * cellW,
      cellY: Number(cyStr) * cellH,
      kept: [...pinnedInCell.map((n) => n.id), ...kept.map((n) => n.id)],
      hiddenIds: dropped.map((n) => n.id),
      hiddenCount: dropped.length,
    });
  }

  return { culled, clusters };
}

// ────────────────────────────────────────────────────────────────────────────
// Overlap resolution
// ────────────────────────────────────────────────────────────────────────────

export interface LabelRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** Camera-space viewport for rejecting graph geometry before canvas path work. */
export function graphWorldViewport(
  width: number, height: number, cameraX: number, cameraY: number, scale: number, marginPx = 0,
): LabelRect {
  const halfW = width / 2;
  const halfH = height / 2;
  return {
    left: (cameraX - halfW - marginPx) / scale,
    right: (cameraX + halfW + marginPx) / scale,
    top: (cameraY - halfH - marginPx) / scale,
    bottom: (cameraY + halfH + marginPx) / scale,
  };
}

export function graphPointVisible(x: number, y: number, viewport: LabelRect): boolean {
  return x >= viewport.left && x <= viewport.right && y >= viewport.top && y <= viewport.bottom;
}

/** Segment/viewport intersection, including segments whose endpoints are both offscreen. */
export function graphSegmentVisible(
  ax: number, ay: number, bx: number, by: number, viewport: LabelRect,
): boolean {
  const dx = bx - ax;
  const dy = by - ay;
  let near = 0;
  let far = 1;
  if (dx === 0) {
    if (ax < viewport.left || ax > viewport.right) return false;
  } else {
    const a = (viewport.left - ax) / dx;
    const b = (viewport.right - ax) / dx;
    near = Math.max(near, Math.min(a, b));
    far = Math.min(far, Math.max(a, b));
    if (near > far) return false;
  }
  if (dy === 0) {
    if (ay < viewport.top || ay > viewport.bottom) return false;
  } else {
    const a = (viewport.top - ay) / dy;
    const b = (viewport.bottom - ay) / dy;
    near = Math.max(near, Math.min(a, b));
    far = Math.min(far, Math.max(a, b));
  }
  return near <= far;
}

export interface OverlapCandidate {
  /** Stable id — used as the key in the returned visibility set. */
  readonly id: string;
  /** Screen-space label bbox after padding. */
  readonly rect: LabelRect;
  /** Higher = drawn first = more likely to survive overlap pruning. */
  readonly score: number;
  /**
   * If true, this label always renders even when it overlaps a previously
   * placed one. Use for the "target" / focused node so the user's anchor
   * never disappears.
   */
  readonly forceShow?: boolean;
  /**
   * Other placements to try, in order, when `rect` collides (for example
   * above, right, or left of the node). The rect actually used is reported
   * in `placed`.
   */
  readonly alternates?: ReadonlyArray<LabelRect>;
  /**
   * When no placement is clear of node disks, allow one that only avoids
   * other labels. Use for a few landmark labels in a dense graph; the caller
   * draws them on a halo so the text reads over the dots beneath.
   */
  readonly overNodes?: boolean;
}

export interface ResolveOverlapsOptions {
  /** Optional canvas viewport. Labels fully outside are excluded. */
  viewport?: LabelRect;
  /** Screen-space node disks. Only forceShow and overNodes labels may cross them. */
  obstacles?: ReadonlyArray<{ x: number; y: number; radius: number }>;
  /**
   * Max non-pinned labels to keep. Use Infinity (default) to disable.
   * Pinned candidates (`forceShow`) bypass this cap.
   */
  maxLabels?: number;
  /**
   * Screen-space edges as [ax, ay, bx, by]. Given (even empty), a label takes
   * the clear placement crossed by the fewest, a landmark over dots covers the
   * fewest, and a label about to be dropped first tries moving the one label
   * that blocks it. Without it, placement is plain first-fit.
   */
  segments?: ReadonlyArray<readonly [number, number, number, number]>;
  /** Dimmed node disks, used with `segments`: a placement may cover one at the cost of three edge crossings. */
  dimmed?: ReadonlyArray<{ x: number; y: number; radius: number }>;
  /** With `segments`: the crossings a spot other than the first must save to be taken, so labels keep one side. */
  firstSpotBias?: number;
}

export interface ResolveOverlapsResult {
  /** Ids of labels that survived. */
  visible: Set<string>;
  /** Final placed rects in draw order, for callers that need bbox info. */
  placed: Array<{ id: string; rect: LabelRect }>;
}

/**
 * Greedy overlap solver: iterate candidates in priority order and keep each
 * one only if it doesn't overlap an already-kept rect (forceShow bypasses
 * the overlap test). Out-of-viewport labels are skipped when `viewport` is
 * provided. A candidate with `alternates` takes its first placement that is
 * clear; a forceShow candidate with no clear placement keeps `rect`.
 *
 * This is the classic "first-fit" label placement heuristic — O(n²) in the
 * worst case but n here is the visible-label count (≤ ~50 in the worst real
 * graph), which is fine for per-frame work.
 */
export function resolveLabelOverlaps(
  candidates: ReadonlyArray<OverlapCandidate>,
  options: ResolveOverlapsOptions = {},
): ResolveOverlapsResult {
  const viewport = options.viewport;
  const maxLabels = options.maxLabels ?? Number.POSITIVE_INFINITY;
  type Disk = { x: number; y: number; radius: number };
  const cellSize = 64;
  const gridOf = (disks: ReadonlyArray<Disk>): Map<string, Disk[]> => {
    const cells = new Map<string, Disk[]>();
    for (const disk of disks) {
      const left = Math.floor((disk.x - disk.radius) / cellSize);
      const right = Math.floor((disk.x + disk.radius) / cellSize);
      const top = Math.floor((disk.y - disk.radius) / cellSize);
      const bottom = Math.floor((disk.y + disk.radius) / cellSize);
      for (let x = left; x <= right; x++) {
        for (let y = top; y <= bottom; y++) {
          const key = `${x},${y}`;
          const cell = cells.get(key) ?? [];
          cell.push(disk);
          cells.set(key, cell);
        }
      }
    }
    return cells;
  };
  const obstacleCells = gridOf(options.obstacles ?? []);
  const dimmedCells = gridOf(options.dimmed ?? []);

  const onScreen = (rect: LabelRect): boolean => !viewport || rectsIntersect(rect, viewport);
  const placementsOf = (candidate: OverlapCandidate): ReadonlyArray<LabelRect> =>
    candidate.alternates?.length ? [candidate.rect, ...candidate.alternates] : [candidate.rect];

  // Off-screen labels cannot affect placement. Filter before sorting when a
  // large graph has far more nodes than the viewport can show.
  const sorted = (viewport && candidates.length > 100
    ? candidates.filter((candidate) => placementsOf(candidate).some(onScreen))
    : [...candidates]).sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const visible = new Set<string>();
  const placed: Array<{ id: string; rect: LabelRect }> = [];
  // Each placed label's other spots, parallel to `placed` (none for a pinned one).
  const spotsOf: Array<ReadonlyArray<LabelRect>> = [];
  let nonPinnedKept = 0;
  // The node disks a rect covers; `first` stops at one.
  const dotsUnder = (rect: LabelRect, first: boolean, cells = obstacleCells): number => {
    const hit = new Set<object>();
    for (let x = Math.floor(rect.left / cellSize); x <= Math.floor(rect.right / cellSize); x++) {
      for (let y = Math.floor(rect.top / cellSize); y <= Math.floor(rect.bottom / cellSize); y++) {
        for (const disk of cells.get(`${x},${y}`) ?? []) {
          if (rectOverlapsDisk(rect, disk)) { hit.add(disk); if (first) return 1; }
        }
      }
    }
    return hit.size;
  };
  const hitsNode = (rect: LabelRect): boolean => dotsUnder(rect, true) > 0;
  const hitsLabel = (rect: LabelRect): boolean => placed.some((p) => rectsOverlap(rect, p.rect));
  const clear = (rect: LabelRect): boolean => !hitsNode(rect) && !dotsUnder(rect, true, dimmedCells);
  const segments = options.segments;
  // The earliest placement with the fewest edge crossings and dimmed dots and, over dots, the fewest dots covered.
  const bias = options.firstSpotBias ?? 0;
  const crossings = (r: LabelRect): number => {
    let n = 0;
    for (const [ax, ay, bx, by] of segments ?? []) if (graphSegmentVisible(ax, ay, bx, by, r)) n += 1;
    return n;
  };
  const cheapest = (rects: LabelRect[], overDots: boolean, first?: LabelRect): LabelRect | undefined => {
    if (!segments) return rects[0];
    // With a bias, the first spot stays unless another saves `bias` or more
    // crossings; nothing else moves it.
    if (bias > 0 && first && rects[0] === first && !overDots) {
      const own = crossings(first);
      let best = first;
      let least = own;
      for (const r of rects) {
        const n = crossings(r);
        if (r !== first && own - n >= bias && n < least) { least = n; best = r; }
      }
      return best;
    }
    let best: LabelRect | undefined;
    let least = Number.POSITIVE_INFINITY;
    for (const r of rects) {
      let cost = (dimmedCells.size ? dotsUnder(r, false, dimmedCells) * 3 : 0) + (r === first ? 0 : bias);
      if (overDots) cost += dotsUnder(r, false) * 1000;
      for (const [ax, ay, bx, by] of segments) if (graphSegmentVisible(ax, ay, bx, by, r)) cost += 1;
      if (cost < least) { least = cost; best = r; }
      if (cost === 0) break;
    }
    return best;
  };

  for (const c of sorted) {
    if (!c.forceShow && nonPinnedKept >= maxLabels) continue;
    const placements = placementsOf(c).filter(onScreen);
    if (placements.length === 0) continue;
    const free = placements.filter((r) => !hitsLabel(r));
    let rect = cheapest(free.filter((r) => !hitsNode(r)), false, c.rect);
    if (!rect && c.overNodes) rect = cheapest(free, true, c.rect);
    if (!rect && c.forceShow) rect = placements[0];
    // Before dropping the label, move the one label blocking a spot clear of
    // dots (dimmed too) to the one of its other such spots that crosses the
    // fewest edges (the earliest on a tie).
    for (const r of !rect && segments ? placements.filter(clear) : []) {
      const blockers = placed.flatMap((p, i) => (rectsOverlap(r, p.rect) ? [i] : []));
      if (blockers.length !== 1) continue;
      const i = blockers[0];
      let spot: LabelRect | undefined;
      let least = Number.POSITIVE_INFINITY;
      for (const s of spotsOf[i]) {
        if (s === placed[i].rect || rectsOverlap(s, r) || !clear(s)
          || !placed.every((p, j) => j === i || !rectsOverlap(s, p.rect))) continue;
        const n = crossings(s);
        if (n < least) { least = n; spot = s; if (n === 0) break; }
      }
      if (!spot) continue;
      placed[i].rect = spot;
      rect = r;
      break;
    }
    if (!rect) continue;

    visible.add(c.id);
    placed.push({ id: c.id, rect });
    spotsOf.push(c.forceShow ? [] : placements);
    if (!c.forceShow) nonPinnedKept += 1;
  }

  return { visible, placed };
}

// ────────────────────────────────────────────────────────────────────────────
// Cluster pill helper
// ────────────────────────────────────────────────────────────────────────────

export interface ClusterPill {
  /** Bottom-right corner of the cell, used as anchor for the pill. */
  anchorX: number;
  anchorY: number;
  /** "+N more" — caller renders this as overlay text. */
  label: string;
  /** Hidden node ids; surfaced on hover to expand or list them. */
  hiddenIds: string[];
}

/**
 * Convert density-cull cluster metadata into pill descriptors for the renderer.
 * Renderers can position the pill at (anchorX, anchorY) — typically the cell
 * center or bottom-right — and show `label` ("+5 more") with `hiddenIds` for
 * hover expansion.
 */
export function clusterPills(
  result: CullByDensityResult,
  cellW = 100,
  cellH = 100,
): ClusterPill[] {
  const pills: ClusterPill[] = [];
  for (const c of result.clusters) {
    if (c.hiddenCount <= 0) continue;
    pills.push({
      anchorX: c.cellX + cellW * 0.5,
      anchorY: c.cellY + cellH * 0.5,
      label: `+${c.hiddenCount} more`,
      hiddenIds: c.hiddenIds,
    });
  }
  return pills;
}

// ────────────────────────────────────────────────────────────────────────────
// Internal geometry helpers
// ────────────────────────────────────────────────────────────────────────────

/** Rect overlap test — same convention as canvas bbox (right/bottom exclusive). */
export function rectsOverlap(a: LabelRect, b: LabelRect): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

/** Rect intersection (touching counts) — used to clip labels to viewport. */
/**
 * Shift a label rect sideways so it lies inside [minX, maxX]. A label centred
 * under a dot near the canvas edge then stays readable instead of being cut
 * by the edge. A rect wider than the span keeps its left edge at minX.
 */
export function clampLabelRectX(rect: LabelRect, minX: number, maxX: number): LabelRect {
  let shift = 0;
  if (rect.left < minX) shift = minX - rect.left;
  else if (rect.right > maxX) shift = Math.max(minX - rect.left, maxX - rect.right);
  return shift === 0 ? rect : { ...rect, left: rect.left + shift, right: rect.right + shift };
}

/** The vertical twin of `clampLabelRectX`: a rect taller than the span keeps its top at minY. */
export function clampLabelRectY(rect: LabelRect, minY: number, maxY: number): LabelRect {
  let shift = 0;
  if (rect.top < minY) shift = minY - rect.top;
  else if (rect.bottom > maxY) shift = Math.max(minY - rect.top, maxY - rect.bottom);
  return shift === 0 ? rect : { ...rect, top: rect.top + shift, bottom: rect.bottom + shift };
}

export function rectsIntersect(a: LabelRect, b: LabelRect): boolean {
  return a.right >= b.left && a.left <= b.right && a.bottom >= b.top && a.top <= b.bottom;
}

export function rectOverlapsDisk(rect: LabelRect, disk: { x: number; y: number; radius: number }): boolean {
  const nearestX = Math.max(rect.left, Math.min(disk.x, rect.right));
  const nearestY = Math.max(rect.top, Math.min(disk.y, rect.bottom));
  return (nearestX - disk.x) ** 2 + (nearestY - disk.y) ** 2 < disk.radius ** 2;
}

/** A string's user-perceived characters, so a cut never splits one. */
function graphemes(text: string): string[] {
  const Segmenter = (Intl as unknown as { Segmenter?: new () => { segment(s: string): Iterable<{ segment: string }> } }).Segmenter;
  return Segmenter ? Array.from(new Segmenter().segment(text), (part) => part.segment) : Array.from(text);
}

/** Offsets just after each space, "-" or "_" that is a character of its own
 *  (a "-" carrying a combining mark is not), with text on both sides. */
function breakPoints(text: string): number[] {
  const out: number[] = [];
  let at = 0;
  for (const part of graphemes(text)) {
    at += part.length;
    if ((part === " " || part === "-" || part === "_") && at < text.length
      && text.slice(0, at).trim() && text.slice(at).trim()) out.push(at);
  }
  return out;
}

/**
 * A graph label's lines: the whole title on one line when it is no wider than
 * `width`, else broken after a space, "-" or "_" into the two most even lines.
 * A line wider than `maxWidth` ends at the last break point that fits, with
 * "…"; only a word wider than `maxWidth` is cut inside, by whole characters.
 * With `keepEnd`, the cut takes the middle out so the title's end shows (for
 * two names that would otherwise read the same). `measure` returns a
 * string's width in the label's font.
 */
export function wrapGraphLabel(
  title: string,
  width: number,
  maxWidth: number,
  measure: (text: string) => number,
  keepEnd = false,
): string[] {
  const text = title.trim();
  if (!text || measure(text) <= width) return text ? [text] : [];
  const breaks = breakPoints(text);
  const head = (i: number): string => text.slice(0, i).trimEnd();
  const tail = (i: number): string => text.slice(i).trimStart();
  let best: string[] | null = null;
  let bestWidth = Number.POSITIVE_INFINITY;
  for (const i of breaks) {
    const wide = Math.max(measure(head(i)), measure(tail(i)));
    if (wide < bestWidth) { bestWidth = wide; best = [head(i), tail(i)]; }
  }
  if (best && bestWidth <= maxWidth) return best;
  if (keepEnd) {
    // Middle cut: as much of the start and of the end as two lines hold.
    const chars = graphemes(text);
    let cut = Math.ceil(chars.length / 2);
    let lead = chars.slice(0, cut).join("");
    let rest = chars.slice(cut).join("");
    while (rest.length > 1 && measure(`…${rest}`) > maxWidth) rest = graphemes(rest).slice(1).join("");
    while (lead.length > 1 && measure(lead) > maxWidth) { cut--; lead = chars.slice(0, cut).join(""); }
    return [lead.trimEnd(), `…${rest.trimStart()}`];
  }
  // The first line ends at the last break point that fits; the second holds
  // the rest, ending at its own last fitting break point with "…".
  const cutChars = (line: string): string => {
    const chars = graphemes(line);
    let end = chars.length - 1;
    while (end > 1 && measure(`${chars.slice(0, end).join("").trimEnd()}…`) > maxWidth) end--;
    return `${chars.slice(0, end).join("").trimEnd()}…`;
  };
  const fitting = breaks.filter((i) => measure(head(i)) <= maxWidth);
  const first = fitting.length ? head(fitting[fitting.length - 1]) : cutChars(text);
  if (!fitting.length) return [first];
  const restText = tail(fitting[fitting.length - 1]);
  if (measure(restText) <= maxWidth) return [first, restText];
  // The second line ends at its last break point that fits with "…"; when
  // none does, at its first word that fits alone (the "…" may then pass
  // the cap by its own width); only a first word too wide is cut inside.
  const restBreaks = breakPoints(restText);
  const ended = (i: number): string => `${restText.slice(0, i).trimEnd()}…`;
  const withMark = restBreaks.filter((i) => measure(ended(i)) <= maxWidth);
  if (withMark.length) return [first, ended(withMark[withMark.length - 1])];
  if (restBreaks.length && measure(restText.slice(0, restBreaks[0]).trimEnd()) <= maxWidth) {
    return [first, ended(restBreaks[0])];
  }
  return [first, cutChars(restText)];
}

/** Lines per id for a set of titles: names that would read the same after a
 *  cut are cut in the middle instead, so their ends tell them apart. */
export function wrapGraphLabels(
  titles: ReadonlyMap<string, string>,
  wrap: (id: string, title: string, keepEnd: boolean) => string[],
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const byText = new Map<string, Set<string>>();
  for (const [id, title] of titles) {
    const lines = wrap(id, title, false);
    out.set(id, lines);
    const key = lines.join("\n");
    const set = byText.get(key) ?? new Set<string>();
    set.add(title);
    byText.set(key, set);
  }
  for (const [id, title] of titles) {
    const lines = out.get(id) ?? [];
    if ((byText.get(lines.join("\n"))?.size ?? 0) > 1) out.set(id, wrap(id, title, true));
  }
  return out;
}

const EMPTY_SET: ReadonlySet<string> = new Set();
