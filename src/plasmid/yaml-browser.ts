// Resolve YAML's browser ESM build explicitly. The package's main export
// selects its CommonJS node build when esbuild targets Node, which is not
// safe to leave in a temporary ESM test bundle.
import type * as Yaml from "yaml";

// @ts-expect-error yaml's browser entry does not ship a parallel declaration
// file; the adapter exposes its runtime through the package's typed API.
import * as BrowserYaml from "../../node_modules/yaml/browser/index.js";

export const parseDocument: typeof Yaml.parseDocument = BrowserYaml.parseDocument;
export const parseAllDocuments: typeof Yaml.parseAllDocuments = BrowserYaml.parseAllDocuments;
export const stringify: typeof Yaml.stringify = BrowserYaml.stringify;
export const isAlias: typeof Yaml.isAlias = BrowserYaml.isAlias;
export const isMap: typeof Yaml.isMap = BrowserYaml.isMap;
export const isScalar: typeof Yaml.isScalar = BrowserYaml.isScalar;
export const isSeq: typeof Yaml.isSeq = BrowserYaml.isSeq;
export const visit: typeof Yaml.visit = BrowserYaml.visit;
