/**
 * bio-compute-worker-client.ts — Main-thread client for the BioCompute Web Worker.
 *
 * Lazily spawns a single persistent Worker from embedded bundled source when a
 * supported offloaded operation first runs:
 *   - Bundled-genome CRISPR off-target batch search (caching OffTargetIndex per genomeId)
 *   - Nearest-neighbor primer design (designPrimerPairs / designSinglePrimers)
 *
 * Uses a persistent MessageChannel when available, supports AbortSignal cancellation
 * and request timeouts, and falls back automatically to synchronous execution when
 * Web Workers are unavailable or worker startup fails.
 */

import {
  designPrimerPairs as designPrimerPairsSync,
  designSinglePrimers as designSinglePrimersSync,
  type PrimerCandidate,
  type PrimerPair,
  type PrimerPairOptions,
  type SinglePrimerOptions,
} from "./plasmid/primer";
import type {
  OffTargetWorkerBatchResult,
  OffTargetWorkerMetadata,
  OffTargetWorkerQuery,
} from "./workers/bio-compute-worker";

export type {
  OffTargetWorkerBatchResult,
  OffTargetWorkerMetadata,
  OffTargetWorkerQuery,
  OffTargetWorkerSearchResult,
} from "./workers/bio-compute-worker";

export interface OffTargetBatchError extends Error {
  completedCount?: number;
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
  queries?: readonly OffTargetWorkerQuery[];
  template?: string;
  targetStart?: number;
  targetEnd?: number;
  pairOptions?: PrimerPairOptions;
  singleOptions?: SinglePrimerOptions;
}

interface WorkerResponse {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
  errorName?: string;
  completedCount?: number;
}

interface Pending {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timeout?: ReturnType<typeof setTimeout>;
  onAbort?: () => void;
  signal?: AbortSignal;
  workerAbortOnTimeout?: boolean;
}

const WORKER_REQUEST_TIMEOUT_MS = 120_000;
const WORKER_PING_TIMEOUT_MS = 5_000;
const MAX_WORKER_INIT_ATTEMPTS = 2;

function createAbortError(): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException("Aborted", "AbortError");
  }
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

function buildWorkerError(msg: WorkerResponse, fallbackMessage: string): OffTargetBatchError {
  const message = msg.error ?? fallbackMessage;
  const err: OffTargetBatchError = msg.errorName === "RangeError"
    ? new RangeError(message)
    : msg.errorName === "TypeError"
      ? new TypeError(message)
      : new Error(message);
  if (typeof msg.completedCount === "number") {
    err.completedCount = msg.completedCount;
  }
  return err;
}

export class BioComputeWorkerClient {
  private worker: Worker | null = null;
  private port: MessagePort | null = null;
  private nextId = 0;
  private readonly pending = new Map<number, Pending>();
  private initDone = false;
  private initFailed = false;
  private initAttempts = 0;
  private initPromise: Promise<void> | null = null;
  private terminationGeneration = 0;
  private workerObjectUrl: string | null = null;
  private embeddedWorkerSource?: string;
  private readonly loadWorkerSource?: () => Promise<string>;
  private offTargetWasmSent = false;
  // Replaced, never emptied in place. A request records its reply in the map
  // that was current when it was sent, so a reply to a request sent before an
  // eviction lands in a discarded map and cannot mark a genome as loaded.
  private loadedOffTargetGenomes = new Map<string, OffTargetWorkerMetadata>();

  constructor(options: { embeddedWorkerSource?: string; loadWorkerSource?: () => Promise<string> } = {}) {
    this.embeddedWorkerSource = options.embeddedWorkerSource;
    this.loadWorkerSource = options.loadWorkerSource;
  }

  /** True when Web Workers and embedded worker source (or lazy loader) are both available. */
  canUseWorker(): boolean {
    return Boolean(this.embeddedWorkerSource || this.loadWorkerSource) && typeof Worker !== "undefined";
  }

  /** True when the live worker already holds a compiled OffTargetIndex for genomeId. */
  hasLoadedOffTargetGenome(genomeId: string): boolean {
    return this.initDone && this.worker !== null && this.loadedOffTargetGenomes.has(genomeId);
  }

  /** Cached metadata for a genome already loaded inside the live worker, if any. */
  getLoadedOffTargetMetadata(genomeId: string): OffTargetWorkerMetadata | null {
    if (!this.hasLoadedOffTargetGenome(genomeId)) return null;
    return this.loadedOffTargetGenomes.get(genomeId) ?? null;
  }

  /** Spawn the worker and warm it up with a ping. Idempotent and lazy. */
  async init(): Promise<void> {
    if (!this.canUseWorker()) return;
    if (this.initDone) return;
    if (this.initFailed) {
      if (this.initAttempts >= MAX_WORKER_INIT_ATTEMPTS) return;
      this.initFailed = false;
    }
    if (this.initPromise) return this.initPromise;
    const generation = this.terminationGeneration;
    const initPromise = (async () => {
      this.initAttempts++;
      try {
        if (!this.embeddedWorkerSource && this.loadWorkerSource) {
          const loaded = await this.loadWorkerSource();
          if (generation !== this.terminationGeneration) return;
          this.embeddedWorkerSource = loaded;
        }
        const worker = this.spawnWorker();
        this.worker = worker;

        if (typeof MessageChannel !== "undefined") {
          const channel = new MessageChannel();
          this.port = channel.port1;
          this.port.onmessage = (e: MessageEvent<WorkerResponse>) => {
            this.handleMessage(e.data);
          };
          this.port.start();
          worker.postMessage({ id: 0, type: "init-port" }, [channel.port2]);
        } else {
          worker.onmessage = (e: MessageEvent<WorkerResponse>) => {
            this.handleMessage(e.data);
          };
        }

        worker.onerror = (e: ErrorEvent) => {
          if (this.worker !== worker) return;
          console.error("[molbio] bio-compute worker error:", e.message);
          this.failWorker(new Error(`Worker error: ${e.message}`));
        };

        await this.ping();
        if (generation !== this.terminationGeneration) return;
        if (this.worker !== worker) throw new Error("Worker stopped during initialization");
        this.initDone = true;
        this.initFailed = false;
        this.initAttempts = 0;
      } catch (err) {
        if (generation !== this.terminationGeneration) return;
        console.warn("[molbio] bio-compute worker init failed:", err);
        this.initFailed = true;
        this.failWorker(new Error("Worker terminated"));
      }
    })();
    this.initPromise = initPromise;
    try {
      await initPromise;
    } finally {
      if (this.initPromise === initPromise) this.initPromise = null;
    }
  }

  /**
   * Initialize and cache an OffTargetIndex inside the worker for `genomeId`.
   * Returns null when the worker is unavailable so callers can fall back to the
   * main-thread WASM runtime.
   */
  async loadOffTargetGenome(
    genomeId: string,
    wasmBytes: Uint8Array,
    indexBytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<OffTargetWorkerMetadata | null> {
    if (signal?.aborted) throw createAbortError();
    if (!this.canUseWorker()) return null;
    const generation = this.terminationGeneration;
    await this.init();
    if (signal?.aborted) throw createAbortError();
    if (generation !== this.terminationGeneration) throw new Error("Worker terminated");
    const worker = this.worker;
    if (!worker) return null;

    const loaded = this.loadedOffTargetGenomes;
    const cached = loaded.get(genomeId);
    if (cached) return cached;

    const transfer: Transferable[] = [];
    let wasmCopy: Uint8Array | undefined;
    if (!this.offTargetWasmSent) {
      wasmCopy = wasmBytes.slice();
      transfer.push(wasmCopy.buffer);
    }
    const indexCopy = indexBytes.slice();
    transfer.push(indexCopy.buffer);

    const meta = await this.dispatch<OffTargetWorkerMetadata>(
      {
        type: "offtarget-load",
        genomeId,
        wasmBytes: wasmCopy,
        indexBytes: indexCopy,
      },
      signal,
      transfer,
    );
    // Every restart and terminate() replaces the worker object, so the same
    // object means the reply came from the worker that is still running.
    if (worker === this.worker) {
      this.offTargetWasmSent = true;
      loaded.set(genomeId, meta);
    }
    return meta;
  }

  /**
   * Execute a batch of off-target queries against a worker-cached genome index.
   * Returns null when the worker is unavailable so callers can fall back cleanly.
   */
  async searchOffTargetBatch(
    genomeId: string,
    queries: readonly OffTargetWorkerQuery[],
    options: {
      wasmBytes?: Uint8Array;
      indexBytes?: Uint8Array;
      signal?: AbortSignal;
    } = {},
  ): Promise<OffTargetWorkerBatchResult | null> {
    const { signal } = options;
    if (signal?.aborted) throw createAbortError();
    if (!this.canUseWorker()) return null;
    const generation = this.terminationGeneration;
    await this.init();
    if (signal?.aborted) throw createAbortError();
    if (generation !== this.terminationGeneration) throw new Error("Worker terminated");
    const worker = this.worker;
    if (!worker) return null;

    const loaded = this.loadedOffTargetGenomes;
    const needsLoad = !loaded.has(genomeId);
    const transfer: Transferable[] = [];
    let wasmCopy: Uint8Array | undefined;
    let indexCopy: Uint8Array | undefined;

    if (needsLoad) {
      if (!this.offTargetWasmSent && options.wasmBytes) {
        wasmCopy = options.wasmBytes.slice();
        transfer.push(wasmCopy.buffer);
      }
      if (options.indexBytes) {
        indexCopy = options.indexBytes.slice();
        transfer.push(indexCopy.buffer);
      }
    }

    const batch = await this.dispatch<OffTargetWorkerBatchResult>(
      {
        type: "offtarget-search-batch",
        genomeId,
        wasmBytes: wasmCopy,
        indexBytes: indexCopy,
        queries,
      },
      signal,
      transfer,
    );
    if (worker === this.worker) {
      if (wasmCopy) this.offTargetWasmSent = true;
      loaded.set(genomeId, {
        organism: batch.organism,
        genomeSize: batch.genomeSize,
        chromosomes: batch.chromosomes,
      });
    }
    return batch;
  }

  /** Evict one genome (or all genomes) from the live worker cache without spawning a worker. */
  evictOffTargetGenome(genomeId?: string): void {
    const kept = new Map(this.loadedOffTargetGenomes);
    if (genomeId) kept.delete(genomeId);
    else kept.clear();
    this.loadedOffTargetGenomes = kept;
    if (!this.worker || !this.initDone) return;
    try {
      this.postWorker({ id: ++this.nextId, type: "offtarget-evict", genomeId });
    } catch {
      // Best-effort cache cleanup; worker errors will drop all state on restart.
    }
  }

  /** Run designPrimerPairs in the worker, with automatic synchronous fallback. */
  async designPrimerPairs(
    template: string,
    targetStart: number,
    targetEnd: number,
    options?: PrimerPairOptions,
    signal?: AbortSignal,
    syncFallback?: () => PrimerPair[],
  ): Promise<PrimerPair[]> {
    if (signal?.aborted) throw createAbortError();
    const runFallback = (): PrimerPair[] =>
      syncFallback ? syncFallback() : designPrimerPairsSync(template, targetStart, targetEnd, options);
    if (!this.canUseWorker()) {
      return runFallback();
    }
    const generation = this.terminationGeneration;
    await this.init();
    if (signal?.aborted) throw createAbortError();
    if (generation !== this.terminationGeneration) throw new Error("Worker terminated");
    if (!this.worker) {
      return runFallback();
    }
    try {
      return await this.dispatch<PrimerPair[]>(
        {
          type: "design-primer-pairs",
          template,
          targetStart,
          targetEnd,
          pairOptions: options,
        },
        signal,
      );
    } catch (err) {
      if (signal?.aborted || (err as { name?: string })?.name === "AbortError") {
        throw err;
      }
      console.warn("[molbio] bio-compute worker designPrimerPairs failed; falling back synchronously:", err);
      return runFallback();
    }
  }

  /** Run designSinglePrimers in the worker, with automatic synchronous fallback. */
  async designSinglePrimers(
    template: string,
    targetStart: number,
    targetEnd: number,
    options?: SinglePrimerOptions,
    signal?: AbortSignal,
    syncFallback?: () => { forward: PrimerCandidate | null; reverse: PrimerCandidate | null },
  ): Promise<{ forward: PrimerCandidate | null; reverse: PrimerCandidate | null }> {
    if (signal?.aborted) throw createAbortError();
    const runFallback = () =>
      syncFallback ? syncFallback() : designSinglePrimersSync(template, targetStart, targetEnd, options);
    if (!this.canUseWorker()) {
      return runFallback();
    }
    const generation = this.terminationGeneration;
    await this.init();
    if (signal?.aborted) throw createAbortError();
    if (generation !== this.terminationGeneration) throw new Error("Worker terminated");
    if (!this.worker) {
      return runFallback();
    }
    try {
      return await this.dispatch<{ forward: PrimerCandidate | null; reverse: PrimerCandidate | null }>(
        {
          type: "design-single-primers",
          template,
          targetStart,
          targetEnd,
          singleOptions: options,
        },
        signal,
      );
    } catch (err) {
      if (signal?.aborted || (err as { name?: string })?.name === "AbortError") {
        throw err;
      }
      console.warn("[molbio] bio-compute worker designSinglePrimers failed; falling back synchronously:", err);
      return runFallback();
    }
  }

  /** Terminate the worker and release resources. Safe to call multiple times. */
  terminate(): void {
    this.terminationGeneration++;
    this.initPromise = null;
    this.initFailed = false;
    this.initAttempts = 0;
    this.failWorker(new Error("Worker terminated"));
  }

  // ── Private ─────────────────────────────────────────────────────────────────

  private disposeWorker(): void {
    this.port?.close();
    this.port = null;
    this.worker?.terminate();
    this.worker = null;
    this.initDone = false;
    this.offTargetWasmSent = false;
    this.loadedOffTargetGenomes = new Map();
    if (this.workerObjectUrl) {
      URL.revokeObjectURL(this.workerObjectUrl);
      this.workerObjectUrl = null;
    }
  }

  private rejectPending(error: Error): void {
    for (const id of Array.from(this.pending.keys())) {
      const pending = this.cleanupPending(id);
      pending?.reject(error);
    }
  }

  private failWorker(error: Error): void {
    this.disposeWorker();
    this.rejectPending(error);
  }

  private spawnWorker(): Worker {
    const source = this.embeddedWorkerSource;
    if (!source) {
      throw new Error("BioComputeWorkerClient: embedded worker source unavailable");
    }
    const blob = new Blob([source], { type: "application/javascript" });
    const url = URL.createObjectURL(blob);
    this.workerObjectUrl = url;
    return new Worker(url);
  }

  private dispatch<R>(
    req: Omit<WorkerRequest, "id">,
    signal?: AbortSignal,
    transfer?: Transferable[],
  ): Promise<R> {
    return new Promise<R>((resolve, reject) => {
      const id = ++this.nextId;
      if (signal?.aborted) {
        reject(createAbortError());
        return;
      }

      const timeout = setTimeout(() => {
        const pending = this.cleanupPending(id);
        if (pending) {
          const error = new Error("Worker request timeout");
          if (pending.workerAbortOnTimeout) {
            try {
              this.postWorker({ id: ++this.nextId, type: "abort", targetId: id });
            } catch {
              // Best-effort abort before tearing down the timed-out worker.
            }
          }
          this.failWorker(error);
          pending.reject(error);
        }
      }, WORKER_REQUEST_TIMEOUT_MS);

      const pending: Pending = {
        resolve: resolve as (result: unknown) => void,
        reject,
        timeout,
        signal,
        workerAbortOnTimeout: req.type === "offtarget-search-batch",
      };

      const isSyncPrimerJob = req.type === "design-primer-pairs" || req.type === "design-single-primers";

      this.pending.set(id, pending);
      try {
        this.postWorker({ id, ...req }, transfer);
      } catch (error) {
        const active = this.cleanupPending(id);
        const dispatchError = error instanceof Error ? error : new Error(String(error));
        this.failWorker(dispatchError);
        active?.reject(dispatchError);
      }

      // Listen only after posting. An abort raised while the request is being
      // serialized, for example by a getter, then still reaches the worker after
      // the request: the worker ignores an abort for a batch it has not started.
      if (signal && this.pending.has(id)) {
        pending.onAbort = () => {
          const active = this.cleanupPending(id);
          if (!active) return;
          if (isSyncPrimerJob && this.loadedOffTargetGenomes.size === 0 && this.pending.size === 0) {
            // Primer design executes synchronously inside the worker and cannot observe
            // an abort message mid-search. Recycle the worker when no genome index or
            // other pending job is active so the next request spawns fresh immediately.
            this.disposeWorker();
            this.initFailed = false;
            this.initAttempts = 0;
          } else {
            try {
              this.postWorker({ id: ++this.nextId, type: "abort", targetId: id });
            } catch {
              // Local cancellation stays authoritative even if the worker channel closed.
            }
          }
          active.reject(createAbortError());
        };
        if (signal.aborted) pending.onAbort();
        else signal.addEventListener("abort", pending.onAbort, { once: true });
      }
    });
  }

  private postWorker(req: WorkerRequest, transfer?: Transferable[]): void {
    const hasTransfer = Boolean(transfer && transfer.length > 0);
    if (this.port) {
      if (hasTransfer) {
        this.port.postMessage(req, transfer!);
      } else {
        this.port.postMessage(req);
      }
    } else if (this.worker) {
      if (hasTransfer) {
        this.worker.postMessage(req, transfer!);
      } else {
        this.worker.postMessage(req);
      }
    }
  }

  private cleanupPending(id: number): Pending | null {
    const pending = this.pending.get(id);
    if (!pending) return null;
    if (pending.timeout) clearTimeout(pending.timeout);
    if (pending.signal && pending.onAbort) {
      pending.signal.removeEventListener("abort", pending.onAbort);
    }
    this.pending.delete(id);
    return pending;
  }

  private handleMessage(msg: WorkerResponse): void {
    const pending = this.cleanupPending(msg.id);
    if (!pending) return;
    if (msg.ok) {
      pending.resolve(msg.result);
    } else {
      pending.reject(buildWorkerError(msg, "BioCompute worker request failed"));
    }
  }

  private ping(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.worker) {
        reject(new Error("No worker"));
        return;
      }
      const id = ++this.nextId;
      const timeout = setTimeout(() => {
        const pending = this.cleanupPending(id);
        if (pending) {
          const error = new Error("Worker ping timeout");
          this.failWorker(error);
          pending.reject(error);
        }
      }, WORKER_PING_TIMEOUT_MS);
      this.pending.set(id, {
        timeout,
        resolve: () => {
          clearTimeout(timeout);
          resolve();
        },
        reject: (e) => {
          clearTimeout(timeout);
          reject(e);
        },
      });
      this.postWorker({ id, type: "ping" });
    });
  }
}

// ── Lazy singleton registry ───────────────────────────────────────────────────

let embeddedBioComputeWorkerSource: string | null = null;
let bioComputeWorkerSourceLoader: (() => Promise<string>) | null = null;
let sharedBioComputeWorkerClient: BioComputeWorkerClient | null = null;

/** Register embedded worker source from plugin load without spawning a worker. */
export function setEmbeddedBioComputeWorkerSource(source: string | null): void {
  if (embeddedBioComputeWorkerSource === source) return;
  embeddedBioComputeWorkerSource = source;
  if (sharedBioComputeWorkerClient) {
    sharedBioComputeWorkerClient.terminate();
    sharedBioComputeWorkerClient = null;
  }
}

/** Register a lazy embedded worker source loader without evaluating the worker string at startup. */
export function setBioComputeWorkerSourceLoader(loader: (() => Promise<string>) | null): void {
  if (bioComputeWorkerSourceLoader === loader) return;
  bioComputeWorkerSourceLoader = loader;
  if (loader === null) embeddedBioComputeWorkerSource = null;
  if (sharedBioComputeWorkerClient) {
    sharedBioComputeWorkerClient.terminate();
    sharedBioComputeWorkerClient = null;
  }
}

/** True when embedded BioCompute worker source or loader has been registered. */
export function hasEmbeddedBioComputeWorkerSource(): boolean {
  return Boolean(embeddedBioComputeWorkerSource || bioComputeWorkerSourceLoader);
}

/** Lazily obtain the shared BioComputeWorkerClient (never spawns until first job). */
export function getBioComputeWorkerClient(): BioComputeWorkerClient {
  if (!sharedBioComputeWorkerClient) {
    sharedBioComputeWorkerClient = new BioComputeWorkerClient({
      embeddedWorkerSource: embeddedBioComputeWorkerSource ?? undefined,
      loadWorkerSource: bioComputeWorkerSourceLoader ?? undefined,
    });
  }
  return sharedBioComputeWorkerClient;
}

/** Terminate and clear the shared BioComputeWorkerClient (for plugin unload and tests). */
export function disposeBioComputeWorkerClient(): void {
  if (sharedBioComputeWorkerClient) {
    sharedBioComputeWorkerClient.terminate();
    sharedBioComputeWorkerClient = null;
  }
}
