// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDate } from "./util/local-date.ts";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { reverseComplement } from "./plasmid/bio.ts";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { PBR322_SAMPLE, PBR322_SOURCE, PET28A_SAMPLE, PUC19_SAMPLE, PUC19_SOURCE } from "./sample-vector-records.ts";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { createMolBioId } from "./plasmid/identity.ts";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { getSamplePlasmid as getFrozenSample, renderSamplePlasmidCodeblock as renderFrozenSample } from "./sample-plasmids.ts";
import type { Plasmid } from "./plasmid/types";
import type { SamplePlasmidSpec as FrozenSampleSpec } from "./sample-plasmids";
export type { SamplePlasmidGroup } from "./sample-plasmids";
/**
 * Live sample picker catalog. Privacy uses the frozen sample-plasmids.ts catalog.
 *
 * Reference-backed samples carry their complete sequence. Synthetic map
 * examples keep their original sequence seed while displaying a demo name.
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

type SampleFeature = FrozenSampleSpec["features"][number] & { id?: string; uniprot?: string; notes?: string };

export interface SamplePlasmidSpec extends FrozenSampleSpec {
  /** Complete bases for a reference or a preassembled example. */
  sequence?: string;
  /** Original seed for a renamed synthetic demo. */
  syntheticSeed?: string;
  features: ReadonlyArray<SampleFeature>;
}

function sampleFeatures(features: Plasmid["features"]): SampleFeature[] {
  return features.map((feature) => ({
    ...feature,
    strand: feature.strand < 0 ? "-" : "+",
  }));
}

function replaceSampleRegion(
  plasmid: Plasmid & { sequence: string },
  start: number,
  end: number,
  replacement: string,
) {
  const delta = replacement.length - (end - start + 1);
  const sequence = plasmid.sequence.slice(0, start - 1) + replacement + plasmid.sequence.slice(end);
  const features = sampleFeatures(plasmid.features)
    .filter((feature) => feature.end < start || feature.start > end)
    .map(({ id: _id, ...feature }) => ({
      ...feature,
      start: feature.start > end ? feature.start + delta : feature.start,
      end: feature.end > end ? feature.end + delta : feature.end,
    }));
  return { sequence, features };
}

const PUC19_FEATURES = sampleFeatures(PUC19_SAMPLE.features);
const LACZ_ALPHA = PUC19_SAMPLE.features.find((feature) => feature.type === "CDS" && feature.name === "lacZ-α")!;
const DEMO_GFP = "Demo-pUC19-GFP";
const DEMO_FLAG = "Demo-pUC19-GFP-FLAG";
const DEMO_HA = "Demo-pUC19-GFP-FLAG-HA";

// The insert replaces the complete lacZ-α CDS in the M77789.2 frame.
// TAG sequences encode the standard FLAG and HA epitopes.
const FLAG_TAG = "GACTACAAGGACGACGACGACAAG";
const HA_TAG = "TACCCATACGATGTTCCAGATTACGCT";

function pUC19ReporterDemo(
  id: string, parent: string, description: string, lineageNote: string,
  flag = "", ha = "",
): SamplePlasmidSpec {
  const egfpBody = A_VICTORIA_EGFP_CDS.slice(3, -3);
  const startCodon = A_VICTORIA_EGFP_CDS.slice(0, 3);
  const stopCodon = A_VICTORIA_EGFP_CDS.slice(-3);
  const coding = startCodon + flag + egfpBody + ha + stopCodon;
  const start = LACZ_ALPHA.start;
  const end = start + coding.length - 1;
  const { sequence, features } = replaceSampleRegion(PUC19_SAMPLE, start, LACZ_ALPHA.end, coding);
  if (flag) {
    features.push(
      { name: "FLAG-tag", start: start + 3, end: start + 2 + flag.length, strand: "+", type: "misc_feature" },
      { name: "EGFP", start: start + 3 + flag.length, end: end - 3 - ha.length, strand: "+", type: "misc_feature" },
    );
  }
  if (ha) {
    features.push({ name: "HA-tag", start: end - 2 - ha.length, end: end - 3, strand: "+", type: "misc_feature" });
  }
  features.push({
    name: ha ? "FLAG-EGFP-HA" : flag ? "FLAG-EGFP" : "EGFP",
    start, end, strand: "+", type: "CDS",
  });
  return {
    id, description, topology: "circular", length: sequence.length, sequence,
    cdsStart: start, cds: "egfp", features, group: "Lineage demo chain",
    parents: [parent], lineageNote,
  };
}

function pET28aReporterDemo(reporter: "EGFP" | "mCherry", coding: string): SamplePlasmidSpec {
  const mcs = PET28A_SAMPLE.features.find((feature) => feature.name === "MCS")!;
  const start = mcs.start;
  const end = start + coding.length - 1;
  const { sequence, features } = replaceSampleRegion(PET28A_SAMPLE, start, mcs.end, reverseComplement(coding));
  // The native N-terminal tag starts at 299 on the complementary strand.
  const fusionEnd = end + (299 - mcs.end);
  // The reporter stop precedes the vector's C-terminal tag on this strand.
  const translatedFeatures = features.filter((feature) => feature.name !== "6xHis (C-terminal)");
  translatedFeatures.push(
    { name: reporter, start, end, strand: "-", type: "misc_feature" },
    { name: `His-${reporter}`, start, end: fusionEnd, strand: "-", type: "CDS" },
  );
  const name = reporter === "EGFP" ? "GFP" : reporter;
  return {
    id: `Demo-pET28a-His-${name}`,
    description: `His-tagged ${reporter} demo on pET-28a(+) (Addgene Vector Database #2565).`,
    topology: "circular",
    length: sequence.length,
    sequence,
    cdsStart: start,
    cds: reporter === "EGFP" ? "egfp" : "mcherry",
    group: "Expression vectors",
    features: translatedFeatures,
  };
}

function syntheticDemo(seed: string, description: string): SamplePlasmidSpec {
  return { ...getFrozenSample(seed)!, id: `Demo-${seed}, synthetic`, syntheticSeed: seed, description };
}

export const SAMPLE_PLASMIDS: ReadonlyArray<SamplePlasmidSpec> = [
  // ── Expression vectors ────────────────────────────────────────────────
  pET28aReporterDemo("EGFP", A_VICTORIA_EGFP_CDS),
  pET28aReporterDemo("mCherry", D_SP_MCHERRY_CDS),
  syntheticDemo("pcDNA3-GFP", "Synthetic map example of a mammalian GFP reporter. 6,125 bp."),

  // ── Cloning vectors (no insert; pure backbones) ───────────────────────
  {
    id: PBR322_SAMPLE.name,
    description: `${PBR322_SOURCE}. Circular cloning vector, 4,361 bp.`,
    topology: PBR322_SAMPLE.topology,
    length: PBR322_SAMPLE.length,
    sequence: PBR322_SAMPLE.sequence,
    cds: null,
    group: "Cloning vectors",
    features: sampleFeatures(PBR322_SAMPLE.features),
  },
  syntheticDemo("pcDNA3.1+", "Synthetic map example of a mammalian expression backbone. 5,428 bp."),

  // ── Yeast vectors (Saccharomyces cerevisiae shuttle vectors) ─
  // Both carry a yeast selection marker + yeast origin (2µ for high-copy
  // or CEN/ARS for low-copy maintenance), plus an E. coli backbone (AmpR +
  // pMB1 ori) so the plasmid can be propagated in bacteria before yeast
  // transformation. The yeast promoter drives the MCS / insert; bacterial
  // selection just sits on the backbone.
  syntheticDemo("pYES2", "Synthetic map example of a high-copy yeast expression vector. 5,856 bp."),
  syntheticDemo("pRS416", "Synthetic map example of a low-copy yeast shuttle vector. 4,898 bp."),

  // ── Mammalian vectors ────────────────────────────────────────
  syntheticDemo("pEGFP-N1", "Synthetic map example of a mammalian EGFP reporter. 4,733 bp."),
  syntheticDemo("pCAG-GFP", "Synthetic map example of a GFP reporter with a CAG promoter. 5,400 bp."),

  // ── Viral vectors (AAV + lentivirus packaging plasmids) ──────
  syntheticDemo("pAAV-CAG-GFP", "Synthetic map example labeled with AAV vector features. 5,800 bp."),
  syntheticDemo("pLenti-CMV-Puro", "Synthetic map example labeled with lentiviral vector features. 8,500 bp."),

  // ── Lineage demo chain (4 generations, parent → child → grandchild …) ─
  {
    id: PUC19_SAMPLE.name,
    description: `${PUC19_SOURCE}. Circular cloning vector, 2,686 bp.`,
    topology: PUC19_SAMPLE.topology,
    length: PUC19_SAMPLE.length,
    sequence: PUC19_SAMPLE.sequence,
    cds: null,
    group: "Lineage demo chain",
    lineageNote: "The first note in the cloning tutorial. The next example replaces lacZ-α with EGFP.",
    features: PUC19_FEATURES,
  },
  pUC19ReporterDemo(
    DEMO_GFP, "pUC19",
    "Demo construct with EGFP on the pUC19 backbone (GenBank M77789.2). 3,082 bp.",
    "Replaces the 324 bp lacZ-α coding sequence with the 720 bp EGFP coding sequence.",
  ),
  pUC19ReporterDemo(
    DEMO_FLAG, DEMO_GFP,
    "Demo construct with an N-terminal FLAG tag on EGFP. 3,106 bp.",
    "Adds the 24 bp FLAG tag after the EGFP start codon.",
    FLAG_TAG,
  ),
  pUC19ReporterDemo(
    DEMO_HA, DEMO_FLAG,
    "Demo construct with FLAG and HA tags on EGFP. 3,133 bp.",
    "Adds the 27 bp HA tag before the EGFP stop codon.",
    FLAG_TAG, HA_TAG,
  ),
];

/** Render the same plasmid block that the picker writes to the vault. */
export function renderSamplePlasmidCodeblock(spec: SamplePlasmidSpec): string {
  if (spec.sequence == null) {
    return renderFrozenSample({ ...spec, id: spec.syntheticSeed ?? spec.id })
      .replace(/^name: .*$/m, () => `name: ${spec.id}`);
  }
  const sequence = spec.sequence;
  // Wrap the sequence at 70 chars/line for readable YAML.
  const wrapped = sequence
    .match(/.{1,70}/g)!
    .map((line) => `  ${line}`)
    .join("\n");

  const allFeatures = [...spec.features].sort((a, b) => a.start - b.start);
  const featureLines = allFeatures
    .map(
      (f) =>
        `  - { ${f.id ? `id: ${JSON.stringify(f.id)}, ` : ""}name: ${f.name}, start: ${f.start}, end: ${f.end}, strand: ${f.strand}, type: ${f.type}${f.uniprot ? `, uniprot: ${JSON.stringify(f.uniprot)}` : ""}${f.notes ? `, notes: ${JSON.stringify(f.notes)}` : ""} }`,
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

/** Write relationships only for parents the picker resolved against the sample. */
export function buildSamplePlasmidNote(
  spec: SamplePlasmidSpec,
  options: { created?: string; parentPaths?: Readonly<Record<string, string>> } = {},
): string {
  const parents = (spec.parents ?? []).flatMap((name) => {
    const path = options.parentPaths?.[name];
    return path ? [{ name, path }] : [];
  });
  const parentLinks = parents.map(({ path }) => `[[${path}]]`);
  const frontmatter = [
    "---",
    `molbio_id: ${JSON.stringify(createMolBioId("mbp"))}`,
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
  if (spec.parents?.length) {
    const parentNames = spec.parents.map((name) => {
      const path = options.parentPaths?.[name];
      return path ? `[[${path}|${name}]]` : name;
    }).join(", ");
    bodyLines.push(`> **${parentLinks.length ? "Parent" : "Reference"}:** ${parentNames}`, "");
  }
  bodyLines.push(
    "Click the microscope icon (**Open in workbench**) in the note's header, then choose **Cloning → Restriction digest** or **Cloning → Design primers**.",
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
