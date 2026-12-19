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

import type { BlosumMatrix } from "./blosum62";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { msaIdentityStats, type MsaConservationAlphabet } from "./msa-conservation.ts";

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export interface AlignmentOptions {
  /** Track distinct positive local optima without changing the selected traceback. */
  trackPlacement?: boolean;
  /** Period of an extended circular B. Equivalent copies count once. */
  placementPeriodB?: number;
  /** Masked DNA query positions consume a base without reward or penalty. */
  neutralQueryAmbiguity?: boolean;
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

export interface LocalAlignmentSpan {
  startA: number;
  endA: number;
  startB: number;
  endB: number;
}

export interface AlignmentResult {
  /** Absent unless local tracking ran. Internal traceback ties count once. */
  ambiguousPlacement?: boolean;
  alternativePlacement?: LocalAlignmentSpan;
  /** Added by Sanger search after combining windows and orientations. */
  placement?: import("./sanger-alignment-policy").SangerPlacementAssessment;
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
 * For each positive state keep the two distinct optimal starts with the
 * smallest prior peak scores. At a new endpoint only paths that have never
 * reached this score before are new placements. This discards zero-net tails
 * even when they contain mismatches. Two witnesses suffice because all paths
 * entering one state share every possible continuation, and taking a maximum
 * with the new score preserves peak ordering. Predecessor states partition
 * paths by their last operation. Zero states give just one local restart.
 */
class LocalPlacements {
  private starts: Uint32Array;
  private peaks: Int32Array;
  private best = 0;
  private first?: LocalAlignmentSpan;
  private alternative?: LocalAlignmentSpan;
  private cols: number;
  private period: number;

  constructor(cols: number, period = cols) {
    if (!Number.isSafeInteger(period) || period < 1) throw new RangeError("Invalid placement period.");
    this.period = period;
    this.cols = cols;
    // Two rows, three states per cell and two witnesses per state.
    this.starts = new Uint32Array(12 * cols);
    this.peaks = new Int32Array(12 * cols);
  }

  private sameSpan(span: LocalAlignmentSpan): boolean {
    const first = this.first!;
    return first.startA === span.startA && first.endA === span.endA
      && first.endB - first.startB === span.endB - span.startB
      && (first.startB - span.startB) % this.period === 0;
  }

  witness(winner: AlignmentResult): LocalAlignmentSpan | undefined {
    if (!this.alternative || !this.first) return undefined;
    return this.sameSpan({ startA: winner.startA!, endA: winner.endA!, startB: winner.startB!, endB: winner.endB! })
      ? this.alternative : this.first;
  }

  private record(start: number, i: number, j: number, score: number): void {
    const span = { startA: Math.floor(start / this.cols), startB: start % this.cols, endA: i, endB: j };
    if (score > this.best) {
      this.best = score;
      this.first = span;
      this.alternative = undefined;
    } else if (score === this.best && !this.alternative && !this.sameSpan(span)) {
      this.alternative = span;
    }
  }

  // The three source slots are contiguous pairs, in M, X, Y order.
  private merge(dest: number, src: number, score: number, fromM: boolean, fromX: boolean, fromY: boolean,
    i: number, j: number): void {
    const starts = this.starts, peaks = this.peaks;
    let one = 0, two = 0, low = Infinity, high = Infinity;
    for (let k = 0; k < 6; k += 2) {
      if (!(k === 0 ? fromM : k === 2 ? fromX : fromY)) continue;
      for (let u = src + k; u < src + k + 2 && starts[u]; u++) {
        const peak = peaks[u];
        // All paths from one start to this cell describe the same placement.
        // Keep the lowest prior peak for each distinct start.
        if (starts[u] === one) {
          low = Math.min(low, peak);
        } else if (starts[u] === two) {
          if (peak < low) { two = one; high = low; one = starts[u]; low = peak; }
          else high = Math.min(high, peak);
        } else if (peak < low) {
          high = low; two = one; low = peak; one = starts[u];
        } else if (peak < high) {
          high = peak; two = starts[u];
        }
      }
    }
    if (!one) { one = i * this.cols + j; low = 0; }
    if (score >= this.best && low < score && (score > this.best || !this.alternative)) {
      this.record(one, i, j, score);
      if (high < score) this.record(two, i, j, score);
    }
    starts[dest] = one;
    starts[dest + 1] = two;
    peaks[dest] = Math.max(low, score);
    peaks[dest + 1] = Math.max(high, score);
  }

  visit(i: number, j: number, paired: number, x: number, y: number, diagonal: number,
    pm: Int32Array, px: Int32Array, py: Int32Array, cm: Int32Array, cx: Int32Array, cy: Int32Array,
    open: number, extend: number): void {
    const here = ((i & 1) * this.cols + j) * 6;
    const above = (((i - 1) & 1) * this.cols + j) * 6;
    const left = j - 1;
    if (paired > 0) this.merge(here, above - 6, paired,
      pm[left] === diagonal, px[left] === diagonal, py[left] === diagonal, i, j);
    else this.starts[here] = 0;
    if (x > 0) this.merge(here + 2, above, x, pm[j] + open === x, px[j] + extend === x, py[j] + open === x, i, j);
    else this.starts[here + 2] = 0;
    if (y > 0) this.merge(here + 4, here - 6, y, cm[left] + open === y, cx[left] + open === y, cy[left] + extend === y, i, j);
    else this.starts[here + 4] = 0;
  }
}

/** Drain the same row generator synchronously under the caller's cell cap. */
function runCompactAlignmentSync(
  a: string, b: string, local: boolean, opts?: AlignmentOptions, band?: number,
  workspace = new TraceWorkspace(length => new Int8Array(length)),
): AlignmentResult {
  const rows = compactAlignmentChunks(a, b, local, opts, undefined, band, 100_000_000, workspace);
  let step = rows.next();
  while (!step.done) step = rows.next();
  return step.value;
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
  const workspace = new TraceWorkspace(length => new Int8Array(length));

  if (supportsExactIterativeGlobalBand(a.length, b.length, opts)) {
    const difference = Math.abs(a.length - b.length);
    const minLen = Math.min(a.length, b.length);
    const initialBand = difference + INITIAL_BAND_EXTRA;
    if (2 * initialBand + 1 < minLen * 0.75) {
      const probe = runCompactAlignmentSync(a, b, false, opts, initialBand, workspace);
      if (probe.score > exactOutsideBandScoreBound(a.length, b.length, initialBand, freeEnds)) {
        return probe;
      }
      const nextBand = computeCertifyingBand(a.length, b.length, probe.score, freeEnds);
      if (nextBand > initialBand && 2 * nextBand + 1 < minLen * 0.75) {
        const certified = runCompactAlignmentSync(a, b, false, opts, nextBand, workspace);
        if (certified.score > exactOutsideBandScoreBound(a.length, b.length, nextBand, freeEnds)) {
          return certified;
        }
      }
    }
  }

  return runCompactAlignmentSync(a, b, false, opts, undefined, workspace);
}

/** Whole-plasmid worker budget: at most 400,040,001 traceback bytes. */
export const MAX_PAIRWISE_PLASMID_LENGTH = 20_000;
export const PAIRWISE_LENGTH_LIMIT_MESSAGE = "Select a region of at most 20,000 bp in each sequence to align larger plasmids.";

/** One request's reusable traceback storage. Leasing keeps concurrent calls isolated.
 * Only the largest returned buffer is cached; the request owns its lifetime.
 */
class TraceWorkspace<T extends Int8Array | Uint8Array> {
  private available: T | undefined;
  private allocate: (length: number) => T;

  constructor(allocate: (length: number) => T) {
    this.allocate = allocate;
  }

  take(bytes: number): T {
    const buffer = this.available;
    this.available = undefined;
    return buffer && buffer.length >= bytes ? buffer : this.allocate(bytes);
  }

  release(buffer: T): void {
    if (!this.available || this.available.length < buffer.length) this.available = buffer;
  }
}

export class AlignmentTraceWorkspace extends TraceWorkspace<Uint8Array> {
  constructor() { super(length => new Uint8Array(length)); }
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
 * Two bits per state (M, X, Y) encode its predecessor or local stop (3).
 * Existing ties prefer M for opens, then extension, then switching gaps.
 */
function* compactAlignmentChunks(
  seqA: string, seqB: string, local: boolean, opts?: AlignmentOptions, signal?: AbortSignal, band?: number, profileCellLimit?: number, workspace: TraceWorkspace<Uint8Array | Int8Array> = new AlignmentTraceWorkspace(),
): Generator<number, AlignmentResult> {
  const checkAbort = () => {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  };
  checkAbort();
  const resolved = resolveOpts(opts);
  const { matchScore, mismatchPenalty: mis, gapOpen: go, gapExtend: ge, scoringMatrix, alphabet } = resolved;
  const freeEnds = !local && opts?.freeEndGaps === true;
  // Score U as T while returning the original RNA residues in traceback.
  const [rowSequenceA, rowSequenceB] = normalizeAlignmentInputs(seqA, seqB);
  const a = alphabet === "dna" ? rowSequenceA.replace(/U/g, "T") : rowSequenceA;
  const b = alphabet === "dna" ? rowSequenceB.replace(/U/g, "T") : rowSequenceB;
  validateAlignmentScoreRange(a, b, resolved, validateScoringMatrixForInputs(scoringMatrix, a, b));
  if (profileCellLimit === undefined && (a.length > MAX_PAIRWISE_PLASMID_LENGTH || b.length > MAX_PAIRWISE_PLASMID_LENGTH)) {
    throw new RangeError(PAIRWISE_LENGTH_LIMIT_MESSAGE);
  }
  if (!a.length || !b.length) return local ? emptyResult() : needlemanWunsch(rowSequenceA, rowSequenceB, opts);
  const n = a.length, m = b.length, cols = m + 1;
  // The default scoring path visits every residue pair. Cache B's symbols as
  // numbers once instead of creating/indexing one-character strings per cell.
  const codesB = scoringMatrix === undefined ? Uint16Array.from({ length: m }, (_, j) => b.charCodeAt(j)) : null;
  const matrixRows = scoringMatrix !== undefined ? buildMatrixSubRows(a, b, scoringMatrix, mis) : null;
  const ambiguousB = alphabet === "dna" && /[^ACGT]/.test(b)
    ? Uint8Array.from(b, (base) => Number(!"ACGT".includes(base))) : undefined;
  const placements = local && opts?.trackPlacement ? new LocalPlacements(cols, opts.placementPeriodB) : undefined;
  const traceCols = band === undefined ? cols : 2 * band + 1;
  const traceIndex = (i: number, j: number) => i * traceCols + (band === undefined ? j : j - i + band);
  // Every visited cell and traceback boundary is overwritten below, so a
  // reused buffer needs no clearing, including local and banded paths.
  const trace = workspace.take((n + 1) * traceCols);
  try {
    let prevM = new Int32Array(cols), prevX = new Int32Array(cols), prevY = new Int32Array(cols);
    let currM = new Int32Array(cols), currX = new Int32Array(cols), currY = new Int32Array(cols);
    if (local) {
      trace.fill(63, 0, cols);
    } else {
      prevM.fill(NEG_INF); prevX.fill(NEG_INF); prevY.fill(NEG_INF);
      prevM[0] = 0;
      for (let j = 1; j <= Math.min(m, band ?? m); j++) {
        prevY[j] = freeEnds ? 0 : go + ge * j;
        trace[traceIndex(0, j)] = j === 1 ? 0 : 32;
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
      if (band === undefined || i <= band) trace[traceIndex(i, 0)] = local ? 63 : i === 1 ? 0 : 4;
      const firstJ = band === undefined ? 1 : Math.max(1, i - band);
      const lastJ = band === undefined ? m : Math.min(m, i + band);
      if (band !== undefined) {
        if (firstJ > 1) currM[firstJ - 1] = currX[firstJ - 1] = currY[firstJ - 1] = NEG_INF;
        if (lastJ > Math.min(m, i - 1 + band)) prevM[lastJ] = prevX[lastJ] = prevY[lastJ] = NEG_INF;
      }
      const traceOffset = i * traceCols + (band === undefined ? 0 : band - i);

      const codeA = a.charCodeAt(i - 1);
      const subRow = matrixRows?.get(a[i - 1]);
      const definiteA = alphabet !== "dna" || "ACGT".includes(a[i - 1]);
      const neutral = !definiteA && opts?.neutralQueryAmbiguity;
      for (let j = firstJ; j <= lastJ; j++) {
        const jm1 = j - 1;
        let direction = 0;
        let diagonal = prevM[jm1];
        if (prevX[jm1] > diagonal) { diagonal = prevX[jm1]; direction = 1; }
        if (prevY[jm1] > diagonal) { diagonal = prevY[jm1]; direction = 2; }
        const substitution = neutral ? 0 : !definiteA || ambiguousB?.[jm1] ? Math.min(0, mis)
          : subRow ? subRow[jm1] : codeA === codesB![jm1] ? matchScore : mis;
        let paired = diagonal + substitution;
        let x = prevM[j] + goPlusGe, fromX = 0;
        if (prevX[j] + ge > x) { x = prevX[j] + ge; fromX = 1; }
        if (prevY[j] + goPlusGe > x) { x = prevY[j] + goPlusGe; fromX = 2; }
        let y = currM[jm1] + goPlusGe, fromY = 0;
        if (currY[jm1] + ge > y) { y = currY[jm1] + ge; fromY = 2; }
        if (currX[jm1] + goPlusGe > y) { y = currX[jm1] + goPlusGe; fromY = 1; }
        if (local) {
          if (paired <= 0) { paired = 0; direction = 3; }
          if (x <= 0) { x = 0; fromX = 3; }
          if (y <= 0) { y = 0; fromY = 3; }
          // Non-positive gap costs mean only a paired column can set a record.
          if (paired > bestScore) { bestScore = paired; endI = i; endJ = j; }
          placements?.visit(i, j, paired, x, y, diagonal, prevM, prevX, prevY, currM, currX, currY, goPlusGe, ge);
        }
        currM[j] = paired; currX[j] = x; currY[j] = y;
        trace[traceOffset + j] = direction | (fromX << 2) | (fromY << 4);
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
    for (let t = m; freeEnds && t > endJ; t--) { rowA.push("-"); rowB.push(rowSequenceB[t - 1]); }
    for (let t = n; freeEnds && t > endI; t--) { rowA.push(rowSequenceA[t - 1]); rowB.push("-"); }
    let i = endI, j = endJ, state = endState;
    while (i > 0 || j > 0) {
      const direction = trace[traceIndex(i, j)];
      const predecessor = (direction >> (state * 2)) & 3;
      if (predecessor === 3) break;
      if (state === 1) {
        rowA.push(rowSequenceA[--i]); rowB.push("-");
      } else if (state === 2) {
        rowA.push("-"); rowB.push(rowSequenceB[--j]);
      } else {
        rowA.push(rowSequenceA[--i]); rowB.push(rowSequenceB[--j]);
      }
      state = predecessor;
    }
    const result = computeStats(rowA.reverse().join(""), rowB.reverse().join(""), bestScore, {
      startA: i + 1, endA: freeEnds ? n : endI, startB: j + 1, endB: freeEnds ? m : endJ,
    }, alphabet);
    if (placements) {
      const alternative = placements.witness(result);
      result.ambiguousPlacement = !!alternative;
      if (alternative) result.alternativePlacement = alternative;
    }
    return result;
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

  return runCompactAlignmentSync(a, b, true, opts);
}
