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

interface LocalizedWindows {
  windows: CandidateWindow[] | null;
  readHasNonAcgt: boolean;
}

function localizeCandidateWindows(
  read: string,
  targetLen: number,
  prepared: PreparedSangerReference,
): LocalizedWindows {
  const readLen = read.length;
  if (readLen < 24 || targetLen <= 2 * readLen + 512) {
    return { windows: null, readHasNonAcgt: false };
  }

  const { seeds, refLen, circular } = prepared;
  if (seeds.size === 0) return { windows: null, readHasNonAcgt: false };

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

  let readHasNonAcgt = false;
  let code = 0;
  let valid = 0;
  for (let i = 0; i < readLen; i++) {
    const c = read.charCodeAt(i);
    const b = c < 128 ? SANGER_BASE_2BIT[c] : -1;
    if (b < 0) {
      readHasNonAcgt = true;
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
    if (hits === -1) return { windows: null, readHasNonAcgt };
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

  if (rawStarts.length === 0) return { windows: [], readHasNonAcgt };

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

  if (totalSpan >= targetLen * 0.7) return { windows: null, readHasNonAcgt };
  return { windows: merged, readHasNonAcgt };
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

export interface SangerPairwiseSearchOptions extends WorkerSmithWatermanOptions {
  /** Prebuilt 12-mer template seed index shared across multi-read batches. */
  prepared?: PreparedSangerReference;
  /** Known score on the opposite strand; allows skipping unseeded full-SW fallback when unbeatable. */
  minScoreToBeat?: number;
}

/** Shared read=A / reference=B search for trace, inline and agent reviews. */
export async function alignSangerPairwise(
  read: string,
  reference: string,
  topology: string | undefined,
  options: SangerPairwiseSearchOptions = {},
): Promise<{ alignment: AlignmentResult; readReversed: boolean }> {
  const prepared = options.prepared ?? prepareSangerReference(reference, topology);
  const rcRead = reverseComplement(read);

  // Align the strand with more 12-mer hits first on local runs so a certified
  // optimal hit lets the unseeded opposite strand exit without full SW.
  const reverseFirst = !options.worker
    && countSangerSeedHits(rcRead, prepared) > countSangerSeedHits(read, prepared);

  if (reverseFirst) {
    const reverse = await alignSangerOrientedPairwise(rcRead, reference, topology, { ...options, prepared });
    // Forward wins ties, so forward only needs to beat (reverse.score - 1).
    const forward = await alignSangerOrientedPairwise(read, reference, topology, {
      ...options,
      prepared,
      minScoreToBeat: reverse.score - 1,
    });
    const readReversed = reverse.score > forward.score;
    return { alignment: readReversed ? reverse : forward, readReversed };
  }

  const forward = await alignSangerOrientedPairwise(read, reference, topology, { ...options, prepared });
  const reverse = await alignSangerOrientedPairwise(rcRead, reference, topology, {
    ...options,
    prepared,
    minScoreToBeat: forward.score,
  });
  const readReversed = reverse.score > forward.score;
  return { alignment: readReversed ? reverse : forward, readReversed };
}

/** Exact capped windows shared by synchronous viewer, worker viewer and bridge. */
function sangerSearchTarget(read: string, reference: string, topology: string | undefined): string {
  if (read.length > MAX_PAIRWISE_PLASMID_LENGTH || reference.length > MAX_PAIRWISE_PLASMID_LENGTH) {
    throw new RangeError(PAIRWISE_LENGTH_LIMIT_MESSAGE);
  }
  const circular = topology === "circular";
  const target = circular ? extendCircularReference(reference, Math.min(reference.length, 3 * read.length)) : reference;
  // Every positive-score hit spans fewer than three read lengths on the
  // reference under the fixed +2/-1/-6 (extend -1) scoring. Overlapping capped
  // windows are exact only when that entire span fits in their overlap.
  if (target.length > MAX_PAIRWISE_PLASMID_LENGTH
    && 2 * MAX_PAIRWISE_PLASMID_LENGTH - target.length < 3 * read.length) {
    throw new RangeError("This circular reference needs a shorter read for an exact origin-crossing search; select a shorter read and align again.");
  }
  return target;
}

function chooseWindow(first: AlignmentResult, tail: AlignmentResult, offset: number): AlignmentResult {
  const second = { ...tail, startB: tail.startB ? tail.startB + offset : tail.startB, endB: tail.endB ? tail.endB + offset : tail.endB };
  // Full-matrix first maximum: read end first, reference end next.
  return second.score > first.score || (second.score === first.score
    && ((second.endA ?? 0) < (first.endA ?? 0)
      || (second.endA === first.endA && (second.endB ?? 0) < (first.endB ?? 0)))) ? second : first;
}

function offsetWindowResult(raw: AlignmentResult, offset: number): AlignmentResult {
  if (offset === 0) return raw;
  return {
    ...raw,
    startB: raw.startB ? raw.startB + offset : raw.startB,
    endB: raw.endB ? raw.endB + offset : raw.endB,
  };
}

export function alignSangerOrientedPairwiseSync(
  read: string,
  reference: string,
  topology: string | undefined,
  prepared?: PreparedSangerReference,
  minScoreToBeat?: number,
): AlignmentResult {
  const target = sangerSearchTarget(read, reference, topology);
  const seedIndex = prepared ?? prepareSangerReference(reference, topology);
  const { windows, readHasNonAcgt } = localizeCandidateWindows(read, target.length, seedIndex);
  const unseededCeiling = (seedIndex.hasNonAcgt && readHasNonAcgt)
    ? Number.POSITIVE_INFINITY
    : maxUnseededAlignmentScore(read.length);
  const unbeatableUnseeded = minScoreToBeat !== undefined && minScoreToBeat >= unseededCeiling;

  if (windows !== null) {
    if (windows.length === 0) {
      if (unbeatableUnseeded) return emptyAlignmentResult();
    } else {
      let best: AlignmentResult | null = null;
      let bestWin: CandidateWindow | null = null;
      for (let i = 0; i < windows.length; i++) {
        const win = windows[i];
        const raw = smithWaterman(read, target.slice(win.start, win.end));
        if (best === null) {
          best = offsetWindowResult(raw, win.start);
          bestWin = win;
        } else {
          const prev: AlignmentResult = best;
          best = chooseWindow(best, raw, win.start);
          if (best !== prev) bestWin = win;
        }
      }
      if (best && bestWin && !alignmentTouchesWindowEdge(best, bestWin, target.length)) {
        if (best.score > unseededCeiling || unbeatableUnseeded) {
          return topology === "circular" ? normalizeCircularPairwiseAlignment(best, "B", reference.length) : best;
        }
      }
    }
  }

  let result = smithWaterman(read, target.slice(0, MAX_PAIRWISE_PLASMID_LENGTH));
  if (target.length > MAX_PAIRWISE_PLASMID_LENGTH) {
    const offset = target.length - MAX_PAIRWISE_PLASMID_LENGTH;
    result = chooseWindow(result, smithWaterman(read, target.slice(offset)), offset);
  }
  return topology === "circular" ? normalizeCircularPairwiseAlignment(result, "B", reference.length) : result;
}

export async function alignSangerOrientedPairwise(
  read: string,
  reference: string,
  topology: string | undefined,
  options: SangerPairwiseSearchOptions = {},
): Promise<AlignmentResult> {
  const target = sangerSearchTarget(read, reference, topology);

  // Preserve the exact full/capped worker protocol when an explicit worker is provided.
  if (!options.worker && !options.signal?.aborted) {
    const seedIndex = options.prepared ?? prepareSangerReference(reference, topology);
    const { windows, readHasNonAcgt } = localizeCandidateWindows(read, target.length, seedIndex);
    const unseededCeiling = (seedIndex.hasNonAcgt && readHasNonAcgt)
      ? Number.POSITIVE_INFINITY
      : maxUnseededAlignmentScore(read.length);
    const unbeatableUnseeded = options.minScoreToBeat !== undefined && options.minScoreToBeat >= unseededCeiling;

    if (windows !== null) {
      if (windows.length === 0) {
        if (unbeatableUnseeded) return emptyAlignmentResult();
      } else {
        let best: AlignmentResult | null = null;
        let bestWin: CandidateWindow | null = null;
        for (let i = 0; i < windows.length; i++) {
          const win = windows[i];
          const raw = await smithWatermanWithWorkerFallback(read, target.slice(win.start, win.end), options);
          if (best === null) {
            best = offsetWindowResult(raw, win.start);
            bestWin = win;
          } else {
            const prev: AlignmentResult = best;
            best = chooseWindow(best, raw, win.start);
            if (best !== prev) bestWin = win;
          }
        }
        if (best && bestWin && !alignmentTouchesWindowEdge(best, bestWin, target.length)) {
          if (best.score > unseededCeiling || unbeatableUnseeded) {
            return topology === "circular" ? normalizeCircularPairwiseAlignment(best, "B", reference.length) : best;
          }
        }
      }
    }
  }

  let result = await smithWatermanWithWorkerFallback(read, target.slice(0, MAX_PAIRWISE_PLASMID_LENGTH), options);
  if (target.length > MAX_PAIRWISE_PLASMID_LENGTH) {
    const offset = target.length - MAX_PAIRWISE_PLASMID_LENGTH;
    result = chooseWindow(result, await smithWatermanWithWorkerFallback(read, target.slice(offset), options), offset);
  }
  return topology === "circular" ? normalizeCircularPairwiseAlignment(result, "B", reference.length) : result;
}
