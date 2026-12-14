/**
 * type-iis.ts — Pure Type IIS restriction enzyme geometry.
 *
 * Type IIS enzymes cut outside an asymmetric recognition site. This module
 * turns the recognition-site scanner output from restrict.ts into physical
 * cut coordinates and observed sticky-end sequences. It has zero Obsidian
 * imports and is safe to bundle into tests, bridge tools, MCP tools, and
 * future primer/assembly planners.
 */

import { reverseComplement } from "./bio";
import {
  findEnzyme,
  findRestrictionSites,
  isTypeIIs,
  resolveTypeIIsCutOffsets,
  type Enzyme,
  type RestrictionSite,
} from "./restrict";
import { positiveModulo } from "./coordinates";

export type TypeIIsInput = string | Enzyme;

export interface TypeIIsCutGeometry {
  enzyme: Enzyme;
  site: RestrictionSite;
  /** 1-based inclusive start of the recognition window on the top strand. */
  siteStart: number;
  /** 1-based inclusive end of the recognition window on the top strand. */
  siteEnd: number;
  /**
   * 0-based cut coordinate on the top strand. Coordinate 0 is before base 1;
   * coordinate N is after the last base of an N-bp linear sequence.
   */
  topCut: number;
  /** 0-based cut coordinate on the bottom strand, in the same top-strand frame. */
  bottomCut: number;
  /** Cut coordinate normalized into 0..N-1 for circular sequences. */
  normalizedTopCut: number;
  /** Cut coordinate normalized into 0..N-1 for circular sequences. */
  normalizedBottomCut: number;
  /** Lower raw cut coordinate bounding the sticky-end span. */
  overhangStart: number;
  /** Upper raw cut coordinate bounding the sticky-end span. */
  overhangEnd: number;
  /** Sticky-end sequence, read 5' to 3' on the protruding strand. */
  overhangSequence: string;
  /** Strand carrying the protruding overhang. */
  overhangStrand: 1 | -1;
  overhangLength: number;
  overhangSide: "5prime" | "3prime";
  cutOffset: number;
  topCutOffset: number;
  bottomCutOffset: number;
  /** True when a linear sequence does not include enough flanking bases. */
  outOfBounds: boolean;
}

function normalizeSequence(seq: string): string {
  return seq.toUpperCase().replace(/\s+/g, "");
}

function extractHalfOpen(
  sequence: string,
  start: number,
  end: number,
  topology: "linear" | "circular",
): string {
  const upper = normalizeSequence(sequence);
  const len = upper.length;
  const span = end - start;
  if (span <= 0 || len === 0) return "";

  if (topology === "linear") {
    if (start < 0 || end > len) return "";
    return upper.slice(start, end);
  }

  let out = "";
  for (let i = 0; i < span; i++) {
    out += upper[positiveModulo(start + i, len)];
  }
  return out;
}

export function resolveTypeIIsEnzyme(input: TypeIIsInput): Enzyme | null {
  const enzyme = typeof input === "string" ? findEnzyme(input) : input;
  if (!enzyme || !isTypeIIs(enzyme)) return null;
  return enzyme;
}

export function requireTypeIIsEnzyme(input: TypeIIsInput): Enzyme {
  const enzyme = resolveTypeIIsEnzyme(input);
  if (!enzyme) {
    const name = typeof input === "string" ? input : input?.name ?? "unknown";
    throw new Error(`Unknown or non-Type IIS enzyme: ${name}`);
  }
  return enzyme;
}

/**
 * Compute Type IIS cut geometry for one recognition-site hit.
 *
 * For a + strand hit, `cutOffset` is measured downstream of the recognition
 * site's right edge. For a - strand hit, the enzyme is bound to the bottom
 * strand, so downstream is toward smaller top-strand coordinates.
 */
export function geometryForTypeIIsSite(
  sequence: string,
  site: RestrictionSite,
  topology: "linear" | "circular" = "linear",
): TypeIIsCutGeometry {
  if (typeof sequence !== "string") {
    throw new TypeError("Type IIS geometry requires a DNA sequence string.");
  }
  if (topology !== "linear" && topology !== "circular") {
    throw new RangeError('Type IIS topology must be "linear" or "circular".');
  }
  if (!site || typeof site !== "object") {
    throw new TypeError("Type IIS geometry requires a restriction-site record.");
  }
  const enzyme = requireTypeIIsEnzyme(site.enzyme);
  const meta = enzyme.typeIIs!;
  const { topCutOffset, bottomCutOffset } = resolveTypeIIsCutOffsets(meta);
  const upper = normalizeSequence(sequence);
  const seqLen = upper.length;
  const recoLen = enzyme.recognition.length;
  if (!Number.isSafeInteger(site.position) || site.position < 1 || site.position > seqLen) {
    throw new RangeError(`Type IIS site position must be a safe integer in [1, ${seqLen}].`);
  }
  if (site.strand !== 1 && site.strand !== -1) {
    throw new RangeError("Type IIS site strand must be 1 or -1.");
  }
  if (
    recoLen > seqLen
    || (topology === "linear" && site.position + recoLen - 1 > seqLen)
  ) {
    throw new RangeError("Type IIS recognition window lies outside the supplied molecule.");
  }
  const start0 = site.position - 1;
  const siteEnd = site.position + recoLen - 1;

  let topCut: number;
  let bottomCut: number;
  let overhangStrand: 1 | -1;

  if (site.strand === 1) {
    topCut = start0 + recoLen + topCutOffset;
    bottomCut = start0 + recoLen + bottomCutOffset;
    overhangStrand = meta.overhangSide === "5prime" ? 1 : -1;
  } else {
    topCut = start0 - bottomCutOffset;
    bottomCut = start0 - topCutOffset;
    overhangStrand = meta.overhangSide === "5prime" ? -1 : 1;
  }

  const overhangStart = Math.min(topCut, bottomCut);
  const overhangEnd = Math.max(topCut, bottomCut);
  const outOfBounds = topology === "linear" && (overhangStart < 0 || overhangEnd > seqLen);
  const topSegment = extractHalfOpen(upper, overhangStart, overhangEnd, topology);
  const overhangSequence = overhangStrand === 1 ? topSegment : reverseComplement(topSegment);

  return {
    enzyme,
    site: { ...site, enzyme },
    siteStart: site.position,
    siteEnd,
    topCut,
    bottomCut,
    normalizedTopCut: seqLen > 0 ? positiveModulo(topCut, seqLen) : topCut,
    normalizedBottomCut: seqLen > 0 ? positiveModulo(bottomCut, seqLen) : bottomCut,
    overhangStart,
    overhangEnd,
    overhangSequence,
    overhangStrand,
    overhangLength: meta.overhangLength,
    overhangSide: meta.overhangSide,
    cutOffset: topCutOffset,
    topCutOffset,
    bottomCutOffset,
    outOfBounds,
  };
}

export function findTypeIIsSites(
  sequence: string,
  enzymeInput: TypeIIsInput,
  topology: "linear" | "circular" = "linear",
): RestrictionSite[] {
  if (topology !== "linear" && topology !== "circular") {
    throw new RangeError('Type IIS topology must be "linear" or "circular".');
  }
  const enzyme = requireTypeIIsEnzyme(enzymeInput);
  return findRestrictionSites(normalizeSequence(sequence), [enzyme], topology);
}

export function findTypeIIsCuts(
  sequence: string,
  enzymeInput: TypeIIsInput,
  topology: "linear" | "circular" = "linear",
): TypeIIsCutGeometry[] {
  return findTypeIIsSites(sequence, enzymeInput, topology)
    .map((site) => geometryForTypeIIsSite(sequence, site, topology));
}

export function recognitionWindowForSite(sequence: string, site: RestrictionSite): string {
  const enzyme = requireTypeIIsEnzyme(site.enzyme);
  return extractHalfOpen(
    sequence,
    site.position - 1,
    site.position - 1 + enzyme.recognition.length,
    "linear",
  );
}

export function primerTailForTypeIIs(
  enzymeInput: TypeIIsInput,
  overhang: string,
  options: {
    spacer?: string;
    fillerBase?: "A" | "C" | "G" | "T";
  } = {},
): string {
  const enzyme = requireTypeIIsEnzyme(enzymeInput);
  const meta = enzyme.typeIIs!;
  const spacer = normalizeSequence(options.spacer ?? "TTT");
  const fillerBase = options.fillerBase ?? "A";
  const oh = normalizeSequence(overhang);
  if (!/^[ACGT]*$/.test(spacer)) {
    throw new Error(`Type IIS primer spacer must be A/C/G/T only (got "${options.spacer}").`);
  }
  if (!/^[ACGT]$/.test(fillerBase)) {
    throw new Error(`Type IIS primer filler base must be A/C/G/T (got "${String(fillerBase)}").`);
  }
  if (!/^[ACGT]+$/.test(oh)) {
    throw new Error(`Type IIS overhang must be A/C/G/T only (got "${overhang}").`);
  }
  if (oh.length !== meta.overhangLength) {
    throw new Error(`${enzyme.name} overhang must be ${meta.overhangLength} bp (got ${oh.length}).`);
  }
  const { topCutOffset } = resolveTypeIIsCutOffsets(meta);
  if (meta.overhangSide !== "5prime" || topCutOffset < 0) {
    throw new Error(
      `${enzyme.name} cut geometry is not supported for Golden Gate primer tails; ` +
      "the current tail model requires a downstream 5′ overhang.",
    );
  }
  return `${spacer}${enzyme.recognition}${fillerBase.repeat(topCutOffset)}${oh}`;
}
