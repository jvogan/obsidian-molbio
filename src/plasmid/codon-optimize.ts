/**
 * codon-optimize.ts — Codon optimization for heterologous protein expression.
 *
 * Pure functions — no imports from Obsidian or the DOM. Codon usage tables
 * come from the local registry; see codon-usage-tables.ts for provenance.
 *
 * Strategy: small, auditable optimizers registered behind a common interface.
 * Heavy external engines (DNA Chisel, VaxPress, CodonTransformer, etc.) should
 * live as local-module adapters and feed the same candidate/result shape rather
 * than becoming bundled plugin dependencies.
 *
 * Stop codon handling: stop codons are preserved as-is (not optimized).
 * Complete CDS initiators recognized by the usage table's genetic code are
 * retained unchanged and translated as methionine in the identity check.
 *
 * Built-in organism aliases: ecoli, yeast, human, mouse, drosophila.
 * Explicit codon usage table ids such as ecoli-k12 are also accepted.
 */

import { translate, translateCds, translateFeatureForAction } from "./bio";
import type { Feature, Plasmid } from "./types";
import { getCodonUsageTable } from "./codon-usage-tables";
import { findEnzyme, reverseComplement } from "./restrict";
import { getGeneticCode, isStartCodon, isStopCodon, translateCdsCodon } from "./genetic-code";

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export type BuiltInOrganism = "ecoli" | "yeast" | "human" | "mouse" | "drosophila";
export type Organism = BuiltInOrganism | (string & {});

export interface CodonOptimizeOptions {
  /** Target organism for codon usage. */
  organism: Organism;
  /** Whether to avoid rare codons entirely (< 10% relative frequency). Default: true. */
  avoidRare?: boolean;
}

export interface CodonOptimizeResult {
  /** The optimized DNA sequence (same length as input). */
  optimizedSequence: string;
  /** The original DNA sequence, normalized to uppercase. */
  originalSequence: string;
  /** Protein sequence (identical for both — sanity check). */
  protein: string;
  /** Codon Adaptation Index (0-1) of the original sequence. */
  originalCAI: number;
  /** Codon Adaptation Index (0-1) of the optimized sequence. */
  optimizedCAI: number;
  /** Number of codons changed. */
  codonsChanged: number;
  /** Total number of codons (including stop). */
  totalCodons: number;
  /** Per-codon detail for UI display. */
  codonDetails: CodonDetail[];
  /** Optional aggregate metrics for ranked candidate APIs. */
  metrics?: CodonOptimizationMetrics;
  /** Optional normalized candidate score (0-1). */
  score?: number;
  /** Optional ranked candidate list. */
  candidates?: CodonOptimizationCandidate[];
  /** Selected candidate id when candidates are present. */
  selectedCandidateId?: string;
  /** Preset used to generate ranked candidates. */
  presetId?: CodonOptimizationPresetId;
  /** Optimizer used to generate ranked candidates. Newer alias of presetId. */
  optimizerId?: CodonOptimizationPresetId;
  /** Invalid external/generated candidates skipped during validation. */
  rejectedCandidateWarnings?: string[];
}

export interface CodonDetail {
  position: number;        // 0-based codon index
  aminoAcid: string;       // one-letter code, "*" for stop
  originalCodon: string;
  optimizedCodon: string;
  changed: boolean;
  /** Relative usage frequency of the original codon in the target organism (0-1). */
  originalFrequency: number;
  /** Relative usage frequency of the optimized codon in the target organism (0-1). */
  optimizedFrequency: number;
}

export type BuiltInCodonOptimizerId =
  | "classic-best"
  | "balanced-sampling"
  | "balanced-gc"
  | "low-repeat"
  | "harmonized-usage"
  | "synthesis-balanced";

export type CodonOptimizationPresetId = BuiltInCodonOptimizerId | (string & {});

export interface CodonOptimizationPreset {
  id: CodonOptimizationPresetId;
  label: string;
  candidateCount: number;
  description?: string;
  source?: string;
  builtIn?: boolean;
}

export interface CodonOptimizationCandidate {
  id: string;
  rank: number;
  sequence: string;
  cai: number;
  score: number;
  codonsChanged: number;
  metrics: CodonOptimizationMetrics;
}

export interface CodonOptimizationMetrics {
  gcPercent: number;
  gcWindowMinPercent: number;
  gcWindowMaxPercent: number;
  codonUsageDistance: number;
  rareCodonCount: number;
  maxHomopolymer: number;
  maxDinucleotideRepeat: number;
  maxCodonRepeat: number;
  restrictionSiteCount: number;
  /** Sites for the enzymes the caller asked to avoid. Present only when `avoidEnzymes` is set. */
  avoidedSiteCount?: number;
  warnings: string[];
}

export interface CodonOptimizationCandidateOptions extends CodonOptimizeOptions {
  /** Optimizer id. Preferred over preset; accepts custom ids registered at runtime. */
  optimizer?: CodonOptimizationPresetId;
  /** Back-compat alias for optimizer. */
  preset?: CodonOptimizationPresetId;
  candidateCount?: number;
  seed?: string;
  /**
   * Restriction enzymes whose sites (either strand) the optimized CDS should
   * not contain. Built-in candidates are repaired with synonymous swaps, and
   * candidates with fewer remaining sites always rank first.
   */
  avoidEnzymes?: readonly string[];
  /**
   * Optional candidate CDS sequences from an external local-module/agent
   * adapter. MolBio validates, scores, and ranks them alongside built-ins.
   */
  candidates?: readonly string[];
}

export interface CodonOptimizationBatchResult extends CodonOptimizeResult {
  metrics: CodonOptimizationMetrics;
  score: number;
  candidates: CodonOptimizationCandidate[];
  selectedCandidateId: string;
  presetId: CodonOptimizationPresetId;
  optimizerId: CodonOptimizationPresetId;
}

export type CodonSynonymousCodonList = ReadonlyMap<string, readonly { codon: string; freq: number }[]>;

export interface CodonOptimizerGenerateContext {
  originalCodons: readonly string[];
  /** Complete CDS initiator to retain unchanged, when recognized by the selected table's code. */
  preservedStartCodon?: string;
  organism: Organism;
  codonUsageTableId: string;
  table: Readonly<Record<string, number>>;
  aaLists: CodonSynonymousCodonList;
  avoidRare: boolean;
  requestedCount: number;
  seedText: string;
  baseOptimizedSequence: string;
  optimizerId: CodonOptimizationPresetId;
}

export interface CodonOptimizerRegistration {
  id: CodonOptimizationPresetId;
  label: string;
  candidateCount: number;
  description?: string;
  source?: string;
  /**
   * Return one or more synonymous candidate CDS sequences. Invalid candidates
   * are rejected by optimizeCodonCandidates before ranking.
   */
  generateCandidates: (ctx: CodonOptimizerGenerateContext) => string[];
}

interface RegisteredCodonOptimizer extends CodonOptimizerRegistration {
  builtIn: boolean;
}

// ────────────────────────────────────────────────────────────────────────────
// Standard genetic code
// ────────────────────────────────────────────────────────────────────────────

// The usage registry admits only codes with these internal assignments.
const STANDARD_CODE = getGeneticCode(1).codonToAa;

/** Map: amino acid → array of { codon, freq } sorted descending by freq. */
type AaCodonList = Map<string, Array<{ codon: string; freq: number }>>;

interface PreparedCodonOption {
  readonly codon: string;
  readonly freq: number;
  readonly gcFraction: number;
  readonly gcPenalty: number;
  readonly prefix2Code: number;
  readonly code6: number;
}

interface PreparedAaFamily {
  readonly all: readonly PreparedCodonOption[];
  readonly preferredAvoidRare: readonly PreparedCodonOption[];
  readonly allFreqTotal: number;
  readonly preferredFreqTotal: number;
  readonly familyCodons: readonly string[];
  readonly familyCode6: Int8Array;
  readonly targetTotal: number;
  readonly targetProbs: Float64Array;
}

interface PreparedTableMeta {
  readonly aaLists: AaCodonList;
  readonly byAa: Map<string, PreparedAaFamily>;
  readonly aaIdByLetter: Int8Array;
  readonly familyByAaId: readonly PreparedAaFamily[];
  readonly codonRare: Uint8Array;
  readonly codonAaId: Int8Array;
  readonly codonCaiLogW: Float64Array;
  readonly codonCaiValid: Uint8Array;
}

const CODON_BASE_2BIT = new Int8Array(128);
CODON_BASE_2BIT.fill(-1);
CODON_BASE_2BIT[65] = 0; // A
CODON_BASE_2BIT[67] = 1; // C
CODON_BASE_2BIT[71] = 2; // G
CODON_BASE_2BIT[84] = 3; // T

const STANDARD_CODE_64 = new Uint8Array(64);
(() => {
  const bases = "ACGT";
  for (let code6 = 0; code6 < 64; code6++) {
    const codon = bases[(code6 >>> 4) & 3] + bases[(code6 >>> 2) & 3] + bases[code6 & 3];
    STANDARD_CODE_64[code6] = (STANDARD_CODE[codon] ?? "X").charCodeAt(0);
  }
})();

function encodeCodon6At(seq: string, offset: number): number {
  const c0 = seq.charCodeAt(offset);
  const c1 = seq.charCodeAt(offset + 1);
  const c2 = seq.charCodeAt(offset + 2);
  if (c0 >= 128 || c1 >= 128 || c2 >= 128) return -1;
  const b0 = CODON_BASE_2BIT[c0];
  const b1 = CODON_BASE_2BIT[c1];
  const b2 = CODON_BASE_2BIT[c2];
  if ((b0 | b1 | b2) < 0) return -1;
  return (b0 << 4) | (b1 << 2) | b2;
}

function encodeCodon6(codon: string): number {
  if (codon.length !== 3) return -1;
  return encodeCodon6At(codon, 0);
}

function codonPrefix2Code(codon: string): number {
  return (codon.charCodeAt(0) << 8) | codon.charCodeAt(1);
}

const TABLE_META_CACHE = new WeakMap<Record<string, number>, PreparedTableMeta>();
const AA_LIST_META_CACHE = new WeakMap<AaCodonList, Map<string, PreparedAaFamily>>();

function buildAaFamiliesFromLists(
  aaLists: AaCodonList,
  table?: Record<string, number>,
): Map<string, PreparedAaFamily> {
  const byAa = new Map<string, PreparedAaFamily>();
  const tableCodonsByAa = new Map<string, string[]>();
  if (table) {
    for (const codon of Object.keys(table)) {
      const aa = STANDARD_CODE[codon];
      if (!aa) continue;
      let list = tableCodonsByAa.get(aa);
      if (!list) {
        list = [];
        tableCodonsByAa.set(aa, list);
      }
      list.push(codon);
    }
  }
  for (const [aa, rawList] of aaLists) {
    const all: PreparedCodonOption[] = new Array(rawList.length);
    let hasNonRare = false;
    let allFreqTotal = 0;
    for (let i = 0; i < rawList.length; i++) {
      const { codon, freq } = rawList[i];
      let gcCount = 0;
      for (let j = 0; j < codon.length; j++) {
        const ch = codon.charCodeAt(j);
        if (ch === 71 || ch === 67) gcCount++;
      }
      const gcFrac = gcCount / Math.max(1, codon.length);
      all[i] = {
        codon,
        freq,
        gcFraction: gcFrac,
        gcPenalty: Math.abs(gcFrac - 0.5),
        prefix2Code: codonPrefix2Code(codon),
        code6: encodeCodon6(codon),
      };
      if (freq >= 0.10) hasNonRare = true;
      allFreqTotal += Math.max(0, freq);
    }
    const preferredAvoidRare = hasNonRare
      ? all.filter((entry) => entry.freq >= 0.10)
      : all;
    let preferredFreqTotal = 0;
    for (let i = 0; i < preferredAvoidRare.length; i++) {
      preferredFreqTotal += Math.max(0, preferredAvoidRare[i].freq);
    }
    const familyCodons = tableCodonsByAa.get(aa) ?? rawList.map((entry) => entry.codon);
    const familyCode6 = new Int8Array(familyCodons.length);
    let targetTotal = 0;
    for (let i = 0; i < familyCodons.length; i++) {
      familyCode6[i] = encodeCodon6(familyCodons[i]);
      targetTotal += Math.max(0, (table ? table[familyCodons[i]] : rawList[i]?.freq) ?? 0);
    }
    const targetProbs = new Float64Array(familyCodons.length);
    if (targetTotal > 0) {
      for (let i = 0; i < familyCodons.length; i++) {
        targetProbs[i] = Math.max(0, (table ? table[familyCodons[i]] : rawList[i]?.freq) ?? 0) / targetTotal;
      }
    }
    byAa.set(aa, {
      all,
      preferredAvoidRare,
      allFreqTotal,
      preferredFreqTotal,
      familyCodons,
      familyCode6,
      targetTotal,
      targetProbs,
    });
  }
  return byAa;
}

function getAaFamilyMap(aaLists: AaCodonList): Map<string, PreparedAaFamily> {
  let cached = AA_LIST_META_CACHE.get(aaLists);
  if (!cached) {
    cached = buildAaFamiliesFromLists(aaLists);
    AA_LIST_META_CACHE.set(aaLists, cached);
  }
  return cached;
}

function getPreparedTableMeta(table: Record<string, number>): PreparedTableMeta {
  const cached = TABLE_META_CACHE.get(table);
  if (cached) return cached;

  const aaLists = buildAaCodonList(table);
  const byAa = buildAaFamiliesFromLists(aaLists, table);
  AA_LIST_META_CACHE.set(aaLists, byAa);

  const aaIdByLetter = new Int8Array(128);
  aaIdByLetter.fill(-1);
  const familyByAaId: PreparedAaFamily[] = [];
  for (const [aa, family] of byAa) {
    if (aa.length === 1 && aa !== "*" && aa !== "X") {
      const code = aa.charCodeAt(0);
      if (code < 128) {
        aaIdByLetter[code] = familyByAaId.length;
        familyByAaId.push(family);
      }
    }
  }

  const codonRare = new Uint8Array(64);
  const codonAaId = new Int8Array(64);
  codonAaId.fill(-1);
  const codonCaiLogW = new Float64Array(64);
  const codonCaiValid = new Uint8Array(64); // 0 = excluded, 1 = valid positive, 2 = valid zero

  const bases = "ACGT";
  for (let code6 = 0; code6 < 64; code6++) {
    const codon = bases[(code6 >>> 4) & 3] + bases[(code6 >>> 2) & 3] + bases[code6 & 3];
    const aa = STANDARD_CODE[codon];
    if (!aa || aa === "*" || aa === "X") continue;
    const freq = table[codon] ?? 0;
    if (freq < 0.10) codonRare[code6] = 1;
    const aaCode = aa.charCodeAt(0);
    if (aaCode < 128) codonAaId[code6] = aaIdByLetter[aaCode];
    if (aa === "M" || aa === "W") continue;
    const candidates = aaLists.get(aa);
    if (!candidates || candidates.length === 0) continue;
    const maxFreq = candidates[0].freq;
    if (maxFreq <= 0) continue;
    const w = freq / maxFreq;
    if (w <= 0) {
      codonCaiValid[code6] = 2;
    } else {
      codonCaiValid[code6] = 1;
      codonCaiLogW[code6] = Math.log(w);
    }
  }

  const meta: PreparedTableMeta = {
    aaLists,
    byAa,
    aaIdByLetter,
    familyByAaId,
    codonRare,
    codonAaId,
    codonCaiLogW,
    codonCaiValid,
  };
  TABLE_META_CACHE.set(table, meta);
  return meta;
}

interface CodonUsageContext {
  tableId: string;
  geneticCodeId: number;
  table: Record<string, number>;
  aaLists: AaCodonList;
}

function buildAaCodonList(table: Record<string, number>): AaCodonList {
  const map = new Map<string, Array<{ codon: string; freq: number }>>();
  for (const [codon, freq] of Object.entries(table)) {
    const aa = STANDARD_CODE[codon];
    if (aa === undefined) continue;
    if (!map.has(aa)) map.set(aa, []);
    map.get(aa)!.push({ codon, freq });
  }
  // Sort each amino acid's list descending by frequency.
  for (const list of map.values()) {
    list.sort((a, b) => b.freq - a.freq);
  }
  return map;
}

function getCodonUsageContext(organism: Organism): CodonUsageContext {
  const table = getCodonUsageTable(organism);
  const meta = getPreparedTableMeta(table.values);
  return {
    tableId: table.id,
    geneticCodeId: table.geneticCodeId,
    table: table.values,
    aaLists: meta.aaLists,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────

/** Look up the codon frequency from a table. Returns 0 if unknown. */
function codonFreq(codon: string, table: Record<string, number>): number {
  return table[codon] ?? 0;
}

/**
 * Pick the best codon for a given amino acid in the target organism.
 * If avoidRare, skips codons with freq < 0.10 (unless every codon is rare,
 * in which case we just take the best available).
 */
function bestCodon(
  aa: string,
  aaLists: AaCodonList,
  avoidRare: boolean,
): { codon: string; freq: number } {
  const candidates = aaLists.get(aa);
  if (!candidates || candidates.length === 0) {
    // Unknown amino acid — keep as ATG (Met) as a safe fallback.
    return { codon: "ATG", freq: 1.0 };
  }

  if (avoidRare) {
    // Find the best non-rare codon.
    const nonRare = candidates.filter((c) => c.freq >= 0.10);
    if (nonRare.length > 0) return nonRare[0];
    // Every codon is "rare" — fall back to best overall.
  }

  return candidates[0];
}

/**
 * Compute the Codon Adaptation Index (CAI) for a set of codons.
 * CAI = exp( (1/n) * sum_i(ln(w_i)) ) where w_i = freq_i / max_freq_for_aa_i.
 * Met, Trp and stop codons are excluded (Sharp & Li).
 *
 * Returns 0 if there are no informative synonymous codons.
 */
function computeCAI(
  codons: string[],
  aaLists: AaCodonList,
  table: Record<string, number>,
): number {
  const meta = TABLE_META_CACHE.get(table);
  if (meta && meta.aaLists === aaLists) {
    const { codonCaiValid, codonCaiLogW } = meta;
    let logSum = 0;
    let n = 0;
    let fallback = false;
    for (let i = 0; i < codons.length; i++) {
      const code6 = encodeCodon6(codons[i]);
      if (code6 < 0) {
        fallback = true;
        break;
      }
      const state = codonCaiValid[code6];
      if (state === 0) continue;
      if (state === 2) return 0;
      logSum += codonCaiLogW[code6];
      n++;
    }
    if (!fallback) {
      return n === 0 ? 0 : Math.exp(logSum / n);
    }
  }

  let logSum = 0;
  let n = 0;

  for (const codon of codons) {
    const aa = STANDARD_CODE[codon];
    if (aa === undefined || aa === "*" || aa === "M" || aa === "W") continue;

    const freq = codonFreq(codon, table);
    const candidates = aaLists.get(aa);
    if (!candidates || candidates.length === 0) continue;

    const maxFreq = candidates[0].freq; // already sorted descending
    if (maxFreq <= 0) continue;

    const w = freq / maxFreq;
    // The geometric mean is exactly zero if any included relative adaptiveness
    // is zero. Replacing zero with an epsilon reports a small non-zero CAI and
    // disagrees with the exported per-codon weights.
    if (w <= 0) return 0;
    logSum += Math.log(w);
    n++;
  }

  if (n === 0) return 0;
  return Math.exp(logSum / n);
}

// ────────────────────────────────────────────────────────────────────────────
// Main public function
// ────────────────────────────────────────────────────────────────────────────

/**
 * Optimize a coding DNA sequence for expression in the target organism.
 *
 * Throws an Error if:
 *   - The sequence is empty
 *   - The sequence length is not divisible by 3
 *   - The sequence contains a non-ACGT base (ambiguous codons cannot be
 *     optimized to a unique amino acid)
 */
export function optimizeCodons(
  dnaSequence: string,
  options: CodonOptimizeOptions,
): CodonOptimizeResult {
  if (typeof dnaSequence !== "string") {
    throw new TypeError("Codon optimization sequence must be a string.");
  }
  if (!options || typeof options !== "object" || typeof options.organism !== "string" || !options.organism.trim()) {
    throw new TypeError("Codon optimization requires a non-empty organism/table id.");
  }
  if (options.avoidRare !== undefined && typeof options.avoidRare !== "boolean") {
    throw new TypeError("avoidRare must be boolean when provided.");
  }
  const seq = dnaSequence.toUpperCase().replace(/\s/g, "");

  if (seq.length === 0) {
    throw new Error("Sequence is empty.");
  }
  if (seq.length % 3 !== 0) {
    throw new Error(
      `Sequence length (${seq.length} bp) is not divisible by 3. ` +
      "Please provide a complete coding sequence.",
    );
  }
  // Frequencies are defined for concrete DNA codons only, even when
  // every expansion of an ambiguous triplet has the same translation.
  const ambiguousIdx = seq.search(/[^ACGT]/);
  if (ambiguousIdx !== -1) {
    throw new Error(
      `Sequence contains a non-ACGT base ('${seq[ambiguousIdx]}') at position ${ambiguousIdx + 1}. ` +
      "Codon optimization requires an unambiguous DNA coding sequence (A/C/G/T only).",
    );
  }

  const organism = options.organism;
  const avoidRare = options.avoidRare ?? true;

  const context = getCodonUsageContext(organism);
  const { table, aaLists } = context;

  // Split into codons.
  const originalCodons: string[] = [];
  for (let i = 0; i < seq.length; i += 3) {
    originalCodons.push(seq.slice(i, i + 3));
  }

  const preservedStartCodon = completeCdsStartCodon(originalCodons, context.geneticCodeId);
  const translate = (codon: string, idx: number) => optimizationAminoAcid(codon, idx, preservedStartCodon, context.geneticCodeId);
  const protein = originalCodons.map(translate).join("");

  // Build optimized codons.
  const codonDetails: CodonDetail[] = [];
  const optimizedCodons: string[] = [];
  let codonsChanged = 0;

  for (let idx = 0; idx < originalCodons.length; idx++) {
    const originalCodon = originalCodons[idx];
    const aa = translate(originalCodon, idx);

    let optimizedCodon: string;
    let optimizedFrequency: number;

    if ((idx === 0 && preservedStartCodon) || aa === "*" || aa === "X") {
      // Preserve recognized complete-CDS initiators, stops and unknown codons.
      optimizedCodon = originalCodon;
      optimizedFrequency = codonFreq(originalCodon, table);
    } else {
      const best = bestCodon(aa, aaLists, avoidRare);
      optimizedCodon = best.codon;
      optimizedFrequency = best.freq;
    }

    const originalFrequency = codonFreq(originalCodon, table);
    const changed = optimizedCodon !== originalCodon;
    if (changed) codonsChanged++;

    codonDetails.push({
      position: idx,
      aminoAcid: aa,
      originalCodon,
      optimizedCodon,
      changed,
      originalFrequency,
      optimizedFrequency,
    });
    optimizedCodons.push(optimizedCodon);
  }

  const optimizedSequence = optimizedCodons.join("");

  // Verify translation is preserved.
  const optimizedProtein = optimizedCodons.map(translate).join("");

  if (optimizedProtein !== protein) {
    throw new Error(
      "Internal error: optimized sequence translates to a different protein. " +
      "Please report this bug.",
    );
  }

  // Compute CAI.
  const originalCAI = computeCAI(originalCodons, aaLists, table);
  const optimizedCAI = computeCAI(optimizedCodons, aaLists, table);

  return {
    optimizedSequence,
    originalSequence: seq,
    protein,
    originalCAI,
    optimizedCAI,
    codonsChanged,
    totalCodons: originalCodons.length,
    codonDetails,
  };
}

const CODON_OPTIMIZER_REGISTRY = new Map<string, RegisteredCodonOptimizer>();
let builtInOptimizersRegistered = false;

const COMMON_RESTRICTION_MOTIFS = [
  "GAATTC", // EcoRI
  "GGATCC", // BamHI
  "AAGCTT", // HindIII
  "CTCGAG", // XhoI
  "CATATG", // NdeI
  "GCGGCCGC", // NotI
  "ACTAGT", // SpeI
  "TCTAGA", // XbaI
  "CTGCAG", // PstI
  "GGTACC", // KpnI
  "GAGCTC", // SacI
];

export function registerCodonOptimizer(definition: CodonOptimizerRegistration): void {
  ensureBuiltInCodonOptimizers();
  const id = normalizeOptimizerId(definition.id);
  if (!/^[a-z0-9][a-z0-9._-]{1,62}$/.test(id)) {
    throw new Error(`Invalid codon optimizer id: ${definition.id}`);
  }
  const existing = CODON_OPTIMIZER_REGISTRY.get(id);
  if (existing?.builtIn) {
    throw new Error(`Cannot replace built-in codon optimizer: ${id}`);
  }
  if (typeof definition.generateCandidates !== "function") {
    throw new Error(`Codon optimizer "${id}" must provide generateCandidates().`);
  }
  CODON_OPTIMIZER_REGISTRY.set(id, {
    ...definition,
    id,
    candidateCount: normalizeCandidateCount(definition.candidateCount, 1),
    builtIn: false,
  });
}

export function listCodonOptimizers(): CodonOptimizationPreset[] {
  ensureBuiltInCodonOptimizers();
  return [...CODON_OPTIMIZER_REGISTRY.values()].map((optimizer) => ({
    id: optimizer.id,
    label: optimizer.label,
    candidateCount: optimizer.candidateCount,
    description: optimizer.description,
    source: optimizer.source,
    builtIn: optimizer.builtIn,
  }));
}

export function listCodonOptimizationPresets(): CodonOptimizationPreset[] {
  return listCodonOptimizers();
}

export function getCodonOptimizer(id: string): CodonOptimizationPreset {
  ensureBuiltInCodonOptimizers();
  const optimizer = resolveCodonOptimizer(id);
  return {
    id: optimizer.id,
    label: optimizer.label,
    candidateCount: optimizer.candidateCount,
    description: optimizer.description,
    source: optimizer.source,
    builtIn: optimizer.builtIn,
  };
}

export function optimizeCodonCandidates(
  dnaSequence: string,
  options: CodonOptimizationCandidateOptions,
): CodonOptimizationBatchResult {
  ensureBuiltInCodonOptimizers();
  if (options.optimizer && options.preset && options.optimizer !== options.preset) {
    throw new Error(`Conflicting codon optimizer ids: optimizer="${options.optimizer}" and preset="${options.preset}".`);
  }
  const optimizer = resolveCodonOptimizer(options.optimizer ?? options.preset ?? "classic-best");
  const externalCandidateCount = Array.isArray(options.candidates) ? options.candidates.length : 0;
  const fallbackCandidateCount = Math.max(optimizer.candidateCount, externalCandidateCount + 1);
  const requestedCount = normalizeCandidateCount(options.candidateCount, fallbackCandidateCount);
  const base = optimizeCodons(dnaSequence, options);
  const originalCodons = splitCodons(base.originalSequence);
  const organism = options.organism;
  const usageContext = getCodonUsageContext(organism);
  const { table, aaLists } = usageContext;
  const preservedStartCodon = completeCdsStartCodon(originalCodons, usageContext.geneticCodeId);
  const avoidRare = options.avoidRare ?? true;
  const seedText = `${options.seed ?? ""}|${optimizer.id}|${usageContext.tableId}|${base.originalSequence}`;
  const seen = new Set<string>();
  const candidates: CodonOptimizationCandidate[] = [];
  const rejectedCandidateWarnings: string[] = [];
  const avoided = compileAvoidedSites(options.avoidEnzymes ?? []);

  function addCandidate(sequence: string, sourceId: string, rejectIsFatal = false, repair = false): void {
    let normalized: string;
    try {
      normalized = assertSynonymousCandidate(sequence, originalCodons, base.protein, sourceId, preservedStartCodon, usageContext.geneticCodeId);
      if (repair && avoided) {
        const fixed = removeAvoidedSites(splitCodons(normalized), avoided, aaLists, avoidRare, preservedStartCodon).join("");
        if (fixed !== normalized) {
          normalized = assertSynonymousCandidate(fixed, originalCodons, base.protein, sourceId, preservedStartCodon, usageContext.geneticCodeId);
        }
      }
    } catch (err) {
      if (rejectIsFatal) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      if (rejectedCandidateWarnings.length < 50) rejectedCandidateWarnings.push(msg);
      return;
    }
    if (seen.has(normalized)) return;
    seen.add(normalized);
    const codons = splitCodons(normalized);
    const metrics = codonOptimizationMetrics(codons, table, avoided);
    const cai = computeCAI(codons, aaLists, table);
    const codonsChanged = countChangedCodons(originalCodons, codons);
    candidates.push({
      id: `candidate-${candidates.length + 1}`,
      rank: 0,
      sequence: normalized,
      cai,
      score: scoreCodonCandidate(cai, metrics, optimizer.id),
      codonsChanged,
      metrics,
    });
  }

  addCandidate(base.optimizedSequence, optimizer.id, true, true);
  for (let idx = 0; idx < externalCandidateCount; idx++) {
    addCandidate(options.candidates![idx], `external candidate ${idx + 1}`);
  }

  const generationContext: CodonOptimizerGenerateContext = {
    originalCodons,
    preservedStartCodon,
    organism,
    codonUsageTableId: usageContext.tableId,
    table,
    aaLists,
    avoidRare,
    requestedCount,
    seedText,
    baseOptimizedSequence: base.optimizedSequence,
    optimizerId: optimizer.id,
  };
  let generatedCount = 0;
  for (const sequence of optimizer.generateCandidates(generationContext)) {
    addCandidate(sequence, optimizer.id, false, true);
    generatedCount += 1;
    if (generatedCount >= requestedCount) break;
  }

  candidates.sort((a, b) =>
    (a.metrics.avoidedSiteCount ?? 0) - (b.metrics.avoidedSiteCount ?? 0) ||
    b.score - a.score ||
    b.cai - a.cai ||
    a.metrics.restrictionSiteCount - b.metrics.restrictionSiteCount ||
    a.sequence.localeCompare(b.sequence),
  );
  const rankedCandidates = candidates.slice(0, requestedCount);
  rankedCandidates.forEach((candidate, idx) => {
    candidate.rank = idx + 1;
    candidate.id = `candidate-${idx + 1}`;
  });

  const selected = rankedCandidates[0];
  const selectedResult = resultFromOptimizedCodons(originalCodons, splitCodons(selected.sequence), organism);
  return {
    ...selectedResult,
    metrics: selected.metrics,
    score: selected.score,
    candidates: rankedCandidates,
    selectedCandidateId: selected.id,
    presetId: optimizer.id,
    optimizerId: optimizer.id,
    ...(rejectedCandidateWarnings.length > 0 ? { rejectedCandidateWarnings } : {}),
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────

function ensureBuiltInCodonOptimizers(): void {
  if (builtInOptimizersRegistered) return;
  builtInOptimizersRegistered = true;
  registerBuiltInCodonOptimizer({
    id: "classic-best",
    label: "Classic best codon",
    candidateCount: 1,
    description: "Deterministically selects the most frequent synonymous codon for each amino acid.",
    source: "Built-in CAI baseline",
    generateCandidates: () => [],
  });
  registerBuiltInCodonOptimizer({
    id: "synthesis-balanced",
    label: "Synthesis-balanced",
    candidateCount: 128,
    description: "Seeded synonymous sampling ranked by CAI, local GC windows, repeats, and common restriction motifs.",
    source: "Lightweight DNA Chisel/VaxPress-style rule set",
    generateCandidates: (ctx) => generateSampledCandidates(ctx, "synthesis-balanced"),
  });
  registerBuiltInCodonOptimizer({
    id: "harmonized-usage",
    label: "Harmonized usage",
    candidateCount: 96,
    description: "Samples synonymous codons to stay closer to the target host's codon distribution instead of always maximizing CAI.",
    source: "Lightweight usage-matching strategy",
    generateCandidates: generateHarmonizedUsageCandidates,
  });
  registerBuiltInCodonOptimizer({
    id: "balanced-sampling",
    label: "Balanced sampling",
    candidateCount: 64,
    description: "Seeded synonymous sampling that trades codon frequency against GC balance, local repeats and repeated codons.",
    source: "Built-in sampling heuristic",
    generateCandidates: (ctx) => generateSampledCandidates(ctx, "balanced-sampling"),
  });
  registerBuiltInCodonOptimizer({
    id: "balanced-gc",
    label: "Balanced GC",
    candidateCount: 96,
    description: "Seeded synonymous sampling that favors codons with codon-level GC near 50%.",
    source: "Built-in GC heuristic",
    generateCandidates: (ctx) => generateSampledCandidates(ctx, "balanced-gc"),
  });
  registerBuiltInCodonOptimizer({
    id: "low-repeat",
    label: "Low repeat risk",
    candidateCount: 128,
    description: "Seeded synonymous sampling that penalizes simple local repeat patterns.",
    source: "Built-in repeat heuristic",
    generateCandidates: (ctx) => generateSampledCandidates(ctx, "low-repeat"),
  });
}

function registerBuiltInCodonOptimizer(definition: CodonOptimizerRegistration): void {
  const id = normalizeOptimizerId(definition.id);
  CODON_OPTIMIZER_REGISTRY.set(id, {
    ...definition,
    id,
    candidateCount: normalizeCandidateCount(definition.candidateCount, 1),
    builtIn: true,
  });
}

function normalizeOptimizerId(id: string): string {
  return String(id ?? "").trim().toLowerCase();
}

function normalizeCandidateCount(value: unknown, fallback: number): number {
  const raw = Number.isFinite(Number(value)) ? Number(value) : fallback;
  const count = Number.isFinite(raw) ? raw : 1;
  return Math.max(1, Math.min(512, Math.floor(count)));
}

function resolveCodonOptimizer(id: string): RegisteredCodonOptimizer {
  ensureBuiltInCodonOptimizers();
  const normalized = normalizeOptimizerId(id);
  const optimizer = CODON_OPTIMIZER_REGISTRY.get(normalized);
  if (!optimizer) {
    throw new Error(`Unsupported codon optimizer id: ${id}`);
  }
  return optimizer;
}

function generateSampledCandidates(
  ctx: CodonOptimizerGenerateContext,
  mode: CodonOptimizationPresetId,
): string[] {
  const aaLists = ctx.aaLists as AaCodonList;
  const familyMap = getAaFamilyMap(aaLists);
  const origCodons = ctx.originalCodons;
  const codonCount = origCodons.length;
  const aaPerPos: (PreparedAaFamily | null)[] = new Array(codonCount);
  const isFixed: Uint8Array = new Uint8Array(codonCount);
  for (let idx = 0; idx < codonCount; idx++) {
    const aa = STANDARD_CODE[origCodons[idx]] ?? "X";
    if (aa === "*" || aa === "X") {
      isFixed[idx] = 1;
      aaPerPos[idx] = null;
    } else {
      aaPerPos[idx] = familyMap.get(aa) ?? null;
    }
  }

  const out: string[] = [];
  let attempt = 0;
  const maxAttempts = Math.max(ctx.requestedCount * 16, 32);
  const prefix2Buf = new Int32Array(codonCount);
  const scoresBuf = new Float64Array(8);
  const orderBuf = new Int32Array(8);
  const weightsBuf = new Float64Array(8);

  while (out.length < ctx.requestedCount && attempt < maxAttempts) {
    const rng = seededRandom(`${ctx.seedText}|${mode}|${attempt}`);
    const codons: string[] = new Array(codonCount);
    for (let idx = 0; idx < codonCount; idx++) {
      if (isFixed[idx]) {
        const c = origCodons[idx];
        codons[idx] = c;
        prefix2Buf[idx] = codonPrefix2Code(c);
        continue;
      }
      // Sample before retaining the initiator so ATG inputs consume the same
      // random numbers and keep their existing seeded candidate sequences.
      const sampled = chooseCandidateCodonFast(
        aaPerPos[idx],
        ctx.avoidRare,
        mode,
        rng,
        idx,
        codons,
        prefix2Buf,
        scoresBuf,
        orderBuf,
        weightsBuf,
      );
      const chosen = idx === 0 && ctx.preservedStartCodon ? ctx.preservedStartCodon : sampled;
      codons[idx] = chosen;
      prefix2Buf[idx] = codonPrefix2Code(chosen);
    }
    out.push(codons.join(""));
    attempt++;
  }
  return out;
}

function generateHarmonizedUsageCandidates(ctx: CodonOptimizerGenerateContext): string[] {
  const aaLists = ctx.aaLists as AaCodonList;
  const familyMap = getAaFamilyMap(aaLists);
  const origCodons = ctx.originalCodons;
  const codonCount = origCodons.length;
  const aaPerPos: (PreparedAaFamily | null)[] = new Array(codonCount);
  const isFixed: Uint8Array = new Uint8Array(codonCount);
  for (let idx = 0; idx < codonCount; idx++) {
    const aa = STANDARD_CODE[origCodons[idx]] ?? "X";
    if (aa === "*" || aa === "X") {
      isFixed[idx] = 1;
      aaPerPos[idx] = null;
    } else {
      aaPerPos[idx] = familyMap.get(aa) ?? null;
    }
  }
  const out: string[] = [];
  let attempt = 0;
  const maxAttempts = Math.max(ctx.requestedCount * 18, 36);
  while (out.length < ctx.requestedCount && attempt < maxAttempts) {
    const rng = seededRandom(`${ctx.seedText}|harmonized|${attempt}`);
    const codons: string[] = new Array(codonCount);
    for (let idx = 0; idx < codonCount; idx++) {
      if (isFixed[idx]) {
        codons[idx] = origCodons[idx];
        continue;
      }
      const sampled = chooseWeightedSynonymousCodonFast(aaPerPos[idx], ctx.avoidRare, rng);
      codons[idx] = idx === 0 && ctx.preservedStartCodon ? ctx.preservedStartCodon : sampled;
    }
    out.push(codons.join(""));
    attempt++;
  }
  return out;
}

function chooseWeightedSynonymousCodonFast(
  family: PreparedAaFamily | null,
  avoidRare: boolean,
  rng: () => number,
): string {
  if (!family || family.all.length === 0) return "ATG";
  const candidates = avoidRare ? family.preferredAvoidRare : family.all;
  const total = avoidRare ? family.preferredFreqTotal : family.allFreqTotal;
  if (total <= 0) return candidates[0].codon;
  let threshold = rng() * total;
  for (let i = 0; i < candidates.length; i++) {
    threshold -= Math.max(0, candidates[i].freq);
    if (threshold <= 0) return candidates[i].codon;
  }
  return candidates[candidates.length - 1].codon;
}

function assertSynonymousCandidate(
  sequence: string,
  originalCodons: readonly string[],
  expectedProtein: string,
  optimizerId: string,
  preservedStartCodon: string | undefined,
  geneticCodeId: number,
): string {
  if (typeof sequence !== "string") {
    throw new Error(`Codon optimizer "${optimizerId}" produced a non-string candidate.`);
  }
  const raw = sequence;
  const expectedLength = originalCodons.length * 3;
  if (raw.length > expectedLength + 4096) {
    throw new Error(`Codon optimizer "${optimizerId}" produced a candidate that exceeds the input size budget.`);
  }
  // Fast path: already clean uppercase ACGT of exact expected length.
  let cleanAcgt = raw.length === expectedLength;
  if (cleanAcgt) {
    for (let i = 0; i < expectedLength; i++) {
      const c = raw.charCodeAt(i);
      if (c >= 128 || CODON_BASE_2BIT[c] < 0) {
        cleanAcgt = false;
        break;
      }
    }
  }
  const normalized = cleanAcgt ? raw : raw.toUpperCase().replace(/\s/g, "");
  if (normalized.length !== expectedLength) {
    throw new Error(`Codon optimizer "${optimizerId}" produced a candidate with the wrong length.`);
  }
  if (!cleanAcgt && !/^[ACGT]+$/.test(normalized)) {
    throw new Error(`Codon optimizer "${optimizerId}" produced a candidate with non-ACGT bases.`);
  }
  if (preservedStartCodon && normalized.slice(0, 3) !== preservedStartCodon) {
    throw new Error(`Codon optimizer "${optimizerId}" changed the preserved start codon.`);
  }
  const codonCount = originalCodons.length;
  if (expectedProtein.length !== codonCount) {
    throw new Error(`Codon optimizer "${optimizerId}" produced a non-synonymous candidate.`);
  }
  const startIdx = preservedStartCodon ? 1 : 0;
  if (preservedStartCodon && codonCount > 0) {
    if (translateCdsCodon(normalized.slice(0, 3), 1, geneticCodeId) !== expectedProtein[0]) {
      throw new Error(`Codon optimizer "${optimizerId}" produced a non-synonymous candidate.`);
    }
  }
  for (let idx = startIdx; idx < codonCount; idx++) {
    const code6 = encodeCodon6At(normalized, idx * 3);
    if (code6 < 0 || STANDARD_CODE_64[code6] !== expectedProtein.charCodeAt(idx)) {
      throw new Error(`Codon optimizer "${optimizerId}" produced a non-synonymous candidate.`);
    }
  }
  return normalized;
}

function splitCodons(seq: string): string[] {
  const codons: string[] = [];
  for (let i = 0; i < seq.length; i += 3) codons.push(seq.slice(i, i + 3));
  return codons;
}

function completeCdsStartCodon(codons: readonly string[], geneticCodeId: number): string | undefined {
  // Inputs without either CDS end retain ordinary-codon behavior. A usage
  // table supplies the selected code; host weights alone cannot imply a
  // different source organism's initiation rules.
  return isStartCodon(codons[0], geneticCodeId) && isStopCodon(codons[codons.length - 1], geneticCodeId)
    ? codons[0] : undefined;
}

function optimizationAminoAcid(codon: string, idx: number, preservedStartCodon: string | undefined, geneticCodeId: number): string {
  return idx === 0 && preservedStartCodon
    ? translateCdsCodon(codon, 1, geneticCodeId)
    : STANDARD_CODE[codon] ?? "X";
}

function resultFromOptimizedCodons(
  originalCodons: string[],
  optimizedCodons: string[],
  organism: Organism,
): CodonOptimizeResult {
  const { table, aaLists, geneticCodeId } = getCodonUsageContext(organism);
  const preservedStartCodon = completeCdsStartCodon(originalCodons, geneticCodeId);
  const translate = (codon: string, idx: number) => optimizationAminoAcid(codon, idx, preservedStartCodon, geneticCodeId);
  const protein = originalCodons.map(translate).join("");
  const optimizedProtein = optimizedCodons.map(translate).join("");
  if (optimizedProtein !== protein) {
    throw new Error("Internal error: optimized sequence translates to a different protein. Please report this bug.");
  }
  const codonDetails: CodonDetail[] = [];
  let codonsChanged = 0;
  for (let idx = 0; idx < originalCodons.length; idx++) {
    const originalCodon = originalCodons[idx];
    const optimizedCodon = optimizedCodons[idx];
    const changed = optimizedCodon !== originalCodon;
    if (changed) codonsChanged++;
    codonDetails.push({
      position: idx,
      aminoAcid: translate(originalCodon, idx),
      originalCodon,
      optimizedCodon,
      changed,
      originalFrequency: codonFreq(originalCodon, table),
      optimizedFrequency: codonFreq(optimizedCodon, table),
    });
  }
  return {
    optimizedSequence: optimizedCodons.join(""),
    originalSequence: originalCodons.join(""),
    protein,
    originalCAI: computeCAI(originalCodons, aaLists, table),
    optimizedCAI: computeCAI(optimizedCodons, aaLists, table),
    codonsChanged,
    totalCodons: originalCodons.length,
    codonDetails,
  };
}

function chooseCandidateCodonFast(
  family: PreparedAaFamily | null,
  avoidRare: boolean,
  preset: CodonOptimizationPresetId,
  rng: () => number,
  idx: number,
  previousCodons: readonly string[],
  previousPrefix2: Int32Array,
  scoresBuf: Float64Array,
  orderBuf: Int32Array,
  weightsBuf: Float64Array,
): string {
  if (!family || family.all.length === 0) return "ATG";
  const preferred = avoidRare ? family.preferredAvoidRare : family.all;
  const len = preferred.length;
  const recentStart = idx > 6 ? idx - 6 : 0;
  const isClassic = preset === "classic-best";
  const isBalancedSampling = preset === "balanced-sampling";
  const isSynth = preset === "synthesis-balanced";
  const isBalGc = preset === "balanced-gc";
  const isLowRep = preset === "low-repeat";
  const needRepeats = isBalancedSampling || isSynth || isLowRep;

  for (let i = 0; i < len; i++) {
    const candidate = preferred[i];
    let repeatedCodonPenalty = 0;
    let repeatPenalty = 0;
    if (needRepeats && recentStart < idx) {
      let sameCount = 0;
      let hasPrefix2 = false;
      const candCodon = candidate.codon;
      const candPrefix2 = candidate.prefix2Code;
      for (let r = recentStart; r < idx; r++) {
        if (previousCodons[r] === candCodon) sameCount++;
        if (!hasPrefix2 && previousPrefix2[r] === candPrefix2) hasPrefix2 = true;
      }
      repeatedCodonPenalty = sameCount * 0.08;
      if (hasPrefix2) repeatPenalty = 0.06;
    }
    const gcPenalty = candidate.gcPenalty;
    const noise = (rng() - 0.5) * (isClassic ? 0 : 0.18);
    let score = candidate.freq + noise;
    if (isBalancedSampling) score -= gcPenalty * 0.16 + repeatPenalty + repeatedCodonPenalty;
    else if (isSynth) score -= gcPenalty * 0.18 + repeatPenalty * 1.4 + repeatedCodonPenalty * 1.3;
    else if (isBalGc) score -= gcPenalty * 0.34;
    else if (isLowRep) score -= repeatPenalty * 2 + repeatedCodonPenalty * 2.6 + (idx % 3 === 0 ? gcPenalty * 0.08 : 0);
    scoresBuf[i] = score;
    orderBuf[i] = i;
  }

  // Insertion sort on <= 6 synonymous codons by score desc, frequency desc, then codon.
  for (let i = 1; i < len; i++) {
    const key = orderBuf[i];
    const keyScore = scoresBuf[key];
    const keyFreq = preferred[key].freq;
    const keyCodon = preferred[key].codon;
    let j = i - 1;
    while (j >= 0) {
      const cur = orderBuf[j];
      const curScore = scoresBuf[cur];
      const cmp = keyScore - curScore
        || keyFreq - preferred[cur].freq
        || preferred[cur].codon.localeCompare(keyCodon);
      if (cmp > 0) {
        orderBuf[j + 1] = cur;
        j--;
      } else {
        break;
      }
    }
    orderBuf[j + 1] = key;
  }

  if (isClassic) return preferred[orderBuf[0]].codon;

  const samplingPressure = isBalGc ? 1.8 : isLowRep ? 2.0 : 2.4;
  let total = 0;
  for (let i = 0; i < len; i++) {
    const shiftedScore = Math.max(0.001, scoresBuf[orderBuf[i]] + 0.35);
    const weight = Math.pow(shiftedScore, samplingPressure);
    weightsBuf[i] = weight;
    total += weight;
  }
  if (total <= 0) return preferred[orderBuf[0]].codon;
  let threshold = rng() * total;
  for (let i = 0; i < len; i++) {
    threshold -= weightsBuf[i];
    if (threshold <= 0) return preferred[orderBuf[i]].codon;
  }
  return preferred[orderBuf[len - 1]].codon;
}

// ────────────────────────────────────────────────────────────────────────────
// Avoided restriction sites
// ────────────────────────────────────────────────────────────────────────────

interface AvoidedSites {
  /** Overlap-counting matcher for every avoided site on either strand. */
  re: RegExp;
  /** Longest recognition site, in bases. */
  maxLength: number;
  /** Enzyme names for warnings. */
  label: string;
}

const IUPAC_PATTERN: Record<string, string> = {
  R: "[AG]", Y: "[CT]", S: "[GC]", W: "[AT]", K: "[GT]", M: "[AC]", B: "[CGT]", D: "[AGT]", H: "[ACT]", V: "[ACG]", N: "[ACGT]",
};

function compileAvoidedSites(names: readonly string[]): AvoidedSites | null {
  const patterns = new Set<string>();
  const labels: string[] = [];
  let maxLength = 0;
  for (const raw of names) {
    const enzyme = findEnzyme(String(raw).trim());
    if (!enzyme) throw new Error(`Unknown restriction enzyme to avoid: ${raw}.`);
    labels.push(enzyme.name);
    maxLength = Math.max(maxLength, enzyme.recognition.length);
    for (const site of [enzyme.recognition, reverseComplement(enzyme.recognition)]) {
      patterns.add([...site].map((base) => IUPAC_PATTERN[base] ?? base).join(""));
    }
  }
  if (patterns.size === 0) return null;
  return { re: new RegExp(`(?=(?:${[...patterns].join("|")}))`, "g"), maxLength, label: labels.join("/") };
}

function countAvoidedSites(seq: string, avoided: AvoidedSites): number {
  const re = avoided.re;
  re.lastIndex = 0;
  let count = 0;
  while (re.exec(seq) !== null) {
    count++;
    re.lastIndex++;
  }
  return count;
}

function collectAvoidedStarts(seq: string, avoided: AvoidedSites, offset = 0, maxStart = Infinity): number[] {
  const re = avoided.re;
  re.lastIndex = 0;
  const starts: number[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(seq)) !== null) {
    const pos = offset + match.index;
    if (pos <= maxStart) starts.push(pos);
    re.lastIndex = match.index + 1;
  }
  return starts;
}

function sliceCodons(codons: readonly string[], startBase: number, endBase: number): string {
  if (endBase <= startBase) return "";
  const firstCodon = Math.floor(startBase / 3);
  const lastCodon = Math.floor((endBase - 1) / 3);
  let out = "";
  for (let i = firstCodon; i <= lastCodon; i++) out += codons[i];
  const leading = startBase - firstCodon * 3;
  return out.slice(leading, leading + (endBase - startBase));
}

/**
 * Swap synonymous codons that overlap an avoided site until none remain or no
 * single swap helps. The initiator and stop codons stay put; each swap must
 * lower the local site count, and the most frequent such codon wins.
 */
function removeAvoidedSites(
  codons: string[],
  avoided: AvoidedSites,
  aaLists: AaCodonList,
  avoidRare: boolean,
  preservedStartCodon: string | undefined,
): string[] {
  const out = codons.slice();
  const seqLen = out.length * 3;
  const reach = avoided.maxLength - 1;
  let starts = collectAvoidedStarts(out.join(""), avoided);
  if (starts.length === 0) return out;
  const familyMap = getAaFamilyMap(aaLists);

  let scanFromIdx = 0;
  for (let guard = 0; guard < out.length * 2 + 8; guard++) {
    let swapped = false;
    for (let sIdx = scanFromIdx; sIdx < starts.length; sIdx++) {
      const start = starts[sIdx];
      let best: { idx: number; codon: string; drop: number; freq: number } | null = null;
      const first = Math.floor(start / 3);
      const last = Math.min(out.length - 1, Math.floor((start + reach) / 3));
      for (let idx = first; idx <= last; idx++) {
        const curCodon = out[idx];
        const aa = STANDARD_CODE[curCodon] ?? "X";
        if (aa === "*" || aa === "X" || (idx === 0 && preservedStartCodon)) continue;
        const windowStart = Math.max(0, idx * 3 - reach);
        const windowEnd = Math.min(seqLen, idx * 3 + 3 + reach);
        const leftFlank = sliceCodons(out, windowStart, idx * 3);
        const rightFlank = sliceCodons(out, idx * 3 + 3, windowEnd);
        const before = countAvoidedSites(leftFlank + curCodon + rightFlank, avoided);
        const family = familyMap.get(aa);
        const options = family ? family.all : [];
        let preferred = options;
        if (avoidRare && family) {
          const nonRare = family.preferredAvoidRare;
          // Filter to codons with freq >= 0.10 only when some alternative codon != curCodon meets that threshold.
          let hasAltNonRare = false;
          for (let k = 0; k < nonRare.length; k++) {
            if (nonRare[k].freq >= 0.10 && nonRare[k].codon !== curCodon) {
              hasAltNonRare = true;
              break;
            }
          }
          if (hasAltNonRare) preferred = nonRare;
        }
        for (let k = 0; k < preferred.length; k++) {
          const { codon, freq } = preferred[k];
          if (codon === curCodon) continue;
          const drop = before - countAvoidedSites(leftFlank + codon + rightFlank, avoided);
          if (drop > 0 && (!best || drop > best.drop || (drop === best.drop && freq > best.freq))) {
            best = { idx, codon, drop, freq };
          }
        }
      }
      if (best) {
        out[best.idx] = best.codon;
        // Re-scan only the local window where a match start could be created or removed.
        const affectedMin = Math.max(0, best.idx * 3 - reach);
        const affectedMax = best.idx * 3 + 2;
        const subEnd = Math.min(seqLen, best.idx * 3 + 3 + reach);
        const localStarts = collectAvoidedStarts(
          sliceCodons(out, affectedMin, subEnd),
          avoided,
          affectedMin,
          affectedMax,
        );
        // Splice updated local starts into the sorted starts list.
        let lo = 0;
        while (lo < starts.length && starts[lo] < affectedMin) lo++;
        let hi = lo;
        while (hi < starts.length && starts[hi] <= affectedMax) hi++;
        starts.splice(lo, hi - lo, ...localStarts);
        // Earlier starts whose candidate windows cannot reach best.idx stay unfixable.
        const dirtyThreshold = best.idx * 3 - 2 * reach - 3;
        let nextScan = 0;
        while (nextScan < starts.length && starts[nextScan] <= dirtyThreshold) nextScan++;
        scanFromIdx = nextScan;
        swapped = true;
        break;
      }
    }
    if (!swapped) break;
  }
  return out;
}

/**
 * Re-read a batch result as one of its ranked candidates, so a caller can show
 * or save an alternative with the same fields as the top pick.
 */
export function codonResultForCandidate(
  batch: CodonOptimizationBatchResult,
  candidateId: string,
  organism: Organism,
): CodonOptimizationBatchResult {
  const candidate = batch.candidates.find((entry) => entry.id === candidateId);
  if (!candidate) throw new Error(`Unknown codon candidate: ${candidateId}`);
  return {
    ...batch,
    ...resultFromOptimizedCodons(splitCodons(batch.originalSequence), splitCodons(candidate.sequence), organism),
    metrics: candidate.metrics,
    score: candidate.score,
    selectedCandidateId: candidate.id,
  };
}

/** Keep incomplete codons outside the optimizer, in coding-strand order. */
export function codonOptimizationInput(plasmid: Plasmid, feature: Feature) {
  const translation = translateFeatureForAction(plasmid, feature);
  if (!translation.ok) throw new Error(translation.message);
  const { sequence, appliedRules, protein } = translation;
  if (appliedRules.partial3 === null) throw new Error("The CDS boundaries are uncertain. Review the annotation before optimizing.");
  const offset = appliedRules.codonStart - 1;
  if (sequence.length - offset < 3) throw new Error("The feature contains no complete codon in its annotated frame.");
  const end = sequence.length - (sequence.length - offset) % 3;
  const coding = sequence.slice(offset, end);
  if (appliedRules.translTable !== 1) {
    // Initiation is checked on the candidate below, with the source's own rules.
    const skip = appliedRules.initiatorApplied ? 1 : 0;
    if (translate(coding).slice(skip) !== protein.slice(skip)) {
      throw new Error(`The standard optimizer reads this CDS differently from /transl_table=${appliedRules.translTable}.`);
    }
  }
  return { coding, prefix: sequence.slice(0, offset), suffix: sequence.slice(end), translation };
}

/** Validate each ranked candidate before exposing its DNA to copy or save. */
export function checkedOptimizedFeatureBases(input: ReturnType<typeof codonOptimizationInput>, optimized: string): string {
  const { translation, prefix, suffix, coding } = input;
  const { codonStart, translTable, partial5 } = translation.appliedRules;
  const bases = prefix + optimized + suffix;
  const protein = translation.mode === "cds"
    ? translateCds(bases, { codonStart: codonStart as 1 | 2 | 3, translTable, partialStart: partial5, includeTerminalStop: true })
    : translate(bases);
  if (optimized.length !== coding.length || !/^[ACGT]+$/.test(optimized) || protein !== translation.protein) {
    throw new Error(`Optimization would change the annotated protein (${translation.rules}).`);
  }
  return bases;
}

/**
 * Write an optimized CDS back over its feature, returning the full sequence.
 * Optimization keeps the length, so nothing else in the plasmid moves. A
 * minus-strand feature stores the reverse complement; a feature that wraps the
 * origin continues from the start.
 */
export function replaceCdsInSequence(
  sequence: string,
  topology: "linear" | "circular",
  feature: { start: number; end: number; strand: number },
  cds: string,
): string {
  const length = sequence.length;
  const wraps = feature.end < feature.start;
  if (wraps && topology !== "circular") throw new RangeError("Only a circular plasmid can have a feature that wraps the origin.");
  const span = wraps ? length - feature.start + 1 + feature.end : feature.end - feature.start + 1;
  if (cds.length !== span) throw new RangeError(`The CDS is ${cds.length} bases but the feature spans ${span}.`);
  const forward = feature.strand === -1 ? reverseComplement(cds) : cds;
  const bases = sequence.split("");
  for (let i = 0; i < span; i++) bases[(feature.start - 1 + i) % length] = forward[i];
  return bases.join("");
}

function countChangedCodons(left: string[], right: string[]): number {
  let changed = 0;
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i] !== right[i]) changed++;
  }
  return changed;
}

function codonOptimizationMetrics(
  codons: string[],
  table: Record<string, number>,
  avoided: AvoidedSites | null = null,
): CodonOptimizationMetrics {
  const seq = codons.join("");
  const warnings: string[] = [];
  const meta = getPreparedTableMeta(table);
  const { codonRare } = meta;
  let rareCodonCount = 0;
  for (let i = 0; i < codons.length; i++) {
    const code6 = encodeCodon6(codons[i]);
    if (code6 >= 0) {
      rareCodonCount += codonRare[code6];
    } else {
      const aa = STANDARD_CODE[codons[i]];
      if (aa !== "*" && aa !== "X" && codonFreq(codons[i], table) < 0.10) rareCodonCount++;
    }
  }
  let gcCount = 0;
  for (let i = 0; i < seq.length; i++) {
    const ch = seq.charCodeAt(i);
    if (ch === 71 || ch === 67) gcCount++;
  }
  const gcPercent = seq.length > 0 ? (gcCount / seq.length) * 100 : 0;
  const gcWindow = slidingGcWindowRange(seq);
  const codonUsageDistanceValue = codonUsageDistance(codons, table);
  const maxHomopolymer = longestHomopolymer(seq);
  const maxDinucleotideRepeat = longestDinucleotideRepeat(seq);
  const maxCodonRepeat = longestCodonRepeat(codons);
  let restrictionSiteCount = 0;
  for (let i = 0; i < COMMON_RESTRICTION_MOTIFS.length; i++) {
    restrictionSiteCount += countMotif(seq, COMMON_RESTRICTION_MOTIFS[i]);
  }
  if (gcPercent < 35 || gcPercent > 70) warnings.push(`GC ${gcPercent.toFixed(1)}% is outside the broad 35-70% synthesis range.`);
  if (gcWindow.min < 30 || gcWindow.max > 75) warnings.push(`Local GC window range ${gcWindow.min.toFixed(1)}-${gcWindow.max.toFixed(1)}% may be hard to synthesize.`);
  if (rareCodonCount > 0) warnings.push(`${rareCodonCount} rare ${rareCodonCount === 1 ? "codon remains" : "codons remain"}.`);
  if (maxHomopolymer >= 7) warnings.push(`Longest homopolymer is ${maxHomopolymer} bases.`);
  if (maxDinucleotideRepeat >= 6) warnings.push(`Longest dinucleotide repeat is ${maxDinucleotideRepeat} units.`);
  if (maxCodonRepeat >= 8) warnings.push(`Longest repeated codon run is ${maxCodonRepeat}.`);
  if (restrictionSiteCount > 0) warnings.push(`${restrictionSiteCount} common restriction motif${restrictionSiteCount === 1 ? "" : "s"} present.`);
  const avoidedSiteCount = avoided ? countAvoidedSites(seq, avoided) : undefined;
  if (avoided && avoidedSiteCount) warnings.push(`${avoidedSiteCount} ${avoided.label} ${avoidedSiteCount === 1 ? "site remains" : "sites remain"}.`);
  return {
    gcPercent,
    gcWindowMinPercent: gcWindow.min,
    gcWindowMaxPercent: gcWindow.max,
    codonUsageDistance: codonUsageDistanceValue,
    rareCodonCount,
    maxHomopolymer,
    maxDinucleotideRepeat,
    maxCodonRepeat,
    restrictionSiteCount,
    ...(avoidedSiteCount === undefined ? {} : { avoidedSiteCount }),
    warnings,
  };
}

function scoreCodonCandidate(
  cai: number,
  metrics: CodonOptimizationMetrics,
  preset: CodonOptimizationPresetId,
): number {
  const gcTarget = preset === "balanced-gc" || preset === "harmonized-usage" ? 50 : 52;
  const gcPenalty = Math.min(1, Math.abs(metrics.gcPercent - gcTarget) / 35);
  const gcWindowPenalty = Math.min(1, (
    Math.max(0, 30 - metrics.gcWindowMinPercent) +
    Math.max(0, metrics.gcWindowMaxPercent - 75)
  ) / 50);
  const usagePenalty = Math.min(1, metrics.codonUsageDistance / 0.85);
  const rarePenalty = Math.min(1, metrics.rareCodonCount / 12);
  const repeatPenalty = Math.min(1, Math.max(0, metrics.maxHomopolymer - 5) / 8)
    + Math.min(1, Math.max(0, metrics.maxDinucleotideRepeat - 4) / 8)
    + Math.min(1, Math.max(0, metrics.maxCodonRepeat - 5) / 12);
  const sitePenalty = Math.min(1, metrics.restrictionSiteCount / 5);
  const hardSynthesisPenalty = Math.min(0.24, (
    (metrics.gcPercent < 35 || metrics.gcPercent > 70 ? 0.12 : 0) +
    (metrics.gcWindowMinPercent < 30 || metrics.gcWindowMaxPercent > 75 ? 0.08 : 0) +
    (metrics.maxHomopolymer >= 7 || metrics.maxDinucleotideRepeat >= 6 || metrics.maxCodonRepeat >= 8 ? 0.04 : 0)
  ));
  const codonRunPenalty = Math.min(0.24, Math.max(0, metrics.maxCodonRepeat - 5) / 80);
  let raw: number;
  if (preset === "harmonized-usage") {
    raw = (cai * 0.34)
      + ((1 - usagePenalty) * 0.30)
      + ((1 - gcPenalty) * 0.14)
      + ((1 - gcWindowPenalty) * 0.08)
      + ((1 - rarePenalty) * 0.06)
      + ((1 - repeatPenalty / 2) * 0.05)
      + ((1 - sitePenalty) * 0.03);
  } else if (preset === "synthesis-balanced" || preset === "balanced-sampling") {
    raw = (cai * 0.36)
      + ((1 - gcPenalty) * 0.22)
      + ((1 - gcWindowPenalty) * 0.16)
      + ((1 - rarePenalty) * 0.08)
      + ((1 - repeatPenalty / 2) * 0.12)
      + ((1 - sitePenalty) * 0.06)
      - hardSynthesisPenalty
      - codonRunPenalty;
  } else if (preset === "balanced-gc") {
    raw = (cai * 0.30)
      + ((1 - gcPenalty) * 0.36)
      + ((1 - gcWindowPenalty) * 0.14)
      + ((1 - rarePenalty) * 0.07)
      + ((1 - repeatPenalty / 2) * 0.08)
      + ((1 - sitePenalty) * 0.05)
      - hardSynthesisPenalty
      - codonRunPenalty;
  } else if (preset === "low-repeat") {
    raw = (cai * 0.32)
      + ((1 - repeatPenalty / 2) * 0.30)
      + ((1 - gcPenalty) * 0.14)
      + ((1 - gcWindowPenalty) * 0.08)
      + ((1 - rarePenalty) * 0.08)
      + ((1 - sitePenalty) * 0.08)
      - hardSynthesisPenalty
      - codonRunPenalty;
  } else {
    raw = (cai * 0.62)
      + ((1 - gcPenalty) * 0.18)
      + ((1 - rarePenalty) * 0.08)
      + ((1 - repeatPenalty / 2) * 0.07)
      + ((1 - sitePenalty) * 0.05);
  }
  return Math.max(0, Math.min(1, raw));
}

function slidingGcWindowRange(seq: string, preferredWindow = 60): { min: number; max: number } {
  const len = seq.length;
  if (len === 0) return { min: 0, max: 0 };
  const windowSize = Math.min(len, Math.max(3, preferredWindow));
  let min = 100;
  let max = 0;
  // DNA-synthesis GC constraints are positional, not reading-frame specific.
  // Sampling only codon-aligned windows can miss a more extreme window at
  // offsets +1 or +2 and understate a synthesis warning/ranking penalty.
  let windowGc = 0;
  for (let idx = 0; idx < windowSize; idx++) {
    const ch = seq.charCodeAt(idx);
    if (ch === 71 || ch === 67) windowGc++;
  }
  const lastStart = len - windowSize;
  for (let start = 0; start <= lastStart; start++) {
    const pct = (windowGc / windowSize) * 100;
    if (pct < min) min = pct;
    if (pct > max) max = pct;
    const entering = start + windowSize;
    if (entering < len) {
      const outCh = seq.charCodeAt(start);
      if (outCh === 71 || outCh === 67) windowGc--;
      const inCh = seq.charCodeAt(entering);
      if (inCh === 71 || inCh === 67) windowGc++;
    }
  }
  if (min === 100 && max === 0) {
    let gc = 0;
    for (let i = 0; i < len; i++) {
      const ch = seq.charCodeAt(i);
      if (ch === 71 || ch === 67) gc++;
    }
    const pct = (gc / len) * 100;
    return { min: pct, max: pct };
  }
  return { min, max };
}

function codonUsageDistance(codons: readonly string[], table: Record<string, number>): number {
  const meta = getPreparedTableMeta(table);
  const { codonAaId, familyByAaId } = meta;
  const familyCount = familyByAaId.length;
  const codonCounts = new Int32Array(64);
  const aaTotals = new Int32Array(familyCount);
  const seenOrder = new Int32Array(familyCount);
  let seenCount = 0;
  let totalCodons = 0;
  let fallback = false;

  for (let i = 0; i < codons.length; i++) {
    const code6 = encodeCodon6(codons[i]);
    if (code6 < 0) {
      fallback = true;
      break;
    }
    const aaId = codonAaId[code6];
    if (aaId < 0) continue;
    codonCounts[code6]++;
    if (aaTotals[aaId] === 0) {
      seenOrder[seenCount++] = aaId;
    }
    aaTotals[aaId]++;
    totalCodons++;
  }

  if (!fallback) {
    if (totalCodons === 0) return 0;
    let weightedDistance = 0;
    for (let k = 0; k < seenCount; k++) {
      const aaId = seenOrder[k];
      const observedTotal = aaTotals[aaId];
      const family = familyByAaId[aaId];
      if (observedTotal === 0 || family.targetTotal <= 0) continue;
      let familyDistance = 0;
      const codes = family.familyCode6;
      const targetProbs = family.targetProbs;
      for (let j = 0; j < codes.length; j++) {
        const c6 = codes[j];
        const observed = (c6 >= 0 ? codonCounts[c6] : 0) / observedTotal;
        familyDistance += Math.abs(observed - targetProbs[j]);
      }
      weightedDistance += (familyDistance / 2) * observedTotal;
    }
    return weightedDistance / totalCodons;
  }

  const groups = new Map<string, Map<string, number>>();
  totalCodons = 0;
  for (const codon of codons) {
    const aa = STANDARD_CODE[codon];
    if (!aa || aa === "*" || aa === "X") continue;
    if (!groups.has(aa)) groups.set(aa, new Map());
    const counts = groups.get(aa)!;
    counts.set(codon, (counts.get(codon) ?? 0) + 1);
    totalCodons++;
  }
  if (totalCodons === 0) return 0;

  let weightedDistance = 0;
  for (const [aa, counts] of groups) {
    const observedTotal = [...counts.values()].reduce((sum, count) => sum + count, 0);
    const family = meta.byAa.get(aa);
    const familyCodons = family ? family.familyCodons : Object.keys(table).filter((codon) => STANDARD_CODE[codon] === aa);
    const targetTotal = family ? family.targetTotal : familyCodons.reduce((sum, codon) => sum + Math.max(0, table[codon] ?? 0), 0);
    if (observedTotal === 0 || targetTotal <= 0) continue;
    let familyDistance = 0;
    for (let j = 0; j < familyCodons.length; j++) {
      const codon = familyCodons[j];
      const observed = (counts.get(codon) ?? 0) / observedTotal;
      const target = family ? family.targetProbs[j] : Math.max(0, table[codon] ?? 0) / targetTotal;
      familyDistance += Math.abs(observed - target);
    }
    weightedDistance += (familyDistance / 2) * observedTotal;
  }
  return weightedDistance / totalCodons;
}

function longestHomopolymer(seq: string): number {
  let best = 0;
  let run = 0;
  let prev = -1;
  for (let i = 0; i < seq.length; i++) {
    const ch = seq.charCodeAt(i);
    run = ch === prev ? run + 1 : 1;
    prev = ch;
    if (run > best) best = run;
  }
  return best;
}

function longestDinucleotideRepeat(seq: string): number {
  const len = seq.length;
  if (len < 2) return 0;
  let best = 1;
  for (let parity = 0; parity < 2; parity++) {
    let prevPair = -1;
    let run = 0;
    for (let pos = parity; pos + 1 < len; pos += 2) {
      const pair = (seq.charCodeAt(pos) << 16) | seq.charCodeAt(pos + 1);
      if (pair === prevPair) {
        run++;
        if (run > best) best = run;
      } else {
        prevPair = pair;
        run = 1;
      }
    }
  }
  return best;
}

function longestCodonRepeat(codons: readonly string[]): number {
  let best = 0;
  let run = 0;
  let prev = "";
  for (const codon of codons) {
    run = codon === prev ? run + 1 : 1;
    prev = codon;
    best = Math.max(best, run);
  }
  return best;
}

function countMotif(seq: string, motif: string): number {
  let count = 0;
  let idx = seq.indexOf(motif);
  while (idx !== -1) {
    count++;
    idx = seq.indexOf(motif, idx + 1);
  }
  return count;
}

function seededRandom(seed: string): () => number {
  let state = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    state ^= seed.charCodeAt(i);
    state = Math.imul(state, 16777619);
  }
  return () => {
    state += 0x6D2B79F5;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Get the codon usage table for a given organism (exported for testing).
 */
export function getCodonTable(organism: Organism): Record<string, number> {
  return getCodonUsageContext(organism).table;
}

// ────────────────────────────────────────────────────────────────────────────
// Per-codon CAI
// ────────────────────────────────────────────────────────────────────────────

export interface PerCodonCaiEntry {
  /** The codon triplet (uppercase). */
  codon: string;
  /** One-letter amino acid code, or "*" for stop. */
  amino: string;
  /**
   * Codon Adaptation Index weight (0–1) for this individual codon.
   * Defined as freq(codon) / max_freq(amino acid). Stop codons return 0.
   */
  cai: number;
}

/**
 * Compute the per-codon CAI weight for each codon in a CDS.
 *
 * The CDS must have a length divisible by 3. Throws if the sequence is
 * empty or not divisible by 3.
 *
 * @param cds      The coding DNA sequence (5' to 3'). Case-insensitive.
 * @param organism The target organism for codon usage.
 * @returns Array of per-codon entries, one per codon in order.
 */
export function computePerCodonCai(
  cds: string,
  organism: Organism,
): PerCodonCaiEntry[] {
  if (typeof cds !== "string") {
    throw new TypeError("Per-codon CAI sequence must be a string.");
  }
  const seq = cds.toUpperCase().replace(/\s/g, "");

  if (seq.length === 0) {
    throw new Error("Sequence is empty.");
  }
  if (seq.length % 3 !== 0) {
    throw new Error(
      `Sequence length (${seq.length} bp) is not divisible by 3.`,
    );
  }

  const { table, aaLists } = getCodonUsageContext(organism);
  const result: PerCodonCaiEntry[] = [];

  for (let i = 0; i < seq.length; i += 3) {
    const codon = seq.slice(i, i + 3);
    const amino = STANDARD_CODE[codon] ?? "X";

    let cai = 0;
    if (amino !== "*" && amino !== "X") {
      const freq = table[codon] ?? 0;
      const candidates = aaLists.get(amino);
      const maxFreq = candidates && candidates.length > 0 ? candidates[0].freq : 0;
      cai = maxFreq > 0 ? freq / maxFreq : 0;
    }

    result.push({ codon, amino, cai });
  }

  return result;
}
