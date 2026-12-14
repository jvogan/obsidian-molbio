/**
 * Data-free feature-library scanner.
 *
 * The static built-in library lives in feature-library.ts and is supplied by
 * callers. Keeping the scan core separate lets the embedded worker reuse the
 * algorithm without carrying a second copy of the static table.
 */

import type { FoundFeature, LibraryFeature } from "./feature-library";

const SCAN_DECODER = new TextDecoder();
const SCAN_N_CODE = 78; // 'N'

/** Pre-built 128-entry ASCII lookup table for IUPAC-aware DNA complement. */
const COMPLEMENT_LUT = (() => {
  const lut = new Uint8Array(128).fill(SCAN_N_CODE);
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ["A", "T"], ["T", "A"], ["C", "G"], ["G", "C"], ["U", "A"], ["N", "N"],
    ["R", "Y"], ["Y", "R"], ["S", "S"], ["W", "W"], ["K", "M"], ["M", "K"],
    ["B", "V"], ["V", "B"], ["D", "H"], ["H", "D"], ["-", "-"], [".", "."],
  ];
  for (const [from, to] of pairs) {
    const code = from.charCodeAt(0);
    const comp = to.charCodeAt(0);
    lut[code] = comp;
    lut[code | 32] = comp;
  }
  return lut;
})();

/** 2-bit DNA encoding for exact ACGT bases (A=0, C=1, G=2, T=3; others=-1). */
const BASE_TO_2BIT = (() => {
  const lut = new Int8Array(128).fill(-1);
  lut[65] = 0; lut[97] = 0;   // A, a
  lut[67] = 1; lut[99] = 1;   // C, c
  lut[71] = 2; lut[103] = 2;  // G, g
  lut[84] = 3; lut[116] = 3;  // T, t
  return lut;
})();

function reverseComplement(sequence: string): string {
  const len = sequence.length;
  const buf = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    const code = sequence.charCodeAt(len - 1 - i);
    buf[i] = code < 128 ? COMPLEMENT_LUT[code] : SCAN_N_CODE;
  }
  return SCAN_DECODER.decode(buf);
}

interface PreparedFeature {
  rawSeq: string;
  forward: string;
  reverse: string;
  isPalindrome: boolean;
}

const PREPARED_FEATURE_CACHE = new WeakMap<LibraryFeature, PreparedFeature>();

function getPreparedFeature(feature: LibraryFeature): PreparedFeature {
  const cached = PREPARED_FEATURE_CACHE.get(feature);
  if (cached && cached.rawSeq === feature.sequence) return cached;
  const forward = feature.sequence.toUpperCase();
  const reverse = reverseComplement(forward);
  const prepared: PreparedFeature = {
    rawSeq: feature.sequence,
    forward,
    reverse,
    isPalindrome: forward === reverse,
  };
  PREPARED_FEATURE_CACHE.set(feature, prepared);
  return prepared;
}

function scanFeatureIntoResults(
  results: FoundFeature[],
  feature: LibraryFeature,
  sequence: string,
  searchSequence: string,
): void {
  const prepared = getPreparedFeature(feature);
  const pattern = prepared.forward;
  if (pattern.length === 0 || pattern.length > sequence.length) return;

  let position = 0;
  while (true) {
    const index = searchSequence.indexOf(pattern, position);
    if (index === -1 || index >= sequence.length) break;
    results.push({
      library: feature,
      start: index + 1,
      end: normalizeMatchedEnd(index, pattern.length, sequence.length),
      strand: 1,
    });
    position = index + 1;
  }

  if (prepared.isPalindrome) return;
  const reversePattern = prepared.reverse;
  position = 0;
  while (true) {
    const index = searchSequence.indexOf(reversePattern, position);
    if (index === -1 || index >= sequence.length) break;
    results.push({
      library: feature,
      start: index + 1,
      end: normalizeMatchedEnd(index, reversePattern.length, sequence.length),
      strand: -1,
    });
    position = index + 1;
  }
}

function normalizeMatchedEnd(
  startIndex: number,
  matchLength: number,
  sequenceLength: number,
): number {
  const rawEnd = startIndex + matchLength;
  if (rawEnd <= sequenceLength) return rawEnd;
  return ((rawEnd - 1) % sequenceLength) + 1;
}

function buildSearchSequence(
  sequence: string,
  topology: "circular" | "linear",
  library: readonly LibraryFeature[],
): { sequence: string; searchSequence: string } {
  const normalized = sequence.toUpperCase();
  let maxFeatureLength = 0;
  for (let i = 0; i < library.length; i++) {
    const fLen = library[i].sequence.length;
    if (fLen > maxFeatureLength) maxFeatureLength = fLen;
  }
  const searchSequence = topology === "circular" && normalized.length > 0 && maxFeatureLength > 1
    ? normalized + normalized.slice(0, Math.min(maxFeatureLength - 1, normalized.length - 1))
    : normalized;
  return { sequence: normalized, searchSequence };
}

function abortScanError(): Error {
  const error = new Error("Scan aborted");
  error.name = "AbortError";
  return error;
}

/** Scan a supplied feature library synchronously. */
export function scanForFeaturesCore(
  sequence: string,
  topology: "circular" | "linear",
  library: readonly LibraryFeature[],
): FoundFeature[] {
  const results: FoundFeature[] = [];
  const prepared = buildSearchSequence(sequence, topology, library);
  for (let i = 0; i < library.length; i++) {
    scanFeatureIntoResults(results, library[i], prepared.sequence, prepared.searchSequence);
  }
  results.sort((a, b) => a.start - b.start);
  return results;
}

const SEED_LENGTH = 10;
const SEED_TABLE_SIZE = 1 << (SEED_LENGTH * 2); // 1,048,576 buckets for 20-bit 10-mers
const SEED_MASK = SEED_TABLE_SIZE - 1;
const SEED_HEADS_POOL: Int32Array[] = [];
const SEED_HEADS_POOL_MAX = 2;

function checkoutSeedHeads(): Int32Array {
  const pooled = SEED_HEADS_POOL.pop();
  if (pooled) return pooled;
  return new Int32Array(SEED_TABLE_SIZE).fill(-1);
}

function releaseSeedHeads(heads: Int32Array, usedKeys: Int32Array, seedCount: number): void {
  for (let i = 0; i < seedCount; i++) {
    const key = usedKeys[i];
    if (key >= 0) heads[key] = -1;
  }
  if (SEED_HEADS_POOL.length < SEED_HEADS_POOL_MAX) {
    SEED_HEADS_POOL.push(heads);
  }
}

interface SeedIndex {
  heads: Int32Array;
  next: Int32Array;
  usedKeys: Int32Array;
  seedCount: number;
  ambigSeeds: Map<string, number[]> | null;
}

/**
 * Build a flat 20-bit rolling 10-mer linked-list index over `targetDna`.
 * Positions are inserted in reverse order so linked-list traversal yields
 * ascending sequence positions.
 */
function buildSeedIndex(
  targetDna: string,
  length: number,
  circular: boolean,
): SeedIndex {
  const seedCount = circular ? length : Math.max(0, length - SEED_LENGTH + 1);
  const heads = checkoutSeedHeads();
  const next = new Int32Array(seedCount);
  const usedKeys = new Int32Array(seedCount).fill(-1);
  let ambigSeeds: Map<string, number[]> | null = null;

  if (seedCount > 0) {
    // Initialize the rolling window at the rightmost seed position (seedCount - 1).
    const lastPos = seedCount - 1;
    let code = 0;
    let validRun = 0;
    for (let i = SEED_LENGTH - 1; i >= 1; i--) {
      const ch = targetDna.charCodeAt(lastPos + i);
      const b2 = ch < 128 ? BASE_TO_2BIT[ch] : -1;
      if (b2 >= 0) {
        code = (code >>> 2) | (b2 << 18);
        validRun++;
      } else {
        code >>>= 2;
        validRun = 0;
      }
    }

    for (let pos = lastPos; pos >= 0; pos--) {
      const ch = targetDna.charCodeAt(pos);
      const b2 = ch < 128 ? BASE_TO_2BIT[ch] : -1;
      if (b2 >= 0) {
        code = (code >>> 2) | (b2 << 18);
        validRun++;
        if (validRun >= SEED_LENGTH) {
          next[pos] = heads[code];
          heads[code] = pos;
          usedKeys[pos] = code;
          continue;
        }
      } else {
        code >>>= 2;
        validRun = 0;
      }

      // Non-ACGT 10-mer fallback (rare on canonical DNA plasmids).
      const seedStr = targetDna.slice(pos, pos + SEED_LENGTH);
      if (!ambigSeeds) ambigSeeds = new Map<string, number[]>();
      const list = ambigSeeds.get(seedStr);
      if (list) list.push(pos);
      else ambigSeeds.set(seedStr, [pos]);
    }

    if (ambigSeeds) {
      for (const list of ambigSeeds.values()) {
        list.reverse();
      }
    }
  }

  return { heads, next, usedKeys, seedCount, ambigSeeds };
}

function accumulatePatternVotes(
  pattern: string,
  length: number,
  circular: boolean,
  index: SeedIndex,
): Map<number, number> {
  const votes = new Map<number, number>();
  const patLen = pattern.length;
  if (patLen < SEED_LENGTH) return votes;

  const { heads, next, ambigSeeds } = index;
  let code = 0;
  let validRun = 0;

  for (let i = 0; i < patLen; i++) {
    const ch = pattern.charCodeAt(i);
    const b2 = ch < 128 ? BASE_TO_2BIT[ch] : -1;
    if (b2 >= 0) {
      code = ((code << 2) | b2) & SEED_MASK;
      validRun++;
      if (validRun >= SEED_LENGTH) {
        const offset = i - (SEED_LENGTH - 1);
        for (let pos = heads[code]; pos !== -1; pos = next[pos]) {
          let start = pos - offset;
          if (circular) {
            start %= length;
            if (start < 0) start += length;
          } else if (start + patLen < 0 || start >= length) {
            continue;
          }
          votes.set(start, (votes.get(start) ?? 0) + 1);
        }
        continue;
      }
    } else {
      validRun = 0;
    }

    if (i >= SEED_LENGTH - 1 && ambigSeeds) {
      const offset = i - (SEED_LENGTH - 1);
      const positions = ambigSeeds.get(pattern.slice(offset, offset + SEED_LENGTH));
      if (!positions) continue;
      for (let k = 0; k < positions.length; k++) {
        let start = positions[k] - offset;
        if (circular) {
          start %= length;
          if (start < 0) start += length;
        } else if (start + patLen < 0 || start >= length) {
          continue;
        }
        votes.set(start, (votes.get(start) ?? 0) + 1);
      }
    }
  }

  return votes;
}

interface AlignWorkspace {
  prev: Uint16Array;
  prevPrefix: Uint16Array;
  curr: Uint16Array;
  currPrefix: Uint16Array;
}

function createAlignWorkspace(): AlignWorkspace {
  return {
    prev: new Uint16Array(0),
    prevPrefix: new Uint16Array(0),
    curr: new Uint16Array(0),
    currPrefix: new Uint16Array(0),
  };
}

function ensureAlignWorkspace(ws: AlignWorkspace, width: number): void {
  if (ws.prev.length >= width) return;
  const capacity = Math.max(width, ws.prev.length * 2, 256);
  ws.prev = new Uint16Array(capacity);
  ws.prevPrefix = new Uint16Array(capacity);
  ws.curr = new Uint16Array(capacity);
  ws.currPrefix = new Uint16Array(capacity);
}

interface VariantAlignment {
  start: number;
  end: number;
  identity: number;
  coverage: number;
}

/**
 * Banded edit distance with up to 10% terminal clipping of the library.
 * Reuses ping-pong typed arrays from `ws` and clears only the active band
 * `[low - 1 .. high + 1]` on each row.
 */
function alignVariantSync(
  pattern: string,
  dna: string,
  start: number,
  ws: AlignWorkspace,
): VariantAlignment | null {
  const size = pattern.length;
  const dnaLen = dna.length;
  const maxEdits = Math.floor(size * 0.05);
  const maxClip = Math.floor(size * 0.1);
  const minCovered = Math.ceil(size * 0.9);
  const unreachable = 65535;
  const width = size + maxEdits + 1;
  ensureAlignWorkspace(ws, width);

  let previous = ws.prev;
  let previousPrefix = ws.prevPrefix;
  let current = ws.curr;
  let currentPrefix = ws.currPrefix;

  const initHigh = Math.min(width - 1, maxEdits + 1);
  previous.fill(unreachable, 0, initHigh + 1);
  previous[0] = 0;
  previousPrefix[0] = 0;

  let best: VariantAlignment | null = null;

  for (let i = 1; i <= size; i++) {
    const low = Math.max(0, i - maxEdits);
    const high = Math.min(width - 1, i + maxEdits);
    const clearLow = low > 0 ? low - 1 : 0;
    const clearHigh = high + 1 < width ? high + 1 : width - 1;
    current.fill(unreachable, clearLow, clearHigh + 1);

    let active = false;
    if (i <= maxClip) {
      const clipPos = start + i;
      if (clipPos >= 0 && clipPos < dnaLen) {
        current[i] = 0;
        currentPrefix[i] = i;
        active = true;
      }
    }

    const patChar = pattern.charCodeAt(i - 1);
    for (let j = low; j <= high; j++) {
      let cost = current[j];
      let prefix = currentPrefix[j];
      const prevAtJ = previous[j];
      if (prevAtJ < maxEdits) {
        const nextCost = prevAtJ + 1;
        const nextPrefix = previousPrefix[j];
        if (nextCost < cost || (nextCost === cost && nextPrefix < prefix)) {
          cost = nextCost;
          prefix = nextPrefix;
        }
      }
      const dnaIdx = start + j - 1;
      if (j > 0 && dnaIdx >= 0 && dnaIdx < dnaLen) {
        const prevDiag = previous[j - 1];
        if (prevDiag <= maxEdits) {
          const nextCost = prevDiag + (patChar === dna.charCodeAt(dnaIdx) ? 0 : 1);
          const nextPrefix = previousPrefix[j - 1];
          if (nextCost < cost || (nextCost === cost && nextPrefix < prefix)) {
            cost = nextCost;
            prefix = nextPrefix;
          }
        }
        const currLeft = current[j - 1];
        if (currLeft < maxEdits) {
          const nextCost = currLeft + 1;
          const nextPrefix = currentPrefix[j - 1];
          if (nextCost < cost || (nextCost === cost && nextPrefix < prefix)) {
            cost = nextCost;
            prefix = nextPrefix;
          }
        }
      }
      if (cost > maxEdits) continue;
      active = true;
      current[j] = cost;
      currentPrefix[j] = prefix;
      const covered = i - prefix;
      if (covered < minCovered) continue;
      const span = j - prefix;
      const identity = 1 - cost / Math.max(covered, span);
      if (identity + 1e-12 < 0.95) continue;
      const coverage = covered / size;
      if (
        !best
        || coverage > best.coverage
        || (coverage === best.coverage && identity > best.identity)
      ) {
        best = { start: start + prefix, end: start + j, identity, coverage };
      }
    }

    const tmpRow = previous;
    previous = current;
    current = tmpRow;
    const tmpPrefix = previousPrefix;
    previousPrefix = currentPrefix;
    currentPrefix = tmpPrefix;

    if (!active && i > maxClip) break;
  }

  ws.prev = previous;
  ws.prevPrefix = previousPrefix;
  ws.curr = current;
  ws.currPrefix = currentPrefix;
  return best;
}

function recordVariantHit(
  variants: FoundFeature[],
  exact: readonly FoundFeature[],
  feature: LibraryFeature,
  strand: 1 | -1,
  aligned: VariantAlignment,
  length: number,
): void {
  const hit: FoundFeature = {
    library: feature,
    start: ((aligned.start % length) + length) % length + 1,
    end: ((aligned.end - 1) % length + length) % length + 1,
    strand,
    identity: aligned.identity,
    coverage: aligned.coverage,
  };
  if (exact.some((prior) => prior.library === feature && prior.strand === strand && overlapFraction(prior, hit, length) >= 0.8)) {
    return;
  }
  const duplicate = variants.findIndex((prior) => prior.library === feature && prior.strand === strand && overlapFraction(prior, hit, length) >= 0.8);
  if (duplicate < 0) {
    variants.push(hit);
  } else if (
    hit.coverage! > variants[duplicate].coverage!
    || (hit.coverage === variants[duplicate].coverage && hit.identity! > variants[duplicate].identity!)
  ) {
    variants[duplicate] = hit;
  }
}

function groupVotesByCount(votes: Map<number, number>): {
  voteBuckets: Map<number, number[]>;
  voteCounts: number[];
} {
  const voteBuckets = new Map<number, number[]>();
  for (const [start, count] of votes) {
    const starts = voteBuckets.get(count);
    if (starts) starts.push(start);
    else voteBuckets.set(count, [start]);
  }
  const voteCounts = [...voteBuckets.keys()].sort((a, b) => b - a);
  return { voteBuckets, voteCounts };
}

/**
 * Find DNA variants after the exact scan. Ten-base seeds make the expensive
 * alignment local: a 95%-identical hit of at least 20 bp always contains an
 * exact ten-base run, even when the differences include a small indel.
 */
export function scanForFeaturesWithVariants(
  sequence: string,
  topology: "circular" | "linear",
  library: readonly LibraryFeature[],
): FoundFeature[] {
  const exact = scanForFeaturesCore(sequence, topology, library);
  const dna = sequence.toUpperCase();
  const length = dna.length;
  // Minimum variant-eligible feature is 20 bp with >= 90% coverage (18 bp).
  if (length < 18) return exact;
  const circular = topology === "circular";
  const targetDna = circular ? dna + dna + dna.slice(0, Math.ceil(length * 0.05)) : dna;
  const index = buildSeedIndex(targetDna, length, circular);
  const ws = createAlignWorkspace();
  const variants: FoundFeature[] = [];

  try {
    for (let fIdx = 0; fIdx < library.length; fIdx++) {
      const feature = library[fIdx];
      if (feature.variantSearch === false) continue;
      const prepared = getPreparedFeature(feature);
      const forward = prepared.forward;
      if (forward.length < 20 || Math.ceil(forward.length * 0.9) > length || (circular && forward.length > length)) {
        continue;
      }
      const strandCount = prepared.isPalindrome ? 1 : 2;
      for (let si = 0; si < strandCount; si++) {
        const strand: 1 | -1 = si === 0 ? 1 : -1;
        const pattern = strand === 1 ? forward : prepared.reverse;
        const votes = accumulatePatternVotes(pattern, length, circular, index);
        if (votes.size === 0) continue;

        const { voteBuckets, voteCounts } = groupVotesByCount(votes);
        const tested = new Set<number>();
        const exactStarts: number[] = [];
        for (let ei = 0; ei < exact.length; ei++) {
          const hit = exact[ei];
          if (hit.library === feature && hit.strand === strand) exactStarts.push(hit.start - 1);
        }

        for (let ci = 0; ci < voteCounts.length; ci++) {
          const count = voteCounts[ci];
          if (pattern.length >= 40 && count < 2) continue;
          const bucket = voteBuckets.get(count)!;
          for (let bi = 0; bi < bucket.length; bi++) {
            const start = bucket[bi];
            let nearExact = false;
            for (let ei = 0; ei < exactStarts.length; ei++) {
              const distance = Math.abs(exactStarts[ei] - start);
              if (distance <= 2 || (circular && length - distance <= 2)) {
                nearExact = true;
                break;
              }
            }
            if (nearExact) continue;

            for (let shiftIdx = 0; shiftIdx < CANDIDATE_SHIFTS.length; shiftIdx++) {
              let candidateStart = start + CANDIDATE_SHIFTS[shiftIdx];
              if (circular) {
                candidateStart %= length;
                if (candidateStart < 0) candidateStart += length;
              }
              if (tested.has(candidateStart)) continue;
              tested.add(candidateStart);
              const aligned = alignVariantSync(pattern, targetDna, candidateStart, ws);
              if (aligned) {
                recordVariantHit(variants, exact, feature, strand, aligned, length);
              }
            }
          }
        }
      }
    }
  } finally {
    releaseSeedHeads(index.heads, index.usedKeys, index.seedCount);
  }

  variants.sort((a, b) => a.start - b.start);
  return [...exact, ...variants];
}

const CANDIDATE_SHIFTS = [0, -1, 1, -2, 2] as const;

function overlapFraction(a: FoundFeature, b: FoundFeature, length: number): number {
  const intervals = (hit: FoundFeature): Array<[number, number]> => hit.end >= hit.start
    ? [[hit.start, hit.end]]
    : [[hit.start, length], [1, hit.end]];
  const aParts = intervals(a);
  const bParts = intervals(b);
  let shared = 0;
  for (const [aStart, aEnd] of aParts) {
    for (const [bStart, bEnd] of bParts) {
      shared += Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart) + 1);
    }
  }
  const aLength = aParts.reduce((sum, [start, end]) => sum + end - start + 1, 0);
  const bLength = bParts.reduce((sum, [start, end]) => sum + end - start + 1, 0);
  return shared / Math.min(aLength, bLength);
}

export interface ScanForFeaturesCoreAsyncOptions {
  signal?: AbortSignal;
  yieldEvery?: number;
}

/** Chunked fallback for environments where the worker cannot start. */
export async function scanForFeaturesWithVariantsAsync(
  sequence: string,
  topology: "circular" | "linear",
  library: readonly LibraryFeature[],
  opts: ScanForFeaturesCoreAsyncOptions = {},
): Promise<FoundFeature[]> {
  if (opts.signal?.aborted) throw abortScanError();
  const exact = scanForFeaturesCore(sequence, topology, library);
  const dna = sequence.toUpperCase();
  const length = dna.length;
  if (length < 18) return exact;

  const circular = topology === "circular";
  const targetDna = circular ? dna + dna + dna.slice(0, Math.ceil(length * 0.05)) : dna;
  const index = buildSeedIndex(targetDna, length, circular);
  const ws = createAlignWorkspace();
  const variants: FoundFeature[] = [];
  const sliceMs = 12;
  let sliceStart = performance.now();

  const yieldIfNeeded = async (): Promise<void> => {
    if (opts.signal?.aborted) throw abortScanError();
    if (performance.now() - sliceStart >= sliceMs) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      sliceStart = performance.now();
      if (opts.signal?.aborted) throw abortScanError();
    }
  };

  try {
    for (let fIdx = 0; fIdx < library.length; fIdx++) {
      await yieldIfNeeded();
      const feature = library[fIdx];
      if (feature.variantSearch === false) continue;
      const prepared = getPreparedFeature(feature);
      const forward = prepared.forward;
      if (forward.length < 20 || Math.ceil(forward.length * 0.9) > length || (circular && forward.length > length)) {
        continue;
      }
      const strandCount = prepared.isPalindrome ? 1 : 2;
      for (let si = 0; si < strandCount; si++) {
        const strand: 1 | -1 = si === 0 ? 1 : -1;
        const pattern = strand === 1 ? forward : prepared.reverse;
        const votes = accumulatePatternVotes(pattern, length, circular, index);
        if (votes.size === 0) continue;

        const { voteBuckets, voteCounts } = groupVotesByCount(votes);
        const tested = new Set<number>();
        const exactStarts: number[] = [];
        for (let ei = 0; ei < exact.length; ei++) {
          const hit = exact[ei];
          if (hit.library === feature && hit.strand === strand) exactStarts.push(hit.start - 1);
        }

        for (let ci = 0; ci < voteCounts.length; ci++) {
          const count = voteCounts[ci];
          if (pattern.length >= 40 && count < 2) continue;
          const bucket = voteBuckets.get(count)!;
          for (let bi = 0; bi < bucket.length; bi++) {
            await yieldIfNeeded();
            const start = bucket[bi];
            let nearExact = false;
            for (let ei = 0; ei < exactStarts.length; ei++) {
              const distance = Math.abs(exactStarts[ei] - start);
              if (distance <= 2 || (circular && length - distance <= 2)) {
                nearExact = true;
                break;
              }
            }
            if (nearExact) continue;

            for (let shiftIdx = 0; shiftIdx < CANDIDATE_SHIFTS.length; shiftIdx++) {
              let candidateStart = start + CANDIDATE_SHIFTS[shiftIdx];
              if (circular) {
                candidateStart %= length;
                if (candidateStart < 0) candidateStart += length;
              }
              if (tested.has(candidateStart)) continue;
              tested.add(candidateStart);
              const aligned = alignVariantSync(pattern, targetDna, candidateStart, ws);
              if (aligned) {
                recordVariantHit(variants, exact, feature, strand, aligned, length);
              }
            }
          }
        }
      }
    }
  } finally {
    releaseSeedHeads(index.heads, index.usedKeys, index.seedCount);
  }

  if (opts.signal?.aborted) throw abortScanError();
  variants.sort((a, b) => a.start - b.start);
  return [...exact, ...variants];
}

/** Chunked scanner used by the synchronous fallback path. */
export async function scanForFeaturesCoreAsync(
  sequence: string,
  topology: "circular" | "linear",
  library: readonly LibraryFeature[],
  opts: ScanForFeaturesCoreAsyncOptions = {},
): Promise<FoundFeature[]> {
  const results: FoundFeature[] = [];
  const prepared = buildSearchSequence(sequence, topology, library);
  const yieldEvery = Math.max(1, opts.yieldEvery ?? 12);

  for (let index = 0; index < library.length; index++) {
    if (opts.signal?.aborted) throw abortScanError();
    scanFeatureIntoResults(results, library[index], prepared.sequence, prepared.searchSequence);
    if ((index + 1) % yieldEvery === 0 && index + 1 < library.length) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }
  if (opts.signal?.aborted) throw abortScanError();

  results.sort((a, b) => a.start - b.start);
  return results;
}
