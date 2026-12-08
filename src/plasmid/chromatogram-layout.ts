/**
 * chromatogram-layout.ts — Layout math for the Sanger trace viewer.
 *
 * Converts parsed Ab1 data + viewport options into pixel coordinates and
 * tick marks ready for rendering. Pure module — no DOM, no Obsidian imports.
 */

import type { Ab1ParseResult } from "./ab1";

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export interface ChromatogramLayoutOptions {
  canvasWidth: number;
  traceHeight: number;
  /** How many trace samples map to one pixel. Lower = more zoomed in. */
  samplesPerPixel: number;
  /** Index of the first visible trace sample. */
  viewStart: number;
  /** Total number of trace samples visible in the viewport. */
  viewSamples: number;
  /** A tick (and its position) at every Nth base call, counted from 1. Default 10; a whole number of 1 or more. */
  tickEvery?: number;
  /** Peak-height multiplier, 0.5 to 8 (default 1). Peaks are clipped at the plot's top. */
  yGain?: number;
}

export interface ChromatogramLayout {
  traces: {
    base: string;
    /** Canvas pixel coordinates for the polyline (already clipped to viewport). */
    points: { x: number; y: number }[];
    /** Maximum raw intensity value in this channel (for normalisation). */
    maxValue: number;
  }[];
  basePairs: {
    index: number;          // 0-based index into baseCalls
    base: string;
    x: number;              // canvas pixel x for this base call
    quality: number;        // phred score
  }[];
  ticks: {
    x: number;             // canvas pixel x
    label: string;         // base index label e.g. "10", "20"
  }[];
}

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────

/** Clamp a peak-height multiplier to 0.5..8; anything non-finite is 1. */
export function clampYGain(yGain: number | undefined): number {
  return typeof yGain === "number" && Number.isFinite(yGain) ? Math.min(8, Math.max(0.5, yGain)) : 1;
}

/** Normalised peak height in px; the 1x path keeps the original arithmetic. */
function peakHeight(raw: number, maxVal: number, traceHeight: number, yGain: number): number {
  const height = (raw / maxVal) * traceHeight * 0.9;
  return yGain === 1 ? height : Math.min(traceHeight, height * yGain);
}

/** Convert a trace sample index to canvas pixel x. */
function sampleToX(sampleIndex: number, viewStart: number, samplesPerPixel: number): number {
  // Guard against a degenerate samplesPerPixel (caller bug). Returning 0
  // collapses all samples to the left edge instead of producing Infinity,
  // which would push downstream `Math.max/Math.min` into NaN territory.
  if (!Number.isFinite(samplesPerPixel) || samplesPerPixel <= 0) return 0;
  return (sampleIndex - viewStart) / samplesPerPixel;
}

/**
 * The base-letter and tick loops only visit base calls whose peak sample lies
 * inside [viewStart, viewEnd). Peak positions are monotonic non-decreasing in
 * well-formed traces, so the candidate slice can be located with two binary
 * searches instead of scanning every base call on every scroll frame.
 *
 * Monotonicity is not guaranteed by the parser for damaged files (a PLOC
 * shorter than PBAS pads the missing peaks with 0), so it is verified once per
 * baseCalls array and memoized — arrays are built once and never mutated
 * afterwards. Non-monotonic data simply falls back to the original full scan,
 * keeping the output byte-identical in every case.
 */
const monotonicBaseCallsCache = new WeakMap<Ab1ParseResult["baseCalls"], boolean>();

function baseCallsAreMonotonic(baseCalls: Ab1ParseResult["baseCalls"]): boolean {
  const cached = monotonicBaseCallsCache.get(baseCalls);
  if (cached !== undefined) return cached;
  let monotonic = true;
  for (let i = 1; i < baseCalls.length; i++) {
    if (baseCalls[i].peakPosition < baseCalls[i - 1].peakPosition) {
      monotonic = false;
      break;
    }
  }
  monotonicBaseCallsCache.set(baseCalls, monotonic);
  return monotonic;
}

/** First index whose peakPosition is >= target (standard lower bound). */
function lowerBoundByPeak(
  baseCalls: Ab1ParseResult["baseCalls"],
  target: number,
): number {
  let lo = 0;
  let hi = baseCalls.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (baseCalls[mid].peakPosition < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Inclusive-exclusive base-call index range that can possibly satisfy the
 * viewport filter `peakSample >= viewStart && peakSample < viewEnd`.
 * Returns the full range when a binary-search shortcut is not provably safe
 * (non-finite viewport bounds or non-monotonic peak positions).
 */
function baseCallScanRange(
  baseCalls: Ab1ParseResult["baseCalls"],
  viewStart: number,
  viewEnd: number,
): { start: number; end: number } {
  if (!Number.isFinite(viewStart) || !Number.isFinite(viewEnd)) {
    return { start: 0, end: baseCalls.length };
  }
  if (!baseCallsAreMonotonic(baseCalls)) {
    return { start: 0, end: baseCalls.length };
  }
  const start = lowerBoundByPeak(baseCalls, viewStart);
  return { start, end: lowerBoundByPeak(baseCalls, viewEnd) };
}

// ────────────────────────────────────────────────────────────────────────────
// Public entry point
// ────────────────────────────────────────────────────────────────────────────

/**
 * Compute the chromatogram layout for a given viewport.
 *
 * Y normalisation:
 *   - Each channel is normalised independently to its own maximum within the
 *     visible window (or global max if the window max is 0).
 *   - Top 10% of the canvas height is kept as margin (values map to 90% of height).
 */
export function computeChromatogramLayout(
  parsed: Ab1ParseResult,
  opts: ChromatogramLayoutOptions,
): ChromatogramLayout {
  const { canvasWidth, traceHeight, samplesPerPixel, viewStart, viewSamples } = opts;
  const tickEvery = opts.tickEvery !== undefined && Number.isInteger(opts.tickEvery) && opts.tickEvery >= 1 ? opts.tickEvery : 10;
  const yGain = clampYGain(opts.yGain);

  const viewEnd = viewStart + viewSamples;

  const layout: ChromatogramLayout = {
    traces: [],
    basePairs: [],
    ticks: [],
  };

  // ── Trace polylines ──────────────────────────────────────────────────────
  for (const [base, channel] of parsed.channels) {
    const { values } = channel;
    if (values.length === 0) continue;

    // Find max in visible window (fall back to global max)
    let maxVal = 0;
    const sStart = Math.max(0, Math.floor(viewStart));
    const sEnd   = Math.min(values.length, Math.ceil(viewEnd));
    for (let s = sStart; s < sEnd; s++) {
      if (values[s] > maxVal) maxVal = values[s];
    }
    if (maxVal === 0) {
      // Fall back to global max
      for (const v of values) {
        if (v > maxVal) maxVal = v;
      }
    }
    if (maxVal === 0) maxVal = 1; // prevent division by zero

    // Build points — only emit samples within the visible viewport
    const points: { x: number; y: number }[] = [];
    for (let s = sStart; s < sEnd; s++) {
      const x = sampleToX(s, viewStart, samplesPerPixel);
      if (x < -1 || x > canvasWidth + 1) continue; // skip off-screen with 1px buffer
      const raw = Math.max(0, values[s]);
      // 10% top margin: value maps to [traceHeight * 0.9 .. 0]
      const normY = peakHeight(raw, maxVal, traceHeight, yGain);
      const y = traceHeight - normY; // flip: high value = low y
      points.push({ x, y });
    }

    layout.traces.push({ base, points, maxValue: maxVal });
  }

  // ── Base call letters + tick marks ───────────────────────────────────────
  // Both loops keep only base calls whose peak sample lies in the viewport,
  // so they walk the pre-computed candidate slice. Entries inside the slice
  // still run the original per-entry checks, so kept/culled decisions (and
  // therefore the layout) are identical to a full scan in every case.
  const scan = baseCallScanRange(parsed.baseCalls, viewStart, viewEnd);

  for (let i = scan.start; i < scan.end; i++) {
    const bc = parsed.baseCalls[i];
    const peakSample = bc.peakPosition;

    // Only show base calls whose peak falls within the viewport
    if (peakSample < viewStart || peakSample >= viewEnd) continue;

    const x = sampleToX(peakSample, viewStart, samplesPerPixel);
    if (x < 0 || x > canvasWidth) continue;

    layout.basePairs.push({
      index: i,
      base: bc.base,
      x,
      quality: bc.quality,
    });
  }

  // ── Tick marks — every 10th base call, or every `tickEvery`th ───────────
  for (let i = scan.start; i < scan.end; i++) {
    if ((i + 1) % tickEvery !== 0) continue; // 1-based, so position 10, 20, 30, ...

    const bc = parsed.baseCalls[i];
    const peakSample = bc.peakPosition;

    if (peakSample < viewStart || peakSample >= viewEnd) continue;

    const x = sampleToX(peakSample, viewStart, samplesPerPixel);
    if (x < 0 || x > canvasWidth) continue;

    layout.ticks.push({ x, label: String(i + 1) });
  }

  return layout;
}

// ────────────────────────────────────────────────────────────────────────────
// Aligned-read layout (maps trace samples to template column pixels)
// ────────────────────────────────────────────────────────────────────────────

/** One anchor point: a raw trace sample index mapped to a canvas pixel X. */
export interface TraceAnchor {
  /** Raw trace sample index (from baseCalls[i].peakPosition). */
  sample: number;
  /** Canvas pixel X (center of the alignment column). */
  colPixelCenter: number;
  /** Index into Ab1ParseResult.baseCalls for this anchor. */
  rawBaseIdx: number;
}

/**
 * Compute a chromatogram layout where trace samples are mapped to alignment
 * column pixel positions using piecewise-linear interpolation through anchor
 * points derived from basecall peak positions.
 *
 * Use this in place of `computeChromatogramLayout` when rendering an aligned
 * read in the MSA view — it correctly locks each peak to its alignment column.
 *
 * @param parsed       Parsed .ab1 data.
 * @param anchors      Anchor points built by `buildTraceAnchors`. Must have ≥1 entry.
 * @param canvasWidth  Width in px (= alignedColCount × BASE_CELL_PX).
 * @param traceHeight  Height in px of the canvas.
 * @param circularReferenceLength  Reference length when the read wraps a circular origin.
 * @param gain         Peak-height multiplier (0.5 to 8), or `{ yGain }`; default 1.
 */
export function computeAlignedChromatogramLayout(
  parsed:      Ab1ParseResult,
  anchors:     TraceAnchor[],
  canvasWidth: number,
  traceHeight: number,
  circularReferenceLength?: number,
  gain?: number | { yGain?: number },
): ChromatogramLayout {
  const yGain = clampYGain(gain && typeof gain === "object" ? gain.yGain : (gain as number | undefined));
  // Circular reference projection has a discontinuity in X at the origin.
  // Interpolate each side separately; joining them would paint peaks across
  // every unreviewed reference base between the two halves of the read.
  if (circularReferenceLength && anchors.some((anchor, i) => i > 0 && anchor.colPixelCenter < anchors[i - 1].colPixelCenter)) {
    const groups: TraceAnchor[][] = [[]];
    for (const anchor of anchors) {
      const group = groups[groups.length - 1];
      if (group.length && anchor.colPixelCenter < group[group.length - 1].colPixelCenter) groups.push([]);
      groups[groups.length - 1].push(anchor);
    }
    const segments = groups.map((group) => computeAlignedChromatogramLayout(parsed, group, canvasWidth, traceHeight, undefined, yGain));
    return {
      traces: segments.flatMap((segment) => segment.traces),
      basePairs: segments.flatMap((segment) => segment.basePairs),
      ticks: segments.flatMap((segment) => segment.ticks),
    };
  }
  const layout: ChromatogramLayout = { traces: [], basePairs: [], ticks: [] };

  if (anchors.length === 0 || canvasWidth <= 0) return layout;

  // Sort anchors by sample index for interpolation.
  // For reverse-strand reads, samples decrease as column index increases;
  // sorting by sample gives a monotone mapping regardless of strand.
  const sorted = [...anchors].sort((a, b) => a.sample - b.sample);

  /** Map a raw sample index to a canvas pixel X via piecewise linear interp. */
  function sampleToX(s: number): number {
    const n = sorted.length;
    if (n === 1) return sorted[0].colPixelCenter;

    if (s <= sorted[0].sample) {
      // Extrapolate before first anchor using first segment slope
      const a0 = sorted[0], a1 = sorted[1];
      const ds = a1.sample - a0.sample;
      if (ds === 0) return a0.colPixelCenter;
      return a0.colPixelCenter + (s - a0.sample) * (a1.colPixelCenter - a0.colPixelCenter) / ds;
    }

    if (s >= sorted[n - 1].sample) {
      // Extrapolate after last anchor using last segment slope
      const a0 = sorted[n - 2], a1 = sorted[n - 1];
      const ds = a1.sample - a0.sample;
      if (ds === 0) return a1.colPixelCenter;
      return a0.colPixelCenter + (s - a0.sample) * (a1.colPixelCenter - a0.colPixelCenter) / ds;
    }

    // Binary search for the bracket [sorted[lo], sorted[hi]]
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >>> 1;
      if (sorted[mid].sample <= s) lo = mid; else hi = mid;
    }
    const a0 = sorted[lo], a1 = sorted[hi];
    const ds = a1.sample - a0.sample;
    if (ds === 0) return a0.colPixelCenter;
    return a0.colPixelCenter + (s - a0.sample) * (a1.colPixelCenter - a0.colPixelCenter) / ds;
  }

  // Determine the sample range to render: anchor range ± one average base spacing
  const firstSample = sorted[0].sample;
  const lastSample  = sorted[sorted.length - 1].sample;
  const avgSpacing  = sorted.length > 1
    ? (lastSample - firstSample) / (sorted.length - 1)
    : 10;
  const padding  = Math.max(5, Math.round(avgSpacing));
  const renderS0 = Math.max(0, Math.floor(firstSample - padding));
  const renderS1 = Math.min(parsed.traceLength, Math.ceil(lastSample + padding) + 1);

  // ── Trace polylines ──────────────────────────────────────────────────────
  for (const [base, channel] of parsed.channels) {
    const { values } = channel;
    if (values.length === 0) continue;

    let maxVal = 0;
    for (let s = renderS0; s < renderS1 && s < values.length; s++) {
      if (values[s] > maxVal) maxVal = values[s];
    }
    if (maxVal === 0) {
      for (const v of values) if (v > maxVal) maxVal = v;
    }
    if (maxVal === 0) maxVal = 1;

    const points: { x: number; y: number }[] = [];
    for (let s = renderS0; s < renderS1 && s < values.length; s++) {
      const x = sampleToX(s);
      if (x < -1 || x > canvasWidth + 1) continue;
      const raw  = Math.max(0, values[s]);
      const normY = peakHeight(raw, maxVal, traceHeight, yGain);
      const y    = traceHeight - normY;
      points.push({ x, y });
    }

    layout.traces.push({ base, points, maxValue: maxVal });
  }

  // ── Base pairs (one per anchor, at its alignment column center) ──────────
  for (const anchor of anchors) {
    const bc = parsed.baseCalls[anchor.rawBaseIdx];
    if (!bc) continue;
    layout.basePairs.push({
      index:   anchor.rawBaseIdx,
      base:    bc.base,
      x:       anchor.colPixelCenter,
      quality: bc.quality,
    });
  }

  return layout;
}
