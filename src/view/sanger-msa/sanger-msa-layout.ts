/**
 * sanger-msa-layout.ts — Per-track pixel layout math for the Sanger MSA view.
 *
 * Pure module — no DOM, no Obsidian imports. Every downstream component
 * (template-track, read-track, coverage-map) imports constants and helpers
 * from here. Interaction code relies on `templatePosToX` staying stable.
 */

import {
  alignmentConfidence,
  isOriginSpanningAlignment,
  sangerReferencePosition,
  type SangerAlignmentResult,
  type SangerTemplateFeature,
} from "../../plasmid/sanger-msa";

// ─────────────────────────────────────────────────────────────────────────────
// Pixel constants
// ─────────────────────────────────────────────────────────────────────────────

/** Width per base at default (1×) zoom. */
export const BASE_CELL_PX = 14;

/** Fixed width of the left name/stats rail. */
export const NAME_PANEL_WIDTH = 200;

export function readNamePanelWidth(names: readonly string[]): number {
  const longest = names.reduce((max, name) => Math.max(max, name.length), 0);
  // Collapse, direction, identity, duplicate and hide controls need 176 px.
  return Math.min(360, Math.max(208, Math.ceil(longest * 8.5 + 176)));
}

export function initialReadTemplatePosition(
  reads: readonly { id: string; hidden: boolean; templateStart: number }[],
  selectedReadId: string | null,
): number {
  const positioned = reads.filter((read) => !read.hidden && read.templateStart > 0);
  return positioned.find((read) => read.id === selectedReadId)?.templateStart
    ?? positioned[0]?.templateStart ?? 0;
}

/** Height of the position ruler strip. */
export const RULER_HEIGHT = 20;

/**
 * Baseline height of a single feature strip (1 strip).
 * The actual lane height is computed per-render via featureLaneHeight().
 */
export const FEATURE_STRIP_HEIGHT = 18;

/** Gap between strips in a multi-strip feature lane. */
export const FEATURE_STRIP_GAP = 2;

/** Max number of visible strips before overflow chip is shown. */
export const FEATURE_MAX_STRIPS = 3;

/**
 * Legacy constant kept for backward compatibility.
 * Callers that need the dynamic height should use featureLaneHeight().
 */
export const FEATURE_LANE_HEIGHT = FEATURE_STRIP_HEIGHT + FEATURE_STRIP_GAP * 2;

/** Height of one base-call row. */
export const BASE_ROW_HEIGHT = 22;

/** Height of the chromatogram canvas. */
export const TRACE_HEIGHT = 76;

/** Height of the quality bar strip below the trace. */
export const QUAL_BAR_HEIGHT = 8;

/** Full trace row height (canvas + quality bars). */
export const TRACE_ROW_HEIGHT = TRACE_HEIGHT + QUAL_BAR_HEIGHT;

/** Height when a read track is in the collapsed state. */
export const COLLAPSED_HEIGHT = 24;

/** Height of the bottom coverage-map strip. */
export const COVERAGE_HEIGHT = 28;

/** Height of every read bar's pointer box, on the coverage map and the overview. */
export const READ_BAR_HIT_PX = 24;

/**
 * Stacked bars' pointer boxes overlap. Each box is clipped at the midpoint to
 * the bar above and the bar below, so a click reaches the read nearest the
 * pointer. `up` and `down` are the distances in px to the nearest other bar's
 * centre line, or null when there is none; `box` is the pointer box's height.
 * Returns the CSS `inset()` value.
 */
export function readBarHitClip(up: number | null, down: number | null, box: number = READ_BAR_HIT_PX): string {
  const cut = (gap: number | null): number => gap === null ? 0 : Math.max(0, box / 2 - gap / 2);
  return `${cut(up)}px 0 ${cut(down)}px`;
}

/** Height of one AA translation strip. */
export const AA_STRIP_HEIGHT = 22;

/** Extra horizontal padding after the last base. */
export const CONTENT_PAD_PX = BASE_CELL_PX * 3;

// ─────────────────────────────────────────────────────────────────────────────
// Read density profiles
// ─────────────────────────────────────────────────────────────────────────────

export type ReadDensityMode = "trace" | "compact" | "dense";

export interface ReadDensityProfile {
  mode: ReadDensityMode;
  label: string;
  rowHeightPx: number;
  hidesTraceCanvas: boolean;
  panel: "full" | "grid" | "tight";
}

export const READ_DENSITY_ORDER: ReadDensityMode[] = ["trace", "compact", "dense"];

export const READ_DENSITY_PROFILES: Record<ReadDensityMode, ReadDensityProfile> = {
  trace: {
    mode: "trace",
    label: "Trace",
    rowHeightPx: BASE_ROW_HEIGHT,
    hidesTraceCanvas: false,
    panel: "full",
  },
  compact: {
    mode: "compact",
    label: "Compact",
    rowHeightPx: 18,
    hidesTraceCanvas: true,
    panel: "grid",
  },
  dense: {
    mode: "dense",
    label: "Dense",
    rowHeightPx: 14,
    hidesTraceCanvas: true,
    panel: "tight",
  },
};

/**
 * Read-count threshold retained for compatibility. Canvas selection is
 * governed by total cells so one very long read is protected just as
 * strongly as many short reads.
 */
export const READ_CANVAS_LANE_MIN_READS = 16;

/** Total visible read/alignment cells threshold for automatic canvas lanes. */
export const READ_CANVAS_LANE_CELL_THRESHOLD = 24_000;

/** Horizontal overscan around the viewport for virtualized canvas lane paints. */
export const VIRTUAL_LANE_OVERSCAN_PX = BASE_CELL_PX * 32;

/** Fallback viewport width used before Obsidian has measured the codeblock. */
export const VIRTUAL_LANE_FALLBACK_VIEWPORT_PX = BASE_CELL_PX * 120;

export function normalizeReadDensityMode(mode: string | null | undefined): ReadDensityMode {
  return READ_DENSITY_ORDER.includes(mode as ReadDensityMode)
    ? mode as ReadDensityMode
    : "trace";
}

export function readDensityProfile(mode: string | null | undefined): ReadDensityProfile {
  return READ_DENSITY_PROFILES[normalizeReadDensityMode(mode)];
}

/** Trace density has no useful tall-row content when every trace is off. */
export function effectiveReadDensityForTraceVisibility(
  mode: ReadDensityMode,
  tracesVisible: boolean,
): ReadDensityMode {
  return !tracesVisible && mode === "trace" ? "compact" : mode;
}

export function nextReadDensityMode(mode: ReadDensityMode): ReadDensityMode {
  const i = READ_DENSITY_ORDER.indexOf(mode);
  return READ_DENSITY_ORDER[(i + 1) % READ_DENSITY_ORDER.length];
}

export function shouldUseCanvasReadLanes(
  visibleReadCount: number,
  templateLength: number,
  density: ReadDensityMode,
  actualVisibleCellCount?: number,
): boolean {
  if (density === "dense") return true;
  const reads = Math.max(0, Math.floor(visibleReadCount));
  const columns = Math.max(0, Math.floor(templateLength));
  if (reads === 0) return false;
  // The optional exact count is supplied by the viewer from each visible
  // lane's real storage shape: aligned columns (including insertions) or raw
  // sequence length for an unaligned read. Keep the legacy product fallback
  // for pure callers that only have aggregate template/read counts.
  const cells = actualVisibleCellCount === undefined
    ? reads * columns
    : Math.max(0, Math.floor(Number.isFinite(actualVisibleCellCount) ? actualVisibleCellCount : 0));
  return cells >= READ_CANVAS_LANE_CELL_THRESHOLD;
}

export interface VirtualBaseWindow {
  /** First rendered alignment-column index, inclusive. */
  startCol: number;
  /** Last rendered alignment-column index, exclusive. */
  endCol: number;
  /** Left edge of the canvas within the alignment lane. */
  leftPx: number;
  /** CSS pixel width of the canvas paint window. */
  widthPx: number;
}

export function computeVirtualBaseWindow(
  viewportLeftPx: number,
  viewportWidthPx: number,
  laneWidthPx: number,
  overscanPx = VIRTUAL_LANE_OVERSCAN_PX,
  cellPx = BASE_CELL_PX,
): VirtualBaseWindow {
  const safeLaneWidth = Math.max(0, laneWidthPx);
  if (safeLaneWidth <= 0) {
    return { startCol: 0, endCol: 0, leftPx: 0, widthPx: 0 };
  }

  const safeViewportWidth = viewportWidthPx > 0
    ? viewportWidthPx
    : Math.min(safeLaneWidth, VIRTUAL_LANE_FALLBACK_VIEWPORT_PX);
  const unclampedLeft = Math.max(0, viewportLeftPx - overscanPx);
  const unclampedRight = viewportLeftPx + safeViewportWidth + overscanPx;
  const startCol = Math.max(0, Math.floor(Math.min(unclampedLeft, safeLaneWidth) / cellPx));
  const endCol = Math.max(
    startCol + 1,
    Math.ceil(Math.min(Math.max(unclampedRight, cellPx), safeLaneWidth) / cellPx),
  );
  const leftPx = startCol * cellPx;
  const widthPx = Math.max(
    cellPx,
    Math.min(safeLaneWidth - leftPx, (endCol - startCol) * cellPx),
  );

  return { startCol, endCol, leftPx, widthPx };
}

// ─────────────────────────────────────────────────────────────────────────────
// Coordinate helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Convert a 1-based template position to the pixel X within the seq area.
 * This is the stable coordinate drag interactions rely on.
 */
export function templatePosToX(pos: number, cellPx = BASE_CELL_PX): number {
  return (pos - 1) * cellPx;
}

export interface TemplateFeatureSegment {
  feature: SangerTemplateFeature;
  start: number;
  end: number;
  leftPx: number;
  widthPx: number;
}

export function buildTemplateFeatureSegments(
  feature: SangerTemplateFeature,
  templateLen: number,
  cellPx = BASE_CELL_PX,
): TemplateFeatureSegment[] {
  if (templateLen <= 0) return [];

  const addSegment = (rawStart: number, rawEnd: number): TemplateFeatureSegment => {
    const start = Math.max(1, Math.min(templateLen, Math.round(rawStart)));
    const end = Math.max(start, Math.min(templateLen, Math.round(rawEnd)));
    return {
      feature,
      start,
      end,
      leftPx: templatePosToX(start, cellPx),
      widthPx: Math.max(cellPx, (end - start + 1) * cellPx),
    };
  };

  return feature.start <= feature.end
    ? [addSegment(feature.start, feature.end)]
    : [addSegment(feature.start, templateLen), addSegment(1, feature.end)];
}

/** Total pixel width of the seq area for a template of `len` bases. */
export function contentWidth(len: number, cellPx = BASE_CELL_PX): number {
  return len * cellPx + cellPx * 3;
}

/**
 * Pixel offset from the left edge of the seq area to the read's first
 * aligned base. Returns 0 for unaligned reads.
 */
export function readOffsetPx(alignment: SangerAlignmentResult, cellPx = BASE_CELL_PX): number {
  if (alignment.templateStart <= 0 || isOriginSpanningAlignment(alignment)) return 0;
  return (alignment.templateStart - 1) * cellPx;
}

/** Width in pixels of the aligned portion of a read (gapless, in template coords). */
export function readWidthPx(alignment: SangerAlignmentResult, cellPx = BASE_CELL_PX): number {
  if (alignment.templateStart <= 0 || alignment.templateEnd <= 0) return 0;
  return alignedDisplaySpanColumns(alignment) * cellPx;
}

// ─────────────────────────────────────────────────────────────────────────────
// Quality helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Return a CSS modifier class for a Phred quality score.
 * Returns "" for high-quality (no visual decoration) or missing data.
 */
export function qualityClass(q: number): string {
  if (q < 0) return "";          // -1 sentinel = no quality data
  if (q >= 30) return "";        // high quality: no tint
  if (q >= 20) return "is-q-med";
  if (q >= 10) return "is-q-low";
  return "is-q-verylow";
}

/**
 * Read display: low-confidence A/C/G/T bases render in
 * lowercase as a redundant quality cue. The underlying read sequence remains
 * uppercase; this helper is visual-only and preserves ambiguous/gap glyphs.
 */
export function displayBaseForQuality(base: string, q: number, threshold: number): string {
  const b = base.length === 1 ? base : base[0] ?? "";
  if (q < 0 || q >= threshold) return b;
  return /^[ACGT]$/.test(b) ? b.toLowerCase() : b;
}

export type TraceQualityBackdropTier = "high" | "med" | "low" | "verylow";

export interface TraceQualityBackdropBand {
  startCol: number;
  endCol: number;
  tier: TraceQualityBackdropTier;
}

function traceQualityBackdropTier(q: number, threshold: number): TraceQualityBackdropTier | null {
  if (q < 0) return null;
  if (q < 10) return "verylow";
  if (q < threshold) return "low";
  if (q < 30) return "med";
  return "high";
}

export function buildTraceQualityBackdropBands(
  quality: readonly number[],
  readIdxToCol: ReadonlyMap<number, number>,
  threshold: number,
): TraceQualityBackdropBand[] {
  const entries: Array<{ col: number; tier: TraceQualityBackdropTier }> = [];
  for (let i = 0; i < quality.length; i++) {
    const tier = traceQualityBackdropTier(quality[i] ?? -1, threshold);
    if (!tier) continue;
    const col = readIdxToCol.get(i);
    if (col === undefined) continue;
    entries.push({ col, tier });
  }
  entries.sort((a, b) => a.col - b.col);

  const bands: TraceQualityBackdropBand[] = [];
  for (const entry of entries) {
    const last = bands[bands.length - 1];
    if (last && last.tier === entry.tier && entry.col <= last.endCol + 1) {
      last.endCol = Math.max(last.endCol, entry.col);
      continue;
    }
    bands.push({ startCol: entry.col, endCol: entry.col, tier: entry.tier });
  }
  return bands;
}

/**
 * Compute the mean Phred quality score for a read, excluding -1 sentinels.
 * Returns null when all positions have no quality data.
 */
export function computeMeanQuality(quality: number[]): number | null {
  let sum = 0;
  let count = 0;
  for (const q of quality) {
    if (q >= 0) { sum += q; count++; }
  }
  return count === 0 ? null : sum / count;
}

/**
 * Fraction of bases below `threshold`, ignoring -1 sentinels.
 * Returns 0 when no valid quality data exists.
 */
export function computeLowQualityFraction(quality: number[], threshold: number): number {
  let valid = 0;
  let low   = 0;
  for (const q of quality) {
    if (q < 0) continue;
    valid++;
    if (q < threshold) low++;
  }
  return valid === 0 ? 0 : low / valid;
}

// ─────────────────────────────────────────────────────────────────────────────
// Alignment column → template position map
// ─────────────────────────────────────────────────────────────────────────────

export interface AlignedCell {
  /** 1-based template position. -1 for read insertions (gap in template). */
  templatePos: number;
  /** Zero-based column in the pairwise alignment strings. */
  alignmentCol: number;
  /** Zero-based index in the oriented read; -1 for a deletion/gap. */
  readIndex: number;
  /**
   * Left edge in the shared, template-based display grid. Ordinary bases use
   * integer columns. Insertions occupy a narrow fractional span around the
   * boundary where they occur, so they remain visible without shifting every
   * downstream template/read/trace/quality coordinate.
   */
  displayLeftCol: number;
  /** Center point in the shared display grid (used by chromatogram anchors). */
  displayCenterCol: number;
  /** Width in shared display columns. 1 for template-consuming bases. */
  displayWidthCol: number;
  /**
   * Zero-based template boundary for an insertion. For example, 3 means the
   * insertion occurs between local template columns 2 and 3. Null otherwise.
   */
  insertionBoundaryCol: number | null;
  /** Read base at this alignment column ('A'|'C'|'G'|'T'|'N'|'-'|'?'). */
  readBase: string;
  /** Phred quality for this base (-1 = no data). */
  quality: number;
  /** True if this position is a mismatch vs. the template. */
  isMismatch: boolean;
  /** True if this base is a gap in the read (deletion from template). */
  isGap: boolean;
  /** True if this is a read insertion (gap in template). */
  isInsert: boolean;
}

/**
 * Maximum alignment columns between two lazy-source checkpoints.
 *
 * A checkpoint stores only the alignment column plus its template/read
 * cursors plus insertion-run bounds. At the 5 Mbp accepted batch envelope this is roughly 20 bytes per
 * 512 alignment columns, rather than one retained JavaScript object per base.
 */
export const ALIGNED_CELL_CHECKPOINT_STRIDE = 512;
export const ALIGNED_CELL_MAX_WINDOW_INSERTION_CELLS = 64;

/**
 * Compact, lazy access to an aligned read.
 *
 * `visit()` deliberately reuses one ephemeral `AlignedCell` object. Callers
 * must copy a cell if they need to retain it after the callback. This keeps
 * full scans allocation-flat while `visitDisplayWindow()` bounds canvas work
 * to the visible columns plus the caller's overscan.
 */
export interface AlignedCellSource {
  /** Pairwise alignment columns represented by this source. */
  readonly length: number;
  /** Sparse checkpoints retained for bounded random/window access. */
  readonly checkpointCount: number;
  /** Maximum seek distance for random access, excluding returned cells. */
  readonly checkpointStride: number;
  /** Exact bytes owned by the source's typed checkpoint buffers. */
  readonly retainedByteLength: number;
  visit(
    visitor: (cell: Readonly<AlignedCell>) => void,
    startAlignmentCol?: number,
    endAlignmentCol?: number,
  ): void;
  visitDisplayWindow(
    startDisplayCol: number,
    endDisplayCol: number,
    visitor: (cell: Readonly<AlignedCell>) => void,
  ): void;
  /** Returns an owned snapshot, safe to retain. */
  cellAtAlignmentCol(alignmentCol: number): AlignedCell | undefined;
}

interface AlignedCellCheckpointData {
  alignmentCols: Uint32Array;
  templatePositions: Int32Array;
  readIndexes: Uint32Array;
  insertionRunStarts: Uint32Array;
  insertionRunEnds: Uint32Array;
}

const NO_INSERTION_RUN = 0xffff_ffff;

function lowerBound(values: readonly number[], target: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if ((values[mid] ?? Number.POSITIVE_INFINITY) < target) low = mid + 1;
    else high = mid;
  }
  return low;
}

/**
 * Canonicalize mismatch coordinates for binary-search/cursor consumers.
 * Alignment producers emit ascending positions, but persisted or external
 * documents may not. Sorted inputs retain their original array identity;
 * legacy unsorted inputs receive a stable numeric copy.
 */
export function normalizeMismatchPositions(positions: number[]): number[] {
  for (let index = 1; index < positions.length; index++) {
    if (positions[index] < positions[index - 1]) {
      return [...positions].sort((left, right) => left - right);
    }
  }
  return positions;
}

function buildAlignedCellCheckpoints(
  alignment: SangerAlignmentResult,
  stride: number,
): AlignedCellCheckpointData {
  const length = alignment.alignedTemplate.length;
  const capacity = Math.max(1, Math.ceil(length / stride) + 2);
  const alignmentCols = new Uint32Array(capacity);
  const templatePositions = new Int32Array(capacity);
  const readIndexes = new Uint32Array(capacity);
  const insertionRunStarts = new Uint32Array(capacity);
  const insertionRunEnds = new Uint32Array(capacity);
  insertionRunStarts.fill(NO_INSERTION_RUN);
  insertionRunEnds.fill(NO_INSERTION_RUN);
  let count = 0;
  let alignmentCol = 0;
  let templatePos = alignment.templateStart;
  let readIndex = Math.max(0, (alignment.readStart ?? 1) - 1);
  let nextCheckpoint = 0;

  const checkpoint = (
    checkpointCol: number,
    checkpointTemplatePos: number,
    checkpointReadIndex: number,
    insertionRunStart = NO_INSERTION_RUN,
    insertionRunEnd = NO_INSERTION_RUN,
  ): void => {
    if (count >= capacity) return;
    alignmentCols[count] = checkpointCol;
    templatePositions[count] = checkpointTemplatePos;
    readIndexes[count] = checkpointReadIndex;
    insertionRunStarts[count] = insertionRunStart;
    insertionRunEnds[count] = insertionRunEnd;
    count++;
  };

  while (alignmentCol < length) {
    const t = alignment.alignedTemplate[alignmentCol]?.toUpperCase() ?? "-";
    if (t === "-") {
      let runEnd = alignmentCol + 1;
      while (runEnd < length && alignment.alignedTemplate[runEnd] === "-") runEnd++;
      while (nextCheckpoint < runEnd) {
        if (nextCheckpoint >= alignmentCol) {
          checkpoint(
            nextCheckpoint,
            templatePos,
            readIndex + nextCheckpoint - alignmentCol,
            alignmentCol,
            runEnd,
          );
        }
        nextCheckpoint += stride;
      }
      readIndex += runEnd - alignmentCol;
      alignmentCol = runEnd;
      continue;
    }
    if (alignmentCol === nextCheckpoint) {
      checkpoint(alignmentCol, templatePos, readIndex);
      nextCheckpoint += stride;
    }
    if ((alignment.alignedRead[alignmentCol] ?? "-") !== "-") readIndex++;
    templatePos++;
    alignmentCol++;
  }

  if (count === 0 && length > 0) checkpoint(0, alignment.templateStart, Math.max(0, (alignment.readStart ?? 1) - 1));
  return {
    alignmentCols: alignmentCols.slice(0, count),
    templatePositions: templatePositions.slice(0, count),
    readIndexes: readIndexes.slice(0, count),
    insertionRunStarts: insertionRunStarts.slice(0, count),
    insertionRunEnds: insertionRunEnds.slice(0, count),
  };
}

function projectCircularCell(alignment: SangerAlignmentResult, cell: Readonly<AlignedCell>): AlignedCell {
  const length = alignment.circularReferenceLength!;
  const offset = alignment.templateStart - 1;
  const left = ((cell.displayLeftCol + offset) % length + length) % length;
  return {
    ...cell,
    templatePos: cell.templatePos > 0 ? sangerReferencePosition(alignment, cell.templatePos) : cell.templatePos,
    displayLeftCol: left,
    displayCenterCol: left + cell.displayWidthCol / 2,
    insertionBoundaryCol: cell.insertionBoundaryCol == null ? null : (cell.insertionBoundaryCol + offset) % length,
  };
}

/**
 * Build a sparse-checkpoint alignment source suitable for long-lived canvas
 * lanes. Source-owned memory grows with alignmentLength / 512, not with every
 * accepted aligned base.
 */
export function createAlignedCellSource(
  alignment: SangerAlignmentResult,
  quality: readonly number[],
  checkpointStride: number = ALIGNED_CELL_CHECKPOINT_STRIDE,
): AlignedCellSource {
  if (isOriginSpanningAlignment(alignment)) {
    const length = alignment.circularReferenceLength!;
    // The underlying checkpoint search uses continuous traversal coordinates.
    const source = createAlignedCellSource({
      ...alignment,
      circularReferenceLength: undefined,
      mismatchPositions: alignment.mismatchPositions.map((pos) => pos < alignment.templateStart ? pos + length : pos),
    }, quality, checkpointStride);
    const project = (visitor: (cell: Readonly<AlignedCell>) => void) =>
      (cell: Readonly<AlignedCell>) => visitor(projectCircularCell(alignment, cell));
    return {
      ...source,
      visit(visitor, start, end) { source.visit(project(visitor), start, end); },
      visitDisplayWindow(start, end, visitor) {
        // Two bounded searches cover the tail and head without scanning N bases.
        const offset = alignment.templateStart - 1;
        const emit = project((cell) => {
          if (cell.displayLeftCol + cell.displayWidthCol >= start - 1 && cell.displayLeftCol <= end + 1) visitor(cell);
        });
        source.visitDisplayWindow(Math.max(0, start - offset), end - offset, emit);
        source.visitDisplayWindow(start + length - offset, end + length - offset, emit);
      },
      cellAtAlignmentCol(col) {
        const cell = source.cellAtAlignmentCol(col);
        return cell ? projectCircularCell(alignment, cell) : undefined;
      },
    };
  }
  const mismatchPositions = normalizeMismatchPositions(alignment.mismatchPositions);
  const stride = Math.max(32, Math.floor(Number.isFinite(checkpointStride) ? checkpointStride : ALIGNED_CELL_CHECKPOINT_STRIDE));
  const checkpoints = buildAlignedCellCheckpoints(alignment, stride);
  const length = alignment.alignedTemplate.length;
  const checkpointCount = checkpoints.alignmentCols.length;
  const retainedByteLength = checkpoints.alignmentCols.byteLength
    + checkpoints.templatePositions.byteLength
    + checkpoints.readIndexes.byteLength
    + checkpoints.insertionRunStarts.byteLength
    + checkpoints.insertionRunEnds.byteLength;

  const checkpointForAlignmentCol = (rawAlignmentCol: number): number => {
    const target = Math.max(0, Math.min(length, Math.floor(rawAlignmentCol)));
    let low = 0;
    let high = checkpointCount;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (checkpoints.alignmentCols[mid] <= target) low = mid + 1;
      else high = mid;
    }
    return Math.max(0, low - 1);
  };

  const checkpointForDisplayCol = (rawDisplayCol: number): number => {
    const targetTemplatePos = alignment.templateStart + Math.floor(Math.max(0, rawDisplayCol));
    let low = 0;
    let high = checkpointCount;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (checkpoints.templatePositions[mid] < targetTemplatePos) low = mid + 1;
      else high = mid;
    }
    // Start at the checkpoint immediately before the first matching template
    // position. This includes the head of a long insertion run while keeping
    // ordinary seek distance within one checkpoint stride.
    return Math.max(0, low - 1);
  };

  const scan = (
    checkpointIndex: number,
    startAlignmentCol: number,
    endAlignmentCol: number,
    startDisplayCol: number | null,
    endDisplayCol: number | null,
    windowed: boolean,
    visitor: (cell: Readonly<AlignedCell>) => void,
  ): void => {
    let alignmentCol = checkpoints.alignmentCols[checkpointIndex] ?? 0;
    let templatePos = checkpoints.templatePositions[checkpointIndex] ?? alignment.templateStart;
    let readIndex = checkpoints.readIndexes[checkpointIndex] ?? Math.max(0, (alignment.readStart ?? 1) - 1);
    let mismatchIndex = lowerBound(mismatchPositions, templatePos);
    const seqLength = quality.length;
    const qualityAt = (orientedReadIndex: number): number => {
      const qualityIndex = alignment.readReversed
        ? seqLength - 1 - orientedReadIndex
        : orientedReadIndex;
      return quality[qualityIndex] ?? -1;
    };
    const cell: AlignedCell = {
      templatePos: -1,
      alignmentCol: 0,
      readIndex: -1,
      displayLeftCol: 0,
      displayCenterCol: 0,
      displayWidthCol: 1,
      insertionBoundaryCol: null,
      readBase: "?",
      quality: -1,
      isMismatch: false,
      isGap: false,
      isInsert: false,
    };

    while (alignmentCol < length && alignmentCol < endAlignmentCol) {
      const t = alignment.alignedTemplate[alignmentCol]?.toUpperCase() ?? "-";
      const r = alignment.alignedRead[alignmentCol]?.toUpperCase() ?? "-";

      if (t === "-") {
        const checkpointRunStart = checkpoints.insertionRunStarts[checkpointIndex];
        const checkpointRunEnd = checkpoints.insertionRunEnds[checkpointIndex];
        const isCheckpointedRun = checkpointRunStart !== NO_INSERTION_RUN
          && checkpointRunEnd !== NO_INSERTION_RUN
          && alignmentCol >= checkpointRunStart
          && alignmentCol < checkpointRunEnd;
        const runStart = isCheckpointedRun ? checkpointRunStart : alignmentCol;
        let runEnd = isCheckpointedRun ? checkpointRunEnd : alignmentCol + 1;
        if (!isCheckpointedRun) {
          const nextCheckpointIndex = checkpointForAlignmentCol(
            Math.min(length - 1, alignmentCol + stride),
          );
          const nextRunStart = checkpoints.insertionRunStarts[nextCheckpointIndex];
          const nextRunEnd = checkpoints.insertionRunEnds[nextCheckpointIndex];
          if (nextRunStart === alignmentCol && nextRunEnd !== NO_INSERTION_RUN) {
            runEnd = nextRunEnd;
          } else {
            while (runEnd < length && alignment.alignedTemplate[runEnd] === "-") runEnd++;
          }
        }
        const runLength = Math.max(1, runEnd - runStart);
        const boundaryCol = Math.max(0, templatePos - alignment.templateStart);
        const templateSpan = Math.max(1, alignment.templateEnd - alignment.templateStart + 1);
        const bandWidth = Math.min(0.82, Math.max(0.46, runLength * 0.24));
        const bandStart = Math.max(0, Math.min(templateSpan - bandWidth, boundaryCol - bandWidth / 2));
        const cellWidth = bandWidth / runLength;

        const firstRunIndex = alignmentCol - runStart;
        const remainingRunCells = runEnd - alignmentCol;
        const sampleCount = windowed
          ? Math.min(remainingRunCells, ALIGNED_CELL_MAX_WINDOW_INSERTION_CELLS)
          : remainingRunCells;
        for (let sampleIndex = 0; sampleIndex < sampleCount; sampleIndex++) {
          const relativeIndex = windowed && remainingRunCells > sampleCount
            ? Math.floor((sampleIndex * remainingRunCells) / sampleCount)
            : sampleIndex;
          const runIndex = firstRunIndex + relativeIndex;
          const currentAlignmentCol = runStart + runIndex;
          if (currentAlignmentCol >= endAlignmentCol) return;
          const displayLeftCol = bandStart + runIndex * cellWidth;
          if (currentAlignmentCol >= startAlignmentCol) {
            if (endDisplayCol !== null && displayLeftCol >= endDisplayCol + 1) return;
            if (startDisplayCol === null || displayLeftCol + cellWidth >= startDisplayCol - 1) {
              cell.templatePos = -1;
              cell.alignmentCol = currentAlignmentCol;
              cell.readIndex = readIndex + relativeIndex;
              cell.displayLeftCol = displayLeftCol;
              cell.displayCenterCol = displayLeftCol + cellWidth / 2;
              cell.displayWidthCol = cellWidth;
              cell.insertionBoundaryCol = boundaryCol;
              cell.readBase = alignment.alignedRead[currentAlignmentCol]?.toUpperCase() ?? "?";
              cell.quality = qualityAt(readIndex + relativeIndex);
              cell.isMismatch = false;
              cell.isGap = false;
              cell.isInsert = true;
              visitor(cell);
            }
          }
        }
        readIndex += remainingRunCells;
        alignmentCol = runEnd;
        continue;
      }

      const displayLeftCol = Math.max(0, templatePos - alignment.templateStart);
      if (endDisplayCol !== null && displayLeftCol >= endDisplayCol + 1) return;
      if (alignmentCol >= startAlignmentCol
        && (startDisplayCol === null || displayLeftCol + 1 >= startDisplayCol - 1)) {
        while ((mismatchPositions[mismatchIndex] ?? Number.POSITIVE_INFINITY) < templatePos) {
          mismatchIndex++;
        }
        const isGap = r === "-";
        cell.templatePos = templatePos;
        cell.alignmentCol = alignmentCol;
        cell.readIndex = isGap ? -1 : readIndex;
        cell.displayLeftCol = displayLeftCol;
        cell.displayCenterCol = displayLeftCol + 0.5;
        cell.displayWidthCol = 1;
        cell.insertionBoundaryCol = null;
        cell.readBase = isGap ? "-" : r;
        cell.quality = isGap ? -1 : qualityAt(readIndex);
        cell.isMismatch = !isGap && mismatchPositions[mismatchIndex] === templatePos;
        cell.isGap = isGap;
        cell.isInsert = false;
        visitor(cell);
      }
      if (r !== "-") readIndex++;
      templatePos++;
      alignmentCol++;
    }
  };

  return {
    length,
    checkpointCount,
    checkpointStride: stride,
    retainedByteLength,
    visit(visitor, rawStartAlignmentCol = 0, rawEndAlignmentCol = length): void {
      const startAlignmentCol = Math.max(0, Math.min(length, Math.floor(rawStartAlignmentCol)));
      const endAlignmentCol = Math.max(startAlignmentCol, Math.min(length, Math.ceil(rawEndAlignmentCol)));
      if (endAlignmentCol <= startAlignmentCol || length === 0) return;
      scan(
        checkpointForAlignmentCol(startAlignmentCol),
        startAlignmentCol,
        endAlignmentCol,
        null,
        null,
        false,
        visitor,
      );
    },
    visitDisplayWindow(rawStartDisplayCol, rawEndDisplayCol, visitor): void {
      const startDisplayCol = Math.max(0, Number.isFinite(rawStartDisplayCol) ? rawStartDisplayCol : 0);
      const endDisplayCol = Math.max(
        startDisplayCol,
        Number.isFinite(rawEndDisplayCol) ? rawEndDisplayCol : startDisplayCol,
      );
      if (endDisplayCol <= startDisplayCol || length === 0) return;
      scan(
        checkpointForDisplayCol(startDisplayCol),
        0,
        length,
        startDisplayCol,
        endDisplayCol,
        true,
        visitor,
      );
    },
    cellAtAlignmentCol(rawAlignmentCol): AlignedCell | undefined {
      const alignmentCol = Math.floor(rawAlignmentCol);
      if (!Number.isFinite(alignmentCol) || alignmentCol < 0 || alignmentCol >= length) return undefined;
      let snapshot: AlignedCell | undefined;
      scan(
        checkpointForAlignmentCol(alignmentCol),
        alignmentCol,
        alignmentCol + 1,
        null,
        null,
        false,
        (cell) => { snapshot = { ...cell }; },
      );
      return snapshot;
    },
  };
}

/** Lazy source for an unaligned raw read shown in a canvas lane. */
export function createUnalignedCellSource(
  sequence: string,
  quality: readonly number[],
): AlignedCellSource {
  const length = sequence.length;
  const visitRange = (
    rawStart: number,
    rawEnd: number,
    visitor: (cell: Readonly<AlignedCell>) => void,
  ): void => {
    const start = Math.max(0, Math.min(length, Math.floor(rawStart)));
    const end = Math.max(start, Math.min(length, Math.ceil(rawEnd)));
    const cell: AlignedCell = {
      templatePos: -1,
      alignmentCol: 0,
      readIndex: 0,
      displayLeftCol: 0,
      displayCenterCol: 0.5,
      displayWidthCol: 1,
      insertionBoundaryCol: null,
      readBase: "?",
      quality: -1,
      isMismatch: false,
      isGap: false,
      isInsert: false,
    };
    for (let index = start; index < end; index++) {
      cell.alignmentCol = index;
      cell.readIndex = index;
      cell.displayLeftCol = index;
      cell.displayCenterCol = index + 0.5;
      cell.readBase = sequence[index]?.toUpperCase() ?? "?";
      cell.quality = quality[index] ?? -1;
      visitor(cell);
    }
  };

  return {
    length,
    checkpointCount: 0,
    checkpointStride: 1,
    retainedByteLength: 0,
    visit(visitor, startAlignmentCol = 0, endAlignmentCol = length): void {
      visitRange(startAlignmentCol, endAlignmentCol, visitor);
    },
    visitDisplayWindow(startDisplayCol, endDisplayCol, visitor): void {
      visitRange(
        Math.max(0, Math.floor(startDisplayCol - 1)),
        Math.min(length, Math.ceil(endDisplayCol + 1)),
        visitor,
      );
    },
    cellAtAlignmentCol(rawAlignmentCol): AlignedCell | undefined {
      const alignmentCol = Math.floor(rawAlignmentCol);
      if (!Number.isFinite(alignmentCol) || alignmentCol < 0 || alignmentCol >= length) return undefined;
      let snapshot: AlignedCell | undefined;
      visitRange(alignmentCol, alignmentCol + 1, (cell) => { snapshot = { ...cell }; });
      return snapshot;
    },
  };
}

/**
 * Expand an alignment into a flat array of AlignedCell objects, one per
 * alignment column. Callers iterate this array to render base cells.
 */
export function buildAlignedCells(
  alignment: SangerAlignmentResult,
  quality: number[],
): AlignedCell[] {
  if (isOriginSpanningAlignment(alignment)) {
    const source = createAlignedCellSource(alignment, quality);
    const cells: AlignedCell[] = [];
    source.visit((cell) => cells.push({ ...cell }));
    return cells;
  }
  const mismatchSet = new Set(alignment.mismatchPositions);
  const cells: AlignedCell[] = [];

  let templatePos = alignment.templateStart;
  // readStart is 1-based in the oriented read used by Smith-Waterman.
  // Keeping readIndex absolute in that oriented sequence makes local and
  // reverse alignments use the correct quality/trace coordinate.
  let readIdx = Math.max(0, (alignment.readStart ?? 1) - 1);
  const qualityAt = (orientedReadIdx: number): number => {
    const qualityIdx = alignment.readReversed
      ? quality.length - 1 - orientedReadIdx
      : orientedReadIdx;
    return quality[qualityIdx] ?? -1;
  };

  for (let i = 0; i < alignment.alignedTemplate.length;) {
    const t = alignment.alignedTemplate[i].toUpperCase();
    const r = alignment.alignedRead[i].toUpperCase();

    if (t === "-") {
      // Insertion in read — no template position is consumed. Keep the run in
      // a compact fractional band around the template boundary instead of
      // allowing it to shift every downstream visual coordinate.
      let runEnd = i + 1;
      while (runEnd < alignment.alignedTemplate.length && alignment.alignedTemplate[runEnd] === "-") {
        runEnd++;
      }
      const runLength = Math.max(1, runEnd - i);
      const boundaryCol = Math.max(0, templatePos - alignment.templateStart);
      const templateSpan = Math.max(1, alignment.templateEnd - alignment.templateStart + 1);
      const bandWidth = Math.min(0.82, Math.max(0.46, runLength * 0.24));
      const bandStart = Math.max(0, Math.min(templateSpan - bandWidth, boundaryCol - bandWidth / 2));
      const cellWidth = bandWidth / runLength;

      for (let runIndex = 0; runIndex < runLength; runIndex++) {
        const alignmentCol = i + runIndex;
        const readBase = alignment.alignedRead[alignmentCol].toUpperCase();
        const displayLeftCol = bandStart + runIndex * cellWidth;
        cells.push({
          templatePos: -1,
          alignmentCol,
          readIndex: readIdx,
          displayLeftCol,
          displayCenterCol: displayLeftCol + cellWidth / 2,
          displayWidthCol: cellWidth,
          insertionBoundaryCol: boundaryCol,
          readBase,
          quality: qualityAt(readIdx),
          isMismatch: false,
          isGap: false,
          isInsert: true,
        });
        readIdx++;
      }
      i = runEnd;
      continue;
    } else if (r === "-") {
      // Deletion in read — template position advances, no read base.
      const displayLeftCol = Math.max(0, templatePos - alignment.templateStart);
      cells.push({
        templatePos,
        alignmentCol: i,
        readIndex: -1,
        displayLeftCol,
        displayCenterCol: displayLeftCol + 0.5,
        displayWidthCol: 1,
        insertionBoundaryCol: null,
        readBase:    "-",
        quality:     -1,
        isMismatch:  false,
        isGap:       true,
        isInsert:    false,
      });
      templatePos++;
    } else {
      // Aligned pair.
      const displayLeftCol = Math.max(0, templatePos - alignment.templateStart);
      cells.push({
        templatePos,
        alignmentCol: i,
        readIndex: readIdx,
        displayLeftCol,
        displayCenterCol: displayLeftCol + 0.5,
        displayWidthCol: 1,
        insertionBoundaryCol: null,
        readBase:    r,
        quality:     qualityAt(readIdx),
        isMismatch:  mismatchSet.has(templatePos),
        isGap:       false,
        isInsert:    false,
      });
      templatePos++;
      readIdx++;
    }
    i++;
  }

  return cells;
}

/**
 * Map an absolute index in the oriented sequence used by the aligner back to
 * the raw chromatogram/base-call index. Raw sequence/quality arrays are never
 * reversed; `readReversed` is the sole orientation transform.
 */
export function orientedReadIndexToRawIndex(
  alignment: Pick<SangerAlignmentResult, "readReversed">,
  orientedReadIndex: number,
  trimmedSequenceLength: number,
  traceLeftTrim: number,
): number {
  const trimmedIndex = alignment.readReversed
    ? trimmedSequenceLength - 1 - orientedReadIndex
    : orientedReadIndex;
  return traceLeftTrim + trimmedIndex;
}

/**
 * Number of columns occupied by an aligned read in the shared template grid.
 * Insertions deliberately do not increase this width.
 */
export function alignedDisplaySpanColumns(alignment: SangerAlignmentResult): number {
  if (alignment.templateStart <= 0 || alignment.templateEnd < alignment.templateStart) return 0;
  if (isOriginSpanningAlignment(alignment)) return alignment.circularReferenceLength!;
  return alignment.templateEnd - alignment.templateStart + 1;
}

// ─────────────────────────────────────────────────────────────────────────────
// Sidebar metadata formatting helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Format a pairwise identity fraction (0–1) as "P.PP%" — always 2 decimal
 * places. Never strips a trailing zero (0.9947 → "99.47%").
 */
export function formatIdentityPct(identity: number): string {
  return `${(identity * 100).toFixed(2)}%`;
}

/**
 * CSS color variant for a pairwise identity value.
 * ≥0.99 → "green", 0.95–0.99 → "yellow", <0.95 → "red".
 */
export function identityColorVariant(identity: number): "green" | "yellow" | "red" {
  if (identity >= 0.99) return "green";
  if (identity >= 0.95) return "yellow";
  return "red";
}

/**
 * Whether an alignment covers enough of its read to support confirmation.
 * Results created before coverage metadata was introduced remain displayable,
 * but all current aligner results carry the explicit boolean.
 */
export function hasSufficientReadCoverage(alignment: SangerAlignmentResult): boolean {
  if (typeof alignment.coverageSufficient === "boolean") {
    return alignment.coverageSufficient;
  }
  return true;
}

/** Pairwise identity must never render green when read coverage is insufficient. */
export function alignmentIdentityColorVariant(
  alignment: SangerAlignmentResult,
): "green" | "yellow" | "red" {
  if (!hasSufficientReadCoverage(alignment)) return "red";
  return identityColorVariant(alignment.pairwiseIdentity);
}

/** Coverage is confirmatory only for an accepted alignment. */
export function alignmentCoverageColorVariant(
  alignment: SangerAlignmentResult,
): "green" | "yellow" | "red" {
  const confidence = alignmentConfidence(alignment);
  if (confidence === "unaligned") return "red";
  if (confidence === "weak") return "yellow";
  return hasSufficientReadCoverage(alignment) ? "green" : "red";
}

export function formatReadCoveragePct(alignment: SangerAlignmentResult): string {
  const coverage = Number.isFinite(alignment.readCoverage)
    ? Math.max(0, Math.min(1, alignment.readCoverage))
    : 0;
  return `${(coverage * 100).toFixed(1)}%`;
}

/**
 * CSS color variant for a mismatch count.
 * 0 → "green", 1–5 → "yellow", 6+ → "red".
 */
export function mismatchColorVariant(mm: number): "green" | "yellow" | "red" {
  if (mm === 0) return "green";
  if (mm <= 5)  return "yellow";
  return "red";
}

// ─────────────────────────────────────────────────────────────────────────────
// Feature strip assignment
// ─────────────────────────────────────────────────────────────────────────────

export interface FeatureStripResult {
  /** Strip index (0-based) for each feature, capped at FEATURE_MAX_STRIPS - 1. */
  stripMap: Map<SangerTemplateFeature, number>;
  /** Number of unique strips actually used (1–FEATURE_MAX_STRIPS). */
  stripCount: number;
  /** Features that overflowed beyond strip cap, grouped by first overflow position. */
  overflowFeatures: SangerTemplateFeature[];
}

interface FeatureCoordinateInterval {
  start: number;
  end: number;
}

/**
 * Convert an inclusive feature location into the rendered intervals used for
 * collision testing.  A wrapped circular feature (start > end) occupies the
 * tail [start..templateEnd] and head [1..end].  The lane helper deliberately
 * does not require a template length: every valid feature coordinate is below
 * the largest real template coordinate, so a safe upper sentinel preserves
 * overlap semantics for the tail segment without changing the public call
 * signature used by existing Sanger views.
 */
function featureCoordinateIntervals(feature: SangerTemplateFeature): FeatureCoordinateInterval[] {
  if (!Number.isSafeInteger(feature.start) || !Number.isSafeInteger(feature.end)) return [];
  if (feature.start < 1 || feature.end < 1) return [];
  if (feature.start <= feature.end) return [{ start: feature.start, end: feature.end }];
  return [
    { start: feature.start, end: Number.MAX_SAFE_INTEGER },
    { start: 1, end: feature.end },
  ];
}

function featureCoordinatesOverlap(
  left: SangerTemplateFeature,
  right: SangerTemplateFeature,
): boolean {
  const leftIntervals = featureCoordinateIntervals(left);
  const rightIntervals = featureCoordinateIntervals(right);
  return leftIntervals.some((a) => rightIntervals.some((b) => a.start <= b.end && b.start <= a.end));
}

/**
 * Greedy strip assignment: iterate features sorted by start position, place
 * each on the lowest strip that has no rendered-segment overlap with an
 * already-placed feature.  This is also correct for circular origin-wrapping
 * features, whose two split bars may overlap a later feature on either side
 * of the origin.  Caps at FEATURE_MAX_STRIPS strips; features beyond cap go
 * on the last strip and are also recorded in overflowFeatures.
 */
export function assignFeatureStrips(features: SangerTemplateFeature[]): FeatureStripResult {
  const sorted = [...features].sort((a, b) => a.start - b.start || a.end - b.end);
  const stripMap = new Map<SangerTemplateFeature, number>();
  // Keep the placed features rather than only their raw end coordinates.  Raw
  // start/end ordering cannot represent a feature that crosses the circular
  // origin: e.g. 90..10 overlaps 95..99 even though 95 > raw end 10.
  const stripFeatures: SangerTemplateFeature[][] = [];
  const overflowFeatures: SangerTemplateFeature[] = [];

  for (const feat of sorted) {
    let placed = false;
    for (let s = 0; s < stripFeatures.length; s++) {
      if (!stripFeatures[s].some((existing) => featureCoordinatesOverlap(existing, feat))) {
        stripMap.set(feat, s);
        stripFeatures[s].push(feat);
        placed = true;
        break;
      }
    }
    if (!placed) {
      const newStrip = stripFeatures.length;
      if (newStrip < FEATURE_MAX_STRIPS) {
        stripMap.set(feat, newStrip);
        stripFeatures.push([feat]);
      } else {
        // Overflow: place on last strip, flag as overflow
        const lastStrip = FEATURE_MAX_STRIPS - 1;
        stripMap.set(feat, lastStrip);
        stripFeatures[lastStrip].push(feat);
        overflowFeatures.push(feat);
      }
    }
  }

  const stripCount = Math.min(Math.max(stripFeatures.length, 1), FEATURE_MAX_STRIPS);
  return { stripMap, stripCount, overflowFeatures };
}

/**
 * Compute the pixel height of the feature lane given the number of strips used.
 * 1 strip → 22px, 2 strips → 42px, 3 strips → 62px.
 */
export function featureLaneHeight(stripCount: number): number {
  const n = Math.max(1, Math.min(stripCount, FEATURE_MAX_STRIPS));
  return n * FEATURE_STRIP_HEIGHT + (n - 1) * FEATURE_STRIP_GAP + FEATURE_STRIP_GAP * 2;
}
