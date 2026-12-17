/**
 * bio.ts — Core sequence biology primitives.
 *
 * Pure functions with zero imports from obsidian or DOM. Mirrors the
 * shape of restrict.ts and feature-yaml.ts so it's bundleable for tests
 * and for agent tools that want to reuse the same logic outside the
 * plugin.
 *
 * Scope:
 *   - `reverseComplement` / `complement` — IUPAC-aware, upper-case
 *   - `translate` — explicit genetic-code context, frame select, stop symbol "*"
 *   - `gcContent` — percentage 0..100, optional range
 *   - `findOrfs` — ATG→stop scan in all 6 frames, min length filter,
 *     circular wrap support
 *   - `extractRange(plasmid, start, end, strand)` — slices a plasmid's
 *     sequence for a feature, handles origin wrap + strand
 *   - `featureSequence(plasmid, feature)` — convenience shim
 */

import type { Feature, Plasmid, Strand } from "./types";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { qualifierFromLine, readCdsFrameQualifiers } from "./genbank-qualifier-notes.ts";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { getGeneticCode, type GeneticCodeLookup } from "./genetic-code.ts";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { sha256HexFromString } from "../util/sha256.ts";

// ────────────────────────────────────────────────────────────────────────────
// Complement / reverse complement
// ────────────────────────────────────────────────────────────────────────────

const DNA_DECODER = new TextDecoder();
let useWasmOrfFinderResolver = (): boolean => false;

export function setUseWasmOrfFinderResolver(resolver: () => boolean): void {
  useWasmOrfFinderResolver = resolver;
}

// ── Lookup table for complement (Uint8Array, 128 ASCII entries) ──────────────
// Indexed by ASCII code of the input base (upper-case). Unknown → 'N' (78).
// Lower-case bases are mapped to their upper-case complements via the same LUT
// because we upper-case the char code before looking up.

const _N = 78; // 'N'
const _X = 88; // 'X'
const _M = 77; // 'M'
const _STAR = 42; // '*'

/** 128-entry ASCII LUT mapping strict DNA bases A/C/G/T (any case) to 0..3, others to -1. */
const DNA_2BIT_LUT = (() => {
  const lut = new Int8Array(128).fill(-1);
  lut[65] = 0; lut[97] = 0;   // A, a
  lut[67] = 1; lut[99] = 1;   // C, c
  lut[71] = 2; lut[103] = 2;  // G, g
  lut[84] = 3; lut[116] = 3;  // T, t
  return lut;
})();

/** 128-entry ASCII LUT mapping DNA/RNA bases A/C/G/T/U (any case) to 0..3, others to -1. */
const RNA_2BIT_LUT = (() => {
  const lut = new Int8Array(DNA_2BIT_LUT);
  lut[85] = 3; lut[117] = 3;  // U, u → T
  return lut;
})();

/** Each IUPAC symbol selects a subset of A, C, G, T in two-bit index order. */
const DNA_MASKS = (() => {
  const masks = new Uint8Array(128);
  const symbols = "-ACMGRSVTWYHKDBN";
  for (let i = 1; i < symbols.length; i++) {
    const code = symbols.charCodeAt(i);
    masks[code] = masks[code | 32] = i;
  }
  return masks;
})();

const ambiguityCache = new WeakMap<Uint8Array, Uint8Array>();

/** Resolve a complete triplet only if every expansion has the same meaning.
 * At a complete CDS start, apply the initiator rule to each expansion first. */
function resolveAmbiguousCodon(
  c0: number, c1: number, c2: number, amino: Uint8Array, starts?: Uint8Array, rna = false,
): number {
  const mask = (c: number) => rna && (c === 85 || c === 117) ? 8 : DNA_MASKS[c];
  const a = mask(c0), b = mask(c1), c = mask(c2);
  if (!a || !b || !c) return _X;
  const key = (a << 8) | (b << 4) | c;
  const table = starts ?? amino;
  let cache = ambiguityCache.get(table);
  if (!cache) ambiguityCache.set(table, cache = new Uint8Array(4096));
  if (cache[key]) return cache[key];
  let result = 0;
  for (let i = 0; i < 4; i++) if (a & (1 << i)) {
    for (let j = 0; j < 4; j++) if (b & (1 << j)) {
      for (let k = 0; k < 4; k++) if (c & (1 << k)) {
        const index = (i << 4) | (j << 2) | k;
        const residue = starts?.[index] ? _M : amino[index];
        if (result && result !== residue) return cache[key] = _X;
        result = residue;
      }
    }
  }
  return cache[key] = result;
}

const VALIDATED_DNA_CACHE_MAX = 64;
const validatedDnaSequences = new Set<string>();

function isValidDnaIupacSequenceCached(sequence: string): boolean {
  if (validatedDnaSequences.has(sequence)) {
    validatedDnaSequences.delete(sequence);
    validatedDnaSequences.add(sequence);
    return true;
  }
  const len = sequence.length;
  if (len === 0) return false;
  for (let i = 0; i < len; i++) {
    const code = sequence.charCodeAt(i);
    if (code >= 128 || DNA_MASKS[code] === 0) return false;
  }
  validatedDnaSequences.add(sequence);
  if (validatedDnaSequences.size > VALIDATED_DNA_CACHE_MAX) {
    const oldest = validatedDnaSequences.values().next().value;
    if (oldest !== undefined) validatedDnaSequences.delete(oldest);
  }
  return true;
}

const CODON_AA_LUTS: Record<number, Uint8Array> = {};
const START_CODON_LUTS: Record<number, Uint8Array> = {};
const ATG_ONLY_START_LUT = (() => {
  const lut = new Uint8Array(64);
  lut[(0 << 4) | (3 << 2) | 2] = 1; // ATG
  return lut;
})();

for (const tableId of [1, 2, 4, 11] as const) {
  const gc = getGeneticCode(tableId);
  const aaLut = new Uint8Array(64).fill(_X);
  const startLut = new Uint8Array(64);
  for (const [codon, aa] of Object.entries(gc.codonToAa)) {
    const idx = (DNA_2BIT_LUT[codon.charCodeAt(0)] << 4)
      | (DNA_2BIT_LUT[codon.charCodeAt(1)] << 2)
      | DNA_2BIT_LUT[codon.charCodeAt(2)];
    aaLut[idx] = aa.charCodeAt(0);
  }
  for (const codon of gc.startCodons) {
    const idx = (DNA_2BIT_LUT[codon.charCodeAt(0)] << 4)
      | (DNA_2BIT_LUT[codon.charCodeAt(1)] << 2)
      | DNA_2BIT_LUT[codon.charCodeAt(2)];
    startLut[idx] = 1;
  }
  CODON_AA_LUTS[tableId] = aaLut;
  START_CODON_LUTS[tableId] = startLut;
}

function resolveGeneticCodeNcbiId(code: GeneticCodeLookup): number {
  if (code === undefined || code === "standard" || code === 1 || code === "ncbi-1") return 1;
  if (code === 11 || code === "ncbi-11") return 11;
  if (code === 2 || code === "ncbi-2") return 2;
  if (code === 4 || code === "ncbi-4") return 4;
  return getGeneticCode(code).ncbiId;
}
/** Pre-built 128-entry ASCII lookup table: COMP_LUT[charCode] = complementCharCode. */
const COMP_LUT: Uint8Array = (() => {
  const lut = new Uint8Array(128).fill(_N);
  const pairs: Array<[string, string]> = [
    ["A", "T"], ["T", "A"], ["C", "G"], ["G", "C"],
    ["U", "A"], ["N", "N"],
    // IUPAC ambiguity codes
    ["R", "Y"], ["Y", "R"], ["S", "S"], ["W", "W"],
    ["K", "M"], ["M", "K"], ["B", "V"], ["V", "B"],
    ["D", "H"], ["H", "D"],
    // Gaps kept as-is
    ["-", "-"], [".", "."],
  ];
  for (const [from, to] of pairs) {
    const code = from.charCodeAt(0);
    const comp = to.charCodeAt(0);
    lut[code] = comp;                       // upper-case entry
    lut[code | 32] = comp;                  // lower-case entry (bit 5 set)
  }
  return lut;
})();

/** Per-base complement, preserving 5'→3' order. Unknown bases → N. */
export function complement(seq: string): string {
  const len = seq.length;
  const buf = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    const code = seq.charCodeAt(i);
    buf[i] = code < 128 ? COMP_LUT[code] : _N;
  }
  return DNA_DECODER.decode(buf);
}

/** Reverse complement: complement + reverse. Upper-case out. */
export function reverseComplement(seq: string): string {
  const len = seq.length;
  const buf = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    const code = seq.charCodeAt(len - 1 - i);
    buf[i] = code < 128 ? COMP_LUT[code] : _N;
  }
  return DNA_DECODER.decode(buf);
}

// ────────────────────────────────────────────────────────────────────────────
// Translation — standard genetic code
// ────────────────────────────────────────────────────────────────────────────

export type GeneticCodeId = "standard" | "ncbi-1" | "ncbi-2" | "ncbi-4" | "ncbi-11";

export interface GeneticCodeContext {
  id: GeneticCodeId;
  name: string;
  ncbiTable: number;
}

export const DEFAULT_GENETIC_CODE_ID: GeneticCodeId = "standard";

/**
 * Standard genetic code (NCBI transl_table=1). Amino acid one-letter codes.
 * Concrete stop codons map to "*". Translation resolves IUPAC triplets separately.
 */
export const STANDARD_CODE: Readonly<Record<string, string>> = {
  TTT: "F", TTC: "F", TTA: "L", TTG: "L",
  CTT: "L", CTC: "L", CTA: "L", CTG: "L",
  ATT: "I", ATC: "I", ATA: "I", ATG: "M",
  GTT: "V", GTC: "V", GTA: "V", GTG: "V",
  TCT: "S", TCC: "S", TCA: "S", TCG: "S",
  CCT: "P", CCC: "P", CCA: "P", CCG: "P",
  ACT: "T", ACC: "T", ACA: "T", ACG: "T",
  GCT: "A", GCC: "A", GCA: "A", GCG: "A",
  TAT: "Y", TAC: "Y", TAA: "*", TAG: "*",
  CAT: "H", CAC: "H", CAA: "Q", CAG: "Q",
  AAT: "N", AAC: "N", AAA: "K", AAG: "K",
  GAT: "D", GAC: "D", GAA: "E", GAG: "E",
  TGT: "C", TGC: "C", TGA: "*", TGG: "W",
  CGT: "R", CGC: "R", CGA: "R", CGG: "R",
  AGT: "S", AGC: "S", AGA: "R", AGG: "R",
  GGT: "G", GGC: "G", GGA: "G", GGG: "G",
};

export function geneticCodeContext(code: GeneticCodeLookup = DEFAULT_GENETIC_CODE_ID): GeneticCodeContext {
  const table = getGeneticCode(code);
  return {
    id: code === "standard" ? "standard" : `ncbi-${table.ncbiId}` as GeneticCodeId,
    name: code === "standard" ? "Standard genetic code" : table.name,
    ncbiTable: table.ncbiId,
  };
}

export function formatGeneticCodeContext(code: GeneticCodeLookup = DEFAULT_GENETIC_CODE_ID): string {
  const context = geneticCodeContext(code);
  return `${context.name} (NCBI table ${context.ncbiTable})`;
}

export function formatReadingFrameLabel(strand: 1 | -1, frame: 0 | 1 | 2): "+1" | "+2" | "+3" | "-1" | "-2" | "-3" {
  const prefix = strand === -1 ? "-" : "+";
  return `${prefix}${frame + 1}` as "+1" | "+2" | "+3" | "-1" | "-2" | "-3";
}

export interface TranslateOptions {
  /** Reading frame, 0-based (0, 1, or 2). Default 0. */
  frame?: 0 | 1 | 2;
  /** Genetic code to use. Defaults to the standard code (NCBI transl_table=1). */
  geneticCode?: GeneticCodeLookup;
  /** If true, stop at the first stop codon; otherwise emit "*" and continue. */
  stopAtStop?: boolean;
  /** If true, include the trailing stop character. Only relevant when stopAtStop is true. */
  includeStop?: boolean;
}

/**
 * Translate complete DNA triplets under the selected code. Unresolved
 * codons become "X". Stops become "*" unless stopAtStop.
 */
export function translate(seq: string, opts: TranslateOptions = {}): string {
  if (typeof seq !== "string") throw new TypeError("translate: sequence must be a string");
  if (!opts || typeof opts !== "object" || Array.isArray(opts)) {
    throw new TypeError("translate: options must be an object");
  }
  const frame = opts.frame ?? 0;
  if (frame !== 0 && frame !== 1 && frame !== 2) {
    throw new RangeError("translate: frame must be 0, 1, or 2");
  }
  const code = opts.geneticCode ?? DEFAULT_GENETIC_CODE_ID;
  const ncbiId = resolveGeneticCodeNcbiId(code);
  const aaLut = CODON_AA_LUTS[ncbiId];
  const stopAtStop = opts.stopAtStop ?? false;
  const includeStop = opts.includeStop ?? false;
  if (typeof stopAtStop !== "boolean" || typeof includeStop !== "boolean") {
    throw new TypeError("translate: stopAtStop and includeStop must be booleans");
  }

  const len = seq.length;
  const maxCodons = Math.floor((len - frame) / 3);
  if (maxCodons <= 0) return "";
  const out = new Uint8Array(maxCodons);
  let outLen = 0;
  for (let i = frame; i + 3 <= len; i += 3) {
    const c0 = seq.charCodeAt(i);
    const c1 = seq.charCodeAt(i + 1);
    const c2 = seq.charCodeAt(i + 2);
    const b0 = c0 < 128 ? DNA_2BIT_LUT[c0] : -1;
    const b1 = c1 < 128 ? DNA_2BIT_LUT[c1] : -1;
    const b2 = c2 < 128 ? DNA_2BIT_LUT[c2] : -1;
    const aa = (b0 | b1 | b2) >= 0 ? aaLut[(b0 << 4) | (b1 << 2) | b2]
      : resolveAmbiguousCodon(c0, c1, c2, aaLut);
    if (aa === _STAR) {
      if (stopAtStop) {
        if (includeStop) out[outLen++] = _STAR;
        return DNA_DECODER.decode(out.subarray(0, outLen));
      }
      out[outLen++] = _STAR;
    } else {
      out[outLen++] = aa;
    }
  }
  return DNA_DECODER.decode(out.subarray(0, outLen));
}

export interface CdsTranslationOptions {
  /** INSDC /codon_start, 1-based offset to the first complete codon. */
  codonStart?: 1 | 2 | 3;
  /** INSDC /transl_table; defaults to NCBI table 1. */
  translTable?: GeneticCodeLookup;
  /** Keep a terminal stop as "*". Default false, as in GenBank /translation. */
  includeTerminalStop?: boolean;
  /** A 5′-partial CDS must not have its first residue forced to initiator Met. */
  partialStart?: boolean;
}

/** Translate an annotated CDS sequence already extracted in its coding orientation.
 * Initiator Met applies only to a complete start (codon_start=1), using the
 * selected NCBI table's own initiator set. Internal stops remain visible.
 */
export function translateCds(sequence: string, options: CdsTranslationOptions = {}): string {
  if (typeof sequence !== "string") throw new TypeError("translateCds: sequence must be a string");
  const codonStart = options.codonStart ?? 1;
  if (codonStart !== 1 && codonStart !== 2 && codonStart !== 3) {
    throw new RangeError("translateCds: codonStart must be 1, 2, or 3");
  }
  const ncbiId = resolveGeneticCodeNcbiId(options.translTable);
  const aaLut = CODON_AA_LUTS[ncbiId];
  const startLut = START_CODON_LUTS[ncbiId];
  const cleaned = /\s/u.test(sequence) ? sequence.replace(/\s+/gu, "") : sequence;
  const startOffset = codonStart - 1;
  const len = cleaned.length;
  const maxCodons = Math.floor((len - startOffset) / 3);
  if (maxCodons <= 0) return "";
  const out = new Uint8Array(maxCodons);
  let outLen = 0;
  const checkInitiator = startOffset === 0 && !options.partialStart;
  for (let i = startOffset; i + 3 <= len; i += 3) {
    const c0 = cleaned.charCodeAt(i);
    const c1 = cleaned.charCodeAt(i + 1);
    const c2 = cleaned.charCodeAt(i + 2);
    const b0 = c0 < 128 ? RNA_2BIT_LUT[c0] : -1;
    const b1 = c1 < 128 ? RNA_2BIT_LUT[c1] : -1;
    const b2 = c2 < 128 ? RNA_2BIT_LUT[c2] : -1;
    if ((b0 | b1 | b2) >= 0) {
      const idx = (b0 << 4) | (b1 << 2) | b2;
      out[outLen++] = i === 0 && checkInitiator && startLut[idx] === 1 ? _M : aaLut[idx];
    } else {
      out[outLen++] = resolveAmbiguousCodon(c0, c1, c2, aaLut, i === 0 && checkInitiator ? startLut : undefined, true);
    }
  }
  if (!options.includeTerminalStop && outLen > 0 && out[outLen - 1] === _STAR) {
    outLen--;
  }
  return DNA_DECODER.decode(out.subarray(0, outLen));
}

const UNSUPPORTED_CDS_QUALIFIERS = new Set(["transl_except", "exception", "ribosomal_slippage", "codon", "pseudo", "pseudogene"]);

interface UnsupportedCdsQualifier {
  key: string;
  value: string;
  archived: boolean;
  malformed?: boolean;
}

/** An archived exception cannot supply an absolute codon location or a protein,
 * but its loss of placement still prevents a clean CDS interpretation. GenBank
 * folds its visible /note on reimport, joining archived tuples and prose. */
export function unsupportedGenBankCdsQualifier(notes: string | undefined): UnsupportedCdsQualifier | null {
  if (!notes) return null;
  for (const malformed of notes.matchAll(/^\[GenBank malformed qualifier: (.+)\]$/gm)) {
    try {
      const key: unknown = JSON.parse(malformed[1]);
      // Match the GenBank import/export marker grammar, including digit-leading
      // keys. An unrelated malformed marker must not hide a later valid one.
      if (typeof key === "string" && /^[A-Za-z0-9_'-]+$/.test(key)) {
        return { key: key.toLowerCase(), value: "unterminated quoted value", archived: false, malformed: true };
      }
    } catch { /* An invalid marker is inert user prose, never an import claim. */ }
  }
  let active: UnsupportedCdsQualifier | null = null;
  const markers = /^\[GenBank qualifier: (.+)\]$|\[GenBank original qualifier: (\[\s*"(?:[^"\\]|\\.)*"\s*,\s*"(?:[^"\\]|\\.)*"(?:\s*,\s*"flag")?\s*\])\]/gm;
  for (const match of notes.matchAll(markers)) {
    let tuple: unknown;
    try { tuple = JSON.parse(match[1] ?? match[2]); } catch { continue; }
    if (!Array.isArray(tuple) || typeof tuple[0] !== "string") continue;
    const key = tuple[0].trim().toLowerCase();
    if (!UNSUPPORTED_CDS_QUALIFIERS.has(key)) continue;
    const qualifier = { key, value: String(tuple[1] ?? ""), archived: match[2] !== undefined };
    if (qualifier.archived) return qualifier;
    active ??= qualifier;
  }
  return active;
}

/** Read the GenBank translation rules, refusing pseudogenes and coding
 * exceptions that ordinary codon-by-codon translation cannot represent. */
function annotatedCdsQualifiers(feature: Feature): Map<string, string> {
  const unsupported = unsupportedGenBankCdsQualifier(feature.notes);
  if (unsupported) {
    const { key, value, archived, malformed } = unsupported;
    if (malformed) {
      throw new RangeError(`This CDS contains a malformed imported /${key} qualifier. Its coding interpretation is unavailable until the source GenBank record is corrected.`);
    }
    if (archived) {
      throw new RangeError(`The imported /${key} qualifier is archived after a coding-context change. Its current interpretation is unknown; no annotated protein was returned.`);
    }
    if (key === "transl_except") {
      throw new RangeError("This CDS has an unsupported /transl_except qualifier (a translation exception such as selenocysteine). MolBio does not support translation exceptions, so it did not translate this feature.");
    }
    if (key === "exception" && /\brna\s+editing\b/i.test(value)) {
      throw new RangeError("This CDS has /exception=\"RNA editing\". MolBio does not support RNA editing, so translating the raw genomic DNA would not reproduce the curated protein; no CDS translation was returned.");
    }
    if (key === "pseudo" || key === "pseudogene") {
      throw new RangeError(`/${key} marks this CDS as a pseudogene. Its genomic bases cannot establish an annotated protein.`);
    }
    throw new RangeError(`This CDS has an unsupported /${key} qualifier. Ordinary codon-by-codon translation may differ from the annotated protein.`);
  }
  return readCdsFrameQualifiers(feature.notes);
}

const CODING_CONTEXT_PREFIX = "[GenBank coding context: ";
const CLIPPED_CDS_PREFIX = "[MolBio clipped CDS: ";

/** Derived boundary flags are distinct from an imported protein claim. They
 * follow intact remapping by oriented DNA, just as imported partial ends do. */
export function clippedCdsPartialEnds(plasmid: Plasmid, feature: Feature): {
  partial5: boolean; partial3: boolean; unknown: boolean;
} | null {
  const lines = (feature.notes ?? "").split(/\r?\n/).filter(line => line.startsWith(CLIPPED_CDS_PREFIX));
  if (!lines.length) return null;
  const unknown = { partial5: true, partial3: true, unknown: true };
  try {
    if (lines.length !== 1 || !lines[0].endsWith("]")) return unknown;
    const c = JSON.parse(lines[0].slice(CLIPPED_CDS_PREFIX.length, -1));
    if (c.version !== 1 || typeof c.partial5 !== "boolean" || typeof c.partial3 !== "boolean") return unknown;
    const sameCoordinates = c.start === feature.start && c.end === feature.end && c.strand === feature.strand;
    const bases = plasmid.sequence && featureSequence(plasmid, feature);
    if (!sameCoordinates && !(bases && c.sequenceHash === sha256HexFromString(bases.toUpperCase()))) return unknown;
    return { partial5: c.partial5, partial3: c.partial3, unknown: false };
  } catch { return unknown; }
}

/** Offset is measured along the source's genomic interval, before orientation.
 * Only complete source codons may become complete codons of a clipped CDS. */
export function clipCdsReadingFrame(
  feature: Feature, projected: Feature, offset: number, sourceLength: number,
  pieceLength: number, bases?: string, source?: Plasmid,
): Feature {
  if (!isAnnotatedCdsFeature(feature) || (offset === 0 && pieceLength === sourceLength)) return projected;
  const codingOffset = feature.strand === -1 ? sourceLength - offset - pieceLength : offset;
  const context = readStoredCodingContext(feature);
  const known = source && importedPartialEnds(source, feature);
  const previous = known ? { ...known, unknown: known.partial3 === null }
    : clippedCdsPartialEnds({ length: sourceLength } as Plasmid, feature)
    ?? (context ? { partial5: context.partial5, partial3: context.partial3,
      unknown: context.start !== feature.start || context.end !== feature.end || context.strand !== feature.strand }
      : { partial5: false, partial3: false, unknown: !!feature.notes?.includes(CODING_CONTEXT_PREFIX) });
  let notes = (projected.notes ?? "").split(/\r?\n/).filter(line => !line.startsWith(CLIPPED_CDS_PREFIX));
  // Invalid/exceptional metadata keeps the existing Translate refusal.
  try {
    const codonStart = Number(annotatedCdsQualifiers(feature).get("codon_start") ?? 1);
    if (![1, 2, 3].includes(codonStart)) throw new Error("Invalid CDS phase");
    notes = notes.filter(line => qualifierFromLine(line)?.[0].toLowerCase() !== "codon_start");
    notes.push(`[GenBank qualifier: ${JSON.stringify(["codon_start", String(((codonStart - 1 - codingOffset) % 3 + 3) % 3 + 1)])}]`);
  } catch { /* Preserve the invalid qualifiers for review. */ }
  const oriented = bases && (feature.strand === -1 ? reverseComplement(bases) : bases);
  notes.push(`${CLIPPED_CDS_PREFIX}${JSON.stringify({ version: 1,
    partial5: previous.unknown || previous.partial5 || codingOffset > 0,
    partial3: previous.unknown || previous.partial3 || codingOffset + pieceLength < sourceLength,
    start: projected.start, end: projected.end, strand: projected.strand,
    sequenceHash: oriented ? sha256HexFromString(oriented.toUpperCase()) : null })}]`);
  return { ...projected, notes: notes.filter(Boolean).join("\n") };
}

interface StoredCodingContext {
  partial5: boolean;
  partial3: boolean;
  start: number;
  end: number;
  strand: number;
  length: number;
  topology: string;
  sequenceHash: string | null;
}

/** The import binding that captureGenBankCodingContext (genbank-qualifiers.ts)
 * writes into Feature.notes, validated the way readGenBankCodingContext does. */
function readStoredCodingContext(feature: Feature): StoredCodingContext | null {
  const lines = (feature.notes ?? "").split(/\r?\n/).filter((line) => line.startsWith(CODING_CONTEXT_PREFIX));
  if (lines.length !== 1 || !lines[0].endsWith("]")) return null;
  try {
    const c = JSON.parse(lines[0].slice(CODING_CONTEXT_PREFIX.length, -1));
    if (!c || c.version !== 1 || typeof c.location !== "string" || !c.location
      || typeof c.partial5 !== "boolean" || typeof c.partial3 !== "boolean"
      || ![c.start, c.end, c.length].every((n) => Number.isSafeInteger(n) && n > 0)
      || ![-1, 0, 1].includes(c.strand) || !["linear", "circular"].includes(c.topology)
      || !(c.sequenceHash === null || /^[a-f0-9]{64}$/.test(c.sequenceHash))
      || typeof c.qualifiersHash !== "string" || !/^[a-f0-9]{64}$/.test(c.qualifiersHash)) return null;
    return c as StoredCodingContext;
  } catch { return null; }
}

/** Imported partial ends (5′ means a missing start).
 * Mirrors genBankPartialEnds in genbank-qualifiers.ts, which imports from this
 * module, so it cannot be imported here. The stored flags count only while the
 * binding still matches the feature: same coordinates, strand and topology, or
 * the same oriented bases. A binding that no longer matches, or a malformed
 * one, means the start is unknown, and an unknown start gets no initiator Met.
 */
function importedPartialEnds(plasmid: Plasmid, feature: Feature): { partial5: boolean; partial3: boolean | null } {
  const clipped = clippedCdsPartialEnds(plasmid, feature);
  if (clipped) return { partial5: clipped.partial5, partial3: clipped.unknown ? null : clipped.partial3 };
  const c = readStoredCodingContext(feature);
  if (!c) return feature.notes?.includes(CODING_CONTEXT_PREFIX)
    ? { partial5: true, partial3: null }
    : { partial5: false, partial3: false };
  if (!c.partial5 && !c.partial3) return { partial5: false, partial3: false };
  const sameCoordinates = c.start === feature.start && c.end === feature.end
    && c.strand === feature.strand && c.topology === plasmid.topology
    && (feature.start <= feature.end || c.length === plasmid.length);
  if (sameCoordinates) return { partial5: c.partial5, partial3: c.partial3 };
  let sameDna = false;
  if (c.sequenceHash !== null && plasmid.sequence && plasmid.sequence.length === plasmid.length) {
    try {
      const bases = featureSequence(plasmid, feature);
      sameDna = !!bases && sha256HexFromString(bases.toUpperCase()) === c.sequenceHash;
    } catch { sameDna = false; }
  }
  return sameDna ? { partial5: c.partial5, partial3: c.partial3 } : { partial5: true, partial3: null };
}

/** Feature adapter for the GenBank qualifier metadata stored in Feature.notes.
 * Explicit options override the corresponding imported qualifiers. Unless the
 * caller passes partialStart, a 5′-partial start recorded at GenBank import
 * (and still bound to this feature) suppresses the initiator Met. Returns null
 * when the template has no sequence; featureSequence handles strand/origin wrap.
 */
export function translateAnnotatedCds(
  plasmid: Plasmid,
  feature: Feature,
  options: CdsTranslationOptions = {},
): string | null {
  const sequence = featureSequence(plasmid, feature);
  if (sequence === null) return null;
  const qualifiers = annotatedCdsQualifiers(feature);
  const codonStart = options.codonStart ?? Number(qualifiers.get("codon_start") ?? 1) as 1 | 2 | 3;
  return translateCds(sequence, {
    ...options,
    codonStart,
    translTable: options.translTable ?? qualifiers.get("transl_table"),
    partialStart: options.partialStart ?? importedPartialEnds(plasmid, feature).partial5,
  });
}

/** True for a feature the Translate actions read as an annotated CDS. */
export function isAnnotatedCdsFeature(feature: Feature): boolean {
  return String(feature.type ?? "").trim().toLowerCase() === "cds";
}

/** Machine-readable rules shared by human actions and agent feature translation.
 * partial3 is null when an imported partial location is no longer bound. */
export interface FeatureTranslationRules {
  codonStart: number;
  translTable: number;
  initiatorRule: "table-start-codon-at-complete-start" | "plain-first-codon";
  initiatorApplied: boolean;
  partial5: boolean;
  partial3: boolean | null;
  includeTerminalStop: true;
}

export type FeatureTranslation =
  | {
    ok: true;
    /** "cds": CDS rules (codon_start, transl_table, initiator Met).
     * "plain": frame +1 of the feature's coding strand, standard code. */
    mode: "cds" | "plain";
    /** Protein; a terminal stop codon stays as a trailing "*". */
    protein: string;
    /** Feature bases in coding orientation. */
    sequence: string;
    /** Short description of the rules used, for a subtitle or notice. */
    rules: string;
    appliedRules: FeatureTranslationRules;
  }
  | {
    ok: false;
    /** "no-sequence": the plasmid has no bases. "bad-sequence": the bases
     * cannot be read for this feature. "invalid-cds": the CDS metadata is bad. */
    reason: "no-sequence" | "bad-sequence" | "invalid-cds";
    message: string;
  };

/** Rules label for a plain translation of a selection or a non-CDS feature. */
export function plainTranslationRules(frameLabel: "+1" | "+2" | "+3" | "-1" | "-2" | "-3" = "+1"): string {
  return `plain translation, frame ${frameLabel}, standard code, first codon not set to Met`;
}

/** Translate a feature for a Translate action. A CDS uses translateAnnotatedCds
 * (its /codon_start, /transl_table, initiator Met and imported 5′-partial
 * start); any other feature type gets a plain frame +1, standard-code
 * translation. The terminal stop stays as "*" so stop summaries can report it.
 * Never throws: bad CDS metadata comes back as { ok: false } with a message.
 */
export function translateFeatureForAction(plasmid: Plasmid, feature: Feature): FeatureTranslation {
  const name = feature.name || "This feature";
  let sequence: string | null;
  try {
    sequence = featureSequence(plasmid, feature);
  } catch (err) {
    return { ok: false, reason: "bad-sequence", message: `Cannot read the bases of ${name}: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!sequence) {
    return { ok: false, reason: "no-sequence", message: "No sequence attached. Add a sequence to the plasmid code block in your note." };
  }
  if (!isAnnotatedCdsFeature(feature)) {
    return {
      ok: true, mode: "plain", protein: translate(sequence, { frame: 0 }), sequence,
      rules: plainTranslationRules("+1"),
      appliedRules: {
        codonStart: 1, translTable: 1, initiatorRule: "plain-first-codon",
        initiatorApplied: false, partial5: false, partial3: false, includeTerminalStop: true,
      },
    };
  }
  try {
    const qualifiers = annotatedCdsQualifiers(feature);
    const codonStart = Number(qualifiers.get("codon_start") ?? 1);
    const table = getGeneticCode(qualifiers.get("transl_table"));
    const partial = importedPartialEnds(plasmid, feature);
    const partialStart = partial.partial5;
    const protein = translateAnnotatedCds(plasmid, feature, { includeTerminalStop: true }) ?? "";
    const initiator = sequence.slice(0, 3).toUpperCase().replace(/U/g, "T");
    const initiatorApplied = codonStart === 1 && !partialStart && initiator.length === 3
      && resolveAmbiguousCodon(initiator.charCodeAt(0), initiator.charCodeAt(1), initiator.charCodeAt(2),
        CODON_AA_LUTS[table.ncbiId], START_CODON_LUTS[table.ncbiId]) === _M;
    const rules = [
      `CDS, transl_table ${table.ncbiId}`,
      ...(codonStart !== 1 ? [`codon_start ${codonStart}`] : []),
      ...(partialStart ? ["5′ partial"] : []),
    ].join(", ");
    return {
      ok: true, mode: "cds", protein, sequence, rules,
      appliedRules: {
        codonStart, translTable: table.ncbiId,
        initiatorRule: "table-start-codon-at-complete-start",
        initiatorApplied,
        ...partial, includeTerminalStop: true,
      },
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const conflict = detail.match(/conflicting \/(\w+)/);
    const message = conflict
      ? `${name} has two different /${conflict[1]} values. Keep one in the feature notes, then translate again.`
      : /codonStart/.test(detail)
        ? `${name} has a /codon_start other than 1, 2 or 3. Fix it in the feature notes, then translate again.`
        : /Unsupported genetic code/.test(detail)
          ? `${name} uses a /transl_table that MolBio does not support (supported: 1, 2, 4, 11).`
          : `Cannot translate ${name} as a CDS: ${detail}`;
    return { ok: false, reason: "invalid-cds", message };
  }
}

function formatTranslationStops(protein: string, mode: "cds" | "plain" | "short"): string {
  const stops = (protein.match(/\*/g) || []).length;
  const unresolved = protein.includes("X");
  if (!stops) return unresolved ? "no definite stop, unresolved codons" : "no stop";
  if (stops === 1 && protein.endsWith("*")) {
    if (unresolved) return "terminal stop, unresolved codons";
    return mode === "cds" ? "clean CDS" : "terminal stop";
  }
  const location = mode === "short" ? "" : ` (first at aa ${protein.indexOf("*") + 1})`;
  return `${stops} stops${location}${unresolved ? ", unresolved codons" : ""}`;
}

/** Stop-codon summary for a translated protein that keeps its terminal "*". */
export function translationStopSummary(protein: string, mode: "cds" | "plain"): string {
  return formatTranslationStops(protein, mode);
}

/** Use compact stop wording in a one-line subtitle. */
export function translationStopShort(protein: string): string {
  return formatTranslationStops(protein, "short");
}

/** Residue count, not counting a terminal "*". */
export function translatedResidueCount(protein: string): number {
  return protein.endsWith("*") ? protein.length - 1 : protein.length;
}

// ────────────────────────────────────────────────────────────────────────────
// GC content
// ────────────────────────────────────────────────────────────────────────────

/**
 * Return the GC percentage (0..100) of a sequence or a sub-range. N and
 * ambiguous bases count in the denominator but not the numerator, so a
 * sequence of all Ns returns 0.
 *
 * `start` and `end` are 1-based inclusive. If both are omitted, the whole
 * sequence is scanned.
 */
export function gcContent(
  seq: string,
  start?: number,
  end?: number,
): number {
  // An omitted range returns 0 for an empty sequence. Once a caller supplies
  // coordinates, however, reject malformed values rather than letting fractional
  // array indexes throw a cryptic TypeError or silently returning zero for an
  // inverted range. Circular callers that need start > end must extract the
  // wrapped sequence first; this pure helper intentionally has no topology context.
  if (seq.length === 0 && start === undefined && end === undefined) return 0;
  const effectiveStart = start ?? 1;
  const effectiveEnd = end ?? seq.length;
  if (!Number.isSafeInteger(effectiveStart) || !Number.isSafeInteger(effectiveEnd)) {
    throw new RangeError("GC range coordinates must be finite safe integers.");
  }
  if (
    effectiveStart < 1
    || effectiveEnd < 1
    || effectiveStart > seq.length
    || effectiveEnd > seq.length
  ) {
    throw new RangeError(`GC range coordinates must be within 1..${seq.length}.`);
  }
  if (effectiveStart > effectiveEnd) {
    throw new RangeError("GC range start must be less than or equal to end; extract circular wraps before calling gcContent.");
  }
  const s = effectiveStart - 1;
  const e = effectiveEnd;
  let gc = 0;
  let total = 0;
  for (let i = s; i < e; i++) {
    const c = seq[i].toUpperCase();
    if (c === "G" || c === "C") {
      gc++;
      total++;
    } else if (c === "A" || c === "T" || c === "U") {
      total++;
    } else if (c === "S") {
      // S = G/C — counts as 1 GC + 1 total
      gc++;
      total++;
    } else if (c === "W") {
      // W = A/T — counts as 1 total
      total++;
    } else {
      // Any other ambiguity / gap → counts as total but not gc
      total++;
    }
  }
  if (total === 0) return 0;
  return (gc / total) * 100;
}

// ────────────────────────────────────────────────────────────────────────────
// Open reading frames
// ────────────────────────────────────────────────────────────────────────────

export interface Orf {
  /** 1-based start on the top strand (ATG by default; table initiators when enabled). */
  start: number;
  /** 1-based end (last base of the stop codon) on the top strand. */
  end: number;
  /** +1 if ORF is on the top strand, -1 if on the bottom. */
  strand: 1 | -1;
  /** Reading frame 0..2 on the ORF's strand. */
  frame: 0 | 1 | 2;
  /** Signed frame label on the ORF's strand, e.g. "+1" or "-2". */
  frameLabel?: "+1" | "+2" | "+3" | "-1" | "-2" | "-3";
  /** Genetic code used for the protein translation. */
  geneticCode?: GeneticCodeId;
  /** Human-readable genetic code label. */
  geneticCodeName?: string;
  /** NCBI translation table number used for the protein translation. */
  geneticCodeTable?: number;
  /** Length in amino acids (excluding stop). */
  lengthAa: number;
  /** The reported span includes at least one unresolved codon. */
  hasUnresolvedCodons?: true;
  /** Translated protein (without the trailing stop). */
  protein: string;
}

export interface FindOrfsOptions {
  /** Use the selected genetic table's initiation codons. Default false (ATG only).
   * Select geneticCode: 11 for bacterial GTG/TTG/CTG/ATT/ATC/ATA starts.
   */
  allowAlternativeStarts?: boolean;
  /** Minimum ORF length in amino acids (excluding stop). Default 30. */
  minLengthAa?: number;
  /** If true, search across the origin (for circular plasmids). Default false. */
  circular?: boolean;
  /** Genetic code to use for codon and protein interpretation. Defaults to standard. */
  geneticCode?: GeneticCodeLookup;
  /** Optional guard for agent/bridge calls that should not return unbounded ORF arrays. */
  maxResults?: number;
  /** Optional guard for the total translated protein characters returned. */
  maxTotalProteinAa?: number;
}

interface OrfScanBudget {
  maxResults?: number;
  maxTotalProteinAa?: number;
  resultCount: number;
  totalProteinAa: number;
}

function assertOrfBudgetAllows(lengthAa: number, budget: OrfScanBudget): void {
  if (budget.maxResults !== undefined && budget.resultCount >= budget.maxResults) {
    throw new Error(`ORF scan produced too many results (max ${budget.maxResults}).`);
  }
  if (
    budget.maxTotalProteinAa !== undefined &&
    budget.totalProteinAa + lengthAa > budget.maxTotalProteinAa
  ) {
    throw new Error(`ORF scan produced too much protein sequence (max ${budget.maxTotalProteinAa} aa).`);
  }
}

function assertOrfOutputBudget(orfs: Orf[], opts: FindOrfsOptions): void {
  if (opts.maxResults !== undefined && orfs.length > opts.maxResults) {
    throw new Error(`ORF scan produced too many results (${orfs.length}; max ${opts.maxResults}).`);
  }
  if (opts.maxTotalProteinAa !== undefined) {
    const totalProteinAa = orfs.reduce((sum, orf) => sum + orf.protein.length, 0);
    if (totalProteinAa > opts.maxTotalProteinAa) {
      throw new Error(
        `ORF scan produced too much protein sequence (${totalProteinAa} aa; max ${opts.maxTotalProteinAa} aa).`,
      );
    }
  }
}

function validateOrfOptions(opts: FindOrfsOptions): void {
  if (opts.allowAlternativeStarts !== undefined && typeof opts.allowAlternativeStarts !== "boolean") {
    throw new TypeError("ORF allowAlternativeStarts must be a boolean.");
  }
  geneticCodeContext(opts.geneticCode);
  const minLengthAa = opts.minLengthAa ?? 30;
  if (!Number.isSafeInteger(minLengthAa) || minLengthAa < 1) {
    throw new Error("ORF minLengthAa must be a positive safe integer.");
  }
  if (
    opts.maxResults !== undefined
    && (!Number.isSafeInteger(opts.maxResults) || opts.maxResults < 0)
  ) {
    throw new Error("ORF maxResults must be a non-negative safe integer.");
  }
  if (
    opts.maxTotalProteinAa !== undefined
    && (!Number.isSafeInteger(opts.maxTotalProteinAa) || opts.maxTotalProteinAa < 0)
  ) {
    throw new Error("ORF maxTotalProteinAa must be a non-negative safe integer.");
  }
}

/** The ORF finder's minimum length, shared by the modal and the agent route. */
export const DEFAULT_ORF_MIN_LENGTH_AA = 50;

/** Circularity alone is not bacterial evidence (organelles can also be circular).
 * Imported table-11 CDSs, bacterial/vector source organisms, or a named bacterial
 * vector on a circular record are explicit evidence; unknown records use table 1. */
export function defaultOrfFinderGeneticCode(plasmid: Plasmid): 1 | 11 {
  const table11 = plasmid.features.some(feature => {
    if (!feature.notes?.toLowerCase().includes("transl_table")) return false;
    try { return readCdsFrameQualifiers(feature.notes).get("transl_table") === "11"; }
    catch { return false; }
  });
  if (table11) return 11;
  const sourceNotes = plasmid.features.filter((feature) => feature.type === "source").map((feature) => feature.notes ?? "").join("\n");
  if (/"organism",\s*"[^"\n]*(?:bacter|Escherichia|Bacillus|Pseudomonas|expression vector|cloning vector)/i.test(sourceNotes)) return 11;
  if (plasmid.topology === "circular" && /^(?:pET[-\s]?\d|pUC\d|pBR\d)/i.test(plasmid.name)) return 11;
  return 1;
}

/**
 * Find all ORFs (ATG → stop) in all 6 frames. Only ORFs whose amino-acid
 * length (excluding stop) meets `minLengthAa` are returned. For circular
 * plasmids, the sequence is doubled internally so ORFs that span the origin
 * are found; their `start`/`end` are still reported in 1-based coordinates
 * on the original sequence.
 */
export function findOrfs(seq: string, opts: FindOrfsOptions = {}): Orf[] {
  validateOrfOptions(opts);
  const minAa = opts.minLengthAa ?? 30;
  const circular = opts.circular ?? false;
  const code = opts.geneticCode ?? DEFAULT_GENETIC_CODE_ID;
  const context = geneticCodeContext(code);
  const aaLut = CODON_AA_LUTS[context.ncbiTable];
  const startLut = opts.allowAlternativeStarts
    ? START_CODON_LUTS[context.ncbiTable]
    : ATG_ONLY_START_LUT;
  const len = seq.length;
  if (len === 0) return [];

  const scanSeq = circular ? seq + seq : seq;
  const out: Orf[] = [];
  const budget: OrfScanBudget = {
    maxResults: opts.maxResults,
    maxTotalProteinAa: opts.maxTotalProteinAa,
    resultCount: 0,
    totalProteinAa: 0,
  };

  // Forward strand — 3 frames. For a circular template an ORF can run past the
  // origin into the doubled second copy, leaving `end` out of range (> len).
  // Wrap start/end into [1..len] the same way the reverse path below does.
  for (let frame = 0; frame < 3; frame++) {
    const fwdOrfs = scanFrame(scanSeq, frame, 1, len, circular, minAa, budget, context, aaLut, startLut);
    for (let i = 0; i < fwdOrfs.length; i++) {
      const o = fwdOrfs[i];
      if (circular) {
        o.start = ((o.start - 1) % len) + 1;
        o.end = ((o.end - 1) % len) + 1;
      }
      out.push(o);
    }
  }

  // Reverse strand — compute RC and scan 3 frames. Positions on the RC
  // need to be mapped back to top-strand coordinates.
  const rc = reverseComplement(scanSeq);
  const scanLen = scanSeq.length;
  for (let frame = 0; frame < 3; frame++) {
    const rcOrfs = scanFrame(rc, frame, -1, len, circular, minAa, budget, context, aaLut, startLut);
    for (let i = 0; i < rcOrfs.length; i++) {
      const o = rcOrfs[i];
      const topStart1 = scanLen - o.end + 1;
      const topEnd1 = scanLen - o.start + 1;
      o.start = circular ? ((topStart1 - 1) % len) + 1 : topStart1;
      o.end = circular ? ((topEnd1 - 1) % len) + 1 : topEnd1;
      out.push(o);
    }
  }

  // Dedupe by (strand, start, end) on circular topology where doubling can
  // produce the same ORF twice; linear 6-frame coordinates are strictly unique.
  let uniq: Orf[];
  if (circular) {
    const seen = new Set<string>();
    uniq = [];
    for (let i = 0; i < out.length; i++) {
      const o = out[i];
      const key = `${o.strand}@${o.start}-${o.end}`;
      if (!seen.has(key)) {
        seen.add(key);
        uniq.push(o);
      }
    }
  } else {
    uniq = out;
  }

  uniq.sort(compareOrfs);
  assertOrfOutputBudget(uniq, opts);
  return uniq;
}

/**
 * Async version of findOrfs that transparently dispatches to the Rust/WASM
 * ORF scanner when `plugin.settings.useWasmOrfFinder` is `true`.
 *
 * Falls back to the synchronous TS implementation on any WASM error, logging
 * a warning to the console. The shipped plugin settings enable this by
 * default; pure callers that do not wire settings into the resolver keep the
 * stable TypeScript path.
 *
 * @param signal Optional AbortSignal. If aborted before/after the inner WASM
 *   call, throws a DOMException named `AbortError` instead of returning ORFs.
 *   The synchronous fallback path cannot be interrupted mid-scan, but the
 *   pre/post-call gates still let modal callers bail before consuming results.
 */
export async function findOrfsAsync(
  seq: string,
  opts: FindOrfsOptions = {},
  signal?: AbortSignal,
): Promise<Orf[]> {
  validateOrfOptions(opts);
  const throwIfAborted = (): void => {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
  };
  throwIfAborted();

  if (!opts.allowAlternativeStarts && useWasmOrfFinderResolver()) {
    try {
      // Dynamic import keeps orf-wasm.ts out of the critical path for users
      // who have not enabled the flag.
      const { scanWithWasm } = await import("./orf-wasm");
      throwIfAborted();
      const orfs = await scanWithWasm(
        seq,
        opts.circular ?? false,
        opts.minLengthAa ?? 30,
        [],
        resolveGeneticCodeNcbiId(opts.geneticCode),
        { maxResults: opts.maxResults, maxTotalProteinAa: opts.maxTotalProteinAa },
      );
      throwIfAborted();
      const contextualOrfs = withOrfContexts(orfs, opts.geneticCode);
      assertOrfOutputBudget(contextualOrfs, opts);
      return contextualOrfs;
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("ORF scan produced")) {
        throw err;
      }
      if (err instanceof DOMException && err.name === "AbortError") {
        throw err;
      }
      console.warn("[molbio] WASM ORF finder failed, falling back to TS:", err);
    }
  }

  const orfs = findOrfs(seq, opts);
  throwIfAborted();
  return orfs;
}

function withOrfContexts(orfs: Orf[], code: GeneticCodeLookup = DEFAULT_GENETIC_CODE_ID): Orf[] {
  const context = geneticCodeContext(code);
  return orfs.map((orf) => ({
    ...orf,
    frameLabel: orf.frameLabel ?? formatReadingFrameLabel(orf.strand, orf.frame),
    geneticCode: context.id,
    geneticCodeName: context.name,
    geneticCodeTable: context.ncbiTable,
  })).sort(compareOrfs);
}

function compareOrfs(a: Orf, b: Orf): number {
  return a.start - b.start || a.strand - b.strand || a.end - b.end || a.frame - b.frame;
}

let orfTranslateScratch = new Uint8Array(1024);

function translateOrfCodingRange(
  s: string,
  start: number,
  stopPos: number,
  aaLut: Uint8Array,
): string {
  const lengthAa = (stopPos - start) / 3;
  if (lengthAa > orfTranslateScratch.length) {
    orfTranslateScratch = new Uint8Array(Math.max(lengthAa, orfTranslateScratch.length * 2));
  }
  const buf = orfTranslateScratch;
  // Every ORF start codon initiates with Methionine under its genetic code table.
  buf[0] = _M;
  let outIdx = 1;
  for (let k = start + 3; k < stopPos; k += 3) {
    const c0 = s.charCodeAt(k);
    const c1 = s.charCodeAt(k + 1);
    const c2 = s.charCodeAt(k + 2);
    const b0 = c0 < 128 ? DNA_2BIT_LUT[c0] : -1;
    const b1 = c1 < 128 ? DNA_2BIT_LUT[c1] : -1;
    const b2 = c2 < 128 ? DNA_2BIT_LUT[c2] : -1;
    buf[outIdx++] = (b0 | b1 | b2) >= 0 ? aaLut[(b0 << 4) | (b1 << 2) | b2]
      : resolveAmbiguousCodon(c0, c1, c2, aaLut);
  }
  return DNA_DECODER.decode(buf.subarray(0, lengthAa));
}

/**
 * Single-pass stop-indexed frame scanner. Collects open start positions in
 * ascending order and emits every qualifying ORF when the next in-frame stop
 * is reached, preserving exact order and circular one-traversal bounds in O(L).
 */
function scanFrame(
  s: string,
  frame: number,
  strand: 1 | -1,
  originalLength: number,
  circular: boolean,
  minAa: number,
  budget: OrfScanBudget,
  codeContext: GeneticCodeContext,
  aaLut: Uint8Array,
  startLut: Uint8Array,
): Orf[] {
  const out: Orf[] = [];
  const len = s.length;
  const frame0 = (frame % 3) as 0 | 1 | 2;
  const frameLabel = formatReadingFrameLabel(strand, frame0);
  const openStarts: number[] = [];

  for (let pos = frame; pos + 3 <= len; pos += 3) {
    const c0 = s.charCodeAt(pos);
    const c1 = s.charCodeAt(pos + 1);
    const c2 = s.charCodeAt(pos + 2);
    const b0 = c0 < 128 ? DNA_2BIT_LUT[c0] : -1;
    const b1 = c1 < 128 ? DNA_2BIT_LUT[c1] : -1;
    const b2 = c2 < 128 ? DNA_2BIT_LUT[c2] : -1;

    const idx = (b0 | b1 | b2) >= 0 ? (b0 << 4) | (b1 << 2) | b2 : -1;
    const aa = idx < 0 ? resolveAmbiguousCodon(c0, c1, c2, aaLut) : aaLut[idx];
    if (aa === _STAR) {
      const endStop1 = pos + 3; // 1-based inclusive end of stop codon
      for (let k = 0; k < openStarts.length; k++) {
        const start = openStarts[k];
        if (circular && pos + 3 - start > originalLength) continue;
        const lengthAa = (pos - start) / 3;
        if (lengthAa < minAa) continue;
        assertOrfBudgetAllows(lengthAa, budget);
        const protein = translateOrfCodingRange(s, start, pos, aaLut);
        out.push({
          start: start + 1,
          end: endStop1,
          strand,
          frame: frame0,
          frameLabel,
          geneticCode: codeContext.id,
          geneticCodeName: codeContext.name,
          geneticCodeTable: codeContext.ncbiTable,
          lengthAa,
          protein,
          ...(protein.includes("X") ? { hasUnresolvedCodons: true as const } : {}),
        });
        budget.resultCount++;
        budget.totalProteinAa += lengthAa;
      }
      openStarts.length = 0;
    } else if (idx >= 0 && startLut[idx] === 1) {
      if (!circular || pos < originalLength) {
        openStarts.push(pos);
      }
    }

    if (circular && pos >= originalLength && openStarts.length === 0) {
      break;
    }
  }
  return out;
}

// ────────────────────────────────────────────────────────────────────────────
// Feature / range extraction
// ────────────────────────────────────────────────────────────────────────────

/**
 * Extract a subsequence from a plasmid given 1-based inclusive start/end
 * and a strand. Handles origin wrap for circular plasmids. Returns the
 * sequence reading 5'→3' in the specified strand's direction, i.e. the
 * caller does NOT need to reverseComplement for −1.
 *
 * Returns null if the plasmid has no sequence.
 */
export function extractRange(
  plasmid: Plasmid,
  start: number,
  end: number,
  strand: Strand,
): string | null {
  if (!plasmid || typeof plasmid !== "object") {
    throw new TypeError("extractRange: plasmid must be an object");
  }
  if (plasmid.sequence == null || plasmid.sequence === "") return null;
  if (plasmid.topology !== "linear" && plasmid.topology !== "circular") {
    throw new RangeError('extractRange: plasmid topology must be "linear" or "circular"');
  }
  const len = plasmid.length;
  if (!Number.isSafeInteger(len) || len < 1) {
    throw new RangeError("extractRange: plasmid length must be a positive safe integer");
  }
  if (typeof plasmid.sequence !== "string" || plasmid.sequence.length !== len) {
    throw new RangeError("extractRange: sequence length must match the declared plasmid length");
  }
  if (!isValidDnaIupacSequenceCached(plasmid.sequence)) {
    throw new RangeError("extractRange: sequence must contain only DNA IUPAC symbols");
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
    throw new RangeError("extractRange: coordinates must be safe integers");
  }
  if (strand !== -1 && strand !== 0 && strand !== 1) {
    throw new RangeError("extractRange: strand must be -1, 0, or 1");
  }

  // Clamp out-of-bounds integer coordinates while rejecting NaN and non-integers
  // that Math.min/Math.max would coerce silently.
  const s1 = Math.max(1, Math.min(len, start));
  const e1 = Math.max(1, Math.min(len, end));

  let topSeq: string;
  if (s1 <= e1) {
    topSeq = plasmid.sequence.slice(s1 - 1, e1);
  } else {
    // Origin wrap: circular only.
    if (plasmid.topology !== "circular") return null;
    topSeq = plasmid.sequence.slice(s1 - 1) + plasmid.sequence.slice(0, e1);
  }

  if (strand === -1) return reverseComplement(topSeq);
  return topSeq;
}

/** Convenience: extractRange using a feature's coords + strand. */
export function featureSequence(plasmid: Plasmid, feature: Feature): string | null {
  return extractRange(plasmid, feature.start, feature.end, feature.strand);
}

// ────────────────────────────────────────────────────────────────────────────
// Tm / primer helpers
// ────────────────────────────────────────────────────────────────────────────

/**
 * Rough melting temperature estimate for short oligos (< 14 bp) using the
 * Wallace rule: Tm = 2(A+T) + 4(G+C). For longer sequences this is an
 * overestimate; a proper thermodynamic calculation should use nearest-
 * neighbor tables.
 *
 * Returned value is in °C. Returns NaN for empty sequences.
 */
export function tmWallace(seq: string): number {
  if (!seq) return NaN;
  let at = 0, gc = 0;
  for (const c of seq.toUpperCase()) {
    if (c === "A" || c === "T") at++;
    else if (c === "G" || c === "C") gc++;
  }
  return 2 * at + 4 * gc;
}
