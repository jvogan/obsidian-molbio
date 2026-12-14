// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { graphSegmentVisible, rectOverlapsDisk, rectsOverlap, type LabelRect } from "./graph-label-cull.ts";

/** One Connections label to place, in screen pixels. */
export interface ConnectionsLabelInput {
  readonly id: string;
  /** Node centre. */
  readonly x: number;
  readonly y: number;
  /** Text block. */
  readonly width: number;
  readonly height: number;
  /** Distance from the node centre to the text block. */
  readonly clear: number;
  /** Shown with nothing hovered or selected (it passed the dense-graph culls). */
  readonly atRest: boolean;
  /** Counts against the dense-graph cap (every label but the open note's). */
  readonly capped: boolean;
  /** Order of the resting pass, highest first. */
  readonly restScore: number;
  /** Hovered, dragged, selected or list-highlighted: drawn even with no free spot. */
  readonly forceable: boolean;
  /** The focused note or one of its neighbours. */
  readonly inFocus: boolean;
  /** Order of the focus pass, highest first; also the draw order of forced labels. */
  readonly focusScore: number;
}

export interface ConnectionsLabelPlacement {
  readonly id: string;
  /** Centre x and top of the text block. */
  readonly cx: number;
  readonly top: number;
  readonly box: LabelRect;
  /** Drawn over other labels because it found no free spot. */
  readonly forced: boolean;
}

export interface ConnectionsLabelOptions {
  readonly width: number;
  readonly height: number;
  /** Most capped labels the resting pass shows. */
  readonly cap: number;
  readonly padX: number;
  readonly padY: number;
  readonly disks: ReadonlyArray<{ id: string; x: number; y: number; radius: number }>;
  readonly segments: ReadonlyArray<readonly [number, number, number, number]>;
}

const byId = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Where each Connections label goes, in draw order. A label takes the first
 * side of its node (below, above, right, left) that is on the canvas, covers
 * no other node, overlaps no placed label and that no edge passes through;
 * when every free side is crossed, the one crossed by the fewest edges.
 * The resting pass reads resting data only, so hovering or selecting a note
 * moves, hides and covers no label it placed. The focus pass then adds the
 * focused labels in the space left; only a hovered or selected note's own
 * label may be drawn over others, and it is drawn last.
 */
export function placeConnectionsLabels(
  inputs: readonly ConnectionsLabelInput[],
  opts: ConnectionsLabelOptions,
): ConnectionsLabelPlacement[] {
  const occupied: LabelRect[] = [];
  const placed = new Map<string, ConnectionsLabelPlacement>();
  const place = (label: ConnectionsLabelInput, forced: boolean): boolean => {
    const { x, y, width, height, clear } = label;
    const sides: Array<[number, number]> = [
      [x, y + clear],
      [x, y - clear - height],
      [x + clear + width / 2, y - height / 2],
      [x - clear - width / 2, y - height / 2],
    ];
    let best: ConnectionsLabelPlacement | null = null;
    let bestCrossings = Number.POSITIVE_INFINITY;
    for (const [cx, top] of sides) {
      const box: LabelRect = {
        left: cx - width / 2 - opts.padX,
        right: cx + width / 2 + opts.padX,
        top: top - opts.padY,
        bottom: top + height + opts.padY,
      };
      if (box.left < 0 || box.top < 0 || box.right > opts.width || box.bottom > opts.height) continue;
      if (opts.disks.some((disk) => disk.id !== label.id && rectOverlapsDisk(box, disk))) continue;
      if (!forced && occupied.some((other) => rectsOverlap(box, other))) continue;
      const crossings = opts.segments.filter(([ax, ay, bx, by]) => graphSegmentVisible(ax, ay, bx, by, box)).length;
      if (crossings < bestCrossings) {
        best = { id: label.id, cx, top, box, forced };
        bestCrossings = crossings;
        if (crossings === 0) break;
      }
    }
    if (!best) return false;
    if (!forced) occupied.push(best.box);
    placed.set(label.id, best);
    return true;
  };

  let shown = 0;
  const rest = inputs.filter((label) => label.atRest).sort((a, b) => b.restScore - a.restScore || byId(a, b));
  for (const label of rest) {
    if (label.capped && shown >= opts.cap) continue;
    if (place(label, false) && label.capped) shown += 1;
  }
  const focus = inputs
    .filter((label) => (label.forceable || label.inFocus) && !placed.has(label.id))
    .sort((a, b) => b.focusScore - a.focusScore || byId(a, b));
  for (const label of focus) place(label, false);
  for (const label of [...focus].reverse()) {
    if (label.forceable && !placed.has(label.id)) place(label, true);
  }

  // Labels never overlap except a forced one, so only the prioritized labels
  // need an order: lowest focus score first, the hovered or selected on top.
  const scoreOf = new Map(inputs.map((label): [string, number] => [label.id, label.focusScore]));
  const prioritized = new Set(inputs.filter((label) => label.forceable).map((label) => label.id));
  const all = [...placed.values()];
  return [
    ...all.filter((p) => !prioritized.has(p.id)),
    ...all.filter((p) => prioritized.has(p.id)).sort((a, b) => (scoreOf.get(a.id) ?? 0) - (scoreOf.get(b.id) ?? 0) || byId(a, b)),
  ];
}
