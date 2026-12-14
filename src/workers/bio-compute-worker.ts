/**
 * bio-compute-worker.ts — Dedicated Web Worker for CPU-heavy bioinformatics jobs.
 *
 * Offloads two main-thread blockers while keeping zero Obsidian/DOM imports:
 *   1. Bundled-genome CRISPR off-target searches (caches OffTargetIndex once per genomeId).
 *   2. Nearest-neighbor PCR & sequencing primer design (designPrimerPairs / designSinglePrimers).
 *
 * Communication uses a transferred MessagePort ("init-port") when available,
 * falling back to self.postMessage otherwise.
 */

import { initSync, OffTargetIndex } from "../wasm/offtarget-engine/offtarget_engine.js";
import {
  validateOffTargetSearchPayload,
  type RawOffTargetSearchPayload,
} from "../plasmid/offtarget-validation";
import {
  designPrimerPairs,
  designSinglePrimers,
  type PrimerCandidate,
  type PrimerPair,
  type PrimerPairOptions,
  type SinglePrimerOptions,
} from "../plasmid/primer";

export interface OffTargetWorkerQuery {
  guide: string;
  pam: string;
  maxMismatches: number;
}

export interface OffTargetWorkerMetadata {
  organism: string;
  genomeSize: number;
  chromosomes: string[];
}

export interface OffTargetWorkerSearchResult {
  guide: string;
  pam: string;
  maxMismatches: number;
  organism: string;
  genomeSize: number;
  chromosomes: string[];
  hits: Array<{
    chrom: string;
    pos: number;
    strand: "+" | "-";
    mismatches: number;
    protospacer: string;
    pamSeq: string;
  }>;
  scanMs: number;
}

export interface OffTargetWorkerBatchResult extends OffTargetWorkerMetadata {
  results: OffTargetWorkerSearchResult[];
}

interface WorkerRequest {
  id: number;
  type:
    | "init-port"
    | "ping"
    | "abort"
    | "offtarget-load"
    | "offtarget-search-batch"
    | "offtarget-evict"
    | "design-primer-pairs"
    | "design-single-primers";
  targetId?: number;
  genomeId?: string;
  wasmBytes?: Uint8Array;
  indexBytes?: Uint8Array;
  queries?: OffTargetWorkerQuery[];
  template?: string;
  targetStart?: number;
  targetEnd?: number;
  pairOptions?: PrimerPairOptions;
  singleOptions?: SinglePrimerOptions;
}

interface WorkerResponse {
  id: number;
  ok: boolean;
  result?:
    | "pong"
    | OffTargetWorkerMetadata
    | OffTargetWorkerBatchResult
    | PrimerPair[]
    | { forward: PrimerCandidate | null; reverse: PrimerCandidate | null }
    | null;
  error?: string;
  errorName?: string;
  completedCount?: number;
}

interface CachedGenomeEntry extends OffTargetWorkerMetadata {
  handle: OffTargetIndex;
}

let port: MessagePort | null = null;
let offTargetWasmInitialized = false;
const cachedGenomes = new Map<string, CachedGenomeEntry>();
// Running batches by request id, each with its cancelled flag. A batch removes its
// own entry when it ends. Only a batch yields, so only a batch can see an abort; an
// abort for any other request arrives after that request has ended and is ignored.
const runningBatches = new Map<number, boolean>();

function postMsg(message: WorkerResponse): void {
  if (port) {
    port.postMessage(message);
  } else {
    (self as unknown as Worker).postMessage(message);
  }
}

function yieldMacrotask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function ensureOffTargetWasm(wasmBytes?: Uint8Array): void {
  if (offTargetWasmInitialized) return;
  if (!wasmBytes || wasmBytes.byteLength === 0) {
    throw new Error("offtarget-engine: WASM bytes are required for worker initialization");
  }
  initSync({ module: wasmBytes });
  offTargetWasmInitialized = true;
}

function loadOrGetGenome(
  genomeId: string,
  wasmBytes?: Uint8Array,
  indexBytes?: Uint8Array,
): CachedGenomeEntry {
  const existing = cachedGenomes.get(genomeId);
  if (existing) return existing;

  ensureOffTargetWasm(wasmBytes);
  if (!indexBytes || indexBytes.byteLength === 0) {
    throw new Error(`offtarget-engine: index bytes are required to load "${genomeId}"`);
  }

  const handle = new OffTargetIndex(indexBytes);
  try {
    const organism = handle.name();
    const genomeSize = handle.genome_size();
    const chromosomes = handle.chromosome_names().split(",").filter(Boolean);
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
    const entry: CachedGenomeEntry = { handle, organism, genomeSize, chromosomes };
    cachedGenomes.set(genomeId, entry);
    return entry;
  } catch (err) {
    try {
      handle.free();
    } catch {
      // Ignore cleanup errors and propagate the validation error.
    }
    throw err;
  }
}

function evictGenome(genomeId?: string): void {
  if (genomeId) {
    const entry = cachedGenomes.get(genomeId);
    if (entry) {
      cachedGenomes.delete(genomeId);
      try {
        entry.handle.free();
      } catch {
        // Best-effort WASM release.
      }
    }
    return;
  }
  for (const entry of cachedGenomes.values()) {
    try {
      entry.handle.free();
    } catch {
      // Continue releasing remaining handles.
    }
  }
  cachedGenomes.clear();
}

function runSingleOffTargetQuery(
  entry: CachedGenomeEntry,
  query: OffTargetWorkerQuery,
): OffTargetWorkerSearchResult {
  const { guide, pam, maxMismatches } = query;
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
  const json = entry.handle.search_json(normalizedGuide, normalizedPam, maxMismatches);
  const parsed = JSON.parse(json) as RawOffTargetSearchPayload;
  validateOffTargetSearchPayload(parsed, {
    guide: normalizedGuide,
    pam: normalizedPam,
    maxMismatches,
    genomeSize: entry.genomeSize,
    chromosomes: entry.chromosomes,
  });
  const elapsed = performance.now() - start;

  return {
    guide: parsed.guide,
    pam: parsed.pam,
    maxMismatches: parsed.max_mismatches,
    organism: entry.organism,
    genomeSize: entry.genomeSize,
    chromosomes: entry.chromosomes,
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

async function handleRequest(event: MessageEvent<WorkerRequest>): Promise<void> {
  const req = event.data;
  const { id, type } = req;

  if (type === "ping") {
    postMsg({ id, ok: true, result: "pong" });
    return;
  }

  if (type === "abort") {
    const target = req.targetId;
    if (target !== undefined && runningBatches.has(target)) runningBatches.set(target, true);
    return;
  }

  if (type === "offtarget-evict") {
    evictGenome(req.genomeId);
    postMsg({ id, ok: true, result: null });
    return;
  }

  let completedCount = 0;
  try {
    if (type === "offtarget-load") {
      const genomeId = req.genomeId ?? "";
      const entry = loadOrGetGenome(genomeId, req.wasmBytes, req.indexBytes);
      postMsg({
        id,
        ok: true,
        result: {
          organism: entry.organism,
          genomeSize: entry.genomeSize,
          chromosomes: entry.chromosomes,
        },
      });
      return;
    }

    if (type === "offtarget-search-batch") {
      runningBatches.set(id, false);
      const genomeId = req.genomeId ?? "";
      const queries = req.queries ?? [];
      const entry = loadOrGetGenome(genomeId, req.wasmBytes, req.indexBytes);
      const results: OffTargetWorkerSearchResult[] = [];
      for (let i = 0; i < queries.length; i++) {
        if (runningBatches.get(id)) return;
        // An eviction during the yield freed this entry's handle. A reload under
        // the same ID caches a new entry, so compare the entry, not the ID.
        if (cachedGenomes.get(genomeId) !== entry) throw new Error("Index evicted during batch");
        results.push(runSingleOffTargetQuery(entry, queries[i]));
        completedCount = results.length;
        // Yield between guides so an incoming abort message can cancel a multi-guide batch.
        if (i + 1 < queries.length) {
          await yieldMacrotask();
        }
      }
      postMsg({
        id,
        ok: true,
        result: {
          organism: entry.organism,
          genomeSize: entry.genomeSize,
          chromosomes: entry.chromosomes,
          results,
        },
      });
      return;
    }

    if (type === "design-primer-pairs") {
      const result = designPrimerPairs(
        req.template ?? "",
        req.targetStart ?? 1,
        req.targetEnd ?? 1,
        req.pairOptions,
      );
      postMsg({ id, ok: true, result });
      return;
    }

    if (type === "design-single-primers") {
      const result = designSinglePrimers(
        req.template ?? "",
        req.targetStart ?? 1,
        req.targetEnd ?? 1,
        req.singleOptions,
      );
      postMsg({ id, ok: true, result });
      return;
    }

    postMsg({ id, ok: false, error: `Unknown request type: ${String(type)}` });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    const errorName = err instanceof Error ? err.name : undefined;
    postMsg({ id, ok: false, error, errorName, completedCount });
  } finally {
    runningBatches.delete(id);
  }
}

self.onmessage = (event: MessageEvent<WorkerRequest>) => {
  if (event.data?.type === "init-port" && event.ports[0]) {
    port = event.ports[0];
    port.onmessage = (ev: MessageEvent<WorkerRequest>) => {
      void handleRequest(ev);
    };
    port.start();
    return;
  }
  void handleRequest(event);
};

export {};
