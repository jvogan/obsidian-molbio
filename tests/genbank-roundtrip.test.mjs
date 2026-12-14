#!/usr/bin/env node
/**
 * Unit tests for the GenBank flat-file parser.
 *
 * Uses a small synthetic GenBank record that exercises the tricky bits:
 * simple ranges, complement, join, multi-line qualifiers, and an ORIGIN
 * block with position numbers.
 */

import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, "..");

const tmpOut = mkdtempSync(join(process.env.MOLBIO_TEST_TMP_DIR ?? tmpdir(), "genbank-test-"));
const bundlePath = join(tmpOut, "genbank.mjs");

await build({
  entryPoints: [resolve(repoRoot, "src/plasmid/genbank.ts")],
  outfile: bundlePath,
  format: "esm",
  platform: "node",
  bundle: true,
  logLevel: "silent",
});

const { parseGenBank, plasmidToGenBank, plasmidToMarkdownNote } = await import(pathToFileURL(bundlePath).href);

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

// ── Fixture: a tiny but realistic GenBank record ──────────────────────────
const tinyGB = `LOCUS       testPlasmid             60 bp    DNA     circular SYN 01-JAN-2026
DEFINITION  A synthetic test plasmid for the parser.
ACCESSION   TEST001
FEATURES             Location/Qualifiers
     source          1..60
                     /organism="synthetic construct"
     CDS             1..30
                     /gene="fakeA"
                     /label="Fake A CDS"
                     /product="multi-word
                     product name"
     promoter        complement(35..45)
                     /label="Rev prom"
     misc_feature    join(50..55,58..60)
                     /note="a join feature"
ORIGIN
        1 atgaatgcga tgcagcgtgc cgtagcgatt cgcagctgag tcgatcgagc gcgatttcga
//
`;

console.log("parseGenBank — happy path");
const res = parseGenBank(tinyGB);
ok(res.ok === true, "parser returned ok=true");
eq(res.plasmid.name, "testPlasmid", "locus name");
eq(res.plasmid.length, 60, "length");
eq(res.plasmid.topology, "circular", "topology");
eq(res.plasmid.features.length, 3, "3 representable features");

// CDS with multi-line product qualifier
const cds = res.plasmid.features.find((f) => f.name.toLowerCase().includes("fake"));
ok(cds != null, "CDS feature found");
eq(cds.name, "Fake A CDS", "uses /label over /gene");
eq(cds.start, 1, "CDS start");
eq(cds.end, 30, "CDS end");
eq(cds.strand, 1, "CDS strand +");
eq(cds.type, "CDS", "CDS type");

// complement() → strand -1
const prom = res.plasmid.features.find((f) => f.name === "Rev prom");
ok(prom != null, "complement feature found");
eq(prom.strand, -1, "complement → strand -1");
eq(prom.start, 35, "complement start (inner range)");
eq(prom.end, 45, "complement end");
eq(prom.type, "promoter", "promoter type");

// Disjoint join() remains separate from the single-range Feature model.
// Its parts must not falsely annotate the gap at bp 56..57.
const misc = res.plasmid.features.find((f) => f.type === "misc_feature" && f.name.includes("join"));
ok(misc == null, "disjoint join feature is skipped, not flattened");
ok(
  res.plasmid.multipart?.features.some((feature) => feature.name.includes("join")),
  "disjoint join is retained in the read-only multipart collection",
);

// Sequence from ORIGIN
eq(res.plasmid.sequence.length, 60, "sequence length 60");
eq(res.plasmid.sequence.slice(0, 10), "ATGAATGCGA", "sequence start");
eq(res.plasmid.sequence.slice(-10), "GCGATTTCGA", "sequence end");
// Ensure only A/C/G/T (the fixture has no Ns).
ok(/^[ACGT]+$/.test(res.plasmid.sequence), "sequence uppercase ACGT only");

// ── Minimal LOCUS without FEATURES ──────────────────────────────────────────
console.log("\nparseGenBank — no features section");
// 100 bp of sequence across two ORIGIN lines (60 + 40).
const noFeatures = `LOCUS       barebones             100 bp    DNA     linear   SYN 01-JAN-2026
ORIGIN
        1 atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc
       61 atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc
//
`;
const r2 = parseGenBank(noFeatures);
ok(r2.ok, "parsed ok without features");
eq(r2.plasmid.name, "barebones", "name");
eq(r2.plasmid.topology, "linear", "linear topology");
eq(r2.plasmid.features.length, 0, "zero features");
eq(r2.plasmid.sequence.length, 100, "sequence 100 bp");
ok(r2.warnings.length > 0, "warned about missing features");

// ── Missing LOCUS → fatal error ───────────────────────────────────────────
console.log("\nparseGenBank — missing LOCUS");
const noLocus = `FEATURES             Location/Qualifiers
     source          1..10
ORIGIN
        1 atcgatcgat
//
`;
const r3 = parseGenBank(noLocus);
ok(!r3.ok, "ok=false without LOCUS");
ok(r3.errors.length > 0, "error message about missing LOCUS");
// A missing-LOCUS error carries a gcc-style line/column pointer.
ok(r3.errors[0].includes("Line 1, column 1"), "missing LOCUS: error includes line/column pointer");
ok(r3.errors[0].includes("^"), "missing LOCUS: error includes caret pointer");

// ── LOCUS without name/length → pointer at LOCUS line ─────────────────────
console.log("\nparseGenBank — malformed LOCUS (no name/length)");
{
  const badLocus = `LOCUS bad
ORIGIN
        1 atcgatcgat
//
`;
  const r = parseGenBank(badLocus);
  ok(!r.ok, "malformed LOCUS: ok=false");
  ok(r.errors.length > 0, "malformed LOCUS: error present");
  // The error points at the offending source line.
  ok(r.errors[0].includes("Line 1"), "malformed LOCUS: error points at line 1");
  ok(r.errors[0].includes("^"), "malformed LOCUS: error includes caret");
  ok(r.errors[0].includes("LOCUS bad"), "malformed LOCUS: error echoes the offending line");
}

// ── Malformed FEATURES line → warning with line pointer ──────────────────
console.log("\nparseGenBank — malformed FEATURES line emits pointer warning");
{
  // Note the FEATURES key line has no location field, which makes the regex
  // fail. The parser should emit a warning with a pointer at the bad line.
  const badFeatures = `LOCUS       gbBadFeat               20 bp    DNA     circular SYN 01-JAN-2026
FEATURES             Location/Qualifiers
     mystery
                     /label="huh"
ORIGIN
        1 atcgatcgatcgatcgatcg
//
`;
  const r = parseGenBank(badFeatures);
  ok(r.ok, "malformed FEATURES line: parser keeps going (ok=true)");
  // The malformed line is at line 3 (1-based) in the source above.
  const malformedWarning = r.warnings.find((w) => w.includes("malformed FEATURES"));
  ok(malformedWarning != null, "malformed FEATURES: warning emitted");
  if (malformedWarning) {
    ok(malformedWarning.includes("Line 3"), "malformed FEATURES: warning points at line 3");
    ok(malformedWarning.includes("^"), "malformed FEATURES: warning includes caret");
  }
}

// ── Feature with out-of-range location → warning with line pointer ───────
console.log("\nparseGenBank — out-of-range feature emits pointer warning");
{
  const oorFeatures = `LOCUS       gbOOR                   10 bp    DNA     circular SYN 01-JAN-2026
FEATURES             Location/Qualifiers
     CDS             50..99
                     /label="too far"
ORIGIN
        1 atcgatcgat
//
`;
  const r = parseGenBank(oorFeatures);
  ok(r.ok, "out-of-range feature: parser still ok");
  const oorWarning = r.warnings.find((w) => w.includes("out-of-range"));
  ok(oorWarning != null, "out-of-range: warning emitted");
  if (oorWarning) {
    ok(oorWarning.includes("Line 3"), "out-of-range: warning points at the feature line");
    ok(oorWarning.includes("^"), "out-of-range: warning includes caret");
  }
}

// ── plasmidToGenBank — serializer output basics ───────────────────────────
console.log("\nplasmidToGenBank — output basics");

/** Minimal plasmid fixture used across round-trip tests. */
const simplePlasmid = {
  name: "pTest",
  length: 60,
  topology: "circular",
  features: [
    { name: "GFP", start: 1, end: 30, strand: 1, type: "CDS" },
    { name: "T7prom", start: 35, end: 45, strand: -1, type: "promoter" },
    { name: "misc1", start: 50, end: 60, strand: 0, type: "misc_feature" },
  ],
  sequence: "ATGAATGCGATGCAGCGTGCCGTAGCGATTCGCAGCTGAGTCGATCGAGCGCGATTTCGA",
};

const gbOut = plasmidToGenBank(simplePlasmid);
ok(typeof gbOut === "string" && gbOut.length > 0, "plasmidToGenBank returns non-empty string");
ok(gbOut.includes("LOCUS"), "output has LOCUS line");
ok(gbOut.includes("FEATURES"), "output has FEATURES section");
ok(gbOut.includes("ORIGIN"), "output has ORIGIN section");
ok(gbOut.trimEnd().endsWith("//"), "output ends with //");
ok(gbOut.includes("pTest"), "output contains plasmid name");
ok(gbOut.includes("60"), "output contains length");
ok(gbOut.includes("circular"), "output contains topology");

// ── plasmidToGenBank — round-trip: parse(serialize(P)) ≈ P ──────────────
console.log("\nplasmidToGenBank — round-trip");

const rt = parseGenBank(gbOut);
ok(rt.ok === true, "round-trip: parse returns ok=true");
eq(rt.plasmid.name, simplePlasmid.name, "round-trip: name preserved");
eq(rt.plasmid.length, simplePlasmid.length, "round-trip: length preserved");
eq(rt.plasmid.topology, simplePlasmid.topology, "round-trip: topology preserved");

// Features: source is auto-emitted by serializer, so parsed result has N+1 features.
// Verify each of the user features survived round-trip.
const rtFeats = rt.plasmid.features.filter((f) => f.type !== "source");
eq(rtFeats.length, simplePlasmid.features.length, "round-trip: feature count preserved");

const gfp = rtFeats.find((f) => f.name === "GFP");
ok(gfp != null, "round-trip: GFP feature found");
eq(gfp.start, 1, "round-trip: GFP start");
eq(gfp.end, 30, "round-trip: GFP end");
eq(gfp.strand, 1, "round-trip: GFP strand +1");
eq(gfp.type, "CDS", "round-trip: GFP type CDS");

const t7 = rtFeats.find((f) => f.name === "T7prom");
ok(t7 != null, "round-trip: T7prom feature found");
eq(t7.strand, -1, "round-trip: complement strand -1");
eq(t7.start, 35, "round-trip: T7prom start");
eq(t7.end, 45, "round-trip: T7prom end");

// Sequence round-trip.
eq(rt.plasmid.sequence, simplePlasmid.sequence, "round-trip: sequence preserved");

// Long human-facing names belong in DEFINITION while LOCUS remains a short,
// standards-safe identifier. The parser must restore the complete name.
const longConstructName = "pVeryLongHumanReadableConstructName_AlphaBeta";
const longFeatureLabel = "this is a deliberately long biologically meaningful feature label alpha beta gamma";
const longIdentityPlasmid = {
  id: "mbp_LongName1",
  name: longConstructName,
  length: 60,
  topology: "linear",
  features: [{
    id: "mbf_LongLabel1",
    name: longFeatureLabel,
    start: 2,
    end: 40,
    strand: 1,
    type: "mRNA",
    source: "imported",
  }],
  sequence: simplePlasmid.sequence,
};
const longIdentityGb = plasmidToGenBank(longIdentityPlasmid);
const longIdentityRt = parseGenBank(longIdentityGb);
ok(longIdentityRt.ok, "long identity: exported record parses");
eq(longIdentityRt.plasmid.name, longConstructName, "long identity: DEFINITION restores full construct name");
const naturalUnderscoreLocus = `LOCUS       natural_name_             12 bp    DNA     linear   SYN 01-JAN-2026
DEFINITION  natural name_ descriptive external record.
ORIGIN
        1 acgtacgtacgt
//`;
eq(
  parseGenBank(naturalUnderscoreLocus).plasmid.name,
  "natural_name_",
  "external LOCUS ending in underscore is not mistaken for our 24-character truncation marker",
);
eq(
  longIdentityRt.plasmid.features.find((f) => f.type !== "source")?.name,
  longFeatureLabel,
  "long identity: full feature label remains in the model",
);
eq(
  longIdentityRt.plasmid.features.find((f) => f.type !== "source")?.source,
  "imported",
  "long identity: GenBank-import provenance is explicit",
);
ok(longIdentityGb.includes("     mRNA"), "long identity: original mRNA key is emitted");
const longIdentityGb2 = plasmidToGenBank(longIdentityRt.plasmid);
ok(longIdentityGb2.includes("     mRNA"), "long identity: original feature key survives a second export");
const longIdentityNote = plasmidToMarkdownNote(longIdentityRt.plasmid, { timestamp: "2026-08-07" });
ok(longIdentityNote.includes('id: "mbf_LongLabel1"'), "markdown import note preserves feature id");
ok(longIdentityNote.includes('source: "imported"'), "markdown import note preserves feature source");

const qualifierRich = `LOCUS       qualifierRich           20 bp    DNA     linear   SYN 01-JAN-2026
FEATURES             Location/Qualifiers
     CDS             2..18
                     /label="qualifier-rich CDS"
                     /gene="abcD"
                     /codon_start=2
                     /db_xref="GeneID:123"
ORIGIN
        1 atgcatgcat gcatgcatgc
//
`;
const qualifierRichParsed = parseGenBank(qualifierRich);
const qualifierRichFeature = qualifierRichParsed.plasmid.features[0];
ok(/GenBank qualifier/.test(qualifierRichFeature.notes ?? ""), "unmodeled qualifiers are retained as feature metadata");
const qualifierRichExport = plasmidToGenBank(qualifierRichParsed.plasmid);
ok(qualifierRichExport.includes('/gene="abcD"'), "gene qualifier survives import/export");
ok(qualifierRichExport.includes('/codon_start=2'), "codon_start qualifier survives import/export");
ok(qualifierRichExport.includes('/db_xref="GeneID:123"'), "db_xref qualifier survives import/export");
ok(!qualifierRichExport.includes('/note="[GenBank qualifier:'), "qualifier metadata is not leaked as GenBank prose");

console.log("\nGenBank repeated qualifier fidelity");
const repeatedQualifierSource = `LOCUS       repeatedQuals           40 bp    DNA     linear   SYN 01-JAN-2026
FEATURES             Location/Qualifiers
     CDS             2..35
                     /label="qualifier ""holder"""
                     /note="primary ""quoted"" note"
                     /note="secondary line with ""embedded""
                     quote and continuation"
                     /db_xref="GeneID:123"
                     /db_xref="UniProtKB/Swiss-Prot:P00001"
                     /ApEinfo_revcolor="#13579b"
                     /molbio_id="mbf_repeat_primary"
                     /molbio_id="mbf_repeat_stale"
ORIGIN
        1 atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc
//
`;
const repeatedParsed = parseGenBank(repeatedQualifierSource);
ok(repeatedParsed.ok, "repeated qualifiers: source parses");
const repeatedFeature = repeatedParsed.plasmid.features.find((f) => f.type === "CDS");
eq(repeatedFeature?.name, 'qualifier "holder"', "repeated qualifiers: escaped label is decoded");
eq(repeatedFeature?.id, "mbf_repeat_primary", "repeated private qualifier: first typed value remains authoritative");
eq(repeatedFeature?.color, "#13579b", "ApE reverse-color-only: model retains the color");
ok(repeatedFeature?.notes?.startsWith('primary "quoted" note'), "repeated notes: first prose note stays user-visible");
ok(repeatedFeature?.notes?.includes("secondary line with"), "repeated notes: later values are retained as reversible metadata");

const repeatedMarkdown = plasmidToMarkdownNote(repeatedParsed.plasmid, { timestamp: "2026-08-07" });
ok(repeatedMarkdown.includes("GenBank qualifier:"), "repeated qualifiers survive into canonical markdown metadata");
ok(repeatedMarkdown.includes("UniProtKB/Swiss-Prot:P00001"), "canonical markdown retains the second db_xref");
ok(repeatedMarkdown.includes("secondary line with"), "canonical markdown retains the multiline note value");

const repeatedExport = plasmidToGenBank(repeatedParsed.plasmid);
eq((repeatedExport.match(/\/db_xref=/g) ?? []).length, 2, "repeated db_xref: both values are exported");
ok(repeatedExport.includes('/db_xref="GeneID:123"'), "repeated db_xref: first value survives");
ok(repeatedExport.includes('/db_xref="UniProtKB/Swiss-Prot:P00001"'), "repeated db_xref: second value survives");
eq((repeatedExport.match(/\/note=/g) ?? []).length, 2, "repeated note: both values are exported");
ok(repeatedExport.includes('/note="primary ""quoted"" note"'), "escaped note: doubled quotes are restored");
ok(
  repeatedExport.includes('/note="secondary line with ""embedded"" quote and continuation"'),
  "multiline note: folded value and escaped quote are restored",
);
eq((repeatedExport.match(/\/ApEinfo_revcolor=/g) ?? []).length, 1, "ApE reverse-color-only: reverse qualifier is emitted once");
eq((repeatedExport.match(/\/ApEinfo_fwdcolor=/g) ?? []).length, 0, "ApE reverse-color-only: exporter does not invent a forward qualifier");
eq((repeatedExport.match(/\/molbio_id=/g) ?? []).length, 1, "private molbio qualifier is regenerated exactly once");
ok(!repeatedExport.includes("mbf_repeat_stale"), "stale duplicate private qualifier is not re-emitted");

const repeatedReparsed = parseGenBank(repeatedExport);
ok(repeatedReparsed.ok, "repeated qualifiers: exported record re-parses");
const repeatedExport2 = plasmidToGenBank(repeatedReparsed.plasmid);
eq((repeatedExport2.match(/\/db_xref=/g) ?? []).length, 2, "repeated db_xref count survives a second cycle");
eq((repeatedExport2.match(/\/note=/g) ?? []).length, 2, "repeated note count survives a second cycle");
eq((repeatedExport2.match(/\/ApEinfo_revcolor=/g) ?? []).length, 1, "reverse-only ApE color survives a second cycle");

const unsafeLocus = plasmidToGenBank({
  ...longIdentityPlasmid,
  name: "pVector / alpha β",
});
ok(/^LOCUS       pVector_alpha\s/m.test(unsafeLocus), "LOCUS token replaces unsafe characters and trims trailing underscores");
eq(parseGenBank(unsafeLocus).plasmid.name, "pVector / alpha β", "DEFINITION restores Unicode human name");

// Full DNA IUPAC alphabet must survive export/import byte-for-byte. Ambiguity
// codes carry biological meaning and must never be weakened to N.
const iupacPlasmid = {
  name: "pIupac",
  length: 15,
  topology: "linear",
  features: [],
  sequence: "ACGTNRYSWKMBDHV",
};
const iupacGb = plasmidToGenBank(iupacPlasmid);
ok(iupacGb.includes("acgtnryswk mbdhv"), "IUPAC round-trip: ORIGIN exports ambiguity codes");
const iupacRt = parseGenBank(iupacGb);
ok(iupacRt.ok, "IUPAC round-trip: exported record parses");
eq(iupacRt.plasmid.sequence, iupacPlasmid.sequence, "IUPAC round-trip: ambiguity codes preserved");

// ── plasmidToGenBank — round-trip: no sequence ───────────────────────────
console.log("\nplasmidToGenBank — round-trip no sequence");

const noSeqPlasmid = {
  name: "pNoSeq",
  length: 30,
  topology: "linear",
  features: [
    { name: "amp-R", start: 1, end: 20, strand: 1, type: "CDS", color: "#ff6600" },
  ],
  sequence: undefined,
};
const gbNoSeq = plasmidToGenBank(noSeqPlasmid);
const rtNoSeq = parseGenBank(gbNoSeq);
ok(rtNoSeq.ok, "round-trip no-seq: ok");
eq(rtNoSeq.plasmid.topology, "linear", "round-trip no-seq: linear topology");
eq(rtNoSeq.plasmid.sequence, undefined, "round-trip no-seq: sequence absent");
const ampR = rtNoSeq.plasmid.features.find((f) => f.name === "amp-R");
ok(ampR != null, "round-trip no-seq: CDS feature found");
eq(ampR.strand, 1, "round-trip no-seq: strand +1");
// Color qualifier round-trip (ApEinfo_fwdcolor).
eq(ampR.color, "#ff6600", "round-trip: ApEinfo color preserved");

// ── plasmidToGenBank — origin-wrapping feature ────────────────────────────
console.log("\nplasmidToGenBank — origin-wrapping feature");

const wrapPlasmid = {
  name: "pWrap",
  length: 60,
  topology: "circular",
  features: [
    { name: "wrap-gene", start: 55, end: 5, strand: 1, type: "gene" },
  ],
  sequence: "ATGAATGCGATGCAGCGTGCCGTAGCGATTCGCAGCTGAGTCGATCGAGCGCGATTTCGA",
};
const gbWrap = plasmidToGenBank(wrapPlasmid);
// The location should be expressed as join(55..60,1..5).
ok(gbWrap.includes("join(55..60,1..5)"), "origin-wrapping: join location emitted");
const rtWrap = parseGenBank(gbWrap);
ok(rtWrap.ok, "origin-wrapping: round-trip ok");
// Parser simplifies join() to outer bounds; start = min, end = max.
const wrapFeat = rtWrap.plasmid.features.find((f) => f.name === "wrap-gene");
ok(wrapFeat != null, "origin-wrapping: feature found after round-trip");

// ── plasmidToGenBank — options: accession ────────────────────────────────
console.log("\nplasmidToGenBank — options");

const gbAccession = plasmidToGenBank(simplePlasmid, { accession: "ABC123" });
ok(gbAccession.includes("ACCESSION   ABC123"), "options: accession line emitted");
const gbComment = plasmidToGenBank(simplePlasmid, { comment: "Test comment." });
ok(gbComment.includes("COMMENT"), "options: COMMENT line emitted");
const gbLocus = plasmidToGenBank(simplePlasmid, { locusName: "custom locus name" });
ok(gbLocus.startsWith("LOCUS       custom_locus_nam"), "options: a long LOCUS uses the clipped name without an accession");
const gbNoFeatures = plasmidToGenBank(simplePlasmid, { includeFeatures: false });
ok(!gbNoFeatures.includes("FEATURES"), "options: includeFeatures=false omits FEATURES section");
ok(!gbNoFeatures.includes('/label="GFP"'), "options: includeFeatures=false omits feature labels");
const gbNoSequence = plasmidToGenBank(simplePlasmid, { includeSequence: false });
ok(!gbNoSequence.includes("ORIGIN"), "options: includeSequence=false omits ORIGIN section");
const gbWrappedOrigin = plasmidToGenBank(simplePlasmid, { lineWidth: 20 });
ok(gbWrappedOrigin.includes("        1 atgaatgcga tgcagcgtgc"), "options: lineWidth=20 controls first ORIGIN line");
ok(gbWrappedOrigin.includes("       21 cgtagcgatt cgcagctgag"), "options: lineWidth=20 controls second ORIGIN line");

// ── Gene+CDS deduplication ────────────────────────────────────────────────

console.log("\ndeduplicateFeatures — gene+CDS same name+position remain distinct");
const dedupSamePos = `LOCUS       dedup1                 100 bp    DNA     circular SYN 01-JAN-2026
FEATURES             Location/Qualifiers
     gene            10..60
                     /gene="lacZ"
                     /label="lacZ"
     CDS             10..60
                     /gene="lacZ"
                     /label="lacZ"
ORIGIN
        1 atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc
       61 atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc
//
`;
const dr1 = parseGenBank(dedupSamePos);
ok(dr1.ok, "dedup1: parsed ok");
eq(dr1.plasmid.features.length, 2, "dedup1: gene and CDS are both preserved");
ok(dr1.plasmid.features.some((f) => f.type === "gene"), "dedup1: gene feature preserved");
ok(dr1.plasmid.features.some((f) => f.type === "CDS"), "dedup1: CDS feature preserved");

console.log("\ndeduplicateFeatures — gene+CDS different names → keep both");
const dedupDiffNames = `LOCUS       dedup2                 100 bp    DNA     circular SYN 01-JAN-2026
FEATURES             Location/Qualifiers
     gene            10..60
                     /label="geneA"
     CDS             10..60
                     /label="geneB"
ORIGIN
        1 atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc
       61 atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc
//
`;
const dr2 = parseGenBank(dedupDiffNames);
ok(dr2.ok, "dedup2: parsed ok");
eq(dr2.plasmid.features.length, 2, "dedup2: 2 features kept (different names)");

console.log("\ndeduplicateFeatures — positions differ by > 3 bp → keep both");
const dedupFarPos = `LOCUS       dedup3                 100 bp    DNA     circular SYN 01-JAN-2026
FEATURES             Location/Qualifiers
     gene            10..60
                     /label="myGene"
     CDS             14..60
                     /label="myGene"
ORIGIN
        1 atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc
       61 atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc
//
`;
const dr3 = parseGenBank(dedupFarPos);
ok(dr3.ok, "dedup3: parsed ok");
// start diff is 4 bp > 3, so both kept
eq(dr3.plasmid.features.length, 2, "dedup3: 2 features kept (start 4 bp apart)");

console.log("\ndeduplicateFeatures — gene+mRNA same position remain distinct");
const dedupMrna = `LOCUS       dedup4                 100 bp    DNA     circular SYN 01-JAN-2026
FEATURES             Location/Qualifiers
     gene            20..80
                     /label="brn3"
     mRNA            20..80
                     /label="brn3"
ORIGIN
        1 atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc
       61 atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc
//
`;
const dr4 = parseGenBank(dedupMrna);
ok(dr4.ok, "dedup4: parsed ok");
eq(dr4.plasmid.features.length, 2, "dedup4: gene and mRNA are both preserved");
ok(dr4.plasmid.features.some((f) => f.type === "gene"), "dedup4: gene feature preserved");
ok(dr4.plasmid.features.some((f) => /GenBank feature key: mRNA/.test(f.notes ?? "")), "dedup4: mRNA key provenance preserved");

console.log("\ndeduplicateFeatures — gene+CDS+mRNA same position remain distinct");
const dedupCdsMrna = `LOCUS       dedup5                 100 bp    DNA     circular SYN 01-JAN-2026
FEATURES             Location/Qualifiers
     gene            5..75
                     /label="foxP2"
     mRNA            5..75
                     /label="foxP2"
     CDS             5..75
                     /label="foxP2"
ORIGIN
        1 atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc
       61 atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc
//
`;
const dr5 = parseGenBank(dedupCdsMrna);
ok(dr5.ok, "dedup5: parsed ok");
eq(dr5.plasmid.features.length, 3, "dedup5: gene, CDS, and mRNA are all preserved");
ok(dr5.plasmid.features.some((f) => f.type === "gene"), "dedup5: gene type remains present");

console.log("\ndeduplicateFeatures — gene only (no matching CDS) → gene kept");
const dedupGeneOnly = `LOCUS       dedup6                 100 bp    DNA     circular SYN 01-JAN-2026
FEATURES             Location/Qualifiers
     gene            30..70
                     /label="orphanGene"
ORIGIN
        1 atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc
       61 atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc
//
`;
const dr6 = parseGenBank(dedupGeneOnly);
ok(dr6.ok, "dedup6: parsed ok");
eq(dr6.plasmid.features.length, 1, "dedup6: 1 feature kept (gene with no matching CDS)");
eq(dr6.plasmid.features[0].type, "gene", "dedup6: kept feature is gene");

console.log("\ndeduplicateFeatures — pET28a-LIC style snippet (gene+CDS+source)");
// Simulate a real NCBI record snippet: source + gene + CDS for same locus.
// All three annotations are semantically distinct and must survive.
const dedupPet28 = `LOCUS       EF442785_frag          200 bp    DNA     linear   SYN 01-JAN-2026
FEATURES             Location/Qualifiers
     source          1..200
                     /organism="Escherichia coli"
     gene            50..150
                     /gene="lacI"
                     /label="lacI"
     CDS             50..150
                     /gene="lacI"
                     /label="lacI"
                     /product="lac repressor"
ORIGIN
        1 atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc
       61 atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc
      121 atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc
      181 atgcatgcat gcatgcatgc
//
`;
const dr7 = parseGenBank(dedupPet28);
ok(dr7.ok, "dedup7: pET28a snippet parsed ok");
eq(dr7.plasmid.features.length, 3, "dedup7: source + gene + CDS all preserved");
ok(dr7.plasmid.features.some((f) => f.type === "CDS"), "dedup7: CDS feature present");
ok(dr7.plasmid.features.some((f) => f.type === "gene"), "dedup7: gene feature present");
ok(!dr7.warnings.some((w) => w.includes("Deduplicated")), "dedup7: no semantic annotation is reported as duplicate");

console.log("\ndeduplicateFeatures — exact duplicate entry collapses");
{
  const duplicate = `LOCUS       exactDup                20 bp    DNA     linear   SYN 01-JAN-2026
FEATURES             Location/Qualifiers
     promoter        2..8
                     /label="Pdup"
     promoter        2..8
                     /label="Pdup"
ORIGIN
        1 atgcatgcat gcatgcatgc
//
`;
  const parsed = parseGenBank(duplicate);
  eq(parsed.plasmid.features.length, 1, "exact duplicate: only one annotation retained");
  ok(parsed.warnings.some((w) => /exact duplicate GenBank feature/.test(w)), "exact duplicate: warning is explicit");
}

// ── Additional edge-case tests ────────────────────────────────────────────

// Sequence length mismatch in ORIGIN → parser drops sequence but keeps features
console.log("\nparseGenBank — truncated ORIGIN (length mismatch → no sequence)");
const truncatedOrigin = `LOCUS       truncated               30 bp    DNA     linear   SYN 01-JAN-2026
FEATURES             Location/Qualifiers
     CDS             1..10
                     /label="short"
ORIGIN
        1 atcgatcg
//
`;
{
  const tr = parseGenBank(truncatedOrigin);
  ok(tr.ok, "truncated origin: ok=true (features still parsed)");
  eq(tr.plasmid.sequence, undefined, "truncated origin: sequence absent (length mismatch)");
  ok(tr.plasmid.features.length > 0, "truncated origin: features still present");
  ok(tr.warnings.length > 0 || tr.errors.length > 0, "truncated origin: warning or error emitted");
}

// Empty string → fatal error
console.log("\nparseGenBank — empty string");
{
  const r = parseGenBank("");
  ok(!r.ok, "empty string: ok=false");
  ok(r.errors.length > 0, "empty string: error(s) present");
}

// LOCUS line with unusual capitalization in topology
console.log("\nparseGenBank — linear topology in LOCUS line");
{
  const linearLocus = `LOCUS       linPlasmid              20 bp    DNA     linear   SYN 01-JAN-2026
ORIGIN
        1 atcgatcgatcgatcgatcg
//
`;
  const r = parseGenBank(linearLocus);
  ok(r.ok, "linear locus: parsed ok");
  eq(r.plasmid.topology, "linear", "linear topology parsed correctly");
}

console.log("\nparseGenBank — missing topology is conservative and warned");
{
  const missingTopology = `LOCUS       unknownTopology         20 bp    DNA     SYN 01-JAN-2026
ORIGIN
        1 atgcatgcat gcatgcatgc
//
`;
  const r = parseGenBank(missingTopology);
  ok(r.ok, "missing topology: record remains importable");
  eq(r.plasmid.topology, "linear", "missing topology: conservative linear policy");
  ok(r.warnings.some((w) => /does not declare a recognized/.test(w)), "missing topology: explicit warning emitted");
}

// Feature with /note qualifier containing special characters
console.log("\nparseGenBank — feature with /note containing special characters");
const noteGB = `LOCUS       noteTest                20 bp    DNA     circular SYN 01-JAN-2026
FEATURES             Location/Qualifiers
     misc_feature    1..10
                     /note="special: chars & symbols"
ORIGIN
        1 atcgatcgatcgatcgatcg
//
`;
{
  const r = parseGenBank(noteGB);
  ok(r.ok, "note qualifier: parsed ok");
  ok(r.plasmid.features.length > 0, "note qualifier: feature present");
}

console.log("\nparseGenBank — doubled quotes in quoted qualifiers round-trip");
{
  const quoteGB = `LOCUS       quoteQuals              40 bp    DNA     circular SYN 01-JAN-2026
FEATURES             Location/Qualifiers
     promoter        1..8
                     /label="P""lac"" promoter"
     CDS             9..20
                     /product="enzyme ""alpha"""
     misc_feature    21..32
                     /label="note holder"
                     /note="requires ""fresh"" cells"
ORIGIN
        1 atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc
//
`;
  const parsed = parseGenBank(quoteGB);
  ok(parsed.ok, "doubled quotes: parsed ok");
  ok(parsed.plasmid.features.some((f) => f.name === 'P"lac" promoter'), "doubled quotes: /label unescaped");
  ok(parsed.plasmid.features.some((f) => f.name === 'enzyme "alpha"'), "doubled quotes: /product unescaped into name");
  eq(
    parsed.plasmid.features.find((f) => f.name === "note holder")?.notes,
    'requires "fresh" cells',
    "doubled quotes: /note unescaped into notes",
  );

  const reparsed = parseGenBank(plasmidToGenBank(parsed.plasmid));
  ok(reparsed.ok, "doubled quotes: round-trip parsed ok");
  ok(reparsed.plasmid.features.some((f) => f.name === 'P"lac" promoter'), "doubled quotes: /label survives round-trip");
  ok(reparsed.plasmid.features.some((f) => f.name === 'enzyme "alpha"'), "doubled quotes: /product-derived label survives round-trip");
  eq(
    reparsed.plasmid.features.find((f) => f.name === "note holder")?.notes,
    'requires "fresh" cells',
    "doubled quotes: /note survives round-trip",
  );
}

console.log("\nparseGenBank — invalid ORIGIN letters are rejected by sequence policy");
{
  const invalidOrigin = `LOCUS       invalidOrigin           12 bp    DNA     circular SYN 01-JAN-2026
FEATURES             Location/Qualifiers
     source          1..12
ORIGIN
        1 atgcxysw kmbd
//
`;
  const r = parseGenBank(invalidOrigin);
  ok(r.ok, "invalid origin: parsed as coordinate-only plasmid");
  eq(r.plasmid.sequence, undefined, "invalid origin: sequence dropped");
  ok(r.warnings.some((w) => /invalid sequence character/i.test(w)), "invalid origin: warning names invalid sequence characters");
  ok(r.warnings.some((w) => /IUPAC alphabet/.test(w)), "invalid origin: warning cites DNA IUPAC policy");
}

console.log("\nparseGenBank — embedded ORIGIN digits are not silently discarded");
{
  const embeddedDigitOrigin = `LOCUS       digitOrigin             12 bp    DNA     circular SYN 01-JAN-2026
FEATURES             Location/Qualifiers
     source          1..12
ORIGIN
        1 atgc1ryswkmbd
//
`;
  const r = parseGenBank(embeddedDigitOrigin);
  ok(r.ok, "embedded digit: record remains available as coordinate-only metadata");
  eq(r.plasmid.sequence, undefined, "embedded digit: altered sequence is not attached");
  ok(r.warnings.some((w) => /invalid sequence character/i.test(w) && w.includes("1")),
    "embedded digit: warning identifies the invalid sequence digit");
}

// plasmidToGenBank with an empty features array
console.log("\nplasmidToGenBank — empty features array");
{
  const noFeatPlasmid = {
    name: "pEmpty",
    length: 20,
    topology: "linear",
    features: [],
    sequence: "ATCGATCGATCGATCGATCG",
  };
  const gbOut = plasmidToGenBank(noFeatPlasmid);
  ok(typeof gbOut === "string" && gbOut.length > 0, "serializes without features");
  ok(gbOut.includes("pEmpty"), "name in output");
  // Round-trip
  const rt = parseGenBank(gbOut);
  ok(rt.ok, "round-trip empty features: ok");
  const feats = rt.plasmid.features.filter(f => f.type !== "source");
  eq(feats.length, 0, "round-trip: no non-source features");
}

// plasmidToGenBank — sequence with all bases (ACGT check)
console.log("\nplasmidToGenBank — all-bases sequence round-trip");
{
  const allBases = {
    name: "pAllBases",
    length: 12,
    topology: "circular",
    features: [],
    sequence: "AAACCCGGGTTT",
  };
  const gb = plasmidToGenBank(allBases);
  const rt = parseGenBank(gb);
  ok(rt.ok, "all-bases: round-trip ok");
  eq(rt.plasmid.sequence, "AAACCCGGGTTT", "all-bases sequence preserved");
}

// ── Origin-wrapping join() → canonical wrap encoding ──────────────────────
console.log("\nparseGenBank — origin-wrapping join() emits {start>end} encoding");
{
  // 100-bp circular plasmid with join(95..100,1..10). The wrap encoding for
  // our Feature type is { start: 95, end: 10 }, not the outer bounds
  // { start: 1, end: 100 }.
  const wrapJoin = `LOCUS       wrapJoin               100 bp    DNA     circular SYN 01-JAN-2026
FEATURES             Location/Qualifiers
     misc_feature    join(95..100,1..10)
                     /label="wrap"
ORIGIN
        1 atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc
       61 atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc
//
`;
  const r = parseGenBank(wrapJoin);
  ok(r.ok, "wrap join: parser returned ok=true");
  const feat = r.plasmid.features.find((f) => f.name === "wrap");
  ok(feat != null, "wrap join: feature found");
  if (feat) {
    eq(feat.start, 95, "wrap join: start = first segment's start (95)");
    eq(feat.end, 10, "wrap join: end = last segment's end (10)");
    ok(feat.start > feat.end, "wrap join: start > end (canonical wrap encoding)");
  }
}

console.log("\nparseGenBank — origin-wrapping complement(join(...)) preserves strand and wrap");
{
  const wrapComp = `LOCUS       wrapCompJoin           100 bp    DNA     circular SYN 01-JAN-2026
FEATURES             Location/Qualifiers
     misc_feature    complement(join(90..100,1..5))
                     /label="wrapRev"
ORIGIN
        1 atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc
       61 atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc
//
`;
  const r = parseGenBank(wrapComp);
  ok(r.ok, "wrap complement(join): parser returned ok=true");
  const feat = r.plasmid.features.find((f) => f.name === "wrapRev");
  ok(feat != null, "wrap complement(join): feature found");
  if (feat) {
    eq(feat.strand, -1, "wrap complement(join): strand -1");
    eq(feat.start, 90, "wrap complement(join): start = 90");
    eq(feat.end, 5, "wrap complement(join): end = 5");
  }
}

console.log("\nparseGenBank — disjoint non-wrap join on circular is retained separately");
{
  // Segments in increasing order on a circular plasmid are not an
  // origin-spanning feature. Flattening them would silently annotate the
  // unlisted 56..59 gap, so the importer must skip the feature.
  const noWrap = `LOCUS       noWrapJoin             100 bp    DNA     circular SYN 01-JAN-2026
FEATURES             Location/Qualifiers
     misc_feature    join(50..55,60..70)
                     /label="noWrap"
ORIGIN
        1 atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc
       61 atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc
//
`;
  const r = parseGenBank(noWrap);
  ok(r.ok, "non-wrap join: ok=true");
  const feat = r.plasmid.features.find((f) => f.name === "noWrap");
  ok(feat == null, "non-wrap join: disjoint feature skipped");
  ok(
    r.plasmid.multipart?.features.some((feature) => feature.name === "noWrap"),
    "non-wrap join: retained separately from ordinary features",
  );
}

console.log("\nparseGenBank — disjoint join on linear topology is skipped with a warning");
{
  // Linear molecules cannot encode an origin-spanning wrap. Flattening these
  // two distant segments to 1..100 would annotate nearly the whole molecule.
  const linearJoin = `LOCUS       linearJoin             100 bp    DNA     linear   SYN 01-JAN-2026
FEATURES             Location/Qualifiers
     misc_feature    join(95..100,1..10)
                     /label="linJoin"
ORIGIN
        1 atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc
       61 atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc
//
`;
  const r = parseGenBank(linearJoin);
  ok(r.ok, "linear join: ok=true");
  const feat = r.plasmid.features.find((f) => f.name === "linJoin");
  ok(feat == null, "linear join: never flattened into an ordinary feature");
  ok(
    r.plasmid.multipart?.features.some((feature) => feature.name === "linJoin"),
    "linear join: ordered parts retained read-only",
  );
}

console.log("\nGenBank round-trip — source feature prose and repeated qualifiers survive");
{
  const sourceQualifiers = `LOCUS       sourceMeta               40 bp    DNA     linear   SYN 01-JAN-2026
FEATURES             Location/Qualifiers
     source          1..40
                     /organism="synthetic construct"
                     /mol_type="other DNA"
                     /note="source provenance note"
                     /db_xref="taxon:32630"
                     /db_xref="BioProject:PRJTEST"
ORIGIN
        1 atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc
//
`;
  const first = parseGenBank(sourceQualifiers);
  ok(first.ok, "source qualifier fixture parses");
  const exported = plasmidToGenBank(first.plasmid);
  ok(exported.includes('/note="source provenance note"'), "source free-text note is re-emitted");
  eq((exported.match(/\/db_xref=/g) ?? []).length, 2, "both repeated source db_xref qualifiers are re-emitted");
  const second = parseGenBank(exported);
  ok(second.ok, "source qualifier second cycle parses");
  const source = second.plasmid.features.find((feature) => feature.type === "source");
  ok(source?.notes?.includes("source provenance note"), "source provenance remains in the model after a second cycle");
}

console.log("\nGenBank source qualifier quotes, integer bounds, and resource budgets");
const quotedSource = `LOCUS       quotedSource            40 bp    DNA     linear   SYN 01-JAN-2026
FEATURES             Location/Qualifiers
     source          1..40
                     /organism="Escherichia coli ""K-12"""
                     /mol_type="genomic DNA"
                     /organism="secondary organism"
                     /db_xref="taxon:562"
                     /note="source note"
ORIGIN
        1 atgcatgcat gcatgcatgc atgcatgcat gcatgcatgc
//
`;
const quotedSourceParsed = parseGenBank(quotedSource);
ok(quotedSourceParsed.ok, "quoted source: parses");
const quotedSourceExport = plasmidToGenBank(quotedSourceParsed.plasmid);
ok(quotedSourceExport.includes('/organism="Escherichia coli ""K-12"""'), "quoted source: embedded quotes survive export");
ok(quotedSourceExport.includes('/organism="secondary organism"'), "quoted source: repeated organism qualifier survives export");
ok(quotedSourceExport.includes('/note="source note"'), "quoted source: visible source note survives export");

const unsafeIntegerLocus = `LOCUS       unsafeInteger ${"9".repeat(40)} bp    DNA     linear   SYN 01-JAN-2026
ORIGIN
        1 atgc
//
`;
const unsafeIntegerResult = parseGenBank(unsafeIntegerLocus);
ok(!unsafeIntegerResult.ok, "unsafe LOCUS integer: parser fails closed");
ok(unsafeIntegerResult.errors.some((error) => /valid name and length/.test(error)), "unsafe LOCUS integer: error identifies the malformed length");

const unsafeFeatureInteger = `LOCUS       unsafeFeature           40 bp    DNA     linear   SYN 01-JAN-2026
FEATURES             Location/Qualifiers
     CDS             ${"9".repeat(40)}..${"9".repeat(40)}
                     /label="unsafe"
ORIGIN
        1 atgcatgcat gcatgcatgc gcatgcatgc gcatgcatgc
//
`;
const unsafeFeatureResult = parseGenBank(unsafeFeatureInteger);
ok(unsafeFeatureResult.ok, "unsafe feature integer: record remains recoverable");
eq(unsafeFeatureResult.plasmid.features.length, 0, "unsafe feature integer: annotation is not admitted");
ok(unsafeFeatureResult.warnings.some((warning) => /unsupported or malformed location/.test(warning)), "unsafe feature integer: warning is explicit");

const boundedInput = parseGenBank("LOCUS       tiny                    4 bp    DNA     linear   SYN 01-JAN-2026\nORIGIN\n        1 atgc\n//\n", {
  limits: { maxInputChars: 32 },
});
ok(!boundedInput.ok, "GenBank input budget: oversized text is rejected before line parsing");
ok(boundedInput.errors.some((error) => /input is/.test(error)), "GenBank input budget: error reports the measured size");

const boundedFeatures = parseGenBank(`LOCUS       manyFeatures             4 bp    DNA     linear   SYN 01-JAN-2026
FEATURES             Location/Qualifiers
     CDS             1..1
                     /label="one"
     CDS             2..2
                     /label="two"
ORIGIN
        1 atgc
//
`, { limits: { maxFeatureCount: 1 } });
ok(boundedFeatures.ok, "GenBank feature budget: bounded record remains recoverable");
eq(boundedFeatures.plasmid.features.length, 1, "GenBank feature budget: only the bounded feature count is materialized");
ok(boundedFeatures.warnings.some((warning) => /more than 1 entries/.test(warning)), "GenBank feature budget: truncation warning is explicit");

for (const [label, malformed] of [
  ["unsafe exporter length", { ...simplePlasmid, length: Number.MAX_SAFE_INTEGER + 1 }],
  ["mismatched exporter sequence", { ...simplePlasmid, length: 61 }],
  ["unsafe exporter accession", simplePlasmid],
]) {
  const options = label === "unsafe exporter accession" ? { accession: "bad\nACCESSION" } : undefined;
  let threw = false;
  try {
    plasmidToGenBank(malformed, options);
  } catch {
    threw = true;
  }
  ok(threw, `${label}: exporter rejects malformed model data`);
}

const controlSafeExport = plasmidToGenBank({
  ...simplePlasmid,
  features: [{
    name: "safe\rORIGIN\u2028injected",
    start: 1,
    end: 4,
    strand: 1,
    type: "CDS",
    notes: "note\u0000FEATURES\ncontinuation",
  }],
});
ok(!/[\r\u2028\u0000]/u.test(controlSafeExport), "qualifier exporter: record-breaking control characters are normalized");
ok(controlSafeExport.includes('/label="safe ORIGIN injected"'), "qualifier exporter: sanitized label remains readable");
ok(controlSafeExport.includes('/note="note FEATURES continuation"'), "qualifier exporter: sanitized note remains readable");

// ── Report ────────────────────────────────────────────────────────────────
rmSync(tmpOut, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
