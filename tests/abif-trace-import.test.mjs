#!/usr/bin/env node
/**
 * Unit tests for the ABIF binary parser (ab1.ts).
 *
 * ~60 assertions covering:
 *   1. Header detection
 *   2. Directory parsing
 *   3. Base call parsing
 *   4. Channel data
 *   5. Sample name
 *   6. Round-trip with synthetic buffer
 *   7. Error/warning surface
 *
 * Builds synthetic ABIF buffers in pure JS using DataView — no .ab1 files
 * needed in the repository.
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

const tmpOut = mkdtempSync(join(tmpdir(), "ab1-test-"));
const bundlePath = join(tmpOut, "ab1.mjs");

await build({
  entryPoints: [resolve(repoRoot, "src/plasmid/ab1.ts")],
  outfile: bundlePath,
  format: "esm",
  platform: "node",
  bundle: true,
  logLevel: "silent",
});

const mod = await import(pathToFileURL(bundlePath).href);
const { parseAb1 } = mod;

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
    process.exitCode = 1;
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
    process.exitCode = 1;
    console.log(`  FAIL ${label}`);
  }
}

function approx(a, b, tol, label) {
  if (typeof a === "number" && Math.abs(a - b) <= tol) {
    passed++;
    console.log(`  ok  ${label}`);
  } else {
    failed++;
    process.exitCode = 1;
    console.log(`  FAIL ${label}: expected ~${b}, got ${a}`);
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Buffer builder helpers
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build a minimal valid ABIF buffer from the given directory entries.
 *
 * ABIF layout we produce:
 *   Offset 0-3:   "ABIF" magic
 *   Offset 4-5:   version 101 (Int16)
 *   Offset 6-33:  root dir entry (28 bytes)
 *     tagName="tdir", tagNum=1, elemType=1028(dir), elemSize=28,
 *     numElems=<count>, dataSize=count*28, dataOffset=<dir block start>
 *   Offset 34+:   Data blocks (variable)
 *   Dir block:    28*count bytes of directory entries
 *
 * Each entry in `entries` array:
 *   { tagName, tagNum, elemType, numElems, data: Uint8Array | null }
 *
 * If data.byteLength <= 4, store inline in the offset field.
 */
function buildAbifBuffer(entries) {
  // Step 1: lay out data blocks to compute offsets
  const headerSize = 34; // magic(4) + version(2) + rootEntry(28)
  let dataAreaOffset = headerSize;

  // Compute data placement for each entry
  const placements = entries.map((e) => {
    const dataSize = e.data ? e.data.byteLength : 0;
    const inline   = dataSize <= 4;
    const absOffset = inline ? 0 : dataAreaOffset; // will be patched later
    if (!inline) dataAreaOffset += dataSize;
    return { ...e, dataSize, inline, absOffset };
  });

  // Directory block starts after all data
  const dirBlockOffset = dataAreaOffset;
  const dirBlockSize   = entries.length * 28;
  const totalSize = dirBlockOffset + dirBlockSize;

  const buf = new ArrayBuffer(totalSize);
  const dv  = new DataView(buf);
  const u8  = new Uint8Array(buf);

  // ── Write "ABIF" magic ───────────────────────────────────────────────────
  u8[0] = 0x41; u8[1] = 0x42; u8[2] = 0x49; u8[3] = 0x46; // "ABIF"

  // ── Version 101 ──────────────────────────────────────────────────────────
  dv.setInt16(4, 101, false);

  // ── Root directory entry at offset 6 ─────────────────────────────────────
  // tagName "tdir"
  u8[6] = 0x74; u8[7] = 0x64; u8[8] = 0x69; u8[9] = 0x72; // "tdir"
  dv.setInt32(10, 1, false);       // tagNum = 1
  dv.setInt16(14, 1028, false);    // elemType = 1028 (directory entry type)
  dv.setInt16(16, 28, false);      // elemSize = 28 bytes per entry
  dv.setInt32(18, entries.length, false); // numElems
  dv.setInt32(22, dirBlockSize, false);   // dataSize
  dv.setInt32(26, dirBlockOffset, false); // dataOffset (absolute)

  // ── Write data blocks ─────────────────────────────────────────────────────
  let currentDataOffset = headerSize;
  for (const p of placements) {
    if (!p.inline && p.data && p.data.byteLength > 0) {
      u8.set(p.data, currentDataOffset);
      p.absOffset = currentDataOffset;
      currentDataOffset += p.data.byteLength;
    }
  }

  // ── Write directory entries ────────────────────────────────────────────────
  for (let i = 0; i < placements.length; i++) {
    const p   = placements[i];
    const off = dirBlockOffset + i * 28;

    // Tag name (4 bytes)
    const tag = (p.tagName + "\0\0\0\0").slice(0, 4);
    for (let j = 0; j < 4; j++) u8[off + j] = tag.charCodeAt(j);

    const elemSize = p.elemSize ?? (p.elemType === 3 || p.elemType === 4 ? 2 : p.elemType === 5 ? 4 : 1);
    dv.setInt32(off + 4, p.tagNum, false);
    dv.setInt16(off + 8, p.elemType, false);
    dv.setInt16(off + 10, elemSize, false);
    dv.setInt32(off + 12, p.numElems, false);
    dv.setInt32(off + 16, p.dataSize, false);

    if (p.inline && p.data) {
      // Inline: copy up to 4 bytes of data into the offset field (MSB-first)
      const inlineBytes = p.data.slice(0, 4);
      for (let j = 0; j < inlineBytes.length; j++) {
        u8[off + 20 + j] = inlineBytes[j];
      }
    } else {
      dv.setInt32(off + 20, p.absOffset, false);
    }
    // Bytes 24-27 unused (handle field — fill zero)
  }

  return buf;
}

/** Encode a Pascal string (1-byte length prefix + ASCII chars). */
function pascalString(s) {
  const bytes = new Uint8Array(1 + s.length);
  bytes[0] = s.length;
  for (let i = 0; i < s.length; i++) bytes[i + 1] = s.charCodeAt(i);
  return bytes;
}

/** Encode an Int16 big-endian array. */
function int16Array(values) {
  const buf = new ArrayBuffer(values.length * 2);
  const dv  = new DataView(buf);
  for (let i = 0; i < values.length; i++) dv.setInt16(i * 2, values[i], false);
  return new Uint8Array(buf);
}

/** Encode an Int8 array. */
function int8Array(values) {
  const buf = new Int8Array(values);
  return new Uint8Array(buf.buffer);
}

/** Encode an ASCII string as a Uint8Array. */
function asciiBytes(s) {
  const buf = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) buf[i] = s.charCodeAt(i);
  return buf;
}

/** Build directory entries for a structurally valid measured trace. */
function measuredAbifEntries({ bases, peaks, quals, traceLen, sampleName }) {
  const len = traceLen ?? Math.max(10, (peaks[peaks.length - 1] ?? 0) + 10);
  const channel = int16Array(Array.from({ length: len }, (_, i) => (i % 10) * 50 + 100));
  const entries = [
    { tagName: "FWO_", tagNum: 1, elemType: 2, numElems: 4, data: asciiBytes("GATC") },
    { tagName: "PBAS", tagNum: 2, elemType: 2, numElems: bases.length, data: asciiBytes(bases) },
    { tagName: "PLOC", tagNum: 2, elemType: 4, numElems: peaks.length, data: int16Array(peaks) },
    { tagName: "PCON", tagNum: 2, elemType: 1, numElems: quals.length, data: quals },
    { tagName: "DATA", tagNum: 9, elemType: 4, numElems: len, data: channel },
    { tagName: "DATA", tagNum: 10, elemType: 4, numElems: len, data: channel },
    { tagName: "DATA", tagNum: 11, elemType: 4, numElems: len, data: channel },
    { tagName: "DATA", tagNum: 12, elemType: 4, numElems: len, data: channel },
  ];
  if (sampleName != null) {
    const smpl = pascalString(sampleName);
    entries.unshift({ tagName: "SMPL", tagNum: 1, elemType: 18, numElems: smpl.length, data: smpl });
  }
  return entries;
}

// ────────────────────────────────────────────────────────────────────────────
// 1. Header detection (~5 assertions)
// ────────────────────────────────────────────────────────────────────────────

console.log("\n1. Header detection");

{
  // Empty buffer
  const r = parseAb1(new ArrayBuffer(0));
  eq(r.ok, false, "empty buffer → ok=false");
  ok(r.errors.length > 0, "empty buffer has errors");
}

{
  // Too short (20 bytes — below 34-byte minimum ABIF header)
  const r = parseAb1(new ArrayBuffer(20));
  eq(r.ok, false, "20-byte buffer → ok=false (< 34 byte minimum)");
}

{
  // Wrong magic: "XXXX"
  const buf = new ArrayBuffer(200);
  const u8 = new Uint8Array(buf);
  u8[0] = 0x58; u8[1] = 0x58; u8[2] = 0x58; u8[3] = 0x58; // "XXXX"
  const r = parseAb1(buf);
  eq(r.ok, false, "wrong magic → ok=false");
  ok(r.errors.some(e => e.includes("magic")), "wrong magic error mentions magic");
}

{
  // Valid minimal buffer (no entries) is structurally accepted but not a
  // usable trace. `ok` intentionally means "has displayable trace/base-call
  // payload"; header validity is represented by the absence of parse errors.
  const buf = buildAbifBuffer([]);
  const r = parseAb1(buf);
  eq(r.errors, [], "minimal valid ABIF header → no parse errors");
  eq(r.ok, false, "minimal valid ABIF header with no payload → ok=false");
}

{
  // Version field accessible
  const buf = buildAbifBuffer([]);
  const dv = new DataView(buf);
  const version = dv.getInt16(4, false);
  eq(version, 101, "version field is 101");
}

// ────────────────────────────────────────────────────────────────────────────
// 2. Directory parsing (~8 assertions)
// ────────────────────────────────────────────────────────────────────────────

console.log("\n2. Directory parsing");

{
  // All 4 DATA tags present
  const trace = int16Array([100, 200, 300, 150, 250]);
  const entries = [
    { tagName: "DATA", tagNum: 9,  elemType: 4, numElems: 5, data: trace },
    { tagName: "DATA", tagNum: 10, elemType: 4, numElems: 5, data: trace },
    { tagName: "DATA", tagNum: 11, elemType: 4, numElems: 5, data: trace },
    { tagName: "DATA", tagNum: 12, elemType: 4, numElems: 5, data: trace },
  ];
  const r = parseAb1(buildAbifBuffer(entries));
  eq(r.ok, true, "4 DATA tags → ok");
  eq(r.channels.size, 4, "4 channels parsed");
}

{
  // PBAS tag recognized
  const bases = asciiBytes("ACGT");
  const entries = [
    { tagName: "PBAS", tagNum: 2, elemType: 2, numElems: 4, data: bases },
  ];
  const r = parseAb1(buildAbifBuffer(entries));
  eq(r.ok, true, "PBAS tag recognized");
  eq(r.baseCalls.length, 4, "4 base calls from PBAS");
}

{
  // PLOC tag recognized (Int16)
  const bases = asciiBytes("ACGT");
  const peaks = int16Array([10, 20, 30, 40]);
  const entries = [
    { tagName: "PBAS", tagNum: 2, elemType: 2,  numElems: 4, data: bases },
    { tagName: "PLOC", tagNum: 2, elemType: 4,  numElems: 4, data: peaks },
  ];
  const r = parseAb1(buildAbifBuffer(entries));
  eq(r.baseCalls[0].peakPosition, 10, "PLOC first peak = 10");
  eq(r.baseCalls[3].peakPosition, 40, "PLOC last peak = 40");
}

{
  // PCON tag recognized on a measured trace
  const r = parseAb1(buildAbifBuffer(measuredAbifEntries({
    bases: "ACGT",
    peaks: [10, 20, 30, 40],
    quals: int8Array([35, 25, 15, 40]),
  })));
  ok(!r.untrusted, "measured trace is trusted");
  eq(r.baseCalls[0].quality, 35, "PCON first quality = 35");
  eq(r.baseCalls[2].quality, 15, "PCON third quality = 15");
}

{
  // Inline data (dataSize ≤ 4): single Int16 value
  const inlineData = new Uint8Array([0x00, 0x64, 0x00, 0x00]); // 100 as big-endian Int16 in first 2 bytes
  const entries = [
    { tagName: "DATA", tagNum: 9, elemType: 4, numElems: 1, data: inlineData },
  ];
  const r = parseAb1(buildAbifBuffer(entries));
  // We just verify parsing doesn't crash
  eq(r.ok, true, "inline data (≤4 bytes) doesn't crash parser");
}

{
  // SMPL tag recognized
  const sampleStr = pascalString("MySample");
  const entries = [
    { tagName: "SMPL", tagNum: 1, elemType: 18, numElems: sampleStr.length, data: sampleStr },
  ];
  const r = parseAb1(buildAbifBuffer(entries));
  eq(r.sampleName, "MySample", "SMPL Pascal string decoded");
}

// ────────────────────────────────────────────────────────────────────────────
// 3. Base call parsing (~10 assertions)
// ────────────────────────────────────────────────────────────────────────────

console.log("\n3. Base call parsing");

{
  const baseStr = "ACGTACGTNN";
  const peaks = [5, 10, 15, 20, 25, 30, 35, 40, 45, 50];
  const quals = int8Array([40, 35, 30, 25, 20, 15, 10, 5, 2, 1]);
  const r = parseAb1(buildAbifBuffer(measuredAbifEntries({
    bases: baseStr,
    peaks,
    quals,
  })));

  eq(r.baseCalls.length, 10, "length matches PBAS count");
  ok(["A","C","G","T","N"].every(b => r.baseCalls.some(bc => bc.base === b)), "A/C/G/T/N all present");
  ok(r.baseCalls.every(bc => bc.peakPosition >= 0), "all peak positions non-negative");
  ok(r.baseCalls.every(bc => bc.quality >= 0 && bc.quality <= 60), "all quality in 0-60 range");
  eq(r.baseCalls[0].base, "A", "first base is A");
  eq(r.baseCalls[0].quality, 40, "first quality = 40");
  eq(r.baseCalls[0].peakPosition, 5, "first peak position = 5");
  eq(r.baseCalls[8].base, "N", "N at index 8");
  eq(r.baseCalls[9].base, "N", "N at index 9");

  // Lowercase bases should be uppercased (lowercase input)
  const lcBases = asciiBytes("acgt");
  const lcPeaks = int16Array([1, 2, 3, 4]);
  const lcEntries = [
    { tagName: "PBAS", tagNum: 2, elemType: 2, numElems: 4, data: lcBases },
    { tagName: "PLOC", tagNum: 2, elemType: 4, numElems: 4, data: lcPeaks },
  ];
  const r2 = parseAb1(buildAbifBuffer(lcEntries));
  ok(r2.baseCalls.every(bc => bc.base === bc.base.toUpperCase()), "lowercase bases uppercased");
}

// ────────────────────────────────────────────────────────────────────────────
// 4. Channel data (~8 assertions)
// ────────────────────────────────────────────────────────────────────────────

console.log("\n4. Channel data");

{
  const gTrace = int16Array([0, 100, 500, 300, 50, 10]);
  const aTrace = int16Array([10, 50, 200, 800, 100, 20]);
  const tTrace = int16Array([5, 20, 100, 200, 600, 30]);
  const cTrace = int16Array([2, 10, 50, 100, 300, 700]);

  const entries = [
    { tagName: "DATA", tagNum: 9,  elemType: 4, numElems: 6, data: gTrace },
    { tagName: "DATA", tagNum: 10, elemType: 4, numElems: 6, data: aTrace },
    { tagName: "DATA", tagNum: 11, elemType: 4, numElems: 6, data: tTrace },
    { tagName: "DATA", tagNum: 12, elemType: 4, numElems: 6, data: cTrace },
  ];
  const r = parseAb1(buildAbifBuffer(entries));

  eq(r.channels.size, 4, "4 channels present");
  ok(r.channels.has("G"), "G channel present");
  ok(r.channels.has("A"), "A channel present");
  ok(r.channels.has("T"), "T channel present");
  ok(r.channels.has("C"), "C channel present");

  const gCh = r.channels.get("G");
  ok(gCh.values.length > 0, "G channel non-empty");
  ok(Math.max(...gCh.values) > 0, "G channel max > 0");
  eq(r.traceLength, 6, "traceLength matches channel length");
}

// ────────────────────────────────────────────────────────────────────────────
// 5. Sample name (~4 assertions)
// ────────────────────────────────────────────────────────────────────────────

console.log("\n5. Sample name");

{
  // Normal Pascal string
  const smpl = pascalString("TestSample123");
  const r = parseAb1(buildAbifBuffer([
    { tagName: "SMPL", tagNum: 1, elemType: 18, numElems: smpl.length, data: smpl },
  ]));
  eq(r.sampleName, "TestSample123", "Pascal string decode: TestSample123");
}

{
  // Empty Pascal string (length byte = 0)
  const empty = new Uint8Array([0]);
  const r = parseAb1(buildAbifBuffer([
    { tagName: "SMPL", tagNum: 1, elemType: 18, numElems: 1, data: empty },
  ]));
  eq(r.sampleName, "", "empty Pascal string returns empty string");
}

{
  // No SMPL tag → warning, empty sample name
  const r = parseAb1(buildAbifBuffer([]));
  eq(r.sampleName, "", "missing SMPL → empty sampleName");
  ok(r.warnings.some(w => w.includes("SMPL")), "missing SMPL triggers warning");
}

{
  // Truncated Pascal string: length > available bytes
  const trunc = new Uint8Array([10, 0x41, 0x42]); // says 10 chars but only 2
  const r = parseAb1(buildAbifBuffer([
    { tagName: "SMPL", tagNum: 1, elemType: 18, numElems: 3, data: trunc },
  ]));
  ok(r.sampleName.length <= 10, "truncated Pascal string doesn't overflow");
}

// ────────────────────────────────────────────────────────────────────────────
// 6. Round-trip with synthetic buffer (~12 assertions)
// ────────────────────────────────────────────────────────────────────────────

console.log("\n6. Round-trip with synthetic buffer");

{
  const sampleName = "pUC19-seq01";
  const baseStr    = "ATGCATGCATGCATGCATGC";
  const peakVals   = [5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90, 95, 100];
  const qualVals   = [40, 38, 36, 34, 32, 30, 28, 26, 24, 22, 20, 18, 16, 14, 12, 10, 8, 6, 4, 2];
  const gVals      = Array.from({ length: 500 }, (_, i) => Math.round(Math.sin(i * 0.1) * 1000 + 1000));
  const aVals      = Array.from({ length: 500 }, (_, i) => Math.round(Math.cos(i * 0.1) * 800 + 900));
  const tVals      = Array.from({ length: 500 }, (_, i) => Math.round(Math.sin(i * 0.15) * 700 + 800));
  const cVals      = Array.from({ length: 500 }, (_, i) => Math.round(Math.cos(i * 0.08) * 600 + 700));

  const clampedQuals = qualVals.map(q => Math.max(0, Math.min(60, q)));

  const entries = [
    { tagName: "SMPL", tagNum: 1, elemType: 18, numElems: 1 + sampleName.length, data: pascalString(sampleName) },
    { tagName: "FWO_", tagNum: 1, elemType: 2,  numElems: 4, data: asciiBytes("GATC") },
    { tagName: "PBAS", tagNum: 2, elemType: 2,  numElems: 20, data: asciiBytes(baseStr) },
    { tagName: "PLOC", tagNum: 2, elemType: 4,  numElems: 20, data: int16Array(peakVals) },
    { tagName: "PCON", tagNum: 2, elemType: 1,  numElems: 20, data: int8Array(qualVals) },
    { tagName: "DATA", tagNum: 9,  elemType: 4, numElems: 500, data: int16Array(gVals.map(v => Math.min(v, 32767))) },
    { tagName: "DATA", tagNum: 10, elemType: 4, numElems: 500, data: int16Array(aVals.map(v => Math.min(v, 32767))) },
    { tagName: "DATA", tagNum: 11, elemType: 4, numElems: 500, data: int16Array(tVals.map(v => Math.min(v, 32767))) },
    { tagName: "DATA", tagNum: 12, elemType: 4, numElems: 500, data: int16Array(cVals.map(v => Math.min(v, 32767))) },
  ];

  const buf = buildAbifBuffer(entries);
  const r   = parseAb1(buf);

  eq(r.ok, true, "round-trip: ok=true");
  eq(r.sampleName, sampleName, "round-trip: sample name correct");
  eq(r.baseCalls.length, 20, "round-trip: 20 base calls");
  eq(r.baseCalls[0].base, "A", "round-trip: first base = A");
  eq(r.baseCalls[1].base, "T", "round-trip: second base = T");
  eq(r.baseCalls[0].peakPosition, 5, "round-trip: first peak = 5");
  eq(r.baseCalls[0].quality, 40, "round-trip: first quality = 40");
  eq(r.channels.size, 4, "round-trip: 4 channels");
  eq(r.traceLength, 500, "round-trip: traceLength = 500");
  ok(r.channels.has("G") && r.channels.has("A") && r.channels.has("T") && r.channels.has("C"),
     "round-trip: all 4 channels present");
  ok(r.channels.get("G").values.length === 500, "round-trip: G channel has 500 samples");
  ok(r.errors.length === 0, "round-trip: no errors");
}

// ────────────────────────────────────────────────────────────────────────────
// 7. Error/warning surface (~8 assertions)
// ────────────────────────────────────────────────────────────────────────────

console.log("\n7. Error/warning surface");

{
  // Missing DATA tags → warnings
  const bases = asciiBytes("ACGT");
  const r = parseAb1(buildAbifBuffer([
    { tagName: "PBAS", tagNum: 2, elemType: 2, numElems: 4, data: bases },
  ]));
  ok(r.warnings.some(w => w.includes("DATA")), "missing DATA tags → warnings");
  eq(r.channels.size, 0, "missing DATA tags → 0 channels");
}

{
  // Missing PBAS → warning
  const trace = int16Array([100, 200, 300]);
  const r = parseAb1(buildAbifBuffer([
    { tagName: "DATA", tagNum: 9, elemType: 4, numElems: 3, data: trace },
  ]));
  ok(r.warnings.some(w => w.includes("PBAS")), "missing PBAS → warning");
  eq(r.baseCalls.length, 0, "missing PBAS → 0 base calls");
}

{
  // Missing PLOC → warning but base calls still available
  const bases = asciiBytes("ATGC");
  const quals  = int8Array([35, 30, 25, 20]);
  const r = parseAb1(buildAbifBuffer([
    { tagName: "PBAS", tagNum: 2, elemType: 2, numElems: 4, data: bases },
    { tagName: "PCON", tagNum: 2, elemType: 1, numElems: 4, data: quals },
  ]));
  ok(r.warnings.some(w => w.includes("PLOC")), "missing PLOC → warning");
  eq(r.baseCalls.length, 4, "missing PLOC → base calls still parsed");
  eq(r.baseCalls[0].peakPosition, 0, "missing PLOC → peakPosition defaults to 0");
}

{
  // Missing PCON → warning but base calls still available
  const bases = asciiBytes("ATGC");
  const r = parseAb1(buildAbifBuffer([
    { tagName: "PBAS", tagNum: 2, elemType: 2, numElems: 4, data: bases },
  ]));
  ok(r.warnings.some(w => w.includes("PCON")), "missing PCON → warning");
  eq(r.baseCalls[0].quality, 0, "missing PCON → quality defaults to 0");
}

{
  // Quality values retain the unsigned PCON byte on a measured trace, including scores above 60.
  const quals = int8Array([127, -1, 50, 100]);
  // The signed writer encodes -1 as 0xff; PCON decodes it as unsigned 255.
  const r = parseAb1(buildAbifBuffer(measuredAbifEntries({
    bases: "ATGC",
    peaks: [5, 10, 15, 20],
    quals,
  })));
  eq(JSON.stringify(r.baseCalls.map(bc => bc.quality)), JSON.stringify([127, 255, 50, 100]),
     "quality scores preserve unsigned PCON bytes");
}

{
  // ABIF PCON element type BYTE is unsigned. A high byte must remain Q200,
  // not wrap negative under signed Int8 decoding and become a fabricated Q0.
  const r = parseAb1(buildAbifBuffer(measuredAbifEntries({
    bases: "A",
    peaks: [5],
    quals: new Uint8Array([200]),
  })));
  eq(r.baseCalls[0].quality, 200, "unsigned PCON byte 200 remains Q200 rather than wrapping to Q0");
}

{
  // Traces missing fluorescence channels are marked untrusted and suppress quality evidence.
  const r = parseAb1(buildAbifBuffer([
    { tagName: "PBAS", tagNum: 2, elemType: 2, numElems: 4, data: asciiBytes("ACGT") },
    { tagName: "PCON", tagNum: 2, elemType: 1, numElems: 4, data: new Uint8Array([40, 40, 40, 40]) },
  ]));
  eq(r.untrusted, true, "trace without fluorescence channels is marked untrusted");
  eq(JSON.stringify(r.baseCalls.map(bc => bc.quality)), JSON.stringify([0, 0, 0, 0]),
     "untrusted trace suppresses PCON quality scores to 0");
}

{
  const r = parseAb1(buildAbifBuffer([
    { tagName: "PBAS", tagNum: 2, elemType: 2, numElems: 3, data: asciiBytes("AX?") },
  ]));
  eq(r.baseCalls.map((call) => call.base), ["A", "N", "N"], "unsupported PBAS calls are conservatively mapped to N");
  ok(r.warnings.some((warning) => /PBAS contains 2 unsupported base calls/.test(warning) && /converted them to N/.test(warning)),
    "unsupported PBAS normalization is surfaced as evidence-altering warning");
}

// ────────────────────────────────────────────────────────────────────────────
// Summary
// ────────────────────────────────────────────────────────────────────────────

console.log(`\n${"─".repeat(50)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);

// Cleanup
try { rmSync(tmpOut, { recursive: true }); } catch { /* ignore */ }
