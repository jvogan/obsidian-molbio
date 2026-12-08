/**
 * align.ts — Pure sequence alignment algorithms.
 *
 * Zero Obsidian imports. Pure functions testable in Node.
 *
 * Implements:
 *   - `needlemanWunsch` — Global alignment (Gotoh affine-gap variant)
 *   - `smithWaterman`   — Local alignment  (Gotoh affine-gap variant)
 *
 * Both use the standard three-matrix Gotoh algorithm for affine gap
 * penalties (gapOpen + gapExtend), which better models insertions and
 * deletions than simple linear gap penalties.
 *
 * Synchronous and yielding kernels both use exact O(n * m) time with six
 * rolling Int32 score rows and one traceback byte per visited cell; a
 * certified iterative band accelerates similar global pairs, with exact full
 * fallback. Synchronous entry points cap `(n + 1) * (m + 1)` at 100,000,000
 * cells (~100 MB traceback); yielding worker entry points cap each input at
 * 20 kb (~400 MB worst-case traceback).
 */

import { type BlosumMatrix } from "./blosum62";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { msaIdentityStats, type MsaConservationAlphabet } from "./msa-conservation.ts";

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export interface AlignmentOptions {
  /** Identity interpretation; defaults to DNA, or protein with a substitution matrix. */
  alphabet?: MsaConservationAlphabet;
  /** Score for a matching base pair. Default: 2. */
  matchScore?: number;
  /** Penalty for a mismatched base pair (negative). Default: -1. */
  mismatchPenalty?: number;
  /** Penalty for opening a gap (negative). Default: -5. */
  gapOpen?: number;
  /** Penalty for extending a gap (negative). Default: -1. */
  gapExtend?: number;
  /**
   * Optional substitution matrix (e.g. BLOSUM62) for protein alignment.
   * When provided, the per-residue score is looked up from this matrix
   * instead of the scalar matchScore / mismatchPenalty.
   * Falls back to mismatchPenalty for pairs not found in the matrix.
   */
  scoringMatrix?: BlosumMatrix;
  /**
   * Global alignment only: gaps before either sequence's first residue and
   * after its last cost nothing, so a read past one end of the other places
   * by its overlap. Ignored by the banded whole-plasmid path.
   */
  freeEndGaps?: boolean;
}

export interface AlignmentResult {
  /** Aligned sequence A (with gap characters '-'). */
  alignedA: string;
  /** Aligned sequence B (with gap characters '-'). */
  alignedB: string;
  /** Alignment score. */
  score: number;
  /** Fraction identical (0–1), excluding columns containing ambiguous residues. */
  identity: number;
  /** Columns excluded from identity; absent when zero for older result consumers. */
  ambiguousPositions?: number;
  /** Protein results retain the alphabet for summary/export interpretation. */
  alphabet?: MsaConservationAlphabet;
  /** Total number of gap positions across both sequences. */
  gaps: number;
  /** Length of the alignment (including gaps). */
  alignmentLength: number;
  /**
   * 1-based inclusive span in the original input sequences.
   * A rotated circular B uses source coordinates: endB may precede startB
   * when the span crosses the origin (see circularBLength).
   *
   * These coordinates are especially important for local alignments: the
   * aligned strings alone do not reveal which occurrence of a repeated motif
   * was selected, nor which per-base quality scores belong to the alignment.
   */
  startA?: number;
  endA?: number;
  startB?: number;
  endB?: number;
  /** Source B's circular length when it was rotated before alignment. */
  circularBLength?: number;
  /** Zero-based source B offset used as the alignment origin. */
  rotationB?: number;
}

export function pairwiseComparedPositions(result: AlignmentResult): number {
  return result.alignmentLength - (result.ambiguousPositions ?? 0);
}

// ────────────────────────────────────────────────────────────────────────────
// Internal helpers
// ────────────────────────────────────────────────────────────────────────────

const NEG_INF = -1e9;
const MAX_ALIGNMENT_SEQUENCE_LENGTH = 100_000;
const MAX_ABSOLUTE_PATH_SCORE = 500_000_000;

/** Resolve options and fill defaults. */
function resolveOpts(opts?: AlignmentOptions) {
  if (opts !== undefined && (!opts || typeof opts !== "object" || Array.isArray(opts))) {
    throw new TypeError("Alignment options must be an object.");
  }
  const resolved = {
    alphabet: opts?.alphabet ?? (opts?.scoringMatrix ? "protein" : "dna"),
    matchScore:      opts?.matchScore      ??  2,
    mismatchPenalty: opts?.mismatchPenalty ?? -1,
    gapOpen:         opts?.gapOpen         ?? -5,
    gapExtend:       opts?.gapExtend       ?? -1,
    scoringMatrix:   opts?.scoringMatrix,
  };
  if (resolved.alphabet !== "dna" && resolved.alphabet !== "protein") throw new TypeError('Alignment alphabet must be "dna" or "protein".');
  for (const [name, value] of Object.entries({
    matchScore: resolved.matchScore,
    mismatchPenalty: resolved.mismatchPenalty,
    gapOpen: resolved.gapOpen,
    gapExtend: resolved.gapExtend,
  })) {
    // The DP kernel stores scores in Int32Array; fractions would silently truncate
    // every cell and NaN/Infinity would collapse to implementation-dependent
    // integers. Fail explicitly instead of returning a different alignment.
    if (!Number.isSafeInteger(value) || Math.abs(value) > 10_000) {
      throw new RangeError(`${name} must be a safe integer between -10000 and 10000.`);
    }
  }
  if (resolved.gapOpen > 0 || resolved.gapExtend > 0) {
    throw new RangeError("gapOpen and gapExtend must be non-positive penalties.");
  }
  return resolved;
}

function normalizeAlignmentInputs(seqA: string, seqB: string): [string, string] {
  if (typeof seqA !== "string" || typeof seqB !== "string") {
    throw new TypeError("Alignment sequences must be strings.");
  }
  if (seqA.length > MAX_ALIGNMENT_SEQUENCE_LENGTH || seqB.length > MAX_ALIGNMENT_SEQUENCE_LENGTH) {
    throw new RangeError(
      `Alignment sequences may contain at most ${MAX_ALIGNMENT_SEQUENCE_LENGTH.toLocaleString()} symbols each.`,
    );
  }
  return [seqA.toUpperCase(), seqB.toUpperCase()];
}

function validateScoringMatrixForInputs(
  scoringMatrix: BlosumMatrix | undefined,
  a: string,
  b: string,
): number {
  if (scoringMatrix === undefined) return 0;
  if (!scoringMatrix || typeof scoringMatrix !== "object") {
    throw new TypeError("Alignment scoringMatrix must be an object.");
  }
  const leftSymbols = new Set(a);
  const rightSymbols = new Set(b);
  let largestMagnitude = 0;
  for (const left of leftSymbols) {
    for (const right of rightSymbols) {
      const score = scoringMatrix[left]?.[right];
      if (score === undefined) continue; // documented mismatch-penalty fallback
      if (!Number.isSafeInteger(score) || Math.abs(score) > 10_000) {
        throw new RangeError(`scoringMatrix[${left}][${right}] must be a safe integer between -10000 and 10000.`);
      }
      largestMagnitude = Math.max(largestMagnitude, Math.abs(score));
    }
  }
  return largestMagnitude;
}

function validateAlignmentScoreRange(
  a: string,
  b: string,
  resolved: ReturnType<typeof resolveOpts>,
  matrixMagnitude: number,
): void {
  const largestStep = Math.max(
    Math.abs(resolved.matchScore),
    Math.abs(resolved.mismatchPenalty),
    Math.abs(resolved.gapOpen),
    Math.abs(resolved.gapExtend),
    matrixMagnitude,
  );
  // Any traceback path consumes at most a.length + b.length symbols. Keep all
  // reachable scores well inside Int32 and above the -1e9 unreachable-state
  // sentinel. This also protects the one-empty-sequence initialization path.
  const worstCaseMagnitude = largestStep * (a.length + b.length + 1);
  if (!Number.isSafeInteger(worstCaseMagnitude) || worstCaseMagnitude > MAX_ABSOLUTE_PATH_SCORE) {
    throw new RangeError(
      `Alignment score range is too large to compute safely (${worstCaseMagnitude.toLocaleString()} worst-case score; `
      + `${MAX_ABSOLUTE_PATH_SCORE.toLocaleString()} maximum). Reduce sequence length or scoring magnitudes.`,
    );
  }
}

/** Compute summary statistics from a pair of aligned strings. */
function computeStats(
  alignedA: string,
  alignedB: string,
  score: number,
  span?: { startA: number; endA: number; startB: number; endB: number },
  alphabet: MsaConservationAlphabet = "dna",
): AlignmentResult {
  const len = alignedA.length;
  let gaps    = 0;

  for (let i = 0; i < len; i++) {
    if (alignedA.charCodeAt(i) === 45 || alignedB.charCodeAt(i) === 45) {
      gaps++;
    }
  }

  const { identity, ambiguousPositions } = msaIdentityStats([alignedA, alignedB], alphabet);

  return {
    alignedA,
    alignedB,
    score,
    identity,
    ...(ambiguousPositions ? { ambiguousPositions } : {}),
    ...(alphabet === "protein" ? { alphabet } : {}),
    gaps,
    alignmentLength: len,
    ...(span ?? {}),
  };
}

/** Empty result for degenerate (empty-sequence) cases. */
function emptyResult(): AlignmentResult {
  return {
    alignedA: "",
    alignedB: "",
    score: 0,
    identity: 0,
    gaps: 0,
    alignmentLength: 0,
    startA: 0,
    endA: 0,
    startB: 0,
    endB: 0,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Compact 1-byte-traceback Gotoh DP kernel (shared by sync and yielding paths)
// ────────────────────────────────────────────────────────────────────────────

const INITIAL_BAND_EXTRA = 64;

function computeCertifyingBand(
  lengthA: number,
  lengthB: number,
  score: number,
  freeEnds: boolean,
): number {
  const difference = Math.abs(lengthA - lengthB);
  if (freeEnds) {
    return Math.max(difference, Math.floor(Math.max(lengthA, lengthB) - score / 2));
  }
  return Math.max(difference, Math.floor((lengthA + lengthB + 2 * difference - score) / 4));
}

function supportsExactIterativeGlobalBand(
  lengthA: number,
  lengthB: number,
  opts?: AlignmentOptions,
): boolean {
  return Math.max(lengthA, lengthB) >= 1_000
    && opts?.scoringMatrix === undefined
    && (opts?.matchScore ?? 2) === 2
    && (opts?.mismatchPenalty ?? -1) === -1
    && (opts?.gapOpen ?? -5) === -5
    && (opts?.gapExtend ?? -1) === -1;
}

/**
 * Exact optimality upper bound for any global alignment path leaving
 * |i - j| <= band (with +2 match, -1 mismatch, -5 gapOpen, -1 gapExtend).
 *
 * - Charged end gaps: exiting the band and returning to (n, m) requires at
 *   least `G = 2 * (band + 1) - |n - m|` gap columns; ignoring gap-open
 *   charges bounds the score by `n + m - 2 * G`.
 * - Free end gaps: any path visiting (i*, j*) with |i* - j*| >= band + 1 can
 *   pair at most `max(n, m) - (band + 1)` columns across its prefix and suffix
 *   combined; since gaps contribute <= 0, its score is at most
 *   `2 * (max(n, m) - (band + 1))`.
 *
 * Strict inequality (`candidate.score > bound`) excludes outside ties as well,
 * preserving exact traceback tie-breaking.
 */
function exactOutsideBandScoreBound(
  lengthA: number,
  lengthB: number,
  band: number,
  freeEnds: boolean,
): number {
  if (freeEnds) {
    return 2 * (Math.max(lengthA, lengthB) - (band + 1));
  }
  const difference = Math.abs(lengthA - lengthB);
  const minimumOutsideGaps = 2 * (band + 1) - difference;
  return lengthA + lengthB - 2 * minimumOutsideGaps;
}

function buildMatrixSubRows(
  a: string,
  b: string,
  scoringMatrix: BlosumMatrix,
  mis: number,
): Map<string, Int32Array> {
  const m = b.length;
  const rows = new Map<string, Int32Array>();
  for (let i = 0; i < a.length; i++) {
    const baseA = a[i];
    if (rows.has(baseA)) continue;
    const matRow = scoringMatrix[baseA];
    const subRow = new Int32Array(m);
    if (matRow) {
      for (let j = 0; j < m; j++) {
        subRow[j] = matRow[b[j]] ?? mis;
      }
    } else {
      subRow.fill(mis);
    }
    rows.set(baseA, subRow);
  }
  return rows;
}

/**
 * Synchronous, non-generator compact Gotoh kernel using six rolling Int32 score
 * rows plus a 1-byte-per-cell Int8Array traceback buffer (values 0..126 fit in
 * 7 bits with no sign issues).
 *
 * Bits 0–1 store M's predecessor (M/X/Y), bits 2/3 mark opening X/Y from M,
 * bits 4/5/6 mark local zero-score stops in M/X/Y. Ties match the exact
 * canonical order (M before X before Y; opening before extending).
 */
function runCompactAlignmentSync(
  a: string,
  b: string,
  local: boolean,
  resolved: ReturnType<typeof resolveOpts>,
  freeEnds: boolean,
  band: number | undefined,
  traceBuffer?: Int8Array,
): { result: AlignmentResult; trace: Int8Array } {
  const { matchScore, mismatchPenalty: mis, gapOpen: go, gapExtend: ge, scoringMatrix, alphabet } = resolved;
  const n = a.length;
  const m = b.length;
  const cols = m + 1;
  const codesB = scoringMatrix === undefined ? Uint16Array.from({ length: m }, (_, j) => b.charCodeAt(j)) : null;
  const matrixRows = scoringMatrix !== undefined ? buildMatrixSubRows(a, b, scoringMatrix, mis) : null;
  const traceCols = band === undefined ? cols : 2 * band + 1;
  const needed = (n + 1) * traceCols;
  const trace = traceBuffer && traceBuffer.length >= needed ? traceBuffer : new Int8Array(needed);

  let prevM = new Int32Array(cols), prevX = new Int32Array(cols), prevY = new Int32Array(cols);
  let currM = new Int32Array(cols), currX = new Int32Array(cols), currY = new Int32Array(cols);

  if (local) {
    trace.fill(112, 0, cols);
  } else {
    prevM.fill(NEG_INF); prevX.fill(NEG_INF); prevY.fill(NEG_INF);
    prevM[0] = 0;
    const maxInitJ = band === undefined ? m : Math.min(m, band);
    const row0Shift = band === undefined ? 0 : band;
    for (let j = 1; j <= maxInitJ; j++) {
      prevY[j] = freeEnds ? 0 : go + ge * j;
      trace[row0Shift + j] = j === 1 ? 8 : 0;
    }
  }

  let bestScore = 0, endI = 0, endJ = 0, endState = 0;
  let columnScore = NEG_INF, columnI = 0, columnState = 0;
  const goPlusGe = go + ge;

  for (let i = 1; i <= n; i++) {
    currM[0] = local ? 0 : NEG_INF;
    currX[0] = local ? 0 : (band !== undefined && i > band) ? NEG_INF : freeEnds ? 0 : go + ge * i;
    currY[0] = local ? 0 : NEG_INF;
    const traceOffset = i * traceCols + (band === undefined ? 0 : band - i);
    if (band === undefined || i <= band) {
      trace[traceOffset] = local ? 112 : i === 1 ? 4 : 0;
    }
    const firstJ = band === undefined ? 1 : Math.max(1, i - band);
    const lastJ = band === undefined ? m : Math.min(m, i + band);
    if (band !== undefined) {
      if (firstJ > 1) currM[firstJ - 1] = currX[firstJ - 1] = currY[firstJ - 1] = NEG_INF;
      if (lastJ > Math.min(m, i - 1 + band)) prevM[lastJ] = prevX[lastJ] = prevY[lastJ] = NEG_INF;
    }

    if (codesB !== null) {
      const codeA = a.charCodeAt(i - 1);
      if (!local) {
        for (let j = firstJ; j <= lastJ; j++) {
          const jm1 = j - 1;
          let direction = 0;
          let diagonal = prevM[jm1];
          const px = prevX[jm1];
          if (px > diagonal) { diagonal = px; direction = 1; }
          const py = prevY[jm1];
          if (py > diagonal) { diagonal = py; direction = 2; }
          const paired = diagonal + (codeA === codesB[jm1] ? matchScore : mis);
          const openX = prevM[j] + goPlusGe;
          const extendX = prevX[j] + ge;
          let x: number;
          if (openX >= extendX) { x = openX; direction |= 4; } else { x = extendX; }
          const openY = currM[jm1] + goPlusGe;
          const extendY = currY[jm1] + ge;
          let y: number;
          if (openY >= extendY) { y = openY; direction |= 8; } else { y = extendY; }
          currM[j] = paired;
          currX[j] = x;
          currY[j] = y;
          trace[traceOffset + j] = direction;
        }
      } else {
        for (let j = firstJ; j <= lastJ; j++) {
          const jm1 = j - 1;
          let direction = 0;
          let diagonal = prevM[jm1];
          const px = prevX[jm1];
          if (px > diagonal) { diagonal = px; direction = 1; }
          const py = prevY[jm1];
          if (py > diagonal) { diagonal = py; direction = 2; }
          let paired = diagonal + (codeA === codesB[jm1] ? matchScore : mis);
          const openX = prevM[j] + goPlusGe;
          const extendX = prevX[j] + ge;
          let x: number;
          if (openX >= extendX) { x = openX; direction |= 4; } else { x = extendX; }
          const openY = currM[jm1] + goPlusGe;
          const extendY = currY[jm1] + ge;
          let y: number;
          if (openY >= extendY) { y = openY; direction |= 8; } else { y = extendY; }
          if (paired <= 0) { paired = 0; direction |= 16; }
          if (x <= 0) { x = 0; direction |= 32; }
          if (y <= 0) { y = 0; direction |= 64; }
          if (paired > bestScore) { bestScore = paired; endI = i; endJ = j; endState = 0; }
          if (x > bestScore) { bestScore = x; endI = i; endJ = j; endState = 1; }
          if (y > bestScore) { bestScore = y; endI = i; endJ = j; endState = 2; }
          currM[j] = paired;
          currX[j] = x;
          currY[j] = y;
          trace[traceOffset + j] = direction;
        }
      }
    } else {
      const subRow = matrixRows!.get(a[i - 1])!;
      if (!local) {
        for (let j = firstJ; j <= lastJ; j++) {
          const jm1 = j - 1;
          let direction = 0;
          let diagonal = prevM[jm1];
          const px = prevX[jm1];
          if (px > diagonal) { diagonal = px; direction = 1; }
          const py = prevY[jm1];
          if (py > diagonal) { diagonal = py; direction = 2; }
          const paired = diagonal + subRow[jm1];
          const openX = prevM[j] + goPlusGe;
          const extendX = prevX[j] + ge;
          let x: number;
          if (openX >= extendX) { x = openX; direction |= 4; } else { x = extendX; }
          const openY = currM[jm1] + goPlusGe;
          const extendY = currY[jm1] + ge;
          let y: number;
          if (openY >= extendY) { y = openY; direction |= 8; } else { y = extendY; }
          currM[j] = paired;
          currX[j] = x;
          currY[j] = y;
          trace[traceOffset + j] = direction;
        }
      } else {
        for (let j = firstJ; j <= lastJ; j++) {
          const jm1 = j - 1;
          let direction = 0;
          let diagonal = prevM[jm1];
          const px = prevX[jm1];
          if (px > diagonal) { diagonal = px; direction = 1; }
          const py = prevY[jm1];
          if (py > diagonal) { diagonal = py; direction = 2; }
          let paired = diagonal + subRow[jm1];
          const openX = prevM[j] + goPlusGe;
          const extendX = prevX[j] + ge;
          let x: number;
          if (openX >= extendX) { x = openX; direction |= 4; } else { x = extendX; }
          const openY = currM[jm1] + goPlusGe;
          const extendY = currY[jm1] + ge;
          let y: number;
          if (openY >= extendY) { y = openY; direction |= 8; } else { y = extendY; }
          if (paired <= 0) { paired = 0; direction |= 16; }
          if (x <= 0) { x = 0; direction |= 32; }
          if (y <= 0) { y = 0; direction |= 64; }
          if (paired > bestScore) { bestScore = paired; endI = i; endJ = j; endState = 0; }
          if (x > bestScore) { bestScore = x; endI = i; endJ = j; endState = 1; }
          if (y > bestScore) { bestScore = y; endI = i; endJ = j; endState = 2; }
          currM[j] = paired;
          currX[j] = x;
          currY[j] = y;
          trace[traceOffset + j] = direction;
        }
      }
    }

    if (freeEnds && i < n && lastJ === m) {
      if (currM[m] > columnScore) { columnScore = currM[m]; columnI = i; columnState = 0; }
      if (currX[m] > columnScore) { columnScore = currX[m]; columnI = i; columnState = 1; }
      if (currY[m] > columnScore) { columnScore = currY[m]; columnI = i; columnState = 2; }
    }
    [prevM, currM] = [currM, prevM];
    [prevX, currX] = [currX, prevX];
    [prevY, currY] = [currY, prevY];
  }

  if (!local) {
    endI = n; endJ = m; bestScore = prevM[m]; endState = 0;
    if (prevX[m] > bestScore) { bestScore = prevX[m]; endState = 1; }
    if (prevY[m] > bestScore) { bestScore = prevY[m]; endState = 2; }
    if (freeEnds) {
      const minEndJ = band === undefined ? 0 : Math.max(0, n - band);
      for (let j = minEndJ; j < m; j++) {
        if (prevM[j] > bestScore) { bestScore = prevM[j]; endJ = j; endState = 0; }
        if (prevX[j] > bestScore) { bestScore = prevX[j]; endJ = j; endState = 1; }
        if (prevY[j] > bestScore) { bestScore = prevY[j]; endJ = j; endState = 2; }
      }
      if (columnScore > bestScore) { bestScore = columnScore; endI = columnI; endJ = m; endState = columnState; }
    }
  } else if (bestScore === 0) {
    return { result: emptyResult(), trace };
  }

  const rowA: string[] = [];
  const rowB: string[] = [];
  if (freeEnds) {
    for (let t = m; t > endJ; t--) { rowA.push("-"); rowB.push(b[t - 1]); }
    for (let t = n; t > endI; t--) { rowA.push(a[t - 1]); rowB.push("-"); }
  }
  let i = endI, j = endJ, state = endState;
  const bandShift = band === undefined ? 0 : band;
  while (i > 0 || j > 0) {
    const direction = trace[i * traceCols + (band === undefined ? j : j - i + bandShift)];
    if (local && (direction & (16 << state))) break;
    if (state === 1) {
      rowA.push(a[--i]); rowB.push("-"); state = direction & 4 ? 0 : 1;
    } else if (state === 2) {
      rowA.push("-"); rowB.push(b[--j]); state = direction & 8 ? 0 : 2;
    } else {
      rowA.push(a[--i]); rowB.push(b[--j]); state = direction & 3;
    }
  }
  return {
    result: computeStats(rowA.reverse().join(""), rowB.reverse().join(""), bestScore, {
      startA: i + 1, endA: freeEnds ? n : endI, startB: j + 1, endB: freeEnds ? m : endJ,
    }, alphabet),
    trace,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Public API
// ────────────────────────────────────────────────────────────────────────────

/**
 * Needleman-Wunsch global alignment.
 *
 * Aligns two DNA sequences end-to-end using affine gap penalties
 * (Gotoh algorithm). Returns the single optimal global alignment.
 */
export function needlemanWunsch(
  seqA: string,
  seqB: string,
  opts?: AlignmentOptions,
): AlignmentResult {
  const resolved = resolveOpts(opts);
  const { gapOpen: go, gapExtend: ge, scoringMatrix, alphabet } = resolved;

  const [a, b] = normalizeAlignmentInputs(seqA, seqB);
  const matrixMagnitude = validateScoringMatrixForInputs(scoringMatrix, a, b);
  validateAlignmentScoreRange(a, b, resolved, matrixMagnitude);

  if (a.length === 0 && b.length === 0) return emptyResult();
  if (a.length === 0) {
    return computeStats("-".repeat(b.length), b, go + ge * b.length, {
      startA: 0,
      endA: 0,
      startB: 1,
      endB: b.length,
    }, alphabet);
  }
  if (b.length === 0) {
    return computeStats(a, "-".repeat(a.length), go + ge * a.length, {
      startA: 1,
      endA: a.length,
      startB: 0,
      endB: 0,
    }, alphabet);
  }

  const cellCount = (a.length + 1) * (b.length + 1);
  if (cellCount > 100_000_000) {
    throw new Error(
      `Alignment too large: ${a.length} × ${b.length} = ${cellCount} cells ` +
      `(max 100,000,000). Use shorter sequences or a sub-range.`
    );
  }

  const freeEnds = opts?.freeEndGaps === true;
  let traceBuffer: Int8Array | undefined;

  if (supportsExactIterativeGlobalBand(a.length, b.length, opts)) {
    const difference = Math.abs(a.length - b.length);
    const minLen = Math.min(a.length, b.length);
    const initialBand = difference + INITIAL_BAND_EXTRA;
    if (2 * initialBand + 1 < minLen * 0.75) {
      const probe = runCompactAlignmentSync(a, b, false, resolved, freeEnds, initialBand, traceBuffer);
      traceBuffer = probe.trace;
      if (probe.result.score > exactOutsideBandScoreBound(a.length, b.length, initialBand, freeEnds)) {
        return probe.result;
      }
      const nextBand = computeCertifyingBand(a.length, b.length, probe.result.score, freeEnds);
      if (nextBand > initialBand && 2 * nextBand + 1 < minLen * 0.75) {
        const certified = runCompactAlignmentSync(a, b, false, resolved, freeEnds, nextBand, traceBuffer);
        traceBuffer = certified.trace;
        if (certified.result.score > exactOutsideBandScoreBound(a.length, b.length, nextBand, freeEnds)) {
          return certified.result;
        }
      }
    }
  }

  return runCompactAlignmentSync(a, b, false, resolved, freeEnds, undefined, traceBuffer).result;
}

/** Whole-plasmid worker budget: at most 400,040,001 traceback bytes. */
export const MAX_PAIRWISE_PLASMID_LENGTH = 20_000;
export const PAIRWISE_LENGTH_LIMIT_MESSAGE = "Select a region of at most 20,000 bp in each sequence to align larger plasmids.";

/** One request's reusable traceback storage. Leasing keeps concurrent calls isolated.
 * Only the largest returned buffer is cached; the request owns its lifetime.
 */
export class AlignmentTraceWorkspace {
  private available: Uint8Array | undefined;

  take(bytes: number): Uint8Array {
    const buffer = this.available;
    this.available = undefined;
    return buffer && buffer.length >= bytes ? buffer : new Uint8Array(bytes);
  }

  release(buffer: Uint8Array): void {
    if (!this.available || this.available.length < buffer.length) this.available = buffer;
  }
}

/** Exact global alignment with compact traceback and cooperative cancellation. */
export function needlemanWunschYielding(
  seqA: string, seqB: string, opts?: AlignmentOptions, signal?: AbortSignal,
  onProgress?: (fraction: number) => void, workspace?: AlignmentTraceWorkspace,
): Promise<AlignmentResult> {
  return compactAlignmentYielding(seqA, seqB, false, opts, signal, undefined, onProgress, workspace);
}

/** Exact local alignment with the same bounded slices and storage as global. */
export function smithWatermanYielding(
  seqA: string, seqB: string, opts?: AlignmentOptions, signal?: AbortSignal,
): Promise<AlignmentResult> {
  return compactAlignmentYielding(seqA, seqB, true, opts, signal);
}

/** Internal MSA profiles can grow beyond any one input when gap columns merge.
 * Bound their compact traceback independently; public pairwise keeps its 20 kb cap.
 */
export const MAX_MSA_PROFILE_CELLS = 600_000_000;
export function alignMsaProfileYielding(
  profile: string, sequence: string, local: boolean, opts?: AlignmentOptions, signal?: AbortSignal,
  onProgress?: (fraction: number) => void, workspace?: AlignmentTraceWorkspace,
): Promise<AlignmentResult> {
  return compactAlignmentYielding(profile, sequence, local, opts, signal, MAX_MSA_PROFILE_CELLS, onProgress, workspace);
}

/** The exact banded global path charges ends, including after a full retry. */
export function usesExactGlobalAlignmentBand(lengthA: number, lengthB: number, opts?: AlignmentOptions): boolean {
  return Math.max(lengthA, lengthB) >= 5_000 && Math.abs(lengthA - lengthB) <= 256
    && opts?.scoringMatrix === undefined && (opts?.matchScore ?? 2) === 2
    && (opts?.mismatchPenalty ?? -1) === -1 && (opts?.gapOpen ?? -5) === -5
    && (opts?.gapExtend ?? -1) === -1;
}

async function compactAlignmentYielding(
  seqA: string, seqB: string, local: boolean, opts?: AlignmentOptions, signal?: AbortSignal,
  profileCellLimit?: number,
  onProgress?: (fraction: number) => void, workspace = new AlignmentTraceWorkspace(),
): Promise<AlignmentResult> {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  const [a, b] = normalizeAlignmentInputs(seqA, seqB);
  if (profileCellLimit !== undefined && (a.length + 1) * (b.length + 1) > profileCellLimit) {
    throw new RangeError(`MSA profile exceeds the ${profileCellLimit.toLocaleString()}-cell merge limit; reduce the input.`);
  }
  let lastProgressAt = -Infinity;
  const report = (fraction: number, force = false): void => {
    const now = performance.now();
    if (onProgress && (force || now - lastProgressAt >= 50)) {
      onProgress(fraction);
      lastProgressAt = now;
    }
  };
  const run = async (band?: number, start = 0, span = 1): Promise<AlignmentResult> => {
    const work = compactAlignmentChunks(a, b, local, opts, signal, band, profileCellLimit, workspace);
    try {
      let step = work.next();
      while (!step.done) {
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        const deadline = performance.now() + 8;
        do { step = work.next(); } while (!step.done && performance.now() < deadline);
        if (!step.done) {
          report(start + span * step.value);
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
      }
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      return step.value;
    } finally {
      // Cancellation and callback errors can stop the consumer while the
      // generator is suspended. Close it so its leased trace is returned.
      work.return(undefined as never);
    }
  };
  const difference = Math.abs(a.length - b.length);
  const forcedBand = !local && usesExactGlobalAlignmentBand(a.length, b.length, opts);
  const useIterativeBand = forcedBand || (!local && supportsExactIterativeGlobalBand(a.length, b.length, opts));
  // Two near-equal long sequences keep the banded path and its charged end
  // gaps; its outside-score bound assumes them. Iterative doubling (64 -> 256
  // -> 1024 -> full) certifies exact optimality for larger indels too.
  if (useIterativeBand) {
    if (forcedBand) opts = { ...opts, freeEndGaps: false };
    const effectiveFreeEnds = opts?.freeEndGaps === true;
    const minLen = Math.min(a.length, b.length);
    const initialBand = difference + INITIAL_BAND_EXTRA;
    let progressOffset = 0;
    if (2 * initialBand + 1 < minLen * 0.75) {
      const probe = await run(initialBand, 0, 0.08);
      progressOffset = 0.08;
      if (probe.score > exactOutsideBandScoreBound(a.length, b.length, initialBand, effectiveFreeEnds)) {
        report(1, true);
        return probe;
      }
      const nextBand = computeCertifyingBand(a.length, b.length, probe.score, effectiveFreeEnds);
      if (nextBand > initialBand && 2 * nextBand + 1 < minLen * 0.75) {
        const certified = await run(nextBand, 0.08, 0.42);
        progressOffset = 0.5;
        if (certified.score > exactOutsideBandScoreBound(a.length, b.length, nextBand, effectiveFreeEnds)) {
          report(1, true);
          return certified;
        }
      }
    }
    const result = await run(undefined, progressOffset, 1 - progressOffset);
    report(1, true);
    return result;
  }
  const result = await run();
  report(1, true);
  return result;
}

/**
 * Full or diagonally banded Gotoh recurrence. Six rolling Int32 score
 * rows plus one traceback byte per visited cell replace three full Int32 matrices.
 * Bits 0–1 store M's predecessor (M/X/Y), bits 2/3 open X/Y from M;
 * bits 4/5/6 mark local zero-score stops in M/X/Y. Ties match traceback():
 * M before X before Y; opening before extending. This preserves aligned
 * strings and coordinates, not just the optimum score.
 */
function* compactAlignmentChunks(
  seqA: string, seqB: string, local: boolean, opts?: AlignmentOptions, signal?: AbortSignal, band?: number, profileCellLimit?: number, workspace = new AlignmentTraceWorkspace(),
): Generator<number, AlignmentResult> {
  const checkAbort = () => {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  };
  checkAbort();
  const resolved = resolveOpts(opts);
  const { matchScore, mismatchPenalty: mis, gapOpen: go, gapExtend: ge, scoringMatrix, alphabet } = resolved;
  const freeEnds = !local && opts?.freeEndGaps === true;
  const [a, b] = normalizeAlignmentInputs(seqA, seqB);
  validateAlignmentScoreRange(a, b, resolved, validateScoringMatrixForInputs(scoringMatrix, a, b));
  if (profileCellLimit === undefined && (a.length > MAX_PAIRWISE_PLASMID_LENGTH || b.length > MAX_PAIRWISE_PLASMID_LENGTH)) {
    throw new RangeError(PAIRWISE_LENGTH_LIMIT_MESSAGE);
  }
  if (!a.length || !b.length) return local ? emptyResult() : needlemanWunsch(a, b, opts);
  const n = a.length, m = b.length, cols = m + 1;
  // The default scoring path visits every residue pair. Cache B's symbols as
  // numbers once instead of creating/indexing one-character strings per cell.
  const codesB = scoringMatrix === undefined ? Uint16Array.from({ length: m }, (_, j) => b.charCodeAt(j)) : null;
  const matrixRows = scoringMatrix !== undefined ? buildMatrixSubRows(a, b, scoringMatrix, mis) : null;
  const traceCols = band === undefined ? cols : 2 * band + 1;
  const traceIndex = (i: number, j: number) => i * traceCols + (band === undefined ? j : j - i + band);
  // Every visited cell and traceback boundary is overwritten below, so a
  // reused buffer needs no clearing, including local and banded paths.
  const trace = workspace.take((n + 1) * traceCols);
  try {
    let prevM = new Int32Array(cols), prevX = new Int32Array(cols), prevY = new Int32Array(cols);
    let currM = new Int32Array(cols), currX = new Int32Array(cols), currY = new Int32Array(cols);
    if (local) {
      trace.fill(112, 0, cols);
    } else {
      prevM.fill(NEG_INF); prevX.fill(NEG_INF); prevY.fill(NEG_INF);
      prevM[0] = 0;
      for (let j = 1; j <= Math.min(m, band ?? m); j++) {
        prevY[j] = freeEnds ? 0 : go + ge * j;
        trace[traceIndex(0, j)] = j === 1 ? 8 : 0;
      }
    }
    let bestScore = 0, endI = 0, endJ = 0, endState = 0;
    // With free end gaps, the best end in the last column (rows above the last).
    let columnScore = NEG_INF, columnI = 0, columnState = 0;
    const goPlusGe = go + ge;
    const estRowWidth = band === undefined ? m : Math.min(m, 2 * band + 1);
    const yieldEveryRows = Math.max(1, Math.floor(32_768 / Math.max(1, estRowWidth)));
    let rowsUntilYield = yieldEveryRows;

    for (let i = 1; i <= n; i++) {
      currM[0] = local ? 0 : NEG_INF;
      currX[0] = local ? 0 : (band !== undefined && i > band) ? NEG_INF : freeEnds ? 0 : go + ge * i;
      currY[0] = local ? 0 : NEG_INF;
      if (band === undefined || i <= band) trace[traceIndex(i, 0)] = local ? 112 : i === 1 ? 4 : 0;
      const firstJ = band === undefined ? 1 : Math.max(1, i - band);
      const lastJ = band === undefined ? m : Math.min(m, i + band);
      if (band !== undefined) {
        if (firstJ > 1) currM[firstJ - 1] = currX[firstJ - 1] = currY[firstJ - 1] = NEG_INF;
        if (lastJ > Math.min(m, i - 1 + band)) prevM[lastJ] = prevX[lastJ] = prevY[lastJ] = NEG_INF;
      }
      const traceOffset = i * traceCols + (band === undefined ? 0 : band - i);

      if (codesB !== null) {
        const codeA = a.charCodeAt(i - 1);
        if (!local) {
          for (let j = firstJ; j <= lastJ; j++) {
            const jm1 = j - 1;
            let direction = 0;
            let diagonal = prevM[jm1];
            const px = prevX[jm1];
            if (px > diagonal) { diagonal = px; direction = 1; }
            const py = prevY[jm1];
            if (py > diagonal) { diagonal = py; direction = 2; }
            const paired = diagonal + (codeA === codesB[jm1] ? matchScore : mis);
            const openX = prevM[j] + goPlusGe;
            const extendX = prevX[j] + ge;
            let x: number;
            if (openX >= extendX) { x = openX; direction |= 4; } else { x = extendX; }
            const openY = currM[jm1] + goPlusGe;
            const extendY = currY[jm1] + ge;
            let y: number;
            if (openY >= extendY) { y = openY; direction |= 8; } else { y = extendY; }
            currM[j] = paired; currX[j] = x; currY[j] = y;
            trace[traceOffset + j] = direction;
          }
        } else {
          for (let j = firstJ; j <= lastJ; j++) {
            const jm1 = j - 1;
            let direction = 0;
            let diagonal = prevM[jm1];
            const px = prevX[jm1];
            if (px > diagonal) { diagonal = px; direction = 1; }
            const py = prevY[jm1];
            if (py > diagonal) { diagonal = py; direction = 2; }
            let paired = diagonal + (codeA === codesB[jm1] ? matchScore : mis);
            const openX = prevM[j] + goPlusGe;
            const extendX = prevX[j] + ge;
            let x: number;
            if (openX >= extendX) { x = openX; direction |= 4; } else { x = extendX; }
            const openY = currM[jm1] + goPlusGe;
            const extendY = currY[jm1] + ge;
            let y: number;
            if (openY >= extendY) { y = openY; direction |= 8; } else { y = extendY; }
            if (paired <= 0) { paired = 0; direction |= 16; }
            if (x <= 0) { x = 0; direction |= 32; }
            if (y <= 0) { y = 0; direction |= 64; }
            if (paired > bestScore) { bestScore = paired; endI = i; endJ = j; endState = 0; }
            if (x > bestScore) { bestScore = x; endI = i; endJ = j; endState = 1; }
            if (y > bestScore) { bestScore = y; endI = i; endJ = j; endState = 2; }
            currM[j] = paired; currX[j] = x; currY[j] = y;
            trace[traceOffset + j] = direction;
          }
        }
      } else {
        const subRow = matrixRows!.get(a[i - 1])!;
        if (!local) {
          for (let j = firstJ; j <= lastJ; j++) {
            const jm1 = j - 1;
            let direction = 0;
            let diagonal = prevM[jm1];
            const px = prevX[jm1];
            if (px > diagonal) { diagonal = px; direction = 1; }
            const py = prevY[jm1];
            if (py > diagonal) { diagonal = py; direction = 2; }
            const paired = diagonal + subRow[jm1];
            const openX = prevM[j] + goPlusGe;
            const extendX = prevX[j] + ge;
            let x: number;
            if (openX >= extendX) { x = openX; direction |= 4; } else { x = extendX; }
            const openY = currM[jm1] + goPlusGe;
            const extendY = currY[jm1] + ge;
            let y: number;
            if (openY >= extendY) { y = openY; direction |= 8; } else { y = extendY; }
            currM[j] = paired; currX[j] = x; currY[j] = y;
            trace[traceOffset + j] = direction;
          }
        } else {
          for (let j = firstJ; j <= lastJ; j++) {
            const jm1 = j - 1;
            let direction = 0;
            let diagonal = prevM[jm1];
            const px = prevX[jm1];
            if (px > diagonal) { diagonal = px; direction = 1; }
            const py = prevY[jm1];
            if (py > diagonal) { diagonal = py; direction = 2; }
            let paired = diagonal + subRow[jm1];
            const openX = prevM[j] + goPlusGe;
            const extendX = prevX[j] + ge;
            let x: number;
            if (openX >= extendX) { x = openX; direction |= 4; } else { x = extendX; }
            const openY = currM[jm1] + goPlusGe;
            const extendY = currY[jm1] + ge;
            let y: number;
            if (openY >= extendY) { y = openY; direction |= 8; } else { y = extendY; }
            if (paired <= 0) { paired = 0; direction |= 16; }
            if (x <= 0) { x = 0; direction |= 32; }
            if (y <= 0) { y = 0; direction |= 64; }
            if (paired > bestScore) { bestScore = paired; endI = i; endJ = j; endState = 0; }
            if (x > bestScore) { bestScore = x; endI = i; endJ = j; endState = 1; }
            if (y > bestScore) { bestScore = y; endI = i; endJ = j; endState = 2; }
            currM[j] = paired; currX[j] = x; currY[j] = y;
            trace[traceOffset + j] = direction;
          }
        }
      }

      if (freeEnds && i < n && lastJ === m) {
        if (currM[m] > columnScore) { columnScore = currM[m]; columnI = i; columnState = 0; }
        if (currX[m] > columnScore) { columnScore = currX[m]; columnI = i; columnState = 1; }
        if (currY[m] > columnScore) { columnScore = currY[m]; columnI = i; columnState = 2; }
      }
      [prevM, currM] = [currM, prevM];
      [prevX, currX] = [currX, prevX];
      [prevY, currY] = [currY, prevY];
      if (--rowsUntilYield === 0) {
        rowsUntilYield = yieldEveryRows;
        yield i / n;
      }
    }
    checkAbort();
    if (!local) {
      endI = n; endJ = m; bestScore = prevM[m]; endState = 0;
      if (prevX[m] > bestScore) { bestScore = prevX[m]; endState = 1; }
      if (prevY[m] > bestScore) { bestScore = prevY[m]; endState = 2; }
      // Free end gaps: the alignment may end in the last row or column, the
      // other sequence's remaining residues trailing against gaps.
      const minEndJ = band === undefined ? 0 : Math.max(0, n - band);
      for (let j = minEndJ; freeEnds && j < m; j++) {
        if (prevM[j] > bestScore) { bestScore = prevM[j]; endJ = j; endState = 0; }
        if (prevX[j] > bestScore) { bestScore = prevX[j]; endJ = j; endState = 1; }
        if (prevY[j] > bestScore) { bestScore = prevY[j]; endJ = j; endState = 2; }
      }
      if (columnScore > bestScore) { bestScore = columnScore; endI = columnI; endJ = m; endState = columnState; }
    } else if (bestScore === 0) return emptyResult();
    const rowA: string[] = [], rowB: string[] = [];
    for (let t = m; freeEnds && t > endJ; t--) { rowA.push("-"); rowB.push(b[t - 1]); }
    for (let t = n; freeEnds && t > endI; t--) { rowA.push(a[t - 1]); rowB.push("-"); }
    let i = endI, j = endJ, state = endState;
    while (i > 0 || j > 0) {
      const direction = trace[traceIndex(i, j)];
      if (local && (direction & (16 << state))) break;
      if (state === 1) {
        rowA.push(a[--i]); rowB.push("-"); state = direction & 4 ? 0 : 1;
      } else if (state === 2) {
        rowA.push("-"); rowB.push(b[--j]); state = direction & 8 ? 0 : 2;
      } else {
        rowA.push(a[--i]); rowB.push(b[--j]); state = direction & 3;
      }
    }
    return computeStats(rowA.reverse().join(""), rowB.reverse().join(""), bestScore, {
      startA: i + 1, endA: freeEnds ? n : endI, startB: j + 1, endB: freeEnds ? m : endJ,
    }, alphabet);
  } finally {
    workspace.release(trace);
  }
}

/**
 * Smith-Waterman local alignment.
 *
 * Finds the highest-scoring local alignment between two DNA sequences
 * using affine gap penalties (Gotoh algorithm). Returns the single
 * best local alignment.
 */
export function smithWaterman(
  seqA: string,
  seqB: string,
  opts?: AlignmentOptions,
): AlignmentResult {
  const resolved = resolveOpts(opts);
  const { scoringMatrix } = resolved;

  const [a, b] = normalizeAlignmentInputs(seqA, seqB);
  const matrixMagnitude = validateScoringMatrixForInputs(scoringMatrix, a, b);
  validateAlignmentScoreRange(a, b, resolved, matrixMagnitude);

  if (a.length === 0 || b.length === 0) return emptyResult();

  const cellCount = (a.length + 1) * (b.length + 1);
  if (cellCount > 100_000_000) {
    throw new Error(
      `Alignment too large: ${a.length} × ${b.length} = ${cellCount} cells ` +
      `(max 100,000,000). Use shorter sequences or a sub-range.`
    );
  }

  return runCompactAlignmentSync(a, b, true, resolved, false, undefined).result;
}
