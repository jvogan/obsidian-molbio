/**
 * dna-end.ts - Typed fragment-end chemistry for cloning workflows.
 *
 * A fragment end carries its polarity and overhang so ligation, PCR, Gibson and
 * Golden Gate steps can check that two ends fit. A digest that names only an enzyme
 * for each end converts with the helpers below.
 */

import { findEnzyme, type Enzyme } from "./restrict";
import { dnaIupacBaseMask, isDnaIupacSequence } from "./iupac-match";

export type DnaEndKind = "sticky-5" | "sticky-3" | "blunt" | "unknown";
export type DnaEndSide = "left" | "right";

export interface DnaEnd {
  kind: DnaEndKind;
  side: DnaEndSide;
  overhangSequence?: string;
  /** Raw normalized IUPAC overhang pattern when unresolved ambiguity codes were supplied. */
  overhangPattern?: string;
  overhangLength?: number;
  enzymeName?: string;
  enzymeFamily?: string;
  cutCoordinate?: number;
  phosphorylated?: boolean;
  sourceStepId?: string;
}

export interface LegacyDigestEndLabels {
  endEnzymes?: {
    fivePrime?: string | null;
    threePrime?: string | null;
  };
}

export interface DnaEndPair {
  leftEnd: DnaEnd;
  rightEnd: DnaEnd;
}

export function makeBluntEnd(side: DnaEndSide, sourceStepId?: string): DnaEnd {
  return { kind: "blunt", side, overhangLength: 0, phosphorylated: true, sourceStepId };
}

export function makeUnknownEnd(side: DnaEndSide, sourceStepId?: string): DnaEnd {
  return { kind: "unknown", side, sourceStepId };
}

export function dnaEndFromLegacyEnzyme(side: DnaEndSide, enzymeName: string | null | undefined, sourceStepId?: string): DnaEnd {
  if (!enzymeName) return makeUnknownEnd(side, sourceStepId);
  return { kind: "unknown", side, enzymeName, sourceStepId };
}

export function dnaEndFromEnzyme(
  side: DnaEndSide,
  enzyme: Enzyme,
  opts: { cutCoordinate?: number; overhangSequence?: string; sourceStepId?: string } = {},
): DnaEnd {
  const overhangLength = Math.abs(enzyme.overhang);
  const kind: DnaEndKind = enzyme.overhang > 0 ? "sticky-5" : enzyme.overhang < 0 ? "sticky-3" : "blunt";
  const overhangSequence = normalizeOverhang(opts.overhangSequence);
  const overhangPattern = overhangSequence ? undefined : normalizeOverhangPattern(opts.overhangSequence);
  return {
    kind,
    side,
    overhangLength,
    overhangSequence,
    ...(overhangPattern ? { overhangPattern } : {}),
    enzymeName: enzyme.name,
    enzymeFamily: enzyme.typeIIs ? "Type IIS" : "Type II",
    cutCoordinate: opts.cutCoordinate,
    phosphorylated: true,
    sourceStepId: opts.sourceStepId,
  };
}

export function dnaEndsFromDigestFragment(fragment: LegacyDigestEndLabels, sourceStepId?: string): DnaEndPair {
  return {
    leftEnd: dnaEndFromLegacyEnzyme("left", fragment.endEnzymes?.fivePrime, sourceStepId),
    rightEnd: dnaEndFromLegacyEnzyme("right", fragment.endEnzymes?.threePrime, sourceStepId),
  };
}

export function dnaEndsCompatible(left: DnaEnd, right: DnaEnd): boolean {
  return dnaEndsCompatibleWithReason(left, right).compatible;
}

/**
 * Discriminated-union result describing whether two DNA ends are compatible
 * AND, when they're not, why. The `dnaEndsCompatible` boolean cannot
 * distinguish "unknown chemistry" from a confirmed mismatch — callers that
 * need actionable diagnostics (UI errors, ligation problems, workflow guards)
 * should prefer this function.
 */
export type DnaEndCompatibility =
  | { compatible: true }
  | {
      compatible: false;
      reason: "unknown-end" | "kind-mismatch" | "overhang-mismatch";
    };

/**
 * Sibling of `dnaEndsCompatible` that returns a discriminated union instead
 * of a bool, so callers can tell apart:
 *   - "unknown-end"        — at least one end has `kind: "unknown"` (an
 *                            enzyme label without resolved chemistry, etc.)
 *   - "kind-mismatch"      — sticky-5 vs sticky-3, sticky vs blunt, etc.
 *   - "overhang-mismatch"  — same kind but different overhang sequence or
 *                            length (or, for ends without overhang
 *                            sequences, a different enzyme name).
 *
 * `dnaEndsCompatible` returns the same answer as a boolean.
 */
export function dnaEndsCompatibleWithReason(left: DnaEnd, right: DnaEnd): DnaEndCompatibility {
  if (left.kind === "unknown" || right.kind === "unknown") {
    return { compatible: false, reason: "unknown-end" };
  }
  if (left.kind === "blunt" || right.kind === "blunt") {
    if (left.kind === "blunt" && right.kind === "blunt") return { compatible: true };
    return { compatible: false, reason: "kind-mismatch" };
  }
  if (left.kind !== right.kind) {
    return { compatible: false, reason: "kind-mismatch" };
  }
  if (left.overhangLength !== right.overhangLength) {
    return { compatible: false, reason: "overhang-mismatch" };
  }
  const leftHasRaw = Boolean(left.overhangSequence?.trim() || left.overhangPattern?.trim());
  const rightHasRaw = Boolean(right.overhangSequence?.trim() || right.overhangPattern?.trim());
  const leftResolved = normalizeOverhang(left.overhangSequence) ?? (leftHasRaw ? undefined : canonicalFixedEnzymeOverhang(left));
  const rightResolved = normalizeOverhang(right.overhangSequence) ?? (rightHasRaw ? undefined : canonicalFixedEnzymeOverhang(right));
  const leftPattern = leftResolved ?? normalizeOverhangPattern(left.overhangSequence) ?? normalizeOverhangPattern(left.overhangPattern);
  const rightPattern = rightResolved ?? normalizeOverhangPattern(right.overhangSequence) ?? normalizeOverhangPattern(right.overhangPattern);

  if (!leftResolved || !rightResolved) {
    if (leftPattern && rightPattern) {
      if (!iupacOverhangsCanMatch(leftPattern, rightPattern)) {
        return { compatible: false, reason: "overhang-mismatch" };
      }
      return { compatible: false, reason: "unknown-end" };
    }
    if (leftHasRaw || rightHasRaw || isTypeIIsEnd(left) || isTypeIIsEnd(right) || hasVariableOverhang(left) || hasVariableOverhang(right)) {
      return { compatible: false, reason: "unknown-end" };
    }
    if (!!left.enzymeName && left.enzymeName === right.enzymeName) {
      return { compatible: true };
    }
    return { compatible: false, reason: "overhang-mismatch" };
  }
  if (leftResolved === rightResolved) return { compatible: true };
  return { compatible: false, reason: "overhang-mismatch" };
}

/**
 * Derive known enzyme chemistry from the registry rather than trusting the
 * optional caller annotation. This prevents a known Type IIS enzyme such as
 * BsaI from falling through to same-label compatibility when its observed
 * cohesive-end sequence is absent. Unknown custom enzymes may still declare
 * their family explicitly.
 */
function isTypeIIsEnd(end: DnaEnd): boolean {
  const known = end.enzymeName ? findEnzyme(end.enzymeName) : null;
  if (known) return known.typeIIs !== undefined;
  return end.enzymeFamily?.trim().toLowerCase() === "type iis";
}

function canonicalFixedEnzymeOverhang(end: DnaEnd): string | undefined {
  const known = end.enzymeName ? findEnzyme(end.enzymeName) : null;
  if (!known || known.typeIIs !== undefined || known.overhang === 0) return undefined;
  const L = known.recognition.length;
  const k = Math.abs(known.overhang);
  let slice: string | null = null;
  if (known.cutGeometry) {
    const start = Math.min(known.cutGeometry.topCutOffset, known.cutGeometry.bottomCutOffset);
    const endPos = Math.max(known.cutGeometry.topCutOffset, known.cutGeometry.bottomCutOffset);
    if (start >= 0 && endPos <= L && endPos - start === k) {
      slice = known.recognition.slice(start, endPos);
    }
  } else if ((L - k) % 2 === 0) {
    const start = (L - k) / 2;
    slice = known.recognition.slice(start, start + k);
  }
  return slice && /^[ACGT]+$/i.test(slice) ? slice.toUpperCase() : undefined;
}

function hasVariableOverhang(end: DnaEnd): boolean {
  const known = end.enzymeName ? findEnzyme(end.enzymeName) : null;
  if (!known) return true;
  if (known.typeIIs !== undefined) return true;
  if (known.overhang === 0) return false;
  return canonicalFixedEnzymeOverhang(end) === undefined;
}

function iupacOverhangsCanMatch(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const maskA = dnaIupacBaseMask(a[i]) ?? 0;
    const maskB = dnaIupacBaseMask(b[i]) ?? 0;
    if ((maskA & maskB) === 0) return false;
  }
  return true;
}

function normalizeOverhang(value: string | undefined): string | undefined {
  const normalized = String(value ?? "").trim().toUpperCase().replace(/U/g, "T");
  // Compatibility is a claim about exact cohesive-end chemistry. An N is not
  // an observed base and must not compare equal to another unresolved N.
  return /^[ACGT]+$/.test(normalized) ? normalized : undefined;
}

function normalizeOverhangPattern(value: string | undefined): string | undefined {
  const normalized = String(value ?? "").trim().toUpperCase().replace(/U/g, "T");
  return normalized.length > 0 && isDnaIupacSequence(normalized) ? normalized : undefined;
}
