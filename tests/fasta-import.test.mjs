#!/usr/bin/env node
/**
 * Unit tests for the FASTA parser.
 *
 * Uses esbuild to bundle src/plasmid/fasta.ts, then dynamically imports
 * and runs the pure functions.
 */

import { build } from "esbuild";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, "..");

const tmpOut = mkdtempSync(join(tmpdir(), "fasta-test-"));
const bundlePath = join(tmpOut, "fasta.mjs");

await build({
  entryPoints: [resolve(repoRoot, "src/plasmid/fasta.ts")],
  outfile: bundlePath,
  format: "esm",
  platform: "node",
  bundle: true,
  logLevel: "silent",
});

const { parseFasta, fastaRecordToPlasmid } = await import(pathToFileURL(bundlePath).href);

// ── Harness ────────────────────────────────────────────────────────────────
let passed = 0;
let failed = 0;
function eq(a, b, label) {
  const sa = JSON.stringify(a), sb = JSON.stringify(b);
  if (sa === sb) {
    passed++;
    console.log(`  ok  ${label}`);
  } else {
    failed++;
    console.log(`  FAIL ${label}`);
    console.log(`    expected: ${sb}`);
    console.log(`    actual:   ${sa}`);
  }
}
function ok(cond, label) {
  if (cond) {
    passed++;
    console.log(`  ok  ${label}`);
  } else {
    failed++;
    console.log(`  FAIL ${label}`);
  }
}

// ── Single record ──────────────────────────────────────────────────────────
console.log("parseFasta — single record");

const singleFasta = `>pUC19 cloning vector, 2686 bp
ATGCATGCATGCATGCATGCATGCATGCATGCATGCATGCATGCATGCATGCATGCATGC
`;

{
  const r = parseFasta(singleFasta);
  ok(r.ok === true, "single record: ok=true");
  eq(r.records.length, 1, "single record: 1 record returned");
  eq(r.errors.length, 0, "single record: no errors");

  const rec = r.records[0];
  eq(rec.name, "pUC19", "single record: name extracted (first word)");
  eq(rec.description, "cloning vector, 2686 bp", "single record: description (rest of header)");
  eq(rec.header, "pUC19 cloning vector, 2686 bp", "single record: full raw header");
  eq(rec.sequence, "ATGCATGCATGCATGCATGCATGCATGCATGCATGCATGCATGCATGCATGCATGCATGC", "single record: sequence");
}

// ── Header without whitespace → full header as name ───────────────────────
console.log("\nparseFasta — header with no whitespace");
{
  const r = parseFasta(">simplename\nATGC\n");
  ok(r.ok, "no-whitespace header: ok");
  eq(r.records[0].name, "simplename", "no-whitespace: name = full header");
  eq(r.records[0].description, "", "no-whitespace: empty description");
}

// ── Multi-record parse ─────────────────────────────────────────────────────
console.log("\nparseFasta — multi-record");

const multiFasta = `>seq1 first sequence
ATGCATGC
>seq2 second sequence
GCTAGCTA
>seq3
TTTTAAAA
`;

{
  const r = parseFasta(multiFasta);
  ok(r.ok === true, "multi-record: ok=true");
  eq(r.records.length, 3, "multi-record: 3 records");
  eq(r.records[0].name, "seq1", "multi-record: first name");
  eq(r.records[1].name, "seq2", "multi-record: second name");
  eq(r.records[2].name, "seq3", "multi-record: third name");
  eq(r.records[0].sequence, "ATGCATGC", "multi-record: first sequence");
  eq(r.records[1].sequence, "GCTAGCTA", "multi-record: second sequence");
  eq(r.records[2].sequence, "TTTTAAAA", "multi-record: third sequence");
}

// ── Multi-line sequence concatenation ────────────────────────────────────
console.log("\nparseFasta — multi-line sequence");

const multiLineFasta = `>longseq
ATGCATGC
GCTAGCTA
TTTTAAAA
CCCCGGGG
`;

{
  const r = parseFasta(multiLineFasta);
  ok(r.ok, "multi-line: ok");
  eq(r.records[0].sequence, "ATGCATGCGCTAGCTATTTTAAAACCCCGGGG", "multi-line: sequences concatenated");
}

// ── Comment lines (;) are skipped ────────────────────────────────────────
console.log("\nparseFasta — comment lines");

const commentFasta = `; This is a comment
; Another comment
>myseq description
; inline comment between header and seq should be skipped
ATGCATGC
`;

{
  const r = parseFasta(commentFasta);
  ok(r.ok, "comments: ok");
  eq(r.records.length, 1, "comments: 1 record");
  eq(r.records[0].name, "myseq", "comments: name correct");
  eq(r.records[0].sequence, "ATGCATGC", "comments: sequence correct");
}

// ── Whitespace and digit stripping ────────────────────────────────────────
console.log("\nparseFasta — whitespace/digit stripping (numbered FASTA)");

const numberedFasta = `>numbered
1 ATGC ATGC
11 GCTA GCTA
21 TTTT
`;

{
  const r = parseFasta(numberedFasta);
  ok(r.ok, "numbered: ok");
  eq(r.records[0].sequence, "ATGCATGCGCTAGCTATTTT", "numbered: digits and spaces stripped");
}

// ── Case normalization ────────────────────────────────────────────────────
console.log("\nparseFasta — lowercase → uppercase normalization");

const lowercaseFasta = `>lowercase
atgcATGCatgc
`;

{
  const r = parseFasta(lowercaseFasta);
  ok(r.ok, "lowercase: ok");
  eq(r.records[0].sequence, "ATGCATGCATGC", "lowercase: normalized to uppercase");
}

// ── IUPAC ambiguity bases preserved ──────────────────────────────────────
console.log("\nparseFasta — IUPAC ambiguity codes preserved");

const iupacFasta = `>iupac
ACGTNRYSWKMBDHV
`;

{
  const r = parseFasta(iupacFasta);
  ok(r.ok, "IUPAC: ok");
  eq(r.records[0].sequence, "ACGTNRYSWKMBDHV", "IUPAC: all ambiguity codes preserved");
  eq(r.warnings.length, 0, "IUPAC: no warnings for valid IUPAC bases");
}

// ── Blank lines between records tolerated ────────────────────────────────
console.log("\nparseFasta — blank lines between records");

const blankLinesFasta = `>first

ATGC


>second
GCTA

`;

{
  const r = parseFasta(blankLinesFasta);
  ok(r.ok, "blank lines: ok");
  eq(r.records.length, 2, "blank lines: 2 records");
  eq(r.records[0].sequence, "ATGC", "blank lines: first sequence correct");
  eq(r.records[1].sequence, "GCTA", "blank lines: second sequence correct");
}

// ── Non-IUPAC characters → warning but still parse ───────────────────────
console.log("\nparseFasta — non-IUPAC chars → warning");

const nonIupacFasta = `>nonstandard
ATGCXYZ
`;

{
  const r = parseFasta(nonIupacFasta);
  // Records are present but a warning is emitted.
  eq(r.records.length, 1, "non-IUPAC: record still parsed");
  ok(r.warnings.length > 0, "non-IUPAC: warning emitted");
  eq(r.records[0].sequence, "ATGCXYZ", "non-IUPAC: sequence included as-is");
}

// ── Empty input → error ───────────────────────────────────────────────────
console.log("\nparseFasta — empty input");

{
  const r = parseFasta("");
  ok(r.ok === false, "empty: ok=false");
  ok(r.errors.length > 0, "empty: error(s) present");
  eq(r.records.length, 0, "empty: no records");
  ok(r.errors[0].toLowerCase().includes("empty"), "empty: error mentions 'empty'");
}

// ── Whitespace-only input → error ─────────────────────────────────────────
console.log("\nparseFasta — whitespace-only input");

{
  const r = parseFasta("   \n\n   ");
  ok(r.ok === false, "whitespace-only: ok=false");
  ok(r.errors.length > 0, "whitespace-only: error(s) present");
}

// ── No header → error ──────────────────────────────────────────────────────
console.log("\nparseFasta — no header line");

{
  const r = parseFasta("ATGCATGCATGC\nGCTAGCTA\n");
  ok(r.ok === false, "no header: ok=false");
  ok(r.errors.length > 0, "no header: error(s) present");
  eq(r.records.length, 0, "no header: no records");
  ok(r.errors[0].includes("Line 1, column 1"), "no header: error includes line/column pointer");
  ok(r.errors[0].includes("^"), "no header: error includes caret pointer");
}

// ── Record with empty sequence → error ────────────────────────────────────
console.log("\nparseFasta — record with empty sequence");

{
  const r = parseFasta(">emptyseq\n>nextseq\nATGC\n");
  // The empty-sequence record generates an error; the valid one is skipped from records.
  ok(r.errors.length > 0, "empty seq: error for empty-sequence record");
  ok(r.errors[0].toLowerCase().includes("empty"), "empty seq: error mentions 'empty'");
  ok(r.errors[0].includes("Line 1, column 1"), "empty seq: error includes header line pointer");
}

// ── Non-IUPAC diagnostics include a line/column pointer when possible ──────
console.log("\nparseFasta — non-IUPAC diagnostic pointer");

{
  const r = parseFasta(">bad\nACG T\nNNZ\n");
  ok(r.ok, "non-IUPAC pointer: parse still returns record");
  ok(r.warnings.length > 0, "non-IUPAC pointer: warning emitted");
  ok(r.warnings[0].includes("Line 3, column 3"), "non-IUPAC pointer: warning includes first invalid position");
  ok(r.warnings[0].includes("^"), "non-IUPAC pointer: warning includes caret pointer");
}

// ── Resource limits and model-boundary validation ────────────────────────
console.log("\nparseFasta — resource limits and model boundary");
{
  const bounded = parseFasta(">one\nATGC\n", { limits: { maxInputChars: 4 } });
  ok(!bounded.ok, "input limit: oversized text is rejected before line splitting");
  ok(bounded.errors.some((error) => /input is/.test(error)), "input limit: error reports measured size");

  const tooMany = parseFasta(">one\nA\n>two\nT\n", { limits: { maxRecordCount: 1 } });
  ok(!tooMany.ok, "record limit: excess records fail closed");
  ok(tooMany.errors.some((error) => /more than 1 records/.test(error)), "record limit: error explains the cap");

  const tooLongHeader = parseFasta(">header\nA\n", { limits: { maxHeaderChars: 3 } });
  ok(!tooLongHeader.ok, "header limit: oversized header is not imported");
  ok(tooLongHeader.errors.some((error) => /character header/.test(error)), "header limit: error identifies header size");

  const parsed = parseFasta(">safe\nATGC\n");
  const record = parsed.records[0];
  let threw = false;
  try {
    fastaRecordToPlasmid({ ...record, name: "bad\u2028name" }, "linear");
  } catch {
    threw = true;
  }
  ok(threw, "model boundary: control characters in FASTA names are rejected");
  threw = false;
  try {
    fastaRecordToPlasmid(record, "unknown");
  } catch {
    threw = true;
  }
  ok(threw, "model boundary: invalid topology is rejected");
}

// ── fastaRecordToPlasmid — basic shape ────────────────────────────────────
console.log("\nfastaRecordToPlasmid — basic shape");

{
  const record = {
    header: "pBR322 high-copy plasmid",
    name: "pBR322",
    description: "high-copy plasmid",
    sequence: "ATGCATGCATGC",
  };
  const plasmid = fastaRecordToPlasmid(record, "circular");
  eq(plasmid.name, "pBR322", "toPlasmid: name from record.name");
  eq(plasmid.length, 12, "toPlasmid: length = sequence.length");
  eq(plasmid.topology, "circular", "toPlasmid: topology parameter respected (circular)");
  eq(plasmid.features, [], "toPlasmid: features is empty array");
  eq(plasmid.sequence, "ATGCATGCATGC", "toPlasmid: sequence preserved");
}

// ── fastaRecordToPlasmid — linear topology ────────────────────────────────
console.log("\nfastaRecordToPlasmid — linear topology");

{
  const record = {
    header: "chrI S. cerevisiae chromosome I",
    name: "chrI",
    description: "S. cerevisiae chromosome I",
    sequence: "GCTAGCTAGCTA",
  };
  const plasmid = fastaRecordToPlasmid(record, "linear");
  eq(plasmid.topology, "linear", "toPlasmid: topology parameter respected (linear)");
  eq(plasmid.length, 12, "toPlasmid: length correct for linear");
}

// ── NCBI field-separated header: `>ACCESSION |Title` ───────────────────
console.log("\nparseFasta — NCBI `>accession |title` header");

{
  // NCBI Virus and Datasets downloads separate header fields with "|".
  // pBR322 is GenBank J01749.1; the starter vault carries its 4,361 bases.
  const note = readFileSync(resolve(repoRoot, "samples/starter-vault/MolBio Samples/02 - pBR322.md"), "utf8");
  const block = note.slice(note.indexOf("sequence: |\n") + "sequence: |\n".length);
  const bases = block.split("\n").filter((line) => /^ {2}[ACGT]+$/.test(line)).map((line) => line.trim()).join("");
  eq(bases.length, 4361, "NCBI header: J01749.1 sample has 4,361 bp");
  for (const header of [
    "J01749.1 |Cloning vector pBR322, complete sequence",
    "J01749.1 | Cloning vector pBR322, complete sequence",
  ]) {
    const r = parseFasta(`>${header}\n${bases.match(/.{1,70}/g).join("\n")}\n`);
    ok(r.ok, `NCBI header ${JSON.stringify(header)}: ok`);
    eq(r.records[0].name, "J01749.1", "NCBI header: name is the accession");
    eq(r.records[0].description, "Cloning vector pBR322, complete sequence", "NCBI header: description has no leading bar");
    eq(r.records[0].header, header, "NCBI header: raw header kept");
    eq(r.records[0].sequence.length, 4361, "NCBI header: full sequence");
  }
  const fields = parseFasta(`>J01749.1 |Cloning vector pBR322, complete sequence|1979\n${bases}\n`);
  eq(fields.records[0].description, "Cloning vector pBR322, complete sequence|1979", "NCBI header: later fields stay");
  // NCBI BLAST database identifiers keep their bars: `gb|accession|locus`.
  const blastId = parseFasta(`>gb|J01749.1|SYNPBR322 Cloning vector pBR322, complete sequence\n${bases}\n`);
  eq(blastId.records[0].name, "gb|J01749.1|SYNPBR322", "BLAST identifier: bars inside the identifier stay");
  eq(blastId.records[0].description, "Cloning vector pBR322, complete sequence", "BLAST identifier: description unchanged");
}

// ── Full round-trip: parse then convert ──────────────────────────────────
console.log("\nparseFasta + fastaRecordToPlasmid — round-trip");

{
  const fasta = `>myplasmid A test plasmid
ATGCNNNATGCGTA
`;
  const res = parseFasta(fasta);
  ok(res.ok, "round-trip: parse ok");
  const plasmid = fastaRecordToPlasmid(res.records[0], "circular");
  eq(plasmid.name, "myplasmid", "round-trip: name");
  eq(plasmid.length, 14, "round-trip: length");
  eq(plasmid.topology, "circular", "round-trip: topology");
  eq(plasmid.features.length, 0, "round-trip: no features");
  eq(plasmid.sequence, "ATGCNNNATGCGTA", "round-trip: sequence");
}

// ── Report ────────────────────────────────────────────────────────────────
rmSync(tmpOut, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
