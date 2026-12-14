#!/usr/bin/env node
/**
 * Unit tests for the Gibson / Golden Gate assembly simulator.
 *
 * Bundles src/plasmid/gibson.ts via esbuild and exercises assembleFragments()
 * against synthetic sequences covering:
 *   1. Simple 2-fragment Gibson: 30 bp overlap → circular product
 *   2. 3-fragment Gibson: three fragments in order → circular
 *   3. No overlap found: two fragments with no shared sequence → error
 *   4. Overlap too short: shared region shorter than minOverlap → error
 *   5. Golden Gate 3-fragment: three fragments with 4 bp overhangs → correct + circular
 *   6. Feature remapping: features from source fragments appear at correct positions
 *   7. Sequence correctness: joined sequence contains each fragment minus overlaps
 *   8. Circular check: last fragment overlaps first → topology circular
 *
 * Usage:  node tests/gibson-assembly.test.mjs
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

const tmpOut = mkdtempSync(join(tmpdir(), "gibson-test-"));
const bundlePath = join(tmpOut, "gibson.mjs");

// Bundle gibson.ts (depends on bio.ts for reverseComplement, types.ts).
await build({
  entryPoints: [resolve(repoRoot, "src/plasmid/gibson.ts")],
  outfile: bundlePath,
  format: "esm",
  platform: "node",
  bundle: true,
  logLevel: "silent",
});

const mod = await import(pathToFileURL(bundlePath).href);
const { assembleFragments } = mod;

// ── Test harness ─────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;

function ok(cond, label) {
  if (cond) {
    passed++;
    console.log(`  ok  ${label}`);
  } else {
    failed++;
    console.log(`  FAIL ${label}`);
  }
}

function eq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a === b) {
    passed++;
    console.log(`  ok  ${label}`);
  } else {
    failed++;
    console.log(`  FAIL ${label}`);
    console.log(`    expected: ${b}`);
    console.log(`    actual:   ${a}`);
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Helper: build fragment sequences with deliberate overlaps
//
// For two fragments A and B with a 30 bp overlap O:
//   A = [A_UNIQUE] + [O]        (A contributes its unique part + the shared overlap)
//   B = [O] + [B_UNIQUE]        (B starts with the same overlap sequence)
//
// After Gibson assembly: product = A_UNIQUE + O + B_UNIQUE (overlap deduplicated)
// and circularization: product's 3' end overlaps product's 5' end via the
// same mechanism.
//
// For a true circular design with two fragments:
//   Fragment A: OVERLAP_LEFT (30 bp) + A_BODY (40 bp) + OVERLAP_RIGHT (30 bp)
//   Fragment B: OVERLAP_RIGHT (30 bp) + B_BODY (40 bp) + OVERLAP_LEFT (30 bp)
//
//   Junction A→B: last 30 bp of A = OVERLAP_RIGHT = first 30 bp of B ✓
//   Junction B→A: last 30 bp of B = OVERLAP_LEFT  = first 30 bp of A ✓
//
//   Product = A_BODY (40) + OVERLAP_RIGHT (30) + B_BODY (40) = 110 bp...
//   Wait, let's recalculate:
//   A contributes: A.seq.slice(0, A.len - 30) = OVERLAP_LEFT(30) + A_BODY(40) = 70 bp
//   B contributes: B.seq.slice(0, B.len - 30) = OVERLAP_RIGHT(30) + B_BODY(40) = 70 bp
//   Product = 140 bp
// ────────────────────────────────────────────────────────────────────────────

const OVERLAP_LEFT  = "ATCGATCGATCGATCGATCGATCGATCGAT"; // 30 bp
const OVERLAP_RIGHT = "GCTAGCTAGCTAGCTAGCTAGCTAGCTAGC"; // 30 bp
const A_BODY        = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"; // 40 bp
const B_BODY        = "TTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTT"; // 40 bp

// Fragment A: OVERLAP_LEFT(30) + A_BODY(40) + OVERLAP_RIGHT(30) = 100 bp
// Fragment B: OVERLAP_RIGHT(30) + B_BODY(40) + OVERLAP_LEFT(30) = 100 bp
const FRAG_A = { name: "FragA", sequence: OVERLAP_LEFT + A_BODY + OVERLAP_RIGHT };
const FRAG_B = { name: "FragB", sequence: OVERLAP_RIGHT + B_BODY + OVERLAP_LEFT };

if (FRAG_A.sequence.length !== 100) throw new Error(`FRAG_A length ${FRAG_A.sequence.length}, expected 100`);
if (FRAG_B.sequence.length !== 100) throw new Error(`FRAG_B length ${FRAG_B.sequence.length}, expected 100`);

// ────────────────────────────────────────────────────────────────────────────
// Test 1: Simple 2-fragment Gibson with 30 bp overlap → circular product
// ────────────────────────────────────────────────────────────────────────────

console.log("Test 1: Simple 2-fragment Gibson (30 bp overlaps) → circular");
{
  const result = assembleFragments([FRAG_A, FRAG_B], { minOverlap: 15, maxOverlap: 50 });

  ok(result.ok === true, "assembly succeeded");
  ok(result.error === undefined, "no error");
  ok(result.plasmid !== undefined, "plasmid is defined");
  eq(result.plasmid?.topology, "circular", "topology = circular");
  eq(result.order, [0, 1], "order = [0, 1]");
  ok(result.junctions.length === 2, `2 junctions (got ${result.junctions.length})`);

  // Each fragment contributes (100 - 30) = 70 bp → product = 140 bp
  const expectedLen = (100 - 30) + (100 - 30);
  eq(result.plasmid?.length, expectedLen, `product length = ${expectedLen} bp`);

  // Junction A→B: overlap is OVERLAP_RIGHT (30 bp)
  eq(result.junctions[0].overlapLength, 30, "junction 1 overlap = 30 bp");
  eq(result.junctions[0].overlapSequence, OVERLAP_RIGHT, "junction 1 overlap sequence correct");

  // Circularization junction B→A: overlap is OVERLAP_LEFT (30 bp)
  eq(result.junctions[1].overlapLength, 30, "junction 2 (circularization) overlap = 30 bp");
  eq(result.junctions[1].overlapSequence, OVERLAP_LEFT, "junction 2 overlap sequence correct");
  eq(result.junctions[1].position, expectedLen, "circularization junction position = product length");

  console.log(`    product: ${result.plasmid?.length} bp (2 × 100 bp frags − 2 × 30 bp overlaps)`);
}

// ────────────────────────────────────────────────────────────────────────────
// Test 2: 3-fragment Gibson → circular
//
// Design with three 80 bp fragments and 20 bp overlaps:
//   OV_AB = first 20 bp — "CCCCCCCCCCCCCCCCCCCC"
//   OV_BC = next 20 bp  — "GGGGGGGGGGGGGGGGGGGG"
//   OV_CA = next 20 bp  — "TTTTTTTTTTTTTTTTTTTT"
//   Each fragment body = 20 bp of unique sequence
//
//   FragX = OV_AB(20) + BODY_X(20) + OV_BC(20)  = 60 bp
//     ends with OV_BC → connects to FragY which starts with OV_BC
//   FragY = OV_BC(20) + BODY_Y(20) + OV_CA(20)  = 60 bp
//   FragZ = OV_CA(20) + BODY_Z(20) + OV_AB(20)  = 60 bp
//
//   Product = BODY contributions:
//     FragX: OV_AB(20) + BODY_X(20) = 40 bp
//     FragY: OV_BC(20) + BODY_Y(20) = 40 bp
//     FragZ: OV_CA(20) + BODY_Z(20) = 40 bp
//     Total = 120 bp
// ────────────────────────────────────────────────────────────────────────────

console.log("\nTest 2: 3-fragment Gibson → circular");
{
  const OV_AB = "CCCCCCCCCCCCCCCCCCCC"; // 20 bp
  const OV_BC = "GGGGGGGGGGGGGGGGGGGG"; // 20 bp
  const OV_CA = "TTTTTTTTTTTTTTTTTTTT"; // 20 bp
  const BODY_X = "ACGTACGTACGTACGTACGT"; // 20 bp
  const BODY_Y = "AAAACCCCGGGGTTTTAAAA"; // 20 bp
  const BODY_Z = "TTTAACGGCATAATGCATGC"; // 20 bp

  const fragX = { name: "FragX", sequence: OV_AB + BODY_X + OV_BC };
  const fragY = { name: "FragY", sequence: OV_BC + BODY_Y + OV_CA };
  const fragZ = { name: "FragZ", sequence: OV_CA + BODY_Z + OV_AB };

  ok(fragX.sequence.length === 60, "fragX is 60 bp");
  ok(fragY.sequence.length === 60, "fragY is 60 bp");
  ok(fragZ.sequence.length === 60, "fragZ is 60 bp");

  const result = assembleFragments([fragX, fragY, fragZ], { minOverlap: 15, maxOverlap: 30 });

  ok(result.ok === true, "3-fragment assembly succeeded");
  eq(result.plasmid?.topology, "circular", "topology = circular");
  eq(result.order, [0, 1, 2], "order = [0, 1, 2]");
  ok(result.junctions.length === 3, `3 junctions (got ${result.junctions.length})`);

  const expectedLen = 3 * (60 - 20); // 3 × 40 = 120 bp
  eq(result.plasmid?.length, expectedLen, `product length = ${expectedLen} bp`);

  // All junctions should have 20 bp overlaps.
  ok(result.junctions.every(j => j.overlapLength === 20), "all junctions: 20 bp overlap");

  // Last junction is circularization.
  eq(result.junctions[2].position, expectedLen, "circularization junction position = 120");

  console.log(`    product: ${result.plasmid?.length} bp (3 × 60 bp frags − 3 × 20 bp overlaps)`);
}

// ────────────────────────────────────────────────────────────────────────────
// Test 3: No overlap found → error
// ────────────────────────────────────────────────────────────────────────────

console.log("\nTest 3: No overlap found → error");
{
  // Two fragments with completely independent sequences (no shared ends).
  const fragA = { name: "NoOverlapA", sequence: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }; // 40 × A
  const fragB = { name: "NoOverlapB", sequence: "GGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGG" }; // 40 × G

  const result = assembleFragments([fragA, fragB], { minOverlap: 15, maxOverlap: 50 });

  ok(result.ok === false, "no overlap: ok=false");
  ok(typeof result.error === "string" && result.error.length > 0, "error message non-empty");
  ok(result.plasmid === undefined, "no plasmid when assembly fails");
  console.log(`    error: ${result.error}`);
}

// ────────────────────────────────────────────────────────────────────────────
// Test 4: Overlap too short → error (shared region < minOverlap)
// ────────────────────────────────────────────────────────────────────────────

console.log("\nTest 4: Overlap too short (< minOverlap) → error");
{
  // 10 bp overlap, but we require minOverlap=15.
  const TINY_OVERLAP = "ACGTACGTAC"; // 10 bp
  const fragA = {
    name: "TinyOverlapA",
    sequence: "AAAAAAAAAAAAAAAAAAAAAA" + TINY_OVERLAP, // 22 + 10 = 32 bp
  };
  const fragB = {
    name: "TinyOverlapB",
    sequence: TINY_OVERLAP + "CCCCCCCCCCCCCCCCCCCCCC", // 10 + 22 = 32 bp
  };

  // With minOverlap=15: the 10 bp overlap is below the threshold → not found.
  const result = assembleFragments([fragA, fragB], { minOverlap: 15, maxOverlap: 50 });

  ok(result.ok === false, "too-short overlap: ok=false");
  ok(typeof result.error === "string" && result.error.length > 0, "error message non-empty");
  console.log(`    error: ${result.error}`);

  // With minOverlap=5: the 10 bp overlap IS found.
  const result2 = assembleFragments([fragA, fragB], { minOverlap: 5, maxOverlap: 15 });
  // Note: this also needs fragB → fragA circularization to succeed.
  // fragA starts with 22 × A, fragB ends with 22 × C — no circularization overlap.
  // So result2 may fail at the circularization junction.
  // Let's check that at least junction A→B IS found when minOverlap=5.
  if (result2.junctions.length > 0) {
    const j0 = result2.junctions[0];
    ok(j0.overlapLength >= 10, `with minOverlap=5: junction A→B overlap found (${j0.overlapLength} bp)`);
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Test 5: Golden Gate 3-fragment assembly
//
// Three fragments with matching non-palindromic 4 bp fusion sites.
// Fragment sequences share the same top-strand orientation:
//   A = OH_CA + body_A + OH_AB
//   B = OH_AB + body_B + OH_BC
//   C = OH_BC + body_C + OH_CA
// Each shared fusion site appears once in the assembled circular product.
// ────────────────────────────────────────────────────────────────────────────

console.log("\nTest 5: Golden Gate 3-fragment assembly");
{
  // Non-palindromic overhangs:
  const OH_AB = "AAGG"; // Shared fusion site between FragA and FragB
  const OH_BC = "TTCC"; // 3' overhang of FragB
  const OH_CA = "GGTT"; // 3' overhang of FragC

  const BODY_A = "ACGTAGCTAGCTAGCTAGCTAGCTAGCTAGC"; // 31 bp
  const BODY_B = "TTTTACGTACGTACGTACGTACGTACGTAAA"; // 31 bp
  const BODY_C = "GCGCGCGCGCGCGCGCGCGCGCGCGCGCGCG"; // 31 bp

  // All fragments use the same top-strand 5'→3' orientation. The shared
  // fusion-site bases appear at both adjacent ends and are retained once.
  const fragA = { name: "GG_FragA", sequence: OH_CA + BODY_A + OH_AB };
  const fragB = { name: "GG_FragB", sequence: OH_AB + BODY_B + OH_BC };
  const fragC = { name: "GG_FragC", sequence: OH_BC + BODY_C + OH_CA };

  ok(fragA.sequence.length === 39, "GG fragA = 39 bp");
  ok(fragB.sequence.length === 39, "GG fragB = 39 bp");
  ok(fragC.sequence.length === 39, "GG fragC = 39 bp");

  // Junctions A→B, B→C, C→A retain OH_AB, OH_BC, OH_CA respectively.

  const result = assembleFragments([fragA, fragB, fragC], {
    mode: "goldengate",
    overhangLength: 4,
  });

  ok(result.ok === true, "Golden Gate assembly succeeded");
  eq(result.plasmid?.topology, "circular", "topology = circular");
  ok(result.junctions.length === 3, `3 junctions (got ${result.junctions.length})`);
  ok(result.junctions.every(j => j.overlapLength === 4), "all junctions: 4 bp overlap");

  // Each fragment contributes (39 - 4) = 35 bp → product = 105 bp
  const expectedLen = 3 * (39 - 4);
  eq(result.plasmid?.length, expectedLen, `GG product length = ${expectedLen} bp`);
  console.log(`    product: ${result.plasmid?.length} bp (3 × 39 bp frags − 3 × 4 bp overhangs)`);
}

// ────────────────────────────────────────────────────────────────────────────
// Test 6: Feature remapping
//
// Two fragments each with annotated features, verify features appear at the
// correct positions in the assembled construct.
//
//   FRAG_A (100 bp): OVERLAP_LEFT(30) + A_BODY(40) + OVERLAP_RIGHT(30)
//     Feature "PromoterA": start=5, end=20 (within OVERLAP_LEFT region)
//     Feature "CDS_A":     start=35, end=65 (spans OVERLAP_LEFT + A_BODY)
//
//   FRAG_B (100 bp): OVERLAP_RIGHT(30) + B_BODY(40) + OVERLAP_LEFT(30)
//     Feature "CDS_B":     start=40, end=60 (within B_BODY region)
//
//   FragA contributes positions 1..70 (first 70 bp, before the 30 bp overlap with B)
//   FragB contributes positions 1..70 as well
//
//   Final product = 140 bp:
//     A's contribution: bp 1..70 of FragA → positions 1..70 in product
//     B's contribution: bp 1..70 of FragB → positions 71..140 in product
//
//   Feature remapping:
//     PromoterA (5..20 on FragA):    both within FragA's 100 bp domain → remapped to 5+0=5..20+0=20
//     CDS_A     (35..65 on FragA):   both within FragA's 100 bp domain → remapped to 35..65
//     CDS_B     (40..60 on FragB):   both within FragB's 100 bp domain → remapped to 40+70=110..60+70=130
// ────────────────────────────────────────────────────────────────────────────

console.log("\nTest 6: Feature remapping");
{
  const fragAWithFeatures = {
    name: "FragA",
    sequence: FRAG_A.sequence, // 100 bp
    features: [
      { name: "PromoterA", start: 5, end: 20, strand: 1, type: "promoter", id: "promoter-a", source: "manual", notes: "digest handoff" },
      { name: "CDS_A", start: 35, end: 65, strand: 1, type: "CDS", color: "#c7e3bd" },
    ],
  };
  const fragBWithFeatures = {
    name: "FragB",
    sequence: FRAG_B.sequence, // 100 bp
    features: [
      { name: "CDS_B", start: 40, end: 60, strand: -1, type: "CDS" },
    ],
  };

  const result = assembleFragments([fragAWithFeatures, fragBWithFeatures], {
    minOverlap: 15,
    maxOverlap: 50,
  });

  ok(result.ok === true, "feature remap: assembly succeeded");

  if (result.plasmid) {
    const features = result.plasmid.features;
    ok(features.length === 3, `expected 3 features (got ${features.length})`);

    // PromoterA: offset=0 (FragA's contribution starts at 0), so remapped 1:1
    const promoterA = features.find(f => f.name === "PromoterA");
    ok(promoterA !== undefined, "PromoterA present in output");
    eq(promoterA?.start, 5, "PromoterA start = 5");
    eq(promoterA?.end, 20, "PromoterA end = 20");
    eq(promoterA?.id, "promoter-a", "PromoterA id metadata preserved");
    eq(promoterA?.source, "manual", "PromoterA source metadata preserved");
    eq(promoterA?.notes, "digest handoff", "PromoterA notes metadata preserved");

    // CDS_A: offset=0
    const cdsA = features.find(f => f.name === "CDS_A");
    ok(cdsA !== undefined, "CDS_A present in output");
    eq(cdsA?.start, 35, "CDS_A start = 35");
    eq(cdsA?.end, 65, "CDS_A end = 65");
    eq(cdsA?.color, "#c7e3bd", "CDS_A color metadata preserved");

    // CDS_B: offset=70 (FragA contributes 70 bp to the product before FragB starts)
    const cdsB = features.find(f => f.name === "CDS_B");
    ok(cdsB !== undefined, "CDS_B present in output");
    eq(cdsB?.start, 40 + 70, "CDS_B start = 110");
    eq(cdsB?.end, 60 + 70, "CDS_B end = 130");
    eq(cdsB?.strand, -1, "CDS_B strand = -1 (preserved)");
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Test 7: Sequence correctness
//
// The assembled sequence should be exactly:
//   FragA.seq[0 .. len-overlap) + FragB.seq[0 .. len-overlap)
// i.e. each fragment minus its 3' overlap region, concatenated.
// ────────────────────────────────────────────────────────────────────────────

console.log("\nTest 7: Sequence correctness");
{
  const result = assembleFragments([FRAG_A, FRAG_B], { minOverlap: 15, maxOverlap: 50 });

  ok(result.ok === true, "seq check: assembly succeeded");

  if (result.plasmid) {
    // A→B overlap is OVERLAP_RIGHT (30 bp), B→A overlap is OVERLAP_LEFT (30 bp).
    // FragA contributes: FRAG_A.sequence.slice(0, 100 - 30) = OVERLAP_LEFT + A_BODY (70 bp)
    // FragB contributes: FRAG_B.sequence.slice(0, 100 - 30) = OVERLAP_RIGHT + B_BODY (70 bp)
    const expectedSeq = FRAG_A.sequence.slice(0, 70) + FRAG_B.sequence.slice(0, 70);
    eq(result.plasmid.sequence, expectedSeq, "assembled sequence matches expected (FragA[0..70] + FragB[0..70])");
    eq(result.plasmid.length, 140, "product length = 140 bp");

    // Verify the product contains each fragment's unique body.
    ok(result.plasmid.sequence.includes(A_BODY), "product contains A_BODY");
    ok(result.plasmid.sequence.includes(B_BODY), "product contains B_BODY");

    // The overlap region should appear exactly once in the product.
    // (OVERLAP_RIGHT appears once in FragB's contribution, as its 5' start)
    const overlapRightCount = result.plasmid.sequence.split(OVERLAP_RIGHT).length - 1;
    ok(overlapRightCount === 1, `OVERLAP_RIGHT appears exactly once (found ${overlapRightCount})`);
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Test 8: Topology is always circular when all junctions resolve
// ────────────────────────────────────────────────────────────────────────────

console.log("\nTest 8: Circular topology check");
{
  // All successful assemblies must produce circular topology.
  const r2 = assembleFragments([FRAG_A, FRAG_B], { minOverlap: 15, maxOverlap: 50 });
  eq(r2.plasmid?.topology, "circular", "2-fragment result: topology = circular");

  // Verify failed assembly has no plasmid (no topology to check).
  const fragA = { name: "NoOvlA", sequence: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }; // 31 × A
  const fragB = { name: "NoOvlB", sequence: "GGGGGGGGGGGGGGGGGGGGGGGGGGGGGGG" }; // 31 × G
  const rFail = assembleFragments([fragA, fragB], { minOverlap: 15, maxOverlap: 50 });
  ok(rFail.ok === false, "failed assembly: ok=false");
  ok(rFail.plasmid === undefined, "failed assembly: no plasmid (no spurious topology)");
}

// ── Bonus: Edge cases ────────────────────────────────────────────────────────

console.log("\nTest 9: Edge case — fewer than 2 fragments → error");
{
  const r0 = assembleFragments([], {});
  ok(r0.ok === false, "0 fragments: error");
  ok(r0.error !== undefined, "0 fragments: error message set");

  const r1 = assembleFragments([{ name: "solo", sequence: "ATCG" }], {});
  ok(r1.ok === false, "1 fragment: error");
  ok(r1.error !== undefined, "1 fragment: error message set");
}

console.log("\nTest 10: Fragment with empty sequence → error");
{
  const r = assembleFragments(
    [{ name: "empty", sequence: "" }, { name: "ok", sequence: "ATCGATCGATCG" }],
    {},
  );
  ok(r.ok === false, "empty sequence: ok=false");
  ok(r.error !== undefined && r.error.includes("no sequence"), "error mentions missing sequence");
}

// ────────────────────────────────────────────────────────────────────────────
// Test 11: features extending into, or wholly contained by, the trailing
// homology arm retain their complete annotations. FRAG_A contributes its first
// 70 literal bases, but bp 71..100 survive as the identical bp 1..30 prefix of
// FRAG_B. Clipping at 70 therefore loses annotations from retained DNA.
// ────────────────────────────────────────────────────────────────────────────
console.log("\nTest 11: features follow retained homology-arm bases across a junction");
{
  const fragAJunction = {
    name: "FragA",
    sequence: FRAG_A.sequence, // 100 bp; contribution = first 70 bp
    features: [
      { name: "inZone", start: 10, end: 50, strand: 1, type: "misc_feature" },         // entirely in contribution
      { name: "junctionSpanner", start: 60, end: 85, strand: 1, type: "misc_feature" }, // ends 15 bp into the overlap (past 70)
      { name: "overlapOnly", start: 75, end: 85, strand: 1, type: "misc_feature" },
    ],
  };
  const result = assembleFragments([fragAJunction, FRAG_B], { minOverlap: 15, maxOverlap: 50 });
  ok(result.ok === true, "assembly succeeded");
  const features = result.plasmid?.features ?? [];
  const inZone = features.find((f) => f.name === "inZone");
  const spanner = features.find((f) => f.name === "junctionSpanner");
  const overlapOnly = features.find((f) => f.name === "overlapOnly");
  ok(inZone !== undefined, "in-zone feature kept");
  eq(inZone?.end, 50, "in-zone feature end unchanged (50)");
  ok(spanner !== undefined, "junction-spanning feature is retained");
  eq(spanner?.start, 60, "junctionSpanner start preserved (60)");
  eq(spanner?.end, 85, "junctionSpanner end follows retained downstream homology (85)");
  eq(overlapOnly && [overlapOnly.start, overlapOnly.end], [75, 85], "overlap-only feature is not discarded");
}

// Test 12: the final fragment's trailing homology maps through the circular
// seam. A B-fragment feature 60..85 starts before the seam at construct bp 130
// and ends 15 bp after wrapping to the start of the 140-bp product.
console.log("\nTest 12: feature mapping wraps across the circularization seam");
{
  const fragBWithSeamFeature = {
    ...FRAG_B,
    features: [
      { name: "seamSpanner", start: 60, end: 85, strand: -1, type: "CDS" },
    ],
  };
  const result = assembleFragments([FRAG_A, fragBWithSeamFeature], { minOverlap: 15, maxOverlap: 50 });
  ok(result.ok === true, "seam feature assembly succeeded");
  const seam = result.plasmid?.features.find((feature) => feature.name === "seamSpanner");
  eq(seam && [seam.start, seam.end, seam.strand], [130, 15, -1], "seam feature becomes an origin-wrapping annotation");
}

// ── Report ──────────────────────────────────────────────────────────────────
rmSync(tmpOut, { recursive: true, force: true });
console.log(`\n${passed + failed} tests, ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
