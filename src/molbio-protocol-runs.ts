// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDate } from "./util/local-date.ts";
import { createHash } from "crypto";
import { buildPlainMolBioNotebookMarkdown, createMolBioNotebookDocument, type MolBioFrontmatterInputValue } from "./notebook-schema";
import { buildMolBioSchemaProjection } from "./molbio-schema-registry";
import { formatNoteReference } from "./note-references";

export const MOLBIO_PROTOCOL_RUN_SCHEMA_VERSION = "molbio.protocol-run.v1";
export type ProtocolRunStatus = "planned" | "running" | "complete" | "failed" | "review";
const PROTOCOL_RUN_STATUSES: readonly ProtocolRunStatus[] = ["planned", "running", "complete", "failed", "review"];

export interface ProtocolRecordInput {
  id: string;
  title: string;
  version: string;
  body: string;
  source?: string;
  authors?: readonly string[];
  materials?: readonly string[];
  parameters?: Record<string, unknown>;
  createdAt?: string;
  tags?: readonly string[];
}

export interface ProtocolRunRecordInput {
  protocol: ProtocolRecordInput;
  runId?: string;
  title?: string;
  status?: ProtocolRunStatus;
  date?: string;
  actor?: string;
  materials?: readonly string[];
  inputs?: readonly string[];
  outputs?: readonly string[];
  parameters?: Record<string, unknown>;
  observations?: string;
  result?: string;
  deviations?: string;
  tags?: readonly string[];
}

export interface ProtocolRecordBuildResult {
  protocolId: string;
  version: string;
  hash: string;
  frontmatter: Record<string, MolBioFrontmatterInputValue>;
  markdown: string;
  suggestedPath: string;
}

export interface ProtocolRunRecordBuildResult {
  runId: string;
  protocolId: string;
  protocolVersion: string;
  protocolHash: string;
  frontmatter: Record<string, MolBioFrontmatterInputValue>;
  markdown: string;
  suggestedPath: string;
}

export function buildProtocolRecord(input: ProtocolRecordInput): ProtocolRecordBuildResult {
  const protocol = normalizeProtocol(input);
  const hash = sha256(protocol.body);
  const suggestedPath = `MolBio Protocols/${safeFileName(protocol.title)}.md`;
  const frontmatter = dropUndefined({
    "molbio-kind": "other",
    "molbio-research-kind": "protocol",
    "molbio-protocol-schema": MOLBIO_PROTOCOL_RUN_SCHEMA_VERSION,
    "protocol-id": protocol.id,
    "protocol-version": protocol.version,
    "protocol-hash": hash,
    title: protocol.title,
    source: protocol.source,
    authors: [...protocol.authors],
    materials: [...protocol.materials],
    parameters: protocol.parameters,
    tags: unique(["molbio", "protocol", ...(protocol.tags ?? [])]),
    ...buildMolBioSchemaProjection({ path: suggestedPath, frontmatter: { "molbio-kind": "other", "molbio-research-kind": "protocol", "molbio-status": "ready" }, profile: "eln" }).projection,
  });
  const notebook = createMolBioNotebookDocument({
    title: protocol.title,
    summary: `Protocol ${protocol.id} v${protocol.version}`,
    source: protocol.source ?? "MolBio protocol builder",
    createdAt: protocol.createdAt,
    frontmatter,
    cells: [
      { kind: "markdown", title: "Protocol", body: protocol.body },
      { kind: "code", title: "Parameters", language: "json", body: JSON.stringify(protocol.parameters ?? {}, null, 2) },
    ],
  });
  return { protocolId: protocol.id, version: protocol.version, hash, frontmatter, markdown: buildPlainMolBioNotebookMarkdown(notebook, ["molbio-notebook-schema", "created_at"]), suggestedPath };
}

export function buildProtocolRunRecord(
  input: ProtocolRunRecordInput,
  // The host supplies canonical paths for existing vault files. Pure callers
  // without a vault retain descriptions and unresolved references verbatim.
  options: { resolveReference?: (value: string) => string | null | undefined } = {},
): ProtocolRunRecordBuildResult {
  if (!input || typeof input !== "object") throw new Error("protocol run input is required");
  const protocol = normalizeProtocol(input.protocol);
  const date = normalizeDate(input.date);
  const status = normalizeRunStatus(input.status);
  const protocolHash = sha256(protocol.body);
  const runId = clean(input.runId) ?? `${protocol.id}-${date.replace(/-/g, "")}`;
  const title = clean(input.title) ?? `${protocol.title} run ${date}`;
  const suggestedPath = `MolBio Runs/${safeFileName(title)}.md`;
  const reference = (value: string): string => {
    const path = options.resolveReference?.(value);
    return path ? formatNoteReference(path) : value;
  };
  const materials = unique([...protocol.materials, ...stringList(input.materials, "run.materials")].map(reference));
  const inputs = unique(stringList(input.inputs, "run.inputs").map(reference));
  const outputs = unique(stringList(input.outputs, "run.outputs").map(reference));
  const parameters = { ...(protocol.parameters ?? {}), ...(recordObject(input.parameters, "run.parameters") ?? {}) };
  const frontmatter = dropUndefined({
    "molbio-kind": "protocol-run",
    "molbio-protocol-run-schema": MOLBIO_PROTOCOL_RUN_SCHEMA_VERSION,
    "protocol-id": protocol.id,
    "protocol-version": protocol.version,
    "protocol-hash": protocolHash,
    "run-id": runId,
    "run-status": status,
    ...((status === "complete" || status === "failed" || status === "review")
      ? { "molbio-operation-status": status === "complete" ? "succeeded" : status === "failed" ? "failed" : "warning" }
      : {}),
    date,
    actor: clean(input.actor),
    materials,
    inputs,
    outputs,
    parameters,
    tags: unique(["molbio", "protocol-run", ...(input.tags ?? [])]),
    ...buildMolBioSchemaProjection({ path: suggestedPath, frontmatter: { "molbio-kind": "protocol-run", "molbio-status": status }, profile: "eln" }).projection,
  });
  const notebook = createMolBioNotebookDocument({
    title,
    summary: `Run ${runId} of ${protocol.id} v${protocol.version}.`,
    source: "MolBio protocol run builder",
    createdAt: `${date}T00:00:00.000Z`,
    frontmatter,
    cells: [
      { kind: "markdown", title: "Pinned Protocol", body: pinnedProtocol(protocol, protocolHash) },
      { kind: "code", title: "Parameters", language: "json", body: JSON.stringify(parameters, null, 2) },
      { kind: "table", title: "Materials", language: "tsv", body: listTsv("Material", materials) },
      { kind: "table", title: "Inputs", language: "tsv", body: listTsv("Input", inputs) },
      { kind: "table", title: "Outputs", language: "tsv", body: listTsv("Output", outputs) },
      { kind: "markdown", title: "Observations", body: clean(input.observations) ?? "" },
      { kind: "markdown", title: "Result", body: clean(input.result) ?? "" },
      { kind: "markdown", title: "Deviations", body: clean(input.deviations) ?? "" },
    ],
  });
  return { runId, protocolId: protocol.id, protocolVersion: protocol.version, protocolHash, frontmatter, markdown: buildPlainMolBioNotebookMarkdown(notebook, ["molbio-notebook-schema", "created_at"]), suggestedPath };
}

function normalizeProtocol(input: ProtocolRecordInput): Required<Omit<ProtocolRecordInput, "source" | "parameters" | "createdAt">> & Pick<ProtocolRecordInput, "source" | "parameters" | "createdAt"> {
  if (!input || typeof input !== "object") throw new Error("protocol is required");
  const id = clean(input.id);
  const title = clean(input.title);
  const version = clean(input.version);
  const body = clean(input.body);
  if (!id) throw new Error("protocol.id is required");
  if (!title) throw new Error("protocol.title is required");
  if (!version) throw new Error("protocol.version is required");
  if (!body) throw new Error("protocol.body is required");
  return {
    id,
    title,
    version,
    body,
    source: clean(input.source),
    authors: unique(stringList(input.authors, "protocol.authors")),
    materials: unique(stringList(input.materials, "protocol.materials")),
    parameters: recordObject(input.parameters, "protocol.parameters"),
    createdAt: normalizeOptionalTimestamp(input.createdAt, "protocol.createdAt"),
    tags: unique(stringList(input.tags, "protocol.tags")),
  };
}

function pinnedProtocol(protocol: ReturnType<typeof normalizeProtocol>, hash: string): string {
  return [`- Protocol ID: ${protocol.id}`, `- Version: ${protocol.version}`, `- SHA-256: ${hash}`, protocol.source ? `- Source: ${protocol.source}` : "", "", protocol.body].filter((line) => line !== "").join("\n");
}

function listTsv(label: string, values: readonly string[]): string {
  return [`${label}\tRole`, ...values.map((value) => `${value}\t`)].join("\n");
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeDate(value: string | undefined): string {
  if (value !== undefined) {
    const trimmed = value.trim();
    const dateOnly = trimmed.match(/^([0-9]{4}-[0-9]{2}-[0-9]{2})$/)?.[1];
    if (dateOnly && isValidDateOnly(dateOnly)) return dateOnly;
    if (Number.isFinite(Date.parse(trimmed))) return localDate(trimmed);
    throw new Error(`run.date "${String(value)}" is not a valid date/time`);
  }
  return localDate();
}

function isValidDateOnly(value: string): boolean {
  const epoch = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(epoch) && new Date(epoch).toISOString().slice(0, 10) === value;
}

function normalizeOptionalTimestamp(value: string | undefined, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (Number.isFinite(Date.parse(value))) return new Date(value).toISOString();
  throw new Error(`${label} "${String(value)}" is not a valid date/time`);
}

function normalizeRunStatus(value: ProtocolRunStatus | undefined): ProtocolRunStatus {
  if (value === undefined) return "planned";
  if (PROTOCOL_RUN_STATUSES.includes(value)) return value;
  throw new Error(`run.status "${String(value)}" is not one of ${PROTOCOL_RUN_STATUSES.join(", ")}`);
}

function clean(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function stringList(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${label} must be an array of strings`);
  return value.map((item, index) => {
    const cleaned = clean(item);
    if (!cleaned) throw new Error(`${label}[${index}] must be a non-empty string`);
    return cleaned;
  });
}

function recordObject(value: unknown, label: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  throw new Error(`${label} must be an object`);
}

function unique(values: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const cleaned = clean(value);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

function safeFileName(value: string): string {
  return value.replace(/[\\/:*?"<>|#^\[\]]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 160) || "Untitled";
}

function dropUndefined(input: Record<string, MolBioFrontmatterInputValue | undefined>): Record<string, MolBioFrontmatterInputValue> {
  return Object.fromEntries(Object.entries(input).filter((entry): entry is [string, MolBioFrontmatterInputValue] => entry[1] !== undefined));
}
