/**
 * ab1.ts — ABIF (Applied Biosystems Information File) binary parser.
 *
 * Parses Sanger sequencing trace files (.ab1 / .abi).
 * Pure module — no DOM, no Obsidian imports.
 *
 * ABIF format overview:
 *   Bytes 0-3:  "ABIF" magic signature
 *   Bytes 4-5:  Int16 version (typically 101)
 *   Bytes 6+:   Root directory entry (tells us num entries + offset)
 *   Each directory entry: 28 bytes, big-endian throughout
 *
 * Key tag name/number pairs:
 *   DATA 9–12   Fluorescence traces (Int16 arrays, one per channel)
 *   PBAS 2      Base calls (ASCII string)
 *   PLOC 2      Peak positions (Int16 or Int32 array, one per base)
 *   PCON 2      Phred quality scores (unsigned BYTE array, one per base)
 *   SMPL 1      Sample name (Pascal string: first byte = length)
 */

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

import { createHash } from "crypto";

export interface Ab1ParseResult {
  /** Canonical analyzed signal, independent of calls, qualities and sample labels. */
  signalFingerprint?: string;
  ok: boolean;
  sampleName: string;
  /** Map from channel base letter (A/C/G/T) → { base, values: Int16 trace }. */
  channels: Map<string, { base: string; values: number[] }>;
  baseCalls: { base: string; peakPosition: number; quality: number }[];
  traceLength: number;
  errors: string[];
  warnings: string[];
  /** True when this trace was synthesized from base calls (idealized Gaussian
   *  peaks) instead of decoded from measured .ab1 fluorescence. */
  synthesized?: boolean;
  /** Damaged analyzed payloads may be displayed, but supply no quality evidence. */
  untrusted?: boolean;
}

/**
 * Allocation-relevant counts declared by an ABIF directory. This inspection
 * is deliberately separate from parseAb1(): callers such as the HTTP bridge
 * can reject hostile claims before the parser materializes strings or arrays.
 */
export interface Ab1AllocationClaims {
  isAbif: boolean;
  directoryBoundsValid: boolean;
  directoryEntryCount: number;
  dataChannels: Array<{ tagNumber: number; sampleCount: number }>;
  baseCallCount: number;
  peakPositionCount: number;
  qualityScoreCount: number;
  sampleNameElementCount: number;
}

// ────────────────────────────────────────────────────────────────────────────
// ABIF element type codes
// ────────────────────────────────────────────────────────────────────────────

/** ABIF element type → bytes per element. */
const ELEM_SIZE: Record<number, number> = {
  1:  1,  // byte
  2:  1,  // char
  3:  2,  // word (unsigned)
  4:  2,  // short (signed Int16)
  5:  4,  // long (signed Int32)
  6:  4,  // float
  7:  8,  // double
  10: 1,  // date (4 bytes total — handled specially)
  11: 1,  // time (4 bytes total — handled specially)
  18: 1,  // pascal string (length byte + chars)
  19: 1,  // c-string (null terminated)
};

// ────────────────────────────────────────────────────────────────────────────
// Directory entry reader
// ────────────────────────────────────────────────────────────────────────────

interface DirEntry {
  tagName: string;  // 4-char ASCII tag
  tagNum: number;   // Int32
  elemType: number; // Int16
  elemSize: number; // Int16
  numElems: number; // Int32
  dataSize: number; // Int32
  dataOffset: number; // Int32 (absolute offset into file; inline if dataSize ≤ 4)
  isInline: boolean;
}

/**
 * Parse one 28-byte directory entry starting at `offset`.
 * Returns null if the buffer is too short.
 */
function parseDirEntry(dv: DataView, offset: number): DirEntry | null {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset + 28 > dv.byteLength) return null;

  // Tag name: 4 bytes ASCII
  let tagName = "";
  for (let i = 0; i < 4; i++) {
    tagName += String.fromCharCode(dv.getUint8(offset + i));
  }

  const tagNum   = dv.getInt32(offset + 4,  false);
  const elemType = dv.getInt16(offset + 8,  false);
  const elemSize = dv.getInt16(offset + 10, false);
  const numElems = dv.getInt32(offset + 12, false);
  const dataSize = dv.getInt32(offset + 16, false);
  const rawOffset = dv.getInt32(offset + 20, false);

  // Per spec: if dataSize ≤ 4, data is stored inline in the offset field.
  const isInline  = dataSize <= 4;
  // For inline data the offset field stores the data itself, MSB-justified.
  const dataOffset = isInline ? (offset + 20) : rawOffset;

  return { tagName, tagNum, elemType, elemSize, numElems, dataSize, dataOffset, isInline };
}

// Shared structural reader; callers at a security boundary must additionally
// validate types, declared sizes, payload ranges, overlaps and resource caps.
export { parseDirEntry as readAb1DirectoryEntry };

function allocationCount(entry: DirEntry | undefined): number {
  return entry && entry.numElems > 0 ? entry.numElems : 0;
}

/**
 * Read only the ABIF header and allocation-relevant directory metadata.
 *
 * The function never reads tag payloads and retains only the eight entries
 * parseAb1 can turn into large in-memory values. Duplicate tags follow the
 * parser's last-entry-wins behavior. Invalid/truncated ABIF structures are
 * reported through the flags and left for parseAb1() to diagnose normally.
 */
export function inspectAb1AllocationClaims(buffer: ArrayBuffer): Ab1AllocationClaims {
  const claims: Ab1AllocationClaims = {
    isAbif: false,
    directoryBoundsValid: false,
    directoryEntryCount: 0,
    dataChannels: [],
    baseCallCount: 0,
    peakPositionCount: 0,
    qualityScoreCount: 0,
    sampleNameElementCount: 0,
  };
  if (buffer.byteLength < 34) return claims;

  const dv = new DataView(buffer);
  if (
    dv.getUint8(0) !== 0x41 ||
    dv.getUint8(1) !== 0x42 ||
    dv.getUint8(2) !== 0x49 ||
    dv.getUint8(3) !== 0x46
  ) {
    return claims;
  }
  claims.isAbif = true;

  const rawDirectoryEntryCount = dv.getInt32(6 + 12, false);
  const directoryOffset = dv.getInt32(6 + 20, false);
  claims.directoryEntryCount = Math.max(0, rawDirectoryEntryCount);
  if (
    rawDirectoryEntryCount < 0 ||
    directoryOffset < 0 ||
    directoryOffset > buffer.byteLength ||
    rawDirectoryEntryCount > Math.floor((buffer.byteLength - directoryOffset) / 28)
  ) {
    return claims;
  }
  claims.directoryBoundsValid = true;

  const relevant = new Map<string, DirEntry>();
  for (let index = 0; index < rawDirectoryEntryCount; index++) {
    const entry = parseDirEntry(dv, directoryOffset + index * 28);
    if (!entry) break;
    const key = `${entry.tagName.replace(/\0/g, "")}:${entry.tagNum}`;
    if (
      key === "DATA:9" ||
      key === "DATA:10" ||
      key === "DATA:11" ||
      key === "DATA:12" ||
      key === "PBAS:2" ||
      key === "PLOC:2" ||
      key === "PCON:2" ||
      key === "SMPL:1"
    ) {
      relevant.set(key, entry);
    }
  }

  for (const tagNumber of [9, 10, 11, 12]) {
    const entry = relevant.get(`DATA:${tagNumber}`);
    if (entry) {
      claims.dataChannels.push({
        tagNumber,
        sampleCount: allocationCount(entry),
      });
    }
  }
  claims.baseCallCount = allocationCount(relevant.get("PBAS:2"));
  claims.peakPositionCount = allocationCount(relevant.get("PLOC:2"));
  claims.qualityScoreCount = allocationCount(relevant.get("PCON:2"));
  claims.sampleNameElementCount = allocationCount(relevant.get("SMPL:1"));
  return claims;
}

// ────────────────────────────────────────────────────────────────────────────
// Value extractors
// ────────────────────────────────────────────────────────────────────────────

/** Read an array of signed Int16 values from `offset` in `dv`. */
function* readInt16ArraySteps(dv: DataView, offset: number, count: number): Generator<void, number[], unknown> {
  const out: number[] = [];
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(count) || count <= 0) {
    return out;
  }
  for (let i = 0; i < count; i++) {
    const pos = offset + i * 2;
    if (pos + 2 > dv.byteLength) break;
    out.push(dv.getInt16(pos, false));
    if (i > 0 && i % 8192 === 0) yield;
  }
  return out;
}

/** Read an array of unsigned 16-bit ABIF `word` values. */
function readUint16Array(dv: DataView, offset: number, count: number): number[] {
  const out: number[] = [];
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(count) || count <= 0) {
    return out;
  }
  for (let i = 0; i < count; i++) {
    const pos = offset + i * 2;
    if (pos + 2 > dv.byteLength) break;
    out.push(dv.getUint16(pos, false));
  }
  return out;
}

/** Read an array of unsigned BYTE values from `offset` in `dv`. */
function readUint8Array(dv: DataView, offset: number, count: number): number[] {
  const out: number[] = [];
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(count) || count <= 0) {
    return out;
  }
  for (let i = 0; i < count; i++) {
    const pos = offset + i;
    if (pos >= dv.byteLength) break;
    out.push(dv.getUint8(pos));
  }
  return out;
}

/** Read an array of signed Int32 values. */
function readInt32Array(dv: DataView, offset: number, count: number): number[] {
  const out: number[] = [];
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(count) || count <= 0) {
    return out;
  }
  for (let i = 0; i < count; i++) {
    const pos = offset + i * 4;
    if (pos + 4 > dv.byteLength) break;
    out.push(dv.getInt32(pos, false));
  }
  return out;
}

/** Read ASCII string of `length` bytes from `offset`. */
function readAsciiString(dv: DataView, offset: number, length: number): string {
  let s = "";
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length <= 0) {
    return s;
  }
  for (let i = 0; i < length; i++) {
    const pos = offset + i;
    if (pos >= dv.byteLength) break;
    const c = dv.getUint8(pos);
    if (c === 0) break;  // null terminator
    s += String.fromCharCode(c);
  }
  return s;
}

/**
 * Decode a Pascal string: first byte = string length, then that many ASCII chars.
 * Returns the string content (without the length byte).
 */
function decodePascalString(dv: DataView, offset: number, maxBytes: number): string {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset >= dv.byteLength ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes <= 0
  ) return "";
  const strLen = dv.getUint8(offset);
  const available = Math.min(strLen, maxBytes - 1, dv.byteLength - offset - 1);
  if (available <= 0) return "";
  return readAsciiString(dv, offset + 1, available);
}

/** Prefix marking ABIF CMNT:1 records that declare synthetic trace provenance. */
export const SYNTHETIC_AB1_COMMENT_PREFIX = "molbio:synthetic-";

/** Canonical CMNT:1 provenance marker emitted for synthetic demonstration traces. */
export const SYNTHETIC_AB1_COMMENT = "molbio:synthetic-demonstration-trace";

/**
 * Decode an ABIF comment directory entry from a bounded byte slice using its
 * declared byte size (`dataSize`) rather than `numElems`.
 */
export function decodeAb1CommentEntry(
  dv: DataView,
  entry: Pick<DirEntry, "elemType" | "dataSize" | "dataOffset">,
): string {
  if (
    !Number.isSafeInteger(entry.dataSize) ||
    entry.dataSize <= 0 ||
    !Number.isSafeInteger(entry.dataOffset) ||
    entry.dataOffset < 0 ||
    entry.dataOffset >= dv.byteLength
  ) {
    return "";
  }
  const inspectLen = Math.min(entry.dataSize, dv.byteLength - entry.dataOffset, 256);
  if (entry.elemType === 18) {
    if (inspectLen < 2) return "";
    const len = Math.min(dv.getUint8(entry.dataOffset), inspectLen - 1, 255);
    return readAsciiString(dv, entry.dataOffset + 1, len);
  }
  if (entry.elemType === 1 || entry.elemType === 2 || entry.elemType === 19) {
    return readAsciiString(dv, entry.dataOffset, inspectLen);
  }
  return "";
}

/** True when a decoded ABIF comment record declares synthetic trace provenance. */
export function isSyntheticAb1CommentEntry(
  dv: DataView,
  entry: Pick<DirEntry, "elemType" | "dataSize" | "dataOffset">,
): boolean {
  return decodeAb1CommentEntry(dv, entry).startsWith(SYNTHETIC_AB1_COMMENT_PREFIX);
}

// ────────────────────────────────────────────────────────────────────────────
// Safety caps
// ────────────────────────────────────────────────────────────────────────────

/**
 * Maximum number of samples to read per DATA channel (OOM guard).
 * 10 M samples ≈ 100× the realistic max for a Sanger read (~100 k samples).
 * A malformed numElems of Int32.MAX (~2.1 B) would allocate ~4 GB; cap it.
 */
const MAX_TRACE_SAMPLES = 10_000_000;
export const MAX_AB1_BYTES = 32 * 1024 * 1024;
const MAX_ALLOCATION_BYTES = 64 * 1024 * 1024;

// ────────────────────────────────────────────────────────────────────────────
// Channel mapping — DATA tag numbers → base letter
// ────────────────────────────────────────────────────────────────────────────

/**
 * DATA 9–12 map to the four fluorescence channels.
 * The ordering depends on the instrument dye set but conventionally:
 *   DATA 9  → Channel 1 (often G)
 *   DATA 10 → Channel 2 (often A)
 *   DATA 11 → Channel 3 (often T)
 *   DATA 12 → Channel 4 (often C)
 * FWO_:1 declares the actual base order. G/A/T/C is only the documented
 * fallback for files that omit or corrupt that metadata.
 */
const FALLBACK_DYE_ORDER = ["G", "A", "T", "C"] as const;

function resolveDyeOrder(
  dv: DataView,
  dirMap: Map<string, DirEntry>,
  warnings: string[],
  damage: (message: string) => void,
): readonly string[] {
  const entry = dirMap.get("FWO_:1");
  if (!entry) {
    warnings.push(
      "Missing FWO_:1 dye-order tag; falling back to conventional G/A/T/C channel order",
    );
    return FALLBACK_DYE_ORDER;
  }

  const raw = readAsciiString(
    dv,
    entry.dataOffset,
    Math.min(4, Math.max(0, entry.numElems)),
  ).toUpperCase();
  if (entry.elemType === 2 && entry.elemSize === 1 && entry.numElems === 4 && entry.dataSize === 4
    && raw.length === 4 && /^[ACGT]{4}$/.test(raw) && new Set(raw).size === 4) {
    return [...raw];
  }

  damage(
    `Invalid FWO_:1 dye order "${raw || "(empty)"}"; falling back to conventional G/A/T/C channel order`,
  );
  return FALLBACK_DYE_ORDER;
}

// ────────────────────────────────────────────────────────────────────────────
// Public parser
// ────────────────────────────────────────────────────────────────────────────

/**
 * Parse an ABIF binary buffer and return structured trace data.
 * All errors from individual tag reads are collected as warnings — partial
 * results are valid. Only fundamental format errors set ok=false.
 */
function* parseAb1Steps(buffer: ArrayBuffer): Generator<void, Ab1ParseResult, unknown> {
  const errors: string[] = [];
  const warnings: string[] = [];

  const result: Ab1ParseResult = {
    ok: false,
    sampleName: "",
    channels: new Map(),
    baseCalls: [],
    traceLength: 0,
    errors,
    warnings,
  };

  // The public contract is deliberately total: malformed binary metadata must
  // become diagnostics, never an uncaught DataView RangeError.
  try {
  if (buffer.byteLength > MAX_AB1_BYTES) {
    errors.push("Trace is too large to import (32 MB limit).");
    return result;
  }
  // ── 1. Minimum header check ──────────────────────────────────────────────
  // ABIF header: 4 (magic) + 2 (version) + 28 (root entry) = 34 bytes minimum.
  // Real files are always much larger, but synthetic test buffers may be small.
  if (buffer.byteLength < 34) {
    errors.push(`Buffer too short: ${buffer.byteLength} bytes (minimum 34 required for ABIF header)`);
    return result;
  }

  const dv = new DataView(buffer);

  // ── 2. Magic "ABIF" check ────────────────────────────────────────────────

  // UTF-8 BOM detection — first 3 bytes 0xEF 0xBB 0xBF appear as "ï»¿"
  // in Latin-1, producing a confusing "invalid magic" message. Give a
  // user-actionable hint instead.
  if (
    dv.getUint8(0) === 0xef &&
    dv.getUint8(1) === 0xbb &&
    dv.getUint8(2) === 0xbf
  ) {
    errors.push(
      "This file starts with a UTF-8 BOM (byte-order mark), so it is not a raw ABIF trace; a text editor probably re-saved it. Use the original .ab1 file, or strip the first 3 bytes.",
    );
    return result;
  }

  const magic = readAsciiString(dv, 0, 4);
  if (magic !== "ABIF") {
    errors.push(`Invalid ABIF magic: expected "ABIF", got "${magic}"`);
    return result;
  }

  // ── 3. Version ───────────────────────────────────────────────────────────
  const version = dv.getInt16(4, false);
  if (version < 100 || version > 200) {
    warnings.push(`Unexpected ABIF version ${version} (expected ~101)`);
  }

  // ── 4. Root directory entry at bytes 6–33 ───────────────────────────────
  // Root entry is a directory entry itself, telling us numDirEntries + offset.
  // We read numElems and the raw dataOffset field directly, bypassing the
  // inline-data shortcut (which would corrupt the offset when numElems is 0).
  if (6 + 28 > buffer.byteLength) {
    errors.push("Cannot parse root directory entry at offset 6: buffer too small");
    return result;
  }
  const numDirEntries = dv.getInt32(6 + 12, false); // numElems at root+12
  const dirOffset     = dv.getInt32(6 + 20, false); // dataOffset at root+20 (always raw)

  // Implausibly large directory count — hallmark of a byte-swapped file
  // or a non-ABIF binary. Real Sanger .ab1 files have at most a few hundred
  // directory entries. Report this before the bounds check so the user gets
  // an actionable message rather than a raw offset/count dump.
  if (numDirEntries > 1_000_000) {
    errors.push(
      `Directory entry count (${numDirEntries}) is implausibly large — ` +
      `this file may be byte-swapped or not an ABIF binary.`,
    );
    return result;
  }

  if (numDirEntries < 0 || dirOffset < 0) {
    errors.push(
      `Invalid directory metadata: offset=${dirOffset}, entries=${numDirEntries}; values must be non-negative`,
    );
    return result;
  }

  if (
    dirOffset > buffer.byteLength ||
    numDirEntries > Math.floor((buffer.byteLength - dirOffset) / 28)
  ) {
    errors.push(
      `Directory extends beyond buffer: offset=${dirOffset}, ` +
      `entries=${numDirEntries}, file=${buffer.byteLength}`,
    );
    return result;
  }

  // ── 5. Parse all directory entries into a lookup map ────────────────────
  // Map key: "TAGNAME:tagNum"
  if (numDirEntries * 256 > MAX_ALLOCATION_BYTES) {
    errors.push("The file is larger than MolBio reads.");
    return result;
  }
  const dirMap = new Map<string, DirEntry>();
  const cmntEntries: DirEntry[] = [];
  const damage = (message: string): void => {
    result.untrusted = true;
    warnings.push(message);
  };
  if (dirOffset < 34 || ![1023, 1028].includes(dv.getUint16(14))
    || dv.getUint16(16) !== 28 || dv.getInt32(22) !== numDirEntries * 28) {
    damage("Invalid ABIF root directory type, width, size or offset");
  }
  for (let i = 0; i < numDirEntries; i++) {
    const entry = parseDirEntry(dv, dirOffset + i * 28);
    if (!entry) {
      warnings.push(`Could not parse directory entry ${i}`);
      continue;
    }
    const key = `${entry.tagName.replace(/\0/g, "")}:${entry.tagNum}`;
    if (key === "CMNT:1") cmntEntries.push(entry);
    if (dirMap.has(key) && /^(FWO_:1|CMNT:1|DATA:(9|10|11|12)|(PBAS|PLOC|PCON):2)$/.test(key)) {
      damage(`Duplicate analyzed payload ${key}`);
    }
    dirMap.set(key, entry);
    if (i > 0 && i % 512 === 0) yield;
  }

  // Budget selected payloads before decoding any, including overlapping data.
  if ((dirMap.get("PBAS:2")?.numElems ?? 0) > 10_000) {
    errors.push("The trace holds more than 10,000 base calls.");
    return result;
  }
  let allocation = numDirEntries * 256;
  for (const [key, width, cost] of [
    ["DATA:9", 2, 16], ["DATA:10", 2, 16], ["DATA:11", 2, 16], ["DATA:12", 2, 16],
    ["PBAS:2", 1, 128], ["PLOC:2", 2, 16], ["PCON:2", 1, 16], ["SMPL:1", 1, 64],
  ] as const) {
    const entry = dirMap.get(key);
    if (entry && entry.dataOffset >= 0) allocation += cost * Math.max(0,
      Math.min(entry.numElems, Math.floor((buffer.byteLength - entry.dataOffset) / width)));
  }
  if (allocation > MAX_ALLOCATION_BYTES) {
    errors.push("The file is larger than MolBio reads.");
    return result;
  }

  // Check the analyzed entries against all external payloads, including
  // the raw channels and original calls. Inline values live in their own
  // directory entries and occupy no separate range.
  const analyzed: Record<string, number[]> = {
    "PBAS:2": [2], "PCON:2": [1, 2], "PLOC:2": [3, 4, 5],
    "DATA:9": [4], "DATA:10": [4], "DATA:11": [4], "DATA:12": [4],
  };
  for (const [key, types] of Object.entries(analyzed)) {
    const entry = dirMap.get(key);
    if (!entry) continue;
    const { elemType, elemSize, numElems, dataSize, dataOffset, isInline } = entry;
    const width = ELEM_SIZE[elemType];
    if (!types.includes(elemType)) {
      damage(`Unsupported ${key} element type ${elemType}`);
      dirMap.delete(key);
      continue;
    }
    if (elemSize !== width || numElems < 0 || dataSize !== numElems * width || dataOffset < 0
      || dataOffset + dataSize > dv.byteLength) {
      damage(`Invalid ${key} element width, count, size or payload range`);
    }
    if (!isInline) {
      const end = dataOffset + dataSize;
      if (dataOffset < 34 || (dataOffset < dirOffset + numDirEntries * 28 && end > dirOffset)) {
        damage(`${key} overlaps the ABIF header or directory`);
      }
      for (const [otherKey, other] of dirMap) {
        if (other === entry || other.isInline || other.dataOffset < 0) continue;
        if (dataOffset < other.dataOffset + other.dataSize && end > other.dataOffset) {
          damage(`${key} payload overlaps ${otherKey}`);
          break;
        }
      }
    }
    // Keep partial traces viewable without reading beyond the declared
    // payload, even if a damaged inline count points past its four bytes.
    if (key.startsWith("DATA") && numElems > MAX_TRACE_SAMPLES) {
      damage(`DATA ${entry.tagNum} numElems ${numElems} exceeds cap (${MAX_TRACE_SAMPLES})`);
    }
    entry.numElems = Math.min(numElems, Math.max(0, Math.floor(dataSize / width)));
  }

  // ── 6. Extract DATA 9–12 (fluorescence trace channels) ──────────────────
  let maxTraceLen = 0;
  const dyeOrder = resolveDyeOrder(dv, dirMap, warnings, damage);
  for (let channelIndex = 0; channelIndex < 4; channelIndex++) {
    const tagNum = channelIndex + 9;
    const base = dyeOrder[channelIndex];
    const key = `DATA:${tagNum}`;
    const entry = dirMap.get(key);
    if (!entry) {
      warnings.push(`Missing DATA tag ${tagNum} (channel ${base})`);
      continue;
    }
    try {
      // OOM guard: cap numElems at MAX_TRACE_SAMPLES before allocation.
      let readCount = entry.numElems;
      if (readCount < 0 || entry.dataOffset < 0) {
        warnings.push(
          `DATA ${tagNum} has invalid offset/count metadata ` +
          `(offset=${entry.dataOffset}, numElems=${readCount}); skipping channel ${base}`,
        );
        continue;
      }
      if (readCount > MAX_TRACE_SAMPLES) {
        warnings.push(
          `DATA ${tagNum} numElems ${readCount} exceeds cap (${MAX_TRACE_SAMPLES}); ` +
          `capping to prevent OOM — file may be corrupted`,
        );
        readCount = MAX_TRACE_SAMPLES;
      }
      const values = yield* readInt16ArraySteps(dv, entry.dataOffset, readCount);
      if (values.length > 0) {
        result.channels.set(base, { base, values });
        maxTraceLen = Math.max(maxTraceLen, values.length);
      }
    } catch (e) {
      warnings.push(`Failed to read DATA ${tagNum}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  result.traceLength = maxTraceLen;
  if (result.channels.size !== 4) {
    damage(`Only ${result.channels.size} of 4 fluorescence channels found — file may be truncated or corrupted`);
  } else if ([...result.channels.values()].some(channel => channel.values.length !== maxTraceLen)) {
    damage("Analyzed fluorescence channels have inconsistent sample counts");
  } else if (!result.untrusted) {
    // DATA samples are signed 16-bit big-endian. Hash those exact bytes in
    // base order so reordering the dyes and their payloads preserves identity.
    const hash = createHash("sha256");
    for (const base of "ACGT") {
      const entry = dirMap.get(`DATA:${9 + dyeOrder.indexOf(base)}`)!;
      hash.update(`${base}:${entry.numElems}:`);
      hash.update(new Uint8Array(buffer, entry.dataOffset, entry.dataSize));
    }
    result.signalFingerprint = `sha256:${hash.digest("hex")}`;
  }

  // ── 7. Extract PBAS 2 (base calls string) ───────────────────────────────
  let baseCallStr = "";
  const pbasEntry = dirMap.get("PBAS:2");
  if (!pbasEntry) {
    damage("Missing PBAS:2 tag — no base calls available");
  } else {
    try {
      baseCallStr = readAsciiString(dv, pbasEntry.dataOffset, pbasEntry.numElems);
    } catch (e) {
      warnings.push(`Failed to read PBAS:2: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // ── 8. Extract PLOC 2 (peak positions) ──────────────────────────────────
  let peakPositions: number[] = [];
  const plocEntry = dirMap.get("PLOC:2");
  if (!plocEntry) {
    damage("Missing PLOC:2 tag — peak positions unavailable");
  } else {
    try {
      // ABIF element types are part of the payload contract: type 3 is an
      // unsigned 16-bit `word`, type 4 is signed 16-bit `short`, and type 5
      // is signed 32-bit `long`. PLOC is normally type 4, but accepting type
      // 3 matters for long traces: a signed read turns coordinates above
      // 32767 negative, and the base-call assembly then clamps them to zero.
      if (plocEntry.elemType === 3) {
        peakPositions = readUint16Array(dv, plocEntry.dataOffset, plocEntry.numElems);
      } else if (plocEntry.elemType === 4) {
        peakPositions = yield* readInt16ArraySteps(dv, plocEntry.dataOffset, plocEntry.numElems);
      } else if (plocEntry.elemType === 5) {
        peakPositions = readInt32Array(dv, plocEntry.dataOffset, plocEntry.numElems);
      } else {
        warnings.push(
          `Unsupported PLOC:2 element type ${plocEntry.elemType}; peak positions unavailable`,
        );
      }
    } catch (e) {
      warnings.push(`Failed to read PLOC:2: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // ── 9. Extract PCON 2 (phred quality scores) ────────────────────────────
  let qualityScores: number[] = [];
  const pconEntry = dirMap.get("PCON:2");
  if (!pconEntry) {
    damage("Missing PCON:2 tag — quality scores unavailable");
  } else {
    try {
      // ABIF PCON uses element type BYTE (unsigned). Reading it as Int8 would
      // turn bytes 128..255 negative.
      qualityScores = readUint8Array(dv, pconEntry.dataOffset, pconEntry.numElems);
      // PCON stores unsigned bytes. Preserve measured scores (including Q61+);
      // consumers limit display height or export encoding without changing them.
    } catch (e) {
      warnings.push(`Failed to read PCON:2: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // ── 10. Extract SMPL 1 (sample name, Pascal string) ─────────────────────
  const smplEntry = dirMap.get("SMPL:1");
  if (!smplEntry) {
    warnings.push("Missing SMPL:1 tag — sample name unavailable");
  } else {
    try {
      if (smplEntry.elemType === 18) {
        // Pascal string
        result.sampleName = decodePascalString(dv, smplEntry.dataOffset, smplEntry.dataSize);
      } else {
        // Fall back to plain ASCII
        result.sampleName = readAsciiString(dv, smplEntry.dataOffset, smplEntry.numElems);
      }
    } catch (e) {
      warnings.push(`Failed to read SMPL:1: ${e instanceof Error ? e.message : String(e)}`);
    }
    // Warn when the decoded name is empty but the payload had bytes — this
    // indicates a non-ASCII or mixed-encoding sample name that was silently lost.
    if (result.sampleName === "" && smplEntry.dataSize > 0) {
      warnings.push(
        `SMPL:1 payload has ${smplEntry.dataSize} bytes but decoded to an empty name — ` +
        `sample name may use non-ASCII or mixed encoding.`,
      );
    }
  }

  // ── 10b. Detect explicit synthetic-trace comment provenance ───────────────
  if (cmntEntries.length > 0) {
    try {
      if (cmntEntries.some((entry) => isSyntheticAb1CommentEntry(dv, entry))) {
        result.synthesized = true;
        delete result.signalFingerprint;
      }
    } catch {
      // Ignore unreadable optional comment metadata.
    }
  }

  // ── 11. Assemble base calls ───────────────────────────────────────────────
  const numBases = baseCallStr.length;
  if (pbasEntry && numBases !== pbasEntry.numElems) damage("Truncated PBAS:2 base calls");
  if (plocEntry && peakPositions.length !== numBases) damage("PLOC:2 peak count does not match PBAS:2");
  if (peakPositions.some((peak, i) => peak < 0 || peak >= maxTraceLen || (i > 0 && peak <= peakPositions[i - 1]))) {
    damage("PLOC:2 peak positions must increase strictly within the fluorescence sample range");
  }
  if (pconEntry && qualityScores.length !== numBases) damage("PCON:2 quality count does not match PBAS:2");
  if (result.untrusted) warnings.push("Untrusted trace structure. Quality scores are unavailable for verification.");
  const invalidBaseCharacters = new Set<string>();
  let invalidBaseCallCount = 0;
  for (let i = 0; i < numBases; i++) {
    const base = baseCallStr[i].toUpperCase();
    const peakPos = peakPositions[i] ?? 0;
    const quality = result.untrusted ? 0 : qualityScores[i] ?? 0;

    // Validate base character
    const validBases = "ACGTNRYSWKMBDHV";
    const isValidBase = validBases.includes(base);
    if (!isValidBase) {
      invalidBaseCharacters.add(base);
      invalidBaseCallCount++;
    }
    const validBase = isValidBase ? base : "N";

    result.baseCalls.push({
      base: validBase,
      peakPosition: Math.max(0, peakPos),
      quality,
    });
    if (i > 0 && i % 1024 === 0) yield;
  }
  if (invalidBaseCallCount > 0) {
    warnings.push(
      `PBAS contains ${invalidBaseCallCount} unsupported base call${invalidBaseCallCount === 1 ? "" : "s"} ` +
      `(${[...invalidBaseCharacters].sort().map((base) => JSON.stringify(base)).join(", ")}); ` +
      `converted ${invalidBaseCallCount === 1 ? "it" : "them"} to N`,
    );
  }

  // Sanity check: warn on length mismatches
  if (peakPositions.length > 0 && peakPositions.length !== numBases) {
    warnings.push(
      `PLOC length (${peakPositions.length}) ≠ PBAS length (${numBases}) — some peak positions missing`,
    );
  }
  if (qualityScores.length > 0 && qualityScores.length !== numBases) {
    warnings.push(
      `PCON length (${qualityScores.length}) ≠ PBAS length (${numBases}) — some quality scores missing`,
    );
  }

  if (result.baseCalls.length === 0 && result.traceLength > 0) {
    warnings.push(
      `No base calls decoded (PBAS empty or past EOF) despite ${result.traceLength} trace samples — file may be truncated`,
    );
  }

  // ── 12. Mark as ok if we have at least some usable data ─────────────────
  // Only set ok=true when there is actually something to display.
  // An all-zero payload (no channels, no base calls) is not a usable trace.
  result.ok = result.channels.size > 0 || result.baseCalls.length > 0;
  return result;
  } catch (e) {
    result.ok = false;
    errors.push(`ABIF parse failed safely: ${e instanceof Error ? e.message : String(e)}`);
    return result;
  }
}

/** Synchronous contract retained for existing pure callers. */
export function parseAb1(buffer: ArrayBuffer): Ab1ParseResult {
  const steps = parseAb1Steps(buffer);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

/** Cooperatively parse large traces without monopolizing the window. */
export async function parseAb1Async(buffer: ArrayBuffer, signal?: AbortSignal): Promise<Ab1ParseResult> {
  if (signal?.aborted) throw new DOMException("Trace parsing cancelled", "AbortError");
  const steps = parseAb1Steps(buffer);
  let step = steps.next();
  while (!step.done) {
    if (signal?.aborted) throw new DOMException("Trace parsing cancelled", "AbortError");
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    step = steps.next();
  }
  return step.value;
}

// ────────────────────────────────────────────────────────────────────────────
// Quality trimming
// ────────────────────────────────────────────────────────────────────────────

/**
 * Compute quality-trim boundaries using a sliding window.
 *
 * Walks the quality scores from both ends inward, looking for the first
 * window where the mean Phred score >= minQ. Returns the 0-based inclusive
 * range of base indices to keep.
 *
 * If the whole read is below minQ, returns `{ start: 0, end: 0 }` (empty).
 *
 * Defaults: Q20 threshold, 10-base window — standard practice for Sanger.
 */
export interface TrimRange {
  start: number;  // inclusive
  end: number;    // exclusive (so length = end - start)
}

export function trimByQuality(
  quality: number[] | Uint8Array | Int32Array,
  minQ = 20,
  window = 10,
): TrimRange {
  if (!quality || typeof quality !== "object" || !Number.isSafeInteger(quality.length)) {
    throw new TypeError("Quality scores must be an array or typed array.");
  }
  if (!Number.isFinite(minQ)) {
    throw new RangeError("Quality threshold must be a finite number.");
  }
  if (!Number.isSafeInteger(window) || window < 1) {
    throw new RangeError("Quality-trim window must be a positive safe integer.");
  }
  const n = quality.length;
  for (let index = 0; index < n; index++) {
    if (!Number.isFinite(quality[index])) {
      throw new RangeError(`Quality score at index ${index} must be finite.`);
    }
  }
  if (n === 0) return { start: 0, end: 0 };
  if (n <= window) {
    // Too short for windowing — just trim if overall mean passes.
    let sum = 0;
    for (let i = 0; i < n; i++) sum += quality[i];
    return sum / n >= minQ ? { start: 0, end: n } : { start: 0, end: 0 };
  }

  // Find 5' start: first window with mean >= minQ
  let start = 0;
  let sum = 0;
  for (let i = 0; i < window; i++) sum += quality[i];
  while (start + window <= n) {
    if (sum / window >= minQ) break;
    sum -= quality[start];
    sum += quality[start + window];
    start++;
  }
  if (start + window > n) return { start: 0, end: 0 };

  // Find 3' end: last window with mean >= minQ
  let end = n;
  sum = 0;
  for (let i = n - window; i < n; i++) sum += quality[i];
  while (end - window >= start) {
    if (sum / window >= minQ) break;
    sum -= quality[end - 1];
    sum += quality[end - window - 1];
    end--;
  }
  if (end - window < start) return { start: 0, end: 0 };

  return { start, end };
}
