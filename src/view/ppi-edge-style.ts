/**
 * ppi-edge-style.ts.
 *
 * Pure helpers that turn a STRING-DB combined-score into the edge's stroke
 * color + line width used by the PPI force-graph canvas.
 *
 * Why this lives in its own module:
 *  1. The legend in `ppi-modal.ts` advertises a WEAK ↔ STRONG gradient, but
 *     mapping color/width directly off `combinedScore ∈ [0,1]` would not
 *     deliver it. With the default slider at 700, every returned
 *     edge sits in `[0.7, 1.0]` (after `score² ` ease, `[0.49, 1.0]`), so the
 *     rendered edges would all look like roughly the same beige shade, and
 *     the legend's promise of variation would not hold.
 *  2. Pulling the math into a dependency-free module lets the Node test
 *     runner (which can't resolve `obsidian`) import it directly and assert
 *     that `edgeStyle(...)` actually returns different colors / widths for
 *     different scores.
 *
 * So each edge is rescaled into the active network's *dynamic* score
 * range before driving the gradient. If all edges have nearly the same
 * score (single-value network or very tight band), we fall back to the
 * mid-gradient so we don't pretend variation that isn't there.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Gradient stops (kept in JS so the canvas-rendered color matches across
// Obsidian themes — CSS variables only reach the DOM legend swatch).
// ─────────────────────────────────────────────────────────────────────────────

export interface EdgeGradientStops {
  weak: { r: number; g: number; b: number };
  strong: { r: number; g: number; b: number };
}

export const EDGE_GRADIENT_DEFAULT_LIGHT: EdgeGradientStops = {
  weak: { r: 158, g: 158, b: 158 }, // #9e9e9e
  strong: { r: 232, g: 124, b: 56 }, // #e87c38 — warm orange for chromatic themes
};

export const EDGE_GRADIENT_DEFAULT_DARK: EdgeGradientStops = {
  weak: { r: 110, g: 110, b: 110 },
  strong: { r: 232, g: 124, b: 56 },
};

// In mono mode, edges fall back to a grayscale ramp so the
// canvas reads as monochrome alongside the rest of the modal chrome.
export const EDGE_GRADIENT_MONO_LIGHT: EdgeGradientStops = {
  weak: { r: 200, g: 200, b: 200 },
  strong: { r: 60, g: 60, b: 60 },
};

export const EDGE_GRADIENT_MONO_DARK: EdgeGradientStops = {
  weak: { r: 70, g: 70, b: 70 },
  strong: { r: 220, g: 220, b: 220 },
};

export interface ScoreRange {
  /** Smallest combinedScore in the rendered network. */
  min: number;
  /** Largest combinedScore in the rendered network. */
  max: number;
}

export interface EdgeStyle {
  /** CSS color string for the stroke. */
  color: string;
  /** Logical line width in px (before camera scaling). */
  width: number;
  /** Normalised position 0..1 inside the network's dynamic score range. */
  t: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Walk the supplied scores and return the [min, max] dynamic range. Used to
 * remap edge colors onto the full gradient so the legend's WEAK ↔ STRONG
 * promise reads true even when every returned edge clears a high required-score
 * threshold (e.g. STRING's default 0.7 cutoff).
 *
 * Empty / all-NaN inputs collapse to [0, 1] so callers always get a usable
 * range without having to special-case the empty path.
 */
export function computeScoreRange(scores: ReadonlyArray<number>): ScoreRange {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const s of scores) {
    if (!Number.isFinite(s)) continue;
    if (s < min) min = s;
    if (s > max) max = s;
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    return { min: 0, max: 1 };
  }
  return { min, max };
}

/**
 * Project a raw score into [0,1] relative to the network's range. When the
 * range is collapsed (all edges have the same score, or only one edge), we
 * return 0.5 — the mid of the gradient — so the single visible band reads as
 * "average" rather than misleadingly hitting either extreme.
 */
export function normalizeScoreInRange(score: number, range: ScoreRange): number {
  if (!Number.isFinite(score)) return 0;
  const span = range.max - range.min;
  if (!(span > 1e-6)) return 0.5;
  const t = (score - range.min) / span;
  if (!Number.isFinite(t)) return 0;
  if (t < 0) return 0;
  if (t > 1) return 1;
  return t;
}

/**
 * Lerp the gradient stops by `t`, then emit a CSS rgb() string. Applies a
 * quadratic ease so the bottom of the gradient stays visibly gray — that
 * matches the legend bar's `--text-faint` left edge.
 */
export function gradientColor(t: number, gradient: EdgeGradientStops): string {
  const safe = Number.isFinite(t) ? t : 0;
  const clamped = safe < 0 ? 0 : safe > 1 ? 1 : safe;
  const eased = clamped * clamped;
  const r = Math.round(gradient.weak.r + (gradient.strong.r - gradient.weak.r) * eased);
  const g = Math.round(gradient.weak.g + (gradient.strong.g - gradient.weak.g) * eased);
  const b = Math.round(gradient.weak.b + (gradient.strong.b - gradient.weak.b) * eased);
  return `rgb(${r}, ${g}, ${b})`;
}

/**
 * Pure per-edge style helper, exposed for tests + the canvas renderer.
 *
 * Width ramp is linear (1.0px → 3.5px across `t ∈ [0,1]`) so even when the
 * color ease compresses adjacent shades, the thickness still telegraphs
 * "stronger evidence." The product of color (gray→accent) AND width
 * (thin→thick) gives the user two reinforcing visual signals that match
 * the WEAK ↔ STRONG legend.
 */
export function computeEdgeStyle(
  combinedScore: number,
  range: ScoreRange,
  gradient: EdgeGradientStops,
): EdgeStyle {
  const t = normalizeScoreInRange(combinedScore, range);
  const color = gradientColor(t, gradient);
  const width = 1.0 + 2.5 * t;
  return { color, width, t };
}

/**
 * Pick the appropriate gradient stops for the active theme. Exposed so the
 * canvas renderer can resolve the gradient once per paint instead of
 * re-deriving it inside every edge loop iteration.
 */
export function pickEdgeGradient(opts: { isMono: boolean; isDark: boolean }): EdgeGradientStops {
  if (opts.isMono) {
    return opts.isDark ? EDGE_GRADIENT_MONO_DARK : EDGE_GRADIENT_MONO_LIGHT;
  }
  return opts.isDark ? EDGE_GRADIENT_DEFAULT_DARK : EDGE_GRADIENT_DEFAULT_LIGHT;
}
