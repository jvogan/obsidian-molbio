/**
 * heatmap-render.ts — Feature density computation and rendering for the
 * plasmid heatmap overlay ring.
 *
 * Policy: under `body.molbio-theme-mono` the heatmap ramp must be a
 * sequential single-hue (monotone) grayscale instead of a rainbow/viridis
 * sweep, per the monotone colour policy. The `densityColor` function below
 * ships the `mono` branch, and `selectColorScaleForTheme()` picks it
 * automatically when the body class is present.
 *
 * Exports:
 *   - `computeHeatmapBins` — pure computation, no DOM access.
 *   - `computeRingStroke` — pure stroke-width auto-bump helper.
 *   - `densityColor`     — colormap (viridis / mono / cool / warm).
 *   - `renderHeatmapRing` — draws the density ring (+ tooltips + legend) into an SVG.
 *
 * The module:
 *   - Defaults to a perceptually-monotonic sequential viridis colormap
 *     (not a rainbow "warm" default, which breaks perceptual best practice).
 *   - Has a `mono` colormap branch (sequential grayscale) for use under
 *     `body.molbio-theme-mono` per the monotone colour policy.
 *   - Auto-bumps ring stroke when the rendered plasmid is small so the
 *     workbench-size (~300×300) heatmap isn't a faint hairline.
 *   - Emits a `<title>` element per arc carrying "<bp range> · N features"
 *     plus a small scale legend group.
 */

import type { Plasmid, MapGeometry } from "./types";

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Compute feature density bins for a plasmid heatmap.
 *
 * Divides the plasmid into `binCount` equal-angular (equal-length) bins and
 * counts how many features have their midpoint in each bin.
 *
 * Midpoint calculation for a feature on a circular plasmid:
 *   - Non-wrapping (start <= end):  mid = (start + end) / 2
 *   - Origin-wrapping (end < start, circular topology):
 *       raw mid = start + ((plasmid.length - start + end + 1) / 2)
 *       actual mid = raw mid mod plasmid.length  (brings it back into range)
 *
 * The midpoint is then mapped to a bin:
 *   bin = floor((mid - 1) / plasmid.length * binCount) mod binCount
 * (The `- 1` converts from 1-based to 0-based before scaling.)
 *
 * @param plasmid   The plasmid to analyze.
 * @param binCount  Number of equal-size bins (must be >= 1).
 * @returns         Array of length `binCount`, each element a non-negative
 *                  integer representing the feature count for that bin.
 */
export function computeHeatmapBins(plasmid: Plasmid, binCount: number): number[] {
  if (binCount < 1) {
    throw new RangeError(`binCount must be >= 1, got ${binCount}`);
  }
  if (plasmid.length <= 0) {
    throw new RangeError(`plasmid.length must be > 0, got ${plasmid.length}`);
  }

  // Initialize all bins to zero.
  const bins = new Array<number>(binCount).fill(0);

  for (const feature of plasmid.features) {
    let mid: number;

    if (
      feature.end < feature.start &&
      plasmid.topology === "circular"
    ) {
      // Origin-wrapping feature: calculate midpoint accounting for the wrap.
      const featureLength = plasmid.length - feature.start + feature.end + 1;
      const rawMid = feature.start + featureLength / 2;
      // Wrap the midpoint back into [1, plasmid.length].
      mid = ((rawMid - 1) % plasmid.length) + 1;
    } else {
      mid = (feature.start + feature.end) / 2;
    }

    // Map 1-based midpoint to a bin index.
    // (mid - 1) gives a 0-based position in [0, plasmid.length).
    const binIndex = Math.floor(((mid - 1) / plasmid.length) * binCount) % binCount;
    bins[binIndex]++;
  }

  return bins;
}

// ── Stroke / sizing ──────────────────────────────────────────────────────────

/**
 * Compute the heatmap ring stroke (in viewBox units) from the rendered
 * SVG diameter. Auto-bumps the stroke on small viewports so the heatmap
 * still reads as a ring — not a hairline — at workbench (~300×300) and
 * narrow side-panel widths.
 *
 * The default 8-unit stroke renders at ~3.75 px on
 * a 300-px-wide SVG with a 640-unit viewBox. We bump to 12–14 units on small
 * renders, which keeps the ring visually present without overpowering the
 * feature ring underneath.
 *
 * The target is: stroke ≥ 6 px on screen when the ring
 * diameter is < 400 px. On a 640-unit viewBox at 300 px CSS width:
 *   12 units · (300 / 640) ≈ 5.6 px      (just short of the target; bump to 14)
 *   14 units · (300 / 640) ≈ 6.6 px ≥ 6  ✓
 *
 * @param diameter   The rendered/displayed diameter (px) of the SVG host. If
 *                   unknown, callers may pass the viewBox geo.width.
 * @param baseStroke The default stroke at full size. Defaults to 8.
 * @returns          A stroke width in viewBox units (≥ baseStroke).
 */
export function computeRingStroke(diameter: number, baseStroke = 8): number {
  if (!Number.isFinite(diameter) || diameter <= 0) return baseStroke;
  if (diameter >= 400) return baseStroke;
  // Below 400 px the on-screen stroke would otherwise drop below the
  // 6 px floor. Scale up using the canonical 640-unit viewBox so we always
  // emit at least 6 on-screen pixels of stroke (with a 12-unit hard floor
  // to keep the ring legible even when geometry uses a smaller viewBox).
  const VIEWBOX = 640;
  const MIN_ON_SCREEN_PX = 6;
  const required = Math.ceil((MIN_ON_SCREEN_PX * VIEWBOX) / diameter);
  return Math.max(12, baseStroke, required);
}

// ── Colormap ─────────────────────────────────────────────────────────────────

/** Supported colormap names. */
export type ColorScale = "viridis" | "mono" | "cool" | "warm";

/**
 * Discrete viridis stops (sampled from matplotlib's `viridis`). Linear-RGB
 * interpolation between adjacent stops gives a perceptually-monotonic ramp
 * suitable for sequential-magnitude data like feature density.
 *
 *   d ≈ 0.00  → #440154  (dark purple)
 *   d ≈ 0.25  → #3b528b  (blue)
 *   d ≈ 0.50  → #21918c  (teal)
 *   d ≈ 0.75  → #5ec962  (green)
 *   d ≈ 1.00  → #fde725  (yellow)
 */
const VIRIDIS_STOPS: ReadonlyArray<readonly [number, readonly [number, number, number]]> = [
  [0.00, [68, 1, 84]],
  [0.25, [59, 82, 139]],
  [0.50, [33, 145, 140]],
  [0.75, [94, 201, 98]],
  [1.00, [253, 231, 37]],
];

function interpStops(
  d: number,
  stops: ReadonlyArray<readonly [number, readonly [number, number, number]]>,
): [number, number, number] {
  const x = Math.max(0, Math.min(1, d));
  for (let i = 0; i < stops.length - 1; i++) {
    const [t0, c0] = stops[i];
    const [t1, c1] = stops[i + 1];
    if (x >= t0 && x <= t1) {
      const f = (x - t0) / (t1 - t0 || 1);
      return [
        Math.round(c0[0] + (c1[0] - c0[0]) * f),
        Math.round(c0[1] + (c1[1] - c0[1]) * f),
        Math.round(c0[2] + (c1[2] - c0[2]) * f),
      ];
    }
  }
  // Should not reach here; fall back to last stop.
  const last = stops[stops.length - 1][1];
  return [last[0], last[1], last[2]];
}

function rgbToHex(r: number, g: number, b: number): string {
  const h = (n: number) => n.toString(16).padStart(2, "0");
  return `#${h(r)}${h(g)}${h(b)}`;
}

/**
 * Map a normalized density value (0–1) to a CSS color string.
 *
 * viridis (default): perceptually-monotonic blue → teal → green → yellow.
 * mono:              sequential single-hue grayscale (light → dark).
 * cool:              light-cyan → blue → indigo (legacy).
 * warm:              yellow → orange → red (legacy; not perceptually uniform).
 *
 * Defaults to `viridis` to honor color-perceptual best practice.
 * `mono` is the variant selected when `body.molbio-theme-mono` is active.
 *
 * In monotone scope, gradient-encoded data should use a sequential
 * single-hue ramp (e.g. light-gray → near-black, or low-chroma blue tint)
 * instead of rainbow hue sweeps. This monotone branch (`mono`) ships that ramp.
 */
export function densityColor(density: number, scale: ColorScale = "viridis"): string {
  const d = Math.max(0, Math.min(1, density));
  switch (scale) {
    case "mono": {
      // Sequential single-hue grayscale, lightness 88% → 22%.
      const l = Math.round(88 - d * 66);
      return `hsl(0, 0%, ${l}%)`;
    }
    case "cool":
      // Legacy: hue 180→240, lightness 75→45.
      return `hsl(${180 + d * 60}, 70%, ${75 - d * 30}%)`;
    case "warm":
      // Legacy: hue 50→0 (yellow → orange → red), lightness 75→45.
      return `hsl(${50 - d * 50}, 85%, ${75 - d * 30}%)`;
    case "viridis":
    default: {
      const [r, g, b] = interpStops(d, VIRIDIS_STOPS);
      return rgbToHex(r, g, b);
    }
  }
}

/**
 * Select the appropriate colormap for the current document theme. Returns
 * `"mono"` when the body has the `molbio-theme-mono` class (per the
 * monotone policy); otherwise returns the caller's preferred scale,
 * defaulting to viridis.
 *
 * The detection is opt-in via the optional `bodyClassList` argument so the
 * pure helper can be unit-tested without a DOM. Production callers can just
 * call `selectColorScaleForTheme()` and let it read `document.body`.
 */
export function selectColorScaleForTheme(
  preferred: ColorScale = "viridis",
  bodyClassList?: { contains(token: string): boolean } | null,
): ColorScale {
  const list =
    bodyClassList ??
    (typeof document !== "undefined" && document.body ? document.body.classList : null);
  if (list?.contains("molbio-theme-mono")) return "mono";
  return preferred;
}

// ── Rendering ─────────────────────────────────────────────────────────────────

const SVG_NS = "http://www.w3.org/2000/svg";

/** Options for `renderHeatmapRing`. All fields are optional. */
export interface HeatmapRingOptions {
  /** Number of angular bins. Default: 60. */
  binCount?: number;
  /** Inner radius of the heatmap ring, in SVG user units. Default: geo.ringOuter + 8. */
  innerRadius?: number;
  /** Radial width of the heatmap ring, in SVG user units. Default: auto-bumped via computeRingStroke. */
  ringWidth?: number;
  /** Color scale to use. Default: auto (mono when body.molbio-theme-mono, else viridis). */
  colorScale?: ColorScale;
  /**
   * Rendered diameter (px) of the SVG host, used to auto-bump the ring
   * stroke on small viewports. When omitted, falls back to
   * `parent.clientWidth || geo.width`.
   */
  renderedDiameterPx?: number;
  /**
   * When false, the small scale legend (vertical color bar with min/max
   * labels) is suppressed. Default: true.
   */
  showLegend?: boolean;
}

/**
 * Build an SVG arc-segment path string for a single heatmap bin.
 *
 * Angles are in radians, measured clockwise from the top (12 o'clock).
 * SVG arcs use the standard canvas convention where angle 0 = 3 o'clock
 * (positive X-axis), so we rotate by -π/2 when converting.
 */
function arcSegmentPath(
  cx: number,
  cy: number,
  innerR: number,
  outerR: number,
  startAngle: number, // 0 = top (12 o'clock), clockwise
  endAngle: number,
): string {
  // Rotate from "top = 0" to SVG's "right = 0".
  const a0 = startAngle - Math.PI / 2;
  const a1 = endAngle - Math.PI / 2;
  const largeArc = endAngle - startAngle > Math.PI ? 1 : 0;

  const ox1 = cx + outerR * Math.cos(a0);
  const oy1 = cy + outerR * Math.sin(a0);
  const ox2 = cx + outerR * Math.cos(a1);
  const oy2 = cy + outerR * Math.sin(a1);
  const ix1 = cx + innerR * Math.cos(a1);
  const iy1 = cy + innerR * Math.sin(a1);
  const ix2 = cx + innerR * Math.cos(a0);
  const iy2 = cy + innerR * Math.sin(a0);

  return [
    `M ${ox1} ${oy1}`,
    `A ${outerR} ${outerR} 0 ${largeArc} 1 ${ox2} ${oy2}`,
    `L ${ix1} ${iy1}`,
    `A ${innerR} ${innerR} 0 ${largeArc} 0 ${ix2} ${iy2}`,
    "Z",
  ].join(" ");
}

/**
 * Compute the inclusive 1-based [startBp, endBp] for a given bin.
 *
 * @param binIndex  0-based bin index (0 ≤ binIndex < binCount).
 * @param binCount  Total number of bins.
 * @param length    Plasmid length in bp.
 */
export function binBpRange(binIndex: number, binCount: number, length: number): [number, number] {
  const startBp = Math.floor((binIndex / binCount) * length) + 1;
  const endBp = Math.max(startBp, Math.floor(((binIndex + 1) / binCount) * length));
  return [startBp, endBp];
}

function pluralize(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/**
 * Render a small vertical scale legend (color bar + min/max labels) inside
 * the supplied SVG group. The legend sits in the top-right of the viewBox by
 * default so it doesn't collide with the feature ring or the zoom indicator
 * overlay (which lives outside the SVG).
 */
function renderHeatmapLegend(
  parent: SVGElement,
  geo: MapGeometry,
  scale: ColorScale,
  maxBin: number,
): void {
  const ownerDocument = parent.ownerDocument;
  const g = ownerDocument.createElementNS(SVG_NS, "g") as SVGGElement;
  g.classList.add("molbio-heatmap-legend");
  g.setAttribute("aria-hidden", "false");
  g.setAttribute("role", "img");

  // Position the legend just outside the upper-right of the geometry box.
  // Use geometry coords (cx, cy, ringOuter) to keep it stable across plasmid
  // sizes — sits roughly outside the 1–3 o'clock arc of the heatmap ring.
  const barW = 8;
  const barH = 80;
  const barX = geo.cx + geo.ringOuter + 36;
  const barY = geo.cy - geo.ringOuter - 4;

  // Use a unique gradient id per render so multiple plasmids on a page don't
  // collide. SVG <defs> ids are document-scoped.
  const gradId = `molbio-heatmap-legend-grad-${Math.random().toString(36).slice(2, 10)}`;
  const defs = ownerDocument.createElementNS(SVG_NS, "defs") as SVGDefsElement;
  // Reuse this legend's unique defs owner for its accessible name. SVG
  // aria-label would enter Obsidian's HTML-only hover tooltip handler.
  const description = ownerDocument.createElementNS(SVG_NS, "desc");
  description.id = `${gradId}-label`;
  description.textContent = `Feature density legend, 1 to ${maxBin} per bin`;
  defs.appendChild(description);
  g.setAttribute("aria-labelledby", description.id);
  const grad = ownerDocument.createElementNS(SVG_NS, "linearGradient") as SVGLinearGradientElement;
  grad.setAttribute("id", gradId);
  grad.setAttribute("x1", "0");
  grad.setAttribute("y1", "1");
  grad.setAttribute("x2", "0");
  grad.setAttribute("y2", "0"); // y-flip: density 1 at top
  // 5 stops give a smooth ramp that respects viridis' inflection points.
  for (const t of [0, 0.25, 0.5, 0.75, 1]) {
    const stop = ownerDocument.createElementNS(SVG_NS, "stop");
    stop.setAttribute("offset", `${t * 100}%`);
    stop.setAttribute("stop-color", densityColor(t, scale));
    grad.appendChild(stop);
  }
  defs.appendChild(grad);
  g.appendChild(defs);

  const bar = ownerDocument.createElementNS(SVG_NS, "rect") as SVGRectElement;
  bar.classList.add("molbio-heatmap-legend-bar");
  bar.setAttribute("x", String(barX));
  bar.setAttribute("y", String(barY));
  bar.setAttribute("width", String(barW));
  bar.setAttribute("height", String(barH));
  bar.setAttribute("fill", `url(#${gradId})`);
  bar.setAttribute("rx", "2");
  bar.setAttribute("ry", "2");
  g.appendChild(bar);

  // Min label (bottom) — represents the lightest density (1 feature).
  const minLbl = ownerDocument.createElementNS(SVG_NS, "text") as SVGTextElement;
  minLbl.classList.add("molbio-heatmap-legend-label");
  minLbl.setAttribute("x", String(barX + barW + 4));
  minLbl.setAttribute("y", String(barY + barH));
  minLbl.setAttribute("dy", "0.32em");
  minLbl.setAttribute("text-anchor", "start");
  minLbl.textContent = "1";
  g.appendChild(minLbl);

  // Max label (top) — represents the densest bin.
  const maxLbl = ownerDocument.createElementNS(SVG_NS, "text") as SVGTextElement;
  maxLbl.classList.add("molbio-heatmap-legend-label");
  maxLbl.setAttribute("x", String(barX + barW + 4));
  maxLbl.setAttribute("y", String(barY));
  maxLbl.setAttribute("dy", "0.32em");
  maxLbl.setAttribute("text-anchor", "start");
  maxLbl.textContent = String(maxBin);
  g.appendChild(maxLbl);

  // Title above the bar — "density" axis label.
  const title = ownerDocument.createElementNS(SVG_NS, "text") as SVGTextElement;
  title.classList.add("molbio-heatmap-legend-title");
  title.setAttribute("x", String(barX + barW / 2));
  title.setAttribute("y", String(barY - 6));
  title.setAttribute("text-anchor", "middle");
  title.textContent = "features";
  g.appendChild(title);

  parent.appendChild(g);
}

/**
 * Draw a feature-density heatmap ring just outside the feature ring.
 *
 * Appends one `<path>` per non-zero bin (with a `<title>` tooltip) plus a
 * wrapping `<g>` and (optionally) a small scale legend to `parent`.
 *
 * @param parent    The SVG group element to append into (typically the root `<svg>`).
 * @param plasmid   The plasmid whose features are being analysed.
 * @param geo       Geometry from the current layout (gives cx, cy, ringOuter).
 * @param options   Optional overrides — binCount, innerRadius, ringWidth, colorScale.
 */
export function renderHeatmapRing(
  parent: SVGElement,
  plasmid: Plasmid,
  geo: MapGeometry,
  options?: HeatmapRingOptions,
): void {
  const ownerDocument = parent.ownerDocument;
  const binCount = options?.binCount ?? 60;
  const innerR = options?.innerRadius ?? geo.ringOuter + 8;

  // Prefer the explicit rendered diameter; otherwise probe the
  // parent SVG; otherwise fall back to the viewBox geometry width.
  let diameter = options?.renderedDiameterPx ?? 0;
  if (!diameter && typeof (parent as SVGSVGElement).clientWidth === "number") {
    diameter = (parent as SVGSVGElement).clientWidth || 0;
  }
  if (!diameter) diameter = geo.width;
  const ringWidth = options?.ringWidth ?? computeRingStroke(diameter);

  const colorScale = options?.colorScale ?? selectColorScaleForTheme("viridis");
  const showLegend = options?.showLegend ?? true;
  const outerR = innerR + ringWidth;

  const bins = computeHeatmapBins(plasmid, binCount);
  const maxBin = Math.max(...bins);

  // Nothing to draw if there are no features at all.
  if (maxBin === 0) return;

  const group = ownerDocument.createElementNS(SVG_NS, "g") as SVGGElement;
  group.classList.add("molbio-heatmap-ring");
  group.setAttribute("data-color-scale", colorScale);
  // Opacity is also reinforced by CSS (.molbio-heatmap-ring path).

  for (let i = 0; i < binCount; i++) {
    if (bins[i] === 0) continue; // skip empty bins

    const density = bins[i] / maxBin;
    const startAngle = (i / binCount) * 2 * Math.PI;
    const endAngle = ((i + 1) / binCount) * 2 * Math.PI;

    const path = ownerDocument.createElementNS(SVG_NS, "path") as SVGPathElement;
    path.classList.add("molbio-heatmap-segment");
    path.setAttribute(
      "d",
      arcSegmentPath(geo.cx, geo.cy, innerR, outerR, startAngle, endAngle),
    );
    path.setAttribute("fill", densityColor(density, colorScale));
    path.setAttribute("stroke", "none");

    // Native SVG <title> tooltip — appears on hover with
    // position range + feature count. No external listener needed.
    const [startBp, endBp] = binBpRange(i, binCount, plasmid.length);
    const titleEl = ownerDocument.createElementNS(SVG_NS, "title") as SVGTitleElement;
    titleEl.textContent = `${startBp.toLocaleString()}–${endBp.toLocaleString()} bp · ${pluralize(
      bins[i],
      "feature",
    )}`;
    path.appendChild(titleEl);

    group.appendChild(path);
  }

  parent.appendChild(group);

  // Scale legend (vertical color bar with min/max labels).
  if (showLegend) {
    renderHeatmapLegend(parent, geo, colorScale, maxBin);
  }
}
