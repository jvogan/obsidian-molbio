import { createHash } from "crypto";
import type { ProvenanceEvent } from "./notebook-provenance-timeline";

export const MOLBIO_AUDIT_LEDGER_VERSION = "molbio.audit-ledger.v1";

export type MolBioAuditActorType = "user" | "agent" | "http-bridge" | "mcp" | "plugin" | "importer" | "unknown";
export type MolBioAuditApprovalState = "not-required" | "proposed" | "approved" | "rejected" | "applied";
const AUDIT_ACTOR_TYPES: readonly MolBioAuditActorType[] = ["user", "agent", "http-bridge", "mcp", "plugin", "importer", "unknown"];
const AUDIT_APPROVAL_STATES: readonly MolBioAuditApprovalState[] = ["not-required", "proposed", "approved", "rejected", "applied"];

export interface MolBioAuditActor {
  id?: string;
  name?: string;
  type?: MolBioAuditActorType;
  client?: string;
  tool?: string;
  toolVersion?: string;
}

/**
 * Origin vault of the audit event. Lets
 * downstream merges of ledger files from different vaults attribute each
 * row back to its source. The `id` is Obsidian's stable per-vault
 * `app.appId`; the `name` is the human-readable vault folder name so
 * the value remains legible even after appIds rotate.
 */
export interface MolBioAuditVault {
  id: string;
  name: string;
}

export interface MolBioAuditEventInput {
  id?: string;
  timestamp?: string;
  action: string;
  targetPath?: string;
  actor?: MolBioAuditActor | string;
  vault?: MolBioAuditVault;
  summary?: string;
  inputIds?: readonly string[];
  outputIds?: readonly string[];
  artifacts?: readonly string[];
  parameters?: unknown;
  before?: unknown;
  after?: unknown;
  requestId?: string;
  approvalState?: MolBioAuditApprovalState;
  schemaVersion?: string;
  previousEventHash?: string;
  ledgerSequence?: number;
}

export interface MolBioAuditEvent {
  ledgerVersion: typeof MOLBIO_AUDIT_LEDGER_VERSION;
  id: string;
  timestamp: string;
  action: string;
  targetPath?: string;
  actor: Required<MolBioAuditActor>;
  vault?: MolBioAuditVault;
  summary?: string;
  inputIds: string[];
  outputIds: string[];
  artifacts: string[];
  requestId?: string;
  approvalState: MolBioAuditApprovalState;
  schemaVersion?: string;
  previousEventHash?: string;
  ledgerSequence?: number;
  parametersHash?: string;
  beforeHash?: string;
  afterHash?: string;
  eventHash: string;
}

export interface AuditLedgerParseResult {
  events: MolBioAuditEvent[];
  warnings: string[];
}

export interface MolBioAuditLedgerAppendInput {
  ledgerText?: string;
  event: MolBioAuditEventInput;
  /** @deprecated Invalid ledgers always fail closed; retained for wire compatibility. */
  strict?: boolean;
}

export interface MolBioAuditLedgerAppendResult {
  event: MolBioAuditEvent;
  jsonl: string;
  ledgerText: string;
  previousEventHash?: string;
  ledgerSequence: number;
  warnings: string[];
}

export function createMolBioAuditEvent(input: MolBioAuditEventInput): MolBioAuditEvent {
  if (!input || typeof input !== "object") throw new Error("audit event input is required");
  if (typeof input.action !== "string" || !input.action.trim()) throw new Error("audit action is required");
  const id = optionalAuditString(input.id, "id");
  const base: Omit<MolBioAuditEvent, "eventHash"> = {
    ledgerVersion: MOLBIO_AUDIT_LEDGER_VERSION,
    id: id ?? "",
    timestamp: normalizeTimestamp(input.timestamp),
    action: input.action.trim(),
    targetPath: optionalAuditString(input.targetPath, "targetPath"),
    actor: normalizeActor(input.actor),
    vault: normalizeVault(input.vault),
    summary: optionalAuditString(input.summary, "summary"),
    inputIds: stringArray(input.inputIds, "inputIds"),
    outputIds: stringArray(input.outputIds, "outputIds"),
    artifacts: stringArray(input.artifacts, "artifacts"),
    requestId: optionalAuditString(input.requestId, "requestId"),
    approvalState: normalizeApprovalState(input.approvalState),
    schemaVersion: optionalAuditString(input.schemaVersion, "schemaVersion"),
    previousEventHash: optionalAuditHash(input.previousEventHash, "previousEventHash"),
    ledgerSequence: normalizeLedgerSequence(input.ledgerSequence),
    parametersHash: input.parameters === undefined ? undefined : sha256HexFromString(canonicalJson(input.parameters)),
    beforeHash: input.before === undefined ? undefined : sha256HexFromString(canonicalJson(input.before)),
    afterHash: input.after === undefined ? undefined : sha256HexFromString(canonicalJson(input.after)),
  };
  const eventId = base.id || `audit-${sha256HexFromString(canonicalJson(base)).slice(0, 16)}`;
  return { ...base, id: eventId, eventHash: sha256HexFromString(canonicalJson({ ...base, id: eventId })) };
}

export function buildMolBioAuditLedgerAppend(input: MolBioAuditLedgerAppendInput): MolBioAuditLedgerAppendResult {
  if (!input || typeof input !== "object") throw new Error("audit ledger append input is required");
  const ledgerText = typeof input.ledgerText === "string" ? input.ledgerText : "";
  const parsed = parseMolBioAuditLedger(ledgerText);
  // Chaining onto a malformed or tampered physical tail would make the new
  // event attest to bytes we could not verify. Append must fail closed for
  // every caller; `strict` remains accepted for API compatibility but no
  // longer weakens ledger integrity when omitted.
  if (parsed.warnings.length > 0) {
    throw new Error(`Cannot append to invalid audit ledger: ${parsed.warnings.join("; ")}`);
  }
  const verified = verifyMolBioAuditLedgerChain(ledgerText);
  if (!verified.ok) {
    throw new Error(`Cannot append to invalid audit ledger: ${verified.warnings.join("; ")}`);
  }
  const events = parsed.events;
  const previous = events.length > 0 ? events[events.length - 1] : undefined;
  const ledgerSequence = previous && Number.isSafeInteger(previous.ledgerSequence)
    ? (previous.ledgerSequence as number) + 1
    : events.length + 1;
  const event = createMolBioAuditEvent({
    ...input.event,
    previousEventHash: previous?.eventHash,
    ledgerSequence,
  });
  const jsonl = serializeMolBioAuditEvent(event);
  const needsNewline = ledgerText.length > 0 && !ledgerText.endsWith("\n");
  return {
    event,
    jsonl,
    ledgerText: `${ledgerText}${needsNewline ? "\n" : ""}${jsonl}`,
    previousEventHash: previous?.eventHash,
    ledgerSequence,
    warnings: parsed.warnings,
  };
}

export function serializeMolBioAuditEvent(event: MolBioAuditEvent): string {
  return `${canonicalJson(event)}\n`;
}

export function parseMolBioAuditLedger(text: string): AuditLedgerParseResult {
  const events: MolBioAuditEvent[] = [];
  const warnings: string[] = [];
  const lines = typeof text === "string" ? text.split(/\r?\n/) : [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("entry is not an object");
      }
      const record = parsed as Record<string, unknown>;
      const lineWarnings = validateParsedAuditEvent(record);
      if (lineWarnings.length === 0 && record.eventHash !== hashEventBody(record)) {
        lineWarnings.push("eventHash does not match event body");
      }
      if (lineWarnings.length > 0) {
        warnings.push(...lineWarnings.map((warning) => `Line ${i + 1}: ${warning}`));
      } else {
        // Consumers may safely map every returned event to provenance. Rows
        // with a valid JSON object but a malformed runtime shape stay visible
        // through warnings without entering this trusted event collection.
        events.push(record as unknown as MolBioAuditEvent);
      }
    } catch (err) {
      warnings.push(`Line ${i + 1}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // JSONL line order is the ledger order. Timestamps are caller-supplied
  // metadata and may legitimately move backward because of clock skew or an
  // imported historical event. Sorting here changed the chain before append
  // and verification, allowing a later physical row to be treated as though
  // it occurred earlier and causing the next event to link to the wrong hash.
  return { events, warnings };
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

function validateParsedAuditEvent(record: Record<string, unknown>): string[] {
  const warnings: string[] = [];
  if (record.ledgerVersion !== MOLBIO_AUDIT_LEDGER_VERSION) {
    warnings.push(`unsupported ledgerVersion ${String(record.ledgerVersion)}`);
  }
  if (typeof record.id !== "string" || !record.id.trim()) warnings.push("missing id");
  if (typeof record.timestamp !== "string" || !Number.isFinite(Date.parse(record.timestamp))) {
    warnings.push("invalid timestamp");
  }
  if (typeof record.action !== "string" || !record.action.trim()) warnings.push("missing action");
  if (!record.actor || typeof record.actor !== "object" || Array.isArray(record.actor)) {
    warnings.push("actor must be an object");
  } else {
    const actor = record.actor as Record<string, unknown>;
    for (const key of ["id", "name", "client", "tool", "toolVersion"] as const) {
      if (typeof actor[key] !== "string") warnings.push(`actor.${key} must be a string`);
    }
    if (typeof actor.type !== "string" || !AUDIT_ACTOR_TYPES.includes(actor.type as MolBioAuditActorType)) {
      warnings.push(`actor.type must be one of ${AUDIT_ACTOR_TYPES.join(", ")}`);
    }
  }
  for (const key of ["inputIds", "outputIds", "artifacts"] as const) {
    const value = record[key];
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry.trim())) {
      warnings.push(`${key} must be an array of non-empty strings`);
    }
  }
  if (
    typeof record.approvalState !== "string"
    || !AUDIT_APPROVAL_STATES.includes(record.approvalState as MolBioAuditApprovalState)
  ) {
    warnings.push(`approvalState must be one of ${AUDIT_APPROVAL_STATES.join(", ")}`);
  }
  if (typeof record.eventHash !== "string" || !SHA256_HEX_RE.test(record.eventHash)) {
    warnings.push("eventHash must be a lowercase sha256 hex digest");
  }
  for (const key of ["parametersHash", "beforeHash", "afterHash"] as const) {
    const value = record[key];
    if (value !== undefined && (typeof value !== "string" || !SHA256_HEX_RE.test(value))) {
      warnings.push(`${key} must be a lowercase sha256 hex digest when present`);
    }
  }
  if (
    record.previousEventHash !== undefined
    && (typeof record.previousEventHash !== "string" || !SHA256_HEX_RE.test(record.previousEventHash))
  ) {
    warnings.push("previousEventHash must be a lowercase sha256 hex digest when present");
  }
  if (
    record.ledgerSequence !== undefined
    && (!Number.isSafeInteger(record.ledgerSequence) || (record.ledgerSequence as number) < 1)
  ) {
    warnings.push("ledgerSequence must be a positive safe integer when present");
  }
  if (record.vault !== undefined) {
    const vault = record.vault;
    if (!vault || typeof vault !== "object" || Array.isArray(vault)) {
      warnings.push("vault must be an object when present");
    } else {
      const v = vault as Record<string, unknown>;
      if (typeof v.id !== "string" || !v.id.trim() || typeof v.name !== "string" || !v.name.trim()) {
        warnings.push("vault requires non-empty string id and name");
      }
    }
  }
  for (const key of ["targetPath", "summary", "requestId", "schemaVersion"] as const) {
    const value = record[key];
    if (value !== undefined && (typeof value !== "string" || !value.trim())) {
      warnings.push(`${key} must be a non-empty string when present`);
    }
  }
  return warnings;
}

export function verifyMolBioAuditLedgerChain(text: string): { ok: boolean; warnings: string[]; eventCount: number } {
  const parsed = parseMolBioAuditLedger(text);
  const warnings = [...parsed.warnings];
  const events = parsed.events;
  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    const expectedSequence = i + 1;
    if (event.ledgerSequence !== undefined && event.ledgerSequence !== expectedSequence) {
      warnings.push(`Event ${event.id}: ledgerSequence ${event.ledgerSequence} does not match expected sequence ${expectedSequence}`);
    }
    const previous = i > 0 ? events[i - 1] : undefined;
    const expectedPreviousHash = previous?.eventHash;
    if (event.previousEventHash !== expectedPreviousHash) {
      if (i === 0 && event.previousEventHash === undefined) continue;
      warnings.push(`Event ${event.id}: previousEventHash does not match previous event`);
    }
  }
  return { ok: warnings.length === 0, warnings, eventCount: events.length };
}

export function auditEventToProvenanceEvent(event: MolBioAuditEvent): ProvenanceEvent {
  return {
    id: event.id,
    timestamp: Date.parse(event.timestamp),
    kind: event.action,
    actor: actorLabel(event.actor),
    notePath: event.targetPath ?? event.outputIds[0] ?? event.inputIds[0] ?? "(unknown)",
    checksum: event.afterHash ?? event.eventHash,
    parentChecksum: event.beforeHash,
    summary: event.summary,
    artifacts: event.artifacts,
    source: event.actor.client || event.actor.tool || event.actor.type,
  };
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

export function sha256HexFromString(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function hashEventBody(value: Record<string, unknown>): string {
  const { eventHash: _eventHash, ...rest } = value;
  return sha256HexFromString(canonicalJson(rest));
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) defineOwn(out, key, sortJson(v));
    }
    return out;
  }
  return value;
}

function defineOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

function normalizeTimestamp(value: unknown): string {
  if (value !== undefined) {
    if (typeof value !== "string") throw new Error("audit timestamp must be a string when provided");
    if (Number.isFinite(Date.parse(value))) return new Date(value).toISOString();
    throw new Error(`audit timestamp "${String(value)}" is not a valid date/time`);
  }
  return new Date().toISOString();
}

function normalizeActor(actor: MolBioAuditActor | string | undefined): Required<MolBioAuditActor> {
  if (typeof actor === "string") {
    const name = actor.trim() || "unknown";
    return { id: name, name, type: "unknown", client: "", tool: "", toolVersion: "" };
  }
  if (actor !== undefined && (!actor || typeof actor !== "object" || Array.isArray(actor))) throw new Error("audit actor must be a string or object when provided");
  const a = (actor ?? {}) as Record<string, unknown>;
  for (const key of ["id", "name", "client", "tool", "toolVersion"] as const) {
    if (a[key] !== undefined && typeof a[key] !== "string") {
      throw new Error(`audit actor.${key} must be a string when provided`);
    }
  }
  const name = clean(a.name) ?? clean(a.id) ?? "unknown";
  return {
    id: clean(a.id) ?? name,
    name,
    type: normalizeActorType(a.type),
    client: clean(a.client) ?? "",
    tool: clean(a.tool) ?? "",
    toolVersion: clean(a.toolVersion) ?? "",
  };
}

function normalizeVault(value: unknown): MolBioAuditVault | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("audit vault must be an object when provided");
  }
  const v = value as Record<string, unknown>;
  const id = clean(v.id);
  const name = clean(v.name);
  if (!id || !name) throw new Error("audit vault requires non-empty `id` and `name`");
  return { id, name };
}

function normalizeActorType(value: unknown): MolBioAuditActorType {
  if (value === undefined) return "unknown";
  if (typeof value === "string" && AUDIT_ACTOR_TYPES.includes(value as MolBioAuditActorType)) return value as MolBioAuditActorType;
  throw new Error(`audit actor.type "${String(value)}" is not one of ${AUDIT_ACTOR_TYPES.join(", ")}`);
}

function normalizeApprovalState(value: unknown): MolBioAuditApprovalState {
  if (value === undefined) return "not-required";
  if (typeof value === "string" && AUDIT_APPROVAL_STATES.includes(value as MolBioAuditApprovalState)) return value as MolBioAuditApprovalState;
  throw new Error(`audit approvalState "${String(value)}" is not one of ${AUDIT_APPROVAL_STATES.join(", ")}`);
}

function normalizeLedgerSequence(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  throw new Error(`audit ledgerSequence "${String(value)}" must be a positive safe integer`);
}

function stringArray(value: readonly string[] | undefined, label: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${label} must be an array of strings`);
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const cleaned = clean(value[i]);
    if (!cleaned) throw new Error(`${label}[${i}] must be a non-empty string`);
    out.push(cleaned);
  }
  return [...new Set(out)].sort();
}

function clean(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function optionalAuditString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`audit ${label} must be a non-empty string when provided`);
  }
  return value.trim();
}

function optionalAuditHash(value: unknown, label: string): string | undefined {
  const normalized = optionalAuditString(value, label);
  if (normalized !== undefined && !SHA256_HEX_RE.test(normalized)) {
    throw new Error(`audit ${label} must be a lowercase sha256 hex digest when provided`);
  }
  return normalized;
}

function actorLabel(actor: Required<MolBioAuditActor>): string {
  return [actor.name, actor.client, actor.tool].filter((part) => part && part !== "unknown").join("@") || actor.type;
}
