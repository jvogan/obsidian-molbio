import { MULTIPART_TRANSFORM_REFUSAL } from "./multipart-guard";
/**
 * ligate.ts — In-silico ligation (restriction cloning) simulator.
 *
 * Given a backbone fragment and an insert fragment (both produced by
 * simulateDigest), this module checks overhang compatibility at the two
 * junctions and, when compatible, builds the resulting circular construct
 * by concatenating the sequences and remapping features.
 *
 * Zero imports from obsidian or DOM — pure logic, unit-testable in Node.
 *
 * ### Overhang model
 *
 * Modern DigestFragments also carry `endDetails`, including end polarity and
 * the actual observed overhang sequence when the source sequence is known. Two
 * ends are compatible when their detailed chemistry matches: blunt with blunt,
 * or same sticky-end polarity/length/sequence. Legacy fragments that only carry
 * `endEnzymes` still fall back to same-enzyme behavior, with a null end
 * accepted against a registered blunt cutter.
 *
 * For a directional cloning event the two junctions are:
 *   Junction 1: backbone.threePrime meets insert.fivePrime
 *   Junction 2: insert.threePrime meets backbone.fivePrime
 *
 * ### Sequence concatenation
 *
 * DigestFragment.sequence places the 5' overhang at the START of each
 * fragment (the downstream fragment "owns" the overhang). The upstream
 * fragment ends at its cutPos (the base just before the nick). Therefore:
 *
 *   upstream  ends with: ...G        (EcoRI cutPos — the G before AATT)
 *   downstream starts with: AATTC... (the 5' overhang + rest of recognition)
 *   concatenated: ...GAATTC...       = exactly ONE restriction site ✓
 *
 * No trimming is required. Simple string concatenation (backbone.sequence +
 * insert.sequence) correctly reconstitutes the recognition site at both
 * junctions because the overhang is encoded only once, at the 5' end of
 * the downstream fragment.
 */

import type { Plasmid, Feature } from "./types";
import { sanitizeRetainedGenBankTranslations } from "./genbank-qualifiers";
import { combinedDigestEndDetail, type DigestEndDetail, type DigestFragment } from "./digest";
import { findEnzyme } from "./restrict";
import { clipCdsReadingFrame, reverseComplement } from "./bio";
import { dnaIupacBaseMask } from "./iupac-match";
import { clippedName, coalesceFragmentFeatures } from "./fragment-features";
import { createMolBioId } from "./identity";
import { isFiniteInteger, positiveModulo, wrapBase1 } from "./coordinates";

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export interface LigationInput {
  backbone: DigestFragment;
  insert: DigestFragment;
  backbonePlasmid: Plasmid;
  insertPlasmid: Plasmid;
  /** Bound source-note paths, when known by the caller; copied IDs are not identity. */
  backboneSourcePath?: string;
  insertSourcePath?: string;
  /** Name for the new construct. */
  outputName: string;
  /**
   * "forward" and "reverse" place the insert only that way round. "auto"
   * (the default) tries forward and falls back to the reversed insert only
   * when a forward junction is incompatible.
   */
  insertOrientation?: "auto" | "forward" | "reverse";
}

export interface LigationResult {
  ok: boolean;
  error?: string;
  /**
   * Structured diagnostics describing why a ligation failed (or why a
   * successful result is risky). Always present; empty array when no
   * actionable problems were detected. Limited to 3 entries to keep the
   * UI Notice short. See `LigationProblem` for the available kinds.
   */
  problems: LigationProblem[];
  plasmid?: Plasmid;
  junctions: JunctionInfo[];
  /** Orientation actually used when a construct was assembled. */
  insertOrientation?: "forward" | "reverse";
  /**
   * Bounded source identity for callers that persist a derivative note. This
   * deliberately contains names and stable IDs only; the full source records
   * remain the caller's responsibility and are not copied into the pure
   * operation result.
   */
  provenance?: LigationProvenance;
}

export interface LigationProvenance {
  backbone: { name: string; id?: string };
  insert: { name: string; id?: string };
}

/**
 * One structured complaint produced by the ligation validator. Each entry
 * identifies which junction or fragment is at fault, what kind of failure
 * occurred, and observed end chemistry so the UI can render an actionable
 * message ("Fragment A (EcoRI/BamHI) cannot ligate with Fragment B …").
 */
export interface LigationProblem {
  /** Discriminator for downstream formatters. */
  kind:
    | "end-mismatch"
    | "blunt-sticky-mix"
    | "self-ligation-risk"
    | "unknown-end";
  /** Which junction (1 or 2) this problem refers to. */
  junction: 1 | 2;
  /** Human label for the upstream side of the junction. */
  fragmentA: "backbone" | "insert";
  /** Human label for the downstream side of the junction. */
  fragmentB: "backbone" | "insert";
  /** End enzyme on the upstream (3') side, or null when blunt. */
  enzymeA: string | null;
  /** End enzyme on the downstream (5') side, or null when blunt. */
  enzymeB: string | null;
  /** Observed top-strand overhang at the upstream end (5'→3'), if known. */
  observedEndsA?: string;
  /** Observed top-strand overhang at the downstream end (5'→3'), if known. */
  observedEndsB?: string;
  /** Pre-formatted single-line explanation suitable for a UI Notice. */
  message: string;
  /** One-sentence remediation hint (what to try next). */
  hint?: string;
}

export interface JunctionInfo {
  /** 1-based position of the last base before this junction in the new construct.
   *  For the circularization junction (j2), this equals `newLength` (the seam
   *  between the last base and position 1). */
  position: number;
  /** Enzyme that created the 5' side at this junction. */
  enzyme5: string | null;
  /** Enzyme that created the 3' side at this junction. */
  enzyme3: string | null;
  type: "compatible" | "blunt" | "incompatible";
}

// ────────────────────────────────────────────────────────────────────────────
// Junction compatibility helpers
// ────────────────────────────────────────────────────────────────────────────

function classifyJunction(
  enzyme3: string | null,
  enzyme5: string | null,
  detail3?: DigestEndDetail | null,
  detail5?: DigestEndDetail | null,
): JunctionInfo["type"] {
  const detailedType = classifyDetailedJunction(detail3, detail5);
  if (detailedType) return detailedType;
  if (enzyme3 === null && enzyme5 === null) return "blunt";
  // PCR products and other manually supplied fragments conventionally carry
  // null end labels without detailed chemistry. Treat that unlabelled end as
  // blunt only when the opposing end is independently proven blunt. This
  // keeps a named sticky cutter incompatible with an unlabelled PCR end while
  // allowing a real blunt digest (for example SmaI) to accept the handoff.
  if (
    (enzyme3 === null && detail3 == null && endActsBlunt(enzyme5, detail5))
    || (enzyme5 === null && detail5 == null && endActsBlunt(enzyme3, detail3))
  ) {
    return "blunt";
  }
  if (
    enzyme3 !== null
    && enzyme5 !== null
    && enzyme3 === enzyme5
    && !enzymeHasVariableOverhang(enzyme3, detail3)
    && !enzymeHasVariableOverhang(enzyme5, detail5)
  ) {
    return "compatible";
  }
  return "incompatible";
}

function classifyDetailedJunction(
  detail3?: DigestEndDetail | null,
  detail5?: DigestEndDetail | null,
): JunctionInfo["type"] | null {
  if (validateLigationEndDetail(detail3) || validateLigationEndDetail(detail5)) {
    return "incompatible";
  }
  const details3 = digestEndDetailOptions(detail3);
  const details5 = digestEndDetailOptions(detail5);
  if (details3.length === 0 || details5.length === 0) return null;
  for (const end3 of details3) {
    for (const end5 of details5) {
      if (digestEndDetailsCompatible(end3, end5)) {
        return digestEndIsBlunt(end3) && digestEndIsBlunt(end5) ? "blunt" : "compatible";
      }
    }
  }
  return "incompatible";
}

function digestEndDetailOptions(detail?: DigestEndDetail | null): DigestEndDetail[] {
  if (!detail) return [];
  return detail.coincidentDetails?.length ? detail.coincidentDetails : [detail];
}

function digestEndIsBlunt(detail: DigestEndDetail): boolean {
  return detail.overhangLength === 0 || detail.overhangKind === "blunt";
}

function digestEndTopStrandOverhang(detail: DigestEndDetail): string | undefined {
  // Type IIS details without topStrandOverhang record only the protruding strand
  // without specifying strand orientation, so never mix them into top-strand math.
  const raw = detail.topStrandOverhang ?? (isTypeIIsEndDetail(detail) ? undefined : detail.overhangSequence);
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toUpperCase().replace(/U/g, "T");
  return normalized.length > 0 ? normalized : undefined;
}

function canonicalFixedEnzymeOverhang(enzymeName: string | null | undefined, detail?: DigestEndDetail | null): string | undefined {
  if (detail && isTypeIIsEndDetail(detail)) return undefined;
  const enzyme = enzymeName ? findEnzyme(enzymeName) : null;
  if (!enzyme || enzyme.typeIIs != null || enzyme.overhang === 0) return undefined;
  const L = enzyme.recognition.length;
  const k = Math.abs(enzyme.overhang);
  let slice: string | null = null;
  if (enzyme.cutGeometry) {
    const start = Math.min(enzyme.cutGeometry.topCutOffset, enzyme.cutGeometry.bottomCutOffset);
    const end = Math.max(enzyme.cutGeometry.topCutOffset, enzyme.cutGeometry.bottomCutOffset);
    if (start >= 0 && end <= L && end - start === k) {
      slice = enzyme.recognition.slice(start, end);
    }
  } else {
    slice = overhangSequenceFor(enzyme.recognition, enzyme.overhang);
  }
  return slice && /^[ACGT]+$/i.test(slice) ? slice.toUpperCase() : undefined;
}

function isResolvedAcgtOverhang(value: string | undefined): value is string {
  return !!value && /^[ACGT]+$/.test(value);
}

function overhangPatternsDisjoint(a: string, b: string): boolean {
  if (a.length !== b.length) return true;
  for (let i = 0; i < a.length; i++) {
    const maskA = dnaIupacBaseMask(a[i]) ?? 0;
    const maskB = dnaIupacBaseMask(b[i]) ?? 0;
    if ((maskA & maskB) === 0) return true;
  }
  return false;
}

function enzymeHasVariableOverhang(enzymeName: string | null | undefined, detail?: DigestEndDetail | null): boolean {
  if (detail && isTypeIIsEndDetail(detail)) return true;
  const enzyme = enzymeName ? findEnzyme(enzymeName) : null;
  if (!enzyme) return true;
  if (enzyme.typeIIs != null) return true;
  if (enzyme.overhang === 0) return false;
  return canonicalFixedEnzymeOverhang(enzymeName, detail) === undefined;
}

function digestEndDetailsCompatible(a: DigestEndDetail, b: DigestEndDetail): boolean {
  const aBlunt = digestEndIsBlunt(a);
  const bBlunt = digestEndIsBlunt(b);
  if (aBlunt || bBlunt) return aBlunt && bBlunt;
  if (a.overhangKind !== b.overhangKind) return false;
  if (a.overhangLength !== b.overhangLength) return false;
  const seqA = digestEndTopStrandOverhang(a) ?? canonicalFixedEnzymeOverhang(a.enzyme, a);
  const seqB = digestEndTopStrandOverhang(b) ?? canonicalFixedEnzymeOverhang(b.enzyme, b);
  // Compare physical top-strand stagger sequences when observed or fixed by a
  // registered non-degenerate enzyme. Unresolved IUPAC bases cannot certify
  // unconditional compatibility, and variable or unregistered enzymes never
  // fall back to label equality alone.
  if (seqA || seqB) {
    return isResolvedAcgtOverhang(seqA) && isResolvedAcgtOverhang(seqB) && seqA === seqB;
  }
  if (enzymeHasVariableOverhang(a.enzyme, a) || enzymeHasVariableOverhang(b.enzyme, b)) {
    return false;
  }
  return a.enzyme === b.enzyme;
}

function isTypeIIsEndDetail(detail: DigestEndDetail): boolean {
  return detail.typeIIs === true || findEnzyme(detail.enzyme)?.typeIIs != null;
}

/** Human-readable description of an end ("blunt", "EcoRI 5' AATT", …). */
function describeEnd(enzymeName: string | null, detail?: DigestEndDetail | null): string {
  const detailDescription = describeDetailedEnd(detail);
  if (detailDescription) return `${enzymeName ?? detail?.enzyme ?? "end"} (${detailDescription})`;
  if (enzymeName === null) return "blunt";
  const enz = findEnzyme(enzymeName);
  if (!enz) return `${enzymeName} (unknown overhang)`;
  if (enz.overhang === 0) return `${enzymeName} (blunt)`;
  const overhangSeq = canonicalFixedEnzymeOverhang(enzymeName, detail);
  const polarity = enz.overhang > 0 ? "5'" : "3'";
  const len = Math.abs(enz.overhang);
  if (overhangSeq) {
    return `${enzymeName} (${len}-base ${polarity} overhang ${overhangSeq})`;
  }
  return `${enzymeName} (${len}-base ${polarity} overhang)`;
}

function describeDetailedEnd(detail?: DigestEndDetail | null): string | null {
  const options = digestEndDetailOptions(detail);
  if (options.length === 0) return null;
  const labels = Array.from(new Set(options.map((item) => {
    if (digestEndIsBlunt(item)) return "blunt";
    const polarity = item.overhangKind === "5prime" ? "5'" : "3'";
    const overhang = digestEndTopStrandOverhang(item);
    const seq = overhang ? ` ${overhang}` : "";
    return `${item.overhangLength}-base ${polarity} overhang${seq}`;
  })));
  return labels.join(" / ");
}

function observedEndsForEnd(
  enzymeName: string | null,
  detail?: DigestEndDetail | null,
): string | undefined {
  const detailSeqs = Array.from(new Set(
    digestEndDetailOptions(detail)
      .map((item) => digestEndTopStrandOverhang(item))
      .filter((value): value is string => !!value),
  ));
  if (detailSeqs.length > 0) return detailSeqs.join("/");
  return canonicalFixedEnzymeOverhang(enzymeName, detail);
}

function endActsBlunt(enzymeName: string | null, detail?: DigestEndDetail | null): boolean {
  const options = digestEndDetailOptions(detail);
  if (options.length > 0) return options.every(digestEndIsBlunt);
  if (enzymeName === null) return true;
  const enz = findEnzyme(enzymeName);
  return enz?.overhang === 0;
}

/**
 * Compute the top-strand overhang sequence produced by a Type II palindromic
 * enzyme with the given recognition site and overhang offset.
 *
 * For a 5' overhang (k > 0) the top-strand cut falls (L-k)/2 in from the
 * 5' end of the recognition, so the overhang bases are the central k bases
 * of the recognition. For a 3' overhang the cut falls L-(L-|k|)/2 in, and
 * the overhang on the top strand is again the central |k| bases (since the
 * recognition is palindromic). Returns null for blunt or when k is odd
 * relative to L (in which case the central window is ambiguous and we
 * fall back to the enzyme name alone).
 */
function overhangSequenceFor(recognition: string, overhang: number): string | null {
  if (overhang === 0) return null;
  const L = recognition.length;
  const k = Math.abs(overhang);
  if ((L - k) % 2 !== 0) return null;
  const start = (L - k) / 2;
  const slice = recognition.slice(start, start + k);
  // Reject IUPAC ambiguity codes so we never show "GAYY" as an overhang.
  if (!/^[ACGT]+$/.test(slice)) return null;
  return slice;
}

/**
 * Build a single "end-mismatch" LigationProblem for one junction. Detects
 * the blunt/sticky mix sub-case and produces a tailored message + hint.
 */
function endMismatchProblem(
  junction: 1 | 2,
  fragmentA: "backbone" | "insert",
  fragmentB: "backbone" | "insert",
  enzymeA: string | null,
  enzymeB: string | null,
  detailA?: DigestEndDetail | null,
  detailB?: DigestEndDetail | null,
  insertLabel = "insert",
): LigationProblem {
  const labelA = fragmentA === "insert" ? insertLabel : fragmentA;
  const labelB = fragmentB === "insert" ? insertLabel : fragmentB;
  const aIsBlunt = endActsBlunt(enzymeA, detailA);
  const bIsBlunt = endActsBlunt(enzymeB, detailB);
  const isBluntStickyMix = aIsBlunt !== bIsBlunt;
  const descA = describeEnd(enzymeA, detailA);
  const descB = describeEnd(enzymeB, detailB);
  const observedEndsA = observedEndsForEnd(enzymeA, detailA);
  const observedEndsB = observedEndsForEnd(enzymeB, detailB);

  if (isBluntStickyMix) {
    const bluntLabel = aIsBlunt ? labelA : labelB;
    const stickyLabel = aIsBlunt ? labelB : labelA;
    // Reuse the same end description as cohesive/cohesive diagnostics. In
    // particular, observed digest details take precedence over enzyme defaults.
    const stickyDesc = aIsBlunt ? descB : descA;
    return {
      kind: "blunt-sticky-mix",
      junction,
      fragmentA,
      fragmentB,
      enzymeA,
      enzymeB,
      observedEndsA,
      observedEndsB,
      message: `Junction ${junction}: ${bluntLabel} is blunt and ${stickyLabel} has a ${stickyDesc} — sticky/blunt mix is incompatible.`,
      hint: "Blunt the sticky end (Klenow fill-in / mung bean nuclease) or re-cut with a blunt cutter.",
    };
  }

  const detailOptionsA = digestEndDetailOptions(detailA);
  const detailOptionsB = digestEndDetailOptions(detailB);
  const ambiguousPair = detailOptionsA.some((optA) => detailOptionsB.some((optB) => {
    if (digestEndIsBlunt(optA) || digestEndIsBlunt(optB)) return false;
    if (optA.overhangKind !== optB.overhangKind || optA.overhangLength !== optB.overhangLength) return false;
    const seqA = digestEndTopStrandOverhang(optA);
    const seqB = digestEndTopStrandOverhang(optB);
    if (!seqA || !seqB) {
      return enzymeHasVariableOverhang(optA.enzyme, optA) || enzymeHasVariableOverhang(optB.enzyme, optB);
    }
    return (!isResolvedAcgtOverhang(seqA) || !isResolvedAcgtOverhang(seqB))
      && !overhangPatternsDisjoint(seqA, seqB);
  }));
  const legacyVariableUnknown = !detailOptionsA.length && !detailOptionsB.length
    && Boolean(enzymeA && enzymeB && enzymeA === enzymeB && enzymeHasVariableOverhang(enzymeA));
  const unknownChemistry = ambiguousPair || legacyVariableUnknown;

  return {
    kind: unknownChemistry ? "unknown-end" : "end-mismatch",
    junction,
    fragmentA,
    fragmentB,
    enzymeA,
    enzymeB,
    observedEndsA,
    observedEndsB,
    message: unknownChemistry
      ? `Junction ${junction}: ${labelA} 3' end ${descA} and ${labelB} 5' end ${descB} have unresolved or variable overhang bases — compatibility is indeterminate.`
      : `Junction ${junction}: ${labelA} 3' end ${descA} cannot ligate with ${labelB} 5' end ${descB} — no matching sticky ends.`,
    hint: unknownChemistry
      ? "Provide or resolve unambiguous overhang sequences before ligating."
      : `Re-cut both fragments with a matching enzyme pair (same overhang sequence) or use a single enzyme that cuts both flanks.`,
  };
}

/**
 * Detect self-ligation risk when both junctions of a ligation are blunt OR
 * both fragments share identical sticky ends on both flanks (i.e. both ends
 * are the same single enzyme), which causes circularisation/concatemer
 * issues and loss of directionality.
 */
function selfLigationRiskProblem(
  backbone: DigestFragment,
  insert: DigestFragment,
): LigationProblem | null {
  const bFive = backbone.endEnzymes.fivePrime;
  const bThree = backbone.endEnzymes.threePrime;
  const iFive = insert.endEnzymes.fivePrime;
  const iThree = insert.endEnzymes.threePrime;
  const allBlunt =
    endActsBlunt(bFive, backbone.endDetails?.fivePrime) &&
    endActsBlunt(bThree, backbone.endDetails?.threePrime) &&
    endActsBlunt(iFive, insert.endDetails?.fivePrime) &&
    endActsBlunt(iThree, insert.endDetails?.threePrime);
  const sameSingleEnzyme =
    bFive !== null && bFive === bThree && bFive === iFive && bFive === iThree;
  const backboneSelfCompatibility = classifyDetailedJunction(
    backbone.endDetails?.threePrime,
    backbone.endDetails?.fivePrime,
  );
  const insertSelfCompatibility = classifyDetailedJunction(
    insert.endDetails?.threePrime,
    insert.endDetails?.fivePrime,
  );
  const resolvedSelfCompatibility =
    backboneSelfCompatibility === "compatible"
    && insertSelfCompatibility === "compatible";
  const sameVariableOverhangEnzyme = sameSingleEnzyme
    && enzymeHasVariableOverhang(bFive);
  const unresolvedConventionalSameEnzyme = sameSingleEnzyme
    && !sameVariableOverhangEnzyme
    && (backboneSelfCompatibility === null || insertSelfCompatibility === null);
  if (!allBlunt && !resolvedSelfCompatibility && !unresolvedConventionalSameEnzyme) return null;
  if (allBlunt) {
    return {
      kind: "self-ligation-risk",
      junction: 1,
      fragmentA: "backbone",
      fragmentB: "insert",
      enzymeA: null,
      enzymeB: null,
      message:
        "Both fragments are blunt on both ends — self-ligation likely and the result will not be directional.",
      hint: "Pick directional cut sites (two different enzymes) or de-phosphorylate the backbone before ligating.",
    };
  }
  return {
    kind: "self-ligation-risk",
    junction: 1,
    fragmentA: "backbone",
    fragmentB: "insert",
    enzymeA: bFive,
    enzymeB: iFive,
    message: resolvedSelfCompatibility
      ? "Each fragment has mutually compatible sticky ends on its own two flanks — self-ligation is possible and the assembly is not directionally constrained."
      : `Both fragments have unresolved conventional ${bFive} sticky ends on both flanks — self-ligation is possible and the assembly is not directionally constrained.`,
    hint: "Pick a second, different cut site (directional cloning) or de-phosphorylate the backbone before ligating.",
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Feature coordinate remapping
// ────────────────────────────────────────────────────────────────────────────

interface FeatureIntersectionPiece {
  /** 0-based offsets into the source fragment path. */
  startOffset: number;
  endOffset: number;
}

interface FeatureRemapContext {
  sourceName: string;
  /** Counts non-empty feature IDs across distinct ligation source records. */
  sourceIdCounts: ReadonlyMap<string, number>;
  /** Source IDs are reserved so a generated ID cannot steal one later. */
  reservedSourceIds: ReadonlySet<string>;
  /** IDs already assigned to an output feature. */
  usedIds: Set<string>;
}

/** Return the inclusive span length of a feature or fragment. */
function inclusiveSpanLength(
  start: number,
  end: number,
  plasmidLength: number,
  topology: Plasmid["topology"],
): number | null {
  if (
    !isFiniteInteger(start)
    || !isFiniteInteger(end)
    || !isFiniteInteger(plasmidLength)
    || plasmidLength < 1
    || start < 1
    || start > plasmidLength
    || end < 1
    || end > plasmidLength
  ) {
    return null;
  }
  if (start <= end) return end - start + 1;
  if (topology !== "circular") return null;
  return plasmidLength - start + 1 + end;
}

/**
 * Compute every contiguous overlap of a source feature with the source
 * fragment's traversal path. A wrapped source feature and a wrapped fragment
 * are both represented in one unwrapped coordinate space anchored at the
 * fragment start. The ±one-cycle candidates are intentional: when the
 * fragment starts inside a feature, the feature's first occurrence can lie
 * just before the anchor while its remainder lies after it.
 */
function featureIntersectionPieces(
  feature: Feature,
  fragStart: number,
  fragEnd: number,
  sourceLength: number,
  topology: Plasmid["topology"],
): FeatureIntersectionPiece[] {
  const featureLength = inclusiveSpanLength(feature.start, feature.end, sourceLength, topology);
  const fragmentLength = inclusiveSpanLength(fragStart, fragEnd, sourceLength, topology);
  if (featureLength == null || fragmentLength == null || featureLength < 1 || fragmentLength < 1) {
    return [];
  }

  if (topology === "linear") {
    const overlapStart = Math.max(feature.start, fragStart);
    const overlapEnd = Math.min(feature.end, fragEnd);
    if (overlapStart > overlapEnd) return [];
    return [{
      startOffset: overlapStart - fragStart,
      endOffset: overlapEnd - fragStart,
    }];
  }

  const featureStartOffset = positiveModulo(feature.start - fragStart, sourceLength);
  const fragmentEndOffset = fragmentLength - 1;
  const candidates: FeatureIntersectionPiece[] = [];
  for (const cycleOffset of [-sourceLength, 0, sourceLength]) {
    const featureStart = featureStartOffset + cycleOffset;
    const featureEnd = featureStart + featureLength - 1;
    const overlapStart = Math.max(0, featureStart);
    const overlapEnd = Math.min(fragmentEndOffset, featureEnd);
    if (overlapStart <= overlapEnd) {
      candidates.push({ startOffset: overlapStart, endOffset: overlapEnd });
    }
  }

  candidates.sort((a, b) => a.startOffset - b.startOffset || a.endOffset - b.endOffset);
  const merged: FeatureIntersectionPiece[] = [];
  for (const candidate of candidates) {
    const previous = merged[merged.length - 1];
    // Adjacent occurrences can meet at a full-parent feature's own start.
    // Keep that boundary so remapping retains its biological traversal.
    if (previous && candidate.startOffset <= previous.endOffset) {
      previous.endOffset = Math.max(previous.endOffset, candidate.endOffset);
    } else {
      merged.push({ ...candidate });
    }
  }
  return merged;
}

function normalizedFeatureId(feature: Feature): string | undefined {
  const id = typeof feature.id === "string" ? feature.id.trim() : "";
  return id || undefined;
}

function createUniqueFeatureId(
  usedIds: Set<string>,
  reservedSourceIds: ReadonlySet<string>,
): string {
  // A bounded retry keeps this safe even when a test or host replaces
  // crypto.randomUUID with a deterministic stub.
  for (let attempt = 0; attempt < 32; attempt++) {
    const id = createMolBioId("mbf");
    if (!usedIds.has(id) && !reservedSourceIds.has(id)) {
      usedIds.add(id);
      return id;
    }
  }
  let fallback = `mbf_ligation_${usedIds.size + 1}_${Date.now().toString(36)}`;
  while (usedIds.has(fallback) || reservedSourceIds.has(fallback)) {
    fallback = `${fallback}_x`;
  }
  usedIds.add(fallback);
  return fallback;
}

function createUniquePlasmidId(existingIds: readonly (string | undefined)[]): string {
  const occupied = new Set(existingIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0));
  for (let attempt = 0; attempt < 32; attempt++) {
    const id = createMolBioId("mbp");
    if (!occupied.has(id)) return id;
  }
  return `mbp_ligation_${Date.now().toString(36)}`;
}

function appendFeatureNote(feature: Feature, note: string): string {
  return [feature.notes?.trim(), note.trim()].filter(Boolean).join("\n");
}

function boundedSourceName(value: string): string {
  const trimmed = value.trim();
  return (trimmed || "unnamed construct").slice(0, 120);
}

function boundedFeatureName(value: string): string {
  const trimmed = value.trim();
  return (trimmed || "unnamed feature").slice(0, 120);
}

function sourceFeatureLabel(sourceName: string, feature: Feature): string {
  const id = normalizedFeatureId(feature);
  return `${boundedSourceName(sourceName)} feature "${boundedFeatureName(feature.name)}"${id ? ` (${id.slice(0, 80)})` : ""}`;
}

interface FeatureContribution {
  fragment: DigestFragment;
  offset: number;
  reversed?: boolean;
}

function remapFeatures(
  source: Plasmid,
  contributions: FeatureContribution[],
  productLength: number,
  context: FeatureRemapContext,
  sequence?: string,
): Feature[] {
  const result: Feature[] = [];
  for (const feature of source.features) {
    const sourceSpan = inclusiveSpanLength(feature.start, feature.end, source.length, source.topology);
    if (sourceSpan == null) continue;
    // Retain source coordinates until after joining: matching names or IDs
    // alone cannot establish that two pieces restore the same feature.
    const pieces = contributions.flatMap(({ fragment, offset, reversed = false }) => {
      const mappedFeature = reversed ? {
        ...feature, start: source.length - feature.end + 1, end: source.length - feature.start + 1,
        strand: feature.strand === 1 ? -1 as const : feature.strand === -1 ? 1 as const : feature.strand,
      } : feature;
      return featureIntersectionPieces(mappedFeature, fragment.start, fragment.end, source.length, source.topology)
        .map((piece) => ({
          start: offset + piece.startOffset + 1,
          end: offset + piece.endOffset + 1,
          sourceOffset: positiveModulo(fragment.start + piece.startOffset - mappedFeature.start, source.length),
          length: piece.endOffset - piece.startOffset + 1,
          reversed,
          strand: mappedFeature.strand,
        }));
    }).sort((a, b) => a.start - b.start);
    if (pieces.length === 0) continue;
    const adjacent = (a: typeof pieces[number], b: typeof pieces[number]) =>
      // A source annotation describes origin, even when bases from that
      // origin are rearranged or deleted. Ordinary features require the
      // exact original traversal, including its strand (grouped by source).
      feature.type === "source" || (a.reversed === b.reversed && a.length + b.length <= sourceSpan
        && a.sourceOffset + a.length === b.sourceOffset);
    const joined: typeof pieces = [];
    for (const piece of pieces) {
      const previous = joined[joined.length - 1];
      if (previous && previous.end + 1 === piece.start && adjacent(previous, piece)) {
        previous.end = piece.end;
        previous.length += piece.length;
      } else {
        joined.push({ ...piece });
      }
    }
    // Circularization is also a junction. A whole restored feature may
    // cross the new origin and is represented by start > end.
    if (joined.length > 1) {
      const first = joined[0], last = joined[joined.length - 1];
      if (first.start === 1 && last.end === productLength && adjacent(last, first)) {
        last.end = first.end;
        last.length += first.length;
        joined.shift();
      }
    }
    const isUnchanged = joined.length === 1 && joined[0].length === sourceSpan;
    const sourceId = normalizedFeatureId(feature);
    const sourceIdIsUnique = sourceId != null && context.sourceIdCounts.get(sourceId) === 1;
    for (let index = 0; index < joined.length; index++) {
      const piece = joined[index];
      const freshId = !isUnchanged || !sourceIdIsUnique || context.usedIds.has(sourceId);
      const id = freshId ? createUniqueFeatureId(context.usedIds, context.reservedSourceIds) : sourceId;
      if (!freshId) context.usedIds.add(id);
      const reasons: string[] = [];
      const label = sourceFeatureLabel(context.sourceName, feature);
      if (!isUnchanged && feature.type !== "source") {
        reasons.push(joined.length > 1
          ? `Derived from ${label}; split segment ${index + 1}/${joined.length} of a partial feature during ligation.`
          : `Derived from ${label}; partial feature clipped to the cloned fragment during ligation.`);
      } else if (!sourceId && feature.type !== "source") {
        reasons.push(`Derived from ${label}; a fresh feature ID was assigned during ligation.`);
      } else if (sourceId && !sourceIdIsUnique) {
        reasons.push(`Derived from ${label}; source feature ID "${sourceId.slice(0, 80)}" collided across ligation inputs, so a fresh ID was assigned.`);
      }
      const projected = { ...feature, id, start: piece.start, end: piece.end,
        name: !isUnchanged && feature.type !== "source" ? clippedName(feature.name) : feature.name,
        strand: feature.type === "source" ? feature.strand : piece.strand,
        ...(reasons.length > 0 ? { notes: appendFeatureNote(feature, reasons.join(" ")) } : {}) };
      const bases = sequence && (piece.start <= piece.end ? sequence.slice(piece.start - 1, piece.end)
        : sequence.slice(piece.start - 1) + sequence.slice(0, piece.end));
      result.push(clipCdsReadingFrame(feature, projected,
        piece.reversed ? sourceSpan - piece.sourceOffset - piece.length : piece.sourceOffset,
        sourceSpan, piece.length, bases && piece.reversed ? reverseComplement(bases) : bases, source));
    }
  }
  return result;
}

/** Coalesce only fragments expressed in the same parent coordinates. A
 * derived product may keep its template path but has different snapshot biology. */
function sameLigationSource(input: LigationInput): boolean {
  return input.backbonePlasmid === input.insertPlasmid
    || (typeof input.backboneSourcePath === "string" && input.backboneSourcePath.trim().length > 0
      && input.backboneSourcePath === input.insertSourcePath
      && input.backbonePlasmid.sequence === input.insertPlasmid.sequence
      && input.backbonePlasmid.length === input.insertPlasmid.length
      && input.backbonePlasmid.topology === input.insertPlasmid.topology);
}

export function validateLigationSource(
  label: "backbone" | "insert",
  plasmid: Plasmid,
  fragment: DigestFragment,
): string | null {
  if (!plasmid || typeof plasmid !== "object") {
    return `Ligation ${label} plasmid must be an object.`;
  }
  if (!isFiniteInteger(plasmid.length) || plasmid.length < 1) {
    return `Ligation ${label} plasmid length must be a positive safe integer.`;
  }
  if (plasmid.topology !== "linear" && plasmid.topology !== "circular") {
    return `Ligation ${label} plasmid topology must be linear or circular.`;
  }
  if (!Array.isArray(plasmid.features)) {
    return `Ligation ${label} plasmid features must be an array.`;
  }
  const hasMalformedFeature = plasmid.features.some((feature) =>
    !feature
    || typeof feature !== "object"
    || !Number.isSafeInteger(feature.start)
    || !Number.isSafeInteger(feature.end)
    || feature.start < 1
    || feature.end < 1
    || feature.start > plasmid.length
    || feature.end > plasmid.length
    || (plasmid.topology === "linear" && feature.start > feature.end)
    || (feature.strand !== 1 && feature.strand !== -1 && feature.strand !== 0),
  );
  if (hasMalformedFeature) {
    return `Ligation ${label} plasmid contains a feature with invalid coordinates or strand.`;
  }
  if (plasmid.sequence !== undefined) {
    if (typeof plasmid.sequence !== "string" || plasmid.sequence.length !== plasmid.length) {
      return `Ligation ${label} plasmid sequence length must match its declared length (${plasmid.length}).`;
    }
    if (!/^[ACGTNRYSWKMBDHV]+$/i.test(plasmid.sequence)) {
      return `Ligation ${label} plasmid sequence must contain only DNA IUPAC characters.`;
    }
  }
  if (!fragment || typeof fragment !== "object") {
    return `Ligation ${label} fragment must be an object.`;
  }
  if (fragment.topology !== "linear") {
    return `Ligation ${label} fragment must be linear; an intact circular molecule has no ligatable ends.`;
  }
  if (!isFiniteInteger(fragment.length) || fragment.length < 1) {
    return `Ligation ${label} fragment length must be a positive safe integer.`;
  }
  const coordinateLength = inclusiveSpanLength(
    fragment.start,
    fragment.end,
    plasmid.length,
    plasmid.topology,
  );
  if (coordinateLength == null) {
    return `Ligation ${label} fragment coordinates must lie inside its source plasmid.`;
  }
  if (coordinateLength !== fragment.length) {
    return `Ligation ${label} fragment coordinates span ${coordinateLength} bp but its declared length is ${fragment.length} bp.`;
  }
  if (fragment.sequence !== null) {
    if (typeof fragment.sequence !== "string" || fragment.sequence.length !== fragment.length) {
      return `Ligation ${label} fragment sequence length must match its declared length (${fragment.length}).`;
    }
    if (!/^[ACGTNRYSWKMBDHV]+$/i.test(fragment.sequence)) {
      return `Ligation ${label} fragment sequence must contain only DNA IUPAC characters.`;
    }
    if (plasmid.sequence !== undefined) {
      // Digest selections can outlive an edit to their source. Validate the
      // actual bases as well as the span before combining cached fragment DNA
      // with annotations from the current source. Fragment-only handoffs omit
      // the full source sequence and cannot perform this additional check.
      const sourceSequence = fragment.start <= fragment.end
        ? plasmid.sequence.slice(fragment.start - 1, fragment.end)
        : plasmid.sequence.slice(fragment.start - 1) + plasmid.sequence.slice(0, fragment.end);
      if (fragment.sequence.toUpperCase() !== sourceSequence.toUpperCase()) {
        return `Ligation ${label} fragment sequence does not match its source plasmid at ${fragment.start}..${fragment.end}. Re-digest or reload the fragment after editing the source.`;
      }
    }
  }
  const ends = fragment.endEnzymes;
  if (!ends || typeof ends !== "object") {
    return `Ligation ${label} fragment is missing end-enzyme metadata.`;
  }
  for (const [side, value] of [["5′", ends.fivePrime], ["3′", ends.threePrime]] as const) {
    if (value !== null && (typeof value !== "string" || value.trim().length === 0)) {
      return `Ligation ${label} fragment ${side} end enzyme must be a non-empty name or null.`;
    }
  }
  if (fragment.endDetails !== undefined && (!fragment.endDetails || typeof fragment.endDetails !== "object" || Array.isArray(fragment.endDetails))) {
    return `Ligation ${label} fragment end details must be an object when provided.`;
  }
  for (const [side, detail] of [
    ["5′", fragment.endDetails?.fivePrime],
    ["3′", fragment.endDetails?.threePrime],
  ] as const) {
    const detailError = validateLigationEndDetail(detail);
    if (detailError) return `Ligation ${label} fragment ${side} end ${detailError}`;
    const enzymeName = side === "5′" ? ends.fivePrime : ends.threePrime;
    if (detail == null) {
      // Preserve documented support for legacy conventional digest fragments,
      // which carried only enzyme labels. Type IIS labels are different: the
      // enzyme name does not identify the user-defined fusion overhang, so
      // accepting it without observed end chemistry would fabricate
      // compatibility evidence. This also covers legacy records that omit the
      // entire endDetails object.
      if (enzymeName && findEnzyme(enzymeName)?.typeIIs) {
        return `Ligation ${label} fragment ${side} Type IIS end ${enzymeName} requires explicit fusion-site chemistry metadata.`;
      }
      continue;
    }
    if (enzymeName === null) {
      return `Ligation ${label} fragment ${side} end has chemistry metadata but no enzyme label.`;
    }
    if (enzymeName !== detail.enzyme) {
      return `Ligation ${label} fragment ${side} end enzyme ${enzymeName} does not match chemistry metadata for ${detail.enzyme}.`;
    }
  }
  return null;
}

function validateLigationEndDetail(detail: DigestEndDetail | null | undefined): string | null {
  if (detail == null) return null;
  if (typeof detail !== "object" || Array.isArray(detail)) return "detail must be an object or null.";
  if (typeof detail.enzyme !== "string" || detail.enzyme.trim().length === 0) {
    return "detail must name its enzyme.";
  }
  if (typeof detail.typeIIs !== "boolean") {
    return "detail must declare whether the enzyme is Type IIS as a boolean.";
  }
  if (typeof detail.recognition !== "string" || !/^[ACGTNRYSWKMBDHV]+$/i.test(detail.recognition)) {
    return "detail must contain a non-empty IUPAC recognition sequence.";
  }
  const registryEnzyme = findEnzyme(detail.enzyme);
  if (registryEnzyme) {
    if (detail.recognition.toUpperCase() !== registryEnzyme.recognition.toUpperCase()) {
      return `detail recognition sequence disagrees with the registered ${registryEnzyme.name} enzyme.`;
    }
    if (detail.typeIIs !== (registryEnzyme.typeIIs != null)) {
      return `detail Type IIS classification disagrees with the registered ${registryEnzyme.name} enzyme.`;
    }
  }
  for (const coordinate of [
    detail.topCutPosition,
    detail.bottomCutPosition,
    detail.overhangStartPosition,
    detail.overhangEndPosition,
  ]) {
    if (!Number.isSafeInteger(coordinate) || coordinate < 1) {
      return "detail cut and overhang coordinates must be positive safe integers.";
    }
  }
  if (!Number.isSafeInteger(detail.overhangLength) || detail.overhangLength < 0) {
    return "detail overhang length must be a non-negative safe integer.";
  }
  if (detail.overhangKind !== "5prime" && detail.overhangKind !== "3prime" && detail.overhangKind !== "blunt") {
    return "detail overhang kind must be 5prime, 3prime, or blunt.";
  }
  if ((detail.overhangKind === "blunt") !== (detail.overhangLength === 0)) {
    return "detail blunt/sticky classification disagrees with its overhang length.";
  }
  if (detail.overhangSequence !== undefined) {
    if (typeof detail.overhangSequence !== "string" || !/^[ACGT]+$/i.test(detail.overhangSequence) || detail.overhangSequence.length !== detail.overhangLength) {
      return "detail overhang sequence must be unambiguous DNA matching the declared overhang length.";
    }
  }
  if (detail.topStrandOverhang !== undefined) {
    if (
      typeof detail.topStrandOverhang !== "string"
      || !/^[ACGTNRYSWKMBDHV]+$/i.test(detail.topStrandOverhang)
      || detail.topStrandOverhang.length !== detail.overhangLength
      || detail.overhangKind === "blunt"
    ) {
      return "detail top-strand overhang must be IUPAC DNA matching the declared sticky overhang length.";
    }
  }
  if (detail.overhangSequence !== undefined && detail.topStrandOverhang !== undefined) {
    const seq = detail.overhangSequence.toUpperCase();
    const top = detail.topStrandOverhang.toUpperCase();
    const compatible = detail.typeIIs
      ? (!overhangPatternsDisjoint(seq, top) || !overhangPatternsDisjoint(seq, reverseComplement(top)))
      : !overhangPatternsDisjoint(seq, top);
    if (!compatible) {
      return "detail overhang sequence disagrees with its top-strand overhang.";
    }
  }
  if (detail.coincidentDetails !== undefined) {
    if (!Array.isArray(detail.coincidentDetails) || detail.coincidentDetails.length === 0) {
      return "coincident details must be a non-empty array.";
    }
    for (const coincident of detail.coincidentDetails) {
      if (!coincident || typeof coincident !== "object" || Array.isArray(coincident)) {
        return "coincident detail must be an object.";
      }
      if (coincident.coincidentDetails !== undefined) {
        return "coincident detail must not contain nested coincident details.";
      }
      const coincidentError = validateLigationEndDetail(coincident);
      if (coincidentError) return `coincident ${coincidentError}`;
    }
    if (!detail.coincidentDetails.some((coincident) => endDetailsMatchSingle(detail, coincident))) {
      return "detail metadata disagrees with its coincident details.";
    }
  }
  return null;
}

function endDetailsMatchSingle(parent: DigestEndDetail, entry: DigestEndDetail): boolean {
  return parent.enzyme === entry.enzyme
    && parent.typeIIs === entry.typeIIs
    && parent.recognition.toUpperCase() === entry.recognition.toUpperCase()
    && parent.topCutPosition === entry.topCutPosition
    && parent.bottomCutPosition === entry.bottomCutPosition
    && parent.overhangStartPosition === entry.overhangStartPosition
    && parent.overhangEndPosition === entry.overhangEndPosition
    && parent.overhangLength === entry.overhangLength
    && parent.overhangKind === entry.overhangKind
    && (parent.overhangSequence?.toUpperCase() ?? undefined) === (entry.overhangSequence?.toUpperCase() ?? undefined)
    && (parent.topStrandOverhang?.toUpperCase() ?? undefined) === (entry.topStrandOverhang?.toUpperCase() ?? undefined);
}

// ────────────────────────────────────────────────────────────────────────────
// Main ligation function
// ────────────────────────────────────────────────────────────────────────────

/**
 * Simulate a directional restriction ligation of two digest fragments.
 *
 * `insertOrientation` "forward" or "reverse" returns that orientation or an
 * error naming the incompatible junction. "auto" (the default) returns the
 * forward product when it ligates, and tries the reversed insert only when a
 * forward junction is incompatible.
 *
 * @param input - The backbone fragment, insert fragment, their source plasmids,
 *                and the desired output name.
 * @returns A LigationResult with the new construct or an error description.
 */
export function ligate(input: LigationInput): LigationResult {
  if (!input || typeof input !== "object") {
    return { ok: false, error: "Ligation input must be an object.", problems: [], junctions: [] };
  }
  if (input.backbonePlasmid?.multipart || input.insertPlasmid?.multipart)
    return { ok: false, error: MULTIPART_TRANSFORM_REFUSAL, problems: [], junctions: [] };
  const requestedOrientation = input.insertOrientation ?? "auto";
  if (requestedOrientation !== "auto" && requestedOrientation !== "forward" && requestedOrientation !== "reverse") {
    return { ok: false, error: "Ligation insert orientation must be auto, forward, or reverse.", problems: [], junctions: [] };
  }
  if (requestedOrientation !== "auto") return ligateOneOrientation(input, requestedOrientation);
  const forward = ligateOneOrientation(input, "forward");
  if (forward.ok) return forward;
  if (!forward.junctions.some((junction) => junction.type === "incompatible")) return forward;
  const reverse = ligateOneOrientation(input, "reverse");
  return reverse.ok ? reverse : forward;
}

export type ReversedLigationInsert =
  | { ok: true; plasmid: Plasmid; fragment: DigestFragment }
  | { ok: false; error: string };

/**
 * Turn an insert fragment round: return the same double-stranded molecule
 * described from its other strand, in the coordinates of the
 * reverse-complemented source.
 *
 * A fragment's `sequence` is its top strand, which runs between the two
 * top-strand nicks. The other strand runs between the two bottom-strand
 * nicks, offset by each end's overhang: a 5' overhang moves the bottom nick
 * right of the top nick, a 3' overhang moves it left, a blunt end does not
 * move it. The reversed fragment's top strand is the reverse complement of
 * that bottom-strand interval, so the result matches what `simulateDigest`
 * gives for the reverse-complemented source: sequence, coordinates, end
 * labels, and every end detail. Features are flipped onto the
 * reverse-complemented source so `remapFeatures` clips them to the new
 * interval.
 *
 * The bases past either top-strand end come from the source sequence. A
 * digest handoff carries only the fragment's own bases, so those then come
 * from the recorded top-strand overhang. Legacy Type IIS end details without
 * `topStrandOverhang` carry only the protruding strand without identifying
 * its orientation, so reversal refuses those rather than guessing.
 */
export function reverseLigationInsert(plasmid: Plasmid, fragment: DigestFragment): ReversedLigationInsert {
  if (plasmid.multipart) return { ok: false, error: MULTIPART_TRANSFORM_REFUSAL };
  const L = plasmid.length;
  const circular = plasmid.topology === "circular";
  const ends = [
    { side: "5′", enzyme: fragment.endEnzymes.fivePrime, detail: fragment.endDetails?.fivePrime ?? null },
    { side: "3′", enzyme: fragment.endEnzymes.threePrime, detail: fragment.endDetails?.threePrime ?? null },
  ] as const;
  const shifts: number[] = [];
  for (const end of ends) {
    const detailError = validateLigationEndDetail(end.detail);
    if (detailError) return { ok: false, error: `its ${end.side} end ${detailError}` };
    const shift = bottomStrandShift(end.enzyme, end.detail);
    if (typeof shift === "string") return { ok: false, error: `its ${end.side} end ${shift}` };
    shifts.push(shift);
  }
  const [leftShift, rightShift] = shifts;
  // 1-based source positions where the other strand starts and ends; they
  // can fall outside 1..L before wrapping.
  const bottomStart = fragment.start + leftShift;
  const bottomEnd = fragment.end + rightShift;
  const length = fragment.length - leftShift + rightShift;
  if (length < 1 || length > L) {
    return { ok: false, error: "its overhangs leave no double-stranded interval to reverse." };
  }
  if (!circular && (bottomStart < 1 || bottomEnd > L)) {
    return { ok: false, error: "its other strand runs past the end of the linear source molecule." };
  }

  let sequence: string | null = null;
  if (fragment.sequence !== null) {
    const top = fragment.sequence.toUpperCase();
    const left = leftShift < 0
      ? overhangBases(plasmid, bottomStart, -leftShift, fragment.endEnzymes.fivePrime, ends[0].detail)
      : "";
    const right = rightShift > 0
      ? overhangBases(plasmid, fragment.end + 1, rightShift, fragment.endEnzymes.threePrime, ends[1].detail)
      : "";
    if (left === null || right === null) {
      return { ok: false, error: "its other strand cannot be rebuilt without the source sequence." };
    }
    const joined = left + top + right;
    sequence = reverseComplement(joined.slice(left.length + leftShift, left.length + top.length + rightShift));
  }

  const reversedFragment: DigestFragment = {
    ...fragment,
    start: wrapBase1(L - bottomEnd + 1, L),
    end: wrapBase1(L - bottomStart + 1, L),
    length,
    sequence,
    endEnzymes: {
      fivePrime: fragment.endEnzymes.threePrime,
      threePrime: fragment.endEnzymes.fivePrime,
    },
    endDetails: {
      fivePrime: mirrorEndDetail(fragment.endDetails?.threePrime, L),
      threePrime: mirrorEndDetail(fragment.endDetails?.fivePrime, L),
    },
  };
  const reversedPlasmid: Plasmid = {
    ...plasmid,
    features: plasmid.features.map((feature) => ({
      ...feature,
      start: L - feature.end + 1,
      end: L - feature.start + 1,
      strand: feature.strand === 1 ? -1 : feature.strand === -1 ? 1 : feature.strand,
    })),
    ...(typeof plasmid.sequence === "string" ? { sequence: reverseComplement(plasmid.sequence) } : {}),
  };
  return { ok: true, plasmid: reversedPlasmid, fragment: reversedFragment };
}

/**
 * Signed distance from an end's top-strand nick to its bottom-strand nick:
 * +n for an n-base 5' overhang, -n for a 3' overhang, 0 for a blunt or
 * uncut end. Returns a reason string when it cannot be known.
 */
function bottomStrandShift(enzymeName: string | null, detail: DigestEndDetail | null): number | string {
  const options = digestEndDetailOptions(detail);
  if (options.length > 0) {
    const shifts = new Set(options.map((option) =>
      digestEndIsBlunt(option) ? 0 : option.overhangKind === "5prime" ? option.overhangLength : -option.overhangLength,
    ));
    if (shifts.size > 1) {
      return "has coincident cuts that nick the other strand at different places, so its reversed strand is ambiguous.";
    }
    return [...shifts][0];
  }
  if (enzymeName === null) return 0;
  const enzyme = findEnzyme(enzymeName);
  if (!enzyme || enzyme.typeIIs) return `(${enzymeName}) has no recorded cut chemistry.`;
  // An ordinary Type II enzyme nicks the bottom strand `overhang` bases to
  // the right of the top nick on either strand (see restrictionCutGeometry).
  return enzyme.overhang;
}

/**
 * Top-strand bases of the stagger just outside a fragment's top strand,
 * from the source sequence when present, otherwise from the recorded
 * overhang. Null when neither can say.
 */
function overhangBases(
  plasmid: Plasmid,
  firstPosition: number,
  count: number,
  enzymeName: string | null,
  detail: DigestEndDetail | null,
): string | null {
  if (typeof plasmid.sequence === "string") {
    let bases = "";
    for (let offset = 0; offset < count; offset++) {
      bases += plasmid.sequence[wrapBase1(firstPosition + offset, plasmid.length) - 1];
    }
    return bases.toUpperCase();
  }
  const options = digestEndDetailOptions(detail);
  let recorded: string | null | undefined;
  if (options.length > 0) {
    const resolved = new Set<string>();
    for (const option of options) {
      const direct = digestEndTopStrandOverhang(option);
      let value: string | null = null;
      if (direct !== undefined) {
        value = isResolvedAcgtOverhang(direct) ? direct.toUpperCase() : null;
      } else {
        const enzyme = option.enzyme ? findEnzyme(option.enzyme) : null;
        const inferred = enzyme && enzyme.palindromic && !enzyme.cutGeometry && !enzyme.typeIIs
          ? overhangSequenceFor(enzyme.recognition, enzyme.overhang)
          : null;
        if (inferred && isResolvedAcgtOverhang(inferred.toUpperCase())) {
          value = inferred.toUpperCase();
        }
      }
      if (!value) return null;
      resolved.add(value);
    }
    if (resolved.size !== 1) return null;
    recorded = [...resolved][0];
  } else {
    const enzyme = enzymeName ? findEnzyme(enzymeName) : null;
    recorded = enzyme && enzyme.palindromic && !enzyme.cutGeometry && !enzyme.typeIIs
      ? overhangSequenceFor(enzyme.recognition, enzyme.overhang)
      : null;
  }
  return recorded && recorded.length === count ? recorded.toUpperCase() : null;
}

/** An end detail as a digest of the reverse-complemented source records it. */
function mirrorEndDetail(detail: DigestEndDetail | null | undefined, L: number): DigestEndDetail | null {
  if (!detail) return null;
  return combinedDigestEndDetail(digestEndDetailOptions(detail).map((option) => {
    const { coincidentDetails: _coincident, ...single } = option;
    const topCutPosition = wrapBase1(L - option.bottomCutPosition, L);
    const blunt = digestEndIsBlunt(option);
    return {
      ...single,
      topCutPosition,
      bottomCutPosition: wrapBase1(L - option.topCutPosition, L),
      overhangStartPosition: blunt ? topCutPosition : wrapBase1(L - option.overhangEndPosition + 1, L),
      overhangEndPosition: blunt ? topCutPosition : wrapBase1(L - option.overhangStartPosition + 1, L),
      // Reversing a fragment always reverse-complements the top-strand stagger
      // sequence regardless of enzyme family. Keep legacy `overhangSequence`
      // behavior for callers that inspect protruding-strand labels.
      ...("topStrandOverhang" in option
        ? {
            topStrandOverhang: option.topStrandOverhang
              ? reverseComplement(option.topStrandOverhang)
              : option.topStrandOverhang,
          }
        : {}),
      ...("overhangSequence" in option
        ? {
            overhangSequence: option.overhangSequence && !isTypeIIsEndDetail(option)
              ? reverseComplement(option.overhangSequence)
              : option.overhangSequence,
          }
        : {}),
    };
  }));
}

function ligateOneOrientation(input: LigationInput, orientation: "forward" | "reverse"): LigationResult {
  const { backbone, backbonePlasmid, outputName } = input;
  let insertPlasmid = input.insertPlasmid;
  let insert = input.insert;
  const insertLabel = orientation === "reverse" ? "reversed insert" : "insert";

  const outputNameValue = typeof outputName === "string" ? outputName.trim() : "";
  if (!outputNameValue) {
    return { ok: false, error: "Ligation output name must not be empty.", problems: [], junctions: [] };
  }

  for (const [label, plasmid, fragment] of [
    ["backbone", backbonePlasmid, backbone] as const,
    ["insert", insertPlasmid, insert] as const,
  ]) {
    const modelError = validateLigationSource(label, plasmid, fragment);
    if (modelError) {
      return { ok: false, error: modelError, problems: [], junctions: [] };
    }
  }

  if (orientation === "reverse") {
    const reversed = reverseLigationInsert(insertPlasmid, insert);
    if (!reversed.ok) {
      return { ok: false, error: `Cannot reverse the insert: ${reversed.error}`, problems: [], junctions: [] };
    }
    insertPlasmid = reversed.plasmid;
    insert = reversed.fragment;
    const modelError = validateLigationSource("insert", insertPlasmid, insert);
    if (modelError) {
      return { ok: false, error: `Cannot reverse the insert: ${modelError}`, problems: [], junctions: [] };
    }
  }

  // ── 1. Classify junctions ─────────────────────────────────────────────────
  // Junction 1: backbone 3' end (threePrime) + insert 5' end (fivePrime)
  const j1type = classifyJunction(
    backbone.endEnzymes.threePrime,
    insert.endEnzymes.fivePrime,
    backbone.endDetails?.threePrime,
    insert.endDetails?.fivePrime,
  );

  // Junction 2: insert 3' end (threePrime) + backbone 5' end (fivePrime)
  const j2type = classifyJunction(
    insert.endEnzymes.threePrime,
    backbone.endEnzymes.fivePrime,
    insert.endDetails?.threePrime,
    backbone.endDetails?.fivePrime,
  );

  // Build JunctionInfo objects (positions computed later when we know lengths).
  // We'll patch `position` in after determining sequence length.
  const j1: JunctionInfo = {
    position: 0, // placeholder
    enzyme5: insert.endEnzymes.fivePrime,
    enzyme3: backbone.endEnzymes.threePrime,
    type: j1type,
  };
  const j2: JunctionInfo = {
    position: 0, // placeholder
    enzyme5: backbone.endEnzymes.fivePrime,
    enzyme3: insert.endEnzymes.threePrime,
    type: j2type,
  };

  // ── 2. Check compatibility ─────────────────────────────────────────────────
  if (j1type === "incompatible" || j2type === "incompatible") {
    const problems: LigationProblem[] = [];
    if (j1type === "incompatible") {
      problems.push(
        endMismatchProblem(
          1,
          "backbone",
          "insert",
          backbone.endEnzymes.threePrime,
          insert.endEnzymes.fivePrime,
          backbone.endDetails?.threePrime,
          insert.endDetails?.fivePrime,
          insertLabel,
        ),
      );
    }
    if (j2type === "incompatible") {
      problems.push(
        endMismatchProblem(
          2,
          "insert",
          "backbone",
          insert.endEnzymes.threePrime,
          backbone.endEnzymes.fivePrime,
          insert.endDetails?.threePrime,
          backbone.endDetails?.fivePrime,
          insertLabel,
        ),
      );
    }
    // Self-ligation risk is most actionable when at least one junction is
    // already broken, so we surface it as a tertiary problem if applicable.
    const selfRisk = selfLigationRiskProblem(backbone, insert);
    if (selfRisk && problems.length < 3) problems.push(selfRisk);
    const error = problems.map((p) => p.message).join(" ");
    return { ok: false, error, problems, junctions: [j1, j2] };
  }

  // ── 3. Assemble sequence ───────────────────────────────────────────────────
  // Fragment sequences from simulateDigest include the 5' overhang at their
  // start but do NOT duplicate the 3' overhang (it's at the next fragment's
  // 5' end). Simple concatenation reconstitutes the restriction sites at
  // both junctions: backbone_3'_end + insert_5'_overhang = BamHI site,
  // insert_3'_end + backbone_5'_overhang = EcoRI site (circular).
  let newSeq: string | undefined;

  if (backbone.sequence !== null && insert.sequence !== null) {
    newSeq = backbone.sequence.toUpperCase() + insert.sequence.toUpperCase();
  }

  const newLength = newSeq != null ? newSeq.length : backbone.length + insert.length;

  // ── 4. Patch junction positions ───────────────────────────────────────────
  // Junction 1 is at the end of the backbone's contributed sequence.
  const backboneEffectiveLen = newSeq != null
    ? backbone.sequence!.length
    : backbone.length;

  j1.position = backboneEffectiveLen;
  j2.position = newLength;

  // ── 5. Remap features ─────────────────────────────────────────────────────
  const sources = sameLigationSource(input)
    ? [{ source: backbonePlasmid, contributions: [{ fragment: backbone, offset: 0 }, { fragment: insert, offset: backboneEffectiveLen, reversed: orientation === "reverse" }] }]
    : [
        { source: backbonePlasmid, contributions: [{ fragment: backbone, offset: 0 }] },
        { source: input.insertPlasmid, contributions: [{ fragment: insert, offset: backboneEffectiveLen, reversed: orientation === "reverse" }] },
      ];
  const sourceIdCounts = new Map<string, number>();
  for (const { source } of sources) {
    for (const feature of source.features) {
      const id = normalizedFeatureId(feature);
      if (id) sourceIdCounts.set(id, (sourceIdCounts.get(id) ?? 0) + 1);
    }
  }
  const featureRemapContext: FeatureRemapContext = {
    sourceName: boundedSourceName(backbonePlasmid.name),
    sourceIdCounts,
    reservedSourceIds: new Set(sourceIdCounts.keys()),
    usedIds: new Set<string>(),
  };
  const mappedFeatures = sources.flatMap(({ source, contributions }) => remapFeatures(
    source, contributions, newLength,
    { ...featureRemapContext, sourceName: boundedSourceName(source.name) },
    newSeq,
  ));
  const allFeatures = newSeq ? coalesceFragmentFeatures(mappedFeatures, newSeq, "circular") : mappedFeatures;

  // This is deliberately an assertion rather than a filtering step: a
  // feature that cannot be represented inside the product is an operation
  // failure, not an annotation to discard silently.
  const invalidFeature = allFeatures.find((feature) =>
    !isFiniteInteger(feature.start)
    || !isFiniteInteger(feature.end)
    || feature.start < 1
    || feature.end < 1
    || feature.start > newLength
    || feature.end > newLength,
  );
  if (invalidFeature) {
    return {
      ok: false,
      error: `Ligation produced invalid feature coordinates for "${boundedFeatureName(invalidFeature.name)}" (${invalidFeature.start}..${invalidFeature.end}) in a ${newLength} bp construct.`,
      problems: [],
      junctions: [j1, j2],
    };
  }

  // ── 6. Build result plasmid ────────────────────────────────────────────────
  const newPlasmid: Plasmid = {
    id: createUniquePlasmidId([backbonePlasmid.id, insertPlasmid.id]),
    name: outputNameValue,
    length: newLength,
    topology: "circular",
    features: allFeatures,
    ...(newSeq != null ? { sequence: newSeq } : {}),
  };

  // Warn about pure blunt ligation (both junctions are blunt) or fragments
  // whose flanks share a single enzyme on both sides — both cases are valid
  // ligations but the result is not directional, so we surface a structured
  // hint without flipping `ok` to false.
  const successProblems: LigationProblem[] = [];
  const selfRisk = selfLigationRiskProblem(backbone, insert);
  if (selfRisk) successProblems.push(selfRisk);
  return {
    ok: true,
    problems: successProblems,
    plasmid: sanitizeRetainedGenBankTranslations(newPlasmid),
    junctions: [j1, j2],
    insertOrientation: orientation,
    provenance: {
      backbone: {
        name: boundedSourceName(backbonePlasmid.name),
        ...(backbonePlasmid.id ? { id: backbonePlasmid.id } : {}),
      },
      insert: {
        name: boundedSourceName(insertPlasmid.name),
        ...(insertPlasmid.id ? { id: insertPlasmid.id } : {}),
      },
    },
  };
}
