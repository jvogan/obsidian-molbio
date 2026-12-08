#!/usr/bin/env node
/**
 * Unit tests for the force-directed label solver
 * and the surrounding cascade label-placement pipeline.
 *
 * Tests cover:
 *   - Non-dense cases (solver does NOT fire)
 *   - Dense cases (solver fires and produces valid output)
 *   - Solver option overrides
 *   - Safety properties (no NaN/Infinity, minRadius enforcement, etc.)
 *   - Leader-line reconstruction
 *   - Home-position preservation
 *   - Snapshot regression for pET28a-like dense fixture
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

// ── Bundle the modules we need ────────────────────────────────────────────────

const tmpOut = mkdtempSync(join(tmpdir(), "label-test-"));
const bundleLayout = join(tmpOut, "layout.mjs");

await build({
  entryPoints: [resolve(repoRoot, "src/plasmid/layout.ts")],
  outfile: bundleLayout,
  format: "esm",
  platform: "node",
  bundle: true,
  logLevel: "silent",
});

const layoutMod = await import(pathToFileURL(bundleLayout).href);
const { computeLayout } = layoutMod;

// ── Test harness ──────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;

function ok(v, label) {
  if (v) {
    passed++;
    console.log(`  ok  ${label}`);
  } else {
    failed++;
    console.log(`  FAIL ${label}  (falsy: ${JSON.stringify(v)})`);
  }
}

function eq(a, b, label) {
  const sa = JSON.stringify(a), sb = JSON.stringify(b);
  if (sa === sb) {
    passed++;
    console.log(`  ok  ${label}`);
  } else {
    failed++;
    console.log(`  FAIL ${label}`);
    console.log(`    expected: ${sb}`);
    console.log(`    got:      ${sa}`);
  }
}

function near(a, b, eps, label) {
  if (Math.abs(a - b) <= eps) {
    passed++;
    console.log(`  ok  ${label}  (${a.toFixed(4)} ≈ ${b.toFixed(4)})`);
  } else {
    failed++;
    console.log(`  FAIL ${label}`);
    console.log(`    expected: ~${b}  got: ${a}  (diff ${Math.abs(a - b)} > ${eps})`);
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Estimate a label's bounding box using the same formula as layout.ts.
 * Default height MUST match DEFAULTS.labelHeight in src/plasmid/layout.ts —
 * if the layout default changes, this constant must change too or the
 * overlap-detection tests will silently use stale geometry. */
function estimateLabelBox(label, charWidth = 6.0, height = 14) {
  if (label.bounds) return label.bounds;
  const w = label.text.length * charWidth + 4;
  const h = height;
  let bx = label.x;
  let by = label.y;
  if (label.anchor === "middle") bx = label.x - w / 2;
  else if (label.anchor === "end") bx = label.x - w;
  if (label.baseline === "middle") by = label.y - h / 2;
  else if (label.baseline === "auto") by = label.y - h;
  return { x: bx, y: by, w, h };
}

/** Check if two bounding boxes overlap. */
function boxesOverlap(a, b) {
  return !(
    a.x + a.w <= b.x ||
    b.x + b.w <= a.x ||
    a.y + a.h <= b.y ||
    b.y + b.h <= a.y
  );
}

/** Count overlapping label pairs in a layout result. */
function countOverlapPairs(labels) {
  const boxes = labels.map((l) => estimateLabelBox(l));
  let count = 0;
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      if (boxesOverlap(boxes[i], boxes[j])) count++;
    }
  }
  return count;
}

/** True if all label positions are finite (no NaN/Infinity). */
function allFinite(labels) {
  return labels.every(
    (l) => Number.isFinite(l.x) && Number.isFinite(l.y),
  );
}

// ── Fixtures ──────────────────────────────────────────────────────────────────

const sparseThree = {
  name: "sparse-3",
  length: 5000,
  topology: "circular",
  features: [
    { name: "CDS1",  start: 100,  end: 700,  strand: 1,  type: "CDS" },
    { name: "prom1", start: 1600, end: 1700, strand: -1, type: "promoter" },
    { name: "term1", start: 3200, end: 3400, strand: 1,  type: "terminator" },
  ],
};

const sparseFive = {
  name: "sparse-5",
  length: 6000,
  topology: "circular",
  features: [
    { name: "FeatureA", start: 100,  end: 500,  strand: 1,  type: "CDS" },
    { name: "FeatureB", start: 1300, end: 1600, strand: -1, type: "promoter" },
    { name: "FeatureC", start: 2500, end: 2900, strand: 0,  type: "misc_feature" },
    { name: "FeatureD", start: 3800, end: 4200, strand: 1,  type: "CDS" },
    { name: "FeatureE", start: 5200, end: 5700, strand: -1, type: "terminator" },
  ],
};

const singleFeature = {
  name: "single",
  length: 3000,
  topology: "circular",
  features: [
    { name: "OnlyFeature", start: 1000, end: 1500, strand: 1, type: "CDS" },
  ],
};

const zeroFeatures = {
  name: "empty",
  length: 2000,
  topology: "circular",
  features: [],
};

// pET28a-like: 7 features clustered in a ~400 bp region + 4 spread around the rest.
// Features are sized to be ≥ 2° (≥ ~30 bp on a 5369 bp plasmid) to pass angular cull.
const pET28aLike = {
  name: "pET28a-test",
  length: 5369,
  topology: "circular",
  features: [
    { name: "T7 promoter",  start: 370, end: 420, strand: -1, type: "promoter" },     // 51 bp, 3.4°
    { name: "lac operator", start: 300, end: 355, strand: -1, type: "protein_bind" }, // 56 bp, 3.8°
    { name: "RBS",          start: 250, end: 295, strand: -1, type: "RBS" },          // 46 bp, 3.1°
    { name: "6xHis tag",    start: 230, end: 278, strand: -1, type: "CDS" },          // 49 bp, 3.3°
    { name: "thrombin site",start: 200, end: 240, strand: -1, type: "misc_feature" }, // 41 bp, 2.8°
    { name: "T7 terminator",start: 160, end: 210, strand: -1, type: "terminator" },   // 51 bp, 3.4°
    { name: "MCS",          start: 110, end: 170, strand: 0,  type: "misc_feature" }, // 61 bp, 4.1°
    { name: "f1 origin",    start: 4506, end: 4961, strand: 0,  type: "rep_origin" }, // 456 bp
    { name: "KanR",         start: 4039, end: 4854, strand: -1, type: "CDS" },        // 816 bp
    { name: "pBR322 origin",start: 3171, end: 3759, strand: -1, type: "rep_origin" }, // 589 bp
    { name: "lacI CDS",     start: 700,  end: 1782, strand: -1, type: "CDS" },        // 1083 bp
  ],
};

// 11 features all clustered tightly in one 60° arc.
// Each feature is ~90 bp on a 5000 bp plasmid → ~6.5° → above the 2° threshold.
const ultraDense11 = {
  name: "ultra-dense-11",
  length: 5000,
  topology: "circular",
  features: Array.from({ length: 11 }, (_, i) => ({
    name: `Feature${i + 1}`,
    start: 100 + i * 90,
    end: 100 + i * 90 + 85,
    strand: i % 2 === 0 ? 1 : -1,
    type: "CDS",
  })),
};

// 20 features in a 90° cluster on a 5000 bp plasmid.
// Each feature ~60 bp → ~4.3° → above the 2° threshold.
const dense20 = {
  name: "dense-20",
  length: 5000,
  topology: "circular",
  features: Array.from({ length: 20 }, (_, i) => ({
    name: `Gene${i + 1}`,
    start: 50 + i * 60,
    end: 50 + i * 60 + 55,
    strand: i % 2 === 0 ? 1 : -1,
    type: "CDS",
  })),
};

// 30 features evenly spaced around the whole circle.
// Each feature is ~250 bp on a 9000 bp plasmid → ~10° → comfortably above threshold.
const even30 = {
  name: "even-30",
  length: 9000,
  topology: "circular",
  features: Array.from({ length: 30 }, (_, i) => ({
    name: `E${i + 1}`,
    start: 1 + i * 300,
    end: 1 + i * 300 + 250,
    strand: i % 2 === 0 ? 1 : -1,
    type: "CDS",
  })),
};

// Features with very long names — each ≥ 30 bp (2°) on 5000 bp plasmid.
const longNames = {
  name: "long-names",
  length: 5000,
  topology: "circular",
  features: [
    { name: "VeryLongFeatureNameThatExceedsTwentyChars", start: 100, end: 160, strand: 1,  type: "CDS" },          // 61 bp
    { name: "AnotherExtremelyLongFeatureName",           start: 140, end: 200, strand: -1, type: "promoter" },    // 61 bp
    { name: "ThirdLongNameFeatureHere",                  start: 180, end: 250, strand: 0,  type: "misc_feature" }, // 71 bp
  ],
};

const denseLong48 = {
  name: "dense-long-48",
  length: 100000,
  topology: "circular",
  features: Array.from({ length: 48 }, (_, i) => {
    const spacing = Math.floor(100000 / 48);
    const start = 1 + i * spacing;
    return {
      name: `Long benchmark feature ${String(i + 1).padStart(2, "0")} with descriptive research annotation and construct provenance`,
      start,
      end: Math.min(100000, start + 1100),
      strand: i % 2 === 0 ? 1 : -1,
      type: i % 4 === 0 ? "CDS" : i % 4 === 1 ? "promoter" : i % 4 === 2 ? "rep_origin" : "misc_feature",
    };
  }),
};

// Features with very short names — each ≥ 30 bp on 5000 bp plasmid.
const shortNames = {
  name: "short-names",
  length: 5000,
  topology: "circular",
  features: Array.from({ length: 8 }, (_, i) => ({
    name: String.fromCharCode(65 + i), // A, B, C, ...
    start: 100 + i * 100,
    end: 100 + i * 100 + 90,
    strand: 1,
    type: "CDS",
  })),
};

// Two features with identical start/end but different names.
// On a 4000 bp plasmid, 201 bp = ~18° → well above threshold.
const identicalPositions = {
  name: "identical-pos",
  length: 4000,
  topology: "circular",
  features: [
    { name: "FeatureX", start: 1000, end: 1200, strand: 1, type: "CDS" },
    { name: "FeatureY", start: 1000, end: 1200, strand: -1, type: "promoter" },
  ],
};

// Features just barely below the angular cull threshold at scale=1 (< 2°).
// 2° of a 5000 bp plasmid = 5000 * 2/360 ≈ 27.8 bp. Make a 10 bp feature.
const belowCullThreshold = {
  name: "cull",
  length: 5000,
  topology: "circular",
  features: [
    { name: "Tiny", start: 1000, end: 1009, strand: 1, type: "CDS" },
    { name: "BigFeature", start: 2000, end: 3000, strand: 1, type: "CDS" },
  ],
};

// ── Tests ─────────────────────────────────────────────────────────────────────

// ── Test 1: 3-feature plasmid — solver does not fire ─────────────────────────
console.log("\n1. 3-feature sparse plasmid — solver should not fire (auto)");
{
  const result = computeLayout(sparseThree, { useForceDirectedLabels: "auto" });
  ok(result.labelSolverMeta === undefined, "solver did not run (meta is undefined)");
  ok(result.labels.length === 3, `all 3 labels placed (got ${result.labels.length})`);
  ok(allFinite(result.labels), "all label positions are finite");
}

// ── Test 2: 5 features evenly spaced — solver does not fire ──────────────────
console.log("\n2. 5 evenly-spaced features — solver should not fire");
{
  const result = computeLayout(sparseFive, { useForceDirectedLabels: "auto" });
  ok(result.labelSolverMeta === undefined, "solver did not run");
  ok(result.labels.length === 5, "all 5 labels present");
  ok(allFinite(result.labels), "all positions finite");
}

// ── Test 3: Single feature — one label, no overlaps ──────────────────────────
console.log("\n3. Single feature — no overlaps, solver should not fire");
{
  const result = computeLayout(singleFeature, { useForceDirectedLabels: "auto" });
  ok(result.labels.length === 1, "exactly 1 label");
  ok(result.labelSolverMeta === undefined, "solver did not run");
  ok(allFinite(result.labels), "label position finite");
}

// ── Test 4: Zero features — empty label list ──────────────────────────────────
console.log("\n4. Zero features — empty label list");
{
  const result = computeLayout(zeroFeatures, { useForceDirectedLabels: "auto" });
  eq(result.labels.length, 0, "no labels");
  ok(result.labelSolverMeta === undefined, "no solver meta");
}

// ── Test 5: Fit recovers tiny feature names in the outer margin ──────────────
console.log("\n5. Tiny feature below angular cull threshold at scale=1 — named in margin");
{
  const result = computeLayout(belowCullThreshold, {
    useForceDirectedLabels: "auto",
    viewport: { scale: 1, panX: 0, panY: 0 },
  });
  const texts = result.labels.map((l) => l.text);
  ok(texts.includes("Tiny"), "tiny feature name recovered in the outer margin");
  ok(texts.includes("BigFeature"), "large feature label present");
}

// ── Test 6: pET28a-like dense cluster — solver fires, zero residual overlaps ──
console.log("\n6. pET28a-like dense cluster — solver fires, no residual overlaps");
{
  const result = computeLayout(pET28aLike, {
    useForceDirectedLabels: "auto",
    width: 640,
    height: 640,
  });
  ok(result.labelSolverMeta !== undefined, "solver ran (meta present)");
  if (result.labelSolverMeta) {
    ok(result.labelSolverMeta.ran === true, "meta.ran is true");
    ok(result.labelSolverMeta.initialOverlapPairs > 0, "cascade had overlaps before solver");
    ok(result.labelSolverMeta.iterations > 0, "solver ran at least 1 iteration");
  }
  ok(allFinite(result.labels), "all label positions finite after solver");
  const overlaps = countOverlapPairs(result.labels);
  ok(overlaps === 0, `no residual overlaps after solver (found ${overlaps})`);
}

// ── Test 7: 20 features in 90° cluster — solver converges, all labels placed ─
console.log("\n7. 20 features in 90° cluster — solver fires, all labels placed");
{
  const result = computeLayout(dense20, {
    useForceDirectedLabels: "auto",
    width: 640,
    height: 640,
  });
  ok(result.labels.length > 0, "some labels placed");
  ok(allFinite(result.labels), "all positions finite");
  if (result.labelSolverMeta) {
    ok(result.labelSolverMeta.ran === true, "solver ran for dense-20");
    ok(result.labelSolverMeta.finalOverlapPairs === 0,
      `zero overlaps after solver (got ${result.labelSolverMeta.finalOverlapPairs})`);
  } else {
    // Cascade may have handled it — that's fine too.
    const overlaps = countOverlapPairs(result.labels);
    ok(overlaps === 0, `cascade handled it: zero overlaps (got ${overlaps})`);
  }
}

// ── Test 8: 30 evenly-spaced features — if solver fires, zero overlaps ────────
console.log("\n8. 30 evenly-spaced features — if solver fires, zero overlaps");
{
  const result = computeLayout(even30, {
    useForceDirectedLabels: "auto",
    width: 640,
    height: 640,
  });
  ok(allFinite(result.labels), "all positions finite");
  const overlaps = countOverlapPairs(result.labels);
  ok(overlaps === 0, `zero overlaps (got ${overlaps})`);
}

// ── Test 9: Very long names — solver handles large bounding boxes ─────────────
console.log("\n9. Features with very long names — solver handles large bounding boxes");
{
  const result = computeLayout(longNames, {
    useForceDirectedLabels: "auto",
    width: 640,
    height: 640,
  });
  ok(allFinite(result.labels), "all label positions finite");
  ok(result.labels.length > 0, "labels present");
  const overlaps = countOverlapPairs(result.labels);
  ok(overlaps === 0, `zero residual overlaps after solver (got ${overlaps})`);
}

// ── Test 9b: 48 dense long-name features — cull + abbreviate at 1× ───────────
console.log("\n9b. Dense long-name 100 kb plasmid — culls and abbreviates labels at 1x");
{
  const result = computeLayout(denseLong48, {
    useForceDirectedLabels: "auto",
    width: 640,
    height: 640,
    viewport: { scale: 1, panX: 0, panY: 0 },
  });
  ok(result.labels.length > 10, `keeps enough priority labels (got ${result.labels.length})`);
  ok(result.labels.length <= 18, `caps dense long labels at 1x (got ${result.labels.length})`);
  ok(result.labels.some((l) => l.text.endsWith("…")), "long labels use a single ellipsis glyph");
  ok(!result.labels.some((l) => l.text.includes("...")), "long labels do not use straight ellipsis");
  ok(result.labels.filter((l) => l.text.endsWith("…")).every((l) => l.text.length <= 30), "fallback abbreviations stay within 30 characters; full names use free margin");
  const overlaps = countOverlapPairs(result.labels);
  ok(overlaps === 0, `zero residual overlaps for dense long labels (got ${overlaps})`);

  const zoomed = computeLayout(denseLong48, {
    useForceDirectedLabels: "auto",
    width: 640,
    height: 640,
    viewport: { scale: 4, panX: 0, panY: 0 },
  });
  ok(zoomed.labels.length > result.labels.length, `zoom reveals more labels (${zoomed.labels.length} > ${result.labels.length})`);
  ok(zoomed.labels.length <= 42, `zoomed dense labels still capped (got ${zoomed.labels.length})`);
}

// ── Test 10: Very short names — tight packing still works ────────────────────
console.log("\n10. Features with single-char names — tight packing works");
{
  const result = computeLayout(shortNames, {
    useForceDirectedLabels: "auto",
    width: 640,
    height: 640,
  });
  ok(allFinite(result.labels), "all positions finite");
  const overlaps = countOverlapPairs(result.labels);
  ok(overlaps === 0, `zero overlaps for short-name dense cluster (got ${overlaps})`);
}

// ── Test 11: Two features with identical start/end — different home positions ─
console.log("\n11. Two features with identical start/end — labels placed separately");
{
  const result = computeLayout(identicalPositions, {
    useForceDirectedLabels: "auto",
    width: 640,
    height: 640,
  });
  ok(result.labels.length === 2, "both labels present");
  ok(allFinite(result.labels), "both positions finite");
  const [l1, l2] = result.labels;
  // They should not be in exactly the same spot.
  const dist = Math.sqrt((l1.x - l2.x) ** 2 + (l1.y - l2.y) ** 2);
  ok(dist > 1, `labels are separated (dist=${dist.toFixed(2)} px)`);
}

// ── Test 12: useForceDirectedLabels: false — solver never runs ───────────────
console.log("\n12. useForceDirectedLabels: false — solver never runs even with overlaps");
{
  // Use pET28a (dense) but explicitly disable the solver.
  const result = computeLayout(pET28aLike, {
    useForceDirectedLabels: false,
    width: 640,
    height: 640,
  });
  ok(result.labelSolverMeta === undefined, "meta is undefined (solver disabled)");
  // Labels are still placed (by cascade), just potentially overlapping.
  ok(result.labels.length > 0, "labels present from cascade");
  ok(allFinite(result.labels), "cascade labels are finite");
}

// ── Test 13: Solver with iterations: 10 — may not fully converge ─────────────
console.log("\n13. iterations: 10 — solver terminates after 10 iters max");
{
  const result = computeLayout(pET28aLike, {
    useForceDirectedLabels: true,
    labelSolver: { iterations: 10 },
    width: 640,
    height: 640,
  });
  ok(result.labelSolverMeta !== undefined, "solver ran");
  if (result.labelSolverMeta) {
    ok(result.labelSolverMeta.iterations <= 10, `ran at most 10 iters (got ${result.labelSolverMeta.iterations})`);
  }
  ok(allFinite(result.labels), "no NaN/Infinity even with only 10 iterations");
}

// ── Test 14: Solver converges early — terminates before max iterations ────────
console.log("\n14. Sparse plasmid with useForceDirectedLabels: true — converges early");
{
  const result = computeLayout(sparseThree, {
    useForceDirectedLabels: true,
    labelSolver: { iterations: 120, convergenceThreshold: 0.5 },
    width: 640,
    height: 640,
  });
  ok(result.labelSolverMeta !== undefined, "solver ran (forced)");
  if (result.labelSolverMeta) {
    ok(result.labelSolverMeta.iterations < 120,
      `converged early (iters=${result.labelSolverMeta.iterations} < 120)`);
    near(result.labelSolverMeta.finalMovement, 0, 1.0, "final movement is near zero");
  }
}

// ── Test 15: MinRadius wall — labels pushed inside are bounced back ───────────
console.log("\n15. MinRadius constraint — no label closer to center than minRadius");
{
  const result = computeLayout(pET28aLike, {
    useForceDirectedLabels: true,
    width: 640,
    height: 640,
  });

  ok(allFinite(result.labels), "all positions finite");

  // geometry: ringOuter = min(640,640)*0.35 = 224, labelGap=22, minRadius = 224 + 22*0.6 ≈ 237.2
  const ringOuter = Math.min(640, 640) * 0.35;
  const labelGap = 22;
  const minRadius = ringOuter + labelGap * 0.6;
  const cx = 320;
  const cy = 320;

  let allOutside = true;
  let externalCount = 0;
  let inBandCount = 0;
  for (const l of result.labels) {
    // Broad feature names are intentionally moved onto the feature band after
    // the force solver runs. The minimum-radius wall applies only to labels
    // that remain in the external leader-label system.
    if (l.placement === "in-band") {
      inBandCount++;
      continue;
    }
    externalCount++;
    const r = Math.sqrt((l.x - cx) ** 2 + (l.y - cy) ** 2);
    if (r < minRadius - 1) { // 1px tolerance
      allOutside = false;
      console.log(`    label "${l.text}" at r=${r.toFixed(2)} < minRadius=${minRadius.toFixed(2)}`);
    }
  }
  ok(inBandCount > 0, "fixture exercises intentional in-band label placement");
  ok(externalCount > 0, "fixture retains external labels for the minRadius check");
  ok(allOutside, "all external labels respect minRadius constraint");
}

// ── Test 16: No NaN or Infinity in any label field ───────────────────────────
console.log("\n16. No NaN/Infinity in any label output (ultra-dense-11)");
{
  const result = computeLayout(ultraDense11, {
    useForceDirectedLabels: true,
    width: 640,
    height: 640,
  });
  ok(allFinite(result.labels), "all x/y values finite");
  // Also check leader paths don't contain NaN.
  let leaderOk = true;
  for (const l of result.labels) {
    if (l.leaderPathD && l.leaderPathD.includes("NaN")) {
      leaderOk = false;
      console.log(`    label "${l.text}" leader contains NaN: ${l.leaderPathD}`);
    }
    if (l.leaderPathD && l.leaderPathD.includes("Infinity")) {
      leaderOk = false;
      console.log(`    label "${l.text}" leader contains Infinity: ${l.leaderPathD}`);
    }
  }
  ok(leaderOk, "no NaN/Infinity in leader-line paths");
}

// ── Test 17: Leader lines update to match new positions ──────────────────────
console.log("\n17. Leader lines reflect new label positions after solver");
{
  const result = computeLayout(pET28aLike, {
    useForceDirectedLabels: true,
    width: 640,
    height: 640,
  });

  // Leaders end at the nearest label-box edge, which need not be the text
  // anchor when a long margin label sits above or below its feature.
  // The leader ends with "L <endX> <endY>" (straight) or "C ... <endX> <endY>" (cubic).
  // We parse the last pair of numbers from each leaderPathD.
  let allLeadersMatch = true;
  for (const l of result.labels) {
    if (!l.leaderPathD) continue;
    const nums = l.leaderPathD.match(/[-\d.]+/g).map(Number);
    if (nums.length < 2) continue;
    // Last two numbers are the end x, y of the path.
    const endX = nums[nums.length - 2];
    const endY = nums[nums.length - 1];
    const box = estimateLabelBox(l);
    const nearX = Math.max(box.x, Math.min(box.x + box.w, endX));
    const nearY = Math.max(box.y, Math.min(box.y + box.h, endY));
    const dist = Math.hypot(endX - nearX, endY - nearY);
    if (dist > 15) {
      allLeadersMatch = false;
      console.log(`    label "${l.text}" leader end (${endX.toFixed(1)},${endY.toFixed(1)}) vs label (${l.x.toFixed(1)},${l.y.toFixed(1)}) dist=${dist.toFixed(1)}`);
    }
  }
  ok(allLeadersMatch, "all leader lines end near their label box");
}

// ── Test 18: Home positions preserved — featureId matches ────────────────────
console.log("\n18. featureId values match between features and labels");
{
  const result = computeLayout(pET28aLike, {
    useForceDirectedLabels: true,
    width: 640,
    height: 640,
  });

  const featureIds = new Set(result.features.map((f) => f.id));
  let allMatch = true;
  for (const l of result.labels) {
    if (!featureIds.has(l.featureId)) {
      allMatch = false;
      console.log(`    label "${l.text}" featureId "${l.featureId}" not in features`);
    }
  }
  ok(allMatch, "all label featureIds match a rendered feature");
}

// ── Test 19: Multiple rings + force pass — all labels have valid positions ────
console.log("\n19. Large labelMaxRings + force pass — all output labels are valid");
{
  const result = computeLayout(pET28aLike, {
    useForceDirectedLabels: true,
    labelMaxRings: 8,
    labelPushStep: 18,
    width: 640,
    height: 640,
  });
  ok(allFinite(result.labels), "all labels have finite positions");
  ok(result.labels.length > 0, "at least one label");
  if (result.labelSolverMeta) {
    const emittedOverlaps = countOverlapPairs(result.labels);
    ok(result.labelSolverMeta.ran, "solver ran");
    ok(result.labelSolverMeta.finalOverlapPairs === emittedOverlaps,
      `solver meta matches emitted label overlaps (meta=${result.labelSolverMeta.finalOverlapPairs}, emitted=${emittedOverlaps})`);
    ok(result.labelSolverMeta.finalOverlapPairs === 0,
      `no overlaps after solver (got ${result.labelSolverMeta.finalOverlapPairs})`);
  }
}

// ── Test 20: Snapshot regression — pET28a-like dense fixture ─────────────────
console.log("\n20. pET28a-like snapshot regression — known-good label count + properties");
{
  const result = computeLayout(pET28aLike, {
    useForceDirectedLabels: "auto",
    width: 640,
    height: 640,
  });

  // At scale=1, the 7 features in the tight cluster (158–386 bp range on a 5369 bp plasmid)
  // span ~4°–5° each; all are above the 2° cull threshold.
  // The 4 remaining features are large and definitely labeled.
  // So we expect all 11 features to have labels.
  eq(result.labels.length, 10, "ten pET28a-like names retain separated leaders");
  eq(result.labels.length + result.hiddenLabelCount, 11, "the unplaceable name remains in the hidden count");

  ok(allFinite(result.labels), "all label positions are finite");

  // The solver should have run (cascade has overlaps for the tight cluster).
  ok(result.labelSolverMeta !== undefined, "force solver ran for pET28a-like");

  // After the solver, zero overlapping pairs.
  const overlaps = countOverlapPairs(result.labels);
  ok(overlaps === 0, `zero residual overlaps (got ${overlaps})`);

  // All labels should be outside the ring.
  // ringOuter = 0.35 * 640 = 224, labelBaseRadius = 224 + 22 = 246.
  const cx = 320;
  const cy = 320;
  const ringOuter = 224;
  let allOutsideRing = true;
  for (const l of result.labels) {
    const r = Math.sqrt((l.x - cx) ** 2 + (l.y - cy) ** 2);
    if (r < ringOuter - 5) { // 5px tolerance
      allOutsideRing = false;
      console.log(`    label "${l.text}" r=${r.toFixed(1)} < ringOuter=${ringOuter}`);
    }
  }
  ok(allOutsideRing, "all labels placed outside the feature ring");

  // Meta: solver should have seen initial overlaps.
  if (result.labelSolverMeta) {
    ok(result.labelSolverMeta.initialOverlapPairs > 0,
      `cascade had ${result.labelSolverMeta.initialOverlapPairs} initial overlap pairs`);
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Enzyme label tests
// ────────────────────────────────────────────────────────────────────────────

/**
 * Helpers to build minimal sequences containing specific restriction sites.
 * Each recognition sequence is embedded in a 300 bp A-padding background so
 * we get a short circular plasmid that is easy to reason about.
 *
 * EcoRI: GAATTC  (1 site → unique)
 * BamHI: GGATCC  (1 site → unique)
 * HindIII: AAGCTT  (can be inserted twice for non-unique)
 */
function buildSeq(length, insertions) {
  // Start with all-A sequence.
  const arr = Array(length).fill("A");
  for (const { pos, seq } of insertions) {
    for (let i = 0; i < seq.length; i++) {
      arr[(pos + i) % length] = seq[i];
    }
  }
  return arr.join("");
}

// 3 unique cutters: EcoRI@20, BamHI@80, HindIII@160 in a 300 bp plasmid.
const seqThreeUnique = buildSeq(300, [
  { pos: 20,  seq: "GAATTC" }, // EcoRI
  { pos: 80,  seq: "GGATCC" }, // BamHI
  { pos: 160, seq: "AAGCTT" }, // HindIII
]);

// 0 unique cutters: no restriction sites at all.
const seqNoSites = "A".repeat(300);

// Non-unique: HindIII appears twice (@20 and @80). No unique cutters.
const seqNonUnique = buildSeq(300, [
  { pos: 20, seq: "AAGCTT" }, // HindIII site 1
  { pos: 80, seq: "AAGCTT" }, // HindIII site 2
]);

// One unique cutter plus many non-unique.
const seqMixedCutters = buildSeq(300, [
  { pos: 20,  seq: "GAATTC" }, // EcoRI (unique)
  { pos: 80,  seq: "AAGCTT" }, // HindIII site 1 (non-unique)
  { pos: 140, seq: "AAGCTT" }, // HindIII site 2 (non-unique)
]);

// Plasmid fixtures for enzyme label tests.
const plasmidThreeUnique = {
  name: "three-unique",
  length: 300,
  topology: "circular",
  features: [],
  sequence: seqThreeUnique,
};

const plasmidNoSites = {
  name: "no-sites",
  length: 300,
  topology: "circular",
  features: [],
  sequence: seqNoSites,
};

const plasmidNonUnique = {
  name: "non-unique",
  length: 300,
  topology: "circular",
  features: [],
  sequence: seqNonUnique,
};

const plasmidMixedCutters = {
  name: "mixed-cutters",
  length: 300,
  topology: "circular",
  features: [],
  sequence: seqMixedCutters,
};

// Plasmid with restriction site near a feature label to test push-out.
const plasmidOverlapTest = {
  name: "overlap-test",
  length: 5000,
  topology: "circular",
  // Place a large CDS near the 12 o'clock position so its label occupies the
  // enzyme label base radius around the 12 o'clock zone (EcoRI also at 12).
  features: [
    { name: "LargeCDS",  start: 100, end: 1200, strand: 1, type: "CDS" },
  ],
  // EcoRI at position ~25 which maps to close to the 12 o'clock area on 5000 bp.
  sequence: buildSeq(5000, [
    { pos: 25, seq: "GAATTC" },  // EcoRI unique
  ]),
};

// ── Test 21: 3 unique cutters → 3 enzyme labels ───────────────────────────
console.log("\n21. Enzyme labels — 3 unique cutters → 3 enzyme labels");
{
  const result = computeLayout(plasmidThreeUnique, { restrictionMode: "unique" });
  eq(result.enzymeLabels.length, 3, "3 enzyme labels for 3 unique cutters");
  ok(result.enzymeLabels.every((l) => Number.isFinite(l.x) && Number.isFinite(l.y)),
    "all enzyme label positions are finite");
  ok(result.enzymeLabels.every((l) => l.unique === true),
    "all enzyme labels have unique=true");
  const enzymes = result.enzymeLabels.map((l) => l.enzyme).sort();
  ok(enzymes.includes("EcoRI") && enzymes.includes("BamHI") && enzymes.includes("HindIII"),
    "enzyme names EcoRI, BamHI, HindIII present");
}

// ── Test 22: 0 unique cutters → 0 enzyme labels (default mode) ────────────
console.log("\n22. Enzyme labels — 0 unique cutters → 0 enzyme labels (default)");
{
  const result = computeLayout(plasmidNoSites, { restrictionMode: "unique" });
  eq(result.enzymeLabels.length, 0, "0 enzyme labels when no restriction sites");
  const result2 = computeLayout(plasmidNonUnique, { restrictionMode: "unique" });
  eq(result2.enzymeLabels.length, 0, "0 enzyme labels when no unique cutters");
}

// ── Test 23: showAllEnzymeLabels: true → labels for all enzymes ───────────
console.log("\n23. Enzyme labels — showAllEnzymeLabels: true → all enzymes labeled");
{
  // restrictionMode: "all" to include both EcoRI (unique) and HindIII (×2).
  const result = computeLayout(plasmidMixedCutters, {
    restrictionMode: "all",
    showAllEnzymeLabels: true,
  });
  // Should have labels for EcoRI + 2×HindIII = 3 labels (subject to de-crowding).
  ok(result.enzymeLabels.length >= 1, `at least 1 enzyme label when showAllEnzymeLabels (got ${result.enzymeLabels.length})`);
  // EcoRI should definitely be present (unique cutter).
  ok(result.enzymeLabels.some((l) => l.enzyme === "EcoRI"),
    "EcoRI enzyme label present");
}

// ── Test 24: Enzyme labels have valid anchor/baseline ─────────────────────
console.log("\n24. Enzyme labels — anchor and baseline are valid SVG values");
{
  const result = computeLayout(plasmidThreeUnique, { restrictionMode: "unique" });
  const validAnchors = new Set(["start", "middle", "end"]);
  const validBaselines = new Set(["auto", "middle", "hanging"]);
  ok(result.enzymeLabels.every((l) => validAnchors.has(l.anchor)),
    "all anchors are valid SVG text-anchor values");
  ok(result.enzymeLabels.every((l) => validBaselines.has(l.baseline)),
    "all baselines are valid SVG dominant-baseline values");
}

// ── Test 25: Enzyme labels pushed outward when overlapping feature label ──
console.log("\n25. Enzyme labels — pushed outward when overlapping a feature label");
{
  // Use all restriction sites mode with a feature that has a label overlapping
  // the enzyme label zone at 12 o'clock. Verify the result is valid (no crash,
  // positions finite). The de-crowding either places or skips — both are valid.
  const result = computeLayout(plasmidOverlapTest, {
    restrictionMode: "unique",
    width: 640,
    height: 640,
  });
  ok(Number.isFinite(result.enzymeLabels.length),
    "enzyme labels computed without error for overlap scenario");
  ok(result.enzymeLabels.every((l) => Number.isFinite(l.x) && Number.isFinite(l.y)),
    "all enzyme label positions are finite in overlap scenario");
}

// ── Test 26: Viewport scale < 0.8 → no enzyme labels ─────────────────────
console.log("\n26. Enzyme labels — viewport scale < 0.8 → no enzyme labels");
{
  const result = computeLayout(plasmidThreeUnique, {
    restrictionMode: "unique",
    viewport: { scale: 0.5, panX: 0, panY: 0 },
  });
  eq(result.enzymeLabels.length, 0, "0 enzyme labels when scale < 0.8");
  // restrictionSites should still be present.
  ok(result.restrictionSites.length > 0, "restriction site ticks still present at scale < 0.8");
}

// ── Test 27: Viewport scale > 2 → all enzyme labels shown (even non-unique)
console.log("\n27. Enzyme labels — viewport scale > 2 → all enzymes labeled");
{
  const result = computeLayout(plasmidMixedCutters, {
    restrictionMode: "all",
    viewport: { scale: 2.5, panX: 0, panY: 0 },
  });
  // At scale > 2, showAllEnzymeLabels is implied even if false.
  ok(result.enzymeLabels.length >= 1,
    `at least 1 enzyme label at scale > 2 (got ${result.enzymeLabels.length})`);
}

// ── Test 28: Enzyme labels sorted by angle for deterministic output ────────
console.log("\n28. Enzyme labels — sorted by angle (deterministic)");
{
  const result = computeLayout(plasmidThreeUnique, { restrictionMode: "unique" });
  const labels = result.enzymeLabels;
  // Compute angle from (cx,cy) for each label.
  const cx = result.geometry.cx;
  const cy = result.geometry.cy;
  const angles = labels.map((l) => Math.atan2(l.y - cy, l.x - cx));
  let sorted = true;
  for (let i = 1; i < angles.length; i++) {
    if (angles[i] < angles[i - 1]) {
      sorted = false;
      break;
    }
  }
  ok(sorted, "enzyme labels are sorted by angle");
}

// ── Test 29: restrictionMode "none" → no enzyme labels ────────────────────
console.log("\n29. Enzyme labels — restrictionMode 'none' → no enzyme labels");
{
  const result = computeLayout(plasmidThreeUnique, { restrictionMode: "none" });
  eq(result.enzymeLabels.length, 0, "0 enzyme labels when restrictionMode is 'none'");
  eq(result.restrictionSites.length, 0, "0 restriction sites when restrictionMode is 'none'");
}

// ── Additional edge-case tests ────────────────────────────────────────────

// Test 30: Zero-feature plasmid — empty enzyme labels and feature lists
console.log("\n30. Zero-feature plasmid — enzyme + feature label lists empty");
{
  const result = computeLayout(zeroFeatures, {
    restrictionMode: "unique",
    width: 640,
    height: 640,
  });
  eq(result.labels.length, 0, "no feature labels for empty plasmid");
  eq(result.enzymeLabels.length, 0, "no enzyme labels for empty plasmid (no sequence)");
}

// Test 31: Single feature at exactly the 12 o'clock position (start=0 equivalent)
console.log("\n31. Single feature starting at bp 1 (12 o'clock)");
{
  const atTwelve = {
    name: "twelve",
    length: 3600,
    topology: "circular",
    features: [
      { name: "StartGene", start: 1, end: 300, strand: 1, type: "CDS" },
    ],
  };
  const result = computeLayout(atTwelve, { useForceDirectedLabels: "auto" });
  eq(result.labels.length, 1, "one label for one feature");
  ok(allFinite(result.labels), "label position is finite");
}

// Test 32: Feature that spans exactly 180° (half the plasmid)
console.log("\n32. Feature spanning 180° of the plasmid");
{
  const halfCircle = {
    name: "half",
    length: 4000,
    topology: "circular",
    features: [
      { name: "HalfGene", start: 1, end: 2000, strand: 1, type: "CDS" },
    ],
  };
  const result = computeLayout(halfCircle, { useForceDirectedLabels: "auto" });
  eq(result.labels.length, 1, "one label for 180° feature");
  ok(allFinite(result.labels), "label position is finite");
}

// Test 33: Large plasmid (50,000 bp) — layout completes without crash
console.log("\n33. Large plasmid (50,000 bp) — computeLayout completes");
{
  const largePlasmid = {
    name: "cosmid",
    length: 50000,
    topology: "circular",
    features: [
      { name: "GeneA", start: 100, end: 5000, strand: 1, type: "CDS" },
      { name: "GeneB", start: 10000, end: 20000, strand: -1, type: "CDS" },
    ],
  };
  let crashed = false;
  let result;
  try { result = computeLayout(largePlasmid, {}); } catch (e) { crashed = true; }
  ok(!crashed, "50 kbp plasmid: computeLayout does not crash");
  if (!crashed) {
    ok(allFinite(result.labels), "large plasmid: all label positions are finite");
    eq(result.labels.length, 2, "large plasmid: 2 labels");
  }
}

// Test 34: Circular plasmid with geometry field present
console.log("\n34. Layout result has geometry field with cx/cy/r values");
{
  const result = computeLayout(sparseThree, { width: 640, height: 640 });
  ok(result.geometry !== undefined, "geometry field present");
  ok(typeof result.geometry.cx === "number", "geometry.cx is a number");
  ok(typeof result.geometry.cy === "number", "geometry.cy is a number");
  ok(result.geometry.cx > 0 && result.geometry.cy > 0, "cx and cy are positive");
}

// Test 35: labelHeight default — the collision metric uses 14px boxes (rendered
// glyph is ~11px, so the extra 3px gives the cascade + force-directed solvers
// vertical breathing room when labels naturally end up adjacent). The bump is
// a DEFENSIVE widening — most dense layouts route through staggerDenseClusters
// (which locks labels to fixed rings) or the natural angular spread, where
// labelHeight doesn't change the visible output. The contract we lock here is
// just: the implicit default must equal the documented value (14), so that
// callers can rely on the documented metric for collision reasoning.
console.log("\n35. labelHeight default = 14 (locked for collision-metric contract)");
{
  // Use the cascade-only path so we read the cascade's WorkingLabel.height
  // directly via the height-dependent angularWidthFor: a very dense side-
  // hemisphere cluster has angularWidth = (height + 4) / radius for side
  // labels. By comparing identical layouts with labelHeight=DEFAULT vs
  // labelHeight=14 we lock the default. If anyone changes DEFAULTS.labelHeight
  // away from 14 without updating this test, the implicit/explicit drift
  // assertion fires.
  const implicit = computeLayout(pET28aLike, { width: 640, height: 640 });
  const explicit = computeLayout(pET28aLike, {
    width: 640,
    height: 640,
    labelHeight: 14,
  });
  ok(implicit.labels.length === explicit.labels.length, "implicit + explicit-14 label count matches");

  let drift = 0;
  for (let i = 0; i < implicit.labels.length; i++) {
    const a = implicit.labels[i];
    const b = explicit.labels[i];
    if (Math.abs(a.x - b.x) > 0.01 || Math.abs(a.y - b.y) > 0.01) drift++;
  }
  ok(drift === 0, `implicit default == explicit labelHeight=14 (drift=${drift})`);
}

// ── Summary ──────────────────────────────────────────────────────────────────

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);

// Cleanup temp files.
rmSync(tmpOut, { recursive: true, force: true });
