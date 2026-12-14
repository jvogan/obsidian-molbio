import type { AlignmentResult } from "./align";

/** One-based reference coordinate, including positions traversed after the origin. */
export function circularReferencePosition(position: number, length: number): number {
  return length > 0 && position > 0 ? ((position - 1) % length) + 1 : position;
}

/** Include enough repeated prefix to search every possible read start. */
export function extendCircularReference(reference: string, readLength: number): string {
  if (!reference.length || readLength <= 0) return reference;
  return reference + reference.repeat(Math.ceil(readLength / reference.length)).slice(0, readLength);
}

/**
 * Keep a continuous traversal for pairwise columns, but anchor its start in
 * the first copy. Reporting maps each position (including the end) modulo N.
 */
export function normalizeCircularPairwiseAlignment(
  result: AlignmentResult,
  referenceSide: "A" | "B",
  referenceLength: number,
): AlignmentResult {
  const start = referenceSide === "A" ? result.startA : result.startB;
  const end = referenceSide === "A" ? result.endA : result.endB;
  if (!start || !end || referenceLength <= 0) return result;
  const shift = start - circularReferencePosition(start, referenceLength);
  return referenceSide === "A"
    ? { ...result, startA: start - shift, endA: end - shift }
    : { ...result, startB: start - shift, endB: end - shift };
}
