#!/usr/bin/env node
/**
 * Sequence import and export checks.
 *
 * Fixtures are synthetic records that mimic the layout of common public
 * repository exports.
 */

import { build } from "esbuild";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, "..");
const tmpOut = mkdtempSync(join(tmpdir(), "public-import-export-test-"));
const entryPath = join(tmpOut, "entry.mjs");
const bundlePath = join(tmpOut, "public-import-export.mjs");

writeFileSync(entryPath, `
export * from ${JSON.stringify(resolve(repoRoot, "src/plasmid/fasta.ts"))};
export * from ${JSON.stringify(resolve(repoRoot, "src/plasmid/genbank.ts"))};
export * from ${JSON.stringify(resolve(repoRoot, "src/plasmid/feature-table-csv.ts"))};
export * from ${JSON.stringify(resolve(repoRoot, "src/plasmid/workbench-note.ts"))};
`);

await build({
  entryPoints: [entryPath],
  outfile: bundlePath,
  format: "esm",
  platform: "node",
  bundle: true,
  logLevel: "silent",
});

const mod = await import(pathToFileURL(bundlePath).href);

let passed = 0;
let failed = 0;

function ok(cond, label) {
  if (cond) {
    passed++;
    console.log(`  ok  ${label}`);
  } else {
    failed++;
    console.error(`  FAIL ${label}`);
  }
}

function eq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  ok(a === e, `${label}${a === e ? "" : `\n    expected: ${e}\n    actual:   ${a}`}`);
}

function wrapSequence(seq, width = 60) {
  const lines = [];
  for (let i = 0; i < seq.length; i += width) lines.push(seq.slice(i, i + width));
  return lines.join("\n");
}

function genbankOrigin(seq) {
  const lines = [];
  for (let i = 0; i < seq.length; i += 60) {
    const chunk = seq.slice(i, i + 60);
    const groups = chunk.match(/.{1,10}/g) ?? [];
    lines.push(`${String(i + 1).padStart(9, " ")} ${groups.join(" ")}`);
  }
  return lines.join("\n");
}

const publicStyleSequence = (
  "ATGACCATGATTACGAATTCGAGCTCGGTACCCGGGGATCCGTCGACCTGCAG" +
  "AAGCTTGAATTCTTAATTAAGCGGCCGCATATGCTCGAGTCTAGAGGATCCCC" +
  "GGGTACCGAGCTCGAATTCGCGGCCGCAAGCTTCTGCAGGTCGACGGATCCAA"
);

const genbankFixture = `LOCUS       pAlphaPublic          ${publicStyleSequence.length} bp    DNA     circular SYN 01-JAN-2026
DEFINITION  Synthetic plasmid fixture.
ACCESSION   SYN000001
FEATURES             Location/Qualifiers
     source          1..${publicStyleSequence.length}
                     /organism="synthetic construct"
     rep_origin      10..45
                     /label="pMB1 origin public-style long label"
                     /note="origin qualifier with punctuation, commas, and spaces"
     promoter        complement(58..82)
                     /label="lac promoter reverse"
     CDS             90..147
                     /gene="alphaA"
                     /label="Alpha A CDS"
                     /product="short synthetic peptide"
     primer_bind     132..154
                     /label="seq primer forward"
     misc_feature    join(150..160,165..${publicStyleSequence.length})
                     /note="joined public-style annotation"
ORIGIN
${genbankOrigin(publicStyleSequence)}
//
`;

console.log("Curated FASTA import fixtures");
{
  const multi = `; Synthetic FASTA fixture
>pAlpha_public circular candidate with ambiguity bases and a deliberately long header for Notebook
${wrapSequence(publicStyleSequence.slice(0, 80) + "RYSWKMBDHVNN")}
>linear_fragment_public 96 bp linear fragment from a public-style amplicon
${wrapSequence("ATGCGTACGTAGCTAGCTAGCGATCGATCGTAGCTAGCTACGATCGATCGTACGTAGCTAGCTAGCGATCGATCGTAGCTAGCTA")}
`;
  const parsed = mod.parseFasta(multi);
  ok(parsed.ok, "multi-record FASTA parses");
  eq(parsed.records.length, 2, "multi-record FASTA returns two records");
  ok(parsed.records[0].description.includes("ambiguity"), "long FASTA header keeps description");
  const plasmid = mod.fastaRecordToPlasmid(parsed.records[0], "circular");
  const canonical = mod.canonicalizeWorkbenchPlasmidSequence(plasmid, "Imported FASTA");
  ok(canonical.plasmid.sequence.endsWith("RYSWKMBDHVNN"), "workbench import preserves ambiguity bases");
  eq(canonical.warnings, [], "valid IUPAC ambiguity bases need no warning");
  ok(canonical.errors.length === 0, "valid IUPAC ambiguity bases do not block preserved input");
  const note = mod.buildWorkbenchPlasmidNote(canonical.plasmid, {
    mode: "imported",
    source: "FASTA fixture",
    timestamp: "2026-04-22",
    sequenceWarnings: canonical.warnings,
  });
  ok(note.includes("molbio-kind: plasmid"), "FASTA-generated note includes compatible notebook metadata");
  ok(note.includes("## Review"), "FASTA-generated note includes review section");
  ok(note.includes("```sequence"), "FASTA-generated note opens with sequence context");
  // Saved import notes carry no generic "Next: ... open Notebook" line. The
  // workbench next actions carry the Notebook pointer, and the Notebook finds
  // the note through the molbio-kind property asserted above.
  ok(!note.includes("Next:"), "FASTA-generated note with a sequence carries no generic next-step line");
}

console.log("\nCurated GenBank import/export fixture");
{
  const parsed = mod.parseGenBank(genbankFixture);
  ok(parsed.ok, "feature-heavy GenBank parses");
  eq(parsed.plasmid.name, "pAlphaPublic", "GenBank locus name preserved");
  eq(parsed.plasmid.length, publicStyleSequence.length, "GenBank length preserved");
  eq(parsed.plasmid.topology, "circular", "GenBank topology preserved");
  ok(parsed.plasmid.features.length >= 5, "GenBank feature table preserved");
  ok(parsed.plasmid.features.some((feature) => feature.type === "rep_origin"), "origin feature imported");
  ok(parsed.plasmid.features.some((feature) => feature.type === "promoter" && feature.strand === -1), "reverse promoter imported");
  ok(parsed.plasmid.features.some((feature) => feature.type === "primer_bind"), "primer binding feature imported");

  const csv = mod.serializeFeaturesToCsv(parsed.plasmid);
  ok(csv.startsWith("name,type,start,end,length,strand,color"), "feature table CSV exports header");
  ok(csv.includes("pMB1 origin public-style long label"), "feature table CSV includes long feature labels");

  const genbankOut = mod.plasmidToGenBank(parsed.plasmid);
  const roundTrip = mod.parseGenBank(genbankOut);
  ok(roundTrip.ok, "GenBank export round-trips through parser");
  eq(roundTrip.plasmid.length, parsed.plasmid.length, "round-trip keeps length");
  eq(roundTrip.plasmid.topology, parsed.plasmid.topology, "round-trip keeps topology");
  eq(roundTrip.plasmid.sequence, parsed.plasmid.sequence, "round-trip keeps sequence");
  ok(roundTrip.plasmid.features.some((feature) => feature.name === "Alpha A CDS"), "round-trip keeps user feature labels");
}

console.log("\nInvalid import recovery cases");
{
  const badFasta = mod.parseFasta("ATGCGTACGTAGCTA");
  ok(!badFasta.ok, "invalid FASTA without header fails");
  ok(badFasta.errors.some((error) => error.includes("No FASTA header")), "invalid FASTA explains missing header recovery");

  const badGenbank = mod.parseGenBank("FEATURES             Location/Qualifiers\nORIGIN\n        1 atgc\n//\n");
  ok(!badGenbank.ok, "invalid GenBank without LOCUS fails");
  ok(badGenbank.errors.some((error) => error.includes("No LOCUS")), "invalid GenBank explains missing LOCUS");

  const truncated = mod.parseGenBank(`LOCUS       trunc                 20 bp    DNA     linear   SYN 01-JAN-2026
FEATURES             Location/Qualifiers
ORIGIN
        1 atgcatgcat
//
`);
  ok(truncated.ok, "truncated GenBank stays recoverable");
  ok(truncated.warnings.some((warning) => warning.includes("does not match LOCUS length")), "truncated GenBank warns about length mismatch");
  eq(truncated.plasmid.sequence, undefined, "truncated GenBank drops unsafe partial sequence");
}

rmSync(tmpOut, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
