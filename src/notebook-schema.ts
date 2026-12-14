import { parseDocument } from "./plasmid/yaml-browser";
import { migrateMachineNoteProperties } from "./cloning-note-metadata";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDate } from "./util/local-date.ts";

/**
 * notebook-schema.ts - Structured-compatible MolBio notebook helpers.
 *
 * The schema intentionally avoids dynamic object keys in the model-facing
 * shape. Arbitrary frontmatter is represented as ordered key/value entries,
 * then serialized back to normal Obsidian YAML frontmatter for compatibility
 * with existing fields such as `molbio_id`, `molbio-verification-status`,
 * `tags`, and `activity`.
 */

export const MOLBIO_NOTEBOOK_SCHEMA_V1_VERSION = "molbio.notebook.v1";
export const MOLBIO_NOTEBOOK_SCHEMA_VERSION = "molbio.notebook.v2";
/** Default frontmatter type when a notebook template does not declare one. */
export const MOLBIO_NOTEBOOK_TYPE = "molbio-notebook";
/** Marker used for the deterministic, parseable cell-metadata sidecar. */
export const MOLBIO_CELL_METADATA_MARKER = "molbio-cell-metadata";
/** The notebook schema marker is emitted by this module, never by callers. */
export const MOLBIO_NOTEBOOK_SCHEMA_MARKER = "molbio-notebook-schema";

/** Versioned per-cell envelope.  This is deliberately independent of the
 * notebook document version: a notebook can be migrated without changing the
 * bytes of an already versioned cell body. */
export const MOLBIO_NOTEBOOK_CELL_SCHEMA_VERSION = "molbio.cell.v1";
/** Short alias for callers that work with cell envelopes directly. */
export const MOLBIO_CELL_SCHEMA_VERSION = MOLBIO_NOTEBOOK_CELL_SCHEMA_VERSION;
export const MOLBIO_CELL_ENVELOPE_END_MARKER = "molbio.cell.end.v1";
export const MOLBIO_CELL_ENVELOPE_BODY_MARKER = "molbio.cell.body.v1";

export type MolBioNotebookCellBodyEncoding = "literal";

export type MolBioNotebookSchemaVersion =
  | typeof MOLBIO_NOTEBOOK_SCHEMA_V1_VERSION
  | typeof MOLBIO_NOTEBOOK_SCHEMA_VERSION;

export type MolBioNotebookKnownCellKind =
  | "markdown"
  | "plasmid"
  | "sequence"
  | "operation"
  | "table"
  | "warning"
  | "code"
  | "sample"
  | "material"
  | "inventory-transaction"
  | "protocol-step"
  | "citation"
  | "artifact"
  | "verification"
  | "dataset"
  | "result";

/**
 * Cell kinds are open by design.  The known vocabulary is exported for UI and
 * JSON-schema consumers, while an envelope preserves a future kind verbatim
 * instead of silently coercing it to `markdown` or `code`.
 */
export type MolBioNotebookCellKind = MolBioNotebookKnownCellKind | (string & {});

export const MOLBIO_NOTEBOOK_CELL_KINDS: readonly MolBioNotebookKnownCellKind[] = [
  "markdown",
  "plasmid",
  "sequence",
  "operation",
  "table",
  "warning",
  "code",
  "sample",
  "material",
  "inventory-transaction",
  "protocol-step",
  "citation",
  "artifact",
  "verification",
  "dataset",
  "result",
];

export type MolBioNotebookFrontmatterValueType =
  | "string"
  | "number"
  | "boolean"
  | "null"
  | "string_list"
  | "json";

export type MolBioFrontmatterInputValue =
  | string
  | number
  | boolean
  | null
  | string[]
  | Record<string, unknown>
  | unknown[];

export interface MolBioNotebookFrontmatterEntry {
  key: string;
  value_type: MolBioNotebookFrontmatterValueType;
  string_value: string | null;
  number_value: number | null;
  boolean_value: boolean | null;
  string_list_value: string[];
  json_value: string | null;
}

export interface MolBioNotebookCell {
  /** Stable identity within a notebook document. */
  id: string;
  kind: MolBioNotebookCellKind;
  title: string;
  language: string;
  body: string;
  bodyEncoding: MolBioNotebookCellBodyEncoding;
  metadata: MolBioNotebookFrontmatterEntry[];
  /** Optional cell-level timestamp.  It is omitted when it was not supplied. */
  created_at?: string;
}

/**
 * Non-enumerable provenance used only while a typed helper result is being
 * assembled into a document.  A textual `cell-N` ID supplied by a caller is
 * real identity and must never be mistaken for this placeholder.
 */
const AUTO_ASSIGNED_NOTEBOOK_CELL_ID = Symbol("molbio-auto-assigned-notebook-cell-id");
type AutoAssignedNotebookCell = MolBioNotebookCell & {
  [AUTO_ASSIGNED_NOTEBOOK_CELL_ID]?: true;
};

/** Machine-readable fields stored in a `molbio.cell.v1` envelope header. */
export interface MolBioNotebookCellEnvelope {
  schema: typeof MOLBIO_NOTEBOOK_CELL_SCHEMA_VERSION;
  id: string;
  kind: MolBioNotebookCellKind;
  title: string;
  language: string;
  metadata: MolBioNotebookFrontmatterEntry[];
  bodyEncoding: MolBioNotebookCellBodyEncoding;
  /** JavaScript string length of the literal body after frontmatter parsing. */
  bodyLength: number;
  /** Display payload length; differs from bodyLength only for warning callouts. */
  displayLength: number;
  /** `markdown`, `warning`, or `fenced`; not a boundary discriminator. */
  bodyMode: "markdown" | "warning" | "fenced";
  /** A per-cell footer token, chosen not to occur in the body. */
  end: string;
  /**
   * Whether the literal body ended in a line break when this envelope was
   * rendered.  This is optional so older v2 envelopes remain readable; it is
   * used only when a human edit makes the length fields stale and the parser
   * has to recover the body from the explicit delimiter.
   */
  bodyEndsWithLineBreak?: boolean;
  /** Preserved verbatim when present. */
  created_at?: string;
}

export interface MolBioNotebookDocument {
  schema_version: MolBioNotebookSchemaVersion;
  /** Canonical frontmatter `type`; optional only for legacy in-memory callers. */
  type?: string;
  title: string;
  summary: string;
  source: string;
  created_at: string;
  frontmatter: MolBioNotebookFrontmatterEntry[];
  cells: MolBioNotebookCell[];
}

export interface MolBioNotebookInput {
  title: string;
  /** Canonical document type. Falls back to frontmatter `type`, then the notebook default. */
  type?: string;
  summary?: string;
  source?: string;
  createdAt?: string;
  frontmatter?: Record<string, MolBioFrontmatterInputValue> | MolBioNotebookFrontmatterEntry[];
  cells?: Array<Partial<MolBioNotebookCell> & {
    body: string;
    /** Camel-case input alias used by the rest of the notebook API. */
    createdAt?: string;
    /** Snake-case input is accepted for already serialized records. */
    created_at?: string;
  }>;
}

export interface NotebookValidationResult {
  ok: boolean;
  errors: string[];
}

export interface StructuredSchemaEnvelope {
  name: string;
  strict: true;
  schema: Record<string, unknown>;
}

export const MOLBIO_NOTEBOOK_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["schema_version", "title", "summary", "source", "created_at", "frontmatter", "cells"],
  properties: {
    schema_version: { type: "string", enum: [MOLBIO_NOTEBOOK_SCHEMA_VERSION] },
    type: { type: "string" },
    title: { type: "string" },
    summary: { type: "string" },
    source: { type: "string" },
    created_at: { type: "string" },
    frontmatter: {
      type: "array",
      items: { "$ref": "#/$defs/frontmatter_entry" },
    },
    cells: {
      type: "array",
      items: { "$ref": "#/$defs/cell" },
    },
  },
  $defs: {
    frontmatter_entry: {
      type: "object",
      additionalProperties: false,
      required: [
        "key",
        "value_type",
        "string_value",
        "number_value",
        "boolean_value",
        "string_list_value",
        "json_value",
      ],
      properties: {
        key: { type: "string" },
        value_type: {
          type: "string",
          enum: ["string", "number", "boolean", "null", "string_list", "json"],
        },
        string_value: { type: ["string", "null"] },
        number_value: { type: ["number", "null"] },
        boolean_value: { type: ["boolean", "null"] },
        string_list_value: { type: "array", items: { type: "string" } },
        json_value: { type: ["string", "null"] },
      },
    },
    cell: {
      type: "object",
      additionalProperties: false,
      required: ["id", "kind", "title", "language", "body", "bodyEncoding", "metadata"],
      properties: {
        id: { type: "string", minLength: 1 },
        kind: {
          type: "string",
          minLength: 1,
        },
        title: { type: "string" },
        language: { type: "string" },
        body: { type: "string" },
        bodyEncoding: { type: "string", enum: ["literal"] },
        metadata: {
          type: "array",
          items: { "$ref": "#/$defs/frontmatter_entry" },
        },
        created_at: { type: "string" },
      },
    },
  },
};

export function getMolBioNotebookStructuredSchema(
  name = "molbio_notebook",
): StructuredSchemaEnvelope {
  return {
    name,
    strict: true,
    schema: MOLBIO_NOTEBOOK_JSON_SCHEMA,
  };
}

export function createMolBioNotebookDocument(input: MolBioNotebookInput): MolBioNotebookDocument {
  const createdAt = normalizeNotebookCreatedAt(input.createdAt ?? new Date().toISOString());
  const source = normalizeNotebookSource(input.source ?? "MolBio notebook");
  const baseFrontmatter = normalizeFrontmatterInput(input.frontmatter ?? {});
  const type = normalizeNotebookDocumentType(
    input.type ?? getFrontmatterEntryValue(baseFrontmatter, "type") ?? MOLBIO_NOTEBOOK_TYPE,
  );
  const defaults = frontmatterEntriesFromObject({
    type,
    source,
    created: localDate(createdAt),
    created_at: createdAt,
    "molbio-notebook-schema": MOLBIO_NOTEBOOK_SCHEMA_VERSION,
    tags: ["molbio", "notebook"],
  });

  // The schema marker is system-owned.  A caller may provide arbitrary
  // frontmatter, but cannot downgrade/forge the notebook schema by placing a
  // competing `molbio-notebook-schema` value in that map.
  const frontmatter = mergeFrontmatterEntries(baseFrontmatter, defaults, { replace: false });
  const systemFrontmatter = mergeFrontmatterEntries(
    frontmatter,
    systemNotebookFrontmatter({ type, source, created_at: createdAt }),
    { replace: true },
  );

  return {
    schema_version: MOLBIO_NOTEBOOK_SCHEMA_VERSION,
    type,
    title: sanitizeMarkdownHeading(input.title),
    summary: input.summary ?? "",
    source,
    created_at: createdAt,
    frontmatter: systemFrontmatter,
    cells: canonicalizeNotebookCells(input.cells ?? []),
  };
}

export function validateMolBioNotebookDocument(doc: unknown): NotebookValidationResult {
  return validateMolBioNotebookDocumentInternal(doc, false);
}

/**
 * Validate the structural shape, optionally allowing a v1/v2 migration to
 * repair system-owned frontmatter. Rendered v2 documents are never allowed to
 * carry caller-controlled provenance fields.
 */
function validateMolBioNotebookDocumentInternal(doc: unknown, allowSystemDrift: boolean): NotebookValidationResult {
  const errors: string[] = [];
  if (doc == null || typeof doc !== "object") {
    return { ok: false, errors: ["notebook must be an object"] };
  }
  const notebook = doc as Partial<MolBioNotebookDocument>;
  if (notebook.schema_version !== MOLBIO_NOTEBOOK_SCHEMA_VERSION && notebook.schema_version !== MOLBIO_NOTEBOOK_SCHEMA_V1_VERSION) {
    errors.push(`schema_version must be ${MOLBIO_NOTEBOOK_SCHEMA_VERSION}`);
  }
  for (const key of ["title", "summary", "source", "created_at"] as const) {
    if (typeof notebook[key] !== "string") errors.push(`${key} must be a string`);
  }
  if (notebook.type !== undefined && (typeof notebook.type !== "string" || notebook.type.trim().length === 0)) {
    errors.push("type must be a non-empty string when supplied");
  }
  if (typeof notebook.source === "string" && notebook.source.trim().length === 0) {
    errors.push("source must be a non-empty string");
  }
  if (typeof notebook.created_at === "string") {
    if (notebook.created_at.trim().length === 0) errors.push("created_at must be a non-empty string");
    else if (Number.isNaN(Date.parse(notebook.created_at))) errors.push("created_at must be a valid ISO timestamp");
  }
  if (!Array.isArray(notebook.frontmatter)) {
    errors.push("frontmatter must be an array");
  } else {
    const seenKeys = new Set<string>();
    notebook.frontmatter.forEach((entry, index) => {
      errors.push(...validateFrontmatterEntry(entry, `frontmatter[${index}]`));
      if (entry && typeof entry === "object" && typeof (entry as { key?: unknown }).key === "string") {
        const normalizedKey = (entry as { key: string }).key.trim();
        if (seenKeys.has(normalizedKey)) errors.push(`frontmatter contains duplicate key "${normalizedKey}"`);
        seenKeys.add(normalizedKey);
      }
    });
    if (notebook.schema_version === MOLBIO_NOTEBOOK_SCHEMA_VERSION && !allowSystemDrift) {
      errors.push(...validateSystemNotebookFrontmatter(notebook.frontmatter, notebook));
    }
  }
  if (!Array.isArray(notebook.cells)) {
    errors.push("cells must be an array");
  } else {
    const legacyCells = notebook.schema_version === MOLBIO_NOTEBOOK_SCHEMA_V1_VERSION;
    const seenIds = new Set<string>();
    notebook.cells.forEach((cell, index) => {
      errors.push(...validateCell(cell, `cells[${index}]`, { allowLegacyFields: legacyCells }));
      if (cell && typeof cell === "object" && typeof (cell as { id?: unknown }).id === "string") {
        const id = (cell as { id: string }).id.trim();
        if (seenIds.has(id)) errors.push(`cells contains duplicate id "${id}"`);
        seenIds.add(id);
      }
    });
  }
  return { ok: errors.length === 0, errors };
}

export function migrateMolBioNotebookDocumentToV2(doc: MolBioNotebookDocument): MolBioNotebookDocument {
  const validation = validateMolBioNotebookDocumentInternal(doc, true);
  if (!validation.ok) {
    throw new Error(`Invalid MolBio notebook: ${validation.errors.join("; ")}`);
  }
  return withSystemNotebookSchemaMarker({
    ...doc,
    schema_version: MOLBIO_NOTEBOOK_SCHEMA_VERSION,
  });
}

export function buildMolBioNotebookMarkdown(doc: MolBioNotebookDocument): string {
  const renderDoc = withSystemNotebookSchemaMarker(doc);
  const validation = validateMolBioNotebookDocument(renderDoc);
  if (!validation.ok) {
    throw new Error(`Invalid MolBio notebook: ${validation.errors.join("; ")}`);
  }

  const frontmatter = serializeFrontmatterEntries(renderDoc.frontmatter);
  const bodyParts = [
    `# ${sanitizeMarkdownHeading(renderDoc.title)}`,
    ...(renderDoc.summary.trim().length > 0 ? [renderDoc.summary.trim()] : []),
    ...renderDoc.cells.map(renderCell),
  ];
  const body = bodyParts.join("\n\n");

  const markdown = [
    "---",
    frontmatter.trimEnd(),
    "---",
    "",
    body,
    "",
  ].join("\n");
  return migrateMachineNoteProperties(markdown).source;
}

/** Render a human-edited note without cell transport markers or a repeated file title. */
export function buildPlainMolBioNotebookMarkdown(
  doc: MolBioNotebookDocument,
  omittedFrontmatterKeys: readonly string[] = [],
): string {
  const omitted = new Set(omittedFrontmatterKeys);
  const runDate = getFrontmatterEntryValue(doc.frontmatter, "date");
  const calendarDate = typeof runDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(runDate)
    ? runDate
    : localDate(doc.created_at);
  const visibleFirst = ["title", "date", "created", "source", "project", "tags"];
  const internal = new Set(["molbio-kind", "molbio-research-kind", "molbio_id"]);
  const ordered = doc.frontmatter.filter((entry) => !omitted.has(entry.key))
    .map((entry) => entry.key === "created" ? { ...entry, string_value: calendarDate } : entry);
  ordered.sort((a, b) => {
    const rank = (key: string) => internal.has(key) ? 2 : visibleFirst.includes(key) ? 0 : 1;
    return rank(a.key) - rank(b.key);
  });
  const frontmatter = serializeFrontmatterEntries(ordered);
  const cells = doc.cells.map((cell) => {
    const title = sanitizeMarkdownHeading(cell.title);
    const display = renderCellDisplay(cell, cell.kind === "markdown" ? "markdown" : cell.kind === "warning" ? "warning" : "fenced");
    const content = [display.prefix, display.payload, display.suffix].filter((part) => part.length > 0).join("\n");
    return `## ${title}${content.length > 0 ? `\n\n${content}` : ""}`;
  });
  return migrateMachineNoteProperties(["---", frontmatter.trimEnd(), "---", "", cells.join("\n\n"), ""].join("\n")).source;
}

/**
 * Parse markdown emitted by {@link buildMolBioNotebookMarkdown}.
 *
 * Versioned envelopes remain supported for structured agent documents.
 * Plain notes use Markdown headings. Envelope payload boundaries are still
 * literal, so headings inside an intact envelope remain body text.
 *
 * Notes without a `molbio.cell.v1` marker use the heading parser below.
 */
export function parseMolBioNotebookMarkdown(markdown: string): MolBioNotebookDocument {
  if (typeof markdown !== "string" || markdown.trim().length === 0) {
    throw new Error("MolBio notebook Markdown must be a non-empty string.");
  }
  // Preserve cell payload line endings.  The envelope's bodyLength is a
  // JavaScript string length, so normalizing CRLF before slicing would make a
  // literal body lossy.  The frontmatter/line reader accepts either ending.
  const source = markdown.replace(/^\uFEFF/, "");
  const frontmatterMatch = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!frontmatterMatch) throw new Error("MolBio notebook Markdown is missing YAML frontmatter.");
  const document = parseDocument(frontmatterMatch[1].replace(/\r\n?/g, "\n"), {
    version: "1.2",
    uniqueKeys: true,
    stringKeys: true,
    prettyErrors: true,
    logLevel: "silent",
  });
  if (document.errors.length > 0) {
    throw new Error(`MolBio notebook frontmatter is invalid: ${document.errors.map((error: Error) => error.message).join("; ")}`);
  }
  let rawFrontmatter: unknown;
  try {
    rawFrontmatter = document.toJS({ maxAliasCount: 50 });
  } catch (error) {
    throw new Error(`MolBio notebook frontmatter is invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!rawFrontmatter || typeof rawFrontmatter !== "object" || Array.isArray(rawFrontmatter)) {
    throw new Error("MolBio notebook frontmatter must be a YAML object.");
  }

  const body = source.slice(frontmatterMatch[0].length);
  const titleLine = firstNonBlankLine(body);
  const heading = titleLine?.text ?? "";
  const hasTitleHeading = /^#(?:\s+|$)/.test(heading) && !/^##/.test(heading);
  const title = hasTitleHeading
    ? sanitizeMarkdownHeading(heading.replace(/^#(?:\s+|$)/, ""))
    : sanitizeMarkdownHeading(String((rawFrontmatter as Record<string, unknown>).title ?? "MolBio notebook"));
  const afterTitleOffset = hasTitleHeading ? titleLine!.nextOffset : 0;
  const afterTitle = body.slice(afterTitleOffset);
  const firstEnvelope = findCellEnvelopeCandidate(afterTitle, 0);

  let summary: string;
  let cells: MolBioNotebookCell[];
  if (firstEnvelope) {
    summary = trimParsedText(afterTitle.slice(0, firstEnvelope.start));
    const parsedEnvelopes = parseCellEnvelopes(afterTitle, firstEnvelope.start);
    cells = parsedEnvelopes.cells;
  } else {
    const legacy = parseLegacyNotebookBody(afterTitle);
    summary = legacy.summary;
    cells = legacy.cells;
  }
  const parsed: MolBioNotebookDocument = {
    schema_version: MOLBIO_NOTEBOOK_SCHEMA_VERSION,
    type: normalizeNotebookDocumentType((rawFrontmatter as Record<string, unknown>).type ?? MOLBIO_NOTEBOOK_TYPE),
    title,
    summary,
    source: parseNotebookSourceFrontmatter(rawFrontmatter as Record<string, unknown>),
    created_at: parseNotebookCreatedAtFrontmatter(rawFrontmatter as Record<string, unknown>),
    frontmatter: normalizeFrontmatterInput(rawFrontmatter as Record<string, MolBioFrontmatterInputValue>),
    cells,
  };
  return withSystemNotebookSchemaMarker(parsed);
}

export function normalizeFrontmatterInput(
  input: Record<string, MolBioFrontmatterInputValue> | MolBioNotebookFrontmatterEntry[],
): MolBioNotebookFrontmatterEntry[] {
  if (Array.isArray(input)) {
    const entries = input.map(normalizeFrontmatterEntry);
    assertUniqueFrontmatterKeys(entries);
    return entries;
  }
  return frontmatterEntriesFromObject(input);
}

export function frontmatterEntriesFromObject(
  frontmatter: Record<string, MolBioFrontmatterInputValue>,
): MolBioNotebookFrontmatterEntry[] {
  const entries = Object.keys(frontmatter).map((key) => frontmatterEntry(key, frontmatter[key]));
  assertUniqueFrontmatterKeys(entries);
  return entries;
}

export function frontmatterEntriesToObject(
  entries: MolBioNotebookFrontmatterEntry[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const rawEntry of entries) {
    const entry = normalizeFrontmatterEntry(rawEntry);
    if (Object.prototype.hasOwnProperty.call(out, entry.key)) {
      throw new Error(`Duplicate frontmatter key "${entry.key}".`);
    }
    Object.defineProperty(out, entry.key, {
      value: frontmatterEntryValue(entry),
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return out;
}

export function frontmatterEntry(
  key: string,
  value: MolBioFrontmatterInputValue,
): MolBioNotebookFrontmatterEntry {
  const cleanKey = normalizeFrontmatterKey(key);
  if (typeof value === "string") {
    return baseEntry(cleanKey, "string", { string_value: value });
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return baseEntry(cleanKey, "null", {});
    }
    return baseEntry(cleanKey, "number", { number_value: value });
  }
  if (typeof value === "boolean") {
    return baseEntry(cleanKey, "boolean", { boolean_value: value });
  }
  if (value == null) {
    return baseEntry(cleanKey, "null", {});
  }
  if (isStringArray(value)) {
    return baseEntry(cleanKey, "string_list", { string_list_value: value });
  }
  return baseEntry(cleanKey, "json", { json_value: JSON.stringify(value) });
}

export function normalizeFrontmatterEntry(
  entry: MolBioNotebookFrontmatterEntry,
): MolBioNotebookFrontmatterEntry {
  return frontmatterEntry(entry.key, frontmatterEntryValue(entry) as MolBioFrontmatterInputValue);
}

export function frontmatterEntryValue(entry: MolBioNotebookFrontmatterEntry): unknown {
  switch (entry.value_type) {
    case "string":
      return entry.string_value ?? "";
    case "number":
      return entry.number_value ?? 0;
    case "boolean":
      return entry.boolean_value ?? false;
    case "null":
      return null;
    case "string_list":
      return [...entry.string_list_value];
    case "json":
      if (entry.json_value == null || entry.json_value.trim() === "") return null;
      return JSON.parse(entry.json_value);
  }
}

export function mergeFrontmatterEntries(
  base: MolBioNotebookFrontmatterEntry[],
  overlay: MolBioNotebookFrontmatterEntry[],
  opts: { replace?: boolean } = {},
): MolBioNotebookFrontmatterEntry[] {
  const replace = opts.replace ?? true;
  const out = base.map(normalizeFrontmatterEntry);
  const indexByKey = new Map(out.map((entry, index) => [entry.key, index]));

  for (const rawEntry of overlay) {
    const entry = normalizeFrontmatterEntry(rawEntry);
    const existingIndex = indexByKey.get(entry.key);
    if (existingIndex == null) {
      indexByKey.set(entry.key, out.length);
      out.push(entry);
    } else if (replace) {
      out[existingIndex] = entry;
    }
  }
  return out;
}

export function getFrontmatterEntryValue(
  entries: MolBioNotebookFrontmatterEntry[],
  key: string,
): unknown {
  const found = entries.find((entry) => entry.key === key);
  return found ? frontmatterEntryValue(found) : undefined;
}

export function serializeFrontmatterEntries(entries: MolBioNotebookFrontmatterEntry[]): string {
  const lines: string[] = [];
  const normalizedEntries = entries.map(normalizeFrontmatterEntry);
  assertUniqueFrontmatterKeys(normalizedEntries);
  for (const entry of normalizedEntries) {
    const value = frontmatterEntryValue(entry);
    lines.push(...serializeYamlKeyValue(entry.key, value, 0));
  }
  return lines.join("\n") + (lines.length > 0 ? "\n" : "");
}

export function normalizeCell(
  cell: Partial<MolBioNotebookCell> & { body: string; createdAt?: string; created_at?: string },
  index = 0,
): MolBioNotebookCell {
  const kind = isCellKind(cell.kind) ? cell.kind : "markdown";
  if (typeof cell.body !== "string") {
    throw new Error("MolBio notebook cell body must be a string.");
  }
  const suppliedId = typeof cell.id === "string" ? cell.id : "";
  const autoAssignedId = suppliedId.trim().length === 0;
  const id = autoAssignedId ? `cell-${index + 1}` : suppliedId.trim();
  const createdAt = typeof cell.created_at === "string"
    ? cell.created_at.trim()
    : typeof cell.createdAt === "string"
      ? cell.createdAt.trim()
      : undefined;
  const normalized: MolBioNotebookCell = {
    id,
    kind,
    // Keep the model value exact.  Only the visible Markdown heading is
    // sanitized; the envelope carries this original title verbatim.
    title: typeof cell.title === "string" ? cell.title : "",
    language: typeof cell.language === "string" ? cell.language : defaultCellLanguage(kind),
    body: cell.body,
    bodyEncoding: "literal",
    metadata: normalizeFrontmatterInput(cell.metadata ?? []),
  };
  if (createdAt !== undefined && createdAt.length > 0) normalized.created_at = createdAt;
  if (autoAssignedId) {
    Object.defineProperty(normalized, AUTO_ASSIGNED_NOTEBOOK_CELL_ID, {
      value: true,
      enumerable: false,
      configurable: false,
      writable: false,
    });
  }
  return normalized;
}

/**
 * Assign helper-generated cell identities only when the complete document is
 * assembled. `buildMolBioTypedNotebookCell()` necessarily returns a reusable
 * cell value and therefore may carry the local placeholder `cell-1`; this
 * pass makes IDs deterministic by document order and prevents duplicate
 * helper IDs from leaking into rendered envelopes.
 */
function canonicalizeNotebookCells(
  cells: Array<Partial<MolBioNotebookCell> & { body: string; createdAt?: string; created_at?: string }>,
): MolBioNotebookCell[] {
  const autoAssigned = cells.map((cell) => (
    (cell as AutoAssignedNotebookCell)[AUTO_ASSIGNED_NOTEBOOK_CELL_ID] === true
  ));
  const normalized = cells.map((cell, index) => normalizeCell(cell, index));
  const explicitIds = new Set(
    normalized
      .filter((_cell, index) => !autoAssigned[index])
      .map((cell) => cell.id),
  );
  const used = new Set<string>();
  let next = 1;
  return normalized.map((cell, index) => {
    if (!autoAssigned[index]) {
      used.add(cell.id);
      return cell;
    }
    let id = `cell-${next}`;
    while (explicitIds.has(id) || used.has(id)) {
      next += 1;
      id = `cell-${next}`;
    }
    next += 1;
    used.add(id);
    return id === cell.id ? cell : { ...cell, id };
  });
}

export function buildMolBioTypedNotebookCell(
  kind: MolBioNotebookCellKind,
  title: string,
  payload: string | Record<string, unknown> | unknown[],
  options: {
    id?: string;
    language?: string;
    metadata?: Record<string, MolBioFrontmatterInputValue> | MolBioNotebookFrontmatterEntry[];
  } = {},
): MolBioNotebookCell {
  if (!isCellKind(kind)) throw new Error(`Invalid MolBio notebook cell kind "${String(kind)}"`);
  const body = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  const language = options.language ?? (typeof payload === "string" ? defaultCellLanguage(kind) : "json");
  const cell = normalizeCell({
    ...(options.id === undefined ? {} : { id: options.id }),
    kind,
    title,
    language,
    body,
    metadata: options.metadata ? normalizeFrontmatterInput(options.metadata) : [],
  });
  return cell;
}

/**
 * Render one cell as a versioned envelope.
 *
 * Body contract: `body` is the literal JavaScript string between the body
 * marker (or opening code fence) and the envelope footer.  Leading blank
 * lines, trailing blank lines, indentation, and all other characters are
 * preserved.  A single structural LF is inserted only when the body does not
 * already end in a line ending.  `bodyLength` makes that structural separator
 * unambiguous during parsing.  CRLF and bare CR are preserved when supplied.
 */
function renderCell(cell: MolBioNotebookCell): string {
  const bodyMode = cell.kind === "markdown"
    ? "markdown"
    : cell.kind === "warning"
      ? "warning"
      : "fenced";
  const displayTitle = sanitizeMarkdownHeading(cell.title);
  const titleLine = displayTitle.length > 0 ? `## ${displayTitle}` : "##";
  const display = renderCellDisplay(cell, bodyMode);
  const end = cellEndToken(cell, cell.body);
  const envelope: MolBioNotebookCellEnvelope = {
    schema: MOLBIO_NOTEBOOK_CELL_SCHEMA_VERSION,
    id: cell.id,
    kind: cell.kind,
    title: cell.title,
    language: cell.language,
    metadata: cell.metadata.map(normalizeFrontmatterEntry),
    bodyEncoding: "literal",
    bodyLength: cell.body.length,
    displayLength: display.payload.length,
    bodyMode,
    end,
    bodyEndsWithLineBreak: endsWithLineBreak(cell.body),
  };
  if (cell.created_at !== undefined) envelope.created_at = cell.created_at;

  const header = renderCellEnvelopeHeader(envelope);
  const bodyMarker = `<!-- ${MOLBIO_CELL_ENVELOPE_BODY_MARKER} -->`;
  const structuralSeparator = endsWithLineBreak(display.payload) ? "" : "\n";
  const footer = renderCellEnvelopeFooter(end);
  const prelude = [
    header,
    titleLine,
    bodyMarker,
    ...(display.prefix.length > 0 ? [display.prefix] : []),
  ].join("\n");
  return `${prelude}\n${display.payload}${structuralSeparator}${display.suffix.length > 0 ? `${display.suffix}\n` : ""}${footer}`;
}

interface RenderedCellDisplay {
  prefix: string;
  payload: string;
  suffix: string;
}

function renderCellDisplay(
  cell: MolBioNotebookCell,
  mode: MolBioNotebookCellEnvelope["bodyMode"],
): RenderedCellDisplay {
  if (mode === "markdown") return { prefix: "", payload: cell.body, suffix: "" };
  if (mode === "warning") {
    const warningTitle = sanitizeMarkdownHeading(cell.title) || "Warning";
    return {
      prefix: `> [!warning] ${warningTitle}`,
      payload: prefixWarningBody(cell.body),
      suffix: "",
    };
  }
  const language = cell.language.trim().replace(/[\r\n`~]/g, "") || defaultCellLanguage(cell.kind);
  const fence = renderFenceForBody(cell.body);
  return {
    prefix: fence + language,
    payload: cell.body,
    suffix: fence,
  };
}

function prefixWarningBody(body: string): string {
  const lines = splitTextLines(body);
  return lines.map((line) => `> ${line.text}${line.ending}`).join("");
}

function renderFenceForBody(body: string): string {
  const backticks = longestFenceRun(body, "`");
  const tildes = longestFenceRun(body, "~");
  if (tildes > backticks) return "~".repeat(Math.max(3, tildes + 1));
  return "`".repeat(Math.max(3, backticks + 1));
}

/**
 * Cell metadata is a structured sidecar, not an implicit heading/frontmatter
 * convention.  JSON is used inside an HTML comment so arbitrary values remain
 * valid Markdown while key order and scalar representation stay deterministic.
 */
function renderCellMetadata(entries: MolBioNotebookFrontmatterEntry[]): string[] {
  const normalized = entries.map(normalizeFrontmatterEntry);
  if (normalized.length === 0) return [];
  // Percent-encoding keeps `--`, `-->`, newlines, and non-ASCII values from
  // changing HTML-comment structure while remaining deterministic and
  // dependency-free in both Electron and Node test runtimes.
  const payload = encodeURIComponent(JSON.stringify(normalized));
  return [`<!-- ${MOLBIO_CELL_METADATA_MARKER}: ${payload} -->`, ""];
}

interface NotebookTextLine {
  text: string;
  start: number;
  nextOffset: number;
  ending: string;
}

interface CellEnvelopeCandidate {
  start: number;
  line: NotebookTextLine;
}

interface ParsedCellEnvelope {
  cell: MolBioNotebookCell;
  nextOffset: number;
}

function renderCellEnvelopeHeader(envelope: MolBioNotebookCellEnvelope): string {
  // A raw JSON header keeps the note inspectable.  Escape only comment-danger
  // sequences; JSON.parse restores the exact hyphens and greater-than signs.
  const payload = JSON.stringify(envelope).replace(/--/g, "\\u002d\\u002d");
  return `<!-- ${MOLBIO_NOTEBOOK_CELL_SCHEMA_VERSION} ${payload} -->`;
}

function renderCellEnvelopeFooter(end: string): string {
  return `<!-- ${MOLBIO_CELL_ENVELOPE_END_MARKER} ${end} -->`;
}

function cellEndToken(cell: MolBioNotebookCell, body: string): string {
  // Keep the footer a single safe Markdown comment even when a caller uses a
  // title/id containing whitespace, `-->`, or line breaks.  The exact id is
  // still retained in the header; only the derived delimiter is sanitized.
  const base = `cell-${stableStringHash(`${cell.id}\u0000${body}`)}`;
  let token = base;
  let attempt = 0;
  while (body.includes(token) || body.includes(renderCellEnvelopeFooter(token))) {
    attempt += 1;
    token = `${base}-${attempt}`;
  }
  return token;
}

function findCellEnvelopeCandidate(text: string, fromOffset: number): CellEnvelopeCandidate | null {
  let cursor = fromOffset;
  while (cursor < text.length) {
    const line = readNotebookLine(text, cursor);
    if (!line) return null;
    if (looksLikeCellEnvelopeLine(line.text)) return { start: cursor, line };
    cursor = line.nextOffset;
  }
  return null;
}

function parseCellEnvelopes(text: string, firstStart: number): { cells: MolBioNotebookCell[] } {
  const cells: MolBioNotebookCell[] = [];
  let cursor = firstStart;
  while (cursor < text.length) {
    try {
      const parsed = parseCellEnvelopeAt(text, cursor, cells.length);
      cells.push(parsed.cell);
      cursor = parsed.nextOffset;
    } catch (error) {
      if (!(error instanceof Error) || !/missing its (?:body marker|envelope footer)|missing its opening code fence|unterminated code fence/.test(error.message)) throw error;
      const next = findCellEnvelopeCandidate(text, cursor + 1);
      appendRecoveredMarkdownCells(text.slice(cursor, next?.start ?? text.length), cells);
      if (!next) break;
      cursor = next.start;
      continue;
    }
    const next = findCellEnvelopeCandidate(text, cursor);
    const between = text.slice(cursor, next?.start ?? text.length);
    if (between.trim().length > 0) {
      appendRecoveredMarkdownCells(between, cells);
    }
    if (!next) break;
    cursor = next.start;
  }
  const used = new Set<string>();
  for (const cell of cells) {
    if (!used.has(cell.id)) { used.add(cell.id); continue; }
    let suffix = 2;
    while (used.has(`${cell.id}-${suffix}`)) suffix += 1;
    cell.id = `${cell.id}-${suffix}`;
    used.add(cell.id);
  }
  return { cells };
}

function appendRecoveredMarkdownCells(fragment: string, cells: MolBioNotebookCell[]): void {
  const header = firstNonBlankLine(fragment);
  const envelope = header && looksLikeCellEnvelopeLine(header.text) ? parseCellEnvelopeHeader(header.text) : null;
  const footer = envelope ? renderCellEnvelopeFooter(envelope.end) : null;
  const footerOffset = footer ? fragment.indexOf(footer, header!.nextOffset) : -1;
  const parts = footerOffset < 0
    ? [fragment]
    : [fragment.slice(0, footerOffset), fragment.slice(footerOffset + footer!.length)];
  for (const part of parts) {
    const clean = part.replace(/^<!-- molbio\.cell\.(?:v1|body\.v1)[^\n\r]*-->\r?\n?/gm, "").trim();
    if (!clean) continue;
    const parsed = parseLegacyNotebookBody(clean);
    if (parsed.summary) cells.push(normalizeCell({ kind: "markdown", title: "Notes", body: parsed.summary }, cells.length));
    for (const cell of parsed.cells) cells.push(normalizeCell({ ...cell, id: undefined }, cells.length));
  }
}

function parseCellEnvelopeAt(text: string, start: number, index: number): ParsedCellEnvelope {
  const markerLine = readNotebookLine(text, start);
  if (!markerLine) throw new Error("MolBio notebook cell envelope is truncated.");
  const envelope = parseCellEnvelopeHeader(markerLine.text);
  let cursor = markerLine.nextOffset;

  // The display heading is optional from the parser's point of view.  The
  // explicit body marker, not `##`, determines where the literal begins.
  let bodyMarker: NotebookTextLine | null = null;
  while (cursor < text.length) {
    const line = readNotebookLine(text, cursor);
    if (!line) break;
    if (line.text === `<!-- ${MOLBIO_CELL_ENVELOPE_BODY_MARKER} -->`) {
      bodyMarker = line;
      break;
    }
    if (looksLikeCellEnvelopeLine(line.text)) {
      throw new Error("MolBio notebook cell envelope is missing its body marker.");
    }
    cursor = line.nextOffset;
  }
  if (!bodyMarker) throw new Error(`MolBio notebook cell "${envelope.title}" is missing its body marker.`);
  cursor = bodyMarker.nextOffset;

  let body: string;
  const expectedFooter = renderCellEnvelopeFooter(envelope.end);
  if (envelope.bodyMode === "fenced") {
    const openingLine = readNotebookLine(text, cursor);
    const opening = openingLine ? parseFenceDescriptor(openingLine.text) : null;
    if (!openingLine || !opening) {
      throw new Error(`MolBio notebook cell "${envelope.title}" is missing its opening code fence.`);
    }
    cursor = openingLine.nextOffset;
    const boundary = findFencedEnvelopeBoundary(text, cursor, opening, expectedFooter, envelope.title);
    const payload = recoverDelimitedPayload(
      text,
      cursor,
      envelope.bodyLength,
      boundary.closingLine.start,
      envelope.title,
      envelope.bodyEndsWithLineBreak,
    );
    body = payload.value;
    cursor = boundary.footerLine.start;
  } else if (envelope.bodyMode === "warning") {
    const warningLine = readNotebookLine(text, cursor);
    if (!warningLine || !/^>\s+\[!warning\]/.test(warningLine.text)) {
      throw new Error(`MolBio notebook warning cell "${envelope.title}" is missing its callout.`);
    }
    cursor = warningLine.nextOffset;
    const footerLine = findEnvelopeFooter(text, cursor, expectedFooter, envelope.title);
    const display = recoverDelimitedPayload(
      text,
      cursor,
      envelope.displayLength,
      footerLine.start,
      envelope.title,
      envelope.bodyEndsWithLineBreak,
    );
    body = unprefixWarningBody(display.value, envelope.title);
    if (display.exact && body.length !== envelope.bodyLength) {
      throw new Error(`MolBio notebook warning cell "${envelope.title}" body length does not match its envelope.`);
    }
    cursor = footerLine.start;
  } else {
    const footerLine = findEnvelopeFooter(text, cursor, expectedFooter, envelope.title);
    const payload = recoverDelimitedPayload(
      text,
      cursor,
      envelope.bodyLength,
      footerLine.start,
      envelope.title,
      envelope.bodyEndsWithLineBreak,
    );
    body = payload.value;
    cursor = footerLine.start;
  }

  const footerLine = readNotebookLine(text, cursor);
  if (!footerLine || footerLine.text !== expectedFooter) {
    throw new Error(`MolBio notebook cell "${envelope.title}" is missing its envelope footer.`);
  }
  const parsedCell: Partial<MolBioNotebookCell> & { body: string; created_at?: string } = {
    id: envelope.id,
    kind: envelope.kind,
    title: envelope.title,
    language: envelope.language,
    body,
    bodyEncoding: envelope.bodyEncoding,
    metadata: envelope.metadata,
  };
  if (envelope.created_at !== undefined) parsedCell.created_at = envelope.created_at;
  return { cell: normalizeCell(parsedCell, index), nextOffset: footerLine.nextOffset };
}

function parseCellEnvelopeHeader(line: string): MolBioNotebookCellEnvelope {
  const prefix = `<!-- ${MOLBIO_NOTEBOOK_CELL_SCHEMA_VERSION} `;
  if (!line.startsWith(prefix) || !line.endsWith(" -->")) {
    throw new Error("MolBio notebook cell envelope has an invalid header.");
  }
  const rawPayload = line.slice(prefix.length, -4);
  let value: unknown;
  try {
    value = JSON.parse(rawPayload);
  } catch {
    try {
      value = JSON.parse(decodeURIComponent(rawPayload));
    } catch {
      throw new Error("MolBio notebook cell envelope contains invalid JSON.");
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("MolBio notebook cell envelope must be a JSON object.");
  }
  const raw = value as Partial<MolBioNotebookCellEnvelope>;
  if (raw.schema !== MOLBIO_NOTEBOOK_CELL_SCHEMA_VERSION) {
    throw new Error(`Unsupported MolBio notebook cell envelope schema "${String(raw.schema)}".`);
  }
  if (typeof raw.id !== "string" || raw.id.trim().length === 0) throw new Error("MolBio notebook cell envelope id must be non-empty.");
  if (!isCellKind(raw.kind)) throw new Error("MolBio notebook cell envelope kind must be a non-empty string.");
  if (typeof raw.title !== "string") throw new Error("MolBio notebook cell envelope title must be a string.");
  if (typeof raw.language !== "string") throw new Error("MolBio notebook cell envelope language must be a string.");
  if (raw.bodyEncoding !== "literal") throw new Error("MolBio notebook cell envelope bodyEncoding must be literal.");
  if (!Array.isArray(raw.metadata)) throw new Error("MolBio notebook cell envelope metadata must be an array.");
  const bodyLength = raw.bodyLength;
  const displayLength = raw.displayLength;
  if (typeof bodyLength !== "number" || !Number.isSafeInteger(bodyLength) || bodyLength < 0) throw new Error("MolBio notebook cell envelope bodyLength must be a non-negative integer.");
  if (typeof displayLength !== "number" || !Number.isSafeInteger(displayLength) || displayLength < 0) throw new Error("MolBio notebook cell envelope displayLength must be a non-negative integer.");
  if (raw.bodyMode !== "markdown" && raw.bodyMode !== "warning" && raw.bodyMode !== "fenced") {
    throw new Error("MolBio notebook cell envelope bodyMode is invalid.");
  }
  if (typeof raw.end !== "string" || raw.end.length === 0) throw new Error("MolBio notebook cell envelope end token must be non-empty.");
  if (raw.bodyEndsWithLineBreak !== undefined && typeof raw.bodyEndsWithLineBreak !== "boolean") {
    throw new Error("MolBio notebook cell envelope bodyEndsWithLineBreak must be boolean when present.");
  }
  if (raw.created_at !== undefined && typeof raw.created_at !== "string") throw new Error("MolBio notebook cell envelope created_at must be a string.");
  let metadata: MolBioNotebookFrontmatterEntry[];
  try {
    metadata = normalizeFrontmatterInput(raw.metadata as MolBioNotebookFrontmatterEntry[]);
  } catch (error) {
    throw new Error(`MolBio notebook cell envelope metadata is invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
  return {
    schema: MOLBIO_NOTEBOOK_CELL_SCHEMA_VERSION,
    id: raw.id,
    kind: raw.kind,
    title: raw.title,
    language: raw.language,
    metadata,
    bodyEncoding: "literal",
    bodyLength,
    displayLength,
    bodyMode: raw.bodyMode,
    end: raw.end,
    ...(raw.bodyEndsWithLineBreak === undefined ? {} : { bodyEndsWithLineBreak: raw.bodyEndsWithLineBreak }),
    ...(raw.created_at === undefined ? {} : { created_at: raw.created_at }),
  };
}

/**
 * Locate the footer that closes one envelope.  A footer-like line in the
 * payload is ignored unless the remaining text is only inter-cell whitespace
 * followed by another valid envelope.  This keeps marker-like body text from
 * becoming a cell boundary while still allowing adjacent cells and CRLF.
 */
function findEnvelopeFooter(
  text: string,
  start: number,
  expectedFooter: string,
  title: string,
): NotebookTextLine {
  let cursor = start;
  while (cursor < text.length) {
    const line = readNotebookLine(text, cursor);
    if (!line) break;
    if (line.text === expectedFooter && footerTailIsStructural(text, line.nextOffset)) return line;
    if (line.nextOffset === cursor) break;
    cursor = line.nextOffset;
  }
  throw new Error(`MolBio notebook cell "${title}" is missing its envelope footer.`);
}

function footerTailIsStructural(text: string, start: number): boolean {
  let cursor = start;
  while (cursor < text.length) {
    const line = readNotebookLine(text, cursor);
    if (!line) return true;
    if (line.text.trim().length > 0) return looksLikeCellEnvelopeLine(line.text);
    if (line.nextOffset === cursor) break;
    cursor = line.nextOffset;
  }
  return true;
}

interface FencedEnvelopeBoundary {
  closingLine: NotebookTextLine;
  footerLine: NotebookTextLine;
}

/**
 * A stale body length must not make a valid edited fenced cell look
 * unterminated.  Search closing-fence candidates and accept only the one
 * followed by this envelope's footer; a fence-like line inside the body is
 * therefore harmless unless it also has the structural footer tail.
 */
function findFencedEnvelopeBoundary(
  text: string,
  start: number,
  opening: FenceDescriptor,
  expectedFooter: string,
  title: string,
): FencedEnvelopeBoundary {
  let cursor = start;
  while (cursor < text.length) {
    const line = readNotebookLine(text, cursor);
    if (!line) break;
    if (isClosingFenceLine(line.text, opening.char, opening.length)) {
      const footerLine = findStructuralFooterAfter(text, line.nextOffset, expectedFooter);
      if (footerLine) return { closingLine: line, footerLine };
    }
    if (line.nextOffset === cursor) break;
    cursor = line.nextOffset;
  }
  throw new Error(`MolBio notebook cell "${title}" has an unterminated code fence.`);
}

function findStructuralFooterAfter(
  text: string,
  start: number,
  expectedFooter: string,
): NotebookTextLine | null {
  let cursor = start;
  while (cursor < text.length) {
    const line = readNotebookLine(text, cursor);
    if (!line) return null;
    if (line.text.trim().length === 0) {
      if (line.nextOffset === cursor) return null;
      cursor = line.nextOffset;
      continue;
    }
    return line.text === expectedFooter ? line : null;
  }
  return null;
}

/**
 * Prefer the original length-based slice for byte-for-byte round trips.  If
 * the body was edited in Obsidian, recover the literal from the explicit
 * footer/closing-fence boundary instead.  Newly rendered envelopes carry the
 * trailing-line-break hint.  Old envelopes have one unavoidable ambiguity
 * after an edit: a single final line ending may be either the original body's
 * trailing LF or the structural separator.  The legacy compatibility rule is
 * therefore to strip exactly one final line ending as structural, preserving
 * any preceding line ending as body content; newly written envelopes carry
 * the hint and do not need this heuristic.
 */
function recoverDelimitedPayload(
  text: string,
  start: number,
  length: number,
  boundaryStart: number,
  title: string,
  bodyEndsWithLineBreak: boolean | undefined,
): { value: string; exact: boolean } {
  const exactEnd = start + length;
  if (exactEnd <= boundaryStart) {
    const exactValue = text.slice(start, exactEnd);
    const separator = endsWithLineBreak(exactValue) ? "" : lineEndingAt(text, exactEnd);
    if (separator !== undefined && exactEnd + separator.length === boundaryStart && text.slice(exactEnd, boundaryStart) === separator) {
      return { value: exactValue, exact: true };
    }
  }

  const raw = text.slice(start, boundaryStart);
  if (bodyEndsWithLineBreak === true) return { value: raw, exact: false };
  if (bodyEndsWithLineBreak === undefined) {
    return recoverLegacyEditedPayload(raw, title);
  }
  const stripped = stripTrailingLineBreak(raw);
  if (stripped !== null) return { value: stripped, exact: false };
  throw new Error(`MolBio notebook cell "${title}" is missing its structural body separator.`);
}

function recoverLegacyEditedPayload(
  raw: string,
  title: string,
): { value: string; exact: false } {
  const stripped = stripTrailingLineBreak(raw);
  if (stripped !== null) return { value: stripped, exact: false };
  throw new Error(`MolBio notebook cell "${title}" is missing its structural body separator.`);
}

function lineEndingAt(text: string, offset: number): string | undefined {
  if (text.startsWith("\r\n", offset)) return "\r\n";
  if (text[offset] === "\r" || text[offset] === "\n") return text[offset];
  return undefined;
}

function stripTrailingLineBreak(value: string): string | null {
  if (value.endsWith("\r\n")) return value.slice(0, -2);
  if (value.endsWith("\r") || value.endsWith("\n")) return value.slice(0, -1);
  return null;
}

function unprefixWarningBody(display: string, title: string): string {
  const lines = splitTextLines(display);
  let body = "";
  for (const line of lines) {
    if (!line.text.startsWith("> ")) throw new Error(`MolBio notebook warning cell "${title}" has an invalid quoted body line.`);
    body += line.text.slice(2) + line.ending;
  }
  return body;
}

function parseCellBlock(lines: string[], index = 0): MolBioNotebookCell {
  const heading = lines.shift() ?? "";
  const title = sanitizeMarkdownHeading(heading.replace(/^##(?:\s+|$)/, ""));
  while (lines[0] === "") lines.shift();
  const metadataLine = lines[0];
  const metadata = metadataLine?.startsWith(`<!-- ${MOLBIO_CELL_METADATA_MARKER}: `)
    ? parseCellMetadata(lines.shift())
    : [];
  if (lines[0] === "") lines.shift();

  const warning = lines[0]?.match(/^>\s+\[!warning\]\s*(.*)$/);
  if (warning) {
    const warningTitle = sanitizeMarkdownHeading(warning[1]) || title || "Warning";
    lines.shift();
    const body = lines
      .map((line) => line.startsWith("> ") ? line.slice(2) : line === ">" ? "" : line)
      .join("\n");
    return normalizeCell({ kind: "warning", title: title || warningTitle, language: "", body: trimParsedText(body), metadata }, index);
  }

  const opening = lines[0]?.match(/^(`{3,}|~{3,})(.*)$/);
  if (opening) {
    const marker = opening[1];
    const language = opening[2].trim();
    lines.shift();
    const closingIndex = findClosingFence(lines, marker[0], marker.length);
    if (closingIndex < 0) throw new Error(`Notebook cell "${title}" has an unterminated code fence.`);
    const body = lines.slice(0, closingIndex).join("\n");
    return normalizeCell({
      kind: cellKindForLanguage(language),
      title,
      language,
      body,
      metadata,
    }, index);
  }

  return normalizeCell({
    kind: "markdown",
    title,
    language: "",
    body: trimParsedText(lines.join("\n")),
    metadata,
  }, index);
}

function parseCellMetadata(line: string | undefined): MolBioNotebookFrontmatterEntry[] {
  if (!line) return [];
  const prefix = `<!-- ${MOLBIO_CELL_METADATA_MARKER}: `;
  if (!line.startsWith(prefix) || !line.endsWith(" -->")) return [];
  const rawPayload = line.slice(prefix.length, -4);
  let value: unknown;
  try {
    // Raw JSON remains readable for notes created before the encoded sidecar
    // format; every newly rendered note uses the safe encoded form above.
    const payload = rawPayload.startsWith("%") ? decodeURIComponent(rawPayload) : rawPayload;
    value = JSON.parse(payload);
  } catch {
    throw new Error("MolBio notebook cell metadata contains invalid JSON.");
  }
  if (!Array.isArray(value)) throw new Error("MolBio notebook cell metadata must be an array.");
  return normalizeFrontmatterInput(value as MolBioNotebookFrontmatterEntry[]);
}

function parseLegacyNotebookBody(body: string): { summary: string; cells: MolBioNotebookCell[] } {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  while (lines.length > 0 && lines[0] === "") lines.shift();

  const cellBlocks: string[][] = [];
  const preamble: string[] = [];
  let current: string[] | null = null;
  let fence: { char: string; length: number } | null = null;
  for (const line of lines) {
    if (fence) {
      if (isClosingFenceLine(line, fence.char, fence.length)) fence = null;
      if (current) current.push(line);
      continue;
    }
    if (/^(`{3,}|~{3,})(.*)$/.test(line) && current) {
      const opening = parseFenceDescriptor(line);
      if (opening) fence = opening;
      current.push(line);
      continue;
    }
    if (/^##(?:\s+|$)/.test(line)) {
      if (current) cellBlocks.push(current);
      current = [line];
      continue;
    }
    if (!current) preamble.push(line);
    else current.push(line);
  }
  if (fence) throw new Error("MolBio notebook Markdown has an unterminated code fence.");
  if (current) cellBlocks.push(current);
  return {
    summary: trimParsedText(preamble.join("\n")),
    cells: cellBlocks.map((block, index) => parseCellBlock(block, index)),
  };
}

function firstNonBlankLine(text: string): NotebookTextLine | null {
  let cursor = 0;
  while (cursor < text.length) {
    const line = readNotebookLine(text, cursor);
    if (!line) return null;
    if (line.text.trim().length > 0) return line;
    cursor = line.nextOffset;
  }
  return null;
}

function readNotebookLine(text: string, start: number): NotebookTextLine | null {
  if (start > text.length) return null;
  if (start === text.length) return { text: "", start, nextOffset: start, ending: "" };
  let end = start;
  while (end < text.length && text[end] !== "\n" && text[end] !== "\r") end += 1;
  let ending = "";
  let nextOffset = end;
  if (end < text.length) {
    if (text[end] === "\r" && text[end + 1] === "\n") {
      ending = "\r\n";
      nextOffset = end + 2;
    } else {
      ending = text[end];
      nextOffset = end + 1;
    }
  }
  return { text: text.slice(start, end), start, nextOffset, ending };
}

function splitTextLines(text: string): Array<{ text: string; ending: string }> {
  if (text.length === 0) return [{ text: "", ending: "" }];
  const lines: Array<{ text: string; ending: string }> = [];
  let cursor = 0;
  while (cursor < text.length) {
    const line = readNotebookLine(text, cursor);
    if (!line) break;
    lines.push({ text: line.text, ending: line.ending });
    cursor = line.nextOffset;
  }
  return lines;
}

function looksLikeCellEnvelopeLine(line: string): boolean {
  // Legacy prose may legitimately mention the marker. Only the exact
  // generated header shape opts a document into versioned parsing; malformed
  // JSON within that shape still fails with the explicit envelope error.
  return line.startsWith(`<!-- ${MOLBIO_NOTEBOOK_CELL_SCHEMA_VERSION} {`)
    && line.endsWith(" -->");
}

interface FenceDescriptor {
  char: string;
  length: number;
}

function parseFenceDescriptor(line: string): FenceDescriptor | null {
  const match = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
  if (!match) return null;
  return { char: match[1][0], length: match[1].length };
}

function isClosingFenceLine(line: string, char: string, length: number): boolean {
  const closing = new RegExp(`^ {0,3}${char}{${length},}[ \\t]*$`);
  return closing.test(line);
}

function endsWithLineBreak(value: string): boolean {
  return /(?:\r\n|\r|\n)$/.test(value);
}

function stableStringHash(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function findClosingFence(lines: string[], marker: string, length: number): number {
  const closing = new RegExp(`^ {0,3}${marker}{${length},}[ \\t]*$`);
  return lines.findIndex((line) => closing.test(line));
}

function cellKindForLanguage(language: string): MolBioNotebookCellKind {
  switch (language.trim().toLowerCase()) {
    case "plasmid": return "plasmid";
    case "sequence": return "sequence";
    case "json": return "operation";
    case "tsv": return "table";
    case "yaml": return "artifact";
    case "text": return "code";
    case "markdown": return "result";
    default: return "code";
  }
}

function trimParsedText(value: string): string {
  return value.replace(/\n+$/g, "").trim();
}

function normalizeNotebookSource(value: unknown): string {
  const source = typeof value === "string" ? value.trim() : "";
  if (!source) throw new Error("MolBio notebook source must be a non-empty string.");
  return source;
}

function normalizeNotebookCreatedAt(value: unknown): string {
  const createdAt = typeof value === "string" ? value.trim() : "";
  if (!createdAt || Number.isNaN(Date.parse(createdAt))) {
    throw new Error("MolBio notebook created_at must be a valid ISO timestamp.");
  }
  return createdAt;
}

function parseNotebookSourceFrontmatter(frontmatter: Record<string, unknown>): string {
  const raw = frontmatter.source;
  if (raw !== undefined && typeof raw !== "string") {
    throw new Error("MolBio notebook frontmatter source must be a string.");
  }
  return raw?.trim() || "MolBio notebook";
}

function parseNotebookCreatedAtFrontmatter(frontmatter: Record<string, unknown>): string {
  const rawCreatedAt = frontmatter.created_at;
  const rawCreated = frontmatter.created;
  if (rawCreatedAt !== undefined && typeof rawCreatedAt !== "string") {
    throw new Error("MolBio notebook frontmatter created_at must be a string.");
  }
  if (rawCreated !== undefined && typeof rawCreated !== "string") {
    throw new Error("MolBio notebook frontmatter created must be a string.");
  }
  const parsed = rawCreatedAt?.trim() || rawCreated?.trim();
  if (parsed) return parsed;
  // Notes created before notebook provenance fields existed still need a
  // deterministic parse -> validate -> render path. Do not invent the current
  // time on every parse; the Unix epoch is the stable unknown-date sentinel
  // already used by other legacy normalization paths in the plugin.
  return "1970-01-01T00:00:00.000Z";
}

function systemNotebookFrontmatter(
  doc: Required<Pick<MolBioNotebookDocument, "type" | "source" | "created_at">>,
): MolBioNotebookFrontmatterEntry[] {
  return frontmatterEntriesFromObject({
    type: doc.type,
    source: doc.source,
    created: localDate(doc.created_at),
    created_at: doc.created_at,
    [MOLBIO_NOTEBOOK_SCHEMA_MARKER]: MOLBIO_NOTEBOOK_SCHEMA_VERSION,
  });
}

function withSystemNotebookSchemaMarker(doc: MolBioNotebookDocument): MolBioNotebookDocument {
  const existing = doc.frontmatter.map(normalizeFrontmatterEntry);
  const type = normalizeNotebookDocumentType(
    doc.type ?? getFrontmatterEntryValue(existing, "type") ?? MOLBIO_NOTEBOOK_TYPE,
  );
  const source = typeof doc.source === "string" && doc.source.trim().length > 0
    ? doc.source.trim()
    : String(getFrontmatterEntryValue(existing, "source") ?? "").trim();
  const createdAt = typeof doc.created_at === "string" && doc.created_at.trim().length > 0
    ? doc.created_at.trim()
    : String(getFrontmatterEntryValue(existing, "created_at") ?? getFrontmatterEntryValue(existing, "created") ?? "").trim();
  const canonical: MolBioNotebookDocument = {
    ...doc,
    schema_version: MOLBIO_NOTEBOOK_SCHEMA_VERSION,
    type,
    source,
    created_at: createdAt,
    frontmatter: mergeFrontmatterEntries(existing, systemNotebookFrontmatter({ type, source, created_at: createdAt }), { replace: true }),
    cells: canonicalizeNotebookCells(doc.cells),
  };
  return canonical;
}

function validateSystemNotebookFrontmatter(
  entries: MolBioNotebookFrontmatterEntry[],
  notebook: Partial<MolBioNotebookDocument>,
): string[] {
  const errors: string[] = [];
  let expectedType: string;
  try {
    expectedType = normalizeNotebookDocumentType(
      notebook.type ?? getFrontmatterEntryValue(entries, "type") ?? MOLBIO_NOTEBOOK_TYPE,
    );
  } catch {
    errors.push("document-owned type must be a non-empty string");
    return errors;
  }
  const expected = {
    type: expectedType,
    source: notebook.source,
    created: typeof notebook.created_at === "string" ? localDate(notebook.created_at) : undefined,
    created_at: notebook.created_at,
    [MOLBIO_NOTEBOOK_SCHEMA_MARKER]: MOLBIO_NOTEBOOK_SCHEMA_VERSION,
  };
  for (const [key, expectedValue] of Object.entries(expected)) {
    const actual = frontmatterValueForValidation(entries, key);
    if (actual === undefined) {
      errors.push(`frontmatter must contain system-owned ${key}`);
    } else if (actual !== expectedValue) {
      errors.push(`frontmatter ${key} must match the document-owned value`);
    }
  }
  return errors;
}

function normalizeNotebookDocumentType(value: unknown): string {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized) throw new Error("MolBio notebook type must be a non-empty string.");
  return normalized;
}

function frontmatterValueForValidation(entries: MolBioNotebookFrontmatterEntry[], key: string): unknown {
  const entry = entries.find((candidate) => candidate && typeof candidate.key === "string" && candidate.key.trim() === key);
  if (!entry) return undefined;
  try {
    return frontmatterEntryValue(normalizeFrontmatterEntry(entry));
  } catch {
    return undefined;
  }
}

function validateFrontmatterEntry(entry: unknown, path: string): string[] {
  const errors: string[] = [];
  if (entry == null || typeof entry !== "object") return [`${path} must be an object`];
  const fm = entry as Partial<MolBioNotebookFrontmatterEntry>;
  if (typeof fm.key !== "string" || fm.key.trim().length === 0) errors.push(`${path}.key must be a non-empty string`);
  if (!isFrontmatterValueType(fm.value_type)) errors.push(`${path}.value_type is invalid`);
  if (fm.string_value != null && typeof fm.string_value !== "string") errors.push(`${path}.string_value must be string or null`);
  if (fm.number_value != null && typeof fm.number_value !== "number") errors.push(`${path}.number_value must be number or null`);
  if (fm.boolean_value != null && typeof fm.boolean_value !== "boolean") errors.push(`${path}.boolean_value must be boolean or null`);
  if (!Array.isArray(fm.string_list_value) || !fm.string_list_value.every((v) => typeof v === "string")) {
    errors.push(`${path}.string_list_value must be a string array`);
  }
  if (fm.json_value != null && typeof fm.json_value !== "string") errors.push(`${path}.json_value must be string or null`);
  if (fm.value_type === "json" && typeof fm.json_value === "string") {
    try {
      JSON.parse(fm.json_value);
    } catch {
      errors.push(`${path}.json_value must contain valid JSON`);
    }
  }
  return errors;
}

function validateCell(cell: unknown, path: string, options: { allowLegacyFields?: boolean } = {}): string[] {
  const errors: string[] = [];
  if (cell == null || typeof cell !== "object") return [`${path} must be an object`];
  const c = cell as Partial<MolBioNotebookCell>;
  if (!options.allowLegacyFields && (typeof c.id !== "string" || c.id.trim().length === 0)) {
    errors.push(`${path}.id must be a non-empty string`);
  }
  if (!isCellKind(c.kind)) errors.push(`${path}.kind is invalid`);
  for (const key of ["title", "language", "body"] as const) {
    if (typeof c[key] !== "string") errors.push(`${path}.${key} must be a string`);
  }
  if (!options.allowLegacyFields && c.bodyEncoding !== "literal") {
    errors.push(`${path}.bodyEncoding must be literal`);
  }
  if (c.created_at != null && typeof c.created_at !== "string") {
    errors.push(`${path}.created_at must be a string when present`);
  }
  if (!Array.isArray(c.metadata)) {
    errors.push(`${path}.metadata must be an array`);
  } else {
    const seenKeys = new Set<string>();
    c.metadata.forEach((entry, index) => errors.push(...validateFrontmatterEntry(entry, `${path}.metadata[${index}]`)));
    c.metadata.forEach((entry) => {
      if (!entry || typeof entry !== "object" || typeof (entry as { key?: unknown }).key !== "string") return;
      const normalizedKey = (entry as { key: string }).key.trim();
      if (seenKeys.has(normalizedKey)) errors.push(`${path}.metadata contains duplicate key "${normalizedKey}"`);
      seenKeys.add(normalizedKey);
    });
  }
  return errors;
}

function baseEntry(
  key: string,
  valueType: MolBioNotebookFrontmatterValueType,
  values: Partial<Omit<MolBioNotebookFrontmatterEntry, "key" | "value_type">>,
): MolBioNotebookFrontmatterEntry {
  return {
    key,
    value_type: valueType,
    string_value: values.string_value ?? null,
    number_value: values.number_value ?? null,
    boolean_value: values.boolean_value ?? null,
    string_list_value: values.string_list_value ?? [],
    json_value: values.json_value ?? null,
  };
}

function normalizeFrontmatterKey(key: string): string {
  const clean = key.trim();
  if (!/^[A-Za-z0-9_.-]+$/.test(clean)) {
    throw new Error(`Invalid frontmatter key "${key}". Use letters, numbers, dot, underscore, or hyphen.`);
  }
  return clean;
}

/** Render arbitrary nested JSON object keys without changing their spelling.
 * Top-level frontmatter keys remain deliberately strict, but JSON values may
 * legitimately contain spaces, colons, or leading/trailing whitespace in a
 * key. Quote only keys YAML cannot safely represent bare. */
function serializeYamlKey(key: string): string {
  return /^[A-Za-z0-9_.-]+$/.test(key) ? key : JSON.stringify(key);
}

function serializeYamlKeyValue(key: string, value: unknown, indent: number): string[] {
  const pad = " ".repeat(indent);
  const renderedKey = serializeYamlKey(key);
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${pad}${renderedKey}: []`];
    const lines = [`${pad}${renderedKey}:`];
    for (const item of value) {
      lines.push(...serializeYamlArrayItem(item, indent + 2));
    }
    return lines;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 0) return [`${pad}${renderedKey}: {}`];
    const lines = [`${pad}${renderedKey}:`];
    for (const childKey of keys) {
      lines.push(...serializeYamlKeyValue(childKey, (value as Record<string, unknown>)[childKey], indent + 2));
    }
    return lines;
  }
  return [`${pad}${renderedKey}: ${serializeYamlScalar(value)}`];
}

function serializeYamlArrayItem(value: unknown, indent: number): string[] {
  const pad = " ".repeat(indent);
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${pad}- []`];
    const lines = [`${pad}-`];
    for (const item of value) {
      lines.push(...serializeYamlArrayItem(item, indent + 2));
    }
    return lines;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 0) return [`${pad}- {}`];
    const firstKey = keys[0];
    const firstValue = (value as Record<string, unknown>)[firstKey];
    // Keep the compact inline form for a scalar first field (existing
    // activity YAML and human-authored notes rely on this shape), but switch
    // to block form whenever that first value is nested. The old code always
    // used the scalar serializer, corrupting nested arrays/objects.
    const lines = isPlainObject(firstValue) || Array.isArray(firstValue)
      ? [`${pad}-`]
      : [`${pad}- ${serializeYamlKey(firstKey)}: ${serializeYamlScalar(firstValue)}`];
    const remainingKeys = lines.length === 1 && lines[0] === `${pad}-` ? keys : keys.slice(1);
    for (const childKey of remainingKeys) {
      lines.push(...serializeYamlKeyValue(childKey, (value as Record<string, unknown>)[childKey], indent + 2));
    }
    return lines;
  }
  return [`${pad}- ${serializeYamlScalar(value)}`];
}

function serializeYamlScalar(value: unknown): string {
  if (value == null) return "null";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  return JSON.stringify(String(value));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function assertUniqueFrontmatterKeys(entries: MolBioNotebookFrontmatterEntry[]): void {
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.key)) throw new Error(`Duplicate frontmatter key "${entry.key}".`);
    seen.add(entry.key);
  }
}

function longestFenceRun(value: string, character: "`" | "~"): number {
  let longest = 0;
  const escaped = character === "`" ? "`" : "~";
  for (const match of value.matchAll(new RegExp(`${escaped}+`, "g"))) {
    if (match[0].length > longest) longest = match[0].length;
  }
  return longest;
}

function sanitizeMarkdownHeading(value: string | undefined): string {
  return String(value ?? "")
    .replace(/[\r\n]+/g, " ")
    .replace(/^\s{0,3}#{1,6}\s*/g, "")
    .replace(/[\\`*~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isFrontmatterValueType(value: unknown): value is MolBioNotebookFrontmatterValueType {
  return value === "string"
    || value === "number"
    || value === "boolean"
    || value === "null"
    || value === "string_list"
    || value === "json";
}

function isCellKind(value: unknown): value is MolBioNotebookCellKind {
  return typeof value === "string" && value.trim().length > 0;
}

function defaultCellLanguage(kind: MolBioNotebookCellKind): string {
  switch (kind) {
    case "plasmid":
      return "plasmid";
    case "sequence":
      return "sequence";
    case "operation":
      return "json";
    case "table":
      return "tsv";
    case "code":
      return "text";
    case "sample":
    case "material":
    case "protocol-step":
    case "citation":
    case "artifact":
    case "dataset":
      return "yaml";
    case "inventory-transaction":
    case "verification":
      return "json";
    case "result":
      return "markdown";
    case "warning":
    case "markdown":
      return "";
    default:
      return "text";
  }
}

function trimTrailingEmptyLines(lines: string[]): string[] {
  const out = [...lines];
  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  return out;
}
