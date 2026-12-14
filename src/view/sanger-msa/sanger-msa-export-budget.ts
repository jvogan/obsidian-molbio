/**
 * Pure work/output budgets for Sanger/MSA raster and vector snapshots.
 *
 * Canvas dimension limits alone are insufficient: a 16,000 px-wide canvas
 * with hundreds of read rows can still reserve hundreds of MiB. Likewise SVG
 * has no browser dimension clamp, but one rect+text pair per accepted base can
 * create a multi-gigabyte JavaScript string. These plans reject or truncate
 * before either allocation begins.
 */

export const SANGER_MSA_SNAPSHOT_CELL_PX = 14;
export const SANGER_MSA_SNAPSHOT_NAME_WIDTH_PX = 160;
export const SANGER_MSA_SNAPSHOT_RIGHT_PAD_PX = SANGER_MSA_SNAPSHOT_CELL_PX * 3;
export const SANGER_MSA_SNAPSHOT_ROW_HEIGHT_PX = 22;
export const SANGER_MSA_SNAPSHOT_RULER_HEIGHT_PX = 20;
export const SANGER_MSA_SNAPSHOT_BOTTOM_PAD_PX = 8;

export const SANGER_MSA_PNG_MAX_WIDTH_PX = 16_000;
export const SANGER_MSA_PNG_MAX_HEIGHT_PX = 8_192;
export const SANGER_MSA_PNG_MAX_PIXELS = 16_000_000;
export const SANGER_MSA_PNG_MAX_RAW_BYTES = SANGER_MSA_PNG_MAX_PIXELS * 4;
export const SANGER_MSA_PNG_MAX_BASE_CELLS = 250_000;

/** Two SVG elements are emitted per base cell; this holds the element count below ~2M. */
export const SANGER_MSA_SVG_MAX_BASE_CELLS = 900_000;
export const SANGER_MSA_SVG_MAX_ESTIMATED_BYTES = 64 * 1024 * 1024;
export const SANGER_MSA_SVG_MAX_VIEWBOX_PIXELS = 256_000_000;
export const SANGER_MSA_SVG_TRUNCATION_BANNER_HEIGHT_PX = 24;

/** Clipboard recovery grids can multiply a sparse template by every row. */
export const SANGER_MSA_COORDINATE_TEXT_MAX_CELLS = 6_000_000;
export const SANGER_MSA_COORDINATE_TEXT_MAX_ESTIMATED_BYTES = 16 * 1024 * 1024;
export const SANGER_MSA_COORDINATE_TEXT_MAX_WORKING_BYTES = 64 * 1024 * 1024;
/** Matches the viewer's tested 5 Mbp accepted sequence/alignment envelope. */
export const SANGER_MSA_COORDINATE_ANALYSIS_MAX_TEMPLATE_COLUMNS = 5_000_000;
const SANGER_MSA_COORDINATE_TEXT_LINE_WIDTH = 60;
const SANGER_MSA_COORDINATE_TEXT_JS_BYTES_PER_CHAR = 2;
const SANGER_MSA_COORDINATE_TEXT_ROW_OVERHEAD_BYTES = 2_048;
const SANGER_MSA_COORDINATE_TEXT_LINE_OVERHEAD_BYTES = 128;
const CLUSTAL_HEADER = "CLUSTAL W (1.82) multiple sequence alignment";
const CLUSTAL_NAME_AND_SEPARATOR_CHARS = 21;

/**
 * Conservative output + JavaScript working-set allowance for one SVG base
 * rect/glyph pair. The emitted UTF-8 is smaller, but V8 may retain two-byte
 * strings plus per-part overhead until `parts.join("")` completes.
 */
const SVG_BYTES_PER_BASE_CELL = 512;
/** Conservative serialized bytes for a ruler tick + label. */
const SVG_BYTES_PER_RULER_TICK = 150;
const SVG_FIXED_AND_ROW_BYTES = 1_024;

function safeInteger(value: number): number {
  return Math.max(0, Math.floor(Number.isFinite(value) ? value : 0));
}

function safeProduct(left: number, right: number): number {
  if (left <= 0 || right <= 0) return 0;
  if (left > Number.MAX_SAFE_INTEGER / right) return Number.MAX_SAFE_INTEGER;
  return left * right;
}

function cappedBigInt(value: bigint): number {
  const maximum = BigInt(Number.MAX_SAFE_INTEGER);
  return value > maximum ? Number.MAX_SAFE_INTEGER : Number(value);
}

function exactInteger(value: number): bigint {
  return BigInt(safeInteger(value));
}

function commaExactInteger(value: string): string {
  return value.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function exactBytesLabel(exact: string, capped: number): string {
  const human = capped >= Number.MAX_SAFE_INTEGER
    ? "above the largest supported value"
    : `${(capped / 1024 / 1024).toFixed(1)} MiB`;
  return `${commaExactInteger(exact)} bytes (${human})`;
}

export type SangerMsaCoordinateTextFormat = "aligned-fasta" | "clustal";

export interface SangerMsaCoordinateTextPlan {
  allowed: boolean;
  format: SangerMsaCoordinateTextFormat;
  rowCount: number;
  coordinateColumns: number;
  requestedCells: number;
  requestedCellsExact: string;
  estimatedTextBytes: number;
  estimatedTextBytesExact: string;
  estimatedWorkingBytes: number;
  estimatedWorkingBytesExact: string;
  /** Retained coordinate-analysis storage included in the working-set total. */
  analysisWorkingBytes: number;
  /** True when analysis stopped at a sufficient lower bound rather than the final grid. */
  dimensionsAreLowerBounds: boolean;
  reasons: string[];
}

/**
 * Pure clipboard-grid preflight. BigInt keeps refusal diagnostics exact even
 * for hostile numeric inputs; number fields saturate instead of overflowing.
 * `headerCharacters` is the sum of FASTA header text, excluding `>`/newlines.
 */
export function planSangerMsaCoordinateTextExport(args: {
  format: SangerMsaCoordinateTextFormat;
  rowCount: number;
  coordinateColumns: number;
  headerCharacters?: number;
  analysisWorkingBytes?: number;
}): SangerMsaCoordinateTextPlan {
  const rowCount = safeInteger(args.rowCount);
  const coordinateColumns = safeInteger(args.coordinateColumns);
  const headerCharacters = safeInteger(args.headerCharacters ?? 0);
  const analysisWorkingBytes = safeInteger(args.analysisWorkingBytes ?? 0);
  const rowsBig = exactInteger(rowCount);
  const columnsBig = exactInteger(coordinateColumns);
  const cellsBig = rowsBig * columnsBig;
  const sequenceLineCount = coordinateColumns > 0
    ? Math.ceil(coordinateColumns / SANGER_MSA_COORDINATE_TEXT_LINE_WIDTH)
    : 0;
  const sequenceLinesBig = exactInteger(sequenceLineCount);

  let textCharactersBig: bigint;
  let lineCountBig: bigint;
  if (args.format === "aligned-fasta") {
    // Each row has one `>header`, wrapped sequence lines, and records are
    // separated by the final join newline used by the production builder.
    const headerLineCharacters = rowsBig + exactInteger(headerCharacters);
    const internalNewlines = rowsBig * sequenceLinesBig;
    const recordJoinNewlines = rowsBig > 0n ? rowsBig - 1n : 0n;
    textCharactersBig = headerLineCharacters + cellsBig + internalNewlines + recordJoinNewlines;
    lineCountBig = rowsBig * (1n + sequenceLinesBig);
  } else {
    const blockCountBig = sequenceLinesBig;
    const hasConservation = rowsBig > 1n;
    const clustalLineCharacters = cellsBig + (hasConservation ? columnsBig : 0n)
      + blockCountBig * (rowsBig + (hasConservation ? 1n : 0n)) * BigInt(CLUSTAL_NAME_AND_SEPARATOR_CHARS);
    lineCountBig = 2n + blockCountBig * (rowsBig + (hasConservation ? 2n : 1n));
    const newlines = lineCountBig > 0n ? lineCountBig - 1n : 0n;
    textCharactersBig = BigInt(CLUSTAL_HEADER.length) + clustalLineCharacters + newlines;
  }

  const estimatedTextBytesBig = textCharactersBig
    * BigInt(SANGER_MSA_COORDINATE_TEXT_JS_BYTES_PER_CHAR);
  // Grid rows coexist with the final joined clipboard string. Line/row object
  // allowances cover chunk arrays, names, and temporary join bookkeeping.
  const estimatedWorkingBytesBig = estimatedTextBytesBig * 2n
    + cellsBig * BigInt(SANGER_MSA_COORDINATE_TEXT_JS_BYTES_PER_CHAR)
    + rowsBig * BigInt(SANGER_MSA_COORDINATE_TEXT_ROW_OVERHEAD_BYTES)
    + lineCountBig * BigInt(SANGER_MSA_COORDINATE_TEXT_LINE_OVERHEAD_BYTES)
    + exactInteger(analysisWorkingBytes);
  const requestedCells = cappedBigInt(cellsBig);
  const estimatedTextBytes = cappedBigInt(estimatedTextBytesBig);
  const estimatedWorkingBytes = cappedBigInt(estimatedWorkingBytesBig);
  const reasons: string[] = [];
  if (cellsBig > BigInt(SANGER_MSA_COORDINATE_TEXT_MAX_CELLS)) {
    reasons.push(
      `${commaExactInteger(cellsBig.toString())} cells exceeds the ${SANGER_MSA_COORDINATE_TEXT_MAX_CELLS.toLocaleString()}-cell clipboard grid limit`,
    );
  }
  if (estimatedTextBytesBig > BigInt(SANGER_MSA_COORDINATE_TEXT_MAX_ESTIMATED_BYTES)) {
    reasons.push(
      `estimated text ${exactBytesLabel(estimatedTextBytesBig.toString(), estimatedTextBytes)} exceeds the ${(SANGER_MSA_COORDINATE_TEXT_MAX_ESTIMATED_BYTES / 1024 / 1024).toFixed(0)} MiB clipboard text limit`,
    );
  }
  if (estimatedWorkingBytesBig > BigInt(SANGER_MSA_COORDINATE_TEXT_MAX_WORKING_BYTES)) {
    reasons.push(
      `estimated memory ${exactBytesLabel(estimatedWorkingBytesBig.toString(), estimatedWorkingBytes)} exceeds the ${(SANGER_MSA_COORDINATE_TEXT_MAX_WORKING_BYTES / 1024 / 1024).toFixed(0)} MiB clipboard memory limit`,
    );
  }
  return {
    allowed: reasons.length === 0,
    format: args.format,
    rowCount,
    coordinateColumns,
    requestedCells,
    requestedCellsExact: cellsBig.toString(),
    estimatedTextBytes,
    estimatedTextBytesExact: estimatedTextBytesBig.toString(),
    estimatedWorkingBytes,
    estimatedWorkingBytesExact: estimatedWorkingBytesBig.toString(),
    analysisWorkingBytes,
    dimensionsAreLowerBounds: false,
    reasons,
  };
}

export function formatSangerMsaCoordinateTextRefusal(
  plan: SangerMsaCoordinateTextPlan,
): string {
  const label = plan.format === "aligned-fasta"
    ? "Full-coordinate aligned FASTA copy"
    : "Full-coordinate Clustal copy";
  const rowsLabel = `${plan.rowCount.toLocaleString()} row${plan.rowCount === 1 ? "" : "s"}`;
  const dimensions = plan.dimensionsAreLowerBounds
    ? `at least ${rowsLabel} × at least ${plan.coordinateColumns.toLocaleString()} columns = at least ${commaExactInteger(plan.requestedCellsExact)} cells`
    : `${rowsLabel} × ${plan.coordinateColumns.toLocaleString()} columns = ${commaExactInteger(plan.requestedCellsExact)} cells`;
  return `${label} is too large: ${dimensions}; ${plan.reasons.join("; ")}. “Copy visible reads as raw FASTA” remains available and preserves every visible read without claiming alignment.`;
}

export type SangerMsaCoordinateTextGateResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: string };

/** Run a coordinate-string builder only after the pure plan has allowed it. */
export function runSangerMsaCoordinateTextExport<T>(
  plan: SangerMsaCoordinateTextPlan,
  builder: () => T,
): SangerMsaCoordinateTextGateResult<T> {
  if (!plan.allowed) {
    return { ok: false, reason: formatSangerMsaCoordinateTextRefusal(plan) };
  }
  try {
    return { ok: true, value: builder() };
  } catch (error) {
    // The document can change while the export menu is open. Builders repeat
    // the preflight against current state; surface that newer exact refusal
    // instead of leaking an uncaught click-handler exception.
    return {
      ok: false,
      reason: error instanceof Error
        ? error.message
        : `Coordinate text export failed safely: ${String(error)}`,
    };
  }
}

export function snapshotHeightPx(baseRowCount: number): number {
  return SANGER_MSA_SNAPSHOT_RULER_HEIGHT_PX
    + safeInteger(baseRowCount) * SANGER_MSA_SNAPSHOT_ROW_HEIGHT_PX
    + SANGER_MSA_SNAPSHOT_BOTTOM_PAD_PX;
}

export function snapshotWidthPx(columnCount: number): number {
  return SANGER_MSA_SNAPSHOT_NAME_WIDTH_PX
    + safeInteger(columnCount) * SANGER_MSA_SNAPSHOT_CELL_PX
    + SANGER_MSA_SNAPSHOT_RIGHT_PAD_PX;
}

export interface SangerMsaPngPlan {
  allowed: boolean;
  reason?: string;
  canvasWidth: number;
  canvasHeight: number;
  drawableColumns: number;
  requestedColumns: number;
  truncated: boolean;
  estimatedCells: number;
  pixelCount: number;
  estimatedRawBytes: number;
}

/**
 * Plan a single bounded PNG page. Horizontal content is truncated when
 * necessary; impossible row heights are refused before canvas allocation.
 */
export function planSangerMsaPng(
  templateLength: number,
  baseRowCount: number,
): SangerMsaPngPlan {
  const requestedColumns = safeInteger(templateLength);
  const rows = Math.max(1, safeInteger(baseRowCount));
  const canvasHeight = snapshotHeightPx(rows);
  const fixedWidth = SANGER_MSA_SNAPSHOT_NAME_WIDTH_PX + SANGER_MSA_SNAPSHOT_RIGHT_PAD_PX;
  const minimumWidth = fixedWidth + (requestedColumns > 0 ? SANGER_MSA_SNAPSHOT_CELL_PX : 0);

  if (canvasHeight > SANGER_MSA_PNG_MAX_HEIGHT_PX) {
    return {
      allowed: false,
      reason: `PNG snapshot has ${rows.toLocaleString()} rows (${canvasHeight.toLocaleString()} px high); maximum is ${SANGER_MSA_PNG_MAX_HEIGHT_PX.toLocaleString()} px. Hide reads or export a smaller alignment.`,
      canvasWidth: 0,
      canvasHeight,
      drawableColumns: 0,
      requestedColumns,
      truncated: requestedColumns > 0,
      estimatedCells: 0,
      pixelCount: 0,
      estimatedRawBytes: 0,
    };
  }

  const maxWidthByPixels = Math.floor(SANGER_MSA_PNG_MAX_PIXELS / Math.max(1, canvasHeight));
  const maxWidthByRawBytes = Math.floor(
    SANGER_MSA_PNG_MAX_RAW_BYTES / 4 / Math.max(1, canvasHeight),
  );
  const maxColumnsByCells = Math.floor(SANGER_MSA_PNG_MAX_BASE_CELLS / rows);
  const maxWidthByCells = fixedWidth + maxColumnsByCells * SANGER_MSA_SNAPSHOT_CELL_PX;
  const boundedWidth = Math.min(
    snapshotWidthPx(requestedColumns),
    SANGER_MSA_PNG_MAX_WIDTH_PX,
    maxWidthByPixels,
    maxWidthByRawBytes,
    maxWidthByCells,
  );

  if (boundedWidth < minimumWidth) {
    return {
      allowed: false,
      reason: "PNG snapshot cannot fit even one alignment column within the 16 MP / 64 MiB image limit. Hide reads or export a smaller alignment.",
      canvasWidth: 0,
      canvasHeight,
      drawableColumns: 0,
      requestedColumns,
      truncated: requestedColumns > 0,
      estimatedCells: 0,
      pixelCount: 0,
      estimatedRawBytes: 0,
    };
  }

  const drawableColumns = Math.min(
    requestedColumns,
    Math.max(0, Math.floor((boundedWidth - fixedWidth) / SANGER_MSA_SNAPSHOT_CELL_PX)),
  );
  // Preserve the historical 16,000 px canvas geometry when that is the active
  // bound; drawableColumns still prevents painting into the partial tail cell.
  const canvasWidth = Math.max(minimumWidth, Math.floor(boundedWidth));
  const estimatedCells = safeProduct(rows, drawableColumns);
  const pixelCount = safeProduct(canvasWidth, canvasHeight);
  const estimatedRawBytes = safeProduct(pixelCount, 4);
  return {
    allowed: true,
    canvasWidth,
    canvasHeight,
    drawableColumns,
    requestedColumns,
    truncated: drawableColumns < requestedColumns,
    estimatedCells,
    pixelCount,
    estimatedRawBytes,
  };
}

export interface SangerMsaSvgPlan {
  allowed: boolean;
  reasons: string[];
  requestedColumns: number;
  drawableColumns: number;
  truncated: boolean;
  width: number;
  height: number;
  baseRowCount: number;
  requestedCells: number;
  estimatedCells: number;
  viewBoxPixels: number;
  estimatedOutputBytes: number;
}

/**
 * Plan an SVG snapshot. Ordinary inputs remain full-length; oversized inputs
 * receive a bounded, visibly labelled prefix. `visibleReadAlignmentColumns`
 * is a conservative upper bound: gaps may reduce emitted base cells, never
 * increase them.
 */
export function planSangerMsaSvg(
  templateLength: number,
  visibleReadAlignmentColumns: readonly number[],
  includeConsensus: boolean,
): SangerMsaSvgPlan {
  const columns = safeInteger(templateLength);
  const readColumns = visibleReadAlignmentColumns.reduce(
    (sum, value) => Math.min(Number.MAX_SAFE_INTEGER, sum + safeInteger(value)),
    0,
  );
  const baseRowCount = 1 + visibleReadAlignmentColumns.length + (includeConsensus ? 1 : 0);
  const templateAndConsensusCells = safeProduct(columns, includeConsensus ? 2 : 1);
  const requestedCells = Math.min(
    Number.MAX_SAFE_INTEGER,
    templateAndConsensusCells + readColumns,
  );
  const requestedWidth = snapshotWidthPx(columns);
  const requestedHeight = snapshotHeightPx(baseRowCount);
  const requestedViewBoxPixels = safeProduct(requestedWidth, requestedHeight);
  const rulerTicks = Math.ceil(columns / 10);
  const requestedOutputBytes = Math.min(
    Number.MAX_SAFE_INTEGER,
    SVG_FIXED_AND_ROW_BYTES
      + baseRowCount * 180
      + safeProduct(requestedCells, SVG_BYTES_PER_BASE_CELL)
      + safeProduct(rulerTicks, SVG_BYTES_PER_RULER_TICK),
  );
  const reasons: string[] = [];
  if (requestedCells > SANGER_MSA_SVG_MAX_BASE_CELLS) {
    reasons.push(
      `${requestedCells.toLocaleString()} base cells exceeds the ${SANGER_MSA_SVG_MAX_BASE_CELLS.toLocaleString()}-cell image limit`,
    );
  }
  if (requestedOutputBytes > SANGER_MSA_SVG_MAX_ESTIMATED_BYTES) {
    reasons.push(
      `estimated ${(requestedOutputBytes / 1024 / 1024).toFixed(1)} MiB output exceeds the ${(SANGER_MSA_SVG_MAX_ESTIMATED_BYTES / 1024 / 1024).toFixed(0)} MiB file limit`,
    );
  }
  if (requestedViewBoxPixels > SANGER_MSA_SVG_MAX_VIEWBOX_PIXELS) {
    reasons.push(
      `${requestedViewBoxPixels.toLocaleString()} viewBox pixels exceeds the ${SANGER_MSA_SVG_MAX_VIEWBOX_PIXELS.toLocaleString()}-pixel image limit`,
    );
  }

  const truncated = reasons.length > 0;
  const renderedHeight = requestedHeight
    + (truncated ? SANGER_MSA_SVG_TRUNCATION_BANNER_HEIGHT_PX : 0);
  const fixedWidth = SANGER_MSA_SNAPSHOT_NAME_WIDTH_PX + SANGER_MSA_SNAPSHOT_RIGHT_PAD_PX;
  const maxColumnsByCells = Math.floor(
    SANGER_MSA_SVG_MAX_BASE_CELLS / Math.max(1, baseRowCount),
  );
  const availableOutputBytes = Math.max(
    0,
    SANGER_MSA_SVG_MAX_ESTIMATED_BYTES - SVG_FIXED_AND_ROW_BYTES - baseRowCount * 180,
  );
  const maxColumnsByOutput = Math.floor(
    availableOutputBytes
      / Math.max(1, baseRowCount * SVG_BYTES_PER_BASE_CELL + SVG_BYTES_PER_RULER_TICK / 10),
  );
  const maxWidthByViewBox = Math.floor(
    SANGER_MSA_SVG_MAX_VIEWBOX_PIXELS / Math.max(1, renderedHeight),
  );
  const maxColumnsByViewBox = Math.floor(
    Math.max(0, maxWidthByViewBox - fixedWidth) / SANGER_MSA_SNAPSHOT_CELL_PX,
  );
  const drawableColumns = truncated
    ? Math.min(columns, maxColumnsByCells, maxColumnsByOutput, maxColumnsByViewBox)
    : columns;
  const allowed = columns === 0 || drawableColumns >= 1;
  const width = snapshotWidthPx(drawableColumns);
  const height = renderedHeight;
  const estimatedCells = safeProduct(baseRowCount, drawableColumns);
  const viewBoxPixels = safeProduct(width, height);
  const estimatedOutputBytes = Math.min(
    Number.MAX_SAFE_INTEGER,
    SVG_FIXED_AND_ROW_BYTES
      + baseRowCount * 180
      + safeProduct(estimatedCells, SVG_BYTES_PER_BASE_CELL)
      + safeProduct(Math.ceil(drawableColumns / 10), SVG_BYTES_PER_RULER_TICK),
  );
  return {
    allowed,
    reasons,
    requestedColumns: columns,
    drawableColumns,
    truncated: drawableColumns < columns,
    width,
    height,
    baseRowCount,
    requestedCells,
    estimatedCells,
    viewBoxPixels,
    estimatedOutputBytes,
  };
}

export function formatSangerMsaSvgRefusal(plan: SangerMsaSvgPlan): string {
  return `SVG snapshot is too large: ${plan.reasons.join("; ")}. Hide reads or select a smaller range. Use “Copy full-coordinate aligned FASTA” for aligned sequences or “Copy visible reads as raw FASTA” for all visible reads. PDF includes a difference overview and consensus summary.`;
}

export function formatSangerMsaSvgTruncation(plan: SangerMsaSvgPlan): string {
  return `SVG snapshot shows the first ${plan.drawableColumns.toLocaleString()} of ${plan.requestedColumns.toLocaleString()} columns. Hide reads or select a smaller range to include every column. Use “Copy full-coordinate aligned FASTA” for aligned sequences or “Copy visible reads as raw FASTA” for all visible reads. PDF includes a difference overview and consensus summary.`;
}
