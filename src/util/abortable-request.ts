/**
 * Request lifecycle helpers for transports that do not accept AbortSignal.
 *
 * Obsidian's requestUrl API does not expose a cancellation option.  The
 * caller therefore cannot stop the native request itself, but it can stop
 * waiting for it and, more importantly, prevent a late response from
 * continuing a closed or superseded workflow.  This helper keeps that
 * distinction explicit: the supplied request promise is allowed to settle
 * in the background, while the returned promise is guarded by the signal and
 * deadline.
 */

export class MolBioRequestCancelledError extends Error {}

export class MolBioRequestTimeoutError extends Error {}

/**
 * Race a request against cancellation and a finite deadline.
 *
 * The request promise is deliberately not cancelled: callers must not assume
 * that every host transport can abort an already-started request.  Its late
 * fulfillment/rejection is still observed so it cannot become an unhandled
 * rejection.  `onTimeout` is called before the timeout error is published,
 * which lets a workflow invalidate its generation or abort its controller.
 */
export function raceRequestWithAbortAndTimeout<T>(
  request: Promise<T>,
  signal: AbortSignal,
  timeoutMs: number,
  timeoutMessage: string,
  onTimeout?: () => void,
): Promise<T> {
  const deadline = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 1;

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };

    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };

    const onAbort = (): void => {
      finish(() => reject(new MolBioRequestCancelledError()));
    };

    if (signal.aborted) {
      finish(() => reject(new MolBioRequestCancelledError()));
      // Still observe the request so a native transport rejection is handled.
      void request.catch(() => undefined);
      return;
    }

    signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      finish(() => reject(new MolBioRequestTimeoutError(timeoutMessage)));
      // Invalidate the workflow after detaching the listener.  This keeps a
      // timeout distinguishable from a user cancellation even when the hook
      // aborts the same controller.
      try {
        onTimeout?.();
      } catch {
        // The timeout result is already committed; a defensive lifecycle
        // hook must not turn it into an uncaught timer exception.
      }
    }, deadline);

    request.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error instanceof Error ? error
        : new Error(typeof error === "string" ? error : "Request failed.", { cause: error }))),
    );
  });
}
