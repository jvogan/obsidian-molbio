/**
 * notebook-sankey-layout.ts — Pure SVG layout calc for Sankey diagrams.
 *
 * Takes a `SankeyView` produced by `notebook-sankey.ts` and
 * place every node + link into pixel space, ready for an SVG renderer to
 * consume. The output is a small, declarative struct: each node has an
 * `(x, y, width, height)` bounding box, each link has a Bezier-curve path
 * string + endpoint coordinates for hover-card anchoring.
 *
 * Pure module: no Obsidian, no DOM, no fs, no network. The companion
 * `src/view/sankey-modal.ts` wraps this in an SVG
 * canvas with hover/click handlers; this file deliberately avoids any
 * rendering concern.
 *
 * Algorithm
 * ─────────
 * 1. Group nodes by `column` (0..columnCount-1).
 * 2. For each column, compute heights:
 *      - `availableHeight = canvasHeight - 2*padding - nodePadding * (count - 1)`
 *      - `totalValue = Σ node.value` (or `count` if every value is 0)
 *      - per-node height = max(`minNodeHeight`, `availableHeight * value / totalValue`)
 *    If the sum of per-node heights overflows the available height (because
 *    of the floor), shrink proportionally so the column fits.
 * 3. Order each column so bands cross as little as possible: start from
 *    (-value, id), then sweep left to right and back, ordering each column by
 *    the mean centre of the nodes its nodes connect to (weighted by flow);
 *    ties keep the order, and the order with the fewest crossings is kept.
 * 4. Column x-positions are evenly spaced:
 *      `columnX[i] = padding + i * (canvasWidth - 2*padding) / max(columnCount-1, 1)`
 *    minus half the node width so the rectangle straddles the column line.
 * 5. For each link, accumulate vertical offsets along the source's right
 *    edge (proportional to outgoing flow share) and the target's left edge
 *    (proportional to incoming flow share). Draw a cubic Bezier with
 *    horizontal control handles at the column midpoint — produces the
 *    classic S-curve look without external math libraries.
 * 6. Iteration order is locked in: we always walk nodes by column then by
 *    `(-value, id)`, and links by `(source, target)`. Running the layout
 *    twice on the same view yields byte-identical output.
 *
 * Note: Callers wanting to debug a layout can `console.log(layout)` after
 * calling `layoutSankey`. The struct is plain data and serialises cleanly.
 */

import type { SankeyView, SankeyNode, SankeyLink } from "./notebook-sankey";

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export interface SankeyLayoutOptions {
  /** Canvas width in px. */
  width: number;
  /** Canvas height in px. */
  height: number;
  /** Padding inside the canvas (applied to all four sides). Default 24. */
  padding?: number;
  /** Vertical gap between nodes in the same column (px). Default 8. */
  nodePadding?: number;
  /** Min node height in px (floor for tiny-flow nodes). Default 4. */
  minNodeHeight?: number;
  /** Node rectangle width (px). Default 12. */
  nodeWidth?: number;
  /** Per-side padding that overrides `padding` (room for labels outside the flow). */
  inset?: { left?: number; right?: number; top?: number };
  /** Thickest band, in px, at a column whose bands hold at most four events: that
   *  column's nodes shrink by one factor and the column is centred. Unset: columns fill the height. */
  maxBandHeight?: number;
}

export interface LaidOutNode extends SankeyNode {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LaidOutLink extends SankeyLink {
  /** Bezier path d-attr value of the link's centre line, ready to set as `<path d="...">`. */
  path: string;
  /** Source endpoint (right edge of source node, vertical center of link slice). */
  source0: { x: number; y: number };
  /** Target endpoint (left edge of target node, vertical center of link slice). */
  target0: { x: number; y: number };
  /** Visual thickness of the link in px (proportional to value). */
  width: number;
  /** The slice's height at the source and at the target node. */
  sourceWidth?: number;
  targetWidth?: number;
}

export interface SankeyLayout {
  nodes: LaidOutNode[];
  links: LaidOutLink[];
  /** Total canvas width (echoed from input for renderer convenience). */
  width: number;
  /** Total canvas height. */
  height: number;
  /** Center x-position of each column, length === view.columnCount. */
  columnX: number[];
}

// ────────────────────────────────────────────────────────────────────────────
// Internal types
// ────────────────────────────────────────────────────────────────────────────

interface PositionedNode extends LaidOutNode {
  /** Sum of outgoing link values (recomputed from links so we don't rely on view.value). */
  totalOut: number;
  /** Sum of incoming link values. */
  totalIn: number;
}

// ────────────────────────────────────────────────────────────────────────────
// Public layout function
// ────────────────────────────────────────────────────────────────────────────

export function layoutSankey(
  view: SankeyView,
  options: SankeyLayoutOptions,
): SankeyLayout {
  const width = Math.max(0, options.width);
  const height = Math.max(0, options.height);
  const padding = options.padding ?? 24;
  const nodePadding = options.nodePadding ?? 8;
  const minNodeHeight = options.minNodeHeight ?? 4;
  const nodeWidth = options.nodeWidth ?? 12;

  // Empty view → empty layout.
  if (!view.nodes.length || view.columnCount === 0) {
    return {
      nodes: [],
      links: [],
      width,
      height,
      columnX: [],
    };
  }

  // ── Step 1: group nodes by column ─────────────────────────────────────
  const columns: SankeyNode[][] = [];
  for (let i = 0; i < view.columnCount; i++) columns.push([]);
  for (const node of view.nodes) {
    const idx = Math.max(0, Math.min(view.columnCount - 1, node.column ?? 0));
    columns[idx].push(node);
  }

  // ── Step 4: compute column x-centres ──────────────────────────────────
  const left = options.inset?.left ?? padding;
  const top = options.inset?.top ?? padding;
  const innerWidth = Math.max(0, width - left - (options.inset?.right ?? padding));
  const columnX: number[] = [];
  for (let i = 0; i < view.columnCount; i++) {
    if (view.columnCount === 1) {
      columnX.push(left + innerWidth / 2);
    } else {
      columnX.push(left + (innerWidth * i) / (view.columnCount - 1));
    }
  }

  // ── Step 2: each column's node heights and gap (they do not depend on the order) ──
  const heightOf = new Map<string, number>();
  const gapOf: number[] = [];
  const orders: SankeyNode[][] = [];
  for (let colIdx = 0; colIdx < columns.length; colIdx++) {
    const colNodes = columns[colIdx];
    // Today's order, the start of the ordering below: biggest value first, lex tiebreak.
    const sorted = [...colNodes].sort((a, b) => {
      const av = a.value ?? 0;
      const bv = b.value ?? 0;
      if (av !== bv) return bv - av;
      return a.id.localeCompare(b.id);
    });
    orders.push(sorted);
    gapOf.push(nodePadding);
    if (sorted.length === 0) continue;

    const innerHeight = Math.max(0, height - top - padding);
    // A column too full for its gaps and floored nodes closes its gaps (and then
    // lowers the floor) before any node leaves the drawing.
    const floor = Math.min(minNodeHeight, innerHeight / sorted.length);
    const gap = sorted.length > 1 ? Math.max(0, Math.min(nodePadding, (innerHeight - sorted.length * floor) / (sorted.length - 1))) : nodePadding;
    const gapTotal = gap * Math.max(0, sorted.length - 1);
    const heightForNodes = Math.max(0, innerHeight - gapTotal);

    // Compute per-node height proportional to value, with a min floor.
    const totalValue = sorted.reduce((acc, n) => acc + Math.max(0, n.value ?? 0), 0);
    const heights: number[] = [];
    if (totalValue > 0) {
      let raw = 0;
      for (const node of sorted) {
        const v = Math.max(0, node.value ?? 0);
        const h = Math.max(floor, (heightForNodes * v) / totalValue);
        heights.push(h);
        raw += h;
      }
      // If the floored heights overflow the available space, shrink them
      // proportionally so the column fits inside the canvas.
      if (raw > heightForNodes && raw > 0) {
        const scale = heightForNodes / raw;
        for (let i = 0; i < heights.length; i++) {
          heights[i] = Math.max(floor, heights[i] * scale);
        }
      }
      // Still over (many nodes at the floor): the floored nodes keep the floor and
      // the others share what is left in proportion to value, so the column fits.
      if (heights.reduce((a, h) => a + h, 0) > heightForNodes + 1e-9) {
        const floored = new Set<number>();
        for (let changed = true; changed;) {
          changed = false;
          let value = 0;
          sorted.forEach((n, i) => { if (!floored.has(i)) value += Math.max(0, n.value ?? 0); });
          const rest = heightForNodes - floored.size * floor;
          sorted.forEach((n, i) => {
            if (floored.has(i)) return;
            const h = value > 0 ? (rest * Math.max(0, n.value ?? 0)) / value : floor;
            if (h < floor) { floored.add(i); changed = true; }
            heights[i] = Math.max(floor, h);
          });
        }
      }
    } else {
      // All nodes have zero value (e.g., minWeight wiped every link).
      // Distribute remaining height evenly with the min-floor as a guard.
      const evenHeight = sorted.length > 0
        ? Math.max(floor, heightForNodes / sorted.length)
        : floor;
      for (let i = 0; i < sorted.length; i++) heights.push(evenHeight);
    }

    sorted.forEach((n, i) => heightOf.set(n.id, heights[i]));
    gapOf[colIdx] = gap;
  }

  // ── Step 2b: few events: in each column one factor brings the thickest band to the
  // cap (a band keeps at least a quarter of the cap per event, so busy flows are not thinned) ──
  const shrunk = orders.map((col) => {
    const f = bandShrink(view.links, heightOf, options.maxBandHeight, new Set(col.map((n) => n.id)));
    if (f < 1) for (const n of col) heightOf.set(n.id, (heightOf.get(n.id) ?? 0) * f);
    return f < 1;
  });

  // ── Step 3: order each column so bands cross as little as possible, then stack ──
  const ordered = orderSankeyColumns(orders, view.links, heightOf, gapOf, top);
  const positionedById = new Map<string, PositionedNode>();
  const positioned: PositionedNode[] = [];
  // A shrunk drawing centres each column on the middle of the room below the names.
  const middle = (top + height - padding) / 2;
  for (let colIdx = 0; colIdx < ordered.length; colIdx++) {
    const stack = ordered[colIdx].reduce((acc, n) => acc + (heightOf.get(n.id) ?? 0), 0) + gapOf[colIdx] * Math.max(0, ordered[colIdx].length - 1);
    let cursorY = shrunk[colIdx] ? Math.max(top, middle - stack / 2) : top;
    const x = columnX[colIdx] - nodeWidth / 2;
    for (const node of ordered[colIdx]) {
      const h = heightOf.get(node.id) ?? 0;
      const positionedNode: PositionedNode = { ...node, x, y: cursorY, width: nodeWidth, height: h, totalOut: 0, totalIn: 0 };
      positionedById.set(node.id, positionedNode);
      positioned.push(positionedNode);
      cursorY += h + gapOf[colIdx];
    }
  }

  // ── Step 5: lay out links ─────────────────────────────────────────────
  // First aggregate per-node totals so we can compute proportional slices
  // even after a minWeight pruning has perturbed the link set.
  for (const link of view.links) {
    const src = positionedById.get(link.source);
    const dst = positionedById.get(link.target);
    if (src) src.totalOut += link.value;
    if (dst) dst.totalIn += link.value;
  }

  // Sort links by (source, target) so accumulator advances in stable order.
  const sortedLinks = [...view.links].sort((a, b) => {
    if (a.source !== b.source) return a.source.localeCompare(b.source);
    return a.target.localeCompare(b.target);
  });

  // A node's bands leave and arrive in the order of the nodes at their other ends,
  // so two bands of one node do not cross (ties keep the (source, target) order).
  const centreY = (id: string): number => { const p = positionedById.get(id); return p ? p.y + p.height / 2 : 0; };
  const sliceTop = (end: "source" | "target"): Map<SankeyLink, number> => {
    const other = end === "source" ? "target" : "source";
    const groups = new Map<string, SankeyLink[]>();
    for (const l of sortedLinks) {
      if (!positionedById.has(l.source) || !positionedById.has(l.target)) continue;
      const g = groups.get(l[end]);
      if (g) g.push(l); else groups.set(l[end], [l]);
    }
    const tops = new Map<SankeyLink, number>();
    for (const [id, ls] of groups) {
      const node = positionedById.get(id)!;
      const total = end === "source" ? node.totalOut : node.totalIn;
      let offset = 0;
      for (const l of ls.sort((a, b) => centreY(a[other]) - centreY(b[other]))) {
        tops.set(l, offset);
        offset += total > 0 ? (node.height * l.value) / total : 0;
      }
    }
    return tops;
  };
  const srcTops = sliceTop("source"), dstTops = sliceTop("target");

  const laidOutLinks: LaidOutLink[] = [];
  for (const link of sortedLinks) {
    const src = positionedById.get(link.source);
    const dst = positionedById.get(link.target);
    if (!src || !dst) continue;

    // Slice height = link.value / totalFlow * sourceNode.height (bounded by
    // the node's actual height to handle the "every link is small but they
    // overflow because of the min-floor" case).
    const srcShare = src.totalOut > 0 ? link.value / src.totalOut : 0;
    const dstShare = dst.totalIn > 0 ? link.value / dst.totalIn : 0;
    const srcSliceHeight = src.height * srcShare;
    const dstSliceHeight = dst.height * dstShare;

    const srcSliceTop = src.y + (srcTops.get(link) ?? 0);
    const dstSliceTop = dst.y + (dstTops.get(link) ?? 0);

    // Center y of each end (anchor for hover cards).
    const srcCenterY = srcSliceTop + srcSliceHeight / 2;
    const dstCenterY = dstSliceTop + dstSliceHeight / 2;

    const srcX = src.x + src.width;
    const dstX = dst.x;

    // Cubic Bezier with horizontal control handles at the midpoint between
    // source and target columns. d3-sankey uses the exact same shape.
    const midX = (srcX + dstX) / 2;
    const path = `M${srcX},${srcCenterY} C${midX},${srcCenterY} ${midX},${dstCenterY} ${dstX},${dstCenterY}`;

    laidOutLinks.push({
      ...link,
      path,
      source0: { x: srcX, y: srcCenterY },
      target0: { x: dstX, y: dstCenterY },
      width: Math.max(srcSliceHeight, dstSliceHeight, 0.5),
      sourceWidth: srcSliceHeight,
      targetWidth: dstSliceHeight,
    });
  }

  // Strip internal-only fields before returning so the public type matches.
  const publicNodes: LaidOutNode[] = positioned
    .map((p) => {
      const out: LaidOutNode = {
        id: p.id,
        label: p.label,
        role: p.role,
        value: p.value,
        column: p.column,
        x: p.x,
        y: p.y,
        width: p.width,
        height: p.height,
      };
      if (p.events !== undefined) out.events = p.events;
      return out;
    })
    .sort((a, b) => a.id.localeCompare(b.id));

  return {
    nodes: publicNodes,
    links: laidOutLinks,
    width,
    height,
    columnX,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Node order
// ────────────────────────────────────────────────────────────────────────────

/** Band pairs that cross between the same two columns, for a column order. */
function countCrossings(orders: SankeyNode[][], links: SankeyLink[]): number {
  const at = new Map<string, [number, number]>();
  orders.forEach((col, c) => col.forEach((n, i) => at.set(n.id, [c, i])));
  const buckets = new Map<string, Array<[number, number]>>();
  for (const l of links) {
    const s = at.get(l.source), t = at.get(l.target);
    if (!s || !t || s[0] === t[0]) continue;
    const key = `${s[0]}>${t[0]}`;
    const b = buckets.get(key);
    if (b) b.push([s[1], t[1]]); else buckets.set(key, [[s[1], t[1]]]);
  }
  let crossings = 0;
  for (const b of buckets.values()) {
    for (let i = 0; i < b.length; i++) {
      for (let j = i + 1; j < b.length; j++) if ((b[i][0] - b[j][0]) * (b[i][1] - b[j][1]) < 0) crossings++;
    }
  }
  return crossings;
}

/** Orders each column by the flow-weighted mean centre of its nodes' neighbours, swept
 *  left to right (neighbours on the left) and back (on the right). A node with no
 *  neighbour on that side keeps its place; ties keep the order (the sort is stable),
 *  so the same feed gives the same order every time. Keeps the order with the
 *  fewest crossings, today's order when nothing does better. */
/** The factor (at most 1) that brings the thickest band at the nodes `ids` to `cap`,
 *  never below what keeps a quarter of the cap per event in that band; 1 without a cap. */
export function bandShrink(links: readonly SankeyLink[], heightOf: Map<string, number>, cap: number | undefined, ids: ReadonlySet<string>): number {
  if (!(cap !== undefined && cap > 0)) return 1;
  const out = new Map<string, number>(), into = new Map<string, number>();
  for (const l of links) {
    if (!heightOf.has(l.source) || !heightOf.has(l.target)) continue;
    out.set(l.source, (out.get(l.source) ?? 0) + l.value);
    into.set(l.target, (into.get(l.target) ?? 0) + l.value);
  }
  let thick = 0, events = 1;
  for (const l of links) {
    const so = out.get(l.source), ti = into.get(l.target);
    if (!so || !ti || !(l.value > 0)) continue;
    const t = Math.max(ids.has(l.source) ? (heightOf.get(l.source)! * l.value) / so : 0, ids.has(l.target) ? (heightOf.get(l.target)! * l.value) / ti : 0);
    if (t > thick) { thick = t; events = l.value; }
  }
  if (!(thick > cap)) return 1;
  return Math.min(1, Math.max(cap / thick, (cap / 4) * events / thick));
}

export function orderSankeyColumns(
  orders: SankeyNode[][],
  links: SankeyLink[],
  heightOf: Map<string, number>,
  gapOf: number[],
  top: number,
): SankeyNode[][] {
  const colOf = new Map<string, number>();
  orders.forEach((col, c) => col.forEach((n) => colOf.set(n.id, c)));
  const near = new Map<string, Array<{ id: string; value: number }>>();
  const used: SankeyLink[] = [];
  for (const l of links) {
    if (!colOf.has(l.source) || !colOf.has(l.target) || colOf.get(l.source) === colOf.get(l.target)) continue;
    used.push(l);
    for (const [a, b] of [[l.source, l.target], [l.target, l.source]]) {
      const list = near.get(a);
      const entry = { id: b, value: Math.max(l.value, 1e-6) };
      if (list) list.push(entry); else near.set(a, [entry]);
    }
  }
  let best = orders.map((c) => c.slice());
  let bestCrossings = countCrossings(best, used);
  const cur = orders.map((c) => c.slice());
  for (let pass = 0; pass < 4 && bestCrossings > 0; pass++) {
    for (const rightward of [true, false]) {
      for (let k = 1; k < cur.length; k++) {
        const c = rightward ? k : cur.length - 1 - k;
        const centre = new Map<string, number>();
        cur.forEach((col, ci) => {
          let y = top;
          for (const n of col) { const h = heightOf.get(n.id) ?? 0; centre.set(n.id, y + h / 2); y += h + gapOf[ci]; }
        });
        const key = new Map<string, number>();
        for (const n of cur[c]) {
          let sum = 0, weight = 0;
          for (const e of near.get(n.id) ?? []) {
            const oc = colOf.get(e.id)!;
            if (rightward ? oc >= c : oc <= c) continue;
            sum += (centre.get(e.id) ?? 0) * e.value;
            weight += e.value;
          }
          key.set(n.id, weight > 0 ? sum / weight : centre.get(n.id) ?? 0);
        }
        cur[c].sort((a, b) => key.get(a.id)! - key.get(b.id)!);
      }
      const crossings = countCrossings(cur, used);
      if (crossings < bestCrossings) { best = cur.map((col) => col.slice()); bestCrossings = crossings; }
    }
  }
  return best;
}
