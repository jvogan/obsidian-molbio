import assert from "node:assert/strict";
import { test } from "node:test";

const previous = process.env.MOLBIO_MCP_SCHEMA_ONLY;
process.env.MOLBIO_MCP_SCHEMA_ONLY = "1";
const mcp = await import("../mcp-server/molbio-mcp.js");
if (previous === undefined) delete process.env.MOLBIO_MCP_SCHEMA_ONLY;
else process.env.MOLBIO_MCP_SCHEMA_ONLY = previous;

test("MCP advertises DNA with IUPAC codes for the working degenerate-primer save route", () => {
  const tool = mcp.EXPOSED_TOOLS.find(tool => tool.name === "molbio_add_primer");
  assert.ok(tool);
  assert.match(tool.inputSchema.properties.sequence.description, /DNA.*IUPAC/);
  assert.doesNotMatch(tool.inputSchema.properties.sequence.description, /ACGT only/);
});
