// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDate } from "./util/local-date.ts";
/**
 * sample-plasmids.ts — canonical set of synthesizable demo plasmids.
 *
 * This module lets the `molbio:create-plasmid-from-sample` command offer
 * ready-to-render constructs (pET28a-GFP, pET28a-mCherry, pcDNA3-GFP). The
 * notes it creates claim `molbio-has-sequence: true` and carry an embedded
 * `\`\`\`plasmid` codeblock, so the plasmid map renders on first open.
 *
 * Design constraints:
 *  - The fluorescent-protein CDS is a real, public Aequorea victoria GFP /
 *    Discosoma sp. mCherry sequence. That part of each construct is
 *    deterministic and biologically accurate.
 *  - The vector backbone is *synthetic-but-plausible*: a deterministic
 *    pseudo-random ATCG fill seeded by FNV-1a so the same sample yields the
 *    same sequence across runs. We do NOT claim it as the genuine pET28a /
 *    pcDNA3.1 backbone — the goal is "plasmid map renders cleanly with
 *    sensible features", not "this is the literal commercial backbone".
 *  - Output is a `\`\`\`plasmid` codeblock string the existing
 *    parsePlasmidBlock + plasmid-view pipeline accepts as-is.
 */

const A_VICTORIA_EGFP_CDS = (
  "ATGGTGAGCAAGGGCGAGGAGCTGTTCACCGGGGTGGTGCCCATCCTGGTCGAGCTGGACGGCGACGTAAACGGCCAC" +
  "AAGTTCAGCGTGTCCGGCGAGGGCGAGGGCGATGCCACCTACGGCAAGCTGACCCTGAAGTTCATCTGCACCACCGGC" +
  "AAGCTGCCCGTGCCCTGGCCCACCCTCGTGACCACCCTGACCTACGGCGTGCAGTGCTTCAGCCGCTACCCCGACCAC" +
  "ATGAAGCAGCACGACTTCTTCAAGTCCGCCATGCCCGAAGGCTACGTCCAGGAGCGCACCATCTTCTTCAAGGACGAC" +
  "GGCAACTACAAGACCCGCGCCGAGGTGAAGTTCGAGGGCGACACCCTGGTGAACCGCATCGAGCTGAAGGGCATCGAC" +
  "TTCAAGGAGGACGGCAACATCCTGGGGCACAAGCTGGAGTACAACTACAACAGCCACAACGTCTATATCATGGCCGAC" +
  "AAGCAGAAGAACGGCATCAAGGTGAACTTCAAGATCCGCCACAACATCGAGGACGGCAGCGTGCAGCTCGCCGACCAC" +
  "TACCAGCAGAACACCCCCATCGGCGACGGCCCCGTGCTGCTGCCCGACAACCACTACCTGAGCACCCAGTCCGCCCTG" +
  "AGCAAAGACCCCAACGAGAAGCGCGATCACATGGTCCTGCTGGAGTTCGTGACCGCCGCCGGGATCACTCTCGGCATG" +
  "GACGAGCTGTACAAGTAA"
);

const D_SP_MCHERRY_CDS = (
  "ATGGTGAGCAAGGGCGAGGAGGATAACATGGCCATCATCAAGGAGTTCATGCGCTTCAAGGTGCACATGGAGGGCTCC" +
  "GTGAACGGCCACGAGTTCGAGATCGAGGGCGAGGGCGAGGGCCGCCCCTACGAGGGCACCCAGACCGCCAAGCTGAAG" +
  "GTGACCAAGGGTGGCCCCCTGCCCTTCGCCTGGGACATCCTGTCCCCTCAGTTCATGTACGGCTCCAAGGCCTACGTG" +
  "AAGCACCCCGCCGACATCCCCGACTACTTGAAGCTGTCCTTCCCCGAGGGCTTCAAGTGGGAGCGCGTGATGAACTTC" +
  "GAGGACGGCGGCGTGGTGACCGTGACCCAGGACTCCTCCCTGCAGGACGGCGAGTTCATCTACAAGGTGAAGCTGCGC" +
  "GGCACCAACTTCCCCTCCGACGGCCCCGTAATGCAGAAGAAGACCATGGGCTGGGAGGCCTCCTCCGAGCGGATGTAC" +
  "CCCGAGGACGGCGCCCTGAAGGGCGAGATCAAGCAGAGGCTGAAGCTGAAGGACGGCGGCCACTACGACGCTGAGGTC" +
  "AAGACCACCTACAAGGCCAAGAAGCCCGTGCAGCTGCCCGGCGCCTACAACGTCAACATCAAGTTGGACATCACCTCC" +
  "CACAACGAGGACTACACCATCGTGGAACAGTACGAACGCGCCGAGGGCCGCCACTCCACCGGCGGCATGGACGAGCTG" +
  "TACAAGTAA"
);

/** Deterministic pseudo-random fill so backbone bases are stable across runs. */
function fnv1a(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}
function deterministicBackbone(seed: string, length: number): string {
  const alphabet = "ATCG";
  let state = fnv1a(seed) || 1;
  let out = "";
  for (let i = 0; i < length; i++) {
    state = Math.imul(state ^ (state << 13), 0x9e3779b1) >>> 0;
    state = Math.imul(state ^ (state >>> 17), 0x85ebca6b) >>> 0;
    state = Math.imul(state ^ (state << 5), 0xc2b2ae35) >>> 0;
    out += alphabet[state & 0x03];
  }
  return out;
}

interface Strand {
  start: number;
  end: number;
  strand: "+" | "-";
  type: string;
  name: string;
}

/**
 * Picker grouping for the modal UI. Distinguishes pure cloning backbones
 * (no insert) from expression constructs and the demo lineage chain.
 */
export type SamplePlasmidGroup =
  | "Cloning vectors"
  | "Expression vectors"
  | "Yeast vectors"
  | "Mammalian vectors"
  | "Viral vectors"
  | "Lineage demo chain";

export interface SamplePlasmidSpec {
  /** Display + frontmatter id, e.g. "pET28a-GFP". */
  id: string;
  /** Short description for the picker. */
  description: string;
  /** Plasmid topology — always circular for the bundled samples. */
  topology: "circular";
  /** Total length in bp. */
  length: number;
  /**
   * Insert position (1-based start) of the fluorescent CDS within the
   * backbone. Required if `cds` is set. Ignored for `cds: null` (pure
   * backbones).
   */
  cdsStart?: number;
  /**
   * Which CDS to embed at `cdsStart`. `null` means "no fluorescent insert" —
   * used for pure backbones like pUC19 / pBR322 where the empty MCS is the
   * point.
   */
  cds: "egfp" | "mcherry" | null;
  /** Static feature annotations layered on top of the CDS. */
  features: ReadonlyArray<Strand>;
  /**
   * Picker grouping. Drives section headers in the picker modal.
   * Defaults to "Expression vectors" when omitted.
   */
  group?: SamplePlasmidGroup;
  /**
   * Parent sample ids inside this library, used to emit
   * `molbio-parent-notes` frontmatter for the lineage demo chain.
   * Each id should appear as another entry's `id`. The picker resolves
   * these to vault paths at note-creation time.
   */
  parents?: ReadonlyArray<string>;
  /**
   * Optional longer narrative line shown under the description in the
   * picker. Use to call out what's NEW relative to the parent (e.g.
   * "Adds N-terminal FLAG tag (24 bp) upstream of GFP").
   */
  lineageNote?: string;
}

// ────────────────────────────────────────────────────────────────────────────
// Lineage demo chain — coordinate-stable design notes
//
// The four chain entries (pUC19 → pUC19-lacZa-GFP → pUC19-GFP-FLAG →
// pUC19-GFP-FLAG-HA) keep the EGFP CDS anchored near position 470 across
// every generation so the maps "feel like" the same construct evolving —
// only the upstream/downstream tag region changes. Lengths grow monotonically
// as each derivative adds its 24-bp or 27-bp tag.
//
//   pUC19              2,686 bp  (lacZ-α empty MCS)
//   pUC19-lacZa-GFP    3,082 bp  (lacZ-α 324 bp → EGFP 720 bp swap, +396 bp)
//   pUC19-GFP-FLAG     3,106 bp  (+24 bp N-terminal FLAG tag)
//   pUC19-GFP-FLAG-HA  3,133 bp  (+27 bp C-terminal HA tag)
//
// EGFP cdsStart shifts across generations because the FLAG insertion pushes
// the EGFP ATG downstream by 24 bp:
//   gen 2 (pUC19-lacZa-GFP):   cdsStart = 470 (EGFP at 470..1189)
//   gen 3 (pUC19-GFP-FLAG):    cdsStart = 494 (FLAG at 470..493, EGFP at 494..1213)
//   gen 4 (pUC19-GFP-FLAG-HA): cdsStart = 494 (same as gen 3, HA at 1214..1240)
//
// Tag positions are chosen so the FLAG tag sits IMMEDIATELY upstream of
// the EGFP CDS and the HA tag sits IMMEDIATELY downstream (no overlap),
// matching how a real cloning workflow would lay them out.
//
// Strand convention: the lac promoter / lac operator are on the minus
// strand of pUC19 (canonical), and the lac-driven insert — RBS, FLAG,
// EGFP, HA — therefore also reads on the minus strand. All insert
// features use strand "-" so the transcript runs the right direction
// relative to its own promoter.
// ────────────────────────────────────────────────────────────────────────────

export const SAMPLE_PLASMIDS: ReadonlyArray<SamplePlasmidSpec> = [
  // ── Expression vectors ────────────────────────────────────────────────
  {
    id: "pET28a-GFP",
    description:
      "His-tagged GFP expression construct. T7 promoter / KanR / pBR322 ori. 6,087 bp synthetic backbone.",
    topology: "circular",
    length: 6087,
    cdsStart: 1500,
    cds: "egfp",
    group: "Expression vectors",
    features: [
      // His-tag sits IMMEDIATELY UPSTREAM of the CDS (start
      // position derived from the EGFP CDS spec.cdsStart) so the resulting
      // map shows a proper N-terminal His fusion: 6× His + linker (24 nt)
      // ends right where the CDS begins.
      { name: "T7 promoter", start: 1450, end: 1469, strand: "+", type: "promoter" },
      { name: "RBS", start: 1480, end: 1495, strand: "+", type: "misc_feature" },
      { name: "His-tag", start: 1476, end: 1499, strand: "+", type: "CDS" },
      { name: "T7 terminator", start: 2230, end: 2280, strand: "+", type: "terminator" },
      { name: "KanR", start: 3500, end: 4310, strand: "-", type: "CDS" },
      { name: "KanR promoter", start: 4311, end: 4415, strand: "-", type: "promoter" },
      { name: "ori", start: 4900, end: 5500, strand: "-", type: "rep_origin" },
      { name: "f1 ori", start: 5800, end: 6087, strand: "+", type: "rep_origin" },
    ],
  },
  {
    id: "pET28a-mCherry",
    description:
      "His-tagged mCherry construct. T7 promoter / KanR / pBR322 ori. 6,080 bp synthetic backbone.",
    topology: "circular",
    length: 6080,
    cdsStart: 1500,
    cds: "mcherry",
    group: "Expression vectors",
    features: [
      { name: "T7 promoter", start: 1450, end: 1469, strand: "+", type: "promoter" },
      { name: "RBS", start: 1480, end: 1495, strand: "+", type: "misc_feature" },
      { name: "His-tag", start: 1476, end: 1499, strand: "+", type: "CDS" },
      { name: "T7 terminator", start: 2225, end: 2275, strand: "+", type: "terminator" },
      { name: "KanR", start: 3500, end: 4310, strand: "-", type: "CDS" },
      { name: "KanR promoter", start: 4311, end: 4415, strand: "-", type: "promoter" },
      { name: "ori", start: 4900, end: 5500, strand: "-", type: "rep_origin" },
      { name: "f1 ori", start: 5800, end: 6080, strand: "+", type: "rep_origin" },
    ],
  },
  {
    id: "pcDNA3-GFP",
    description:
      "GFP for mammalian expression. CMV promoter / NeoR. KpnI/XhoI subcloning of GFP from pET28a-GFP into pcDNA3.1. 6,125 bp.",
    topology: "circular",
    length: 6125,
    cdsStart: 1100,
    cds: "egfp",
    group: "Expression vectors",
    features: [
      { name: "CMV promoter", start: 800, end: 1090, strand: "+", type: "promoter" },
      { name: "Kozak", start: 1095, end: 1100, strand: "+", type: "misc_feature" },
      { name: "BGH polyA", start: 1850, end: 2050, strand: "+", type: "polyA_signal" },
      { name: "SV40 promoter", start: 2200, end: 2400, strand: "+", type: "promoter" },
      { name: "NeoR", start: 2410, end: 3220, strand: "+", type: "CDS" },
      { name: "AmpR", start: 4400, end: 5260, strand: "-", type: "CDS" },
      { name: "ori", start: 5500, end: 6100, strand: "-", type: "rep_origin" },
    ],
  },

  // ── Cloning vectors (no insert; pure backbones) ───────────────────────
  {
    id: "pBR322",
    description:
      "Classic low-copy E. coli vector. AmpR + TetA (dual selection) / pMB1 ori. 4,361 bp. Deterministic synthetic backbone with real feature overlay — not the literal sequence.",
    topology: "circular",
    length: 4361,
    cds: null,
    group: "Cloning vectors",
    features: [
      // CDS positions and strands follow NCBI GenBank J01749.1 (tet, rop,
      // bla). The 589 bp origin ends at the record's rep_origin (2535) on the
      // complementary strand, and the 105 bp AmpR promoter abuts bla's start.
      { name: "TetA (tet)", start: 86, end: 1276, strand: "+", type: "CDS" },
      { name: "rop", start: 1915, end: 2106, strand: "+", type: "CDS" },
      { name: "ori (pMB1)", start: 2535, end: 3123, strand: "-", type: "rep_origin" },
      { name: "AmpR", start: 3293, end: 4153, strand: "-", type: "CDS" },
      { name: "AmpR promoter", start: 4154, end: 4258, strand: "-", type: "promoter" },
    ],
  },
  {
    id: "pcDNA3.1+",
    description:
      "Mammalian expression backbone. CMV promoter / multiple cloning site / BGH polyA / NeoR / AmpR. 5,428 bp empty vector. Deterministic synthetic backbone with real feature overlay — not the literal sequence.",
    topology: "circular",
    length: 5428,
    cds: null,
    group: "Cloning vectors",
    features: [
      { name: "CMV promoter", start: 209, end: 863, strand: "+", type: "promoter" },
      { name: "T7 promoter", start: 863, end: 882, strand: "+", type: "promoter" },
      { name: "MCS", start: 895, end: 1010, strand: "+", type: "misc_feature" },
      { name: "BGH polyA", start: 1018, end: 1242, strand: "+", type: "polyA_signal" },
      { name: "f1 ori", start: 1297, end: 1725, strand: "+", type: "rep_origin" },
      { name: "SV40 promoter", start: 1738, end: 2067, strand: "+", type: "promoter" },
      { name: "NeoR", start: 2136, end: 2930, strand: "+", type: "CDS" },
      { name: "SV40 polyA", start: 3104, end: 3225, strand: "+", type: "polyA_signal" },
      { name: "AmpR promoter", start: 4453, end: 4557, strand: "-", type: "promoter" },
      { name: "AmpR", start: 3592, end: 4452, strand: "-", type: "CDS" },
      { name: "ori (pUC)", start: 4728, end: 5316, strand: "-", type: "rep_origin" },
    ],
  },

  // ── Yeast vectors (Saccharomyces cerevisiae shuttle vectors) ─
  // Both carry a yeast selection marker + yeast origin (2µ for high-copy
  // or CEN/ARS for low-copy maintenance), plus an E. coli backbone (AmpR +
  // pMB1 ori) so the plasmid can be propagated in bacteria before yeast
  // transformation. The yeast promoter drives the MCS / insert; bacterial
  // selection just sits on the backbone.
  {
    id: "pYES2",
    description:
      "High-copy yeast expression vector. GAL1 inducible promoter / URA3 selection / 2µ origin / T7 promoter for in vitro transcription. AmpR for E. coli propagation. 5,856 bp. Deterministic synthetic backbone with real feature overlay — not the literal sequence.",
    topology: "circular",
    length: 5856,
    cds: null,
    group: "Yeast vectors",
    features: [
      { name: "GAL1 promoter", start: 200, end: 650, strand: "+", type: "promoter" },
      { name: "T7 promoter", start: 660, end: 679, strand: "+", type: "promoter" },
      { name: "MCS", start: 685, end: 800, strand: "+", type: "misc_feature" },
      { name: "CYC1 terminator", start: 820, end: 1080, strand: "+", type: "terminator" },
      { name: "URA3 promoter", start: 1200, end: 1410, strand: "+", type: "promoter" },
      { name: "URA3", start: 1411, end: 2214, strand: "+", type: "CDS" },
      { name: "2µ ori", start: 2400, end: 3650, strand: "+", type: "rep_origin" },
      { name: "f1 ori", start: 3700, end: 4150, strand: "+", type: "rep_origin" },
      { name: "AmpR promoter", start: 4250, end: 4354, strand: "-", type: "promoter" },
      { name: "AmpR", start: 4355, end: 5215, strand: "-", type: "CDS" },
      { name: "ori (pMB1)", start: 5260, end: 5856, strand: "-", type: "rep_origin" },
    ],
  },
  {
    id: "pRS416",
    description:
      "Low-copy yeast centromeric shuttle vector. URA3 selection / CEN6 / ARSH4 for stable single-copy maintenance. lacZ-α MCS for blue/white screening + AmpR / pMB1 ori for E. coli propagation. 4,898 bp. Deterministic synthetic backbone with real feature overlay — not the literal sequence.",
    topology: "circular",
    length: 4898,
    cds: null,
    group: "Yeast vectors",
    features: [
      { name: "lac promoter", start: 150, end: 180, strand: "-", type: "promoter" },
      { name: "lac operator", start: 181, end: 197, strand: "-", type: "protein_bind" },
      { name: "MCS", start: 200, end: 320, strand: "+", type: "misc_feature" },
      { name: "lacZ-α", start: 198, end: 510, strand: "-", type: "CDS" },
      { name: "f1 ori", start: 560, end: 1015, strand: "+", type: "rep_origin" },
      { name: "URA3 promoter", start: 1100, end: 1310, strand: "+", type: "promoter" },
      { name: "URA3", start: 1311, end: 2114, strand: "+", type: "CDS" },
      { name: "CEN6", start: 2200, end: 2317, strand: "+", type: "misc_feature" },
      { name: "ARSH4", start: 2318, end: 2517, strand: "+", type: "rep_origin" },
      { name: "AmpR promoter", start: 2900, end: 3004, strand: "-", type: "promoter" },
      { name: "AmpR", start: 3005, end: 3865, strand: "-", type: "CDS" },
      { name: "ori (pMB1)", start: 4100, end: 4688, strand: "-", type: "rep_origin" },
    ],
  },

  // ── Mammalian vectors ────────────────────────────────────────
  // Both encode an EGFP reporter under a strong constitutive mammalian
  // promoter (CMV or CAG). The fluorescent CDS is part of the vector
  // itself — set cds: "egfp" with cdsStart so the bundled EGFP sequence
  // is spliced in deterministically. Selection is via NeoR for
  // pEGFP-N1 or AmpR-only for pCAG-GFP. AmpR is bacterial — for prop.
  {
    id: "pEGFP-N1",
    description:
      "Classic mammalian EGFP reporter. CMV promoter / EGFP / SV40 polyA / NeoR for G418 selection. AmpR for E. coli propagation. 4,733 bp. Deterministic synthetic backbone with real feature overlay — not the literal sequence.",
    topology: "circular",
    length: 4733,
    // EGFP sits at 700..1419 (720 bp), immediately downstream of the CMV
    // promoter (ends ~690) + Kozak (695..700). Reads on the plus strand
    // to match the CMV promoter that drives it.
    cdsStart: 700,
    cds: "egfp",
    group: "Mammalian vectors",
    features: [
      { name: "CMV promoter", start: 80, end: 689, strand: "+", type: "promoter" },
      { name: "Kozak", start: 695, end: 700, strand: "+", type: "misc_feature" },
      { name: "SV40 polyA", start: 1430, end: 1650, strand: "+", type: "polyA_signal" },
      { name: "SV40 promoter", start: 1700, end: 2030, strand: "+", type: "promoter" },
      { name: "NeoR", start: 2050, end: 2844, strand: "+", type: "CDS" },
      { name: "HSV TK polyA", start: 2900, end: 3100, strand: "+", type: "polyA_signal" },
      { name: "AmpR promoter", start: 3700, end: 3804, strand: "-", type: "promoter" },
      { name: "AmpR", start: 3805, end: 4665, strand: "-", type: "CDS" },
      { name: "f1 ori", start: 4700, end: 4733, strand: "+", type: "rep_origin" },
    ],
  },
  {
    id: "pCAG-GFP",
    description:
      "Strong constitutive mammalian EGFP under CAG promoter (CMV enhancer + chicken β-actin + rabbit β-globin intron). WPRE for enhanced expression + bGH polyA. AmpR for E. coli propagation. 5,400 bp. Deterministic synthetic backbone with real feature overlay — not the literal sequence.",
    topology: "circular",
    length: 5400,
    // EGFP at 1750..2469 — downstream of the long CAG promoter (~1700 bp
    // for CMV enhancer + chicken β-actin + rabbit β-globin intron). Plus
    // strand to match the CAG promoter driving it.
    cdsStart: 1750,
    cds: "egfp",
    group: "Mammalian vectors",
    features: [
      { name: "CMV enhancer", start: 50, end: 430, strand: "+", type: "enhancer" },
      { name: "chicken β-actin promoter", start: 431, end: 700, strand: "+", type: "promoter" },
      { name: "β-globin intron", start: 701, end: 1735, strand: "+", type: "intron" },
      { name: "Kozak", start: 1744, end: 1750, strand: "+", type: "misc_feature" },
      { name: "WPRE", start: 2480, end: 3070, strand: "+", type: "misc_feature" },
      { name: "bGH polyA", start: 3100, end: 3325, strand: "+", type: "polyA_signal" },
      { name: "AmpR promoter", start: 4350, end: 4454, strand: "-", type: "promoter" },
      { name: "AmpR", start: 4455, end: 5315, strand: "-", type: "CDS" },
      { name: "ori (pMB1)", start: 5316, end: 5400, strand: "-", type: "rep_origin" },
    ],
  },

  // ── Viral vectors (AAV + lentivirus packaging plasmids) ──────
  // These are E. coli-propagatable plasmids that, when delivered to a
  // packaging-competent cell line, produce infectious viral particles.
  // The viral elements (ITRs for AAV; LTRs / psi / RRE / cPPT / WPRE for
  // lentivirus) define the transfer cassette; AmpR + pMB1 ori support
  // E. coli prop.
  {
    id: "pAAV-CAG-GFP",
    description:
      "AAV transfer plasmid. Flanking AAV2 ITRs / CAG promoter / EGFP / WPRE / bGH polyA. AmpR for E. coli propagation. Co-transfect with Rep/Cap and helper for AAV production. 5,800 bp. Deterministic synthetic backbone with real feature overlay — not the literal sequence.",
    topology: "circular",
    length: 5800,
    // EGFP at 1900..2619, downstream of CAG inside the AAV ITR cassette.
    // Plus strand to match the CAG promoter driving it.
    cdsStart: 1900,
    cds: "egfp",
    group: "Viral vectors",
    features: [
      { name: "5' ITR", start: 50, end: 195, strand: "+", type: "repeat_region" },
      { name: "CMV enhancer", start: 220, end: 600, strand: "+", type: "enhancer" },
      { name: "chicken β-actin promoter", start: 601, end: 870, strand: "+", type: "promoter" },
      { name: "β-globin intron", start: 871, end: 1885, strand: "+", type: "intron" },
      { name: "Kozak", start: 1894, end: 1900, strand: "+", type: "misc_feature" },
      { name: "WPRE", start: 2630, end: 3220, strand: "+", type: "misc_feature" },
      { name: "bGH polyA", start: 3250, end: 3475, strand: "+", type: "polyA_signal" },
      { name: "3' ITR", start: 3500, end: 3645, strand: "+", type: "repeat_region" },
      { name: "AmpR promoter", start: 4350, end: 4454, strand: "-", type: "promoter" },
      { name: "AmpR", start: 4455, end: 5315, strand: "-", type: "CDS" },
      { name: "ori (pMB1)", start: 5316, end: 5800, strand: "-", type: "rep_origin" },
    ],
  },
  {
    id: "pLenti-CMV-Puro",
    description:
      "3rd-gen lentiviral transfer vector. 5' LTR / psi / RRE / cPPT / CMV / MCS / WPRE / 3' SIN-LTR. Puromycin selection in mammalian cells. AmpR for E. coli propagation. Co-transfect with packaging + envelope plasmids to produce VSV-G pseudotyped virus. 8,500 bp. Deterministic synthetic backbone with real feature overlay — not the literal sequence.",
    topology: "circular",
    length: 8500,
    cds: null,
    group: "Viral vectors",
    features: [
      { name: "5' LTR", start: 50, end: 685, strand: "+", type: "LTR" },
      { name: "psi (Ψ)", start: 720, end: 875, strand: "+", type: "misc_feature" },
      { name: "RRE", start: 1100, end: 1330, strand: "+", type: "misc_feature" },
      { name: "cPPT", start: 1500, end: 1620, strand: "+", type: "misc_feature" },
      { name: "CMV promoter", start: 1700, end: 2310, strand: "+", type: "promoter" },
      { name: "MCS", start: 2320, end: 2440, strand: "+", type: "misc_feature" },
      { name: "PGK promoter", start: 2500, end: 3010, strand: "+", type: "promoter" },
      { name: "PuroR", start: 3020, end: 3619, strand: "+", type: "CDS" },
      { name: "WPRE", start: 3700, end: 4290, strand: "+", type: "misc_feature" },
      { name: "3' SIN-LTR", start: 4400, end: 5035, strand: "+", type: "LTR" },
      { name: "AmpR promoter", start: 6900, end: 7004, strand: "-", type: "promoter" },
      { name: "AmpR", start: 7005, end: 7865, strand: "-", type: "CDS" },
      { name: "ori (pMB1)", start: 7900, end: 8488, strand: "-", type: "rep_origin" },
    ],
  },

  // ── Lineage demo chain (4 generations, parent → child → grandchild …) ─
  {
    id: "pUC19",
    description:
      "High-copy E. coli cloning vector. AmpR / lacZ-α MCS / pMB1 ori. 2,686 bp empty workhorse. Deterministic synthetic backbone with real feature overlay — not the literal sequence.",
    topology: "circular",
    length: 2686,
    cds: null,
    group: "Lineage demo chain",
    lineageNote:
      "Root of the lineage chain. Empty pUC19 — the next generation drops GFP into the lacZ-α reading frame.",
    features: [
      { name: "lac promoter", start: 412, end: 442, strand: "-", type: "promoter" },
      { name: "lac operator", start: 443, end: 459, strand: "-", type: "protein_bind" },
      { name: "MCS", start: 396, end: 454, strand: "+", type: "misc_feature" },
      { name: "lacZ-α", start: 146, end: 469, strand: "-", type: "CDS" },
      { name: "AmpR", start: 1626, end: 2486, strand: "-", type: "CDS" },
      { name: "AmpR promoter", start: 2487, end: 2591, strand: "-", type: "promoter" },
      { name: "ori (pMB1)", start: 867, end: 1455, strand: "-", type: "rep_origin" },
    ],
  },
  {
    id: "pUC19-lacZa-GFP",
    description:
      "GFP under lac promoter — pUC19 with lacZ-α (324 bp) swapped for EGFP (720 bp) via EcoRI/HindIII into the MCS. 3,082 bp (+396 bp net insert).",
    topology: "circular",
    length: 3082,
    // EGFP (720 bp) sits at 470..1189, immediately downstream of the lac
    // operator (which still ends at 459) — a clean lac-driven fluorescent
    // reporter swap. EGFP reads on the minus strand to match the lac
    // promoter / operator that drive its transcription.
    cdsStart: 470,
    cds: "egfp",
    group: "Lineage demo chain",
    parents: ["pUC19"],
    lineageNote:
      "Change vs. pUC19: lacZ-α (324 bp) replaced by EGFP (720 bp). Same lac promoter / MCS / AmpR / ori backbone, +396 bp net.",
    features: [
      { name: "lac promoter", start: 412, end: 442, strand: "-", type: "promoter" },
      { name: "lac operator", start: 443, end: 459, strand: "-", type: "protein_bind" },
      { name: "RBS", start: 461, end: 468, strand: "-", type: "misc_feature" },
      { name: "AmpR", start: 2022, end: 2882, strand: "-", type: "CDS" },
      { name: "AmpR promoter", start: 2883, end: 2987, strand: "-", type: "promoter" },
      { name: "ori (pMB1)", start: 1263, end: 1851, strand: "-", type: "rep_origin" },
    ],
  },
  {
    id: "pUC19-GFP-FLAG",
    description:
      "N-terminal FLAG-tagged GFP under lac promoter. Adds DYKDDDDK epitope (24 bp) immediately upstream of GFP. 3,106 bp.",
    topology: "circular",
    length: 3106,
    // FLAG tag is inserted 24 bp UPSTREAM of EGFP. EGFP now starts at 494
    // (470 + 24) so the FLAG-EGFP fusion is in-frame and the FLAG epitope
    // sits at 470..493. FLAG + EGFP read on the minus strand to match the
    // lac promoter / operator that drive transcription.
    cdsStart: 494,
    cds: "egfp",
    group: "Lineage demo chain",
    parents: ["pUC19-lacZa-GFP"],
    lineageNote:
      "Change vs. pUC19-lacZa-GFP: adds N-terminal FLAG tag (DYKDDDDK, 24 bp) upstream of EGFP via overlapping-primer insertion at the EGFP start codon.",
    features: [
      { name: "lac promoter", start: 412, end: 442, strand: "-", type: "promoter" },
      { name: "lac operator", start: 443, end: 459, strand: "-", type: "protein_bind" },
      { name: "RBS", start: 461, end: 468, strand: "-", type: "misc_feature" },
      { name: "FLAG-tag", start: 470, end: 493, strand: "-", type: "CDS" },
      { name: "AmpR", start: 2046, end: 2906, strand: "-", type: "CDS" },
      { name: "AmpR promoter", start: 2907, end: 3011, strand: "-", type: "promoter" },
      { name: "ori (pMB1)", start: 1287, end: 1875, strand: "-", type: "rep_origin" },
    ],
  },
  {
    id: "pUC19-GFP-FLAG-HA",
    description:
      "Dual epitope: N-terminal FLAG, C-terminal HA. Adds YPYDVPDYA tag (27 bp) downstream of GFP. 3,133 bp.",
    topology: "circular",
    length: 3133,
    // FLAG tag still at 470..493, EGFP at 494..1213, HA tag at 1214..1240
    // (27 bp). Stop codon is now in the HA tag — the EGFP stop is read
    // through (no longer terminal). In practice you'd mutate the EGFP TAA
    // out, then add fresh TAA after HA, but the demo focuses on coords.
    // FLAG + EGFP + HA all read on the minus strand to match the lac
    // promoter / operator that drive transcription.
    cdsStart: 494,
    cds: "egfp",
    group: "Lineage demo chain",
    parents: ["pUC19-GFP-FLAG"],
    lineageNote:
      "Change vs. pUC19-GFP-FLAG: adds C-terminal HA tag (YPYDVPDYA, 27 bp) immediately downstream of EGFP. Dual-epitope construct for Western-blot validation.",
    features: [
      { name: "lac promoter", start: 412, end: 442, strand: "-", type: "promoter" },
      { name: "lac operator", start: 443, end: 459, strand: "-", type: "protein_bind" },
      { name: "RBS", start: 461, end: 468, strand: "-", type: "misc_feature" },
      { name: "FLAG-tag", start: 470, end: 493, strand: "-", type: "CDS" },
      { name: "HA-tag", start: 1214, end: 1240, strand: "-", type: "CDS" },
      { name: "AmpR", start: 2073, end: 2933, strand: "-", type: "CDS" },
      { name: "AmpR promoter", start: 2934, end: 3038, strand: "-", type: "promoter" },
      { name: "ori (pMB1)", start: 1314, end: 1902, strand: "-", type: "rep_origin" },
    ],
  },
];

/** Resolve the embedded CDS bases by id, or null for pure-backbone samples. */
function cdsBases(spec: SamplePlasmidSpec): string | null {
  if (spec.cds == null) return null;
  return spec.cds === "egfp" ? A_VICTORIA_EGFP_CDS : D_SP_MCHERRY_CDS;
}

/**
 * Render a sample plasmid into a `\`\`\`plasmid` codeblock string. The
 * codeblock is parsed by `parsePlasmidBlock` exactly as a hand-authored note
 * would be, so all downstream views (map, restriction digest, primers,
 * inventory) work without any seam.
 *
 * For pure-backbone samples (cds == null) the sequence is the deterministic
 * FNV-1a fill end-to-end — no CDS splice — and only the spec.features list
 * is rendered.
 */
export function renderSamplePlasmidCodeblock(spec: SamplePlasmidSpec): string {
  const cds = cdsBases(spec);
  const backbone = deterministicBackbone(spec.id, spec.length);
  let sequence: string;
  const extraFeatures: Strand[] = [];
  if (cds != null) {
    if (spec.cdsStart == null) {
      throw new Error(`Sample ${spec.id}: cdsStart is required when cds is set`);
    }
    if (spec.cdsStart + cds.length - 1 > spec.length) {
      throw new Error(
        `Sample ${spec.id}: CDS at ${spec.cdsStart} (${cds.length} bp) overruns plasmid length ${spec.length}`,
      );
    }
    sequence =
      backbone.slice(0, spec.cdsStart - 1) + cds + backbone.slice(spec.cdsStart - 1 + cds.length);
    const cdsName = spec.cds === "egfp" ? "EGFP" : "mCherry";
    const cdsEnd = spec.cdsStart + cds.length - 1;
    extraFeatures.push({
      name: cdsName,
      start: spec.cdsStart,
      end: cdsEnd,
      strand: "+",
      type: "CDS",
    });
  } else {
    sequence = backbone;
  }

  // Wrap the sequence at 70 chars/line for readable YAML.
  const wrapped = sequence
    .match(/.{1,70}/g)!
    .map((line) => `  ${line}`)
    .join("\n");

  const allFeatures = [...spec.features, ...extraFeatures].sort((a, b) => a.start - b.start);
  const featureLines = allFeatures
    .map(
      (f) =>
        `  - { name: ${f.name}, start: ${f.start}, end: ${f.end}, strand: ${f.strand}, type: ${f.type} }`,
    )
    .join("\n");

  return [
    "```plasmid",
    `name: ${spec.id}`,
    `length: ${spec.length}`,
    `topology: ${spec.topology}`,
    "sequence: |",
    wrapped,
    "features:",
    featureLines,
    "```",
  ].join("\n");
}

/** Build a sample note with only stable identity and actual lineage fields. */
export function buildSamplePlasmidNote(
  spec: SamplePlasmidSpec,
  options: { targetPath: string; created?: string },
): string {
  const folder = options.targetPath.includes("/")
    ? options.targetPath.slice(0, options.targetPath.lastIndexOf("/"))
    : "";
  const parentLinks = (spec.parents ?? []).map((parentId) =>
    folder ? `[[${folder}/${parentId}]]` : `[[${parentId}]]`,
  );
  const frontmatter = [
    "---",
    `molbio_id: ${JSON.stringify(spec.id)}`,
    "molbio-kind: plasmid",
    `length: ${spec.length}`,
    `topology: ${spec.topology}`,
    "has-sequence: true",
    "cssclasses:",
    "  - molbio-workbench-note",
    `created: ${options.created ?? localDate()}`,
    ...(parentLinks.length > 0 ? [
      "molbio-parent-notes:",
      ...parentLinks.map((link) => `  - ${JSON.stringify(link)}`),
      "molbio-derived-from:",
      ...parentLinks.map((link) => `  - ${JSON.stringify(link)}`),
    ] : []),
    "tags:",
    "  - sample",
    "---",
    "",
  ];
  const bodyLines = [
    `# ${spec.id}`,
    "",
    `Sample ${spec.id} — ${spec.description}`,
    "",
  ];
  if (spec.lineageNote) bodyLines.push(`> **Lineage:** ${spec.lineageNote}`, "");
  if (parentLinks.length > 0) {
    const parentNames = (spec.parents ?? [])
      .map((id) => `[[${folder ? `${folder}/${id}` : id}|${id}]]`)
      .join(", ");
    bodyLines.push(`> **Parent:** ${parentNames}`, "");
  }
  bodyLines.push(
    "Open this note to render the plasmid map. Run **MolBio: Digest: Restriction digest…** to see restriction sites, or **MolBio: Cloning: Design primers…** to target a feature.",
    "",
    renderSamplePlasmidCodeblock(spec),
    "",
  );
  return [...frontmatter, ...bodyLines].join("\n");
}

/** Lookup helper for callers that have the id. */
export function getSamplePlasmid(id: string): SamplePlasmidSpec | null {
  return SAMPLE_PLASMIDS.find((s) => s.id === id) ?? null;
}
