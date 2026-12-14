/**
 * feature-library.ts — Built-in library of common molecular biology features
 * for auto-annotation of plasmid sequences.
 *
 * Each entry has a canonical DNA sequence (5'→3'), a name, type, and optional
 * color. The auto-annotate scanner finds exact matches (and reverse-complement
 * matches for strand detection) in a given plasmid sequence.
 */

import { canonicalType, normalizeFeatureColor } from "./colors";
import {
  scanForFeaturesCore,
  scanForFeaturesCoreAsync,
  scanForFeaturesWithVariantsAsync as scanVariantsAsync,
} from "./feature-library-scan";

export interface LibraryFeature {
  /** Display name (e.g., "T7 promoter"). */
  name: string;
  /** GenBank-style feature type. */
  type: string;
  /** Canonical 5'→3' DNA sequence (uppercase). */
  sequence: string;
  /** Optional hex color override. */
  color?: string;
  /** Brief description. */
  description?: string;
  /**
   * Stable per-entry identifier used by FeatureLibraryModal
   * to address features for edit/delete instead of array index. Without
   * this, a concurrent reorder/delete (e.g. another open FeatureLibrary
   * modal or a JSON import) would cause `editFeature(2)` to target a
   * different entry than the user clicked on. Optional for back-compat:
   * existing settings.json entries are auto-assigned a uuid on read via
   * `ensureFeatureUuids`.
   *
   * Built-in features in BUILT_IN_FEATURES intentionally do NOT carry a
   * uuid — they're read-only and addressed by their position in the
   * curated list.
   */
  uuid?: string;
  /** Disable fuzzy lookup for a signature that cannot distinguish this feature. */
  variantSearch?: false;
  /** A coding-region signature, not a complete CDS; saved as a partial misc_feature. */
  partial?: true;
}

/**
 * Assign stable uuids to any LibraryFeature entry that
 * lacks one. Mutates the array in place AND returns it so callers can
 * chain `setCustomFeatures(ensureFeatureUuids(loaded))` if desired.
 *
 * Returns `true` if any uuid was assigned (i.e. a migration happened),
 * `false` otherwise. Callers in the settings layer can use the boolean
 * to decide whether to schedule a `saveSettings()` to persist the
 * migration.
 *
 * Uses crypto.randomUUID() when available (Node 19+, browsers since 2022).
 * Falls back to a date+random suffix for ancient runtimes.
 */
export function ensureFeatureUuids(features: LibraryFeature[]): boolean {
  let migrated = false;
  for (const f of features) {
    if (!f.uuid || typeof f.uuid !== "string" || f.uuid.length === 0) {
      f.uuid = generateFeatureUuid();
      migrated = true;
    }
  }
  return migrated;
}

function generateFeatureUuid(): string {
  // Prefer crypto.randomUUID — RFC-4122 v4, collision-resistant, present in
  // all modern Node + browser runtimes.
  const g: any = globalThis as any;
  if (g.crypto && typeof g.crypto.randomUUID === "function") {
    return g.crypto.randomUUID();
  }
  // Fallback for ancient runtimes — date + random suffix is collision-resistant
  // enough for "uniqueness within one user's customFeatures array" (which is
  // typically <100 entries).
  return `mblf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Normalize a persisted/imported custom feature library into the runtime shape.
 *
 * Plugin settings are user-editable JSON and can also be copied between vaults
 * or carried across plugin updates. Treat the persisted array as untrusted at
 * the load boundary so one malformed entry cannot break auto-annotation or the
 * settings UI. Invalid entries are skipped; valid legacy entries get stable
 * UUIDs assigned in memory and become durable on the next settings save.
 */
export function sanitizeLibraryFeatures(rawFeatures: unknown): LibraryFeature[] {
  if (!Array.isArray(rawFeatures)) return [];

  const features: LibraryFeature[] = [];
  const seenUuids = new Set<string>();
  for (const raw of rawFeatures) {
    const feature = normalizePersistedLibraryFeature(raw, seenUuids);
    if (feature) features.push(feature);
  }
  ensureFeatureUuids(features);
  return features;
}

function normalizePersistedLibraryFeature(
  raw: unknown,
  seenUuids: Set<string>,
): LibraryFeature | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;

  const name = typeof record.name === "string" ? record.name.trim() : "";
  if (!name) return null;

  const sequence = normalizeLibraryFeatureSequence(record.sequence);
  if (!sequence) return null;

  const rawType = typeof record.type === "string" ? record.type.trim() : "";
  const type = canonicalType(rawType || "misc_feature");
  const color = normalizeFeatureColor(record.color);
  const description =
    typeof record.description === "string" && record.description.trim()
      ? record.description.trim()
      : undefined;
  const rawUuid = typeof record.uuid === "string" ? record.uuid.trim() : "";
  const uuid = rawUuid && !seenUuids.has(rawUuid) ? rawUuid : undefined;
  if (uuid) seenUuids.add(uuid);

  return {
    name,
    type,
    sequence,
    ...(color ? { color } : {}),
    ...(description ? { description } : {}),
    ...(record.partial === true ? { partial: true as const } : {}),
    ...(record.variantSearch === false ? { variantSearch: false as const } : {}),
    ...(uuid ? { uuid } : {}),
  };
}

function normalizeLibraryFeatureSequence(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const sequence = raw.toUpperCase().replace(/\s+/g, "").replace(/U/g, "T");
  if (sequence.length < 18) return null;
  if (!/^[ACGT]+$/.test(sequence)) return null;
  return sequence;
}

export interface FoundFeature {
  /** The library entry that matched. */
  library: LibraryFeature;
  /** 1-based start position in the plasmid. */
  start: number;
  /** 1-based end position in the plasmid. */
  end: number;
  /** +1 for sense, -1 for antisense. */
  strand: 1 | -1;
  /** Present only for a non-exact DNA match; fraction from 0 to 1. */
  identity?: number;
  /** Fraction of the library sequence covered by a non-exact match. */
  coverage?: number;
}

// ── Built-in feature library ───────────────────────────────────────────────

export const BUILT_IN_FEATURES: LibraryFeature[] = [
  // ── Promoters ──────────────────────────────────────────────────────────
  {
    name: "T7 promoter",
    type: "promoter",
    sequence: "TAATACGACTCACTATAGGG",
    description: "T7 RNA polymerase promoter (phage T7 phi10 promoter); GenBank NC_001604.1 22887..22906.",
  },
  {
    name: "T3 promoter",
    type: "promoter",
    sequence: "AATTAACCCTCACTAAAGGG",
    description: "T3 RNA polymerase promoter; GenBank X52328.1 complement(772..791).",
  },
  {
    name: "SP6 promoter",
    type: "promoter",
    sequence: "ATTTAGGTGACACTATAGAA",
    description: "SP6 RNA polymerase promoter; GenBank X65304.3 complement(67..86).",
  },
  {
    name: "lac promoter",
    type: "promoter",
    sequence: "TTTACACTTTATGCTTCCGGCTCGTATGTTGTGTGG",
    description: "E. coli lac operon promoter (-35 to +1); GenBank M77789.2 142..177.",
  },
  {
    name: "AmpR promoter",
    type: "promoter",
    sequence:
      "CGCGGAACCCCTATTTGTTTATTTTTCTAAATACATTCAAATATGTATCCGCTCATGAGACAATAACCCTGATAAATGCTTCAATAATAT" +
      "TGAAAAAGGAAGAGT",
    description:
      "Beta-lactamase (bla) promoter region of pBR322, including the annotated natural promoter P3; identical to pUC19 780..884; GenBank J01749.1 complement(4154..4258).",
  },
  {
    name: "tac promoter",
    type: "promoter",
    sequence: "TTGACAATTAATCATCGGCTCGTATAATGTGTGG",
    description: "Hybrid trp-lac (tac) promoter; GenBank U13853.1 183..216.",
  },
  {
    name: "CMV promoter (core)",
    type: "promoter",
    sequence: "GTTGACATTGATTATTGACTAGTTATTAATAGTAATCAATTACGGGGTCATTAGTTCATAGCC",
    description:
      "Human cytomegalovirus immediate-early enhancer/promoter core region; GenBank X17403.1 complement(174269..174331).",
  },

  // ── Terminators ────────────────────────────────────────────────────────
  {
    name: "T7 terminator",
    type: "terminator",
    sequence: "CTAGCATAACCCCTTGGGGCCTCTAAACGGGTCTTGAGGGGTTTTTTG",
    description: "T7 phage transcription terminator; GenBank EF442785.1 7256..7303.",
  },
  {
    name: "lambda t0 terminator",
    type: "terminator",
    sequence: "ATAAAAAACGCCCGGCGGCAACCGAGCGTTCTGAACAAATCCAGATGGAGTTCTGAGGTCATTACTG",
    description: "Phage lambda t0 transcription terminator (cII-O region); GenBank NC_001416.1 38598..38664.",
  },
  {
    name: "rrnB T1 terminator",
    type: "terminator",
    sequence: "CAAATAAAACGAAAGGCTCAGTCGAAAGACTGGGCCTTTCGTTTTATCTGTTGTTTGTCGGTGAACGCTCTC",
    description: "E. coli rrnB T1 transcription terminator (72 nt); GenBank NC_000913.3 4171757..4171828.",
  },

  // ── Selection markers ──────────────────────────────────────────────────
  {
    name: "AmpR (bla)",
    type: "CDS",
    sequence:
      "ATGAGTATTCAACATTTCCGTGTCGCCCTTATTCCCTTTTTTGCGGCATTTTGCCTTCCTGTTTTTGCTCACCCAGAAACGCTGGTGAAA" +
      "GTAAAAGATGCTGAAGATCAGTTGGGTGCACGAGTGGGTTACATCGAACTGGATCTCAACAGCGGTAAGATCCTTGAGAGTTTTCGCCCC" +
      "GAAGAACGTTTTCCAATGATGAGCACTTTTAAAGTTCTGCTATGTGGCGCGGTATTATCCCGTATTGACGCCGGGCAAGAGCAACTCGGT" +
      "CGCCGCATACACTATTCTCAGAATGACTTGGTTGAGTACTCACCAGTCACAGAAAAGCATCTTACGGATGGCATGACAGTAAGAGAATTA" +
      "TGCAGTGCTGCCATAACCATGAGTGATAACACTGCGGCCAACTTACTTCTGACAACGATCGGAGGACCGAAGGAGCTAACCGCTTTTTTG" +
      "CACAACATGGGGGATCATGTAACTCGCCTTGATCGTTGGGAACCGGAGCTGAATGAAGCCATACCAAACGACGAGCGTGACACCACGATG" +
      "CCTGTAGCAATGGCAACAACGTTGCGCAAACTATTAACTGGCGAACTACTTACTCTAGCTTCCCGGCAACAATTAATAGACTGGATGGAG" +
      "GCGGATAAAGTTGCAGGACCACTTCTGCGCTCGGCCCTTCCGGCTGGCTGGTTTATTGCTGATAAATCTGGAGCCGGTGAGCGTGGGTCT" +
      "CGCGGTATCATTGCAGCACTGGGGCCAGATGGTAAGCCCTCCCGTATCGTAGTTATCTACACGACGGGGAGTCAGGCAACTATGGATGAA" +
      "CGAAATAGACAGATCGCTGAGATAGGTGCCTCACTGATTAAGCATTGGTAA",
    description: "Beta-lactamase (ampicillin resistance), complete CDS; GenBank M77789.2 885..1745.",
  },
  {
    name: "KanR (aph(3')-Ia)",
    type: "CDS",
    sequence:
      "ATGAGCCATATTCAACGGGAAACGTCTTGCTCTAGGCCGCGATTAAATTCCAACATGGATGCTGATTTATATGGGTATAAATGGGCTCGC" +
      "GATAATGTCGGGCAATCAGGTGCGACAATCTATCGATTGTATGGGAAGCCCGATGCGCCAGAGTTGTTTCTGAAACATGGCAAAGGTAGC" +
      "GTTGCCAATGATGTTACAGATGAGATGGTCAGACTAAACTGGCTGACGGAATTTATGCCTCTTCCGACCATCAAGCATTTTATCCGTACT" +
      "CCTGATGATGCATGGTTACTCACCACTGCGATCCCCGGGAAAACAGCATTCCAGGTATTAGAAGAATATCCTGATTCAGGTGAAAATATT" +
      "GTTGATGCGCTGGCAGTGTTCCTGCGCCGGTTGCATTCGATTCCTGTTTGTAATTGTCCTTTTAACAGCGATCGCGTATTTCGTCTCGCT" +
      "CAGGCGCAATCACGAATGAATAACGGTTTGGTTGATGCGAGTGATTTTGATGACGAGCGTAATGGCTGGCCTGTTGAACAAGTCTGGAAA" +
      "GAAATGCATAAACTTTTGCCATTCTCACCGGATTCAGTCGTCACTCATGGTGATTTCTCACTTGATAACCTTATTTTTGACGAGGGGAAA" +
      "TTAATAGGTTGTATTGATGTTGGACGAGTCGGAATCGCAGACCGATACCAGGATCTTGCCATCCTATGGAACTGCCTCGGTGAGTTTTCT" +
      "CCTTCATTACAGAAACGGCTTTTTCAAAAATATGGTATTGATAATCCTGATATGAATAAATTGCAGTTTCATTTGATGCTCGATGAGTTT" +
      "TTCTAA",
    description:
      "Aminoglycoside 3'-phosphotransferase aph(3')-Ia (kanamycin resistance), complete 816 bp CDS; GenBank EF442785.1 complement(560..1375).",
  },
  {
    name: "CmR (cat)",
    type: "CDS",
    sequence:
      "ATGGAGAAAAAAATCACTGGATATACCACCGTTGATATATCCCAATGGCATCGTAAAGAACATTTTGAGGCATTTCAGTCAGTTGCTCAA" +
      "TGTACCTATAACCAGACCGTTCAGCTGGATATTACGGCCTTTTTAAAGACCGTAAAGAAAAATAAGCACAAGTTTTATCCGGCCTTTATT" +
      "CACATTCTTGCCCGCCTGATGAATGCTCATCCGGAATTCCGTATGGCAATGAAAGACGGTGAGCTGGTGATATGGGATAGTGTTCACCCT" +
      "TGTTACACCGTTTTCCATGAGCAAACTGAAACGTTTTCATCGCTCTGGAGTGAATACCACGACGATTTCCGGCAGTTTCTACACATATAT" +
      "TCGCAAGATGTGGCGTGTTACGGTGAAAACCTGGCCTATTTCCCTAAAGGGTTTATTGAGAATATGTTTTTCGTCTCAGCCAATCCCTGG" +
      "GTGAGTTTCACCAGTTTTGATTTAAACGTGGCCAATATGGACAACTTCTTCGCCCCCGTTTTCACCATGGGCAAATATTATACGCAAGGC" +
      "GACAAGGTGCTGATGCCGCTGGCGATTCAGGTTCATCATGCCGTCTGTGATGGCTTCCATGTCGGCAGAATGCTTAATGAATTACAACAG" +
      "TACTGCGATGAGTGGCAGGGCGGGGCGTAA",
    description:
      "Chloramphenicol acetyltransferase (chloramphenicol resistance), complete 660 bp CDS; GenBank X06403.1 complement(join(3805..4245,1..219)).",
  },

  // ── Origins of replication ─────────────────────────────────────────────
  {
    name: "pMB1 ori",
    type: "rep_origin",
    sequence:
      "TTGAGATCCTTTTTTTCTGCGCGTAATCTGCTGCTTGCAAACAAAAAAACCACCGCTACCAGCGGTGGTTTGTTTGCCGGATCAAGAGCT" +
      "ACCAACTCTTTTTCCGAAGGTAACTGGCTTCAGCAGAGCGCAGATACCAAATACTGTTCTTCTAGTGTAGCCGTAGTTAGGCCACCACTT" +
      "CAAGAACTCTGTAGCACCGCCTACATACCTCGCTCTGCTAATCCTGTTACCAGTGGCTGCTGCCAGTGGCGATAAGTCGTGTCTTACCGG" +
      "GTTGGACTCAAGACGATAGTTACCGGATAAGGCGCAGCGGTCGGGCTGAACGGGGGGTTCGTGCACACAGCCCAGCTTGGAGCGAACGAC" +
      "CTACACCGAACTGAGATACCTACAGCGTGAGCTATGAGAAAGCGCCACGCTTCCCGAAGGGAGAAAGGCGGACAGGTATCCGGTAAGCGG" +
      "CAGGGTCGGAACAGGAGAGCGCACGAGGGAGCTTCCAGGGGGAAACGCCTGGTATCTTTATAGTCCTGTCGGGTTTCGCCACCTCTGACT" +
      "TGAGCGTCGATTTTTGTGATGCTCGTCAGGGGGGCGGAGCCTATGGAAA",
    description: "High-copy pMB1/ColE1 replication-origin region; GenBank M77789.2 1916..2504.",
  },
  {
    name: "f1 ori",
    type: "rep_origin",
    sequence:
      "ACGCGCCCTGTAGCGGCGCATTAAGCGCGGCGGGTGTGGTGGTTACGCGCAGCGTGACCGCTACACTTGCCAGCGCCCTAGCGCCCGCTC" +
      "CTTTCGCTTTCTTCCCTTCCTTTCTCGCCACGTTCGCCGGCTTTCCCCGTCAAGCTCTAAATCGGGGGCTCCCTTTAGGGTTCCGATTTA" +
      "GTGCTTTACGGCACCTCGACCCCAAAAAACTTGATTAGGGTGATGGTTCACGTAGTGGGCCATCGCCCTGATAGACGGTTTTTCGCCCTT" +
      "TGACGTTGGAGTCCACGTTCTTTAATAGTGGACTCTTGTTCCAAACTGGAACAACACTCAACCCTATCTCGGTCTATTCTTTTGATTTAT" +
      "AAGGGATTTTGCCGATTTCGGCCTATTGGTTAAAAAATGAGCTGATTTAACAAAAATTTAACGCGAATTTTAACAAAATATTAACGTTTA" +
      "CAATTTC",
    description: "Filamentous phage f1 origin of replication; GenBank EF442785.1 12..468.",
  },

  // ── Common primers / binding sites ─────────────────────────────────────
  {
    name: "M13 fwd (-20)",
    type: "primer_bind",
    sequence: "GTAAAACGACGGCCAGT",
    description: "M13/pUC forward sequencing primer (-20, 17 nt); GenBank M77789.2 complement(290..306).",
  },
  {
    name: "M13 rev",
    type: "primer_bind",
    sequence: "CAGGAAACAGCTATGACC",
    description: "M13/pUC reverse sequencing primer (18 nt); GenBank M77789.2 204..221.",
  },
  {
    name: "T7 primer",
    type: "primer_bind",
    sequence: "TAATACGACTCACTATAGGG",
    description: "T7 promoter sequencing primer (20 nt); GenBank EF442785.1 4984..5003.",
  },

  // ── Regulatory elements ────────────────────────────────────────────────
  {
    name: "lac operator",
    type: "protein_bind",
    sequence: "AATTGTGAGCGGATAACAATT",
    description: "lac repressor binding site (lacO); GenBank M77789.2 178..198.",
  },
  {
    name: "RBS (Shine-Dalgarno)",
    type: "RBS",
    sequence: "AAGGAGATATACATATGG",
    description:
      "Shine-Dalgarno sequence, spacer and ATG start of the phage T7 gene 10 leader (18 nt); GenBank NC_001604.1 22953..22970.",
  },

  // ── Tags ───────────────────────────────────────────────────────────────
  {
    name: "6xHis tag",
    type: "misc_feature",
    sequence: "CATCATCATCATCATCAC",
    description: "Peptide tag signature (not a complete CDS), 18 nt, encoding HHHHHH; GenBank EF442785.1 5083..5100.",
  },
  {
    name: "thrombin site",
    type: "misc_feature",
    sequence: "CTGGTGCCGCGCGGCAGC",
    description:
      "Thrombin cleavage site signature (not a complete CDS), 18 nt, encoding LVPRGS; GenBank MK847901.1 5110..5127.",
  },
  {
    name: "MCS (BamHI–XhoI)",
    type: "misc_feature",
    sequence: "GGATCCGAATTCGAGCTCCGTCGACAAGCTTGCGGCCGCACTCGAG",
    variantSearch: false,
    description: "Multiple cloning site, BamHI to XhoI, 46 nt; GenBank PZ730019.1 complement(265..310).",
  },
  {
    name: "FLAG tag",
    type: "misc_feature",
    sequence: "GATTACAAGGATGACGACGATAAG",
    description: "Peptide tag signature (not a complete CDS), 24 nt, encoding DYKDDDDK; GenBank MH445409.1 2291..2314.",
  },
  {
    name: "HA tag",
    type: "misc_feature",
    sequence: "TACCCATACGATGTTCCAGATTACGCT",
    description:
      "Peptide tag signature (not a complete CDS), 27 nt, encoding YPYDVPDYA; GenBank PQ655405.1 1401..1427.",
  },

  // --- Fluorescent proteins ---
  {
    name: "EGFP",
    type: "CDS",
    sequence:
      "ATGGTGAGCAAGGGCGAGGAGCTGTTCACCGGGGTGGTGCCCATCCTGGTCGAGCTGGACGGCGACGTAAACGGCCACAAGTTCAGCGTG" +
      "TCCGGCGAGGGCGAGGGCGATGCCACCTACGGCAAGCTGACCCTGAAGTTCATCTGCACCACCGGCAAGCTGCCCGTGCCCTGGCCCACC" +
      "CTCGTGACCACCCTGACCTACGGCGTGCAGTGCTTCAGCCGCTACCCCGACCACATGAAGCAGCACGACTTCTTCAAGTCCGCCATGCCC" +
      "GAAGGCTACGTCCAGGAGCGCACCATCTTCTTCAAGGACGACGGCAACTACAAGACCCGCGCCGAGGTGAAGTTCGAGGGCGACACCCTG" +
      "GTGAACCGCATCGAGCTGAAGGGCATCGACTTCAAGGAGGACGGCAACATCCTGGGGCACAAGCTGGAGTACAACTACAACAGCCACAAC" +
      "GTCTATATCATGGCCGACAAGCAGAAGAACGGCATCAAGGTGAACTTCAAGATCCGCCACAACATCGAGGACGGCAGCGTGCAGCTCGCC" +
      "GACCACTACCAGCAGAACACCCCCATCGGCGACGGCCCCGTGCTGCTGCCCGACAACCACTACCTGAGCACCCAGTCCGCCCTGAGCAAA" +
      "GACCCCAACGAGAAGCGCGATCACATGGTCCTGCTGGAGTTCGTGACCGCCGCCGGGATCACTCTCGGCATGGACGAGCTGTACAAGTAA",
    color: "#4caf50",
    description: "Enhanced GFP (F64L/S65T), complete 720 bp CDS; GenBank U55762.1 679..1398.",
  },
  {
    name: "GFP (wild-type)",
    type: "misc_feature",
    partial: true,
    sequence:
      "ATGAGTAAAGGAGAAGAACTTTTCACTGGAGTTGTCCCAATTCTTGTTGAATTAGATGGTGATGTTAATGGGCACAAATTTTCTGTC",
    color: "#66bb6a",
    description:
      "Partial coding-region signature, 87 nt, 5' end of the Aequorea victoria GFP CDS. Shared with GFP variants; does not distinguish wild-type GFP; GenBank M62653.1 26..112.",
  },
  {
    name: "mCherry",
    type: "misc_feature",
    partial: true,
    sequence:
      "ATGGTGAGCAAGGGCGAGGAGGATAACATGGCCATCATCAAGGAGTTCATGCGCTTCAAGGTGCACATGGAGGGCTCCGTGAAC",
    color: "#e53935",
    description: "Partial coding-region signature, 84 nt, 5' end of the mCherry CDS; GenBank AY678264.1 1..84.",
  },
  {
    name: "EYFP",
    type: "misc_feature",
    partial: true,
    sequence: "CACTACCTGAGCTACCAGTCCGCCCTGAGC",
    color: "#ffee58",
    description: "Partial coding-region signature, 30 nt, EYFP chromophore region; GenBank EU530630.1 1407..1436.",
  },
  {
    name: "ECFP",
    type: "misc_feature",
    partial: true,
    sequence:
      "CTGCCCGTGCCCTGGCCCACCCTCGTGACCACCCTGACCTGGGGCGTGCAGTGCTTCAGCCGCTACCCCGACCACATGAAGCAGCAC",
    color: "#29b6f6",
    description:
      "Partial coding-region signature, 87 nt, internal ECFP chromophore region; GenBank EU530627.1 969..1055.",
  },
  {
    name: "mTagBFP2",
    type: "misc_feature",
    partial: true,
    sequence:
      "GTTAGCAAGGGAGAAGAACTTATCAAAGAAAACATGCACATGAAGCTTTACATGGAGGGAACAGTAGACAACCACCATTTCAAATGT",
    color: "#5c6bc0",
    description: "Partial coding-region signature, 87 nt, 5' end of the mTagBFP2 CDS; GenBank PZ794249.1 227..313.",
  },
  {
    name: "mScarlet",
    type: "misc_feature",
    partial: true,
    sequence:
      "ATGGTGAGCAAGGGCGAGGCAGTGATCAAGGAGTTCATGCGGTTCAAGGTGCACATGGAGGGCTCCATGAACGGCCACGAGTTCGAG",
    color: "#ef5350",
    description: "Partial coding-region signature, 87 nt, 5' end of the mScarlet CDS; GenBank KY021423.1 1..87.",
  },
  {
    name: "mRuby2",
    type: "misc_feature",
    partial: true,
    sequence:
      "GTGTCTAAGGGCGAAGAGCTGATCAAGGAAAATATGCGTATGAAGGTGGTCATGGAAGGTTCGGTCAACGGCCACCAATTCAAATGC",
    color: "#c62828",
    description: "Partial coding-region signature, 87 nt, 5' end of the mRuby2 CDS; GenBank KP236589.1 4..90.",
  },
  {
    name: "dTomato",
    type: "misc_feature",
    partial: true,
    sequence:
      "ATGGTGAGCAAGGGCGAGGAGGTCATCAAAGAGTTCATGCGCTTCAAGGTGCGCATGGAGGGCTCCATGAACGGCCACGAGTTCGAG",
    color: "#ff7043",
    description: "Partial coding-region signature, 87 nt, 5' end of the dTomato CDS; GenBank AY678268.1 1..87.",
  },
  {
    name: "mVenus",
    type: "misc_feature",
    partial: true,
    sequence:
      "CTGCTGCCCGACAACCACTACCTGAGCTACCAGTCCAAGCTGAGCAAAGACCCCAACGAGAAGCGCGATCACATGGTCCTGCTGGAG",
    color: "#fdd835",
    description: "Partial coding-region signature, 87 nt, mVenus chromophore region; GenBank DQ092360.1 583..669.",
  },
  {
    name: "mCerulean3",
    type: "misc_feature",
    partial: true,
    sequence:
      "CTGGTCACCACGCTGTCGTGGGGTGTTCAGTGTTTTGCCCGCTACCCGGATCACATGAAACAACACGACTTTTTCAAAAGCGCAATG",
    color: "#00acc1",
    description:
      "Partial coding-region signature, 87 nt, internal mCerulean3 chromophore region; GenBank KM504958.1 5291..5377.",
  },
  {
    name: "BFP",
    type: "misc_feature",
    partial: true,
    sequence:
      "CTCGTGACCACCCTGAGCCACGGCGTGCAGTGCTTCGCCCGCTACCCCGACCACATGAAGCAGCACGACTTCTTCAAGTCCGCCATG",
    color: "#1565c0",
    description: "Partial coding-region signature, 87 nt, EBFP2 chromophore region; GenBank EF517318.1 181..267.",
  },

  // --- Gateway recombination sites ---
  {
    name: "attB1",
    type: "recombination",
    sequence: "ACAAGTTTGTACAAAAAAGCAGGCT",
    description: "Gateway attB1 recombination site (25 nt core); GenBank PV932847.1 2725..2749.",
  },
  {
    name: "attB2",
    type: "recombination",
    sequence: "ACCACTTTGTACAAGAAAGCTGGGT",
    description: "Gateway attB2 recombination site (25 nt core); GenBank PV932847.1 complement(3627..3651).",
  },

  // --- Site-specific recombinase sites ---
  {
    name: "loxP",
    type: "recombination",
    sequence: "ATAACTTCGTATAATGTATGCTATACGAAGTTAT",
    description: "Cre recombinase loxP site (34 nt); GenBank EF442785.1 complement(5155..5188).",
  },
  {
    name: "FRT",
    type: "recombination",
    sequence: "GAAGTTCCTATTCTCTAGAAAGTATAGGAACTTC",
    description: "Flp recombinase FRT site (34 nt) of the yeast 2-micron plasmid; GenBank NC_001398.1 690..723.",
  },

  // --- Affinity & purification tags ---
  {
    name: "MBP tag (N-term)",
    type: "misc_feature",
    sequence: "ATGAAAATCGAAGAAGGTAAACTGGTAATCTGGATTAACGGCGATAAAGGCTATAACGGTCTCGCTGAA",
    description:
      "Peptide tag signature (not a complete CDS), 69 nt, N-terminus of E. coli maltose-binding protein, encoding MKIEEGKLVIWINGDKGYNGLAE; GenBank JF795283.1 1528..1596.",
  },
  {
    name: "GST tag (N-term)",
    type: "misc_feature",
    sequence: "ATGTCCCCTATACTAGGTTATTGGAAAATTAAGGGCCTTGTGCAACCCACTCGACTTCTTTTGGAATAT",
    description:
      "Peptide tag signature (not a complete CDS), 69 nt, N-terminus of Schistosoma japonicum glutathione S-transferase, encoding MSPILGYWKIKGLVQPTRLLLEY; GenBank U13853.1 258..326.",
  },
  {
    name: "SUMO tag (N-term)",
    type: "misc_feature",
    sequence: "ATGTCGGACTCAGAAGTCAATCAAGAAGCTAAGCCAGAGGTCAAGCCAGAAGTCAAGCCTGAGACTCACATC",
    description:
      "Peptide tag signature (not a complete CDS), 72 nt, N-terminus of S. cerevisiae SUMO (Smt3), encoding MSDSEVNQEAKPEVKPEVKPETHI; GenBank NC_001136.10 1469400..1469471.",
  },
  {
    name: "V5 tag",
    type: "misc_feature",
    sequence: "GGTAAGCCTATCCCTAACCCTCTCCTCGGTCTCGATTCTACG",
    description:
      "Peptide tag signature (not a complete CDS), 42 nt, V5 epitope, encoding GKPIPNPLLGLDST; GenBank PZ267686.1 6829..6870.",
  },
  {
    name: "c-Myc tag",
    type: "misc_feature",
    sequence: "GAACAAAAACTCATCTCAGAAGAGGATCTG",
    description:
      "Peptide tag signature (not a complete CDS), 30 nt, c-Myc epitope, encoding EQKLISEEDL; GenBank EU422995.1 2344..2373.",
  },
  {
    name: "AviTag",
    type: "misc_feature",
    sequence: "GGTCTGAACGATATCTTCGAAGCTCAGAAAATCGAATGGCACGAA",
    description:
      "Peptide tag signature (not a complete CDS), 45 nt, biotin acceptor peptide, encoding GLNDIFEAQKIEWHE; GenBank AY327139.1 121..165.",
  },
  {
    name: "Strep-tag II",
    type: "misc_feature",
    sequence: "TGGTCCCATCCGCAATTCGAAAAA",
    description: "Peptide tag signature (not a complete CDS), 24 nt, encoding WSHPQFEK; GenBank KM504958.1 5852..5875.",
  },
  {
    name: "HaloTag (N-term)",
    type: "misc_feature",
    sequence: "ATGGCCGAGATCGGCACCGGCTTCCCCTTCGACCCCCACTACGTGGAGGTGCTGGGCGAGCGCATGCAC",
    description:
      "Peptide tag signature (not a complete CDS), 69 nt, N-terminus of HaloTag, encoding MAEIGTGFPFDPHYVEVLGERMH; GenBank QB044437.1 5526..5594.",
  },


  // --- PolyA / terminators ---
  {
    name: "SV40 polyA signal",
    type: "terminator",
    sequence:
      "AACTTGTTTATTGCAGCTTATAATGGTTACAAATAAAGCAATAGCATCACAAATTTCACAAATAAAGCATTTTTTTCACTGCATTCT",
    description: "SV40 late polyadenylation signal; GenBank U55762.1 1521..1607.",
  },
  {
    name: "BGH polyA signal",
    type: "terminator",
    sequence:
      "CTGTGCCTTCTAGTTGCCAGCCATCTGTTGTTTGCCCCTCCCCCGTGCCTTCCTTGACCCTGGAAGGTGCCACTCCCACTGTCCTT",
    description: "Bovine growth hormone polyadenylation signal; GenBank EF550208.1 2663..2748.",
  },

  // --- Selection markers ---
  {
    name: "HygR (hph)",
    type: "misc_feature",
    partial: true,
    sequence:
      "ATGGGTAAAAAGCCTGAACTCACCGCGACGTCTGTCGAGAAGTTTCTGATCGAAAAGTTCGACAGCGTCTCCGACCTGATGCAG",
    description:
      "Partial coding-region signature, 84 nt, 5' end of the hygromycin B phosphotransferase (hph) CDS; GenBank EF101286.1 459..542.",
  },
  {
    name: "PuroR (pac)",
    type: "misc_feature",
    partial: true,
    sequence:
      "ACCGAGTACAAGCCCACGGTGCGCCTCGCCACCCGCGACGACGTCCCCAGGGCCGTACGCACCCTCGCCGCCGCGTTCGCCGACTAC",
    description:
      "Partial coding-region signature, 87 nt, 5' end of the puromycin N-acetyltransferase (pac) CDS; GenBank GU253314.1 4677..4763.",
  },
  {
    name: "BlastR (bsd)",
    type: "misc_feature",
    partial: true,
    sequence:
      "ATGGCCAAGCCTTTGTCTCAAGAAGAATCCACCCTCATTGAAAGAGCAACGGCTACAATCAACAGCATCCCCATCTCTGAAGACTAC",
    description:
      "Partial coding-region signature, 87 nt, blasticidin S deaminase (bsd, Aspergillus terreus); GenBank MZ332518.1 3087..3173.",
  },
  {
    name: "ZeoR (Sh ble)",
    type: "misc_feature",
    partial: true,
    sequence:
      "ATGGCCAAGTTGACCAGTGCCGTTCCGGTGCTCACCGCGCGCGACGTCGCCGGAGCGGTCGAGTTCTGGACCGACCGGCTCGGGTTC",
    description:
      "Partial coding-region signature, 87 nt, Sh ble zeocin resistance; GenBank LC217877.1 complement(3107..3193).",
  },
  {
    name: "NeoR (neo/aph)",
    type: "misc_feature",
    partial: true,
    sequence:
      "ATGATTGAACAAGATGGATTGCACGCAGGTTCTCCGGCCGCTTGGGTGGAGAGGCTATTCGGCTATGACTGGGCACAACAGACAATC",
    description:
      "Partial coding-region signature, 87 nt, 5' end of the neomycin phosphotransferase (neo) CDS; GenBank U55762.1 2629..2715.",
  },
  {
    name: "URA3 (yeast)",
    type: "misc_feature",
    partial: true,
    sequence:
      "ATGTCGAAAGCTACATATAAGGAACGTGCTGCTACTCATCCTAGTCCTGTTGCTGCCAAGCTATTTAATATCATGCACGAAAAGCAA",
    description:
      "Partial coding-region signature, 87 nt, 5' end of the S. cerevisiae URA3 CDS; GenBank NC_001137.3 116167..116253.",
  },


  // --- Translational / regulatory ---
  {
    name: "T2A peptide",
    type: "misc_feature",
    sequence: "GAGGGCAGAGGAAGTCTGCTAACATGCGGTGACGTCGAGGAGAATCCGGGGCCC",
    description:
      "Thosea asigna virus 2A self-cleaving peptide (T2A), 54 nt, encoding EGRGSLLTCGDVEENPGP; GenBank OR453403.1 1803..1856.",
  },
  {
    name: "P2A peptide",
    type: "misc_feature",
    sequence: "GGAAGCGGAGCTACTAACTTCAGCCTGCTGAAGCAGGCTGGAGACGTGGAGGAGAACCCTGGACCT",
    description:
      "Porcine teschovirus-1 2A self-cleaving peptide (P2A), 66 nt, encoding GSGATNFSLLKQAGDVEENPGP; GenBank MN019119.1 6112..6177.",
  },

  // --- WPRE ---
  {
    name: "WPRE",
    type: "misc_feature",
    sequence: "AATCAACCTCTGGATTACAAAATTTGTGAAAGATTGACTGGTATTCTTAACTATGTTGCTCCTTTTACGCTATGTGGAT",
    description:
      "Woodchuck hepatitis virus post-transcriptional regulatory element (WPRE), 79 nt 5' region; GenBank MZ648044.1 4799..4877.",
  },

  // ── Additional DNA-defined built-ins (regulators, copy-number,
  //    toxin/counter-selection, and pET tags). Each carries a verified
  //    canonical DNA sequence with its GenBank provenance in `description`.
  //    NOTE: lacZ-α, lacI, rop carry the native GTG/ATG start exactly as in
  //    the reference record so the exact-match scanner hits real plasmids. ──
  {
    name: "lacZ-α",
    type: "CDS",
    sequence:
      "ATGACCATGATTACGCCAAGCTTGCATGCCTGCAGGTCGACTCTAGAGGATCCCCGGGTACCGAGCTCGAATTCACTGGCCGTCGTTTTA" +
      "CAACGTCGTGACTGGGAAAACCCTGGCGTTACCCAACTTAATCGCCTTGCAGCACATCCCCCTTTCGCCAGCTGGCGTAATAGCGAAGAG" +
      "GCCCGCACCGATCGCCCTTCCCAACAGTTGCGCAGCCTGAATGGCGAATGGCGCCTGATGCGGTATTTTCTCCTTACGCATCTGTGCGGT" +
      "ATTTCACACCGCATATGGTGCACTCTCAGTACAATCTGCTCTGATGCCGCATAG",
    description:
      "lacZ-alpha alpha-peptide with the pUC18/19 polylinker; enables blue/white screening by alpha-complementation; GenBank M77789.2 216..539.",
  },
  {
    name: "lacI",
    type: "CDS",
    sequence:
      "GTGAAACCAGTAACGTTATACGATGTCGCAGAGTATGCCGGTGTCTCTTATCAGACCGTTTCCCGCGTGGTGAACCAGGCCAGCCACGTT" +
      "TCTGCGAAAACGCGGGAAAAAGTGGAAGCGGCGATGGCGGAGCTGAATTACATTCCCAACCGCGTGGCACAACAACTGGCGGGCAAACAG" +
      "TCGTTGCTGATTGGCGTTGCCACCTCCAGTCTGGCCCTGCACGCGCCGTCGCAAATTGTCGCGGCGATTAAATCTCGCGCCGATCAACTG" +
      "GGTGCCAGCGTGGTGGTGTCGATGGTAGAACGAAGCGGCGTCGAAGCCTGTAAAGCGGCGGTGCACAATCTTCTCGCGCAACGCGTCAGT" +
      "GGGCTGATCATTAACTATCCGCTGGATGACCAGGATGCCATTGCTGTGGAAGCTGCCTGCACTAATGTTCCGGCGTTATTTCTTGATGTC" +
      "TCTGACCAGACACCCATCAACAGTATTATTTTCTCCCATGAAGACGGTACGCGACTGGGCGTGGAGCATCTGGTCGCATTGGGTCACCAG" +
      "CAAATCGCGCTGTTAGCGGGCCCATTAAGTTCTGTCTCGGCGCGTCTGCGTCTGGCTGGCTGGCATAAATATCTCACTCGCAATCAAATT" +
      "CAGCCGATAGCGGAACGGGAAGGCGACTGGAGTGCCATGTCCGGTTTTCAACAAACCATGCAAATGCTGAATGAGGGCATCGTTCCCACT" +
      "GCGATGCTGGTTGCCAACGATCAGATGGCGCTGGGCGCAATGCGCGCCATTACCGAGTCCGGGCTGCGCGTTGGTGCGGATATCTCGGTA" +
      "GTGGGATACGACGATACCGAAGACAGCTCATGTTATATCCCGCCGTCAACCACCATCAAACAGGATTTTCGCCTGCTGGGGCAAACCAGC" +
      "GTGGACCGCTTGCTGCAACTCTCTCAGGGCCAGGCGGTGAAGGGCAATCAGCTGTTGCCCGTCTCACTGGTGAAAAGAAAAACCACCCTG" +
      "GCGCCCAATACGCAAACCGCCTCTCCCCGCGCGTTGGCCGATTCATTAATGCAGCTGGCACGACAGGTTTCCCGACTGGAAAGCGGGCAG" +
      "TGA",
    description:
      "lac repressor (LacI), GTG start codon; represses lac and T7lac promoters until IPTG induction; GenBank J01636.1 95..1177.",
  },
  {
    name: "rop (rom)",
    type: "CDS",
    sequence:
      "GTGACCAAACAGGAAAAAACCGCCCTTAACATGGCCCGCTTTATCAGAAGCCAGACATTAACGCTTCTGGAGAAACTCAACGAGCTGGAC" +
      "GCGGATGAACAGGCAGACATCTGTGAATCGCTTCACGACCACGCTGATGAGCTTTACCGCAGCTGCCTCGCGCGTTTCGGTGATGACGGT" +
      "GAAAACCTCTGA",
    description:
      "Rop/Rom protein, GTG start codon; restricts ColE1-type plasmid copy number; GenBank J01749.1 1915..2106.",
  },
  {
    name: "AraC",
    type: "CDS",
    sequence:
      "ATGGCTGAAGCGCAAAATGATCCCCTGCTGCCGGGATACTCGTTTAATGCCCATCTGGTGGCGGGTTTAACGCCGATTGAGGCCAACGGT" +
      "TATCTCGATTTTTTTATCGACCGACCGCTGGGAATGAAAGGTTATATTCTCAATCTCACCATTCGCGGTCAGGGGGTGGTGAAAAATCAG" +
      "GGACGAGAATTTGTTTGCCGACCGGGTGATATTTTGCTGTTCCCGCCAGGAGAGATTCATCACTACGGTCGTCATCCGGAGGCTCGCGAA" +
      "TGGTATCACCAGTGGGTTTACTTTCGTCCGCGCGCCTACTGGCATGAATGGCTTAACTGGCCGTCAATATTTGCCAATACGGGGTTCTTT" +
      "CGCCCGGATGAAGCGCACCAGCCGCATTTCAGCGACCTGTTTGGGCAAATCATTAACGCCGGGCAAGGGGAAGGGCGCTATTCGGAGCTG" +
      "CTGGCGATAAATCTGCTTGAGCAATTGTTACTGCGGCGCATGGAAGCGATTAACGAGTCGCTCCATCCACCGATGGATAATCGGGTACGC" +
      "GAGGCTTGTCAGTACATCAGCGATCACCTGGCAGACAGCAATTTTGATATCGCCAGCGTCGCACAGCATGTTTGCTTGTCGCCGTCGCGT" +
      "CTGTCACATCTTTTCCGCCAGCAGTTAGGGATTAGCGTCTTAAGCTGGCGCGAGGACCAACGTATCAGCCAGGCGAAGCTGCTTTTGAGC" +
      "ACCACCCGGATGCCTATCGCCACCGTCGGTCGCAATGTTGGTTTTGACGATCAACTCTATTTCTCGCGGGTATTTAAAAAATGCACCGGG" +
      "GCCAGCCCGAGCGAGTTCCGTGCCGGTTGTGAAGAAAAAGTGAATGATGTAGCCGTCAAGTTGTCATAA",
    description:
      "Arabinose operon regulatory protein AraC; activator/repressor of the araBAD (pBAD) promoter; GenBank AY048746.1 complement(11..889).",
  },
  {
    name: "ccdB",
    type: "CDS",
    sequence:
      "ATGCAGTTTAAGGTTTACACCTATAAAAGAGAGAGCCGTTATCGTCTGTTTGTGGATGTACAGAGTGATATTATTGACACGCCCGGGCGA" +
      "CGGATGGTGATCCCCCTGGCCAGTGCACGTCTGCTGTCAGATAAAGTCTCCCGTGAACTTTACCCGGTGGTGCATATCGGGGATGAAAGC" +
      "TGGCGCATGATGACCACCGATATGGCCAGTGTGCCGGTCTCCGTTATCGGGGAAGAAGTGGCTGATCTCAGCCACCGCGAAAATGACATC" +
      "AAAAACGCCATTAACCTGATGTTCTGGGGAATATAA",
    description:
      "CcdB DNA gyrase poison (toxin); negative-selection marker in cloning vectors. F plasmid ccd operon; GenBank AP001918.1 46560..46865.",
  },
  {
    name: "TetR (Tn10)",
    type: "CDS",
    sequence:
      "ATGTCTAGATTAGATAAAAGTAAAGTGATTAACAGCGCATTAGAGCTGCTTAATGAGGTCGGAATCGAAGGTTTAACAACCCGTAAACTC" +
      "GCCCAGAAGCTAGGTGTAGAGCAGCCTACATTGTATTGGCATGTAAAAAATAAGCGGGCTTTGCTCGACGCCTTAGCCATTGAGATGTTA" +
      "GATAGGCACCATACTCACTTTTGCCCTTTAGAAGGGGAAAGCTGGCAAGATTTTTTACGTAATAACGCTAAAAGTTTTAGATGTGCTTTA" +
      "CTAAGTCATCGCGATGGAGCAAAAGTACATTTAGGTACACGGCCTACAGAAAAACAGTATGAAACTCTCGAAAATCAATTAGCCTTTTTA" +
      "TGCCAACAAGGTTTTTCACTAGAGAATGCATTATATGCACTCAGCGCTGTGGGGCATTTTACTTTAGGTTGCGTATTGGAAGATCAAGAG" +
      "CATCAAGTCGCTAAAGAAGAAAGGGAAACACCTACTACTGATAGTATGCCGCCATTATTACGACAAGCTATCGAATTATTTGATCACCAA" +
      "GGTGCAGAGCCAGCCTTCTTATTCGGCCTTGAATTGATCATATGCGGATTAGAAAAACAACTTAAATGTGAAAGTGGGTCTTAA",
    description: "Tetracycline repressor TetR, Tn10 class B, complete CDS; GenBank J01830.1 complement(903..1526).",
  },
  {
    name: "TetA (Tn10)",
    type: "CDS",
    sequence:
      "ATGAATAGTTCGACAAAGATCGCATTGGTAATTACGTTACTCGATGCCATGGGGATTGGCCTTATCATGCCAGTCTTGCCAACGTTATTA" +
      "CGTGAATTTATTGCTTCGGAAGATATCGCTAACCACTTTGGCGTATTGCTTGCACTTTATGCGTTAATGCAGGTTATCTTTGCTCCTTGG" +
      "CTTGGAAAAATGTCTGACCGATTTGGTCGGCGCCCAGTGCTGTTGTTGTCATTAATAGGCGCATCGCTGGATTACTTATTGCTGGCTTTT" +
      "TCAAGTGCGCTTTGGATGCTGTATTTAGGCCGTTTGCTTTCAGGGATCACAGGAGCTACTGGGGCTGTCGCGGCATCGGTCATTGCCGAT" +
      "ACCACCTCAGCTTCTCAACGCGTGAAGTGGTTCGGTTGGTTAGGGGCAAGTTTTGGGCTTGGTTTAATAGCGGGGCCTATTATTGGTGGT" +
      "TTTGCAGGAGAGATTTCACCGCATAGTCCCTTTTTTATCGCTGCGTTGCTAAATATTGTCACTTTCCTTGTGGTTATGTTTTGGTTCCGT" +
      "GAAACCAAAAATACACGTGATAATACAGATACCGAAGTAGGGGTTGAGACGCAATCGAATTCGGTATACATCACTTTATTTAAAACGATG" +
      "CCCATTTTGTTGATTATTTATTTTTCAGCGCAATTGATAGGCCAAATTCCCGCAACGGTGTGGGTGCTATTTACCGAAAATCGTTTTGGA" +
      "TGGAATAGCATGATGGTTGGCTTTTCATTAGCGGGTCTTGGTCTTTTACACTCAGTATTCCAAGCCTTTGTGGCAGGAAGAATAGCCACT" +
      "AAATGGGGCGAAAAAACGGCAGTACTGCTCGGATTTATTGCAGATAGTAGTGCATTTGCCTTTTTAGCGTTTATATCTGAAGGTTGGTTA" +
      "GTTTTCCCTGTTTTAATTTTATTGGCTGGTGGTGGGATCGCTTTACCTGCATTACAGGGAGTGATGTCTATCCAAACAAAGAGTCATCAG" +
      "CAAGGTGCTTTACAGGGATTATTGGTGAGCCTTACCAATGCAACCGGTGTTATTGGCCCATTACTGTTTGCTGTTATTTATAATCATTCA" +
      "CTACCAATTTGGGATGGCTGGATTTGGATTATTGGTTTAGCGTTTTACTGTATTATTATCCTGCTATCGATGACCTTCATGTTAACCCCT" +
      "CAAGCTCAGGGGAGTAAACAGGAGACAAGTGCTTAG",
    description: "Tetracycline efflux pump TetA, Tn10 class B, complete CDS; GenBank AP000342.1 41538..42743.",
  },
  {
    name: "T7 tag",
    type: "misc_feature",
    sequence: "ATGGCTAGCATGACTGGTGGACAGCAAATGGGT",
    description:
      "Peptide tag signature (not a complete CDS), 33 nt, T7 gene 10 leader (T7 tag), encoding MASMTGGQQMG; GenBank NC_001604.1 22967..22999.",
  },
  {
    name: "S tag",
    type: "misc_feature",
    sequence: "AAAGAAACCGCTGCTGCTAAATTCGAACGCCAGCACATGGACAGC",
    description:
      "Peptide tag signature (not a complete CDS), 45 nt, RNase A S-peptide (S tag), encoding KETAAAKFERQHMDS; GenBank PZ730019.1 complement(356..400).",
  },
];

/**
 * Scan a plasmid sequence for all exact matches from the feature library.
 * Checks both the forward sequence and its reverse complement.
 *
 * @param sequence - The full plasmid DNA sequence (uppercase).
 * @param topology - "circular" wraps the sequence for origin-spanning hits.
 * @param library  - Feature library to scan against (defaults to BUILT_IN_FEATURES).
 * @returns Array of found features with 1-based positions and strand.
 */
export function scanForFeatures(
  sequence: string,
  topology: "circular" | "linear" = "circular",
  library: LibraryFeature[] = BUILT_IN_FEATURES,
): FoundFeature[] {
  return scanForFeaturesCore(sequence, topology, library);
}

export interface ScanForFeaturesAsyncOptions {
  signal?: AbortSignal;
  yieldEvery?: number;
}

/**
 * Async/chunked variant of {@link scanForFeatures}. It returns identical
 * results, but yields between library chunks so the modal can repaint and
 * Cancel can interrupt the sync fallback path when Workers are unavailable.
 */
export async function scanForFeaturesAsync(
  sequence: string,
  topology: "circular" | "linear" = "circular",
  library: LibraryFeature[] = BUILT_IN_FEATURES,
  opts: ScanForFeaturesAsyncOptions = {},
): Promise<FoundFeature[]> {
  return scanForFeaturesCoreAsync(sequence, topology, library, opts);
}

/** Match exact features first, then DNA variants; used by worker fallbacks. */
export async function scanForFeaturesIncludingVariantsAsync(
  sequence: string,
  topology: "circular" | "linear" = "circular",
  library: LibraryFeature[] = BUILT_IN_FEATURES,
  opts: ScanForFeaturesAsyncOptions = {},
): Promise<FoundFeature[]> {
  return scanVariantsAsync(sequence, topology, library, opts);
}
