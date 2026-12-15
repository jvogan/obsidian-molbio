import type { CloningGraphLayout } from "./cloning-graph-modal";

/** Geometry for the scrollable viewer. Keep the source graph and exported
 * canvas unchanged. Empty role columns need no space in the viewer. */
export function cloningGraphScreen(input: CloningGraphLayout) {
  const columns = [...new Set(input.nodes.map(n => n.column))].sort((a, b) => a - b);
  const colIndex = new Map(columns.map((c, idx) => [c, idx]));
  const inputById = new Map(input.nodes.map(n => [n.id, n]));
  const maxRowInCol = new Map<number, number>();
  for (const n of input.nodes) {
    maxRowInCol.set(n.column, Math.max(maxRowInCol.get(n.column) ?? 0, n.row));
  }

  // When a row-0 skip edge crosses a tall stacked column (4+ rows, such as a
  // multi-primer fan), route it through a compact lane above row 0 instead of
  // plunging hundreds of pixels beneath the entire primer stack.
  const topLaneByEdge = new Map<string, number>();
  const topPlanned: { start: number; end: number; lane: number }[] = [];
  let maxTopLane = -1;
  for (const edge of input.edges) {
    const a = inputById.get(edge.fromId), b = inputById.get(edge.toId);
    if (!a || !b) continue;
    const ca = colIndex.get(a.column)!, cb = colIndex.get(b.column)!;
    if (cb - ca > 1 && a.row === 0 && b.row === 0) {
      let maxCrossed = 0;
      for (let c = ca; c <= cb; c++) {
        maxCrossed = Math.max(maxCrossed, maxRowInCol.get(columns[c]) ?? 0);
      }
      if (maxCrossed >= 3) {
        const start = 36 + ca * 294 + 202;
        const end = 36 + cb * 294;
        let lane = 0;
        while (topPlanned.some(p => p.start < end && p.end > start && p.lane === lane)) lane++;
        topPlanned.push({ start, end, lane });
        topLaneByEdge.set(edge.id, lane);
        maxTopLane = Math.max(maxTopLane, lane);
      }
    }
  }
  const topBand = maxTopLane >= 0 ? (maxTopLane + 1) * 52 + 12 : 0;

  const nodes = input.nodes.map(n => ({
    ...n, x: 36 + columns.indexOf(n.column) * 294, y: 42 + topBand + n.row * 116,
    width: 202, height: 84,
  }));
  const byId = new Map(nodes.map(n => [n.id, n]));
  const bottom = Math.max(0, ...nodes.map(n => n.y + n.height));
  let right = Math.max(0, ...nodes.map(n => n.x + n.width));
  let height = bottom + 36;
  const lanes: { start: number; end: number; y: number }[] = [];
  const incoming = new Map<string, number>();
  const landings = new Map<number, { edgeId: string; row: number }[]>();
  for (const edge of input.edges) {
    const a = byId.get(edge.fromId), b = byId.get(edge.toId);
    if (!a || !b) continue;
    const gap = b.x - a.x - a.width;
    if (gap === 92) incoming.set(b.id, (incoming.get(b.id) ?? 0) + 1);
    if (gap > 92) {
      const list = landings.get(b.x) ?? [];
      list.push({ edgeId: edge.id, row: b.row });
      landings.set(b.x, list);
    }
  }
  for (const list of landings.values()) {
    list.sort((l, r) => r.row - l.row);
  }
  const routes = new Map<string, { path: string; x: number; y: number }>();
  for (const edge of input.edges) {
    const a = byId.get(edge.fromId), b = byId.get(edge.toId);
    if (!a || !b) continue;
    const x = a.x + a.width, y = a.y + a.height / 2;
    const tx = b.x, ty = b.y + b.height / 2;
    if (tx === a.x) {
      if (ty < y) {
        // Upward intra-column edges (e.g. PCR amplicon feeding Digest above it)
        // loop through the open right gap into the lower right side of the upper card,
        // staying below its outgoing spine line and clear of the left primer rail.
        const side = x + 46;
        const entryY = ty + 20;
        routes.set(edge.id, {
          path: "M" + x + " " + y + " H" + side + " V" + entryY + " H" + x,
          x: side,
          y: (y + entryY) / 2,
        });
      } else {
        // Consecutive notes in the same column connect around the right edge.
        const side = x + 54;
        routes.set(edge.id, { path: "M" + x + " " + y + " H" + side + " V" + ty + " H" + x, x: side, y: (y + ty) / 2 });
        right = Math.max(right, side + 36);
      }
    } else if (tx - x > 92) {
      const colLandings = landings.get(tx) ?? [{ edgeId: edge.id, row: b.row }];
      const slot = Math.max(0, colLandings.findIndex(item => item.edgeId === edge.id));
      const inset = colLandings.length === 1
        ? 16
        : 12 + slot * 10 / (colLandings.length - 1);
      const topLane = topLaneByEdge.get(edge.id);
      if (topLane !== undefined) {
        const track = 42 + 18 + topLane * 52;
        const entryY = Math.min(ty - 6, ty - 22 + slot * 10);
        routes.set(edge.id, {
          path: "M" + x + " " + (y - 20) + " h16 V" + track + " H" + (tx - inset) + " V" + entryY + " H" + tx,
          x: (x + tx) / 2, y: track,
        });
        continue;
      }
      // Keep short detours near their cards, even in a tall graph.
      let track = Math.max(...nodes.filter(n => n.x >= a.x && n.x <= b.x).map(n => n.y + n.height)) + 40;
      while (lanes.some(lane => lane.start < tx && lane.end > x && Math.abs(track - lane.y) < 48)) track += 48;
      lanes.push({ start: x, end: tx, y: track });
      height = Math.max(height, track + 44);
      routes.set(edge.id, {
        path: "M" + x + " " + (y + 20) + " h16 V" + track + " H" + (tx - inset) + " V" + (ty + 20) + " H" + tx,
        x: (x + tx) / 2, y: track,
      });
    } else if ((incoming.get(b.id) ?? 0) > 1) {
      // Join a fan of incoming lines along one rail, leaving the number
      // and caption on the horizontal segment of each source row.
      const rail = tx - 24;
      routes.set(edge.id, {
        path: "M" + x + " " + y + " H" + rail + " V" + ty + " H" + tx,
        x: (x + rail) / 2, y,
      });
    }
  }
  return { layout: { ...input, nodes, width: right + 36, height }, routes };
}
