/**
 * design-review-packet.ts - Pure review packet for moving a design into downstream use.
 *
 * This module intentionally does not write to the vault and does not import
 * Obsidian. UI, HTTP, MCP, and export layers can persist the returned artifacts.
 */

export type DesignReviewArtifactKind =
  | "design"
  | "sequencePlan"
  | "constructPlan"
  | "materials"
  | "execution"
  | "verification"
  | "provenance";

export type DesignReviewGateStatus = "pass" | "warn" | "fail";

export interface DesignReviewArtifact {
  kind: DesignReviewArtifactKind;
  title: string;
  suggestedPath: string;
  mediaType: string;
  content?: string;
  json?: unknown;
  checksum: string;
  warnings: string[];
}

export interface DesignReviewGate {
  id: string;
  title: string;
  status: DesignReviewGateStatus;
  summary: string;
  warnings: string[];
}

export interface DesignReviewMaterialInput {
  id?: string;
  name?: string;
  kind?: string;
  vendor?: string;
  catalogNumber?: string;
  status?: string;
  quantity?: string | number;
  concentration?: string;
  storage?: string;
  barcode?: string;
  notes?: string;
}

export interface DesignReviewInput {
  packetId?: string;
  createdAt?: string;
  title?: string;
  design?: Record<string, unknown>;
  sequencePlan?: Record<string, unknown>;
  constructPlan?: Record<string, unknown>;
  materials?: readonly DesignReviewMaterialInput[];
  execution?: Record<string, unknown>;
  verification?: Record<string, unknown>;
  provenance?: Record<string, unknown>;
  sourceIds?: readonly string[];
  nextActions?: readonly string[];
  warnings?: readonly string[];
  orderabilityReport?: unknown;
}

export interface DesignReviewSectionSummary {
  present: boolean;
  itemCount: number;
  warningCount: number;
}

export interface DesignReviewSummaries {
  title: string;
  artifactCount: number;
  materialCount: number;
  gateSummary: Record<DesignReviewGateStatus, number>;
  sections: Record<DesignReviewArtifactKind, DesignReviewSectionSummary>;
}

export interface DesignReviewPacket {
  packetId: string;
  createdAt: string;
  inputs: {
    title: string;
    sourceIds: string[];
    design?: Record<string, unknown>;
    sequencePlan?: Record<string, unknown>;
    constructPlan?: Record<string, unknown>;
    materials: DesignReviewMaterial[];
    execution?: Record<string, unknown>;
    verification?: Record<string, unknown>;
    orderabilityReport?: unknown;
  };
  artifacts: DesignReviewArtifact[];
  summaries: DesignReviewSummaries;
  gates: DesignReviewGate[];
  nextActions: string[];
  warnings: string[];
  provenance: Record<string, unknown>;
}

export interface DesignReviewMaterial {
  id: string;
  name: string;
  kind?: string;
  vendor?: string;
  catalogNumber?: string;
  status: string;
  quantity?: string | number;
  concentration?: string;
  storage?: string;
  barcode?: string;
  notes?: string;
  warnings: string[];
}

const SECTION_ORDER: readonly DesignReviewArtifactKind[] = [
  "design",
  "sequencePlan",
  "constructPlan",
  "materials",
  "execution",
  "verification",
  "provenance",
];

export function buildDesignReviewPacket(input: DesignReviewInput): DesignReviewPacket {
  if (!input || typeof input !== "object") throw new Error("design-review packet input is required");
  const createdAt = normalizeIso(input.createdAt) ?? new Date().toISOString();
  const title = clean(input.title) || clean((input.design ?? {}).title) || clean((input.constructPlan ?? {}).name) || "Design review packet";
  const sourceIds = stringList(input.sourceIds);
  const materials = normalizeMaterials(input.materials);
  const baseWarnings = stringList(input.warnings);
  const sectionData = {
    design: cleanRecord(input.design),
    sequencePlan: cleanRecord(input.sequencePlan),
    constructPlan: cleanRecord(input.constructPlan),
    materials,
    execution: cleanRecord(input.execution),
    verification: cleanRecord(input.verification),
    provenance: {
      ...(cleanRecord(input.provenance) ?? {}),
      createdAt,
      sourceIds,
    },
  };
  const packetId = clean(input.packetId) || `dtb-${hashString(canonicalJson({ createdAt, title, sourceIds, sectionData })).slice(0, 16)}`;
  const sectionWarnings = collectSectionWarnings(sectionData, input.orderabilityReport);
  const warnings = uniqueStrings([...baseWarnings, ...sectionWarnings, ...materials.flatMap((material) => material.warnings)]);
  const inputs = {
    title,
    sourceIds,
    design: sectionData.design,
    sequencePlan: sectionData.sequencePlan,
    constructPlan: sectionData.constructPlan,
    materials,
    execution: sectionData.execution,
    verification: sectionData.verification,
    orderabilityReport: input.orderabilityReport,
  };
  const provenance = {
    ...sectionData.provenance,
    packetId,
    schema: "molbio.design-review-packet.v1",
    generatedBy: clean((input.provenance ?? {}).generatedBy) || "obsidian-molbio",
    inputHash: checksumJson(inputs),
  };
  const artifacts = buildArtifacts(packetId, title, { ...sectionData, provenance });
  const gates = buildGates(sectionData, materials, warnings, input.orderabilityReport);
  const summaries = buildSummaries(title, artifacts, gates, sectionData);
  const nextActions = buildNextActions(input.nextActions, gates);

  return {
    packetId,
    createdAt,
    inputs,
    artifacts,
    summaries,
    gates,
    nextActions,
    warnings,
    provenance,
  };
}

function buildArtifacts(
  packetId: string,
  title: string,
  sections: Record<DesignReviewArtifactKind, unknown>,
): DesignReviewArtifact[] {
  return SECTION_ORDER.map((kind) => {
    const json = sections[kind];
    const warnings = artifactWarnings(kind, json);
    const artifactTitle = sectionTitle(kind, title);
    const artifact: Omit<DesignReviewArtifact, "checksum"> = {
      kind,
      title: artifactTitle,
      suggestedPath: `design-review/${safeSegment(packetId)}/${kindToFilename(kind)}.json`,
      mediaType: "application/json",
      json,
      content: `${canonicalJson(json)}\n`,
      warnings,
    };
    return { ...artifact, checksum: checksumJson({ kind, title: artifactTitle, json }) };
  });
}

function buildGates(
  sections: {
    design?: Record<string, unknown>;
    sequencePlan?: Record<string, unknown>;
    constructPlan?: Record<string, unknown>;
    execution?: Record<string, unknown>;
    verification?: Record<string, unknown>;
  },
  materials: readonly DesignReviewMaterial[],
  warnings: readonly string[],
  orderabilityReport: unknown,
): DesignReviewGate[] {
  const designWarnings = missingRecordFields(sections.design, ["objective", "strategy"]);
  const sequenceWarnings = missingRecordFields(sections.sequencePlan, ["source", "expectedSequence"]);
  const constructWarnings = missingRecordFields(sections.constructPlan, ["constructName", "assemblyMethod"]);
  const materialWarnings = materials.length === 0
    ? ["No materials are listed for ordering or preparation."]
    : materials.flatMap((material) => material.warnings);
  const executionWarnings = missingRecordFields(sections.execution, ["protocol", "operator"]);
  const verificationWarnings = missingRecordFields(sections.verification, ["method", "acceptanceCriteria"]);
  const orderWarnings = orderabilityWarnings(orderabilityReport);

  return [
    gate("design-ready", "Design ready", designWarnings, "Design has objective and strategy."),
    gate("sequence-ready", "Sequence plan ready", sequenceWarnings, "Sequence inputs and expected sequence are recorded."),
    gate("construct-ready", "Construct plan ready", constructWarnings, "Construct name and assembly method are recorded."),
    gate("materials-ready", "Materials ready", [...materialWarnings, ...orderWarnings], "Materials are identified and orderability is acceptable."),
    gate("execution-ready", "Execution ready", executionWarnings, "Protocol and operator are recorded."),
    gate("verification-ready", "Verification ready", verificationWarnings, "Verification method and acceptance criteria are recorded."),
    gate("packet-review", "Packet review", warnings, "Packet has no unresolved warnings."),
  ];
}

function buildSummaries(
  title: string,
  artifacts: readonly DesignReviewArtifact[],
  gates: readonly DesignReviewGate[],
  sections: Record<DesignReviewArtifactKind, unknown>,
): DesignReviewSummaries {
  const gateSummary = { pass: 0, warn: 0, fail: 0 };
  for (const gate of gates) gateSummary[gate.status]++;
  const sectionSummaries = {} as Record<DesignReviewArtifactKind, DesignReviewSectionSummary>;
  for (const kind of SECTION_ORDER) {
    const value = sections[kind];
    sectionSummaries[kind] = {
      present: sectionPresent(value),
      itemCount: sectionItemCount(value),
      warningCount: artifactWarnings(kind, value).length,
    };
  }
  return {
    title,
    artifactCount: artifacts.length,
    materialCount: Array.isArray(sections.materials) ? sections.materials.length : 0,
    gateSummary,
    sections: sectionSummaries,
  };
}

function buildNextActions(explicit: unknown, gates: readonly DesignReviewGate[]): string[] {
  const next = stringList(explicit);
  for (const gate of gates) {
    if (gate.status !== "pass") next.push(`Resolve ${gate.title.toLowerCase()}: ${gate.warnings[0]}`);
  }
  if (next.length === 0) next.push("Review packet artifacts, then schedule the execution.");
  return uniqueStrings(next);
}

function normalizeMaterials(value: unknown): DesignReviewMaterial[] {
  if (!Array.isArray(value)) return [];
  return value.map((raw, index) => {
    const item = raw && typeof raw === "object" ? raw as DesignReviewMaterialInput : {};
    const name = clean(item.name) || clean(item.id) || `Material ${index + 1}`;
    const id = clean(item.id) || `material-${hashString(`${index}:${name}`).slice(0, 8)}`;
    const status = normalizeMaterialStatus(item.status);
    const warnings: string[] = [];
    if (!clean(item.name)) warnings.push(`Material ${id} is missing a name.`);
    if (!clean(item.vendor) && !clean(item.catalogNumber) && status !== "in-stock") {
      warnings.push(`Material ${name} has no vendor/catalog information.`);
    }
    if (status === "blocked" || status === "unknown") warnings.push(`Material ${name} status is ${status}.`);
    return {
      id,
      name,
      kind: clean(item.kind) || undefined,
      vendor: clean(item.vendor) || undefined,
      catalogNumber: clean(item.catalogNumber) || undefined,
      status,
      quantity: clean(item.quantity) || finite(item.quantity),
      concentration: clean(item.concentration) || undefined,
      storage: clean(item.storage) || undefined,
      barcode: clean(item.barcode) || undefined,
      notes: clean(item.notes) || undefined,
      warnings,
    };
  }).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

function collectSectionWarnings(
  sections: { design?: unknown; sequencePlan?: unknown; constructPlan?: unknown; execution?: unknown; verification?: unknown },
  orderabilityReport: unknown,
): string[] {
  const warnings: string[] = [];
  if (!sectionPresent(sections.design)) warnings.push("Design section is empty.");
  if (!sectionPresent(sections.sequencePlan)) warnings.push("Sequence plan section is empty.");
  if (!sectionPresent(sections.constructPlan)) warnings.push("Construct plan section is empty.");
  if (!sectionPresent(sections.execution)) warnings.push("Execution section is empty.");
  if (!sectionPresent(sections.verification)) warnings.push("Verification section is empty.");
  warnings.push(...orderabilityWarnings(orderabilityReport));
  return uniqueStrings(warnings);
}

function artifactWarnings(kind: DesignReviewArtifactKind, value: unknown): string[] {
  if (!sectionPresent(value)) return [`${sectionTitle(kind)} artifact has no section data.`];
  if (kind === "materials" && Array.isArray(value) && value.length === 0) return ["Materials artifact has no material rows."];
  return [];
}

function gate(id: string, title: string, warnings: readonly string[], passSummary: string): DesignReviewGate {
  const cleanWarnings = uniqueStrings(warnings);
  return {
    id,
    title,
    status: cleanWarnings.length === 0 ? "pass" : id === "packet-review" ? "warn" : "fail",
    summary: cleanWarnings.length === 0 ? passSummary : cleanWarnings[0],
    warnings: cleanWarnings,
  };
}

function missingRecordFields(record: Record<string, unknown> | undefined, fields: readonly string[]): string[] {
  if (!record || Object.keys(record).length === 0) return [`Missing ${fields.join(" and ")}.`];
  return fields
    .filter((field) => !sectionPresent(record[field]))
    .map((field) => `Missing ${field}.`);
}

function orderabilityWarnings(report: unknown): string[] {
  if (!report || typeof report !== "object") return [];
  const record = report as Record<string, unknown>;
  const warnings = stringList(record.warnings);
  const blockers = stringList(record.blockers);
  const status = clean(record.status).toLowerCase();
  if (status === "blocked" || status === "fail" || status === "failed") blockers.push("Orderability report is blocked.");
  return uniqueStrings([...warnings, ...blockers]);
}

function cleanRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const v = (value as Record<string, unknown>)[key];
    if (v !== undefined && v !== "") Object.defineProperty(out, key, { value: sortJson(v), writable: true, enumerable: true, configurable: true });
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeMaterialStatus(value: unknown): string {
  const status = clean(value).toLowerCase();
  if (status === "in-stock" || status === "ordered" || status === "received" || status === "needed" || status === "blocked") return status;
  return status || "needed";
}

function sectionTitle(kind: DesignReviewArtifactKind, packetTitle?: string): string {
  const label: Record<DesignReviewArtifactKind, string> = {
    design: "Design",
    sequencePlan: "Sequence plan",
    constructPlan: "Construct plan",
    materials: "Materials",
    execution: "Execution",
    verification: "Verification",
    provenance: "Provenance",
  };
  return packetTitle ? `${packetTitle} - ${label[kind]}` : label[kind];
}

function kindToFilename(kind: DesignReviewArtifactKind): string {
  return kind.replace(/[A-Z]/g, (match) => `-${match.toLowerCase()}`);
}

function sectionPresent(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === "object") return Object.keys(value as Record<string, unknown>).length > 0;
  return value !== undefined && value !== null && value !== "";
}

function sectionItemCount(value: unknown): number {
  if (Array.isArray(value)) return value.length;
  if (value && typeof value === "object") return Object.keys(value as Record<string, unknown>).length;
  return sectionPresent(value) ? 1 : 0;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? uniqueStrings(value.map((item) => clean(item)).filter(Boolean)) : [];
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => clean(value)).filter(Boolean))];
}

function clean(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return typeof value === "string" ? value.trim() : "";
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizeIso(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function safeSegment(value: string): string {
  return clean(value).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "design-review";
}

function checksumJson(value: unknown): string {
  return `fnv1a32:${hashString(canonicalJson(value))}`;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) Object.defineProperty(out, key, { value: sortJson(v), writable: true, enumerable: true, configurable: true });
    }
    return out;
  }
  return value;
}

function hashString(value: string): string {
  let h = 2166136261;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}
