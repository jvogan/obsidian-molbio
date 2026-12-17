/**
 * sdm.ts — Site-directed mutagenesis primer design with overlapping mutagenic primers.
 *
 * Pure module: zero DOM or Obsidian imports. Unit-testable in plain Node.
 *
 * Supports three mutation modes:
 *   - point   — single base substitution
 *   - insert  — insertion of 1-20 bp at a position
 *   - delete  — deletion of a 1-20 bp range (inclusive 1-based)
 *
 * References:
 *   Stratagene QuikChange Site-Directed Mutagenesis Kit manual, 2003.
 *   Agilent QuikChange II Site-Directed Mutagenesis Kit manual, 2023
 *   (protocol-specific mutagenic-primer Tm equation).
 */

import { reverseComplement, gcContent } from "./bio";
import { assertNoMultipartTransform } from "./multipart-guard";
import { DEFAULT_SDM_GENETIC_CODE_ID, getGeneticCode, isStartCodon, translateWithGeneticCode } from "./genetic-code";
import { previewSequenceEdit, type SequenceEditRequest } from "./sequence-edit";
import { qualifierFromLine, readCdsFrameQualifiers } from "./genbank-qualifier-notes";
import { genBankPartialEnds, genBankQualifiersFromNotes, genBankClaimRequiresRecheck, sanitizeRetainedGenBankTranslation, unsupportedGenBankCdsQualifier } from "./genbank-qualifiers";
import type { Feature, Plasmid } from "./types";

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export type SdmMode =
  | { kind: "point"; position: number; newBase: "A" | "C" | "G" | "T" }
  | { kind: "replace"; position: number; newCodon: string }
  | { kind: "insert"; position: number; insertion: string }
  | { kind: "delete"; start: number; end: number };

export interface SdmPrimerResult {
  /** Inclusive template spans shared by the complementary primers; start > end wraps the origin.
   * Deleted bases are excluded; inserted bases have no template coordinates. */
  templateBindingSpans: { start: number; end: number }[];
  forward: { sequence: string; tm: number; gc: number; length: number };
  reverse: { sequence: string; tm: number; gc: number; length: number };
  mutation: SdmMode;
  /** Human-readable mutation description, e.g. "A456G", "insert GCT at 200", "delete 150-155". */
  label: string;
  /** Warnings: low/high Tm, low/high GC, competing template sites, etc. */
  warnings: string[];
  /** Equivalent or stronger template binding contexts outside the intended site, when present. */
  competingBindingSpans?: Array<{ start: number; end: number; strand: 1 | -1 }>;
  /** Zero-based changed range in the forward primer, for visual highlighting. */
  changedPrimerRange?: { start: number; end: number };
}

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

const MIN_TM = 78;
const MIN_GC = 40;
const MAX_GC = 60;
const TARGET_PRIMER_LEN = 30;
const MAX_PRIMER_LEN = 40;
const MAX_INSERTION_LEN = 20;
const DEFAULT_FLANK = 15;

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────

function templateBindingSpan(start0: number, length: number, templateLength: number): { start: number; end: number } {
  const wrap = (position: number): number => ((position % templateLength + templateLength) % templateLength) + 1;
  return { start: wrap(start0), end: wrap(start0 + length - 1) };
}

/**
 * Extract a substring from the template, optionally wrapping around the origin
 * for circular plasmids.
 *
 * @param seq    full template sequence (0-indexed internally)
 * @param start  0-based inclusive start (may be negative for circular wrap)
 * @param end    0-based exclusive end (may exceed seq.length for circular wrap)
 * @param circular  whether origin-wrap is allowed
 */
function extractSeq(seq: string, start: number, end: number, circular: boolean): string {
  const len = seq.length;
  if (!circular && (start < 0 || end > len)) {
    throw new RangeError(
      `Position out of range for linear template (requested [${start}, ${end}), length ${len}).`,
    );
  }
  let out = "";
  for (let i = start; i < end; i++) {
    out += seq[((i % len) + len) % len];
  }
  return out;
}

/**
 * Try to extend or trim a primer to end on G/C, as the referenced protocol recommends.
 * Returns the adjusted sequence or the original if adjustment is not possible.
 * Maximum extension: +2 bases. Trimming only allowed if the result is still
 * at least `minLen` bases long.
 */
function nudgeGcClamp(
  seq: string,
  template: string,
  zeroBasedEnd: number,
  circular: boolean,
  minLen: number,
  maxLen = Number.POSITIVE_INFINITY,
): string {
  const last = seq[seq.length - 1].toUpperCase();
  if (last === "G" || last === "C") return seq; // already ends with G/C

  // Try extending by 1 or 2 bases.
  for (let ext = 1; ext <= 2; ext++) {
    if (seq.length + ext > maxLen) break;
    const len = template.length;
    const newEnd = zeroBasedEnd + ext;
    if (!circular && newEnd > len) break;
    const nextBase = template[((zeroBasedEnd + ext - 1) % len + len) % len].toUpperCase();
    if (nextBase === "G" || nextBase === "C") {
      // `zeroBasedEnd` may be at or beyond the end of a circular template.
      // String#slice silently drops the wrapped portion, producing a primer
      // one or two bases shorter than the clamp calculation promised. Use the
      // same modulo-aware extractor as the flank construction instead.
      return seq + extractSeq(template, zeroBasedEnd, newEnd, circular).toUpperCase();
    }
  }

  // Try trimming last 1 base (only if we still have minLen bases).
  if (seq.length - 1 >= minLen) {
    const trimmed = seq.slice(0, -1);
    const tLast = trimmed[trimmed.length - 1].toUpperCase();
    if (tLast === "G" || tLast === "C") return trimmed;
  }

  return seq; // cannot improve; return as-is
}

/**
 * The referenced protocol's empirical mutagenic-primer Tm estimate:
 *   81.5 + 0.41(%GC) - 675/N - %mismatch
 *
 * Agilent directs users to exclude inserted bases from N. Deletion primers do
 * not contain the deleted bases, so their full oligo length is the annealing
 * length. The manual specifies whole-number GC and mismatch percentages.
 */
function computePrimerStats(
  seq: string,
  annealingLength = seq.length,
  mismatchBases = 0,
): { tm: number; gc: number; annealingLength: number; mismatchBases: number; tmReason?: string } {
  const upper = seq.toUpperCase();
  const gc = gcContent(upper);
  if (!/^[ACGT]+$/.test(upper)) {
    return { tm: Number.NaN, gc, annealingLength, mismatchBases, tmReason: "Tm unavailable for an unresolved primer sequence." };
  }
  if (
    !Number.isSafeInteger(annealingLength)
    || annealingLength < 1
    || annealingLength > upper.length
    || !Number.isSafeInteger(mismatchBases)
    || mismatchBases < 0
    || mismatchBases > annealingLength
  ) {
    return { tm: Number.NaN, gc, annealingLength, mismatchBases, tmReason: "Tm unavailable because the annealing-length model is invalid." };
  }
  const wholeGcPercent = Math.round(gc);
  const wholeMismatchPercent = Math.round((mismatchBases / annealingLength) * 100);
  const tm = 81.5 + 0.41 * wholeGcPercent - 675 / annealingLength - wholeMismatchPercent;
  return { tm, gc, annealingLength, mismatchBases };
}

const MAX_COMPETING_BINDING_SPANS = 64;

interface CompetingSiteSpec {
  intendedStart0: number | null;
  spanLength: number;
  matcher: (strandSeq: string, start0: number) => boolean;
}

function findCompetingTemplateSites(
  seq: string,
  circular: boolean,
  specs: ReadonlyArray<CompetingSiteSpec>,
): { spans: Array<{ start: number; end: number; strand: 1 | -1 }>; totalCount: number } {
  const n = seq.length;
  const active = specs.filter((spec) => spec.spanLength >= 1 && spec.spanLength <= n);
  if (active.length === 0) return { spans: [], totalCount: 0 };
  const maxSpan = Math.max(...active.map((spec) => spec.spanLength));
  const fwdSearch = circular ? seq + seq.slice(0, maxSpan - 1) : seq;
  const revSeq = reverseComplement(seq);
  const revSearch = circular ? revSeq + revSeq.slice(0, maxSpan - 1) : revSeq;
  const spans: Array<{ start: number; end: number; strand: 1 | -1 }> = [];
  const seen = new Set<string>();
  let totalCount = 0;

  const record = (start0: number, spanLength: number, strand: 1 | -1): void => {
    const span = templateBindingSpan(start0, spanLength, n);
    const key = `${span.start}:${span.end}:${strand}`;
    if (seen.has(key)) return;
    seen.add(key);
    totalCount++;
    if (spans.length < MAX_COMPETING_BINDING_SPANS) {
      spans.push({ start: span.start, end: span.end, strand });
    }
  };

  for (const spec of active) {
    const normIntended = spec.intendedStart0 === null ? null : ((spec.intendedStart0 % n) + n) % n;
    const maxStart = circular ? n - 1 : n - spec.spanLength;
    for (let s = 0; s <= maxStart; s++) {
      if ((normIntended === null || s !== normIntended) && spec.matcher(fwdSearch, s)) {
        record(s, spec.spanLength, 1);
      }
    }
    for (let s = 0; s <= maxStart; s++) {
      if (spec.matcher(revSearch, s)) {
        const fwdStart0 = ((n - (s + spec.spanLength)) % n + n) % n;
        if (normIntended !== null && fwdStart0 === normIntended) continue;
        record(fwdStart0, spec.spanLength, -1);
      }
    }
  }
  return { spans, totalCount };
}

function competingSiteWarnings(
  competing: ReadonlyArray<{ start: number; end: number; strand: 1 | -1 }>,
  totalCount = competing.length,
): string[] {
  if (!totalCount || !competing.length) return [];
  const formatted = competing.slice(0, 4).map((site) =>
    `${site.start}–${site.end} (${site.strand === 1 ? "+" : "-"})`,
  ).join(", ");
  const extra = totalCount > 4 ? ` (+${totalCount - 4} more)` : "";
  const noun = totalCount === 1 ? "site" : "sites";
  return [
    `Competing template binding ${noun} at ${formatted}${extra}: mutagenic primers match an equivalent context elsewhere on the template and do not uniquely localize this edit.`,
  ];
}

function matchesWithinMismatches(
  haystack: string,
  start0: number,
  needle: string,
  maxMismatches: number,
): boolean {
  let mismatches = 0;
  for (let i = 0; i < needle.length; i++) {
    if (haystack.charCodeAt(start0 + i) !== needle.charCodeAt(i)) {
      if (++mismatches > maxMismatches) return false;
    }
  }
  return true;
}

function buildWarnings(
  stats: { tm: number; gc: number; annealingLength: number; mismatchBases: number; tmReason?: string },
  primerSequence: string,
): string[] {
  const w: string[] = [];
  if (stats.tmReason) {
    w.push(stats.tmReason);
  } else if (!isNaN(stats.tm)) {
    if (stats.tm < MIN_TM) {
      const currentLength = primerSequence.length;
      let targetLength: number | null = null;
      for (let length = currentLength + 1; length <= MAX_PRIMER_LEN; length++) {
        const annealingLength = stats.annealingLength + length - currentLength;
        const predictedTm = 81.5 + 0.41 * Math.round(stats.gc)
          - 675 / annealingLength - Math.round(stats.mismatchBases / annealingLength * 100);
        if (predictedTm >= MIN_TM) { targetLength = length; break; }
      }
      w.push(targetLength === null
        ? `Mutagenic Tm ${stats.tm.toFixed(1)} °C is below ${MIN_TM} °C. At the current GC, even ${MAX_PRIMER_LEN} nt may be too short; choose GC-richer flanks and recheck Tm.`
        : `Mutagenic Tm ${stats.tm.toFixed(1)} °C is below ${MIN_TM} °C. At the current GC, extend both arms to at least ${targetLength} nt total, then recheck Tm.`);
    }
  }
  if (stats.gc < MIN_GC) w.push(`GC ${stats.gc.toFixed(0)}% is below ${MIN_GC}%. Choose GC-richer flanks before ordering.`);
  if (stats.gc > MAX_GC) w.push(`GC ${stats.gc.toFixed(0)}% is above ${MAX_GC}%. Choose AT-richer flanks before ordering.`);
  if (!/[GC]$/i.test(primerSequence)) {
    w.push("3′ end does not terminate in G/C. Extend or shift the primer to finish on G/C.");
  }
  return w;
}

// ────────────────────────────────────────────────────────────────────────────
// Guards / validators
// ────────────────────────────────────────────────────────────────────────────

function guardTemplate(template: Plasmid): string {
  if (!template.sequence || template.sequence.length === 0) {
    throw new Error("No sequence attached to this plasmid.");
  }
  if (!Number.isSafeInteger(template.length) || template.length < 1) {
    throw new Error("Template length must be a positive safe integer.");
  }
  if (template.topology !== "linear" && template.topology !== "circular") {
    throw new Error('Template topology must be "linear" or "circular".');
  }
  if (template.sequence.length !== template.length) {
    throw new Error("Template sequence length must match the declared plasmid length.");
  }
  if (template.sequence.length < 30) {
    throw new Error(
      `Template is too short (${template.sequence.length} bp). SDM requires at least 30 bp.`,
    );
  }
  const upper = template.sequence.toUpperCase();
  const unresolved = upper.search(/[^ACGT]/);
  if (unresolved >= 0) {
    throw new Error(
      `SDM requires a fully resolved A/C/G/T template; found "${upper[unresolved]}" at position ${unresolved + 1}.`,
    );
  }
  return upper;
}

function guardRange(pos: number, seqLen: number, label: string): void {
  if (!Number.isInteger(pos) || pos < 1 || pos > seqLen) {
    throw new RangeError(
      `${label} (${pos}) is out of range [1, ${seqLen}].`,
    );
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Point mutation
// ────────────────────────────────────────────────────────────────────────────

function designPoint(
  seq: string,
  circular: boolean,
  mode: Extract<SdmMode, { kind: "point" }>,
): SdmPrimerResult {
  const { position, newBase } = mode;
  const seqLen = seq.length;
  guardRange(position, seqLen, "position");
  if (circular && seqLen < 2 * DEFAULT_FLANK + 1) {
    throw new RangeError(
      `Circular template is too short for distinct ${DEFAULT_FLANK}-bp flanks around a point mutation (minimum ${2 * DEFAULT_FLANK + 1} bp).`,
    );
  }

  const oldBase = seq[position - 1].toUpperCase() as "A" | "C" | "G" | "T";
  if (typeof newBase !== "string" || !/^[ACGT]$/i.test(newBase)) {
    throw new Error(`newBase "${String(newBase)}" must be one resolved A/C/G/T base.`);
  }
  const normalizedNewBase = newBase.toUpperCase() as "A" | "C" | "G" | "T";
  if (oldBase === normalizedNewBase) {
    throw new Error(
      `newBase "${normalizedNewBase}" is the same as the existing base "${oldBase}" at position ${position}.`,
    );
  }

  // 0-based mutation site index
  const mutIdx = position - 1;
  const flankStart = mutIdx - DEFAULT_FLANK; // 0-based inclusive
  const flankEnd = mutIdx + DEFAULT_FLANK;   // 0-based inclusive

  const leftFlank = extractSeq(seq, flankStart, mutIdx, circular);
  const rightFlank = extractSeq(seq, mutIdx + 1, flankEnd + 1, circular);

  let fwdSeq = (leftFlank + normalizedNewBase + rightFlank).toUpperCase();
  // zeroBasedEnd is flankEnd+1 (exclusive)
  fwdSeq = nudgeGcClamp(
    fwdSeq,
    seq,
    flankEnd + 1,
    circular,
    TARGET_PRIMER_LEN - 2,
    circular ? seqLen : Number.POSITIVE_INFINITY,
  );

  const revSeq = reverseComplement(fwdSeq);
  const fwdStats = computePrimerStats(fwdSeq, fwdSeq.length, 1);
  const revStats = computePrimerStats(revSeq, revSeq.length, 1);

  const label = `${oldBase}${position}${normalizedNewBase}`;
  const competing = findCompetingTemplateSites(seq, circular, [{
    intendedStart0: flankStart,
    spanLength: fwdSeq.length,
    matcher: (strandSeq, s) => matchesWithinMismatches(strandSeq, s, fwdSeq, 1),
  }]);
  const warnings = [
    ...buildWarnings(fwdStats, fwdSeq).map((w) => `Forward: ${w}`),
    ...buildWarnings(revStats, revSeq).map((w) => `Reverse: ${w}`),
    ...competingSiteWarnings(competing.spans, competing.totalCount),
  ];

  return {
    forward: { sequence: fwdSeq, tm: fwdStats.tm, gc: fwdStats.gc, length: fwdSeq.length },
    reverse: { sequence: revSeq, tm: revStats.tm, gc: revStats.gc, length: revSeq.length },
    templateBindingSpans: [templateBindingSpan(flankStart, fwdSeq.length, seqLen)],
    mutation: { ...mode, newBase: normalizedNewBase },
    label,
    warnings,
    ...(competing.spans.length ? { competingBindingSpans: competing.spans } : {}),
    changedPrimerRange: { start: leftFlank.length, end: leftFlank.length + 1 },
  };
}

function designCodonReplacement(
  seq: string,
  circular: boolean,
  mode: Extract<SdmMode, { kind: "replace" }>,
): SdmPrimerResult {
  const { position } = mode;
  const newCodon = mode.newCodon.toUpperCase();
  guardRange(position, seq.length, "position");
  if (position + 2 > seq.length || !/^[ACGT]{3}$/.test(newCodon)) {
    throw new Error("Codon replacement requires three resolved bases within the template.");
  }
  if (circular && seq.length < 2 * DEFAULT_FLANK + 3) {
    throw new RangeError(
      `Circular template is too short for distinct ${DEFAULT_FLANK}-bp flanks around a codon replacement (minimum ${2 * DEFAULT_FLANK + 3} bp).`,
    );
  }
  const oldCodon = seq.slice(position - 1, position + 2);
  const mismatches = [...newCodon].filter((base, index) => base !== oldCodon[index]).length;
  if (!mismatches) throw new Error("Replacement codon is already present.");
  const leftStart = position - 1 - DEFAULT_FLANK;
  const left = extractSeq(seq, leftStart, position - 1, circular);
  const right = extractSeq(seq, position + 2, position + 2 + DEFAULT_FLANK, circular);
  const forwardSequence = left + newCodon + right;
  const reverseSequence = reverseComplement(forwardSequence);
  const forward = computePrimerStats(forwardSequence, forwardSequence.length, mismatches);
  const reverse = computePrimerStats(reverseSequence, reverseSequence.length, mismatches);
  const competing = findCompetingTemplateSites(seq, circular, [{
    intendedStart0: leftStart,
    spanLength: forwardSequence.length,
    matcher: (strandSeq, s) => matchesWithinMismatches(strandSeq, s, forwardSequence, mismatches),
  }]);
  return {
    forward: { sequence: forwardSequence, tm: forward.tm, gc: forward.gc, length: forwardSequence.length },
    reverse: { sequence: reverseSequence, tm: reverse.tm, gc: reverse.gc, length: reverseSequence.length },
    templateBindingSpans: [templateBindingSpan(leftStart, forwardSequence.length, seq.length)],
    mutation: { ...mode, newCodon },
    label: `${oldCodon}${position}${newCodon}`,
    warnings: [
      ...buildWarnings(forward, forwardSequence).map((warning) => `Forward: ${warning}`),
      ...buildWarnings(reverse, reverseSequence).map((warning) => `Reverse: ${warning}`),
      ...competingSiteWarnings(competing.spans, competing.totalCount),
    ],
    ...(competing.spans.length ? { competingBindingSpans: competing.spans } : {}),
    changedPrimerRange: { start: left.length, end: left.length + 3 },
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Insertion
// ────────────────────────────────────────────────────────────────────────────

function designInsert(
  seq: string,
  circular: boolean,
  mode: Extract<SdmMode, { kind: "insert" }>,
): SdmPrimerResult {
  const { position, insertion } = mode;
  const seqLen = seq.length;
  guardRange(position, seqLen, "position");

  const upper = insertion.toUpperCase();
  if (upper.length === 0) throw new Error("Insertion sequence must not be empty.");
  if (upper.length > MAX_INSERTION_LEN) {
    throw new RangeError(
      `Insertion length ${upper.length} exceeds maximum of ${MAX_INSERTION_LEN} bp for SDM.`,
    );
  }
  if (!/^[ACGT]+$/.test(upper)) {
    throw new Error(`Insertion "${insertion}" must contain only resolved A/C/G/T bases.`);
  }

  // Keep total primer length <= MAX_PRIMER_LEN; shrink flanks symmetrically
  // for long insertions.
  const insLen = upper.length;
  const maxFlankTotal = MAX_PRIMER_LEN - insLen;
  const flank = Math.max(6, Math.floor(maxFlankTotal / 2));
  if (circular && seqLen < 2 * flank) {
    throw new RangeError(
      `Circular template is too short for two distinct ${flank}-bp insertion flanks (minimum ${2 * flank} bp).`,
    );
  }

  // Insert after `position`: left flank ends at position, right flank begins at position+1
  const mutIdx = position - 1; // 0-based position of last base before insertion
  const leftFlankStart = mutIdx - flank + 1;
  const rightFlankEnd = mutIdx + flank;    // 0-based inclusive

  const leftFlank = extractSeq(seq, leftFlankStart, mutIdx + 1, circular);
  const rightFlank = extractSeq(seq, mutIdx + 1, rightFlankEnd + 1, circular);

  let fwdSeq = (leftFlank + upper + rightFlank).toUpperCase();
  fwdSeq = nudgeGcClamp(
    fwdSeq,
    seq,
    rightFlankEnd + 1,
    circular,
    insLen + 10,
    circular ? Math.min(MAX_PRIMER_LEN, insLen + seqLen) : MAX_PRIMER_LEN,
  );

  const revSeq = reverseComplement(fwdSeq);
  const annealingLength = fwdSeq.length - insLen;
  const fwdStats = computePrimerStats(fwdSeq, annealingLength);
  const revStats = computePrimerStats(revSeq, annealingLength);

  const label = `insert ${upper} at ${position}`;
  const wtContext = leftFlank + fwdSeq.slice(leftFlank.length + insLen);
  const competing = findCompetingTemplateSites(seq, circular, [
    {
      intendedStart0: leftFlankStart,
      spanLength: wtContext.length,
      matcher: (strandSeq, s) => matchesWithinMismatches(strandSeq, s, wtContext, 0),
    },
    {
      intendedStart0: null,
      spanLength: fwdSeq.length,
      matcher: (strandSeq, s) => matchesWithinMismatches(strandSeq, s, fwdSeq, 0),
    },
  ]);
  const warnings = [
    ...buildWarnings(fwdStats, fwdSeq).map((w) => `Forward: ${w}`),
    ...buildWarnings(revStats, revSeq).map((w) => `Reverse: ${w}`),
    ...competingSiteWarnings(competing.spans, competing.totalCount),
  ];

  return {
    forward: { sequence: fwdSeq, tm: fwdStats.tm, gc: fwdStats.gc, length: fwdSeq.length },
    reverse: { sequence: revSeq, tm: revStats.tm, gc: revStats.gc, length: revSeq.length },
    templateBindingSpans: [templateBindingSpan(leftFlankStart, fwdSeq.length - insLen, seqLen)],
    mutation: { ...mode, insertion: upper },
    label,
    warnings,
    ...(competing.spans.length ? { competingBindingSpans: competing.spans } : {}),
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Deletion
// ────────────────────────────────────────────────────────────────────────────

function guardDeletion(start: number, end: number, seqLen: number, circular: boolean): number {
  guardRange(start, seqLen, "start");
  guardRange(end, seqLen, "end");
  if (end < start && !circular) {
    throw new RangeError("A linear template cannot delete across the origin; choose start <= end, or use a circular template.");
  }
  const delLen = end >= start ? end - start + 1 : seqLen - start + 1 + end;
  if (delLen > 20) {
    throw new RangeError(`Deletion length ${delLen} exceeds maximum of 20 bp for SDM.`);
  }
  if (circular && seqLen - delLen < 2 * DEFAULT_FLANK) {
    throw new RangeError(
      `Circular template has only ${seqLen - delLen} non-deleted bases; ${2 * DEFAULT_FLANK} distinct flank bases are required.`,
    );
  }
  return delLen;
}

function designDelete(
  seq: string,
  circular: boolean,
  mode: Extract<SdmMode, { kind: "delete" }>,
): SdmPrimerResult {
  const { start, end } = mode;
  const seqLen = seq.length;
  const delLen = guardDeletion(start, end, seqLen, circular);

  // Left flank: ends just before `start`; right flank: begins just after `end`
  const leftFlankStart = start - 1 - DEFAULT_FLANK; // 0-based
  const rightFlankEnd = end - 1 + DEFAULT_FLANK;    // 0-based inclusive

  const leftFlank = extractSeq(seq, leftFlankStart, start - 1, circular);
  const rightFlank = extractSeq(seq, end, rightFlankEnd + 1, circular);

  let fwdSeq = (leftFlank + rightFlank).toUpperCase();
  fwdSeq = nudgeGcClamp(
    fwdSeq,
    seq,
    rightFlankEnd + 1,
    circular,
    TARGET_PRIMER_LEN - 2,
    circular ? seqLen - delLen : Number.POSITIVE_INFINITY,
  );

  const revSeq = reverseComplement(fwdSeq);
  const fwdStats = computePrimerStats(fwdSeq);
  const revStats = computePrimerStats(revSeq);

  const label = `delete ${start}-${end}`;
  const rightArm = fwdSeq.slice(leftFlank.length);
  const fullSpanLen = leftFlank.length + delLen + rightArm.length;
  const competing = findCompetingTemplateSites(seq, circular, [
    {
      intendedStart0: leftFlankStart,
      spanLength: fullSpanLen,
      matcher: (strandSeq, s) =>
        matchesWithinMismatches(strandSeq, s, leftFlank, 0)
        && matchesWithinMismatches(strandSeq, s + leftFlank.length + delLen, rightArm, 0),
    },
    {
      intendedStart0: null,
      spanLength: fwdSeq.length,
      matcher: (strandSeq, s) => matchesWithinMismatches(strandSeq, s, fwdSeq, 0),
    },
  ]);
  const warnings = [
    ...buildWarnings(fwdStats, fwdSeq).map((w) => `Forward: ${w}`),
    ...buildWarnings(revStats, revSeq).map((w) => `Reverse: ${w}`),
    ...competingSiteWarnings(competing.spans, competing.totalCount),
  ];

  return {
    forward: { sequence: fwdSeq, tm: fwdStats.tm, gc: fwdStats.gc, length: fwdSeq.length },
    reverse: { sequence: revSeq, tm: revStats.tm, gc: revStats.gc, length: revSeq.length },
    templateBindingSpans: [
      templateBindingSpan(leftFlankStart, leftFlank.length, seqLen),
      templateBindingSpan(end, fwdSeq.length - leftFlank.length, seqLen),
    ],
    mutation: mode,
    label,
    warnings,
    ...(competing.spans.length ? { competingBindingSpans: competing.spans } : {}),
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Main export
// ────────────────────────────────────────────────────────────────────────────

/**
 * Design overlapping mutagenic SDM primers for a given mutation on a plasmid.
 *
 * @throws Error  if the template has no sequence, is too short, or coordinates
 *                are out of range.
 */
export function designSdmPrimers(
  template: Plasmid,
  mutation: SdmMode,
): SdmPrimerResult {
  const seq = guardTemplate(template);
  const circular = template.topology === "circular";

  if (mutation == null || typeof mutation !== "object") {
    throw new Error("SDM mutation must be an object.");
  }

  switch (mutation.kind) {
    case "point":  return designPoint(seq, circular, mutation);
    case "replace": return designCodonReplacement(seq, circular, mutation);
    case "insert": return designInsert(seq, circular, mutation);
    case "delete": return designDelete(seq, circular, mutation);
    default: throw new Error(`Unknown SDM mutation kind: ${String((mutation as { kind?: unknown }).kind)}.`);
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Mutant product
// ────────────────────────────────────────────────────────────────────────────

/**
 * The plasmid that the mutagenic primers produce, using the same circular
 * interval remapper as the sequence editor.
 */
export function applySdmMutation(template: Plasmid, mutation: SdmMode, name?: string): Plasmid {
  // This Plasmid-only result has no place to disclose dropped joined records.
  assertNoMultipartTransform(template);
  const seq = guardTemplate(template).toUpperCase();
  let request: SequenceEditRequest;
  switch (mutation.kind) {
    case "point": {
      guardRange(mutation.position, seq.length, "position");
      if (!/^[ACGT]$/i.test(mutation.newBase)) throw new Error("New base must be A, C, G, or T.");
      request = { intent: "replace", absStart: mutation.position, absEnd: mutation.position, replacement: mutation.newBase };
      break;
    }
    case "replace": {
      guardRange(mutation.position, seq.length, "position");
      const codon = mutation.newCodon.toUpperCase();
      if (mutation.position + 2 > seq.length || !/^[ACGT]{3}$/.test(codon)) {
        throw new Error("Codon replacement requires three resolved bases within the template.");
      }
      request = { intent: "replace", absStart: mutation.position, absEnd: mutation.position + 2, replacement: codon };
      break;
    }
    case "insert": {
      guardRange(mutation.position, seq.length, "position");
      const insertion = mutation.insertion.toUpperCase();
      if (!/^[ACGT]+$/.test(insertion)) throw new Error("Insertion must contain only resolved A/C/G/T bases.");
      request = { intent: "insert-after", absStart: mutation.position, absEnd: mutation.position, replacement: insertion };
      break;
    }
    case "delete": {
      const { start, end } = mutation;
      guardDeletion(start, end, seq.length, template.topology === "circular");
      request = { intent: "delete", absStart: start, absEnd: end };
      break;
    }
    default:
      throw new Error(`Unknown SDM mutation kind: ${String((mutation as { kind?: unknown }).kind)}.`);
  }

  const preview = previewSequenceEdit({ ...template, sequence: seq }, request);
  const product = preview.nextPlasmid;
  const changesByIndex = new Map(preview.featureChanges
    .filter((entry) => entry.nextIndex !== null)
    .map((entry) => [entry.nextIndex, entry]));
  const features = product.features.map((feature, index) => {
    const change = changesByIndex.get(index);
    if (!change || feature.type.toUpperCase() !== "CDS") return feature;
    const oldDna = codingSequence(seq, change.originalFeature, template.topology);
    const newDna = codingSequence(product.sequence!, feature, product.topology);
    if (oldDna === newDna) return feature;
    return updateCdsQualifiers(feature, product.sequence!, product.topology, mutation, change.originalFeature);
  });

  // A mutant is a new construct: it must not inherit the template's stable id.
  const mutant: Plasmid = {
    name: name ?? template.name,
    length: product.length,
    topology: template.topology,
    features,
    sequence: product.sequence,
  };
  // Bound claims check themselves against their import binding. Unbound
  // legacy claims are rechecked only on features the mutation moved or
  // rewrote; features it did not reach carry them over exactly.
  return {
    ...mutant,
    features: features.map((feature, index) =>
      changesByIndex.get(index)?.changed || genBankClaimRequiresRecheck(feature)
        ? sanitizeRetainedGenBankTranslation(mutant, feature)
        : feature),
  };
}

function codingSequence(sequence: string, feature: Feature, topology: Plasmid["topology"]): string {
  const bases = feature.start <= feature.end
    ? sequence.slice(feature.start - 1, feature.end)
    : topology === "circular"
      ? sequence.slice(feature.start - 1) + sequence.slice(0, feature.end)
      : "";
  return feature.strand === -1 ? reverseComplement(bases) : bases;
}

function updateCdsQualifiers(
  feature: Feature,
  sequence: string,
  topology: Plasmid["topology"],
  mutation: SdmMode,
  original: Feature,
): Feature {
  const notes = (feature.notes ?? "").split(/\r?\n/);
  let frameQualifiers: Map<string, string> | undefined;
  try {
    frameQualifiers = readCdsFrameQualifiers(feature.notes);
  } catch { /* Ambiguous or malformed coding metadata cannot support a derived protein. */ }
  const originalFivePrime = original.strand === -1 ? original.end : original.start;
  const lostFivePrime = mutation.kind === "delete"
    && (mutation.start <= mutation.end
      ? originalFivePrime >= mutation.start && originalFivePrime <= mutation.end
      : originalFivePrime >= mutation.start || originalFivePrime <= mutation.end);
  const partial = genBankPartialEnds({ name: "SDM coding context", sequence, length: sequence.length, topology, features: [feature] }, feature);
  // Check both sides of preview sanitation, including exceptions archived by an earlier edit.
  const unsupported = lostFivePrime
    || partial.unknown
    || unsupportedGenBankCdsQualifier(original.notes)
    || unsupportedGenBankCdsQualifier(feature.notes)
    || feature.strand === 0
    || !frameQualifiers
    || /\[GenBank (?:multipart )?location:\s*(?:join|order)\s*\(/i.test(feature.notes ?? "");
  const frame = Number(frameQualifiers?.get("codon_start") ?? 1);
  let protein: string | undefined;
  if (!unsupported && (frame === 1 || frame === 2 || frame === 3)) {
    try {
      const code = getGeneticCode(frameQualifiers?.get("transl_table") ?? DEFAULT_SDM_GENETIC_CODE_ID);
      const dna = codingSequence(sequence, feature, topology).slice(frame - 1);
      if (dna.length >= 3 && /^[ACGT]+$/.test(dna)
        && (partial.partial3 || dna.length % 3 === 0)
        && (partial.partial5 || frame !== 1 || isStartCodon(dna.slice(0, 3), code.id))) {
        const rawTranslated = translateWithGeneticCode(dna, { geneticCodeId: code.id });
        const translated = rawTranslated.replace(/\*$/, "");
        if ((partial.partial3 || rawTranslated.endsWith("*")) && translated && !translated.includes("*")) {
          protein = !partial.partial5 && frame === 1
            ? `M${translated.slice(1)}` : translated;
        }
      }
    } catch { /* Unsupported genetic code: invalidate the old protein. */ }
  }
  const derived = new Set(["translation", "protein_id", "transl_except", "exception"]);
  if (lostFivePrime) derived.add("codon_start");
  const kept: string[] = [];
  const provenance: string[] = [];
  // Sequence-edit previews already invalidate stale protein claims. Recover
  // the original value from the source feature for SDM's provenance trail,
  // without restoring it as a current /translation qualifier.
  if (!genBankQualifiersFromNotes(feature.notes).some(([key]) => key.toLowerCase() === "translation")) {
    for (const [key, value] of genBankQualifiersFromNotes(original.notes)) {
      if (key.toLowerCase() === "translation") provenance.push(`SDM source /translation: ${value}`);
    }
  }
  for (const line of notes) {
    const pair = qualifierFromLine(line);
    const key = pair?.[0].toLowerCase();
    if (pair && key && derived.has(key)) {
      provenance.push(`SDM source /${key}: ${pair[1]}`);
      continue;
    }
    if (pair && (key === "codon_start" || key === "transl_table")) {
      kept.push(`[GenBank qualifier: ${JSON.stringify(pair)}]`);
      continue;
    }
    if (!line) continue;
    kept.push(line);
  }
  if (protein !== undefined) {
    // A missing GenBank transl_table means table 1 to readers, while SDM
    // deliberately uses bacterial table 11 for unqualified CDS features.
    if (!frameQualifiers?.has("transl_table")) {
      kept.push(`[GenBank qualifier: ${JSON.stringify(["transl_table", String(DEFAULT_SDM_GENETIC_CODE_ID)])}]`);
    }
    kept.push(`[GenBank qualifier: ${JSON.stringify(["translation", protein])}]`);
  }
  if (feature.uniprot) provenance.push(`SDM source UniProt accession: ${feature.uniprot}`);
  return { ...feature, uniprot: undefined, notes: [...kept, ...provenance].join("\n") || undefined };
}
