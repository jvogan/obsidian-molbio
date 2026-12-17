/**
 * restrict.ts — Restriction enzyme database and site scanner.
 *
 * A hand-curated table of the most common Type II enzymes (the ones that
 * actually show up in cloning vectors like pET, pUC, pBR, pBAD, pcDNA) plus a
 * pure-function scanner that returns all sites for a given sequence.
 *
 * Zero imports from obsidian or DOM — this file is unit-testable in plain
 * Node and can be reused by any tool (GenBank import, digest
 * simulator, primer designer, etc.).
 *
 * ### Scope
 *
 * - Type II enzymes with fixed recognition sites plus the curated Type IIS
 *   cutters in `TYPE_IIS_ENZYMES` (BsaI/BsmBI/BbsI/AarI/SapI and related
 *   independent-offset enzymes). Type IIS cut geometry is carried as metadata
 *   and resolved by digest/layout code so the UI can draw exact nick lines.
 * - Palindromic recognition sequences: a single top-strand scan is enough
 *   because the reverse complement is identical.
 * - Non-palindromic Type II enzymes: we scan both strands separately so a
 *   recognition like `AAGCTT` (HindIII) doesn't get double-counted while
 *   `ACTAGT` (SpeI) still does.
 * - IUPAC ambiguity codes (N, R, Y, S, W, K, M, B, D, H, V) in the
 *   recognition sequence are supported so enzymes like BstYI (`RGATCY`)
 *   match the right bases. IUPAC in the TARGET sequence is NOT matched —
 *   only strict A/C/G/T hits count.
 * - Circular topology wraps the sequence for scanning so sites that
 *   straddle the origin are found.
 *
 * ### Site numbering
 *
 * `position` is the 1-based start of the recognition sequence on the top
 * strand. For circular plasmids, a site that starts at `length - 2` and
 * wraps around still uses `length - 2` as its position (the start is the
 * user-facing anchor). Downstream code (layout, rendering) treats positions
 * identically to feature start coordinates.
 */

// ────────────────────────────────────────────────────────────────────────────
// Enzyme database
// ────────────────────────────────────────────────────────────────────────────

const RESTRICT_DECODER = new TextDecoder();
const RESTRICT_N_CODE = 78; // 'N'

const RESTRICT_COMP_LUT = (() => {
  const lut = new Uint8Array(128).fill(RESTRICT_N_CODE);
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ["A", "T"], ["T", "A"], ["C", "G"], ["G", "C"], ["N", "N"],
    ["R", "Y"], ["Y", "R"], ["S", "S"], ["W", "W"],
    ["K", "M"], ["M", "K"], ["B", "V"], ["V", "B"],
    ["D", "H"], ["H", "D"],
  ];
  for (const [from, to] of pairs) {
    const code = from.charCodeAt(0);
    const comp = to.charCodeAt(0);
    lut[code] = comp;
    lut[code | 32] = comp;
  }
  return lut;
})();

const MASK_TO_2BIT = new Int8Array([
  -1, 0, 1, -1, 2, -1, -1, -1, 3, -1, -1, -1, -1, -1, -1, -1,
]);

const MASK_POPCOUNT = new Uint8Array([
  0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4,
]);

const COMP_IUPAC_MASK_LUT = (() => {
  const lut = new Uint8Array(128).fill(15); // unknown chars complement to 'N' (15)
  const masks: ReadonlyArray<readonly [string, number]> = [
    ["A", 0b0001], ["C", 0b0010], ["G", 0b0100], ["T", 0b1000],
    ["M", 0b0011], ["R", 0b0101], ["S", 0b0110], ["V", 0b0111],
    ["W", 0b1001], ["Y", 0b1010], ["H", 0b1011], ["K", 0b1100],
    ["D", 0b1101], ["B", 0b1110], ["N", 0b1111],
  ];
  for (const [ch, m] of masks) {
    const rc = ((m & 1) << 3) | ((m & 2) << 1) | ((m & 4) >> 1) | ((m & 8) >> 3);
    const code = ch.charCodeAt(0);
    lut[code] = rc;
    lut[code | 32] = rc;
  }
  return lut;
})();

let useWasmRestrictionResolver = (): boolean => false;

export function setUseWasmRestrictionResolver(resolver: () => boolean): void {
  useWasmRestrictionResolver = resolver;
}

export type RestrictionScannerEngine = "typescript" | "wasm";

/**
 * Cache-visible scanner generation. The synchronous and async projection
 * caches intentionally follow the user-selected engine so flipping the WASM
 * flag cannot reuse an array produced under the previous execution path.
 */
export function restrictionScannerEngineKey(): RestrictionScannerEngine {
  return useWasmRestrictionResolver() ? "wasm" : "typescript";
}

export interface Enzyme {
  name: string;
  /** Recognition-only entry: no supported cleavage geometry; digest must exclude it. */
  digestUnavailableReason?: string;
  /** Curated host-methylation warnings; these do not change sequence-only cut results. */
  methylationSensitivity?: readonly MethylationSensitivity[];
  /** Recognition sequence, 5' to 3', uppercase. May contain IUPAC codes. */
  recognition: string;
  /** True if recognition == reverseComplement(recognition). Pre-computed. */
  palindromic: boolean;
  /**
   * 5' overhang length (positive), blunt (0), or 3' overhang (negative).
   * Undefined cleavage geometry is indicated by digestUnavailableReason;
   * for an unknown overhang (AvaIII), 0 is only a numeric placeholder.
   */
  overhang: number;
  /**
   * Explicit nick boundaries for ordinary (non-Type-IIS) enzymes, measured
   * from the start of the canonical recognition motif. Custom enzymes carry
   * this metadata so digest simulation never has to invent half-base cuts.
   */
  cutGeometry?: RestrictionCutMetadata;
  /**
   * Optional Type IIS metadata. Present iff this enzyme is a
   * Type IIS restriction enzyme (recognition site is asymmetric and the
   * cut happens at a defined offset OUTSIDE the recognition site). The
   * Golden Gate modal uses these fields to size overhang pills and to
   * generate Type IIS-flanked primers. Absence (`undefined`) means the
   * enzyme is the standard Type II kind (cut inside the recognition
   * site) — that's the default for all other enzymes.
   */
  typeIIs?: TypeIIsMetadata;
  /**
   * DNA methylation state required for cleavage. Recognition matches remain
   * sequence-identifiable, but cut simulation must exclude these enzymes until
   * the substrate context is explicit.
   */
  methylationRequirement?: Exclude<DnaMethylationContext, "unknown">;
}

export interface RestrictionCutMetadata {
  topCutOffset: number;
  bottomCutOffset: number;
}

export type DnaMethylationContext =
  | "unknown"
  | "dam-methylated"
  | "dam-unmethylated";

export interface MethylationSensitivity {
  system: "dam" | "dcm";
  /** Legacy single overlap, anchored at the recognition start. */
  overlapSequence?: string;
  /** Alternative contexts, each anchored relative to the oriented recognition start. */
  overlaps?: readonly { sequence: string; offset?: number }[];
  /** Require every context in the same orientation (NEB overlap-guide footnote 2). */
  requireAllOverlaps?: boolean;
}

export interface SiteMethylationWarning {
  system: "dam" | "dcm";
  status: "blocked" | "possibly-blocked";
  motif: "GATC" | "CCWGG";
  modification: "N6-methyladenine" | "C5-methylcytosine (internal C)";
  message: string;
}

export interface RestrictionScanOptions {
  /** Declared host methylation. Explicit dam overrides methylationContext; false suppresses that system.
   * Scans retain recognition sites; simulateDigest suppresses fully blocked cuts. */
  hostMethylation?: { dam?: boolean; dcm?: boolean };
  /**
   * Optional substrate adenine-methylation context for a cleavage-compatible
   * scan. When omitted, this function reports sequence recognition sites
   * regardless of whether the enzyme can cleave the substrate. Passing
   * "unknown" explicitly conservatively excludes methylation-dependent
   * cutters.
   */
  methylationContext?: DnaMethylationContext;
}

/**
 * Type IIS metadata describing where the enzyme cuts relative to the end
 * of its (asymmetric) recognition sequence and the resulting overhang
 * length. `cutOffset` is retained as the legacy/top-strand alias; newer
 * callers should read `topCutOffset` and `bottomCutOffset` so the UI can draw
 * both nick lines from explicit metadata.
 */
export interface TypeIIsMetadata {
  /**
   * Legacy alias for `topCutOffset`. Distance from the 3' end of the
   * top-strand recognition site to the top-strand nick. Positive =
   * downstream in the canonical + orientation.
   */
  cutOffset: number;
  /**
   * Distance from the 3' end of the top-strand recognition site to the
   * top-strand nick in the canonical + orientation. BsaI = +1.
   */
  topCutOffset?: number;
  /**
   * Distance from the 3' end of the top-strand recognition site to the
   * bottom-strand nick in the canonical + orientation. BsaI = +5.
   */
  bottomCutOffset?: number;
  /**
   * Sticky-end overhang length produced by the cut, in bp. 4 for the
   * GoldenGate workhorses (BsaI/BsmBI/BbsI/AarI/Esp3I), 3 for SapI/SapII.
   */
  overhangLength: number;
  /**
   * Whether the enzyme produces a 5' overhang ("5prime") or a 3'
   * overhang ("3prime"). All canonical Golden Gate enzymes produce
   * 5' overhangs.
   */
  overhangSide: "5prime" | "3prime";
}

/** Build an Enzyme record, computing `palindromic` from the recognition. */
export function createRestrictionEnzyme(
  name: string,
  recognition: string,
  overhang: number,
  typeIIs?: TypeIIsMetadata,
  methylationRequirement?: Exclude<DnaMethylationContext, "unknown">,
  cutGeometry?: RestrictionCutMetadata,
): Enzyme {
  const normalizedName = typeof name === "string" ? name.trim() : "";
  if (!normalizedName) throw new RangeError("Restriction enzyme name must not be empty.");
  if (typeof recognition !== "string") {
    throw new TypeError("Restriction enzyme recognition sequence must be a string.");
  }
  const normalizedRecognition = recognition.toUpperCase().replace(/U/g, "T");
  if (!/^[ACGTRYSWKMBDHVN]+$/.test(normalizedRecognition)) {
    throw new RangeError("Restriction enzyme recognition sequence must be non-empty IUPAC DNA.");
  }
  if (!Number.isSafeInteger(overhang)) {
    throw new RangeError("Restriction enzyme overhang must be a safe integer.");
  }
  if (typeIIs && cutGeometry) {
    throw new RangeError("Restriction enzyme metadata cannot define both ordinary and Type IIS cut geometry.");
  }
  let normalizedCutGeometry: RestrictionCutMetadata | undefined;
  if (cutGeometry) {
    if (
      !Number.isSafeInteger(cutGeometry.topCutOffset)
      || !Number.isSafeInteger(cutGeometry.bottomCutOffset)
      || cutGeometry.topCutOffset < 0
      || cutGeometry.bottomCutOffset < 0
      || cutGeometry.topCutOffset > normalizedRecognition.length
      || cutGeometry.bottomCutOffset > normalizedRecognition.length
    ) {
      throw new RangeError(
        "Ordinary restriction-enzyme cut offsets must be safe-integer boundaries within the recognition motif.",
      );
    }
    if (cutGeometry.bottomCutOffset - cutGeometry.topCutOffset !== overhang) {
      throw new RangeError("Ordinary restriction-enzyme cut offsets must match the signed overhang.");
    }
    normalizedCutGeometry = { ...cutGeometry };
  }
  const normalizedTypeIIs = typeIIs ? normalizeTypeIIsCutOffsets(typeIIs) : undefined;
  if (normalizedTypeIIs) {
    const expectedOverhang = normalizedTypeIIs.overhangSide === "5prime"
      ? normalizedTypeIIs.overhangLength
      : -normalizedTypeIIs.overhangLength;
    if (overhang !== expectedOverhang) {
      throw new RangeError("Type IIS cut metadata must match the enzyme's signed overhang.");
    }
  }
  const rc = reverseComplement(normalizedRecognition);
  return {
    name: normalizedName,
    recognition: normalizedRecognition,
    palindromic: rc === normalizedRecognition,
    overhang,
    ...(normalizedCutGeometry ? { cutGeometry: normalizedCutGeometry } : {}),
    ...(normalizedTypeIIs ? { typeIIs: normalizedTypeIIs } : {}),
    ...(methylationRequirement ? { methylationRequirement } : {}),
  };
}

export function resolveTypeIIsCutOffsets(meta: TypeIIsMetadata): { topCutOffset: number; bottomCutOffset: number } {
  if (!meta || typeof meta !== "object") {
    throw new TypeError("Type IIS cut metadata must be an object.");
  }
  if (meta.overhangSide !== "5prime" && meta.overhangSide !== "3prime") {
    throw new RangeError('Type IIS overhangSide must be "5prime" or "3prime".');
  }
  if (!Number.isSafeInteger(meta.overhangLength) || meta.overhangLength < 0) {
    throw new RangeError("Type IIS overhangLength must be a non-negative safe integer.");
  }
  if (!Number.isSafeInteger(meta.cutOffset)) {
    throw new RangeError("Type IIS cutOffset must be a safe integer.");
  }
  if (meta.topCutOffset !== undefined && !Number.isSafeInteger(meta.topCutOffset)) {
    throw new RangeError("Type IIS topCutOffset must be a safe integer when provided.");
  }
  if (meta.bottomCutOffset !== undefined && !Number.isSafeInteger(meta.bottomCutOffset)) {
    throw new RangeError("Type IIS bottomCutOffset must be a safe integer when provided.");
  }
  const topCutOffset = meta.topCutOffset ?? meta.cutOffset;
  if (topCutOffset !== meta.cutOffset) {
    throw new RangeError("Type IIS cutOffset must match topCutOffset.");
  }
  const bottomCutOffset = meta.bottomCutOffset
    ?? (meta.overhangSide === "5prime"
      ? topCutOffset + meta.overhangLength
      : topCutOffset - meta.overhangLength);
  const expectedDelta = meta.overhangSide === "5prime"
    ? meta.overhangLength
    : -meta.overhangLength;
  if (bottomCutOffset - topCutOffset !== expectedDelta) {
    throw new RangeError("Type IIS nick offsets must match overhang length and sticky-end side.");
  }
  return { topCutOffset, bottomCutOffset };
}

function normalizeTypeIIsCutOffsets(meta: TypeIIsMetadata): TypeIIsMetadata {
  const offsets = resolveTypeIIsCutOffsets(meta);
  return {
    ...meta,
    cutOffset: offsets.topCutOffset,
    topCutOffset: offsets.topCutOffset,
    bottomCutOffset: offsets.bottomCutOffset,
  };
}

function enzyme(
  name: string,
  recognition: string,
  overhang: number,
  typeIIs?: TypeIIsMetadata,
  methylationRequirement?: Exclude<DnaMethylationContext, "unknown">,
  cutGeometry?: RestrictionCutMetadata,
): Enzyme {
  return createRestrictionEnzyme(
    name,
    recognition,
    overhang,
    typeIIs,
    methylationRequirement,
    cutGeometry,
  );
}

/** Geometry verified against Bio.Restriction 1.88 (REBASE).
 * Unknown overhang uses a numeric sentinel (0), never a blunt-cut claim:
 * digestUnavailableReason makes all geometry/digest entry points fail closed.
 */
function recognitionOnlyEnzyme(name: string, recognition: string, overhang: number, reason: string): Enzyme {
  return { ...enzyme(name, recognition, overhang), digestUnavailableReason: reason };
}

/**
 * Canonical Type II enzyme set. Hand-picked to cover the enzymes that show
 * up on typical cloning vectors. If you need more, add them here — no
 * other code touches the list.
 */
export const COMMON_ENZYMES: Enzyme[] = [
  enzyme("EcoRI", "GAATTC", 4),
  enzyme("BamHI", "GGATCC", 4),
  enzyme("HindIII", "AAGCTT", 4),
  enzyme("NotI", "GCGGCCGC", 4),
  enzyme("XhoI", "CTCGAG", 4),
  enzyme("SalI", "GTCGAC", 4),
  enzyme("PstI", "CTGCAG", -4),
  enzyme("KpnI", "GGTACC", -4),
  enzyme("SmaI", "CCCGGG", 0),
  enzyme("XbaI", "TCTAGA", 4),
  enzyme("NcoI", "CCATGG", 4),
  enzyme("NdeI", "CATATG", 2),
  enzyme("SpeI", "ACTAGT", 4),
  enzyme("NheI", "GCTAGC", 4),
  enzyme("SacI", "GAGCTC", -4),
  enzyme("SphI", "GCATGC", -4),
  enzyme("BglII", "AGATCT", 4),
  enzyme("ApaI", "GGGCCC", -4),
  enzyme("ClaI", "ATCGAT", 2),
  enzyme("MluI", "ACGCGT", 4),
  enzyme("AgeI", "ACCGGT", 4),
  enzyme("AflII", "CTTAAG", 4),
  enzyme("BssHII", "GCGCGC", 4),
  enzyme("EagI", "CGGCCG", 4),
  enzyme("FseI", "GGCCGGCC", -4),
  enzyme("PacI", "TTAATTAA", -2),
  enzyme("PmeI", "GTTTAAAC", 0),
  enzyme("AscI", "GGCGCGCC", 4),
  enzyme("SbfI", "CCTGCAGG", -4),
  enzyme("SwaI", "ATTTAAAT", 0),
];

/**
 * Extended set of commercially available Type II restriction enzymes beyond
 * the common MCS subset. Combined with COMMON_ENZYMES in ALL_ENZYMES.
 *
 * Rules applied:
 *   - Type IIS enzymes are carried in TYPE_IIS_ENZYMES below, not this list.
 *   - Isoschizomers of enzymes already in COMMON_ENZYMES are excluded.
 *   - Near-duplicate entries with identical recognition + overhang are excluded.
 */
const EXTENDED_ENZYMES: Enzyme[] = [
  enzyme("AatII",    "GACGTC",           -4),
  enzyme("AccI",     "GTMKAC",            2),
  enzyme("Acc65I",   "GGTACC",            4),
  // NEB: CCGC(-3/-1), i.e. motif-relative nick boundaries 1/3.
  enzyme("AciI",     "CCGC",              2, undefined, undefined, { topCutOffset: 1, bottomCutOffset: 3 }),
  enzyme("AclI",     "AACGTT",            2),
  enzyme("AfeI",     "AGCGCT",            0),
  enzyme("AflIII",   "ACRYGT",            4),
  enzyme("AluI",     "AGCT",              0),
  enzyme("AlwNI",    "CAGNNNCTG",        -3),
  enzyme("ApaLI",    "GTGCAC",           4),
  enzyme("ApoI",     "RAATTY",            4),
  enzyme("AseI",     "ATTAAT",            2),
  enzyme("AvaI",     "CYCGRG",            4),
  enzyme("AvaII",    "GGWCC",             3),
  enzyme("AvrII",    "CCTAGG",            4),
  enzyme("BanI",     "GGYRCC",            4),
  enzyme("BanII",    "GRGCYC",           -4),
  enzyme("BclI",     "TGATCA",            4),
  enzyme("BglI",     "GCCNNNNNGGC",      -3),
  enzyme("BmtI",     "GCTAGC",            -4),
  enzyme("BsiEI",    "CGRYCG",           -2),
  enzyme("BsiHKAI",  "GWGCWC",           -4),
  enzyme("BsiWI",    "CGTACG",            4),
  enzyme("BspDI",    "ATCGAT",            2),
  enzyme("BspEI",    "TCCGGA",            4),
  enzyme("BspHI",    "TCATGA",            4),
  enzyme("BsrBI",    "CCGCTC",            0),
  enzyme("BsrGI",    "TGTACA",            4),
  enzyme("BstBI",    "TTCGAA",            2),
  enzyme("BstEII",   "GGTNACC",           5),
  enzyme("BstXI",    "CCANNNNNNTGG",     -4),
  enzyme("BstYI",    "RGATCY",            4),
  enzyme("BstZ17I",  "GTATAC",            0),
  enzyme("Cac8I",    "GCNNGC",            0),
  enzyme("CviAII",   "CATG",              2),
  enzyme("Cfr9I",    "CCCGGG",            4),
  enzyme("DdeI",     "CTNAG",             3),
  enzyme("DpnI",     "GATC",              0, undefined, "dam-methylated"),
  enzyme("DraI",     "TTTAAA",            0),
  enzyme("DraIII",   "CACNNNGTG",        -3),
  enzyme("DrdI",     "GACNNNNNNGTC",     -2),
  enzyme("EaeI",     "YGGCCR",            4),
  enzyme("EcoNI",    "CCTNNNNNAGG",       1),
  enzyme("EcoO109I", "RGGNCCY",           3),
  enzyme("EcoRV",    "GATATC",            0),
  enzyme("FspI",     "TGCGCA",            0),
  enzyme("FspAI",    "RTGCGCAY",          0),
  enzyme("HaeII",    "RGCGCY",           -4),
  enzyme("HaeIII",   "GGCC",              0),
  enzyme("HhaI",     "GCGC",             -2),
  enzyme("HincII",   "GTYRAC",            0),
  enzyme("HinfI",    "GANTC",             3),
  enzyme("HpaI",     "GTTAAC",            0),
  enzyme("HpaII",    "CCGG",              2),
  enzyme("Hpy99I",   "CGWCG",            -5),
  enzyme("Hpy188I",  "TCNGA",            -1),
  enzyme("KasI",     "GGCGCC",            4),
  enzyme("KflI",     "GGGWCCC",           3),
  enzyme("MboI",     "GATC",              4, undefined, "dam-unmethylated"),
  enzyme("MfeI",     "CAATTG",            4),
  enzyme("MscI",     "TGGCCA",            0),
  enzyme("MseI",     "TTAA",              2),
  enzyme("MspA1I",   "CMGCKG",            0),
  enzyme("MspI",     "CCGG",              2),
  enzyme("NaeI",     "GCCGGC",            0),
  enzyme("NarI",     "GGCGCC",            2),
  enzyme("NciI",     "CCSGG",             1),
  enzyme("NgoMIV",   "GCCGGC",            4),
  enzyme("NlaIII",   "CATG",             -4),
  enzyme("NlaIV",    "GGNNCC",            0),
  enzyme("NruI",     "TCGCGA",            0),
  enzyme("NsiI",     "ATGCAT",           -4),
  enzyme("NspI",     "RCATGY",           -4),
  enzyme("PciI",     "ACATGT",            4),
  enzyme("PflMI",    "CCANNNNNTGG",      -3),
  enzyme("PmlI",     "CACGTG",            0),
  enzyme("PpuMI",    "RGGWCCY",           3),
  enzyme("PsiI",     "TTATAA",            0),
  enzyme("PspOMI",   "GGGCCC",            4),
  enzyme("PvuI",     "CGATCG",           -2),
  enzyme("PvuII",    "CAGCTG",            0),
  enzyme("RsaI",     "GTAC",              0),
  enzyme("RsrII",    "CGGWCCG",           3),
  enzyme("SacII",    "CCGCGG",           -2),
  enzyme("Sau96I",   "GGNCC",             3),
  enzyme("ScaI",     "AGTACT",            0),
  enzyme("ScrFI",    "CCNGG",             1),
  enzyme("SexAI",    "ACCWGGT",           5),
  enzyme("SfcI",     "CTRYAG",            4),
  enzyme("SgrAI",    "CRCCGGYG",          4),
  enzyme("SmlI",     "CTYRAG",            4),
  enzyme("SnaBI",    "TACGTA",            0),
  enzyme("SspI",     "AATATT",            0),
  enzyme("StuI",     "AGGCCT",            0),
  enzyme("StyI",     "CCWWGG",            4),
  enzyme("TaqI",     "TCGA",              2),
  enzyme("Tsp509I",  "AATT",              4),
  enzyme("TspMI",    "CCCGGG",            4),
  enzyme("XcmI",     "CCANNNNNNNNNTGG",  -1),
  enzyme("XmaI",     "CCCGGG",            4),
  enzyme("XmnI",     "GAANNNNTTC",        0),
  enzyme("ZraI",     "GACGTC",            0),
  // Additional commercially available Type II enzymes (unique names only)
  enzyme("AhdI",     "GACNNNNNGTC",      -1),
  recognitionOnlyEnzyme("AloI", "GAACNNNNNNTCC", -5, "Type IIB: REBASE specifies two cut pairs flanking the site; this digest engine supports one pair per site."),
  enzyme("ApaBI",    "GCANNNNNTGC",      -5),
  enzyme("AsiSI",    "GCGATCGC",         -2),
  enzyme("BfaI",     "CTAG",              2),
  enzyme("BfuCI",    "GATC",              4),
  enzyme("BmgBI",    "CACGTC",            0),
  recognitionOnlyEnzyme("BplI", "GAGNNNNNCTC", -5, "Type IIB: REBASE specifies two cut pairs flanking the site; this digest engine supports one pair per site."),
  enzyme("BsaBI",    "GATNNNNATC",        0),
  enzyme("BsaHI",    "GRCGYC",            2),
  enzyme("BsaJI",    "CCNNGG",            4),
  enzyme("BsaWI",    "WCCGGW",            4),
  enzyme("BsbI",     "CAACAC",           -2, { cutOffset: 21, topCutOffset: 21, bottomCutOffset: 19, overhangLength: 2, overhangSide: "3prime" }),
  enzyme("BslI",     "CCNNNNNNNGG",      -3),
  enzyme("Bsp1286I", "GDGCHC",           -4),
  enzyme("BsrDI",    "GCAATG",           -2, { cutOffset: 2, topCutOffset: 2, bottomCutOffset: 0, overhangLength: 2, overhangSide: "3prime" }),
  enzyme("BsrFI",    "RCCGGY",            4),
  enzyme("BssKI",    "CCNGG",             5),
  enzyme("BstAPI",   "GCANNNNNTGC",      -3),
  enzyme("BstNI",    "CCWGG",             1),
  enzyme("BstUI",    "CGCG",              0),
  enzyme("Csp6I",    "GTAC",              2),
  enzyme("CviKI-1",  "RGCY",              0),
  enzyme("DpnII",    "GATC",              4, undefined, "dam-unmethylated"),
  enzyme("Eam1105I", "GACNNNNNGTC",       -1),
  enzyme("EcoT22I",  "ATGCAT",           -4),
  recognitionOnlyEnzyme("FalI", "AAGNNNNNCTT", -5, "Type IIB: REBASE specifies two cut pairs flanking the site; this digest engine supports one pair per site."),
  enzyme("Fnu4HI",   "GCNGC",             1),
  enzyme("FriOI",    "GRGCYC",           -4),
  enzyme("HpyCH4III","ACNGT",            -1),
  enzyme("HpyCH4IV", "ACGT",              2),
  enzyme("HpyCH4V",  "TGCA",              0),
  enzyme("Hpy166II", "GTNNAC",            0),
  enzyme("Hpy188III","TCNNGA",            2),
  enzyme("MaeII",    "ACGT",              2),
  enzyme("MaeIII",   "GTNAC",             5),
  enzyme("MluCI",    "AATT",              4),
  enzyme("Mph1103I", "ATGCAT",           -4),
  enzyme("MreI",     "CGCCGGCG",          4),
  enzyme("MroI",     "TCCGGA",            4),
  enzyme("MslI",     "CAYNNNNRTG",        0),
  enzyme("MvaI",     "CCWGG",             1),
  enzyme("Mva1269I", "GAATGC",           -2, { cutOffset: 1, topCutOffset: 1, bottomCutOffset: -1, overhangLength: 2, overhangSide: "3prime" }),
  enzyme("OliI",     "CACNNNNGTG",        0),
  enzyme("PciSI",    "GCTCTTC",           3, { cutOffset: 1, topCutOffset: 1, bottomCutOffset: 4, overhangLength: 3, overhangSide: "5prime" }),
  enzyme("PflFI",    "GACNNNGTC",         1),
  enzyme("PluTI",    "GGCGCC",            -4),
  enzyme("PshAI",    "GACNNNNGTC",        0),
  enzyme("PspGI",    "CCWGG",             5),
  enzyme("PspXI",    "VCTCGAGB",          4),
  recognitionOnlyEnzyme("PsrI", "GAACNNNNNNTAC", -5, "Type IIB: REBASE specifies two cut pairs flanking the site; this digest engine supports one pair per site."),
  enzyme("SfiI",     "GGCCNNNNNGGCC",    -3),
  enzyme("SgfI",     "GCGATCGC",         -2),
  enzyme("SgrDI",    "CGTCGACG",          4),
  enzyme("SrfI",     "GCCCGGGC",          0),
  enzyme("Sse8647I", "AGGWCCT",           3),
  enzyme("TfiI",     "GAWTC",             3),
  enzyme("TseI",     "GCWGC",             3),
  enzyme("VspI",     "ATTAAT",            2),
  enzyme("XhoII",    "RGATCY",            4),
  enzyme("XspI",     "CTAG",              2),
  enzyme("CfrI",     "YGGCCR",            4),
  enzyme("EcoRII",   "CCWGG",             5),
  enzyme("HindII",   "GTYRAC",            0),
  enzyme("Tth111I",  "GACNNNGTC",         1),
  recognitionOnlyEnzyme("AvaIII", "ATGCAT", 0, "REBASE reports unknown cleavage positions for AvaIII; recognition only."),
  enzyme("BetI",     "WCCGGW",            4),
  enzyme("PaeR7I",   "CTCGAG",            4),
];

/**
 * Type IIS restriction enzymes — the Golden Gate workhorses.
 *
 * Each entry carries optional `typeIIs` metadata describing the cut
 * offset (distance from the end of the recognition site to the first
 * cut on the top strand) and the produced overhang length.
 *
 * The canonical orientations used here mirror the NEB datasheets:
 *   BsaI    GGTCTC(N)1 / (N)5 — cuts 1 nt downstream, 4-nt 5' overhang
 *   BsmBI   CGTCTC(N)1 / (N)5 — same geometry, different recognition
 *   Esp3I   CGTCTC(N)1 / (N)5 — BsmBI isoschizomer
 *   SapI    GCTCTTC(N)1 / (N)4 — 3-nt 5' overhang (note: 3, not 4)
 *   BbsI    GAAGAC(N)2 / (N)6 — cuts 2 nt downstream, 4-nt 5' overhang
 *   AarI    CACCTGC(N)4 / (N)8 — cuts 4 nt downstream, 4-nt 5' overhang
 *   PaqCI   CACCTGC(N)4 / (N)8 — AarI isoschizomer (NEB rebrand)
 *   BsmI    GAATGC(1/-1) — independent offsets, 2-nt 3' overhang
 *   BseYI   CCCAGC(-5/-1) — independent offsets, 4-nt 5' overhang
 *   BsgI    GTGCAG(16/14) — independent offsets, 2-nt 3' overhang
 *   GsuI    CTGGAG(16/14) — independent offsets, 2-nt 3' overhang
 *   MnlI    CCTC(7/6) — independent offsets, 1-nt 3' overhang
 *
 * These enzymes ship in ALL_ENZYMES and are surfaced by workflows that ask
 * for Type IIS/Golden Gate cutters.
 */
export const TYPE_IIS_ENZYMES: Enzyme[] = [
  enzyme("BsaI",   "GGTCTC",  4, { cutOffset: 1, topCutOffset: 1, bottomCutOffset: 5, overhangLength: 4, overhangSide: "5prime" }),
  enzyme("BsmBI",  "CGTCTC",  4, { cutOffset: 1, topCutOffset: 1, bottomCutOffset: 5, overhangLength: 4, overhangSide: "5prime" }),
  enzyme("Esp3I",  "CGTCTC",  4, { cutOffset: 1, topCutOffset: 1, bottomCutOffset: 5, overhangLength: 4, overhangSide: "5prime" }),
  enzyme("SapI",   "GCTCTTC", 3, { cutOffset: 1, topCutOffset: 1, bottomCutOffset: 4, overhangLength: 3, overhangSide: "5prime" }),
  enzyme("BbsI",   "GAAGAC",  4, { cutOffset: 2, topCutOffset: 2, bottomCutOffset: 6, overhangLength: 4, overhangSide: "5prime" }),
  enzyme("AarI",   "CACCTGC", 4, { cutOffset: 4, topCutOffset: 4, bottomCutOffset: 8, overhangLength: 4, overhangSide: "5prime" }),
  enzyme("PaqCI",  "CACCTGC", 4, { cutOffset: 4, topCutOffset: 4, bottomCutOffset: 8, overhangLength: 4, overhangSide: "5prime" }),
  enzyme("BsmI",   "GAATGC", -2, { cutOffset: 1, topCutOffset: 1, bottomCutOffset: -1, overhangLength: 2, overhangSide: "3prime" }),
  enzyme("BseYI",  "CCCAGC",  4, { cutOffset: -5, topCutOffset: -5, bottomCutOffset: -1, overhangLength: 4, overhangSide: "5prime" }),
  enzyme("BsgI",   "GTGCAG", -2, { cutOffset: 16, topCutOffset: 16, bottomCutOffset: 14, overhangLength: 2, overhangSide: "3prime" }),
  enzyme("GsuI",   "CTGGAG", -2, { cutOffset: 16, topCutOffset: 16, bottomCutOffset: 14, overhangLength: 2, overhangSide: "3prime" }),
  enzyme("MnlI",   "CCTC",   -1, { cutOffset: 7, topCutOffset: 7, bottomCutOffset: 6, overhangLength: 1, overhangSide: "3prime" }),
];

/** All commercially available Type II + Type IIS enzymes. Includes COMMON_ENZYMES + TYPE_IIS_ENZYMES. */
export const ALL_ENZYMES: Enzyme[] = [...COMMON_ENZYMES, ...EXTENDED_ENZYMES, ...TYPE_IIS_ENZYMES];

// NEB's REBASE-derived Dam/Dcm overlap table (both ends of palindromic sites):
// https://www.neb.com/tools-and-resources/usage-guidelines/dam-and-dcm-methylases-of-e-coli
// EcoRII: Thermo Fisher MAN0012360, "Dcm: completely overlaps – blocked".
// https://assets.thermofisher.com/TFS-Assets/LSG/manuals/MAN0012360_EcoRII_10_UuL_200U_UG.pdf
// These are blocking rules only, not an exhaustive methylation-sensitivity catalog.
const METHYLATION_OVERLAPS: Record<string, MethylationSensitivity> = {
  BclI: { system: "dam", overlapSequence: "TGATCA" },
  DpnII: { system: "dam", overlapSequence: "GATC" },
  MboI: { system: "dam", overlapSequence: "GATC" },
  XbaI: { system: "dam", overlapSequence: "TCTAGATC" },
  ClaI: { system: "dam", overlapSequence: "ATCGATC" },
  ApaI: { system: "dcm", overlapSequence: "GGGCCCWGG" },
  StuI: { system: "dcm", overlapSequence: "AGGCCTGG" },
  EcoRII: { system: "dcm", overlapSequence: "CCWGG" },
  BssKI: { system: "dcm", overlapSequence: "CCWGG" },
  PspGI: { system: "dcm", overlapSequence: "CCWGG" },
  BsaBI: { system: "dam", overlaps: [{ sequence: "GATCNNNATC" }] },
  BspDI: { system: "dam", overlaps: [{ sequence: "ATCGATC" }] },
  BspEI: { system: "dam", overlaps: [{ sequence: "TCCGGATC" }] },
  Hpy188I: { system: "dam", overlaps: [{ sequence: "TCNGATC" }] },
  Hpy188III: { system: "dam", overlaps: [{ sequence: "TCNNGATC" }] },
  NruI: { system: "dam", overlaps: [{ sequence: "TCGCGATC" }] },
  TaqI: { system: "dam", overlaps: [{ sequence: "TCGATC" }] },
  // Footnote 2 requires the listed overlap AND its counterpart at the other end.
  // A single methylated overlap must not become an unconditional block.
  Acc65I: { system: "dcm", overlaps: [{ sequence: "GGTACCWGG" }, { sequence: "CCWGGTACC", offset: -3 }], requireAllOverlaps: true },
  AlwNI: { system: "dcm", overlaps: [{ sequence: "CAGNNCCTGG" }] },
  AvaII: { system: "dcm", overlaps: [{ sequence: "GGWCCWGG" }] },
  BanI: { system: "dcm", overlaps: [{ sequence: "GGYRCCWGG" }] },
  BsaHI: { system: "dcm", overlaps: [{ sequence: "GRCGCCWGG" }, { sequence: "CCWGGCGYC", offset: -3 }], requireAllOverlaps: true },
  BslI: { system: "dcm", overlaps: [{ sequence: "CCWGGNNNNGG" }, { sequence: "CCNNNNCCWGG" }], requireAllOverlaps: true },
  BstXI: { system: "dcm", overlaps: [{ sequence: "CCAGGNNNNTGG" }] },
  EaeI: { system: "dcm", overlaps: [{ sequence: "YGGCCAGG" }] },
  EcoO109I: { system: "dcm", overlaps: [{ sequence: "RGGNCCTGG" }] },
  MscI: { system: "dcm", overlaps: [{ sequence: "TGGCCAGG" }] },
  NlaIV: { system: "dcm", overlaps: [{ sequence: "GGNNCCWGG" }] },
  PflMI: { system: "dcm", overlaps: [{ sequence: "CCAGGNNNTGG" }] },
  PpuMI: { system: "dcm", overlaps: [{ sequence: "RGGWCCTGG" }] },
  Sau96I: { system: "dcm", overlaps: [{ sequence: "GGNCCWGG" }] },
  ScrFI: { system: "dcm", overlaps: [{ sequence: "CCWGG" }] },
  SexAI: { system: "dcm", overlaps: [{ sequence: "ACCWGGT" }] },
  // BspHI, BsaI, FseI, PspOMI and SfiI have conflicting blocked/impaired
  // classifications in NEB's overlap guide and sensitivity chart; do not block.
};
for (const entry of ALL_ENZYMES) {
  const rule = METHYLATION_OVERLAPS[entry.name];
  if (rule) entry.methylationSensitivity = [rule];
}

const BUILT_IN_ENZYME_SET = new Set<Enzyme>(ALL_ENZYMES);
const BUILT_IN_ENZYME_FP = new Map<Enzyme, string>();
const ENZYME_SET_FP_CACHE = new WeakMap<readonly Enzyme[], { len: number; value: string }>();

function enzymeFingerprintPart(enzyme: Enzyme): string {
  return [
    enzyme.name.toLowerCase(),
    enzyme.recognition.toUpperCase(),
    String(enzyme.overhang),
    enzyme.palindromic ? "p" : "np",
    enzyme.typeIIs
      ? `iis:${enzyme.typeIIs.cutOffset}:${enzyme.typeIIs.topCutOffset ?? enzyme.typeIIs.cutOffset}:${enzyme.typeIIs.bottomCutOffset ?? ""}:${enzyme.typeIIs.overhangLength}:${enzyme.typeIIs.overhangSide}`
      : "ii",
    enzyme.cutGeometry
      ? `cuts:${enzyme.cutGeometry.topCutOffset}:${enzyme.cutGeometry.bottomCutOffset}`
      : "cuts:legacy",
    enzyme.methylationRequirement ?? "methylation-independent",
    enzyme.digestUnavailableReason ?? "digest-supported",
    JSON.stringify(enzyme.methylationSensitivity ?? []),
  ].join(":");
}

for (const entry of ALL_ENZYMES) {
  BUILT_IN_ENZYME_FP.set(entry, enzymeFingerprintPart(entry));
}

/** True when `enzyme` is one of the immutable built-in catalog entries. */
export function isBuiltInRestrictionEnzyme(enzyme: Enzyme): boolean {
  return BUILT_IN_ENZYME_SET.has(enzyme);
}

/**
 * Helper — return `true` when an enzyme is a Type IIS enzyme (cuts
 * outside its recognition site and is therefore eligible for Golden
 * Gate / MoClo workflows).
 *
 * Pure function; safe to import from view code.
 */
export function isTypeIIs(enz: Enzyme): boolean {
  return enz.typeIIs !== undefined;
}

/** Map enzyme name (case-insensitive) → Enzyme. Built from ALL_ENZYMES. */
const ENZYME_BY_NAME: Map<string, Enzyme> = new Map(
  ALL_ENZYMES.map((e) => [e.name.toLowerCase(), e]),
);

/** Look up an enzyme by name (case-insensitive). Returns null if unknown. */
export function findEnzyme(name: string): Enzyme | null {
  return ENZYME_BY_NAME.get(name.toLowerCase()) ?? null;
}

export function resolveEnzymeSelection(
  selection?: readonly (Enzyme | string)[],
  fallback: readonly Enzyme[] = COMMON_ENZYMES,
): Enzyme[] {
  return resolveEnzymeSelectionDetailed(selection, fallback).enzymes;
}

export interface EnzymeSelectionResolution {
  enzymes: Enzyme[];
  /** Unknown string selections, de-duplicated case-insensitively in input order. */
  unknownNames: string[];
}

/** Error raised when an analytical caller supplies an unavailable enzyme. */
export class UnknownRestrictionEnzymeError extends Error {
  readonly code = "UNKNOWN_ENZYME" as const;
  readonly unknownNames: readonly string[];

  constructor(unknownNames: readonly string[]) {
    const names = [...unknownNames];
    super(`Unknown restriction enzyme(s): ${names.join(", ")}`);
    this.name = "UnknownRestrictionEnzymeError";
    this.unknownNames = names;
  }
}

/**
 * Resolve a mixed enzyme selection without silently discarding misspelled or
 * unavailable string names. Render callers may keep using
 * `resolveEnzymeSelection`; validation/API callers should use this detailed
 * result and surface `unknownNames` before scientific analysis.
 */
export function resolveEnzymeSelectionDetailed(
  selection?: readonly (Enzyme | string)[],
  fallback: readonly Enzyme[] = COMMON_ENZYMES,
): EnzymeSelectionResolution {
  if (selection === undefined) return { enzymes: [...fallback], unknownNames: [] };
  const resolved: Enzyme[] = [];
  const seen = new Set<string>();
  const unknownNames: string[] = [];
  const seenUnknown = new Set<string>();
  for (const item of selection) {
    const enzyme = typeof item === "string" ? findEnzyme(item.trim()) : item;
    if (!enzyme) {
      const unknownName = typeof item === "string" ? item.trim() : "";
      const unknownKey = unknownName.toLowerCase();
      if (unknownName && !seenUnknown.has(unknownKey)) {
        seenUnknown.add(unknownKey);
        unknownNames.push(unknownName);
      }
      continue;
    }
    const key = enzyme.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    resolved.push(enzyme);
  }
  return { enzymes: resolved, unknownNames };
}

/**
 * Resolve a selection for a scientific operation.
 *
 * `resolveEnzymeSelection` retains its
 * array-only behavior for renderers that can omit an unavailable overlay.
 * Analysis and persistence callers should use this strict form so a typo can
 * never turn a requested multi-enzyme analysis into a different, reduced
 * enzyme set.
 */
export function resolveEnzymeSelectionStrict(
  selection?: readonly (Enzyme | string)[],
  fallback: readonly Enzyme[] = COMMON_ENZYMES,
): Enzyme[] {
  const resolution = resolveEnzymeSelectionDetailed(selection, fallback);
  if (resolution.unknownNames.length > 0) {
    throw new UnknownRestrictionEnzymeError(resolution.unknownNames);
  }
  return resolution.enzymes;
}

export function enzymeSetFingerprint(enzymes: readonly Enzyme[]): string {
  const len = enzymes.length;
  if (len === 0) return "none";
  const cached = ENZYME_SET_FP_CACHE.get(enzymes);
  if (cached && cached.len === len) return cached.value;

  const parts = new Array<string>(len);
  let allBuiltIn = true;
  for (let i = 0; i < len; i++) {
    const enzyme = enzymes[i];
    const part = BUILT_IN_ENZYME_FP.get(enzyme);
    if (part !== undefined) {
      parts[i] = part;
    } else {
      allBuiltIn = false;
      parts[i] = enzymeFingerprintPart(enzyme);
    }
  }
  parts.sort();
  const value = parts.join(",");
  if (allBuiltIn) {
    ENZYME_SET_FP_CACHE.set(enzymes, { len, value });
  }
  return value;
}

// ────────────────────────────────────────────────────────────────────────────
// Site scanner
// ────────────────────────────────────────────────────────────────────────────

export interface RestrictionSite {
  enzyme: Enzyme;
  /** 1-based start position of the recognition sequence on the top strand. */
  position: number;
  /**
   * +1 if the match is on the top strand (as written), −1 if the match is
   * only on the bottom strand (i.e. found by scanning the reverse complement).
   * Palindromic enzymes always report +1.
   */
  strand: 1 | -1;
  methylationWarnings?: SiteMethylationWarning[];
}

/** Inclusive top-strand recognition span; start > end preserves an origin wrap. */
export function restrictionRecognitionSpan(site: RestrictionSite, length: number) {
  return {
    recognitionStart: site.position,
    recognitionEnd: ((site.position + site.enzyme.recognition.length - 2) % length) + 1,
  };
}

/** Recognition evidence without inventing nick positions or overhang chemistry. */
export function recognitionOnlySiteDescription(site: RestrictionSite, length: number): string {
  const { recognitionStart, recognitionEnd } = restrictionRecognitionSpan(site, length);
  return `${site.enzyme.name} (${site.enzyme.recognition})\nSite: ${recognitionStart.toLocaleString("en-US")}..${recognitionEnd.toLocaleString("en-US")} bp\n${site.enzyme.digestUnavailableReason}`;
}

/** Find cutters in the terminal 30 bases of a saved linear PCR product. */
export function pcrProductEndSiteEnzymes(sequence: string): string[] {
  if (!sequence) return [];
  const sites = findRestrictionSites(sequence, COMMON_ENZYMES, "linear");
  const nearFive = sites.filter((site) => site.position <= 30)
    .sort((a, b) => a.position - b.position)[0];
  const nearThree = sites.filter((site) => site.position + site.enzyme.recognition.length - 1 >= sequence.length - 29)
    .sort((a, b) => b.position - a.position)[0];
  return [...new Set([nearFive?.enzyme.name, nearThree?.enzyme.name].filter((name): name is string => !!name))];
}

/**
 * Scan a sequence for all sites of every enzyme in `enzymes`.
 *
 * Returns sites in sequence order, sorted by position. For a non-palindromic
 * recognition sequence, sites on the bottom strand are included separately
 * with `strand: -1`. Ambiguous bases (IUPAC) in the recognition sequence
 * match the appropriate subset of A/C/G/T in the target. An ambiguous base
 * in the target matches only when every base it stands for does (an N inside
 * BglI's own N spacer); a window it might or might not complete is no site
 * here, and a digest names it as uncertain rather than dropping it silently.
 *
 * For circular topology, a window is formed by appending
 * `sequence.slice(0, maxReco - 1)` to the end of the sequence so any site
 * that straddles position `length` → `1` is found. Duplicate matches from
 * the wrap are filtered out by position.
 */
interface CompiledPattern {
  enzyme: Enzyme;
  strand: 1 | -1;
  masks: Uint8Array;
  len: number;
  anchorOff: number;
}

interface CompiledEnzymeIndex {
  maxReco: number;
  hasDuplicateNames: boolean;
  bucketStart: Int32Array;
  bucketPatterns: CompiledPattern[];
  ambigAnchorPatterns: CompiledPattern[];
  fallbackPatterns: CompiledPattern[];
  customCharFallback: Enzyme[];
}

const COMPILED_INDEX_CACHE = new WeakMap<readonly Enzyme[], { len: number; index: CompiledEnzymeIndex }>();
const SINGLE_BUILT_IN_INDEX_CACHE = new Map<Enzyme, CompiledEnzymeIndex>();

function rcMaskByte(mask: number): number {
  return ((mask & 1) << 3) | ((mask & 2) << 1) | ((mask & 4) >> 1) | ((mask & 8) >> 3);
}

function compileEnzymeSet(enzymes: readonly Enzyme[]): CompiledEnzymeIndex {
  const len = enzymes.length;
  if (len === 1 && BUILT_IN_ENZYME_SET.has(enzymes[0])) {
    const single = SINGLE_BUILT_IN_INDEX_CACHE.get(enzymes[0]);
    if (single) return single;
  }
  const cached = COMPILED_INDEX_CACHE.get(enzymes);
  if (cached && cached.len === len) return cached.index;

  let maxReco = 0;
  let allBuiltIn = true;
  let hasDuplicateNames = false;
  const seenNames = new Set<string>();
  const tempBuckets: CompiledPattern[][] = Array.from({ length: 256 }, () => []);
  const ambigAnchorPatterns: CompiledPattern[] = [];
  const fallbackPatterns: CompiledPattern[] = [];
  const customCharFallback: Enzyme[] = [];

  const registerPattern = (pat: CompiledPattern): void => {
    const pLen = pat.len;
    if (pLen < 4) {
      fallbackPatterns.push(pat);
      return;
    }
    const masks = pat.masks;
    let bestOff = 0;
    let bestDeg = 257;
    for (let off = 0; off + 4 <= pLen; off++) {
      const deg = MASK_POPCOUNT[masks[off]]
        * MASK_POPCOUNT[masks[off + 1]]
        * MASK_POPCOUNT[masks[off + 2]]
        * MASK_POPCOUNT[masks[off + 3]];
      if (deg < bestDeg) {
        bestDeg = deg;
        bestOff = off;
        if (deg === 1) break;
      }
    }
    if (bestDeg > 16) {
      fallbackPatterns.push(pat);
      return;
    }
    pat.anchorOff = bestOff;
    if (bestDeg > 1) ambigAnchorPatterns.push(pat);

    const m0 = masks[bestOff];
    const m1 = masks[bestOff + 1];
    const m2 = masks[bestOff + 2];
    const m3 = masks[bestOff + 3];
    for (let b0 = 0; b0 < 4; b0++) {
      if ((m0 & (1 << b0)) === 0) continue;
      const c0 = b0 << 6;
      for (let b1 = 0; b1 < 4; b1++) {
        if ((m1 & (1 << b1)) === 0) continue;
        const c1 = c0 | (b1 << 4);
        for (let b2 = 0; b2 < 4; b2++) {
          if ((m2 & (1 << b2)) === 0) continue;
          const c2 = c1 | (b2 << 2);
          for (let b3 = 0; b3 < 4; b3++) {
            if ((m3 & (1 << b3)) === 0) continue;
            tempBuckets[c2 | b3].push(pat);
          }
        }
      }
    }
  };

  for (let i = 0; i < len; i++) {
    const enz = enzymes[i];
    if (!BUILT_IN_ENZYME_SET.has(enz)) allBuiltIn = false;
    if (seenNames.has(enz.name)) hasDuplicateNames = true;
    else seenNames.add(enz.name);

    const reco = enz.recognition;
    const recoLen = reco.length;
    if (recoLen === 0) continue;
    if (recoLen > maxReco) maxReco = recoLen;

    const fwdMasks = new Uint8Array(recoLen);
    let validIupac = true;
    for (let j = 0; j < recoLen; j++) {
      const ch = reco.charCodeAt(j);
      const mask = ch === 85 || ch === 117 ? 8 : dnaIupacCodeMask(ch);
      if (mask === 0) {
        validIupac = false;
        break;
      }
      fwdMasks[j] = mask;
    }
    if (!validIupac) {
      customCharFallback.push(enz);
      continue;
    }

    registerPattern({ enzyme: enz, strand: 1, masks: fwdMasks, len: recoLen, anchorOff: 0 });
    if (!enz.palindromic) {
      const rcMasks = new Uint8Array(recoLen);
      for (let j = 0; j < recoLen; j++) {
        rcMasks[j] = rcMaskByte(fwdMasks[recoLen - 1 - j]);
      }
      registerPattern({ enzyme: enz, strand: -1, masks: rcMasks, len: recoLen, anchorOff: 0 });
    }
  }

  let totalBucketEntries = 0;
  for (let b = 0; b < 256; b++) totalBucketEntries += tempBuckets[b].length;
  const bucketStart = new Int32Array(257);
  const bucketPatterns = new Array<CompiledPattern>(totalBucketEntries);
  let cursor = 0;
  for (let b = 0; b < 256; b++) {
    bucketStart[b] = cursor;
    const list = tempBuckets[b];
    for (let k = 0; k < list.length; k++) {
      bucketPatterns[cursor++] = list[k];
    }
  }
  bucketStart[256] = cursor;

  const index: CompiledEnzymeIndex = {
    maxReco,
    hasDuplicateNames,
    bucketStart,
    bucketPatterns,
    ambigAnchorPatterns,
    fallbackPatterns,
    customCharFallback,
  };
  if (len === 1 && allBuiltIn) {
    SINGLE_BUILT_IN_INDEX_CACHE.set(enzymes[0], index);
  }
  if (allBuiltIn) {
    COMPILED_INDEX_CACHE.set(enzymes, { len, index });
  }
  return index;
}

function encodeSearchMasks(
  sequence: string,
  len: number,
  isCircular: boolean,
  maxReco: number,
): { seqMasks: Uint8Array; hasNonIupac: boolean } {
  const wrapExtra = isCircular && maxReco > 1 ? maxReco - 1 : 0;
  const seqMasks = new Uint8Array(len + wrapExtra);
  let hasNonIupac = false;
  for (let i = 0; i < len; i++) {
    const m = dnaIupacCodeMask(sequence.charCodeAt(i));
    seqMasks[i] = m;
    if (m === 0) hasNonIupac = true;
  }
  for (let k = 0; k < wrapExtra; k++) {
    seqMasks[len + k] = seqMasks[k];
  }
  return { seqMasks, hasNonIupac };
}

function patternMatchesExcludingAnchor(
  seqMasks: Uint8Array,
  patStart: number,
  pat: CompiledPattern,
  hasNonIupac: boolean,
): boolean {
  const pLen = pat.len;
  if (pLen === 4) return true;
  const pMasks = pat.masks;
  const anchorOff = pat.anchorOff;
  if (!hasNonIupac || pat.strand === 1) {
    for (let j = 0; j < anchorOff; j++) {
      const sm = seqMasks[patStart + j];
      if (sm === 0 || (sm & ~pMasks[j]) !== 0) return false;
    }
    for (let j = anchorOff + 4; j < pLen; j++) {
      const sm = seqMasks[patStart + j];
      if (sm === 0 || (sm & ~pMasks[j]) !== 0) return false;
    }
    return true;
  }
  for (let j = 0; j < anchorOff; j++) {
    const raw = seqMasks[patStart + j];
    const sm = raw === 0 ? 15 : raw;
    if ((sm & ~pMasks[j]) !== 0) return false;
  }
  for (let j = anchorOff + 4; j < pLen; j++) {
    const raw = seqMasks[patStart + j];
    const sm = raw === 0 ? 15 : raw;
    if ((sm & ~pMasks[j]) !== 0) return false;
  }
  return true;
}

function patternMatchesFull(
  seqMasks: Uint8Array,
  patStart: number,
  pat: CompiledPattern,
  hasNonIupac: boolean,
): boolean {
  const pLen = pat.len;
  const pMasks = pat.masks;
  if (!hasNonIupac || pat.strand === 1) {
    for (let j = 0; j < pLen; j++) {
      const sm = seqMasks[patStart + j];
      if (sm === 0 || (sm & ~pMasks[j]) !== 0) return false;
    }
    return true;
  }
  for (let j = 0; j < pLen; j++) {
    const raw = seqMasks[patStart + j];
    const sm = raw === 0 ? 15 : raw;
    if ((sm & ~pMasks[j]) !== 0) return false;
  }
  return true;
}

function scanCustomCharFallback(
  sequence: string,
  len: number,
  isCircular: boolean,
  maxReco: number,
  enzymes: readonly Enzyme[],
  emit: (site: RestrictionSite) => void,
): void {
  if (enzymes.length === 0) return;
  const upper = sequence.toUpperCase();
  const searchSeq = isCircular && maxReco > 1 ? upper + upper.slice(0, maxReco - 1) : upper;
  let revSearch: string | null = null;
  // Use a local dedupe set for circular-wrap handling so emit()'s own dedupe
  // set (when duplicate enzyme names exist) does not reject newly emitted hits.
  const localSeen = new Set<string>();
  for (const enz of enzymes) {
    if (enz.recognition.length > len) continue;
    const recoLength = enz.recognition.length;
    scanStrandSites(searchSeq, "", len, enz, 1, 0, searchSeq.length - recoLength, localSeen, emit);
    if (!enz.palindromic) {
      if (revSearch === null) revSearch = reverseComplement(searchSeq);
      scanStrandSites(searchSeq, revSearch, len, enz, -1, 0, revSearch.length - recoLength, localSeen, emit);
    }
  }
}

export function findRestrictionSites(
  sequence: string,
  enzymes: readonly Enzyme[],
  topology: "circular" | "linear",
  options?: RestrictionScanOptions,
): RestrictionSite[] {
  const activeEnzymes = options?.methylationContext === undefined
    ? enzymes
    : enzymes.filter((enzyme) =>
      enzymeIsActiveForMethylationContext(enzyme, options.methylationContext!),
    );
  const len = sequence.length;
  if (len === 0 || activeEnzymes.length === 0) return [];

  const index = compileEnzymeSet(activeEnzymes);
  // A recognition window may cross the origin once, but it may not consume
  // the same physical base more than once.
  let maxReco = index.maxReco;
  if (maxReco > len) {
    maxReco = 0;
    for (let i = 0; i < activeEnzymes.length; i++) {
      const rLen = activeEnzymes[i].recognition.length;
      if (rLen <= len && rLen > maxReco) maxReco = rLen;
    }
    if (maxReco === 0) return [];
  } else if (maxReco === 0) {
    return [];
  }

  const isCircular = topology === "circular";
  const { seqMasks, hasNonIupac } = encodeSearchMasks(sequence, len, isCircular, maxReco);
  const searchLen = seqMasks.length;

  const sites: RestrictionSite[] = [];
  const seen = index.hasDuplicateNames ? new Set<string>() : null;
  const emit = seen
    ? (site: RestrictionSite): void => {
        const key = `${site.enzyme.name}@${site.position}@${site.strand === 1 ? "+" : "-"}`;
        if (seen.has(key)) return;
        seen.add(key);
        sites.push(site);
      }
    : (site: RestrictionSite): void => {
        sites.push(site);
      };

  const { bucketStart, bucketPatterns, ambigAnchorPatterns, fallbackPatterns } = index;
  const ambigLen = ambigAnchorPatterns.length;
  let code4 = 0;
  let concreteRun = 0;

  for (let i = 0; i < searchLen; i++) {
    const b2 = MASK_TO_2BIT[seqMasks[i]];
    if (b2 >= 0) {
      code4 = ((code4 << 2) | b2) & 0xff;
      concreteRun++;
      if (concreteRun >= 4) {
        const anchorPos = i - 3;
        const bStart = bucketStart[code4];
        const bEnd = bucketStart[code4 + 1];
        for (let bi = bStart; bi < bEnd; bi++) {
          const pat = bucketPatterns[bi];
          const patStart = anchorPos - pat.anchorOff;
          if (patStart < 0) continue;
          if (isCircular) {
            if (patStart >= len || pat.len > len) continue;
          } else if (patStart + pat.len > len) {
            continue;
          }
          if (patternMatchesExcludingAnchor(seqMasks, patStart, pat, hasNonIupac)) {
            emit({ enzyme: pat.enzyme, position: patStart + 1, strand: pat.strand });
          }
        }
        continue;
      }
    } else {
      concreteRun = 0;
    }

    if (i >= 3 && ambigLen > 0) {
      const anchorPos = i - 3;
      for (let ai = 0; ai < ambigLen; ai++) {
        const pat = ambigAnchorPatterns[ai];
        const patStart = anchorPos - pat.anchorOff;
        if (patStart < 0) continue;
        if (isCircular) {
          if (patStart >= len || pat.len > len) continue;
        } else if (patStart + pat.len > len) {
          continue;
        }
        if (patternMatchesFull(seqMasks, patStart, pat, hasNonIupac)) {
          emit({ enzyme: pat.enzyme, position: patStart + 1, strand: pat.strand });
        }
      }
    }
  }

  for (let fi = 0; fi < fallbackPatterns.length; fi++) {
    const pat = fallbackPatterns[fi];
    if (pat.len > len) continue;
    const limit = isCircular ? len : len - pat.len + 1;
    for (let patStart = 0; patStart < limit; patStart++) {
      if (patternMatchesFull(seqMasks, patStart, pat, hasNonIupac)) {
        emit({ enzyme: pat.enzyme, position: patStart + 1, strand: pat.strand });
      }
    }
  }

  if (index.customCharFallback.length > 0) {
    scanCustomCharFallback(sequence, len, isCircular, maxReco, index.customCharFallback, emit);
  }

  sites.sort((a, b) => a.position - b.position || a.enzyme.name.localeCompare(b.enzyme.name) || b.strand - a.strand);
  return annotateRestrictionMethylation(sites, sequence, topology, options);
}

function scanStrandSites(
  searchSeq: string,
  revSearch: string,
  len: number,
  enz: Enzyme,
  strand: 1 | -1,
  start: number,
  end: number,
  seen: Set<string>,
  emit: (site: RestrictionSite) => void,
): void {
  const reco = enz.recognition.toUpperCase();
  const matcher = getCachedMatcher(reco);
  const target = strand === 1 ? searchSeq : revSearch;
  for (let i = start; i <= end; i++) {
    if (!matcher(target, i)) continue;
    const pos = strand === 1
      ? (i % len) + 1
      : ((searchSeq.length - i - reco.length) % len) + 1;
    const key = `${enz.name}@${pos}@${strand === 1 ? "+" : "-"}`;
    if (seen.has(key)) continue;
    seen.add(key);
    emit({ enzyme: enz, position: pos, strand });
  }
}

/** Yield the TypeScript fallback between bounded position chunks. */
async function findRestrictionSitesYielding(
  sequence: string,
  enzymes: readonly Enzyme[],
  topology: "circular" | "linear",
): Promise<RestrictionSite[]> {
  const len = sequence.length;
  if (len === 0 || enzymes.length === 0) return [];
  const index = compileEnzymeSet(enzymes);
  let maxReco = index.maxReco;
  if (maxReco > len) {
    maxReco = 0;
    for (let i = 0; i < enzymes.length; i++) {
      const rLen = enzymes[i].recognition.length;
      if (rLen <= len && rLen > maxReco) maxReco = rLen;
    }
    if (maxReco === 0) return [];
  } else if (maxReco === 0) {
    return [];
  }

  const isCircular = topology === "circular";
  const { seqMasks, hasNonIupac } = encodeSearchMasks(sequence, len, isCircular, maxReco);
  const searchLen = seqMasks.length;

  const sites: RestrictionSite[] = [];
  const seen = index.hasDuplicateNames ? new Set<string>() : null;
  const emit = seen
    ? (site: RestrictionSite): void => {
        const key = `${site.enzyme.name}@${site.position}@${site.strand === 1 ? "+" : "-"}`;
        if (seen.has(key)) return;
        seen.add(key);
        sites.push(site);
      }
    : (site: RestrictionSite): void => {
        sites.push(site);
      };

  let sliceStart = performance.now();
  const yieldIfNeeded = async (): Promise<void> => {
    if (performance.now() - sliceStart < 12) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    sliceStart = performance.now();
  };

  const { bucketStart, bucketPatterns, ambigAnchorPatterns, fallbackPatterns } = index;
  const ambigLen = ambigAnchorPatterns.length;
  let code4 = 0;
  let concreteRun = 0;
  const CHUNK_SIZE = 32_768;

  for (let chunkStart = 0; chunkStart < searchLen; chunkStart += CHUNK_SIZE) {
    const chunkEnd = Math.min(searchLen, chunkStart + CHUNK_SIZE);
    for (let i = chunkStart; i < chunkEnd; i++) {
      const b2 = MASK_TO_2BIT[seqMasks[i]];
      if (b2 >= 0) {
        code4 = ((code4 << 2) | b2) & 0xff;
        concreteRun++;
        if (concreteRun >= 4) {
          const anchorPos = i - 3;
          const bStart = bucketStart[code4];
          const bEnd = bucketStart[code4 + 1];
          for (let bi = bStart; bi < bEnd; bi++) {
            const pat = bucketPatterns[bi];
            const patStart = anchorPos - pat.anchorOff;
            if (patStart < 0) continue;
            if (isCircular) {
              if (patStart >= len || pat.len > len) continue;
            } else if (patStart + pat.len > len) {
              continue;
            }
            if (patternMatchesExcludingAnchor(seqMasks, patStart, pat, hasNonIupac)) {
              emit({ enzyme: pat.enzyme, position: patStart + 1, strand: pat.strand });
            }
          }
          continue;
        }
      } else {
        concreteRun = 0;
      }

      if (i >= 3 && ambigLen > 0) {
        const anchorPos = i - 3;
        for (let ai = 0; ai < ambigLen; ai++) {
          const pat = ambigAnchorPatterns[ai];
          const patStart = anchorPos - pat.anchorOff;
          if (patStart < 0) continue;
          if (isCircular) {
            if (patStart >= len || pat.len > len) continue;
          } else if (patStart + pat.len > len) {
            continue;
          }
          if (patternMatchesFull(seqMasks, patStart, pat, hasNonIupac)) {
            emit({ enzyme: pat.enzyme, position: patStart + 1, strand: pat.strand });
          }
        }
      }
    }
    if (chunkEnd < searchLen) await yieldIfNeeded();
  }

  for (let fi = 0; fi < fallbackPatterns.length; fi++) {
    const pat = fallbackPatterns[fi];
    if (pat.len > len) continue;
    const limit = isCircular ? len : len - pat.len + 1;
    for (let patStart = 0; patStart < limit; patStart++) {
      if (patternMatchesFull(seqMasks, patStart, pat, hasNonIupac)) {
        emit({ enzyme: pat.enzyme, position: patStart + 1, strand: pat.strand });
      }
    }
    await yieldIfNeeded();
  }

  if (index.customCharFallback.length > 0) {
    scanCustomCharFallback(sequence, len, isCircular, maxReco, index.customCharFallback, emit);
  }

  sites.sort((a, b) => a.position - b.position || a.enzyme.name.localeCompare(b.enzyme.name) || b.strand - a.strand);
  return sites;
}

const OVERLAP_MASK_CACHE = new Map<string, Uint8Array | null>();

function getOverlapMasks(overlapSeq: string): Uint8Array | null {
  const cached = OVERLAP_MASK_CACHE.get(overlapSeq);
  if (cached !== undefined) return cached;
  const len = overlapSeq.length;
  const masks = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    const ch = overlapSeq.charCodeAt(i);
    const mask = ch === 85 || ch === 117 ? 8 : dnaIupacCodeMask(ch);
    if (mask === 0) {
      OVERLAP_MASK_CACHE.set(overlapSeq, null);
      return null;
    }
    masks[i] = mask;
  }
  OVERLAP_MASK_CACHE.set(overlapSeq, masks);
  return masks;
}

/**
 * Annotate a slice `[startIdx, endIdx)` of restriction sites using a
 * pre-uppercased sequence so batched callers avoid repeated uppercasing
 * and slice allocations.
 */
export function annotateRestrictionMethylationRange(
  sites: RestrictionSite[],
  startIdx: number,
  endIdx: number,
  upperSequence: string,
  topology: "circular" | "linear",
  options?: RestrictionScanOptions,
): RestrictionSite[] {
  const upperLen = upperSequence.length;
  const hostMethylation = restrictionHostMethylation(options);
  const isLinear = topology === "linear";

  for (let s = startIdx; s < endIdx; s++) {
    const site = sites[s];
    const rules = site.enzyme.methylationSensitivity;
    if (!rules || rules.length === 0) {
      if (site.methylationWarnings !== undefined) delete site.methylationWarnings;
      continue;
    }
    const warnings: SiteMethylationWarning[] = [];
    const recognitionLength = site.enzyme.recognition.length;
    const isPalindromic = site.enzyme.palindromic;
    const basePos0 = site.position - 1;

    for (let r = 0; r < rules.length; r++) {
      const rule = rules[r];
      const state = hostMethylation[rule.system];
      if (state === false) continue;
      const overlaps = rule.overlaps ?? (rule.overlapSequence ? [{ sequence: rule.overlapSequence, offset: 0 }] : []);
      if (overlaps.length === 0) continue;

      const numOrient = isPalindromic ? 2 : 1;
      const requireAll = Boolean(rule.requireAllOverlaps);
      const complementMask = (m: number): number =>
        ((m & 1) << 3) | ((m & 2) << 1) | ((m & 4) >> 1) | ((m & 8) >> 3);

      const evalRuleWithAssignments = (assignedMasks?: ReadonlyMap<number, number>): { definite: boolean; possible: boolean } => {
        let ruleDefinite = false;
        let rulePossible = false;
        for (let oi = 0; oi < numOrient; oi++) {
          const orientation = isPalindromic ? (oi === 0 ? 1 : -1) : site.strand;
          let orientDefinite = requireAll;
          let orientPossible = requireAll;

          for (let ov = 0; ov < overlaps.length; ov++) {
            const overlap = overlaps[ov];
            const ovSeq = overlap.sequence;
            const ovLen = ovSeq.length;
            let definiteMatch = false;
            let possibleMatch = false;
            if (ovLen <= upperLen) {
              const offset = overlap.offset ?? 0;
              const ovMasks = getOverlapMasks(ovSeq);
              if (ovMasks !== null) {
                definiteMatch = true;
                possibleMatch = true;
                // Track per-index constraints on circular DNA so a wrapped motif
                // cannot satisfy conflicting base requirements at one position.
                const requiredAtIndex = isLinear ? null : new Map<number, number>();
                for (let i = 0; i < ovLen; i++) {
                  const rawIndex = orientation === 1
                    ? basePos0 + offset + i
                    : basePos0 + recognitionLength - 1 - offset - i;
                  let idx = rawIndex;
                  if (isLinear) {
                    if (idx < 0 || idx >= upperLen) {
                      definiteMatch = false;
                      possibleMatch = false;
                      break;
                    }
                  } else {
                    idx %= upperLen;
                    if (idx < 0) idx += upperLen;
                  }
                  const ch = upperSequence.charCodeAt(idx);
                  const rawMask = assignedMasks?.get(idx) ?? dnaIupacCodeMask(ch);
                  const reqTopMask = orientation === 1
                    ? ovMasks[i]
                    : complementMask(ovMasks[i]);
                  if (rawMask === 0 || (rawMask & reqTopMask) === 0) {
                    definiteMatch = false;
                    possibleMatch = false;
                    break;
                  }
                  if (requiredAtIndex) {
                    const prevReq = requiredAtIndex.get(idx);
                    const nextReq = prevReq === undefined ? reqTopMask : (prevReq & reqTopMask);
                    if ((rawMask & nextReq) === 0) {
                      definiteMatch = false;
                      possibleMatch = false;
                      break;
                    }
                    requiredAtIndex.set(idx, nextReq);
                  }
                  if ((rawMask & ~reqTopMask) !== 0) {
                    definiteMatch = false;
                  }
                }
              } else {
                let window = "";
                let inBounds = true;
                for (let i = 0; i < ovLen; i++) {
                  const rawIndex = orientation === 1
                    ? basePos0 + offset + i
                    : basePos0 + recognitionLength - 1 - offset - i;
                  if (isLinear && (rawIndex < 0 || rawIndex >= upperLen)) {
                    inBounds = false;
                    break;
                  }
                  const idx = ((rawIndex % upperLen) + upperLen) % upperLen;
                  const ch = upperSequence.charCodeAt(idx);
                  window += orientation === 1
                    ? upperSequence[idx]
                    : String.fromCharCode(ch < 128 ? RESTRICT_COMP_LUT[ch] : RESTRICT_N_CODE);
                }
                definiteMatch = inBounds && getCachedMatcher(ovSeq)(window, 0);
                possibleMatch = definiteMatch;
              }
            }

            if (requireAll) {
              if (!definiteMatch) orientDefinite = false;
              if (!possibleMatch) {
                orientPossible = false;
                break;
              }
            } else {
              if (definiteMatch) orientDefinite = true;
              if (possibleMatch) orientPossible = true;
              if (orientDefinite) break;
            }
          }

          if (orientDefinite) {
            ruleDefinite = true;
            rulePossible = true;
            break;
          }
          if (orientPossible) {
            rulePossible = true;
          }
        }
        return { definite: ruleDefinite, possible: rulePossible };
      };

      const initial = evalRuleWithAssignments();
      let definiteMatches = initial.definite;
      let possibleMatches = initial.possible;

      // When a rule is only possible because of ambiguous bases, exhaustively
      // resolve small correlated position sets (e.g. circular or cross-strand
      // shared IUPAC positions) so universal blocks and impossible conflicts
      // are reported accurately.
      if (!definiteMatches && possibleMatches) {
        const ambiguousPositions = new Map<number, number[]>();
        for (let oi = 0; oi < numOrient; oi++) {
          const orientation = isPalindromic ? (oi === 0 ? 1 : -1) : site.strand;
          for (let ov = 0; ov < overlaps.length; ov++) {
            const overlap = overlaps[ov];
            const ovLen = overlap.sequence.length;
            if (ovLen > upperLen) continue;
            const offset = overlap.offset ?? 0;
            for (let i = 0; i < ovLen; i++) {
              const rawIndex = orientation === 1
                ? basePos0 + offset + i
                : basePos0 + recognitionLength - 1 - offset - i;
              let idx = rawIndex;
              if (isLinear) {
                if (idx < 0 || idx >= upperLen) continue;
              } else {
                idx = ((idx % upperLen) + upperLen) % upperLen;
              }
              if (ambiguousPositions.has(idx)) continue;
              const mask = dnaIupacCodeMask(upperSequence.charCodeAt(idx));
              if (mask !== 0 && (mask & (mask - 1)) !== 0) {
                const bits: number[] = [];
                for (const bit of [1, 2, 4, 8]) {
                  if ((mask & bit) !== 0) bits.push(bit);
                }
                ambiguousPositions.set(idx, bits);
              }
            }
          }
        }
        const entries = [...ambiguousPositions.entries()];
        let totalAssignments = 1;
        for (const [, bits] of entries) {
          totalAssignments *= bits.length;
          if (totalAssignments > 256) break;
        }
        if (entries.length > 0 && totalAssignments <= 256) {
          let allMatch = true;
          let anyMatch = false;
          const assigned = new Map<number, number>();
          const dfs = (depth: number): void => {
            if (!allMatch && anyMatch) return;
            if (depth === entries.length) {
              const res = evalRuleWithAssignments(assigned);
              if (res.definite) anyMatch = true;
              else allMatch = false;
              return;
            }
            const [idx, bits] = entries[depth];
            for (const bit of bits) {
              assigned.set(idx, bit);
              dfs(depth + 1);
            }
          };
          dfs(0);
          definiteMatches = allMatch && anyMatch;
          possibleMatches = anyMatch;
        }
      }

      if (!definiteMatches && !possibleMatches) continue;
      const motif = rule.system === "dam" ? "GATC" : "CCWGG";
      const modification = rule.system === "dam" ? "N6-methyladenine" : "C5-methylcytosine (internal C)";
      if (definiteMatches) {
        const blocked = state === true;
        warnings.push({
          system: rule.system,
          status: blocked ? "blocked" : "possibly-blocked",
          motif,
          modification,
          message: blocked
            ? `${site.enzyme.name} at ${site.position}: blocked by ${rule.system} methylation.`
            : `${site.enzyme.name} at ${site.position}: possibly blocked by ${rule.system} methylation; host methylation is undeclared. Retained as a sequence-only cut.`,
        });
      } else {
        warnings.push({
          system: rule.system,
          status: "possibly-blocked",
          motif,
          modification,
          message: state === true
            ? `${site.enzyme.name} at ${site.position}: possibly blocked by ${rule.system} methylation depending on ambiguous flanking bases (could form ${motif}). Retained as a conditional cut.`
            : `${site.enzyme.name} at ${site.position}: possibly blocked by ${rule.system} methylation (ambiguous flanking bases could form ${motif} and host methylation is undeclared). Retained as a sequence-only cut.`,
        });
      }
    }
    if (warnings.length) site.methylationWarnings = warnings;
    else if (site.methylationWarnings !== undefined) delete site.methylationWarnings;
  }
  return sites;
}

/** Attach conditional warnings only when the actual sequence completes the overlap.
 * Match both orientations (including circular flanks); this is essential for
 * palindromic cutters whose upstream overlap is the reverse of the listed rule.
 */
export function annotateRestrictionMethylation(
  sites: RestrictionSite[],
  sequence: string,
  topology: "circular" | "linear",
  options?: RestrictionScanOptions,
): RestrictionSite[] {
  if (sites.length === 0) return sites;
  let anySensitive = false;
  for (let i = 0; i < sites.length; i++) {
    const rules = sites[i].enzyme.methylationSensitivity;
    if (rules && rules.length > 0) {
      anySensitive = true;
      break;
    }
  }
  if (!anySensitive) {
    for (let i = 0; i < sites.length; i++) {
      if (sites[i].methylationWarnings !== undefined) delete sites[i].methylationWarnings;
    }
    return sites;
  }
  const upper = sequence.toUpperCase();
  return annotateRestrictionMethylationRange(sites, 0, sites.length, upper, topology, options);
}

/** Compact display projection of digest warnings; the per-site/export data stays intact.
 * Only the scanner's known methylation messages are grouped. Other warnings
 * pass through verbatim, so unfamiliar chemistry warnings cannot disappear.
 */
export function groupRestrictionMethylationNotes(
  warnings: readonly string[],
  blockedSites: readonly { enzyme: string; position: number; systems: readonly ("dam" | "dcm")[] }[] = [],
): Array<{
  message: string;
  sites?: Array<{ position: number; message: string }>;
}> {
  const notes: Array<{ message: string; sites?: Array<{ position: number; message: string }> }> = [];
  const groups = new Map<string, { enzyme: string; system: string; possible: boolean; retained: boolean; note: typeof notes[number] }>();
  // Declared-host digests already consolidate blocked sites into one warning.
  // Use their structured records rather than guessing each site's system from
  // that combined sentence (a digest can include both dam and dcm).
  const displayWarnings = warnings.flatMap((message) => {
    if (!blockedSites.length || !/^\d+ sites? blocked by (?:dam|dcm)(?: \+ (?:dam|dcm))* methylation \(/.test(message)) return [message];
    return blockedSites.flatMap((site) => site.systems.map((system) =>
      `${site.enzyme} at ${site.position}: blocked by ${system} methylation.`,
    ));
  });
  for (const message of displayWarnings) {
    const match = /^(.*?) at (\d+): (possibly blocked|blocked) by (dam|dcm) methylation[.;]/.exec(message);
    if (!match) {
      notes.push({ message: message.replace(/^\d+(?= sites? blocked)/, (count) => Number(count).toLocaleString()) });
      continue;
    }
    const [, enzyme, position, status, system] = match;
    const key = JSON.stringify([enzyme, system, status]);
    let group = groups.get(key);
    if (!group) {
      const note = { message: "", sites: [] as Array<{ position: number; message: string }> };
      group = { enzyme, system, possible: status === "possibly blocked", retained: message.endsWith(" Retained in sequence-only mode."), note };
      groups.set(key, group);
      notes.push(note);
    }
    group.note.sites!.push({ position: Number(position), message });
  }
  for (const { enzyme, system, possible, retained, note } of groups.values()) {
    const count = note.sites!.length;
    note.message = `${system} ${possible ? "may block" : "blocks"} ${count.toLocaleString()} ${enzyme} site${count === 1 ? "" : "s"}.`
      + (possible ? " Host methylation not set." : retained ? " Retained in sequence-only mode." : "");
  }
  return notes;
}

/** Resolve host declarations without assuming a growth strain. Explicit flags win. */
export function restrictionHostMethylation(options?: RestrictionScanOptions): { dam?: boolean; dcm?: boolean } {
  const host: { dam?: boolean; dcm?: boolean } = {};
  if (options?.methylationContext === "dam-methylated") host.dam = true;
  if (options?.methylationContext === "dam-unmethylated") host.dam = false;
  for (const system of ["dam", "dcm"] as const) {
    const state = options?.hostMethylation?.[system];
    if (typeof state === "boolean") host[system] = state;
  }
  return host;
}

export function enzymeIsActiveForMethylationContext(
  enzyme: Enzyme,
  context: DnaMethylationContext,
): boolean {
  if (!enzyme.methylationRequirement) return true;
  return context !== "unknown" && enzyme.methylationRequirement === context;
}

/**
 * Return the sites that are "unique cutters" — enzymes that appear exactly
 * once in the sequence. These are the single most useful annotations on a
 * cloning vector map because they tell you where you can linearize the
 * plasmid for insert.
 */
export function uniqueCutters(sites: RestrictionSite[]): RestrictionSite[] {
  const counts = new Map<string, number>();
  for (const s of sites) {
    counts.set(s.enzyme.name, (counts.get(s.enzyme.name) ?? 0) + 1);
  }
  return sites.filter((s) => counts.get(s.enzyme.name) === 1);
}

// ────────────────────────────────────────────────────────────────────────────
// Sequence helpers
// ────────────────────────────────────────────────────────────────────────────

/**
 * Reverse complement of an A/C/G/T(/N/IUPAC) sequence. Preserves case
 * nothing — returns upper-case. Unknown characters map to 'N'.
 */
export function reverseComplement(seq: string): string {
  const len = seq.length;
  const buf = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    const code = seq.charCodeAt(len - 1 - i);
    buf[i] = code < 128 ? RESTRICT_COMP_LUT[code] : RESTRICT_N_CODE;
  }
  return RESTRICT_DECODER.decode(buf);
}

/**
 * Build a position-specific matcher for a recognition sequence that
 * supports IUPAC ambiguity codes. The returned function takes a target
 * string and an offset, returns true iff the recognition matches starting
 * at that offset.
 *
 * We pre-build the matcher because enzyme recognition sequences are short
 * (4–8 chars) and scanning is called once per enzyme per position.
 */
function buildIupacMatcher(reco: string): (target: string, offset: number) => boolean {
  // Each recognition code accepts every template code inside its base set.
  const sets: Set<string>[] = reco.split("").map((c) => {
    const mask = dnaIupacBaseMask(c === "U" ? "T" : c);
    return new Set(mask === null ? [c] : [..."ACGTRYSWKMBDHVN"].filter((code) => (dnaIupacBaseMask(code)! & ~mask) === 0));
  });
  const n = sets.length;
  return (target, offset) => {
    for (let i = 0; i < n; i++) {
      const ch = target[offset + i];
      if (!sets[i].has(ch)) return false;
    }
    return true;
  };
}

// Cache built matchers across calls. ALL_ENZYMES has ~200 unique recognition
// strings; without this, findRestrictionSites rebuilds them all on every call.
// Matcher is a pure closure of `reco`, no captured mutable state.
const MATCHER_CACHE = new Map<string, (target: string, offset: number) => boolean>();

function getCachedMatcher(reco: string): (target: string, offset: number) => boolean {
  let m = MATCHER_CACHE.get(reco);
  if (!m) {
    m = buildIupacMatcher(reco);
    MATCHER_CACHE.set(reco, m);
  }
  return m;
}

// ────────────────────────────────────────────────────────────────────────────
// WASM-accelerated async dispatch
// ────────────────────────────────────────────────────────────────────────────

// Static import so esbuild bundles the WASM wrapper at build time.
// The actual WASM binary is read from disk at runtime only when the flag is on.
import { findRestrictionSitesWasm } from "./restriction-wasm";
import { dnaIupacBaseMask, dnaIupacCodeMask } from "./iupac-match";

/**
 * Async variant of findRestrictionSites that dispatches to the WASM
 * restriction-engine when the useWasmRestriction feature flag is enabled.
 *
 * Falls back to a yielding TypeScript scan on any WASM error (logs a console
 * warning). The fallback uses the same inverted-index matcher as the
 * synchronous scanner and lets input callbacks run between bounded batches.
 *
 * Call sites that can afford to be async should use this function;
 * synchronous call sites (layout, render) continue using findRestrictionSites.
 */
export async function findRestrictionSitesAsync(
  sequence: string,
  enzymes: readonly Enzyme[],
  topology: "circular" | "linear",
  options?: RestrictionScanOptions,
): Promise<RestrictionSite[]> {
  const activeEnzymes = options?.methylationContext === undefined
    ? enzymes
    : enzymes.filter((enzyme) =>
      enzymeIsActiveForMethylationContext(enzyme, options.methylationContext!),
    );
  if (activeEnzymes.length === 0) return [];

  // The WASM engine never matches an ambiguous template base.
  if (useWasmRestrictionResolver() && !/[^ACGT]/i.test(sequence)) {
    try {
      return await findRestrictionSitesWasm(sequence, activeEnzymes, topology, options);
    } catch (err) {
      console.warn("[molbio] WASM restriction-engine failed, falling back to TS:", err);
      // Fall through to TS implementation below.
    }
  }

  return annotateRestrictionMethylation(
    await findRestrictionSitesYielding(sequence, activeEnzymes, topology),
    sequence,
    topology,
    options,
  );
}
