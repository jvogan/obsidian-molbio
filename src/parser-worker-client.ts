/**
 * parser-worker-client.ts — Main-thread client for the GenBank/FASTA parser Web Worker.
 *
 * Spawns a single persistent Worker from embedded bundled source.
 * Exposes `parse(format, text): Promise<GenBankParseResult | FastaParseResult>`
 * with in-flight request tracking (monotonic tokens + pending map).
 *
 * Construction uses Blob → Worker so the official Obsidian install path does
 * not depend on separate worker chunk files.
 *
 * Communication: uses a persistent MessageChannel (port pair) transferred to the
 * worker at init time for lower round-trip latency. Falls back to direct
 * worker.postMessage if MessageChannel is unavailable.
 *
 * Silent fallback: if embedded worker startup fails, parse() falls back to the
 * synchronous parseGenBank/parseFasta calls so behavior is identical.
 */

import { parseGenBank } from "./plasmid/genbank";
import type { GenBankParseResult } from "./plasmid/genbank";
import { parseFasta } from "./plasmid/fasta";
import type { FastaParseResult } from "./plasmid/fasta";

// ── Internal protocol ─────────────────────────────────────────────────────────

interface WorkerRequest {
  id: number;
  type: "parse" | "ping" | "init-port";
  format?: "genbank" | "fasta";
  text?: string;
}

interface WorkerResponse {
  id: number;
  ok: boolean;
  result?: GenBankParseResult | FastaParseResult | "pong";
  error?: string;
}

interface Pending {
  resolve: (result: GenBankParseResult | FastaParseResult) => void;
  reject: (err: Error) => void;
  timeout?: ReturnType<typeof setTimeout>;
}

const WORKER_REQUEST_TIMEOUT_MS = 30_000;
const MAX_WORKER_INIT_ATTEMPTS = 2;

export class ParserWorkerClient {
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
        console.error("[molbio] parser worker error:", e.message);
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
      console.warn("[molbio] parser worker init failed, falling back to sync:", err);
      this.initFailed = true;
      this.failWorker(new Error("Worker terminated"));
    }
  }

  /**
   * Parse a GenBank or FASTA string.
   * Uses the worker if available; falls back to synchronous parsing.
   */
  async parse(format: "genbank", text: string): Promise<GenBankParseResult>;
  async parse(format: "fasta", text: string): Promise<FastaParseResult>;
  async parse(format: "genbank" | "fasta", text: string): Promise<GenBankParseResult | FastaParseResult> {
    if (!this.initDone) {
      const generation = this.terminationGeneration;
      await this.init();
      if (generation !== this.terminationGeneration) throw new Error("Worker terminated");
    }
    if (!this.worker) {
      // Synchronous fallback.
      return format === "genbank" ? parseGenBank(text) : parseFasta(text);
    }
    return new Promise<GenBankParseResult | FastaParseResult>((resolve, reject) => {
      const id = ++this.nextId;
      const timeout = setTimeout(() => {
        const pending = this.clearPending(id);
        if (pending) {
          const error = new Error("Worker parse timeout");
          this.failWorker(error);
          pending.reject(error);
        }
      }, WORKER_REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timeout });
      const req: WorkerRequest = { id, type: "parse", format, text };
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
      throw new Error("ParserWorkerClient: embedded worker source unavailable");
    }
    const source = await this.loadWorkerSource();
    if (!source) {
      throw new Error("ParserWorkerClient: embedded worker source unavailable");
    }
    this.embeddedWorkerSource = source;
    return source;
  }

  private spawnWorker(source: string): Worker {
    if (!source) {
      throw new Error("ParserWorkerClient: embedded worker source unavailable");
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
      pending.resolve(msg.result as GenBankParseResult | FastaParseResult);
    } else {
      pending.reject(new Error(msg.error ?? "Worker parse failed"));
    }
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
      // Ping must go via the same channel used for parse responses.
      if (this.port) {
        this.port.postMessage(req);
      } else {
        this.worker.postMessage(req);
      }
    });
  }
}
