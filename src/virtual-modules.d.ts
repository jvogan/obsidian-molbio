declare module "molbio:asset/3dmol-runtime" {
  const loadRuntime: () => unknown;
  export default loadRuntime;
}

declare module "molbio:wasm/restriction-base64" {
  const source: import("./util/embedded-wasm").EmbeddedWasmSource;
  export default source;
}

declare module "molbio:wasm/orf-base64" {
  const source: import("./util/embedded-wasm").EmbeddedWasmSource;
  export default source;
}

declare module "molbio:wasm/offtarget-base64" {
  const source: import("./util/embedded-wasm").EmbeddedWasmSource;
  export default source;
}

declare module "molbio:worker-source/linear-layout" {
  const source: string;
  export default source;
}

declare module "molbio:worker-source/auto-annotate" {
  const source: string;
  export default source;
}

declare module "molbio:worker-source/parser" {
  const source: string;
  export default source;
}

declare module "molbio:worker-source/alignment" {
  const source: string;
  export default source;
}

declare module "molbio:worker-source/similarity-graph" {
  const source: string;
  export default source;
}

declare module "molbio:worker-source/bio-compute" {
  const source: string;
  export default source;
}

// Obsidian supplies @codemirror/language at runtime; its types are not installed.
declare module "@codemirror/language" {
  export function forceParsing(view: import("@codemirror/view").EditorView, upto?: number, timeout?: number): boolean;
  export function syntaxTreeAvailable(state: import("@codemirror/state").EditorState, upto?: number): boolean;
}
