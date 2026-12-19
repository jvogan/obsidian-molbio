import { SYNTHETIC_AB1_COMMENT, SYNTHETIC_AB1_COMMENT_PREFIX } from "./ab1";
import { reverseComplement } from "./bio";
import { PUC19_SAMPLE } from "../sample-vector-records";

export const SAMPLE_SANGER_FWD_FILENAME = "13 - pUC19 M13rev Forward.ab1";
export const SAMPLE_SANGER_REV_FILENAME = "13 - pUC19 lacZa Reverse.ab1";
export const SAMPLE_SANGER_FWD_SAMPLE_NAME = "pUC19_M13rev_fwd_demo";
export const SAMPLE_SANGER_REV_SAMPLE_NAME = "pUC19_lacZa_rev_demo";
export { SYNTHETIC_AB1_COMMENT, SYNTHETIC_AB1_COMMENT_PREFIX };

const MAX_SYNTHETIC_TRACE_SAMPLES = 2_000_000;

export interface SyntheticAb1Spec {
  sampleName: string;
  sequence: string;
  qualities: readonly number[];
  seed: number;
  samplesPerBase?: number;
  sigma?: number;
  baseline?: number;
  crossTalk?: number;
}

export interface SampleSangerTraceArtifact {
  filename: string;
  readId: string;
  sampleName: string;
  bytes: Uint8Array;
}

const ABIF_DYE_ORDER = ["G", "A", "T", "C"] as const;
const ABIF_HEADER_BYTES = 128;
const ABIF_DIR_ENTRY_BYTES = 28;

function encodeAscii(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) {
      throw new Error(`ABIF ASCII text contains unsupported byte 0x${code.toString(16)}.`);
    }
    out[i] = code;
  }
  return out;
}

function makeXorshift32(seed: number): () => number {
  let state = (seed >>> 0) || 1;
  return () => {
    state ^= (state << 13) >>> 0;
    state ^= state >>> 17;
    state ^= (state << 5) >>> 0;
    return state & 0xff;
  };
}

/**
 * Build a deterministic, transfer-safe ABIF 1.01 chromatogram containing only
 * attested trace tags (FWO_:1, SMPL:1, CMNT:1, PBAS:2, PCON:2, PLOC:2,
 * DATA:9..12) with zero unreferenced bytes. CMNT:1 explicitly marks synthetic
 * provenance so parsers never mistake demonstration traces for measured data.
 */
export function buildSyntheticAb1(spec: SyntheticAb1Spec): Uint8Array {
  const sequence = spec.sequence.trim().toUpperCase();
  if (!sequence.length || !/^[ACGT]+$/.test(sequence)) {
    throw new Error("Synthetic AB1 sequence must be a non-empty ACGT string.");
  }
  if (spec.qualities.length !== sequence.length) {
    throw new Error("Synthetic AB1 qualities length must match sequence length.");
  }
  if (spec.sampleName.length < 1 || spec.sampleName.length > 255) {
    throw new Error("Synthetic AB1 sampleName must be 1..255 ASCII characters.");
  }

  const samplesPerBase = spec.samplesPerBase ?? 8;
  const sigma = spec.sigma ?? 2.4;
  const baseline = spec.baseline ?? 24;
  const crossTalk = spec.crossTalk ?? 0.04;
  if (!Number.isInteger(samplesPerBase) || samplesPerBase < 1) {
    throw new Error("Synthetic AB1 samplesPerBase must be a positive integer.");
  }
  if (!Number.isFinite(sigma) || sigma <= 0) {
    throw new Error("Synthetic AB1 sigma must be a finite positive number.");
  }
  const n = sequence.length;
  // Pad by one full spacing on both ends so the first and last peaks never clip.
  const numSamples = (n + 1) * samplesPerBase;
  if (!Number.isSafeInteger(numSamples) || numSamples > MAX_SYNTHETIC_TRACE_SAMPLES) {
    throw new Error(`Synthetic AB1 sample count ${numSamples} exceeds ${MAX_SYNTHETIC_TRACE_SAMPLES}.`);
  }
  const peaks = new Int32Array(n);
  const nextByte = makeXorshift32(spec.seed);

  const channels: Record<(typeof ABIF_DYE_ORDER)[number], Float64Array> = {
    G: new Float64Array(numSamples),
    A: new Float64Array(numSamples),
    T: new Float64Array(numSamples),
    C: new Float64Array(numSamples),
  };

  for (const base of ABIF_DYE_ORDER) {
    const channel = channels[base];
    for (let s = 0; s < numSamples; s += 1) {
      channel[s] = baseline + (nextByte() & 0x07);
    }
  }

  const invTwoSigmaSq = 1 / (2 * sigma * sigma);
  const halfWindow = Math.ceil(sigma * 3.5);
  for (let i = 0; i < n; i += 1) {
    const center = (i + 1) * samplesPerBase;
    peaks[i] = center;
    const called = sequence[i] as (typeof ABIF_DYE_ORDER)[number];
    const q = Math.min(50, Math.max(5, Math.round(spec.qualities[i])));
    const height = Math.round(120 + q * 36);
    const start = Math.max(0, center - halfWindow);
    const end = Math.min(numSamples - 1, center + halfWindow);
    for (let s = start; s <= end; s += 1) {
      const dist = s - center;
      const g = Math.exp(-(dist * dist) * invTwoSigmaSq);
      for (const base of ABIF_DYE_ORDER) {
        channels[base][s] += height * g * (base === called ? 1 : crossTalk);
      }
    }
  }

  const sampleAscii = encodeAscii(spec.sampleName);
  const smplPayload = new Uint8Array(sampleAscii.length + 1);
  smplPayload[0] = sampleAscii.length;
  smplPayload.set(sampleAscii, 1);

  const cmntAscii = encodeAscii(SYNTHETIC_AB1_COMMENT);
  const cmntPayload = new Uint8Array(cmntAscii.length + 1);
  cmntPayload[0] = cmntAscii.length;
  cmntPayload.set(cmntAscii, 1);

  const pbasPayload = encodeAscii(sequence);
  const pconPayload = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) {
    pconPayload[i] = Math.min(93, Math.max(0, Math.round(spec.qualities[i])));
  }

  const maxPeak = peaks[n - 1] ?? 0;
  const useInt32Peaks = maxPeak > 32767;
  const plocElemType = useInt32Peaks ? 5 : 4;
  const plocElemSize = useInt32Peaks ? 4 : 2;
  const plocPayload = new Uint8Array(n * plocElemSize);
  const plocView = new DataView(plocPayload.buffer);
  for (let i = 0; i < n; i += 1) {
    if (useInt32Peaks) {
      plocView.setInt32(i * 4, peaks[i], false);
    } else {
      plocView.setInt16(i * 2, peaks[i], false);
    }
  }

  const encodeChannel = (values: Float64Array): Uint8Array => {
    const out = new Uint8Array(values.length * 2);
    const view = new DataView(out.buffer);
    for (let i = 0; i < values.length; i += 1) {
      const clamped = Math.max(0, Math.min(32000, Math.round(values[i])));
      view.setInt16(i * 2, clamped, false);
    }
    return out;
  };

  const records: Array<{
    tag: string;
    num: number;
    elemType: number;
    elemSize: number;
    numElems: number;
    payload: Uint8Array;
  }> = [
    { tag: "FWO_", num: 1, elemType: 2, elemSize: 1, numElems: 4, payload: encodeAscii("GATC") },
    { tag: "SMPL", num: 1, elemType: 18, elemSize: 1, numElems: smplPayload.length, payload: smplPayload },
    { tag: "CMNT", num: 1, elemType: 18, elemSize: 1, numElems: cmntPayload.length, payload: cmntPayload },
    { tag: "PBAS", num: 2, elemType: 2, elemSize: 1, numElems: pbasPayload.length, payload: pbasPayload },
    { tag: "PCON", num: 2, elemType: 1, elemSize: 1, numElems: pconPayload.length, payload: pconPayload },
    { tag: "PLOC", num: 2, elemType: plocElemType, elemSize: plocElemSize, numElems: n, payload: plocPayload },
    { tag: "DATA", num: 9, elemType: 4, elemSize: 2, numElems: numSamples, payload: encodeChannel(channels.G) },
    { tag: "DATA", num: 10, elemType: 4, elemSize: 2, numElems: numSamples, payload: encodeChannel(channels.A) },
    { tag: "DATA", num: 11, elemType: 4, elemSize: 2, numElems: numSamples, payload: encodeChannel(channels.T) },
    { tag: "DATA", num: 12, elemType: 4, elemSize: 2, numElems: numSamples, payload: encodeChannel(channels.C) },
  ];

  const dirSize = records.length * ABIF_DIR_ENTRY_BYTES;
  const externalBytes = records.reduce((sum, rec) => sum + (rec.payload.byteLength > 4 ? rec.payload.byteLength : 0), 0);
  const out = new Uint8Array(ABIF_HEADER_BYTES + dirSize + externalBytes);
  const dv = new DataView(out.buffer);

  out.set(encodeAscii("ABIF"), 0);
  dv.setUint16(4, 101, false);

  const writeEntry = (
    offset: number,
    tag: string,
    num: number,
    elemType: number,
    elemSize: number,
    numElems: number,
    dataSize: number,
  ) => {
    out.set(encodeAscii(tag), offset);
    dv.setInt32(offset + 4, num, false);
    dv.setInt16(offset + 8, elemType, false);
    dv.setInt16(offset + 10, elemSize, false);
    dv.setInt32(offset + 12, numElems, false);
    dv.setInt32(offset + 16, dataSize, false);
  };

  writeEntry(6, "tdir", 1, 1023, ABIF_DIR_ENTRY_BYTES, records.length, dirSize);
  dv.setInt32(26, ABIF_HEADER_BYTES, false);

  let payloadCursor = ABIF_HEADER_BYTES + dirSize;
  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    const entryOffset = ABIF_HEADER_BYTES + i * ABIF_DIR_ENTRY_BYTES;
    writeEntry(entryOffset, rec.tag, rec.num, rec.elemType, rec.elemSize, rec.numElems, rec.payload.byteLength);
    if (rec.payload.byteLength <= 4) {
      out.set(rec.payload, entryOffset + 20);
    } else {
      dv.setInt32(entryOffset + 20, payloadCursor, false);
      out.set(rec.payload, payloadCursor);
      payloadCursor += rec.payload.byteLength;
    }
  }

  return out;
}

function buildDemoQualities(length: number, seed: number): number[] {
  const nextByte = makeXorshift32(seed);
  const qualities = new Array<number>(length);
  for (let i = 0; i < length; i += 1) {
    const nearEnd = i < 6 || i >= length - 6;
    qualities[i] = nearEnd ? 24 + (nextByte() % 5) : 38 + (nextByte() % 6);
  }
  return qualities;
}

/**
 * Deterministic pair of synthetic Sanger reads over pUC19 MCS (233..289) and
 * the flanking lacZ-alpha N-terminus:
 * - Forward: pUC19 201..400 (+)
 * - Reverse: reverse complement of pUC19 221..420 (-)
 * Together they provide 180 bp of 2x bidirectional coverage across 221..400.
 */
export function buildSampleSangerTraces(): [SampleSangerTraceArtifact, SampleSangerTraceArtifact] {
  const forwardSeq = PUC19_SAMPLE.sequence.slice(200, 400);
  const reverseSeq = reverseComplement(PUC19_SAMPLE.sequence.slice(220, 420));

  return [
    {
      filename: SAMPLE_SANGER_FWD_FILENAME,
      readId: "pUC19_M13rev_fwd",
      sampleName: SAMPLE_SANGER_FWD_SAMPLE_NAME,
      bytes: buildSyntheticAb1({
        sampleName: SAMPLE_SANGER_FWD_SAMPLE_NAME,
        sequence: forwardSeq,
        qualities: buildDemoQualities(forwardSeq.length, 1011),
        seed: 101,
      }),
    },
    {
      filename: SAMPLE_SANGER_REV_FILENAME,
      readId: "pUC19_lacZa_rev",
      sampleName: SAMPLE_SANGER_REV_SAMPLE_NAME,
      bytes: buildSyntheticAb1({
        sampleName: SAMPLE_SANGER_REV_SAMPLE_NAME,
        sequence: reverseSeq,
        qualities: buildDemoQualities(reverseSeq.length, 2022),
        seed: 202,
      }),
    },
  ];
}
