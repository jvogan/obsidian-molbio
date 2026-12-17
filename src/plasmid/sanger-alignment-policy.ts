/** Shared Sanger evidence policy for single-trace and MSA review. */
import type { AlignmentResult } from "./align";
import type { SangerAlignmentConfidence, SangerAlignmentResult } from "./sanger-msa";

export interface SangerPlacement {
  referenceStart: number;
  referenceSpan: number;
  /** Inclusive, one-based coordinates in the oriented query. */
  readStart: number;
  readEnd: number;
  strand: 1 | -1;
}

export interface SangerPlacementAssessment {
  status: "unique" | "ambiguous" | "unknown" | "resolved-by-raw";
  reason: "single-optimum" | "equal-optima" | "insufficient-discriminating-quality"
    | "missing-placement" | "no-positive-score" | "raw-support" | "raw-support-unavailable" | "manual-offset" | "opposite-strand";
  bestScore: number;
  /** One competing placement. */
  alternative?: SangerPlacement;
}

/** Human-readable assessment shared by the viewer, reports and exports. */
export function sangerPlacementLabel(placement?: SangerPlacementAssessment, circularLength?: number): string {
  if (!placement) return "";
  if (placement.status === "unique") return "Unique placement";
  if (placement.status === "resolved-by-raw") return "Placement resolved by raw read";
  if (placement.status === "unknown") return "Placement unknown";
  const alt = placement.alternative;
  const end = alt ? alt.referenceStart + alt.referenceSpan - 1 : 0;
  const detail = alt ? ` · competing locus ${alt.referenceStart}..${circularLength ? (end - 1) % circularLength + 1 : end} (${alt.strand === -1 ? "− reverse" : "+ forward"})` : "";
  return "Ambiguous placement" + detail;
}

/** Preserve a tracked kernel assessment when projecting columns directly.
 * Only the Sanger search can certify uniqueness across windows and strands. */
export function alignmentPlacement(result: AlignmentResult, explicit?: SangerPlacementAssessment): SangerPlacementAssessment {
  if (result.ambiguousPlacement && result.placement?.status !== "ambiguous") {
    return { status: "ambiguous", reason: "equal-optima", bestScore: result.score };
  }
  const tracked = result.placement;
  if (tracked?.status === "ambiguous" || tracked?.status === "unknown") return tracked;
  if (explicit) return explicit;
  if (tracked) return tracked;
  return result.ambiguousPlacement === false && result.score > 0
    ? { status: "unique", reason: "single-optimum", bestScore: result.score }
    : { status: "unknown", reason: "missing-placement", bestScore: result.score };
}

/** Legacy projected columns have no assessment. A tracked search always
 * supplies one, including an explicit unknown for an untracked worker. */
export function hasSupportedPlacement(alignment?: { placement?: SangerPlacementAssessment }): boolean {
  const placement = alignment?.placement;
  return placement?.status === "unique" || placement?.status === "resolved-by-raw";
}

/** A shorter perfect motif is not enough to confirm an otherwise longer read. */
export const MIN_SANGER_ALIGNED_BASES = 20;
export const MIN_SANGER_READ_COVERAGE = 0.5;
export const MIN_SANGER_ACCEPTED_IDENTITY = 0.9;
export const MIN_SANGER_ACCEPTED_NORMALIZED_SCORE = 0.7;
export const MIN_SANGER_WEAK_ALIGNED_BASES = 12;
export const MIN_SANGER_WEAK_NORMALIZED_SCORE = 0.2;
/** Unrelated real DNA reaches 45-67% identity in this local alignment: under 70% a read does not align. */
export const MIN_SANGER_WEAK_IDENTITY = 0.7;

/**
 * Only boundary contact proves an overhang. Keep the shorter complete source
 * as a denominator floor so an edge motif on a longer reference cannot pass.
 */
export function sangerReferenceCoverableReadLength(
  alignment: { templateStart: number; templateEnd: number; readStart: number; readEnd: number; alignedReadBases: number; circularReferenceLength?: number },
  readLength: number,
  referenceLength: number,
): number {
  if (!referenceLength || alignment.circularReferenceLength) return readLength;
  const left = alignment.templateStart === 1 ? Math.max(0, alignment.readStart - 1) : 0;
  const right = alignment.templateEnd === referenceLength ? Math.max(0, readLength - alignment.readEnd) : 0;
  return Math.max(alignment.alignedReadBases, Math.min(readLength, referenceLength), readLength - left - right);
}

export interface SangerAlignmentConfidenceInputs {
  placement?: SangerPlacementAssessment;
  templateStart: number;
  templateEnd: number;
  alignedReadBases: number;
  informativeAlignedBases: number;
  readCoverage: number;
  pairwiseIdentity: number;
  normalizedScore: number;
}

/**
 * Classify a local alignment for review/consensus/verification.
 *
 * A local hit must satisfy all length, coverage, identity, and normalized-score
 * gates to be accepted. This prevents a short or merely coincidental local
 * match from being promoted to sequence-confirmation evidence.
 */
export function classifySangerAlignmentConfidence(
  input: SangerAlignmentConfidenceInputs,
): SangerAlignmentConfidence {
  if (
    input.templateStart <= 0
    || input.templateEnd < input.templateStart
    || input.informativeAlignedBases < MIN_SANGER_WEAK_ALIGNED_BASES
    || input.normalizedScore < MIN_SANGER_WEAK_NORMALIZED_SCORE
    || input.pairwiseIdentity < MIN_SANGER_WEAK_IDENTITY
  ) {
    return "unaligned";
  }
  if (
    hasSupportedPlacement(input)
    && input.informativeAlignedBases >= MIN_SANGER_ALIGNED_BASES
    && input.readCoverage >= MIN_SANGER_READ_COVERAGE
    && input.pairwiseIdentity >= MIN_SANGER_ACCEPTED_IDENTITY
    && input.normalizedScore >= MIN_SANGER_ACCEPTED_NORMALIZED_SCORE
  ) {
    return "accepted";
  }
  return "weak";
}

/** Each failed gate as the full reason states it and as the read card shows it. */
function sangerAlignmentFailures(alignment: SangerAlignmentResult, retainedLength: number): Array<{ full: string; short: string }> {
  const failed: Array<{ full: string; short: string }> = [];
  const rawLength = alignment.coverageReadLength ?? retainedLength;
  const eligible = alignment.coverageEligibleBases ?? rawLength;
  const coverage = eligible > 0 ? alignment.alignedReadBases / eligible : 0;
  if (alignment.circularReferenceLength
    && alignment.alignedTemplate.replace(/-/g, "").length > alignment.circularReferenceLength) {
    const full = `The read runs past one full circle of the ${alignment.circularReferenceLength}-base reference; trim the read to at most one full circle and align again`;
    failed.push({ full, short: full });
  }
  if ((alignment.informativeAlignedBases ?? 0) < MIN_SANGER_ALIGNED_BASES) {
    const informative = alignment.informativeAlignedBases ?? 0;
    failed.push({ full: `${informative} informative aligned bases; needs ${MIN_SANGER_ALIGNED_BASES}`,
      short: `${informative} informative bases (needs ${MIN_SANGER_ALIGNED_BASES})` });
  }
  if (coverage < MIN_SANGER_READ_COVERAGE) {
    const basis = alignment.coverageUsesRetained ? "retained" : "raw";
    const percent = `${(coverage * 100).toFixed(1)}%`;
    failed.push({ full: `${percent} ${eligible < (alignment.coverageUsesRetained ? retainedLength : rawLength) ? "reference-coverable " : ""}${basis} call coverage; needs ${MIN_SANGER_READ_COVERAGE * 100}%`,
      short: `${percent} coverage (needs ${MIN_SANGER_READ_COVERAGE * 100}%)` });
  }
  if (alignment.pairwiseIdentity < MIN_SANGER_ACCEPTED_IDENTITY) {
    // Under the floor, identity is why the read does not align: it leads.
    const floor = alignment.pairwiseIdentity < MIN_SANGER_WEAK_IDENTITY;
    const percent = `${(alignment.pairwiseIdentity * 100).toFixed(1)}%`;
    const needs = floor ? `${MIN_SANGER_WEAK_IDENTITY * 100}% to align` : `${MIN_SANGER_ACCEPTED_IDENTITY * 100}%`;
    failed[floor ? "unshift" : "push"]({ full: `${percent} identity; needs ${needs}`, short: `${percent} identity (needs ${needs})` });
  }
  if ((alignment.normalizedScore ?? 0) < MIN_SANGER_ACCEPTED_NORMALIZED_SCORE) {
    const percent = `${((alignment.normalizedScore ?? 0) * 100).toFixed(1)}%`;
    failed.push({ full: `${percent} normalized score; needs ${MIN_SANGER_ACCEPTED_NORMALIZED_SCORE * 100}%`,
      short: `${percent} score (needs ${MIN_SANGER_ACCEPTED_NORMALIZED_SCORE * 100}%)` });
  }
  if (!hasSupportedPlacement(alignment)) {
    const full = alignment.placement?.reason === "opposite-strand" ? "Opposite strand scores higher"
      : alignment.placement?.reason === "insufficient-discriminating-quality"
      ? "Q20 calls do not distinguish the placement"
      : alignment.placement?.status === "ambiguous" ? "Multiple equally scoring placements" : "Placement could not be established";
    failed.push({ full, short: full });
  }
  return failed;
}

/** Explain the gates that failed, using the same thresholds as classification. */
export function sangerAlignmentFailureReason(alignment: SangerAlignmentResult, retainedLength: number): string {
  const rawLength = alignment.coverageReadLength ?? retainedLength;
  return `${sangerAlignmentFailures(alignment, retainedLength).map((failure) => failure.full).join(". ")} (${alignment.alignedReadBases} aligned, ${retainedLength} retained, ${rawLength} raw calls).`;
}

/** The read card's line: each failed gate's value and what it needs, "10.7% coverage (needs 50%)". */
export function sangerAlignmentFailureSummary(alignment: SangerAlignmentResult, retainedLength: number): string {
  return sangerAlignmentFailures(alignment, retainedLength).map((failure) => failure.short).join("; ");
}

export interface ProjectedAlignmentEvidence {
  mismatchPositions: number[];
  insertions: number;
  deletions: number;
  alignedReadBases: number;
  informativeAlignedBases: number;
  readCoverage: number;
  pairwiseIdentity: number;
  normalizedScore: number;
  evidenceScore: number;
}

/**
 * Derive confirmation statistics from the displayed pairwise columns.
 * Ambiguous calls are never matches or informative support, even when both
 * sides contain N. Gap and ambiguous columns remain in the identity/score
 * denominator so they cannot inflate confidence.
 */
export function projectAlignmentEvidence(
  alignedTemplate: string,
  alignedRead: string,
  templateStart: number,
  readLength: number,
): ProjectedAlignmentEvidence {
  const mismatchPositions: number[] = [];
  let insertions = 0;
  let deletions = 0;
  let identical = 0;
  let informativeAlignedBases = 0;
  let alignedReadBases = 0;
  let evidenceScore = 0;
  let templatePos = templateStart;
  const columns = Math.max(alignedTemplate.length, alignedRead.length);

  for (let i = 0; i < columns; i++) {
    const t = (alignedTemplate[i] ?? "-").toUpperCase().replace("U", "T");
    const r = (alignedRead[i] ?? "-").toUpperCase().replace("U", "T");
    if (r !== "-") alignedReadBases++;

    if (t === "-") {
      insertions++;
      evidenceScore -= 2;
      continue;
    }
    if (r === "-") {
      deletions++;
      evidenceScore -= 2;
      templatePos++;
      continue;
    }

    const informative = "ACGT".includes(t) && "ACGT".includes(r);
    if (informative) {
      informativeAlignedBases++;
      if (t === r) {
        identical++;
        evidenceScore += 2;
      } else {
        mismatchPositions.push(templatePos);
        evidenceScore -= 1;
      }
    }
    templatePos++;
  }

  const pairwiseColumns = Math.max(1, columns);
  const pairwiseIdentity = identical / pairwiseColumns;
  const bestPossibleScore = Math.max(1, alignedReadBases * 2);
  const normalizedScore = Math.max(0, Math.min(1, evidenceScore / bestPossibleScore));
  const safeReadLength = Math.max(0, Math.trunc(readLength));
  const readCoverage = safeReadLength > 0
    ? Math.min(1, alignedReadBases / safeReadLength)
    : 0;

  return {
    mismatchPositions,
    insertions,
    deletions,
    alignedReadBases,
    informativeAlignedBases,
    readCoverage,
    pairwiseIdentity,
    normalizedScore,
    evidenceScore,
  };
}
