import {
  computeReadableGraphFit,
  type GraphBounds,
  type GraphViewport,
  type ReadableGraphFitOptions,
} from "./graph-camera-fit";

export interface GraphCamera {
  x: number;
  y: number;
  scale: number;
}

export interface GraphSpatialItem<T> {
  id: string;
  x: number;
  y: number;
  value: T;
}

export interface GraphKernelCallbacks<T> {
  /** World-space hit radius. It should account for the current zoom. */
  hitRadius: (item: GraphSpatialItem<T>, scale: number) => number;
  /** Conservative query radius so a hit only visits nearby spatial cells. */
  maxHitRadius: (scale: number) => number;
  /** Resolve values shared by all candidates once for this hit query. */
  prepareHitTest?: () => void;
  isActive?: (item: GraphSpatialItem<T>) => boolean;
  /** Return true when the view owns this node gesture (for node dragging). */
  onPointerDown?: (event: PointerEvent, item: T | null, world: { x: number; y: number }) => boolean;
  onNodePointerMove?: (event: PointerEvent, item: T | null, world: { x: number; y: number }) => void;
  onPointerUp?: (event: PointerEvent, wasNodeGesture: boolean) => void;
  onPanEnd?: (moved: boolean) => void;
  onHoverMove?: (event: PointerEvent, item: T | null) => void;
  onPointerLeave?: () => void;
  onClick?: (event: MouseEvent, item: T | null) => void;
  onDoubleClick?: (event: MouseEvent, item: T | null) => void;
  onKeyDown?: (event: KeyboardEvent) => void;
  onCameraGesture?: (kind: "pan" | "zoom") => void;
  drawSharp: () => void;
  /** Paint a larger gesture snapshot using the same camera and viewport center. */
  drawBitmap?: (canvas: HTMLCanvasElement, width: number, height: number) => void;
}

export interface GraphKernelRuntime {
  requestFrame: (callback: FrameRequestCallback) => number;
  cancelFrame: (id: number) => void;
  setTimer: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
  requestIdle?: (callback: () => void) => unknown;
  cancelIdle?: (handle: unknown) => void;
}

type DefaultIdleHandle = { kind: "idle" | "timeout"; id: number };

function requestBrowserIdle(callback: () => void): DefaultIdleHandle | null {
  if (typeof window === "undefined") return null;
  const idleWindow = window as Window & {
    requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
  };
  if (typeof idleWindow.requestIdleCallback === "function") {
    return { kind: "idle", id: idleWindow.requestIdleCallback(callback, { timeout: 1000 }) };
  }
  return { kind: "timeout", id: window.setTimeout(callback, 0) };
}

function cancelBrowserIdle(handle: unknown): void {
  if (!handle || typeof handle !== "object" || typeof window === "undefined") return;
  const value = handle as DefaultIdleHandle;
  if (value.kind === "idle") {
    const idleWindow = window as Window & { cancelIdleCallback?: (id: number) => void };
    idleWindow.cancelIdleCallback?.(value.id);
  } else {
    window.clearTimeout(value.id);
  }
}

interface Cell<T> {
  items: GraphSpatialItem<T>[];
}

const CELL_SIZE = 64;
const PAN_THRESHOLD_PX = 3;
const SHARP_REDRAW_IDLE_MS = 120;
const MAX_BITMAP_PIXELS = 16_000_000;

/** Shared camera, interaction, frame-scheduling and spatial-hit kernel for graph canvases. */
export class GraphInteractionKernel<T> {
  private readonly runtime: GraphKernelRuntime;

  constructor(
    runtime: GraphKernelRuntime = {
      requestFrame: (callback) => requestAnimationFrame(callback),
      cancelFrame: (id) => cancelAnimationFrame(id),
      setTimer: (callback, delayMs) => setTimeout(callback, delayMs),
      clearTimer: (timer) => clearTimeout(timer),
      requestIdle: requestBrowserIdle,
      cancelIdle: cancelBrowserIdle,
    },
  ) {
    this.runtime = runtime;
  }

  private readonly cameraState: GraphCamera = { x: 0, y: 0, scale: 0.9 };
  private minScale = 0.2;
  private readonly cells = new Map<string, Cell<T>>();
  private canvas: HTMLCanvasElement | null = null;
  private callbacks: GraphKernelCallbacks<T> | null = null;
  private listenerAbort: AbortController | null = null;
  private animationFrameId: number | null = null;
  private staticFrameId: number | null = null;
  private pointerFrameId: number | null = null;
  private presentFrameId: number | null = null;
  private bitmapWarmupHandle: unknown = null;
  private bitmapWarmupRequested = false;
  private pendingPointerMove: PointerEvent | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private bitmap: HTMLCanvasElement | null = null;
  private bitmapCamera: GraphCamera | null = null;
  private bitmapMarginX = 0;
  private bitmapMarginY = 0;
  private gesture: "pan" | "node" | null = null;
  private pointerId: number | null = null;
  private readonly touchPointers = new Map<number, { x: number; y: number }>();
  private pinching = false;
  private pointerStartX = 0;
  private pointerStartY = 0;
  private pointerLastX = 0;
  private pointerLastY = 0;
  private panMoved = false;
  private suppressPanClick = false;
  private cameraDirty = false;

  get camera(): Readonly<GraphCamera> {
    return this.cameraState;
  }

  get isPanning(): boolean {
    return this.gesture === "pan";
  }

  get hasAnimationFrame(): boolean {
    return this.animationFrameId !== null;
  }

  setCamera(camera: GraphCamera): void {
    this.cameraState.x = camera.x;
    this.cameraState.y = camera.y;
    this.cameraState.scale = Math.max(this.minScale, Math.min(4, camera.scale));
  }

  fit(
    bounds: GraphBounds,
    viewport: GraphViewport,
    options?: ReadableGraphFitOptions,
  ): void {
    this.applyFit(computeReadableGraphFit(bounds, viewport, options), options?.minScale);
  }

  /** Applies a computed fit; `minScale` 0 makes the fit the furthest zoom-out. */
  applyFit(fit: { cameraScale: number; cameraX: number; cameraY: number }, minScale?: number): void {
    this.minScale = minScale === 0
      ? Math.min(4, fit.cameraScale)
      : Math.max(0.001, minScale ?? 0.2);
    this.setCamera({ x: fit.cameraX, y: fit.cameraY, scale: fit.cameraScale });
  }

  screenToWorld(clientX: number, clientY: number): { x: number; y: number } {
    const canvas = this.canvas;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    return {
      x: (x - (canvas.clientWidth / 2 - this.cameraState.x)) / this.cameraState.scale,
      y: (y - (canvas.clientHeight / 2 - this.cameraState.y)) / this.cameraState.scale,
    };
  }

  applyWorldTransform(
    context: CanvasRenderingContext2D,
    width: number,
    height: number,
  ): void {
    context.translate(width / 2 - this.cameraState.x, height / 2 - this.cameraState.y);
    context.scale(this.cameraState.scale, this.cameraState.scale);
  }

  updateSpatialIndex(items: readonly GraphSpatialItem<T>[]): void {
    this.cells.clear();
    for (const item of items) {
      if (!Number.isFinite(item.x) || !Number.isFinite(item.y)) continue;
      const cellX = Math.floor(item.x / CELL_SIZE);
      const cellY = Math.floor(item.y / CELL_SIZE);
      const key = this.cellKey(cellX, cellY);
      let cell = this.cells.get(key);
      if (!cell) {
        cell = { items: [] };
        this.cells.set(key, cell);
      }
      cell.items.push(item);
    }
  }

  hitTest(clientX: number, clientY: number): T | null {
    const canvas = this.canvas;
    if (!canvas || this.presentFrameId !== null
      || (this.cameraDirty && this.staticFrameId !== null)) return null;
    const rect = canvas.getBoundingClientRect();
    const screenX = clientX - rect.left;
    const screenY = clientY - rect.top;
    if (screenX < 0 || screenX > canvas.clientWidth || screenY < 0 || screenY > canvas.clientHeight
      || (this.bitmap && !this.bitmapCovers(screenX, screenY))) return null;
    const world = this.screenToWorld(clientX, clientY);
    const radius = this.maxHitRadius();
    const minX = Math.floor((world.x - radius) / CELL_SIZE);
    const maxX = Math.floor((world.x + radius) / CELL_SIZE);
    const minY = Math.floor((world.y - radius) / CELL_SIZE);
    const maxY = Math.floor((world.y + radius) / CELL_SIZE);
    let nearest: { item: GraphSpatialItem<T>; distanceSquared: number } | null = null;
    let prepared = false;
    for (let cellX = minX; cellX <= maxX; cellX++) {
      for (let cellY = minY; cellY <= maxY; cellY++) {
        const cell = this.cells.get(this.cellKey(cellX, cellY));
        if (!cell) continue;
        for (const item of cell.items) {
          if (this.callbacks?.isActive && !this.callbacks.isActive(item)) continue;
          if (!prepared) {
            this.callbacks?.prepareHitTest?.();
            prepared = true;
          }
          const dx = item.x - world.x;
          const dy = item.y - world.y;
          const distanceSquared = dx * dx + dy * dy;
          const hitRadius = this.callbacks?.hitRadius(item, this.cameraState.scale) ?? radius;
          if (distanceSquared <= hitRadius * hitRadius
            && (!nearest || distanceSquared < nearest.distanceSquared)) {
            nearest = { item, distanceSquared };
          }
        }
      }
    }
    return nearest?.item.value ?? null;
  }

  attach(canvas: HTMLCanvasElement, callbacks: GraphKernelCallbacks<T>): void {
    this.dispose();
    this.canvas = canvas;
    canvas.classList.add("molbio-graph-canvas");
    this.callbacks = callbacks;
    this.listenerAbort = new AbortController();
    const signal = this.listenerAbort.signal;
    canvas.addEventListener("wheel", (event) => this.onWheel(event), { passive: false, signal });
    canvas.addEventListener("pointerdown", (event) => this.onPointerDown(event), { signal });
    canvas.addEventListener("pointermove", (event) => this.queuePointerMove(event), { signal });
    canvas.addEventListener("pointerup", (event) => this.onPointerUp(event), { signal });
    canvas.addEventListener("pointercancel", (event) => this.onPointerUp(event), { signal });
    canvas.addEventListener("pointerleave", () => {
      this.flushPointerMove();
      this.callbacks?.onPointerLeave?.();
    }, { signal });
    canvas.addEventListener("click", (event) => {
      if (this.suppressPanClick) {
        this.suppressPanClick = false;
        return;
      }
      this.callbacks?.onClick?.(event, this.hitTest(event.clientX, event.clientY));
    }, { signal });
    canvas.addEventListener("dblclick", (event) => {
      this.callbacks?.onDoubleClick?.(event, this.hitTest(event.clientX, event.clientY));
    }, { signal });
    canvas.addEventListener("keydown", (event) => this.callbacks?.onKeyDown?.(event), { signal });
  }

  requestAnimationFrame(callback: FrameRequestCallback): void {
    if (this.animationFrameId !== null) return;
    this.animationFrameId = this.runtime.requestFrame((timestamp) => {
      this.animationFrameId = null;
      callback(timestamp);
    });
  }

  requestStaticFrame(callback: FrameRequestCallback): void {
    if (this.animationFrameId !== null || this.staticFrameId !== null) return;
    this.staticFrameId = this.runtime.requestFrame((timestamp) => {
      this.staticFrameId = null;
      callback(timestamp);
    });
  }

  cancelFrames(): void {
    if (this.animationFrameId !== null) this.runtime.cancelFrame(this.animationFrameId);
    if (this.staticFrameId !== null) this.runtime.cancelFrame(this.staticFrameId);
    this.animationFrameId = null;
    this.staticFrameId = null;
  }

  cancelStaticFrame(): void {
    if (this.staticFrameId !== null) this.runtime.cancelFrame(this.staticFrameId);
    this.staticFrameId = null;
  }

  /** Call at the start of a normal vector paint so no later gesture uses stale pixels. */
  markSharpPaint(): void {
    this.clearIdleTimer();
    this.cancelPresentation();
    this.cancelBitmapWarmup();
    this.cameraDirty = false;
    this.releaseBitmap();
  }

  /** Schedule the next gesture snapshot once the owning graph has settled. */
  prepareGestureBitmapWhenIdle(): void {
    this.bitmapWarmupRequested = true;
    this.scheduleBitmapWarmup();
  }

  dispose(): void {
    this.detachInput();
    this.cancelPresentation();
    this.cancelFrames();
    this.clearIdleTimer();
    this.cancelBitmapWarmup();
    this.bitmapWarmupRequested = false;
    this.cameraDirty = false;
    this.releaseBitmap();
    this.cells.clear();
    this.callbacks = null;
    this.canvas = null;
  }

  private onWheel(event: WheelEvent): void {
    event.preventDefault();
    const canvas = this.canvas;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const mouseX = event.clientX - rect.left;
    const mouseY = event.clientY - rect.top;
    const worldBefore = this.screenToWorld(event.clientX, event.clientY);
    const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15;
    const nextScale = Math.max(this.minScale, Math.min(4, this.cameraState.scale * factor));
    if (nextScale === this.cameraState.scale) return;
    this.cameraState.scale = nextScale;
    this.cameraState.x = canvas.clientWidth / 2 - mouseX + worldBefore.x * this.cameraState.scale;
    this.cameraState.y = canvas.clientHeight / 2 - mouseY + worldBefore.y * this.cameraState.scale;
    this.cameraDirty = true;
    this.callbacks?.onCameraGesture?.("zoom");
    this.queueBitmapPresentation();
    this.queueSharpRedraw(true);
  }

  private onPointerDown(event: PointerEvent): void {
    if (event.button !== 0 || !this.canvas) return;
    this.flushPointerMove();
    if (event.pointerType === "touch") {
      this.touchPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (this.touchPointers.size === 2) {
        if (this.gesture === "node") this.callbacks?.onPointerUp?.(event, true);
        this.gesture = null;
        this.pointerId = null;
        this.pinching = true;
        this.suppressPanClick = true;
        try {
          this.canvas.setPointerCapture(event.pointerId);
        } catch {
          // Detached canvases may reject pointer capture.
        }
        return;
      }
    }
    // A canceled gesture may not produce a click to consume the suppression
    // flag, so a new primary press always starts with a clean click state.
    this.suppressPanClick = false;
    this.pointerId = event.pointerId;
    this.pointerStartX = event.clientX;
    this.pointerStartY = event.clientY;
    this.pointerLastX = event.clientX;
    this.pointerLastY = event.clientY;
    this.panMoved = false;
    const item = this.hitTest(event.clientX, event.clientY);
    const world = this.screenToWorld(event.clientX, event.clientY);
    this.gesture = this.callbacks?.onPointerDown?.(event, item, world)
      ? "node"
      : item === null ? "pan" : null;
    try {
      this.canvas.setPointerCapture(event.pointerId);
    } catch {
      // Detached canvases and test doubles may not implement pointer capture.
    }
  }

  private queuePointerMove(event: PointerEvent): void {
    if (this.pinching && event.pointerType === "touch") {
      this.onPinchMove(event);
      return;
    }
    // Track every touch finger's latest position, so a pinch that starts
    // after a one-finger pan measures from where the fingers are now.
    if (event.pointerType === "touch" && this.touchPointers.has(event.pointerId)) {
      this.touchPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    }
    this.pendingPointerMove = event;
    if (this.pointerFrameId !== null) return;
    this.pointerFrameId = this.runtime.requestFrame(() => {
      this.pointerFrameId = null;
      this.flushPointerMove();
    });
  }

  private flushPointerMove(): void {
    if (this.pointerFrameId !== null) this.runtime.cancelFrame(this.pointerFrameId);
    this.pointerFrameId = null;
    const event = this.pendingPointerMove;
    this.pendingPointerMove = null;
    if (!event) return;
    if (this.gesture === "pan") {
      const distance = Math.hypot(event.clientX - this.pointerStartX, event.clientY - this.pointerStartY);
      if (!this.panMoved && distance < PAN_THRESHOLD_PX) return;
      this.panMoved = true;
      this.cameraState.x -= event.clientX - this.pointerLastX;
      this.cameraState.y -= event.clientY - this.pointerLastY;
      this.cameraDirty = true;
      this.pointerLastX = event.clientX;
      this.pointerLastY = event.clientY;
      this.callbacks?.onCameraGesture?.("pan");
      this.queueBitmapPresentation();
      this.queueSharpRedraw(true);
      return;
    }
    if (this.gesture === "node") {
      this.callbacks?.onNodePointerMove?.(
        event,
        this.hitTest(event.clientX, event.clientY),
        this.screenToWorld(event.clientX, event.clientY),
      );
      return;
    }
    this.callbacks?.onHoverMove?.(event, this.hitTest(event.clientX, event.clientY));
  }

  private onPointerUp(event: PointerEvent): void {
    if (event.pointerType === "touch") {
      this.touchPointers.delete(event.pointerId);
      if (this.pinching) {
        if (this.touchPointers.size < 2) this.pinching = false;
        this.suppressPanClick = true;
        try {
          this.canvas?.releasePointerCapture(event.pointerId);
        } catch {
          // Capture may already have been released.
        }
        return;
      }
    }
    if (this.pointerId !== event.pointerId) return;
    this.flushPointerMove();
    const wasNodeGesture = this.gesture === "node";
    const wasPan = this.gesture === "pan";
    try {
      this.canvas?.releasePointerCapture(event.pointerId);
    } catch {
      // Pointer capture may already have been released by the browser.
    }
    this.gesture = null;
    this.pointerId = null;
    this.callbacks?.onPointerUp?.(event, wasNodeGesture);
    if (wasPan) {
      this.callbacks?.onPanEnd?.(this.panMoved);
      this.suppressPanClick = this.panMoved;
      if (this.cameraDirty) this.requestSharpRedraw();
      else this.releaseBitmap();
    }
    this.panMoved = false;
  }

  private onPinchMove(event: PointerEvent): void {
    const canvas = this.canvas;
    if (!canvas || !this.touchPointers.has(event.pointerId)) return;
    const before = [...this.touchPointers.values()];
    this.touchPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const after = [...this.touchPointers.values()];
    if (before.length !== 2 || after.length !== 2) return;
    const oldDistance = Math.hypot(before[0].x - before[1].x, before[0].y - before[1].y);
    if (oldDistance <= 0) return;
    const oldX = (before[0].x + before[1].x) / 2;
    const oldY = (before[0].y + before[1].y) / 2;
    const world = this.screenToWorld(oldX, oldY);
    const nextDistance = Math.hypot(after[0].x - after[1].x, after[0].y - after[1].y);
    const scale = Math.max(this.minScale, Math.min(4, this.cameraState.scale * nextDistance / oldDistance));
    const rect = canvas.getBoundingClientRect();
    const nextX = (after[0].x + after[1].x) / 2 - rect.left;
    const nextY = (after[0].y + after[1].y) / 2 - rect.top;
    if (scale === this.cameraState.scale && nextX === oldX - rect.left && nextY === oldY - rect.top) return;
    this.cameraState.scale = scale;
    this.cameraState.x = canvas.clientWidth / 2 - nextX + world.x * scale;
    this.cameraState.y = canvas.clientHeight / 2 - nextY + world.y * scale;
    this.cameraDirty = true;
    this.callbacks?.onCameraGesture?.("zoom");
    this.queueBitmapPresentation();
    this.queueSharpRedraw(true);
  }

  private scheduleBitmapWarmup(): void {
    if (!this.bitmapWarmupRequested || this.bitmapWarmupHandle !== null || this.bitmap
      || !this.canvas || !this.callbacks?.drawBitmap || !this.runtime.requestIdle) return;
    this.bitmapWarmupHandle = this.runtime.requestIdle(() => {
      this.bitmapWarmupHandle = null;
      if (!this.bitmapWarmupRequested || this.bitmap || !this.canvas || !this.callbacks?.drawBitmap) return;
      this.beginBitmapTransform();
    });
  }

  private cancelBitmapWarmup(): void {
    if (this.bitmapWarmupHandle === null) return;
    this.runtime.cancelIdle?.(this.bitmapWarmupHandle);
    this.bitmapWarmupHandle = null;
  }

  private beginBitmapTransform(): void {
    if (!this.canvas || this.bitmap) return;
    const documentRef = this.canvas.ownerDocument ?? (typeof document === "undefined" ? null : document);
    if (!documentRef) return;
    const bitmap = documentRef.createElement("canvas");
    const dpr = typeof window === "undefined" ? 1 : window.devicePixelRatio || 1;
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    const pixelRatio = Math.min(1.5, Math.sqrt(MAX_BITMAP_PIXELS / Math.max(1, this.canvas.width * this.canvas.height)),
      8192 / Math.max(this.canvas.width, this.canvas.height));
    this.bitmapMarginX = this.callbacks?.drawBitmap ? Math.max(0, Math.floor(width * (pixelRatio - 1) / 2)) : 0;
    this.bitmapMarginY = this.callbacks?.drawBitmap ? Math.max(0, Math.floor(height * (pixelRatio - 1) / 2)) : 0;
    const bitmapWidth = width + 2 * this.bitmapMarginX;
    const bitmapHeight = height + 2 * this.bitmapMarginY;
    bitmap.width = Math.round(bitmapWidth * dpr);
    bitmap.height = Math.round(bitmapHeight * dpr);
    const context = bitmap.getContext("2d");
    if (!context) return;
    if (this.callbacks?.drawBitmap) this.callbacks.drawBitmap(bitmap, bitmapWidth, bitmapHeight);
    else context.drawImage(this.canvas, 0, 0);
    this.bitmap = bitmap;
    this.bitmapCamera = { ...this.cameraState };
  }

  private queueBitmapPresentation(): void {
    if (this.presentFrameId !== null) return;
    this.presentFrameId = this.runtime.requestFrame(() => {
      this.presentFrameId = null;
      if (!this.bitmapCoversViewport()) this.drawSharpNow();
      else this.presentBitmapTransform();
    });
  }

  private bitmapCovers(screenX: number, screenY: number): boolean {
    const bounds = this.bitmapBounds();
    return !!bounds && screenX >= bounds.left && screenX <= bounds.right
      && screenY >= bounds.top && screenY <= bounds.bottom;
  }

  private bitmapCoversViewport(): boolean {
    const canvas = this.canvas;
    if (!canvas) return false;
    const bounds = this.bitmapBounds();
    return !!bounds && bounds.left <= 0 && bounds.top <= 0
      && bounds.right >= canvas.clientWidth && bounds.bottom >= canvas.clientHeight;
  }

  private bitmapBounds(): { left: number; top: number; right: number; bottom: number } | null {
    const canvas = this.canvas;
    const bitmap = this.bitmap;
    const start = this.bitmapCamera;
    if (!canvas || !bitmap || !start) return null;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    const ratio = this.cameraState.scale / start.scale;
    const offsetX = width / 2 - this.cameraState.x + ratio * (start.x - width / 2);
    const offsetY = height / 2 - this.cameraState.y + ratio * (start.y - height / 2);
    const left = offsetX - ratio * this.bitmapMarginX;
    const top = offsetY - ratio * this.bitmapMarginY;
    return { left, top, right: left + ratio * (width + 2 * this.bitmapMarginX),
      bottom: top + ratio * (height + 2 * this.bitmapMarginY) };
  }

  private presentBitmapTransform(): void {
    const canvas = this.canvas;
    const bitmap = this.bitmap;
    const start = this.bitmapCamera;
    if (!canvas || !bitmap || !start) {
      this.requestSharpRedraw();
      return;
    }
    const context = canvas.getContext("2d");
    if (!context) {
      this.requestSharpRedraw();
      return;
    }
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    const dpr = typeof window === "undefined" ? 1 : window.devicePixelRatio || 1;
    const ratio = this.cameraState.scale / start.scale;
    const offsetX = width / 2 - this.cameraState.x + ratio * (start.x - width / 2);
    const offsetY = height / 2 - this.cameraState.y + ratio * (start.y - height / 2);
    context.save();
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.clearRect(0, 0, width, height);
    context.translate(offsetX, offsetY);
    context.scale(ratio, ratio);
    context.drawImage(bitmap, 0, 0, bitmap.width, bitmap.height,
      -this.bitmapMarginX, -this.bitmapMarginY,
      width + 2 * this.bitmapMarginX, height + 2 * this.bitmapMarginY);
    context.restore();
  }

  private queueSharpRedraw(resetIdle: boolean): void {
    if (resetIdle) this.clearIdleTimer();
    if (this.idleTimer !== null) return;
    this.idleTimer = this.runtime.setTimer(() => {
      this.idleTimer = null;
      this.requestSharpRedraw();
    }, SHARP_REDRAW_IDLE_MS);
  }

  private requestSharpRedraw(): void {
    this.clearIdleTimer();
    this.cancelPresentation();
    if (!this.callbacks || this.staticFrameId !== null) return;
    this.staticFrameId = this.runtime.requestFrame(() => {
      this.staticFrameId = null;
      this.drawSharpNow();
    });
  }

  private drawSharpNow(): void {
    this.clearIdleTimer();
    try {
      this.callbacks?.drawSharp();
    } finally {
      this.cameraDirty = false;
      this.releaseBitmap();
      this.scheduleBitmapWarmup();
    }
  }

  private cancelPresentation(): void {
    if (this.presentFrameId !== null) this.runtime.cancelFrame(this.presentFrameId);
    this.presentFrameId = null;
  }

  private maxHitRadius(): number {
    return this.callbacks?.maxHitRadius(this.cameraState.scale) ?? 0;
  }

  private cellKey(x: number, y: number): string {
    return `${x}:${y}`;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer === null) return;
    this.runtime.clearTimer(this.idleTimer);
    this.idleTimer = null;
  }

  private releaseBitmap(): void {
    if (!this.bitmap) return;
    this.bitmap.width = 0;
    this.bitmap.height = 0;
    this.bitmap = null;
    this.bitmapCamera = null;
    this.bitmapMarginX = 0;
    this.bitmapMarginY = 0;
  }

  private detachInput(): void {
    this.listenerAbort?.abort();
    this.listenerAbort = null;
    if (this.pointerFrameId !== null) this.runtime.cancelFrame(this.pointerFrameId);
    this.pointerFrameId = null;
    this.pendingPointerMove = null;
    this.pointerId = null;
    this.touchPointers.clear();
    this.pinching = false;
    this.gesture = null;
    this.panMoved = false;
  }
}
