/**
 * The divider between the Sequence pane and the map beside it on the
 * Workbench's Sequence tab. The stored value is the sequence pane's share of
 * the canvas; styles.css gives the map column `--molbio-workbench-map-share`
 * and holds both panes at their pixel floors, so a narrow Workbench clamps
 * the split without losing the preference. Keyboard steps, limits and ARIA
 * use the split the grid actually shows at the current width.
 */
import {
  WORKBENCH_SEQUENCE_MAP_RATIO_DEFAULT,
  WORKBENCH_SEQUENCE_MAP_RATIO_MAX,
  WORKBENCH_SEQUENCE_MAP_RATIO_MIN,
} from "./molecular-workbench-state";

/** The sequence toolbar keeps its 400-760px layout (Find status beside Find). Matches styles.css. */
export const WORKBENCH_SEQUENCE_PANE_MIN_PX = 400;
/**
 * The companion map's one-row toolbar and ring stay whole: the row (Circular | Linear, Display,
 * More map controls, the − Fit + pill, padding and gaps) measures 274px, rounded up. Matches styles.css.
 */
export const WORKBENCH_MAP_PANE_MIN_PX = 280;
export const WORKBENCH_MAP_SHARE_PROPERTY = "--molbio-workbench-map-share";
const KEY_STEP = 0.02;
const KEY_STEP_LARGE = 0.05;

export interface SequenceMapSplitGeometry {
  /** Sequence share the grid shows at this width. */
  ratio: number;
  minRatio: number;
  maxRatio: number;
  sequencePx: number;
  mapPx: number;
}

function clampRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return WORKBENCH_SEQUENCE_MAP_RATIO_DEFAULT;
  return Math.min(WORKBENCH_SEQUENCE_MAP_RATIO_MAX, Math.max(WORKBENCH_SEQUENCE_MAP_RATIO_MIN, ratio));
}

/** The split shown for a stored `ratio` in a canvas `widthPx` wide. */
export function resolveSequenceMapSplit(widthPx: number, ratio: number): SequenceMapSplitGeometry {
  const stored = clampRatio(ratio);
  if (!(widthPx > 0)) {
    return {
      ratio: stored,
      minRatio: WORKBENCH_SEQUENCE_MAP_RATIO_MIN,
      maxRatio: WORKBENCH_SEQUENCE_MAP_RATIO_MAX,
      sequencePx: 0,
      mapPx: 0,
    };
  }
  let minRatio = Math.max(WORKBENCH_SEQUENCE_MAP_RATIO_MIN, WORKBENCH_SEQUENCE_PANE_MIN_PX / widthPx);
  let maxRatio = Math.min(WORKBENCH_SEQUENCE_MAP_RATIO_MAX, 1 - WORKBENCH_MAP_PANE_MIN_PX / widthPx);
  // Too narrow for both floors: the layout shows one pane there; keep a fixed point.
  if (minRatio > maxRatio) minRatio = maxRatio = Math.min(minRatio, Math.max(maxRatio, 0));
  const effective = Math.min(maxRatio, Math.max(minRatio, stored));
  const mapPx = Math.round(widthPx * (1 - effective));
  return { ratio: effective, minRatio, maxRatio, sequencePx: Math.round(widthPx) - mapPx, mapPx };
}

/** The map column's CSS share for a stored sequence ratio. */
export function sequenceMapShareValue(ratio: number): string {
  return `${((1 - clampRatio(ratio)) * 100).toFixed(2)}%`;
}

export interface SequenceMapDividerOptions {
  /** The grid holding both panes; it carries the map-share property. */
  canvas: HTMLElement;
  divider: HTMLElement;
  /** Its left edge is the line the divider draws. */
  mapPane: HTMLElement;
  getRatio(): number;
  setRatio(ratio: number): void;
  persist(): void;
}

/** Wires drag, keys, double-click reset and ARIA; returns the teardown. */
export function installSequenceMapDivider(options: SequenceMapDividerOptions): () => void {
  const { canvas, divider, mapPane } = options;
  const view = canvas.ownerDocument.defaultView ?? window;
  let disposed = false;
  let observedWidth = 0;
  let resizeObserver: ResizeObserver | null = null;

  const canvasWidth = (): number => canvas.clientWidth || observedWidth;
  const setIfChanged = (name: string, value: string): void => {
    if (divider.getAttribute(name) !== value) divider.setAttribute(name, value);
  };
  const syncAria = (widthPx = canvasWidth()): void => {
    const split = resolveSequenceMapSplit(widthPx, options.getRatio());
    const percent = Math.round(split.ratio * 100);
    setIfChanged("aria-valuemin", String(Math.round(split.minRatio * 100)));
    setIfChanged("aria-valuemax", String(Math.round(split.maxRatio * 100)));
    setIfChanged("aria-valuenow", String(percent));
    setIfChanged(
      "aria-valuetext",
      split.mapPx > 0 ? `Sequence ${percent}%; map ${split.mapPx}px` : `Sequence ${percent}%`,
    );
  };
  const store = (ratio: number, persist: boolean, widthPx = canvasWidth()): void => {
    const changed = Math.abs(ratio - options.getRatio()) > 0.00005;
    if (changed) options.setRatio(ratio);
    const share = sequenceMapShareValue(options.getRatio());
    if (dragging) {
      const dragGrid = `minmax(400px, 1fr) minmax(280px, ${share})`;
      if (canvas.style.gridTemplateColumns !== dragGrid) {
        canvas.style.gridTemplateColumns = dragGrid;
      }
    } else if (canvas.style.getPropertyValue(WORKBENCH_MAP_SHARE_PROPERTY) !== share) {
      canvas.style.setProperty(WORKBENCH_MAP_SHARE_PROPERTY, share);
    }
    syncAria(widthPx);
    if (persist && changed) options.persist();
  };
  // Stores only a split that moves on screen: a press, or a key at a limit,
  // leaves alone a preference that this width is clamping.
  const commit = (ratio: number, persist: boolean, widthPx = canvasWidth()): void => {
    if (disposed) return;
    const shown = resolveSequenceMapSplit(widthPx, options.getRatio()).ratio;
    const next = resolveSequenceMapSplit(widthPx, ratio).ratio;
    // Half a pixel: clientWidth is rounded, so a press can read a sub-pixel move.
    const tolerance = widthPx > 0 ? 0.5 / widthPx : 0.00005;
    if (Math.abs(next - shown) > tolerance) store(next, persist, widthPx);
    else syncAria(widthPx);
  };

  // Drag: the line follows the pointer from where it was grabbed, so a press
  // (or the first half of a double-click) never moves the split.
  let dragging = false;
  let pointerId: number | null = null;
  let activeWorkspace: Element | null = null;
  let dragPrevCanvasCols = "";
  let originX = 0;
  let dragWidth = 0;
  let grabOffset = 0;
  let startRatio = 0;
  let pendingX: number | null = null;
  let moveRaf = 0;
  const flushMove = (): void => {
    if (moveRaf !== 0) {
      view.cancelAnimationFrame(moveRaf);
      moveRaf = 0;
    }
    if (pendingX === null) return;
    const x = pendingX;
    pendingX = null;
    if (dragWidth > 0) commit((x - grabOffset - originX) / dragWidth, false, dragWidth);
  };
  const preventSelection = (ev: Event): void => ev.preventDefault();
  const onPointerMove = (ev: PointerEvent): void => {
    if (!dragging || ev.pointerId !== pointerId) return;
    ev.preventDefault();
    pendingX = ev.clientX;
    if (moveRaf === 0) {
      moveRaf = view.requestAnimationFrame(() => {
        moveRaf = 0;
        if (dragging) flushMove();
      });
    }
  };
  const stopDragging = (ev?: Event): void => {
    if (!dragging) return;
    const pointerEvent = ev as PointerEvent | undefined;
    if (pointerEvent && typeof pointerEvent.pointerId === "number" && pointerEvent.pointerId !== pointerId) return;
    if (pointerEvent?.type === "pointerup") pendingX = pointerEvent.clientX;
    flushMove();
    dragging = false;
    const finalShare = sequenceMapShareValue(options.getRatio());
    canvas.style.gridTemplateColumns = dragPrevCanvasCols;
    dragPrevCanvasCols = "";
    if (canvas.style.getPropertyValue(WORKBENCH_MAP_SHARE_PROPERTY) !== finalShare) {
      canvas.style.setProperty(WORKBENCH_MAP_SHARE_PROPERTY, finalShare);
    }
    const id = pointerId;
    pointerId = null;
    divider.classList.remove("is-dragging");
    if (activeWorkspace) {
      const workspace = activeWorkspace;
      activeWorkspace = null;
      workspace.classList.remove("is-resizing", "is-resizing-side-by-side");
      const CustomEventCtor = (view as unknown as { CustomEvent?: typeof CustomEvent }).CustomEvent
        ?? (typeof CustomEvent !== "undefined" ? CustomEvent : undefined);
      if (CustomEventCtor) {
        workspace.dispatchEvent(new CustomEventCtor("molbio:pane-resize-end", { bubbles: true }));
      }
    }
    view.removeEventListener("pointermove", onPointerMove);
    view.removeEventListener("pointerup", stopDragging);
    view.removeEventListener("pointercancel", stopDragging);
    view.removeEventListener("selectstart", preventSelection, true);
    try {
      if (id !== null && divider.hasPointerCapture?.(id)) divider.releasePointerCapture(id);
    } catch {
      // The divider can be detached between pointerup and teardown.
    }
    if (Math.abs(options.getRatio() - startRatio) > 0.00005) options.persist();
  };
  const onPointerDown = (ev: PointerEvent): void => {
    if (disposed || dragging || ev.button !== 0 || ev.isPrimary === false) return;
    // The press is left to focus the divider natively: a scripted focus (or a
    // cancelled press) shows the keyboard focus ring after every drag.
    const rect = canvas.getBoundingClientRect();
    dragWidth = canvas.clientWidth || rect.width;
    if (dragWidth <= 0) return;
    originX = rect.left + (canvas.clientLeft || 0);
    grabOffset = ev.clientX - mapPane.getBoundingClientRect().left;
    if (!Number.isFinite(grabOffset) || Math.abs(grabOffset) > 24) grabOffset = 0;
    startRatio = options.getRatio();
    dragPrevCanvasCols = canvas.style.gridTemplateColumns;
    const initialShare = sequenceMapShareValue(startRatio);
    canvas.style.gridTemplateColumns = `minmax(400px, 1fr) minmax(280px, ${initialShare})`;
    dragging = true;
    pointerId = ev.pointerId;
    divider.classList.add("is-dragging");
    activeWorkspace = mapPane.closest(".molbio-molecular-workbench-workspace")
      ?? divider.closest(".molbio-molecular-workbench-workspace");
    activeWorkspace?.classList.add("is-resizing", "is-resizing-side-by-side");
    try {
      divider.setPointerCapture?.(ev.pointerId);
    } catch {
      // The window listeners below keep the drag without capture.
    }
    view.addEventListener("pointermove", onPointerMove);
    view.addEventListener("pointerup", stopDragging);
    view.addEventListener("pointercancel", stopDragging);
    view.addEventListener("selectstart", preventSelection, true);
  };
  const onKeyDown = (ev: KeyboardEvent): void => {
    if (disposed) return;
    const widthPx = canvasWidth();
    const split = resolveSequenceMapSplit(widthPx, options.getRatio());
    const step = ev.shiftKey ? KEY_STEP_LARGE : KEY_STEP;
    let next: number;
    if (ev.key === "ArrowLeft") next = split.ratio - step;
    else if (ev.key === "ArrowRight") next = split.ratio + step;
    else if (ev.key === "Home") next = split.minRatio;
    else if (ev.key === "End") next = split.maxRatio;
    else return;
    ev.preventDefault();
    commit(next, true, widthPx);
  };
  const onDoubleClick = (ev: MouseEvent): void => {
    ev.preventDefault();
    if (!disposed) store(WORKBENCH_SEQUENCE_MAP_RATIO_DEFAULT, true);
  };
  const onFocus = (): void => syncAria();

  divider.addEventListener("pointerdown", onPointerDown);
  divider.addEventListener("lostpointercapture", stopDragging);
  divider.addEventListener("keydown", onKeyDown);
  divider.addEventListener("dblclick", onDoubleClick);
  divider.addEventListener("focus", onFocus);
  // No layout read while the Workbench renders: the observer below reports the width.
  syncAria(0);
  const ResizeObserverCtor = (view as unknown as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver
    ?? (typeof ResizeObserver !== "undefined" ? ResizeObserver : undefined);
  if (ResizeObserverCtor) {
    // ARIA follows the width; a passive resize never rewrites the preference.
    resizeObserver = new ResizeObserverCtor((entries) => {
      if (disposed) return;
      const width = entries[entries.length - 1]?.contentRect?.width ?? 0;
      if (width > 0) {
        observedWidth = width;
        syncAria(width);
      }
    });
    resizeObserver.observe(canvas);
  }

  return () => {
    if (disposed) return;
    stopDragging();
    disposed = true;
    if (moveRaf !== 0) view.cancelAnimationFrame(moveRaf);
    moveRaf = 0;
    resizeObserver?.disconnect();
    resizeObserver = null;
    divider.removeEventListener("pointerdown", onPointerDown);
    divider.removeEventListener("lostpointercapture", stopDragging);
    divider.removeEventListener("keydown", onKeyDown);
    divider.removeEventListener("dblclick", onDoubleClick);
    divider.removeEventListener("focus", onFocus);
  };
}
