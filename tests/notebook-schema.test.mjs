#!/usr/bin/env node
/**
 * Standalone tests for notebook schema helpers.
 */

import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import YAML from "yaml";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, "..");
const tmpOut = mkdtempSync(join(tmpdir(), "notebook-schema-test-"));
const bundlePath = join(tmpOut, "notebook-schema.mjs");

await build({
  entryPoints: [resolve(repoRoot, "src/notebook-schema.ts")],
  outfile: bundlePath,
  format: "esm",
  platform: "node",
  bundle: true,
  logLevel: "silent",
});

const mod = await import(pathToFileURL(bundlePath).href);

let passed = 0;
let failed = 0;

function ok(condition, label) {
  if (condition) {
    passed++;
    console.log(`  ok  ${label}`);
  } else {
    failed++;
    console.log(`  FAIL ${label}`);
  }
}

function eq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  ok(a === e, `${label}${a === e ? "" : `\n    expected: ${e}\n    actual:   ${a}`}`);
}

function throws(fn, pattern, label) {
  try {
    fn();
    ok(false, label);
  } catch (error) {
    ok(pattern.test(String(error instanceof Error ? error.message : error)), label);
  }
}

console.log("structured schema");
{
  const envelope = mod.getMolBioNotebookStructuredSchema("notebook_schema_test");
  eq(envelope.name, "notebook_schema_test", "schema envelope keeps caller name");
  eq(envelope.strict, true, "schema envelope is strict");
  eq(envelope.schema.additionalProperties, false, "root schema disallows additional properties");
  ok(envelope.schema.properties.schema_version.enum.includes("molbio.notebook.v2"), "schema exports current v2 notebook version");
  ok(envelope.schema.$defs.cell.properties.kind.type === "string", "schema keeps cell kind open for future envelope kinds");
  ok(envelope.schema.$defs.cell.properties.bodyEncoding.enum.includes("literal"), "schema declares literal cell body encoding");
  ok(envelope.schema.$defs.cell.required.includes("id"), "schema requires stable cell identity");
  ok(envelope.schema.$defs.cell.required.includes("bodyEncoding"), "schema requires body encoding");
  ok(envelope.schema.$defs.frontmatter_entry.additionalProperties === false, "frontmatter entries are strict objects");
  ok(envelope.schema.$defs.cell.additionalProperties === false, "cells are strict objects");
}

console.log("\nfrontmatter conversion");
{
  const entries = mod.frontmatterEntriesFromObject({
    type: "plasmid",
    molbio_id: "mbp_keep",
    "molbio-verification-status": "verified",
    tags: ["plasmid", "verified"],
    activity: [{ t: "2026-04-21T12:00:00.000Z", a: "digest", d: "EcoRI", b: "http-bridge" }],
  });
  const object = mod.frontmatterEntriesToObject(entries);
  eq(object.type, "plasmid", "string frontmatter value round-trips");
  eq(object.molbio_id, "mbp_keep", "existing molbio_id round-trips");
  eq(object["molbio-verification-status"], "verified", "hyphenated verification field round-trips");
  eq(object.tags, ["plasmid", "verified"], "tags round-trip as string list");
  eq(object.activity[0].a, "digest", "activity JSON round-trips");

  const prototypeObject = mod.frontmatterEntriesToObject([
    mod.frontmatterEntry("__proto__", "literal prototype key"),
    mod.frontmatterEntry("constructor", "literal constructor key"),
  ]);
  ok(Object.prototype.hasOwnProperty.call(prototypeObject, "__proto__"), "prototype-shaped frontmatter key remains an own property");
  eq(prototypeObject["__proto__"], "literal prototype key", "prototype-shaped frontmatter value round-trips");
  eq(prototypeObject.constructor, "literal constructor key", "constructor-shaped frontmatter value round-trips");
  ok(Object.getPrototypeOf(prototypeObject) === Object.prototype, "frontmatter conversion does not replace the result prototype");

  const yaml = mod.serializeFrontmatterEntries(entries);
  ok(yaml.includes('type: "plasmid"'), "YAML serializes type");
  ok(yaml.includes('molbio_id: "mbp_keep"'), "YAML serializes molbio_id");
  ok(yaml.includes("tags:\n  - \"plasmid\"\n  - \"verified\""), "YAML preserves tag list shape");
  ok(yaml.includes("activity:\n  - t: \"2026-04-21T12:00:00.000Z\""), "YAML preserves activity list shape");
  ok(yaml.includes("    a: \"digest\""), "YAML preserves activity action field");

  const nestedEntries = mod.frontmatterEntriesFromObject({
    structured: [{ "key with spaces": { "nested array": [1, { flag: true }] }, note: "retain" }],
  });
  const nestedYaml = mod.serializeFrontmatterEntries(nestedEntries);
  const parsedNested = YAML.parse(nestedYaml);
  eq(
    parsedNested.structured,
    [{ "key with spaces": { "nested array": [1, { flag: true }] }, note: "retain" }],
    "nested objects and arrays round-trip through YAML without string coercion",
  );

  const tick = String.fromCharCode(96);
  const fenced = mod.createMolBioNotebookDocument({
    title: "## Unsafe title\n# injected heading",
    cells: [{
      kind: "code",
      title: "Cell\n### control",
      language: `js\n${tick.repeat(3)}`,
      body: `const a = ${tick.repeat(3)}\nconst b = ${tick.repeat(4)}`,
    }],
  });
  const fencedMarkdown = mod.buildMolBioNotebookMarkdown(fenced);
  ok(fencedMarkdown.includes("# Unsafe title # injected heading"), "notebook titles collapse newline/heading injection");
  ok(!fencedMarkdown.includes("\n# injected heading"), "sanitized title cannot create a second Markdown heading");
  ok(fencedMarkdown.includes(`${tick.repeat(5)}js`), "code fence grows beyond a quadruple-backtick body");
}

console.log("\nnotebook construction");
{
  const notebook = mod.createMolBioNotebookDocument({
    title: "Digest notebook",
    summary: "EcoRI digest results.",
    source: "unit test",
    createdAt: "2026-04-21T16:00:00.000Z",
    frontmatter: {
      type: "plasmid",
      molbio_id: "mbp_existing",
      tags: ["plasmid"],
    },
    cells: [
      { kind: "markdown", title: "Result", body: "Digest produced one fragment." },
      { kind: "operation", title: "JSON", language: "json", body: "{\"ok\":true}" },
    ],
  });
  const validation = mod.validateMolBioNotebookDocument(notebook);
  eq(validation.errors, [], "created notebook validates");
  eq(notebook.type, "plasmid", "document owns the normalized template-specific type");
  eq(mod.getFrontmatterEntryValue(notebook.frontmatter, "type"), "plasmid", "template-specific type is preserved in frontmatter");
  eq(mod.getFrontmatterEntryValue(notebook.frontmatter, "molbio_id"), "mbp_existing", "existing molbio_id is preserved");
  eq(mod.getFrontmatterEntryValue(notebook.frontmatter, "source"), "unit test", "missing source default is added");
  eq(mod.getFrontmatterEntryValue(notebook.frontmatter, "created"), "2026-04-21", "system created date follows created_at");
  eq(mod.getFrontmatterEntryValue(notebook.frontmatter, "created_at"), "2026-04-21T16:00:00.000Z", "system created_at follows document provenance");
  eq(mod.getFrontmatterEntryValue(notebook.frontmatter, "molbio-notebook-schema"), "molbio.notebook.v2", "created notebooks declare v2 schema in frontmatter");

  const forged = {
    ...notebook,
    frontmatter: mod.frontmatterEntriesFromObject({
      type: "forged-type",
      source: "forged source",
      created: "2000-01-01",
      created_at: "2000-01-01T00:00:00.000Z",
      "molbio-notebook-schema": mod.MOLBIO_NOTEBOOK_SCHEMA_V1_VERSION,
    }),
  };
  const forgedValidation = mod.validateMolBioNotebookDocument(forged);
  ok(!forgedValidation.ok && forgedValidation.errors.filter((error) => /frontmatter (?:type|source|created|created_at|molbio-notebook-schema) must match/.test(error)).length >= 4, "v2 validation rejects forged type/source/date/schema provenance");
  const repaired = mod.parseMolBioNotebookMarkdown(mod.buildMolBioNotebookMarkdown(forged));
  eq(mod.getFrontmatterEntryValue(repaired.frontmatter, "type"), "plasmid", "rendering repairs forged type from the document-owned value");
  eq(mod.getFrontmatterEntryValue(repaired.frontmatter, "source"), "unit test", "rendering repairs forged source");
  eq(mod.getFrontmatterEntryValue(repaired.frontmatter, "created_at"), "2026-04-21T16:00:00.000Z", "rendering repairs forged created_at");

  const markdown = mod.buildMolBioNotebookMarkdown(notebook);
  ok(markdown.startsWith("---\n"), "markdown starts with frontmatter fence");
  ok(markdown.includes("# Digest notebook"), "markdown includes title");
  ok(markdown.includes("```json\n{\"ok\":true}\n```"), "operation cell renders as fenced JSON");
  const parsedMarkdown = mod.parseMolBioNotebookMarkdown(markdown);
  eq(parsedMarkdown.created_at, "2026-04-21T16:00:00.000Z", "document created_at retains its full timestamp");
  eq(
    mod.buildMolBioNotebookMarkdown(parsedMarkdown),
    markdown,
    "Markdown render and parse are deterministic for typed cells",
  );
  eq(parsedMarkdown.cells[0].id, notebook.cells[0].id, "rendered Markdown preserves stable cell id");
  eq(parsedMarkdown.cells[1].bodyEncoding, "literal", "rendered Markdown records literal body encoding");
  eq(
    mod.getFrontmatterEntryValue(parsedMarkdown.frontmatter, "molbio-notebook-schema"),
    mod.MOLBIO_NOTEBOOK_SCHEMA_VERSION,
    "parsed notebook keeps the system-owned schema marker",
  );

  const materialCell = mod.buildMolBioTypedNotebookCell("material", "Tube", { id: "TB-1", amount: "20 uL" }, {
    metadata: { "molbio-object-kind": "material" },
  });
  eq(materialCell.kind, "material", "typed material cell keeps kind");
  eq(materialCell.id, "cell-1", "typed helper returns a local placeholder until document assembly");
  eq(materialCell.language, "json", "typed object payload renders as JSON");
  ok(materialCell.body.includes('"TB-1"'), "typed material cell body includes payload JSON");
  eq(mod.getFrontmatterEntryValue(materialCell.metadata, "molbio-object-kind"), "material", "typed cell metadata is normalized");

  const helperCells = [
    mod.buildMolBioTypedNotebookCell("operation", "One", { step: 1 }),
    mod.buildMolBioTypedNotebookCell("operation", "Two", { step: 2 }),
  ];
  const helperDocument = mod.createMolBioNotebookDocument({ title: "Helper IDs", cells: helperCells });
  eq(helperDocument.cells.map((cell) => cell.id), ["cell-1", "cell-2"], "document assembly assigns canonical helper cell ids by position");

  const explicitGeneratedStyleId = mod.buildMolBioTypedNotebookCell(
    "operation",
    "Explicit identity",
    { step: 3 },
    { id: " cell-99 " },
  );
  const explicitIdDocument = mod.createMolBioNotebookDocument({
    title: "Explicit helper ID",
    cells: [helperCells[0], explicitGeneratedStyleId],
  });
  eq(
    explicitIdDocument.cells.map((cell) => cell.id),
    ["cell-1", "cell-99"],
    "document assembly trims and preserves explicit helper IDs that resemble generated IDs",
  );

  const normalizedGenericCells = [
    mod.normalizeCell({ body: "first generic cell" }),
    mod.normalizeCell({ body: "second generic cell" }),
  ];
  const genericDocument = mod.createMolBioNotebookDocument({
    title: "Generic helper IDs",
    cells: normalizedGenericCells,
  });
  eq(
    genericDocument.cells.map((cell) => cell.id),
    ["cell-1", "cell-2"],
    "document assembly reassigns IDs that normalizeCell auto-generated outside document context",
  );

  throws(
    () => mod.buildMolBioNotebookMarkdown(mod.createMolBioNotebookDocument({
      title: "Duplicate explicit IDs",
      cells: [
        { id: "cell-7", body: "one" },
        { id: " cell-7 ", body: "two" },
      ],
    })),
    /duplicate id "cell-7"/i,
    "trim-normalized explicit cell IDs fail closed instead of being silently renumbered",
  );

  const metadataBoundary = mod.createMolBioNotebookDocument({
    title: "Metadata boundary",
    cells: [{
      kind: "code",
      title: "Encoded metadata",
      language: "text",
      body: "safe",
      metadata: { note: "retain --> Unicode λ and -- pairs" },
    }],
  });
  const metadataMarkdown = mod.buildMolBioNotebookMarkdown(metadataBoundary);
  ok(!metadataMarkdown.includes("retain -->"), "cell metadata cannot terminate its HTML comment");
  const metadataRoundTrip = mod.parseMolBioNotebookMarkdown(metadataMarkdown);
  eq(
    mod.getFrontmatterEntryValue(metadataRoundTrip.cells[0].metadata, "note"),
    "retain --> Unicode λ and -- pairs",
    "encoded cell metadata round-trips comment delimiters and Unicode",
  );

  const legacy = {
    ...notebook,
    schema_version: mod.MOLBIO_NOTEBOOK_SCHEMA_V1_VERSION,
    frontmatter: mod.frontmatterEntriesFromObject({
      type: "plasmid",
      source: "legacy forged source",
      created: "2000-01-01",
      created_at: "2000-01-01T00:00:00.000Z",
    }),
  };
  const migrated = mod.migrateMolBioNotebookDocumentToV2(legacy);
  eq(migrated.schema_version, mod.MOLBIO_NOTEBOOK_SCHEMA_VERSION, "legacy v1 notebooks migrate to v2");
  eq(mod.getFrontmatterEntryValue(migrated.frontmatter, "type"), "plasmid", "migration syncs the document-owned type");
  eq(mod.getFrontmatterEntryValue(migrated.frontmatter, "source"), "unit test", "migration syncs system source");
  eq(mod.getFrontmatterEntryValue(migrated.frontmatter, "created"), "2026-04-21", "migration syncs system created date");
  eq(mod.getFrontmatterEntryValue(migrated.frontmatter, "created_at"), "2026-04-21T16:00:00.000Z", "migration syncs system created_at");
  eq(mod.getFrontmatterEntryValue(migrated.frontmatter, "molbio-notebook-schema"), "molbio.notebook.v2", "migration updates frontmatter schema marker");
}

console.log("\nversioned cell envelope regressions");
{
  const supportedKinds = mod.MOLBIO_NOTEBOOK_CELL_KINDS;
  const cells = supportedKinds.map((kind, index) => ({
    id: `supported-${index}`,
    kind,
    title: index === 0 ? "" : `Kind ${kind}`,
    language: "shared-language",
    body: `leading\n  indented ${kind}\n## heading inside\n\ntrailing ${index}\n`,
    metadata: { [`meta-${index}`]: `value ${index} -->` },
    created_at: index === 0 ? "2026-05-08T12:34:56.789Z" : undefined,
  }));
  cells.push({
    id: "future-unknown",
    kind: "future.vendor.cell.v9",
    title: "Future kind",
    language: "shared-language",
    body: "unknown kinds must remain untouched",
    metadata: { [`meta-${supportedKinds.length}`]: "future metadata" },
    created_at: undefined,
  });
  const envelopeNotebook = mod.createMolBioNotebookDocument({
    title: "Envelope regression",
    summary: "Summary with no cell-heading dependency.",
    createdAt: "2026-05-08T12:34:56.789Z",
    cells,
  });
  const envelopeMarkdown = mod.buildMolBioNotebookMarkdown(envelopeNotebook);
  ok(
    envelopeMarkdown.split("<!-- molbio.cell.v1 ").length - 1 === cells.length,
    "each supported and future kind receives one explicit cell envelope",
  );
  ok(envelopeMarkdown.includes('"bodyEncoding":"literal"'), "envelope header declares literal body encoding");
  ok(envelopeMarkdown.includes('"schema":"molbio.cell.v1"'), "envelope header declares its independent schema version");
  const parsed = mod.parseMolBioNotebookMarkdown(envelopeMarkdown);
  eq(parsed.cells.length, cells.length, "all supported and future cells parse without fence-language inference");
  for (let index = 0; index < cells.length; index += 1) {
    const expected = cells[index];
    const actual = parsed.cells[index];
    eq(actual.id, expected.id, `cell ${index} preserves stable id`);
    eq(actual.kind, expected.kind, `cell ${index} preserves exact kind`);
    eq(actual.title, expected.title, `cell ${index} preserves exact title`);
    eq(actual.language, expected.language, `cell ${index} preserves exact language`);
    eq(actual.body, expected.body, `cell ${index} preserves literal body bytes`);
    eq(actual.metadata[0]?.key, `meta-${index}`, `cell ${index} preserves metadata`);
    eq(actual.created_at, expected.created_at, `cell ${index} preserves created_at when supplied`);
  }
  eq(mod.buildMolBioNotebookMarkdown(parsed), envelopeMarkdown, "versioned envelope render/parse/render is deterministic");

  const markerBody = [
    "",
    "  leading indentation",
    "## heading that is not a cell boundary",
    "<!-- molbio.cell.v1 marker-like text inside the body -->",
    "<!-- molbio.cell.body.v1 -->",
    "<!-- molbio.cell.end.v1 marker-like text inside the body -->",
    "",
    "trailing blank line",
  ].join("\n");
  const exactNotebook = mod.createMolBioNotebookDocument({
    title: "Exact body",
    cells: [
      { id: "same-language-a", kind: "code", title: "", language: "js", body: markerBody },
      { id: "same-language-b", kind: "code", title: "Adjacent", language: "js", body: "second\n" },
      { id: "tilde-fence", kind: "code", title: "Backtick and tilde", language: "text", body: "a\n````\nb\n~~~~~\nc\n" },
      { id: "warning-exact", kind: "warning", title: "Warning", language: "", body: "\n  warning\n\nend" },
    ],
  });
  const exactMarkdown = mod.buildMolBioNotebookMarkdown(exactNotebook);
  const exactParsed = mod.parseMolBioNotebookMarkdown(exactMarkdown);
  eq(exactParsed.cells[0].body, markerBody, "headings, marker-like text, indentation, and blank lines remain body content");
  eq(exactParsed.cells[1].body, "second\n", "adjacent same-language cells retain trailing newline independently");
  eq(exactParsed.cells[2].body, "a\n````\nb\n~~~~~\nc\n", "backtick and tilde fence payloads round-trip literally");
  eq(exactParsed.cells[3].body, "\n  warning\n\nend", "warning display formatting does not alter literal body");
  eq(exactParsed.cells[0].title, "", "empty title remains delimited by an explicit envelope body marker");
  ok(exactMarkdown.includes("\n##\n<!-- molbio.cell.body.v1 -->"), "empty title emits a visible but non-semantic delimiter");
  eq(mod.buildMolBioNotebookMarkdown(exactParsed), exactMarkdown, "exact-body notebook remains deterministic after a second round trip");

  console.log("\n  human edits recover from stale envelope lengths");
  const replaceOnce = (source, needle, replacement) => {
    const index = source.indexOf(needle);
    if (index < 0) throw new Error(`Test fixture did not contain ${JSON.stringify(needle)}`);
    return `${source.slice(0, index)}${replacement}${source.slice(index + needle.length)}`;
  };
  const assertEdited = (label, source, expectedBody, index = 0) => {
    let parsedEdited;
    try {
      parsedEdited = mod.parseMolBioNotebookMarkdown(source);
      ok(true, `${label} remains parseable after a human edit`);
    } catch (error) {
      ok(false, `${label} remains parseable after a human edit: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    eq(parsedEdited.cells[index]?.body, expectedBody, `${label} preserves the edited literal body`);
    eq(parsedEdited.cells[index]?.id, exactNotebook.cells[index].id, `${label} preserves the stable cell id`);
    eq(parsedEdited.cells[index]?.kind, exactNotebook.cells[index].kind, `${label} preserves the typed cell kind`);
    eq(parsedEdited.cells[index]?.title, exactNotebook.cells[index].title, `${label} preserves the exact title`);
    eq(parsedEdited.cells[index]?.language, exactNotebook.cells[index].language, `${label} preserves the cell language`);
    eq(parsedEdited.cells[index]?.metadata[0]?.key, exactNotebook.cells[index].metadata[0]?.key, `${label} preserves cell metadata`);
    return parsedEdited;
  };

  const insertedAtEndBody = `${markerBody}\ninserted at end`;
  const insertedAtEnd = assertEdited(
    "insert at body end",
    replaceOnce(exactMarkdown, "trailing blank line", "trailing blank line\ninserted at end"),
    insertedAtEndBody,
  );
  eq(insertedAtEnd?.cells[1]?.body, "second\n", "insert at body end leaves the adjacent cell untouched");
  const legacyEnvelope = exactMarkdown.replace(/,"bodyEndsWithLineBreak":(?:true|false)/g, "");
  assertEdited(
    "legacy v2 envelope without the trailing-line-break hint",
    replaceOnce(legacyEnvelope, "trailing blank line", "trailing blank line\nlegacy edit"),
    `${markerBody}\nlegacy edit`,
  );
  const legacyTrailingNotebook = mod.createMolBioNotebookDocument({
    title: "Legacy trailing line",
    cells: [{ id: "legacy-trailing", kind: "markdown", title: "Trailing", language: "markdown", body: "legacy line\n" }],
  });
  const legacyTrailingEnvelope = mod.buildMolBioNotebookMarkdown(legacyTrailingNotebook)
    .replace(/,"bodyEndsWithLineBreak":true/g, "");
  const legacyTrailingEdited = legacyTrailingEnvelope.replace(
    "legacy line\n",
    "legacy line\nlegacy edit\n\n",
  );
  const legacyTrailingParsed = mod.parseMolBioNotebookMarkdown(legacyTrailingEdited);
  eq(
    legacyTrailingParsed.cells[0]?.body,
    "legacy line\nlegacy edit\n",
    "legacy v2 recovery preserves a trailing body line break when a separate structural line remains",
  );
  const legacyTrailingRoundTrip = mod.parseMolBioNotebookMarkdown(
    mod.buildMolBioNotebookMarkdown(legacyTrailingParsed),
  );
  eq(
    legacyTrailingRoundTrip.cells[0]?.body,
    "legacy line\nlegacy edit\n",
    "legacy trailing-line recovery remains exact after a v2 render/parse round trip",
  );

  assertEdited(
    "delete at body end",
    replaceOnce(exactMarkdown, "trailing blank line", ""),
    markerBody.replace("trailing blank line", ""),
  );

  const insertedInMiddleBody = markerBody.replace(
    "## heading that is not a cell boundary",
    "## inserted in the middle\n## heading that is not a cell boundary",
  );
  assertEdited(
    "insert in body middle",
    replaceOnce(exactMarkdown, "## heading that is not a cell boundary", "## inserted in the middle\n## heading that is not a cell boundary"),
    insertedInMiddleBody,
  );
  assertEdited(
    "delete in body middle",
    replaceOnce(exactMarkdown, "heading that is not a cell boundary", "heading"),
    markerBody.replace("heading that is not a cell boundary", "heading"),
  );

  const markerEditBody = markerBody.replace(
    "molbio.cell.v1 marker-like text inside the body",
    "molbio.cell.v1 marker-like text inside the body\n<!-- molbio.cell.v1 is still body text -->",
  );
  assertEdited(
    "marker-like body edit",
    replaceOnce(exactMarkdown, "molbio.cell.v1 marker-like text inside the body", "molbio.cell.v1 marker-like text inside the body\n<!-- molbio.cell.v1 is still body text -->"),
    markerEditBody,
  );

  const fenceEditBody = "a\n````\ninserted in fenced body\nb\n~~~~~\nc\n";
  assertEdited(
    "heading and fence body edit",
    replaceOnce(exactMarkdown, "a\n````\nb\n~~~~~\nc\n", fenceEditBody),
    fenceEditBody,
    2,
  );

  const warningEditBody = "\n  warning\n\nend edited";
  assertEdited(
    "warning body edit",
    replaceOnce(exactMarkdown, "> \n>   warning\n> \n> end", "> \n>   warning\n> \n> end edited"),
    warningEditBody,
    3,
  );

  const crlfSource = exactMarkdown.replace(/\n/g, "\r\n");
  const crlfMarkerBody = markerBody.replace(/\n/g, "\r\n");
  const crlfEditedBody = `${crlfMarkerBody}\r\ncrlf insertion`;
  assertEdited(
    "CRLF body edit",
    replaceOnce(crlfSource, "trailing blank line", "trailing blank line\r\ncrlf insertion"),
    crlfEditedBody,
  );

  const firstFooter = exactMarkdown.match(/<!-- molbio\.cell\.end\.v1 cell-[^\n]+ -->/);
  ok(Boolean(firstFooter), "human-edit fixture has an explicit footer for truncation checks");
  if (firstFooter) {
    const withoutFooter = mod.parseMolBioNotebookMarkdown(exactMarkdown.replace(`${firstFooter[0]}\n`, ""));
    ok(withoutFooter.cells.length >= 1, "deleted envelope footer recovers readable cells");

    const firstClosingOffset = exactMarkdown.slice(0, exactMarkdown.indexOf(firstFooter[0])).lastIndexOf("\n```");
    const withoutClosingFence = firstClosingOffset >= 0
      ? `${exactMarkdown.slice(0, firstClosingOffset)}${exactMarkdown.slice(firstClosingOffset + "\n```".length)}`
      : exactMarkdown;
    let truncatedFenceRejected = false;
    try {
      mod.parseMolBioNotebookMarkdown(withoutClosingFence);
    } catch (error) {
      truncatedFenceRejected = error instanceof Error;
    }
    ok(truncatedFenceRejected, "truncated fenced envelope still fails closed");
  }

  let malformedRejected = false;
  try {
    mod.parseMolBioNotebookMarkdown(exactMarkdown.replace('"bodyLength":', '"bodyLength":999999 /* invalid */,"ignored":'));
  } catch (error) {
    malformedRejected = error instanceof Error;
  }
  ok(malformedRejected, "malformed versioned envelope fails explicitly instead of falling back to lossy legacy parsing");
}

console.log("\nordinary notebook edits");
{
  const notebook = mod.createMolBioNotebookDocument({
    title: "Editable note",
    createdAt: "2026-09-25T12:00:00.000Z",
    cells: [
      { kind: "markdown", title: "Notes", body: "First paragraph." },
      { kind: "markdown", title: "Review", body: "- [ ] Check result" },
    ],
  });
  const original = mod.buildMolBioNotebookMarkdown(notebook);
  const lastFooter = original.match(/<!-- molbio\.cell\.end\.v1 [^\n]+ -->\n$/)?.[0];
  ok(Boolean(lastFooter), "editable fixture has a final footer");
  if (lastFooter) {
    const after = mod.parseMolBioNotebookMarkdown(`${original}Added paragraph.\n`);
    eq(after.cells.at(-1)?.body, "Added paragraph.", "paragraph after final footer becomes a cell");
    const results = mod.parseMolBioNotebookMarkdown(`${original}## Results\n\nObserved colonies.\n`);
    eq(results.cells.at(-1)?.title, "Results", "new Results heading after final footer becomes a cell");
  }
  const firstFooter = original.match(/<!-- molbio\.cell\.end\.v1 [^\n]+ -->\n/)?.[0];
  if (firstFooter) {
    const between = mod.parseMolBioNotebookMarkdown(original.replace(firstFooter, `${firstFooter}\nBetween sections.\n\n`));
    ok(between.cells.some((cell) => cell.body === "Between sections."), "stray text between envelopes becomes a cell");
    const noFooter = mod.parseMolBioNotebookMarkdown(original.replace(firstFooter, ""));
    ok(noFooter.cells.some((cell) => cell.body.includes("First paragraph.")), "deleted footer preserves the first body");
  }
  const noBodyMarker = mod.parseMolBioNotebookMarkdown(original.replace("<!-- molbio.cell.body.v1 -->\n", ""));
  ok(noBodyMarker.cells.some((cell) => cell.body.includes("First paragraph.")), "deleted body marker preserves the first body");
  const noH1 = mod.parseMolBioNotebookMarkdown(original.replace("# Editable note\n\n", ""));
  eq(noH1.cells.length, 2, "deleted H1 preserves cells");
  const firstHeader = original.match(/<!-- molbio\.cell\.v1 [^\n]+ -->/)?.[0];
  if (firstHeader) {
    const duplicated = mod.parseMolBioNotebookMarkdown(original.replace(/"id":"cell-2"/, '"id":"cell-1"'));
    ok(new Set(duplicated.cells.map((cell) => cell.id)).size === duplicated.cells.length, "pasted duplicate cell ids are reassigned");
  }
  const plain = mod.buildPlainMolBioNotebookMarkdown(notebook, ["created_at", "molbio-notebook-schema"]);
  ok(!plain.includes("molbio.cell.") && !plain.includes("# Editable note"), "plain renderer omits envelope and repeated title");
  eq(mod.parseMolBioNotebookMarkdown(plain).cells.length, 2, "plain note remains parseable");
}

console.log("\nlegacy compatibility");
{
  const legacyMarkdown = [
    "---",
    'source: "legacy test"',
    'created: "2026-05-08"',
    "---",
    "",
    "# Legacy",
    "",
    "Legacy summary.",
    "",
    "## Code",
    "",
    "```json",
    "## heading inside a legacy fence",
    "{\"ok\":true}",
    "```",
    "",
    "## Next",
    "",
    "Plain legacy body.",
    "",
  ].join("\n");
  const parsedLegacy = mod.parseMolBioNotebookMarkdown(legacyMarkdown);
  eq(parsedLegacy.cells.length, 2, "legacy parser keeps headings inside a code fence out of cell boundaries");
  eq(parsedLegacy.cells[0].body, "## heading inside a legacy fence\n{\"ok\":true}", "legacy fenced body remains readable");
  eq(parsedLegacy.cells[0].id, "cell-1", "legacy cells receive deterministic stable ids during normalization");
  eq(parsedLegacy.cells[1].id, "cell-2", "legacy cell ids remain position-stable");

  const legacyMarkerProse = [
    "---",
    'source: "legacy marker test"',
    "---",
    "# Legacy marker prose",
    "",
    "## Notes",
    "",
    "A literal marker mention follows.",
    "<!-- molbio.cell.v1 is documented here, not an envelope -->",
  ].join("\n");
  const parsedMarkerProse = mod.parseMolBioNotebookMarkdown(legacyMarkerProse);
  eq(parsedMarkerProse.cells.length, 1, "marker-like legacy prose does not opt into versioned envelope parsing");
  ok(parsedMarkerProse.cells[0].body.includes("molbio.cell.v1 is documented here"), "marker-like legacy prose remains intact");
  eq(parsedMarkerProse.created_at, "1970-01-01T00:00:00.000Z", "date-less legacy notebooks receive a deterministic unknown-date sentinel");
  ok(mod.validateMolBioNotebookDocument(parsedMarkerProse).ok, "date-less legacy notebooks validate after parsing");
  const rewrittenMarkerProse = mod.buildMolBioNotebookMarkdown(parsedMarkerProse);
  eq(
    mod.parseMolBioNotebookMarkdown(rewrittenMarkerProse).created_at,
    "1970-01-01T00:00:00.000Z",
    "date-less legacy notebooks can be rewritten deterministically",
  );
}

console.log("\nvalidation");
{
  const result = mod.validateMolBioNotebookDocument({ schema_version: "wrong" });
  ok(!result.ok, "invalid notebook fails validation");
  ok(result.errors.some((err) => err.includes("schema_version")), "validation reports schema version error");

  let duplicateRejected = false;
  try {
    mod.serializeFrontmatterEntries([
      mod.frontmatterEntry("duplicate", "first"),
      mod.frontmatterEntry("duplicate", "second"),
    ]);
  } catch (error) {
    duplicateRejected = error instanceof Error && error.message.includes("Duplicate frontmatter key");
  }
  ok(duplicateRejected, "direct YAML serialization rejects duplicate frontmatter keys");
}

rmSync(tmpOut, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
