// @ts-expect-error TS5097 -- native test runner needs the runtime extension.
import { sangerPlacementLabel } from "../../plasmid/sanger-alignment-policy.ts";
// @ts-expect-error TS5097 -- native test runner needs the runtime extension.
import { computeSangerDocumentConsensus } from "../../plasmid/sanger-consensus.ts";
/**
 * sanger-msa/sanger-msa-copy.ts
 *
 * Clipboard / copy helpers for the Sanger MSA viewer.
 *
 * Drag-selecting AA pills or base cells with the mouse
 * yields newline-interleaved text like `E\n▶\nF\n▶\nE\n…` (AA letters
 * separated by strand-arrow glyphs and per-cell newlines) or
 * `G\nA\nA\nT\nT\nC…` (per-base newlines). The default browser copy
 * behaviour inserts `\n` between flex/grid children and pulls non-text
 * glyphs from chrome decorations into the clipboard.
 *
 * A `copy` event listener on the MSA root walks the selection,
 * collects only meaningful biology (AA letters, base letters, excluding
 * gaps and chrome arrows), and writes a flat string to the clipboard.
 * Multi-row selections preserve row boundaries; same-row selections
 * collapse to a single line. Strand=reverse translation lanes emit
 * N→C protein order with a `(rev) ` annotation so the user knows
 * the direction.
 *
 * Behaviour:
 *  - AA pill drag → clean AA string (no newlines, no arrows)
 *  - Base cell drag → clean nucleotide string
 *  - Cross-row selection → one line per row
 *  - Gaps `-`/`−` excluded (alignment artifact, not biology)
 *  - Reverse strand → `(rev) ` prefix, AAs in N→C order
 */

import {
  alignmentConfidence,
  type SangerAlignmentConfidence,
  type SangerMSADocument,
  type SangerRead,
// Node's native TypeScript test runner needs the runtime extension; the
// production esbuild pipeline resolves it directly.
// @ts-expect-error TS5097 -- test-runtime-compatible explicit TypeScript path.
} from "../../plasmid/sanger-msa.ts";
import {
  formatSangerMsaCoordinateTextRefusal,
  planSangerMsaCoordinateTextExport,
  SANGER_MSA_COORDINATE_ANALYSIS_MAX_TEMPLATE_COLUMNS,
  SANGER_MSA_COORDINATE_TEXT_MAX_CELLS,
  type SangerMsaCoordinateTextFormat,
  type SangerMsaCoordinateTextPlan,
// Node's native TypeScript test runner requires the runtime extension; the
// production esbuild pipeline resolves it directly.
// @ts-expect-error TS5097 -- test-runtime-compatible explicit TypeScript path.
} from "./sanger-msa-export-budget.ts";
// @ts-expect-error TS5097 -- native test runner needs the runtime extension.
import { msaColumnConservationSymbol } from "../../plasmid/msa-conservation.ts";

// ─────────────────────────────────────────────────────────────────────────────
// Pure transforms — unit-testable without a DOM
// ─────────────────────────────────────────────────────────────────────────────

export interface CopyRowDescriptor {
  /** Distinguishes translation lanes (chevron arrow chrome) from base rows. */
  kind: "translation" | "base";
  /**
   * For translation lanes: true if codons came from the reverse strand.
   * When true the AA letters are reversed so they appear in N→C protein
   * order and the line is prefixed with `(rev) `.
   */
  isReverse?: boolean;
  /** The renderer emitted codons in biological reading order. */
  codingOrder?: boolean;
  /**
   * Cells in DOM order. For base rows, includes raw cell text including
   * any gap glyphs ("-", "−") which are filtered out here. For translation
   * lanes, each entry is a single AA letter (or "*" for stop).
   */
  cells: string[];
}

/**
 * Flatten a list of row descriptors into clipboard text.
 *
 * Rules:
 *   - Within a row: concatenate cells with no separator; gaps excluded.
 *   - Across rows: join with `\n` so each row is one line.
 *   - Strand=reverse translation rows reverse the cell order and prefix
 *     with `(rev) `.
 *   - Defensively strips any stray arrow glyphs (▶ ◀) and whitespace
 *     from individual cells so a cell containing chrome decoration text
 *     (e.g. accidental nested arrow) never leaks through.
 */
export function flattenCopyRows(rows: CopyRowDescriptor[]): string {
  const lines: string[] = [];
  for (const row of rows) {
    const cleaned: string[] = [];
    for (const cell of row.cells) {
      const c = cell.replace(/[▶◀\s\u00A0]/g, "");
      if (!c) continue;
      // Gap glyphs (ASCII hyphen-minus, Unicode minus sign U+2212) are
      // alignment artifact, not biology — drop them.
      if (c === "-" || c === "−") continue;
      cleaned.push(c);
    }
    if (cleaned.length === 0) continue;

    let line: string;
    if (row.kind === "translation" && row.isReverse) {
      line = "(rev) " + (row.codingOrder ? cleaned : cleaned.reverse()).join("");
    } else {
      line = cleaned.join("");
    }
    lines.push(line);
  }
  return lines.join("\n");
}

/**
 * Build a FASTA-style multi-record string from a set of translation frames.
 *
 * `translateFn` is injected so this helper can be tested without dragging
 * the whole sanger-msa-document module into the test bundle. In production
 * we pass `translateTemplate` from sanger-msa-document.
 *
 * Output:
 *   >name [frame +1]
 *   AAA…
 *   >name [frame +2]
 *   AAA…
 *   ...
 */
export function buildTranslationFasta(
  name: string,
  seq: string,
  frames: ReadonlyArray<1 | 2 | 3 | -1 | -2 | -3>,
  translateFn: (
    seq: string,
    frame: 1 | 2 | 3 | -1 | -2 | -3,
  ) => ReadonlyArray<{ aa: string }>,
): string {
  const lines: string[] = [];
  for (const f of frames) {
    const codons = translateFn(seq, f);
    const aaStr = codons.map((c) => c.aa).join("");
    const label = f > 0 ? `+${f}` : `${f}`;
    lines.push(`>${name} [frame ${label}]`);
    lines.push(aaStr);
  }
  return lines.join("\n");
}

// ─────────────────────────────────────────────────────────────────────────────
// Full-coordinate alignment recovery exports
// ─────────────────────────────────────────────────────────────────────────────

type SangerCoordinateDocument = Pick<SangerMSADocument, "template" | "reads" | "differenceDecisions">
  & Partial<Pick<SangerMSADocument, "options">>;

export interface SangerFullCoordinateAlignmentRow {
  /** Original display name, retained for Clustal labels. */
  name: string;
  /** Truthful FASTA header including placement status. */
  fastaHeader: string;
  /** Sequence on the one shared alignment grid. */
  sequence: string;
  kind: "template" | "consensus" | "aligned-read";
  /** Explicit on read rows so downstream formats cannot imply acceptance. */
  alignmentConfidence?: SangerAlignmentConfidence;
}

export interface SangerFullCoordinateAlignment {
  rows: SangerFullCoordinateAlignmentRow[];
  /** Template bases plus the canonical insertion columns between them. */
  coordinateColumns: number;
  /** Visible reads omitted because no truthful template placement exists. */
  omittedUnalignedReadCount: number;
  /** Structurally placeable weak candidates retained with explicit labels. */
  weakPlacedReadCount: number;
}

interface CoordinatePlacement {
  read: SangerRead;
  templateEnd: number;
  circularReferenceLength: number | null;
  hasInsertion: boolean;
  confidence: Exclude<SangerAlignmentConfidence, "unaligned">;
}

interface CoordinateGridAnalysis {
  /** Original source string; bases are normalized one cell at a time when built. */
  templateSequence: string;
  templateLength: number;
  aligned: CoordinatePlacement[];
  omittedUnalignedReadCount: number;
  insertionWidths: Uint32Array | null;
  coordinateColumns: number;
  fastaHeaderCharacters: number;
  analysisWorkingBytes: number;
  analysisComplete: boolean;
  placementCountsAreExact: boolean;
  analysisStopReason?: string;
  insertionRunsScanned: number;
  insertionBoundaryUpdates: number;
}

function cleanHeader(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim() || "unnamed";
}

function coordinatePlacementEvidence(placement: CoordinatePlacement): string {
  const { read } = placement;
  const identity = Math.max(0, Math.min(1, read.alignment.pairwiseIdentity));
  const coverage = Number.isFinite(read.alignment.readCoverage)
    ? Math.max(0, Math.min(1, read.alignment.readCoverage))
    : 0;
  return [
    `confidence=${placement.confidence}`,
    ...(read.alignment.placement ? [sangerPlacementLabel(read.alignment.placement, read.alignment.circularReferenceLength)] : []),
    `identity=${(identity * 100).toFixed(2)}%`,
    `read-coverage=${(coverage * 100).toFixed(1)}%`,
    placement.circularReferenceLength && placement.templateEnd > placement.circularReferenceLength
      ? `aligned ${read.alignment.templateStart}..${placement.circularReferenceLength} and 1..${placement.templateEnd % placement.circularReferenceLength}`
      : `aligned ${read.alignment.templateStart}..${placement.templateEnd}`,
    "full-coordinate grid",
  ].join("; ");
}

function coordinatePlacementForRead(
  read: SangerRead,
  templateLength: number,
  topology: SangerMSADocument["template"]["topology"],
): CoordinatePlacement | null {
  const alignment = read.alignment;
  const circularReferenceLength = topology === "circular"
    && alignment.circularReferenceLength === templateLength
    ? templateLength : null;
  const confidence = alignmentConfidence(alignment);
  if (
    confidence === "unaligned"
    ||
    alignment.templateStart < 1
    || alignment.templateStart > templateLength
    || alignment.alignedTemplate.length === 0
    || alignment.alignedTemplate.length !== alignment.alignedRead.length
  ) {
    return null;
  }
  let templateBases = 0;
  let hasInsertion = false;
  for (const base of alignment.alignedTemplate) {
    if (base !== "-") templateBases++;
    else hasInsertion = true;
  }
  if (
    templateBases === 0
    || (circularReferenceLength
      ? templateBases > templateLength
      : alignment.templateStart + templateBases - 1 > templateLength)
  ) {
    return null;
  }
  return {
    read,
    templateEnd: alignment.templateStart + templateBases - 1,
    circularReferenceLength,
    hasInsertion,
    confidence,
  };
}

export function summarizeSangerFullCoordinateAlignment(
  doc: SangerCoordinateDocument,
): { placedReadCount: number; weakPlacedReadCount: number; omittedUnalignedReadCount: number } {
  let placedReadCount = 0;
  let weakPlacedReadCount = 0;
  let omittedUnalignedReadCount = 0;
  for (const read of doc.reads) {
    if (read.viewState.hidden) continue;
    const placement = coordinatePlacementForRead(read, doc.template.sequence.length, doc.template.topology);
    if (placement) {
      placedReadCount++;
      if (placement.confidence === "weak") weakPlacedReadCount++;
    } else omittedUnalignedReadCount++;
  }
  return { placedReadCount, weakPlacedReadCount, omittedUnalignedReadCount };
}

const INSERTION_WIDTH_BYTES = Uint32Array.BYTES_PER_ELEMENT;

function coordinateTextPlanForShape(args: {
  format: SangerMsaCoordinateTextFormat;
  rowCount: number;
  coordinateColumns: number;
  fastaHeaderCharacters: number;
  analysisWorkingBytes: number;
}): SangerMsaCoordinateTextPlan {
  return planSangerMsaCoordinateTextExport({
    format: args.format,
    rowCount: args.rowCount,
    coordinateColumns: args.coordinateColumns,
    headerCharacters: args.format === "aligned-fasta" ? args.fastaHeaderCharacters : 0,
    analysisWorkingBytes: args.analysisWorkingBytes,
  });
}

function bothCoordinateFormatsRefused(args: {
  rowCount: number;
  coordinateColumns: number;
  fastaHeaderCharacters: number;
  analysisWorkingBytes: number;
}): boolean {
  return !coordinateTextPlanForShape({ ...args, format: "aligned-fasta" }).allowed
    && !coordinateTextPlanForShape({ ...args, format: "clustal" }).allowed;
}

function maximumAllowedCoordinateColumns(args: {
  format: SangerMsaCoordinateTextFormat;
  rowCount: number;
  fastaHeaderCharacters: number;
  analysisWorkingBytes: number;
}): number {
  let low = 0;
  // No format can pass beyond the shared cell cap, even for one row.
  let high = SANGER_MSA_COORDINATE_TEXT_MAX_CELLS;
  while (low < high) {
    const middle = low + Math.ceil((high - low) / 2);
    const plan = coordinateTextPlanForShape({
      ...args,
      coordinateColumns: middle,
    });
    if (plan.allowed) low = middle;
    else high = middle - 1;
  }
  return low;
}

function stoppedAnalysis(args: {
  doc: SangerCoordinateDocument;
  templateLength: number;
  aligned?: CoordinatePlacement[];
  omittedUnalignedReadCount?: number;
  insertionWidths?: Uint32Array | null;
  coordinateColumns: number;
  fastaHeaderCharacters: number;
  analysisWorkingBytes?: number;
  placementCountsAreExact: boolean;
  reason: string;
  insertionRunsScanned?: number;
  insertionBoundaryUpdates?: number;
}): CoordinateGridAnalysis {
  return {
    templateSequence: args.doc.template.sequence,
    templateLength: args.templateLength,
    aligned: args.aligned ?? [],
    omittedUnalignedReadCount: args.omittedUnalignedReadCount ?? 0,
    insertionWidths: args.insertionWidths ?? null,
    coordinateColumns: args.coordinateColumns,
    fastaHeaderCharacters: args.fastaHeaderCharacters,
    analysisWorkingBytes: args.analysisWorkingBytes ?? 0,
    analysisComplete: false,
    placementCountsAreExact: args.placementCountsAreExact,
    analysisStopReason: args.reason,
    insertionRunsScanned: args.insertionRunsScanned ?? 0,
    insertionBoundaryUpdates: args.insertionBoundaryUpdates ?? 0,
  };
}

/**
 * Scan placements/insertions without allocating any output row. The template
 * cap is checked before read scanning; placement growth is checked before the
 * dense insertion-width table; insertion accumulation stops at the first
 * lower-bound width at which both text formats are necessarily over budget.
 */
function analyzeSangerFullCoordinateGrid(
  doc: SangerCoordinateDocument,
): CoordinateGridAnalysis {
  const templateSequence = doc.template.sequence;
  const templateLength = templateSequence.length;
  const templateName = cleanHeader(doc.template.name);
  let fastaHeaderCharacters = (doc.options?.consensusOnly
    ? "Consensus [consensus; alignment columns]"
    : `${templateName} [template; full-coordinate grid]`).length;

  if (templateLength > SANGER_MSA_COORDINATE_ANALYSIS_MAX_TEMPLATE_COLUMNS) {
    return stoppedAnalysis({
      doc,
      templateLength,
      coordinateColumns: templateLength,
      fastaHeaderCharacters,
      placementCountsAreExact: false,
      reason: `template length ${templateLength.toLocaleString()} exceeds the ${SANGER_MSA_COORDINATE_ANALYSIS_MAX_TEMPLATE_COLUMNS.toLocaleString()}-column coordinate-analysis cap (the tested 5 Mbp viewer envelope); read placement and insertion scans were skipped`,
    });
  }

  const aligned: CoordinatePlacement[] = [];
  let omittedUnalignedReadCount = 0;
  let requiresInsertionWidths = false;
  for (const read of doc.reads) {
    if (read.viewState.hidden) continue;
    const placement = coordinatePlacementForRead(read, templateLength, doc.template.topology);
    if (!placement) {
      omittedUnalignedReadCount++;
      continue;
    }
    aligned.push(placement);
    requiresInsertionWidths ||= placement.hasInsertion;
    const name = cleanHeader(placement.read.name);
    fastaHeaderCharacters = Math.min(
      Number.MAX_SAFE_INTEGER,
      fastaHeaderCharacters
        + `${name} [${coordinatePlacementEvidence(placement)}]`.length,
    );

    const prospectiveAnalysisBytes = requiresInsertionWidths
      ? (templateLength + 1) * INSERTION_WIDTH_BYTES
      : 0;
    if (bothCoordinateFormatsRefused({
      rowCount: 1 + aligned.length,
      coordinateColumns: templateLength,
      fastaHeaderCharacters,
      analysisWorkingBytes: prospectiveAnalysisBytes,
    })) {
      return stoppedAnalysis({
        doc,
        templateLength,
        aligned,
        omittedUnalignedReadCount,
        coordinateColumns: templateLength,
        fastaHeaderCharacters,
        analysisWorkingBytes: 0,
        placementCountsAreExact: false,
        reason: `placement analysis stopped after ${aligned.length.toLocaleString()} placed reads because the template-width lower-bound grid already exceeds both coordinate clipboard budgets; insertion scanning was skipped`,
      });
    }
  }

  if (!requiresInsertionWidths) {
    return {
      templateSequence,
      templateLength,
      aligned,
      omittedUnalignedReadCount,
      insertionWidths: null,
      coordinateColumns: templateLength,
      fastaHeaderCharacters,
      analysisWorkingBytes: 0,
      analysisComplete: true,
      placementCountsAreExact: true,
      insertionRunsScanned: 0,
      insertionBoundaryUpdates: 0,
    };
  }

  const analysisWorkingBytes = (templateLength + 1) * INSERTION_WIDTH_BYTES;
  if (bothCoordinateFormatsRefused({
    rowCount: 1 + aligned.length,
    coordinateColumns: templateLength,
    fastaHeaderCharacters,
    analysisWorkingBytes,
  })) {
    return stoppedAnalysis({
      doc,
      templateLength,
      aligned,
      omittedUnalignedReadCount,
      coordinateColumns: templateLength,
      fastaHeaderCharacters,
      placementCountsAreExact: true,
      reason: "the template-width lower-bound grid already exceeds both coordinate clipboard budgets; insertion scanning was skipped",
    });
  }

  let insertionWidths: Uint32Array;
  try {
    insertionWidths = new Uint32Array(templateLength + 1);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return stoppedAnalysis({
      doc,
      templateLength,
      aligned,
      omittedUnalignedReadCount,
      coordinateColumns: templateLength,
      fastaHeaderCharacters,
      placementCountsAreExact: true,
      reason: `could not reserve the bounded ${(analysisWorkingBytes / 1024 / 1024).toFixed(1)} MiB insertion-width table: ${detail}`,
    });
  }

  const rowCount = 1 + aligned.length;
  const maximumViableColumns = Math.max(
    maximumAllowedCoordinateColumns({
      format: "aligned-fasta",
      rowCount,
      fastaHeaderCharacters,
      analysisWorkingBytes,
    }),
    maximumAllowedCoordinateColumns({
      format: "clustal",
      rowCount,
      fastaHeaderCharacters,
      analysisWorkingBytes,
    }),
  );
  let insertionColumnCount = 0;
  let insertionRunsScanned = 0;
  let insertionBoundaryUpdates = 0;
  for (const { read, circularReferenceLength } of aligned) {
    const alignment = read.alignment;
    let nextTemplatePosition = alignment.templateStart;
    let column = 0;
    while (column < alignment.alignedTemplate.length) {
      if (alignment.alignedTemplate[column] !== "-") {
        nextTemplatePosition++;
        column++;
        continue;
      }
      const runStart = column;
      while (
        column < alignment.alignedTemplate.length
        && alignment.alignedTemplate[column] === "-"
      ) {
        column++;
      }
      insertionRunsScanned++;
      const boundary = circularReferenceLength
        ? (nextTemplatePosition - 1) % circularReferenceLength
        : nextTemplatePosition - 1;
      const width = column - runStart;
      const previousWidth = insertionWidths[boundary] ?? 0;
      if (width <= previousWidth) continue;
      insertionWidths[boundary] = width;
      insertionColumnCount += width - previousWidth;
      insertionBoundaryUpdates++;
      const coordinateColumns = templateLength + insertionColumnCount;
      if (coordinateColumns > maximumViableColumns) {
        return stoppedAnalysis({
          doc,
          templateLength,
          aligned,
          omittedUnalignedReadCount,
          insertionWidths,
          coordinateColumns,
          fastaHeaderCharacters,
          analysisWorkingBytes,
          placementCountsAreExact: true,
          reason: `insertion analysis stopped after ${insertionRunsScanned.toLocaleString()} runs and ${insertionBoundaryUpdates.toLocaleString()} boundary updates because the lower-bound grid already exceeds both coordinate clipboard budgets`,
          insertionRunsScanned,
          insertionBoundaryUpdates,
        });
      }
    }
  }

  return {
    templateSequence,
    templateLength,
    aligned,
    omittedUnalignedReadCount,
    insertionWidths,
    coordinateColumns: templateLength + insertionColumnCount,
    fastaHeaderCharacters,
    analysisWorkingBytes,
    analysisComplete: true,
    placementCountsAreExact: true,
    insertionRunsScanned,
    insertionBoundaryUpdates,
  };
}

function planCoordinateGridAnalysis(
  analysis: CoordinateGridAnalysis,
  format: SangerMsaCoordinateTextFormat,
): SangerMsaCoordinateTextPlan {
  const plan = coordinateTextPlanForShape({
    format,
    rowCount: 1 + analysis.aligned.length,
    coordinateColumns: analysis.coordinateColumns,
    fastaHeaderCharacters: analysis.fastaHeaderCharacters,
    analysisWorkingBytes: analysis.analysisWorkingBytes,
  });
  if (analysis.analysisComplete) return plan;
  return {
    ...plan,
    allowed: false,
    dimensionsAreLowerBounds: true,
    reasons: [
      ...plan.reasons,
      analysis.analysisStopReason ?? "coordinate analysis stopped at a safe lower bound",
    ],
  };
}

export function planSangerFullCoordinateAlignedFasta(
  doc: SangerCoordinateDocument,
): SangerMsaCoordinateTextPlan {
  return planCoordinateGridAnalysis(analyzeSangerFullCoordinateGrid(doc), "aligned-fasta");
}

export function planSangerFullCoordinateClustal(
  doc: SangerCoordinateDocument,
): SangerMsaCoordinateTextPlan {
  return planCoordinateGridAnalysis(analyzeSangerFullCoordinateGrid(doc), "clustal");
}

export function planSangerFullCoordinateTextExports(
  doc: SangerCoordinateDocument,
): {
  fasta: SangerMsaCoordinateTextPlan;
  clustal: SangerMsaCoordinateTextPlan;
  placedReadCount: number;
  weakPlacedReadCount: number;
  omittedUnalignedReadCount: number;
  analysisComplete: boolean;
  placementCountsAreExact: boolean;
  insertionRunsScanned: number;
  insertionBoundaryUpdates: number;
  insertionWidthStorageBytes: number;
} {
  const analysis = analyzeSangerFullCoordinateGrid(doc);
  return {
    fasta: planCoordinateGridAnalysis(analysis, "aligned-fasta"),
    clustal: planCoordinateGridAnalysis(analysis, "clustal"),
    placedReadCount: analysis.aligned.length,
    weakPlacedReadCount: analysis.aligned.filter((placement) => placement.confidence === "weak").length,
    omittedUnalignedReadCount: analysis.omittedUnalignedReadCount,
    analysisComplete: analysis.analysisComplete,
    placementCountsAreExact: analysis.placementCountsAreExact,
    insertionRunsScanned: analysis.insertionRunsScanned,
    insertionBoundaryUpdates: analysis.insertionBoundaryUpdates,
    insertionWidthStorageBytes: analysis.analysisWorkingBytes,
  };
}

function appendChunk(
  parts: string[],
  pending: { value: string },
  value: string,
): void {
  if (!value) return;
  pending.value += value;
  if (pending.value.length >= 8_192) {
    parts.push(pending.value);
    pending.value = "";
  }
}

function finishChunks(parts: string[], pending: { value: string }): string {
  if (pending.value) parts.push(pending.value);
  return parts.join("");
}

/**
 * Build the canonical Sanger recovery grid.
 *
 * Columns are ordered as: insertions before template bp 1, bp 1, insertions
 * after bp 1, bp 2, ... bp N, insertions after bp N. At each boundary the
 * widest observed insertion owns the shared column count; shorter insertions
 * are left-aligned and padded with gaps. Local reads therefore retain their
 * exact template coordinates without shifting downstream calls.
 *
 * A read with no valid template placement cannot honestly be placed on those
 * coordinates and is omitted. `omittedUnalignedReadCount` makes that loss
 * explicit; callers offer a separate raw-FASTA action that preserves every
 * visible read without claiming alignment between unplaced sequences.
 */
function buildSangerFullCoordinateAlignmentFromAnalysis(
  doc: SangerCoordinateDocument,
  analysis: CoordinateGridAnalysis,
): SangerFullCoordinateAlignment {
  const {
    templateSequence,
    templateLength,
    aligned,
    omittedUnalignedReadCount,
    insertionWidths,
    coordinateColumns,
  } = analysis;
  const consensus = doc.options?.consensusOnly ? computeSangerDocumentConsensus(doc) : null;
  const displayedSource = consensus?.bases.replace(/−/g, "N") ?? templateSequence;
  const insertions = new Map(consensus?.insertions.map(run => [
    doc.template.topology === "circular" && run.after === templateLength ? 0 : run.after, run.bases,
  ]));
  const buildTemplateRow = (): string => {
    const parts: string[] = [];
    const pending = { value: "" };
    for (let boundary = 0; boundary <= templateLength; boundary++) {
      appendChunk(parts, pending, (insertions.get(boundary) ?? "").padEnd(insertionWidths?.[boundary] ?? 0, "-"));
      if (boundary < templateLength) {
        appendChunk(parts, pending, (displayedSource[boundary] ?? "N").toUpperCase());
      }
    }
    return finishChunks(parts, pending);
  };

  const buildAlignedReadRow = ({ read, circularReferenceLength }: CoordinatePlacement): string => {
    const alignment = read.alignment;
    const parts: string[] = [];
    const pending = { value: "" };
    let alignmentColumn = 0;
    let nextTemplatePosition = alignment.templateStart;

    // Find the split before the origin's insertion run/base. Visit the head
    // first on the export grid, then reset to the tail at templateStart.
    // Two cursors avoid a per-base map or any unbudgeted dense allocation.
    let originColumn = alignment.alignedTemplate.length;
    if (circularReferenceLength) {
      let position = alignment.templateStart;
      for (let col = 0; col < alignment.alignedTemplate.length; col++) {
        if (position > circularReferenceLength) {
          originColumn = col;
          break;
        }
        if (alignment.alignedTemplate[col] !== "-") position++;
      }
    }
    const hasHead = originColumn < alignment.alignedTemplate.length;
    let columnLimit = alignment.alignedTemplate.length;
    if (hasHead) {
      alignmentColumn = originColumn;
      nextTemplatePosition = 1;
    }

    for (let boundary = 0; boundary <= templateLength; boundary++) {
      if (hasHead && boundary === alignment.templateStart - 1) {
        alignmentColumn = 0;
        nextTemplatePosition = alignment.templateStart;
        columnLimit = originColumn;
      }
      const insertionWidth = insertionWidths?.[boundary] ?? 0;
      let inserted = "";
      if (boundary === nextTemplatePosition - 1) {
        const insertionStart = alignmentColumn;
        while (
          alignmentColumn < columnLimit
          && alignment.alignedTemplate[alignmentColumn] === "-"
        ) {
          alignmentColumn++;
        }
        inserted = alignment.alignedRead
          .slice(insertionStart, alignmentColumn)
          .toUpperCase();
      }
      appendChunk(parts, pending, inserted.padEnd(insertionWidth, "-"));

      if (boundary >= templateLength) continue;
      const templatePosition = boundary + 1;
      if (
        templatePosition === nextTemplatePosition
        && alignmentColumn < columnLimit
        && alignment.alignedTemplate[alignmentColumn] !== "-"
      ) {
        appendChunk(
          parts,
          pending,
          (alignment.alignedRead[alignmentColumn] ?? "-").toUpperCase(),
        );
        alignmentColumn++;
        nextTemplatePosition++;
      } else {
        appendChunk(parts, pending, "-");
      }
    }

    return finishChunks(parts, pending);
  };

  const totalColumns = coordinateColumns;
  const templateName = cleanHeader(doc.template.name);
  const rows: SangerFullCoordinateAlignmentRow[] = [{
    name: doc.options?.consensusOnly ? "Consensus" : templateName,
    fastaHeader: doc.options?.consensusOnly
      ? `Consensus [consensus; alignment columns]`
      : `${templateName} [template; full-coordinate grid]`,
    sequence: buildTemplateRow(),
    kind: doc.options?.consensusOnly ? "consensus" : "template",
  }];
  for (const placement of aligned) {
    const { read } = placement;
    const name = cleanHeader(read.name);
    rows.push({
      name,
      fastaHeader: `${name} [${coordinatePlacementEvidence(placement)}]`,
      sequence: buildAlignedReadRow(placement),
      kind: "aligned-read",
      alignmentConfidence: placement.confidence,
    });
  }
  // Defence in depth: malformed external documents must never yield a file
  // that only looks aligned. Every record has exactly the declared grid width.
  for (const row of rows) {
    if (row.sequence.length !== totalColumns) {
      throw new Error(
        `Could not build full-coordinate alignment: ${row.name} has ${row.sequence.length} columns; expected ${totalColumns}.`,
      );
    }
  }
  return {
    rows,
    coordinateColumns,
    omittedUnalignedReadCount,
    weakPlacedReadCount: aligned.filter((placement) => placement.confidence === "weak").length,
  };
}

export function buildSangerFullCoordinateAlignment(
  doc: SangerCoordinateDocument,
): SangerFullCoordinateAlignment {
  const analysis = analyzeSangerFullCoordinateGrid(doc);
  const plan = planCoordinateGridAnalysis(analysis, "aligned-fasta");
  if (!plan.allowed) throw new Error(formatSangerMsaCoordinateTextRefusal(plan));
  return buildSangerFullCoordinateAlignmentFromAnalysis(doc, analysis);
}

function wrapFastaRecord(header: string, sequence: string): string {
  const lines = [`>${header}`];
  for (let offset = 0; offset < sequence.length; offset += 60) {
    lines.push(sequence.slice(offset, offset + 60));
  }
  return lines.join("\n");
}

export function buildSangerFullCoordinateAlignedFasta(
  doc: SangerCoordinateDocument,
): string {
  const analysis = analyzeSangerFullCoordinateGrid(doc);
  const plan = planCoordinateGridAnalysis(analysis, "aligned-fasta");
  if (!plan.allowed) throw new Error(formatSangerMsaCoordinateTextRefusal(plan));
  return buildSangerFullCoordinateAlignmentFromAnalysis(doc, analysis).rows
    .map((row) => wrapFastaRecord(row.fastaHeader, row.sequence))
    .join("\n");
}

/** Preserve every visible called-base sequence without implying alignment. */
export function buildSangerVisibleReadsRawFasta(
  doc: Pick<SangerMSADocument, "reads">,
): string {
  const visibleReads = doc.reads.filter((read) => !read.viewState.hidden);
  if (visibleReads.length === 0) return "# No visible reads";
  return visibleReads
    .map((read) => wrapFastaRecord(
      `${cleanHeader(read.name)} [raw visible read; alignment not preserved]`,
      read.sequence.toUpperCase(),
    ))
    .join("\n");
}

export function buildSangerFullCoordinateClustal(
  doc: SangerCoordinateDocument,
): string {
  const analysis = analyzeSangerFullCoordinateGrid(doc);
  const clustalPlan = planCoordinateGridAnalysis(analysis, "clustal");
  if (!clustalPlan.allowed) {
    throw new Error(formatSangerMsaCoordinateTextRefusal(clustalPlan));
  }
  const { rows } = buildSangerFullCoordinateAlignmentFromAnalysis(doc, analysis);
  const nameWidth = 20;
  const lines = ["CLUSTAL W (1.82) multiple sequence alignment", ""];
  const usedNames = new Set<string>();
  const clustalNames = rows.map((row, rowIndex) => {
    const confidenceSuffix = row.kind === "aligned-read"
      ? `|${row.alignmentConfidence ?? "weak"}`
      : "";
    const sourceName = row.name || `row-${rowIndex + 1}`;
    const base = `${sourceName.slice(0, Math.max(1, nameWidth - confidenceSuffix.length))}${confidenceSuffix}`;
    let candidate = base;
    let suffixIndex = 2;
    while (usedNames.has(candidate)) {
      const suffix = `~${suffixIndex++}`;
      candidate = `${base.slice(0, nameWidth - suffix.length)}${suffix}`;
    }
    usedNames.add(candidate);
    return candidate.padEnd(nameWidth);
  });
  for (let offset = 0; offset < (rows[0]?.sequence.length ?? 0); offset += 60) {
    const blockEnd = Math.min(offset + 60, rows[0].sequence.length);
    for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
      lines.push(`${clustalNames[rowIndex]} ${rows[rowIndex].sequence.slice(offset, offset + 60)}`);
    }
    if (rows.length > 1) {
      let conservation = "";
      const columnChars = new Array<string>(rows.length);
      for (let column = offset; column < blockEnd; column++) {
        for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
          columnChars[rowIndex] = rows[rowIndex].sequence[column];
        }
        conservation += msaColumnConservationSymbol(columnChars, undefined, "dna");
      }
      lines.push(`${" ".repeat(nameWidth + 1)}${conservation}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

// ─────────────────────────────────────────────────────────────────────────────
// DOM-aware extraction — called from the `copy` event handler
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Walk the current selection and produce row descriptors for each
 * `.molbio-smsa-base-row` or `.molbio-smsa-translation-lane` it touches.
 *
 * Returns:
 *   - null if the selection is empty, or doesn't originate inside `root`,
 *     or doesn't touch any MSA row → caller should let the browser handle
 *     the copy with default behaviour.
 *   - An array of row descriptors otherwise. May be empty if all touched
 *     rows yielded no biology (e.g. selection only hit gap cells); caller
 *     should treat empty array the same as null.
 *
 * Selection.containsNode(node, true) (partial=true) is supported in
 * Chromium (and therefore in Obsidian's Electron renderer) — this is the
 * pragmatic way to filter cells without iterating ranges manually.
 */
export function extractCopyRowsFromSelection(
  sel: Selection,
  root: HTMLElement,
): CopyRowDescriptor[] | null {
  if (sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return null;
  if (sel.toString().length === 0) return null;

  const rows = Array.from(
    root.querySelectorAll<HTMLElement>(
      ".molbio-smsa-base-row, .molbio-smsa-translation-lane",
    ),
  );
  if (rows.length === 0) return null;

  const descriptors: CopyRowDescriptor[] = [];

  for (const row of rows) {
    if (!sel.containsNode(row, true)) continue;

    if (row.classList.contains("molbio-smsa-translation-lane")) {
      // Translation lane may contain a mix of forward and reverse codons
      // (in `frame: "all"` mode all 6 frames live in one lane element,
      // stacked by `top` offset).
      const codons = Array.from(
        row.querySelectorAll<HTMLElement>(".molbio-smsa-aa-codon"),
      );
      const frames = new Map<string, CopyRowDescriptor>();
      const included = new Set<string>();
      for (const codon of codons) {
        if (!sel.containsNode(codon, true)) continue;
        // A codon split across the origin has two selectable footprints.
        const codonIndex = codon.dataset.codonIndex;
        if (codonIndex !== undefined && included.has(codonIndex)) continue;
        if (codonIndex !== undefined) included.add(codonIndex);
        const aa = codon.dataset.aa ?? (codon.querySelector(".molbio-smsa-aa-stop-label")
          ? "*" : codon.querySelector(".molbio-smsa-aa-letter")?.textContent);
        if (!aa) continue;
        const isReverse = codon.classList.contains("is-reverse");
        const frame = codon.dataset.frame ?? (isReverse ? "-" : "+");
        const descriptor = frames.get(frame) ?? { kind: "translation", cells: [], isReverse,
          ...(codon.dataset.frame ? { codingOrder: true } : {}) };
        descriptor.cells.push(aa);
        frames.set(frame, descriptor);
      }
      descriptors.push(...frames.values());
    } else {
      // Base row: collect intersecting `.molbio-smsa-cell` children
      const cells = Array.from(
        row.querySelectorAll<HTMLElement>(".molbio-smsa-cell"),
      );
      const collected: string[] = [];
      for (const cell of cells) {
        if (!sel.containsNode(cell, true)) continue;
        if (cell.classList.contains("is-gap")) continue;
        const t = (cell.textContent ?? "").trim();
        if (t) collected.push(t);
      }
      if (collected.length > 0) {
        descriptors.push({ kind: "base", cells: collected });
      }
    }
  }

  return descriptors.length === 0 ? null : descriptors;
}
