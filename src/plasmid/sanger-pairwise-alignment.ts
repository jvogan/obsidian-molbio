import type { SangerPlacement, SangerPlacementAssessment } from "./sanger-alignment-policy";
import { MAX_PAIRWISE_PLASMID_LENGTH, PAIRWISE_LENGTH_LIMIT_MESSAGE, smithWaterman, type AlignmentResult } from "./align";
import { smithWatermanWithWorkerFallback, type WorkerSmithWatermanOptions } from "./alignment-worker-client";
import { reverseComplement } from "./bio";
import { extendCircularReference, normalizeCircularPairwiseAlignment } from "./sanger-circular-alignment";

const SEED_K = 12;
const SEED_MASK = (1 << (SEED_K * 2)) - 1;
const MAX_HITS_PER_SEED = 64;
const SEED_WINDOW_EDGE_GUARD = 16;

const SANGER_BASE_2BIT = new Int8Array(128);
SANGER_BASE_2BIT.fill(-1);
SANGER_BASE_2BIT[65] = 0; SANGER_BASE_2BIT[97] = 0;  // A/a
SANGER_BASE_2BIT[67] = 1; SANGER_BASE_2BIT[99] = 1;  // C/c
SANGER_BASE_2BIT[71] = 2; SANGER_BASE_2BIT[103] = 2; // G/g
SANGER_BASE_2BIT[84] = 3; SANGER_BASE_2BIT[116] = 3; // T/t

/** Reusable 12-mer seed index built once per template for window localization. */
export interface PreparedSangerReference {
  readonly reference: string;
  readonly circular: boolean;
  readonly refLen: number;
  readonly hasNonAcgt: boolean;
  /** 24-bit 12-mer -> single 0-based offset, offset array, or -1 if hyper-repetitive. */
  readonly seeds: Map<number, number | number[]>;
}

const REFERENCE_INDEX_CACHE: PreparedSangerReference[] = [];
const MAX_CACHED_REFERENCES = 4;

/**
 * Build (or reuse from a small bounded cache) a 12-mer seed index for a
 * template reference. Circular templates include the 11-bp origin wrap so
 * origin-spanning seeds are indexed once for all reads.
 */
export function prepareSangerReference(
  reference: string,
  topology: string | undefined,
): PreparedSangerReference {
  const circular = topology === "circular";
  for (let i = 0; i < REFERENCE_INDEX_CACHE.length; i++) {
    const cached = REFERENCE_INDEX_CACHE[i];
    if (cached.reference === reference && cached.circular === circular) {
      return cached;
    }
  }
  const refLen = reference.length;
  const seeds = new Map<number, number | number[]>();
  let hasNonAcgt = false;
  if (refLen >= SEED_K) {
    const scanSeq = circular ? reference + reference.slice(0, SEED_K - 1) : reference;
    const scanLen = scanSeq.length;
    let code = 0;
    let valid = 0;
    for (let i = 0; i < scanLen; i++) {
      const c = scanSeq.charCodeAt(i);
      const b = c < 128 ? SANGER_BASE_2BIT[c] : -1;
      if (b < 0) {
        if (i < refLen) hasNonAcgt = true;
        code = 0;
        valid = 0;
        continue;
      }
      code = ((code << 2) | b) & SEED_MASK;
      if (valid < SEED_K) {
        valid++;
        if (valid < SEED_K) continue;
      }
      const start = i - SEED_K + 1;
      const existing = seeds.get(code);
      if (existing === undefined) {
        seeds.set(code, start);
      } else if (existing === -1) {
        continue;
      } else if (typeof existing === "number") {
        seeds.set(code, [existing, start]);
      } else if (existing.length < MAX_HITS_PER_SEED) {
        existing.push(start);
      } else {
        seeds.set(code, -1);
      }
    }
  } else {
    for (let i = 0; i < refLen; i++) {
      const c = reference.charCodeAt(i);
      if (c >= 128 || SANGER_BASE_2BIT[c] < 0) {
        hasNonAcgt = true;
        break;
      }
    }
  }
  const prepared: PreparedSangerReference = { reference, circular, refLen, hasNonAcgt, seeds };
  if (REFERENCE_INDEX_CACHE.length >= MAX_CACHED_REFERENCES) {
    REFERENCE_INDEX_CACHE.shift();
  }
  REFERENCE_INDEX_CACHE.push(prepared);
  return prepared;
}

/**
 * Count indexed 12-mer seed hits for a read against a prepared reference.
 * Used to align the higher-hit strand first so an unbeatable hit avoids full-SW
 * fallback on the opposite strand.
 */
export function countSangerSeedHits(read: string, prepared: PreparedSangerReference): number {
  const { seeds } = prepared;
  const readLen = read.length;
  if (readLen < SEED_K || seeds.size === 0) return 0;
  let hits = 0;
  let code = 0;
  let valid = 0;
  for (let i = 0; i < readLen; i++) {
    const c = read.charCodeAt(i);
    const b = c < 128 ? SANGER_BASE_2BIT[c] : -1;
    if (b < 0) {
      code = 0;
      valid = 0;
      continue;
    }
    code = ((code << 2) | b) & SEED_MASK;
    if (valid < SEED_K) {
      valid++;
      if (valid < SEED_K) continue;
    }
    const entry = seeds.get(code);
    if (entry !== undefined && entry !== -1) hits++;
  }
  return hits;
}

/**
 * Exact upper bound on Smith-Waterman (+2/-1/-5/-1) score for any local
 * alignment of a read of length `readLen` containing no exact SEED_K-mer match.
 * Every span of L read bases must incur at least floor(L / SEED_K) non-match
 * penalties (at cheapest -1 mismatch), maximized over 0 <= L <= readLen.
 */
function maxUnseededAlignmentScore(readLen: number): number {
  if (readLen <= 0) return 0;
  const effectiveLen = readLen % SEED_K === 0 ? readLen - 1 : readLen;
  return 2 * effectiveLen - 3 * Math.floor(effectiveLen / SEED_K);
}

interface CandidateWindow {
  start: number;
  end: number;
}

function localizeCandidateWindows(
  read: string,
  targetLen: number,
  prepared: PreparedSangerReference,
): CandidateWindow[] | null {
  const readLen = read.length;
  if (readLen < 24 || targetLen <= 2 * readLen + 512) {
    return null;
  }

  const { seeds, refLen, circular } = prepared;
  if (seeds.size === 0) return null;

  // Any alignment with score > maxUnseededAlignmentScore(readLen) has total
  // reference-insertion drift D <= floor(readLen / 4) + 1, so this margin
  // provably contains every optimal alignment passing through any seed hit.
  const margin = Math.ceil(readLen / 4) + 32;
  const rawStarts: number[] = [];
  const rawEnds: number[] = [];

  const pushHit = (tPos: number, rPos: number): void => {
    const diag = tPos - rPos;
    const winStart = Math.max(0, diag - margin);
    const winEnd = Math.min(targetLen, diag + readLen + margin);
    if (winEnd > winStart) {
      rawStarts.push(winStart);
      rawEnds.push(winEnd);
    }
  };

  let code = 0;
  let valid = 0;
  for (let i = 0; i < readLen; i++) {
    const c = read.charCodeAt(i);
    const b = c < 128 ? SANGER_BASE_2BIT[c] : -1;
    if (b < 0) {
      code = 0;
      valid = 0;
      continue;
    }
    code = ((code << 2) | b) & SEED_MASK;
    if (valid < SEED_K) {
      valid++;
      if (valid < SEED_K) continue;
    }
    const hits = seeds.get(code);
    if (hits === undefined) continue;
    // Hyper-repetitive 12-mers fall back to exact full Smith-Waterman.
    if (hits === -1) return null;
    const rPos = i - SEED_K + 1;
    if (typeof hits === "number") {
      pushHit(hits, rPos);
      if (circular && hits + refLen + SEED_K <= targetLen) {
        pushHit(hits + refLen, rPos);
      }
    } else {
      for (let h = 0; h < hits.length; h++) {
        const pos = hits[h];
        pushHit(pos, rPos);
        if (circular && pos + refLen + SEED_K <= targetLen) {
          pushHit(pos + refLen, rPos);
        }
      }
    }
  }

  if (rawStarts.length === 0) return [];

  // Sort and merge overlapping candidate windows.
  const order = new Int32Array(rawStarts.length);
  for (let i = 0; i < order.length; i++) order[i] = i;
  order.sort((a, b) => rawStarts[a] - rawStarts[b] || rawEnds[a] - rawEnds[b]);

  const merged: CandidateWindow[] = [];
  let curStart = rawStarts[order[0]];
  let curEnd = rawEnds[order[0]];
  let totalSpan = 0;
  for (let i = 1; i < order.length; i++) {
    const idx = order[i];
    const s = rawStarts[idx];
    const e = rawEnds[idx];
    if (s <= curEnd) {
      if (e > curEnd) curEnd = e;
    } else {
      merged.push({ start: curStart, end: curEnd });
      totalSpan += curEnd - curStart;
      curStart = s;
      curEnd = e;
    }
  }
  merged.push({ start: curStart, end: curEnd });
  totalSpan += curEnd - curStart;

  if (totalSpan >= targetLen * 0.7) return null;
  return merged;
}

function alignmentTouchesWindowEdge(
  result: AlignmentResult,
  win: CandidateWindow,
  targetLen: number,
): boolean {
  if (result.score <= 0 || !result.startB || !result.endB) return false;
  const touchesLeft = win.start > 0 && result.startB <= win.start + SEED_WINDOW_EDGE_GUARD;
  const touchesRight = win.end < targetLen && result.endB >= win.end - SEED_WINDOW_EDGE_GUARD;
  return touchesLeft || touchesRight;
}

function emptyAlignmentResult(): AlignmentResult {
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

export interface SangerPairwiseSearchOptions extends Omit<WorkerSmithWatermanOptions, "alignmentOptions"> {
  /** Prebuilt 12-mer template seed index shared across multi-read batches. */
  prepared?: PreparedSangerReference;
  /** Select the displayed strand while still checking competition on both strands. */
  strand?: 1 | -1;
  /** Phred values in the input read's original order. */
  quality?: readonly number[];
}

// Under +2/-1/-6 (extend -1), every positive hit spans fewer than
// three read lengths. Two capped windows must overlap by that full span.
function exactCircularSearchFits(readLength: number, referenceLength: number): boolean {
  const span = 3 * readLength;
  const targetLength = referenceLength + Math.min(referenceLength, span);
  return targetLength <= MAX_PAIRWISE_PLASMID_LENGTH || 2 * MAX_PAIRWISE_PLASMID_LENGTH - targetLength >= span;
}

/** Exact capped windows shared by synchronous viewer, worker viewer and bridge. */
function sangerSearchTarget(read: string, reference: string, topology: string | undefined): string {
  if (read.length > MAX_PAIRWISE_PLASMID_LENGTH || reference.length > MAX_PAIRWISE_PLASMID_LENGTH) {
    throw new RangeError(PAIRWISE_LENGTH_LIMIT_MESSAGE);
  }
  if (topology !== "circular") return reference;
  if (!exactCircularSearchFits(read.length, reference.length)) {
    throw new RangeError("This circular reference needs a shorter read for an exact origin-crossing search; select a shorter read and align again.");
  }
  return extendCircularReference(reference, Math.min(reference.length, 3 * read.length));
}

export interface SangerPairwiseHit {
  alignment: AlignmentResult;
  readReversed: boolean;
  placement: SangerPlacementAssessment;
}

interface WindowRequest {
  query: string;
  target: string;
  placementPeriodB?: number;
  neutralQueryAmbiguity: boolean;
}

type Search = Generator<WindowRequest, SangerPairwiseHit, AlignmentResult>;

function locus(hit: SangerPairwiseHit): SangerPlacement {
  const { startA, endA, startB, endB } = hit.alignment;
  return { referenceStart: startB!, referenceSpan: endB! - startB! + 1,
    readStart: startA!, readEnd: endA!, strand: hit.readReversed ? -1 : 1 };
}

function windowHit(raw: AlignmentResult, offset: number, reversed: boolean, period?: number): SangerPairwiseHit {
  const alignment = { ...raw };
  const position = (base: number) => period ? (base + offset - 1) % period + 1 : base + offset;
  if (raw.startB && raw.endB) {
    alignment.startB = raw.startB + offset;
    alignment.endB = raw.endB + offset;
  }
  const alt = raw.alternativePlacement;
  const bestScore = raw.score;
  const placement: SangerPlacementAssessment = bestScore <= 0
    ? { status: "unknown", reason: "no-positive-score", bestScore }
    : raw.ambiguousPlacement === true
      ? { status: "ambiguous", reason: "equal-optima", bestScore,
        alternative: alt && { referenceStart: position(alt.startB), referenceSpan: alt.endB - alt.startB + 1,
          readStart: alt.startA, readEnd: alt.endA, strand: reversed ? -1 : 1 } }
      : raw.ambiguousPlacement === false
        ? { status: "unique", reason: "single-optimum", bestScore }
        : { status: "unknown", reason: "missing-placement", bestScore };
  if (alt) alignment.alternativePlacement = { ...alt, startB: position(alt.startB), endB: position(alt.startB) + alt.endB - alt.startB };
  return { alignment, readReversed: reversed, placement };
}

/** On a score tie preserve the full-matrix traversal order, then combine
 * witnesses. Coordinates remain unwrapped for ordering until the strand ends. */
function reduceHits(a: SangerPairwiseHit, b: SangerPairwiseHit, period?: number, palindrome = false): SangerPairwiseHit {
  const x = a.alignment, y = b.alignment;
  if (x.score !== y.score) return x.score > y.score ? a : b;
  const otherFirst = a.readReversed !== b.readReversed ? a.readReversed
    : y.endA! < x.endA! || (y.endA === x.endA && y.endB! < x.endB!);
  const [first, other] = otherFirst ? [b, a] : [a, b];
  if (!x.score || first.placement.status === "ambiguous") return first;
  const here = locus(first), there = locus(other);
  if (period) {
    here.referenceStart = (here.referenceStart - 1) % period + 1;
    there.referenceStart = (there.referenceStart - 1) % period + 1;
  }
  if (here.referenceStart !== there.referenceStart || here.referenceSpan !== there.referenceSpan
    || here.readStart !== there.readStart || here.readEnd !== there.readEnd
    || (here.strand !== there.strand && !palindrome)) {
    return { ...first, placement: { status: "ambiguous", reason: "equal-optima", bestScore: x.score, alternative: there } };
  }
  return other.placement.status !== "unique" ? { ...first, placement: other.placement } : first;
}

function* strandSearch(
  query: string, prepared: PreparedSangerReference, reversed: boolean, worker: boolean, neutralQueryAmbiguity: boolean, minimumRelevantScore = 0,
): Search {
  const { reference, circular, refLen } = prepared;
  const period = circular && refLen ? refLen : undefined;
  const target = sangerSearchTarget(query, reference, circular ? "circular" : "linear");
  const finish = (hit: SangerPairwiseHit) => period
    ? { ...hit, alignment: normalizeCircularPairwiseAlignment(hit.alignment, "B", period) } : hit;
  const run = function* (windows: CandidateWindow[]): Search {
    let best: SangerPairwiseHit | undefined;
    for (const { start, end } of windows) {
      const raw = yield { query, target: target.slice(start, end), placementPeriodB: period, neutralQueryAmbiguity };
      const hit = windowHit(raw, start, reversed, period);
      best = best ? reduceHits(best, hit, period) : hit;
    }
    return best ?? windowHit(emptyAlignmentResult(), 0, reversed);
  };
  if (!worker && !neutralQueryAmbiguity) {
    const windows = localizeCandidateWindows(query, target.length, prepared);
    const ceiling = maxUnseededAlignmentScore(query.length);
    if (windows && windows.every(w => w.end - w.start <= MAX_PAIRWISE_PLASMID_LENGTH)) {
      const hit = yield* run(windows);
      const edge = windows.some(w => hit.alignment.startB! > w.start && hit.alignment.endB! <= w.end
        && alignmentTouchesWindowEdge(hit.alignment, w, target.length));
      // Equality is relevant even on the strand that loses the display tie.
      if (!edge && Math.max(hit.alignment.score, minimumRelevantScore) > ceiling) return finish(hit);
    }
  }
  const cap = MAX_PAIRWISE_PLASMID_LENGTH;
  const full = [{ start: 0, end: Math.min(cap, target.length) }];
  if (target.length > cap) full.push({ start: target.length - cap, end: target.length });
  return finish(yield* run(full));
}

function* orientedSearch(
  read: string, prepared: PreparedSangerReference, options: SangerPairwiseSearchOptions,
  masked = false, palindrome?: SangerPairwiseHit,
): Search {
  const reverse = reverseComplement(read);
  const worker = !!options.worker;
  const reversed = options.strand ? options.strand === -1 : !worker
    && countSangerSeedHits(reverse, prepared) > countSangerSeedHits(read, prepared);
  const first = yield* strandSearch(reversed ? reverse : read, prepared, reversed, worker, masked);
  const other = yield* strandSearch(reversed ? read : reverse, prepared, !reversed, worker, masked, first.alignment.score);
  // Asymmetric quality can shorten opposite ends of the two orientations
  // of a palindrome. They still describe one locus if both uniquely map
  // their remaining calls to the identical unmasked coordinates.
  const period = prepared.circular ? prepared.refLen : undefined;
  if (palindrome && first.alignment.score === other.alignment.score
    && supportsSameCalls(palindrome, first, period, true) && supportsSameCalls(palindrome, other, period, true)) {
    return first.placement.status === "unique" ? other : first;
  }
  if (options.strand) {
    if (other.alignment.score > 0 && other.alignment.score >= first.alignment.score
      && (read !== reverse || other.alignment.score > first.alignment.score)) {
      return { ...first, placement: { status: "ambiguous",
        reason: other.alignment.score === first.alignment.score ? "equal-optima" : "opposite-strand",
        bestScore: other.alignment.score, alternative: locus(other) } };
    }
    return first;
  }
  return reduceHits(first, other, undefined, read === reverse);
}

/** Compare the actual reference assignments of the retained, informative
 * calls. Masking the ends can shorten a local alignment at either side. */
function supportsSameCalls(raw: SangerPairwiseHit, masked: SangerPairwiseHit, period?: number, palindrome = false): boolean {
  if (!palindrome && raw.readReversed !== masked.readReversed) return false;
  const positions = (result: AlignmentResult) => {
    const calls = new Map<number, number>();
    let q = result.startA!, t = result.startB!;
    for (let i = 0; i < result.alignedA.length; i++) {
      const gap = result.alignedB[i] === "-";
      if (result.alignedA[i] !== "-") {
        if ("ACGT".includes(result.alignedA[i])) calls.set(q, gap ? 0 : period ? (t - 1) % period + 1 : t);
        q++;
      }
      if (!gap) t++;
    }
    return calls;
  };
  const before = positions(raw.alignment), after = positions(masked.alignment);
  let common = 0;
  for (const [q, pos] of after) {
    if (!before.has(q)) continue;
    if (before.get(q) !== pos) return false;
    if (pos) common++;
  }
  return common > 0;
}

function* search(read: string, reference: string, topology: string | undefined, options: SangerPairwiseSearchOptions): Search {
  read = read.toUpperCase().replace(/U/g, "T");
  reference = reference.replace(/[uU]/g, "T");
  const prepared = options.prepared?.reference === reference && options.prepared.circular === (topology === "circular")
    ? options.prepared : prepareSangerReference(reference, topology);
  const winner = yield* orientedSearch(read, prepared, options);
  const quality = options.quality;
  if (winner.placement.status === "unique" && quality) {
    const masked = Array.from(read, (base, i) => Number.isFinite(quality[i]) && quality[i] >= 20 ? base : "N").join("");
    if (masked !== read) {
      const palindrome = read === reverseComplement(read) ? winner : undefined;
      const supported = yield* orientedSearch(masked, prepared, options, true, palindrome);
      const a = winner.alignment, b = supported.alignment;
      let same = supportsSameCalls(winner, supported, prepared.circular ? prepared.refLen : undefined, !!palindrome);
      // Masking out another segment cannot improve the optimum of an exact
      // local search. Keep all Q20 competitors. For adjacent calls that meet
      // at opposite linear ends, require stronger, unique support spanning
      // the junction and agreeing with both mappings. Keep the linear bounds.
      if (!same && supported.placement.status === "unique" && winner.readReversed === supported.readReversed
        && !prepared.circular && exactCircularSearchFits(read.length, prepared.refLen)
        && ((a.startB === 1 && b.endB === prepared.refLen && b.endA! + 1 === a.startA)
          || (b.startB === 1 && a.endB === prepared.refLen && a.endA! + 1 === b.startA))) {
        const joint = yield* orientedSearch(masked, prepareSangerReference(reference, "circular"), options, true, palindrome);
        same = joint.placement.status === "unique" && joint.alignment.score > b.score
          && joint.alignment.endB! - joint.alignment.startB! < prepared.refLen
          && supportsSameCalls(winner, joint, prepared.refLen) && supportsSameCalls(supported, joint, prepared.refLen);
      }
      if (supported.placement.reason === "missing-placement") {
        winner.placement = { ...supported.placement, bestScore: winner.alignment.score };
      } else if (!same || supported.placement.status !== "unique") {
        winner.placement = { status: "ambiguous", reason: "insufficient-discriminating-quality",
          bestScore: winner.alignment.score, alternative: same || !supported.alignment.score
            ? supported.placement.alternative : locus(supported) };
      }
    }
  }
  winner.alignment.placement = winner.placement;
  if (winner.placement.status === "unknown") delete winner.alignment.ambiguousPlacement;
  else winner.alignment.ambiguousPlacement = winner.placement.status === "ambiguous";
  return winner;
}

/** Both drivers consume the same candidate, orientation and quality search. */
export function alignSangerPairwiseSync(
  read: string, reference: string, topology: string | undefined, options: SangerPairwiseSearchOptions = {},
): SangerPairwiseHit {
  const steps = search(read, reference, topology, options);
  let step = steps.next();
  while (!step.done) {
    const { query, target, placementPeriodB, neutralQueryAmbiguity } = step.value;
    step = steps.next(smithWaterman(query, target, { trackPlacement: true, placementPeriodB, neutralQueryAmbiguity }));
  }
  return step.value;
}

export async function alignSangerPairwise(
  read: string, reference: string, topology: string | undefined, options: SangerPairwiseSearchOptions = {},
): Promise<SangerPairwiseHit> {
  const steps = search(read, reference, topology, options);
  let step = steps.next();
  while (!step.done) {
    const { query, target, placementPeriodB, neutralQueryAmbiguity } = step.value;
    step = steps.next(await smithWatermanWithWorkerFallback(query, target, {
      ...options, alignmentOptions: { trackPlacement: true, placementPeriodB, neutralQueryAmbiguity },
    }));
  }
  return step.value;
}
