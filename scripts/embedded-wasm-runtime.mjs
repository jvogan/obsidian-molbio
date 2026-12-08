/**
 * Embed a checked-in WASM binary in the bundle as a plain base64 string.
 * The engine decodes it on first use; nothing is compressed or transformed.
 */
export function makeEmbeddedWasmModule(bytes) {
  return `export default ${JSON.stringify(Buffer.from(bytes).toString("base64"))};`;
}
