/**
 * viz-canvas-size.ts — size preset helpers for viz-with-canvas modals.
 *
 * Pure math, no Obsidian / DOM imports. Lives in its own module so unit
 * tests can import it without pulling the Modal base in (which would
 * resolve `obsidian` and fail in the bundle-free Node test runner).
 *
 * Consumed by:
 *   - `MolBioModal#setVizCanvasSize` — re-exports the types and calls the
 *     `compute` helper before stamping the result onto `modalEl.style`.
 *
 * The defaults (1100 × 720, 0.7 vw, 0.8 vh) suit the viz modals
 * (Sankey / PPI / construct-DAG). Override knobs let subclasses
 * narrow the cap (codon-cluster → 800 × 600) or extend it (primer-design
 * → 1100 × 800 for the multi-section form).
 */

/** Options for {@link computeVizCanvasSize}. All fields optional. */
export interface VizCanvasSizeOpts {
  /** Hard cap on width in CSS pixels. Default 1100. */
  maxW?: number;
  /** Hard cap on height in CSS pixels. Default 720. */
  maxH?: number;
  /** Fraction of viewport width to occupy when below the cap. Default 0.7. */
  vwFrac?: number;
  /** Fraction of viewport height to occupy when below the cap. Default 0.8. */
  vhFrac?: number;
}

/** Result shape from {@link computeVizCanvasSize}. All values are CSS pixels. */
export interface VizCanvasSizeResult {
  width: number;
  height: number;
  maxWidth: number;
  maxHeight: number;
}

/**
 * Compute viz-with-canvas modal dimensions for a given viewport.
 *
 * Pure function. Never throws. Returns non-negative dimensions even for
 * a zero-sized viewport (used by headless smoke harnesses).
 */
export function computeVizCanvasSize(
  opts: VizCanvasSizeOpts = {},
  viewport: { innerWidth: number; innerHeight: number },
): VizCanvasSizeResult {
  const maxW = opts.maxW ?? 1100;
  const maxH = opts.maxH ?? 720;
  const vwFrac = opts.vwFrac ?? 0.7;
  const vhFrac = opts.vhFrac ?? 0.8;
  const width = Math.max(0, Math.min(viewport.innerWidth * vwFrac, maxW));
  const height = Math.max(0, Math.min(viewport.innerHeight * vhFrac, maxH));
  return { width, height, maxWidth: maxW, maxHeight: maxH };
}
