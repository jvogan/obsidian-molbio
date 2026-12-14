/** Replaced-region consolidation, shared by the MSA merge and pairwise Global
 * results. No Node imports, so the pairwise view code can use it. */
import type { AlignmentOptions, AlignmentResult } from "./align";
import { msaIdentityStats, msaIsDefiniteResidue } from "./msa-conservation";

/** A replaced region (one vector's insert for another's) has no homology to
 * score, yet affine gaps still buy short matches: the aligner spreads the
 * shorter side through the longer one as islands a few bases long, which then
 * read as substitutions and many deletions. Between two blocks that a
 * verifying word (20 exact bases, as `sharedBackboneAnchors` requires) fixes,
 * islands shorter on average than that word, outnumbered by the gap columns
 * around them, are coincidences: that span becomes one block of each row,
 * an insertion beside a deletion. Short variant regions, divergent homologs
 * (few gaps) and one block beside a long gap keep their traceback. A profile
 * consensus can mix rows that disagree, so its islands may be one row's real
 * block: `unanimous` (per residue of A and of B) limits the pass to spans
 * where every row of each side agrees. The bases the two blocks share at their
 * leading and trailing edges stay aligned matches outside them, so a block
 * claims only what differs. */
export function consolidateReplacedSpans(alignedA: string, alignedB: string, opts: AlignmentOptions | undefined,
  unanimous: [boolean[] | undefined, boolean[] | undefined] = [undefined, undefined]): { alignedA: string; alignedB: string; score: number } | undefined {
  const word = 20, length = alignedA.length;
  const { matchScore, mismatchPenalty, gapOpen, gapExtend } = { matchScore: 2, mismatchPenalty: -1, gapOpen: -5, gapExtend: -1, ...opts };
  // Each column's verified run length, counted from its end.
  const verified = new Int32Array(length + 1);
  for (let col = length - 1; col >= 0; col--) {
    verified[col] = alignedA[col] === alignedB[col] && msaIsDefiniteResidue(alignedA[col], "dna") ? verified[col + 1] + 1 : 0;
  }
  const outA: string[] = [], outB: string[] = [];
  // Residue positions of A and B at the current column, for `unanimous`.
  let at = 0, score = 0, changed = false, seenBlock = false, residueA = 0, residueB = 0;
  while (at < length) {
    if (verified[at] >= word) {
      outA.push(alignedA.slice(at, at + verified[at])); outB.push(alignedB.slice(at, at + verified[at]));
      residueA += verified[at]; residueB += verified[at];
      at += verified[at]; seenBlock = true;
      continue;
    }
    let end = at;
    while (end < length && verified[end] < word) end++;
    const span = [alignedA.slice(at, end), alignedB.slice(at, end)];
    let residuesA = 0, residuesB = 0, paired = 0, islands = 0, old = 0, agreed = true;
    for (let col = 0; col < span[0].length; col++) {
      const gapA = span[0][col] === "-", gapB = span[1][col] === "-";
      if (!gapA && unanimous[0]?.[residueA + residuesA] === false) agreed = false;
      if (!gapB && unanimous[1]?.[residueB + residuesB] === false) agreed = false;
      if (!gapA) residuesA++;
      if (!gapB) residuesB++;
      if (!gapA && !gapB) { paired++; old += span[0][col] === span[1][col] ? matchScore : mismatchPenalty; }
      else old += gapExtend + ((gapA ? span[0][col - 1] : span[1][col - 1]) === "-" ? 0 : gapOpen);
      if (!gapA && !gapB && (col === 0 || span[0][col - 1] === "-" || span[1][col - 1] === "-")) islands++;
    }
    residueA += residuesA; residueB += residuesB;
    if (seenBlock && agreed && end < length && Math.min(residuesA, residuesB) >= word && islands >= 2
      && paired < word * islands && span[0].length - paired > paired) {
      const blockA = span[0].replace(/-/g, ""), blockB = span[1].replace(/-/g, "");
      // Leading and trailing bases the two blocks share stay aligned matches
      // outside them, so the block is the minimal replacement.
      const same = (i: number, j: number) => blockA[i] === blockB[j] && msaIsDefiniteResidue(blockA[i], "dna");
      let head = 0, tail = 0;
      while (head < Math.min(blockA.length, blockB.length) && same(head, head)) head++;
      while (head + tail < Math.min(blockA.length, blockB.length) && same(blockA.length - 1 - tail, blockB.length - 1 - tail)) tail++;
      const midA = blockA.slice(head, blockA.length - tail), midB = blockB.slice(head, blockB.length - tail);
      outA.push(blockA.slice(0, head), midA, "-".repeat(midB.length), blockA.slice(blockA.length - tail));
      outB.push(blockB.slice(0, head), "-".repeat(midA.length), midB, blockB.slice(blockB.length - tail));
      score += (head + tail) * matchScore + gapOpen * (+!!midA.length + +!!midB.length) + gapExtend * (midA.length + midB.length) - old;
      changed = true;
    } else { outA.push(span[0]); outB.push(span[1]); }
    at = end;
  }
  return changed ? { alignedA: outA.join(""), alignedB: outB.join(""), score } : undefined;
}

/** The result with new DNA rows, and the identity, gaps and length they give. */
export function withAlignedRows(result: AlignmentResult, alignedA: string, alignedB: string, score: number): AlignmentResult {
  const { identity, ambiguousPositions } = msaIdentityStats([alignedA, alignedB], "dna");
  return { ...result, alignedA, alignedB, score, identity, alignmentLength: alignedA.length,
    gaps: (alignedA.match(/-/g)?.length ?? 0) + (alignedB.match(/-/g)?.length ?? 0),
    ...(ambiguousPositions ? { ambiguousPositions } : {}) };
}

/** A finished DNA result with its replaced spans consolidated, its score,
 * identity, gaps and length recomputed. Protein or matrix scoring, and rows
 * the pass leaves alone, return `result` itself. */
export function consolidateReplacedResult(result: AlignmentResult, opts?: AlignmentOptions,
  unanimous?: [boolean[] | undefined, boolean[] | undefined]): AlignmentResult {
  const next = opts?.scoringMatrix || (opts?.alphabet ?? result.alphabet) === "protein"
    ? undefined : consolidateReplacedSpans(result.alignedA, result.alignedB, opts, unanimous);
  return next ? withAlignedRows(result, next.alignedA, next.alignedB, result.score + next.score) : result;
}
