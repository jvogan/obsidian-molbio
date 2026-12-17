/**
 * digest.ts — Restriction digest simulator.
 *
 * Simulates cutting a plasmid with one or more Type II restriction enzymes and
 * returns the resulting fragments with their coordinates, sequences, and end
 * labels. The results are useful for gel-electrophoresis prediction, cloning
 * strategy planning, and as input to ligation simulation.
 *
 * Zero imports from obsidian or DOM — this file is unit-testable in plain
 * Node and can be reused by the UI, CLI, and MCP tools.
 *
 * ### Cut-position model (overhang-aware offsets)
 *
 * For a palindromic Type II enzyme with recognition sequence of length L and
 * overhang k (positive = 5', negative = 3', 0 = blunt), the top-strand cut
 * falls between 0-based positions `offset` and `offset+1` within the
 * recognition sequence, where:
 *
 *   - k > 0  (5' overhang): offset = (L − k) / 2
 *   - k < 0  (3' overhang): offset = L − (L − |k|) / 2
 *   - k = 0  (blunt):        offset = L / 2
 *
 * Verification:
 *   - EcoRI  (GAATTC, L=6, k=4):  offset=1 → G↓AATTC ✓
 *   - KpnI   (GGTACC, L=6, k=−4): offset=5 → GGTAC↓C ✓
 *   - SmaI   (CCCGGG, L=6, k=0):  offset=3 → CCC↓GGG ✓
 *
 * All fragment lengths are self-consistent: they always sum to `plasmid.length`
 * for any digest that produces ≥1 cut on a circular plasmid, and to
 * `plasmid.length` for any linear plasmid digest.
 *
 * ### Site numbering vs cut numbering
 *
 * `findRestrictionSites` returns the 1-based start of the recognition sequence
 * on the top strand. The cut position reported here is also 1-based and refers
 * to the last base BEFORE the nick on the top strand, i.e. the top strand is
 * cut between `cutPos` and `cutPos + 1`.
 *
 * For a circular plasmid with N unique cuts, the fragments run from each cut
 * position to the next (with the last fragment wrapping the origin). For a
 * linear plasmid, the boundaries are `[1, cut1]`, `(cut1, cut2]`, …, `(cutN, L]`.
 */

import type { Plasmid } from "./types";
import { featureRangesOverlap } from "./feature-stack";

import {
  type Enzyme,
  type DnaMethylationContext,
  type RestrictionSite,
  type RestrictionScanOptions,
  annotateRestrictionMethylationRange,
  restrictionHostMethylation,
  enzymeIsActiveForMethylationContext,
  enzymeSetFingerprint,
  findRestrictionSites,
  resolveTypeIIsCutOffsets,
} from "./restrict";
import { reverseComplement } from "./bio";
import { dnaIupacBaseMask, dnaIupacCodeMask, isDnaIupacSequence } from "./iupac-match";
import {
  isFiniteInteger,
  isPositiveLength,
  wrapBase1,
} from "./coordinates";

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export const HOST_METHYLATION_PRESETS = {
  unknown: "Undeclared (sequence-only)",
  "dam-dcm-methylated": "Standard E. coli (dam+ / dcm+)",
  "dam-unmethylated": "Unmethylated (PCR / dam− dcm−)",
  "dam-methylated": "dam+ only (dcm−)",
  "dcm-methylated": "dcm+ only (dam−)",
} as const;

export function hostMethylationPreset(value: unknown): {
  methylationContext: DnaMethylationContext;
  hostMethylation?: { dam: boolean; dcm: boolean };
} {
  if (typeof value !== "string" || !Object.hasOwn(HOST_METHYLATION_PRESETS, value) || value === "unknown")
    return { methylationContext: "unknown" };
  const dam = value === "dam-methylated" || value === "dam-dcm-methylated";
  const dcm = value === "dcm-methylated" || value === "dam-dcm-methylated";
  return { methylationContext: dam ? "dam-methylated" : "dam-unmethylated", hostMethylation: { dam, dcm } };
}

export function digestFragmentFeatureSummary(plasmid: Plasmid, fragment: Pick<DigestFragment, "start" | "end">): string {
  const hits = plasmid.features.filter(feature => featureRangesOverlap(feature, fragment, plasmid.length));
  return hits.length ? hits.slice(0, 2).map(f => f.name).join(", ") + (hits.length > 2 ? ` +${hits.length - 2}` : "") : "—";
}

export function digestWarningText(message: string): string {
  return message.replace(/\s*\(agents:[^)]*\)/gi, "")
    .replace("set Host methylation under Advanced to dam or None", "choose a Host methylation preset")
    .trim();
}

export interface DigestEndDetail {
  enzyme: string;
  recognition: string;
  /** 1-based base before the displayed/top-strand nick. */
  topCutPosition: number;
  /** 1-based base before the bottom-strand nick, projected onto top-strand coordinates. */
  bottomCutPosition: number;
  /** First 1-based base in the sticky/blunt visual span. */
  overhangStartPosition: number;
  /** Last 1-based base in the sticky/blunt visual span. */
  overhangEndPosition: number;
  overhangLength: number;
  overhangKind: RestrictionOverhangKind;
  /** Sticky-end sequence read 5'→3' on the protruding strand, when resolved. */
  overhangSequence?: string;
  /** Sticky-end stagger bases read 5'→3' on the fragment's top strand, retaining IUPAC symbols. */
  topStrandOverhang?: string;
  typeIIs: boolean;
  /**
   * Multiple enzymes can share the same top-strand nick while producing
   * different bottom nicks or sticky-end chemistry. Fragment boundaries are
   * still defined by the top nick, but UI/export callers need the full set
   * rather than whichever enzyme happened to scan first.
   */
  coincidentDetails?: DigestEndDetail[];
}

export interface DigestFragment {
  /** 1-based inclusive start on the original plasmid (top-strand coordinate). */
  start: number;
  /** 1-based inclusive end on the original plasmid (top-strand coordinate). */
  end: number;
  /** Length of the fragment in bp. */
  length: number;
  /**
   * Topology of this fragment. Always "linear" if the digest produced at least
   * one cut. "circular" only when the plasmid is circular and zero cuts were
   * made (the uncut plasmid is returned as a single circular fragment).
   */
  topology: "linear" | "circular";
  /**
   * The fragment's sequence 5'→3', or null if the plasmid carried no sequence.
   * For fragments that wrap the origin (last fragment on a circular digest),
   * the sequence is the concatenation of the suffix and the prefix of the
   * original sequence.
   */
  sequence: string | null;
  /**
   * Which enzyme names produced each end of this fragment.
   * `fivePrime` is the enzyme that created the left (5') end; `threePrime`
   * is the enzyme that created the right (3') end.
   * Both are null when the plasmid was returned uncut (circular, zero cuts).
   */
  endEnzymes: {
    fivePrime: string | null;
    threePrime: string | null;
  };
  /**
   * Overhang-aware cut chemistry for each fragment end. Retains `endEnzymes`
   * names alongside structured end metadata so UI and exports can distinguish
   * 5' sticky, 3' sticky, blunt, and Type IIS external cuts.
   */
  endDetails: {
    fivePrime: DigestEndDetail | null;
    threePrime: DigestEndDetail | null;
  };
}

/** Options for `simulateDigest`. */
export interface SimulateDigestOptions extends RestrictionScanOptions {
  /** The enzyme(s) to cut with. Must be non-empty. */
  enzymes: Enzyme[];
  /**
   * dam methylation state of the DNA substrate. Default "unknown" excludes
   * methylation-dependent cutters rather than presenting mutually exclusive
   * DpnI/DpnII/MboI products as simultaneously possible.
   */
  methylationContext?: DnaMethylationContext;
  /** Default: substrate when any host flag/context is declared, sequence-only otherwise.
   * sequence-only retains all sensitivity-blocked sites, while still honoring
   * DpnI/DpnII/MboI substrate requirements from methylationContext/hostMethylation. */
  methylationMode?: "sequence-only" | "substrate";
}

/** Result of a simulated digest. */
export interface DigestResult {
  /**
   * Fragments sorted by length descending (largest first), matching the
   * conventional ordering on a gel image.
   */
  fragments: DigestFragment[];
  /**
   * Total number of distinct top-strand cut positions across all enzymes.
   * For a circular plasmid, this equals the number of fragments produced.
   */
  cutCount: number;
  /** Original plasmid length in bp. */
  plasmidLength: number;
  /** Conservative simulation warnings requiring operator review. */
  warnings: string[];
  /** Selected enzymes excluded because the supplied methylation context is incompatible or unknown. */
  excludedEnzymes: string[];
  methylationMode: "sequence-only" | "substrate";
  methylationContext: DnaMethylationContext;
  hostMethylation: { dam?: boolean; dcm?: boolean };
  /** Recognition starts (1-based), not nick positions. */
  blockedSites: Array<{ enzyme: string; position: number; systems: Array<"dam" | "dcm"> }>;
  methylationLabel: string;
  /** Selected enzymes with a site that ambiguous template bases leave uncertain; not counted as cuts. */
  uncertainEnzymes?: string[];
}

/** Shared normalization for UI, reports and bridge callers. Explicit host flags win. */
export function digestMethylationOptions(options: Pick<SimulateDigestOptions, "methylationContext" | "hostMethylation" | "methylationMode">) {
  if (options.methylationContext !== undefined
    && !["unknown", "dam-methylated", "dam-unmethylated"].includes(options.methylationContext)) {
    throw new Error("simulateDigest: invalid methylationContext.");
  }
  if (options.hostMethylation !== undefined && (
    !options.hostMethylation || typeof options.hostMethylation !== "object" || Array.isArray(options.hostMethylation)
    || Object.entries(options.hostMethylation).some(([key, state]) =>
      !["dam", "dcm"].includes(key) || (state !== undefined && typeof state !== "boolean"))
  )) {
    throw new Error("simulateDigest: hostMethylation must contain optional boolean dam and dcm flags.");
  }
  const hostMethylation = restrictionHostMethylation(options);
  const methylationContext: DnaMethylationContext = hostMethylation.dam === true ? "dam-methylated"
    : hostMethylation.dam === false ? "dam-unmethylated" : options.methylationContext ?? "unknown";
  const methylationMode = options.methylationMode ??
    (Object.values(hostMethylation).some((state) => state !== undefined) ? "substrate" : "sequence-only");
  if (!["sequence-only", "substrate"].includes(methylationMode)) throw new Error("simulateDigest: invalid methylationMode.");
  return { hostMethylation, methylationContext, methylationMode };
}

export function digestMethylationLabel(options: Pick<SimulateDigestOptions, "methylationContext" | "hostMethylation" | "methylationMode">): string {
  const { hostMethylation: host, methylationMode } = digestMethylationOptions(options);
  const systems = [host.dam ? "dam" : "", host.dcm ? "dcm" : ""].filter(Boolean).join(" + ");
  const state = systems || (host.dam === false && host.dcm === false ? "none"
    : host.dam === false ? "dam-free; dcm undeclared" : host.dcm === false ? "dcm-free; dam undeclared" : "undeclared");
  return methylationMode === "sequence-only" ? "Ignores methylation" : `Substrate digest · host: ${state}`;
}

export type RestrictionOverhangKind = "5prime" | "3prime" | "blunt";

export interface RestrictionCutGeometry {
  /** 1-based recognition start on the displayed/top strand. */
  recognitionStart: number;
  /** 1-based recognition end on the displayed/top strand. */
  recognitionEnd: number;
  /** 1-based base before the top-strand nick. */
  topCutPosition: number;
  /** 1-based base before the bottom-strand nick, projected onto top-strand coordinates. */
  bottomCutPosition: number;
  /** First 1-based base in the stagger/blunt visual span. */
  overhangStartPosition: number;
  /** Last 1-based base in the stagger/blunt visual span. */
  overhangEndPosition: number;
  overhangLength: number;
  overhangKind: RestrictionOverhangKind;
}

/**
 * Stable cross-surface identity for one rendered restriction cut.
 *
 * Enzyme + top-cut position is not enough: neoschizomers, opposite-strand
 * Type IIS hits, and shared cut positions can otherwise cross-highlight. Keep
 * this tied to the biological cut geometry so DOM labels, sequence cut spans,
 * digest rows, and circular-map ticks can all agree without relying on hover
 * order or display text.
 */
export function restrictionCutId(site: RestrictionSite, geometry: RestrictionCutGeometry): string {
  const strand = site.strand === -1 ? "m" : "p";
  return [
    "restrict",
    safeRestrictionCutIdPart(site.enzyme.name),
    safeRestrictionCutIdPart(site.enzyme.recognition),
    `r${geometry.recognitionStart}-${geometry.recognitionEnd}`,
    `s${strand}`,
    `t${geometry.topCutPosition}`,
    `b${geometry.bottomCutPosition}`,
    `o${geometry.overhangKind}${geometry.overhangLength}`,
  ].join("-");
}

function safeRestrictionCutIdPart(value: string): string {
  return value.trim().replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "site";
}

function digestEndDetailForSite(
  site: RestrictionSite,
  geometry: RestrictionCutGeometry,
  sequence: string | undefined,
  topology: "circular" | "linear",
): DigestEndDetail {
  const topStrandOverhang = digestTopStrandOverhangForSite(geometry, sequence, topology);
  return {
    enzyme: site.enzyme.name,
    recognition: site.enzyme.recognition,
    topCutPosition: geometry.topCutPosition,
    bottomCutPosition: geometry.bottomCutPosition,
    overhangStartPosition: geometry.overhangStartPosition,
    overhangEndPosition: geometry.overhangEndPosition,
    overhangLength: geometry.overhangLength,
    overhangKind: geometry.overhangKind,
    overhangSequence: digestOverhangSequenceForSite(site, geometry, sequence, topology),
    ...(topStrandOverhang ? { topStrandOverhang } : {}),
    typeIIs: site.enzyme.typeIIs != null,
  };
}

function digestTopStrandOverhangForSite(
  geometry: RestrictionCutGeometry,
  sequence: string | undefined,
  topology: "circular" | "linear",
): string | undefined {
  if (!sequence || geometry.overhangLength === 0) return undefined;
  const raw = sliceOverhangSequence(sequence, geometry.overhangStartPosition, geometry.overhangEndPosition, topology);
  const normalized = raw.trim().toUpperCase().replace(/U/g, "T");
  if (normalized.length !== geometry.overhangLength) return undefined;
  return isDnaIupacSequence(normalized) ? normalized : undefined;
}

function digestOverhangSequenceForSite(
  site: RestrictionSite,
  geometry: RestrictionCutGeometry,
  sequence: string | undefined,
  topology: "circular" | "linear",
): string | undefined {
  if (!sequence || geometry.overhangLength === 0) return undefined;
  if (site.enzyme.typeIIs) {
    // Geometry was already validated above. Read only the stagger, rather than
    // normalizing the whole genome twice again for every Type IIS site.
    let segment = "";
    for (let i = 0; i < geometry.overhangLength; i++) {
      segment += sequence[(geometry.overhangStartPosition - 1 + i) % sequence.length];
    }
    const forward = (site.strand === 1) === (site.enzyme.typeIIs.overhangSide === "5prime");
    return cleanDigestOverhangSequence(forward ? segment : reverseComplement(segment), geometry.overhangLength);
  }
  return cleanDigestOverhangSequence(
    sliceOverhangSequence(sequence, geometry.overhangStartPosition, geometry.overhangEndPosition, topology),
    geometry.overhangLength,
  );
}

function cleanDigestOverhangSequence(value: string, expectedLength: number): string | undefined {
  const normalized = value.trim().toUpperCase().replace(/U/g, "T");
  if (normalized.length !== expectedLength) return undefined;
  return /^[ACGT]+$/.test(normalized) ? normalized : undefined;
}

function sliceOverhangSequence(
  sequence: string,
  start: number,
  end: number,
  topology: "circular" | "linear",
): string {
  // Digest input is validated as whitespace-free DNA; normalize the short
  // extracted end in cleanDigestOverhangSequence, not all bases per cut.
  if (sequence.length === 0) return "";
  if (start <= end) return sequence.slice(start - 1, end);
  if (topology !== "circular") return "";
  return sequence.slice(start - 1) + sequence.slice(0, end);
}

function digestEndDetailKey(detail: DigestEndDetail): string {
  return [
    detail.enzyme,
    detail.recognition,
    detail.topCutPosition,
    detail.bottomCutPosition,
    detail.overhangStartPosition,
    detail.overhangEndPosition,
    detail.overhangLength,
    detail.overhangKind,
    detail.overhangSequence ?? "",
    detail.topStrandOverhang ?? "",
    detail.typeIIs ? "iis" : "ii",
  ].join("|");
}

function compareDigestEndDetails(a: DigestEndDetail, b: DigestEndDetail): number {
  return a.enzyme.localeCompare(b.enzyme)
    || a.recognition.localeCompare(b.recognition)
    || a.bottomCutPosition - b.bottomCutPosition
    || a.overhangStartPosition - b.overhangStartPosition
    || a.overhangEndPosition - b.overhangEndPosition
    || a.overhangLength - b.overhangLength
    || a.overhangKind.localeCompare(b.overhangKind)
    || (a.overhangSequence ?? "").localeCompare(b.overhangSequence ?? "")
    || Number(a.typeIIs) - Number(b.typeIIs);
}

/**
 * One end detail for a cut, listing every coincident chemistry in a stable
 * order. Exported so a reversed fragment (ligate.ts) orders its mirrored
 * details exactly as a digest of the reverse-complemented source would.
 */
export function combinedDigestEndDetail(details: readonly DigestEndDetail[]): DigestEndDetail {
  const sorted = [...details].sort(compareDigestEndDetails);
  const [primary] = sorted;
  if (!primary) {
    throw new Error("combinedDigestEndDetail: expected at least one detail.");
  }
  if (sorted.length === 1) return primary;
  return {
    ...primary,
    coincidentDetails: sorted,
  };
}

export function relativeRestrictionTypeIIsCutOffset(
  site: RestrictionSite,
  geometry: RestrictionCutGeometry,
  cutPosition: number,
  plasmidLength: number,
  topology: "linear" | "circular",
): number {
  const anchor = site.strand === -1
    ? geometry.recognitionStart - 1
    : geometry.recognitionEnd;
  let delta = cutPosition - anchor;
  if (topology === "circular" && plasmidLength > 0) {
    const half = plasmidLength / 2;
    if (delta > half) delta -= plasmidLength;
    if (delta < -half) delta += plasmidLength;
  }
  return delta;
}

// ────────────────────────────────────────────────────────────────────────────
// Cut-position calculation
// ────────────────────────────────────────────────────────────────────────────

/**
 * Compute the 1-based top-strand cut position for a restriction site.
 *
 * The cut falls AFTER this position, i.e. between `cutPos` and `cutPos + 1`
 * (mod plasmid length for circular molecules).
 *
 * For non-palindromic enzymes on the bottom strand (`site.strand === -1`) the
 * recognition sequence start reported by `findRestrictionSites` is still the
 * leftmost top-strand coordinate. Nick offsets therefore have to be mirrored
 * across the recognition window and the top/bottom offsets exchanged.
 */
export function topStrandCutPos(
  site: RestrictionSite,
  plasmidLength: number,
  topology: "circular" | "linear" = "linear",
): number | null {
  return restrictionCutGeometry(site, plasmidLength, topology)?.topCutPosition ?? null;
}

export function restrictionCutGeometry(
  site: RestrictionSite,
  plasmidLength: number,
  topology: "circular" | "linear" = "linear",
): RestrictionCutGeometry | null {
  if (
    !site
    || typeof site !== "object"
    || (topology !== "linear" && topology !== "circular")
  ) {
    return null;
  }
  const { enzyme, position } = site;
  if (
    !enzyme
    || !!enzyme.digestUnavailableReason
    || typeof enzyme !== "object"
    || typeof enzyme.name !== "string"
    || !enzyme.name.trim()
    || typeof enzyme.recognition !== "string"
    || !isDnaIupacSequence(enzyme.recognition)
    || !Number.isSafeInteger(enzyme.overhang)
    || (site.strand !== 1 && site.strand !== -1)
  ) {
    return null;
  }
  const L = enzyme.recognition.length;
  // Reject malformed externally supplied site/length values before they can
  // reach modulo arithmetic.  This keeps NaN, fractional, and out-of-range
  // coordinates from becoming apparently valid map or fragment coordinates.
  if (
    !isPositiveLength(plasmidLength)
    || !isFiniteInteger(position)
    || position < 1
    || position > plasmidLength
    || !isPositiveLength(L)
    || L > plasmidLength
    || (topology === "linear" && position + L - 1 > plasmidLength)
  ) {
    return null;
  }
  const recognitionStart = position;
  const recognitionEnd = wrapCutPosition(position + L - 1, plasmidLength);
  let topCutRaw: number;
  let bottomCutRaw: number;
  let overhangLength: number;
  let overhangKind: RestrictionOverhangKind;

  if (enzyme.typeIIs) {
    const meta = enzyme.typeIIs;
    let topCutOffset: number;
    let bottomCutOffset: number;
    try {
      ({ topCutOffset, bottomCutOffset } = resolveTypeIIsCutOffsets(meta));
    } catch {
      return null;
    }
    const start0 = position - 1;
    if (site.strand === 1) {
      topCutRaw = start0 + L + topCutOffset;
      bottomCutRaw = start0 + L + bottomCutOffset;
    } else {
      topCutRaw = start0 - bottomCutOffset;
      bottomCutRaw = start0 - topCutOffset;
    }
    overhangLength = meta.overhangLength;
    overhangKind = meta.overhangSide;
    if (
      topology === "linear"
      && (topCutRaw < 1 || topCutRaw >= plasmidLength || bottomCutRaw < 1 || bottomCutRaw >= plasmidLength)
    ) {
      return null;
    }
  } else {
    const k = enzyme.overhang;

    if (enzyme.cutGeometry) {
      const start0 = position - 1;
      const { topCutOffset, bottomCutOffset } = enzyme.cutGeometry;
      if (site.strand === 1) {
        topCutRaw = start0 + topCutOffset;
        bottomCutRaw = start0 + bottomCutOffset;
      } else {
        topCutRaw = start0 + (L - bottomCutOffset);
        bottomCutRaw = start0 + (L - topCutOffset);
      }
      overhangLength = Math.abs(k);
      overhangKind = k > 0 ? "5prime" : k < 0 ? "3prime" : "blunt";
      if (
        topology === "linear"
        && (topCutRaw < 1 || topCutRaw >= plasmidLength || bottomCutRaw < 1 || bottomCutRaw >= plasmidLength)
      ) {
        return null;
      }
    } else {

      let offset: number;
      if (k > 0) {
      // 5' overhang: top strand cut is toward the 5' end of the recognition.
      offset = (L - k) / 2;
      overhangKind = "5prime";
      } else if (k < 0) {
      // 3' overhang: top strand cut is toward the 3' end of the recognition.
      const absK = -k;
      offset = L - (L - absK) / 2;
      overhangKind = "3prime";
      } else {
      // Blunt: cut in the middle.
      offset = L / 2;
      overhangKind = "blunt";
      }
      overhangLength = Math.abs(k);

      // The symmetric approximation can land on a half-integer for an odd
      // stagger. Round the motif-relative top nick once, then derive the
      // bottom nick from the signed overhang so both remain whole-base
      // boundaries. Reverse hits mirror and exchange those two offsets.
      const topCutOffset = Math.round(offset);
      const bottomCutOffset = topCutOffset + k;
      const start0 = position - 1;
      if (site.strand === 1) {
        topCutRaw = start0 + topCutOffset;
        bottomCutRaw = start0 + bottomCutOffset;
      } else {
        topCutRaw = start0 + (L - bottomCutOffset);
        bottomCutRaw = start0 + (L - topCutOffset);
      }
      if (
        topology === "linear"
        && (topCutRaw < 1 || topCutRaw >= plasmidLength || bottomCutRaw < 1 || bottomCutRaw >= plasmidLength)
      ) {
        return null;
      }
    }
  }

  if (
    !isFiniteInteger(topCutRaw)
    || !isFiniteInteger(bottomCutRaw)
    || !isFiniteInteger(overhangLength)
    || overhangLength < 0
  ) {
    return null;
  }

  const rawStart = overhangLength === 0
    ? topCutRaw
    : Math.min(topCutRaw, bottomCutRaw) + 1;
  const rawEnd = overhangLength === 0
    ? topCutRaw
    : Math.max(topCutRaw, bottomCutRaw);

  return {
    recognitionStart,
    recognitionEnd,
    topCutPosition: wrapCutPosition(topCutRaw, plasmidLength),
    bottomCutPosition: wrapCutPosition(bottomCutRaw, plasmidLength),
    overhangStartPosition: wrapCutPosition(rawStart, plasmidLength),
    overhangEndPosition: wrapCutPosition(rawEnd, plasmidLength),
    overhangLength,
    overhangKind,
  };
}

function wrapCutPosition(pos: number, plasmidLength: number): number {
  return wrapBase1(pos, plasmidLength);
}

// ────────────────────────────────────────────────────────────────────────────
// Sequence extraction
// ────────────────────────────────────────────────────────────────────────────

/**
 * Slice a fragment's sequence from the plasmid's raw sequence string.
 * Handles origin wrapping for circular plasmids.
 *
 * `start` and `end` are 1-based inclusive. Returns null if the plasmid has no
 * sequence. For linear plasmids start must be ≤ end (no wrap).
 */
function sliceFragmentSequence(
  sequence: string | undefined,
  start: number,
  end: number,
  topology: "circular" | "linear",
): string | null {
  if (!sequence) return null;
  const len = sequence.length;

  if (start <= end) {
    return sequence.slice(start - 1, end);
  }
  // Origin-wrapping fragment (only valid for circular).
  if (topology !== "circular") return null;
  return sequence.slice(start - 1) + sequence.slice(0, end);
}

// ────────────────────────────────────────────────────────────────────────────
// Main digest function
// ────────────────────────────────────────────────────────────────────────────

/**
 * Simulate a restriction digest of `plasmid` with the given enzymes.
 *
 * @param plasmid  — The plasmid to digest. Must have a valid `length` and
 *                   `topology`. `sequence` is optional; when absent, fragment
 *                   coordinates and lengths are still computed but each
 *                   fragment's `sequence` field is null.
 * @param options  — Must include at least one enzyme.
 * @returns        — A `DigestResult` with fragments sorted by length desc.
 *
 * @throws If `options.enzymes` is empty.
 *
 * ### Fragment count
 *
 * - Circular plasmid, N cuts → N fragments (last one wraps origin).
 * - Circular plasmid, 0 cuts → 1 fragment, topology="circular".
 * - Linear plasmid, N cuts → N+1 fragments.
 * - Linear plasmid, 0 cuts → 1 fragment, topology="linear".
 */
export function simulateDigest(
  plasmid: Plasmid,
  options: SimulateDigestOptions,
): DigestResult {
  if (!options || typeof options !== "object") {
    throw new TypeError("simulateDigest: options must be an object.");
  }
  const { enzymes } = options;

  if (!Array.isArray(enzymes) || enzymes.length === 0) {
    throw new Error("simulateDigest: options.enzymes must be non-empty.");
  }
  validateDigestEnzymes(enzymes);

  validateDigestPlasmid(plasmid);

  const { length: plasmidLength, topology, sequence } = plasmid;

  // ── 1. Find all restriction sites ────────────────────────────────────────
  const sites: RestrictionSite[] = sequence
    ? findRestrictionSites(sequence, enzymes, topology, {
        methylationContext: digestMethylationOptions(options).methylationContext,
        hostMethylation: options.hostMethylation,
      })
    : [];

  return simulateDigestFromRestrictionSites(plasmid, options, sites);
}

interface DigestPreparedContext {
  plasmidLength: number;
  topology: "circular" | "linear";
  sequence: string | undefined;
  upperSequence: string | undefined;
  enzymes: readonly Enzyme[];
  methylationContext: DnaMethylationContext;
  hostMethylation: { dam?: boolean; dcm?: boolean };
  methylationMode: "substrate" | "sequence-only";
  excluded: Enzyme[];
  excludedNames: string[];
  warnings: string[];
  selectedEnzymeKeys: Set<string>;
}

function prepareDigestContext(
  plasmid: Plasmid,
  options: SimulateDigestOptions,
  sites: readonly RestrictionSite[],
): DigestPreparedContext {
  if (!options || typeof options !== "object") {
    throw new TypeError("simulateDigest: options must be an object.");
  }
  const { enzymes } = options;

  if (!Array.isArray(enzymes) || enzymes.length === 0) {
    throw new Error("simulateDigest: options.enzymes must be non-empty.");
  }
  validateDigestEnzymes(enzymes);
  if (!Array.isArray(sites)) {
    throw new TypeError("simulateDigest: precomputed restriction sites must be an array.");
  }

  validateDigestPlasmid(plasmid);

  const { length: plasmidLength, topology, sequence } = plasmid;
  const upperSequence = sequence ? sequence.toUpperCase() : undefined;
  const { methylationContext, hostMethylation, methylationMode } = digestMethylationOptions(options);
  const unsupported = enzymes.filter((enzyme) => !!enzyme.digestUnavailableReason);
  const excluded = enzymes.filter(
    (enzyme) => !!enzyme.digestUnavailableReason || !enzymeIsActiveForMethylationContext(enzyme, methylationContext),
  );
  const excludedNames = excluded.map((enzyme) => enzyme.name);
  const warnings = [
    ...unsupported.map((enzyme) => `Excluded ${enzyme.name}: ${enzyme.digestUnavailableReason}`),
    ...methylationDigestWarnings(excluded.filter((enzyme) => !enzyme.digestUnavailableReason), methylationContext),
  ];
  const selectedEnzymeKeys = new Set(
    enzymes.map((enzyme) => enzymeSetFingerprint([enzyme])),
  );
  return {
    plasmidLength,
    topology,
    sequence,
    upperSequence,
    enzymes,
    methylationContext,
    hostMethylation,
    methylationMode,
    excluded,
    excludedNames,
    warnings,
    selectedEnzymeKeys,
  };
}

function collectMethylationAndBlockedSites(
  ctx: DigestPreparedContext,
  activeSites: RestrictionSite[],
): DigestResult["blockedSites"] {
  const { sequence, methylationMode, warnings } = ctx;
  if (sequence) {
    for (const site of activeSites) {
      for (const warning of site.methylationWarnings ?? []) {
        // Suppressed sites are summarized together below, rather than adding
        // a second warning row for each blocked recognition site.
        if (warning.status === "blocked" && methylationMode === "substrate") continue;
        warnings.push(warning.message + (warning.status === "blocked" ? " Retained in sequence-only mode." : ""));
      }
    }
  }

  const blockedSites: DigestResult["blockedSites"] = [];
  if (methylationMode === "substrate") {
    for (const site of activeSites) {
      const systems = (site.methylationWarnings ?? []).filter((warning) => warning.status === "blocked").map((warning) => warning.system);
      if (systems.length) blockedSites.push({ enzyme: site.enzyme.name, position: site.position, systems });
    }
  }
  if (blockedSites.length) {
    const systems = [...new Set(blockedSites.flatMap((site) => site.systems))].join(" + ");
    warnings.push(`${blockedSites.length} site${blockedSites.length === 1 ? "" : "s"} blocked by ${systems} methylation (${blockedSites.map((site) => `${site.enzyme} ${site.position.toLocaleString("en-US")}`).join("; ")}).`);
  }
  return blockedSites;
}

function addActiveSiteCut(
  ctx: DigestPreparedContext,
  site: RestrictionSite,
  cutMap: Map<number, DigestEndDetail[]>,
): void {
  const { plasmidLength, topology, sequence, methylationMode } = ctx;
  if (methylationMode === "substrate" && site.methylationWarnings?.some((warning) => warning.status === "blocked")) return;
  const geometry = restrictionCutGeometry(site, plasmidLength, topology);
  if (!geometry) return;
  const cutPos = geometry.topCutPosition;
  // A nick at either natural end of a linear molecule changes end chemistry
  // without splitting the molecule; exclude the terminal boundary `length` so
  // no 0 bp terminal fragment is emitted.
  if (topology === "linear" && cutPos >= plasmidLength) return;
  const detail = digestEndDetailForSite(site, geometry, sequence, topology);
  const details = cutMap.get(cutPos) ?? [];
  if (!details.some((existing) => digestEndDetailKey(existing) === digestEndDetailKey(detail))) {
    details.push(detail);
    cutMap.set(cutPos, details);
  }
}

function finalizeUncertainSitesAndResult(
  ctx: DigestPreparedContext,
  fragments: DigestFragment[],
  cutMap: Map<number, DigestEndDetail[]>,
  cutCount: number,
  blockedSites: DigestResult["blockedSites"],
  possible: RestrictionSite[] | null | undefined,
): DigestResult {
  const {
    plasmidLength,
    topology,
    sequence,
    methylationContext,
    hostMethylation,
    methylationMode,
    excludedNames,
    warnings,
  } = ctx;

  const uncertainEnzymes = new Set<string>();
  if (sequence && possible !== undefined) {
    const bp = (value: number) => value.toLocaleString("en-US");
    const cuts = [...cutMap.keys()];
    const named: string[] = [];
    let count = 0;
    // Per ambiguous position: the bases that let every named site cut, and
    // the bases that any named site needs.
    const allowed = new Map<number, number>();
    const needed = new Map<number, number>();
    const spans: number[][] = [];
    for (const site of possible ?? []) {
      const geometry = restrictionCutGeometry(site, plasmidLength, topology);
      // A site whose cut a definite site already makes changes no outcome.
      if (!geometry || (topology === "linear" && geometry.topCutPosition >= plasmidLength) || cutMap.has(geometry.topCutPosition)) continue;
      cuts.push(geometry.topCutPosition);
      uncertainEnzymes.add(site.enzyme.name);
      if (count++ < 3) named.push(`${site.enzyme.name} ${bp(geometry.recognitionStart)}..${bp(geometry.recognitionEnd)}`);
      spans.push(motifMasks(site.enzyme, site.strand).map((mask, i) => {
        const at = (site.position - 1 + i) % plasmidLength;
        allowed.set(at, (allowed.get(at) ?? dnaIupacBaseMask(sequence[at])!) & mask);
        needed.set(at, (needed.get(at) ?? 0) | mask);
        return at;
      }));
    }
    // Each site can be left uncut by a base at one of its positions that no
    // named site needs; without one, "none" may be impossible, so not said.
    const noneCut = spans.every((span) => span.some((at) => dnaIupacBaseMask(sequence[at])! & ~needed.get(at)!));
    if (!possible) {
      warnings.push(`Too many ambiguous bases to list uncertain sites (${bp(sequence.match(/[^ACGT]/gi)!.length)} bases); fragments show definite sites only.`);
    } else if (count) {
      const sorted = [...new Set(cuts)].sort((a, b) => a - b);
      const allCut = topology === "circular"
        ? sorted.map((cut, i) => cut - (i ? sorted[i - 1] : sorted[sorted.length - 1] - plasmidLength))
        : [...sorted, plasmidLength].map((cut, i) => cut - (i ? sorted[i - 1] : 0));
      const sizes = (lengths: number[]) => lengths.length > 6
        ? `${lengths.length} fragments`
        : `${lengths.sort((a, b) => b - a).map(bp).join(" + ")} bp`;
      const many = count > 1;
      const allCannot = [...allowed.values()].includes(0);
      warnings.push(`${many ? `${count} uncertain sites (ambiguous bases)` : "Uncertain site (ambiguous base)"}: `
        + `${named.join(", ")}${count > 3 ? `, and ${count - 3} more` : ""}. `
        + (allCannot ? "They cannot all cut at once" : `${sizes(allCut)} if ${many ? "all cut" : "it cuts"}`)
        + (allCannot || !noneCut ? "; " : ", ")
        + (noneCut
          ? `${cutCount || topology === "linear" ? sizes(fragments.map((fragment) => fragment.length)) : "uncut"} if ${many ? "none do" : "not"}, as shown.`
          : "fragments show definite sites only."));
    }
  }

  return {
    fragments,
    cutCount,
    plasmidLength,
    warnings,
    excludedEnzymes: excludedNames,
    methylationContext, hostMethylation, methylationMode, blockedSites,
    methylationLabel: digestMethylationLabel({ methylationContext, hostMethylation, methylationMode }),
    ...(uncertainEnzymes.size ? { uncertainEnzymes: [...uncertainEnzymes] } : {}),
  };
}

export function simulateDigestFromRestrictionSites(
  plasmid: Plasmid,
  options: SimulateDigestOptions,
  sites: readonly RestrictionSite[],
): DigestResult {
  const ctx = prepareDigestContext(plasmid, options, sites);
  const { plasmidLength, topology, sequence, upperSequence, enzymes, methylationContext, hostMethylation, excluded, selectedEnzymeKeys } = ctx;

  const activeSites: RestrictionSite[] = [];
  const enzymeKeys = new Map<Enzyme, string>();
  for (let i = 0; i < sites.length; i++) {
    const site = sites[i];
    let siteKey: string;
    try {
      siteKey = enzymeKeys.get(site?.enzyme) ?? enzymeSetFingerprint([site?.enzyme]);
      enzymeKeys.set(site.enzyme, siteKey);
    } catch {
      continue;
    }
    if (!selectedEnzymeKeys.has(siteKey)) continue;
    if (site.enzyme.digestUnavailableReason || !enzymeIsActiveForMethylationContext(site.enzyme, methylationContext)) continue;
    validateDigestSite(site, plasmidLength, topology, upperSequence);
    // Host-specific warning labels must not mutate the caller's cached sites.
    activeSites.push({ ...site });
  }

  if (upperSequence && activeSites.length > 0) {
    annotateRestrictionMethylationRange(activeSites, 0, activeSites.length, upperSequence, topology, { ...options, hostMethylation });
  }
  const blockedSites = collectMethylationAndBlockedSites(ctx, activeSites);

  const cutMap = new Map<number, DigestEndDetail[]>();
  for (let i = 0; i < activeSites.length; i++) {
    addActiveSiteCut(ctx, activeSites[i], cutMap);
  }

  const sortedCuts: Array<{ pos: number; detail: DigestEndDetail }> = Array.from(
    cutMap.entries(),
  )
    .map(([pos, details]) => ({ pos, detail: combinedDigestEndDetail(details) }))
    .sort((a, b) => a.pos - b.pos);

  const cutCount = sortedCuts.length;
  const fragments: DigestFragment[] = [];

  if (cutCount === 0) {
    const seq = sliceFragmentSequence(sequence, 1, plasmidLength, topology);
    fragments.push({
      start: 1,
      end: plasmidLength,
      length: plasmidLength,
      topology: topology === "circular" ? "circular" : "linear",
      sequence: seq,
      endEnzymes: { fivePrime: null, threePrime: null },
      endDetails: { fivePrime: null, threePrime: null },
    });
  } else if (topology === "circular") {
    for (let i = 0; i < cutCount; i++) {
      const start = wrapCutPosition(sortedCuts[i].pos + 1, plasmidLength);
      const nextIdx = (i + 1) % cutCount;
      const end = sortedCuts[nextIdx].pos;
      const fragLength = end >= start ? end - start + 1 : plasmidLength - start + 1 + end;
      const seq = sliceFragmentSequence(sequence, start, end, topology);
      fragments.push({
        start,
        end,
        length: fragLength,
        topology: "linear",
        sequence: seq,
        endEnzymes: {
          fivePrime: sortedCuts[i].detail.enzyme,
          threePrime: sortedCuts[nextIdx].detail.enzyme,
        },
        endDetails: {
          fivePrime: sortedCuts[i].detail,
          threePrime: sortedCuts[nextIdx].detail,
        },
      });
    }
  } else {
    for (let i = 0; i <= cutCount; i++) {
      const start = i === 0 ? 1 : sortedCuts[i - 1].pos + 1;
      const end = i === cutCount ? plasmidLength : sortedCuts[i].pos;
      const fragLength = end - start + 1;
      const seq = sliceFragmentSequence(sequence, start, end, topology);
      fragments.push({
        start,
        end,
        length: fragLength,
        topology: "linear",
        sequence: seq,
        endEnzymes: {
          fivePrime: i === 0 ? null : sortedCuts[i - 1].detail.enzyme,
          threePrime: i === cutCount ? null : sortedCuts[i].detail.enzyme,
        },
        endDetails: {
          fivePrime: i === 0 ? null : sortedCuts[i - 1].detail,
          threePrime: i === cutCount ? null : sortedCuts[i].detail,
        },
      });
    }
  }

  fragments.sort((a, b) => b.length - a.length);

  let possible: RestrictionSite[] | null | undefined;
  if (upperSequence && /[^ACGT]/.test(upperSequence)) {
    const gen = uncertainRestrictionSites(upperSequence, topology, enzymes.filter((enzyme) => !excluded.includes(enzyme)));
    let step = gen.next();
    while (!step.done) step = gen.next();
    possible = step.value;
  }

  return finalizeUncertainSitesAndResult(ctx, fragments, cutMap, cutCount, blockedSites, possible);
}

/** Same validated engine, with bounded work units for an interactive preview. */
export function* simulateDigestFromRestrictionSitesSteps(
  plasmid: Plasmid,
  options: SimulateDigestOptions,
  sites: readonly RestrictionSite[],
): Generator<void, DigestResult> {
  const ctx = prepareDigestContext(plasmid, options, sites);
  const { plasmidLength, topology, sequence, upperSequence, enzymes, methylationContext, hostMethylation, excluded, selectedEnzymeKeys } = ctx;

  const activeSites: RestrictionSite[] = [];
  const enzymeKeys = new Map<Enzyme, string>();
  let processed = 0;
  for (const site of sites) {
    if (++processed % 128 === 0) yield;
    // A digest cache can contain entries for enzymes that are no longer
    // selected. Ignore those entries, preserving the modal's cache contract,
    // but validate every selected entry before allowing it to create a cut.
    let siteKey: string;
    try {
      siteKey = enzymeKeys.get(site?.enzyme) ?? enzymeSetFingerprint([site?.enzyme]);
      enzymeKeys.set(site.enzyme, siteKey);
    } catch {
      continue;
    }
    if (!selectedEnzymeKeys.has(siteKey)) continue;
    if (site.enzyme.digestUnavailableReason || !enzymeIsActiveForMethylationContext(site.enzyme, methylationContext)) continue;
    validateDigestSite(site, plasmidLength, topology, upperSequence);
    // Host-specific warning labels must not mutate the caller's cached sites.
    activeSites.push({ ...site });
  }

  if (upperSequence) {
    // Sequence is already normalized once above; annotate in bounded batches without slicing.
    const annotationOpts = { ...options, hostMethylation };
    for (let start = 0; start < activeSites.length; start += 128) {
      annotateRestrictionMethylationRange(
        activeSites,
        start,
        Math.min(activeSites.length, start + 128),
        upperSequence,
        topology,
        annotationOpts,
      );
      yield;
    }
  }
  const blockedSites = collectMethylationAndBlockedSites(ctx, activeSites);

  // ── 2. Compute 1-based top-strand cut positions, dedupe, sort ────────────
  // Fragment boundaries are defined by top-strand nick position, so duplicate
  // top nicks must not create zero-length fragments. Keep every distinct
  // chemistry for that boundary, though: Type IIS and neoschizomer cases can
  // share a top nick but differ in bottom nick / overhang.
  const cutMap = new Map<number, DigestEndDetail[]>(); // cutPos → enzyme details

  for (const site of activeSites) {
    if (++processed % 128 === 0) yield;
    addActiveSiteCut(ctx, site, cutMap);
  }

  const sortedCuts: Array<{ pos: number; detail: DigestEndDetail }> = Array.from(
    cutMap.entries(),
  )
    .map(([pos, details]) => ({ pos, detail: combinedDigestEndDetail(details) }))
    .sort((a, b) => a.pos - b.pos);

  const cutCount = sortedCuts.length;

  // ── 3. Build fragments ───────────────────────────────────────────────────
  const fragments: DigestFragment[] = [];

  if (cutCount === 0) {
    // No cuts: return the intact plasmid as a single fragment.
    const seq = sliceFragmentSequence(sequence, 1, plasmidLength, topology);
    fragments.push({
      start: 1,
      end: plasmidLength,
      length: plasmidLength,
      topology: topology === "circular" ? "circular" : "linear",
      sequence: seq,
      endEnzymes: { fivePrime: null, threePrime: null },
      endDetails: { fivePrime: null, threePrime: null },
    });
  } else if (topology === "circular") {
    // Circular: N cuts → N fragments.
    // Fragment i runs from cutPos[i] + 1 to cutPos[(i+1) % N].
    // (The cut falls AFTER cutPos, so the fragment starts at cutPos+1.)
    for (let i = 0; i < cutCount; i++) {
      if (i % 128 === 0) yield;
      const start = wrapCutPosition(sortedCuts[i].pos + 1, plasmidLength);
      const nextIdx = (i + 1) % cutCount;
      const end = sortedCuts[nextIdx].pos;

      // Length handles origin wrap.
      const fragLength =
        end >= start
          ? end - start + 1
          : plasmidLength - start + 1 + end;

      const seq = sliceFragmentSequence(sequence, start, end, topology);

      fragments.push({
        start,
        end,
        length: fragLength,
        topology: "linear",
        sequence: seq,
        endEnzymes: {
          fivePrime: sortedCuts[i].detail.enzyme,
          threePrime: sortedCuts[nextIdx].detail.enzyme,
        },
        endDetails: {
          fivePrime: sortedCuts[i].detail,
          threePrime: sortedCuts[nextIdx].detail,
        },
      });
    }
  } else {
    // Linear: N cuts → N+1 fragments.
    // Fragment 0: [1, cut[0]]
    // Fragment i (1..N-1): [cut[i-1]+1, cut[i]]
    // Fragment N: [cut[N-1]+1, plasmidLength]

    for (let i = 0; i <= cutCount; i++) {
      if (i % 128 === 0) yield;
      const start = i === 0 ? 1 : sortedCuts[i - 1].pos + 1;
      const end = i === cutCount ? plasmidLength : sortedCuts[i].pos;
      const fragLength = end - start + 1;

      const seq = sliceFragmentSequence(sequence, start, end, topology);

      fragments.push({
        start,
        end,
        length: fragLength,
        topology: "linear",
        sequence: seq,
        endEnzymes: {
          fivePrime: i === 0 ? null : sortedCuts[i - 1].detail.enzyme,
          threePrime: i === cutCount ? null : sortedCuts[i].detail.enzyme,
        },
        endDetails: {
          fivePrime: i === 0 ? null : sortedCuts[i - 1].detail,
          threePrime: i === cutCount ? null : sortedCuts[i].detail,
        },
      });
    }
  }

  // ── 4. Sort fragments by length descending ───────────────────────────────
  fragments.sort((a, b) => b.length - a.length);

  // ── 5. Sites that ambiguous template bases leave uncertain ───────────────
  let possible: RestrictionSite[] | null | undefined;
  if (upperSequence && /[^ACGT]/.test(upperSequence)) {
    possible = yield* uncertainRestrictionSites(upperSequence, topology, enzymes.filter((enzyme) => !excluded.includes(enzyme)));
  }

  return finalizeUncertainSitesAndResult(ctx, fragments, cutMap, cutCount, blockedSites, possible);
}

/** Recognition bases as A/C/G/T bit sets, read on the site's strand. */
const motifMasks = (enzyme: Enzyme, strand: 1 | -1): number[] =>
  [...(strand === 1 ? enzyme.recognition.toUpperCase() : reverseComplement(enzyme.recognition))].map((code) => dnaIupacBaseMask(code)!);

/** Most windows checked for uncertain sites, so a long N run stays quick. */
const UNCERTAIN_SITE_WINDOWS = 1_000_000;

/**
 * Windows a selected enzyme matches for some, but not every, resolution of
 * the ambiguous template bases in them. The scanner already reports a window
 * every resolution matches. Null past the budget: too many to list.
 */
export function* uncertainRestrictionSites(
  sequence: string,
  topology: "circular" | "linear",
  enzymes: readonly Enzyme[],
): Generator<void, RestrictionSite[] | null> {
  const upper = sequence.toUpperCase();
  const len = upper.length;
  const ambiguous = [...upper.matchAll(/[^ACGT]/g)].map((match) => match.index);
  const sites: RestrictionSite[] = [];
  let units = 0;
  for (const enzyme of enzymes) {
    const L = enzyme.recognition.length;
    if (L > len || !ambiguous.length) continue;
    const motifs: Array<[1 | -1, number[]]> = [[1, motifMasks(enzyme, 1)]];
    if (!enzyme.palindromic) motifs.push([-1, motifMasks(enzyme, -1)]);
    // Each window that holds an ambiguous base, once; a circular window may
    // start before the origin.
    let next = topology === "circular" ? -len : 0;
    for (const base of ambiguous) {
      const last = Math.min(base, topology === "circular" ? len + ambiguous[0] - L : len - L);
      for (let start = Math.max(next, base - L + 1); start <= last; start++) {
        if (++units > UNCERTAIN_SITE_WINDOWS) return null;
        if (units % 256 === 0) yield;
        for (const [strand, motif] of motifs) {
          let certain = true;
          let i = 0;
          for (; i < L; i++) {
            const mask = dnaIupacBaseMask(upper[(start + len + i) % len]) ?? 0;
            if (!(mask & motif[i])) break;
            if (mask & ~motif[i]) certain = false;
          }
          if (i === L && !certain) sites.push({ enzyme, position: (start + len) % len + 1, strand });
        }
      }
      next = Math.max(next, last + 1);
    }
  }
  return sites.sort((a, b) => a.position - b.position);
}

function validateDigestPlasmid(plasmid: Plasmid): void {
  if (!plasmid || typeof plasmid !== "object") {
    throw new TypeError("simulateDigest: plasmid must be an object.");
  }
  if (!isPositiveLength(plasmid.length)) {
    throw new Error("simulateDigest: plasmid.length must be a positive safe integer.");
  }
  if (plasmid.topology !== "linear" && plasmid.topology !== "circular") {
    throw new Error('simulateDigest: plasmid.topology must be "linear" or "circular".');
  }
  if (plasmid.sequence !== undefined) {
    if (typeof plasmid.sequence !== "string" || plasmid.sequence.length !== plasmid.length) {
      throw new Error("simulateDigest: plasmid.sequence length must match plasmid.length.");
    }
    if (!/^[ACGTNRYSWKMBDHV]+$/i.test(plasmid.sequence)) {
      throw new Error("simulateDigest: plasmid.sequence must contain only DNA IUPAC characters.");
    }
  }
}

function validateDigestEnzymes(enzymes: readonly Enzyme[]): void {
  for (const enzyme of enzymes) {
    if (
      !enzyme
      || typeof enzyme !== "object"
      || typeof enzyme.name !== "string"
      || !enzyme.name.trim()
      || typeof enzyme.recognition !== "string"
      || !isDnaIupacSequence(enzyme.recognition)
      || !Number.isSafeInteger(enzyme.overhang)
      || typeof enzyme.palindromic !== "boolean"
    ) {
      throw new Error("simulateDigest: enzymes must be valid restriction-enzyme records.");
    }
    if (enzyme.typeIIs !== undefined && enzyme.cutGeometry !== undefined) {
      throw new Error("simulateDigest: an enzyme cannot define both Type IIS and ordinary cut geometry.");
    }
    if (enzyme.typeIIs !== undefined) {
      try {
        resolveTypeIIsCutOffsets(enzyme.typeIIs);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`simulateDigest: invalid Type IIS metadata for ${enzyme.name}: ${message}`);
      }
    }
    if (enzyme.cutGeometry !== undefined) {
      const { topCutOffset, bottomCutOffset } = enzyme.cutGeometry;
      if (
        !Number.isSafeInteger(topCutOffset)
        || !Number.isSafeInteger(bottomCutOffset)
        || topCutOffset < 0
        || bottomCutOffset < 0
        || topCutOffset > enzyme.recognition.length
        || bottomCutOffset > enzyme.recognition.length
        || bottomCutOffset - topCutOffset !== enzyme.overhang
      ) {
        throw new Error(`simulateDigest: invalid ordinary cut geometry for ${enzyme.name}.`);
      }
    }
    if (
      enzyme.methylationRequirement !== undefined
      && enzyme.methylationRequirement !== "dam-methylated"
      && enzyme.methylationRequirement !== "dam-unmethylated"
    ) {
      throw new Error(`simulateDigest: invalid methylation requirement for ${enzyme.name}.`);
    }
  }
}

function validateDigestSite(
  site: RestrictionSite,
  plasmidLength: number,
  topology: "circular" | "linear",
  sequence: string | undefined,
): void {
  if (
    !site
    || typeof site !== "object"
    || !site.enzyme
    || typeof site.enzyme !== "object"
    || typeof site.enzyme.name !== "string"
    || typeof site.enzyme.recognition !== "string"
    || !isDnaIupacSequence(site.enzyme.recognition)
    || !Number.isSafeInteger(site.position)
    || site.position < 1
    || site.position > plasmidLength
    || (site.strand !== 1 && site.strand !== -1)
  ) {
    throw new Error("simulateDigest: precomputed restriction site has invalid coordinates or strand.");
  }
  const recognitionLength = site.enzyme.recognition.length;
  if (
    recognitionLength > plasmidLength
    || (topology === "linear" && site.position + recognitionLength - 1 > plasmidLength)
  ) {
    throw new Error(
      `simulateDigest: precomputed ${site.enzyme.name} site recognition window lies outside the plasmid.`,
    );
  }
  if (sequence && !restrictionSiteMatchesSequence(sequence, site, topology)) {
    throw new Error(
      `simulateDigest: precomputed ${site.enzyme.name} site at ${site.position} (${site.strand === 1 ? "+" : "-"}) does not match the current plasmid sequence.`,
    );
  }
}

function restrictionSiteMatchesSequence(
  sequence: string,
  site: RestrictionSite,
  topology: "circular" | "linear",
): boolean {
  const reco = site.enzyme.recognition;
  const recoLen = reco.length;
  const seqLen = sequence.length;
  const start0 = site.position - 1;
  if (topology === "linear" && start0 + recoLen > seqLen) return false;
  const isForward = site.strand === 1;
  // A template base matches only when every base it stands for does (N in
  // BglI's own N spacer). Do not let a stale cache turn an N/R/Y base that
  // merely intersects the motif set into a confirmed cleavage site.
  for (let i = 0; i < recoLen; i++) {
    const seqIdx = topology === "linear" ? start0 + i : (start0 + i) % seqLen;
    const seqMask = dnaIupacCodeMask(sequence.charCodeAt(seqIdx));
    if (seqMask === 0) return false;
    let recoMask: number;
    if (isForward) {
      recoMask = dnaIupacCodeMask(reco.charCodeAt(i));
    } else {
      const m = dnaIupacCodeMask(reco.charCodeAt(recoLen - 1 - i));
      recoMask = ((m & 1) << 3) | ((m & 2) << 1) | ((m & 4) >> 1) | ((m & 8) >> 3);
    }
    if ((seqMask & ~recoMask) !== 0) return false;
  }
  return true;
}

function methylationDigestWarnings(
  excluded: readonly Enzyme[],
  context: DnaMethylationContext,
): string[] {
  if (excluded.length === 0) return [];
  if (context === "unknown") {
    return [
      `Excluded methylation-dependent ${excluded.map((enzyme) => enzyme.name).join(", ")} ` +
        "because the DNA substrate's dam methylation state is unknown. " +
        "To simulate these cutters, set Host methylation under Advanced to dam or None " +
        "(agents: methylationContext dam-methylated or dam-unmethylated).",
    ];
  }
  return excluded.map(
    (enzyme) =>
      `Excluded ${enzyme.name}: it requires ${enzyme.methylationRequirement} DNA, ` +
      `but the digest context is ${context}.`,
  );
}
