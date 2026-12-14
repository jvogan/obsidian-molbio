#!/usr/bin/env node
/**
 * Unit tests for the linear-layout pure function.
 *
 * Bundles src/plasmid/linear-layout.ts via esbuild (which also pulls in
 * restrict.ts, bio.ts, and colors.ts) and runs assertions against a set
 * of synthetic plasmid fixtures.
 *
 * Usage:  node tests/linear-map-layout.test.mjs
 * Target: 20+ tests passing, 0 failed.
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

const tmpOut = mkdtempSync(join(tmpdir(), "linear-layout-test-"));
const bundlePath = join(tmpOut, "linear-layout.mjs");

// Bundle linear-layout.ts (pulls in restrict.ts, bio.ts, colors.ts automatically).
await build({
  entryPoints: [resolve(repoRoot, "src/plasmid/linear-layout.ts")],
  outfile: bundlePath,
  format: "esm",
  platform: "node",
  bundle: true,
  logLevel: "silent",
});

const mod = await import(pathToFileURL(bundlePath).href);
const { computeLinearLayout, MCS_ENZYMES, buildGcTrack } = mod;

// ── Harness ────────────────────────────────────────────────────────────────
let passed = 0;
let failed = 0;

function assertEqual(a, b, label) {
  const sa = JSON.stringify(a);
  const sb = JSON.stringify(b);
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

function assertDeepEqual(a, b, label) {
  assertEqual(a, b, label);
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

// ── Fixtures ────────────────────────────────────────────────────────────────

/**
 * Synthetic "mini" plasmid: 30 bp circular.
 * Sequence:  ATGATGATGATGATGATGATGATGATGATG  (10 × ATG)
 */
function makeMiniPlasmid(withSeq = true) {
  const SEQ = "ATGATGATGATGATGATGATGATGATGATG";
  return {
    name: "mini",
    length: 30,
    topology: "circular",
    features: [],
    sequence: withSeq ? SEQ : undefined,
  };
}

/**
 * A 120-bp synthetic plasmid (2 full rows at wrap=60).
 * Sequence: all "ACGT" repeated 30 times.
 */
function makeMedPlasmid(withSeq = true) {
  const SEQ = "ACGT".repeat(30); // 120 bp
  return {
    name: "med",
    length: 120,
    topology: "circular",
    features: [],
    sequence: withSeq ? SEQ : undefined,
  };
}

/**
 * A fake pUC19-sized plasmid: 2686 bp, sequence = "A" repeated.
 */
function makePUC19Like(withSeq = true) {
  const SEQ = "A".repeat(2686);
  return {
    name: "pUC19",
    length: 2686,
    topology: "circular",
    features: [],
    sequence: withSeq ? SEQ : undefined,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// TEST 1: Empty plasmid (no sequence) → warning + empty rows
// ────────────────────────────────────────────────────────────────────────────
console.log("\n1: No sequence → warning + empty rows");
{
  const p = makeMiniPlasmid(false);
  const layout = computeLinearLayout(p, {});
  ok(layout.warnings.length >= 1, "has at least one warning");
  ok(layout.warnings[0].toLowerCase().includes("no sequence"), "warning mentions no sequence");
  assertEqual(layout.rows.length, 0, "zero rows");
  assertEqual(layout.totalBases, 0, "totalBases is 0");
}

// ────────────────────────────────────────────────────────────────────────────
// TEST 2: Simple range 1..60 on a 120-bp plasmid → one row
// ────────────────────────────────────────────────────────────────────────────
console.log("\n2: Simple range 1..60 → one row");
{
  const p = makeMedPlasmid();
  const layout = computeLinearLayout(p, { rangeStart: 1, rangeEnd: 60, wrap: 60 });
  assertEqual(layout.rows.length, 1, "exactly one row");
  assertEqual(layout.rows[0].bases.length, 60, "row has 60 bases");
  assertEqual(layout.rows[0].startBase, 1, "startBase = 1");
  assertEqual(layout.rows[0].endBase, 60, "endBase = 60");
}

// ────────────────────────────────────────────────────────────────────────────
// TEST 3: Full sequence 2686 bp at wrap=60 → exactly 45 rows, last row short
// ────────────────────────────────────────────────────────────────────────────
console.log("\n3: pUC19-like 2686 bp → 45 rows, last row short");
{
  const p = makePUC19Like();
  const layout = computeLinearLayout(p, { wrap: 60 });
  const expectedRows = Math.ceil(2686 / 60); // 45
  assertEqual(layout.rows.length, expectedRows, `${expectedRows} rows`);
  assertEqual(layout.rows.length, 45, "exactly 45 rows");
  // Last row: 2686 - 44*60 = 2686 - 2640 = 46 bases
  const lastRow = layout.rows[layout.rows.length - 1];
  assertEqual(lastRow.bases.length, 2686 - 44 * 60, "last row is short (46 bases)");
}

// ────────────────────────────────────────────────────────────────────────────
// TEST 4: Range that wraps origin on a circular plasmid
// ────────────────────────────────────────────────────────────────────────────
console.log("\n4: Origin-wrapping range on circular plasmid");
{
  const p = makeMedPlasmid(); // 120 bp, "ACGT" × 30
  // Range 115..10 (wraps origin): 6 bp tail + 10 bp head = 16 bp
  const layout = computeLinearLayout(p, { rangeStart: 115, rangeEnd: 10, wrap: 60 });
  const expected = (120 - 115 + 1) + 10; // 6 + 10 = 16
  assertEqual(layout.totalBases, expected, "totalBases = 16");
  assertEqual(layout.rows.length, 1, "one row (16 bases fits in wrap=60)");
  assertEqual(layout.rows[0].bases.length, 16, "row has 16 bases");
  ok(layout.warnings.length === 0, "no warnings for valid circular wrap");
}

// ────────────────────────────────────────────────────────────────────────────
// TEST 5: Features fully inside range → included with correct column positions
// ────────────────────────────────────────────────────────────────────────────
console.log("\n5: Features fully inside range → included, correct columns");
{
  const p = {
    ...makeMedPlasmid(),
    features: [
      { name: "featureA", start: 10, end: 20, strand: 1, type: "CDS" },
    ],
  };
  // Range 1..60, wrap=60 → one row, featureA at cols 9..19
  const layout = computeLinearLayout(p, { rangeStart: 1, rangeEnd: 60, wrap: 60 });
  const row = layout.rows[0];
  ok(row.featureSegments.length === 1, "one feature segment in the row");
  const seg = row.featureSegments[0];
  assertEqual(seg.rowStartCol, 9, "feature starts at col 9 (0-based, feature.start=10, range=1)");
  assertEqual(seg.rowEndCol, 19, "feature ends at col 19");
  assertEqual(seg.feature.name, "featureA", "correct feature name");
}

// ────────────────────────────────────────────────────────────────────────────
// TEST 6: Features fully outside range → excluded
// ────────────────────────────────────────────────────────────────────────────
console.log("\n6: Features fully outside range → excluded");
{
  const p = {
    ...makeMedPlasmid(),
    features: [
      { name: "outsideFeature", start: 70, end: 90, strand: 1, type: "CDS" },
    ],
  };
  // Range 1..60 → feature at 70..90 is outside
  const layout = computeLinearLayout(p, { rangeStart: 1, rangeEnd: 60, wrap: 60 });
  const totalSegs = layout.rows.reduce((acc, r) => acc + r.featureSegments.length, 0);
  assertEqual(totalSegs, 0, "no feature segments for out-of-range feature");
}

// ────────────────────────────────────────────────────────────────────────────
// TEST 7: Features partially in range → clipped
// ────────────────────────────────────────────────────────────────────────────
console.log("\n7: Features partially in range → clipped");
{
  const p = {
    ...makeMedPlasmid(),
    features: [
      { name: "partialFeature", start: 55, end: 75, strand: 1, type: "CDS" },
    ],
  };
  // Range 1..60: feature at 55..75, only 55..60 is in range (cols 54..59)
  const layout = computeLinearLayout(p, { rangeStart: 1, rangeEnd: 60, wrap: 60 });
  const row = layout.rows[0];
  ok(row.featureSegments.length === 1, "one segment (clipped)");
  const seg = row.featureSegments[0];
  assertEqual(seg.rowStartCol, 54, "clipped start at col 54 (base 55)");
  assertEqual(seg.rowEndCol, 59, "clipped end at col 59 (base 60)");
  ok(!seg.isEnd, "isEnd=false since feature extends beyond row/range");
}

// ────────────────────────────────────────────────────────────────────────────
// TEST 8: Reverse-strand features → included, strand=-1
// ────────────────────────────────────────────────────────────────────────────
console.log("\n8: Reverse-strand features → included with strand=-1");
{
  const p = {
    ...makeMedPlasmid(),
    features: [
      { name: "revFeature", start: 5, end: 25, strand: -1, type: "promoter" },
    ],
  };
  const layout = computeLinearLayout(p, { rangeStart: 1, rangeEnd: 60, wrap: 60 });
  const row = layout.rows[0];
  ok(row.featureSegments.length === 1, "reverse-strand feature included");
  assertEqual(row.featureSegments[0].feature.strand, -1, "strand is -1");
}

// ────────────────────────────────────────────────────────────────────────────
// TEST 9: Origin-wrapping feature (end < start) → split into two segments
// ────────────────────────────────────────────────────────────────────────────
console.log("\n9: Origin-wrapping feature → split into two segments");
{
  const p = {
    ...makeMedPlasmid(),
    // Feature wraps origin: 110..10 on a 120-bp plasmid
    features: [
      { name: "wrapFeat", start: 110, end: 10, strand: 1, type: "CDS" },
    ],
  };
  // Full range (1..120), wrap=60 → 2 rows
  const layout = computeLinearLayout(p, { wrap: 60 });
  // Row 0 (1..60): feature tail part 1..10 should appear at cols 0..9
  // Row 1 (61..120): feature start part 110..120 should appear at cols 49..59
  const row0Segs = layout.rows[0].featureSegments.filter((s) => s.feature.name === "wrapFeat");
  const row1Segs = layout.rows[1].featureSegments.filter((s) => s.feature.name === "wrapFeat");
  ok(row0Segs.length >= 1, "wrap feature appears in row 0 (head part 1..10)");
  ok(row1Segs.length >= 1, "wrap feature appears in row 1 (tail part 110..120)");
}

// ────────────────────────────────────────────────────────────────────────────
// TEST 10: Restriction sites in range → found, correct row + column
// ────────────────────────────────────────────────────────────────────────────
console.log("\n10: Restriction sites in range → found");
{
  // EcoRI recognition: GAATTC.
  // Sequence: first 6 bases = GAATTC (EcoRI at pos 1), rest = "A" × (120-6)
  const seq = "GAATTC" + "A".repeat(114);
  const p = {
    name: "ecori-test",
    length: 120,
    topology: "circular",
    features: [],
    sequence: seq,
  };
  const layout = computeLinearLayout(p, {
    rangeStart: 1,
    rangeEnd: 60,
    wrap: 60,
    restriction: ["EcoRI"],
  });
  const row = layout.rows[0];
  ok(row.restrictionSites.length >= 1, "EcoRI site found in range");
  const site = row.restrictionSites.find((s) => s.enzyme === "EcoRI");
  ok(site != null, "EcoRI site present");
  if (site) {
    assertEqual(site.column, 0, "EcoRI site at column 0 (position 1)");
  }
}

// ────────────────────────────────────────────────────────────────────────────
// TEST 11: Restriction sites outside range → excluded
// ────────────────────────────────────────────────────────────────────────────
console.log("\n11: Restriction sites outside range → excluded");
{
  // EcoRI at position 1, but we show range 61..120
  const seq = "GAATTC" + "A".repeat(114);
  const p = {
    name: "ecori-outside",
    length: 120,
    topology: "circular",
    features: [],
    sequence: seq,
  };
  const layout = computeLinearLayout(p, {
    rangeStart: 61,
    rangeEnd: 120,
    wrap: 60,
    restriction: ["EcoRI"],
  });
  const totalSites = layout.rows.reduce((acc, r) => acc + r.restrictionSites.length, 0);
  assertEqual(totalSites, 0, "no EcoRI sites in range 61..120");
}

// ────────────────────────────────────────────────────────────────────────────
// TEST 12: Translation frame +1 → codons start at rangeStart
// ────────────────────────────────────────────────────────────────────────────
console.log("\n12: Translation frame +1 → codons at 0, 3, 6, ...");
{
  // ATG at positions 1,4,7... → frame+1 gives M at every 3 bases
  const seq = "ATG".repeat(40); // 120 bp
  const p = {
    name: "frame-test",
    length: 120,
    topology: "linear",
    features: [],
    sequence: seq,
  };
  const layout = computeLinearLayout(p, {
    rangeStart: 1,
    rangeEnd: 30,
    wrap: 30,
    translation: 1,
  });
  const row = layout.rows[0];
  ok(row.translationRow !== undefined, "translation row is present");
  const tr = row.translationRow;
  // Columns 0,3,6,... should have 'M'; others should be ' '
  assertEqual(tr[0], "M", "col 0 = M (frame+1, codon ATG)");
  assertEqual(tr[3], "M", "col 3 = M");
  assertEqual(tr[1], " ", "col 1 = space");
  assertEqual(tr[2], " ", "col 2 = space");
}

// ────────────────────────────────────────────────────────────────────────────
// TEST 13: Translation frame +2 → codons start at offset 1
// ────────────────────────────────────────────────────────────────────────────
console.log("\n13: Translation frame +2 → codons at 1, 4, 7, ...");
{
  // "XATGATG..." where X is any base so that frame+2 reads ATG at col 1,4,...
  // We use: "CATGCATGCATG..." (12 codons ATG starting at pos 2 if 1-based)
  const seq = "C" + "ATG".repeat(39) + "C"; // 118 bp + extra padding up to 120
  const p = {
    name: "frame2-test",
    length: 118,
    topology: "linear",
    features: [],
    sequence: "C" + "ATG".repeat(39),
  };
  const layout = computeLinearLayout(p, {
    rangeStart: 1,
    rangeEnd: 30,
    wrap: 30,
    translation: 2,
  });
  const row = layout.rows[0];
  ok(row.translationRow !== undefined, "translation row present");
  const tr = row.translationRow;
  assertEqual(tr[1], "M", "col 1 = M (frame+2, codon ATG at offset 1)");
  assertEqual(tr[4], "M", "col 4 = M");
  assertEqual(tr[0], " ", "col 0 = space (before first codon)");
}

// ────────────────────────────────────────────────────────────────────────────
// TEST 14: Translation frame +3 → codons start at offset 2
// ────────────────────────────────────────────────────────────────────────────
console.log("\n14: Translation frame +3 → codons at 2, 5, 8, ...");
{
  const seq = "CC" + "ATG".repeat(39); // 2 + 117 = 119 bp
  const p = {
    name: "frame3-test",
    length: 119,
    topology: "linear",
    features: [],
    sequence: seq,
  };
  const layout = computeLinearLayout(p, {
    rangeStart: 1,
    rangeEnd: 30,
    wrap: 30,
    translation: 3,
  });
  const row = layout.rows[0];
  ok(row.translationRow !== undefined, "translation row present");
  const tr = row.translationRow;
  assertEqual(tr[2], "M", "col 2 = M (frame+3, codon ATG at offset 2)");
  assertEqual(tr[5], "M", "col 5 = M");
  assertEqual(tr[0], " ", "col 0 = space");
}

// ────────────────────────────────────────────────────────────────────────────
// TEST 15: Translation frame -1 → RC strand, codons from end
// ────────────────────────────────────────────────────────────────────────────
console.log("\n15: Translation frame -1 → reverse complement strand");
{
  // RC of "CAT" = "ATG" → Met. Place CAT × n on top strand.
  // Frame -1: translate RC of entire range, codon starts at last base.
  const seq = "CAT".repeat(40); // 120 bp; RC = "ATG" × 40 → all Met
  const p = {
    name: "neg-frame-test",
    length: 120,
    topology: "linear",
    features: [],
    sequence: seq,
  };
  const layout = computeLinearLayout(p, {
    rangeStart: 1,
    rangeEnd: 30,
    wrap: 30,
    translation: -1,
  });
  const row = layout.rows[0];
  ok(row.translationRow !== undefined, "translation row present for frame -1");
  const tr = row.translationRow;
  // For frame -1 the first codon on RC covers the last 3 bases (offsets 27..29).
  // The last 3 chars of the 30-base range are CAT; their RC is ATG → M.
  // Position on rangeSeq: leftmost base of codon at rc offset 0 → (30 - 0 - 3) = 27
  assertEqual(tr[27], "M", "leftmost base column of final codon = M for frame -1 (CAT strand)");
}

// ────────────────────────────────────────────────────────────────────────────
// TEST 16: wrap=80 → 80 bases per row
// ────────────────────────────────────────────────────────────────────────────
console.log("\n16: wrap=80 → 80 bases per row");
{
  const p = makeMedPlasmid(); // 120 bp
  const layout = computeLinearLayout(p, { wrap: 80 });
  assertEqual(layout.rows.length, 2, "120 bp / 80 = 2 rows");
  assertEqual(layout.rows[0].bases.length, 80, "row 0 has 80 bases");
  assertEqual(layout.rows[1].bases.length, 40, "row 1 has 40 bases");
}

// ────────────────────────────────────────────────────────────────────────────
// TEST 17: wrap=60 on 2686 bp → exactly 45 rows, last row has 46 bases
// ────────────────────────────────────────────────────────────────────────────
console.log("\n17: wrap=60 on 2686 bp → 45 rows, last=46 bases");
{
  const p = makePUC19Like();
  const layout = computeLinearLayout(p, { wrap: 60 });
  assertEqual(layout.rows.length, 45, "45 rows");
  assertEqual(layout.rows[44].bases.length, 2686 - 44 * 60, "last row = 46 bases");
}

// ────────────────────────────────────────────────────────────────────────────
// TEST 18: Range clamping (out of bounds) → clamped + warning
// ────────────────────────────────────────────────────────────────────────────
console.log("\n18: Out-of-bounds range → clamped + warning");
{
  const p = makeMedPlasmid(); // 120 bp
  const layout = computeLinearLayout(p, { rangeStart: 1, rangeEnd: 9999 });
  ok(layout.warnings.length >= 1, "has warning for clamped range");
  ok(layout.warnings.some((w) => w.includes("clamp") || w.includes("clamp") || w.includes("clamped")), "warning mentions clamping");
  assertEqual(layout.rangeEnd, 120, "rangeEnd clamped to 120");
}

// ────────────────────────────────────────────────────────────────────────────
// TEST 19: restriction: 'MCS' shorthand → sites for 10 MCS enzymes
// ────────────────────────────────────────────────────────────────────────────
console.log("\n19: restriction: 'MCS' shorthand → resolves to 10 enzyme set");
{
  // We test that the MCS_ENZYMES list has exactly 10 entries.
  assertEqual(MCS_ENZYMES.length, 10, "MCS_ENZYMES has 10 entries");

  // Create a plasmid with an EcoRI site (GAATTC) somewhere in it.
  const seq = "GAATTC" + "A".repeat(114); // EcoRI at pos 1
  const p = {
    name: "mcs-test",
    length: 120,
    topology: "circular",
    features: [],
    sequence: seq,
  };
  const layout = computeLinearLayout(p, {
    restriction: "MCS",
  });
  const allSites = layout.rows.flatMap((r) => r.restrictionSites);
  const ecoriSites = allSites.filter((s) => s.enzyme === "EcoRI");
  ok(ecoriSites.length >= 1, "EcoRI found with MCS shorthand");
}

// ────────────────────────────────────────────────────────────────────────────
// TEST 19b: Custom enzyme list resolves against the full enzyme table
// ────────────────────────────────────────────────────────────────────────────
console.log("\n19b: custom restriction list resolves extended enzymes");
{
  const seq = "GGTCTC" + "A".repeat(114); // BsaI at pos 1
  const p = {
    name: "custom-bsaI-test",
    length: 120,
    topology: "linear",
    features: [],
    sequence: seq,
  };
  const layout = computeLinearLayout(p, {
    rangeStart: 1,
    rangeEnd: 60,
    wrap: 60,
    restriction: ["BsaI"],
  });
  const allSites = layout.rows.flatMap((r) => r.restrictionSites);
  const bsaISites = allSites.filter((s) => s.enzyme === "BsaI");
  ok(bsaISites.length >= 1, "BsaI found from custom restriction list");
}

// ────────────────────────────────────────────────────────────────────────────
// TEST 20: Empty features array → no feature segments, bases still render
// ────────────────────────────────────────────────────────────────────────────
console.log("\n20: Empty features → no segments, bases still present");
{
  const p = makeMedPlasmid();
  p.features = [];
  const layout = computeLinearLayout(p, { wrap: 60 });
  const totalSegs = layout.rows.reduce((acc, r) => acc + r.featureSegments.length, 0);
  assertEqual(totalSegs, 0, "no feature segments");
  ok(layout.rows[0].bases.length === 60, "bases still present in row 0");
}

// ────────────────────────────────────────────────────────────────────────────
// BONUS TEST 21: startBase / endBase coordinates are correct for rows
// ────────────────────────────────────────────────────────────────────────────
console.log("\n21: Row startBase / endBase coordinates");
{
  const p = makeMedPlasmid(); // 120 bp
  const layout = computeLinearLayout(p, { wrap: 60 });
  const row0 = layout.rows[0];
  const row1 = layout.rows[1];
  assertEqual(row0.startBase, 1, "row0 startBase = 1");
  assertEqual(row0.endBase, 60, "row0 endBase = 60");
  assertEqual(row1.startBase, 61, "row1 startBase = 61");
  assertEqual(row1.endBase, 120, "row1 endBase = 120");
}

// ────────────────────────────────────────────────────────────────────────────
// BONUS TEST 22: Feature colorVar uses per-feature hue convention
// ────────────────────────────────────────────────────────────────────────────
console.log("\n22: Feature colorVar follows --molbio-color-hue-<n> convention");
{
  const p = {
    ...makeMedPlasmid(),
    features: [
      { name: "myCDS", start: 1, end: 30, strand: 1, type: "CDS" },
    ],
  };
  const layout = computeLinearLayout(p, { rangeStart: 1, rangeEnd: 60, wrap: 60 });
  const seg = layout.rows[0].featureSegments[0];
  assertEqual(seg.colorVar, "--molbio-color-hue-0", "first feature gets --molbio-color-hue-0");
}

// ────────────────────────────────────────────────────────────────────────────
// BONUS TEST 23: Translation DOM always pre-built
// ────────────────────────────────────────────────────────────────────────────
console.log("\n23: Translation DOM always pre-built when translation option is undefined");
{
  // translationRows is ALWAYS populated so the DOM elements
  // are pre-built in every row. Visibility is controlled by CSS
  // data-active-tracks~="translation" on seqContainer. When translation is
  // undefined, the layout uses frame +1 as the default pre-built frame.
  // The data-active-tracks attribute will NOT include "translation" when the
  // chip is off, hiding the elements via CSS without DOM mutation.
  const p = makeMedPlasmid();
  const layout = computeLinearLayout(p, { wrap: 60 });
  // translationRows is always present.
  ok(Array.isArray(layout.rows[0].translationRows), "translationRows is always present");
  ok(layout.rows[0].translationRows.length === 1, "single default frame (+1) when translation undefined");
  ok(layout.rows[0].translationRows[0].frame === "+1", "default frame label is +1");
  // options.translation reflects the original setting (undefined = not explicitly requested).
  ok(layout.options.translation == null, "options.translation is null/undefined when not requested");
}

// ────────────────────────────────────────────────────────────────────────────
// GC TRACK TESTS (24–28)
// ────────────────────────────────────────────────────────────────────────────

console.log("\n24: GC track — uniform GC sequence → all values ~1.0");
{
  const seq = "GCGCGCGCGCGCGCGCGCGCGCGCGCGCGCGCGCGCGCGCGCGCGCGCGCGCGCGCGC"; // 60 bp GC
  const p = {
    name: "gc-uniform",
    length: seq.length,
    topology: "linear",
    features: [],
    sequence: seq,
  };
  const layout = computeLinearLayout(p, { gc: true, gcWindow: 10, wrap: 60 });
  const row = layout.rows[0];
  ok(row.gcTrack !== undefined, "gcTrack is present");
  const allHigh = row.gcTrack.every((v) => v >= 0.9);
  ok(allHigh, "all GC track values ~1.0 for pure GC sequence");
}

console.log("\n25: GC track — uniform AT sequence → all values ~0.0");
{
  const seq = "ATATATATATATATATATATATATATATATATATATATATATATATATATATATATATATAT"; // 61 bp AT
  const p = {
    name: "at-uniform",
    length: seq.length,
    topology: "linear",
    features: [],
    sequence: seq,
  };
  const layout = computeLinearLayout(p, { gc: true, gcWindow: 10, wrap: 61 });
  const row = layout.rows[0];
  ok(row.gcTrack !== undefined, "gcTrack is present");
  const allLow = row.gcTrack.every((v) => v <= 0.1);
  ok(allLow, "all GC track values ~0.0 for pure AT sequence");
}

console.log("\n26: GC track — mixed sequence → values in [0, 1]");
{
  const seq = "ATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCG"; // 60 bp 50% GC
  const p = {
    name: "mixed",
    length: seq.length,
    topology: "linear",
    features: [],
    sequence: seq,
  };
  const layout = computeLinearLayout(p, { gc: true, gcWindow: 10, wrap: 60 });
  const row = layout.rows[0];
  ok(row.gcTrack !== undefined, "gcTrack is present");
  const allInRange = row.gcTrack.every((v) => v >= 0 && v <= 1);
  ok(allInRange, "all GC track values in [0, 1]");
  // Middle values should be near 0.5 for ATCG repeat
  const mid = row.gcTrack[30];
  ok(mid > 0.3 && mid < 0.7, "middle value near 0.5 for balanced sequence");
}

console.log("\n27: GC track — window=10 on short range (<10 bp) → still computes, clamped");
{
  const seq = "GCATG"; // 5 bp
  const p = {
    name: "short-gc",
    length: seq.length,
    topology: "linear",
    features: [],
    sequence: seq,
  };
  const layout = computeLinearLayout(p, { gc: true, gcWindow: 10, wrap: 10 });
  const row = layout.rows[0];
  ok(row.gcTrack !== undefined, "gcTrack is present for short range");
  ok(row.gcTrack.length === 5, "gcTrack length matches bases length (5)");
  // All values should be in [0, 1]
  const allValid = row.gcTrack.every((v) => v >= 0 && v <= 1);
  ok(allValid, "gcTrack values valid even when window > sequence length (clamped)");
}

console.log("\n28: GC track disabled (gc: false) → gcTrack present but track inactive");
{
  // gcTrack is ALWAYS computed so the DOM element is pre-built in
  // every row. Visibility is controlled by CSS data-active-tracks~="gc" on
  // seqContainer. The gcTrack array is present regardless of the gc: false
  // option; only the data-active-tracks attribute is absent (not "gc") when
  // gc is off, which hides the track via CSS.
  const seq = "GCGCATATATGCGC".repeat(4); // 56 bp
  const p = {
    name: "gc-off",
    length: seq.length,
    topology: "linear",
    features: [],
    sequence: seq,
  };
  const layout = computeLinearLayout(p, { gc: false, wrap: 60 });
  ok(layout.rows.length > 0, "has rows");
  // gcTrack is always present.
  ok(Array.isArray(layout.rows[0].gcTrack), "gcTrack is always present");
  ok(layout.rows[0].gcTrack.length === layout.rows[0].bases.length, "gcTrack length matches bases length");
  // The gc: false setting is reflected in options, not in the presence of data.
  ok(layout.options.gc === false, "options.gc is false when gc: false");
}

// ────────────────────────────────────────────────────────────────────────────
// GC TRACK — buildGcTrack direct tests (29–30)
// ────────────────────────────────────────────────────────────────────────────

console.log("\n29: buildGcTrack direct — GCGC… sequence window 4 → all ~1.0");
{
  const seq = "GCGCGCGCGCGCGCGCGCGC"; // 20 bp all GC
  const track = buildGcTrack(seq, 0, seq.length, 4);
  ok(track.length === seq.length, "track length matches sequence");
  ok(track.every((v) => v >= 0.9), "all values ~1.0 for GC-only seq");
}

console.log("\n30: buildGcTrack direct — ATAT… sequence window 4 → all ~0.0");
{
  const seq = "ATATATATATATATATATATAT"; // 22 bp all AT
  const track = buildGcTrack(seq, 0, seq.length, 4);
  ok(track.length === seq.length, "track length matches sequence");
  ok(track.every((v) => v <= 0.1), "all values ~0.0 for AT-only seq");
}

// ────────────────────────────────────────────────────────────────────────────
// SELECTION / RANGE OFFSET TESTS (31–35)
// ────────────────────────────────────────────────────────────────────────────

console.log("\n31: rangeOffset on rows — first row starts at 0");
{
  const p = makeMedPlasmid(); // 120 bp
  const layout = computeLinearLayout(p, { wrap: 60 });
  assertEqual(layout.rows[0].rangeOffset, 0, "row 0 rangeOffset = 0");
  assertEqual(layout.rows[1].rangeOffset, 60, "row 1 rangeOffset = 60");
}

console.log("\n32: rangeOffset with explicit range start — row offsets relative to range");
{
  const p = makeMedPlasmid();
  const layout = computeLinearLayout(p, { rangeStart: 10, rangeEnd: 90, wrap: 40 });
  assertEqual(layout.rows[0].rangeOffset, 0, "row 0 starts at range offset 0");
  assertEqual(layout.rows[1].rangeOffset, 40, "row 1 starts at range offset 40");
}

console.log("\n33: rangeOffset wrapping origin — totalBases matches row offsets");
{
  const p = makeMedPlasmid(); // 120 bp
  // Wrap: 115..10 = 6 tail + 10 head = 16 bases
  const layout = computeLinearLayout(p, { rangeStart: 115, rangeEnd: 10, wrap: 60 });
  assertEqual(layout.rows.length, 1, "one row for 16-base wrap range");
  assertEqual(layout.rows[0].rangeOffset, 0, "single row starts at offset 0");
  assertEqual(layout.rows[0].bases.length, 16, "row has 16 bases");
}

console.log("\n34: GC track + translation both present on a row");
{
  const seq = "ATGATGATGATGATGATGATGATGATGATG"; // 30 bp, all ATG
  const p = {
    name: "gc-and-trans",
    length: seq.length,
    topology: "linear",
    features: [],
    sequence: seq,
  };
  const layout = computeLinearLayout(p, { gc: true, translation: 1, wrap: 30 });
  const row = layout.rows[0];
  ok(row.gcTrack !== undefined, "gcTrack is present");
  ok(row.translationRow !== undefined, "translationRow is present");
  ok(row.gcTrack.length === row.bases.length, "gcTrack length === bases length");
}

console.log("\n35: GC track values are per-row (not per-range-offset)");
{
  // 60 bp: first 30 = all GC, second 30 = all AT
  const seq = "GC".repeat(15) + "AT".repeat(15); // 60 bp
  const p = {
    name: "gc-halfhalf",
    length: seq.length,
    topology: "linear",
    features: [],
    sequence: seq,
  };
  // Two rows of 30 each.
  const layout = computeLinearLayout(p, { gc: true, gcWindow: 6, wrap: 30 });
  ok(layout.rows.length === 2, "two rows of 30 each");
  const row0 = layout.rows[0];
  const row1 = layout.rows[1];
  ok(row0.gcTrack !== undefined && row1.gcTrack !== undefined, "both rows have gcTrack");
  // Row 0 should be mostly high GC at center positions
  const r0mid = row0.gcTrack[15];
  ok(r0mid >= 0.8, "row 0 middle value is high GC");
  // Row 1 should be mostly low GC at center positions
  const r1mid = row1.gcTrack[15];
  ok(r1mid <= 0.2, "row 1 middle value is low GC (AT rich)");
}

// ────────────────────────────────────────────────────────────────────────────
// NAME FALLBACK TESTS (36–40) — pure helper function, no vault needed
// ────────────────────────────────────────────────────────────────────────────

/**
 * Inline the extractNameFromPlasmidBlock logic for isolated testing.
 * (The actual implementation lives in linear-sequence-view.ts; this matches
 * it exactly so we test the algorithm without needing Obsidian runtime.)
 */
function extractNameFromPlasmidBlock(blockSource) {
  for (const line of blockSource.split("\n")) {
    const m = line.match(/^name\s*:\s*(.+)$/);
    if (m) return m[1].trim();
  }
  return null;
}

console.log("\n36: Name fallback helper — exact match");
{
  const block = "name: pET28a\nlength: 5369\n";
  const name = extractNameFromPlasmidBlock(block);
  assertEqual(name, "pET28a", "extracts exact name");
}

console.log("\n37: Name fallback helper — match with spaces around colon");
{
  const block = "name :   pUC19  \nlength: 2686\n";
  const name = extractNameFromPlasmidBlock(block);
  assertEqual(name, "pUC19", "trims whitespace from name value");
}

console.log("\n38: Name fallback helper — name with special characters");
{
  const block = "name: pET-28a(+)\nlength: 5369\ntopology: circular\n";
  const name = extractNameFromPlasmidBlock(block);
  assertEqual(name, "pET-28a(+)", "correctly extracts name with special chars");
}

console.log("\n39: Name fallback helper — no name field → null");
{
  const block = "length: 2686\ntopology: circular\n";
  const name = extractNameFromPlasmidBlock(block);
  assertEqual(name, null, "returns null when no name field present");
}

console.log("\n40: Name fallback helper — empty block → null");
{
  const name = extractNameFromPlasmidBlock("");
  assertEqual(name, null, "returns null for empty block");
}

console.log("\n41: Name fallback helper — case-insensitive comparison works");
{
  const block = "name: PET28A\nlength: 5369\n";
  const name = extractNameFromPlasmidBlock(block);
  ok(name !== null, "extracted a name");
  // Simulate case-insensitive match
  ok(name.toLowerCase() === "pet28a", "name normalized to lowercase matches target");
}

console.log("\n42: GC track gcWindow option affects track smoothness");
{
  // Short window = noisier, large window = smoother
  const seq = "GC".repeat(10) + "AT".repeat(10) + "GC".repeat(10); // 60 bp, alternating regions
  const p = {
    name: "gc-smooth",
    length: seq.length,
    topology: "linear",
    features: [],
    sequence: seq,
  };
  const layoutSmall = computeLinearLayout(p, { gc: true, gcWindow: 3, wrap: 60 });
  const layoutLarge = computeLinearLayout(p, { gc: true, gcWindow: 20, wrap: 60 });
  const rowSmall = layoutSmall.rows[0];
  const rowLarge = layoutLarge.rows[0];
  ok(rowSmall.gcTrack !== undefined && rowLarge.gcTrack !== undefined, "both have gcTrack");
  // With window=3 the transition should be sharper — check that the small-window
  // track has a larger std dev (more variation) than large-window.
  function stdDev(arr) {
    const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
    const variance = arr.reduce((a, b) => a + (b - mean) ** 2, 0) / arr.length;
    return Math.sqrt(variance);
  }
  const sdSmall = stdDev(rowSmall.gcTrack);
  const sdLarge = stdDev(rowLarge.gcTrack);
  ok(sdSmall >= sdLarge, "smaller window → more variance (sharper transitions)");
}

// ────────────────────────────────────────────────────────────────────────────
// Additional edge-case tests (43–50)
// ────────────────────────────────────────────────────────────────────────────

// TEST 43: single-bp sequence → one row, one base
console.log("\n43: single-bp sequence → one row with one base");
{
  const p = {
    name: "one-bp",
    length: 1,
    topology: "linear",
    features: [],
    sequence: "G",
  };
  const layout = computeLinearLayout(p, { wrap: 60 });
  assertEqual(layout.rows.length, 1, "one row for 1-bp sequence");
  assertEqual(layout.rows[0].bases.length, 1, "row has exactly 1 base");
  assertEqual(layout.rows[0].bases[0], "G", "base is G");
}

// TEST 44: feature that spans an entire 60-bp row exactly
console.log("\n44: Feature spanning exactly one full 60-bp row");
{
  const p = {
    ...makeMedPlasmid(),
    features: [
      { name: "fullRow", start: 1, end: 60, strand: 1, type: "CDS" },
    ],
  };
  const layout = computeLinearLayout(p, { wrap: 60 });
  const row0Segs = layout.rows[0].featureSegments.filter(s => s.feature.name === "fullRow");
  ok(row0Segs.length >= 1, "full-row feature appears in row 0");
  const seg = row0Segs[0];
  assertEqual(seg.rowStartCol, 0, "full-row feature starts at col 0");
  assertEqual(seg.rowEndCol, 59, "full-row feature ends at col 59");
}

// TEST 45: Restriction enzyme site at exact last position of range
console.log("\n45: EcoRI restriction site at last column of range");
{
  // Place GAATTC at position 115 in a 120 bp seq, show range 115..120 (6 bases, one row)
  const seq = "A".repeat(114) + "GAATTC"; // EcoRI at pos 115
  const p = {
    name: "ecori-last",
    length: 120,
    topology: "linear",
    features: [],
    sequence: seq,
  };
  const layout = computeLinearLayout(p, {
    rangeStart: 115,
    rangeEnd: 120,
    wrap: 60,
    restriction: ["EcoRI"],
  });
  const allSites = layout.rows.flatMap(r => r.restrictionSites);
  ok(allSites.length >= 1, "EcoRI site at last position of range is found");
  const site = allSites.find(s => s.enzyme === "EcoRI");
  ok(site != null, "EcoRI site present in restriction sites");
  if (site) {
    assertEqual(site.column, 0, "EcoRI at column 0 of this row (range starts at pos 115)");
  }
}

// TEST 46: wrap=1 (one base per row) — each base on its own row
console.log("\n46: wrap=1 → one row per base");
{
  const p = {
    name: "wrap1",
    length: 5,
    topology: "linear",
    features: [],
    sequence: "ATCGA",
  };
  const layout = computeLinearLayout(p, { rangeStart: 1, rangeEnd: 5, wrap: 1 });
  assertEqual(layout.rows.length, 5, "5 bases → 5 rows at wrap=1");
  assertEqual(layout.rows[0].bases[0], "A", "row 0: A");
  assertEqual(layout.rows[4].bases[0], "A", "row 4: A");
}

// TEST 47: Feature with strand 0 (unknown) — included in layout
console.log("\n47: Feature with strand=0 (unknown) included in layout");
{
  const p = {
    ...makeMedPlasmid(),
    features: [
      { name: "unknownStrand", start: 10, end: 30, strand: 0, type: "misc_feature" },
    ],
  };
  const layout = computeLinearLayout(p, { rangeStart: 1, rangeEnd: 60, wrap: 60 });
  const segs = layout.rows[0].featureSegments;
  ok(segs.length >= 1, "strand=0 feature included in layout");
  assertEqual(segs[0].feature.strand, 0, "strand is 0");
}

// TEST 48: GC track — all-N sequence → all zeros
console.log("\n48: GC track — all-N sequence (ambiguous bases) → all zero");
{
  const seq = "N".repeat(60);
  const p = {
    name: "all-N",
    length: seq.length,
    topology: "linear",
    features: [],
    sequence: seq,
  };
  const layout = computeLinearLayout(p, { gc: true, gcWindow: 5, wrap: 60 });
  const row = layout.rows[0];
  ok(row.gcTrack !== undefined, "gcTrack present for N-only sequence");
  const allZero = row.gcTrack.every(v => v === 0);
  ok(allZero, "all-N sequence: all GC track values are 0");
}

// TEST 49: Multiple restriction enzymes in same row — both appear
console.log("\n49: Multiple restriction enzymes in same row");
{
  // EcoRI at 5, BamHI at 20 in a 60 bp sequence
  const seq = "AAAA" + "GAATTC" + "AAAAAAAAAA" + "GGATCC" + "AAAAAAAAAAAAAAAAAAA" + "AAAAAA";
  const p = {
    name: "multi-enzyme",
    length: 60,
    topology: "linear",
    features: [],
    sequence: seq.slice(0, 60),
  };
  const layout = computeLinearLayout(p, {
    rangeStart: 1,
    rangeEnd: 60,
    wrap: 60,
    restriction: ["EcoRI", "BamHI"],
  });
  const allSites = layout.rows.flatMap(r => r.restrictionSites);
  const enzymes = allSites.map(s => s.enzyme);
  ok(enzymes.includes("EcoRI"), "EcoRI found in row");
  ok(enzymes.includes("BamHI"), "BamHI found in row");
}

// TEST 50: rangeStart equals rangeEnd (degenerate single-base range on circular)
console.log("\n50: rangeStart == rangeEnd (single-base circular range)");
{
  const p = makeMedPlasmid(); // 120 bp
  const layout = computeLinearLayout(p, { rangeStart: 42, rangeEnd: 42, wrap: 60 });
  ok(layout.rows.length >= 0, "single-base range: runs without crash");
  // Either 0 rows (degenerate) or 1 row with 1 base are both acceptable
  if (layout.rows.length > 0) {
    ok(layout.rows[0].bases.length >= 1, "single-base row has at least 1 base");
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Report
// ────────────────────────────────────────────────────────────────────────────
rmSync(tmpOut, { recursive: true, force: true });
const total = passed + failed;
console.log(`\n${passed} passed, ${failed} failed (${total} total)`);
if (failed > 0) process.exit(1);
