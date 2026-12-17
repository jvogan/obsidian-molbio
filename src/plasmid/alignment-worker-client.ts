/**
 * alignment-worker-client.ts — Small plasmid-layer adapter for worker-backed
 * Smith-Waterman calls.
 *
 * The shared AlignmentWorkerClient lives at src/alignment-worker-client.ts and
 * owns Worker construction. This helper keeps Sanger-specific code out of that
 * shared client: callers pass any object with sw(seqA, seqB), and this adapter
 * provides AbortSignal racing plus exact yielding fallback.
 */

import { smithWatermanYielding, type AlignmentOptions, type AlignmentResult } from "./align";
import { asError } from "../util/safe-error";

export interface SmithWatermanWorkerLike {
  sw(seqA: string, seqB: string, options?: AlignmentOptions, signal?: AbortSignal): Promise<AlignmentResult>;
}

export interface WorkerSmithWatermanOptions {
  alignmentOptions?: AlignmentOptions;
  worker?: SmithWatermanWorkerLike | null;
  signal?: AbortSignal;
}

export function isAlignmentAbort(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

export async function smithWatermanWithWorkerFallback(
  seqA: string,
  seqB: string,
  options: WorkerSmithWatermanOptions = {},
): Promise<AlignmentResult> {
  throwIfAborted(options.signal);

  if (!options.worker) {
    return smithWatermanYielding(seqA, seqB, options.alignmentOptions, options.signal);
  }

  try {
    const result = await raceAbort(options.worker.sw(seqA, seqB, options.alignmentOptions, options.signal), options.signal);
    throwIfAborted(options.signal);
    return result;
  } catch (err) {
    if (isAlignmentAbort(err) || options.signal?.aborted) {
      throw createAbortError(options.signal);
    }
    throwIfAborted(options.signal);
    return smithWatermanYielding(seqA, seqB, options.alignmentOptions, options.signal);
  }
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  throwIfAborted(signal);
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(createAbortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(asError(err, "Worker request failed."));
      },
    );
  });
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
}

function createAbortError(signal?: AbortSignal): DOMException {
  const reason = signal?.reason;
  if (reason instanceof DOMException && reason.name === "AbortError") {
    return reason;
  }
  return new DOMException("Alignment aborted", "AbortError");
}
