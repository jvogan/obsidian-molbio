import { complement, reverseComplement } from "./bio";

const TAU = Math.PI * 2;
const HALF_PI = Math.PI / 2;

export const LOCUS_LENS_MIN_SPAN_BP = 20;
export const LOCUS_LENS_MAX_SPAN_BP = 500;

export type LocusLensOrientation = "forward" | "reverse-complement";
export type LocusLensTopology = "circular";

export interface LocusLensRange {
  startBp: number;
  endBp: number;
}

export interface LocusLensSegment extends LocusLensRange {}

export interface LocusLensWindow extends LocusLensRange {
  centerBp: number;
  spanBp: number;
  segments: LocusLensSegment[];
}

export interface LocusLensBaseProjection {
  orientation: LocusLensOrientation;
  /**
   * The locus in canonical clockwise plasmid order, independent of display
   * orientation. This is useful for read-only handoffs without changing the
   * source coordinate system.
   */
  canonicalSequence: string;
  /** The 5' -> 3' sequence shown on the upper row. */
  topSequence: string;
  /** The complementary 3' -> 5' sequence shown on the lower row. */
  bottomSequence: string;
  /**
   * Canonical 1-based coordinate for each displayed column. Coordinates run
   * backwards when the reverse-complement projection is active.
   */
  positions: number[];
}

function positiveIntegerLength(sequenceLength: number): number {
  if (!Number.isFinite(sequenceLength) || sequenceLength < 1) {
    throw new RangeError("Locus Lens requires a positive sequence length.");
  }
  return Math.max(1, Math.floor(sequenceLength));
}

function finiteNumber(value: number, label: string): number {
  if (!Number.isFinite(value)) {
    throw new RangeError(`${label} must be a finite number.`);
  }
  return value;
}

function requireCircularTopology(topology: LocusLensTopology): void {
  if (topology !== "circular") {
    throw new RangeError("Locus Lens is available for circular molecules only.");
  }
}

/**
 * Normalize any finite coordinate into the canonical 1..sequenceLength range.
 * Fractional input is rounded to the nearest base before circular wrapping.
 */
export function normalizeLocusBp(bp: number, sequenceLength: number): number {
  const length = positiveIntegerLength(sequenceLength);
  const rounded = Math.round(finiteNumber(bp, "Base-pair coordinate"));
  return ((rounded - 1) % length + length) % length + 1;
}

/**
 * Clamp a requested window to the interaction budget (20..500 bp) and the
 * actual sequence length. Sequences shorter than 20 bp use their full length.
 */
export function clampLocusSpan(spanBp: number, sequenceLength: number): number {
  const length = positiveIntegerLength(sequenceLength);
  const upper = Math.min(LOCUS_LENS_MAX_SPAN_BP, length);
  const lower = Math.min(LOCUS_LENS_MIN_SPAN_BP, upper);
  const rounded = Math.round(finiteNumber(spanBp, "Locus span"));
  return Math.min(upper, Math.max(lower, rounded));
}

/**
 * Convert a canonical inclusive circular range to its ordered, non-wrapping
 * segments. A wrapped range preserves biological reading order: tail first,
 * then the head after bp 1.
 */
export function locusRangeSegments(
  range: LocusLensRange,
  sequenceLength: number,
  topology: LocusLensTopology = "circular",
): LocusLensSegment[] {
  requireCircularTopology(topology);
  const length = positiveIntegerLength(sequenceLength);
  const startBp = normalizeLocusBp(range.startBp, length);
  const endBp = normalizeLocusBp(range.endBp, length);
  if (startBp <= endBp) return [{ startBp, endBp }];
  return [
    { startBp, endBp: length },
    { startBp: 1, endBp },
  ];
}

/** Return the number of bases in an inclusive circular range. */
export function locusRangeLength(
  range: LocusLensRange,
  sequenceLength: number,
  topology: LocusLensTopology = "circular",
): number {
  return locusRangeSegments(range, sequenceLength, topology)
    .reduce((total, segment) => total + segment.endBp - segment.startBp + 1, 0);
}

/**
 * Resolve a center/span pair into an inclusive, canonical circular window.
 *
 * For even spans, the normalized center has one more displayed base after it
 * than before it. A full-length window is canonicalized to 1..length so it
 * remains distinguishable from a one-base start=end range.
 */
export function createLocusWindow(
  centerBp: number,
  spanBp: number,
  sequenceLength: number,
  topology: LocusLensTopology = "circular",
): LocusLensWindow {
  requireCircularTopology(topology);
  const length = positiveIntegerLength(sequenceLength);
  const center = normalizeLocusBp(centerBp, length);
  const span = clampLocusSpan(spanBp, length);

  if (span === length) {
    return {
      centerBp: center,
      spanBp: span,
      startBp: 1,
      endBp: length,
      segments: [{ startBp: 1, endBp: length }],
    };
  }

  const beforeCenter = Math.floor((span - 1) / 2);
  const startBp = normalizeLocusBp(center - beforeCenter, length);
  const endBp = normalizeLocusBp(startBp + span - 1, length);
  const range = { startBp, endBp };
  return {
    centerBp: center,
    spanBp: span,
    ...range,
    segments: locusRangeSegments(range, length, topology),
  };
}

/**
 * Map a base-pair coordinate to the circular-map angle convention.
 * bp 1 is -π/2 (12 o'clock) and increasing coordinates move clockwise.
 *
 * The coordinate is intentionally not normalized: passing length + 1 returns
 * the origin one full turn later, which is useful when drawing swept arcs.
 */
export function locusBpToAngle(bp: number, sequenceLength: number): number {
  const length = positiveIntegerLength(sequenceLength);
  const coordinate = finiteNumber(bp, "Base-pair coordinate");
  return ((coordinate - 1) / length) * TAU - HALF_PI;
}

/**
 * Convert a map angle back to a continuous canonical 1-based coordinate.
 * The result is in [1, sequenceLength + 1), so callers may keep sub-base
 * pointer precision and round only when committing a biological selection.
 */
export function locusAngleToBp(
  angleRad: number,
  sequenceLength: number,
): number {
  const length = positiveIntegerLength(sequenceLength);
  const angle = finiteNumber(angleRad, "Map angle");
  const unwrappedBp = ((angle + HALF_PI) / TAU) * length + 1;
  return ((unwrappedBp - 1) % length + length) % length + 1;
}

/**
 * Clockwise base-step distance from start to end in [0, sequenceLength).
 * Add one when converting this boundary distance to an inclusive range span.
 */
export function locusCircularDistanceForward(
  startBp: number,
  endBp: number,
  sequenceLength: number,
): number {
  const length = positiveIntegerLength(sequenceLength);
  const start = normalizeLocusBp(startBp, length);
  const end = normalizeLocusBp(endBp, length);
  return ((end - start) % length + length) % length;
}

/**
 * Return the signed shortest angular movement from previousAngle to nextAngle.
 * This avoids a nearly-2π jump when a pointer crosses the map origin.
 */
export function shortestAngularDelta(
  previousAngle: number,
  nextAngle: number,
): number {
  const previous = finiteNumber(previousAngle, "Previous angle");
  const next = finiteNumber(nextAngle, "Next angle");
  const rawDelta = next - previous;
  return Math.atan2(Math.sin(rawDelta), Math.cos(rawDelta));
}

function svgPointOnCircle(
  cx: number,
  cy: number,
  radius: number,
  angle: number,
): { x: number; y: number } {
  return {
    x: cx + radius * Math.cos(angle),
    y: cy + radius * Math.sin(angle),
  };
}

function formatSvgNumber(value: number): string {
  return Number.isFinite(value) ? value.toFixed(2) : "0";
}

/**
 * Build a closed annular sector for the rotary overview.
 *
 * A full turn deliberately uses two 180° arcs in each direction. One nearly
 * 360° SVG arc is unsafe here: rounding its endpoints to two decimals can make
 * them identical and collapse the visible ring.
 */
export function locusAnnularSectorPath(
  cx: number,
  cy: number,
  innerRadius: number,
  outerRadius: number,
  startAngle: number,
  rawEndAngle: number,
): string {
  [cx, cy, innerRadius, outerRadius, startAngle, rawEndAngle]
    .forEach((value) => finiteNumber(value, "Annular-sector geometry"));
  if (innerRadius < 0 || outerRadius <= innerRadius) {
    throw new RangeError("Annular-sector radii must satisfy 0 ≤ inner < outer.");
  }

  let endAngle = rawEndAngle;
  while (endAngle <= startAngle) endAngle += TAU;
  const spanAngle = endAngle - startAngle;
  if (spanAngle >= TAU - 1e-6) {
    const outerStart = svgPointOnCircle(cx, cy, outerRadius, startAngle);
    const outerMid = svgPointOnCircle(cx, cy, outerRadius, startAngle + Math.PI);
    const innerStart = svgPointOnCircle(cx, cy, innerRadius, startAngle);
    const innerMid = svgPointOnCircle(cx, cy, innerRadius, startAngle + Math.PI);
    return [
      `M ${formatSvgNumber(outerStart.x)} ${formatSvgNumber(outerStart.y)}`,
      `A ${formatSvgNumber(outerRadius)} ${formatSvgNumber(outerRadius)} 0 0 1 ${formatSvgNumber(outerMid.x)} ${formatSvgNumber(outerMid.y)}`,
      `A ${formatSvgNumber(outerRadius)} ${formatSvgNumber(outerRadius)} 0 0 1 ${formatSvgNumber(outerStart.x)} ${formatSvgNumber(outerStart.y)}`,
      `L ${formatSvgNumber(innerStart.x)} ${formatSvgNumber(innerStart.y)}`,
      `A ${formatSvgNumber(innerRadius)} ${formatSvgNumber(innerRadius)} 0 0 0 ${formatSvgNumber(innerMid.x)} ${formatSvgNumber(innerMid.y)}`,
      `A ${formatSvgNumber(innerRadius)} ${formatSvgNumber(innerRadius)} 0 0 0 ${formatSvgNumber(innerStart.x)} ${formatSvgNumber(innerStart.y)}`,
      "Z",
    ].join(" ");
  }

  const outerStart = svgPointOnCircle(cx, cy, outerRadius, startAngle);
  const outerEnd = svgPointOnCircle(cx, cy, outerRadius, endAngle);
  const innerEnd = svgPointOnCircle(cx, cy, innerRadius, endAngle);
  const innerStart = svgPointOnCircle(cx, cy, innerRadius, startAngle);
  const largeArc = spanAngle > Math.PI ? 1 : 0;
  return [
    `M ${formatSvgNumber(outerStart.x)} ${formatSvgNumber(outerStart.y)}`,
    `A ${formatSvgNumber(outerRadius)} ${formatSvgNumber(outerRadius)} 0 ${largeArc} 1 ${formatSvgNumber(outerEnd.x)} ${formatSvgNumber(outerEnd.y)}`,
    `L ${formatSvgNumber(innerEnd.x)} ${formatSvgNumber(innerEnd.y)}`,
    `A ${formatSvgNumber(innerRadius)} ${formatSvgNumber(innerRadius)} 0 ${largeArc} 0 ${formatSvgNumber(innerStart.x)} ${formatSvgNumber(innerStart.y)}`,
    "Z",
  ].join(" ");
}

function sequenceForSegments(
  sequence: string,
  segments: readonly LocusLensSegment[],
): string {
  return segments
    .map((segment) => sequence.slice(segment.startBp - 1, segment.endBp))
    .join("");
}

function positionsForSegments(
  segments: readonly LocusLensSegment[],
): number[] {
  const positions: number[] = [];
  for (const segment of segments) {
    for (let bp = segment.startBp; bp <= segment.endBp; bp += 1) {
      positions.push(bp);
    }
  }
  return positions;
}

/**
 * Project a bounded circular range into the two sequence rows used by the
 * Locus Lens. Reverse-complement mode changes display order only: positions
 * always remain canonical 1-based coordinates and source data is untouched.
 *
 * `sequence` must be the parser-normalized `Plasmid.sequence` value (uppercase
 * IUPAC bases with no whitespace). Normalizing an entire molecule in this hot
 * path would make every scrub frame O(plasmid length); this helper therefore
 * only slices and transforms the at-most-500-bp visible range.
 */
export function visibleLocusBases(
  sequence: string,
  range: LocusLensRange,
  orientation: LocusLensOrientation = "forward",
  topology: LocusLensTopology = "circular",
): LocusLensBaseProjection {
  requireCircularTopology(topology);
  const length = positiveIntegerLength(sequence.length);
  const segments = locusRangeSegments(range, length, topology);
  const projectedLength = segments.reduce(
    (total, segment) => total + segment.endBp - segment.startBp + 1,
    0,
  );
  if (projectedLength > Math.min(LOCUS_LENS_MAX_SPAN_BP, length)) {
    throw new RangeError(
      `Locus Lens projection is capped at ${LOCUS_LENS_MAX_SPAN_BP} bp.`,
    );
  }
  const canonicalSequence = sequenceForSegments(sequence, segments);
  const canonicalPositions = positionsForSegments(segments);

  if (orientation === "reverse-complement") {
    const topSequence = reverseComplement(canonicalSequence);
    return {
      orientation,
      canonicalSequence,
      topSequence,
      bottomSequence: complement(topSequence),
      positions: canonicalPositions.reverse(),
    };
  }

  return {
    orientation,
    canonicalSequence,
    topSequence: canonicalSequence,
    bottomSequence: complement(canonicalSequence),
    positions: canonicalPositions,
  };
}
