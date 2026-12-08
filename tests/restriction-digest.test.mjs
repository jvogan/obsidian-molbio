#!/usr/bin/env node
/**
 * Unit tests for the restriction digest simulator.
 *
 * Bundles src/plasmid/digest.ts via esbuild and exercises simulateDigest
 * against known sequences: pUC19 (M77789.2, 2686 bp) and synthetic cases.
 *
 * Usage:  node tests/restriction-digest.test.mjs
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

const tmpOut = mkdtempSync(join(tmpdir(), "digest-test-"));
const bundlePath = join(tmpOut, "digest.mjs");

await build({
  entryPoints: [resolve(repoRoot, "src/plasmid/digest.ts")],
  outfile: bundlePath,
  format: "esm",
  platform: "node",
  bundle: true,
  logLevel: "silent",
});

const mod = await import(pathToFileURL(bundlePath).href);
const { simulateDigest, simulateDigestFromRestrictionSites, restrictionCutGeometry } = mod;

// We also need the enzyme database. Bundle restrict.ts separately so we can
// call findEnzyme by name.
const restrictBundlePath = join(tmpOut, "restrict.mjs");
await build({
  entryPoints: [resolve(repoRoot, "src/plasmid/restrict.ts")],
  outfile: restrictBundlePath,
  format: "esm",
  platform: "node",
  bundle: true,
  logLevel: "silent",
});
const restrictMod = await import(pathToFileURL(restrictBundlePath).href);
const { createRestrictionEnzyme, findEnzyme, findRestrictionSites } = restrictMod;

// ── Harness ────────────────────────────────────────────────────────────────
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

// ── pUC19 M77789.2 (2686 bp) ───────────────────────────────────────────────
// Fetched from NCBI: https://www.ncbi.nlm.nih.gov/nuccore/M77789.2
// curl -s "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=nucleotide&id=M77789.2&rettype=fasta&retmode=text" | tail -n +2 | tr -d '\n'
const PUC19_SEQ =
  "GCGCCCAATACGCAAACCGCCTCTCCCCGCGCGTTGGCCGATTCATTAATGCAGCTGGCACGACAGGTTT" +
  "CCCGACTGGAAAGCGGGCAGTGAGCGCAACGCAATTAATGTGAGTTAGCTCACTCATTAGGCACCCCAGG" +
  "CTTTACACTTTATGCTTCCGGCTCGTATGTTGTGTGGAATTGTGAGCGGATAACAATTTCACACAGGAAA" +
  "CAGCTATGACCATGATTACGCCAAGCTTGCATGCCTGCAGGTCGACTCTAGAGGATCCCCGGGTACCGAG" +
  "CTCGAATTCACTGGCCGTCGTTTTACAACGTCGTGACTGGGAAAACCCTGGCGTTACCCAACTTAATCGC" +
  "CTTGCAGCACATCCCCCTTTCGCCAGCTGGCGTAATAGCGAAGAGGCCCGCACCGATCGCCCTTCCCAAC" +
  "AGTTGCGCAGCCTGAATGGCGAATGGCGCCTGATGCGGTATTTTCTCCTTACGCATCTGTGCGGTATTTC" +
  "ACACCGCATATGGTGCACTCTCAGTACAATCTGCTCTGATGCCGCATAGTTAAGCCAGCCCCGACACCCG" +
  "CCAACACCCGCTGACGCGCCCTGACGGGCTTGTCTGCTCCCGGCATCCGCTTACAGACAAGCTGTGACCG" +
  "TCTCCGGGAGCTGCATGTGTCAGAGGTTTTCACCGTCATCACCGAAACGCGCGAGACGAAAGGGCCTCGT" +
  "GATACGCCTATTTTTATAGGTTAATGTCATGATAATAATGGTTTCTTAGACGTCAGGTGGCACTTTTCGG" +
  "GGAAATGTGCGCGGAACCCCTATTTGTTTATTTTTCTAAATACATTCAAATATGTATCCGCTCATGAGAC" +
  "AATAACCCTGATAAATGCTTCAATAATATTGAAAAAGGAAGAGTATGAGTATTCAACATTTCCGTGTCGC" +
  "CCTTATTCCCTTTTTTGCGGCATTTTGCCTTCCTGTTTTTGCTCACCCAGAAACGCTGGTGAAAGTAAAA" +
  "GATGCTGAAGATCAGTTGGGTGCACGAGTGGGTTACATCGAACTGGATCTCAACAGCGGTAAGATCCTTG" +
  "AGAGTTTTCGCCCCGAAGAACGTTTTCCAATGATGAGCACTTTTAAAGTTCTGCTATGTGGCGCGGTATT" +
  "ATCCCGTATTGACGCCGGGCAAGAGCAACTCGGTCGCCGCATACACTATTCTCAGAATGACTTGGTTGAG" +
  "TACTCACCAGTCACAGAAAAGCATCTTACGGATGGCATGACAGTAAGAGAATTATGCAGTGCTGCCATAA" +
  "CCATGAGTGATAACACTGCGGCCAACTTACTTCTGACAACGATCGGAGGACCGAAGGAGCTAACCGCTTT" +
  "TTTGCACAACATGGGGGATCATGTAACTCGCCTTGATCGTTGGGAACCGGAGCTGAATGAAGCCATACCA" +
  "AACGACGAGCGTGACACCACGATGCCTGTAGCAATGGCAACAACGTTGCGCAAACTATTAACTGGCGAAC" +
  "TACTTACTCTAGCTTCCCGGCAACAATTAATAGACTGGATGGAGGCGGATAAAGTTGCAGGACCACTTCT" +
  "GCGCTCGGCCCTTCCGGCTGGCTGGTTTATTGCTGATAAATCTGGAGCCGGTGAGCGTGGGTCTCGCGGT" +
  "ATCATTGCAGCACTGGGGCCAGATGGTAAGCCCTCCCGTATCGTAGTTATCTACACGACGGGGAGTCAGG" +
  "CAACTATGGATGAACGAAATAGACAGATCGCTGAGATAGGTGCCTCACTGATTAAGCATTGGTAACTGTC" +
  "AGACCAAGTTTACTCATATATACTTTAGATTGATTTAAAACTTCATTTTTAATTTAAAAGGATCTAGGTG" +
  "AAGATCCTTTTTGATAATCTCATGACCAAAATCCCTTAACGTGAGTTTTCGTTCCACTGAGCGTCAGACC" +
  "CCGTAGAAAAGATCAAAGGATCTTCTTGAGATCCTTTTTTTCTGCGCGTAATCTGCTGCTTGCAAACAAA" +
  "AAAACCACCGCTACCAGCGGTGGTTTGTTTGCCGGATCAAGAGCTACCAACTCTTTTTCCGAAGGTAACT" +
  "GGCTTCAGCAGAGCGCAGATACCAAATACTGTTCTTCTAGTGTAGCCGTAGTTAGGCCACCACTTCAAGA" +
  "ACTCTGTAGCACCGCCTACATACCTCGCTCTGCTAATCCTGTTACCAGTGGCTGCTGCCAGTGGCGATAA" +
  "GTCGTGTCTTACCGGGTTGGACTCAAGACGATAGTTACCGGATAAGGCGCAGCGGTCGGGCTGAACGGGG" +
  "GGTTCGTGCACACAGCCCAGCTTGGAGCGAACGACCTACACCGAACTGAGATACCTACAGCGTGAGCTAT" +
  "GAGAAAGCGCCACGCTTCCCGAAGGGAGAAAGGCGGACAGGTATCCGGTAAGCGGCAGGGTCGGAACAGG" +
  "AGAGCGCACGAGGGAGCTTCCAGGGGGAAACGCCTGGTATCTTTATAGTCCTGTCGGGTTTCGCCACCTC" +
  "TGACTTGAGCGTCGATTTTTGTGATGCTCGTCAGGGGGGCGGAGCCTATGGAAAAACGCCAGCAACGCGG" +
  "CCTTTTTACGGTTCCTGGCCTTTTGCTGGCCTTTTGCTCACATGTTCTTTCCTGCGTTATCCCCTGATTC" +
  "TGTGGATAACCGTATTACCGCCTTTGAGTGAGCTGATACCGCTCGCCGCAGCCGAACGACCGAGCGCAGC" +
  "GAGTCAGTGAGCGAGGAAGCGGAAGA";

// Sanity check: confirm the sequence is the expected length.
if (PUC19_SEQ.length !== 2686) {
  console.error(`FATAL: PUC19_SEQ.length = ${PUC19_SEQ.length}, expected 2686`);
  process.exit(1);
}

const PUC19 = {
  name: "pUC19",
  length: 2686,
  topology: "circular",
  features: [],
  sequence: PUC19_SEQ,
};

// ── Helper: sum of all fragment lengths ───────────────────────────────────
function totalLength(result) {
  return result.fragments.reduce((acc, f) => acc + f.length, 0);
}

// ────────────────────────────────────────────────────────────────────────────
// Test 1: pUC19 + EcoRI (single unique cutter)
// EcoRI recognition GAATTC is at position 284 (1-based) on pUC19.
// Cut offset for EcoRI (L=6, k=4): (6-4)/2 = 1 → cut after pos 284 (1-based cutPos=284).
// Circular, 1 cut → 1 linear fragment of length 2686.
// ────────────────────────────────────────────────────────────────────────────
console.log("Test 1: pUC19 + EcoRI (single unique cutter)");
{
  const result = simulateDigest(PUC19, { enzymes: [findEnzyme("EcoRI")] });
  eq(result.cutCount, 1, "EcoRI: 1 cut on pUC19");
  eq(result.fragments.length, 1, "EcoRI: 1 fragment");
  eq(result.fragments[0].length, 2686, "EcoRI: fragment length = 2686");
  eq(result.fragments[0].topology, "linear", "EcoRI: fragment topology = linear");
  eq(totalLength(result), 2686, "EcoRI: total length = 2686");
  ok(result.fragments[0].sequence !== null, "EcoRI: sequence is present");
  eq(result.fragments[0].sequence.length, 2686, "EcoRI: sequence.length = 2686");
  eq(result.fragments[0].endEnzymes.fivePrime, "EcoRI", "EcoRI: 5' end from EcoRI");
  eq(result.fragments[0].endEnzymes.threePrime, "EcoRI", "EcoRI: 3' end from EcoRI");
  eq(result.fragments[0].endDetails.fivePrime.overhangKind, "5prime", "EcoRI: 5' end detail records 5' sticky chemistry");
  eq(result.fragments[0].endDetails.fivePrime.overhangLength, 4, "EcoRI: 5' end detail records 4 bp overhang");
  eq(result.fragments[0].endDetails.fivePrime.topCutPosition, 284, "EcoRI: 5' end detail records top nick");
  eq(result.fragments[0].endDetails.fivePrime.bottomCutPosition, 288, "EcoRI: 5' end detail records bottom nick");
}

// ────────────────────────────────────────────────────────────────────────────
// Test 2: pUC19 + EcoRI + HindIII (two unique cutters in the MCS)
// HindIII at pos 233 (cut after 233+1-1=233), EcoRI at pos 284 (cut after 284).
// 2 cuts, sorted: [234, 285] (1-based cutPos values).
//   Wait: cutPos = position + offset - 1 + 1 ... let me re-read the code:
//   cutPos = ((position + offset - 1 - 1 + plasmidLength) % plasmidLength) + 1
//          = ((position + offset - 2 + L) % L) + 1
// HindIII: position=233, offset=1: cutPos = ((233+1-2) % 2686)+1 = (232 % 2686)+1 = 233
// EcoRI:   position=284, offset=1: cutPos = ((284+1-2) % 2686)+1 = (283 % 2686)+1 = 284
// Sorted cutPos: [233, 284]
// Fragment 1: start=234, end=284, length=51
// Fragment 2: start=285, end=233, length=2686-51=2635 (wraps origin)
// ────────────────────────────────────────────────────────────────────────────
console.log("\nTest 2: pUC19 + EcoRI + HindIII");
{
  const result = simulateDigest(PUC19, {
    enzymes: [findEnzyme("EcoRI"), findEnzyme("HindIII")],
  });
  eq(result.cutCount, 2, "EcoRI+HindIII: 2 cuts");
  eq(result.fragments.length, 2, "EcoRI+HindIII: 2 fragments");
  eq(totalLength(result), 2686, "EcoRI+HindIII: total length = 2686");
  // Fragments should be sorted by length desc: 2635, 51
  eq(result.fragments[0].length, 2635, "EcoRI+HindIII: large fragment = 2635");
  eq(result.fragments[1].length, 51, "EcoRI+HindIII: small fragment = 51");
  ok(result.fragments[0].length + result.fragments[1].length === 2686, "EcoRI+HindIII: sum check");
}

// ────────────────────────────────────────────────────────────────────────────
// Test 3: pUC19 + PstI (single unique cutter)
// PstI recognition CTGCAG at pos 245, overhang=-4, L=6.
// offset = L - (L - |k|)/2 = 6 - (6-4)/2 = 6 - 1 = 5
// cutPos = ((245 + 5 - 2) % 2686) + 1 = (248 % 2686) + 1 = 249
// Circular, 1 cut → 1 linear fragment of length 2686.
// ────────────────────────────────────────────────────────────────────────────
console.log("\nTest 3: pUC19 + PstI (3'-overhang, single cutter)");
{
  const result = simulateDigest(PUC19, { enzymes: [findEnzyme("PstI")] });
  eq(result.cutCount, 1, "PstI: 1 cut on pUC19");
  eq(result.fragments.length, 1, "PstI: 1 fragment");
  eq(result.fragments[0].length, 2686, "PstI: fragment length = 2686");
  eq(result.fragments[0].topology, "linear", "PstI: fragment topology = linear");
  eq(totalLength(result), 2686, "PstI: total length = 2686");
  eq(result.fragments[0].endEnzymes.fivePrime, "PstI", "PstI: 5' end from PstI");
  eq(result.fragments[0].endEnzymes.threePrime, "PstI", "PstI: 3' end from PstI");
  eq(result.fragments[0].endDetails.fivePrime.overhangKind, "3prime", "PstI: 5' end detail records 3' sticky chemistry");
  eq(result.fragments[0].endDetails.fivePrime.overhangLength, 4, "PstI: 5' end detail records 4 bp overhang");
}

// ────────────────────────────────────────────────────────────────────────────
// Test 3b: odd-stagger enzymes must yield INTEGER fragment coords.
// AhdI / AlwNI / NarI / KasI have an odd (L − k), so the symmetric cut-offset
// formula (L − k)/2 lands on a half-integer. A fragment length such as
// "478.5 bp" is biologically impossible — a gel band is a whole number of bp.
// Guard that every coordinate is integral and that the fragments still tile
// the plasmid exactly (Σ lengths == plasmid length).
// ────────────────────────────────────────────────────────────────────────────
console.log("\nTest 3b: odd-stagger enzymes yield integer fragment coordinates");
{
  const oddStagger = ["AhdI", "AlwNI", "NarI", "KasI"]
    .map((n) => findEnzyme(n))
    .filter(Boolean);
  ok(
    oddStagger.length >= 2,
    `odd-stagger: found >= 2 test enzymes (got ${oddStagger.length})`,
  );
  const result = simulateDigest(PUC19, { enzymes: oddStagger });
  const allIntegral = result.fragments.every(
    (f) =>
      Number.isInteger(f.length) &&
      Number.isInteger(f.start) &&
      Number.isInteger(f.end),
  );
  ok(
    allIntegral,
    "odd-stagger: every fragment start/end/length is an integer (no .5)",
  );
  eq(
    totalLength(result),
    2686,
    "odd-stagger: fragments tile pUC19 exactly (sum = 2686)",
  );
}

// ────────────────────────────────────────────────────────────────────────────
// Test 4: Linear DNA with 1 cut → 2 fragments
// 100 bp synthetic linear sequence with one EcoRI site at position 40 (1-based).
// GAATTC at pos 40, cut offset 1 → cutPos = 40.
// Linear, 1 cut: fragment 1 = [1..40] (40 bp), fragment 2 = [41..100] (60 bp).
// ────────────────────────────────────────────────────────────────────────────
console.log("\nTest 4: Linear DNA + 1 cut → 2 fragments");
{
  // Build 100 bp: 39 A's + GAATTC + 55 T's = 39 + 6 + 55 = 100 bp.
  const linearSeq = "A".repeat(39) + "GAATTC" + "T".repeat(55);
  const linear = {
    name: "synthetic_linear",
    length: 100,
    topology: "linear",
    features: [],
    sequence: linearSeq,
  };
  const result = simulateDigest(linear, { enzymes: [findEnzyme("EcoRI")] });
  eq(result.cutCount, 1, "linear EcoRI: 1 cut");
  eq(result.fragments.length, 2, "linear EcoRI: 2 fragments");
  eq(totalLength(result), 100, "linear EcoRI: total = 100");
  // Sorted by length desc: 60, 40
  eq(result.fragments[0].length, 60, "linear EcoRI: large fragment = 60");
  eq(result.fragments[1].length, 40, "linear EcoRI: small fragment = 40");
  // End enzyme annotations
  eq(result.fragments[0].endEnzymes.fivePrime, "EcoRI", "linear frag[0]: 5' = EcoRI");
  eq(result.fragments[0].endEnzymes.threePrime, null, "linear frag[0]: 3' = null (end of seq)");
  eq(result.fragments[0].endDetails.fivePrime.overhangKind, "5prime", "linear frag[0]: 5' detail = EcoRI sticky end");
  eq(result.fragments[0].endDetails.threePrime, null, "linear frag[0]: natural 3' end has no cut detail");
  eq(result.fragments[1].endEnzymes.fivePrime, null, "linear frag[1]: 5' = null (start of seq)");
  eq(result.fragments[1].endEnzymes.threePrime, "EcoRI", "linear frag[1]: 3' = EcoRI");
  eq(result.fragments[1].endDetails.fivePrime, null, "linear frag[1]: natural 5' end has no cut detail");
  eq(result.fragments[1].endDetails.threePrime.overhangKind, "5prime", "linear frag[1]: 3' detail = EcoRI sticky end");
  // Check sequence of smaller fragment
  eq(result.fragments[1].sequence, "A".repeat(39) + "G", "linear frag[1]: sequence ends with G (5' of EcoRI recognition)");
}

// ────────────────────────────────────────────────────────────────────────────
// Test 5: Empty enzyme list → should throw
// ────────────────────────────────────────────────────────────────────────────
console.log("\nTest 5: Empty enzyme list → throws");
{
  let threw = false;
  try {
    simulateDigest(PUC19, { enzymes: [] });
  } catch (e) {
    threw = true;
    ok(e.message.includes("non-empty"), "error message mentions non-empty");
  }
  ok(threw, "empty enzymes: throws an error");
}

// ────────────────────────────────────────────────────────────────────────────
// Test 6: Enzyme with zero sites on circular → 1 intact circular fragment
// Use NotI (GCGGCCGC) which has no site in pUC19.
// ────────────────────────────────────────────────────────────────────────────
console.log("\nTest 6: Enzyme with zero sites on circular → intact circular");
{
  const result = simulateDigest(PUC19, { enzymes: [findEnzyme("NotI")] });
  eq(result.cutCount, 0, "NotI: 0 cuts on pUC19");
  eq(result.fragments.length, 1, "NotI: 1 fragment (intact)");
  eq(result.fragments[0].topology, "circular", "NotI: fragment topology = circular");
  eq(result.fragments[0].length, 2686, "NotI: fragment length = 2686");
  eq(result.fragments[0].endEnzymes.fivePrime, null, "NotI: 5' end = null");
  eq(result.fragments[0].endEnzymes.threePrime, null, "NotI: 3' end = null");
  eq(result.fragments[0].endDetails.fivePrime, null, "NotI: 5' end detail = null");
  eq(result.fragments[0].endDetails.threePrime, null, "NotI: 3' end detail = null");
}

// ────────────────────────────────────────────────────────────────────────────
// Test 7: Sanity — fragment lengths always sum to plasmid.length
// Test multiple enzymes on pUC19.
// ────────────────────────────────────────────────────────────────────────────
console.log("\nTest 7: Sanity — lengths always sum to plasmid.length");
{
  // EcoRI + BamHI + HindIII on pUC19 (all unique cutters in the MCS)
  const result = simulateDigest(PUC19, {
    enzymes: [
      findEnzyme("EcoRI"),
      findEnzyme("BamHI"),
      findEnzyme("HindIII"),
    ],
  });
  ok(result.cutCount >= 2, `EcoRI+BamHI+HindIII: at least 2 cuts (got ${result.cutCount})`);
  eq(totalLength(result), 2686, "EcoRI+BamHI+HindIII: total = 2686");
  eq(result.fragments.length, result.cutCount, "circular: N cuts → N fragments");

  // Plasmid without sequence — lengths should still be correct.
  const pUC19NoSeq = { ...PUC19, sequence: undefined };
  const noSeqResult = simulateDigest(pUC19NoSeq, {
    enzymes: [findEnzyme("EcoRI"), findEnzyme("HindIII")],
  });
  // No sequence → no sites found → 1 circular fragment (uncut)
  eq(noSeqResult.cutCount, 0, "no sequence: 0 cuts (cannot scan)");
  eq(noSeqResult.fragments.length, 1, "no sequence: 1 circular fragment");
  eq(noSeqResult.fragments[0].sequence, null, "no sequence: fragment.sequence = null");
  eq(noSeqResult.fragments[0].length, 2686, "no sequence: fragment.length = 2686");

  // Linear, zero cuts
  const linearNoSite = {
    name: "linear_no_site",
    length: 50,
    topology: "linear",
    features: [],
    sequence: "A".repeat(50),
  };
  const r = simulateDigest(linearNoSite, { enzymes: [findEnzyme("EcoRI")] });
  eq(r.cutCount, 0, "linear no-site: 0 cuts");
  eq(r.fragments.length, 1, "linear no-site: 1 fragment");
  eq(r.fragments[0].topology, "linear", "linear no-site: topology = linear");
  eq(totalLength(r), 50, "linear no-site: total = 50");
}

// ── Bonus: sequence correctness spot-check ───────────────────────────────
console.log("\nBonus: sequence correctness spot-checks");
{
  // Single-cut EcoRI on pUC19: the linearized fragment should start right
  // after the cut (at position 285 on pUC19, which is the 'A' of AATTC overhang)
  // and end at position 284.
  // cutPos = 284 (cut after 284). Fragment: start=285, end=284 (wrap).
  // sequence = PUC19_SEQ[284..] + PUC19_SEQ[..284]
  const result = simulateDigest(PUC19, { enzymes: [findEnzyme("EcoRI")] });
  const frag = result.fragments[0];
  const expectedStart = PUC19_SEQ[284]; // 0-based index 284 = position 285 (1-based)
  ok(frag.sequence[0] === expectedStart, `linearized pUC19 starts with '${expectedStart}'`);
  // The fragment sequence should have the same length as the plasmid.
  eq(frag.sequence.length, 2686, "linearized pUC19 sequence.length = 2686");
  // The fragment should contain the whole sequence (just rotated).
  const rotated = PUC19_SEQ.slice(284) + PUC19_SEQ.slice(0, 284);
  eq(frag.sequence, rotated, "linearized pUC19 sequence matches expected rotation");
}

// ── Additional edge-case tests ─────────────────────────────────────────────

// Test: two cuts at same position (duplicate site) → counted once
console.log("\nBonus: duplicate cut positions → deduplicated");
{
  // If somehow two enzymes recognize the same site (or same enzyme appears
  // twice), the digest should not produce duplicate cut positions.
  // Use EcoRI+EcoRI (same enzyme, same site) → still 1 cut, 1 fragment.
  const result = simulateDigest(PUC19, {
    enzymes: [findEnzyme("EcoRI"), findEnzyme("EcoRI")],
  });
  // pUC19 has 1 EcoRI site — even with two instances of EcoRI, should be 1 cut.
  ok(result.cutCount === 1, `duplicate enzyme: cutCount = ${result.cutCount} (deduped to 1)`);
  eq(result.fragments.length, 1, "duplicate enzyme: still 1 fragment");
  eq(totalLength(result), 2686, "duplicate enzyme: total length still 2686");
}

// Test: linear plasmid, cut at position 1 (beginning) → fragment lengths correct
console.log("\nBonus: linear plasmid cut near position 1");
{
  // EcoRI at position 1 on a 20 bp linear sequence.
  // cutPos = 1 (offset=1), fragment1 = [1..1] (1 bp), fragment2 = [2..20] (19 bp).
  const seq = "GAATTC" + "T".repeat(14); // 20 bp, EcoRI at position 1
  const linearNearStart = {
    name: "cut_near_start",
    length: 20,
    topology: "linear",
    features: [],
    sequence: seq,
  };
  const result = simulateDigest(linearNearStart, { enzymes: [findEnzyme("EcoRI")] });
  eq(result.cutCount, 1, "cut near start: 1 cut");
  eq(result.fragments.length, 2, "cut near start: 2 fragments");
  eq(totalLength(result), 20, "cut near start: total = 20");
  ok(result.fragments[0].length + result.fragments[1].length === 20, "sum check");
}

// Test: three cuts on linear → 4 fragments
console.log("\nBonus: linear with 3 cuts → 4 fragments");
{
  // 100 bp linear, 3 EcoRI sites at positions 20, 50, 80.
  // After cuts: fragments at [1..20], [21..50], [51..80], [81..100]
  //   = 20, 30, 30, 20 bp
  const seqParts = [
    "A".repeat(19),  // pos 1-19
    "GAATTC",        // pos 20-25 (EcoRI)
    "A".repeat(24),  // pos 26-49
    "GAATTC",        // pos 50-55 (EcoRI)
    "A".repeat(24),  // pos 56-79
    "GAATTC",        // pos 80-85 (EcoRI)
    "A".repeat(15),  // pos 86-100
  ];
  const seq3 = seqParts.join("");
  ok(seq3.length === 100, `seq3 length = ${seq3.length}`);
  const linear3 = {
    name: "linear3cuts",
    length: 100,
    topology: "linear",
    features: [],
    sequence: seq3,
  };
  const result = simulateDigest(linear3, { enzymes: [findEnzyme("EcoRI")] });
  eq(result.cutCount, 3, "3 cuts");
  eq(result.fragments.length, 4, "4 fragments");
  eq(totalLength(result), 100, "total = 100");
  // Fragments sorted by length desc: 30, 30, 20, 20
  const lengths = result.fragments.map(f => f.length).sort((a, b) => b - a);
  eq(lengths[0], 30, "largest fragment = 30");
  eq(lengths[2], 20, "third fragment = 20");
}

// Test: blunt-end enzyme (SmaI: CCCGGG, offset=3) on circular
console.log("\nBonus: SmaI (blunt-end) digest on circular plasmid");
{
  // Build a 30 bp circular with SmaI site at position 10.
  const smaISeq = "A".repeat(9) + "CCCGGG" + "A".repeat(15); // 30 bp
  const circSmaI = {
    name: "smaI_circ",
    length: 30,
    topology: "circular",
    features: [],
    sequence: smaISeq,
  };
  const smaI = findEnzyme("SmaI");
  ok(smaI !== null, "SmaI enzyme found");
  if (smaI) {
    const result = simulateDigest(circSmaI, { enzymes: [smaI] });
    eq(result.cutCount, 1, "SmaI: 1 cut on 30 bp circular");
    eq(result.fragments.length, 1, "SmaI: 1 linear fragment");
    eq(result.fragments[0].length, 30, "SmaI: fragment length = 30");
    eq(result.fragments[0].topology, "linear", "SmaI: topology = linear");
    eq(totalLength(result), 30, "SmaI: total = 30");
    eq(result.fragments[0].endDetails.fivePrime.overhangKind, "blunt", "SmaI: fragment end detail records blunt chemistry");
    eq(result.fragments[0].endDetails.fivePrime.overhangLength, 0, "SmaI: blunt detail has zero overhang");
  }
}

console.log("\nBonus: restriction cut geometry exposes sticky/blunt spans");
{
  function geometryFor(name, seq, topology = "linear") {
    const enzyme = findEnzyme(name);
    ok(enzyme !== null, `${name}: enzyme found`);
    if (!enzyme) return null;
    const sites = findRestrictionSites(seq, [enzyme], topology);
    eq(sites.length, 1, `${name}: one site found`);
    return restrictionCutGeometry(sites[0], seq.length, topology);
  }

  const ggtacc = "AAAAGGTACCTTTT";
  const acc65I = geometryFor("Acc65I", ggtacc);
  if (acc65I) {
    eq(acc65I.overhangKind, "5prime", "Acc65I: GGTACC produces a 5' overhang");
    eq(acc65I.overhangLength, 4, "Acc65I: 4-base overhang");
    eq([acc65I.topCutPosition, acc65I.bottomCutPosition], [5, 9], "Acc65I: cut geometry differs from KpnI");
    eq([acc65I.overhangStartPosition, acc65I.overhangEndPosition], [6, 9], "Acc65I: highlighted span covers the staggered bases");
  }

  const kpnI = geometryFor("KpnI", ggtacc);
  if (kpnI) {
    eq(kpnI.overhangKind, "3prime", "KpnI: same GGTACC site produces a 3' overhang");
    eq(kpnI.overhangLength, 4, "KpnI: 4-base overhang");
    eq([kpnI.topCutPosition, kpnI.bottomCutPosition], [9, 5], "KpnI: top/bottom nicks are reversed relative to Acc65I");
    eq([kpnI.overhangStartPosition, kpnI.overhangEndPosition], [6, 9], "KpnI: highlighted span still covers the staggered bases");
  }

  const smaI = geometryFor("SmaI", "AAAACCCGGGTTTT");
  if (smaI) {
    eq(smaI.overhangKind, "blunt", "SmaI: blunt geometry");
    eq(smaI.overhangLength, 0, "SmaI: zero-base overhang");
    eq([smaI.topCutPosition, smaI.bottomCutPosition], [7, 7], "SmaI: top and bottom nicks align");
  }

  const bstBI = geometryFor("BstBI", "AAAATTCGAATTTT");
  if (bstBI) {
    eq(bstBI.overhangKind, "5prime", "BstBI: 5' overhang");
    eq(bstBI.overhangLength, 2, "BstBI: 2-base overhang");
    eq([bstBI.topCutPosition, bstBI.bottomCutPosition], [6, 8], "BstBI: 2-base stagger");
  }

  const kflI = geometryFor("KflI", "AAAAGGGACCCTTTT");
  if (kflI) {
    eq(kflI.overhangKind, "5prime", "KflI: SanDI isoschizomer has a 5' overhang");
    eq(kflI.overhangLength, 3, "KflI: 3-base overhang");
    eq([kflI.topCutPosition, kflI.bottomCutPosition], [6, 9], "KflI: GGGWCCC cut span is modeled");
  }

  const fspAI = geometryFor("FspAI", "AAAARTGCGCAYTTTT".replaceAll("R", "A").replaceAll("Y", "C"));
  if (fspAI) {
    eq(fspAI.overhangKind, "blunt", "FspAI: RTGCGCAY is blunt");
    eq(fspAI.overhangLength, 0, "FspAI: zero-base overhang");
    eq([fspAI.topCutPosition, fspAI.bottomCutPosition], [8, 8], "FspAI: center cut geometry is modeled");
  }

  const customOrdinary = createRestrictionEnzyme(
    "CustomOrdinary",
    "ACGTAC",
    2,
    undefined,
    undefined,
    { topCutOffset: 1, bottomCutOffset: 3 },
  );
  const customSeq = "TTACGTACTT";
  const customSites = findRestrictionSites(customSeq, [customOrdinary], "linear");
  eq(customSites.length, 1, "custom ordinary geometry: one recognition site found");
  const customGeometry = restrictionCutGeometry(customSites[0], customSeq.length, "linear");
  if (customGeometry) {
    eq([customGeometry.topCutPosition, customGeometry.bottomCutPosition], [3, 5], "custom ordinary geometry uses explicit motif-start nick offsets");
    eq(customGeometry.overhangKind, "5prime", "custom ordinary geometry preserves signed overhang chemistry");
  }

  // Published non-palindromic/independent-offset geometries must not fall
  // through to the symmetric palindromic approximation.
  const aciI = geometryFor("AciI", "AAAACCGCTTTT");
  if (aciI) {
    eq([aciI.topCutPosition, aciI.bottomCutPosition], [5, 7], "AciI: CCGC(-3/-1) maps to motif boundaries 1/3");
    eq([aciI.overhangKind, aciI.overhangLength], ["5prime", 2], "AciI: published 2-base 5' overhang");
  }

  const pvuI = geometryFor("PvuI", "AAAACGATCGTTTT");
  if (pvuI) {
    eq([pvuI.topCutPosition, pvuI.bottomCutPosition], [8, 6], "PvuI: CGAT/CG nick boundaries");
    eq([pvuI.overhangKind, pvuI.overhangLength], ["3prime", 2], "PvuI: published 2-base 3' overhang");
  }

  const bsrDI = geometryFor("BsrDI", "AAAAGCAATGCCCCCCCC");
  if (bsrDI) {
    eq([bsrDI.topCutPosition, bsrDI.bottomCutPosition], [12, 10], "BsrDI: external GCAATG(2/0) nick boundaries");
    eq([bsrDI.overhangKind, bsrDI.overhangLength], ["3prime", 2], "BsrDI: published 2-base 3' overhang");
  }

  const pciSI = geometryFor("PciSI", "AAAAGCTCTTCAAAAAAAA");
  if (pciSI) {
    eq([pciSI.topCutPosition, pciSI.bottomCutPosition], [12, 15], "PciSI: external GCTCTTC(1/4) nick boundaries");
    eq([pciSI.overhangKind, pciSI.overhangLength], ["5prime", 3], "PciSI: published 3-base 5' overhang");
  }
}

// Test: Type IIS cut geometry uses the cut outside the recognition site.
console.log("\nBonus: Type IIS BsaI digest uses external cut coordinate");
{
  const bsaI = findEnzyme("BsaI");
  ok(bsaI !== null, "BsaI enzyme found");
  if (bsaI) {
    // BsaI recognition starts at position 5. Its top-strand cut is 1 nt
    // downstream of the 6-bp recognition site, so the nick is after position 11.
    // A Type II-style midpoint formula would incorrectly cut at position 5.
    const seq = "AAAA" + "GGTCTC" + "T" + "ACGTCCCC";
    const linear = {
      name: "bsaI_linear",
      length: seq.length,
      topology: "linear",
      features: [],
      sequence: seq,
    };
    const result = simulateDigest(linear, { enzymes: [bsaI] });
    eq(result.cutCount, 1, "linear BsaI: 1 cut");
    eq(result.fragments.length, 2, "linear BsaI: 2 fragments");
    eq(result.fragments.map((f) => f.length).sort((a, b) => b - a), [11, 8], "linear BsaI: cut after the downstream spacer base");
    ok(result.fragments.some((f) => f.sequence === seq.slice(0, 11)), "linear BsaI: upstream fragment includes recognition plus spacer");

    const cachedSites = findRestrictionSites(seq, [bsaI], "linear");
    const cachedResult = simulateDigestFromRestrictionSites(linear, { enzymes: [bsaI] }, cachedSites);
    eq(cachedResult.fragments.map((f) => f.length).sort((a, b) => b - a), [11, 8], "cached digest helper shares Type IIS geometry");
    const typeIIsFragment = cachedResult.fragments.find((f) => f.endDetails.fivePrime?.enzyme === "BsaI" || f.endDetails.threePrime?.enzyme === "BsaI");
    ok(!!typeIIsFragment, "cached BsaI digest exposes a fragment end detail");
    const typeIIsDetail = typeIIsFragment?.endDetails.fivePrime?.enzyme === "BsaI"
      ? typeIIsFragment.endDetails.fivePrime
      : typeIIsFragment?.endDetails.threePrime;
    eq(typeIIsDetail?.typeIIs, true, "BsaI detail records Type IIS chemistry");
    eq(typeIIsDetail?.overhangKind, "5prime", "BsaI detail records 5' overhang");
    eq(typeIIsDetail?.overhangLength, 4, "BsaI detail records 4 bp Type IIS overhang");
    eq(typeIIsDetail?.overhangSequence, "ACGT", "BsaI detail records generated Type IIS overhang sequence");
    eq(typeIIsDetail?.topCutPosition, 11, "BsaI detail records external top nick");
    eq(typeIIsDetail?.bottomCutPosition, 15, "BsaI detail records external bottom nick");

    const reverseSeq = "AAAGACTAGAGACCTTT";
    const reverseLinear = {
      name: "bsaI_reverse_linear",
      length: reverseSeq.length,
      topology: "linear",
      features: [],
      sequence: reverseSeq,
    };
    const reverseSites = findRestrictionSites(reverseSeq, [bsaI], "linear");
    eq(reverseSites.length, 1, "reverse BsaI: 1 minus-strand recognition hit");
    eq(reverseSites[0]?.position, 9, "reverse BsaI: recognition starts at bp 9 on displayed strand");
    eq(reverseSites[0]?.strand, -1, "reverse BsaI: scanner preserves minus-strand orientation");
    const reverseGeometry = reverseSites[0]
      ? restrictionCutGeometry(reverseSites[0], reverseSeq.length, "linear")
      : null;
    eq(reverseGeometry?.topCutPosition, 3, "reverse BsaI: top nick cuts upstream of recognition");
    eq(reverseGeometry?.bottomCutPosition, 7, "reverse BsaI: bottom nick cuts upstream of recognition");
    eq(reverseGeometry?.overhangStartPosition, 4, "reverse BsaI: overhang span starts at upstream cut window");
    eq(reverseGeometry?.overhangEndPosition, 7, "reverse BsaI: overhang span ends at upstream cut window");
    const reverseResult = simulateDigest(reverseLinear, { enzymes: [bsaI] });
    eq(reverseResult.cutCount, 1, "linear reverse BsaI: 1 cut");
    eq(reverseResult.fragments.map((f) => f.length).sort((a, b) => b - a), [14, 3], "linear reverse BsaI: fragment sizes use upstream external cut");
    const reverseTypeIIsFragment = reverseResult.fragments.find((f) => f.endDetails.fivePrime?.enzyme === "BsaI" || f.endDetails.threePrime?.enzyme === "BsaI");
    const reverseTypeIIsDetail = reverseTypeIIsFragment?.endDetails.fivePrime?.enzyme === "BsaI"
      ? reverseTypeIIsFragment.endDetails.fivePrime
      : reverseTypeIIsFragment?.endDetails.threePrime;
    eq(reverseTypeIIsDetail?.overhangSequence, "AGTC", "reverse BsaI detail records protruding-strand overhang sequence");

    const circular = { ...linear, name: "bsaI_circular", topology: "circular" };
    const circResult = simulateDigest(circular, { enzymes: [bsaI] });
    eq(circResult.cutCount, 1, "circular BsaI: 1 cut");
    eq(circResult.fragments.length, 1, "circular BsaI: 1 linearized fragment");
    eq(circResult.fragments[0].start, 12, "circular BsaI: fragment starts after the Type IIS cut");
    eq(circResult.fragments[0].end, 11, "circular BsaI: fragment ends at the Type IIS cut");

    const boundaryCutEnzyme = createRestrictionEnzyme("BoundaryI", "GGTCTC", 0, {
      cutOffset: 6,
      topCutOffset: 6,
      bottomCutOffset: 6,
      overhangLength: 0,
      overhangSide: "5prime",
    });
    const boundarySeq = "GGTCTCAAAAAA";
    const boundaryResult = simulateDigest(
      {
        name: "boundary_origin_wrap",
        length: boundarySeq.length,
        topology: "circular",
        features: [],
        sequence: boundarySeq,
      },
      { enzymes: [boundaryCutEnzyme] },
    );
    eq(boundaryResult.cutCount, 1, "circular boundary cut: 1 cut after final base");
    eq(boundaryResult.fragments[0].start, 1, "circular boundary cut: fragment start wraps to bp 1");
    eq(boundaryResult.fragments[0].end, boundarySeq.length, "circular boundary cut: fragment ends at final bp");
    eq(boundaryResult.fragments[0].length, boundarySeq.length, "circular boundary cut: fragment remains full-length linear molecule");

    const noFlankSeq = "AAAA" + "GGTCTC" + "T";
    const linearNoFlank = {
      name: "bsaI_no_flank",
      length: noFlankSeq.length,
      topology: "linear",
      features: [],
      sequence: noFlankSeq,
    };
    const noFlankResult = simulateDigest(linearNoFlank, { enzymes: [bsaI] });
    eq(noFlankResult.cutCount, 0, "linear BsaI: out-of-bounds bottom nick is not counted as a complete cut");
    eq(noFlankResult.fragments.length, 1, "linear BsaI: out-of-bounds site leaves one intact fragment");
  }

  function assertTypeIIsGeometry(name, recognition, topOffset, bottomOffset, overhangLength) {
    const enzyme = findEnzyme(name);
    ok(enzyme !== null, `${name}: enzyme found`);
    if (!enzyme) return;
    const seq = `AAA${recognition}${"A".repeat(topOffset)}${"G".repeat(overhangLength)}TTTT`;
    const sites = findRestrictionSites(seq, [enzyme], "linear");
    eq(sites.length, 1, `${name}: one plus-strand site found`);
    const geometry = restrictionCutGeometry(sites[0], seq.length, "linear");
    const expectedTop = 3 + recognition.length + topOffset;
    const expectedBottom = 3 + recognition.length + bottomOffset;
    eq(enzyme.typeIIs?.topCutOffset, topOffset, `${name}: explicit topCutOffset metadata`);
    eq(enzyme.typeIIs?.bottomCutOffset, bottomOffset, `${name}: explicit bottomCutOffset metadata`);
    eq(geometry?.overhangKind, "5prime", `${name}: modeled as a 5-prime sticky Type IIS cut`);
    eq(geometry?.overhangLength, overhangLength, `${name}: modeled overhang length`);
    eq([geometry?.topCutPosition, geometry?.bottomCutPosition], [expectedTop, expectedBottom], `${name}: explicit top/bottom nick geometry`);
    const digest = simulateDigest({ name, length: seq.length, topology: "linear", features: [], sequence: seq }, { enzymes: [enzyme] });
    eq(digest.cutCount, 1, `${name}: digest counts one complete external cut`);
    ok(digest.fragments.some((fragment) => fragment.length === expectedTop), `${name}: fragment boundary uses top nick coordinate`);
  }

  assertTypeIIsGeometry("SapI", "GCTCTTC", 1, 4, 3);
  assertTypeIIsGeometry("BbsI", "GAAGAC", 2, 6, 4);
  assertTypeIIsGeometry("AarI", "CACCTGC", 4, 8, 4);
  assertTypeIIsGeometry("PaqCI", "CACCTGC", 4, 8, 4);

  function assertIndependentTypeIIsGeometry(name, recognition, topOffset, bottomOffset, overhangKind, overhangLength) {
    const enzyme = findEnzyme(name);
    ok(enzyme !== null, `${name}: enzyme found`);
    if (!enzyme) return;
    const positiveFlank = Math.max(0, topOffset, bottomOffset);
    const seq = `AAAA${recognition}${"A".repeat(positiveFlank)}TTTT`;
    const sites = findRestrictionSites(seq, [enzyme], "linear");
    eq(sites.length, 1, `${name}: one plus-strand site found`);
    const geometry = restrictionCutGeometry(sites[0], seq.length, "linear");
    const expectedTop = 4 + recognition.length + topOffset;
    const expectedBottom = 4 + recognition.length + bottomOffset;
    eq(enzyme.typeIIs?.topCutOffset, topOffset, `${name}: explicit independent topCutOffset metadata`);
    eq(enzyme.typeIIs?.bottomCutOffset, bottomOffset, `${name}: explicit independent bottomCutOffset metadata`);
    eq(geometry?.overhangKind, overhangKind, `${name}: modeled sticky-end side`);
    eq(geometry?.overhangLength, overhangLength, `${name}: modeled overhang length`);
    eq([geometry?.topCutPosition, geometry?.bottomCutPosition], [expectedTop, expectedBottom], `${name}: explicit independent top/bottom nick geometry`);
    const digest = simulateDigest({ name, length: seq.length, topology: "linear", features: [], sequence: seq }, { enzymes: [enzyme] });
    eq(digest.cutCount, 1, `${name}: digest counts one complete independent-offset cut`);
    ok(digest.fragments.some((fragment) => fragment.length === expectedTop), `${name}: fragment boundary uses top nick coordinate`);
  }

  assertIndependentTypeIIsGeometry("BsmI", "GAATGC", 1, -1, "3prime", 2);
  assertIndependentTypeIIsGeometry("BseYI", "CCCAGC", -5, -1, "5prime", 4);
  assertIndependentTypeIIsGeometry("BsgI", "GTGCAG", 16, 14, "3prime", 2);
  assertIndependentTypeIIsGeometry("GsuI", "CTGGAG", 16, 14, "3prime", 2);

  // A reverse BsgI site at the circular origin produces raw upstream nicks
  // (-14/-16). Mathematical modulo must normalize every displayed coordinate
  // into the molecule: no negative positions (end=-2) and no zero-length
  // fragment.
  console.log("\nBonus: circular reverse BsgI origin wrap");
  {
    const bsgI = findEnzyme("BsgI");
    const circularSeq = "CTGCAC"; // reverse complement of BsgI's GTGCAG motif
    ok(bsgI !== null, "circular reverse BsgI: enzyme found");
    if (bsgI) {
      const sites = findRestrictionSites(circularSeq, [bsgI], "circular");
      eq(sites.length, 1, "circular reverse BsgI: one origin site found");
      eq(sites[0]?.position, 1, "circular reverse BsgI: site starts at bp 1");
      eq(sites[0]?.strand, -1, "circular reverse BsgI: scanner preserves reverse strand");
      const geometry = sites[0]
        ? restrictionCutGeometry(sites[0], circularSeq.length, "circular")
        : null;
      ok(geometry !== null, "circular reverse BsgI: geometry exists");
      if (geometry) {
        ok([geometry.topCutPosition, geometry.bottomCutPosition, geometry.overhangStartPosition, geometry.overhangEndPosition]
          .every((value) => Number.isSafeInteger(value) && value >= 1 && value <= circularSeq.length),
        "circular reverse BsgI: all cut and overhang coordinates are in range");
        eq([geometry.topCutPosition, geometry.bottomCutPosition], [4, 2], "circular reverse BsgI: upstream nicks wrap to bp 4 and bp 2");
        eq([geometry.overhangStartPosition, geometry.overhangEndPosition], [3, 4], "circular reverse BsgI: stagger span wraps to bp 3..4");
      }
      const result = simulateDigest(
        { name: "circular_reverse_bsgI", length: circularSeq.length, topology: "circular", features: [], sequence: circularSeq },
        { enzymes: [bsgI] },
      );
      eq(result.cutCount, 1, "circular reverse BsgI: one cut");
      eq(result.fragments.length, 1, "circular reverse BsgI: one linearized fragment");
      eq(result.fragments[0]?.start, 5, "circular reverse BsgI: fragment starts after top nick");
      eq(result.fragments[0]?.end, 4, "circular reverse BsgI: fragment ends at wrapped top nick");
      eq(result.fragments[0]?.length, circularSeq.length, "circular reverse BsgI: fragment retains full length");
      eq(totalLength(result), circularSeq.length, "circular reverse BsgI: fragment lengths tile the plasmid");
      eq(result.fragments[0]?.sequence, circularSeq.slice(4) + circularSeq.slice(0, 4), "circular reverse BsgI: fragment sequence is the expected circular rotation");
    }
  }

  const custom3Prime = createRestrictionEnzyme("Local3IIS", "ACGTAC", -4, {
    cutOffset: 5,
    topCutOffset: 5,
    bottomCutOffset: 1,
    overhangLength: 4,
    overhangSide: "3prime",
  });
  const customSeq = "AAAACGTACAGGGGTTT";
  const customSites = findRestrictionSites(customSeq, [custom3Prime], "linear");
  eq(customSites.length, 1, "custom 3-prime Type IIS: one plus-strand site found");
  const customGeometry = restrictionCutGeometry(customSites[0], customSeq.length, "linear");
  eq(customGeometry?.overhangKind, "3prime", "custom 3-prime Type IIS: sticky-end side preserved");
  eq(customGeometry?.overhangLength, 4, "custom 3-prime Type IIS: overhang length preserved");
  eq([customGeometry?.topCutPosition, customGeometry?.bottomCutPosition], [14, 10], "custom 3-prime Type IIS: top/bottom nicks use explicit offsets");
  eq([customGeometry?.overhangStartPosition, customGeometry?.overhangEndPosition], [11, 14], "custom 3-prime Type IIS: cut span covers the staggered bases");
  const customDigest = simulateDigest({ name: "custom3", length: customSeq.length, topology: "linear", features: [], sequence: customSeq }, { enzymes: [custom3Prime] });
  eq(customDigest.cutCount, 1, "custom 3-prime Type IIS: digest counts one complete cut");
  eq(customDigest.fragments.map((fragment) => fragment.length).sort((a, b) => b - a), [14, 3], "custom 3-prime Type IIS: fragment sizes use the top-strand nick");

  const sameTop5Prime = createRestrictionEnzyme("SameTop5", "ACGTAC", 4, {
    cutOffset: 2,
    topCutOffset: 2,
    bottomCutOffset: 6,
    overhangLength: 4,
    overhangSide: "5prime",
  });
  const sameTop3Prime = createRestrictionEnzyme("SameTop3", "ACGTAC", -4, {
    cutOffset: 2,
    topCutOffset: 2,
    bottomCutOffset: -2,
    overhangLength: 4,
    overhangSide: "3prime",
  });
  const sameTopSeq = "TTTTTTTTACGTACAAAATTTT";
  const sameTopResult = simulateDigest(
    {
      name: "same_top_mixed_chemistry",
      length: sameTopSeq.length,
      topology: "linear",
      features: [],
      sequence: sameTopSeq,
    },
    { enzymes: [sameTop5Prime, sameTop3Prime] },
  );
  eq(sameTopResult.cutCount, 1, "same-top mixed chemistry: one top-strand fragment boundary");
  eq(sameTopResult.fragments.length, 2, "same-top mixed chemistry: duplicate top nick does not create a zero-length fragment");
  eq(totalLength(sameTopResult), sameTopSeq.length, "same-top mixed chemistry: fragments still tile the molecule");
  const sameTopBoundary = sameTopResult.fragments
    .flatMap((fragment) => [fragment.endDetails.fivePrime, fragment.endDetails.threePrime])
    .find((detail) => detail?.coincidentDetails?.length === 2);
  ok(!!sameTopBoundary, "same-top mixed chemistry: fragment boundary preserves coincident cut details");
  eq(
    sameTopBoundary?.coincidentDetails?.map((detail) => `${detail.enzyme}:${detail.overhangKind}:${detail.bottomCutPosition}`),
    ["SameTop3:3prime:12", "SameTop5:5prime:20"],
    "same-top mixed chemistry: both bottom-nick/sticky-end chemistries remain visible",
  );
}

// ── Report ────────────────────────────────────────────────────────────────
rmSync(tmpOut, { recursive: true, force: true });
console.log(`\n${passed + failed} tests, ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
