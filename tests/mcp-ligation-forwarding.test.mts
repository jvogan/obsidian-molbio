import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = resolve(import.meta.dirname, "..");
const scratch = mkdtempSync(join(process.env.MOLBIO_TEST_TMP_DIR ?? tmpdir(), "mcp-ligation-"));
const bundle = join(scratch, "mcp.mjs");
const tokenFile = join(scratch, "token");
writeFileSync(tokenFile, "a".repeat(43), { mode: 0o600 });
const priorSchemaOnly = process.env.MOLBIO_MCP_SCHEMA_ONLY;
const priorTokenFile = process.env.MOLBIO_BRIDGE_TOKEN_FILE;
process.env.MOLBIO_MCP_SCHEMA_ONLY = "1";
process.env.MOLBIO_BRIDGE_TOKEN_FILE = tokenFile;
const originalFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = originalFetch;
  if (priorSchemaOnly === undefined) delete process.env.MOLBIO_MCP_SCHEMA_ONLY;
  else process.env.MOLBIO_MCP_SCHEMA_ONLY = priorSchemaOnly;
  if (priorTokenFile === undefined) delete process.env.MOLBIO_BRIDGE_TOKEN_FILE;
  else process.env.MOLBIO_BRIDGE_TOKEN_FILE = priorTokenFile;
  rmSync(scratch, { recursive: true, force: true });
});
await build({
  stdin: { resolveDir: root, contents: `export * from "./mcp-server/molbio-mcp.js"; export { handlers } from "@modelcontextprotocol/sdk/server/index.js";` },
  outfile: bundle, bundle: true, platform: "node", format: "esm", logLevel: "silent",
  plugins: [{ name: "in-memory-mcp-transport", setup(api) {
    api.onResolve({ filter: /^@modelcontextprotocol\/sdk\// }, (args) => ({ path: args.path, namespace: "mcp" }));
    api.onLoad({ filter: /.*/, namespace: "mcp" }, (args) => ({ contents: args.path.endsWith("types.js")
      ? 'export const CallToolRequestSchema = "call"; export const ListToolsRequestSchema = "list";'
      : args.path.endsWith("stdio.js") ? 'export class StdioServerTransport {}'
      : 'export const handlers = new Map(); export class Server { setRequestHandler(schema, handler) { handlers.set(schema, handler); } }' }));
  } }],
});
const m = await import(pathToFileURL(bundle).href);
const call = (name: string, args: any) => m.handlers.get("call")({ params: { name, arguments: args } }, {});

for (const insertOrientation of [undefined, "auto", "forward", "reverse"]) test(`MCP ligation forwards ${insertOrientation ?? "default"} orientation through preview and commit`, async () => {
  const revision = "sha256:" + "a".repeat(64);
  const spec = { path: "pUC19.md", enzymes: ["SmaI", "HincII"], fragmentIndex: 0, expectedRevision: revision };
  const input = { backbone: spec, insert: { ...spec, fragmentIndex: 1 }, outputName: "Oriented product",
    ...(insertOrientation === undefined ? {} : { insertOrientation }) };
  const receipt = { token: "reviewed-ligation", operation: "ligation" };
  for (const write of [false, true]) {
    const args = { ...input, write, ...(write ? { previewReceipt: receipt } : {}) };
    const response = { insertOrientation: insertOrientation === "reverse" ? "reverse" : "forward", saved: write, previewReceipt: receipt };
    let requests = 0;
    globalThis.fetch = (async (url: any, options: any) => {
      requests++;
      assert.equal(new URL(String(url)).pathname, "/ligate");
      assert.equal(options.method, "POST");
      assert.deepEqual(JSON.parse(options.body), args);
      return new Response(JSON.stringify(response), { status: write ? 201 : 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const result = await call("molbio_ligate", args);
    assert.equal(requests, 1);
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.deepEqual(JSON.parse(result.content[0].text), response);
  }
});

test("MCP ligation preserves an invalid orientation for the bridge to refuse with 400", async () => {
  let requests = 0;
  globalThis.fetch = (async (_url: any, options: any) => {
    requests++;
    assert.equal(JSON.parse(options.body).insertOrientation, "sideways");
    return new Response(JSON.stringify({ code: "INVALID_FIELD", error: 'insertOrientation must be "auto", "forward", or "reverse".' }),
      { status: 400, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const result = await call("molbio_ligate", { backbone: {}, insert: {}, outputName: "Invalid", insertOrientation: "sideways" });
  assert.equal(requests, 1);
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result), /INVALID_FIELD/);
});
