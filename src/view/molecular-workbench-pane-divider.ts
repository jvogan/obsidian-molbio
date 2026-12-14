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
/** Minimum main-pane width where Sequence and Companion Map sit side-by-side. Matches styles.css. */
export const WORKBENCH_SIDE_BY_SIDE_MIN_PX = WORKBENCH_SEQUENCE_PANE_MIN_PX + WORKBENCH_MAP_PANE_MIN_PX;
/** Requested map width at or below which dragging the divider arms collapse. */
export const WORKBENCH_MAP_COLLAPSE_THRESHOLD_PX = 150;
export const WORKBENCH_MAP_SHARE_PROPERTY = "--molbio-workbench-map-share";
const KEY_STEP = 0.02;
const KEY_STEP_LARGE = 0.05;
const COLLAPSED_EXPAND_DRAG_PX = 24;
const COLLAPSED_EXPAND_MAP_PX = 120;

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
  /** Whether the companion map beside Sequence is currently collapsed. */
  isCollapsed?: () => boolean;
  /**
   * Toggles the companion map between expanded and collapsed states. It
   * reports the layout change itself (`molbio:pane-resize-end`).
   */
  onToggleCollapse?: () => void;
  /** Invoked when a drag commits past the collapse threshold; reports the layout change like onToggleCollapse. */
  onCollapseDrag?: () => void;
  /** Requested map width in pixels at or below which a drag arms collapse. */
  collapseThresholdPx?: number;
  /**
   * Called with the content width of the canvas's parent, the container that
   * the side-by-side breakpoint in styles.css queries, whenever it changes.
   */
  onWidthChange?: (widthPx: number) => void;
}

/** Wires drag, keys, double-click reset and ARIA; returns the teardown. */
export function installSequenceMapDivider(options: SequenceMapDividerOptions): () => void {
  const { canvas, divider, mapPane } = options;
  const ownerWindow = () => canvas.ownerDocument.defaultView ?? window;
  const view = ownerWindow();
  let disposed = false;
  let observedWidth = 0;
  let widthRaf = 0;
  let pendingWidth = 0;
  let reportedWidth = -1;
  let resizeObserver: ResizeObserver | null = null;
  let collapseObserver: MutationObserver | null = null;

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
      options.isCollapsed?.()
        ? "Companion map collapsed"
        : split.mapPx > 0
          ? `Sequence ${percent}%; map ${split.mapPx}px`
          : `Sequence ${percent}%`,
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
  // A retained pane can move between windows. Keep each drag on the window that took its press.
  let dragWindow = view;
  let dragging = false;
  let pointerId: number | null = null;
  let activeWorkspace: Element | null = null;
  let dragPrevCanvasCols = "";
  let dragModifiedCanvasCols = false;
  let dragStartedCollapsed = false;
  let originX = 0;
  let dragWidth = 0;
  let grabOffset = 0;
  let startRatio = 0;
  let dragStartClientX = 0;
  let dragMoved = false;
  let collapseArmed = false;
  let expandOnDrag = false;
  let pendingX: number | null = null;
  let moveRaf = 0;
  const collapseThresholdPx = (): number => (
    typeof options.collapseThresholdPx === "number" && Number.isFinite(options.collapseThresholdPx)
      ? options.collapseThresholdPx
      : WORKBENCH_MAP_COLLAPSE_THRESHOLD_PX
  );
  const setCollapseArmed = (armed: boolean): void => {
    if (collapseArmed === armed) return;
    collapseArmed = armed;
    canvas.classList.toggle("is-map-collapse-armed", armed);
    divider.classList.toggle("is-map-collapse-armed", armed);
  };
  const dispatchResizeEnd = (workspace: Element | null): void => {
    if (!workspace) return;
    const CustomEventCtor = ownerWindow().CustomEvent
      ?? (typeof CustomEvent !== "undefined" ? CustomEvent : undefined);
    if (CustomEventCtor) {
      workspace.dispatchEvent(new CustomEventCtor("molbio:pane-resize-end", { bubbles: true }));
    }
  };
  const flushMove = (): void => {
    if (moveRaf !== 0) {
      dragWindow.cancelAnimationFrame(moveRaf);
      moveRaf = 0;
    }
    if (pendingX === null) return;
    const x = pendingX;
    pendingX = null;
    if (dragWidth <= 0) return;
    const rawMapPx = dragWidth - (x - grabOffset - originX);
    if (dragStartedCollapsed) {
      const draggedLeftPx = dragStartClientX - x;
      expandOnDrag = Boolean(
        options.onToggleCollapse
        && dragMoved
        && draggedLeftPx > 0
        && (draggedLeftPx >= COLLAPSED_EXPAND_DRAG_PX || rawMapPx >= COLLAPSED_EXPAND_MAP_PX),
      );
      return;
    }
    if (options.onCollapseDrag) {
      setCollapseArmed(dragMoved && rawMapPx <= collapseThresholdPx());
    }
    commit((x - grabOffset - originX) / dragWidth, false, dragWidth);
  };
  const preventSelection = (ev: Event): void => ev.preventDefault();
  const onPointerMove = (ev: PointerEvent): void => {
    if (!dragging || ev.pointerId !== pointerId) return;
    // No button held: it was let go outside the window, so the drag ends here.
    if (ev.pointerType && !ev.buttons) return stopDragging();
    ev.preventDefault();
    if (Math.abs(ev.clientX - dragStartClientX) >= 1) dragMoved = true;
    pendingX = ev.clientX;
    if (moveRaf === 0) {
      moveRaf = dragWindow.requestAnimationFrame(() => {
        moveRaf = 0;
        if (dragging) flushMove();
      });
    }
  };
  const finishDragCleanup = (): Element | null => {
    dragging = false;
    dragMoved = false;
    expandOnDrag = false;
    dragStartedCollapsed = false;
    collapseArmed = false;
    canvas.classList.remove("is-map-collapse-armed");
    divider.classList.remove("is-map-collapse-armed");
    const id = pointerId;
    pointerId = null;
    divider.classList.remove("is-dragging");
    const workspace = activeWorkspace;
    activeWorkspace = null;
    if (workspace) {
      workspace.classList.remove("is-resizing", "is-resizing-side-by-side");
    }
    dragWindow.removeEventListener("pointermove", onPointerMove);
    dragWindow.removeEventListener("pointerup", stopDragging);
    dragWindow.removeEventListener("pointercancel", stopDragging);
    dragWindow.removeEventListener("selectstart", preventSelection, true);
    dragWindow.removeEventListener("keydown", onWindowKeyDown, true);
    dragWindow.removeEventListener("blur", stopDragging);
    dragWindow = view;
    try {
      if (id !== null && divider.hasPointerCapture?.(id)) divider.releasePointerCapture(id);
    } catch {
      // The divider can be detached between pointerup and teardown.
    }
    return workspace;
  };
  const cancelDrag = (): void => {
    if (!dragging) return;
    if (moveRaf !== 0) {
      dragWindow.cancelAnimationFrame(moveRaf);
      moveRaf = 0;
    }
    pendingX = null;
    const restoredCols = dragModifiedCanvasCols;
    const prevCols = dragPrevCanvasCols;
    dragModifiedCanvasCols = false;
    dragPrevCanvasCols = "";
    const workspace = finishDragCleanup();
    if (restoredCols) {
      options.setRatio(startRatio);
      const restoredShare = sequenceMapShareValue(options.getRatio());
      canvas.style.gridTemplateColumns = prevCols;
      if (canvas.style.getPropertyValue(WORKBENCH_MAP_SHARE_PROPERTY) !== restoredShare) {
        canvas.style.setProperty(WORKBENCH_MAP_SHARE_PROPERTY, restoredShare);
      }
      syncAria(dragWidth);
    }
    dispatchResizeEnd(workspace);
  };
  const onWindowKeyDown = (ev: KeyboardEvent): void => {
    if (!dragging || ev.key !== "Escape") return;
    ev.preventDefault();
    cancelDrag();
  };
  const stopDragging = (ev?: Event): void => {
    if (!dragging) return;
    const pointerEvent = ev as PointerEvent | undefined;
    if (pointerEvent && typeof pointerEvent.pointerId === "number" && pointerEvent.pointerId !== pointerId) return;
    const isPointerUp = pointerEvent?.type === "pointerup";
    if (isPointerUp) {
      if (Math.abs(pointerEvent.clientX - dragStartClientX) >= 1) dragMoved = true;
      pendingX = pointerEvent.clientX;
    }
    flushMove();
    const startedCollapsed = dragStartedCollapsed;
    const shouldCollapse = isPointerUp && !startedCollapsed && collapseArmed && Boolean(options.onCollapseDrag);
    const shouldExpand = isPointerUp && startedCollapsed && expandOnDrag && Boolean(options.onToggleCollapse);
    const restoredCols = dragModifiedCanvasCols;
    const prevCols = dragPrevCanvasCols;
    dragModifiedCanvasCols = false;
    dragPrevCanvasCols = "";
    const workspace = finishDragCleanup();
    if (shouldCollapse) {
      options.setRatio(startRatio);
    }
    if (restoredCols) {
      const finalShare = sequenceMapShareValue(options.getRatio());
      canvas.style.gridTemplateColumns = prevCols;
      if (canvas.style.getPropertyValue(WORKBENCH_MAP_SHARE_PROPERTY) !== finalShare) {
        canvas.style.setProperty(WORKBENCH_MAP_SHARE_PROPERTY, finalShare);
      }
      syncAria(dragWidth);
    }
    if (shouldCollapse) {
      options.onCollapseDrag?.();
      syncAria(dragWidth);
      return;
    }
    if (shouldExpand) {
      options.onToggleCollapse?.();
      syncAria(dragWidth);
      return;
    }
    dispatchResizeEnd(workspace);
    if (!startedCollapsed && Math.abs(options.getRatio() - startRatio) > 0.00005) options.persist();
  };
  const onPointerDown = (ev: PointerEvent): void => {
    if (disposed || dragging || ev.button !== 0 || ev.isPrimary === false) return;
    // The press is left to focus the divider natively: a scripted focus (or a
    // cancelled press) shows the keyboard focus ring after every drag.
    const rect = canvas.getBoundingClientRect();
    dragWidth = canvas.clientWidth || rect.width;
    if (dragWidth <= 0) return;
    originX = rect.left + (canvas.clientLeft || 0);
    dragStartedCollapsed = options.isCollapsed?.() === true;
    dragStartClientX = Number.isFinite(ev.clientX) ? ev.clientX : 0;
    dragMoved = false;
    expandOnDrag = false;
    setCollapseArmed(false);
    if (dragStartedCollapsed) {
      grabOffset = 0;
    } else {
      grabOffset = ev.clientX - mapPane.getBoundingClientRect().left;
      if (!Number.isFinite(grabOffset) || Math.abs(grabOffset) > 24) grabOffset = 0;
    }
    startRatio = options.getRatio();
    dragModifiedCanvasCols = !dragStartedCollapsed;
    if (dragModifiedCanvasCols) {
      dragPrevCanvasCols = canvas.style.gridTemplateColumns;
      const initialShare = sequenceMapShareValue(startRatio);
      canvas.style.gridTemplateColumns = `minmax(400px, 1fr) minmax(280px, ${initialShare})`;
    }
    dragWindow = ownerWindow();
    dragging = true;
    pointerId = ev.pointerId;
    divider.classList.add("is-dragging");
    activeWorkspace = mapPane.closest(".molbio-molecular-workbench-workspace")
      ?? divider.closest(".molbio-molecular-workbench-workspace");
    if (dragStartedCollapsed) {
      activeWorkspace?.classList.add("is-resizing");
    } else {
      activeWorkspace?.classList.add("is-resizing", "is-resizing-side-by-side");
    }
    try {
      divider.setPointerCapture?.(ev.pointerId);
    } catch {
      // The window listeners below keep the drag without capture.
    }
    dragWindow.addEventListener("pointermove", onPointerMove);
    dragWindow.addEventListener("pointerup", stopDragging);
    dragWindow.addEventListener("pointercancel", stopDragging);
    dragWindow.addEventListener("selectstart", preventSelection, true);
    dragWindow.addEventListener("keydown", onWindowKeyDown, true);
    // Leaving the window can take the release with it.
    dragWindow.addEventListener("blur", stopDragging);
  };
  const onKeyDown = (ev: KeyboardEvent): void => {
    if (disposed) return;
    if (ev.key === "Escape" && dragging) {
      ev.preventDefault();
      cancelDrag();
      return;
    }
    if (ev.key === "Enter" && options.onToggleCollapse) {
      ev.preventDefault();
      options.onToggleCollapse();
      syncAria();
      return;
    }
    if (options.isCollapsed?.()) return;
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
    if (disposed) return;
    if (options.isCollapsed?.() && options.onToggleCollapse) {
      options.onToggleCollapse();
      syncAria();
      return;
    }
    store(WORKBENCH_SEQUENCE_MAP_RATIO_DEFAULT, true);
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
    // A scrolling canvas loses its scrollbar's width; the breakpoint does not.
    const queryContainer = options.onWidthChange ? canvas.parentElement : null;
    resizeObserver = new ResizeObserverCtor((entries) => {
      if (disposed) return;
      for (const entry of entries) {
        const width = entry.contentRect?.width ?? 0;
        if (!(width > 0)) continue;
        if (queryContainer && entry.target === queryContainer) {
          // Applied a frame later: the class changes it makes resize the observed boxes, which inside
          // this callback would end the delivery with undelivered notifications.
          pendingWidth = width;
          if (widthRaf === 0) {
            widthRaf = view.requestAnimationFrame(() => {
              widthRaf = 0;
              if (disposed || Math.round(pendingWidth) === reportedWidth) return;
              reportedWidth = Math.round(pendingWidth);
              options.onWidthChange?.(pendingWidth);
            });
          }
        } else {
          observedWidth = width;
          syncAria(width);
        }
      }
    });
    resizeObserver.observe(canvas);
    if (queryContainer) resizeObserver.observe(queryContainer);
  }
  const MutationObserverCtor = (view as unknown as { MutationObserver?: typeof MutationObserver }).MutationObserver
    ?? (typeof MutationObserver !== "undefined" ? MutationObserver : undefined);
  if (MutationObserverCtor && options.isCollapsed) {
    collapseObserver = new MutationObserverCtor(() => {
      if (!disposed) syncAria();
    });
    collapseObserver.observe(canvas, { attributes: true, attributeFilter: ["class"] });
  }

  return () => {
    if (disposed) return;
    stopDragging();
    disposed = true;
    if (moveRaf !== 0) dragWindow.cancelAnimationFrame(moveRaf);
    moveRaf = 0;
    if (widthRaf !== 0) view.cancelAnimationFrame(widthRaf);
    widthRaf = 0;
    resizeObserver?.disconnect();
    resizeObserver = null;
    collapseObserver?.disconnect();
    collapseObserver = null;
    divider.removeEventListener("pointerdown", onPointerDown);
    divider.removeEventListener("lostpointercapture", stopDragging);
    divider.removeEventListener("keydown", onKeyDown);
    divider.removeEventListener("dblclick", onDoubleClick);
    divider.removeEventListener("focus", onFocus);
  };
}
