/**
 * dna-end.ts - Typed fragment-end chemistry for cloning workflows.
 *
 * A fragment end carries its polarity and overhang so ligation, PCR, Gibson and
 * Golden Gate steps can check that two ends fit. A digest that names only an enzyme
 * for each end converts with the helpers below.
 */

import { findEnzyme, type Enzyme } from "./restrict";

export type DnaEndKind = "sticky-5" | "sticky-3" | "blunt" | "unknown";
export type DnaEndSide = "left" | "right";

export interface DnaEnd {
  kind: DnaEndKind;
  side: DnaEndSide;
  overhangSequence?: string;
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
  return {
    kind,
    side,
    overhangLength,
    overhangSequence: normalizeOverhang(opts.overhangSequence),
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
  if (left.kind === "unknown" || right.kind === "unknown") return false;
  if (left.kind === "blunt" || right.kind === "blunt") return left.kind === "blunt" && right.kind === "blunt";
  if (left.kind !== right.kind) return false;
  if (left.overhangLength !== right.overhangLength) return false;
  if (!left.overhangSequence || !right.overhangSequence) {
    // A Type IIS enzyme does not determine the sticky-end sequence: the
    // flanking substrate bases do. Two BsaI (etc.) ends therefore cannot be
    // called compatible from the enzyme label alone.
    if (isTypeIIsEnd(left) || isTypeIIsEnd(right)) {
      return false;
    }
    return !!left.enzymeName && left.enzymeName === right.enzymeName;
  }
  return left.overhangSequence === right.overhangSequence;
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
  if (!left.overhangSequence || !right.overhangSequence) {
    if (isTypeIIsEnd(left) || isTypeIIsEnd(right)) {
      return { compatible: false, reason: "unknown-end" };
    }
    if (!!left.enzymeName && left.enzymeName === right.enzymeName) {
      return { compatible: true };
    }
    return { compatible: false, reason: "overhang-mismatch" };
  }
  if (left.overhangSequence === right.overhangSequence) return { compatible: true };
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

function normalizeOverhang(value: string | undefined): string | undefined {
  const normalized = String(value ?? "").trim().toUpperCase().replace(/U/g, "T");
  // Compatibility is a claim about exact cohesive-end chemistry. An N is not
  // an observed base and must not compare equal to another unresolved N.
  return /^[ACGT]+$/.test(normalized) ? normalized : undefined;
}
