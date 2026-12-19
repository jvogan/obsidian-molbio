import { reverseComplement } from "./plasmid/bio";
import { buildNotebookTemplateNote } from "./notebook-templates";
import { PBR322_SAMPLE, PET28A_SAMPLE, PUC19_SAMPLE } from "./sample-vector-records";

/** Folder-relative names of the sample notes written to the sample folder. */
export const SAMPLE_PROJECT_FILENAME = "00 - Sample Project.md";
export const SAMPLE_PET28A_FILENAME = "01 - pET28a Expression Vector.md";
export const SAMPLE_PBR322_FILENAME = "02 - pBR322.md";
export const SAMPLE_ENTRY_FILENAME = "03 - pUC19 Digest Review.md";
export const SAMPLE_FRAGMENT_FILENAME = "04 - GFP Coding Fragment.md";
export const SAMPLE_PROTEIN_FILENAME = "05 - GFP Protein.md";
export const SAMPLE_ALIGNMENT_FILENAME = "06 - MCS Alignment.md";
export const SAMPLE_DIGEST_FILENAME = "07 - Sample Digest Report.md";
export const SAMPLE_DIGEST_GEL_FILENAME = "07 - Sample Digest Gel.png";
export const SAMPLE_MSA_FILENAME = "08 - Origin of Replication MSA.md";
export const SAMPLE_CLONING_FILENAME = "09 - Sample Cloning Overview.canvas";
export const SAMPLE_INVENTORY_FILENAME = "10 - Sample Inventory.md";
export const SAMPLE_ASSEMBLED_FILENAME = "11 - pET28a-EGFP.md";
export const SAMPLE_FP_MSA_FILENAME = "12 - Fluorescent Protein MSA.md";
export const SAMPLE_SANGER_MSA_FILENAME = "13 - pUC19 MCS Sanger Review.md";
export const SAMPLE_PROTOCOL_FILENAME = "14 - Gibson Assembly Protocol.md";
export const SAMPLE_ARTICLE_FILENAME = "15 - Gibson 2009 Assembly Paper.md";
export const SAMPLE_PLATE_CSV_FILENAME = "16 - Sample Colony Screen Plate.csv";

/** Numbered examples, including the Canvas and Plate CSV but excluding binary report/trace assets. */
export const SAMPLE_EXAMPLE_FILENAMES = [
  SAMPLE_PROJECT_FILENAME,
  SAMPLE_PET28A_FILENAME,
  SAMPLE_PBR322_FILENAME,
  SAMPLE_ENTRY_FILENAME,
  SAMPLE_FRAGMENT_FILENAME,
  SAMPLE_PROTEIN_FILENAME,
  SAMPLE_ALIGNMENT_FILENAME,
  SAMPLE_DIGEST_FILENAME,
  SAMPLE_MSA_FILENAME,
  SAMPLE_CLONING_FILENAME,
  SAMPLE_INVENTORY_FILENAME,
  SAMPLE_ASSEMBLED_FILENAME,
  SAMPLE_FP_MSA_FILENAME,
  SAMPLE_SANGER_MSA_FILENAME,
  SAMPLE_PROTOCOL_FILENAME,
  SAMPLE_ARTICLE_FILENAME,
  SAMPLE_PLATE_CSV_FILENAME,
] as const;

export interface SampleEntryInput {
  /** Wikilink target of the sample project note, without brackets. */
  projectLink: string;
  plasmidLink: string;
  reportLink: string;
  createdAt: string;
  molbioId: string;
}

/**
 * A finished structured-experiment entry for the sample project: an in-silico
 * EcoRI + HindIII digest of pUC19 with its source links filled in.
 */
export function buildSampleNotebookEntry(input: SampleEntryInput): string {
  const built = buildNotebookTemplateNote({
    template: "experiment-record",
    title: "pUC19 digest review",
    createdAt: input.createdAt,
    molbioId: input.molbioId,
    source: "MolBio bundled sample",
    frontmatter: { project: `[[${input.projectLink}]]`, tags: ["molbio", "sample", "notebook-entry"] },
  });
  let md = built.markdown;
  const section = (heading: string, body: string) => {
    const marker = `## ${heading}\n`;
    const at = md.indexOf(marker);
    if (at < 0) throw new Error(`Sample entry template has no "${heading}" section.`);
    const start = at + marker.length;
    const next = md.indexOf("\n## ", start);
    const end = next < 0 ? md.length : next + 1;
    md = `${md.slice(0, start)}\n${body.trim()}\n\n${md.slice(end)}`;
  };
  section("Purpose", "Check that EcoRI and HindIII each cut pUC19 once, and note the fragment sizes to expect on a gel. This is an in-silico prediction, not an experimental result.");
  section("Source Links", [
    `- Project: [[${input.projectLink}]]`,
    "- Protocol:",
    `- Plasmids and proteins: [[${input.plasmidLink}|pUC19]]`,
    "- Primers:",
    `- Reports: [[${input.reportLink}|Sample digest report]]`,
    "- Articles:",
  ].join("\n"));
  section("Materials", [
    "| Name | Type | Lot or ID | Amount | Location | Source note |",
    "| --- | --- | --- | --- | --- | --- |",
    `| pUC19 | Plasmid | GenBank M77789.2 | | | [[${input.plasmidLink}\\|pUC19]] |`,
    "| EcoRI | Restriction enzyme | | | | |",
    "| HindIII | Restriction enzyme | | | | |",
  ].join("\n"));
  section("Procedure", [
    "1. Open pUC19 in the Workbench and choose **Cloning**, then **Restriction digest**.",
    "2. Select EcoRI and HindIII and read the cut positions and the predicted gel.",
    "3. Save the result as a digest report and link it from this entry.",
  ].join("\n"));
  section("Results", [
    "| Sample | Observation |",
    "| --- | --- |",
    "| pUC19 + EcoRI + HindIII | Two fragments predicted: 51 bp and 2,635 bp |",
  ].join("\n"));
  section("Conclusion", "Both enzymes cut once, in the multiple cloning site, so the small fragment is the polylinker between the two sites. Compare the saved report with a real gel before relying on it.");
  return md;
}

export interface SampleMsaInput {
  molbioId: string;
}

// The pMB1 origin region (pUC19 1916..2504) in each public vector, written in
// pUC19's orientation: pBR322 2534..3122 and pET-28a(+) 3285..3873, both on
// the complementary strand.
export function originRegionRows() {
  return [
    { plasmid: PUC19_SAMPLE, range: { start: 1916, end: 2504 }, reverse: false },
    { plasmid: PBR322_SAMPLE, range: { start: 2534, end: 3122 }, reverse: true },
    { plasmid: PET28A_SAMPLE, range: { start: 3285, end: 3873 }, reverse: true },
  ].map(({ plasmid, range, reverse }) => {
    const span = `${range.start}..${range.end}`;
    const sequence = plasmid.sequence.slice(range.start - 1, range.end);
    return {
      plasmid, range, reverse,
      name: `${plasmid.name} ${reverse ? `complement(${span})` : span}`,
      sequence: reverse ? reverseComplement(sequence) : sequence,
    };
  });
}

/** A multiple sequence alignment note: the same origin of replication in three public vectors. */
export function buildSampleMsaNote(input: SampleMsaInput): string {
  const rows = originRegionRows();
  const fasta = rows.map(row => `  >${row.name}\n  ${row.sequence}`).join("\n");
  return [
    "---",
    "type: molbio-alignment",
    "molbio-kind: other",
    "molbio-review-status: open",
    `molbio_id: ${JSON.stringify(input.molbioId)}`,
    "tags:",
    "  - molbio",
    "  - sample",
    "  - alignment",
    "---",
    "",
    "# Origin of Replication MSA",
    "",
    "The pMB1 origin of replication (589 bp) from pUC19 (GenBank M77789.2), pBR322 (J01749.1) and pET-28a(+) (Addgene Vector Database #2565), aligned in pUC19's orientation. The three copies differ at one position: pUC19 carries the point mutation (pBR322 position 2975) that raises its copy number.",
    "",
    "```molbio-msa",
    "title: pMB1 origin in pUC19, pBR322 and pET-28a(+)",
    "alphabet: \"dna\"",
    "newick: \"((pBR322:0.0000,'pET-28a(+)':0.0000):0.0008,pUC19:0.0008):0.0000;\"",
    "treeMetadata:",
    "  kind: \"guide\"",
    "  method: \"UPGMA\"",
    "  source: \"guide\"",
    "  distanceMetric: \"pairwise-overlap-identity\"",
    "  warnings: []",
    "alignedFasta: |",
    fasta,
    "```",
    "",
    "## Next Actions",
    "",
    "- Look for the single column where the three sequences differ.",
    "- Run MolBio: MSA: Align sequences… with your own DNA or protein sequences.",
    "",
  ].join("\n");
}
