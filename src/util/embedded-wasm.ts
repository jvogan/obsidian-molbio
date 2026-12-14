/** An embedded WASM binary, stored as a base64 string. */
export type EmbeddedWasmSource = string;

/** Decode an embedded WASM binary into a fresh byte array. */
export async function decodeEmbeddedWasm(source: EmbeddedWasmSource): Promise<Uint8Array> {
  const binary = typeof atob === "function"
    ? atob(source)
    : Buffer.from(source, "base64").toString("binary");
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
