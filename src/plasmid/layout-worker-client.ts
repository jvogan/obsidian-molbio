/**
 * layout-worker-client.ts — Main-thread client for the linear-layout Web Worker.
 *
 * Spawns a single persistent Worker from embedded bundled source.
 * Exposes `compute(plasmid, opts): Promise<LinearLayout>` with in-flight request
 * tracking (monotonic tokens + pending map).
 *
 * Construction uses Blob → Worker so the official Obsidian install path does
 * not depend on separate worker chunk files.
 *
 * Communication: uses a persistent MessageChannel (port pair) transferred to the
 * worker at init time for lower round-trip latency than postMessage on the worker
 * itself. Falls back to direct worker.postMessage if MessageChannel is unavailable.
 */

import type { LinearLayout, LinearLayoutOptions } from "./linear-layout";
import type { Plasmid } from "./types";
import { computeLinearLayout } from "./linear-layout";
import { precomputeLinearLayoutOptions } from "./layout-precompute";

// ── Internal protocol ─────────────────────────────────────────────────────────
//
// Delta protocol:
//   - Each compute request carries an opaque `plasmidCacheKey` generation.
//   - The first request for an exact plasmid snapshot carries the full payload.
//     Repeated requests omit `plasmid` and only send the key + options.
//   - If the worker doesn't recognize the key (for example, after restart), it
//     responds with `cacheMiss` and the main thread retries with the full payload.

interface WorkerRequest {
  id: number;
  type: "compute" | "ping" | "init-port";
  plasmid?: Plasmid;
  /** Opaque generation token used by the worker-side plasmid cache. */
  plasmidCacheKey?: string;
  opts?: LinearLayoutOptions;
}

interface WorkerResponse {
  id: number;
  ok: boolean;
  result?: LinearLayout | "pong";
  error?: string;
  /** Signaled by the worker when its cache misses for the supplied key. */
  cacheMiss?: boolean;
}

interface Pending {
  resolve: (layout: LinearLayout) => void;
  reject: (err: Error) => void;
  timeout?: ReturnType<typeof setTimeout>;
  /** Retry callback used when the worker reports a cache miss. */
  onCacheMiss?: () => void;
}

const WORKER_REQUEST_TIMEOUT_MS = 30_000;
const MAX_WORKER_INIT_ATTEMPTS = 2;

/** Exact, unambiguous snapshot identity for deciding whether the payload changed. */
function plasmidIdentityFingerprint(plasmid: Plasmid): string {
  return JSON.stringify([
    plasmid.id ?? "",
    plasmid.name,
    plasmid.length,
    plasmid.topology,
    plasmid.sequence ?? "",
    plasmid.features.map((feature) => [
      feature.id ?? "",
      feature.name,
      feature.start,
      feature.end,
      feature.strand,
      feature.type,
      feature.color ?? "",
      feature.shape ?? "",
      feature.uniprot ?? "",
      feature.source ?? "",
      feature.notes ?? "",
      feature.codingSourceLength ?? null,
    ]),
    // The worker returns the complete plasmid as part of the layout, and the
    // sequence editor uses that returned model for its loss preview. Geometry
    // may be unchanged when GenBank identity or joined annotations are
    // restored, removed, or become inactive, but reusing the older payload in
    // those cases would make the reviewed edit differ from the committed one.
    plasmid.genbank ?? null,
    plasmid.multipart ?? null,
  ]);
}

export class LayoutWorkerClient {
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
  /** Key of the most-recent payload sent to the current worker. */
  private knownPlasmidCacheKey: string | null = null;
  /** Exact local snapshot compared before reusing a worker payload. */
  private currentPlasmidFingerprint: string | null = null;
  /** Opaque worker key assigned to `currentPlasmidFingerprint`. */
  private currentPlasmidCacheKey: string | null = null;
  private nextPlasmidCacheKey = 0;

  constructor(options: { embeddedWorkerSource?: string; loadWorkerSource?: () => Promise<string> } = {}) {
    this.embeddedWorkerSource = options.embeddedWorkerSource;
    this.loadWorkerSource = options.loadWorkerSource;
  }

  /** True while the last start failed and the work runs on the main thread (the Workbench status says so). */
  get startFailed(): boolean {
    return this.initFailed;
  }

  /** Spawn the worker and warm it up with a ping. Idempotent. */
  async init(): Promise<void> {
    if (this.initDone) return;
    if (this.initFailed) {
      if (this.initAttempts >= MAX_WORKER_INIT_ATTEMPTS) return;
      this.initFailed = false;
    }
    if (this.initPromise) return this.initPromise;
    const attempt = this.initWorker(this.terminationGeneration);
    this.initPromise = attempt;
    try {
      await attempt;
    } finally {
      if (this.initPromise === attempt) this.initPromise = null;
    }
  }

  private async initWorker(generation: number): Promise<void> {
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
        console.error("[molbio] layout worker error:", e.message);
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
      console.warn("[molbio] layout worker init failed, falling back to sync:", err);
      this.initFailed = true;
      this.failWorker(new Error("Worker terminated"));
    }
  }

  /** Compute a linear layout, using the worker if available. Falls back to sync. */
  async compute(plasmid: Plasmid, opts: LinearLayoutOptions): Promise<LinearLayout> {
    if (!this.initDone) {
      const generation = this.terminationGeneration;
      await this.init();
      if (generation !== this.terminationGeneration) throw new Error("Worker terminated");
    }
    if (!this.worker) {
      const preparedOpts = await precomputeLinearLayoutOptions(plasmid, opts);
      return computeLinearLayout(plasmid, preparedOpts);
    }
    const fingerprint = plasmidIdentityFingerprint(plasmid);
    if (fingerprint !== this.currentPlasmidFingerprint) {
      this.currentPlasmidFingerprint = fingerprint;
      this.currentPlasmidCacheKey = `plasmid-${++this.nextPlasmidCacheKey}`;
    }
    const plasmidCacheKey = this.currentPlasmidCacheKey!;
    return new Promise<LinearLayout>((resolve, reject) => {
      // Send raw options to the worker. Restriction scans, ORF scans, and
      // primer binding bucketing then happen inside computeLinearLayout on the
      // worker thread. The async WASM-backed precompute path is reserved for
      // synchronous fallback, where its own TS fallbacks still apply.
      this.sendCompute(plasmid, opts, plasmidCacheKey, /*forceFull=*/ false, resolve, reject);
    });
  }

  /**
   * Issue a single compute request to the worker. On `cacheMiss` we retry once
   * with the full plasmid payload attached. After two misses we give up and
   * reject — that signals a deeper issue (e.g. the worker died) and the caller
   * will surface it via the existing error path.
   */
  private sendCompute(
    plasmid: Plasmid,
    preparedOpts: LinearLayoutOptions,
    plasmidCacheKey: string,
    forceFull: boolean,
    resolve: (layout: LinearLayout) => void,
    reject: (err: Error) => void,
  ): void {
    const id = ++this.nextId;
    const includeFull = forceFull || this.knownPlasmidCacheKey !== plasmidCacheKey;

    const timeout = setTimeout(() => {
      const pending = this.clearPending(id);
      if (pending) {
        const error = new Error("Worker compute timeout");
        this.failWorker(error);
        pending.reject(error);
      }
    }, WORKER_REQUEST_TIMEOUT_MS);

    const onCacheMiss = forceFull
      ? undefined
      : (): void => {
          // Worker evicted (or never cached) this key; resend full payload.
          this.knownPlasmidCacheKey = null;
          this.sendCompute(plasmid, preparedOpts, plasmidCacheKey, /*forceFull=*/ true, resolve, reject);
        };

    this.pending.set(id, { resolve, reject, timeout, onCacheMiss });

    const req: WorkerRequest = includeFull
      ? { id, type: "compute", plasmid, plasmidCacheKey, opts: preparedOpts }
      : { id, type: "compute", plasmidCacheKey, opts: preparedOpts };

    if (includeFull) {
      this.knownPlasmidCacheKey = plasmidCacheKey;
    }

    try {
      // Route via MessagePort when available, otherwise fall back to worker.postMessage.
      if (this.port) {
        this.port.postMessage(req);
      } else {
        this.worker!.postMessage(req);
      }
    } catch (error) {
      const pending = this.clearPending(id);
      const dispatchError = error instanceof Error ? error : new Error(String(error));
      this.failWorker(dispatchError);
      pending?.reject(dispatchError);
    }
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
    // Worker state is gone; any plasmids it had cached are gone too.
    this.knownPlasmidCacheKey = null;
    this.currentPlasmidFingerprint = null;
    this.currentPlasmidCacheKey = null;
    if (this.workerObjectUrl) {
      URL.revokeObjectURL(this.workerObjectUrl);
      this.workerObjectUrl = null;
    }
  }

  private rejectPending(error: Error): void {
    for (const id of Array.from(this.pending.keys())) {
      const pending = this.clearPending(id);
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
      throw new Error("LayoutWorkerClient: embedded worker source unavailable");
    }
    const source = await this.loadWorkerSource();
    if (!source) {
      throw new Error("LayoutWorkerClient: embedded worker source unavailable");
    }
    this.embeddedWorkerSource = source;
    return source;
  }

  private spawnWorker(source: string): Worker {
    if (!source) {
      throw new Error("LayoutWorkerClient: embedded worker source unavailable");
    }
    const blob = new Blob([source], { type: "application/javascript" });
    const url = URL.createObjectURL(blob);
    this.workerObjectUrl = url;
    return new Worker(url);
  }

  private handleMessage(msg: WorkerResponse): void {
    const pending = this.clearPending(msg.id);
    if (!pending) return; // stale or ping response
    if (msg.ok) {
      pending.resolve(msg.result as LinearLayout);
      return;
    }
    // Worker reported the plasmid hash was not in its cache — retry once with the
    // full payload via the onCacheMiss hook. After retry, onCacheMiss is unset,
    // so any second miss falls through to the regular error path.
    if (msg.cacheMiss && pending.onCacheMiss) {
      pending.onCacheMiss();
      return;
    }
    pending.reject(new Error(msg.error ?? "Worker compute failed"));
  }

  private clearPending(id: number): Pending | null {
    const pending = this.pending.get(id);
    if (!pending) return null;
    this.pending.delete(id);
    if (pending.timeout) clearTimeout(pending.timeout);
    return pending;
  }

  private ping(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.worker) { reject(new Error("No worker")); return; }
      const id = ++this.nextId;
      const timeout = setTimeout(() => {
        const pending = this.clearPending(id);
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
      // Ping must go via the same channel used for compute responses.
      if (this.port) {
        this.port.postMessage(req);
      } else {
        this.worker.postMessage(req);
      }
    });
  }
}
