import { MULTIPART_OMISSION } from "./multipart-guard";
/**
 * pcr.ts — Virtual PCR simulation.
 *
 * Pure function; zero Obsidian imports. Safe for test bundling.
 *
 * Simulates PCR amplification given a forward primer, reverse primer, and a
 * template Plasmid object. Handles:
 *   - Exact and near-exact (mismatch-tolerant) primer matching
 *   - Circular templates (origin-spanning products)
 *   - Multiple binding sites → multiple products
 *   - Feature remapping to the product coordinate space
 */

import type { Feature, Plasmid } from "./types";
import { reverseComplement, gcContent, clipCdsReadingFrame } from "./bio";
import { sanitizeRetainedGenBankTranslations } from "./genbank-qualifiers";
import { createMolBioId } from "./identity";
import { persistFragmentFeatureEvidence, validatedFragmentFeatureEvidence, stripFragmentFeatureEvidence } from "./fragment-features";
import { sha256HexFromString } from "../util/sha256";
import {
  dnaIupacBasesCompatible,
  intersectDnaIupacBases,
  isDnaIupacSequence,
} from "./iupac-match";
import { safeTm } from "./tm-utils";

// ────────────────────────────────────────────────────────────────────────────
// Public interfaces
// ────────────────────────────────────────────────────────────────────────────

export interface PcrInput {
  /** Forward primer sequence (5'→3'). */
  forwardPrimer: string;
  /** Reverse primer sequence (5'→3', as written — will be RC'd to find binding site). */
  reversePrimer: string;
  /** Template plasmid. */
  template: Plasmid;
  /** Maximum number of mismatches allowed per primer binding. Default: 0. */
  maxMismatches?: number;
}

export interface PcrProduct {
  /** Top-strand product, including tails; compatible primer ambiguity resolves to template bases. */
  sequence: string;
  /** Product length in bp. */
  length: number;
  /** 1-based start of the forward primer's annealing region on the template. */
  templateStart: number;
  /** 1-based end of the reverse primer's annealing region on the template. */
  templateEnd: number;
  /** Forward primer Tm (°C), over its annealing region. */
  forwardTm: number;
  /** Reverse primer Tm (°C), over its annealing region. */
  reverseTm: number;
  /** Inferred non-annealing 5' tails, in primer orientation. */
  forwardTail?: string;
  reverseTail?: string;
  /** GC content of the product (%). */
  gcPercent: number;
  /** Features from the template that fall within the amplified region. */
  features: Feature[];
}

export interface PcrResult {
  ok: boolean;
  error?: string;
  /** All possible products (multiple binding sites → multiple products). */
  products: PcrProduct[];
  warnings?: string[];
  /** On refusal: tailed primers whose 3' end pairs, but below the annealing Tm the tail rule needs. */
  lowTmAnnealing?: PcrLowTmAnnealing[];
}

export interface PcrLowTmAnnealing {
  primer: "forward" | "reverse";
  /** Annealing bases at the strongest refused site. */
  length: number;
  /** Their Tm (°C). */
  tm: number;
  /** The Tm a tailed annealing region of this length needs (°C). */
  minTm: number;
}

// ────────────────────────────────────────────────────────────────────────────
// Internal helpers
// ────────────────────────────────────────────────────────────────────────────

const PCR_IUPAC_MASK = new Uint8Array(128);
(() => {
  const entries: ReadonlyArray<readonly [string, number]> = [
    ["A", 0b0001], ["C", 0b0010], ["G", 0b0100], ["T", 0b1000],
    ["M", 0b0011], ["R", 0b0101], ["S", 0b0110], ["V", 0b0111],
    ["W", 0b1001], ["Y", 0b1010], ["H", 0b1011], ["K", 0b1100],
    ["D", 0b1101], ["B", 0b1110], ["N", 0b1111],
  ];
  for (const [ch, mask] of entries) {
    const code = ch.charCodeAt(0);
    PCR_IUPAC_MASK[code] = mask;
    PCR_IUPAC_MASK[code + 32] = mask;
  }
})();

function isUpperCanonicalAcgt(seq: string): boolean {
  for (let i = 0; i < seq.length; i++) {
    const c = seq.charCodeAt(i);
    if (c !== 65 && c !== 67 && c !== 71 && c !== 84) return false;
  }
  return seq.length > 0;
}

/**
 * Find all 0-based positions in `text` where `pattern` occurs with at most
 * `maxMismatches` mismatches. For maxMismatches=0, uses indexOf for speed.
 */
function findBindingSites(
  text: string,
  pattern: string,
  maxMismatches: number,
  // Which end of `pattern` carries the primer's 3' terminus: a forward primer
  // is searched as itself ("end"); a reverse primer is searched as its reverse
  // complement, so its 3' base is the first base of the pattern ("start").
  threePrimeEnd: "end" | "start" = "end",
): number[] {
  const pLen = pattern.length;
  const tLen = text.length;
  if (pLen === 0 || pLen > tLen) return [];

  const hits: number[] = [];

  if (
    maxMismatches === 0 &&
    isUpperCanonicalAcgt(pattern) &&
    isUpperCanonicalAcgt(text)
  ) {
    // Fast path is valid only when both operands are canonical. Ambiguity
    // requires set intersection at every position, not literal equality.
    let pos = 0;
    const limit = tLen - pLen;
    while (pos <= limit) {
      const idx = text.indexOf(pattern, pos);
      if (idx === -1) break;
      hits.push(idx);
      pos = idx + 1;
    }
    return hits;
  }

  // IUPAC-compatible sliding window. A polymerase will not extend off a
  // 3'-terminal mismatch, so disjoint symbol sets at the terminus are NOT a
  // real priming site even if the total mismatch count is within tolerance.
  const patMasks = new Uint8Array(pLen);
  for (let k = 0; k < pLen; k++) {
    const c = pattern.charCodeAt(k);
    patMasks[k] = c < 128 ? PCR_IUPAC_MASK[c] : 0;
  }
  const threeIdx = threePrimeEnd === "end" ? pLen - 1 : 0;
  const threeMask = patMasks[threeIdx];
  if (threeMask === 0) return hits;

  const limit = tLen - pLen;
  for (let i = 0; i <= limit; i++) {
    const tc3 = text.charCodeAt(i + threeIdx);
    if (tc3 >= 128 || (PCR_IUPAC_MASK[tc3] & threeMask) === 0) continue;
    let mismatches = 0;
    for (let k = 0; k < pLen; k++) {
      const tc = text.charCodeAt(i + k);
      if (tc >= 128 || (PCR_IUPAC_MASK[tc] & patMasks[k]) === 0) {
        if (++mismatches > maxMismatches) break;
      }
    }
    if (mismatches <= maxMismatches) {
      hits.push(i);
    }
  }
  return hits;
}

export interface PcrPrimerBinding {
  /**
   * Zero-based annealing start on the top strand, in the search coordinates
   * simulatePcr uses: circular templates are searched as sequence+sequence,
   * so an origin-spanning site starts near the end of the first copy.
   */
  start: number;
  /** The 3' part of the primer that pairs with the template (primer orientation). */
  annealing: string;
  /** The 5' part that does not anneal (restriction site, overlap, clamp); "" when none. */
  tail: string;
  /** Tm of the annealing region (°C); NaN for ambiguous bases. */
  tm: number;
}

/** Shortest 3' annealing region accepted when the primer carries a 5' tail. */
const MIN_TAILED_ANNEALING_NT = 15;
/** When placing the annealing boundary, one mismatch costs this many matches. */
const ANNEALING_MISMATCH_PENALTY = 3;

function acceptsTailedAnnealing(length: number, tm: number): boolean {
  // Ambiguous bases give NaN; fall back to the length rule alone.
  return (length >= 18 && !(tm < 45)) || (length >= MIN_TAILED_ANNEALING_NT && tm >= 55);
}

/**
 * Find where a primer primes on the template, allowing a 5' tail that does
 * not anneal. Each priming site is anchored on the primer's 3' base, which
 * must pair. From there the annealing region grows toward the 5' end while
 * the mismatch budget allows; its boundary is the extent with the best score
 * (+1 per pairing base, -3 per mismatch), so a restriction or overlap tail is
 * reported as a tail rather than as tolerated mismatches. A shorter-than-full
 * annealing region needs >=18 nt at >=45 °C, or >=15 nt at >=55 °C; binding
 * across the whole primer preserves short-primer support.
 *
 * Canonical primer bases are incorporated as written. Ambiguous annealing
 * bases are narrowed to compatible template bases; tails remain as written.
 * The boundary also sets the reported tail, Tm and template coordinates.
 */
export function findPcrPrimerBindings(
  template: Plasmid,
  primer: string,
  direction: "forward" | "reverse",
  maxMismatches = 0,
): PcrPrimerBinding[] {
  return scanPcrPrimerBindings(template, primer, direction, maxMismatches).hits;
}

/** Bindings, plus the strongest tailed site refused only for its annealing Tm. */
function scanPcrPrimerBindings(
  template: Plasmid,
  primer: string,
  direction: "forward" | "reverse",
  maxMismatches: number,
): { hits: PcrPrimerBinding[]; weak?: { length: number; tm: number } } {
  const sequence = template.sequence?.toUpperCase() ?? "";
  const upper = primer.toUpperCase();
  if (!sequence || !upper || !isDnaIupacSequence(upper) || !Number.isSafeInteger(maxMismatches) || maxMismatches < 0) return { hits: [] };
  const n = sequence.length;
  const circular = template.topology === "circular";
  const text = circular ? sequence + sequence : sequence;
  const forward = direction === "forward";
  // Top-strand bases the primer pairs with, read from its 3' end: position k
  // sits at anchor-k (forward) or anchor+k (reverse, searched as its RC).
  const paired = forward ? upper.split("").reverse().join("") : reverseComplement(upper);
  const seedLength = Math.min(MIN_TAILED_ANNEALING_NT, upper.length);
  const seed = forward ? upper.slice(-seedLength) : reverseComplement(upper.slice(-seedLength));
  const reach = circular ? Math.min(upper.length, n) : upper.length;

  const anchors = new Set<number>();
  for (const seedStart of findBindingSites(text, seed, maxMismatches, forward ? "end" : "start")) {
    const anchor = forward ? seedStart + seedLength - 1 : seedStart;
    anchors.add(circular ? anchor % n : anchor);
  }

  const hits: PcrPrimerBinding[] = [];
  let weak: { length: number; tm: number } | undefined;
  for (const anchor of [...anchors].sort((a, b) => a - b)) {
    // Candidate boundaries end on a pairing base; the full primer is always a
    // candidate when it fits within the mismatch budget.
    const candidates: Array<{ length: number; score: number }> = [];
    let mismatches = 0;
    let score = 0;
    for (let k = 0; k < reach; k++) {
      let pos = forward ? anchor - k : anchor + k;
      if (circular) pos = ((pos % n) + n) % n;
      else if (pos < 0 || pos >= n) break;
      const pairs = dnaIupacBasesCompatible(text[pos], paired[k]);
      if (!pairs) {
        if (k === 0 || ++mismatches > maxMismatches) break;
        score -= ANNEALING_MISMATCH_PENALTY;
      } else {
        score += 1;
      }
      if (pairs || k + 1 === upper.length) candidates.push({ length: k + 1, score });
    }
    // Best score first; on a tie keep the shorter region (a mismatch needs
    // real support beyond it before it counts as annealing).
    candidates.sort((a, b) => b.score - a.score || a.length - b.length);
    for (const { length } of candidates) {
      const annealing = upper.slice(-length);
      const tm = computeTm(annealing);
      if (length < upper.length && !acceptsTailedAnnealing(length, tm)) {
        // Remember a region refused only for its Tm, so a refusal can say so.
        if (length >= MIN_TAILED_ANNEALING_NT && tm > (weak?.tm ?? -Infinity)) weak = { length, tm };
        continue;
      }
      let start = forward ? anchor - length + 1 : anchor;
      if (start < 0) start += n; // circular: an origin-spanning forward site
      const binding = { start, annealing, tail: upper.slice(0, upper.length - length), tm };
      hits.push(binding);
      // A reverse site may close a product across the origin even when its
      // footprint extends beyond the second copy of the sequence, including an
      // origin-crossing forward primer overlapping a circular reverse primer.
      if (circular && !forward) {
        hits.push({ ...binding, start: anchor + n });
        hits.push({ ...binding, start: anchor + 2 * n });
      }
      break;
    }
  }
  return { hits, weak };
}

/** Safe Tm wrapper — ambiguity returns NaN instead of stitching its neighbors. */
function computeTm(seq: string): number {
  return safeTm(seq).tm;
}

/**
 * Extract the top-strand product from unwrapped binding coordinates. A
 * terminal footprint may extend past the doubled circular sequence.
 */
function extractProduct(
  seq: string,
  origLen: number,
  start0: number,
  end0: number,
): string {
  // end0 is inclusive (last base of rev primer RC binding site).
  if (end0 < seq.length) return seq.slice(start0, end0 + 1);
  let product = seq.slice(start0);
  let remaining = end0 + 1 - seq.length;
  while (remaining > 0) {
    const chunk = Math.min(remaining, origLen);
    product += seq.slice(0, chunk);
    remaining -= chunk;
  }
  return product;
}

/**
 * Remap template features into the product coordinate space.
 * `fwdStart0` and `revEnd0` are 0-based indices on the original template.
 * For origin-wrapping products (fwdStart0 > revEnd0), features that
 * span the junction are included if they overlap the amplified region.
 */
function remapFeatures(
  template: Plasmid,
  fwdStart0: number,   // 0-based start of product on template
  productLen: number,
  productSequence: string,
  forwardTailLength: number,
): Feature[] {
  const { features, length: templateLen } = template;
  const result: Feature[] = [];
  const productStart = fwdStart0;
  const productEnd = productStart + productLen;
  const sourceKey = sha256HexFromString(JSON.stringify([template.id, template.topology, template.sequence]));

  for (const [featureIndex, feat] of features.entries()) {
    const previous = validatedFragmentFeatureEvidence(feat, template.sequence ?? "");
    const clean = { ...feat, notes: stripFragmentFeatureEvidence(feat.notes) };
    const sourceSegments = featureSegments(feat, templateLen);
    const sourceLength = sourceSegments.reduce(
      (sum, [start, end]) => sum + end - start,
      0,
    );
    if (sourceLength <= 0) continue;

    // Put both the product and every possible copy of the circular feature in
    // one unwrapped coordinate space so inclusion is a true half-open interval
    // intersection. A product can include one turn plus a terminal overlap,
    // so derive every intersecting copy from the full product interval.
    const intersections: Segment[] = [];
    for (const [start, end] of sourceSegments) {
      const firstCopy = Math.floor((productStart - end) / templateLen) + 1;
      const lastCopy = Math.ceil((productEnd - start) / templateLen) - 1;
      for (let copy = firstCopy; copy <= lastCopy; copy++) {
        const shift = copy * templateLen;
        const overlapStart = Math.max(productStart, start + shift);
        const overlapEnd = Math.min(productEnd, end + shift);
        if (overlapStart >= overlapEnd) continue;
        intersections.push([
          overlapStart - productStart,
          overlapEnd - productStart,
        ]);
      }
    }

    const merged = mergeHalfOpenSegments(intersections);
    if (merged.length === 0) continue;
    const keptLength = merged.reduce((sum, [start, end]) => sum + end - start, 0);
    const partial = keptLength < sourceLength || merged.length > 1;

    for (let index = 0; index < merged.length; index++) {
      const [start, end] = merged[index];
      const provenance = partial
        ? partialPcrFeatureNote(clean, index, merged.length, previous?.original)
        : clean.notes;
      const projected = {
        ...clean,
        ...(feat.type.toLowerCase() === "cds" ? { codingSourceLength:
          feat.strand === -1 ? end : productLen - start } : {}),
        ...(partial ? { id: createMolBioId("mbf") } : {}),
        start: start + 1 + forwardTailLength,
        end: end + forwardTailLength,
        ...(provenance ? { notes: provenance } : {}),
      };
      // Measure clipping on the source circle, before the forward tail shifts
      // product coordinates. Bind partial ends to the actual amplified bases.
      const sourceStart0 = (productStart + start) % templateLen;
      const offset = (sourceStart0 - (feat.start - 1) + templateLen) % templateLen;
      const bases = productSequence.slice(projected.start - 1, projected.end);
      const retained = clipCdsReadingFrame(feat, projected, offset,
        sourceLength, end - start, bases, template);
      delete (retained as Feature & { fragmentSource?: unknown }).fragmentSource;
      if (previous || partial) {
        const reversed = previous && feat.strand !== 0 && feat.strand === -previous.original.strand;
        const delta = reversed ? sourceLength - offset - bases.length : offset;
        Object.assign(retained, { fragmentSource: {
          key: previous?.key ?? `${sourceKey}:feature-${featureIndex}`,
          original: previous?.original ?? clean, parentLength: previous?.parentLength ?? templateLen,
          offset: (previous?.offset ?? 0) + delta, bases: reversed ? reverseComplement(bases) : bases,
          name: retained.name, notes: retained.notes,
        } });
      }
      result.push(retained);
    }
  }

  return result;
}

type Segment = [number, number];

function featureSegments(feature: Feature, templateLen: number): Segment[] {
  if (
    feature.start < 1 || feature.start > templateLen ||
    feature.end < 1 || feature.end > templateLen
  ) {
    return [];
  }
  if (feature.start <= feature.end) {
    return [[feature.start - 1, feature.end]];
  }
  return [
    [feature.start - 1, templateLen],
    [0, feature.end],
  ];
}

function mergeHalfOpenSegments(segments: Segment[]): Segment[] {
  const sorted = [...segments].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Segment[] = [];
  for (const segment of sorted) {
    const previous = merged[merged.length - 1];
    if (previous && segment[0] <= previous[1]) {
      previous[1] = Math.max(previous[1], segment[1]);
    } else {
      merged.push([...segment] as Segment);
    }
  }
  return merged;
}

function partialPcrFeatureNote(feature: Feature, index: number, count: number, original = feature): string {
  const source = original.id ? `feature ${original.id}` : `feature "${original.name}"`;
  const part = count > 1 ? `; segment ${index + 1} of ${count}` : "";
  const marker = `Partial PCR-derived annotation from ${source}${part}.`;
  if (!feature.notes) return marker;
  if (feature.notes.includes(marker)) return feature.notes;
  return `${feature.notes}\n${marker}`;
}

// ────────────────────────────────────────────────────────────────────────────
// Main export
// ────────────────────────────────────────────────────────────────────────────

/**
 * Simulate PCR amplification.
 *
 * Returns all products formed by pairing each forward binding site with each
 * downstream (or, for circular templates, any) reverse binding site.
 * Products must be 50–20,000 bp. Sorted by size ascending.
 */
export function simulatePcr(input: PcrInput): PcrResult {
  if (!input || typeof input !== "object") {
    return { ok: false, error: "PCR input must be an object.", products: [] };
  }
  const { forwardPrimer, reversePrimer, template, maxMismatches = 0 } = input;

  if (!Number.isSafeInteger(maxMismatches) || maxMismatches < 0) {
    return {
      ok: false,
      error: "Maximum primer mismatches must be a non-negative safe integer.",
      products: [],
    };
  }

  if (!template || typeof template !== "object") {
    return { ok: false, error: "PCR template must be a plasmid object.", products: [] };
  }

  if (typeof template.sequence !== "string" || template.sequence.length === 0) {
    return {
      ok: false,
      error: "No sequence attached to the template plasmid. Add a `sequence:` field to enable PCR simulation.",
      products: [],
    };
  }
  if (!Number.isSafeInteger(template.length) || template.length < 1) {
    return { ok: false, error: "PCR template length must be a positive safe integer.", products: [] };
  }
  if (template.sequence.length !== template.length) {
    return {
      ok: false,
      error: `PCR template sequence length (${template.sequence.length}) does not match its declared length (${template.length}).`,
      products: [],
    };
  }
  if (template.topology !== "linear" && template.topology !== "circular") {
    return { ok: false, error: "PCR template topology must be linear or circular.", products: [] };
  }
  if (!Array.isArray(template.features)) {
    return { ok: false, error: "PCR template features must be an array.", products: [] };
  }
  const hasMalformedFeature = template.features.some((feature) =>
    !feature
    || typeof feature !== "object"
    || !Number.isSafeInteger(feature.start)
    || !Number.isSafeInteger(feature.end)
    || feature.start < 1
    || feature.end < 1
    || feature.start > template.length
    || feature.end > template.length
    || (template.topology === "linear" && feature.start > feature.end)
    || (feature.strand !== 1 && feature.strand !== -1 && feature.strand !== 0),
  );
  if (hasMalformedFeature) {
    return { ok: false, error: "PCR template contains a feature with invalid coordinates or strand.", products: [] };
  }

  if (typeof forwardPrimer !== "string" || typeof reversePrimer !== "string") {
    return { ok: false, error: "Forward and reverse primers must be DNA strings.", products: [] };
  }
  const fwdUpper = forwardPrimer.toUpperCase();
  const revUpper = reversePrimer.toUpperCase();

  if (fwdUpper.length < 2) {
    return { ok: false, error: "Forward primer is too short (minimum 2 bases).", products: [] };
  }
  if (revUpper.length < 2) {
    return { ok: false, error: "Reverse primer is too short (minimum 2 bases).", products: [] };
  }
  if (!isDnaIupacSequence(fwdUpper)) {
    return {
      ok: false,
      error:
        "Forward primer contains symbols outside the DNA IUPAC alphabet " +
        "(A, C, G, T, N, R, Y, S, W, K, M, B, D, H, V).",
      products: [],
    };
  }
  if (!isDnaIupacSequence(revUpper)) {
    return {
      ok: false,
      error:
        "Reverse primer contains symbols outside the DNA IUPAC alphabet " +
        "(A, C, G, T, N, R, Y, S, W, K, M, B, D, H, V).",
      products: [],
    };
  }

  const templateSeq = template.sequence.toUpperCase();
  if (!isDnaIupacSequence(templateSeq)) {
    return {
      ok: false,
      error:
        "Template sequence contains symbols outside the DNA IUPAC alphabet " +
        "(A, C, G, T, N, R, Y, S, W, K, M, B, D, H, V).",
      products: [],
    };
  }
  const origLen = templateSeq.length;
  const isCircular = template.topology === "circular";

  // For circular templates, double the sequence to find origin-spanning products.
  const searchSeq = isCircular ? templateSeq + templateSeq : templateSeq;

  const fwdScan = scanPcrPrimerBindings(template, fwdUpper, "forward", maxMismatches);
  const revScan = scanPcrPrimerBindings(template, revUpper, "reverse", maxMismatches);
  const fwdHits = fwdScan.hits;
  const revHits = revScan.hits;
  const tailHint = " A primer may carry a 5' tail, but its 3' end needs 15–18 or more bases that match the template, ending on a matching base.";
  // A tailed primer whose 3' end pairs too weakly does bind: give its Tm and
  // the threshold instead of reporting no binding site.
  const lowTmAnnealing: PcrLowTmAnnealing[] = [];
  const absent = (primer: "forward" | "reverse", none: string): string => {
    const weak = (primer === "forward" ? fwdScan : revScan).weak;
    if (!weak) return none + tailHint;
    const minTm = weak.length >= 18 ? 45 : 55;
    lowTmAnnealing.push({ primer, length: weak.length, tm: weak.tm, minTm });
    return `The ${primer} primer's 3' ${weak.length} bases bind the template, but their annealing Tm is ${weak.tm.toFixed(1)} °C, `
      + `below the ${minTm} °C a tailed primer needs${minTm === 55 ? " with under 18 annealing bases" : ""}.`;
  };
  const refuse = (error: string): PcrResult => ({
    ok: false,
    products: [],
    ...(lowTmAnnealing.length
      ? { error: error + " Design primers with a longer annealing region.", lowTmAnnealing }
      : { error }),
  });

  // A missing site in the assigned role does not mean the primer cannot bind.
  // Reuse the same annealing, tail and mismatch rules in the opposite role.
  const fwdWrongWay = fwdHits.length === 0
    && findPcrPrimerBindings(template, fwdUpper, "reverse", maxMismatches).length > 0;
  const revWrongWay = revHits.length === 0
    && findPcrPrimerBindings(template, revUpper, "forward", maxMismatches).length > 0;
  if (fwdWrongWay && revWrongWay) {
    return {
      ok: false,
      error: "The primers bind, but each faces the wrong way; swap forward and reverse.",
      products: [],
    };
  }
  if (fwdWrongWay) {
    return refuse("The forward primer binds only in the reverse direction; choose a forward primer."
      + (revHits.length === 0 ? " " + absent("reverse", "No binding sites found for the reverse primer.") : ""));
  }
  if (revWrongWay) {
    return refuse("The reverse primer binds only in the forward direction; choose a reverse primer."
      + (fwdHits.length === 0 ? " " + absent("forward", "No binding sites found for the forward primer.") : ""));
  }

  if (fwdHits.length === 0 && revHits.length === 0) {
    return refuse(fwdScan.weak || revScan.weak
      ? absent("forward", "No binding site found for the forward primer.") + " "
        + absent("reverse", "No binding site found for the reverse primer.")
      : "No binding sites found for either primer on the template." + tailHint);
  }
  if (fwdHits.length === 0) {
    return refuse(absent("forward", "No binding site found for the forward primer."));
  }
  if (revHits.length === 0) {
    return refuse(absent("reverse", "No binding site found for the reverse primer (or reverse complement)."));
  }

  const MAX_PRODUCT = 20000;

  const seenProducts = new Set<string>();
  const products: PcrProduct[] = [];

  for (const fwd of fwdHits) {
    const fwdPos = fwd.start;
    const fwdAnnealing = fwd.annealing;
    // fwdPos is the 0-based start of the forward primer in searchSeq.
    // For circular templates, skip hits that start in the second copy
    // (those are duplicate reflections of hits in the first copy).
    if (isCircular && fwdPos >= origLen) continue;

    for (const rev of revHits) {
      const revPos = rev.start;
      const revRC = reverseComplement(rev.annealing);
      const MIN_PRODUCT = Math.max(fwdAnnealing.length, revRC.length);
      // revPos is the 0-based start of the revRC in searchSeq.
      // The product spans from fwdPos to (revPos + revRC.length - 1) inclusive.
      const productEnd = revPos + revRC.length - 1; // 0-based inclusive

      // The forward primer must come before the reverse primer in the read direction.
      if (productEnd < fwdPos + fwdAnnealing.length) continue;
      if (productEnd <= fwdPos) continue;

      const productLen = productEnd - fwdPos + 1;

      // Size filter.
      if (productLen < MIN_PRODUCT || productLen > MAX_PRODUCT) continue;

      // Bound the path between the primers' 3' anchors to one circuit. A 5'
      // tail base can also match the template, extending a terminal footprint
      // past the circle boundary without requiring an extra circuit.
      const forwardAnchor = fwdPos + fwdAnnealing.length - 1;
      if (isCircular && revPos - forwardAnchor >= origLen) continue;

      // Map positions back to the original template (0-based).
      const templateStart0 = fwdPos % origLen;
      const templateEnd0 = productEnd % origLen;

      // Extract the template-defined amplicon, then replace both terminal
      // binding regions with the oligonucleotide sequences that are actually
      // incorporated during PCR. This matters whenever mismatch-tolerant
      // priming is enabled: the newly synthesized product inherits a
      // primer-introduced mutation rather than the template base.
      // Compatible ambiguity pools in the binding region are narrowed to the
      // template's bases; disjoint, tolerated mismatches retain the oligo code.
      // This does not change the ambiguity-aware annealing Tm or either tail.
      //
      // `revRC` is the reverse primer expressed on the returned top strand,
      // so it occupies the product's 3' end.
      const templateProduct = extractProduct(searchSeq, origLen, fwdPos, productEnd);
      const productBases = templateProduct.split("");
      const reverseProductStart = productBases.length - revRC.length;

      // When short products make the two incorporated primer footprints
      // overlap, both oligos must prescribe the same top-strand base at every
      // shared coordinate. Silently applying them in sequence would otherwise
      // make the reverse primer "win" and return a product that neither primer
      // pair actually defines.
      const primerOverlapStart = Math.max(0, reverseProductStart);
      const primerOverlapEnd = Math.min(fwdAnnealing.length, productBases.length);
      let incompatiblePrimerOverlap = false;
      const overlapIntersections = new Map<number, string>();
      for (let i = primerOverlapStart; i < primerOverlapEnd; i++) {
        const intersection = intersectDnaIupacBases(
          fwdAnnealing[i],
          revRC[i - reverseProductStart],
        );
        if (intersection === null) {
          incompatiblePrimerOverlap = true;
          break;
        }
        overlapIntersections.set(i, intersection);
      }
      if (incompatiblePrimerOverlap) continue;

      for (let i = 0; i < fwdAnnealing.length; i++) {
        productBases[i] = intersectDnaIupacBases(fwdAnnealing[i], templateProduct[i]) ?? fwdAnnealing[i];
      }
      for (let i = 0; i < revRC.length; i++) {
        productBases[reverseProductStart + i] = intersectDnaIupacBases(revRC[i], templateProduct[reverseProductStart + i]) ?? revRC[i];
      }
      for (const [index, intersection] of overlapIntersections) {
        productBases[index] = intersectDnaIupacBases(intersection, templateProduct[index]) ?? intersection;
      }
      const productSeq = fwd.tail + productBases.join("") + reverseComplement(rev.tail);
      if (productSeq.length > MAX_PRODUCT) continue;

      // Deduplicate complete validated annealing interpretations so distinct
      // tail/annealing splits or full-circle inverse-PCR spans at the same
      // outer coordinates never shadow one another across circular rotations.
      const key = `${templateStart0}:${templateEnd0}:${productLen}:${fwdAnnealing.length}:${revRC.length}:${fwd.tail}:${rev.tail}:${productSeq}`;
      if (seenProducts.has(key)) continue;
      seenProducts.add(key);

      const gcPct = gcContent(productSeq);

      // Remap features.
      const remapped = remapFeatures(
        template,
        templateStart0,
        productLen,
        productSeq,
        fwd.tail.length,
      );

      products.push({
        sequence: productSeq,
        length: productSeq.length,
        templateStart: templateStart0 + 1,  // convert to 1-based
        templateEnd: templateEnd0 + 1,       // convert to 1-based
        forwardTm: fwd.tm,
        reverseTm: rev.tm,
        forwardTail: fwd.tail,
        reverseTail: rev.tail,
        gcPercent: gcPct,
        features: persistFragmentFeatureEvidence(sanitizeRetainedGenBankTranslations({
          name: template.name,
          sequence: productSeq,
          length: productSeq.length,
          topology: "linear",
          features: remapped,
        }).features),
      });
    }
  }

  if (products.length === 0) {
    return {
      ok: false,
      error:
        "Primers bind to the template but no valid products were formed. " +
        "Check that the forward primer is upstream of the reverse primer on the top strand, " +
        "that overlapping primer footprints prescribe the same product bases, and that the " +
        "expected product is at least as long as the longest primer and no more than 20,000 bp.",
      products: [],
    };
  }

  // Deterministic ordering by product size, sequence, and tails so circular
  // templates yield the same product list regardless of origin placement.
  products.sort((a, b) =>
    a.length - b.length
    || a.sequence.localeCompare(b.sequence)
    || (a.forwardTail ?? "").localeCompare(b.forwardTail ?? "")
    || (a.reverseTail ?? "").localeCompare(b.reverseTail ?? "")
    || a.templateStart - b.templateStart
    || a.templateEnd - b.templateEnd,
  );

  return { ok: true, products, ...(template.multipart?.features.length ? { warnings: [MULTIPART_OMISSION] } : {}) };
}

// ────────────────────────────────────────────────────────────────────────────
// Where each primer sits
// ────────────────────────────────────────────────────────────────────────────

/** A 1-based, inclusive span. `start > end` when a span on a circular template crosses its origin. */
export interface PcrSpan {
  start: number;
  end: number;
}

export interface PcrPrimerSite {
  /** +1 for the forward primer (it reads along the top strand), -1 for the reverse primer. */
  strand: 1 | -1;
  /** Template coordinates of the 3' part of the primer that pairs with the template. */
  binds: PcrSpan;
  /** Product coordinates of the primer's 5' tail; null when the primer has none. */
  tail: PcrSpan | null;
}

export interface PcrProductSites {
  forward: PcrPrimerSite;
  reverse: PcrPrimerSite;
}

/**
 * Where each primer binds the template and where its tail sits in the product.
 * The primer lengths are those of the oligos as ordered (tail included); the
 * annealing part is what is left once the tail the product carries is taken
 * off. Null when the numbers cannot describe one product.
 */
export function pcrProductSites(
  product: Pick<PcrProduct, "length" | "templateStart" | "templateEnd" | "forwardTail" | "reverseTail">,
  forwardPrimerLength: number,
  reversePrimerLength: number,
  templateLength: number,
): PcrProductSites | null {
  const forwardTail = product.forwardTail?.length ?? 0;
  const reverseTail = product.reverseTail?.length ?? 0;
  const forwardBound = forwardPrimerLength - forwardTail;
  const reverseBound = reversePrimerLength - reverseTail;
  const whole = [product.length, product.templateStart, product.templateEnd, templateLength, forwardBound, reverseBound];
  if (!whole.every(Number.isSafeInteger) || forwardBound < 1 || reverseBound < 1 || forwardTail + reverseTail > product.length) return null;
  if (product.templateStart < 1 || product.templateStart > templateLength || product.templateEnd < 1 || product.templateEnd > templateLength) return null;
  const wrap = (position: number): number => (((position - 1) % templateLength) + templateLength) % templateLength + 1;
  return {
    forward: {
      strand: 1,
      binds: { start: product.templateStart, end: wrap(product.templateStart + forwardBound - 1) },
      tail: forwardTail > 0 ? { start: 1, end: forwardTail } : null,
    },
    reverse: {
      strand: -1,
      binds: { start: wrap(product.templateEnd - reverseBound + 1), end: product.templateEnd },
      tail: reverseTail > 0 ? { start: product.length - reverseTail + 1, end: product.length } : null,
    },
  };
}
