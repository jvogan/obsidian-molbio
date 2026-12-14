/**
 * restriction-wasm.ts — WASM-accelerated restriction-site scanner.
 *
 * Wraps the Rust/WASM EnzymeSet class from restriction_engine.js behind a
 * lazy-init pattern. Call findRestrictionSitesWasm() instead of the TS
 * findRestrictionSites() when useWasmRestriction is enabled.
 *
 * The plugin calls setEmbeddedRestrictionWasm() during load, so every supported
 * install uses the bytes embedded in main.js. Standalone wasm-pack files are
 * build/test inputs only and are not part of the runtime install.
 *
 * The EnzymeSet is cached keyed by the serialised enzyme fingerprint so
 * repeat calls with the same enzyme list reuse the pre-compiled patterns.
 */

import {
  annotateRestrictionMethylationRange,
  isBuiltInRestrictionEnzyme,
  type Enzyme,
  type RestrictionScanOptions,
  type RestrictionSite,
} from "./restrict";
import { decodeEmbeddedWasm, type EmbeddedWasmSource } from "../util/embedded-wasm";

// ── Internal types (mirrors restriction_engine.d.ts) ─────────────────────────

interface EnzymeSetHandle {
  free(): void;
  len(): number;
  scan_binary(sequence: string, is_circular: boolean): Uint8Array;
  scan_json(sequence: string, is_circular: boolean): string;
}

interface CachedEnzymeSet {
  enzymeSet: EnzymeSetHandle;
  enzymes: Enzyme[];
}

interface WasmGlue {
  initSync(opts: { module: Uint8Array }): unknown;
  EnzymeSet: new (enzyme_patterns_json: string) => EnzymeSetHandle;
}

// ── WASM module state ─────────────────────────────────────────────────────────

let wasmReady = false;
let initPromise: Promise<void> | null = null;
let glue: WasmGlue | null = null;
const enzymeSetCache = new Map<string, CachedEnzymeSet>();
let embeddedGlue: WasmGlue | null = null;
let embeddedWasmBase64: EmbeddedWasmSource | null = null;
let initGeneration = 0;

export function setEmbeddedRestrictionWasm(
  wasmGlue: WasmGlue,
  wasmBase64: EmbeddedWasmSource,
  _pluginId?: string,
  _pluginDir?: string,
): void {
  // wasm-bindgen initSync is idempotent inside a generated glue module. A
  // different base64 blob with the same glue object cannot swap an already
  // initialized module, so only a new glue object resets live state. Before
  // first init, updating embeddedWasmBase64 is still honored.
  const changed = embeddedGlue !== wasmGlue;
  embeddedGlue = wasmGlue;
  embeddedWasmBase64 = wasmBase64;
  if (changed) {
    resetWasmState();
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function resetWasmState(): void {
  for (const cached of enzymeSetCache.values()) {
    try {
      cached.enzymeSet.free();
    } catch {
      // Best effort only; stale handles must not block reinitialization.
    }
  }
  enzymeSetCache.clear();
  wasmReady = false;
  initPromise = null;
  glue = null;
  initGeneration++;
}

/** Release compiled enzyme handles and force a clean lazy init on next use. */
export function disposeRestrictionWasm(): void {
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
        throw new Error("WASM restriction-engine: init superseded");
      }
      registeredGlue.initSync({ module });
      if (generation !== initGeneration) throw new Error("WASM restriction-engine: init superseded");
      glue = registeredGlue;
      wasmReady = true;
      return;
    }

    throw new Error("WASM restriction-engine: embedded runtime was not registered");
  })().catch((err) => {
    if (initPromise === promise) {
      initPromise = null;
    }
    throw err;
  });

  initPromise = promise;
  return promise;
}

// ── Enzyme fingerprint ────────────────────────────────────────────────────────

const WASM_ENZYME_FP_PART_CACHE = new WeakMap<Enzyme, string>();
const WASM_ENZYME_SET_FP_CACHE = new WeakMap<readonly Enzyme[], { len: number; value: string }>();

function enzymeWasmFingerprintPart(e: Enzyme): string {
  return JSON.stringify({
    name: e.name,
    recognition: e.recognition,
    palindromic: e.palindromic,
    overhang: e.overhang,
    cutGeometry: e.cutGeometry
      ? {
          topCutOffset: e.cutGeometry.topCutOffset,
          bottomCutOffset: e.cutGeometry.bottomCutOffset,
        }
      : null,
    methylationRequirement: e.methylationRequirement ?? null,
    digestUnavailableReason: e.digestUnavailableReason ?? null,
    methylationSensitivity: e.methylationSensitivity ?? null,
    typeIIs: e.typeIIs
      ? {
          cutOffset: e.typeIIs.cutOffset,
          topCutOffset: e.typeIIs.topCutOffset ?? null,
          bottomCutOffset: e.typeIIs.bottomCutOffset ?? null,
          overhangLength: e.typeIIs.overhangLength,
          overhangSide: e.typeIIs.overhangSide,
        }
      : null,
  });
}

function fingerprint(enzymes: readonly Enzyme[]): string {
  const len = enzymes.length;
  const cached = WASM_ENZYME_SET_FP_CACHE.get(enzymes);
  if (cached && cached.len === len) return cached.value;

  const parts = new Array<string>(len);
  let allBuiltIn = true;
  for (let i = 0; i < len; i++) {
    const e = enzymes[i];
    if (isBuiltInRestrictionEnzyme(e)) {
      let part = WASM_ENZYME_FP_PART_CACHE.get(e);
      if (part === undefined) {
        part = enzymeWasmFingerprintPart(e);
        WASM_ENZYME_FP_PART_CACHE.set(e, part);
      }
      parts[i] = part;
    } else {
      allBuiltIn = false;
      parts[i] = enzymeWasmFingerprintPart(e);
    }
  }
  parts.sort();
  const value = parts.join("|");
  if (allBuiltIn) {
    WASM_ENZYME_SET_FP_CACHE.set(enzymes, { len, value });
  }
  return value;
}

function cloneEnzyme(enzyme: Enzyme): Enzyme {
  return {
    ...enzyme,
    ...(enzyme.methylationSensitivity ? { methylationSensitivity: enzyme.methylationSensitivity.map((rule) => ({ ...rule })) } : {}),
    ...(enzyme.cutGeometry ? { cutGeometry: { ...enzyme.cutGeometry } } : {}),
    ...(enzyme.typeIIs ? { typeIIs: { ...enzyme.typeIIs } } : {}),
  };
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Scan sequence for all sites of enzymes using the WASM engine.
 *
 * Returns the same RestrictionSite[] shape as the TS findRestrictionSites.
 * Throws if WASM init fails or the binary output is malformed — the caller
 * should catch and fall back to the TS implementation.
 */
export async function findRestrictionSitesWasm(
  sequence: string,
  enzymes: readonly Enzyme[],
  topology: "circular" | "linear",
  options?: RestrictionScanOptions,
): Promise<RestrictionSite[]> {
  if (typeof sequence !== "string") {
    throw new TypeError("WASM restriction-engine: sequence must be a string");
  }
  if (topology !== "linear" && topology !== "circular") {
    throw new RangeError("WASM restriction-engine: topology must be linear or circular");
  }
  if (!Array.isArray(enzymes)) {
    throw new TypeError("WASM restriction-engine: enzymes must be an array");
  }
  // The compact ABI stores the enzyme index in an unsigned 16-bit field.
  // Refuse a larger table instead of wrapping an index onto the wrong enzyme.
  if (enzymes.length > 0x10000) {
    throw new RangeError("WASM restriction-engine: at most 65,536 enzyme patterns are supported");
  }
  const seqLen = sequence.length;
  let needsLengthFilter = false;
  for (let i = 0; i < enzymes.length; i++) {
    const enzyme = enzymes[i];
    if (
      !enzyme
      || typeof enzyme.name !== "string"
      || !enzyme.name.trim()
      || typeof enzyme.recognition !== "string"
      || !/^[ACGTRYSWKMBDHVNU]+$/i.test(enzyme.recognition)
      || typeof enzyme.palindromic !== "boolean"
    ) {
      throw new TypeError("WASM restriction-engine: every enzyme needs a name, a non-empty IUPAC recognition sequence, and palindromic metadata");
    }
    if (enzyme.recognition.length > seqLen) needsLengthFilter = true;
  }
  if (seqLen === 0 || enzymes.length === 0) return [];
  const scannableEnzymes = needsLengthFilter
    ? enzymes.filter((enzyme) => enzyme.recognition.length <= seqLen)
    : enzymes;
  if (scannableEnzymes.length === 0) return [];

  await ensureWasmInit();
  if (!glue) throw new Error("WASM restriction-engine: module not loaded");

  const key = fingerprint(scannableEnzymes);
  let cached = enzymeSetCache.get(key);
  if (!cached) {
    const enzymeSnapshot = scannableEnzymes.map(cloneEnzyme);
    // The Rust parser (wasm/restriction-engine/src/lib.rs parse_object) requires
    // `palindromic` on every pattern object and skips patterns missing it; emit
    // it explicitly.
    const patterns = enzymeSnapshot.map((e) => ({
      name: e.name,
      site: e.recognition,
      palindromic: e.palindromic,
    }));
    const enzymeSet = new glue.EnzymeSet(JSON.stringify(patterns));
    const compiledLength = enzymeSet.len();
    if (compiledLength !== enzymeSnapshot.length) {
      try {
        enzymeSet.free();
      } catch {
        // Ignore cleanup failures; throwing here triggers the TypeScript fallback.
      }
      throw new Error(
        `WASM restriction-engine: compiled ${compiledLength} enzyme pattern${compiledLength === 1 ? "" : "s"} for ${enzymeSnapshot.length} input enzyme${enzymeSnapshot.length === 1 ? "" : "s"}`,
      );
    }
    cached = {
      enzymeSet,
      enzymes: enzymeSnapshot,
    };
    enzymeSetCache.set(key, cached);
  }

  const activeCache = cached;

  try {
    const isCircular = topology === "circular";
    const upper = sequence.toUpperCase();
    const buf = activeCache.enzymeSet.scan_binary(upper, isCircular);
    const compiledEnzymes = activeCache.enzymes;

    // Decode compact binary format:
    //   [0..4)   u32 LE  — N (number of hits)
    //   per hit (6 bytes):
    //     [0..2)  u16 LE  — enzyme index
    //     [2..6)  u32 LE  — packed: bits[30:0] = 1-based pos, bit[31] = strand
    if (buf.byteLength < 4) {
      throw new Error("WASM restriction-engine: binary output truncated");
    }
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const n = view.getUint32(0, true);

    const expectedBytes = 4 + n * 6;
    if (buf.byteLength !== expectedBytes) {
      throw new Error(
        `WASM restriction-engine: malformed binary size (expected ${expectedBytes} bytes, got ${buf.byteLength})`,
      );
    }

    // Clone each enzyme snapshot at most once per scan so callers cannot mutate
    // the cached snapshots while avoiding per-hit deep clones on dense genomes.
    const perScanEnzymes = new Array<Enzyme | undefined>(compiledEnzymes.length);
    const sites = new Array<RestrictionSite>(n);
    for (let i = 0; i < n; i++) {
      const base = 4 + i * 6;
      const enzymeIdx = view.getUint16(base, true);
      const packed = view.getUint32(base + 2, true);
      const position = packed & 0x7fffffff;
      const strand = (packed >>> 31) ? -1 : 1;

      if (enzymeIdx >= compiledEnzymes.length) {
        throw new Error(`WASM restriction-engine: enzyme index ${enzymeIdx} out of range`);
      }
      if (position < 1 || position > seqLen) {
        throw new Error(`WASM restriction-engine: position ${position} out of range for ${seqLen} bp sequence`);
      }

      let enzymeRef = perScanEnzymes[enzymeIdx];
      if (enzymeRef === undefined) {
        enzymeRef = cloneEnzyme(compiledEnzymes[enzymeIdx]);
        perScanEnzymes[enzymeIdx] = enzymeRef;
      }

      sites[i] = {
        enzyme: enzymeRef,
        position,
        strand: strand as 1 | -1,
      };
    }

    sites.sort(
      (a, b) => a.position - b.position || a.enzyme.name.localeCompare(b.enzyme.name) || b.strand - a.strand,
    );

    return annotateRestrictionMethylationRange(sites, 0, sites.length, upper, topology, options);
  } catch (err) {
    // A trapped scan or malformed binary can leave the wasm-bindgen handle in
    // an unknown state. Evict only the failing fingerprint so the current call
    // falls back to TypeScript and the next call can compile a fresh handle.
    if (enzymeSetCache.get(key) === activeCache) {
      enzymeSetCache.delete(key);
    }
    try {
      activeCache.enzymeSet.free();
    } catch {
      // Best effort; preserve the original scan/decode failure for the caller.
    }
    throw err;
  }
}
