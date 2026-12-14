export interface ModelSequenceModulePreviewHttpResponse {
  status: number;
  text: string;
}

export type ModelAdapterPreviewFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/**
 * Abortable loopback transport for a model-module preview.
 *
 * Obsidian `requestUrl()` cannot cancel a request already in flight. The
 * bridge explicitly admits Obsidian's app origin, so this path requires fetch
 * and passes the owning AbortSignal to the actual socket transport. If fetch
 * is unavailable, fail closed instead of degrading to UI-only cancellation.
 */
export async function requestModelModulePreview(
  url: string,
  body: unknown,
  authorization: string,
  signal?: AbortSignal,
  transport: ModelAdapterPreviewFetch | null | undefined = globalThis.fetch,
): Promise<ModelSequenceModulePreviewHttpResponse> {
  if (signal?.aborted) throw signal.reason ?? createModelAdapterAbortError("Model adapter preview cancelled.");
  if (typeof transport !== "function") {
    throw new Error("Model adapter preview requires a cancellable connection to this computer (localhost).");
  }
  const response = await transport(url, {
    method: "POST",
    headers: {
      Authorization: authorization,
      "Content-Type": "application/json",
      "X-MolBio-Client": "obsidian-plugin",
    },
    body: JSON.stringify(body),
    signal,
  });
  return {
    status: response.status,
    text: await response.text(),
  };
}

export function createModelAdapterAbortError(message: string): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}
