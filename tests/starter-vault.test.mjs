#!/usr/bin/env node
/**
 * Static guard for the repo-bundled starter vault samples.
 *
 * The first-run UI also creates these notes in a live vault. This test keeps
 * the copyable repo fixture from shrinking or losing the core demo surfaces a
 * newcomer needs: plasmid, sequence, protein, primers, project, alignment, and
 * operation report.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { join, relative, resolve } from "node:path";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const sampleRoot = join(repoRoot, "samples", "starter-vault");

let failures = 0;

function ok(condition, message) {
  if (condition) {
    console.log(`ok  ${message}`);
  } else {
    failures += 1;
    console.error(`not ok  ${message}`);
  }
}

function readSample(path) {
  const full = join(sampleRoot, path);
  ok(existsSync(full), `${path} exists`);
  return existsSync(full) ? readFileSync(full, "utf8") : "";
}

function listFiles(dir = sampleRoot) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(relative(sampleRoot, full));
  }
  return out.sort();
}

function parsePuc19Fixture(source, label) {
  const sequenceMatch = source.match(/sequence:\s*\|([\s\S]*?)\nfeatures:/);
  ok(Boolean(sequenceMatch), `${label} exposes the pUC19 sequence block`);
  const sequence = (sequenceMatch?.[1] ?? "")
    .replace(/[^A-Za-z]/g, "")
    .toUpperCase();

  const features = new Map();
  const featurePattern =
    /- \{ (?:id: "[^"]+", )?name: ([^,]+), start: (\d+), end: (\d+), strand: "?([+-])"?, type: "?([^," }]+)"?(?:, uniprot: "[^"]+")? \}/g;
  for (const match of source.matchAll(featurePattern)) {
    features.set(match[1], {
      name: match[1],
      start: Number(match[2]),
      end: Number(match[3]),
      strand: match[4],
      type: match[5],
    });
  }
  return { sequence, features };
}

function reverseComplement(sequence) {
  const complement = { A: "T", C: "G", G: "C", T: "A" };
  return [...sequence].reverse().map((base) => complement[base] ?? "N").join("");
}

function orientedFeatureSequence(sequence, feature) {
  const span = sequence.slice(feature.start - 1, feature.end);
  return feature.strand === "-" ? reverseComplement(span) : span;
}

function translate(sequence) {
  const bases = "TCAG";
  const aminoAcids =
    "FFLLSSSSYY**CC*W" +
    "LLLLPPPPHHQQRRRR" +
    "IIIMTTTTNNKKSSRR" +
    "VVVVAAAADDEEGGGG";
  let protein = "";
  for (let i = 0; i + 2 < sequence.length; i += 3) {
    const first = bases.indexOf(sequence[i]);
    const second = bases.indexOf(sequence[i + 1]);
    const third = bases.indexOf(sequence[i + 2]);
    protein += first < 0 || second < 0 || third < 0
      ? "X"
      : aminoAcids[first * 16 + second * 4 + third];
  }
  return protein;
}

console.log("sample workspace fixture");

const expectedFiles = [
  "README.md",
  "pUC19.md",
  "Primers.md",
  "MolBio Samples/00 - Sample Project.md",
  "MolBio Samples/01 - pET28a Expression Vector.md",
  "MolBio Samples/02 - pBR322.md",
  "MolBio Samples/03 - pUC19 Digest Review.md",
  "MolBio Samples/04 - GFP Coding Fragment.md",
  "MolBio Samples/05 - GFP Protein.md",
  "MolBio Samples/06 - MCS Alignment.md",
  "MolBio Samples/07 - Sample Digest Gel.png",
  "MolBio Samples/07 - Sample Digest Report.md",
  "MolBio Samples/08 - Origin of Replication MSA.md",
  "MolBio Samples/09 - Sample Cloning Overview.canvas",
  "MolBio Samples/10 - Sample Inventory.md",
  "MolBio Samples/11 - pET28a-EGFP.md",
  "MolBio Samples/12 - Fluorescent Protein MSA.md",
  "MolBio Samples/13 - pUC19 M13rev Forward.ab1",
  "MolBio Samples/13 - pUC19 MCS Sanger Review.md",
  "MolBio Samples/13 - pUC19 lacZa Reverse.ab1",
  "MolBio Samples/14 - Gibson Assembly Protocol.md",
  "MolBio Samples/15 - Gibson 2009 Assembly Paper.md",
  "MolBio Samples/16 - Sample Colony Screen Plate.csv",
];

const files = listFiles();
ok(files.length === expectedFiles.length, `expected ${expectedFiles.length} sample files, got ${files.length}`);
for (const file of expectedFiles) {
  ok(files.includes(file), `${file} is tracked in starter vault`);
}

for (const file of files) {
  ok(expectedFiles.includes(file), `${file} is part of the starter vault`);
}

const readme = readSample("README.md");
ok(readme.includes("Install pUC19 + sample notes"), "sample README names the first-run installer");
ok(readme.includes("Primers.md"), "sample README lists the primer library sample");

const pUC19 = readSample("pUC19.md");
ok(pUC19.includes("```plasmid"), "pUC19 has a plasmid block");
ok(pUC19.includes("```sequence"), "pUC19 has a sequence block");
ok(/length:\s*2686\b/.test(pUC19), "pUC19 declares 2686 bp length");
ok((pUC19.match(/name:\s/g) ?? []).length >= 8, "pUC19 includes starter features");
ok(!pUC19.includes("molbio-provenance-note:"), "repo pUC19 sample does not point at a live-vault provenance note");

const primers = readSample("Primers.md");
ok(primers.includes("# Primer library"), "Primers.md has the primer library heading");
ok((primers.match(/^```molbio-primers$/gm) ?? []).length === 1, "Primers.md has exactly one live primer table view");
ok(!/^\| Name \| Sequence \|/m.test(primers), "Primers.md has no stale Markdown primer table");
ok((primers.match(/^\s+- name:/gm) ?? []).length >= 4, "Primers.md includes at least 4 primers");
ok(primers.includes("M13_fwd") && primers.includes("GFP_start"), "Primers.md covers pUC19 and GFP demos");

const project = readSample("MolBio Samples/00 - Sample Project.md");
ok(project.includes("[[pUC19.md]]"), "sample project links pUC19 by vault path");
ok(project.includes("[[Primers.md|Primers]]"), "sample project links Primers");
ok(project.includes("## Sample Files"), "sample project lists files separately from the inventory example");
ok(project.includes("09 - Sample Cloning Overview.canvas") && project.includes("**Explore samples**"), "sample project points to the saved Canvas in Explore samples");
ok(project.includes("[[MolBio Samples/10 - Sample Inventory.md\\|"), "sample project links to the static inventory table");

const overview = JSON.parse(readSample("MolBio Samples/09 - Sample Cloning Overview.canvas"));
ok(overview.nodes.length === 4 && overview.edges.length === 3, "the Canvas connects four records");
for (const card of overview.nodes) {
  const link = card.text?.match(/\[\[([^|\]]+)\|/);
  ok(card.type === "text" && files.includes(link?.[1]), `${card.id} links to a starter note`);
}
const inventory = readSample("MolBio Samples/10 - Sample Inventory.md");
ok(inventory.includes("Fictional example") && /^molbio-kind: other$/m.test(inventory), "the example table stays outside Inventory");

const vectorPaths = [
  "MolBio Samples/01 - pET28a Expression Vector.md",
  "MolBio Samples/02 - pBR322.md",
  "MolBio Samples/04 - GFP Coding Fragment.md",
];
for (const path of vectorPaths) {
  const body = readSample(path);
  ok(body.includes("```plasmid"), `${path} has a plasmid block`);
  ok(body.includes("```sequence"), `${path} has a sequence view block`);
}

const protein = readSample("MolBio Samples/05 - GFP Protein.md");
ok(protein.includes("```protein"), "GFP protein sample has a protein block");
ok(protein.includes("```sequence"), "GFP protein sample includes DNA source sequence");
ok(protein.includes("source_note: \"[[MolBio Samples/04 - GFP Coding Fragment.md]]\""), "GFP protein links the numbered DNA sample by vault path");

const alignment = readSample("MolBio Samples/06 - MCS Alignment.md");
ok(alignment.includes("```alignment"), "MCS sample has an alignment block");

const report = readSample("MolBio Samples/07 - Sample Digest Report.md");
ok(report.includes('type: "molbio-operation-report"'), "digest sample is an operation report");
ok(report.includes('molbio-operation: "restriction-digest"'), "digest sample uses the current restriction-digest schema");
ok(report.includes("## Fragments") && report.includes("## Gel"), "digest sample renders fragments and gel preview");
ok(report.includes("![[MolBio Samples/07 - Sample Digest Gel.png|560]]"), "digest sample embeds its gel PNG");
ok(report.includes("```json"), "digest sample includes the structured report record");

const assembled = readSample("MolBio Samples/11 - pET28a-EGFP.md");
ok(assembled.includes("```plasmid") && assembled.includes('name: "pET-28a(+)-EGFP"'), "assembled sample has a pET-28a(+)-EGFP plasmid block");
ok(assembled.includes('"assembly-parts"') && assembled.includes('"assembly-junctions"'), "assembled sample records parts and junctions");

const fpMsa = readSample("MolBio Samples/12 - Fluorescent Protein MSA.md");
ok(fpMsa.includes("```molbio-msa") && fpMsa.includes('alphabet: "protein"') && fpMsa.includes("```newick"), "fluorescent protein MSA includes protein alignment and comparison Newick tree");

const sanger = readSample("MolBio Samples/13 - pUC19 MCS Sanger Review.md");
ok(sanger.includes("```molbio-sanger-msa") && sanger.includes('blockId: "mbs_sample_puc19_sanger"'), "Sanger sample has a ready-to-review alignment block");
for (const trace of ["MolBio Samples/13 - pUC19 M13rev Forward.ab1", "MolBio Samples/13 - pUC19 lacZa Reverse.ab1"]) {
  const header = readFileSync(join(sampleRoot, trace)).subarray(0, 4).toString("ascii");
  ok(header === "ABIF", `${trace} starts with ABIF magic`);
}

const protocol = readSample("MolBio Samples/14 - Gibson Assembly Protocol.md");
ok(protocol.includes('molbio-research-kind: "protocol"') && protocol.includes('10.1038/nmeth.1318'), "protocol sample has canonical research kind and DOI");

const article = readSample("MolBio Samples/15 - Gibson 2009 Assembly Paper.md");
ok(article.includes('molbio-research-kind: "article"') && article.includes('10.1038/nmeth.1318'), "article sample has canonical research kind and DOI");

const plateCsv = readSample("MolBio Samples/16 - Sample Colony Screen Plate.csv");
ok(/^well,sampleId,inventoryId,constructPath,tracePath,status,barcode,notes\r?\n/.test(plateCsv), "plate map CSV uses the canonical header");

// The installer, including where it writes Primers.md, is exercised by the sample DOM tests.
const trackedPuc19 = parsePuc19Fixture(pUC19, "tracked pUC19 sample");

ok(trackedPuc19.sequence.length === 2686, "tracked pUC19 sequence is exactly 2,686 bp");
ok(
  createHash("sha256").update(trackedPuc19.sequence).digest("hex")
    === "7c1183b16368b1435452d99152d7c95aa04fc4a5412e563a5ef1d0fbf0cf873b",
  "tracked pUC19 sequence matches NCBI M77789.2",
);

const expectedPuc19Features = [
  { name: "lacZ-α", start: 216, end: 539, strand: "+", type: "CDS" },
  { name: "lac promoter", start: 142, end: 177, strand: "+", type: "promoter" },
  { name: "M13 fwd", start: 290, end: 306, strand: "-", type: "primer_bind" },
  { name: "MCS", start: 233, end: 289, strand: "+", type: "misc_feature" },
  { name: "M13 rev", start: 204, end: 220, strand: "+", type: "primer_bind" },
  { name: "AmpR", start: 885, end: 1745, strand: "+", type: "CDS" },
  { name: "AmpR promoter", start: 780, end: 884, strand: "+", type: "promoter" },
  { name: "pMB1 ori", start: 1916, end: 2504, strand: "+", type: "rep_origin" },
];

for (const expected of expectedPuc19Features) {
  const tracked = trackedPuc19.features.get(expected.name);
  ok(
    JSON.stringify(tracked) === JSON.stringify(expected),
    `tracked pUC19 ${expected.name} uses the M77789.2 coordinate frame`,
  );
  ok(
    expected.start >= 1
      && expected.start <= expected.end
      && expected.end <= trackedPuc19.sequence.length,
    `${expected.name} span is inside the pUC19 sequence`,
  );
}

const restrictionAnchors = [
  ["HindIII", "AAGCTT", 233],
  ["SphI", "GCATGC", 239],
  ["PstI", "CTGCAG", 245],
  ["SalI", "GTCGAC", 251],
  ["XbaI", "TCTAGA", 257],
  ["BamHI", "GGATCC", 263],
  ["SmaI", "CCCGGG", 268],
  ["KpnI", "GGTACC", 272],
  ["SacI", "GAGCTC", 278],
  ["EcoRI", "GAATTC", 284],
];
const mcs = trackedPuc19.features.get("MCS");
for (const [enzyme, recognition, position] of restrictionAnchors) {
  const actual = trackedPuc19.sequence.indexOf(recognition) + 1;
  ok(actual === position, `${enzyme} anchor is at M77789.2 position ${position}`);
  ok(
    Boolean(mcs) && actual >= mcs.start && actual + recognition.length - 1 <= mcs.end,
    `${enzyme} recognition span is contained by the MCS feature`,
  );
}

const starterPrimers = new Map(
  [...primers.matchAll(/- name: (M13_(?:fwd|rev))\n\s+sequence: ([ACGT]+)/g)]
    .map((match) => [match[1], match[2]]),
);
for (const [primerName, featureName] of [["M13_fwd", "M13 fwd"], ["M13_rev", "M13 rev"]]) {
  const primerSequence = starterPrimers.get(primerName);
  const feature = trackedPuc19.features.get(featureName);
  ok(Boolean(primerSequence), `${primerName} exists in the starter primer library`);
  ok(
    Boolean(feature)
      && orientedFeatureSequence(trackedPuc19.sequence, feature) === primerSequence,
    `${featureName} strand and span reproduce the user-facing primer sequence`,
  );
}

const lacPromoter = trackedPuc19.features.get("lac promoter");
ok(
  Boolean(lacPromoter)
    && orientedFeatureSequence(trackedPuc19.sequence, lacPromoter)
      === "TTTACACTTTATGCTTCCGGCTCGTATGTTGTGTGG",
  "lac promoter span matches the curated E. coli lac promoter sequence",
);

for (const [featureName, aminoAcidLength, prefix] of [
  ["lacZ-α", 108, "MTMITPSLHAC"],
  ["AmpR", 287, "MSIQHFRVALIPFFAAFCLP"],
]) {
  const feature = trackedPuc19.features.get(featureName);
  const codingSequence = feature
    ? orientedFeatureSequence(trackedPuc19.sequence, feature)
    : "";
  const protein = translate(codingSequence);
  ok(codingSequence.length % 3 === 0, `${featureName} span preserves its reading frame`);
  ok(protein.length === aminoAcidLength, `${featureName} translates to ${aminoAcidLength} codons`);
  ok(protein.startsWith(prefix), `${featureName} translation has the canonical amino terminus`);
  ok(protein.endsWith("*"), `${featureName} translation ends at its annotated stop codon`);
  ok(!protein.slice(0, -1).includes("*"), `${featureName} translation has no internal stop codons`);
}

const ampR = trackedPuc19.features.get("AmpR");
const ampPromoter = trackedPuc19.features.get("AmpR promoter");
ok(
  Boolean(ampR) && Boolean(ampPromoter) && ampPromoter.end + 1 === ampR.start,
  "AmpR promoter is directly upstream of the forward-strand AmpR CDS",
);
const pmb1 = trackedPuc19.features.get("pMB1 ori");
ok(
  Boolean(pmb1)
    && Boolean(ampR)
    && pmb1.end - pmb1.start + 1 === 589
    && pmb1.start > ampR.end,
  "pMB1 origin is the 589 bp post-AmpR replication-origin region",
);

console.log(`\n${failures === 0 ? "PASS" : "FAIL"} starter-vault`);
if (failures > 0) process.exit(1);
