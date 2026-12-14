import type { AlignmentOptions, AlignmentResult } from "./align";
import { consolidateReplacedResult } from "./replaced-spans";

/**
 * Local DNA comparison in the pairwise dialog and /align bridge: penalize
 * mismatches enough to stop at the edge of a shared region. The first gap
 * base costs -7 (open + extend). Keep align.ts defaults for Sanger/global.
 */
export const PAIRWISE_LOCAL_SCORING: Readonly<AlignmentOptions> = Object.freeze({
  matchScore: 2, mismatchPenalty: -3, gapOpen: -5, gapExtend: -2,
});

export interface PairwiseSequenceSource {
  sequence: string;
  topology?: string;
}

/**
 * Propose a B origin to test with the existing linear alignment kernel.
 * Exact cyclic copies are resolved first. Otherwise use unique shared 20-mers
 * near A's start; vote on their implied offsets to tolerate changed bases.
 * This is an origin heuristic, not an exhaustive cyclic DP or a strand search.
 * Without an unambiguous anchor we preserve the supplied origin. An anchor
 * can mistake an indel for an origin shift: callers must compare the proposed
 * alignment with the original order using chooseCircularPairwiseResult.
 */
export function prepareCircularPairwiseAlignment(
  a: PairwiseSequenceSource,
  b: PairwiseSequenceSource,
  hasSelectedRegion = false,
): { sequenceB: string; rotationB: number } {
  const unchanged = { sequenceB: b.sequence, rotationB: 0 };
  if (hasSelectedRegion || a.topology !== "circular" || b.topology !== "circular"
      || !a.sequence.length || !b.sequence.length) return unchanged;
  const seqA = a.sequence.toUpperCase();
  const seqB = b.sequence.toUpperCase();
  const doubled = seqB + seqB;
  let offset = seqA.length === seqB.length ? doubled.indexOf(seqA) : -1;
  if (offset < 0) {
    const k = 20;
    if (seqA.length < k || seqB.length < k) return unchanged;
    const positions = new Map<string, number>();
    for (let j = 0; j < seqB.length; j++) {
      const word = doubled.slice(j, j + k);
      if (/^[ACGT]+$/.test(word)) positions.set(word, positions.has(word) ? -1 : j);
    }
    const votes = new Map<number, number>();
    for (let i = 0; i <= Math.min(256, seqA.length - k); i++) {
      const j = positions.get(seqA.slice(i, i + k));
      if (j === undefined || j < 0) continue;
      const candidate = ((j - i) % seqB.length + seqB.length) % seqB.length;
      votes.set(candidate, (votes.get(candidate) ?? 0) + 1);
    }
    const ranked = [...votes].sort((a, b) => b[1] - a[1]);
    if (!ranked.length || (ranked[1] && ranked[0][1] === ranked[1][1])) return unchanged;
    offset = ranked[0][0];
  }
  if (offset <= 0) return unchanged;
  return { sequenceB: b.sequence.slice(offset) + b.sequence.slice(0, offset), rotationB: offset };
}

/** Map a running one-based B position to its source, including origin wraps. */
export function alignmentSourcePositionB(result: AlignmentResult, position: number): number {
  return result.circularBLength && position > 0
    ? ((position - 1) % result.circularBLength) + 1
    : position;
}

/** Keep aligned strings in display order while mapping spans to source B. */
export function mapCircularPairwiseResult(
  result: AlignmentResult,
  rotationB: number,
  lengthB: number,
): AlignmentResult {
  if (!rotationB) return result;
  const mapped = { ...result, circularBLength: lengthB, rotationB };
  const map = (position: number | undefined) => position && position > 0
    ? alignmentSourcePositionB(mapped, position + rotationB)
    : position;
  return { ...mapped, startB: map(result.startB), endB: map(result.endB) };
}

/** Accept a proposed origin only if its alignment improves score, then gaps. */
export function chooseCircularPairwiseResult(
  unrotated: AlignmentResult,
  rotated: AlignmentResult,
  rotationB: number,
  lengthB: number,
): AlignmentResult {
  const improves = rotated.score > unrotated.score
    || (rotated.score === unrotated.score && rotated.gaps < unrotated.gaps);
  return improves ? mapCircularPairwiseResult(rotated, rotationB, lengthB) : unrotated;
}

/** Global rows read a replaced region as one block of each sequence, as the
 * MSA does; run after the origin choice and before offsets, copy or save.
 * Local rows already stop at the region's edge and stay as aligned. */
export function consolidatePairwiseResult(result: AlignmentResult, mode: string): AlignmentResult {
  return mode === "global" ? consolidateReplacedResult(result) : result;
}

export function circularPairwiseRotationNote(result: AlignmentResult): string | undefined {
  return result.rotationB
    ? `B rotated to start at ${(result.rotationB + 1).toLocaleString("en-US")} to match A.`
    : undefined;
}
