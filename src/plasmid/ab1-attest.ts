/** Bounded, fail-closed ABIF inspection and sanitized trace transfer copies.
 * This is structural evidence, not a privacy approval or a biological parser.
 */
import {
  SYNTHETIC_AB1_COMMENT,
  isSyntheticAb1CommentEntry,
  inspectAb1AllocationClaims,
  readAb1DirectoryEntry,
} from "./ab1";
import { sha256HexFromBytes } from "../notebook-checksum";

export interface AbifTextField {
  tagName: string;
  tagNumber: number;
  /** Complete decoded content, without the Pascal length/C terminator. */
  text: string;
}

export type AbifArtifactAttestation = {
  ok: true;
  sha256: string;
  sampleName: string;
  /** Includes base calls and XML as well as human-entered metadata. */
  textFields: AbifTextField[];
  /** Complete Latin-1 byte view, including every payload and their boundaries. */
  byteText: string;
  baseCount: number;
} | { ok: false; reason: string };

export const MAX_ABIF_ARTIFACT_BYTES = 32 * 1024 * 1024;
export const MAX_ABIF_DIRECTORY_ENTRIES = 2_048;
/** Conservative 8-byte-per-element accounting, before reading any payload. */
export const MAX_ABIF_ALLOCATION_BYTES = 32 * 1024 * 1024;
export const MAX_ABIF_TEXT_BYTES = 1024 * 1024;

type Rule = { numbers: readonly number[]; types: readonly number[]; text?: boolean };
const RULES = new Map<string, Rule>();
function allow(names: string, numbers: number[], types: number[], text = false): void {
  for (const name of names.split(" ")) RULES.set(name, { numbers, types, text });
}

// Applied Biosystems, ABIF File Format Specification and Sample File Schema,
// July 2006, pp. 23–45, 50–53 (ab1 instrument and analysis schemas):
// https://archive.gfjc.fiu.edu/workshops/resources/literature/ABIF_File_Format.pdf
// Deliberately omit user/OS-specific structures (Feat/FTab/FVoc/Rate/OffS),
// compressed/legacy types and undocumented tags such as AUDT. Recognizing a
// tag name alone does not make an opaque payload logically scannable.
allow("APFN", [1, 2], [18], true);
allow("APrN APrV APXV CTID CTNM CTOw LAST PTYP RGCm RGNm RGOw RMXV RMdN RMdV RPrN RPrV RunN PRJT SPEC", [1], [19], true);
allow("PROJ", [4], [19], true);
allow("HCFG", [1, 2, 3, 4], [19], true);
allow("APrX RMdX MODL", [1], [2], true);
allow("CMNT CTTL DySN GTyp LIMS MCHN MODF SMED SMLt SMPL TUBE User phCH phDY", [1], [18], true);
allow("DyeN EVNT SVER", [1, 2, 3, 4], [18], true);
allow("BCTS", [1], [18], true);
allow("PDMF", [1, 2], [18], true);
allow("FWO_", [1], [2], true);
allow("PBAS", [1, 2], [2], true);
allow("PCON", [1, 2], [1, 2]); // char also means signed byte in ABIF
allow("PLOC", [1, 2], [3, 4, 5]); // parser supports word/short/long positions
allow("DATA", [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 205], [4]);
allow("AEPt ASPt B1Pt", [1, 2], [4]);
allow("ASPF BufT DCHT DSam Dye# LANE LNTD NAVG NLNE Scan S/N% phQL RevC", [1], [4]);
allow("DyeW", [1, 2, 3, 4], [4]);
allow("ARTN EPVt InSc InVt LsrP PSZE PXLB SCAN Tmpr OfSc Satd", [1], [5]);
allow("CpEP", [1], [1, 2]);
allow("RUND", [1, 2, 3, 4], [10]);
allow("RUNT", [1, 2, 3, 4], [11]);
allow("NOIS Scal phAR", [1], [7]);
// Same name, distinct documented number/type pairs.
allow("SPAC", [1, 2, 3], [7, 18]);
allow("phTR", [1, 2], [4, 7]);

// The parser's ELEM_SIZE table is not used: ABIF float=7, double=8,
// date/time=4 bytes each. Do not reinterpret unknown types as raw bytes.
const TYPE_BYTES: Readonly<Record<number, number>> = {
  1: 1, 2: 1, 3: 2, 4: 2, 5: 4, 7: 4, 8: 8, 10: 4, 11: 4, 18: 1, 19: 1,
};

export type SanitizedAbifTransfer = { ok: true; bytes: Uint8Array; attestation: Extract<AbifArtifactAttestation, { ok: true }> } | { ok: false; reason: string };

/** Build a fresh, minimal trace container. Never copy headers, padding, directory
 * handles, metadata or unreferenced storage from the instrument file. The name
 * is supplied by the package planner, not read from the original SMPL field.
 */
export function sanitizeAbifForTransfer(
  input: ArrayBuffer | Uint8Array,
  sampleName = "trace",
): SanitizedAbifTransfer {
  const source = input instanceof Uint8Array ? input : new Uint8Array(input);
  const refuse = (reason: string): SanitizedAbifTransfer => ({ ok: false, reason });
  if (source.byteLength < 128) return refuse("Truncated ABIF header (minimum 128 bytes).");
  if (source.byteLength > MAX_ABIF_ARTIFACT_BYTES) return refuse("ABIF file exceeds the 32 MiB byte limit.");
  if (!/^[\x20-\x7e]{1,255}$/.test(sampleName)) return refuse("ABIF package sample name must be 1–255 ASCII characters.");
  const dv = new DataView(source.buffer, source.byteOffset, source.byteLength);
  if (dv.getUint32(0, false) !== 0x41424946) return refuse("Invalid ABIF magic.");
  if (Math.floor(dv.getUint16(4, false) / 100) !== 1) return refuse("Unsupported ABIF version.");
  const root = readAb1DirectoryEntry(dv, 6)!;
  if (root.tagName !== "tdir" || root.tagNum !== 1 || root.elemType !== 1023 || root.elemSize !== 28) {
    return refuse("Invalid ABIF root directory entry.");
  }
  if (root.numElems <= 0 || root.numElems > MAX_ABIF_DIRECTORY_ENTRIES) return refuse("ABIF directory entry count exceeds the 1–2048 entry limit.");
  const directoryOffset = dv.getInt32(26, false);
  if (directoryOffset < 128 || root.dataSize !== root.numElems * 28
    || directoryOffset > source.byteLength - root.dataSize) return refuse("ABIF directory extends beyond the file or has an invalid size/offset.");

  const required = new Set(["DATA:9", "DATA:10", "DATA:11", "DATA:12", "FWO_:1", "PBAS:2", "PLOC:2", "PCON:2"]);
  const kept: NonNullable<ReturnType<typeof readAb1DirectoryEntry>>[] = [];
  let isSyntheticSource = false;
  const keys = new Set<string>();
  const spans = [{ start: 0, end: 128 }, { start: directoryOffset, end: directoryOffset + root.dataSize }];
  let allocation = 0;
  for (let index = 0; index < root.numElems; index++) {
    const entry = readAb1DirectoryEntry(dv, directoryOffset + index * 28)!;
    const key = `${entry.tagName}:${entry.tagNum}`;
    if (keys.has(key)) return refuse(`Duplicate ABIF tag ${key}.`);
    keys.add(key);
    // Opaque records are discarded without decoding or allocating their claims.
    // Their physical ranges still must be valid and disjoint from trace data.
    if (entry.numElems < 0 || entry.dataSize < 0) return refuse(`Invalid ABIF size/count for ${key}.`);
    if (!entry.isInline) {
      if (entry.dataOffset < 128 || entry.dataOffset > source.byteLength - entry.dataSize) return refuse(`ABIF data for ${key} is out of range.`);
      spans.push({ start: entry.dataOffset, end: entry.dataOffset + entry.dataSize });
    }
    if (key === "CMNT:1" && isSyntheticAb1CommentEntry(dv, entry)) {
      isSyntheticSource = true;
    }
    if (!required.has(key)) continue;
    const rule = RULES.get(entry.tagName)!;
    const width = TYPE_BYTES[entry.elemType];
    if (!rule.types.includes(entry.elemType) || !width || entry.elemSize !== width
      || entry.dataSize !== entry.numElems * width || entry.numElems <= 0) return refuse(`Unsupported ABIF trace type/size/count for ${key}.`);
    allocation += entry.numElems * 8;
    if (allocation > MAX_ABIF_ALLOCATION_BYTES) return refuse("ABIF trace allocation exceeds 32 MiB.");
    kept.push(entry);
  }
  for (const key of required) if (!keys.has(key)) return refuse(`Missing ABIF trace tag ${key}.`);
  spans.sort((a, b) => a.start - b.start);
  for (let index = 1; index < spans.length; index++) {
    if (spans[index].start < spans[index - 1].end) return refuse("Overlapping ABIF data.");
  }
  const dye = kept.find((entry) => entry.tagName === "FWO_")!;
  const order = String.fromCharCode(...source.subarray(dye.dataOffset, dye.dataOffset + Math.min(4, dye.dataSize)));
  if (dye.dataSize !== 4 || !/^[ACGT]{4}$/i.test(order) || new Set(order.toUpperCase()).size !== 4) return refuse("Invalid ABIF FWO_:1 dye order.");
  const channels = kept.filter((entry) => entry.tagName === "DATA");
  if (new Set(channels.map((entry) => entry.numElems)).size !== 1) return refuse("ABIF trace channel lengths do not match.");

  const name = new TextEncoder().encode(sampleName);
  const namePayload = new Uint8Array(name.length + 1);
  namePayload[0] = name.length;
  namePayload.set(name, 1);
  const records = kept.map((entry) => ({ ...entry, payload: source.subarray(entry.dataOffset, entry.dataOffset + entry.dataSize) }));
  records.push({ tagName: "SMPL", tagNum: 1, elemType: 18, elemSize: 1, numElems: namePayload.length,
    dataSize: namePayload.length, dataOffset: 0, isInline: namePayload.length <= 4, payload: namePayload });
  if (isSyntheticSource) {
    // Emit only a fixed canonical marker so synthetic provenance survives transfer without copying any source comment text.
    const marker = new TextEncoder().encode(SYNTHETIC_AB1_COMMENT);
    const markerPayload = new Uint8Array(marker.length + 1);
    markerPayload[0] = marker.length;
    markerPayload.set(marker, 1);
    records.push({ tagName: "CMNT", tagNum: 1, elemType: 18, elemSize: 1, numElems: markerPayload.length,
      dataSize: markerPayload.length, dataOffset: 0, isInline: false, payload: markerPayload });
  }
  const directorySize = records.length * 28;
  const length = 128 + directorySize + records.reduce((sum, record) => sum + (record.dataSize > 4 ? record.dataSize : 0), 0);
  if (length > MAX_ABIF_ARTIFACT_BYTES) return refuse("Sanitized ABIF exceeds the 32 MiB byte limit.");
  const bytes = new Uint8Array(length);
  const target = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("ABIF"));
  target.setUint16(4, 101);
  function writeEntry(offset: number, tag: string, number: number, type: number, width: number, count: number, size: number): void {
    bytes.set(new TextEncoder().encode(tag), offset);
    target.setInt32(offset + 4, number);
    target.setInt16(offset + 8, type);
    target.setInt16(offset + 10, width);
    target.setInt32(offset + 12, count);
    target.setInt32(offset + 16, size);
  }
  writeEntry(6, "tdir", 1, 1023, 28, records.length, directorySize);
  target.setInt32(26, 128);
  let next = 128 + directorySize;
  for (const [index, record] of records.entries()) {
    const offset = 128 + index * 28;
    writeEntry(offset, record.tagName, record.tagNum, record.elemType, record.elemSize, record.numElems, record.dataSize);
    if (record.dataSize <= 4) bytes.set(record.payload, offset + 20);
    else {
      target.setInt32(offset + 20, next);
      bytes.set(record.payload, next);
      next += record.dataSize;
    }
  }
  const attestation = attestAbifArtifact(bytes);
  return attestation.ok ? { ok: true, bytes, attestation } : refuse(attestation.reason);
}

/** No trace arrays are materialized. All claims are checked before text decode. */
export function attestAbifArtifact(input: ArrayBuffer | Uint8Array): AbifArtifactAttestation {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const refuse = (reason: string): AbifArtifactAttestation => ({ ok: false, reason });
  if (bytes.byteLength < 128) return refuse("Truncated ABIF header (minimum 128 bytes).");
  if (bytes.byteLength > MAX_ABIF_ARTIFACT_BYTES) return refuse("ABIF file exceeds the 32 MiB byte limit.");
  // Respect a Uint8Array's byteOffset/byteLength (including Node Buffer slices).
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, false) !== 0x41424946) return refuse("Invalid ABIF magic.");
  if (Math.floor(dv.getUint16(4, false) / 100) !== 1) return refuse("Unsupported ABIF version.");
  const root = readAb1DirectoryEntry(dv, 6)!;
  if (root.tagName !== "tdir" || root.tagNum !== 1 || root.elemType !== 1023 || root.elemSize !== 28
    || dv.getInt32(30, false) !== 0) {
    return refuse("Invalid ABIF root directory entry.");
  }
  if (root.numElems <= 0 || root.numElems > MAX_ABIF_DIRECTORY_ENTRIES) {
    return refuse("ABIF directory entry count exceeds the 1–2048 entry limit.");
  }
  // Reuse the parser's bounds inspection, on exactly this view, without a copy
  // for the usual ArrayBuffer-backed full-file input.
  const buffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer as ArrayBuffer
    : bytes.slice().buffer;
  const claims = inspectAb1AllocationClaims(buffer);
  const directoryOffset = dv.getInt32(26, false);
  if (!claims.directoryBoundsValid || directoryOffset < 128
    || root.dataSize !== root.numElems * 28) {
    return refuse("ABIF directory extends beyond the file or has an invalid size/offset.");
  }
  const spans = [
    { start: 0, end: 128, tag: "header" },
    { start: directoryOffset, end: directoryOffset + root.dataSize, tag: "directory" },
  ];
  const entries: NonNullable<ReturnType<typeof readAb1DirectoryEntry>>[] = [];
  const keys = new Set<string>();
  let allocationBytes = 0;
  let textBytes = 0;
  for (let index = 0; index < root.numElems; index++) {
    const entry = readAb1DirectoryEntry(dv, directoryOffset + index * 28)!;
    const key = `${entry.tagName}:${entry.tagNum}`;
    if (!/^[\x21-\x7e]{4}$/.test(entry.tagName)) return refuse(`Invalid ABIF tag at directory entry ${index}.`);
    if (keys.has(key)) return refuse(`Duplicate ABIF tag ${key}.`);
    keys.add(key);
    if (entry.numElems < 0 || entry.dataSize < 0) return refuse(`Invalid ABIF size/count for ${key}.`);
    allocationBytes += entry.numElems * 8;
    if (allocationBytes > MAX_ABIF_ALLOCATION_BYTES) return refuse(`ABIF total allocation exceeds 32 MiB at ${key}.`);
    const size = TYPE_BYTES[entry.elemType];
    if (!size || entry.elemSize !== size) return refuse(`Unsupported ABIF element type/size for ${key}: ${entry.elemType}/${entry.elemSize}.`);
    if (entry.dataSize !== entry.numElems * size) return refuse(`ABIF data size does not match element count for ${key}.`);
    if (dv.getInt32(directoryOffset + index * 28 + 24, false) !== 0) {
      return refuse(`Nonzero reserved ABIF data handle for ${key}.`);
    }
    if (entry.isInline) {
      for (let offset = entry.dataOffset + entry.dataSize; offset < entry.dataOffset + 4; offset++) {
        if (bytes[offset] !== 0) return refuse(`Unreferenced ABIF inline data for ${key}.`);
      }
    }
    if (!entry.isInline) {
      if (entry.dataOffset < 128 || entry.dataOffset > bytes.byteLength - entry.dataSize) {
        return refuse(`ABIF data for ${key} is out of range.`);
      }
      spans.push({ start: entry.dataOffset, end: entry.dataOffset + entry.dataSize, tag: key });
    }
    const rule = RULES.get(entry.tagName);
    if (!rule || !rule.numbers.includes(entry.tagNum)) return refuse(`Unknown ABIF tag ${key}; payload cannot be attested.`);
    if (!rule.types.includes(entry.elemType)
      || entry.tagName === "SPAC" && entry.elemType !== (entry.tagNum === 2 ? 18 : 7)
      || entry.tagName === "phTR" && entry.elemType !== (entry.tagNum === 1 ? 4 : 7)) {
      return refuse(`Unexpected ABIF element type for ${key}: ${entry.elemType}.`);
    }
    if (rule.text || entry.elemType === 18 || entry.elemType === 19) textBytes += entry.dataSize;
    if (textBytes > MAX_ABIF_TEXT_BYTES) return refuse(`ABIF text allocation exceeds 1 MiB at ${key}.`);
    entries.push(entry);
  }
  spans.sort((a, b) => a.start - b.start);
  for (let index = 1; index < spans.length; index++) {
    if (spans[index].start < spans[index - 1].end) {
      return refuse(`Overlapping ABIF data: ${spans[index - 1].tag} and ${spans[index].tag}.`);
    }
  }
  // Unreferenced bytes can retain deleted/private metadata or appended opaque
  // content. Zero padding is safe; no other unparsed storage is transferred.
  let end = 34;
  for (const span of spans) {
    const gapStart = span.tag === "header" ? 34 : end;
    const gapEnd = span.tag === "header" ? 128 : span.start;
    for (let offset = gapStart; offset < gapEnd; offset++) {
      if (bytes[offset] !== 0) return refuse(`Unreferenced ABIF data at byte ${offset}.`);
    }
    end = span.end;
  }
  for (let offset = end; offset < bytes.byteLength; offset++) {
    if (bytes[offset] !== 0) return refuse(`Unreferenced ABIF data at byte ${offset}.`);
  }
  const textFields: AbifTextField[] = [];
  let sampleName = "";
  let baseCount = 0;
  for (const entry of entries) {
    if (!RULES.get(entry.tagName)!.text && entry.elemType !== 18 && entry.elemType !== 19) continue;
    const key = `${entry.tagName}:${entry.tagNum}`;
    let payload = bytes.subarray(entry.dataOffset, entry.dataOffset + entry.dataSize);
    if (entry.elemType === 18) {
      if (!payload.length || payload[0] !== payload.length - 1) return refuse(`Malformed ABIF Pascal string ${key}.`);
      payload = payload.subarray(1);
    } else if (entry.elemType === 19) {
      if (!payload.length || payload[payload.length - 1] !== 0) return refuse(`Unterminated ABIF C string ${key}.`);
      payload = payload.subarray(0, -1);
    }
    // ABIF text is ASCII. Fail closed on controls, embedded NULs and unknown
    // encodings instead of silently losing metadata at a terminator/decoder.
    for (const byte of payload) {
      if (byte > 0x7e || byte < 0x20 && byte !== 9 && byte !== 10 && byte !== 13) {
        return refuse(`Unsupported ABIF text encoding/control byte in ${key}.`);
      }
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(payload);
    if (entry.tagName === "PBAS" && !/^[ACGTNRYSWKMBDHV-]*$/i.test(text)) {
      return refuse(`Invalid ABIF base calls in ${key}.`);
    }
    textFields.push({ tagName: entry.tagName, tagNumber: entry.tagNum, text });
    if (key === "SMPL:1") sampleName = text;
    if (key === "PBAS:2") baseCount = text.length;
  }
  if (!baseCount) return refuse("ABIF has no PBAS:2 base calls.");
  for (const tagName of ["PLOC", "PCON"]) {
    const entry = entries.find((entry) => entry.tagName === tagName && entry.tagNum === 2);
    if (!entry || entry.numElems !== baseCount) return refuse(`ABIF ${tagName}:2 count does not match PBAS:2.`);
  }
  return { ok: true, sha256: sha256HexFromBytes(bytes), sampleName, textFields, byteText: new TextDecoder("latin1").decode(bytes), baseCount };
}
