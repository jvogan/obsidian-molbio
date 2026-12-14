/**
 * Describe the selection pixels that can change inside one rendered row.
 *
 * Drag selection is animation-frame coalesced, but a long range commonly
 * covers several materialized rows whose pixels remain identical while only
 * the endpoint moves. Comparing this row-local signature lets the renderer
 * repaint just the boundary row(s), without inspecting bases or touching DOM
 * for unchanged fully-selected rows.
 */
export function rowSelectionPaintSignature(
  rowStart: number,
  rowLength: number,
  selectionLo: number,
  selectionHi: number,
  tailLo = -1,
  tailHi = -1,
): string {
  const safeLength = Math.max(0, Math.floor(rowLength));
  if (safeLength === 0) return "-";
  const rowEnd = rowStart + safeLength - 1;
  const clip = (lo: number, hi: number): [number, number] => {
    if (lo < 0 || hi < lo || lo > rowEnd || hi < rowStart) return [-1, -1];
    return [Math.max(rowStart, lo) - rowStart, Math.min(rowEnd, hi) - rowStart];
  };
  const primary = clip(selectionLo, selectionHi);
  const hasTail = tailLo >= 0 && tailHi >= tailLo;
  const tail = hasTail ? clip(tailLo, tailHi) : [-1, -1];
  const startsOnRow =
    selectionLo >= rowStart && selectionLo <= rowEnd ? selectionLo - rowStart : -1;
  const globalEnd = hasTail ? tailHi : selectionHi;
  const endsOnRow =
    globalEnd >= rowStart && globalEnd <= rowEnd ? globalEnd - rowStart : -1;
  const caret =
    !hasTail &&
    selectionLo >= 0 &&
    selectionLo === selectionHi &&
    selectionLo >= rowStart &&
    selectionLo <= rowEnd
      ? selectionLo - rowStart
      : -1;
  return [
    primary[0],
    primary[1],
    tail[0],
    tail[1],
    startsOnRow,
    endsOnRow,
    caret,
  ].join(":");
}
