/**
 * orf-wasm.ts — WASM-accelerated ORF scanner.
 *
 * Wraps the Rust/WASM find_orfs_binary function from orf_engine.js behind a
 * lazy-init pattern. Call scanWithWasm() instead of the TS findOrfs() when
 * useWasmOrfFinder is enabled.
 *
 * The plugin calls setEmbeddedOrfWasm() during load, so every supported install
 * uses the bytes embedded in main.js. Standalone wasm-pack files are build/test
 * inputs only and are not part of the runtime install.
 *
 * The WASM module is cached after the first init. Subsequent calls reuse the
 * already-instantiated module.
 *
 * Note: The WASM engine does not return the translated protein string — only
 * start, end, strand, frame, and lenAa. The protein is computed client-side
 * using the TS translate() + reverseComplement() functions so the output shape
 * exactly matches the TS findOrfs() output.
 */

import { getGeneticCode } from "./genetic-code";
import type { Orf } from "./bio";
import { translate, reverseComplement } from "./bio";
import { decodeEmbeddedWasm, type EmbeddedWasmSource } from "../util/embedded-wasm";

// ── Internal types (mirrors orf_engine.d.ts) ──────────────────────────────────

interface OrfWasmGlue {
  initSync(opts: { module: Uint8Array }): unknown;
  find_orfs_with_stops?(
    sequence: string, isCircular: boolean, minLengthNt: number, altStartsJson: string, stopsJson: string,
  ): Uint8Array;
  find_orfs_binary(
    sequence: string,
    is_circular: boolean,
    min_length_nt: number,
    alt_starts_json: string,
  ): Uint8Array;
}

// ── WASM module state ─────────────────────────────────────────────────────────

let wasmReady = false;
let initPromise: Promise<void> | null = null;
let glue: OrfWasmGlue | null = null;
let embeddedGlue: OrfWasmGlue | null = null;
let embeddedWasmBase64: EmbeddedWasmSource | null = null;
let initGeneration = 0;

export function setEmbeddedOrfWasm(
  wasmGlue: OrfWasmGlue,
  wasmBase64: EmbeddedWasmSource,
  _pluginId?: string,
  _pluginDir?: string,
): void {
  const changed = embeddedGlue !== wasmGlue;
  embeddedGlue = wasmGlue;
  embeddedWasmBase64 = wasmBase64;
  if (changed) {
    resetWasmState();
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function resetWasmState(): void {
  wasmReady = false;
  initPromise = null;
  glue = null;
  initGeneration++;
}

/** Release ORF runtime state and force a clean lazy init on next use. */
export function disposeOrfWasm(): void {
  resetWasmState();
}

// ── Init ──────────────────────────────────────────────────────────────────────

function ensureWasmInit(): Promise<void> {
  if (wasmReady) return Promise.resolve();
  if (initPromise) return initPromise;

  const generation = initGeneration;
  const promise = (async () => {
    if (embeddedGlue && embeddedWasmBase64) {
      const registeredGlue = embeddedGlue;
      const payload = embeddedWasmBase64;
      const module = await decodeEmbeddedWasm(payload);
      if (generation !== initGeneration || payload !== embeddedWasmBase64) {
        throw new Error("WASM orf-engine: init superseded");
      }
      registeredGlue.initSync({ module });
      if (generation !== initGeneration) throw new Error("WASM orf-engine: init superseded");
      glue = registeredGlue;
      wasmReady = true;
      return;
    }

    throw new Error("WASM orf-engine: embedded runtime was not registered");
  })().catch((err) => {
    // A rejected lazy-init promise must not poison every later ORF request.
    // Clear only the promise for this generation; a re-registration/dispose
    // may already have installed a different initialization attempt.
    if (initPromise === promise) {
      initPromise = null;
    }
    throw err;
  });

  initPromise = promise;
  return promise;
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Scan sequence for all ORFs using the WASM engine.
 *
 * Returns the same Orf[] shape as the TS findOrfs, including the `protein`
 * field (computed client-side via translate() after decoding the binary).
 * Throws if WASM init fails or the binary output is malformed — the caller
 * should catch and fall back to the TS implementation.
 *
 * @param sequence     - DNA sequence string (any case; upper-cased internally)
 * @param isCircular   - true for circular plasmids
 * @param minAa        - minimum ORF length in amino acids (excluding stop)
 * @param altStarts    - alternative start codons e.g. ["GTG","TTG"] (default: ATG only)
 */
export async function scanWithWasm(
  sequence: string,
  isCircular: boolean,
  minAa: number,
  altStarts: string[] = [],
  geneticCode = 1,
  budget?: { maxResults?: number; maxTotalProteinAa?: number },
): Promise<Orf[]> {
  if (!Number.isSafeInteger(minAa) || minAa < 1 || minAa > Math.floor(0xffffffff / 3)) {
    throw new Error(
      `WASM orf-engine: minAa must be an integer from 1 to ${Math.floor(0xffffffff / 3)}`,
    );
  }
  if (altStarts.some((codon) => !/^[ACGT]{3}$/i.test(codon))) {
    throw new Error("WASM orf-engine: alternative start codons must be three canonical DNA bases");
  }
  if (sequence.length === 0) return [];

  await ensureWasmInit();
  if (!glue) throw new Error("WASM orf-engine: module not loaded");

  const upper = sequence.toUpperCase();
  const minLengthNt = minAa * 3;
  const altStartsJson = JSON.stringify(altStarts);

  try {
    const standardStops = geneticCode === 1 || geneticCode === 11;
    if (!standardStops && !glue.find_orfs_with_stops) throw new Error("WASM ORF scanner lacks genetic code support");
    const buf = standardStops
      ? glue.find_orfs_binary(upper, isCircular, minLengthNt, altStartsJson)
      : glue.find_orfs_with_stops!(upper, isCircular, minLengthNt, altStartsJson,
        JSON.stringify(getGeneticCode(geneticCode).stopCodons));

    // Decode compact binary format:
    //   [0..4)    u32 LE  — N (number of ORFs)
    //   per ORF (14 bytes each):
    //     [0..4)  u32 LE  — start, 1-based
    //     [4..8)  u32 LE  — end,   1-based (last base of stop codon)
    //     [8]     u8      — strand: 1 = top (+1), 255 = bottom (−1)
    //     [9]     u8      — frame: 0, 1, or 2
    //     [10..14) u32 LE — length in amino acids (excluding stop)
    if (buf.byteLength < 4) {
      throw new Error("WASM orf-engine: binary output truncated");
    }
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const n = view.getUint32(0, true);

    if (buf.byteLength !== 4 + n * 14) {
      throw new Error(
        `WASM orf-engine: malformed binary size (expected ${4 + n * 14} bytes, got ${buf.byteLength})`,
      );
    }

    if (n === 0) return [];
    if (budget?.maxResults !== undefined && n > budget.maxResults) {
      throw new Error(`ORF scan produced too many results (${n}; max ${budget.maxResults}).`);
    }
    if (budget?.maxTotalProteinAa !== undefined) {
      let totalProteinAa = 0;
      for (let i = 0; i < n; i++) {
        totalProteinAa += view.getUint32(4 + i * 14 + 10, true);
        if (totalProteinAa > budget.maxTotalProteinAa) {
          throw new Error(`ORF scan produced too much protein sequence (max ${budget.maxTotalProteinAa} aa).`);
        }
      }
    }

    const len = upper.length;
    const scanSeq = isCircular ? upper + upper : upper;
    // Defer reverse complement until a reverse-strand ORF is actually decoded.
    let rcScanSeq: string | null = null;
    const initiatorMet = altStarts.length > 0;

    const orfs = new Array<Orf>(n);
    for (let i = 0; i < n; i++) {
      const base = 4 + i * 14;
      const start = view.getUint32(base + 0, true); // 1-based
      const end = view.getUint32(base + 4, true); // 1-based
      const strandByte = view.getUint8(base + 8);
      const frame = view.getUint8(base + 9) as 0 | 1 | 2;
      const lengthAa = view.getUint32(base + 10, true);

      if (start < 1 || start > len || end < 1 || end > len) {
        throw new Error(
          `WASM orf-engine: ORF ${i} coordinates ${start}..${end} outside 1..${len}`,
        );
      }
      if (strandByte !== 1 && strandByte !== 255) {
        throw new Error(`WASM orf-engine: ORF ${i} has invalid strand byte ${strandByte}`);
      }
      if (frame > 2) {
        throw new Error(`WASM orf-engine: ORF ${i} has invalid frame ${frame}`);
      }
      if (lengthAa < 1) {
        throw new Error(`WASM orf-engine: ORF ${i} has invalid amino-acid length ${lengthAa}`);
      }

      const strand: 1 | -1 = strandByte === 1 ? 1 : -1;
      if (strand === -1 && rcScanSeq === null) {
        rcScanSeq = reverseComplement(scanSeq);
      }

      // Compute the protein string (not returned by WASM — computed here so the
      // output shape matches the TS findOrfs exactly).
      const protein = computeProtein(
        upper,
        scanSeq,
        rcScanSeq,
        start,
        end,
        strand,
        frame,
        len,
        isCircular,
        lengthAa,
        initiatorMet,
        geneticCode,
      );
      if (protein.length !== lengthAa) {
        throw new Error(
          `WASM orf-engine: ORF ${i} protein length ${protein.length} did not match ${lengthAa}`,
        );
      }

      orfs[i] = { start, end, strand, frame, lengthAa, protein,
        ...(protein.includes("X") ? { hasUnresolvedCodons: true as const } : {}) };
    }

    return orfs;
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("ORF scan produced")) {
      throw err;
    }
    // A trapped scan or malformed buffer may leave the shared WASM instance in
    // an unknown state. Reset the lazy runtime so the caller can use the TS
    // fallback now and a later request can retry initialization safely.
    resetWasmState();
    throw err;
  }
}

// ── Internal protein computation ──────────────────────────────────────────────

/**
 * Reconstruct the protein string for a single decoded WASM ORF.
 *
 * The WASM engine returns 1-based coordinates on the original (non-doubled)
 * sequence, matching the TS findOrfs convention. For circular ORFs that span
 * the origin start > end; the TS implementation stores them as-is with
 * start > end (mod len).
 */
function computeProtein(
  upper: string,
  scanSeq: string,           // upper (+ upper for circular)
  rcScanSeq: string | null,  // reverseComplement(scanSeq), computed lazily
  start: number,             // 1-based, from WASM
  end: number,               // 1-based, from WASM
  strand: 1 | -1,
  _frame: 0 | 1 | 2,
  len: number,
  isCircular: boolean,
  lengthAa: number,
  initiatorMet: boolean,
  geneticCode: number,
): string {
  const applyInitiator = (protein: string): string =>
    initiatorMet && protein.length > 0 && protein.charCodeAt(0) !== 77
      ? `M${protein.slice(1)}`
      : protein;

  if (strand === 1) {
    // Forward strand: extract the coding sequence from scanSeq (0-based).
    // start is 1-based start codon position; stop codon ends at end (1-based).
    // The coding region is [start-1 .. end-3) (excludes the stop codon).
    let cds: string;
    if (!isCircular || start <= end) {
      // Linear or non-wrapping ORF.
      const s0 = start - 1;      // 0-based start codon
      const e0 = end - 3;        // 0-based last nt before stop
      cds = upper.slice(s0, e0);
    } else {
      // Circular, wrapping: start is near end of sequence, stop near the start.
      // scanSeq is doubled so we can extract straight across the junction.
      const s0 = start - 1;
      const stopEnd = end + len - 1;  // position in doubled seq (0-based end of stop)
      cds = scanSeq.slice(s0, stopEnd - 2);
    }
    let protein = translate(cds, { frame: 0, geneticCode });

    // Sanity-fallback: the `start <= end` heuristic mis-classifies forward-strand
    // wrap ORFs whose coords were already normalized to [1..len] by the Rust
    // engine (e.g. start=478, end=481 on a 500-bp plasmid is a wrap, not a 3-nt
    // ORF). When the linear branch yields the wrong protein length, recompute
    // via the circular/doubled-sequence path that mirrors how the TS finder
    // handles wraps.
    if (isCircular && protein.length !== lengthAa) {
      const s0 = start - 1;
      const stopEnd = end + len - 1;
      const wrapCds = scanSeq.slice(s0, stopEnd - 2);
      const wrapProtein = translate(wrapCds, { frame: 0, geneticCode });
      if (wrapProtein.length === lengthAa) {
        protein = wrapProtein;
      } else {
        throw new Error("WASM orf-engine: could not reconstruct circular forward ORF protein");
      }
    }

    return applyInitiator(protein);
  } else {
    // Reverse strand.
    // The WASM engine stores minus-strand ORF coordinates in the same
    // convention as the TS impl: top-strand 1-based positions after the
    // RC coordinate mapping. We need to reverse that mapping to extract
    // the coding sequence from the RC strand.
    const rc = rcScanSeq!;
    const scanLen = scanSeq.length;

    let rcStart0: number; // 0-based start of initiator codon on rcScanSeq
    let rcStopEnd1: number; // 1-based end of stop codon on rcScanSeq

    if (!isCircular || start <= end) {
      rcStart0 = scanLen - end;       // 0-based
      rcStopEnd1 = scanLen - start + 1;
    } else {
      const doubledEnd = end + len;
      rcStart0 = scanLen - doubledEnd;
      rcStopEnd1 = scanLen - start + 1;
    }

    // CDS on RC strand: from rcStart0 to (rcStopEnd1 - 3) exclusive.
    const cds = rc.slice(rcStart0, rcStopEnd1 - 3);
    let protein = translate(cds, { frame: 0, geneticCode });

    // If the linear start <= end check misses a circular wrap ORF whose
    // coordinates were normalized modulo len, retry on the doubled RC buffer.
    if (isCircular && protein.length !== lengthAa) {
      const doubledEnd = end + len;
      const wrapRcStart0 = scanLen - doubledEnd;
      const wrapRcStopEnd1 = scanLen - start + 1;
      if (wrapRcStart0 >= 0 && wrapRcStopEnd1 - 3 <= rc.length) {
        const wrapCds = rc.slice(wrapRcStart0, wrapRcStopEnd1 - 3);
        const wrapProtein = translate(wrapCds, { frame: 0, geneticCode });
        if (wrapProtein.length === lengthAa) {
          return applyInitiator(wrapProtein);
        }
      }
      throw new Error("WASM orf-engine: could not reconstruct circular reverse ORF protein");
    }
    return applyInitiator(protein);
  }
}
