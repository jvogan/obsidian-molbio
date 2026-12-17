import { MULTIPART_OMISSION } from "./multipart-guard";
/**
 * protein-consequence.ts — CDS-aware consequence calls for an aligned DNA
 * sequence.
 *
 * This module deliberately sits below the Sanger/MSA and UI layers.  It takes
 * an explicit, reference-oriented pairwise alignment and a sequence-backed
 * plasmid, then projects every overlapping CDS independently into its own
 * coding (5' -> 3') coordinate system.  No Obsidian or DOM imports are used.
 *
 * Important safety properties:
 *   - The pairwise adapter requires the caller to identify the reference side.
 *   - Gaps are walked as runs and clipped to each CDS; global alignment gap
 *     totals/net length are never used to infer a frameshift.
 *   - Reverse-strand and origin-wrapping features are normalized before codon
 *     interpretation.
 *   - Ambiguous bases, incomplete codons, unsupported context, and incomplete
 *     local coverage produce an indeterminate result rather than a confident
 *     protein claim.
 */

import type { AlignmentResult } from "./align";
import { featureSequence, formatReadingFrameLabel } from "./bio";
import { readCdsFrameQualifiers } from "./genbank-qualifier-notes";
import { genBankPartialEnds, unsupportedGenBankCdsQualifier } from "./genbank-qualifiers";
import {
  getGeneticCode,
  isStartCodon,
  isStopCodon,
  translateCodon,
  type GeneticCodeId,
  type GeneticCodeLookup,
} from "./genetic-code";
import type { SangerAlignmentResult } from "./sanger-msa";
import type { Feature, Plasmid } from "./types";

export type ProteinConsequenceStatus =
  | "evaluated"
  | "indeterminate"
  | "not-evaluated";

export type ProteinConsequenceKind =
  | "synonymous"
  | "missense"
  | "nonsense"
  | "start-loss"
  | "stop-loss"
  | "in-frame-indel"
  | "frameshift"
  | "indeterminate";

export type ProteinCdsOverall =
  | "unchanged"
  | ProteinConsequenceKind
  | "mixed";

/** A pairwise alignment with the reference explicitly on one side. */
export interface ProteinConsequenceAlignment {
  /** Reference side in top-strand plasmid orientation. */
  alignedReference: string;
  /** Observed side in the same orientation as `alignedReference`. */
  alignedObserved: string;
  /** 1-based reference coordinate of the first non-gap reference base. */
  referenceStart: number;
  /** Optional derived/producer coordinate; not required by the engine. */
  referenceEnd?: number;
  /** Optional observed read coordinate for provenance only. */
  observedStart?: number;
  /** True when the source read was reverse-complemented before alignment. */
  readReversed?: boolean;
}

/** Optional per-feature coding context supplied by a caller. */
export interface ProteinCdsSpec {
  feature: Feature;
  /** GenBank `/codon_start` semantics: 1, 2, or 3. */
  codonStart?: 1 | 2 | 3;
  /** NCBI translation table id or supported alias. */
  geneticCodeId?: GeneticCodeLookup;
  /** Explicit partial context flags. */
  partial5p?: boolean;
  partial3p?: boolean;
}

export interface ProteinCodonCall {
  kind: ProteinConsequenceKind;
  /** One-based amino-acid index in the resolved CDS frame. */
  aaIndex: number;
  frameLabel: "+1" | "+2" | "+3" | "-1" | "-2" | "-3";
  referenceCodon?: string;
  observedCodon?: string;
  referenceAa?: string;
  observedAa?: string;
  /** Top-strand plasmid coordinates in coding order. */
  referencePositions: number[];
  /** Zero-based columns in the supplied pairwise alignment. */
  alignmentColumns: number[];
  reason?: string;
}

export interface ProteinIndelEvent {
  type: "insertion" | "deletion";
  /** Top-strand coordinates. Insertions use the nearest boundary. */
  referenceStart?: number;
  referenceEnd?: number;
  /** Zero-based position in the coding sequence (a boundary for insertions). */
  codingOffset: number;
  length: number;
  referenceSequence: string;
  observedSequence: string;
  kind: "in-frame-indel" | "frameshift" | "indeterminate";
  frameDeltaBefore: 0 | 1 | 2;
  frameDeltaAfter: 0 | 1 | 2;
  alignmentColumns: number[];
  /** Zero-based CDS indices in coding (5' -> 3') order. */
  codingIndices: number[];
  reason?: string;
}

export interface ProteinCdsCoverage {
  referenceBases: number;
  coveredBases: number;
  coveredFraction: number;
  completeReferenceCodons: number;
  evaluatedCodons: number;
  spansCdsStart: boolean;
  spansCdsEnd: boolean;
  partial5p: boolean;
  partial3p: boolean;
}

export interface ProteinCdsResult {
  featureId?: string;
  featureName: string;
  start: number;
  end: number;
  strand: 1 | -1;
  codonStart: 1 | 2 | 3;
  frameLabel: "+1" | "+2" | "+3" | "-1" | "-2" | "-3";
  geneticCodeId: GeneticCodeId;
  geneticCodeName: string;
  contextSource: "explicit" | "genbank-qualifier" | "default";
  status: ProteinConsequenceStatus;
  overall: ProteinCdsOverall;
  coverage: ProteinCdsCoverage;
  /** Only changed or indeterminate codons are retained (bounded output). */
  calls: ProteinCodonCall[];
  events: ProteinIndelEvent[];
  warnings: string[];
}

export interface ProteinConsequenceReport {
  status: ProteinConsequenceStatus;
  cds: ProteinCdsResult[];
  totals: {
    overlappingCds: number;
    evaluatedCds: number;
    indeterminateCds: number;
    unchangedCds: number;
    calls: Partial<Record<ProteinConsequenceKind, number>>;
    events: Partial<Record<"in-frame-indel" | "frameshift" | "indeterminate", number>>;
  };
  warnings: string[];
}

export interface ProteinConsequenceRequest {
  reference: Plasmid & { sequence: string };
  alignment: ProteinConsequenceAlignment;
  /** Defaults to every CDS feature on the reference plasmid. */
  cds?: readonly ProteinCdsSpec[];
  defaultGeneticCodeId?: GeneticCodeLookup;
  maxCds?: number;
  maxCalls?: number;
  maxEvents?: number;
  maxAlignmentColumns?: number;
}

export const DEFAULT_PROTEIN_CONSEQUENCE_BUDGETS = {
  maxCds: 256,
  maxCalls: 4096,
  maxEvents: 4096,
  maxAlignmentColumns: 100_000,
} as const;

type ProteinConsequenceBudgets = {
  maxCds: number;
  maxCalls: number;
  maxEvents: number;
  maxAlignmentColumns: number;
};

const DNA_BASES = new Set(["A", "C", "G", "T"]);
const IUPAC_BASES = new Set([
  "A", "C", "G", "T", "N", "R", "Y", "S", "W", "K", "M", "B", "D", "H", "V",
]);
const IUPAC_MEMBERS: Record<string, string> = {
  A: "A", C: "C", G: "G", T: "T", N: "ACGT",
  R: "AG", Y: "CT", S: "GC", W: "AT", K: "GT", M: "AC",
  B: "CGT", D: "AGT", H: "ACT", V: "ACG",
};

const COMPLEMENT: Record<string, string> = {
  A: "T", T: "A", C: "G", G: "C", U: "A", N: "N",
  R: "Y", Y: "R", S: "S", W: "W", K: "M", M: "K",
  B: "V", V: "B", D: "H", H: "D",
};

interface AlignmentColumn {
  column: number;
  referenceBase: string;
  observedBase: string;
  doubleGap: boolean;
  referencePosition: number | null;
  previousReferencePosition: number | null;
  nextReferencePosition: number | null;
}

interface CodingColumn {
  codingIndex: number;
  referenceBase: string;
  observedBase: string;
  referencePosition: number;
  alignmentColumn: number;
}

interface ResolvedContext {
  feature: Feature;
  strand: 1 | -1;
  codonStart: 1 | 2 | 3;
  geneticCodeId: GeneticCodeId;
  geneticCodeName: string;
  contextSource: "explicit" | "genbank-qualifier" | "default";
  partial5p: boolean;
  partial3p: boolean;
  codingCoordinates: number[];
  codingSequence: string;
  /** A malformed strand/frame/table/coordinate context cannot be evaluated. */
  invalid: boolean;
  /** Malformed context stays indeterminate without alignment coverage. */
  otherInvalid: boolean;
  warnings: string[];
}

type InternalEvent = ProteinIndelEvent;

interface BudgetState {
  calls: number;
  events: number;
  exceeded: boolean;
}

/**
 * Convert a Sanger MSA alignment into the canonical reference-oriented form.
 */
export function canonicalAlignmentFromSanger(
  alignment: Pick<
    SangerAlignmentResult,
    "alignedTemplate" | "alignedRead" | "templateStart" | "templateEnd" |
    "readStart" | "readReversed"
  >,
): ProteinConsequenceAlignment {
  return {
    alignedReference: alignment.alignedTemplate,
    alignedObserved: alignment.alignedRead,
    referenceStart: alignment.templateStart,
    referenceEnd: alignment.templateEnd,
    observedStart: alignment.readStart,
    readReversed: alignment.readReversed,
  };
}

/**
 * Adapt the generic alignment result.  `referenceSide` is deliberately
 * required: callers must not rely on the historical A/B convention.
 */
export function canonicalAlignmentFromPairwise(
  result: AlignmentResult,
  options: { referenceSide: "A" | "B"; referenceStart?: number },
): ProteinConsequenceAlignment {
  const referenceSide = options.referenceSide;
  const referenceIsA = referenceSide === "A";
  const selectedStart = referenceIsA ? result.startA : result.startB;
  const referenceStart = options.referenceStart ?? selectedStart;
  if (
    typeof referenceStart !== "number"
    || !Number.isInteger(referenceStart)
    || referenceStart < 1
  ) {
    throw new Error(
      `Pairwise alignment is missing a valid reference-side start for side ${referenceSide}; `
      + "provide referenceStart explicitly for local alignment results.",
    );
  }
  const resolvedReferenceStart = referenceStart;
  const alignedReference = referenceIsA ? result.alignedA : result.alignedB;
  const alignedObserved = referenceIsA ? result.alignedB : result.alignedA;
  if (typeof alignedReference !== "string" || typeof alignedObserved !== "string") {
    throw new Error("Pairwise alignment sides must be strings.");
  }
  if (alignedReference.length !== alignedObserved.length) {
    throw new Error("Pairwise alignment sides must have equal length.");
  }
  const consumedReferenceBases = alignedReference.replace(/-/g, "").length;
  return {
    alignedReference,
    alignedObserved,
    referenceStart: resolvedReferenceStart,
    referenceEnd: consumedReferenceBases > 0
      ? resolvedReferenceStart + consumedReferenceBases - 1
      : resolvedReferenceStart - 1,
  };
}

/** Analyze every requested/annotated CDS independently. */
export function analyzeProteinConsequences(
  input: ProteinConsequenceRequest,
): ProteinConsequenceReport {
  if (!input || typeof input !== "object" || !input.reference || !input.alignment) {
    throw new TypeError("Protein consequence analysis requires reference and alignment objects.");
  }
  if (typeof input.reference.sequence !== "string") {
    throw new TypeError("Protein consequence reference sequence must be a string.");
  }
  if (input.reference.topology !== "linear" && input.reference.topology !== "circular") {
    throw new Error("Protein consequence reference topology must be linear or circular.");
  }
  if (!Array.isArray(input.reference.features)) {
    throw new TypeError("Protein consequence reference features must be an array.");
  }
  const budgets = resolveBudgets(input);
  const warnings: string[] = input.reference.multipart?.features.length ? [MULTIPART_OMISSION] : [];
  const referenceSequence = normalizeSequence(input.reference.sequence);
  const alignment = input.alignment;

  if (alignment.alignedReference.length !== alignment.alignedObserved.length) {
    throw new Error("Protein consequence alignment sides must have equal length.");
  }
  if (!Number.isInteger(alignment.referenceStart) || alignment.referenceStart < 1) {
    throw new Error("Protein consequence referenceStart must be a positive integer.");
  }
  if (referenceSequence.length === 0) {
    return indeterminateProteinConsequences("Reference sequence is empty.", warnings);
  }
  if (!Number.isSafeInteger(input.reference.length) || input.reference.length !== referenceSequence.length) {
    throw new Error(
      `Protein consequence reference length (${String(input.reference.length)}) does not match `
      + `the normalized sequence length (${referenceSequence.length}).`,
    );
  }
  if (alignment.alignedReference.length > budgets.maxAlignmentColumns) {
    return indeterminateProteinConsequences(
      `Alignment has ${alignment.alignedReference.length} columns; `
      + `the protein-consequence limit is ${budgets.maxAlignmentColumns}.`, warnings,
    );
  }

  const columns = buildAlignmentColumns(
    alignment,
    referenceSequence.length,
    input.reference.topology,
    warnings,
  );
  const seenPositions = new Set<number>();
  for (const { referencePosition } of columns) {
    if (referencePosition == null) continue;
    if (seenPositions.has(referencePosition)) {
      return indeterminateProteinConsequences(`Repeated reference position ${referencePosition}. Multiple traversals cannot establish one coding sequence.`, warnings);
    }
    seenPositions.add(referencePosition);
  }
  const requested: readonly ProteinCdsSpec[] = input.cds
    ? input.cds
    : input.reference.features
      .filter((feature) => String(feature.type).trim().toUpperCase() === "CDS")
      .map((feature) => ({ feature }));

  const cdsSpecs = requested.slice(0, budgets.maxCds);
  if (requested.length > cdsSpecs.length) {
    warnings.push(
      `CDS analysis truncated to ${budgets.maxCds} features; `
      + `${requested.length - cdsSpecs.length} feature(s) were not analyzed.`,
    );
  }

  const budgetState: BudgetState = { calls: 0, events: 0, exceeded: false };
  const results = cdsSpecs.map((spec) => analyzeCds(
    input.reference,
    referenceSequence,
    columns,
    spec,
    input.defaultGeneticCodeId,
    budgets,
    budgetState,
  ));

  if (budgetState.exceeded) {
    warnings.push("Protein consequence output budget reached; affected results are indeterminate.");
  }

  const overlapping = results.filter((result) => result.status !== "not-evaluated");
  const evaluated = results.filter((result) => result.status === "evaluated");
  const indeterminate = results.filter((result) => result.status === "indeterminate");
  const unchanged = evaluated.filter((result) => result.overall === "unchanged");
  const calls: Partial<Record<ProteinConsequenceKind, number>> = {};
  const events: Partial<Record<"in-frame-indel" | "frameshift" | "indeterminate", number>> = {};
  for (const result of results) {
    for (const call of result.calls) calls[call.kind] = (calls[call.kind] ?? 0) + 1;
    for (const event of result.events) events[event.kind] = (events[event.kind] ?? 0) + 1;
  }

  const status: ProteinConsequenceStatus = overlapping.length === 0
    ? "not-evaluated"
    : indeterminate.length > 0 || budgetState.exceeded || requested.length > cdsSpecs.length
      || warnings.some((warning) => warning.includes("alignment columns"))
      ? "indeterminate"
      : "evaluated";

  return {
    status,
    cds: results,
    totals: {
      overlappingCds: overlapping.length,
      evaluatedCds: evaluated.length,
      indeterminateCds: indeterminate.length,
      unchangedCds: unchanged.length,
      calls,
      events,
    },
    warnings,
  };
}

function analyzeCds(
  plasmid: Plasmid,
  referenceSequence: string,
  columns: AlignmentColumn[],
  spec: ProteinCdsSpec,
  defaultGeneticCodeId: GeneticCodeLookup | undefined,
  budgets: ProteinConsequenceBudgets,
  budgetState: BudgetState,
): ProteinCdsResult {
  const context = resolveContext(plasmid, referenceSequence, spec, defaultGeneticCodeId);
  const frameOffset = (context.codonStart - 1) as 0 | 1 | 2;
  const referenceBases = context.codingCoordinates.length;
  const codingIndexByPosition = new Map<number, number>();
  context.codingCoordinates.forEach((position, index) => codingIndexByPosition.set(position, index));

  const referenceColumns = new Map<number, AlignmentColumn>();
  for (const column of columns) {
    if (column.referencePosition == null) continue;
    if (!referenceColumns.has(column.referencePosition)) {
      referenceColumns.set(column.referencePosition, column);
    }
  }

  let referenceMismatchCount = 0;
  let referenceAmbiguityCount = 0;
  const codingColumns: Array<CodingColumn | null> = context.codingCoordinates.map((position, codingIndex) => {
    const column = referenceColumns.get(position);
    if (!column) return null;
    const plasmidReferenceBase = normalizeBase(referenceSequence[position - 1] ?? "N");
    if (
      column.referenceBase !== "-"
      && !basesCompatible(column.referenceBase, plasmidReferenceBase)
    ) {
      referenceMismatchCount++;
    }
    if (column.referenceBase !== "-" && !DNA_BASES.has(column.referenceBase)) {
      referenceAmbiguityCount++;
    }
    const referenceBase = context.codingSequence[codingIndex] ?? "N";
    let observedBase = column.observedBase;
    if (context.strand === -1 && observedBase !== "-") observedBase = complementBase(observedBase);
    return {
      codingIndex,
      referenceBase,
      observedBase,
      referencePosition: position,
      alignmentColumn: column.column,
    };
  });

  const coveredBases = codingColumns.filter((column) => column != null).length;
  const mappedAlignmentColumns = codingColumns
    .filter((column): column is CodingColumn => column != null)
    .map((column) => column.alignmentColumn);
  const firstMappedAlignmentColumn = mappedAlignmentColumns.length > 0
    ? Math.min(...mappedAlignmentColumns)
    : null;
  const lastMappedAlignmentColumn = mappedAlignmentColumns.length > 0
    ? Math.max(...mappedAlignmentColumns)
    : null;
  // A double-gap has no reference coordinate of its own. Treat one inside
  // (or immediately adjacent to) the mapped CDS span as missing context for
  // this CDS, rather than leaving it as a report-global warning only.
  const hasDoubleGap = firstMappedAlignmentColumn != null
    && lastMappedAlignmentColumn != null
    && columns.some((column) =>
      column.doubleGap
      && column.column >= firstMappedAlignmentColumn - 1
      && column.column <= lastMappedAlignmentColumn + 1,
    );
  const usableLength = Math.max(0, referenceBases - frameOffset);
  const codonCount = Math.floor(usableLength / 3);
  const inferredPartial3p = usableLength % 3 !== 0;
  const partial3p = context.partial3p || inferredPartial3p;
  const partial5p = context.partial5p;
  const warnings = [...context.warnings];
  if (referenceMismatchCount > 0) {
    warnings.push(
      `${referenceMismatchCount} aligned reference base(s) do not match the reference plasmid; `
      + "codon consequences are indeterminate.",
    );
  }
  if (referenceAmbiguityCount > 0) {
    warnings.push(
      `${referenceAmbiguityCount} aligned reference base(s) are ambiguous; `
      + "codon consequences are indeterminate.",
    );
  }
  if (hasDoubleGap) {
    warnings.push(
      "Alignment contains a double-gap column overlapping this CDS; "
      + "the affected coding context is indeterminate.",
    );
  }
  if (inferredPartial3p && spec.partial3p === false) {
    warnings.push("CDS length/frame leaves an incomplete terminal codon; terminal context is indeterminate.");
  } else if (inferredPartial3p) {
    warnings.push("CDS has an incomplete terminal codon; terminal context is indeterminate.");
  }

  const completeReferenceCodons = countCompleteCodons(codingColumns, frameOffset, codonCount);
  const spansCdsStart = codonCount > 0 && codonCovered(codingColumns, frameOffset);
  const spansCdsEnd = codonCount > 0 && codonCovered(codingColumns, frameOffset + (codonCount - 1) * 3);
  const baseCoverage: ProteinCdsCoverage = {
    referenceBases,
    coveredBases,
    coveredFraction: referenceBases === 0 ? 0 : coveredBases / referenceBases,
    completeReferenceCodons,
    evaluatedCodons: 0,
    spansCdsStart,
    spansCdsEnd,
    partial5p,
    partial3p,
  };

  const events = context.invalid ? [] : collectIndelEvents(
    context,
    columns,
    codingIndexByPosition,
    budgets,
    budgetState,
  );
  const calls: ProteinCodonCall[] = [];
  const eventAffectedCodons = new Set<number>();
  const indeterminateEventCodons = new Set<number>();
  let hasDeterminateFrameshift = false;
  for (const event of events) {
    if (event.kind === "frameshift") hasDeterminateFrameshift = true;
    const relativeStart = event.codingOffset - frameOffset;
    if (relativeStart < 0) continue;
    const firstAffected = Math.floor(relativeStart / 3);
    if (!context.invalid && event.kind === "in-frame-indel" && event.frameDeltaBefore === 0) {
      const frameLabel = formatReadingFrameLabel(context.strand, frameOffset);
      const phase = relativeStart % 3;
      const inserted = event.observedSequence.length;
      const removed = event.referenceSequence.length;
      const startCodon = context.codingSequence.slice(frameOffset, frameOffset + 3);
      const stopCodon = context.codingSequence.slice(-3);
      const splitsTerminalStop = firstAffected + removed / 3 === codonCount - 1
        && !partial3p && isStopCodon(stopCodon, context.geneticCodeId);
      // Walk observed triplets in coding order. A split deletion joins the
      // prefix and suffix across the gap, while a split insertion contributes
      // one additional triplet for each three inserted bases.
      for (let k = -phase; k < inserted; k += 3) {
        let observedCodon = "";
        const alignmentColumns: number[] = [], referencePositions: number[] = [];
        for (let index = k; index < k + 3; index++) {
          if (index >= 0 && index < inserted) {
            observedCodon += event.observedSequence[index];
            alignmentColumns.push(event.alignmentColumns[index]);
          } else {
            const after = index >= inserted;
            const offset = event.codingOffset + index + (after ? removed - inserted : 0);
            const flank = codingColumns[offset];
            const expected = event.alignmentColumns[0] + (index + (after ? removed : 0)) * context.strand;
            if (!flank || flank.alignmentColumn !== expected) break;
            observedCodon += flank.observedBase;
            alignmentColumns.push(flank.alignmentColumn);
            referencePositions.push(flank.referencePosition);
          }
        }
        const aaIndex = (relativeStart + k) / 3 + 1;
        const observed = { observedCodon, alignmentColumns, referencePositions, frameLabel };
        if (!isConcreteCodon(observedCodon)) {
          addCall(calls, { ...observed, kind: "indeterminate", aaIndex,
            reason: "incomplete or ambiguous codon at the indel junction" }, budgets, budgetState);
          continue;
        }
        const start = k < 0 && firstAffected === 0 && !partial5p && isStartCodon(startCodon, context.geneticCodeId);
        const terminal = k + 3 > inserted && splitsTerminalStop;
        const isStop = isStopCodon(observedCodon, context.geneticCodeId);
        const lostStart = start && !isStartCodon(observedCodon, context.geneticCodeId);
        if (lostStart || (terminal && !isStop)) {
          addCall(calls, { ...observed, kind: lostStart ? "start-loss" : "stop-loss",
            aaIndex: lostStart ? 1 : codonCount, referenceCodon: lostStart ? startCodon : stopCodon,
            referenceAa: lostStart ? "M" : "*", observedAa: translateCodon(observedCodon, context.geneticCodeId),
            reason: `in-frame ${event.type} changes the ${lostStart ? "start" : "terminal stop"} codon`,
          }, budgets, budgetState);
        }
        if (isStop && splitsTerminalStop) break;
        if (isStop) {
          addCall(calls, { ...observed, kind: "nonsense", aaIndex, observedAa: "*",
            reason: `in-frame ${event.type} introduces a stop codon`,
          }, budgets, budgetState);
        }
      }
      // A boundary insertion consumes none of the next reference codon.
      if (event.type === "insertion" && phase === 0) continue;
      if (event.type === "deletion") {
        for (const codon of new Set([0, codonCount - 1])) {
          const offset = frameOffset + 3 * codon;
          if (codon < 0 || event.codingOffset > offset || event.codingOffset + event.length < offset + 3) continue;
          const referenceCodon = context.codingSequence.slice(offset, offset + 3);
          const start = codon === 0 && !partial5p && isStartCodon(referenceCodon, context.geneticCodeId);
          const stop = codon === codonCount - 1 && !partial3p && isStopCodon(referenceCodon, context.geneticCodeId);
          if (!start && !stop) continue;
          const k = offset - event.codingOffset;
          addCall(calls, {
            kind: start ? "start-loss" : "stop-loss", aaIndex: codon + 1, frameLabel,
            referenceCodon, referenceAa: start ? "M" : "*", observedCodon: "---", observedAa: "-",
            referencePositions: context.codingCoordinates.slice(offset, offset + 3),
            alignmentColumns: event.alignmentColumns.slice(k, k + 3),
            reason: "in-frame deletion removes the complete codon",
          }, budgets, budgetState);
        }
      }
    }
    const lastAffected = event.type === "insertion"
      ? firstAffected
      : Math.floor((relativeStart + Math.max(0, event.length - 1)) / 3);
    for (let codon = firstAffected; codon <= lastAffected; codon++) {
      if (codon < 0 || codon >= codonCount) continue;
      eventAffectedCodons.add(codon);
      if (event.kind === "indeterminate") indeterminateEventCodons.add(codon);
    }
  }

  const code = getGeneticCode(context.geneticCodeId);
  for (let codonIndex = 0; !context.invalid && codonIndex < codonCount; codonIndex++) {
    const first = frameOffset + codonIndex * 3;
    const codonColumns = codingColumns.slice(first, first + 3);
    const aaIndex = codonIndex + 1;
    const referenceCodon = codonColumns.map((column, index) =>
      column?.referenceBase ?? context.codingSequence[first + index] ?? "N",
    ).join("");
    const referencePositions = codonColumns.map((column) => column?.referencePosition ?? 0);
    const alignmentColumns = codonColumns.map((column) => column?.alignmentColumn ?? -1);
    const complete = codonColumns.every((column) => column != null);

    // A known indel is reported at event level.  Do not manufacture codon
    // calls for a codon touched by it.  During a non-zero frame-delta interval
    // (between compensating frameshift events), reference-position codons are
    // not comparable; once the delta returns to zero, evaluation resumes.
    const frameDelta = frameDeltaAt(first, events);
    const crossesFrameshift = events.some((event) =>
      event.kind === "frameshift"
      && event.codingOffset >= first
      && event.codingOffset < first + 3,
    );
    if (frameDelta !== 0 || crossesFrameshift) continue;
    if (!complete) continue;
    const observedCodon = codonColumns.map((column) => column.observedBase).join("");
    const affectedByIndel = eventAffectedCodons.has(codonIndex);
    const indeterminateByIndel = indeterminateEventCodons.has(codonIndex);
    if (affectedByIndel && !indeterminateByIndel) continue;
    const canonical = isConcreteCodon(referenceCodon) && isConcreteCodon(observedCodon);
    if (affectedByIndel || !canonical || observedCodon.includes("-")) {
      if (affectedByIndel || !canonical) {
        addCall(calls, {
          kind: "indeterminate",
          aaIndex,
          frameLabel: formatReadingFrameLabel(context.strand, frameOffset),
          referenceCodon,
          observedCodon,
          referenceAa: isConcreteCodon(referenceCodon) ? code.codonToAa[referenceCodon] : "X",
          observedAa: isConcreteCodon(observedCodon) ? code.codonToAa[observedCodon] : "X",
          referencePositions,
          alignmentColumns,
          reason: affectedByIndel
            ? "codon overlaps an indeterminate indel event"
            : "ambiguous or non-canonical base",
        }, budgets, budgetState);
      }
      continue;
    }

    let referenceAa = translateCodon(referenceCodon, context.geneticCodeId);
    let observedAa = translateCodon(observedCodon, context.geneticCodeId);
    // NCBI translation tables distinguish an alternative initiator from the
    // same triplet used internally: for example, table 11 GTG encodes Val in
    // an internal position but Met when it initiates a complete CDS.  Apply
    // that initiator semantics to each allele before reporting its protein
    // consequence.  A change between two valid starts is therefore a
    // synonymous DNA change, not a spurious Val↔Met missense call.
    if (codonIndex === 0 && !partial5p && spansCdsStart) {
      if (isStartCodon(referenceCodon, context.geneticCodeId)) referenceAa = "M";
      if (isStartCodon(observedCodon, context.geneticCodeId)) observedAa = "M";
    }
    baseCoverage.evaluatedCodons += 1;
    const kind = classifyCodon(
      referenceCodon,
      observedCodon,
      referenceAa,
      observedAa,
      isStartCodon,
      isStopCodon,
      context.geneticCodeId,
      codonIndex === 0 && !partial5p && spansCdsStart,
      codonIndex === codonCount - 1 && !partial3p && spansCdsEnd,
    );
    if (kind !== "synonymous" || referenceCodon !== observedCodon) {
      addCall(calls, {
        kind,
        aaIndex,
        frameLabel: formatReadingFrameLabel(context.strand, frameOffset),
        referenceCodon,
        observedCodon,
        referenceAa,
        observedAa,
        referencePositions,
        alignmentColumns,
        ...(kind === "indeterminate"
          ? { reason: "reference stop is not a terminal stop-loss context" }
          : {}),
      }, budgets, budgetState);
    }
  }

  const incomplete = coveredBases !== referenceBases || completeReferenceCodons !== codonCount;
  const partialContext = partial5p || partial3p || !spansCdsStart || !spansCdsEnd || incomplete;
  if (incomplete && spansCdsStart && spansCdsEnd) {
    warnings.push(`Incomplete CDS coverage: ${referenceBases - coveredBases} interior coding bases are missing.`);
  }
  if (!spansCdsStart || !spansCdsEnd) {
    warnings.push("Alignment does not cover the complete CDS coding context.");
  }
  if (partial5p) warnings.push("CDS has partial 5' coding context; start-loss is unavailable.");
  if (partial3p) warnings.push("CDS has partial 3' coding context; stop-loss is unavailable.");
  if (hasDeterminateFrameshift) {
    warnings.push(
      "Codon comparison was suppressed during determinate frameshift intervals; "
      + "evaluation resumes after a compensating event.",
    );
  }

  const hasIndeterminate = calls.some((call) => call.kind === "indeterminate")
    || events.some((event) => event.kind === "indeterminate")
    || referenceMismatchCount > 0
    || referenceAmbiguityCount > 0
    || hasDoubleGap
    || budgetState.exceeded;
  const overlapping = coveredBases > 0 || events.length > 0 || columns.some((column) => {
    if (column.referencePosition == null) return false;
    return codingIndexByPosition.has(column.referencePosition);
  });
  const status: ProteinConsequenceStatus = context.invalid && (overlapping || context.otherInvalid)
    ? "indeterminate"
    : !overlapping
    ? "not-evaluated"
    : partialContext || hasIndeterminate
      ? "indeterminate"
      : "evaluated";
  const overall = resolveOverall(status, calls, events);

  return {
    featureId: context.feature.id,
    featureName: context.feature.name,
    start: context.feature.start,
    end: context.feature.end,
    strand: context.strand,
    codonStart: context.codonStart,
    frameLabel: formatReadingFrameLabel(context.strand, frameOffset),
    geneticCodeId: context.geneticCodeId,
    geneticCodeName: context.geneticCodeName,
    contextSource: context.contextSource,
    status,
    overall,
    coverage: baseCoverage,
    calls,
    events,
    warnings,
  };
}

function resolveContext(
  plasmid: Plasmid,
  referenceSequence: string,
  spec: ProteinCdsSpec,
  defaultGeneticCodeId: GeneticCodeLookup | undefined,
): ResolvedContext {
  const feature = spec.feature;
  const warnings: string[] = [];
  const strand = feature.strand === 1 || feature.strand === -1 ? feature.strand : null;
  let invalid = strand == null;
  const codingCoordinates = strand == null
    ? []
    : buildCodingCoordinates(plasmid, feature, referenceSequence.length);
  if (strand != null && codingCoordinates.length === 0) invalid = true;
  const sequenceBackedPlasmid: Plasmid = {
    ...plasmid,
    length: referenceSequence.length,
    sequence: referenceSequence,
  };
  const codingSequence = strand == null || codingCoordinates.length === 0
    ? ""
    : featureSequence(sequenceBackedPlasmid, feature) ?? "";

  let noteValues: Map<string, string> | undefined;
  try {
    noteValues = readCdsFrameQualifiers(feature.notes);
  } catch (error) {
    invalid = true;
    warnings.push(`${error instanceof Error ? error.message : String(error)} Coding consequence is indeterminate.`);
  }
  const unsupported = unsupportedGenBankCdsQualifier(feature.notes);
  if (unsupported) {
    warnings.unshift(unsupported.archived
      ? `Archived GenBank /${unsupported.key} has unresolved coding context; coding consequence is indeterminate.`
      : unsupported.key === "transl_except"
        ? "This CDS has an unsupported /transl_except qualifier (a translation exception such as selenocysteine); coding consequence is indeterminate."
        : `Unsupported GenBank /${unsupported.key} qualifier; coding consequence is indeterminate.`);
  }
  const explicitFrame = spec.codonStart;
  const noteFrame = noteValues?.has("codon_start") ? Number(noteValues.get("codon_start")) : undefined;
  const frameRaw = explicitFrame ?? noteFrame;
  const codonStart: 1 | 2 | 3 = frameRaw === 1 || frameRaw === 2 || frameRaw === 3
    ? frameRaw
    : 1;
  const contextSource: "explicit" | "genbank-qualifier" | "default" = explicitFrame != null
    ? "explicit"
    : noteFrame != null
      ? "genbank-qualifier"
      : "default";
  if (frameRaw != null && (frameRaw < 1 || frameRaw > 3 || !Number.isInteger(frameRaw))) {
    invalid = true;
    warnings.push(`Invalid codon_start value ${String(frameRaw)}; coding consequence is indeterminate.`);
  } else if (noteValues && contextSource === "default") {
    warnings.push("codon_start was not provided; defaulted to 1.");
  }

  const noteTable = noteValues?.get("transl_table");
  const tableRaw = spec.geneticCodeId ?? noteTable ?? defaultGeneticCodeId ?? 1;
  let geneticCodeId: GeneticCodeId = 1;
  try {
    geneticCodeId = getGeneticCode(tableRaw).id;
  } catch {
    invalid = true;
    warnings.push(`Unsupported transl_table value ${String(tableRaw)}; coding consequence is indeterminate.`);
  }
  if (noteValues && noteTable == null && spec.geneticCodeId == null && defaultGeneticCodeId == null) {
    warnings.push("transl_table was not provided; defaulted to NCBI table 1.");
  }
  if (strand == null) warnings.push("CDS strand is unstranded; coding orientation is indeterminate.");

  const inferredPartial5p = codonStart !== 1;
  const partial = genBankPartialEnds(sequenceBackedPlasmid, feature);
  if (partial.unknown) {
    invalid = true;
    warnings.push("CDS partial boundary provenance is unknown; coding frame and protein consequence are indeterminate.");
  }
  const partial5p = spec.partial5p === true || inferredPartial5p || partial.partial5;
  if ((partial.partial5 && spec.partial5p === false) || (partial.partial3 && spec.partial3p === false)) {
    warnings.push("Imported CDS metadata implies partial 5'/3' coding context.");
  }
  if (inferredPartial5p && spec.partial5p === false) {
    warnings.push("codon_start > 1 implies partial 5' coding context.");
  }
  return {
    feature,
    strand: strand ?? 1,
    codonStart,
    geneticCodeId,
    geneticCodeName: getGeneticCode(geneticCodeId).name,
    contextSource,
    partial5p,
    partial3p: spec.partial3p === true || partial.partial3,
    codingCoordinates,
    codingSequence,
    invalid: invalid || !!unsupported,
    otherInvalid: invalid,
    warnings,
  };
}

function collectIndelEvents(
  context: ResolvedContext,
  columns: AlignmentColumn[],
  codingIndexByPosition: Map<number, number>,
  budgets: ProteinConsequenceBudgets,
  budgetState: BudgetState,
): InternalEvent[] {
  const events: InternalEvent[] = [];
  for (let index = 0; index < columns.length;) {
    const column = columns[index];
    const isInsertion = column.referencePosition == null && column.observedBase !== "-";
    const isDeletion = column.referencePosition != null && column.observedBase === "-";
    if (!isInsertion && !isDeletion) {
      index++;
      continue;
    }

    const start = index;
    index++;
    while (index < columns.length) {
      const next = columns[index];
      const nextIsSame = isInsertion
        ? next.referencePosition == null && next.observedBase !== "-"
        : next.referencePosition != null && next.observedBase === "-";
      if (!nextIsSame) break;
      index++;
    }
    const run = columns.slice(start, index);
    const event = isInsertion
      ? buildInsertionEvent(context, run, codingIndexByPosition)
      : buildDeletionEvent(context, run, codingIndexByPosition);
    if (event == null) continue;
    addEvent(events, event, budgets, budgetState);
  }

  events.sort((left, right) => left.codingOffset - right.codingOffset || left.alignmentColumns[0] - right.alignmentColumns[0]);
  let frameDelta = 0;
  for (const event of events) {
    event.frameDeltaBefore = frameDelta as 0 | 1 | 2;
    const signedLength = event.type === "insertion" ? event.length : -event.length;
    frameDelta = mod3(frameDelta + signedLength);
    event.frameDeltaAfter = frameDelta as 0 | 1 | 2;
    if (event.kind !== "indeterminate") {
      event.kind = event.length % 3 === 0 ? "in-frame-indel" : "frameshift";
    }
  }
  return events;
}

function buildInsertionEvent(
  context: ResolvedContext,
  run: AlignmentColumn[],
  codingIndexByPosition: Map<number, number>,
): InternalEvent | null {
  const first = run[0];
  if (!first) return null;
  const prevIndex = first.previousReferencePosition == null
    ? undefined
    : codingIndexByPosition.get(first.previousReferencePosition);
  const nextIndex = first.nextReferencePosition == null
    ? undefined
    : codingIndexByPosition.get(first.nextReferencePosition);
  const codingOffset = insertionBoundary(context.strand, prevIndex, nextIndex);
  if (codingOffset == null) return null;
  const observedSequence = run
    .sort((left, right) => context.strand === -1 ? right.column - left.column : left.column - right.column)
    .map((column) => context.strand === -1 ? complementBase(column.observedBase) : column.observedBase)
    .join("");
  const canonical = [...observedSequence].every((base) => DNA_BASES.has(base));
  const edge = codingOffset === 0 || codingOffset === context.codingCoordinates.length;
  const kind = canonical && !edge
    ? "in-frame-indel"
    : "indeterminate";
  const boundaryPosition = first.previousReferencePosition ?? first.nextReferencePosition ?? undefined;
  return {
    type: "insertion",
    referenceStart: boundaryPosition,
    referenceEnd: boundaryPosition,
    codingOffset,
    length: observedSequence.length,
    referenceSequence: "",
    observedSequence,
    kind,
    frameDeltaBefore: 0,
    frameDeltaAfter: 0,
    alignmentColumns: run.map((column) => column.column),
    ...(edge ? { reason: "insertion is on the CDS boundary; flanking context is incomplete" } : {}),
    codingIndices: [],
  };
}

function buildDeletionEvent(
  context: ResolvedContext,
  run: AlignmentColumn[],
  codingIndexByPosition: Map<number, number>,
): InternalEvent | null {
  const mapped = run
    .filter((column) => column.referencePosition != null)
    .map((column) => ({
      column,
      codingIndex: codingIndexByPosition.get(column.referencePosition!),
    }));
  const coding = mapped
    .filter((entry): entry is { column: AlignmentColumn; codingIndex: number } => entry.codingIndex != null)
    // `codingSequence` is always 5' -> 3'.  For a reverse CDS the alignment
    // run is encountered top-strand left -> right, so sort by the resolved
    // coding index rather than by top-strand column order.
    .sort((left, right) => left.codingIndex - right.codingIndex);
  if (coding.length === 0) return null;
  const clipped = coding.length !== run.length;
  const codingIndices = coding.map((entry) => entry.codingIndex);
  const referenceSequence = codingIndices
    .map((codingIndex) => context.codingSequence[codingIndex] ?? "N")
    .join("");
  const canonical = [...referenceSequence].every((base) => DNA_BASES.has(base));
  const contiguous = codingIndices.every((value, index) => index === 0 || Math.abs(value - codingIndices[index - 1]) === 1);
  const kind = canonical && contiguous && !clipped
    ? "in-frame-indel"
    : "indeterminate";
  const reason = clipped
    ? "deletion crosses a CDS boundary"
    : !contiguous
      ? "deletion does not form a contiguous coding event"
      : undefined;
  const topPositions = mapped.filter(entry => entry.codingIndex != null).map(entry => entry.column.referencePosition!);
  return {
    type: "deletion",
    referenceStart: topPositions[0],
    referenceEnd: topPositions[topPositions.length - 1],
    codingOffset: Math.min(...codingIndices),
    length: codingIndices.length,
    referenceSequence,
    observedSequence: "",
    kind,
    frameDeltaBefore: 0,
    frameDeltaAfter: 0,
    alignmentColumns: coding.map((entry) => entry.column.column),
    ...(reason ? { reason } : {}),
    codingIndices,
  };
}

function classifyCodon(
  referenceCodon: string,
  observedCodon: string,
  referenceAa: string,
  observedAa: string,
  startFn: (codon: string, id?: GeneticCodeLookup) => boolean,
  stopFn: (codon: string, id?: GeneticCodeLookup) => boolean,
  geneticCodeId: GeneticCodeId,
  isFirstCompleteCodon: boolean,
  isTerminalCompleteCodon: boolean,
): Exclude<ProteinConsequenceKind, "in-frame-indel" | "frameshift"> {
  const referenceStart = startFn(referenceCodon, geneticCodeId);
  const observedStart = startFn(observedCodon, geneticCodeId);
  const referenceStop = stopFn(referenceCodon, geneticCodeId);
  const observedStop = stopFn(observedCodon, geneticCodeId);
  // Initiator membership has no protein meaning at an internal codon: e.g.
  // table 11 TTG→TTA is Leu→Leu, not a missense change. Only a complete CDS
  // start can lose initiation; all other positions use their encoded residues.
  if (isFirstCompleteCodon && referenceStart && !observedStart) return "start-loss";
  if (referenceStop && !observedStop) {
    return isTerminalCompleteCodon ? "stop-loss" : "indeterminate";
  }
  if (!referenceStop && observedStop) return "nonsense";
  if (referenceAa === observedAa) return "synonymous";
  return "missense";
}

function resolveOverall(
  status: ProteinConsequenceStatus,
  calls: ProteinCodonCall[],
  events: ProteinIndelEvent[],
): ProteinCdsOverall {
  if (status !== "evaluated") return "indeterminate";
  const kinds = new Set<ProteinCdsOverall>();
  for (const call of calls) kinds.add(call.kind);
  for (const event of events) kinds.add(event.kind);
  if (kinds.size === 0) return status === "evaluated" ? "unchanged" : "indeterminate";
  if (kinds.size === 1) return [...kinds][0];
  return "mixed";
}

function buildAlignmentColumns(
  alignment: ProteinConsequenceAlignment,
  referenceLength: number,
  topology: Plasmid["topology"],
  warnings: string[],
): AlignmentColumn[] {
  const columns: AlignmentColumn[] = [];
  let consumedReference = 0;
  for (let column = 0; column < alignment.alignedReference.length; column++) {
    const referenceBase = normalizeBase(alignment.alignedReference[column] ?? "-");
    const observedBase = normalizeBase(alignment.alignedObserved[column] ?? "-");
    if (referenceBase === "-" && observedBase === "-") {
      warnings.push(`Alignment column ${column + 1} contains a gap on both sides; treated as indeterminate.`);
    }
    let referencePosition: number | null = null;
    if (referenceBase !== "-") {
      const absolutePosition = alignment.referenceStart + consumedReference;
      referencePosition = topology === "circular"
        ? wrapPosition(absolutePosition, referenceLength)
        : absolutePosition;
      if (referencePosition < 1 || referencePosition > referenceLength) {
        warnings.push(`Alignment reference coordinate ${absolutePosition} is outside the linear reference.`);
      }
      consumedReference++;
    }
    columns.push({
      column,
      referenceBase,
      observedBase,
      doubleGap: referenceBase === "-" && observedBase === "-",
      referencePosition,
      previousReferencePosition: null,
      nextReferencePosition: null,
    });
  }
  let previous: number | null = null;
  for (const column of columns) {
    column.previousReferencePosition = previous;
    if (column.referencePosition != null) previous = column.referencePosition;
  }
  let next: number | null = null;
  for (let index = columns.length - 1; index >= 0; index--) {
    const column = columns[index];
    column.nextReferencePosition = next;
    if (column.referencePosition != null) next = column.referencePosition;
  }
  return columns;
}

function buildCodingCoordinates(
  plasmid: Plasmid,
  feature: Feature,
  sequenceLength: number,
): number[] {
  const start = feature.start;
  const end = feature.end;
  if (start < 1 || end < 1 || start > sequenceLength || end > sequenceLength) return [];
  const forward: number[] = [];
  if (start <= end) {
    for (let position = start; position <= end; position++) forward.push(position);
  } else if (plasmid.topology === "circular") {
    for (let position = start; position <= sequenceLength; position++) forward.push(position);
    for (let position = 1; position <= end; position++) forward.push(position);
  } else {
    return [];
  }
  return feature.strand === -1 ? forward.reverse() : forward;
}

function insertionBoundary(
  strand: 1 | -1,
  previousIndex: number | undefined,
  nextIndex: number | undefined,
): number | null {
  if (strand === 1) {
    if (previousIndex != null) return previousIndex + 1;
    if (nextIndex != null) return nextIndex;
    return null;
  }
  // Top-strand traversal runs backwards in a reverse CDS. At a full
  // circle's terminus the flanks are coding indices 0 and length - 1.
  if (previousIndex != null) return previousIndex;
  if (nextIndex != null) return nextIndex + 1;
  return null;
}

function countCompleteCodons(
  columns: Array<CodingColumn | null>,
  frameOffset: number,
  codonCount: number,
): number {
  let count = 0;
  for (let index = 0; index < codonCount; index++) {
    if (codonCovered(columns, frameOffset + index * 3)) count++;
  }
  return count;
}

function codonCovered(
  columns: Array<CodingColumn | null>,
  start: number,
): boolean {
  return columns.slice(start, start + 3).length === 3
    && columns.slice(start, start + 3).every((column) => column != null);
}

function addCall(
  calls: ProteinCodonCall[],
  call: ProteinCodonCall,
  budgets: ProteinConsequenceBudgets,
  state: BudgetState,
): void {
  if (state.calls >= budgets.maxCalls) {
    state.exceeded = true;
    return;
  }
  calls.push(call);
  state.calls++;
}

function addEvent(
  events: InternalEvent[],
  event: InternalEvent,
  budgets: ProteinConsequenceBudgets,
  state: BudgetState,
): void {
  if (state.events >= budgets.maxEvents) {
    state.exceeded = true;
    return;
  }
  events.push(event);
  state.events++;
}

function resolveBudgets(
  input: ProteinConsequenceRequest,
): ProteinConsequenceBudgets {
  return {
    maxCds: positiveBudget(input.maxCds, DEFAULT_PROTEIN_CONSEQUENCE_BUDGETS.maxCds),
    maxCalls: positiveBudget(input.maxCalls, DEFAULT_PROTEIN_CONSEQUENCE_BUDGETS.maxCalls),
    maxEvents: positiveBudget(input.maxEvents, DEFAULT_PROTEIN_CONSEQUENCE_BUDGETS.maxEvents),
    maxAlignmentColumns: positiveBudget(input.maxAlignmentColumns, DEFAULT_PROTEIN_CONSEQUENCE_BUDGETS.maxAlignmentColumns),
  };
}

function positiveBudget(value: number | undefined, fallback: number): number {
  return value == null || !Number.isFinite(value) || value <= 0
    ? fallback
    : Math.floor(value);
}

export function indeterminateProteinConsequences(warning: string, priorWarnings: string[] = []): ProteinConsequenceReport {
  return {
    status: "indeterminate",
    cds: [],
    totals: {
      overlappingCds: 0,
      evaluatedCds: 0,
      indeterminateCds: 0,
      unchangedCds: 0,
      calls: {},
      events: {},
    },
    warnings: [...priorWarnings, warning],
  };
}

function normalizeSequence(sequence: string): string {
  // Plasmid sequences copied from FASTA/GenBank are often line-wrapped.
  // Treat formatting whitespace as formatting, not as ambiguous biological
  // bases that shift every downstream CDS coordinate.
  return [...sequence.replace(/\s+/gu, "")].map((base) => normalizeBase(base)).join("");
}

function normalizeBase(base: string): string {
  const upper = String(base ?? "").toUpperCase();
  if (upper === "U") return "T";
  if (upper === ".") return "-";
  return IUPAC_BASES.has(upper) || upper === "-" ? upper : "N";
}

function complementBase(base: string): string {
  return COMPLEMENT[base.toUpperCase()] ?? "N";
}

function isConcreteCodon(codon: string): boolean {
  return codon.length === 3 && [...codon].every((base) => DNA_BASES.has(base));
}

function basesCompatible(left: string, right: string): boolean {
  const leftMembers = IUPAC_MEMBERS[left] ?? "";
  const rightMembers = IUPAC_MEMBERS[right] ?? "";
  return [...leftMembers].some((base) => rightMembers.includes(base));
}

function wrapPosition(position: number, length: number): number {
  return ((position - 1) % length + length) % length + 1;
}

function mod3(value: number): 0 | 1 | 2 {
  return (((value % 3) + 3) % 3) as 0 | 1 | 2;
}

function frameDeltaAt(offset: number, events: InternalEvent[]): 0 | 1 | 2 {
  let delta: 0 | 1 | 2 = 0;
  for (const event of events) {
    if (event.codingOffset > offset) break;
    delta = event.frameDeltaAfter;
  }
  return delta;
}
