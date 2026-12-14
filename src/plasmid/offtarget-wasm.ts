/**
 * offtarget-wasm.ts — WASM-accelerated packaged-reference off-target search.
 *
 * Wraps the Rust/WASM OffTargetIndex class from offtarget_engine.js behind a
 * lazy-init pattern. Call loadOffTargetEngine() to get an engine bound to one
 * packaged reference index (e.g. `assets/genomes/ecoli-k12.fmi`).
 *
 * The plugin calls setEmbeddedOffTargetWasm() during load, so every supported
 * install uses the bytes embedded in main.js. Standalone wasm-pack files are
 * build/test inputs only; the .fmi genome indexes remain separate assets.
 *
 * Genome index files (.fmi) live under `assets/genomes/` and are loaded via
 * `app.vault.adapter.readBinary` (same lazy-load pattern as viewer-3dmol.ts).
 *
 * Scope: returns mismatch-only hits (Hamming distance) with PAM-seeded scan
 * on both strands. Bulges are not supported.
 */

import type { App } from "obsidian";
import { MOLBIO_PLUGIN_ID, LEGACY_MOLBIO_PLUGIN_ID } from "../plugin-id";
import { downloadVerifiedReleaseAsset } from "../runtime-release-assets";
import { notify } from "../util/notify";
import { verifyCachedBytes } from "../verified-cache";
import { decodeEmbeddedWasm, type EmbeddedWasmSource } from "../util/embedded-wasm";
import {
  getBioComputeWorkerClient,
  type OffTargetBatchError,
  type OffTargetWorkerBatchResult,
  type OffTargetWorkerMetadata,
} from "../bio-compute-worker-client";
import {
  validateOffTargetSearchPayload,
  type RawOffTargetSearchPayload,
} from "./offtarget-validation";

// ── Internal types (mirrors offtarget_engine.d.ts) ───────────────────────────

interface OffTargetIndexHandle {
  free(): void;
  name(): string;
  genome_size(): number;
  n_chromosomes(): number;
  chromosome_names(): string;
  search(guide: string, pam: string, maxMismatches: number): Uint8Array;
  search_json(guide: string, pam: string, maxMismatches: number): string;
}

interface OffTargetWasmGlue {
  initSync(opts: { module: Uint8Array }): unknown;
  OffTargetIndex: new (bytes: Uint8Array) => OffTargetIndexHandle;
}

// ── WASM module state ────────────────────────────────────────────────────────

let wasmReady = false;
let initPromise: Promise<void> | null = null;
let glue: OffTargetWasmGlue | null = null;
let embeddedGlue: OffTargetWasmGlue | null = null;
let embeddedWasmBase64: EmbeddedWasmSource | null = null;
let decodedWasmBytes: Uint8Array | null = null;
let runtimePluginId = MOLBIO_PLUGIN_ID;
let initGeneration = 0;

/** Plugin-load hook (mirrors restriction-wasm / orf-wasm). */
export function setEmbeddedOffTargetWasm(
  wasmGlue: OffTargetWasmGlue,
  wasmBase64: EmbeddedWasmSource,
  pluginId = MOLBIO_PLUGIN_ID,
  _pluginDir?: string,
): void {
  const changed = embeddedGlue !== wasmGlue
    || runtimePluginId !== pluginId;
  if (changed) {
    disposeOffTargetWasm();
  }
  embeddedGlue = wasmGlue;
  embeddedWasmBase64 = wasmBase64;
  runtimePluginId = pluginId;
}

// ── Catalogue of packaged reference indexes ──────────────────────────────────

export interface BundledGenomeMeta {
  /** Stable id used in UI selects (e.g. `"ecoli-k12"`). */
  id: string;
  /** Display name shown to users (e.g. `"E. coli K-12 MG1655"`). */
  label: string;
  /** NCBI accession of the source assembly. */
  accession: string;
  /** Path within the plugin install (relative to vault config plugins dir). */
  path: string;
  /** Approximate file size in bytes — for display only. */
  approxBytes: number;
  /** Exact release asset size and digest used for verified first-use download. */
  exactBytes: number;
  sha256: string;
  releaseFilename: string;
}

export const BUNDLED_GENOMES: BundledGenomeMeta[] = [
  {
    id: "ecoli-k12",
    label: "E. coli K-12 MG1655",
    accession: "NC_000913.3",
    path: "assets/genomes/ecoli-k12.fmi",
    approxBytes: 1_160_000,
    exactBytes: 1_160_493,
    sha256: "cc71a2411c113be33368963f905db5feca4f57f770f4e2cb580f59453688df44",
    releaseFilename: "ecoli-k12.fmi",
  },
  {
    id: "scerevisiae-s288c",
    label: "S. cerevisiae S288C (~3 MB)",
    accession: "GCF_000146045.2",
    path: "assets/genomes/scerevisiae-s288c.fmi",
    approxBytes: 3_040_000,
    exactBytes: 3_039_869,
    sha256: "7db5f02c21e399a02ec8f035d2def070c1e2d3d72645339a5090112f0da2f6c2",
    releaseFilename: "scerevisiae-s288c.fmi",
  },
  {
    id: "lambda-phage",
    label: "Lambda phage (~12 KB index)",
    accession: "NC_001416.1",
    path: "assets/genomes/lambda-phage.fmi",
    approxBytes: 12_200,
    exactBytes: 12_206,
    sha256: "8a3fb0cc426c822c6f3b9ee1e1547ed16c6923c0bd2bf947e71bb4cc844108a8",
    releaseFilename: "lambda-phage.fmi",
  },
];

// ── Helpers ──────────────────────────────────────────────────────────────────

function resetWasmState(): void {
  wasmReady = false;
  initPromise = null;
  glue = null;
  decodedWasmBytes = null;
  initGeneration++;
}

async function decodeRegisteredWasm(generation: number): Promise<Uint8Array> {
  if (decodedWasmBytes && generation === initGeneration) {
    return decodedWasmBytes;
  }
  const payload = embeddedWasmBase64;
  if (!payload) {
    throw new Error("WASM offtarget-engine: embedded runtime was not registered");
  }
  const bytes = await decodeEmbeddedWasm(payload);
  if (generation !== initGeneration || payload !== embeddedWasmBase64) {
    throw new Error("WASM offtarget-engine: init superseded");
  }
  decodedWasmBytes = bytes;
  return bytes;
}

function initSyncMainThread(generation: number, predecodedBytes?: Uint8Array): OffTargetWasmGlue {
  if (wasmReady && glue) return glue;
  if (!embeddedGlue) {
    throw new Error("WASM offtarget-engine: embedded runtime was not registered");
  }
  if (!predecodedBytes) {
    throw new Error("Reference off-target engine failed to initialize.");
  }
  const registeredGlue = embeddedGlue;
  registeredGlue.initSync({ module: predecodedBytes });
  if (generation !== initGeneration) {
    throw new Error("WASM offtarget-engine: init superseded");
  }
  glue = registeredGlue;
  wasmReady = true;
  return registeredGlue;
}

// ── WASM init (lazy, idempotent) ─────────────────────────────────────────────

function ensureWasmInit(predecodedBytes?: Uint8Array): Promise<void> {
  if (wasmReady) return Promise.resolve();
  if (initPromise) return initPromise;

  const generation = initGeneration;
  const promise = (async () => {
    if (embeddedGlue && embeddedWasmBase64) {
      const registeredGlue = embeddedGlue;
      const payload = embeddedWasmBase64;
      const module = predecodedBytes ?? await decodeEmbeddedWasm(payload);
      if (generation !== initGeneration || payload !== embeddedWasmBase64) {
        throw new Error("WASM offtarget-engine: init superseded");
      }
      decodedWasmBytes = module;
      registeredGlue.initSync({ module });
      if (generation !== initGeneration) {
        throw new Error("WASM offtarget-engine: init superseded");
      }
      glue = registeredGlue;
      wasmReady = true;
      return;
    }

    throw new Error("WASM offtarget-engine: embedded runtime was not registered");
  })().catch((err) => {
    if (initPromise === promise) {
      initPromise = null;
    }
    throw err;
  });

  initPromise = promise;
  return promise;
}

// ── Index file loader (via app.vault.adapter.readBinary) ─────────────────────

/**
 * Resolve the candidate paths for a bundled index. We try the canonical
 * MOLBIO_PLUGIN_ID first, then the legacy install dir.
 */
function indexCandidatePaths(app: App, indexPath: string): string[] {
  const cfg = app.vault.configDir;
  const ids = [runtimePluginId];
  if (runtimePluginId === MOLBIO_PLUGIN_ID) {
    ids.push(LEGACY_MOLBIO_PLUGIN_ID);
  }
  return ids.map((id) => `${cfg}/plugins/${id}/${indexPath}`);
}

async function readIndexBytes(app: App, meta: BundledGenomeMeta): Promise<Uint8Array> {
  const candidates = indexCandidatePaths(app, meta.path);
  const errors: string[] = [];
  for (const p of candidates) {
    try {
      const buf = await app.vault.adapter.readBinary(p);
      const bytes = new Uint8Array(buf);
      const verification = await verifyCachedBytes(bytes, {
        sizeBytes: meta.exactBytes,
        sha256: meta.sha256,
      });
      if (verification.ok) return bytes;
      errors.push(
        `${p}: cached index failed ${verification.reason ?? "integrity"} verification`,
      );
    } catch (err) {
      errors.push(`${p}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  notify.ok(`Downloading ${meta.label} reference index (${Math.ceil(meta.exactBytes / 1024).toLocaleString()} KB) on first use…`);
  try {
    return await downloadVerifiedReleaseAsset(
      app,
      {
        relativePath: meta.path,
        releaseFilename: meta.releaseFilename,
        sizeBytes: meta.exactBytes,
        sha256: meta.sha256,
      },
      runtimePluginId,
    );
  } catch (err) {
    errors.push(`verified release download: ${err instanceof Error ? err.message : String(err)}`);
  }
  throw new OffTargetIndexNotFoundError(
    `offtarget-engine: could not load genome index locally or from the verified public release: ${errors.join("; ")}`,
  );
}

// ── Public types ─────────────────────────────────────────────────────────────

export type OffTargetStrand = "+" | "-";

export interface OffTargetHit {
  chrom: string;
  /** 0-based position of the protospacer 5' end on the reported strand. */
  pos: number;
  strand: OffTargetStrand;
  mismatches: number;
  /** Protospacer (guide-target) sequence, 5'→3' on the reported strand. */
  protospacer: string;
  /** PAM sequence, 5'→3' on the reported strand. */
  pamSeq: string;
}

export interface OffTargetSearchResult {
  guide: string;
  pam: string;
  maxMismatches: number;
  organism: string;
  genomeSize: number;
  chromosomes: string[];
  hits: OffTargetHit[];
  scanMs: number;
}

export interface OffTargetBatchQuery {
  guide: string;
  pam: string;
  maxMismatches: number;
}

export interface OffTargetEngine {
  meta: BundledGenomeMeta;
  organism: string;
  genomeSize: number;
  chromosomes: string[];
  search(guide: string, pam: string, maxMismatches: number): OffTargetSearchResult;
  searchBatch?(
    queries: readonly OffTargetBatchQuery[],
    signal?: AbortSignal,
  ): Promise<OffTargetSearchResult[]>;
  free(): void;
}

export class OffTargetIndexNotFoundError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "OffTargetIndexNotFoundError";
  }
}

// ── Engine factory (cached per genome id) ────────────────────────────────────

const engineCache = new Map<string, Promise<OffTargetEngine>>();
const liveHandles = new Set<OffTargetIndexHandle>();

/** Free cached genome indexes and force a clean lazy init on next use. */
export function disposeOffTargetWasm(): void {
  engineCache.clear();
  for (const handle of liveHandles) {
    try {
      handle.free();
    } catch {
      // Best effort during plugin unload; continue freeing other indexes.
    }
  }
  liveHandles.clear();
  getBioComputeWorkerClient().evictOffTargetGenome();
  resetWasmState();
}

function createAbortError(): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException("Aborted", "AbortError");
  }
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

function executeSyncSearch(
  handle: OffTargetIndexHandle,
  meta: { organism: string; genomeSize: number; chromosomes: string[] },
  guide: string,
  pam: string,
  maxMismatches: number,
): OffTargetSearchResult {
  if (typeof guide !== "string" || !/^[ACGTN]{1,30}$/i.test(guide)) {
    throw new RangeError("offtarget-engine: guide must be 1-30 A/C/G/T/N bases");
  }
  if (typeof pam !== "string" || !/^[ACGTRYSWKMBDHVN]{1,8}$/i.test(pam)) {
    throw new RangeError("offtarget-engine: PAM must be 1-8 DNA IUPAC bases");
  }
  if (
    !Number.isSafeInteger(maxMismatches)
    || maxMismatches < 0
    || maxMismatches > guide.length
    || maxMismatches > 0xff
  ) {
    throw new RangeError(
      `offtarget-engine: maxMismatches must be an integer from 0 through the guide length (${guide.length})`,
    );
  }
  const normalizedGuide = guide.toUpperCase();
  const normalizedPam = pam.toUpperCase();
  const start = performance.now();
  const json = handle.search_json(normalizedGuide, normalizedPam, maxMismatches);
  const parsed = JSON.parse(json) as RawOffTargetSearchPayload;
  validateOffTargetSearchPayload(parsed, {
    guide: normalizedGuide,
    pam: normalizedPam,
    maxMismatches,
    genomeSize: meta.genomeSize,
    chromosomes: meta.chromosomes,
  });
  const elapsed = performance.now() - start;
  return {
    guide: parsed.guide,
    pam: parsed.pam,
    maxMismatches: parsed.max_mismatches,
    organism: meta.organism,
    genomeSize: meta.genomeSize,
    chromosomes: meta.chromosomes,
    hits: parsed.hits.map((h) => ({
      chrom: h.chrom,
      pos: h.pos,
      strand: h.strand,
      mismatches: h.mismatches,
      protospacer: h.protospacer,
      pamSeq: h.pam_seq,
    })),
    scanMs: elapsed,
  };
}

/**
 * Load (and cache) an OffTargetEngine bound to a packaged reference index.
 *
 * When the BioCompute Web Worker is available, the index is initialized once
 * inside the worker so batch searches run completely off the main thread. When
 * workers are unavailable (such as headless tests), it falls back transparently
 * to main-thread WASM execution.
 */
export async function loadOffTargetEngine(
  app: App,
  genomeId: string = "ecoli-k12",
): Promise<OffTargetEngine> {
  const meta = BUNDLED_GENOMES.find((g) => g.id === genomeId);
  if (!meta) {
    throw new Error(`offtarget-engine: unknown genome id "${genomeId}"`);
  }
  const existing = engineCache.get(meta.id);
  if (existing) return existing;

  const generation = initGeneration;
  const promise = (async () => {
    const bioClient = getBioComputeWorkerClient();
    let predecodedWasm: Uint8Array | undefined;
    let indexBytes: Uint8Array | undefined;

    // Prefer the BioCompute Web Worker when available so genome scans never block the UI thread.
    if (bioClient.canUseWorker() && embeddedWasmBase64) {
      predecodedWasm = await decodeRegisteredWasm(generation);
      indexBytes = await readIndexBytes(app, meta);
      if (generation !== initGeneration) {
        throw new Error("offtarget-engine: load superseded while reading genome index");
      }
      let workerMeta: OffTargetWorkerMetadata | null = null;
      try {
        workerMeta = await bioClient.loadOffTargetGenome(meta.id, predecodedWasm, indexBytes);
      } catch (err) {
        const errName = (err as { name?: string })?.name;
        if (err instanceof RangeError || errName === "RangeError" || errName === "AbortError") {
          throw err;
        }
        if (generation !== initGeneration) {
          throw new Error("Reference index load was interrupted by a newer request.");
        }
        console.warn("[molbio] offtarget worker load failed; falling back to main-thread WASM:", err);
      }
      if (generation !== initGeneration) {
        throw new Error("Reference index load was interrupted by a newer request.");
      }
      if (workerMeta) {
        const { organism, genomeSize, chromosomes } = workerMeta;
        const retainedWasm = predecodedWasm;
        const retainedIndex = indexBytes;
        let released = false;
        let syncHandle: OffTargetIndexHandle | null = null;

        const ensureSyncHandle = (): OffTargetIndexHandle => {
          if (syncHandle) return syncHandle;
          const activeGlue = initSyncMainThread(generation, retainedWasm);
          const created = new activeGlue.OffTargetIndex(retainedIndex);
          liveHandles.add(created);
          syncHandle = created;
          return created;
        };

        const release = (): void => {
          if (released) return;
          released = true;
          if (engineCache.get(meta.id) === promise) {
            engineCache.delete(meta.id);
          }
          bioClient.evictOffTargetGenome(meta.id);
          if (syncHandle && liveHandles.delete(syncHandle)) {
            syncHandle.free();
            syncHandle = null;
          }
        };

        const searchSync = (guide: string, pam: string, maxMismatches: number): OffTargetSearchResult => {
          if (released || generation !== initGeneration) {
            throw new Error("offtarget-engine: cannot search a released genome index");
          }
          return executeSyncSearch(
            ensureSyncHandle(),
            { organism, genomeSize, chromosomes },
            guide,
            pam,
            maxMismatches,
          );
        };

        return {
          meta,
          organism,
          genomeSize,
          chromosomes,
          search: searchSync,
          async searchBatch(
            queries: readonly OffTargetBatchQuery[],
            signal?: AbortSignal,
          ): Promise<OffTargetSearchResult[]> {
            if (released || generation !== initGeneration) {
              throw new Error("offtarget-engine: cannot search a released genome index");
            }
            if (signal?.aborted) throw createAbortError();
            if (queries.length === 0) return [];
            let batch: OffTargetWorkerBatchResult | null = null;
            try {
              batch = await bioClient.searchOffTargetBatch(meta.id, queries, {
                wasmBytes: retainedWasm,
                indexBytes: retainedIndex,
                signal,
              });
            } catch (err) {
              const errName = (err as { name?: string })?.name;
              if (signal?.aborted || err instanceof RangeError || errName === "RangeError" || errName === "AbortError") {
                throw err;
              }
              if (released || generation !== initGeneration) {
                throw new Error("offtarget-engine: cannot search a released genome index");
              }
              console.warn("[molbio] offtarget worker batch failed; falling back to main-thread WASM:", err);
            }
            if (signal?.aborted) throw createAbortError();
            if (released || generation !== initGeneration) {
              throw new Error("offtarget-engine: cannot search a released genome index");
            }
            if (batch) {
              return batch.results;
            }
            // Worker unavailable or failed after load; fall back synchronously using the retained bytes.
            const results: OffTargetSearchResult[] = [];
            for (let i = 0; i < queries.length; i++) {
              if (signal?.aborted) throw createAbortError();
              try {
                const q = queries[i];
                results.push(searchSync(q.guide, q.pam, q.maxMismatches));
              } catch (err) {
                if (err instanceof Error) {
                  (err as OffTargetBatchError).completedCount = results.length;
                }
                throw err;
              }
            }
            return results;
          },
          free(): void {
            release();
          },
        } satisfies OffTargetEngine;
      }
    }

    await ensureWasmInit(predecodedWasm);
    if (generation !== initGeneration) {
      throw new Error("offtarget-engine: load superseded during WASM initialization");
    }
    if (!glue) {
      throw new Error("offtarget-engine: WASM glue not loaded after init");
    }
    const activeGlue = glue;

    const bytes = indexBytes ?? await readIndexBytes(app, meta);
    if (generation !== initGeneration) {
      throw new Error("offtarget-engine: load superseded while reading genome index");
    }
    const handle = new activeGlue.OffTargetIndex(bytes);
    liveHandles.add(handle);
    let released = false;

    const release = (): void => {
      if (released) return;
      released = true;
      if (engineCache.get(meta.id) === promise) {
        engineCache.delete(meta.id);
      }
      if (liveHandles.delete(handle)) {
        handle.free();
      }
    };

    let organism: string;
    let genomeSize: number;
    let chromosomes: string[];
    try {
      organism = handle.name();
      genomeSize = handle.genome_size();
      chromosomes = handle.chromosome_names().split(",").filter(Boolean);
      const chromosomeCount = handle.n_chromosomes();
      if (typeof organism !== "string" || !organism.trim()) {
        throw new Error("offtarget-engine: index returned an empty organism name");
      }
      if (!Number.isSafeInteger(genomeSize) || genomeSize < 1) {
        throw new Error("offtarget-engine: index returned an invalid genome size");
      }
      if (
        !Number.isSafeInteger(chromosomeCount)
        || chromosomeCount < 1
        || chromosomes.length !== chromosomeCount
        || chromosomes.some((name) => !name.trim())
        || new Set(chromosomes).size !== chromosomes.length
      ) {
        throw new Error("offtarget-engine: index returned inconsistent chromosome metadata");
      }
    } catch (err) {
      release();
      throw err;
    }

    const searchSync = (guide: string, pam: string, maxMismatches: number): OffTargetSearchResult => {
      if (released || generation !== initGeneration) {
        throw new Error("offtarget-engine: cannot search a released genome index");
      }
      return executeSyncSearch(handle, { organism, genomeSize, chromosomes }, guide, pam, maxMismatches);
    };

    return {
      meta,
      organism,
      genomeSize,
      chromosomes,
      search: searchSync,
      async searchBatch(
        queries: readonly OffTargetBatchQuery[],
        signal?: AbortSignal,
      ): Promise<OffTargetSearchResult[]> {
        if (released || generation !== initGeneration) {
          throw new Error("offtarget-engine: cannot search a released genome index");
        }
        if (signal?.aborted) throw createAbortError();
        const results: OffTargetSearchResult[] = [];
        for (let i = 0; i < queries.length; i++) {
          if (signal?.aborted) throw createAbortError();
          try {
            const q = queries[i];
            results.push(searchSync(q.guide, q.pam, q.maxMismatches));
          } catch (err) {
            if (err instanceof Error) {
              (err as OffTargetBatchError).completedCount = results.length;
            }
            throw err;
          }
        }
        return results;
      },
      free(): void {
        release();
      },
    } satisfies OffTargetEngine;
  })().catch((err) => {
    if (engineCache.get(meta.id) === promise) {
      engineCache.delete(meta.id);
    }
    throw err;
  });

  engineCache.set(meta.id, promise);
  return promise;
}

/** Drop the cached engine for a genome id — used by tests. */
export function _resetOffTargetEngineForTests(): void {
  disposeOffTargetWasm();
}
