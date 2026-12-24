/**
 * Switching the Mini-map on or off changes how much of the top of the sequence
 * pane a sticky bar takes. The browser keeps the row it was showing where it
 * was on screen, which puts that row behind the new bar. This keeps the same
 * part of the same row visible below the bar (or below the pane's top edge when
 * the bar goes away).
 *
 * It runs once per switch, after the switch itself, and never from a scroll,
 * wheel, zoom or resize handler.
 */

const MINIMAP_SELECTOR = ".molbio-seq-minimap";
const ROW_SELECTOR = ".molbio-seq-row-container";
/** A row that shows less than this much below the edge is not the one being read. */
const MIN_VISIBLE_PX = 2;
/** Corrections smaller than this are not worth a scroll write. */
const MIN_CORRECTION_PX = 0.5;

/** Where the readable part of the pane starts: below the Mini-map bar while it is shown. */
function readableTop(container: HTMLElement): number {
  const top = container.getBoundingClientRect().top;
  const bar = container.querySelector<HTMLElement>(MINIMAP_SELECTOR);
  if (!bar) return top;
  const rect = bar.getBoundingClientRect();
  return rect.height > 0 ? Math.max(top, rect.bottom) : top;
}

function firstReadableRow(container: HTMLElement, edge: number): HTMLElement | null {
  for (const row of Array.from(container.querySelectorAll<HTMLElement>(ROW_SELECTOR))) {
    if (row.getBoundingClientRect().bottom > edge + MIN_VISIBLE_PX) return row;
  }
  return null;
}

function afterLayout(container: HTMLElement, run: () => void): void {
  const win = container.ownerDocument.defaultView;
  if (win && typeof win.requestAnimationFrame === "function") win.requestAnimationFrame(() => run());
  else setTimeout(run, 0);
}

/** The correction a switch is waiting to make: the row being read, where it sat, and which request owns it. */
interface PendingCorrection { row: HTMLElement; offset: number; token: number }
const pending = new WeakMap<HTMLElement, PendingCorrection>();
let lastToken = 0;

/**
 * Corrects the scroll position once layout has settled. A later request for the same pane takes over from this
 * one, which then does nothing, so two requests made before a frame is drawn make one correction, not two.
 */
function scheduleCorrection(container: HTMLElement, row: HTMLElement, offset: number): void {
  const token = ++lastToken;
  pending.set(container, { row, offset, token });
  afterLayout(container, () => {
    if (pending.get(container)?.token !== token) return;
    pending.delete(container);
    if (!container.isConnected || !row.isConnected) return;
    const correction = row.getBoundingClientRect().top - readableTop(container) - offset;
    if (Math.abs(correction) >= MIN_CORRECTION_PX) container.scrollTop += correction;
  });
}

/**
 * Runs `flip`, which shows or hides the Mini-map, and then moves the pane's
 * scroll position so the row that was being read keeps the same distance below
 * the readable top edge. A pane at the very top is left alone: the bar then sits
 * in the flow above the first row and nothing is covered.
 *
 * Switching again before the first switch's correction has run keeps the row
 * and distance the first switch started from (the pane is mid-change, so
 * measuring it now would read a position that is about to be corrected), and
 * one correction is made for the last state.
 */
export function keepReadingRowInView(container: HTMLElement, flip: () => void): void {
  const waiting = pending.get(container);
  if (waiting) {
    flip();
    scheduleCorrection(container, waiting.row, waiting.offset);
    return;
  }
  if (!(container.scrollTop > 0)) {
    flip();
    return;
  }
  const edge = readableTop(container);
  const row = firstReadableRow(container, edge);
  if (!row) {
    flip();
    return;
  }
  const offset = row.getBoundingClientRect().top - edge;
  flip();
  scheduleCorrection(container, row, offset);
}
