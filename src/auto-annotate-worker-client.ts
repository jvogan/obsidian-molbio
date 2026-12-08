/**
 * auto-annotate-worker-client.ts — Main-thread client for the auto-annotate Web Worker.
 *
 * Spawns a single persistent Worker from embedded bundled source.
 * Exposes `scan(sequence, topology, customFeatures): Promise<FoundFeature[]>` with
 * in-flight request tracking (monotonic tokens + pending map).
 *
 * Construction uses Blob → Worker so the official Obsidian install path does
 * not depend on separate worker chunk files.
 *
 * Communication: uses a persistent MessageChannel (port pair) transferred to the
 * worker at init time for lower round-trip latency. Falls back to direct
 * worker.postMessage if MessageChannel is unavailable.
 *
 * Silent fallback: if embedded worker startup fails, scan() falls back to the
 * chunked async scanner so Cancel/close still interrupts long scans.
 */

import { scanForFeaturesIncludingVariantsAsync, BUILT_IN_FEATURES } from "./plasmid/feature-library";
import type { FoundFeature, LibraryFeature } from "./plasmid/feature-library";
import { sequenceFingerprint } from "./plasmid/primer-cache-utils";
// Pure FNV-1a hash for the customFeatures delta protocol.
// Lives in util/ (zero imports) so test suites can pull it in without the
// full feature-library bundle. See `hashCustomFeaturesLibrary` doc comment.
import { hashCustomFeaturesLibrary } from "./util/library-hash";

// ── Internal protocol ─────────────────────────────────────────────────────────

interface WorkerRequest {
  id: number;
  type: "scan" | "ping" | "init-port";
  sequence?: string;
  topology?: "circular" | "linear";
  customFeatures?: LibraryFeature[];
  /** Static built-in features sent once for each worker lifetime. */
  builtInFeatures?: LibraryFeature[];
  /**
   * Stable hash of `customFeatures` for the delta protocol.
   * When set, the worker can look up the cached library; if absent from
   * cache the worker replies with `cacheMiss: true` and the client retries
   * with the full payload attached.
   */
  customFeaturesHash?: string;
}

interface WorkerResponse {
  id: number;
  ok: boolean;
  result?: FoundFeature[] | "pong";
  error?: string;
  /** Worker had no cached library for the supplied hash. */
  cacheMiss?: boolean;
}

interface Pending {
  resolve: (hits: FoundFeature[]) => void;
  reject: (err: unknown) => void;
  timeout?: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
  /**
   * Hash of the customFeatures library used for this request.
   * Tracked so handleMessage can promote it into `knownLibraryHash` on
   * the first successful response (worker confirmed it cached the payload).
   */
  customFeaturesHash?: string;
}

const WORKER_REQUEST_TIMEOUT_MS = 30_000;
const MAX_WORKER_INIT_ATTEMPTS = 2;
const SCAN_RESULT_CACHE_MAX = 16;
const MIN_CACHEABLE_SCAN_LENGTH = 20;

interface ScanResultCacheEntry {
  sequence: string;
  hits: FoundFeature[];
}

export class AutoAnnotateWorkerClient {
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
  /**
   * Hashes the worker is known to have cached. When a hash is
   * here we skip the customFeatures payload in the postMessage. Cleared when
   * the worker is terminated/restarted (cache lives only in worker memory).
   */
  /** Hash cached by the current worker for the most recent custom library. */
  private knownLibraryHash: string | null = null;
  /** Whether the current worker has received the static built-in library. */
  private builtInLibrarySent = false;
  /** Bounded LRU of recent scan results keyed by sequence fingerprint, topology, and library hash. */
  private readonly scanCache = new Map<string, ScanResultCacheEntry>();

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
        console.error("[molbio] auto-annotate worker error:", e.message);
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
      console.warn("[molbio] auto-annotate worker init failed, falling back to sync:", err);
      this.initFailed = true;
      this.failWorker(new Error("Worker terminated"));
    }
  }

  /**
   * Scan a sequence against the feature library.
   * Uses the worker if available; falls back to synchronous scanForFeatures.
   *
   * Pass an AbortSignal to cancel an in-flight scan from the caller (the
   * worker keeps running but the promise rejects with `AbortError` so the
   * caller's `.then` does not fire).
   */
  async scan(
    sequence: string,
    topology: "circular" | "linear" = "circular",
    customFeatures: LibraryFeature[] = [],
    signal?: AbortSignal,
  ): Promise<FoundFeature[]> {
    if (signal?.aborted) {
      throw new DOMException("Scan aborted", "AbortError");
    }
    const customFeaturesHash = hashCustomFeaturesLibrary(customFeatures);
    const cacheable = sequence.length >= MIN_CACHEABLE_SCAN_LENGTH;
    const cacheKey = cacheable
      ? `${sequenceFingerprint(sequence)}|${topology}|${customFeaturesHash}`
      : "";
    if (cacheable) {
      const cached = this.scanCache.get(cacheKey);
      if (cached && cached.sequence === sequence) {
        this.scanCache.delete(cacheKey);
        this.scanCache.set(cacheKey, cached);
        return cached.hits.map((hit) => ({ ...hit }));
      }
    }
    if (!this.initDone) {
      const generation = this.terminationGeneration;
      await this.init();
      if (generation !== this.terminationGeneration) throw new Error("Worker terminated");
      if (signal?.aborted) {
        throw new DOMException("Scan aborted", "AbortError");
      }
    }
    const recordCache = (hits: FoundFeature[]): FoundFeature[] => {
      if (cacheable && !this.initFailed) {
        this.scanCache.delete(cacheKey);
        this.scanCache.set(cacheKey, {
          sequence,
          hits: hits.map((hit) => ({ ...hit })),
        });
        while (this.scanCache.size > SCAN_RESULT_CACHE_MAX) {
          const oldest = this.scanCache.keys().next().value;
          if (oldest === undefined) break;
          this.scanCache.delete(oldest);
        }
      }
      return hits;
    };
    if (!this.worker) {
      const library = customFeatures.length > 0
        ? [...BUILT_IN_FEATURES, ...customFeatures]
        : BUILT_IN_FEATURES;
      const hits = await scanForFeaturesIncludingVariantsAsync(sequence, topology, library, { signal });
      return recordCache(hits);
    }
    // Delta protocol — when the same customFeatures library is re-scanned
    // against many sequences, skip re-cloning the payload through postMessage
    // on cache hits and let the worker resolve it by hash.
    const sendFullPayload = customFeaturesHash === "" || this.knownLibraryHash !== customFeaturesHash;
    const hits = await this.scanWithProtocol(
      sequence,
      topology,
      customFeatures,
      customFeaturesHash,
      sendFullPayload,
      !this.builtInLibrarySent,
      signal,
    );
    return recordCache(hits);
  }

  /**
   * Actual postMessage path. Extracted so we can retry with the
   * full payload on a `cacheMiss` reply without duplicating the listener
   * setup. `sendFullPayload === true` includes `customFeatures`; otherwise
   * the worker resolves them via the hash.
   */
  private scanWithProtocol(
    sequence: string,
    topology: "circular" | "linear",
    customFeatures: LibraryFeature[],
    customFeaturesHash: string,
    sendFullPayload: boolean,
    sendBuiltInPayload: boolean,
    signal: AbortSignal | undefined,
  ): Promise<FoundFeature[]> {
    return new Promise<FoundFeature[]>((resolve, reject) => {
      const id = ++this.nextId;
      const timeout = setTimeout(() => {
        const pending = this.clearPending(id);
        if (pending) {
          const error = new Error("Worker scan timeout");
          this.failWorker(error);
          pending.reject(error);
        }
      }, WORKER_REQUEST_TIMEOUT_MS);
      const onAbort = () => {
        const pending = this.clearPending(id);
        if (pending) pending.reject(new DOMException("Scan aborted", "AbortError"));
        this.restartWorkerAfterAbort();
      };
      if (signal) {
        if (signal.aborted) {
          clearTimeout(timeout);
          reject(new DOMException("Scan aborted", "AbortError"));
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      const wrappedReject = (err: unknown): void => {
        // Cache miss path: the worker forgot our library (LRU eviction or
        // a fresh worker post-abort). Retry exactly once with the full
        // payload so callers never see this internal protocol detail.
        const errAny = err as { cacheMiss?: boolean } | undefined;
        if (errAny && errAny.cacheMiss === true && !sendFullPayload) {
          this.knownLibraryHash = null;
          this.scanWithProtocol(sequence, topology, customFeatures, customFeaturesHash, true, false, signal)
            .then(resolve, reject);
          return;
        }
        reject(err as Error);
      };
      this.pending.set(id, {
        resolve,
        reject: wrappedReject,
        timeout,
        signal,
        onAbort,
        customFeaturesHash,
      });
      const req: WorkerRequest = {
        id,
        type: "scan",
        sequence,
        topology,
        customFeaturesHash: customFeaturesHash || undefined,
      };
      if (sendBuiltInPayload) {
        req.builtInFeatures = BUILT_IN_FEATURES;
        this.builtInLibrarySent = true;
      }
      if (sendFullPayload) {
        req.customFeatures = customFeatures;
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
    });
  }

  /** Terminate the worker. Called on plugin unload. */
  terminate(): void {
    this.terminationGeneration++;
    this.initPromise = null;
    this.initFailed = false;
    this.initAttempts = 0;
    this.scanCache.clear();
    this.failWorker(new Error("Worker terminated"));
  }

  // ── Private ─────────────────────────────────────────────────────────────────

  private async resolveWorkerSource(): Promise<string> {
    if (this.embeddedWorkerSource) return this.embeddedWorkerSource;
    if (!this.loadWorkerSource) {
      throw new Error("AutoAnnotateWorkerClient: embedded worker source unavailable");
    }
    const source = await this.loadWorkerSource();
    if (!source) {
      throw new Error("AutoAnnotateWorkerClient: embedded worker source unavailable");
    }
    this.embeddedWorkerSource = source;
    return source;
  }

  private spawnWorker(source: string): Worker {
    if (!source) {
      throw new Error("AutoAnnotateWorkerClient: embedded worker source unavailable");
    }
    const blob = new Blob([source], { type: "application/javascript" });
    const url = URL.createObjectURL(blob);
    this.workerObjectUrl = url;
    return new Worker(url);
  }

  private clearPending(id: number): Pending | null {
    const pending = this.pending.get(id);
    if (!pending) return null;
    this.pending.delete(id);
    if (pending.timeout) clearTimeout(pending.timeout);
    if (pending.signal && pending.onAbort) {
      pending.signal.removeEventListener("abort", pending.onAbort);
    }
    return pending;
  }

  private disposeWorker(): void {
    this.port?.close();
    this.port = null;
    this.worker?.terminate();
    this.worker = null;
    this.initDone = false;
    // Clear hash registry — the new worker has no cached libs.
    this.knownLibraryHash = null;
    this.builtInLibrarySent = false;
    if (this.workerObjectUrl) {
      URL.revokeObjectURL(this.workerObjectUrl);
      this.workerObjectUrl = null;
    }
  }

  private rejectPending(error: Error | DOMException): void {
    for (const id of Array.from(this.pending.keys())) {
      const pending = this.clearPending(id);
      pending?.reject(error);
    }
  }

  private failWorker(error: Error): void {
    this.disposeWorker();
    this.rejectPending(error);
  }

  private restartWorkerAfterAbort(): void {
    this.disposeWorker();
    // Terminating the synchronous scanner worker is the only way to stop the
    // cancelled job, but the client is shared by every open auto-annotate
    // modal. Only the request whose signal fired is an expected AbortError.
    // Other in-flight requests must receive an ordinary worker-restart error
    // so their callers enter the documented main-thread fallback instead of
    // silently treating somebody else's cancellation as their own and
    // leaving a permanent "Scanning…" state behind.
    this.rejectPending(new Error("Auto-annotate worker restarted after another scan was cancelled"));
  }

  private handleMessage(msg: WorkerResponse): void {
    const pending = this.clearPending(msg.id);
    if (!pending) return; // stale or ping response
    if (msg.ok) {
      // A successful response means the worker accepted (and
      // cached, if hash was supplied) our customFeatures payload. Remember
      // the hash so subsequent requests can skip the payload.
      if (pending.customFeaturesHash) {
        this.knownLibraryHash = pending.customFeaturesHash;
      }
      pending.resolve(msg.result as FoundFeature[]);
    } else if (msg.cacheMiss) {
      // Worker forgot our library — let the wrapped rejecter
      // intercept this and transparently retry with the full payload.
      pending.reject({ cacheMiss: true, error: msg.error } as unknown as Error);
    } else {
      pending.reject(new Error(msg.error ?? "Worker scan failed"));
    }
  }

  private ping(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.worker) { reject(new Error("No worker")); return; }
      const id = ++this.nextId;
      const timeout = setTimeout(() => {
        const pending = this.clearPending(id);
        if (pending) pending.reject(new Error("Worker ping timeout"));
      }, 5000);
      this.pending.set(id, {
        timeout,
        resolve: () => resolve(),
        reject: (e) => reject(e),
      });
      const req: WorkerRequest = { id, type: "ping" };
      // Ping must go via the same channel used for scan responses.
      if (this.port) {
        this.port.postMessage(req);
      } else {
        this.worker.postMessage(req);
      }
    });
  }
}
