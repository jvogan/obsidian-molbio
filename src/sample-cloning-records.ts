import { clipFeaturesToDigestFragment } from "./plasmid/fragment-features";
import { assembleFragments, type AssemblyFragment } from "./plasmid/gibson";
import { designGibsonOverlapPrimers } from "./plasmid/primer-tails";
import { buildWorkbenchPlasmidNote } from "./plasmid/workbench-note";
import type { Plasmid } from "./plasmid/types";
import { buildPlateMap, exportPlateMapCsv } from "./plate-map";
import {
  SAMPLE_SANGER_FWD_FILENAME,
  SAMPLE_SANGER_FWD_SAMPLE_NAME,
  SAMPLE_SANGER_REV_FILENAME,
  SAMPLE_SANGER_REV_SAMPLE_NAME,
} from "./plasmid/sample-sanger-ab1";
import { GFP_FRAGMENT_SAMPLE, PET28A_SAMPLE } from "./sample-vector-records";
import { designGibsonAssemblyPrimerPlan } from "./view/gibson-utils";

export interface SampleAssembledConstructInput {
  petPath: string;
  gfpPath: string;
  projectPath: string;
  protocolPath: string;
  articlePath: string;
  createdDate: string;
  molbioId: string;
  aliases?: string[];
}

/**
 * Assemble pET-28a(+)-EGFP using the real Gibson engine:
 * - Backbone: pET-28a(+) circular wraparound 204..157 (5,323 bp), preserving the
 *   T7 promoter, lac operator, N-terminal 6xHis + thrombin + T7 tag, and
 *   C-terminal 6xHis without clipping any annotated feature.
 * - Insert: EGFP CDS (GFP coding fragment 13..732, 720 bp), reverse-complemented
 *   onto the complementary strand to match Novagen's pET-28a(+) T7 orientation.
 * - Result: 6,043 bp circular construct encoding a 271 aa in-frame N-terminal
 *   6xHis-thrombin-T7-EGFP fusion with two 20 bp homology junctions.
 */
export function buildSampleAssembledConstructNote(input: SampleAssembledConstructInput): string {
  const backboneStart = 204;
  const backboneEnd = 157;
  const backboneSeq = PET28A_SAMPLE.sequence.slice(backboneStart - 1) + PET28A_SAMPLE.sequence.slice(0, backboneEnd);
  const backboneFeatures = clipFeaturesToDigestFragment(
    PET28A_SAMPLE.features,
    {
      start: backboneStart,
      end: backboneEnd,
      length: backboneSeq.length,
      topology: "linear",
      sequence: backboneSeq,
      endEnzymes: { fivePrime: null, threePrime: null },
      endDetails: { fivePrime: null, threePrime: null },
    },
    PET28A_SAMPLE.length,
  ).map((feature) => ({ ...feature }));

  const insertStart = 13;
  const insertEnd = 732;
  const insertSenseSeq = GFP_FRAGMENT_SAMPLE.sequence.slice(insertStart - 1, insertEnd);
  const insertFeatures = clipFeaturesToDigestFragment(
    GFP_FRAGMENT_SAMPLE.features,
    {
      start: insertStart,
      end: insertEnd,
      length: insertSenseSeq.length,
      topology: "linear",
      sequence: insertSenseSeq,
      endEnzymes: { fivePrime: null, threePrime: null },
      endDetails: { fivePrime: null, threePrime: null },
    },
    GFP_FRAGMENT_SAMPLE.length,
  ).map((feature) => ({ ...feature }));

  const designFragments: AssemblyFragment[] = [
    {
      name: "pET-28a(+) backbone",
      sequence: backboneSeq,
      features: backboneFeatures,
    },
    {
      name: "EGFP CDS",
      sequence: insertSenseSeq,
      reverseComplement: true,
      features: insertFeatures,
    },
  ];
  const overlapLength = 20;
  const plan = designGibsonAssemblyPrimerPlan(designFragments, designGibsonOverlapPrimers, {
    minOverlap: 15,
    maxOverlap: 50,
    targetOverlap: overlapLength,
    amplify: [false, true],
  });
  const insertPlan = plan[1];
  if (!insertPlan) {
    throw new Error("Sample Gibson assembly primer plan failed.");
  }

  const insertRcLength = insertSenseSeq.length;
  const insertOrientedFeatures = insertFeatures.map((feature) => ({
    ...feature,
    start: insertPlan.forwardTailLength + (insertRcLength - feature.end + 1),
    end: insertPlan.forwardTailLength + (insertRcLength - feature.start + 1),
    strand: (feature.strand === 1 ? -1 : feature.strand === -1 ? 1 : 0) as 1 | -1 | 0,
  }));

  const assembly = assembleFragments(
    [
      {
        name: "pET-28a(+) backbone",
        sequence: backboneSeq,
        features: backboneFeatures,
      },
      {
        name: "EGFP CDS",
        sequence: insertPlan.expectedPcrProduct,
        features: insertOrientedFeatures,
      },
    ],
    { minOverlap: 15, maxOverlap: 50 },
  );
  if (!assembly.ok || !assembly.plasmid) {
    throw new Error(`Sample Gibson assembly failed: ${assembly.error ?? "unknown error"}`);
  }

  const product: Plasmid = {
    ...assembly.plasmid,
    id: input.molbioId,
    name: "pET-28a(+)-EGFP",
    features: assembly.plasmid.features.map((feature) => ({ ...feature })),
  };

  const parts = [
    {
      id: "part-1",
      name: "pET-28a(+) backbone",
      role: "backbone",
      length: backboneSeq.length,
      strand: 1,
      productStart: 1,
      productEnd: backboneSeq.length,
      sourcePath: input.petPath,
    },
    {
      id: "part-2",
      name: "EGFP CDS",
      role: "insert",
      length: insertSenseSeq.length,
      strand: -1,
      productStart: backboneSeq.length + 1,
      productEnd: backboneSeq.length + insertSenseSeq.length,
      sourcePath: input.gfpPath,
    },
  ];
  const junctions = assembly.junctions.map((junction, index) => ({
    from: index,
    to: (index + 1) % 2,
    kind: "overlap",
    overlap: junction.overlapSequence,
    overlapLength: junction.overlapLength,
    ...(junction.tm != null ? { tm: Number(junction.tm.toFixed(1)) } : {}),
    ok: true,
  }));

  const parentLinks = [`[[${input.petPath}]]`, `[[${input.gfpPath}]]`];
  const baseNote = buildWorkbenchPlasmidNote(product, {
    mode: "created",
    source: "gibson-assembly",
    metadataMode: "rich",
    timestamp: input.createdDate,
    sourceNoteName: input.petPath,
    parentNoteNames: [input.petPath, input.gfpPath],
    extraFrontmatter: {
      ...(input.aliases?.length ? { aliases: input.aliases } : {}),
      project: `[[${input.projectPath}]]`,
      "molbio-operation-inputs": parentLinks,
      "assembly-parts": parts,
      "assembly-junctions": junctions,
      tags: ["sample", "plasmid"],
    },
    aboutNotes: [
      "Gibson assembly of 2 fragments: pET-28a(+) backbone (204..157, 5,323 bp) joined with reverse-complemented EGFP CDS (13..732, 720 bp) using 20 bp homology overlaps.",
      `Encodes an in-frame 271 aa N-terminal 6xHis-thrombin-T7-EGFP fusion under the T7 promoter. In a local MolBio vault, open **Cloning → Graphical** to inspect the recorded parts and junctions, or follow [[${input.protocolPath}|Gibson Assembly Protocol]] and [[${input.articlePath}|Gibson 2009 Assembly Paper]].`,
    ],
  });

  const parentSection = [
    "",
    "## Parent notes",
    "",
    "Assembled from 2 parent notes:",
    "",
    `- [[${input.petPath}]]`,
    `- [[${input.gfpPath}]]`,
    "",
    "## Assembly Primers",
    "",
    `- Forward — EGFP_gibson_F: \`${insertPlan.forwardPrimer}\``,
    `- Reverse — EGFP_gibson_R: \`${insertPlan.reversePrimer}\``,
    "",
  ].join("\n");

  const marker = "\n<!-- molbio:cloning-provenance:start -->";
  const markerAt = baseNote.indexOf(marker);
  if (markerAt >= 0) {
    return `${baseNote.slice(0, markerAt).trimEnd()}\n${parentSection}${baseNote.slice(markerAt + 1)}`;
  }
  return `${baseNote.trimEnd()}\n${parentSection}`;
}

export interface SampleFluorescentProteinMsaInput {
  proteinPath: string;
  molbioId: string;
}

/**
 * Five verified public fluorescent proteins (UniProt P42212 wtGFP; NCBI AAB02574.1
 * EGFP, AAX29988.1 ECFP, BDF92686.1 EYFP, AAV52164.1 mCherry), aligned with
 * MolBio's built-in BLOSUM62 progressive aligner alongside a derived column-distance
 * Newick block so Compare trees works immediately on the same five leaves.
 */
export function buildSampleFluorescentProteinMsaNote(input: SampleFluorescentProteinMsaInput): string {
  return [
    "---",
    `molbio_id: ${JSON.stringify(input.molbioId)}`,
    "molbio-kind: alignment",
    "molbio-operation: msa",
    "molbio-review-status: open",
    "molbio-alphabet: protein",
    "molbio-sequence-count: 5",
    "molbio-alignment-columns: 244",
    "molbio-source-notes:",
    `  - ${JSON.stringify(`[[${input.proteinPath}]]`)}`,
    "tags:",
    "  - molbio",
    "  - msa",
    "  - protein",
    "  - sample",
    "---",
    "",
    "# Fluorescent Protein MSA",
    "",
    `Multiple sequence alignment of five public fluorescent proteins spanning *Aequorea victoria* GFP spectral variants and the *Discosoma* coral outgroup mCherry, linked to [[${input.proteinPath}|05 - GFP Protein]]:`,
    "",
    "- `wtGFP` — wild-type *Aequorea victoria* GFP (UniProt `P42212`, 238 aa, chromophore tripeptide `SYG`, motif `FSYG`)",
    "- `EGFP` — enhanced GFP (NCBI `AAB02574.1`, 239 aa, `+Val1a`, `F64L`, `S65T` → chromophore `TYG`, motif `LTYG`)",
    "- `ECFP` — enhanced cyan FP (NCBI `AAX29988.1`, 239 aa, `F64L`, `S65T`, `Y66W` → chromophore `TWG`, motif `LTWG`)",
    "- `EYFP` — enhanced yellow FP (NCBI `BDF92686.1`, 239 aa, `S65G`, `V68L`, `S72A`, `T203Y` → chromophore `GYG`, motif `FGYG`)",
    "- `mCherry` — monomeric red FP (NCBI `AAV52164.1`, 236 aa, coral outgroup, chromophore tripeptide `MYG`, motif `FMYG`)",
    "",
    "The chromophore-forming tripeptide (`SYG`/`TYG`/`TWG`/`GYG`/`MYG`) aligns at columns 71–73 across all five sequences, preceded by position 64 (including `F64L`) at column 70.",
    "",
    "```molbio-msa",
    'title: "Fluorescent Protein MSA"',
    'alphabet: "protein"',
    'newick: "(((EYFP:0.0126,wtGFP:0.0126):0.0010,(ECFP:0.0084,EGFP:0.0084):0.0052):0.3389,mCherry:0.3525):0.0000;"',
    "treeMetadata:",
    '  kind: "guide"',
    '  method: "UPGMA"',
    '  source: "guide"',
    '  distanceMetric: "pairwise-alignment-identity"',
    "  warnings: []",
    "alignedFasta: |",
    "  >wtGFP",
    "  M-SKGEE----LFTGVVPILVELDGDVNGHKFSVSGEGEGDATYGKLTLKFICT-TGKLPVPWPTLVTTFSYGVQCFSRYPDHMKQHDFFKSAMPEGYVQERTIFFKDDGNYKTRAEVKFEGDTLVNRIELKGIDFKEDGNILGHKLEYNYNSHNVYIMADKQKNGIKVNFKIRHNIEDGSVQLADHYQQNTPIGDGPVLLPDNHYLSTQSALSKDPNEKRDHMVLLEFVTAAGITHGMDELYK",
    "  >EGFP",
    "  MVSKGEE----LFTGVVPILVELDGDVNGHKFSVSGEGEGDATYGKLTLKFICT-TGKLPVPWPTLVTTLTYGVQCFSRYPDHMKQHDFFKSAMPEGYVQERTIFFKDDGNYKTRAEVKFEGDTLVNRIELKGIDFKEDGNILGHKLEYNYNSHNVYIMADKQKNGIKVNFKIRHNIEDGSVQLADHYQQNTPIGDGPVLLPDNHYLSTQSALSKDPNEKRDHMVLLEFVTAAGITLGMDELYK",
    "  >ECFP",
    "  MVSKGEE----LFTGVVPILVELDGDVNGHKFSVSGEGEGDATYGKLTLKFICT-TGKLPVPWPTLVTTLTWGVQCFSRYPDHMKQHDFFKSAMPEGYVQERTIFFKDDGNYKTRAEVKFEGDTLVNRIELKGIDFKEDGNILGHKLEYNYISHNVYITADKQKNGIKANFKIRHNIEDGSVQLADHYQQNTPIGDGPVLLPDNHYLSTQSALSKDPNEKRDHMVLLEFVTAAGITLGMDELYK",
    "  >EYFP",
    "  MVSKGEE----LFTGVVPILVELDGDVNGHKFSVSGEGEGDATYGKLTLKFICT-TGKLPVPWPTLVTTFGYGLQCFARYPDHMKQHDFFKSAMPEGYVQERTIFFKDDGNYKTRAEVKFEGDTLVNRIELKGIDFKEDGNILGHKLEYNYNSHNVYIMADKQKNGIKVNFKIRHNIEDGSVQLADHYQQNTPIGDGPVLLPDNHYLSYQSALSKDPNEKRDHMVLLEFVTAAGITLGMDELYK",
    "  >mCherry",
    "  MVSKGEEDNMAIIKEFMRFKVHMEGSVNGHEFEIEGEGEGRPYEGTQTAKLKVTKGGPLPFAWDILSPQFMYGSKAYVKHP--ADIPDYLKLSFPEGFKWERVMNFEDGGVVTVTQDSSLQDGEFIYKVKLRGTNFPSDGPVMQKKTMGWEASSERMYPED---GALKGEIKQRLKLKDG--GHYDAEVKTTYKAKKPVQLP-GAYNVNIKLDITSHNEDYTIVEQYERAEGRHSTGGMDELYK",
    "```",
    "",
    "## Derived Column-Distance Tree",
    "",
    "Ungapped aligned-column p-distance UPGMA tree on the same five leaves. Run **MolBio: Analyze: Compare MSA trees…** to compare this tree with the pairwise-alignment guide tree above.",
    "",
    "```newick",
    "((((wtGFP:0.0084,EGFP:0.0084):0.0031,EYFP:0.0115):0.0031,ECFP:0.0146):0.3378,mCherry:0.3525):0.0000;",
    "```",
    "",
    "## Next Actions",
    "",
    "- Open this alignment at full width to inspect ClustalX coloring, protein sequence logo, and identity matrix.",
    "- Run **MolBio: Analyze: Compare MSA trees…** to compare the guide tree against the column-distance tree above.",
    "- Run **MolBio: MSA: Align sequences…** with your own protein or DNA sequences.",
    "",
  ].join("\n");
}

export interface SampleSangerMsaInput {
  samplePlasmidPath: string;
  forwardTracePath: string;
  reverseTracePath: string;
  molbioId: string;
}

/**
 * Ready-to-review Sanger verification sample over pUC19 MCS (233..289) using two
 * deterministically synthesized ABIF chromatograms. Ships without a pre-saved
 * verification verdict so pUC19 remains honestly unverified until reviewed.
 */
export function buildSampleSangerMsaNote(input: SampleSangerMsaInput): string {
  return [
    "---",
    `molbio_id: ${JSON.stringify(input.molbioId)}`,
    "molbio-kind: alignment",
    "molbio-operation: sanger-msa",
    "molbio-review-status: open",
    `built_against: ${JSON.stringify(`[[${input.samplePlasmidPath}]]`)}`,
    "molbio-source-notes:",
    `  - ${JSON.stringify(`[[${input.samplePlasmidPath}]]`)}`,
    "tags:",
    "  - molbio",
    "  - sanger",
    "  - alignment",
    "  - sample",
    "---",
    "",
    "# pUC19 MCS Sanger Review",
    "",
    "> [!info] Synthetic demonstration traces",
    `> Both \`.ab1\` chromatograms (\`${input.forwardTracePath}\` and \`${input.reverseTracePath}\`) are deterministically synthesized from [[${input.samplePlasmidPath}|pUC19]] (GenBank M77789.2) bases 201..400 (+) and 221..420 (−) to demonstrate chromatogram inspection and alignment over the MCS (233–289). They carry synthetic provenance metadata, render as simulated traces, and are intentionally excluded from measured verification evidence.`,
    "",
    "```molbio-sanger-msa",
    'blockId: "mbs_sample_puc19_sanger"',
    `template: ${JSON.stringify(input.samplePlasmidPath)}`,
    "reads:",
    '  - id: "pUC19_M13rev_fwd"',
    `    file: ${JSON.stringify(input.forwardTracePath)}`,
    `    name: ${JSON.stringify(SAMPLE_SANGER_FWD_SAMPLE_NAME)}`,
    '  - id: "pUC19_lacZa_rev"',
    `    file: ${JSON.stringify(input.reverseTracePath)}`,
    `    name: ${JSON.stringify(SAMPLE_SANGER_REV_SAMPLE_NAME)}`,
    "options:",
    "  showTraces: true",
    "  showFeatures: true",
    "  showTranslation: true",
    "  translationFrame: 3",
    "  autoTrim: true",
    "  qualityThreshold: 20",
    "  autoOrient: true",
    "  showConsensus: true",
    "  showAssembly: true",
    "```",
    "",
    "## Next Actions",
    "",
    "- Inspect the 2× bidirectional simulated chromatogram coverage spanning bases 221..400 and the complete `MCS` feature (233..289) in reading frame +3 (`lacZ-α`).",
    "- Open the verification review panel to see MolBio withhold verification on simulated traces until measured sequencing reads are aligned.",
    "- Run **MolBio: Analyze: Build Sanger MSA…** with your own `.ab1` or `.abi` sequencing files.",
    "",
  ].join("\n");
}

export interface SampleProtocolInput {
  projectPath: string;
  petPath: string;
  gfpPath: string;
  assembledPath: string;
  articlePath: string;
  plateCsvPath: string;
  createdDate: string;
  molbioId: string;
}

const GIBSON_2009_AUTHORS = [
  "Daniel G. Gibson",
  "Lei Young",
  "Ray-Yuan Chuang",
  "J. Craig Venter",
  "Clyde A. Hutchison III",
  "Hamilton O. Smith",
] as const;

function gibsonCitationYaml(): string[] {
  return [
    "citation:",
    '  title: "Enzymatic assembly of DNA molecules up to several hundred kilobases"',
    '  doi: "10.1038/nmeth.1318"',
    '  citekey: "gibson2009"',
    "  year: 2009",
    '  journal: "Nature Methods"',
    "  authors:",
    ...GIBSON_2009_AUTHORS.map((name) => `    - name: ${JSON.stringify(name)}`),
  ];
}

/** Canonical Protocol note linked to the sample Gibson assembly, article, and colony plate CSV. */
export function buildSampleProtocolNote(input: SampleProtocolInput): string {
  return [
    "---",
    'title: "Gibson Assembly and Colony Screen Protocol"',
    'molbio-kind: "other"',
    'molbio-research-kind: "protocol"',
    'molbio-review-status: "reviewed"',
    `molbio_id: ${JSON.stringify(input.molbioId)}`,
    `project: ${JSON.stringify(`[[${input.projectPath}]]`)}`,
    `created: ${JSON.stringify(input.createdDate)}`,
    'doi: "10.1038/nmeth.1318"',
    'citekey: "gibson2009"',
    ...gibsonCitationYaml(),
    "references:",
    `  - ${JSON.stringify(`[[${input.articlePath}]]`)}`,
    "materials:",
    `  - ${JSON.stringify(`[[${input.petPath}]]`)}`,
    `  - ${JSON.stringify(`[[${input.gfpPath}]]`)}`,
    "tags:",
    "  - molbio",
    "  - sample",
    "  - protocol",
    "---",
    "",
    "# Gibson Assembly and Colony Screen Protocol",
    "",
    "## Purpose",
    "",
    `Assemble [[${input.assembledPath}|pET-28a(+)-EGFP]] from the linearized [[${input.petPath}|pET-28a(+)]] backbone and PCR-amplified [[${input.gfpPath}|EGFP CDS]] insert with 20 bp terminal homology overlaps, then track colony screening in a 96-well plate layout.`,
    "",
    "## Sources",
    "",
    `- Project: [[${input.projectPath}|Sample Project]]`,
    `- Method reference: [[${input.articlePath}|Gibson et al. (2009) Nature Methods]]`,
    `- Target construct: [[${input.assembledPath}|pET-28a(+)-EGFP]]`,
    `- Plate layout: companion file \`${input.plateCsvPath}\` in the sample folder (open with **Plate map** in a local vault)`,
    "",
    "## Inputs",
    "",
    `- Backbone: [[${input.petPath}|01 - pET28a Expression Vector]] (region 204..157, 5,323 bp)`,
    `- Insert: [[${input.gfpPath}|04 - GFP Coding Fragment]] (EGFP CDS 13..732, 720 bp plus 20 bp homology tails)`,
    "- 2× isothermal assembly master mix (T5 exonuclease, Phusion polymerase, Taq DNA ligase)",
    "",
    "## Steps",
    "",
    "1. Amplify the EGFP CDS with the 20 bp overlap primers listed in the assembled construct note and confirm a single 760 bp amplicon by agarose gel.",
    "2. Mix 50 ng linearized pET-28a(+) backbone with a 2:1 molar excess of purified EGFP amplicon in 20 µL total 1× isothermal assembly reaction.",
    "3. Incubate at 50 °C for 30 minutes, then chill on ice.",
    "4. Transform 2 µL into chemically competent *E. coli* and plate on kanamycin (50 µg/mL) agar.",
    `5. Array colonies into a 96-well layout matching \`${input.plateCsvPath}\` and confirm junctions by Sanger sequencing.`,
    "",
    "## Parameters and Calculations",
    "",
    "- Overlap length: 20 bp per junction (Tm 64.6 °C and 63.1 °C)",
    "- Expected product size: 6,043 bp circular plasmid",
    "- Expected fusion ORF: 271 aa N-terminal 6xHis-thrombin-T7-EGFP",
    "",
    "## Review",
    "",
    "- [x] Method citation and DOI recorded",
    "- [x] Source backbone and insert notes linked",
    "- [x] Expected product linked and colony plate layout documented",
    "",
  ].join("\n");
}

export interface SampleArticleInput {
  projectPath: string;
  protocolPath: string;
  assembledPath: string;
  createdDate: string;
  molbioId: string;
}

/** Canonical Article/Citation note (Gibson et al. 2009, Nature Methods) for Articles & Citations and Evidence Matrix. */
export function buildSampleArticleNote(input: SampleArticleInput): string {
  return [
    "---",
    'title: "Enzymatic assembly of DNA molecules up to several hundred kilobases"',
    'molbio-kind: "other"',
    'molbio-research-kind: "article"',
    'molbio-review-status: "reviewed"',
    `molbio_id: ${JSON.stringify(input.molbioId)}`,
    `project: ${JSON.stringify(`[[${input.projectPath}]]`)}`,
    `created: ${JSON.stringify(input.createdDate)}`,
    'doi: "10.1038/nmeth.1318"',
    'citekey: "gibson2009"',
    "year: 2009",
    'journal: "Nature Methods"',
    "authors:",
    ...GIBSON_2009_AUTHORS.map((name) => `  - ${JSON.stringify(name)}`),
    ...gibsonCitationYaml(),
    "tags:",
    "  - molbio",
    "  - sample",
    "  - article",
    "---",
    "",
    "# Enzymatic assembly of DNA molecules up to several hundred kilobases",
    "",
    "## Citation",
    "",
    "Gibson, D. G., Young, L., Chuang, R.-Y., Venter, J. C., Hutchison, C. A., & Smith, H. O. (2009). Enzymatic assembly of DNA molecules up to several hundred kilobases. *Nature Methods*, 6(5), 343–345. DOI: `10.1038/nmeth.1318`.",
    "",
    "## Why It Matters",
    "",
    "Introduces single-reaction isothermal DNA assembly (50 °C) combining 5′ exonuclease chew-back, DNA polymerase gap filling, and heat-stable DNA ligase sealing across overlapping linear fragments without introducing restriction-site scars.",
    "",
    "## Usage Links",
    "",
    `- Project: [[${input.projectPath}|Sample Project]]`,
    `- Protocol: [[${input.protocolPath}|Gibson Assembly and Colony Screen Protocol]]`,
    `- Assembled construct: [[${input.assembledPath}|pET-28a(+)-EGFP]]`,
    "",
    "## Extracted Methods and Materials",
    "",
    "- Isothermal reaction temperature: 50 °C (15–60 min for two-fragment plasmid assemblies).",
    "- Terminal homology overlaps: typically 20–40 bp with Tm ≥ 48 °C.",
    "- Enzyme trio: T5 exonuclease (5′→3′), high-fidelity DNA polymerase, and Taq DNA ligase.",
    "",
    "## Review",
    "",
    "- [x] Bibliographic citation and DOI verified",
    "- [x] Linked to downstream sample protocol and construct",
    "",
  ].join("\n");
}

export interface SamplePlateMapCsvInput {
  samplePlasmidPath: string;
  petPath: string;
  pbrPath: string;
  assembledPath: string;
  forwardTracePath: string;
}

/**
 * Valid 96-well plate map CSV linking sample constructs and one synthetic trace.
 * Leaves inventoryId blank so it adds zero stocks to Inventory.
 */
export function buildSamplePlateMapCsv(input: SamplePlateMapCsvInput): string {
  const plate = buildPlateMap({
    id: "SMP-PLATE-01",
    title: "Sample Colony Screen Plate",
    format: "96",
    wells: [
      {
        well: "A1",
        sampleId: "pUC19-wt",
        constructPath: input.samplePlasmidPath,
        tracePath: input.forwardTracePath,
        status: "complete",
        barcode: "SMP-A01",
        notes: "Control miniprep with synthetic MCS trace",
      },
      {
        well: "A2",
        sampleId: "pET28a-vec",
        constructPath: input.petPath,
        status: "complete",
        barcode: "SMP-A02",
        notes: "Backbone template",
      },
      {
        well: "A3",
        sampleId: "pBR322-ref",
        constructPath: input.pbrPath,
        status: "loaded",
        barcode: "SMP-A03",
        notes: "Reference vector",
      },
      {
        well: "B1",
        sampleId: "pET28a-EGFP-c1",
        constructPath: input.assembledPath,
        status: "complete",
        barcode: "SMP-B01",
        notes: "Colony 1 GFP+ candidate",
      },
      {
        well: "B2",
        sampleId: "pET28a-EGFP-c2",
        constructPath: input.assembledPath,
        status: "running",
        barcode: "SMP-B02",
        notes: "Colony 2 Sanger queued",
      },
      {
        well: "B3",
        sampleId: "pET28a-EGFP-c3",
        constructPath: input.assembledPath,
        status: "planned",
        barcode: "SMP-B03",
        notes: "Backup colony",
      },
      {
        well: "H12",
        sampleId: "NTC-water",
        status: "empty",
        notes: "No-template control",
      },
    ],
  });
  return exportPlateMapCsv(plate);
}

export { SAMPLE_SANGER_FWD_FILENAME, SAMPLE_SANGER_REV_FILENAME };
