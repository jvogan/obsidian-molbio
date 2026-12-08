import type { Ab1ParseResult, TrimRange } from "./ab1";
import { classifyVerificationColumn } from "./identity";
import type { AlignmentResult } from "./align";
import { circularReferencePosition } from "./sanger-circular-alignment";

export interface TraceDifference {
  kind: "substitution" | "insertion" | "deletion" | "ambiguous";
  referencePosition: number;
  readPosition: number;
  referenceBase: string;
  readBase: string;
  peakPosition: number;
  quality: number;
  /** Zero-based column in the pairwise alignment. */
  alignmentColumn: number;
}

/**
 * Default trace zoom in CSS pixels between neighbouring base calls. A 12 px
 * monospace call is about 7.4 px wide, so 12 px leaves a gap between calls
 * and between their peaks: about 125 calls fit a 1,500 px pane and 40 fit a
 * 480 px pane. The old fixed 2 samples/pixel drew ABI 3730 calls about 6 px
 * apart (about 260 per screen), where calls overlap. A note's trace block
 * keeps this pitch.
 */
export const TRACE_DEFAULT_BASE_PITCH_PX = 12;
/**
 * The standalone trace viewer opens wider: the calls of a real read are not
 * evenly spaced (some are 25% closer than the median), and at 12 px those
 * letters touch. At 16 px the closest pair still has a gap.
 */
export const TRACE_VIEW_BASE_PITCH_PX = 16;
/** Zoom used when a trace has fewer than two base calls to measure. */
export const TRACE_FALLBACK_SAMPLES_PER_PIXEL = 2;
export const TRACE_MIN_SAMPLES_PER_PIXEL = 0.5;
export const TRACE_MAX_SAMPLES_PER_PIXEL = 8;
/**
 * The standalone viewer's floor is lower than a note block's: its default is wider, so the zoom buttons' 2x
 * (twice that pitch, 32 px between calls) must stay reachable on a trace whose calls are close together.
 */
export const TRACE_VIEW_MIN_SAMPLES_PER_PIXEL = 0.2;
/** The zoom buttons go in to twice the default (about 32 px between calls, a little wider than the old limit of 26). */
export const TRACE_VIEW_MAX_ZOOM = 2;

export function clampTraceSamplesPerPixel(
  samplesPerPixel: number,
  minSamplesPerPixel = TRACE_MIN_SAMPLES_PER_PIXEL,
): number {
  return Math.max(minSamplesPerPixel, Math.min(TRACE_MAX_SAMPLES_PER_PIXEL, samplesPerPixel));
}

/** Samples per pixel that place base calls `pitchPx` apart, from the median call spacing. */
export function defaultTraceSamplesPerPixel(
  baseCalls: ReadonlyArray<{ peakPosition: number }>,
  pitchPx = TRACE_DEFAULT_BASE_PITCH_PX,
  minSamplesPerPixel = TRACE_MIN_SAMPLES_PER_PIXEL,
): number {
  const gaps: number[] = [];
  for (let i = 1; i < baseCalls.length; i++) {
    const gap = baseCalls[i].peakPosition - baseCalls[i - 1].peakPosition;
    if (Number.isFinite(gap) && gap > 0) gaps.push(gap);
  }
  if (gaps.length === 0) return TRACE_FALLBACK_SAMPLES_PER_PIXEL;
  gaps.sort((a, b) => a - b);
  return clampTraceSamplesPerPixel(gaps[Math.floor(gaps.length / 2)] / pitchPx, minSamplesPerPixel);
}

/**
 * The samples per pixel a saved zoom stands for. A saved zoom is a ratio to the default of the pitch the view
 * had when it was saved (12 px before the viewer opened wider, and then no pitch was saved with it): the read
 * opens as the person left it, whatever the default is now.
 */
export function restoreTraceSamplesPerPixel(
  baseCalls: ReadonlyArray<{ peakPosition: number }>,
  zoom: number,
  savedPitchPx: number,
): number {
  const min = savedPitchPx < TRACE_VIEW_BASE_PITCH_PX ? TRACE_MIN_SAMPLES_PER_PIXEL : TRACE_VIEW_MIN_SAMPLES_PER_PIXEL;
  return clampTraceSamplesPerPixel(defaultTraceSamplesPerPixel(baseCalls, savedPitchPx, min) / zoom, min);
}

/**
 * One zoom button step: twice as close or as far, kept on a whole power of two of the default so the readout
 * says 2x or 0.5x, never 2.17x. Zooming out ends on the widest view and, from a zoom closer than 2x, goes out to 2x; a step in past 2x leaves the zoom where it is.
 */
export function stepTraceSamplesPerPixel(
  defaultSamplesPerPixel: number,
  samplesPerPixel: number,
  direction: 1 | -1,
  minSamplesPerPixel = TRACE_VIEW_MIN_SAMPLES_PER_PIXEL,
): number {
  const power = Math.log2(defaultSamplesPerPixel / samplesPerPixel);
  const next = defaultSamplesPerPixel / 2 ** (direction > 0 ? Math.floor(power + 1e-6) + 1 : Math.ceil(power - 1e-6) - 1);
  const closest = Math.max(minSamplesPerPixel, defaultSamplesPerPixel / TRACE_VIEW_MAX_ZOOM);
  if (next >= closest - 1e-9 && next <= TRACE_MAX_SAMPLES_PER_PIXEL + 1e-9) return next;
  // Zooming out ends on the widest view (8 samples a pixel), as the old viewer's last step did; a zoom closer than
  // 2x (a restored one can be) goes out to 2x; a step in past 2x stays where it is.
  if (direction < 0 && next > TRACE_MAX_SAMPLES_PER_PIXEL && samplesPerPixel < TRACE_MAX_SAMPLES_PER_PIXEL - 1e-9) return TRACE_MAX_SAMPLES_PER_PIXEL;
  if (direction < 0 && next < closest && samplesPerPixel < closest - 1e-9) return closest;
  return samplesPerPixel;
}

/**
 * Zoom-reset label: the current zoom relative to the trace's default. One decimal from 1x up, two down to 0.1x,
 * and two significant figures below that, so the last two stops of a far-out view (0.031x and the capped 0.025x
 * with a default of 0.2 samples a pixel) do not both read "0.03x".
 */
export function traceZoomLabel(defaultSamplesPerPixel: number, samplesPerPixel: number): string {
  const ratio = defaultSamplesPerPixel / samplesPerPixel;
  return `${Number(ratio >= 0.1 ? ratio.toFixed(ratio >= 1 ? 1 : 2) : ratio.toPrecision(2))}x`;
}

/** The ruler's positions stand at least this far apart where the view is zoomed in (see `traceTickEvery`). */
export const TRACE_TICK_MIN_SPACING_PX = 100;

/**
 * Bases between the ruler's ticks, from the screen distance between neighbouring base calls (`pitchPx`). A tick is
 * every 10 bases at the default zoom (16 px between calls) and wider, and the ruler never gets sparser than that:
 * once 10 bases stand more than `TRACE_TICK_MIN_SPACING_PX` apart, the interval follows the zoom to the smallest
 * of 5, 2 and 1 that keeps its ticks that far apart, so a zoomed-in read still shows a ruler (two or three ticks
 * across a narrow pane) and not a single number. At the default zoom (16 px) the answer is 10, as it always was.
 */
export function traceTickEvery(pitchPx: number): number {
  if (!Number.isFinite(pitchPx) || pitchPx <= 0) return 10;
  for (const every of [1, 2, 5]) if (every * pitchPx >= TRACE_TICK_MIN_SPACING_PX - 1e-9) return every;
  return 10;
}

/**
 * Where the overview strip's stretch with no base calls starts, as a share of the strip (0 to 1): halfway from the
 * last call to where its next one would stand (the read's median call spacing on), or null when the last call is
 * within 2% of the end, there are fewer than two calls to measure a spacing from, or the peaks are not in order. `peaks` are the calls' peak
 * samples in order; `traceLength` is the number of samples the strip spans.
 */
export function overviewTailStart(peaks: readonly number[], traceLength: number): number | null {
  if (peaks.length < 2 || !(traceLength > 0)) return null;
  // Peaks that step back (a truncated PLOC pads its missing peaks with 0) cannot say where the calls end.
  for (let i = 1; i < peaks.length; i++) if (peaks[i] < peaks[i - 1]) return null;
  const spacings: number[] = [];
  for (let i = 1; i < peaks.length; i++) if (peaks[i] > peaks[i - 1]) spacings.push(peaks[i] - peaks[i - 1]);
  if (spacings.length === 0) return null;
  spacings.sort((a, b) => a - b);
  const share = (peaks[peaks.length - 1] + spacings[spacings.length >> 1] / 2) / traceLength;
  return share >= 0.98 ? null : Math.max(0, share);
}

/**
 * The overview thumb as painted, from the plot's scroll travel (0 at its start, 1 at its end) and the window's width
 * (a share of the read), both against the track's inner width, and the thumb's least width as a share of the track.
 * A window narrower than the least is drawn that wide and its travel is shortened by the difference, so the thumb's
 * right edge meets the track's end exactly when the plot's scroll does.
 */
export function overviewThumb(travel: number, width: number, least: number): { left: number; width: number } {
  const painted = Math.min(1, Math.max(width, least));
  return { left: travel * (1 - painted), width: painted };
}

/**
 * The inverse of `overviewThumb` for a pointer on the track (`pointer`, a share of its inner width): the scroll
 * travel at which the painted thumb's centre is under the pointer. The thumb cannot leave the track, so a pointer
 * near an end gives that end. A press on the thumb's own centre gives the travel it is at, whatever its drawn width.
 */
export function overviewSeekTravel(pointer: number, width: number, least: number): number {
  const painted = Math.min(1, Math.max(width, least));
  if (painted >= 1) return 0;
  return Math.min(Math.max(pointer - painted / 2, 0), 1 - painted) / (1 - painted);
}

/** The scrollbar owns position; the painted viewport never adds a second offset. */
export function traceScrollWidth(traceLength: number, samplesPerPixel: number, viewportWidth: number): number {
  return Math.max(Math.ceil(traceLength / samplesPerPixel), viewportWidth);
}

export function traceScrollLeftForPeak(peakPosition: number, samplesPerPixel: number, viewportWidth: number): number {
  return Math.max(0, peakPosition / samplesPerPixel - viewportWidth / 2);
}

/**
 * Coordinates are one-based in AlignmentResult and zero-based in baseCalls.
 * A reversed read was aligned as the reverse complement of the `range`
 * window, so its read positions count back from the window's end.
 */
export function traceAlignmentDifferences(
  result: AlignmentResult,
  parsed: Ab1ParseResult,
  range: TrimRange,
  options: { readReversed?: boolean; circularReferenceLength?: number } = {},
): TraceDifference[] {
  const differences: TraceDifference[] = [];
  let readPosition = (result.startA ?? 1) - 1;
  let referencePosition = (result.startB ?? 1) - 1;
  for (let column = 0; column < result.alignedA.length; column++) {
    const readBase = result.alignedA[column];
    const referenceBase = result.alignedB[column];
    if (readBase !== "-") readPosition++;
    if (referenceBase !== "-") referencePosition++;
    const kind = classifyVerificationColumn(readBase, referenceBase);
    if (kind === "match") continue;
    const windowIndex = options.readReversed ? range.end - readPosition : range.start + readPosition - 1;
    const rawIndex = Math.max(0, Math.min(parsed.baseCalls.length - 1, windowIndex));
    const call = parsed.baseCalls[rawIndex];
    differences.push({
      kind,
      referencePosition: circularReferencePosition(referencePosition, options.circularReferenceLength ?? 0),
      readPosition: rawIndex + 1,
      referenceBase,
      readBase,
      peakPosition: call?.peakPosition ?? 0,
      quality: call?.quality ?? 0,
      alignmentColumn: column,
    });
  }
  return differences;
}

/** The trim tests a moving average, so individual retained calls can be below Q20. */
export function trimmedReadQualityDescription(quality: readonly number[]): string {
  const low = quality.filter((q) => q < 20).length;
  return `${low} of ${quality.length} calls below Q20 supply no evidence.`;
}
