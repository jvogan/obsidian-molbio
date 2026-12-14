/**
 * alignment-worker-client.ts — Main-thread client for the alignment / MSA Web Worker.
 *
 * Mirrors the structure of `parser-worker-client.ts`. Spawns a single persistent
 * Worker from embedded bundled source. Exposes:
 *   - `nw(seqA, seqB, options?)` → AlignmentResult
 *   - `nwInWorker(seqA, seqB, options?, signal?)` → cancellable alignment
 *   - `sw(seqA, seqB, options?)` → AlignmentResult
 *   - `msa(sequences, options?, signal?)` → MsaResult (with cooperative abort)
 *
 * NW/SW and progressiveAlign are the heaviest main-thread work in the
 * plugin. The worst case (N=50, L=5000) is a multi-second computation;
 * running it in a worker keeps the UI responsive even on max-input MSA runs.
 *
 * Communication uses a persistent MessageChannel (same pattern as the parser
 * worker). When worker initialization fails, pairs use a yielding exact
 * fallback without blocking the UI thread.
 */

import { needlemanWunschYielding, smithWatermanYielding } from "./plasmid/align";
import type { AlignmentOptions, AlignmentResult } from "./plasmid/align";
import { assertMsaMainThreadFallbackSafe, progressiveAlign } from "./plasmid/msa";
import type { MsaAlphabet, MsaResult, MsaProgress } from "./plasmid/msa";

// ── Internal protocol ─────────────────────────────────────────────────────────

interface WorkerRequest {
  id: number;
  type: "nw" | "sw" | "msa" | "ping" | "init-port" | "abort";
  seqA?: string;
  seqB?: string;
  sequences?: { name: string; sequence: string }[];
  options?: AlignmentOptions;
  alphabet?: MsaAlphabet;
  reference?: string;
  targetId?: number;
}

interface WorkerResponse {
  id: number;
  ok: boolean;
  result?: AlignmentResult | MsaResult | "pong";
  error?: string;
  progress?: MsaProgress;
}

interface Pending {
  onProgress?: (progress: MsaProgress) => void;
  resolve: (result: AlignmentResult | MsaResult) => void;
  reject: (err: Error) => void;
  timeout?: ReturnType<typeof setTimeout>;
  /** Listener that posts an abort message when the caller's AbortSignal fires. */
  onAbort?: () => void;
  /** The AbortSignal the caller passed in, if any. */
  signal?: AbortSignal;
  /** True for progressive MSA requests, which can leave long-running worker work behind. */
  workerAbortOnTimeout?: boolean;
}

const WORKER_REQUEST_TIMEOUT_MS = 120_000;
const MSA_WORKER_REQUEST_TIMEOUT_MS = 600_000;
const MAX_WORKER_INIT_ATTEMPTS = 2;

export class AlignmentWorkerClient {
  private worker: Worker | null = null;
  /** port1 of the persistent MessageChannel; null if MessageChannel unavailable. */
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

  constructor(options: { embeddedWorkerSource?: string; loadWorkerSource?: () => Promise<string> } = {}) {
    this.embeddedWorkerSource = options.embeddedWorkerSource;
    this.loadWorkerSource = options.loadWorkerSource;
  }

  /** Spawn the worker and warm it up with a ping. Idempotent. */
  async init(): Promise<void> {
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
        const source = this.embeddedWorkerSource || (await this.resolveWorkerSource());
        if (generation !== this.terminationGeneration) return;
        const worker = this.spawnWorker(source);
        this.worker = worker;

        if (typeof MessageChannel !== "undefined") {
          // Set up a persistent MessageChannel for lower-latency responses.
          const channel = new MessageChannel();
          this.port = channel.port1;
          this.port.onmessage = (e: MessageEvent<WorkerResponse>) => {
            this.handleMessage(e.data);
          };
          this.port.start();
          // Transfer port2 to the worker so it can post responses back on the channel.
          worker.postMessage({ type: "init-port" }, [channel.port2]);
        } else {
          // Fallback: receive responses on the worker's main message event.
          worker.onmessage = (e: MessageEvent<WorkerResponse>) => {
            this.handleMessage(e.data);
          };
        }

        worker.onerror = (e: ErrorEvent) => {
          if (this.worker !== worker) return;
          console.error("[molbio] alignment worker error:", e.message);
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
        console.warn("[molbio] alignment worker init failed:", err);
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

  /** Needleman-Wunsch global alignment. Falls back to yielding computation. */
  async nw(seqA: string, seqB: string, options?: AlignmentOptions, signal?: AbortSignal): Promise<AlignmentResult> {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const generation = this.terminationGeneration;
    await this.init();
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    if (generation !== this.terminationGeneration) throw new Error("Worker terminated");
    if (!this.worker) {
      return needlemanWunschYielding(seqA, seqB, options, signal);
    }
    return this.dispatch<AlignmentResult>({ type: "nw", seqA, seqB, options }, signal);
  }

  /** Needleman-Wunsch without a main-thread fallback for latency-sensitive callers. */
  async nwInWorker(seqA: string, seqB: string, options?: AlignmentOptions, signal?: AbortSignal): Promise<AlignmentResult> {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const generation = this.terminationGeneration;
    await this.init();
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    if (generation !== this.terminationGeneration) throw new Error("Worker terminated");
    if (!this.worker) {
      throw new Error("The alignment worker is unavailable; main-thread alignment was skipped.");
    }
    return this.dispatch<AlignmentResult>({ type: "nw", seqA, seqB, options }, signal);
  }

  /** Smith-Waterman local alignment. Falls back to yielding computation. */
  async sw(seqA: string, seqB: string, options?: AlignmentOptions, signal?: AbortSignal): Promise<AlignmentResult> {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const generation = this.terminationGeneration;
    await this.init();
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    if (generation !== this.terminationGeneration) throw new Error("Worker terminated");
    if (!this.worker) {
      return smithWatermanYielding(seqA, seqB, options, signal);
    }
    return this.dispatch<AlignmentResult>({ type: "sw", seqA, seqB, options }, signal);
  }

  /**
   * Progressive multi-sequence alignment.
   *
   * The optional `signal` propagates to the worker via an `abort` message at
   * cancellation time. progressiveAlign honors the abort within bounded DP
   * slices, including profile merges, and the local promise is
   * rejected with AbortError immediately so the UI can tear down without
   * waiting for the worker round-trip.
   */
  async msa(
    sequences: { name: string; sequence: string }[],
    options?: AlignmentOptions,
    signal?: AbortSignal,
    alphabet?: MsaAlphabet,
    onProgress?: (progress: MsaProgress) => void,
    reference?: string,
  ): Promise<MsaResult> {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const generation = this.terminationGeneration;
    await this.init();
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    if (generation !== this.terminationGeneration) throw new Error("Worker terminated");
    if (!this.worker) {
      assertMsaMainThreadFallbackSafe(sequences);
      return progressiveAlign({ sequences, options, signal, alphabet, reference, onAlignmentProgress: onProgress });
    }
    return this.dispatch<MsaResult>({ type: "msa", sequences, options, alphabet, reference }, signal, onProgress);
  }

  /** Terminate the worker. Called on plugin unload. */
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

  private async resolveWorkerSource(): Promise<string> {
    if (this.embeddedWorkerSource) return this.embeddedWorkerSource;
    if (!this.loadWorkerSource) {
      throw new Error("AlignmentWorkerClient: embedded worker source unavailable");
    }
    const source = await this.loadWorkerSource();
    if (!source) {
      throw new Error("AlignmentWorkerClient: embedded worker source unavailable");
    }
    this.embeddedWorkerSource = source;
    return source;
  }

  private spawnWorker(source: string): Worker {
    if (!source) {
      throw new Error("AlignmentWorkerClient: embedded worker source unavailable");
    }
    const blob = new Blob([source], { type: "application/javascript" });
    const url = URL.createObjectURL(blob);
    this.workerObjectUrl = url;
    return new Worker(url);
  }

  private dispatch<R extends AlignmentResult | MsaResult>(
    req: Omit<WorkerRequest, "id">,
    signal?: AbortSignal,
    onProgress?: (progress: MsaProgress) => void,
  ): Promise<R> {
    return new Promise<R>((resolve, reject) => {
      const id = ++this.nextId;
      // If already aborted, fail fast without spinning up a worker round-trip.
      if (signal?.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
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
              // The worker is torn down below; timeout settlement must not be
              // interrupted by a failed best-effort abort notification.
            }
          }
          this.failWorker(error);
          pending.reject(error);
        }
      }, req.type === "msa" ? MSA_WORKER_REQUEST_TIMEOUT_MS : WORKER_REQUEST_TIMEOUT_MS);
      const pending: Pending = {
        resolve: resolve as (r: AlignmentResult | MsaResult) => void,
        reject,
        timeout,
        signal,
        workerAbortOnTimeout: req.type === "msa",
        onProgress,
      };
      if (signal) {
        pending.onAbort = () => {
          // Notify the worker so a yielding NW or MSA request can stop.
          try {
            this.postWorker({ id: ++this.nextId, type: "abort", targetId: id });
          } catch {
            // Local cancellation remains authoritative even when the worker
            // channel has already failed or closed.
          }
          // Reject locally — don't wait for the worker round-trip.
          const pending = this.cleanupPending(id);
          if (pending) pending.reject(new DOMException("Aborted", "AbortError"));
        };
        signal.addEventListener("abort", pending.onAbort, { once: true });
      }
      this.pending.set(id, pending);
      try {
        this.postWorker({ id, ...req });
      } catch (error) {
        const pending = this.cleanupPending(id);
        const dispatchError = error instanceof Error ? error : new Error(String(error));
        this.failWorker(dispatchError);
        pending?.reject(dispatchError);
      }
    });
  }

  /** Route via MessagePort when available, otherwise fall back to worker.postMessage. */
  private postWorker(req: WorkerRequest): void {
    if (this.port) {
      this.port.postMessage(req);
    } else if (this.worker) {
      this.worker.postMessage(req);
    }
  }

  private cleanupPending(id: number): Pending | null {
    const pending = this.pending.get(id);
    if (!pending) return null;
    if (pending.timeout) clearTimeout(pending.timeout);
    if (pending.signal && pending.onAbort) pending.signal.removeEventListener("abort", pending.onAbort);
    this.pending.delete(id);
    return pending;
  }

  private handleMessage(msg: WorkerResponse): void {
    if (msg.progress) {
      this.pending.get(msg.id)?.onProgress?.(msg.progress);
      return;
    }
    const pending = this.cleanupPending(msg.id);
    if (!pending) return; // stale, aborted, or ping response
    if (msg.ok) {
      pending.resolve(msg.result as AlignmentResult | MsaResult);
    } else {
      pending.reject(new Error(msg.error ?? "Worker alignment failed"));
    }
  }

  private ping(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.worker) { reject(new Error("No worker")); return; }
      const id = ++this.nextId;
      const timeout = setTimeout(() => {
        const pending = this.cleanupPending(id);
        if (pending) {
          const error = new Error("Worker ping timeout");
          this.failWorker(error);
          pending.reject(error);
        }
      }, 5000);
      this.pending.set(id, {
        timeout,
        resolve: () => { clearTimeout(timeout); resolve(); },
        reject: (e) => { clearTimeout(timeout); reject(e); },
      });
      const req: WorkerRequest = { id, type: "ping" };
      this.postWorker(req);
    });
  }
}
