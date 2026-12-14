/**
 * graph-camera-fit.ts
 *
 * Pure camera-fit helper for canvas graph modals. The modal-specific code owns
 * pan/zoom state; this helper only computes the initial readable fit so dense
 * graphs do not open as a tiny cluster inside a mostly-empty canvas.
 */

export interface GraphBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export interface GraphViewport {
  width: number;
  height: number;
}

export interface ReadableGraphFitOptions {
  minScale?: number;
  maxScale?: number;
  /** Fractional viewport padding. Defaults keep labels away from chrome. */
  marginX?: number;
  marginY?: number;
  minPaddingX?: number;
  maxPaddingX?: number;
  minPaddingY?: number;
  maxPaddingY?: number;
}

export interface ReadableGraphFit {
  cameraScale: number;
  cameraX: number;
  cameraY: number;
  paddingX: number;
  paddingY: number;
}

export function computeReadableGraphFit(
  bounds: GraphBounds,
  viewport: GraphViewport,
  options: ReadableGraphFitOptions = {},
): ReadableGraphFit {
  const width = finitePositive(viewport.width, 800);
  const height = finitePositive(viewport.height, 480);
  const graphW = Math.max(1, finiteNumber(bounds.maxX - bounds.minX, 1));
  const graphH = Math.max(1, finiteNumber(bounds.maxY - bounds.minY, 1));
  const minScale = finiteNumber(options.minScale, 0.2);
  const maxScale = finiteNumber(options.maxScale, 1.6);
  const lo = Math.min(minScale, maxScale);
  const hi = Math.max(minScale, maxScale);

  const paddingX = clamp(
    width * finiteNumber(options.marginX, 0.07),
    finiteNumber(options.minPaddingX, 36),
    finiteNumber(options.maxPaddingX, 84),
  );
  const paddingY = clamp(
    height * finiteNumber(options.marginY, 0.08),
    finiteNumber(options.minPaddingY, 32),
    finiteNumber(options.maxPaddingY, 88),
  );

  const availableW = Math.max(1, width - paddingX * 2);
  const availableH = Math.max(1, height - paddingY * 2);
  const fitScale = Math.min(availableW / graphW, availableH / graphH);
  const cameraScale = clamp(fitScale, lo, hi);
  const centerX = (finiteNumber(bounds.minX, 0) + finiteNumber(bounds.maxX, 0)) / 2;
  const centerY = (finiteNumber(bounds.minY, 0) + finiteNumber(bounds.maxY, 0)) / 2;

  return {
    cameraScale,
    cameraX: centerX * cameraScale,
    cameraY: centerY * cameraScale,
    paddingX,
    paddingY,
  };
}

function finiteNumber(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function finitePositive(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function clamp(value: number, min: number, max: number): number {
  if (min > max) return clamp(value, max, min);
  return Math.max(min, Math.min(max, value));
}

/** A node's screen-space reach around its centre: its disk and its name. */
export interface LabelledGraphPoint {
  x: number;
  y: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/**
 * The largest scale, at most `maxScale`, at which every node and its name fit
 * inside the viewport less `margin` on each side, and the camera that centres
 * that drawing. Names keep their screen size, so a small graph grows to fill
 * the canvas instead of sitting in a small patch in its centre. Pure, so the
 * same graph gives the same view on every open.
 */
export function computeLabelledGraphFit(
  points: readonly LabelledGraphPoint[],
  viewport: GraphViewport,
  options: { maxScale: number; minScale?: number; marginX: number; marginY: number },
): ReadableGraphFit | null {
  if (points.length === 0) return null;
  const width = finitePositive(viewport.width, 800);
  const height = finitePositive(viewport.height, 480);
  const availW = Math.max(1, width - options.marginX * 2);
  const availH = Math.max(1, height - options.marginY * 2);
  const lo = Math.max(0.001, finiteNumber(options.minScale, 0.001));
  const hi = Math.max(lo, finiteNumber(options.maxScale, 1.6));
  const extent = (s: number): { x0: number; x1: number; y0: number; y1: number } => {
    let x0 = Infinity; let x1 = -Infinity; let y0 = Infinity; let y1 = -Infinity;
    for (const p of points) {
      x0 = Math.min(x0, p.x * s - p.left);
      x1 = Math.max(x1, p.x * s + p.right);
      y0 = Math.min(y0, p.y * s - p.top);
      y1 = Math.max(y1, p.y * s + p.bottom);
    }
    return { x0, x1, y0, y1 };
  };
  // Overflow is convex in the scale, so the scales that fit form one
  // interval: take its top end, or the scale that overflows least.
  const over = (s: number): number => {
    const e = extent(s);
    return Math.max(e.x1 - e.x0 - availW, e.y1 - e.y0 - availH);
  };
  let scale = hi;
  if (over(hi) > 0) {
    let a = lo; let b = hi;
    for (let i = 0; i < 48; i++) {
      const m1 = a + (b - a) / 3; const m2 = b - (b - a) / 3;
      if (over(m1) <= over(m2)) b = m2; else a = m1;
    }
    let fits = (a + b) / 2;
    if (over(fits) <= 0) {
      let top = hi;
      for (let i = 0; i < 48; i++) {
        const mid = (fits + top) / 2;
        if (over(mid) <= 0) fits = mid; else top = mid;
      }
    }
    scale = fits;
  }
  const e = extent(scale);
  return {
    cameraScale: scale,
    cameraX: (e.x0 + e.x1) / 2,
    cameraY: (e.y0 + e.y1) / 2,
    paddingX: options.marginX,
    paddingY: options.marginY,
  };
}
