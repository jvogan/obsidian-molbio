import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

process.env.MOLBIO_MCP_SCHEMA_ONLY = "1";
const mcp = await import(`../mcp-server/molbio-mcp.js?ligation-schema=${Date.now()}`) as {
  EXPOSED_TOOLS: Array<{ name: string; inputSchema: any }>;
};
delete process.env.MOLBIO_MCP_SCHEMA_ONLY;

test("MCP ligation schema advertises independent source revisions", () => {
  const tool = mcp.EXPOSED_TOOLS.find((candidate) => candidate.name === "molbio_ligate");
  assert.ok(tool);
  const properties = tool.inputSchema.properties;
  assert.equal(
    properties.expectedRevision,
    undefined,
    "two-source ligation does not advertise one ambiguous transport-level revision",
  );
  assert.equal(properties.backbone.properties.expectedRevision.type, "string");
  assert.equal(properties.insert.properties.expectedRevision.type, "string");
  assert.match(properties.backbone.properties.expectedRevision.description, /^Required .*rejects the ligation/);
  assert.match(properties.insert.properties.expectedRevision.description, /^Required .*rejects the ligation/);
  assert.ok(properties.backbone.required.includes("expectedRevision"));
  assert.ok(properties.insert.required.includes("expectedRevision"));
  // Like Gibson, ligation previews by default and commits with its receipt.
  assert.equal(properties.write.type, "boolean");
  assert.ok(properties.previewReceipt);
  assert.deepEqual(properties.insertOrientation.enum, ["auto", "forward", "reverse"]);
  assert.equal(properties.insertOrientation.default, "auto");
});

test("MCP ligation forwarding preserves nested revisions and avoids a misleading global body field", () => {
  const source = readFileSync(resolve(import.meta.dirname, "../mcp-server/molbio-mcp.js"), "utf8");
  const caseStart = source.indexOf("case 'molbio_ligate':");
  assert.ok(caseStart >= 0);
  const caseEnd = source.indexOf("case 'molbio_gibson_assembly':", caseStart);
  assert.ok(caseEnd > caseStart);
  const body = source.slice(caseStart, caseEnd);
  assert.match(body, /const body = \{ backbone, insert, outputName, \.\.\.\(write !== undefined \? \{ write \} : \{\}\),/);
  assert.match(body, /insertOrientation !== undefined \? \{ insertOrientation \} : \{\}/);
  assert.match(body, /previewReceipt !== undefined \? \{ previewReceipt \} : \{\}/);
  assert.match(body, /httpRequest\('POST', '\/ligate', body, \{ idempotencyKey: args\.idempotencyKey \}\)/);
  assert.match(body, /expectedRevision nested/);
});
