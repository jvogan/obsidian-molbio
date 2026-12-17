import { MULTIPART_TRANSFORM_REFUSAL } from "./multipart-guard";
/**
 * gateway.ts — Gateway (λ integrase) BP and LR recombination on real vectors.
 *
 *   BP:  attB + attP  →  attL + attR     (entry clone + ccdB by-product)
 *   LR:  attL + attR  →  attB + attP     (expression clone + donor-backbone by-product)
 *
 * Sites are not matched as whole vendor tokens. Every att site of one family
 * shares a 15 bp core region; strand exchange happens inside the 7 bp overlap
 * at its centre, and the arms either side of the core identify the site type:
 *
 *   site = [outer arm] + [15 bp core] + [inner arm]      (inner arm faces the cassette)
 *   attB = B-outer + core + B-inner      attP = P-outer + core + P-inner
 *   attL = P-outer + core + B-inner      attR = B-outer + core + P-inner
 *
 * That makes a 25 bp signature (5 + 15 + 5) — exactly the length of an attB
 * site, and short enough to be found in a real pDONR, pENTR or pDEST file
 * whose attP/attL/attR arms run 100–232 bp and differ between vectors. The
 * arms outside the signature are copied verbatim from the supplied molecules,
 * so a product carries its parents' own att arms rather than a canned token.
 *
 * Because both partners share the core, the crossover position inside it does
 * not change the product sequence: the junctions are exact for the inputs.
 *
 * Site model derived from the catalogued public fixtures (not from memory):
 *   attB1/attB2 GenBank PV932847.1 (pAX1-Purple expression clone)
 *   attP1/attP2 GenBank GU574772.1 (pP-ccdB donor vector)
 *   attL1/attL2 GenBank LC090755.1 (pMpGE_En03 entry vector)
 *   attR1/attR2 GenBank AB294425.1 (pGWB401 destination vector)
 * Family 1 and family 2 cores differ by a single base inside the overlap
 * region (…GTACAAA… vs …GTACAAG…), which is the att1/att2 specificity.
 *
 * Zero imports from obsidian or DOM — pure logic, unit-testable in Node.
 */

import type { Plasmid, Feature } from "./types";
import { reverseComplement } from "./bio";
import { dnaIupacBaseMask } from "./iupac-match";
import { sanitizeRetainedGenBankTranslations } from "./genbank-qualifiers";
import { repairDuplicateFeatureIds } from "./identity";
import { reverseComplementPlasmid } from "./rc-whole";
import { rotateOrigin } from "./rotate";

// ────────────────────────────────────────────────────────────────────────────
// att-site core model
// ────────────────────────────────────────────────────────────────────────────

/** att-site family: 1 recombines only with 1, 2 only with 2. */
export type AttFamily = 1 | 2;

/**
 * The 15 bp core region shared by attB, attP, attL and attR of one family.
 * The 7 bp overlap region where strand exchange happens is bases 4–10
 * (GTACAAA / GTACAAG); its last base is the only difference between the two
 * families, so an att1 site cannot recombine with an att2 site.
 */
const ATT_CORE: Record<AttFamily, string> = {
  1: "TTTGTACAAAAAAGC",
  2: "TTTGTACAAGAAAGC",
};

/** 5 bp immediately 5′ of the core; identifies which parent the outer arm came from. */
const ATT_OUTER_ARM: Record<"B" | "P", Record<AttFamily, string>> = {
  B: { 1: "ACAAG", 2: "ACCAC" },
  P: { 1: "CCAAC", 2: "CCAAC" },
};

/** 5 bp immediately 3′ of the core, on the side the cassette sits on. */
const ATT_INNER_ARM: Record<"B" | "P", Record<AttFamily, string>> = {
  B: { 1: "AGGCT", 2: "TGGGT" },
  P: { 1: "TGAAC", 2: "TGAAC" },
};

/** Length of the conserved signature this module matches: 5 + 15 + 5. */
export const ATT_SIGNATURE_LENGTH = 25;

/**
 * Bases of the signature on the 5′ side of the crossover: the 5 bp outer arm
 * plus 7 bp of core, which puts the cut inside the overlap region. Any cut
 * within the shared core yields the same product sequence.
 */
const ATT_CROSSOVER_OFFSET = 12;

/** Known att-site names used in Gateway simulation. */
export type AttSiteName = "attB1" | "attB2" | "attP1" | "attP2" | "attL1" | "attL2" | "attR1" | "attR2";

const ATT_SITE_ARMS: Record<AttSiteName, { outer: "B" | "P"; inner: "B" | "P"; family: AttFamily }> = {
  attB1: { outer: "B", inner: "B", family: 1 },
  attB2: { outer: "B", inner: "B", family: 2 },
  attP1: { outer: "P", inner: "P", family: 1 },
  attP2: { outer: "P", inner: "P", family: 2 },
  attL1: { outer: "P", inner: "B", family: 1 },
  attL2: { outer: "P", inner: "B", family: 2 },
  attR1: { outer: "B", inner: "P", family: 1 },
  attR2: { outer: "B", inner: "P", family: 2 },
};

function attSignature(name: AttSiteName): string {
  const { outer, inner, family } = ATT_SITE_ARMS[name];
  return ATT_OUTER_ARM[outer][family] + ATT_CORE[family] + ATT_INNER_ARM[inner][family];
}

/**
 * The 25 bp conserved signature matched for each site type, written 5′→3′ in
 * the site's own direction (inner arm last, so the cassette follows it).
 */
export const GATEWAY_ATT_SIGNATURES: Record<AttSiteName, string> = {
  attB1: attSignature("attB1"),
  attB2: attSignature("attB2"),
  attP1: attSignature("attP1"),
  attP2: attSignature("attP2"),
  attL1: attSignature("attL1"),
  attL2: attSignature("attL2"),
  attR1: attSignature("attR1"),
  attR2: attSignature("attR2"),
};

/**
 * Reference att sites taken verbatim from the catalogued public vectors, in
 * the orientation in which they flank a cassette: a family-1 site reads
 * forward and a family-2 site reads on the complementary strand, so
 * `attX1 + cassette + attX2` is a real molecule layout.
 *
 * These are reference material for fixtures and display, not the matcher —
 * detection uses GATEWAY_ATT_SIGNATURES, so vectors with different arm
 * lengths still work. Arm lengths differ by vector: attP ≈ 200–232 bp,
 * attR ≈ 125 bp, attL ≈ 100 bp, attB = 25 bp.
 *
 *   attB1/attB2  GenBank PV932847.1 (pAX1-Purple)   2725..2749 / 3627..3651
 *   attP1/attP2  GenBank GU574772.1 (pP-ccdB)         424..655 / 2305..2536
 *   attL1/attL2  GenBank LC090755.1 (pMpGE_En03)      569..668 / 1339..1438
 *   attR1/attR2  GenBank AB294425.1 (pGWB401)         338..462 / 1930..2054
 */
export const GATEWAY_SITES: Record<string, string> = {
  // attB sites — 25 bp, the minimal form that flanks an attB PCR product
  attB1: "ACAAGTTTGTACAAAAAAGCAGGCT",
  attB2: "ACCCAGCTTTCTTGTACAAAGTGGT",
  // attP sites — 232 bp as carried by the pP-ccdB donor vector
  attP1:
    "AAATAATGATTTTATTTTGACTGATAGTGACCTGTTCGTTGCAACAAATTGATGAGCAATGCTTTTTTATAATGCCAACTTTGTACAAAAAAGC"
    + "TGAACGAGAAACGTAAAATGATATAAATATCAATATATTAAATTAGATTTTGCATAAAAAACAGACTACATAATACTGTAAAACACAACATATCCAGTCACTATGAATCAACTACTTAGATGGTATTAGTGACCTGTA",
  attP2:
    "TACAGGTCACTAATACCATCTAAGTAGTTGATTCATAGTGACTGGATATGTTGTGTTTTACAGTATTATGTAGTCTGTTTTTTATGCAAAATCTAATTTAATATATTGATATTTATATCATTTTACGTTTCTCGTTCAGC"
    + "TTTCTTGTACAAAGTTGGCATTATAAGAAAGCATTGCTTATCAATTTGTTGCAACGAACAGGTCACTATCAGTCAAAATAAAATCATTATTT",
  // attL sites — 100 bp as carried by the pMpGE_En03 entry vector
  attL1:
    "CAAATAATGATTTTATTTTGACTGATAGTGACCTGTTCGTTGCAACAAATTGATGAGCAATGCTTTTTTATAATGCCAACTTTGTACAAAAAAGCAGGCT",
  attL2:
    "ACCCAGCTTTCTTGTACAAAGTTGGCATTATAAGAAAGCATTGCTTATCAATTTGTTGCAACGAACAGGTCACTATCAGTCAAAATAAAATCATTATTTG",
  // attR sites — 125 bp as carried by the pGWB401 destination vector
  attR1:
    "ACAAGTTTGTACAAAAAAGCTGAACGAGAAACGTAAAATGATATAAATATCAATATATTAAATTAGATTTTGCATAAAAAACAGACTACATAATACTGTAAAACACAACATATCCAGTCACTATG",
  attR2:
    "CATAGTGACTGGATATGTTGTGTTTTACAGTATTATGTAGTCTGTTTTTTATGCAAAATCTAATTTAATATATTGATATTTATATCATTTTACGTTTCTCGTTCAGCTTTCTTGTACAAAGTGGT",
};

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export interface AttSiteHit {
  /** 1-based start of the 25 bp conserved core signature on the forward strand. */
  position: number;
  name: AttSiteName;
  /** 1 when the site reads along the forward strand, -1 when it reads on the complement. */
  strand: 1 | -1;
  /**
   * Length of the matched signature (always ATT_SIGNATURE_LENGTH). The full
   * site extends further into vector-specific arms that are not matched.
   */
  length: number;
  /** True when the matched signature crosses the circular sequence origin. */
  wrapsOrigin?: boolean;
}

export type GatewayResult =
  | { ok: true; product: Plasmid; byProduct?: Plasmid; warnings: string[] }
  | { ok: false; error: string };

// ────────────────────────────────────────────────────────────────────────────
// Occurrence scanning (definite exact + IUPAC-possible competing hits)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Find exact occurrences without treating a circular origin as a hard
 * sequence boundary. Returning zero-based starts keeps coordinate conversion
 * in one place for both strands. A target longer than the molecule is not a
 * physically representable att site, even for a circular template.
 */
function findOccurrences(sequence: string, target: string, circular: boolean): number[] {
  if (target.length === 0 || sequence.length === 0) return [];
  if (!circular) {
    const starts: number[] = [];
    let pos = sequence.indexOf(target);
    while (pos >= 0) {
      starts.push(pos);
      pos = sequence.indexOf(target, pos + 1);
    }
    return starts;
  }
  if (target.length > sequence.length) return [];
  const starts: number[] = [];
  for (let start = 0; start < sequence.length; start++) {
    let matches = true;
    for (let offset = 0; offset < target.length; offset++) {
      if (sequence[(start + offset) % sequence.length] !== target[offset]) {
        matches = false;
        break;
      }
    }
    if (matches) starts.push(start);
  }
  return starts;
}

/**
 * Find IUPAC-compatible windows that are not definite exact matches (at least
 * one ambiguous base can resolve both to match and to disrupt the target).
 */
function findPossibleAmbiguousOccurrences(sequence: string, target: string, circular: boolean): number[] {
  if (target.length === 0 || sequence.length === 0 || target.length > sequence.length) return [];
  if (!/[^ACGT]/.test(sequence)) return [];
  const limit = circular ? sequence.length : sequence.length - target.length + 1;
  const targetMasks = Array.from(target, (base) => dnaIupacBaseMask(base) ?? 0);
  const starts: number[] = [];
  for (let start = 0; start < limit; start++) {
    let possible = true;
    let exact = true;
    for (let offset = 0; offset < target.length; offset++) {
      const ch = sequence[(start + offset) % sequence.length];
      const baseMask = dnaIupacBaseMask(ch) ?? 0;
      const tMask = targetMasks[offset];
      if (baseMask === 0 || (baseMask & tMask) === 0) {
        possible = false;
        break;
      }
      if ((baseMask & ~tMask) !== 0) {
        exact = false;
      }
    }
    if (possible && !exact) starts.push(start);
  }
  return starts;
}

// ────────────────────────────────────────────────────────────────────────────
// findAttSites
// ────────────────────────────────────────────────────────────────────────────

interface ScanContext {
  seq: string;
  revSeq: string;
  circular: boolean;
}

/** One reverse complement per scan: the modal scans every vault plasmid. */
function scanContext(plasmid: Plasmid): ScanContext | null {
  if (!plasmid?.sequence) return null;
  const seq = plasmid.sequence.toUpperCase();
  return { seq, revSeq: reverseComplement(seq), circular: plasmid.topology === "circular" };
}

function findNamedAttSitesIn(context: ScanContext, name: AttSiteName): AttSiteHit[] {
  const { seq, revSeq, circular } = context;
  const target = GATEWAY_ATT_SIGNATURES[name];
  const hits: AttSiteHit[] = [];

  for (const pos of findOccurrences(seq, target, circular)) {
    hits.push({
      position: pos + 1,
      name,
      strand: 1,
      length: target.length,
      ...(circular && pos + target.length > seq.length ? { wrapsOrigin: true } : {}),
    });
  }
  for (const rpos of findOccurrences(revSeq, target, circular)) {
    const fwdPos0 = circular
      ? ((seq.length - rpos - target.length) % seq.length + seq.length) % seq.length
      : seq.length - rpos - target.length;
    if (fwdPos0 < 0) continue;
    hits.push({
      position: fwdPos0 + 1,
      name,
      strand: -1,
      length: target.length,
      ...(circular && fwdPos0 + target.length > seq.length ? { wrapsOrigin: true } : {}),
    });
  }
  hits.sort((a, b) => a.position - b.position || b.strand - a.strand);
  return hits;
}

function findNamedAttSites(plasmid: Plasmid, name: AttSiteName): AttSiteHit[] {
  const context = scanContext(plasmid);
  return context ? findNamedAttSitesIn(context, name) : [];
}

function findPossibleNamedAttSites(plasmid: Plasmid, name: AttSiteName): AttSiteHit[] {
  const context = scanContext(plasmid);
  if (!context) return [];
  const { seq, revSeq, circular } = context;
  const target = GATEWAY_ATT_SIGNATURES[name];
  const hits: AttSiteHit[] = [];

  for (const pos of findPossibleAmbiguousOccurrences(seq, target, circular)) {
    hits.push({
      position: pos + 1,
      name,
      strand: 1,
      length: target.length,
      ...(circular && pos + target.length > seq.length ? { wrapsOrigin: true } : {}),
    });
  }
  for (const rpos of findPossibleAmbiguousOccurrences(revSeq, target, circular)) {
    const fwdPos0 = circular
      ? ((seq.length - rpos - target.length) % seq.length + seq.length) % seq.length
      : seq.length - rpos - target.length;
    if (fwdPos0 < 0) continue;
    hits.push({
      position: fwdPos0 + 1,
      name,
      strand: -1,
      length: target.length,
      ...(circular && fwdPos0 + target.length > seq.length ? { wrapsOrigin: true } : {}),
    });
  }
  hits.sort((a, b) => a.position - b.position || b.strand - a.strand);
  return hits;
}

/**
 * Scan a plasmid's sequence for att-site occurrences of the given type.
 * Searches both strands. Returns hits sorted by position (ascending).
 *
 * @param plasmid - The plasmid to search. Must have a `sequence` property.
 * @param siteType - Which att-site family to search: "attB", "attP", "attL", or "attR".
 */
export function findAttSites(
  plasmid: Plasmid,
  siteType: "attB" | "attP" | "attL" | "attR",
): AttSiteHit[] {
  const context = scanContext(plasmid);
  if (!context) return [];
  const candidates: AttSiteName[] = [`${siteType}1` as AttSiteName, `${siteType}2` as AttSiteName];
  return candidates
    .flatMap((name) => findNamedAttSitesIn(context, name))
    .sort((a, b) => a.position - b.position);
}

// ────────────────────────────────────────────────────────────────────────────
// Input validation
// ────────────────────────────────────────────────────────────────────────────

function reactionInputError(molecule: Plasmid, label: string): string | null {
  if (!molecule || typeof molecule !== "object") {
    return `${label} must be a plasmid object.`;
  }
  if (molecule.multipart) return MULTIPART_TRANSFORM_REFUSAL;
  if (typeof molecule.sequence !== "string" || molecule.sequence.length === 0) {
    return `${label} has no sequence`;
  }
  if (!Number.isSafeInteger(molecule.length) || molecule.length !== molecule.sequence.length) {
    return `${label} length metadata (${molecule.length}) does not match its sequence length (${molecule.sequence.length}).`;
  }
  if (molecule.topology !== "linear" && molecule.topology !== "circular") {
    return `${label} topology must be linear or circular.`;
  }
  if (!/^[ACGTNRYSWKMBDHV]+$/i.test(molecule.sequence)) {
    return `${label} sequence must contain only DNA IUPAC characters.`;
  }
  if (!Array.isArray(molecule.features)) {
    return `${label} features must be an array.`;
  }
  const malformedFeatureIndex = molecule.features.findIndex((feature) =>
    !feature
    || typeof feature !== "object"
    || !Number.isSafeInteger(feature.start)
    || !Number.isSafeInteger(feature.end)
    || feature.start < 1
    || feature.end < 1
    || feature.start > molecule.length
    || feature.end > molecule.length
    || (molecule.topology === "linear" && feature.start > feature.end)
    || (feature.strand !== 1 && feature.strand !== -1 && feature.strand !== 0),
  );
  if (malformedFeatureIndex >= 0) {
    const malformedFeature = molecule.features[malformedFeatureIndex];
    const featureName = typeof malformedFeature === "object" && malformedFeature
      ? malformedFeature.name
      : undefined;
    return `${label} feature "${String(featureName || "unnamed feature").slice(0, 80)}" has invalid coordinates or strand.`;
  }
  return null;
}

// ────────────────────────────────────────────────────────────────────────────
// Reaction geometry
// ────────────────────────────────────────────────────────────────────────────

interface PreparedReactionPair {
  molecule: Plasmid;
  first: AttSiteHit;
  second: AttSiteHit;
  /** Zero-based split index on this molecule's forward strand, inside site 1's overlap. */
  firstCrossover: number;
  /** Zero-based split index inside site 2's overlap; always greater than firstCrossover. */
  secondCrossover: number;
  readFromComplement: boolean;
  rotatedAcrossOrigin: boolean;
  possibleCompetingWarnings: string[];
}

/** Where the crossover falls on the forward strand for one detected site. */
function crossoverIndex(hit: AttSiteHit, length: number): number {
  const start0 = hit.position - 1;
  const offset = hit.strand === 1
    ? ATT_CROSSOVER_OFFSET
    : ATT_SIGNATURE_LENGTH - ATT_CROSSOVER_OFFSET;
  return (start0 + offset) % length;
}

/**
 * Normalize a molecule so its family-1 site reads forward, its family-2 site
 * reads on the complement, and the cassette between them runs from the first
 * crossover to the second without crossing the supplied origin.
 *
 * Real vectors need all three normalizations: a pDONR/pDEST file may carry the
 * cassette on either strand (pGWB401 reads attR1 forward, pAX1-Gm-GW reads it
 * on the complement), and a circular record may be numbered so the cassette
 * spans position 1. Both are representation, not biology, so they are fixed by
 * reverse-complementing or rotating rather than rejected.
 */
function prepareReactionPair(
  molecule: Plasmid,
  firstName: AttSiteName,
  secondName: AttSiteName,
  moleculeLabel: string,
  accumulated: { readFromComplement: boolean; rotatedAcrossOrigin: boolean; possibleCompetingWarnings?: string[] } = {
    readFromComplement: false,
    rotatedAcrossOrigin: false,
  },
  pass = 0,
): PreparedReactionPair | { error: string } {
  if (pass > 3) {
    return { error: `${moleculeLabel} ${firstName}/${secondName} coordinates could not be normalized.` };
  }

  // Record possible ambiguous competing sites on the original input molecule so
  // warning positions and strands match the user's source coordinates.
  const possibleCompetingWarnings = accumulated.possibleCompetingWarnings ?? (() => {
    const warnings: string[] = [];
    for (const siteName of [firstName, secondName] as const) {
      const possible = findPossibleNamedAttSites(molecule, siteName);
      if (possible.length > 0) {
        const locs = possible.slice(0, 3).map((hit) => `${hit.position} (${hit.strand === 1 ? "+" : "−"})`).join(", ");
        warnings.push(
          `${moleculeLabel} contains ${possible.length} ambiguous IUPAC window${possible.length === 1 ? "" : "s"} `
          + `compatible with a competing ${siteName} signature (at ${locs}${possible.length > 3 ? `, and ${possible.length - 3} more` : ""}); `
          + "resolve ambiguous bases before relying on a unique recombination outcome.",
        );
      }
    }
    return warnings;
  })();

  const firstHits = findNamedAttSites(molecule, firstName);
  const secondHits = findNamedAttSites(molecule, secondName);
  if (firstHits.length === 0) return { error: `${moleculeLabel} missing ${firstName}` };
  if (firstHits.length > 1) {
    return {
      error: `${moleculeLabel} has ${firstHits.length} ${firstName} sites; ambiguous selection. `
        + `Use a molecule with exactly one ${firstName}.`,
    };
  }
  if (secondHits.length === 0) return { error: `${moleculeLabel} missing ${secondName}` };
  if (secondHits.length > 1) {
    return {
      error: `${moleculeLabel} has ${secondHits.length} ${secondName} sites; ambiguous selection. `
        + `Use a molecule with exactly one ${secondName}.`,
    };
  }

  const first = firstHits[0];
  const second = secondHits[0];

  if (first.strand === second.strand) {
    return {
      error: `${moleculeLabel} ${firstName} and ${secondName} point the same way. `
        + "A Gateway cassette needs the two sites facing each other, one on each strand, "
        + "so that double recombination exchanges the cassette instead of excising it.",
    };
  }

  const circular = molecule.topology === "circular";

  if (circular && (first.wrapsOrigin || second.wrapsOrigin)) {
    const rotation = rotateOrigin(molecule, first.position);
    if (!rotation.ok || !rotation.plasmid) {
      return { error: rotation.error ?? `Could not normalize ${moleculeLabel} circular coordinates.` };
    }
    return prepareReactionPair(
      rotation.plasmid,
      firstName,
      secondName,
      moleculeLabel,
      { ...accumulated, rotatedAcrossOrigin: true, possibleCompetingWarnings },
      pass + 1,
    );
  }

  if (first.strand === -1) {
    const flipped = reverseComplementPlasmid(molecule);
    return prepareReactionPair(
      flipped,
      firstName,
      secondName,
      moleculeLabel,
      { ...accumulated, readFromComplement: !accumulated.readFromComplement, possibleCompetingWarnings },
      pass + 1,
    );
  }

  const firstEnd = first.position + ATT_SIGNATURE_LENGTH - 1;
  const secondEnd = second.position + ATT_SIGNATURE_LENGTH - 1;
  const overlapping = first.position <= secondEnd && second.position <= firstEnd;
  if (overlapping) {
    return { error: `${moleculeLabel} ${firstName}/${secondName} core signatures overlap in the sequence.` };
  }

  const firstCrossover = crossoverIndex(first, molecule.length);
  const secondCrossover = crossoverIndex(second, molecule.length);

  if (firstCrossover > secondCrossover) {
    if (!circular) {
      return { error: `${moleculeLabel} ${firstName} must precede ${secondName} on a linear molecule.` };
    }
    const rotation = rotateOrigin(molecule, first.position);
    if (!rotation.ok || !rotation.plasmid) {
      return { error: rotation.error ?? `Could not normalize ${moleculeLabel} circular coordinates.` };
    }
    return prepareReactionPair(
      rotation.plasmid,
      firstName,
      secondName,
      moleculeLabel,
      { ...accumulated, rotatedAcrossOrigin: true, possibleCompetingWarnings },
      pass + 1,
    );
  }

  return {
    molecule,
    first,
    second,
    firstCrossover,
    secondCrossover,
    readFromComplement: accumulated.readFromComplement,
    rotatedAcrossOrigin: accumulated.rotatedAcrossOrigin,
    possibleCompetingWarnings,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Feature remapping helpers
// ────────────────────────────────────────────────────────────────────────────

type InclusiveSegment = readonly [start: number, end: number];

/** Expand an origin-wrapping feature into ordinary inclusive segments. */
function featureSegments(feature: Feature, molecule: Plasmid): InclusiveSegment[] {
  if (feature.start <= feature.end) return [[feature.start, feature.end]];
  if (molecule.topology !== "circular") return [];
  return [[feature.start, molecule.length], [1, feature.end]];
}

function segmentsIntersect(a: InclusiveSegment, b: InclusiveSegment): boolean {
  return a[0] <= b[1] && b[0] <= a[1];
}

/**
 * Preserve a backbone feature only when none of its circular segments touch
 * the replaced interval. Coordinates after the interval move by `delta`, while
 * coordinates before it remain fixed. Mapping the two endpoints independently
 * is essential for a feature that wraps the product origin.
 */
function remapDestinationFeature(
  feature: Feature,
  molecule: Plasmid,
  replacedStart: number,
  replacedEnd: number,
  delta: number,
): Feature | null {
  const segments = featureSegments(feature, molecule);
  if (segments.length === 0) return null;
  const replaced: InclusiveSegment = [replacedStart, replacedEnd];
  if (segments.some((segment) => segmentsIntersect(segment, replaced))) return null;
  const mapCoordinate = (position: number): number =>
    position > replacedEnd ? position + delta : position;
  return {
    ...feature,
    start: mapCoordinate(feature.start),
    end: mapCoordinate(feature.end),
  };
}

/** Preserve a cassette feature only when every one of its segments is in the cassette. */
function remapInsertedFeature(
  feature: Feature,
  molecule: Plasmid,
  insertStart: number,
  insertEnd: number,
  offset: number,
): Feature | null {
  const segments = featureSegments(feature, molecule);
  if (
    segments.length === 0
    || !segments.every(([start, end]) => start >= insertStart && end <= insertEnd)
  ) {
    return null;
  }
  return { ...feature, start: feature.start + offset, end: feature.end + offset };
}

/**
 * Annotate the 25 bp core signature of a recombined site around its crossover.
 * The arms either side extend further into parent-specific sequence, so only
 * the conserved signature is claimed. Wraps the origin on a circular product;
 * a signature that would run off a linear product end is reported clipped.
 */
function recombinedAttFeature(
  name: AttSiteName,
  crossover: number,
  strand: 1 | -1,
  productLength: number,
  topology: Plasmid["topology"],
): Feature | null {
  const offset = strand === 1 ? ATT_CROSSOVER_OFFSET : ATT_SIGNATURE_LENGTH - ATT_CROSSOVER_OFFSET;
  const start = crossover - offset + 1;
  const end = crossover + (ATT_SIGNATURE_LENGTH - offset);
  if (topology === "circular") {
    const wrap = (position: number): number => ((position - 1) % productLength + productLength) % productLength + 1;
    return { name, start: wrap(start), end: wrap(end), strand, type: "misc_recomb" };
  }
  const clippedStart = Math.max(1, start);
  const clippedEnd = Math.min(productLength, end);
  if (clippedEnd < clippedStart) return null;
  return { name, start: clippedStart, end: clippedEnd, strand, type: "misc_recomb" };
}

// ────────────────────────────────────────────────────────────────────────────
// Shared recombination
// ────────────────────────────────────────────────────────────────────────────

interface RecombinationPlan {
  /** Molecule contributing the cassette: the attB molecule in BP, the entry clone in LR. */
  insert: PreparedReactionPair;
  /** Molecule contributing the backbone: the donor vector in BP, the destination in LR. */
  recipient: PreparedReactionPair;
  /** Sites created on the product, in family order. */
  productSites: readonly [AttSiteName, AttSiteName];
  /** Sites created on the by-product, in family order. */
  byProductSites: readonly [AttSiteName, AttSiteName];
  productName: string;
  byProductName: string;
}

/**
 * Exchange the two cassettes at their crossovers. The product keeps the
 * recipient's backbone and outer att arms with the insert molecule's cassette
 * and inner arms; the by-product is the mirror image. Both junctions are the
 * parents' own sequence either side of the shared core, so no att sequence is
 * invented.
 */
function recombineAtCrossovers(plan: RecombinationPlan): { product: Plasmid; byProduct: Plasmid } {
  const { insert, recipient } = plan;
  const insertSeq = insert.molecule.sequence!.toUpperCase();
  const recipientSeq = recipient.molecule.sequence!.toUpperCase();

  const insertCassette = insertSeq.slice(insert.firstCrossover, insert.secondCrossover);
  const recipientCassette = recipientSeq.slice(recipient.firstCrossover, recipient.secondCrossover);

  // ── Product: recipient backbone + insert cassette ──
  const productSeq = recipientSeq.slice(0, recipient.firstCrossover)
    + insertCassette
    + recipientSeq.slice(recipient.secondCrossover);
  const productDelta = insertCassette.length - recipientCassette.length;
  const productBackboneFeatures = (recipient.molecule.features ?? []).flatMap((feature) => {
    const remapped = remapDestinationFeature(
      feature,
      recipient.molecule,
      recipient.firstCrossover + 1,
      recipient.secondCrossover,
      productDelta,
    );
    return remapped ? [remapped] : [];
  });
  const productCassetteFeatures = (insert.molecule.features ?? []).flatMap((feature) => {
    const remapped = remapInsertedFeature(
      feature,
      insert.molecule,
      insert.firstCrossover + 1,
      insert.secondCrossover,
      recipient.firstCrossover - insert.firstCrossover,
    );
    return remapped ? [remapped] : [];
  });
  const productFirstSite = recombinedAttFeature(
    plan.productSites[0],
    recipient.firstCrossover,
    1,
    productSeq.length,
    recipient.molecule.topology,
  );
  const productSecondSite = recombinedAttFeature(
    plan.productSites[1],
    recipient.firstCrossover + insertCassette.length,
    -1,
    productSeq.length,
    recipient.molecule.topology,
  );
  const product = repairDuplicateFeatureIds<Plasmid>({
    name: plan.productName,
    length: productSeq.length,
    // Double recombination replaces the recipient's cassette; it does not
    // invent a covalent end-to-end join when a linear recipient was supplied.
    topology: recipient.molecule.topology,
    sequence: productSeq,
    features: [
      ...productBackboneFeatures,
      ...(productFirstSite ? [productFirstSite] : []),
      ...productCassetteFeatures,
      ...(productSecondSite ? [productSecondSite] : []),
    ],
  });

  // ── By-product: insert molecule's backbone + recipient cassette ──
  const byProductSeq = insertSeq.slice(0, insert.firstCrossover)
    + recipientCassette
    + insertSeq.slice(insert.secondCrossover);
  const byProductDelta = recipientCassette.length - insertCassette.length;
  const byProductBackboneFeatures = (insert.molecule.features ?? []).flatMap((feature) => {
    const remapped = remapDestinationFeature(
      feature,
      insert.molecule,
      insert.firstCrossover + 1,
      insert.secondCrossover,
      byProductDelta,
    );
    return remapped ? [remapped] : [];
  });
  const byProductCassetteFeatures = (recipient.molecule.features ?? []).flatMap((feature) => {
    const remapped = remapInsertedFeature(
      feature,
      recipient.molecule,
      recipient.firstCrossover + 1,
      recipient.secondCrossover,
      insert.firstCrossover - recipient.firstCrossover,
    );
    return remapped ? [remapped] : [];
  });
  const byProductFirstSite = recombinedAttFeature(
    plan.byProductSites[0],
    insert.firstCrossover,
    1,
    byProductSeq.length,
    insert.molecule.topology,
  );
  const byProductSecondSite = recombinedAttFeature(
    plan.byProductSites[1],
    insert.firstCrossover + recipientCassette.length,
    -1,
    byProductSeq.length,
    insert.molecule.topology,
  );
  const byProduct = repairDuplicateFeatureIds<Plasmid>({
    name: plan.byProductName,
    length: byProductSeq.length,
    topology: insert.molecule.topology,
    sequence: byProductSeq,
    features: [
      ...byProductBackboneFeatures,
      ...(byProductFirstSite ? [byProductFirstSite] : []),
      ...byProductCassetteFeatures,
      ...(byProductSecondSite ? [byProductSecondSite] : []),
    ],
  });

  return { product, byProduct };
}

/** Representation notes: what had to be re-read or renumbered to run the reaction. */
function normalizationWarnings(
  entries: readonly { label: string; prepared: PreparedReactionPair }[],
): string[] {
  const complement = entries.filter(({ prepared }) => prepared.readFromComplement).map(({ label }) => label);
  const rotated = entries.filter(({ prepared }) => prepared.rotatedAcrossOrigin).map(({ label }) => label);
  const notes: string[] = [];
  if (complement.length > 0) {
    notes.push(
      `${complement.join(" and ")} carried the att cassette on the complementary strand; `
      + "coordinates were read from that strand so the family-1 → family-2 cassette runs forward. "
      + "The product sequence is unaffected; its numbering follows the recombined molecule.",
    );
  }
  if (rotated.length > 0) {
    notes.push(
      `${rotated.join(" and ")} circular coordinates were renumbered at the family-1 att site `
      + "to keep the cassette contiguous across the supplied origin.",
    );
  }
  return notes;
}

const SELECTION_CAVEAT =
  "Only the two recombination products are modelled. A real reaction also leaves unreacted substrates "
  + "and single-crossover intermediates, and clone selection (ccdB counter-selection plus the marker swap) "
  + "is not simulated — sequence-verify the finished construct.";

// ────────────────────────────────────────────────────────────────────────────
// BP Reaction
// ────────────────────────────────────────────────────────────────────────────

/**
 * BP reaction: an attB-flanked molecule (attB1 … attB2 around the gene of
 * interest — a PCR product or an expression clone) + a pDONR-type donor vector
 * (attP1 … attP2 around ccdB) → entry clone (product) + ccdB by-product.
 *
 * Real biology:
 *   attB1 × attP1  →  attL1 (entry clone)  +  attR1 (by-product)
 *   attB2 × attP2  →  attL2 (entry clone)  +  attR2 (by-product)
 *
 * The entry clone is the donor vector's backbone up to the crossover inside
 * attP1's overlap, then the attB molecule's cassette, then the donor vector
 * again from attP2's overlap — so its junctions read as real attL1/attL2 made
 * from this vector's P arms and the insert's B arms.
 *
 * @param donor       - Linear or circular DNA with attB1 and attB2 sites.
 * @param destination - pDONR-type donor vector with attP1 and attP2 sites.
 */
export function bpReaction(donor: Plasmid, destination: Plasmid): GatewayResult {
  const donorInputError = reactionInputError(donor, "Donor plasmid");
  if (donorInputError) return { ok: false, error: donorInputError };
  const destinationInputError = reactionInputError(destination, "Destination plasmid");
  if (destinationInputError) return { ok: false, error: destinationInputError };

  const preparedDonor = prepareReactionPair(donor, "attB1", "attB2", "Donor");
  if ("error" in preparedDonor) return { ok: false, error: preparedDonor.error };
  const preparedDestination = prepareReactionPair(destination, "attP1", "attP2", "Destination");
  if ("error" in preparedDestination) return { ok: false, error: preparedDestination.error };

  const { product, byProduct } = recombineAtCrossovers({
    insert: preparedDonor,
    recipient: preparedDestination,
    productSites: ["attL1", "attL2"],
    byProductSites: ["attR1", "attR2"],
    productName: `${donor.name}_${destination.name}_entry`,
    byProductName: `${donor.name}_${destination.name}_byproduct`,
  });

  const warnings = [
    "BP recombination: attB1 × attP1 → attL1 + attR1 and attB2 × attP2 → attL2 + attR2, "
      + "by strand exchange inside the 7 bp att overlap. The entry clone keeps this donor vector's own "
      + "attP-derived arms and the insert's attB-derived arms, so the attL junctions are exact for these inputs.",
    ...normalizationWarnings([
      { label: "The donor", prepared: preparedDonor },
      { label: "the donor vector", prepared: preparedDestination },
    ]),
    ...preparedDonor.possibleCompetingWarnings,
    ...preparedDestination.possibleCompetingWarnings,
    SELECTION_CAVEAT,
  ];

  return {
    ok: true,
    product: sanitizeRetainedGenBankTranslations(product),
    byProduct: sanitizeRetainedGenBankTranslations(byProduct),
    warnings,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// LR Reaction
// ────────────────────────────────────────────────────────────────────────────

/**
 * LR reaction: entry clone (attL1 … attL2 around the insert) + destination
 * vector (attR1 … attR2 around ccdB) → expression clone (product) + donor
 * backbone carrying ccdB (by-product).
 *
 * Real biology:
 *   attL1 × attR1  →  attB1 (expression clone)  +  attP1 (by-product)
 *   attL2 × attR2  →  attB2 (expression clone)  +  attP2 (by-product)
 *
 * @param entryClone       - Entry clone with attL1 and attL2 sites.
 * @param expressionVector - Destination expression vector with attR1 and attR2.
 */
export function lrReaction(entryClone: Plasmid, expressionVector: Plasmid): GatewayResult {
  const entryInputError = reactionInputError(entryClone, "Entry clone");
  if (entryInputError) return { ok: false, error: entryInputError };
  const expressionInputError = reactionInputError(expressionVector, "Expression vector");
  if (expressionInputError) return { ok: false, error: expressionInputError };

  const preparedEntry = prepareReactionPair(entryClone, "attL1", "attL2", "Entry clone");
  if ("error" in preparedEntry) return { ok: false, error: preparedEntry.error };
  const preparedExpression = prepareReactionPair(expressionVector, "attR1", "attR2", "Expression vector");
  if ("error" in preparedExpression) return { ok: false, error: preparedExpression.error };

  const { product, byProduct } = recombineAtCrossovers({
    insert: preparedEntry,
    recipient: preparedExpression,
    productSites: ["attB1", "attB2"],
    byProductSites: ["attP1", "attP2"],
    productName: `${entryClone.name}_${expressionVector.name}_expression`,
    byProductName: `${entryClone.name}_${expressionVector.name}_byproduct`,
  });

  const warnings = [
    "LR recombination: attL1 × attR1 → attB1 + attP1 and attL2 × attR2 → attB2 + attP2, "
      + "by strand exchange inside the 7 bp att overlap. The expression clone keeps this destination "
      + "vector's attR-derived arms and the entry clone's attL-derived arms, so the 25 bp attB junctions are exact.",
    ...normalizationWarnings([
      { label: "The entry clone", prepared: preparedEntry },
      { label: "the destination vector", prepared: preparedExpression },
    ]),
    ...preparedEntry.possibleCompetingWarnings,
    ...preparedExpression.possibleCompetingWarnings,
    SELECTION_CAVEAT,
  ];

  return {
    ok: true,
    product: sanitizeRetainedGenBankTranslations(product),
    byProduct: sanitizeRetainedGenBankTranslations(byProduct),
    warnings,
  };
}
