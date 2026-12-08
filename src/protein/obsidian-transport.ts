import { requestUrl } from "obsidian";
import type { ProteinHttpRequestInit, ProteinHttpResponse, ProteinHttpTransport } from "./http";

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError();
}

function abortError(): Error {
  const err = new Error("Request aborted");
  err.name = "AbortError";
  return err;
}

function abortPromise(signal: AbortSignal | undefined): { promise: Promise<never>; cleanup: () => void } | null {
  if (!signal) return null;
  let cleanup = () => {};
  const promise = new Promise<never>((_, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    cleanup = () => signal.removeEventListener("abort", onAbort);
  });
  return { promise, cleanup };
}

export const obsidianProteinHttp: ProteinHttpTransport = async (
  url: string,
  init: ProteinHttpRequestInit = {},
): Promise<ProteinHttpResponse> => {
  throwIfAborted(init.signal);
  const abort = abortPromise(init.signal);
  const request = requestUrl({
    url,
    method: init.method ?? "GET",
    headers: init.headers,
    body: init.body,
    throw: false,
  });
  const res = abort
    ? await Promise.race([request, abort.promise]).finally(abort.cleanup)
    : await request;

  return {
    ok: res.status >= 200 && res.status < 300,
    status: res.status,
    statusText: String(res.status),
    json: async () => JSON.parse(res.text),
    text: async () => res.text,
  };
};
