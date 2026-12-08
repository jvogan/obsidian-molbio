#!/usr/bin/env node
/**
 * Unit tests for the SnapGene (.dna) binary parser.
 *
 * ~46 assertions covering:
 *   1. Magic cookie detection (valid, wrong type, wrong length, truncated)
 *   2. Circular and linear topology flags
 *   3. Sequence extraction and full DNA IUPAC validation
 *   4. Features XML parsing via regex (DOMParser unavailable in Node)
 *   5. Multi-segment origin-wrap feature
 *   6. Reverse-strand and unstranded features
 *   7. Unknown record type — warning, not error
 *   8. Missing sequence record — error
 *   9. Empty feature list
 *  10. Color attribute extraction
 *  11. Feature type normalization
 *  12. Corrupt TLV length — error with partial
 *  13. Zero-length DNA record — warning, continues
 *  14. Feature with no Segment — warning, feature skipped
 *  15. Multiple features
 *  16-20. Q/V qualifier parsing
 *  21-23. Gzip-compressed 0x0A record
 *
 * Builds synthetic .dna buffers in pure JS using DataView — no fixture files needed.
 */

import { build } from "esbuild";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";
import { gzipSync } from "node:zlib";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, "..");

const tmpOut = mkdtempSync(join(tmpdir(), "snapgene-test-"));
const bundlePath = join(tmpOut, "snapgene.mjs");

await build({
  entryPoints: [resolve(repoRoot, "src/plasmid/snapgene.ts")],
  outfile: bundlePath,
  format: "esm",
  platform: "node",
  bundle: true,
  logLevel: "silent",
});

const mod = await import(pathToFileURL(bundlePath).href);
const { parseSnapGeneDna } = mod;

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
    console.log(`       expected: ${sb}`);
    console.log(`       actual:   ${sa}`);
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

// ── Buffer builders ────────────────────────────────────────────────────────

/**
 * Write a TLV record into a DataView at the given offset.
 * Returns the new offset (after the record).
 */
function writeTlv(dv, offset, type, data) {
  dv.setUint8(offset, type);
  dv.setUint32(offset + 1, data.length, false); // big-endian
  for (let i = 0; i < data.length; i++) {
    dv.setUint8(offset + 5 + i, data[i]);
  }
  return offset + 5 + data.length;
}

/**
 * Build the 14-byte cookie payload.
 * Layout: 2 bytes version (0x00 0x01), 2 bytes export format (0x00 0x03),
 *         2 bytes "next valid ID" (0x00 0x01), then the magic string (8 bytes).
 * The exact 6 leading bytes don't matter for our parser — it just
 * searches for the magic string within the payload.
 */
function buildCookiePayload() {
  const cookie = new Uint8Array(14);
  // bytes 0-5: version/metadata (arbitrary)
  cookie[0] = 0x00; cookie[1] = 0x01;
  cookie[2] = 0x00; cookie[3] = 0x03;
  cookie[4] = 0x00; cookie[5] = 0x01;
  // bytes 6-13: the magic string
  const sg = "SnapGene";
  for (let i = 0; i < 8; i++) cookie[6 + i] = sg.charCodeAt(i);
  return Array.from(cookie);
}

/**
 * Build a sequence record (type 0x00).
 *   topologyByte: 0x01 for circular, 0x00 for linear
 *   seq: ASCII string
 */
function buildSeqRecord(topologyByte, seq) {
  const seqBytes = Array.from(seq).map((c) => c.charCodeAt(0));
  return [topologyByte, ...seqBytes];
}

/**
 * Build a features record (type 0x0A) from an XML string.
 */
function buildFeaturesRecord(xml) {
  return Array.from(new TextEncoder().encode(xml));
}

/**
 * Build a features record (type 0x0A) from an XML string, gzip-compressed.
 */
function buildFeaturesRecordGzipped(xml) {
  const compressed = gzipSync(Buffer.from(xml, "utf-8"));
  return Array.from(compressed);
}

/**
 * Build a complete .dna buffer from:
 *   - an optional extra records array: [{type, data}]
 */
function buildDnaBuffer({ seqTopology = 0x00, seq = "ATCG", featuresXml = null, extraRecords = [], gzipFeatures = false } = {}) {
  const cookiePayload = buildCookiePayload();
  const seqData       = buildSeqRecord(seqTopology, seq);
  const featData      = featuresXml
    ? (gzipFeatures ? buildFeaturesRecordGzipped(featuresXml) : buildFeaturesRecord(featuresXml))
    : null;

  // Calculate total size.
  let totalSize = 5 + cookiePayload.length; // cookie TLV
  totalSize    += 5 + seqData.length;        // seq TLV
  if (featData) totalSize += 5 + featData.length;
  for (const r of extraRecords) totalSize += 5 + r.data.length;

  const buf = new ArrayBuffer(totalSize);
  const dv  = new DataView(buf);

  let off = 0;
  off = writeTlv(dv, off, 0x09, cookiePayload); // cookie
  off = writeTlv(dv, off, 0x00, seqData);        // sequence
  if (featData) off = writeTlv(dv, off, 0x0A, featData); // features
  for (const r of extraRecords) off = writeTlv(dv, off, r.type, r.data);

  return buf;
}

// ────────────────────────────────────────────────────────────────────────────
// Tests
// ────────────────────────────────────────────────────────────────────────────

console.log("\n=== SnapGene parser tests ===\n");

// ── 1. Basic valid parse ──────────────────────────────────────────────────
{
  const buf = buildDnaBuffer({ seq: "ATCGATCGAT" });
  const res = await parseSnapGeneDna(buf, { defaultName: "TestPlasmid" });
  ok(res.ok === true,               "1a. valid file: ok=true");
  eq(res.plasmid?.name, "TestPlasmid", "1b. plasmid name from options");
  eq(res.plasmid?.sequence, "ATCGATCGAT", "1c. sequence extracted");
  eq(res.plasmid?.length, 10,        "1d. length = sequence length");
  eq(res.plasmid?.topology, "linear", "1e. topology = linear (flag 0x00)");
}

// ── 2. Circular topology ──────────────────────────────────────────────────
{
  const buf = buildDnaBuffer({ seqTopology: 0x01, seq: "GCTAGCTAGC" });
  const res = await parseSnapGeneDna(buf);
  ok(res.ok === true,                    "2a. circular: ok=true");
  eq(res.plasmid?.topology, "circular",  "2b. topology = circular (flag 0x01)");
}

// ── 3. Wrong magic type ───────────────────────────────────────────────────
{
  const buf = buildDnaBuffer();
  const dv  = new DataView(buf);
  dv.setUint8(0, 0x01); // corrupt type byte
  const res = await parseSnapGeneDna(buf);
  eq(res.ok, false,                     "3. wrong magic type → error");
}

// ── 4. Wrong magic length ─────────────────────────────────────────────────
{
  const buf = buildDnaBuffer();
  const dv  = new DataView(buf);
  dv.setUint32(1, 0x0F, false); // length 15 instead of 14
  const res = await parseSnapGeneDna(buf);
  eq(res.ok, false,                     "4. wrong magic length → error");
}

// ── 5. File too short ─────────────────────────────────────────────────────
{
  const buf = new ArrayBuffer(3);
  const res = await parseSnapGeneDna(buf);
  eq(res.ok, false,                     "5. file too short → error");
}

// ── 6. Missing magic string in cookie ──────────────────────────────────
{
  const buf = buildDnaBuffer();
  // Overwrite bytes 5-18 (cookie payload) with garbage
  const dv = new DataView(buf);
  for (let i = 5; i < 19; i++) dv.setUint8(i, 0x58); // 'X' * 14
  const res = await parseSnapGeneDna(buf);
  eq(res.ok, false,                     "6. missing 'SnapGene' in cookie → error");
}

// ── 7. Missing sequence record ────────────────────────────────────────────
{
  // Build a buffer with only the cookie record (no seq record).
  const cookiePayload = buildCookiePayload();
  const totalSize = 5 + cookiePayload.length;
  const buf = new ArrayBuffer(totalSize);
  const dv  = new DataView(buf);
  writeTlv(dv, 0, 0x09, cookiePayload);
  const res = await parseSnapGeneDna(buf);
  eq(res.ok, false,                     "7. no seq record → error");
  ok(res.ok === false && res.error?.includes("No DNA sequence"), "7b. error message mentions sequence");
}

// ── 8. Sequence with IUPAC ambiguity bases ───────────────────────────────
{
  const buf = buildDnaBuffer({ seq: "ATCGNRYSWKMBDHV" });
  const res = await parseSnapGeneDna(buf);
  ok(res.ok === true,                   "8a. IUPAC sequence parses");
  eq(res.plasmid?.sequence, "ATCGNRYSWKMBDHV", "8b. IUPAC ambiguity bases are preserved");
  eq(res.warnings, [],                  "8c. valid IUPAC bases emit no warning");
}

// ── 8d. Truly invalid sequence character fails closed ────────────────────
{
  const buf = buildDnaBuffer({ seq: "ATCGX" });
  const res = await parseSnapGeneDna(buf);
  eq(res.ok, false, "8d. non-IUPAC sequence is rejected");
  ok(res.ok === false && res.error.includes("outside the IUPAC alphabet"), "8e. rejection names the sequence policy");
}

// ── 9. Features XML: basic feature ───────────────────────────────────────
{
  const xml = `<Features nextValidID="2"><Feature name="AmpR" type="CDS" directionality="1"><Segment range="100-200" color="#ff0000" /></Feature></Features>`;
  const buf = buildDnaBuffer({ seq: "A".repeat(300), featuresXml: xml });
  const res = await parseSnapGeneDna(buf);
  ok(res.ok === true,                    "9a. features parse: ok=true");
  eq(res.plasmid?.features.length, 1,    "9b. one feature parsed");
  eq(res.plasmid?.features[0].name, "AmpR", "9c. feature name");
  eq(res.plasmid?.features[0].type, "CDS",  "9d. feature type");
  eq(res.plasmid?.features[0].start, 100,   "9e. feature start");
  eq(res.plasmid?.features[0].end, 200,     "9f. feature end");
  eq(res.plasmid?.features[0].strand, 1,    "9g. directionality=1 → +1 strand");
  eq(res.plasmid?.features[0].color, "#ff0000", "9h. color extracted");
}

// ── 10. Reverse-strand feature ────────────────────────────────────────────
{
  const xml = `<Features><Feature name="CmR" type="CDS" directionality="2"><Segment range="500-800" /></Feature></Features>`;
  const buf = buildDnaBuffer({ seq: "G".repeat(1000), featuresXml: xml });
  const res = await parseSnapGeneDna(buf);
  ok(res.ok === true,                      "10a. reverse-strand feature: ok=true");
  eq(res.plasmid?.features[0].strand, -1,  "10b. directionality=2 → -1 strand");
}

// ── 11. Unstranded feature (directionality=3) ─────────────────────────────
{
  const xml = `<Features><Feature name="misc" type="misc_feature" directionality="3"><Segment range="1-50" /></Feature></Features>`;
  const buf = buildDnaBuffer({ seq: "T".repeat(100), featuresXml: xml });
  const res = await parseSnapGeneDna(buf);
  eq(res.plasmid?.features[0].strand, 0,   "11. directionality=3 → 0 strand");
}

// ── 12. Multi-segment origin-wrap feature ─────────────────────────────────
{
  // Segment 1: 4950-5000 (near end), Segment 2: 1-50 (near start) → wrap
  const xml = `<Features><Feature name="rep" type="rep_origin" directionality="1">` +
    `<Segment range="1-50" />` +
    `<Segment range="4950-5000" />` +
    `</Feature></Features>`;
  const buf = buildDnaBuffer({ seqTopology: 0x01, seq: "A".repeat(5000), featuresXml: xml });
  const res = await parseSnapGeneDna(buf);
  ok(res.ok === true, "12a. origin-wrap feature: ok=true");
  const feat = res.plasmid?.features[0];
  // start > end indicates wrap
  ok(feat?.start > feat?.end, "12b. wrap feature: start > end");
  eq(feat?.start, 4950, "12c. wrap feature start = last segment start");
  eq(feat?.end, 50,     "12d. wrap feature end = first segment end");
}

// ── 12e. Disjoint multi-segment feature is skipped safely ─────────────────
{
  const xml = `<Features><Feature name="split-CDS" type="CDS" directionality="1">` +
    `<Segment range="1-10" />` +
    `<Segment range="21-30" />` +
    `</Feature></Features>`;
  const buf = buildDnaBuffer({ seqTopology: 0x00, seq: "A".repeat(40), featuresXml: xml });
  const res = await parseSnapGeneDna(buf);
  ok(res.ok === true, "12e. disjoint multipart feature: file still imports");
  eq(res.plasmid?.features.length, 0, "12f. disjoint multipart feature is skipped, not flattened");
  ok(
    res.warnings?.some((w) => /disjoint Segment ranges/i.test(w)),
    "12g. disjoint multipart feature emits an explicit warning",
  );
}

// ── 12h. A partially malformed multipart feature is skipped atomically ─────
{
  const xml = `<Features><Feature name="partial-CDS" type="CDS" directionality="1">` +
    `<Segment range="1-10" />` +
    `<Segment range="not-a-range" />` +
    `</Feature></Features>`;
  const buf = buildDnaBuffer({ seqTopology: 0x00, seq: "A".repeat(40), featuresXml: xml });
  const res = await parseSnapGeneDna(buf);
  ok(res.ok === true, "12h. malformed multipart feature: file still imports");
  eq(res.plasmid?.features.length, 0, "12i. importer does not keep only the valid subset");
  ok(
    res.warnings?.some((w) => /invalid Segment; skipping the entire feature/i.test(w)),
    "12j. malformed multipart feature emits an atomic-skip warning",
  );
}

// ── 13. Unknown record type → warning, not error ──────────────────────────
{
  const unknownData = [0x42, 0x43]; // arbitrary
  const buf = buildDnaBuffer({
    seq: "ATCG",
    extraRecords: [{ type: 0xFE, data: unknownData }],
  });
  const res = await parseSnapGeneDna(buf);
  ok(res.ok === true,                           "13a. unknown record: ok=true");
  ok(res.warnings?.some((w) => w.includes("0xfe")), "13b. warning for unknown record type");
}

// ── 14. Known skip records: 0x05 and 0x06 warn with a count, 0x08 is silent ─
{
  const buf = buildDnaBuffer({
    seq: "ATCG",
    extraRecords: [
      { type: 0x05, data: [0x3C, 0x2F, 0x3E] }, // primers
      { type: 0x06, data: [0x3C, 0x2F, 0x3E] }, // notes
      { type: 0x08, data: [0x3C, 0x2F, 0x3E] }, // info
    ],
  });
  const res = await parseSnapGeneDna(buf);
  ok(res.ok === true,                            "14a. known skip records: ok=true");
  eq(res.warnings?.length ?? 0, 2,               "14b. one warning each for the primer and note packets, none for info");
  ok(/^Skipped 1 SnapGene primer packet \(0x05\)/.test(res.warnings?.[0] ?? ""), "14c. primer packet warning counts the packet");
  ok(/^Skipped 1 SnapGene note packet \(0x06\)/.test(res.warnings?.[1] ?? ""),   "14d. note packet warning counts the packet");
}

// ── 15. Empty features XML ────────────────────────────────────────────────
{
  const xml = `<Features nextValidID="1"></Features>`;
  const buf = buildDnaBuffer({ seq: "ATCG", featuresXml: xml });
  const res = await parseSnapGeneDna(buf);
  ok(res.ok === true,                "15a. empty features: ok=true");
  eq(res.plasmid?.features.length, 0, "15b. empty features list");
}

// ── 16. Feature with no Segment — warning, feature skipped ───────────────
{
  const xml = `<Features><Feature name="broken" type="CDS" directionality="1"></Feature></Features>`;
  const buf = buildDnaBuffer({ seq: "A".repeat(100), featuresXml: xml });
  const res = await parseSnapGeneDna(buf);
  ok(res.ok === true,                "16a. feature no-segment: ok=true");
  eq(res.plasmid?.features.length, 0, "16b. feature without Segment is skipped");
  ok(res.warnings?.some((w) => w.includes("no valid Segment")), "16c. warning for missing Segment");
}

// ── 17. Multiple features ─────────────────────────────────────────────────
{
  const xml = `<Features>` +
    `<Feature name="Feat1" type="promoter" directionality="1"><Segment range="1-100" /></Feature>` +
    `<Feature name="Feat2" type="terminator" directionality="2"><Segment range="500-600" /></Feature>` +
    `<Feature name="Feat3" type="CDS" directionality="1"><Segment range="200-400" /></Feature>` +
    `</Features>`;
  const buf = buildDnaBuffer({ seq: "T".repeat(1000), featuresXml: xml });
  const res = await parseSnapGeneDna(buf);
  ok(res.ok === true,                  "17a. multiple features: ok=true");
  eq(res.plasmid?.features.length, 3,  "17b. 3 features parsed");
  eq(res.plasmid?.features[1].type, "terminator", "17c. second feature type");
}

// ── 18. Feature type normalization ───────────────────────────────────────
{
  const xml = `<Features>` +
    `<Feature name="f1" type="misc_RNA" directionality="1"><Segment range="1-10" /></Feature>` +
    `<Feature name="f2" type="CUSTOM_TYPE" directionality="1"><Segment range="11-20" /></Feature>` +
    `</Features>`;
  const buf = buildDnaBuffer({ seq: "A".repeat(50), featuresXml: xml });
  const res = await parseSnapGeneDna(buf);
  eq(res.plasmid?.features[0].type, "misc_feature", "18a. misc_RNA → misc_feature");
  eq(res.plasmid?.features[1].type, "CUSTOM_TYPE",  "18b. unknown type passed through");
}

// ── 19. Corrupt TLV length (overflow) ────────────────────────────────────
{
  const cookiePayload = buildCookiePayload();
  const seqData       = buildSeqRecord(0x00, "ATCG");
  const corruptSize   = 5 + cookiePayload.length + 5 + seqData.length + 5; // last 5 = corrupt TLV header only
  const corruptBuf    = new ArrayBuffer(corruptSize);
  const cdv           = new DataView(corruptBuf);
  let off = 0;
  off = writeTlv(cdv, off, 0x09, cookiePayload);
  off = writeTlv(cdv, off, 0x00, seqData);
  // Write a TLV header claiming 9999 bytes but with no data following.
  cdv.setUint8(off,     0x0A);
  cdv.setUint32(off + 1, 9999, false);
  const res = await parseSnapGeneDna(corruptBuf);
  eq(res.ok, false,                         "19a. corrupt TLV length → error");
  ok(res.partial?.sequence !== undefined,   "19b. partial result contains sequence");
}

// ── 20. defaultName fallback ──────────────────────────────────────────────
{
  const buf = buildDnaBuffer({ seq: "ATCG" });
  const res = await parseSnapGeneDna(buf);
  eq(res.plasmid?.name, "Imported",   "20a. default name is 'Imported'");

  const res2 = await parseSnapGeneDna(buf, { defaultName: "MyPlasmid" });
  eq(res2.plasmid?.name, "MyPlasmid", "20b. custom defaultName used");
}

// ── 21. Lowercase sequence is upcased ────────────────────────────────────
{
  const buf = buildDnaBuffer({ seq: "atcgatcg" });
  const res = await parseSnapGeneDna(buf);
  eq(res.plasmid?.sequence, "ATCGATCG", "21. sequence is uppercased");
}

// ────────────────────────────────────────────────────────────────────────────
// Q/V qualifier tests (22–26)
// ────────────────────────────────────────────────────────────────────────────
console.log("\n--- Q/V qualifier tests ---\n");

// ── 22. standard_name overrides bare name attribute ──────────────────────
{
  const xml = `<Features>` +
    `<Feature name="RawName" type="CDS" directionality="1">` +
    `<Segment range="1-100" />` +
    `<Q name="standard_name"><V text="Better Name" /></Q>` +
    `</Feature></Features>`;
  const buf = buildDnaBuffer({ seq: "A".repeat(200), featuresXml: xml });
  const res = await parseSnapGeneDna(buf);
  ok(res.ok === true,                              "22a. standard_name: ok=true");
  eq(res.plasmid?.features[0].name, "Better Name", "22b. standard_name overrides bare name");
}

// ── 23. standard_name wins over label when both present ──────────────────
{
  const xml = `<Features>` +
    `<Feature name="Raw" type="CDS" directionality="1">` +
    `<Segment range="1-100" />` +
    `<Q name="label"><V text="LabelName" /></Q>` +
    `<Q name="standard_name"><V text="StdName" /></Q>` +
    `</Feature></Features>`;
  const buf = buildDnaBuffer({ seq: "A".repeat(200), featuresXml: xml });
  const res = await parseSnapGeneDna(buf);
  eq(res.plasmid?.features[0].name, "StdName", "23. standard_name takes priority over label");
}

// ── 24. label qualifier falls back when standard_name absent ─────────────
{
  const xml = `<Features>` +
    `<Feature name="Raw" type="CDS" directionality="1">` +
    `<Segment range="1-100" />` +
    `<Q name="label"><V text="LabelOnly" /></Q>` +
    `</Feature></Features>`;
  const buf = buildDnaBuffer({ seq: "A".repeat(200), featuresXml: xml });
  const res = await parseSnapGeneDna(buf);
  eq(res.plasmid?.features[0].name, "LabelOnly", "24. label qualifier used as fallback name");
}

// ── 25. note qualifier populates feature.notes ────────────────────────────
{
  const xml = `<Features>` +
    `<Feature name="AmpR" type="CDS" directionality="1">` +
    `<Segment range="1-100" />` +
    `<Q name="note"><V text="confers ampicillin resistance" /></Q>` +
    `</Feature></Features>`;
  const buf = buildDnaBuffer({ seq: "A".repeat(200), featuresXml: xml });
  const res = await parseSnapGeneDna(buf);
  eq(res.plasmid?.features[0].notes, "confers ampicillin resistance", "25. note qualifier → feature.notes");
}

// ── 26. Multiple Q elements all collected; Q with no V is ignored ─────────
{
  const xml = `<Features>` +
    `<Feature name="Raw" type="CDS" directionality="1">` +
    `<Segment range="1-100" />` +
    `<Q name="standard_name"><V text="GoodName" /></Q>` +
    `<Q name="note"><V text="a note" /></Q>` +
    `<Q name="empty_q"></Q>` +
    `</Feature></Features>`;
  const buf = buildDnaBuffer({ seq: "A".repeat(200), featuresXml: xml });
  const res = await parseSnapGeneDna(buf);
  ok(res.ok === true,                             "26a. multiple Q + empty Q: ok=true");
  eq(res.plasmid?.features[0].name, "GoodName",  "26b. standard_name collected from multi-Q");
  eq(res.plasmid?.features[0].notes, "a note",   "26c. note collected from multi-Q");
  eq(res.plasmid?.features.length, 1,             "26d. empty Q does not crash; feature present");
}

// ── 26e. Regex path handles Q/V correctly ────────────────────────────────
// Force the regex path by making the XML malformed enough that DOMParser
// would reject it, but Node doesn't have DOMParser so it always uses regex.
// (In Node the regex parser is always used — this confirms that path works.)
{
  const xml = `<Features>` +
    `<Feature name="RegexTest" type="CDS" directionality="1">` +
    `<Segment range="50-150" />` +
    `<Q name="standard_name"><V text="RegexBetterName" /></Q>` +
    `<Q name="note"><V text="regex note" /></Q>` +
    `</Feature></Features>`;
  const buf = buildDnaBuffer({ seq: "T".repeat(300), featuresXml: xml });
  const res = await parseSnapGeneDna(buf);
  eq(res.plasmid?.features[0].name, "RegexBetterName", "26e. regex path: standard_name override");
  eq(res.plasmid?.features[0].notes, "regex note",     "26f. regex path: note qualifier");
}

// ────────────────────────────────────────────────────────────────────────────
// Gzip-compressed 0x0A records (27–29)
// ────────────────────────────────────────────────────────────────────────────
console.log("\n--- Gzip 0x0A record tests ---\n");

// ── 27. Gzipped 0x0A record decompresses and parses correctly ─────────────
{
  const xml = `<Features><Feature name="GzipTest" type="CDS" directionality="1"><Segment range="1-100" /></Feature></Features>`;
  const buf = buildDnaBuffer({ seq: "A".repeat(200), featuresXml: xml, gzipFeatures: true });
  const res = await parseSnapGeneDna(buf);
  ok(res.ok === true,                              "27a. gzipped 0x0A: ok=true");
  eq(res.plasmid?.features.length, 1,              "27b. gzipped 0x0A: one feature parsed");
  eq(res.plasmid?.features[0].name, "GzipTest",   "27c. gzipped 0x0A: feature name correct");
  eq(res.plasmid?.features[0].type, "CDS",         "27d. gzipped 0x0A: feature type correct");
  eq(res.plasmid?.features[0].start, 1,            "27e. gzipped 0x0A: feature start=1");
  eq(res.plasmid?.features[0].end, 100,            "27f. gzipped 0x0A: feature end=100");
  ok(res.warnings?.length === 0,                   "27g. gzipped 0x0A: no warnings");
}

// ── 28. Invalid gzip data fails closed and is never raw-decoded as XML ─────
{
  // Start with 0x1f 0x8b (gzip magic) but follow with random non-gzip bytes
  const fakeGzip = [0x1f, 0x8b, 0x00, 0x00, 0xDE, 0xAD, 0xBE, 0xEF];
  const buf = buildDnaBuffer({
    seq: "A".repeat(200),
    extraRecords: [],
    featuresXml: null,
  });
  // Build manually with the fake-gzip features record
  const cookiePayload = buildCookiePayload();
  const seqData = buildSeqRecord(0x00, "A".repeat(200));
  const totalSize = 5 + cookiePayload.length + 5 + seqData.length + 5 + fakeGzip.length;
  const manualBuf = new ArrayBuffer(totalSize);
  const mdv = new DataView(manualBuf);
  let off = 0;
  off = writeTlv(mdv, off, 0x09, cookiePayload);
  off = writeTlv(mdv, off, 0x00, seqData);
  off = writeTlv(mdv, off, 0x0A, fakeGzip);
  const res = await parseSnapGeneDna(manualBuf);
  eq(res.ok, false, "28a. invalid gzip data: import fails closed");
  eq(res.code, "INVALID_GZIP", "28b. invalid gzip has a structured error code");
  ok(!res.error?.includes("raw decoder"), "28c. invalid gzip is not decoded as raw UTF-8");
}

// ── 29. Q/V qualifiers work inside gzip-compressed record ──
{
  const xml = `<Features>` +
    `<Feature name="RawGz" type="CDS" directionality="1">` +
    `<Segment range="10-200" />` +
    `<Q name="standard_name"><V text="GzipQVName" /></Q>` +
    `<Q name="note"><V text="gzip qualifier note" /></Q>` +
    `</Feature></Features>`;
  const buf = buildDnaBuffer({ seq: "A".repeat(300), featuresXml: xml, gzipFeatures: true });
  const res = await parseSnapGeneDna(buf);
  ok(res.ok === true,                                 "29a. gzip + Q/V: ok=true");
  eq(res.plasmid?.features[0].name, "GzipQVName",    "29b. gzip + Q/V: standard_name override");
  eq(res.plasmid?.features[0].notes, "gzip qualifier note", "29c. gzip + Q/V: note qualifier");
  eq(res.plasmid?.features[0].start, 10,              "29d. gzip + Q/V: start correct");
}

// ────────────────────────────────────────────────────────────────────────────
// Resource budgets and duplicate feature records (30–39)
// ────────────────────────────────────────────────────────────────────────────
console.log("\n--- Resource-budget and duplicate-record tests ---\n");

{
  const buf = buildDnaBuffer({ seq: "ACGTACGT" });
  const res = await parseSnapGeneDna(buf, { limits: { maxInputBytes: buf.byteLength - 1 } });
  eq(res.code, "INPUT_LIMIT_EXCEEDED", "30. input byte budget fails before parsing");
}

{
  const buf = buildDnaBuffer({
    seq: "ACGT",
    extraRecords: [{ type: 0x77, data: [1] }],
  });
  const res = await parseSnapGeneDna(buf, { limits: { maxTlvRecords: 1 } });
  eq(res.code, "TLV_LIMIT_EXCEEDED", "31. TLV record-count budget is enforced");
}

{
  const buf = buildDnaBuffer({ seq: "ACGTACGTACGT" });
  const res = await parseSnapGeneDna(buf, { limits: { maxRecordBytes: 8 } });
  eq(res.code, "RECORD_LIMIT_EXCEEDED", "32. per-record byte budget is enforced");
}

{
  const buf = buildDnaBuffer({ seq: "ACGTACGT" });
  const res = await parseSnapGeneDna(buf, { limits: { maxDnaBases: 4 } });
  eq(res.code, "DNA_LIMIT_EXCEEDED", "33. DNA base budget is enforced before decoding");
}

{
  const xml = `<Features><Feature name="TooMuchXml" type="CDS"><Segment range="1-4" /></Feature></Features>`;
  const buf = buildDnaBuffer({ seq: "ACGT", featuresXml: xml });
  const res = await parseSnapGeneDna(buf, { limits: { maxFeatureXmlBytes: 32 } });
  eq(res.code, "FEATURE_XML_LIMIT_EXCEEDED", "34. combined feature XML byte budget is enforced");
}

{
  const xml = `<Features><Feature name="Compressed" type="CDS"><Segment range="1-4" /></Feature></Features>`;
  const buf = buildDnaBuffer({ seq: "ACGT", featuresXml: xml, gzipFeatures: true });
  const res = await parseSnapGeneDna(buf, { limits: { maxCompressedFeatureBytes: 8 } });
  eq(res.code, "RECORD_LIMIT_EXCEEDED", "34b. compressed feature-record byte budget is enforced");
}

{
  const xml = `<Features>${" ".repeat(8_000)}</Features>`;
  const buf = buildDnaBuffer({ seq: "ACGT", featuresXml: xml, gzipFeatures: true });
  const res = await parseSnapGeneDna(buf, {
    limits: {
      maxExpandedFeatureXmlBytes: 256,
      maxCompressionRatio: 10_000,
    },
  });
  eq(res.code, "FEATURE_XML_LIMIT_EXCEEDED", "35. gzip expansion stops at the expanded-byte budget");
}

{
  const xml = `<Features>${"A".repeat(12_000)}</Features>`;
  const buf = buildDnaBuffer({ seq: "ACGT", featuresXml: xml, gzipFeatures: true });
  const res = await parseSnapGeneDna(buf, {
    limits: {
      maxExpandedFeatureXmlBytes: 20_000,
      maxFeatureXmlBytes: 20_000,
      maxCompressionRatio: 5,
    },
  });
  eq(res.code, "COMPRESSION_RATIO_EXCEEDED", "36. small high-ratio gzip fixture is rejected while streaming");
}

{
  const feature = (name, start) => `<Feature name="${name}" type="CDS"><Segment range="${start}-${start}" /></Feature>`;
  const xml = `<Features>${feature("A", 1)}${feature("B", 2)}${feature("C", 3)}</Features>`;
  const buf = buildDnaBuffer({ seq: "ACGT", featuresXml: xml });
  const res = await parseSnapGeneDna(buf, { limits: { maxFeatureCount: 2 } });
  eq(res.code, "FEATURE_COUNT_LIMIT_EXCEEDED", "37. XML feature-count budget is enforced before DOM construction");
}

{
  const firstXml = `<Features><Feature name="First" type="CDS"><Segment range="1-2" /></Feature></Features>`;
  const secondXml = `<Features><Feature name="Second" type="promoter"><Segment range="3-4" /></Feature></Features>`;
  const buf = buildDnaBuffer({
    seq: "ACGT",
    featuresXml: firstXml,
    extraRecords: [{ type: 0x0A, data: buildFeaturesRecord(secondXml) }],
  });
  const res = await parseSnapGeneDna(buf);
  ok(res.ok, "38a. multiple bounded feature records import successfully");
  eq(res.plasmid?.features.map((feature) => feature.name), ["First", "Second"], "38b. duplicate feature records aggregate rather than overwrite");
}

{
  const nested = `<Features><A><B><C><D></D></C></B></A></Features>`;
  const buf = buildDnaBuffer({ seq: "ACGT", featuresXml: nested });
  const res = await parseSnapGeneDna(buf, { limits: { maxXmlNestingDepth: 3 } });
  eq(res.code, "XML_NESTING_LIMIT_EXCEEDED", "39. XML nesting budget is enforced");
}

{
  const xml = `<!DOCTYPE Features [<!ENTITY x "boom">]><Features></Features>`;
  const buf = buildDnaBuffer({ seq: "ACGT", featuresXml: xml });
  const res = await parseSnapGeneDna(buf);
  eq(res.code, "UNSAFE_XML", "40. DTD/entity declarations are rejected");
}

// ── 41. Regex fallback decodes XML entities and quote variants ────────────
{
  const xml = `<Features><Feature name="bare O'Brien &amp; β" type="CDS">` +
    `<Segment range="1-4" color="#ab&amp;cd" />` +
    `<Q name="standard_name"><V text="Label &amp; &quot;quoted&quot;" /></Q>` +
    `<Q name="note"><V text="writer&apos;s note" /></Q>` +
    `</Feature></Features>`;
  const buf = buildDnaBuffer({ seq: "ACGT", featuresXml: xml });
  const res = await parseSnapGeneDna(buf);
  ok(res.ok, "41a. entity fixture parses");
  eq(res.plasmid?.features[0].name, 'Label & "quoted"', "41b. regex fallback decodes feature Q entities");
  eq(res.plasmid?.features[0].notes, "writer's note", "41c. regex fallback decodes apostrophe entity");
  eq(res.plasmid?.features[0].color, "#ab&cd", "41d. regex fallback decodes Segment entities");
}

// ── 42. Repeated/unmodelled Q values are retained, not overwritten ───────
{
  const xml = `<Features><Feature name="repeat" type="misc_feature">` +
    `<Segment range="1-4" />` +
    `<Q name="note"><V text="first note" /></Q>` +
    `<Q name="note"><V text="second note" /></Q>` +
    `<Q name="db_xref"><V text="DB:one" /></Q>` +
    `<Q name="db_xref"><V text="DB:two" /></Q>` +
    `</Feature></Features>`;
  const buf = buildDnaBuffer({ seq: "ACGT", featuresXml: xml });
  const res = await parseSnapGeneDna(buf);
  ok(res.ok, "42a. repeated Q fixture parses");
  const notes = res.plasmid?.features[0].notes ?? "";
  ok(notes.startsWith("first note"), "42b. first note remains visible");
  ok(notes.includes('"second note"'), "42c. repeated note is retained as metadata");
  ok(notes.includes('"DB:one"') && notes.includes('"DB:two"'), "42d. repeated unmodelled Q values are retained");
  eq(res.plasmid?.features[0].source, "imported", "42e. SnapGene feature provenance is explicit");
}

// ── 43. Unsafe XML coordinates fail closed as invalid ranges ─────────────
{
  const xml = `<Features><Feature name="huge" type="CDS"><Segment range="999999999999999999999-999999999999999999999" /></Feature></Features>`;
  const buf = buildDnaBuffer({ seq: "ACGT", featuresXml: xml });
  const res = await parseSnapGeneDna(buf);
  ok(res.ok, "43a. unsafe coordinate record remains recoverable");
  eq(res.plasmid?.features.length, 0, "43b. unsafe coordinate is not admitted to the model");
  ok(res.warnings?.some((warning) => /Invalid Segment range values/.test(warning)), "43c. unsafe coordinate emits a specific warning");
}

// ── Summary ────────────────────────────────────────────────────────────────
console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
