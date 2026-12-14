export interface ProteinHttpRequestInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export interface ProteinHttpResponse {
  ok: boolean;
  status: number;
  statusText: string;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export type ProteinHttpTransport = (
  url: string,
  init?: ProteinHttpRequestInit,
) => Promise<ProteinHttpResponse>;

export const missingProteinHttpTransport: ProteinHttpTransport = async () => {
  throw new Error("Protein HTTP transport is required.");
};
