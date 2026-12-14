#!/usr/bin/env node
/**
 * Unit tests for primer design module.
 *
 * Covers:
 *   - tmNearestNeighbor (SantaLucia NN + Primer3-compatible Owczarzy mixed salts)
 *   - gcClamp
 *   - scorePrimer (composite quality score)
 *   - specificityScore (off-target penalty)
 *   - designPrimerPairs (pair generation + constraints)
 *   - designPrimersForFeature (convenience wrapper)
 *
 * Usage:  node tests/primer-design.test.mjs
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

const tmpOut = mkdtempSync(join(tmpdir(), "primer-test-"));
const bundlePath = join(tmpOut, "primer.mjs");

await build({
  entryPoints: [resolve(repoRoot, "src/plasmid/primer.ts")],
  outfile: bundlePath,
  format: "esm",
  platform: "node",
  bundle: true,
  logLevel: "silent",
});

const mod = await import(pathToFileURL(bundlePath).href);
const {
  tmNearestNeighbor,
  gcClamp,
  scorePrimer,
  specificityScore,
  designPrimerPairs,
  designPrimersForFeature,
  selfDimerDeltaG,
  crossDimerDeltaG,
  hairpinDeltaG,
} = mod;

// ── Harness ────────────────────────────────────────────────────────────────
let passed = 0;
let failed = 0;
let total = 0;

function eq(a, b, label) {
  total++;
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

function approx(a, b, tol, label) {
  total++;
  if (typeof a === "number" && !isNaN(a) && Math.abs(a - b) <= tol) {
    passed++;
    console.log(`  ok  ${label}`);
  } else {
    failed++;
    console.log(`  FAIL ${label}: expected ~${b} ± ${tol}, got ${a}`);
  }
}

function ok(cond, label) {
  total++;
  if (cond) {
    passed++;
    console.log(`  ok  ${label}`);
  } else {
    failed++;
    console.log(`  FAIL ${label}`);
  }
}

function throws(fn, label) {
  total++;
  try {
    fn();
    failed++;
    console.log(`  FAIL ${label}: expected throw, got no error`);
  } catch (e) {
    passed++;
    console.log(`  ok  ${label}`);
  }
}

// ── tmNearestNeighbor — basic NN calculation ───────────────────────────────
console.log("\ntmNearestNeighbor — basic calculations");

// lacZ fwd primer (20-mer, 60% GC) — SantaLucia/Owczarzy at 50 mM Na,
// 1.5 mM Mg, 0.6 mM dNTP, 50 nM total strand concentration. Ct/4 for non-self-complementary oligos.
approx(
  tmNearestNeighbor("CCAGGGTTTTCCCAGTCACG"),
  61.9792,
  0.2,
  "lacZ fwd 20-mer Tm ≈ 61.98 °C (Primer3 mixed salts)",
);

// GC-rich 20-mer — high Tm expected (>70°C)
const gc80mer = "GCGCATGCGCGCATGCGCGC"; // 80% GC
const tmGc80 = tmNearestNeighbor(gc80mer);
ok(tmGc80 > 70, `GC-rich 20-mer Tm > 70 °C (got ${tmGc80.toFixed(1)})`);

// AT-rich 20-mer — low Tm expected (<40°C)
const at80mer = "ATATATATATATATATATAT"; // 0% GC
const tmAt80 = tmNearestNeighbor(at80mer);
ok(tmAt80 < 40, `AT-rich 20-mer Tm < 40 °C (got ${tmAt80.toFixed(1)})`);

// GC-rich > AT-rich: monotonic ordering holds
ok(tmGc80 > tmAt80, "GC-rich > AT-rich Tm");

// Self-complementary palindrome gets symmetry correction (ΔS += -1.4).
// GCATGC is a palindrome; without correction Tm would be slightly higher.
const tmPalin = tmNearestNeighbor("GCATGC");
const tmNonPalin = tmNearestNeighbor("GCATGG"); // not self-comp
// Symmetry correction lowers Tm slightly (ΔS more negative → larger denominator → lower Tm)
ok(tmPalin !== tmNonPalin, "palindrome Tm differs from non-palindrome due to symmetry correction");

// Salt correction: 1 M Na gives higher Tm than 50 mM Na
const testSeq = "ATCGATCGATCGATCGATCG"; // 20-mer 50% GC
const tm1M = tmNearestNeighbor(testSeq, { naConc: 1.0 });
const tm50mM = tmNearestNeighbor(testSeq, { naConc: 0.05 });
ok(tm1M > tm50mM, `salt correction: 1M NaCl (${tm1M.toFixed(1)}) > 50mM NaCl (${tm50mM.toFixed(1)})`);
approx(tm1M - tm50mM, 8.62, 0.1, "salt correction magnitude ≈ 8.62 °C (50mM → 1M, default Mg/dNTP)");

// Error: sequence too short
throws(() => tmNearestNeighbor("A"), "throws for 1-base sequence");

// Error: non-ACGT characters
throws(() => tmNearestNeighbor("ATCGN"), "throws for non-ACGT (N)");
throws(() => tmNearestNeighbor("ATCGX"), "throws for non-ACGT (X)");

// Lowercase input should work (auto-uppercased)
const tmLower = tmNearestNeighbor("atcgatcgatcgatcgatcg");
approx(tmLower, tm50mM, 0.01, "lowercase input gives same result as uppercase");

// ── tmNearestNeighbor — known literature primers ───────────────────────────
console.log("\ntmNearestNeighbor — published-parameter primer calculations");

// Reference values use SantaLucia equation B (Ct/4 for non-self-complementary
// oligos) with the Primer3-compatible Owczarzy mixed-salt correction.
approx(
  tmNearestNeighbor("CGCCAGGGTTTTCCCAGTCACGAC"), // M13 fwd -47, 24-mer
  69.0003,
  0.2,
  "M13 fwd -47 (24-mer) Tm ≈ 69.00 °C",
);
approx(
  tmNearestNeighbor("CAGGAAACAGCTATGAC"), // M13 rev primer, 17-mer
  49.4543,
  0.2,
  "M13 rev (17-mer) Tm ≈ 49.45 °C",
);
approx(
  tmNearestNeighbor("TAATACGACTCACTATA"), // T7 promoter primer, 17-mer
  41.2564,
  0.2,
  "T7 promoter (17-mer) Tm ≈ 41.26 °C",
);

// ── gcClamp ────────────────────────────────────────────────────────────────
console.log("\ngcClamp");

// Last 5 all GC: GCGCG
eq(gcClamp("AAAAAGCGCG"), 5, "AAAAAGCGCG: last 5 = GCGCG → clamp 5");
// Last 5 all AT
eq(gcClamp("GCGCGAAAAA"), 0, "GCGCGAAAAA: last 5 = AAAAA → clamp 0");
// Mixed: AAAGC has 2 GC in last 5
eq(gcClamp("AAAGC"), 2, "AAAGC: last 5 = whole seq AAAGC → clamp 2");
// Short sequence < 5: count all GC
eq(gcClamp("GCG"), 3, "GCG (3 bp): all 3 are GC → clamp 3");
eq(gcClamp("AT"), 0, "AT (2 bp): no GC → clamp 0");
// Exactly 5 bases: ATGCG has A,T,G,C,G = 3 GC bases
eq(gcClamp("ATGCG"), 3, "ATGCG: last 5 = whole seq, 3 GC → clamp 3");

// ── scorePrimer ────────────────────────────────────────────────────────────
console.log("\nscorePrimer");

// lacZ fwd: Tm ≈ 62°C, GC = 60%, clamp = 3, length = 20.
// The mixed-salt folding model also detects a hairpin just below -2 kcal/mol.
const idealScore = scorePrimer("CCAGGGTTTTCCCAGTCACG");
// Keep the existing lacZ Tm, GC and folding penalties even when warning boundaries change.
eq(Math.round(idealScore.score), 86, "lacZ forward retains its reference score");
// Design and PCR apply the same hairpin warning boundary.
ok(idealScore.warnings.some(w => w.includes("hairpin")) === (idealScore.hairpinDG <= mod.PRIMER_DG_WARNING.hairpin), "lacZ hairpin follows the PCR threshold");
approx(idealScore.gc, 0.60, 0.01, "Ideal primer GC = 0.60");
eq(idealScore.gcClamp, 3, "Ideal primer GC clamp = 3");

// Wrong-Tm primer: all AT, Tm very low
const badTmScore = scorePrimer("ATATATATATATATATAT"); // 18-mer ~25°C
ok(badTmScore.score < 60, `Bad-Tm primer score < 60 (got ${badTmScore.score.toFixed(0)})`);
ok(badTmScore.warnings.some(w => w.includes("Tm")), "Bad-Tm primer warns about Tm");

// No GC clamp: primer ends in AAAAA
const noClampSeq = "GCGCGCGCGCGCGCAAAAA"; // 19-mer, last 5 = AAAAA
const noClampScore = scorePrimer(noClampSeq);
ok(noClampScore.gcClamp === 0, `No-clamp primer: gcClamp = 0`);
// A preference becomes a hard constraint only when a minimum clamp is specified.
ok(noClampScore.advisories.some(w => w.includes("GC count 0/5")), "No-clamp primer discloses the GC count");

// GC out of range: 80% GC
const highGcSeq = "GCGCGCGCGCGCGCGCGCGC"; // 20-mer, 100% GC
const highGcScore = scorePrimer(highGcSeq);
ok(highGcScore.warnings.some(w => w.includes("GC content")), "High-GC primer warns about GC content");

// Too short (< 18 bp default)
const shortSeq = "ATCGATCGATCGAT"; // 14-mer
const shortScore = scorePrimer(shortSeq);
ok(shortScore.warnings.some(w => w.includes("length")), "Short primer warns about length");
ok(shortScore.score < 100, "Short primer score < 100");

// Too long (> 25 bp default)
const longSeq = "ATCGATCGATCGATCGATCGATCGATCGATCG"; // 32-mer
const longScore = scorePrimer(longSeq);
ok(longScore.warnings.some(w => w.includes("length")), "Long primer warns about length");

// Custom options: tight targetTm
const strictOpts = { targetTm: 55, targetTmTolerance: 1 };
const strictScore = scorePrimer("CCAGGGTTTTCCCAGTCACG", strictOpts); // Tm=60, off by 5
ok(strictScore.score < 90, `Off-target Tm penalized (score ${strictScore.score.toFixed(0)} < 90)`);

// ── specificityScore ────────────────────────────────────────────────────────
console.log("\nspecificityScore");

// Use lacZ fwd primer as a real, non-repetitive test primer.
// IMPORTANT: the template must be non-repetitive so the primer doesn't
// match many times by accident. We use a unique random-like sequence with
// the primer embedded exactly once.
const SPEC_PRIMER = "CCAGGGTTTTCCCAGTCACG"; // lacZ fwd, 20-mer
const SPEC_RC = "CGTGACTGGGAAAACCCTGG";   // RC of primer

// Unique flanking sequences that do NOT contain the primer or its RC:
const UNIQ_PREFIX = "AAGCTACGGATCTAGCATCGTACGAGATCGTAGCTATCGATAAGCTACG";  // 48bp
const UNIQ_SUFFIX = "TAGCTATCGATCGATCGTAGCTATCGATCGATCGATCGTAGCTATCGATCG"; // 51bp
// Verify they don't contain the primer or rc (visually checked; no CCAGGG or CGTGAC)

// Perfect: primer matches only once in template
const tplSingle = (UNIQ_PREFIX + SPEC_PRIMER + UNIQ_SUFFIX).toUpperCase();
const spec100 = specificityScore(SPEC_PRIMER, tplSingle);
eq(spec100, 100, "Primer matches only once → score 100");

// Off-target with 3'-end mismatch (last 2 bases differ from primer) → NOT dangerous.
// Last 2 bases of SPEC_PRIMER are "CG". Off-target ends in "CT" → mismatch.
const offSafeSeq = SPEC_PRIMER.slice(0, -2) + "CT"; // CCAGGGTTTTCCCAGTCACT
const tplWithSafe = (UNIQ_PREFIX + SPEC_PRIMER + UNIQ_SUFFIX + "GGGGGGGGGG" + offSafeSeq).toUpperCase();
const specSafe = specificityScore(SPEC_PRIMER, tplWithSafe);
eq(specSafe, 100, "Off-target with 3'-end mismatch → score 100 (not dangerous)");

// Off-target with exact 3'-end match → dangerous (penalized)
const tplWithDangerous = (UNIQ_PREFIX + SPEC_PRIMER + UNIQ_SUFFIX + "GGGGGGGGGG" + SPEC_PRIMER).toUpperCase();
const specDangerous = specificityScore(SPEC_PRIMER, tplWithDangerous);
eq(specDangerous, 90, "One dangerous off-target → score 90");

// Multiple dangerous off-targets → heavily penalized
const tplMultiDangerous = (
  UNIQ_PREFIX + SPEC_PRIMER + UNIQ_SUFFIX +
  "GGGGGGGGGG" + SPEC_PRIMER +
  "CCCCCCCCCC" + SPEC_PRIMER
).toUpperCase();
const specMulti = specificityScore(SPEC_PRIMER, tplMultiDangerous);
eq(specMulti, 80, "Two dangerous off-targets → score 80");

// ── designPrimerPairs ────────────────────────────────────────────────────────
console.log("\ndesignPrimerPairs");

// Build a well-designed synthetic template.
// ~50% GC throughout (ATCG repeat), with a clearly defined target.
// Upstream: 64 bp ATCG repeat, Target: 50 bp 50%GC, Downstream: 80 bp ATCG repeat.
const ATCG16 = "ATCGATCGATCGATCG";
const upstream64  = (ATCG16 + ATCG16 + ATCG16 + ATCG16).slice(0, 64);
const target50    = "GCGCAAATTTGCGCAAATTTGCGCAAATTTGCGCAAATTTGCGCAAATTT"; // 51bp 50%GC
const downstream80 = (ATCG16 + ATCG16 + ATCG16 + ATCG16 + ATCG16).slice(0, 80);
const synTemplate = (upstream64 + target50 + downstream80).toUpperCase();
const synStart = 65;  // 1-based start of target
const synEnd   = 115; // 1-based end of target

// Basic test: returns ≥1 pair
const pairs = designPrimerPairs(synTemplate, synStart, synEnd, {
  minProductSize: 60,
  maxProductSize: 300,
  targetTm: 60,
  tmTolerance: 5,
});
ok(pairs.length >= 1, `designPrimerPairs returns ≥1 pair (got ${pairs.length})`);

// Score ordering: first pair has highest score
if (pairs.length >= 2) {
  ok(pairs[0].overallScore >= pairs[1].overallScore, "Pairs sorted by overallScore descending");
}

// All pairs satisfy product-size constraint
const allInProdRange = pairs.every(p => p.productSize >= 60 && p.productSize <= 300);
ok(allInProdRange, "All pairs have product size in [60, 300] bp");

// All pairs satisfy Tm difference constraint
const allTmOk = pairs.every(p => p.tmDifference <= 5);
ok(allTmOk, "All pairs satisfy tmDifference ≤ tolerance (5°C)");

// maxCandidates is respected
const pairs10 = designPrimerPairs(synTemplate, synStart, synEnd, {
  minProductSize: 60,
  maxProductSize: 300,
  targetTm: 60,
  tmTolerance: 5,
  maxCandidates: 3,
});
ok(pairs10.length <= 3, `maxCandidates=3 respected (got ${pairs10.length})`);

// Target near start of template: flanking window gets clamped to beginning
// Target starts at bp 10 (almost no upstream flanking).
const tplNearStart = synTemplate; // reuse same template
const pairsNearStart = designPrimerPairs(tplNearStart, 10, 60, {
  minProductSize: 30,
  maxProductSize: 200,
  targetTm: 60,
  tmTolerance: 10, // relaxed because limited flanking upstream
  flankingWindow: 10,
});
ok(
  pairsNearStart.length >= 0,
  `Target near start: still runs without error (got ${pairsNearStart.length} pairs)`,
);

// Target near end of template
const pairsNearEnd = designPrimerPairs(synTemplate, synTemplate.length - 60, synTemplate.length - 10, {
  minProductSize: 30,
  maxProductSize: 200,
  targetTm: 60,
  tmTolerance: 10,
  flankingWindow: 10,
});
ok(pairsNearEnd.length >= 0, "Target near end: runs without error");

// Tm difference constraint enforced: with very tight tolerance, fewer (or zero) pairs
const pairsStrictTm = designPrimerPairs(synTemplate, synStart, synEnd, {
  minProductSize: 60,
  maxProductSize: 300,
  targetTm: 60,
  tmTolerance: 0.01, // almost impossible to satisfy
});
ok(pairsStrictTm.length <= pairs.length, "Tight tmTolerance gives ≤ normal pairs");

// Product size constraint enforced
const pairsSmall = designPrimerPairs(synTemplate, synStart, synEnd, {
  minProductSize: 5,
  maxProductSize: 50, // so small that primers alone exceed it
  targetTm: 60,
  tmTolerance: 5,
});
ok(
  pairsSmall.every(p => p.productSize <= 50),
  "All pairs respect maxProductSize=50",
);

// Tiny target (5 bp): should still generate pairs (primers may overlap)
const pairsTinyTarget = designPrimerPairs(synTemplate, 65, 69, {
  minProductSize: 30,
  maxProductSize: 200,
  targetTm: 60,
  tmTolerance: 5,
  flankingWindow: 40,
});
ok(pairsTinyTarget.length >= 0, "Tiny target: runs without error");

// ── designPrimersForFeature ────────────────────────────────────────────────
console.log("\ndesignPrimersForFeature");

// Match against direct designPrimerPairs call
const plasmid = {
  name: "synPlasmid",
  length: synTemplate.length,
  topology: "linear",
  features: [
    { name: "myGene", start: synStart, end: synEnd, strand: 1, type: "CDS" },
  ],
  sequence: synTemplate,
};

const featureOpts = {
  minProductSize: 60,
  maxProductSize: 300,
  targetTm: 60,
  tmTolerance: 5,
};

const featurePairs = designPrimersForFeature(plasmid, 0, featureOpts);
const directPairs  = designPrimerPairs(synTemplate, synStart, synEnd, featureOpts);

eq(featurePairs.length, directPairs.length, "designPrimersForFeature length matches designPrimerPairs");
if (featurePairs.length > 0 && directPairs.length > 0) {
  eq(
    featurePairs[0].productSize,
    directPairs[0].productSize,
    "Top pair productSize matches between wrappers",
  );
}

// No sequence → empty
const plasmidNoSeq = { ...plasmid, sequence: undefined };
const noPairs = designPrimersForFeature(plasmidNoSeq, 0);
eq(noPairs.length, 0, "No sequence → empty array");

// Bad feature index → empty
const badIdxPairs = designPrimersForFeature(plasmid, 99);
eq(badIdxPairs.length, 0, "Bad feature index → empty array");

// ── selfDimerDeltaG ────────────────────────────────────────────────────────
console.log("\nselfDimerDeltaG");

// Test 1: poly-A → no complementarity → ΔG ≈ 0
const dimerPolyA = selfDimerDeltaG("AAAAAAAAAAAAAAAAAAAA"); // 20 A's
ok(dimerPolyA >= -1.0, `poly-A self-dimer ΔG ≈ 0 (got ${dimerPolyA.toFixed(2)})`);

// Test 2: palindromic primer → strongly negative ΔG
// ATCGATCGAT is a palindrome (rc = ATCGATCGAT), should have very stable self-complement
const dimerPalin = selfDimerDeltaG("ATCGATCGAT");
ok(dimerPalin < -4, `palindromic ATCGATCGAT self-dimer ΔG < -4 (got ${dimerPalin.toFixed(2)})`);

// Test 3: random 20-mer with no significant self-comp → ΔG > -4
// CCAGGGTTTTCCCAGTCACG (lacZ fwd) is not designed to self-dimer
const dimerRandom = selfDimerDeltaG("CCAGGGTTTTCCCAGTCACG");
ok(dimerRandom > -6.5, `lacZ-fwd self-dimer ΔG > -6.5 (got ${dimerRandom.toFixed(2)})`);

// ── crossDimerDeltaG ───────────────────────────────────────────────────────
console.log("\ncrossDimerDeltaG");

// Test 4: two complementary 20-mers → very negative ΔG
const seq4a = "GCGCAAATTTGCGCAAATTT";
const seq4b = reverseComplement(seq4a); // perfect complement
function reverseComplement(s) {
  const MAP = { A:"T", T:"A", C:"G", G:"C" };
  return s.toUpperCase().split("").reverse().map(c => MAP[c] ?? "N").join("");
}
const crossCompl = crossDimerDeltaG(seq4a, seq4b);
ok(crossCompl < -8, `fully complementary pair cross-dimer ΔG < -8 (got ${crossCompl.toFixed(2)})`);

// Test 5: two unrelated primers → ΔG > -3
// lacZ fwd vs M13 rev — sequences with very different content
const crossUnrelated = crossDimerDeltaG("CCAGGGTTTTCCCAGTCACG", "CAGGAAACAGCTATGACCATG");
ok(crossUnrelated > -6, `unrelated primers cross-dimer ΔG > -6 (got ${crossUnrelated.toFixed(2)})`);

// Test 6: seq1 vs its own reverse complement → maximally negative
const seq6 = "GCGCATGCGCATGCGCATGC"; // GC-rich
const rc6 = reverseComplement(seq6);
const crossSelfRC = crossDimerDeltaG(seq6, rc6);
// The self-dimer of seq6 and cross-dimer of seq6 vs rc6 should be comparable (both very negative)
const selfDimer6 = selfDimerDeltaG(seq6);
ok(
  crossSelfRC <= selfDimer6 + 2,
  `cross(seq, rc(seq)) ΔG (${crossSelfRC.toFixed(2)}) is in range of self-dimer (${selfDimer6.toFixed(2)})`,
);
ok(crossSelfRC < -5, `GC-rich seq vs its RC: cross-dimer ΔG < -5 (got ${crossSelfRC.toFixed(2)})`);

// ── hairpinDeltaG ──────────────────────────────────────────────────────────
console.log("\nhairpinDeltaG");

// Test 7: sequence with embedded palindrome (4bp stem, 4bp loop)
// GCGC----GCGC (stem1=GCGC, loop=AAAA, stem2=GCGC which pairs with GCGC complement=GCGC)
// For a hairpin: stem1 = GCGC, loop = AAAA, stem2 must be rc of stem1 in 3'→5' = GCGC
// Real pET28a-LIC palindromic window (NCBI EF442785.1): four-pair stem, four-base loop.
const hairpinSeq = "TCGAGATCTCGA";
const hp7 = hairpinDeltaG(hairpinSeq);
ok(hp7 < -1 && hp7 >= -2, `real four-pair hairpin is below -1 but above warning threshold (got ${hp7.toFixed(2)})`);

// Test 8: sequence with no palindrome → ΔG ≈ 0 (or very small)
const hp8 = hairpinDeltaG("AAAAAAAAAAAAAAAAAAAA"); // poly-A, no palindrome
ok(hp8 >= -0.5, `poly-A hairpin ΔG ≈ 0 (got ${hp8.toFixed(2)})`);

// Test 9: a three-pair stem is valid (the old four-pair cutoff missed it).
// Real pET28a-LIC window, NCBI EF442785.1; four-base loop.
const seqShortLoop = "GCTCATGAGC";
const hp9 = hairpinDeltaG(seqShortLoop);
ok(hp9 < 0 && hp9 >= -2, `real three-pair hairpin is detected without a warning (got ${hp9.toFixed(2)})`);

// ── scorePrimer integration ────────────────────────────────────────────────
console.log("\nscorePrimer — dimer/hairpin integration");

// Test 10: dimer-prone primer → warnings include "Self-dimer"
// Use a deliberately palindromic 20-mer. ATCGATCGATCGATCGATCG (50% GC, palindrome-like)
// rc of ATCGATCGATCGATCGATCG = CGATCGATCGATCGATCGAT — not identical, but has strong self-comp
// Use GCATCGATCGATCGATCGAC — known to have strong self-complementarity
const dimerPrimerSeq = "GCATGCATGCATGCATGCAT"; // GC-rich palindromic repeats
const dimerScore = scorePrimer(dimerPrimerSeq);
// Check that selfDimerDG is populated
ok(typeof dimerScore.selfDimerDG === "number", "scorePrimer returns selfDimerDG field");
ok(typeof dimerScore.hairpinDG === "number", "scorePrimer returns hairpinDG field");

// Test 11: clean primer → no dimer/hairpin warnings
const cleanSeq = "CCAGGGTTTTCCCAGTCACG"; // lacZ fwd, not a strong self-dimer
const cleanScore = scorePrimer(cleanSeq);
const hasDimerWarn = cleanScore.warnings.some(w => w.includes("self-dimer") || w.includes("Self-dimer"));
const hasHpWarn = cleanScore.warnings.some(w => w.includes("hairpin") || w.includes("Hairpin"));
ok(cleanScore.selfDimerDG > -6, `Clean primer selfDimerDG > -6 (got ${cleanScore.selfDimerDG.toFixed(2)})`);
ok(!hasDimerWarn || cleanScore.selfDimerDG < -6, "Clean primer: self-dimer warning only if ΔG < -6");
ok(!hasHpWarn || cleanScore.hairpinDG < -2, "Clean primer: hairpin warning only if ΔG < -2");

// Test 12: designPrimerPairs → pair carries crossDimerDG field
const pairsForCross = designPrimerPairs(synTemplate, synStart, synEnd, {
  minProductSize: 60,
  maxProductSize: 300,
  targetTm: 60,
  tmTolerance: 5,
});
ok(pairsForCross.length >= 1, "designPrimerPairs returns ≥1 pair for cross-dimer test");
if (pairsForCross.length >= 1) {
  ok(
    typeof pairsForCross[0].crossDimerDG === "number",
    `Top pair has crossDimerDG field (got ${pairsForCross[0].crossDimerDG?.toFixed(2)})`,
  );
}

// ── Threshold boundary tests ───────────────────────────────────────────────
console.log("\nThreshold boundary tests");

// Test 13: ΔG exactly at -6 → no warning (boundary is strict <)
// Build a scorePrimer result with a known dimer ΔG by checking the threshold logic directly.
// We'll use a mock: create a primer where selfDimerDG ≈ -6 (not < -6).
// Since we can't easily control the exact ΔG, test that the warning fires at -6.1 and not at -5.9.
// Verify via the selfDimerDeltaG function + threshold logic.
{
  // poly-CG: CGCGCGCGCGCGCGCGCGCG - very stable
  // We'll check what ΔG we get and confirm threshold behavior via scorePrimer warnings.
  const seqAbove = "CCAGGGTTTTCCCAGTCACG"; // known weak self-dimer (ΔG > -6)
  const qAbove = scorePrimer(seqAbove);
  ok(
    qAbove.selfDimerDG >= -6 ? !qAbove.warnings.some(w => w.includes("self-dimer") || w.includes("Self-dimer")) : true,
    "No self-dimer warning when ΔG ≥ -6",
  );
}

// Test 14: ΔG at -6.1 → warning fires (check via a strongly palindromic primer)
{
  // CGCGATCGCG is a strong palindromic primer; compute its ΔG and see if warning fires when < -6.
  const strongPalinSeq = "ATCGATCGATATCGATCGAT"; // 20-mer with palindromic repeats
  const qStrong = scorePrimer(strongPalinSeq);
  if (qStrong.selfDimerDG < -6) {
    ok(
      qStrong.warnings.some(w => w.includes("self-dimer") || w.includes("Self-dimer")),
      `Self-dimer warning fires when ΔG = ${qStrong.selfDimerDG.toFixed(2)} < -6`,
    );
  } else {
    // ΔG >= -6, so no warning expected — that's correct behavior too
    ok(
      !qStrong.warnings.some(w => w.includes("self-dimer") || w.includes("Self-dimer")),
      `No self-dimer warning when ΔG = ${qStrong.selfDimerDG.toFixed(2)} ≥ -6`,
    );
  }
}

// Test 15: Short primers (< 8 bp) → dimer checks work without crash
{
  const shortSeqDimer = "ATCG"; // 4 bp
  let crashed = false;
  let dgSelf, dgHp;
  try {
    dgSelf = selfDimerDeltaG(shortSeqDimer);
    dgHp = hairpinDeltaG(shortSeqDimer);
  } catch (e) {
    crashed = true;
  }
  ok(!crashed, `4-bp primer: selfDimerDeltaG and hairpinDeltaG do not crash`);
  if (!crashed) {
    ok(typeof dgSelf === "number", `4-bp selfDimerDeltaG returns a number (got ${dgSelf})`);
    ok(typeof dgHp === "number", `4-bp hairpinDeltaG returns a number (got ${dgHp})`);
  }

  // 7-mer
  const sevenMer = "ATCGATC";
  let crashed7 = false;
  try {
    crossDimerDeltaG(sevenMer, sevenMer);
  } catch (e) {
    crashed7 = true;
  }
  ok(!crashed7, "7-bp crossDimerDeltaG does not crash");
}

// ── Additional edge-case tests ────────────────────────────────────────────

console.log("\ntmNearestNeighbor — extreme lengths");
// Minimum viable sequence: 2 bases
{
  let crashed = false;
  try {
    const tm = tmNearestNeighbor("AT"); // 2-mer
    ok(typeof tm === "number" && !isNaN(tm), `2-mer Tm is a finite number (got ${tm.toFixed(1)})`);
  } catch (e) {
    // 2-mer is technically 1 dinucleotide step — may throw or return a value
    crashed = true;
    ok(true, "2-mer: throws is also acceptable (too short)");
  }
}

// Very long primer (40-mer, 50% GC) — should not crash
{
  const longPrimer = "ATCGATCGATCGATCGATCGATCGATCGATCGATCGATCG"; // 40-mer
  let tm40;
  let crashed = false;
  try { tm40 = tmNearestNeighbor(longPrimer); } catch (e) { crashed = true; }
  ok(!crashed, "40-mer tmNearestNeighbor does not crash");
  if (!crashed) ok(tm40 > 40 && tm40 < 100, `40-mer Tm in plausible range (got ${tm40?.toFixed(1)})`);
}

// gcClamp: edge cases
console.log("\ngcClamp — edge cases");
eq(gcClamp(""), 0, "empty string → clamp 0");
eq(gcClamp("G"), 1, "single G → clamp 1");
eq(gcClamp("A"), 0, "single A → clamp 0");
eq(gcClamp("GGGGG"), 5, "5 consecutive G → clamp 5");

// scorePrimer: empty string should not crash
console.log("\nscorePrimer — empty/very short inputs");
{
  let crashed = false;
  try { scorePrimer(""); } catch (e) { crashed = true; }
  ok(!crashed, "scorePrimer('') does not crash");
}

// designPrimerPairs — target larger than template
console.log("\ndesignPrimerPairs — target larger than available template");
{
  const shortTpl = "ATCGATCGATCG"; // 12 bp
  const pairs = designPrimerPairs(shortTpl, 1, 12, {
    minProductSize: 10,
    maxProductSize: 200,
    targetTm: 55,
    tmTolerance: 15,
  });
  ok(pairs.length >= 0, "very short template: runs without crash");
}

// designPrimersForFeature — reverse-strand feature
console.log("\ndesignPrimersForFeature — reverse-strand feature");
{
  const revPlasmid = {
    name: "revTest",
    length: synTemplate.length,
    topology: "linear",
    features: [
      { name: "revGene", start: synStart, end: synEnd, strand: -1, type: "CDS" },
    ],
    sequence: synTemplate,
  };
  const revPairs = designPrimersForFeature(revPlasmid, 0, {
    minProductSize: 60,
    maxProductSize: 300,
    targetTm: 60,
    tmTolerance: 5,
  });
  ok(revPairs.length >= 0, "reverse-strand feature: runs without crash");
}

// All-GC template — tmNearestNeighbor works, scorePrimer returns high-GC warning
console.log("\nAll-GC 20-mer — Tm very high, GC content warning");
{
  const allGC = "GCGCGCGCGCGCGCGCGCGC"; // 20-mer 100% GC
  approx(tmNearestNeighbor(allGC), 85.7167, 0.1, "100%-GC 20-mer Tm ≈ 85.72°C at default mixed salts");
  const s = scorePrimer(allGC);
  ok(s.gc >= 0.99, `100%-GC primer gc = ${s.gc.toFixed(2)}`);
  ok(s.warnings.some(w => w.includes("GC content")), "100%-GC primer warns about GC content");
}

// All-AT template — Tm very low
console.log("\nAll-AT 20-mer — Tm very low");
{
  const allAT = "ATATATATATATATATATATAT".slice(0, 20); // 20-mer 0% GC
  approx(tmNearestNeighbor(allAT), 25, 10, "0%-GC 20-mer Tm near 25°C");
  const s = scorePrimer(allAT);
  ok(s.gc <= 0.01, `0%-GC primer gc = ${s.gc.toFixed(2)}`);
  ok(s.warnings.some(w => w.includes("GC content") || w.includes("Tm")), "0%-GC primer warns about GC or Tm");
}

// ── Report ────────────────────────────────────────────────────────────────
rmSync(tmpOut, { recursive: true, force: true });
console.log(`\n${total} tests, ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
