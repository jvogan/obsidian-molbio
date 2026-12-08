/**
 * similarity-graph.ts — Pure sequence similarity engine for clustering many
 * sequences without full Needleman–Wunsch alignment.
 *
 * Zero Obsidian imports. Zero DOM. Pure functions usable in Node.
 *
 * Algorithm
 * ─────────
 * For each input sequence we collect all exact, unambiguous overlapping
 * k-mers (length k), intern them without loss to integer IDs, and store those
 * IDs in a set. Jaccard similarity is the index over those sets:
 *
 *   J(A, B) = |A ∩ B| / |A ∪ B|
 *
 * Jaccard is symmetric, bounded in [0, 1], and approximates global identity
 * surprisingly well for clustering: identical sequences hit 1.0; unrelated
 * random sequences sit near (1/4)^k for DNA / (1/20)^k for protein, i.e.
 * effectively zero. Identity instead scores ungapped placements of the shorter
 * sequence. Its disjoint k-mer candidate count has a threshold-derived lower
 * bound, so a qualifying placement cannot be filtered out.
 *
 * Performance
 * ───────────
 * Encoding each k-mer and building a set is O(L). Jaccard uses pairwise set
 * intersections. Identity indexes positions by k-mer, votes for candidate
 * offsets, then counts bases at every offset that can meet the threshold.
 *
 * Query identity is ungapped and divides by the shorter sequence's length;
 * it does not replace a gapped MSA or the dedicated tree pipeline.
 */

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export interface SimilarityGraphInput {
  /** Sequences to compare. Each entry contributes one node. */
  sequences: readonly { id: string; name: string; sequence: string }[];
  /** Alphabet hint; controls the default k and short-sequence warnings. */
  type: "dna" | "protein";
  /** Minimum score for the selected metric. 0..1 inclusive. */
  threshold: number;
  /** Override k-mer size. Default: 6 for DNA, 4 for protein. */
  kmerSize?: number;
  /** Match the shorter sequence at its best ungapped placement. */
  metric?: "jaccard" | "query-identity";
}

export interface SimilarityGraphNode {
  id: string;
  name: string;
  /** Number of cleaned (alphabet-filtered) residues. */
  length: number;
  /**
   * Source of this node's similarity signal for the Connections Center chip
   * tooltip. Optional; omitted by the standalone sequence similarity builder
   * (defaults to "structural").
   */
  source?: "structural" | "semantic";
}

export interface SimilarityGraphEdge {
  fromId: string;
  toId: string;
  /** Selected metric score in [0, 1]. */
  similarity: number;
}

export interface SimilarityGraph {
  nodes: SimilarityGraphNode[];
  edges: SimilarityGraphEdge[];
  /** Non-fatal validation warnings (short sequences, duplicate ids, etc.). */
  warnings: string[];
}

// ────────────────────────────────────────────────────────────────────────────
// Constants & tiny utilities
// ────────────────────────────────────────────────────────────────────────────

const DEFAULT_K_DNA = 6;
const DEFAULT_K_PROTEIN = 4;
const MIN_K = 2;
const MAX_K = 12;

interface CleanedSequence {
  /** Sequence signal with "|" barriers where no valid k-mer may cross. */
  signal: string;
  /** Count of recognized biological symbols (barriers excluded). */
  length: number;
  ambiguousCount: number;
  invalidCount: number;
}

const DNA_CLEAN_LUT = new Uint8Array(128);
const PROTEIN_CLEAN_LUT = new Uint8Array(128);
const DNA_DIGIT_LUT = new Int8Array(128);

(() => {
  DNA_DIGIT_LUT.fill(-1);
  DNA_DIGIT_LUT[65] = 0; // A
  DNA_DIGIT_LUT[67] = 1; // C
  DNA_DIGIT_LUT[71] = 2; // G
  DNA_DIGIT_LUT[84] = 3; // T

  // 0 = invalid, 1 = whitespace, 2 = ambiguous, >= 65 = concrete ASCII code
  for (const ws of [9, 10, 11, 12, 13, 32]) {
    DNA_CLEAN_LUT[ws] = 1;
    PROTEIN_CLEAN_LUT[ws] = 1;
  }

  for (const ch of "ACGT") {
    const upper = ch.charCodeAt(0);
    DNA_CLEAN_LUT[upper] = upper;
    DNA_CLEAN_LUT[upper + 32] = upper;
  }
  DNA_CLEAN_LUT[85] = 84; // U -> T
  DNA_CLEAN_LUT[117] = 84; // u -> T
  for (const ch of "NRYSWKMBDHV") {
    const upper = ch.charCodeAt(0);
    DNA_CLEAN_LUT[upper] = 2;
    DNA_CLEAN_LUT[upper + 32] = 2;
  }

  for (const ch of "ACDEFGHIKLMNPQRSTVWYOU") {
    const upper = ch.charCodeAt(0);
    PROTEIN_CLEAN_LUT[upper] = upper;
    PROTEIN_CLEAN_LUT[upper + 32] = upper;
  }
  for (const ch of "BJZX") {
    const upper = ch.charCodeAt(0);
    PROTEIN_CLEAN_LUT[upper] = 2;
    PROTEIN_CLEAN_LUT[upper + 32] = 2;
  }
  PROTEIN_CLEAN_LUT[42] = 2; // *
})();

function asciiBytesToString(bytes: Uint8Array, length: number): string {
  if (length === 0) return "";
  const CHUNK = 8192;
  if (length <= CHUNK) {
    return String.fromCharCode(...bytes.subarray(0, length));
  }
  const parts: string[] = [];
  for (let offset = 0; offset < length; offset += CHUNK) {
    const end = Math.min(offset + CHUNK, length);
    parts.push(String.fromCharCode(...bytes.subarray(offset, end)));
  }
  return parts.join("");
}

function cleanSequenceUnicode(raw: string, type: "dna" | "protein"): CleanedSequence {
  const recognized = type === "dna" ? "ACGTUNRYSWKMBDHV" : "ACDEFGHIKLMNPQRSTVWYBJZUOX*";
  const concrete = type === "dna" ? "ACGT" : "ACDEFGHIKLMNPQRSTVWYOU";
  let signal = "";
  let length = 0;
  let ambiguousCount = 0;
  let invalidCount = 0;
  for (const rawSymbol of raw.toUpperCase()) {
    if (/\s/u.test(rawSymbol)) continue;
    const symbol = type === "dna" && rawSymbol === "U" ? "T" : rawSymbol;
    if (!recognized.includes(rawSymbol)) {
      invalidCount++;
      if (!signal.endsWith("|")) signal += "|";
      continue;
    }
    length++;
    if (!concrete.includes(symbol)) {
      ambiguousCount++;
      if (!signal.endsWith("|")) signal += "|";
      continue;
    }
    signal += symbol;
  }
  return { signal, length, ambiguousCount, invalidCount };
}

function cleanSequence(raw: string, type: "dna" | "protein"): CleanedSequence {
  if (!raw) return { signal: "", length: 0, ambiguousCount: 0, invalidCount: 0 };
  const lut = type === "dna" ? DNA_CLEAN_LUT : PROTEIN_CLEAN_LUT;
  const rawLen = raw.length;
  let outBuf: Uint8Array | null = null;
  let outLen = 0;
  let prevBarrier = false;
  let length = 0;
  let ambiguousCount = 0;
  let invalidCount = 0;

  for (let i = 0; i < rawLen; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 128) {
      return cleanSequenceUnicode(raw, type);
    }
    const entry = lut[code];
    if (entry >= 65) {
      length++;
      if (outBuf !== null) {
        outBuf[outLen++] = entry;
        prevBarrier = false;
      } else if (entry !== code) {
        outBuf = new Uint8Array(rawLen);
        for (let j = 0; j < i; j++) outBuf[j] = raw.charCodeAt(j);
        outLen = i;
        outBuf[outLen++] = entry;
        prevBarrier = false;
      }
      continue;
    }
    if (outBuf === null) {
      outBuf = new Uint8Array(rawLen);
      for (let j = 0; j < i; j++) outBuf[j] = raw.charCodeAt(j);
      outLen = i;
      prevBarrier = false;
    }
    if (entry === 1) continue; // whitespace
    if (entry === 2) {
      length++;
      ambiguousCount++;
      if (!prevBarrier) {
        outBuf[outLen++] = 124; // '|'
        prevBarrier = true;
      }
      continue;
    }
    invalidCount++;
    if (!prevBarrier) {
      outBuf[outLen++] = 124; // '|'
      prevBarrier = true;
    }
  }
  if (outBuf === null) {
    return { signal: raw, length: rawLen, ambiguousCount: 0, invalidCount: 0 };
  }
  return { signal: asciiBytesToString(outBuf, outLen), length, ambiguousCount, invalidCount };
}

function clampThreshold(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function resolveK(input: SimilarityGraphInput): number {
  const requested = input.kmerSize ?? (input.type === "protein" ? 4 : 6);
  if (!Number.isFinite(requested)) {
    return input.type === "protein" ? 4 : 6;
  }
  const rounded = Math.round(requested);
  if (rounded < 2) return 2;
  if (rounded > 12) return 12;
  return rounded;
}

interface Dna6Bitset {
  readonly kind: "dna6-bitset";
  readonly words: Uint32Array;
  readonly size: number;
}

type KmerCollection = Set<number | string> | Dna6Bitset;

function isDna6Bitset(collection: KmerCollection): collection is Dna6Bitset {
  return !(collection instanceof Set);
}

/**
 * Compute bitset intersection popcount over the 4,096-bit DNA 6-mer domain
 * (128 x 32-bit words).
 */
function bitsetIntersectionSize(a: Dna6Bitset, b: Dna6Bitset): number {
  const aw = a.words;
  const bw = b.words;
  let count = 0;
  for (let w = 0; w < 128; w++) {
    let x = aw[w] & bw[w];
    if (x !== 0) {
      x -= (x >>> 1) & 0x55555555;
      x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
      count += Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
    }
  }
  return count;
}

/**
 * Build the set of distinct exact k-mers for a cleaned sequence. Uses a fixed
 * 4,096-bit Uint32Array bitset for 6-mer DNA and exact integer/string sets for
 * other k values or protein sequences.
 */
function buildKmerSet(
  cleaned: string,
  k: number,
  type: "dna" | "protein",
): KmerCollection {
  if (type === "dna" && k === 6) {
    const words = new Uint32Array(128);
    let size = 0;
    if (cleaned.length >= 6) {
      let code = 0;
      let validLength = 0;
      for (let i = 0; i < cleaned.length; i++) {
        const ch = cleaned.charCodeAt(i);
        const value = ch < 128 ? DNA_DIGIT_LUT[ch] : -1;
        if (value < 0) {
          code = 0;
          validLength = 0;
          continue;
        }
        code = ((code << 2) | value) & 0xfff;
        if (validLength < 6) {
          validLength++;
          if (validLength < 6) continue;
        }
        const wordIdx = code >>> 5;
        const bit = 1 << (code & 31);
        if ((words[wordIdx] & bit) === 0) {
          words[wordIdx] |= bit;
          size++;
        }
      }
    }
    return { kind: "dna6-bitset", words, size };
  }
  const set = new Set<number | string>();
  if (cleaned.length < k) return set;
  if (type === "dna") {
    // With k <= 12, a base-4 DNA k-mer occupies at most 24 bits, so this is
    // an exact (not hashed) encoding and avoids string allocation in the hot
    // path. Barriers reset the rolling window.
    const mask = (1 << (k * 2)) - 1;
    let code = 0;
    let validLength = 0;
    for (let i = 0; i < cleaned.length; i++) {
      const ch = cleaned.charCodeAt(i);
      const value = ch < 128 ? DNA_DIGIT_LUT[ch] : -1;
      if (value < 0) {
        code = 0;
        validLength = 0;
        continue;
      }
      code = ((code << 2) | value) & mask;
      if (validLength < k) {
        validLength++;
        if (validLength === k) set.add(code);
      } else {
        set.add(code);
      }
    }
    return set;
  }
  for (let i = 0; i + k <= cleaned.length; i++) {
    const kmer = cleaned.slice(i, i + k);
    if (kmer.includes("|")) continue;
    set.add(kmer);
  }
  return set;
}

/**
 * Compute |A ∩ B| in O(min(|A|, |B|)) using Set.has lookups. The Set
 * containers in V8 are open-addressing hash tables with O(1) avg lookup.
 */
function intersectionCursor(a: Set<number | string>, b: Set<number | string>) {
  const small = a.size <= b.size ? a : b;
  const large = small === a ? b : a;
  return { iterator: small.values(), large, count: 0 };
}

function intersectionStep(cursor: ReturnType<typeof intersectionCursor>, limit: number): boolean {
  const { large, iterator } = cursor;
  let count = cursor.count;
  let visited = 0;
  for (const value of iterator) {
    if (large.has(value)) count++;
    if (++visited === limit) {
      cursor.count = count;
      return false;
    }
  }
  cursor.count = count;
  return true;
}

function* intersectionSteps(a: KmerCollection, b: KmerCollection): Generator<void, number> {
  if (a.size === 0 || b.size === 0) return 0;
  if (isDna6Bitset(a) && isDna6Bitset(b)) return bitsetIntersectionSize(a, b);
  const cursor = intersectionCursor(a as Set<number | string>, b as Set<number | string>);
  while (!intersectionStep(cursor, 256)) yield;
  return cursor.count;
}

function intersectionSize(a: KmerCollection, b: KmerCollection): number {
  if (a.size === 0 || b.size === 0) return 0;
  if (isDna6Bitset(a) && isDna6Bitset(b)) return bitsetIntersectionSize(a, b);
  const cursor = intersectionCursor(a as Set<number | string>, b as Set<number | string>);
  intersectionStep(cursor, Infinity);
  return cursor.count;
}

function finishSteps<T>(steps: Generator<void, T>): T {
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

interface DnaSeedPositions {
  heads: Int32Array;
  next: Int32Array;
}

type SeedPositions = Map<string, number[]> | DnaSeedPositions;
type SeedWindow = readonly [number, string | number];

function dnaSeed(signal: string, start: number, k: number): number {
  let code = 0;
  for (let i = start; i < start + k; i++) {
    const symbol = signal.charCodeAt(i);
    const digit = symbol === 65 ? 0 : symbol === 67 ? 1 : symbol === 71 ? 2 : symbol === 84 ? 3 : -1;
    if (digit < 0) return -1;
    code = code * 4 + digit;
  }
  return code;
}

function seedPositions(signal: string, k: number, type: "dna" | "protein"): SeedPositions {
  if (type === "dna" && k <= 6) {
    const heads = new Int32Array(4 ** k);
    heads.fill(-1);
    const next = new Int32Array(signal.length);
    for (let i = 0; i + k <= signal.length; i++) {
      const code = dnaSeed(signal, i, k);
      if (code < 0) continue;
      next[i] = heads[code];
      heads[code] = i;
    }
    return { heads, next };
  }
  const positions = new Map<string, number[]>();
  for (let i = 0; i + k <= signal.length; i++) {
    const seed = signal.slice(i, i + k);
    if (seed.includes("|")) continue;
    const hits = positions.get(seed) ?? [];
    hits.push(i);
    positions.set(seed, hits);
  }
  return positions;
}

/** Smallest integer match count whose quotient meets the threshold. */
function minimumQualifyingMatches(length: number, threshold: number): number {
  let required = Math.ceil(threshold * length);
  while (required > 0 && (required - 1) / length >= threshold) required--;
  while (required < length && required / length < threshold) required++;
  return required;
}

function exactRotationLowerBound(query: string, target: string): number {
  if (query.length !== target.length || query.includes("|") || target.includes("|")) return 0;
  const shift = (target + target).indexOf(query);
  return shift < 0 || shift >= target.length ? 0 : Math.max(shift, target.length - shift);
}

function baseCounts(signal: string): Uint32Array {
  const counts = new Uint32Array(26);
  for (let i = 0; i < signal.length; i++) {
    const letter = signal.charCodeAt(i) - 65;
    if (letter >= 0 && letter < 26) counts[letter]++;
  }
  return counts;
}

function identityCountUpperBound(a: Uint32Array, b: Uint32Array): number {
  let matches = 0;
  // Every exact match consumes one occurrence of the same concrete symbol
  // from each sequence. No placement can exceed this sum, so rejecting a
  // pair below the required match count cannot remove a qualifying edge.
  for (let i = 0; i < 26; i++) matches += Math.min(a[i], b[i]);
  return matches;
}

/** Exact base matches divided by the shorter query's recognized length. */
function* queryIdentitySteps(
  query: string,
  queryLength: number,
  target: string,
  k: number,
  targetSeeds: SeedPositions,
  queryWindows: ReadonlyArray<SeedWindow>,
  threshold: number,
): Generator<void, number> {
  if (queryLength === 0) return 0;
  if (!query.includes("|") && target.includes(query)) return 1;
  const required = minimumQualifyingMatches(queryLength, threshold);
  const bad = query.length - required;
  const minVotes = k > 0 ? Math.floor(query.length / k) - bad : 0;
  const votes = minVotes > 0 ? new Uint32Array(query.length + target.length - 1) : null;
  let work = 0;
  if (votes) {
    for (const [i, seed] of queryWindows) {
      if (typeof seed === "number") {
        const index = targetSeeds as DnaSeedPositions;
        for (let hit = index.heads[seed]; hit !== -1; hit = index.next[hit]) {
          votes[hit - i + query.length - 1]++;
          if (++work % 256 === 0) yield;
        }
      } else {
        for (const hit of (targetSeeds as Map<string, number[]>).get(seed) ?? []) {
          votes[hit - i + query.length - 1]++;
          if (++work % 256 === 0) yield;
        }
      }
    }
  }
  // At most `bad` query positions can fail to match at a qualifying offset.
  // Each such position destroys at most one of the disjoint sampled k-mers.
  // Thus every qualifying placement has at least minVotes exact, position-
  // consistent samples. If that bound is zero, inspect every placement.
  let best = Math.max(required - 1, exactRotationLowerBound(query, target));
  for (let offset = 1 - query.length; offset < target.length; offset++) {
    if (votes && votes[offset + query.length - 1] < minVotes) continue;
    let matches = 0;
    const start = Math.max(0, -offset);
    const end = Math.min(query.length, target.length - offset);
    if (end - start <= best) continue;
    for (let i = start; i < end; i++) {
      const q = query.charCodeAt(i);
      if (q !== 124 && q === target.charCodeAt(i + offset)) matches++;
      if (++work % 256 === 0) yield;
      if (matches + end - i - 1 <= best) break;
    }
    best = Math.max(best, matches);
    if (best === queryLength) break;
  }
  return best >= required ? best / queryLength : 0;
}

// ────────────────────────────────────────────────────────────────────────────
// Public API
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build a similarity graph for the given sequences.
 *
 * - Node order matches input order.
 * - Edge order is deterministic: by `fromId`/`toId` ascending positions in
 *   the input list, so the same input always yields the same edge sequence.
 * - Self-loops are not emitted.
 * - Threshold is applied BEFORE rounding; an edge with similarity exactly
 *   equal to threshold is included (it's a >= test).
 */
/** A bounded session keeps qualifying scores for the current ordered input set. */
export interface SimilarityGraphSession {
  build(input: SimilarityGraphInput): SimilarityGraph;
  buildWorker(input: SimilarityGraphInput, onProgress: (done: number, total: number) => void): SimilarityGraph;
  buildAsync(input: SimilarityGraphInput, onProgress?: (done: number, total: number) => void): Promise<SimilarityGraph>;
  clear(): void;
}

function contentHash(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${value.length}:${hash >>> 0}`;
}

function createSimilarityGraphSession(): SimilarityGraphSession {
  type Prepared = {
    nodes: SimilarityGraphNode[];
    warnings: string[];
    sets: KmerCollection[];
    signals: string[];
    rawSequences: string[];
    key: string;
    metric: "jaccard" | "query-identity";
    type: "dna" | "protein";
    k: number;
  };
  // k-mer sets by content hash, type, and k. Only the sets of the current
  // and previous inputs are kept, so memory tracks the selection, not the
  // session's history.
  const setCache = new Map<string, { raw: string; cleaned: CleanedSequence; set: KmerCollection }>();
  let previousSetKeys = new Set<string>();
  let prepared: Prepared | null = null;
  let scores: Float64Array | null = null;
  let rowStarts: number[] = [];
  let scoredRows = 0;
  let scoredColumn = 1;
  let scoreFloor = 1;
  let buildToken = 0;

  function* prepareSteps(input: SimilarityGraphInput): Generator<void, Prepared> {
    const safe = input ?? ({} as SimilarityGraphInput);
    const sequences = Array.isArray(safe.sequences) ? safe.sequences : [];
    const type = safe.type === "protein" ? "protein" : "dna";
    const k = resolveK({ ...safe, type } as SimilarityGraphInput);
    const metric = safe.metric === "query-identity" ? "query-identity" : "jaccard";
    const threshold = clampThreshold(safe.threshold);
    const keyParts: string[] = [type, String(k), metric];
    for (const raw of sequences) {
      keyParts.push(String(raw?.id ?? ""), String(raw?.name ?? ""), contentHash(String(raw?.sequence ?? "")));
      yield;
    }
    const key = JSON.stringify(keyParts);
    if (prepared?.key === key && sequences.every((raw, i) => prepared!.rawSequences[i] === (typeof raw?.sequence === "string" ? raw.sequence : ""))) {
      if (metric === "query-identity" && threshold < scoreFloor) {
        scores = new Float64Array(prepared.nodes.length * (prepared.nodes.length - 1) / 2);
        scoredRows = 0;
        scoredColumn = 1;
        scoreFloor = threshold;
      }
      return prepared;
    }
    const nodes: SimilarityGraphNode[] = [];
    const warnings: string[] = [];
    const sets: KmerCollection[] = [];
    const signals: string[] = [];
    const rawSequences: string[] = [];
    const seenIds = new Set<string>();
    const usedSetKeys = new Set<string>();
    for (let i = 0; i < sequences.length; i++) {
      const raw = sequences[i] ?? ({} as { id?: unknown; name?: unknown; sequence?: unknown });
      const id = typeof raw.id === "string" && raw.id.trim().length > 0 ? raw.id.trim() : `seq_${i + 1}`;
      const name = typeof raw.name === "string" && raw.name.trim().length > 0 ? raw.name.trim() : id;
      const sequence = typeof raw.sequence === "string" ? raw.sequence : "";
      if (seenIds.has(id)) {
        warnings.push(`Duplicate id "${id}" at position ${i + 1}; skipping the later occurrence.`);
        continue;
      }
      seenIds.add(id);
      const cacheKey = `${type}:${k}:${contentHash(sequence)}`;
      let entry = setCache.get(cacheKey);
      if (!entry || entry.raw !== sequence) {
        const cleaned = cleanSequence(sequence, type);
        entry = { raw: sequence, cleaned, set: buildKmerSet(cleaned.signal, k, type) };
        setCache.set(cacheKey, entry);
      }
      usedSetKeys.add(cacheKey);
      const cleaned = entry.cleaned;
      if (cleaned.length === 0) {
        warnings.push(`Sequence "${name}" has no ${type === "dna" ? "DNA" : "protein"} residues; treating as empty.`);
      } else if (cleaned.length < k) {
        warnings.push(`Sequence "${name}" has ${cleaned.length} residue${cleaned.length === 1 ? "" : "s"}, shorter than k=${k}; ${metric === "jaccard" ? "it cannot share any k-mers and will appear isolated" : "identity will use complete placement"}.`);
      }
      if (cleaned.ambiguousCount > 0 || cleaned.invalidCount > 0) {
        warnings.push(`Sequence "${name}" contains ${cleaned.ambiguousCount} ambiguous and ${cleaned.invalidCount} invalid symbol(s); k-mers spanning those positions were ignored.`);
      }
      nodes.push({ id, name, length: cleaned.length });
      signals.push(metric === "query-identity" ? cleaned.signal : "");
      rawSequences.push(sequence);
      sets.push(entry.set);
      yield;
    }
    for (const cacheKey of [...setCache.keys()]) {
      if (!usedSetKeys.has(cacheKey) && !previousSetKeys.has(cacheKey)) setCache.delete(cacheKey);
    }
    previousSetKeys = usedSetKeys;
    if (sequences.length === 0) warnings.push("No sequences provided.");
    prepared = { nodes, warnings, sets, signals, rawSequences, key, metric, type, k };
    scores = new Float64Array(nodes.length * (nodes.length - 1) / 2);
    rowStarts = nodes.map((_, i) => i * (2 * nodes.length - i - 1) / 2);
    scoredRows = 0;
    scoredColumn = 1;
    scoreFloor = threshold;
    return prepared;
  }

  function prepare(input: SimilarityGraphInput): Prepared {
    return finishSteps(prepareSteps(input));
  }

  function scoreJaccardPair(data: Prepared, i: number, j: number): void {
    const a = data.sets[i];
    const b = data.sets[j];
    if (a.size === 0 || b.size === 0) return;
    const inter = intersectionSize(a, b);
    if (inter > 0) scores![rowStarts[i] + j - i - 1] = inter / (a.size + b.size - inter);
  }

  function* scorePairSteps(data: Prepared, i: number, j: number, seedIndexes: Map<string, SeedPositions>, queryWindows: Map<string, SeedWindow[]>, identityScores: Map<string, Map<string, Map<number, number>>>, counts: Map<string, Uint32Array>): Generator<void, void> {
    const a = data.sets[i];
    if (data.metric === "jaccard" && a.size === 0) return;
    const b = data.sets[j];
    let similarity = 0;
    if (data.metric === "jaccard") {
      if (b.size === 0) return;
      const inter = yield* intersectionSteps(a, b);
      if (inter === 0) return;
      similarity = inter / (a.size + b.size - inter);
    } else {
      if (data.nodes[i].length === 0 || data.nodes[j].length === 0) return;
      const queryIndex = data.nodes[i].length <= data.nodes[j].length ? i : j;
      const targetIndex = queryIndex === i ? j : i;
      const query = data.signals[queryIndex];
      const target = data.signals[targetIndex];
      const queryLength = data.nodes[queryIndex].length;
      const cached = identityScores.get(query)?.get(target)?.get(queryLength);
      if (cached !== undefined) {
        scores![rowStarts[i] + j - i - 1] = cached;
        return;
      }
      const remember = (value: number): void => {
        let targets = identityScores.get(query);
        if (!targets) { targets = new Map(); identityScores.set(query, targets); }
        let lengths = targets.get(target);
        if (!lengths) { lengths = new Map(); targets.set(target, lengths); }
        lengths.set(queryLength, value);
      };
      const required = minimumQualifyingMatches(queryLength, scoreFloor);
      let queryCounts = counts.get(query);
      if (!queryCounts) { queryCounts = baseCounts(query); counts.set(query, queryCounts); }
      let targetCounts = counts.get(target);
      if (!targetCounts) { targetCounts = baseCounts(target); counts.set(target, targetCounts); }
      if (identityCountUpperBound(queryCounts, targetCounts) < required) {
        scores![rowStarts[i] + j - i - 1] = 0;
        remember(0);
        return;
      }
      const bad = query.length - required;
      const seedK = Math.min(data.k, Math.floor(query.length / (bad + 1)));
      const k = seedK >= 2 ? seedK : 0;
      const targetKey = `${targetIndex}:${k}`;
      let seeds = seedIndexes.get(targetKey);
      if (!seeds) {
        seeds = k ? seedPositions(target, k, data.type) : new Map();
        seedIndexes.set(targetKey, seeds);
      }
      const queryKey = `${queryIndex}:${k}`;
      let windows = queryWindows.get(queryKey);
      if (!windows) {
        windows = [];
        if (k) for (let position = 0; position + k <= query.length; position += k) {
          if (data.type === "dna" && k <= 6) {
            const seed = dnaSeed(query, position, k);
            if (seed >= 0) windows.push([position, seed]);
          } else {
            const seed = query.slice(position, position + k);
            if (!seed.includes("|")) windows.push([position, seed]);
          }
        }
        queryWindows.set(queryKey, windows);
      }
      similarity = yield* queryIdentitySteps(query, queryLength, target, k, seeds, windows, scoreFloor);
      remember(similarity);
    }
    scores![rowStarts[i] + j - i - 1] = similarity;
  }

  function* filteredSteps(data: Prepared, threshold: number): Generator<void, SimilarityGraph> {
    const edges: SimilarityGraphEdge[] = [];
    for (let i = 0; i < data.nodes.length; i++) {
      if ((data.metric === "query-identity" && data.nodes[i].length > 0)
        || (data.metric === "jaccard" && data.sets[i].size > 0)) {
        for (let j = i + 1; j < data.nodes.length; j++) {
          if (data.metric === "query-identity" && data.nodes[j].length === 0) continue;
          if (data.metric === "jaccard" && data.sets[j].size === 0) continue;
          const similarity = scores![rowStarts[i] + j - i - 1];
          if (similarity >= threshold) edges.push({ fromId: data.nodes[i].id, toId: data.nodes[j].id, similarity });
        }
      }
      yield;
    }
    return { nodes: data.nodes, edges, warnings: data.warnings };
  }

  function filtered(data: Prepared, threshold: number): SimilarityGraph {
    return finishSteps(filteredSteps(data, threshold));
  }

  function build(input: SimilarityGraphInput): SimilarityGraph {
    const data = prepare(input);
    buildToken++;
    const seeds = new Map<string, SeedPositions>();
    const windows = new Map<string, SeedWindow[]>();
    const identityScores = new Map<string, Map<string, Map<number, number>>>();
    const counts = new Map<string, Uint32Array>();
    while (scoredRows < data.nodes.length) {
      while (scoredColumn < data.nodes.length) {
        if (data.metric === "jaccard") scoreJaccardPair(data, scoredRows, scoredColumn++);
        else finishSteps(scorePairSteps(data, scoredRows, scoredColumn++, seeds, windows, identityScores, counts));
      }
      scoredRows++;
      scoredColumn = scoredRows + 1;
    }
    return filtered(data, clampThreshold(input?.threshold));
  }

  function buildWorker(input: SimilarityGraphInput, onProgress: (done: number, total: number) => void): SimilarityGraph {
    const inputTotal = Array.isArray(input?.sequences) ? input.sequences.length : 0;
    let lastProgress = performance.now();
    onProgress(0, inputTotal);
    const preparation = prepareSteps(input);
    let next = preparation.next();
    while (!next.done) {
      if (performance.now() - lastProgress >= 100) {
        onProgress(0, inputTotal);
        lastProgress = performance.now();
      }
      next = preparation.next();
    }
    const data = next.value;
    buildToken++;
    const seeds = new Map<string, SeedPositions>();
    const windows = new Map<string, SeedWindow[]>();
    const identityScores = new Map<string, Map<string, Map<number, number>>>();
    const counts = new Map<string, Uint32Array>();
    const total = data.nodes.length;
    while (scoredRows < total) {
      while (scoredColumn < total) {
        if (data.metric === "jaccard") {
          scoreJaccardPair(data, scoredRows, scoredColumn++);
          if (performance.now() - lastProgress >= 100) {
            onProgress(scoredRows, total);
            lastProgress = performance.now();
          }
          continue;
        }
        const steps = scorePairSteps(data, scoredRows, scoredColumn++, seeds, windows, identityScores, counts);
        let step = steps.next();
        while (!step.done) {
          if (performance.now() - lastProgress >= 100) {
            onProgress(scoredRows, total);
            lastProgress = performance.now();
          }
          step = steps.next();
        }
        if (performance.now() - lastProgress >= 100) {
          onProgress(scoredRows, total);
          lastProgress = performance.now();
        }
      }
      scoredRows++;
      scoredColumn = scoredRows + 1;
    }
    onProgress(total, total);
    return filtered(data, clampThreshold(input?.threshold));
  }

  async function buildAsync(input: SimilarityGraphInput, onProgress?: (done: number, total: number) => void): Promise<SimilarityGraph> {
    const token = ++buildToken;
    let sliceStarted = performance.now();
    const checkpoint = (done: number, total: number): Promise<void> | void => {
      if (token !== buildToken) throw new DOMException("Similarity computation cancelled", "AbortError");
      if (performance.now() - sliceStarted < 12) return;
      onProgress?.(done, total);
      return new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() => {
        if (token !== buildToken) throw new DOMException("Similarity computation cancelled", "AbortError");
        sliceStarted = performance.now();
      });
    };
    const preparation = prepareSteps(input);
    let next = preparation.next();
    while (!next.done) {
      const pause = checkpoint(0, Array.isArray(input?.sequences) ? input.sequences.length : 0);
      if (pause) await pause;
      next = preparation.next();
    }
    const data = next.value;
    const seeds = new Map<string, SeedPositions>();
    const windows = new Map<string, SeedWindow[]>();
    const identityScores = new Map<string, Map<string, Map<number, number>>>();
    const counts = new Map<string, Uint32Array>();
    const total = data.nodes.length;
    while (scoredRows < total) {
      if (token !== buildToken) throw new DOMException("Similarity computation cancelled", "AbortError");
      if (scoredColumn < total) {
        if (data.metric === "jaccard" && data.type === "dna" && data.k === 6) {
          scoreJaccardPair(data, scoredRows, scoredColumn++);
        } else {
          const steps = scorePairSteps(data, scoredRows, scoredColumn++, seeds, windows, identityScores, counts);
          let step = steps.next();
          while (!step.done) {
            const pause = checkpoint(scoredRows, total);
            if (pause) await pause;
            step = steps.next();
          }
        }
      } else {
        scoredRows++;
        scoredColumn = scoredRows + 1;
      }
      const pause = checkpoint(scoredRows, total);
      if (pause) await pause;
    }
    if (token !== buildToken) throw new DOMException("Similarity computation cancelled", "AbortError");
    const filtering = filteredSteps(data, clampThreshold(input?.threshold));
    let edgeStep = filtering.next();
    while (!edgeStep.done) {
      const pause = checkpoint(total, total);
      if (pause) await pause;
      edgeStep = filtering.next();
    }
    return edgeStep.value;
  }

  return { build, buildWorker, buildAsync, clear() { buildToken++; prepared = null; scores = null; scoredRows = 0; scoredColumn = 1; setCache.clear(); previousSetKeys = new Set(); } };
}

const defaultSimilaritySession = createSimilarityGraphSession();
export function buildSimilarityGraph(input: SimilarityGraphInput): SimilarityGraph {
  return defaultSimilaritySession.build(input);
}
export { createSimilarityGraphSession };

/**
 * Convenience helper: derive a {@link NotebookGraphNode}-shaped value list
 * from a similarity graph so callers can feed `ForceLayout.addNodes` without
 * hand-building the structure. Kept here (rather than in the modal) so the
 * engine remains the single source of truth for node payload shape.
 *
 * The shape mirrors `NotebookGraphNode` from `src/notebook-graph.ts`. We
 * inline the field list rather than importing the type because this engine
 * is intentionally Obsidian-free; the runtime payload is structurally
 * compatible with `ForceLayout.addNodes`.
 */
export function similarityGraphForceNodes(
  graph: SimilarityGraph,
): {
  id: string;
  path: string;
  title: string;
  role: string;
  state: string;
  tags: string[];
  referencedOnly: boolean;
}[] {
  return graph.nodes.map((node) => ({
    id: node.id,
    path: `${node.name}.md`,
    title: node.name,
    role: "construct",
    state: "active",
    tags: [],
    referencedOnly: false,
  }));
}

// Default k-mer sizes are surfaced so the modal's slider can centre on the
// engine-recommended value without duplicating the constant.
export const SIMILARITY_GRAPH_DEFAULT_K_DNA = DEFAULT_K_DNA;
export const SIMILARITY_GRAPH_DEFAULT_K_PROTEIN = DEFAULT_K_PROTEIN;
export const SIMILARITY_GRAPH_MIN_K = MIN_K;
export const SIMILARITY_GRAPH_MAX_K = MAX_K;
