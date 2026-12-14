/**
 * notion-sync.ts - Core Notion sync contracts and pure planners.
 *
 * This file intentionally has no Notion SDK dependency. The optional add-on
 * performs network I/O; the core plugin and tests use these contracts.
 */

export const NOTION_API_VERSION = "2026-03-11";
export const MOLBIO_NOTION_SCHEMA_VERSION = "molbio.notion-sync.v1";
export const NOTION_APPLY_PLAN_CONTRACT = "notion-rest-2026-03-11.page-write-plan";

/** Stored experimental settings; no sync command or setup wizard is exposed. */
export interface NotionSyncSettingsLike {
  enabled: boolean;
  tokenMode: "internal-token";
  parentPageId: string;
  parentDatabaseId: string;
  dataSourceMap: Record<string, string>;
  lastSyncSummary?: string;
}

export type NotionSyncDirection = "molbio-to-notion" | "notion-to-molbio" | "two-way";
export type NotionFieldOwner = "molbio" | "notion" | "shared";
export type NotionSyncAction = "create" | "update" | "skip" | "conflict" | "archive";
export type NotionPropertyType = "title" | "rich_text" | "number" | "status" | "select" | "multi_select" | "date" | "checkbox" | "url" | "email" | "phone_number" | "created_by" | "last_edited_by";

export interface NotionPropertySchemaSpec {
  name: string;
  type: NotionPropertyType;
  options?: readonly string[];
}

export interface NotionDataSourceSpec {
  id: string;
  title: string;
  kind: string;
  syncDirection: NotionSyncDirection;
  description: string;
  requiredProperties: readonly string[];
  propertySchema: readonly NotionPropertySchemaSpec[];
  templateFeatures?: readonly string[];
}

export interface NotionDataSourceMapping {
  specId: string;
  notionDataSourceId: string;
  notionDatabaseId?: string;
  title?: string;
  properties?: readonly string[];
  updatedAt?: string;
}

export type NotionDataSourceMappingInput = readonly NotionDataSourceMapping[] | Record<string, string | NotionDataSourceMapping | undefined>;
export type NotionPageProperties = Record<string, Record<string, unknown>>;

export interface NotionExistingDataSource {
  id: string;
  title: string;
  properties?: readonly string[];
  databaseId?: string;
  specId?: string;
}

export interface NotionSyncRecord {
  molbioId: string;
  kind: string;
  sourcePath?: string;
  sourceHash?: string;
  fields: Record<string, unknown>;
  archived?: boolean;
}

export interface NotionRemoteRow {
  notionPageId: string;
  molbioId: string;
  dataSourceId: string;
  sourceHash?: string;
  fields: Record<string, unknown>;
  lastEditedAt?: string;
}

export interface NotionSyncPreflightInput {
  parentPageId?: string;
  databaseId?: string;
  dataSourceMappings?: NotionDataSourceMappingInput;
  existingDataSources?: readonly NotionExistingDataSource[];
}

export interface NotionSyncPreflight {
  apiVersion: typeof NOTION_API_VERSION;
  schemaVersion: typeof MOLBIO_NOTION_SCHEMA_VERSION;
  parentPageId?: string;
  databaseId?: string;
  expectedDataSources: NotionDataSourceSpec[];
  missingDataSources: NotionDataSourceSpec[];
  mappedDataSources: Array<NotionDataSourceMapping & { title: string }>;
  warnings: string[];
}

export interface NotionSyncDryRunInput {
  records: readonly NotionSyncRecord[];
  remoteRows?: readonly NotionRemoteRow[];
  dataSourceMappings?: NotionDataSourceMappingInput;
  now?: string;
}

export interface NotionSyncPlanItem {
  action: NotionSyncAction;
  molbioId: string;
  kind: string;
  dataSourceSpecId: string;
  dataSourceId: string;
  dataSourceTitle: string;
  notionPageId?: string;
  sourcePath?: string;
  beforeHash?: string;
  afterHash?: string;
  changedFields: string[];
  notionProperties: NotionPageProperties;
  reason: string;
  unmappedDataSource?: boolean;
}

export interface NotionSyncDryRun {
  generatedAt: string;
  apiVersion: typeof NOTION_API_VERSION;
  schemaVersion: typeof MOLBIO_NOTION_SCHEMA_VERSION;
  items: NotionSyncPlanItem[];
  summary: Record<NotionSyncAction, number> & { total: number };
  warnings: string[];
}

export interface NotionSyncApplyRequest {
  method: "POST" | "PATCH";
  path: string;
  body: Record<string, unknown>;
  molbioId: string;
  action: "create_page" | "update_page" | "archive_page";
  dataSourceSpecId: string;
  dataSourceId?: string;
  notionPageId?: string;
}

export interface NotionSyncApplyPlan {
  generatedAt: string;
  apiVersion: typeof NOTION_API_VERSION;
  schemaVersion: typeof MOLBIO_NOTION_SCHEMA_VERSION;
  contract: typeof NOTION_APPLY_PLAN_CONTRACT;
  requestCount: number;
  requests: NotionSyncApplyRequest[];
  warnings: string[];
}

export interface NotionSyncPullbackInput {
  localRecords: readonly NotionSyncRecord[];
  remoteRows: readonly NotionRemoteRow[];
  notionOwnedFields?: readonly string[];
}

export interface NotionSyncPullback {
  patches: Array<{ molbioId: string; sourcePath?: string; field: string; value: unknown; notionPageId: string }>;
  conflicts: Array<{ molbioId: string; field: string; localValue: unknown; remoteValue: unknown; reason: string }>;
  warnings: string[];
}

export interface NotionDatabaseCreateBodyInput {
  parentPageId: string;
  title?: string;
  initialDataSourceSpec?: NotionDataSourceSpec;
}

const STATUS_OPTIONS = ["Not started", "Needs review", "Approved", "Blocked", "In stock", "Low", "Ordered", "Complete"];
const REVIEW_STATUS_OPTIONS = ["Needs review", "Approved", "Rejected", "Changes requested"];
const ORDER_STATUS_OPTIONS = ["Draft", "Ordered", "Arrived", "Cancelled"];

export const NOTION_DATA_SOURCE_SPECS: readonly NotionDataSourceSpec[] = [
  spec("constructs", "MolBio Constructs", "construct", "molbio-to-notion", [
    prop("Name", "title"),
    prop("MolBio ID", "rich_text"),
    prop("Kind", "rich_text"),
    prop("Source Path", "rich_text"),
    prop("Source Hash", "rich_text"),
    prop("Review Status", "status", REVIEW_STATUS_OPTIONS),
    prop("Tags", "multi_select"),
  ]),
  spec("inventory", "MolBio Inventory", "inventory", "two-way", [
    prop("Name", "title"),
    prop("MolBio ID", "rich_text"),
    prop("Kind", "rich_text"),
    prop("Source Hash", "rich_text"),
    prop("Amount", "rich_text"),
    prop("Status", "status", STATUS_OPTIONS),
    prop("Freezer", "rich_text"),
    prop("Shelf", "rich_text"),
    prop("Box", "rich_text"),
    prop("Well", "rich_text"),
    prop("Barcode", "rich_text"),
  ]),
  spec("inventory-requests", "MolBio Inventory Requests", "inventory-request", "two-way", [
    prop("Name", "title"),
    prop("Request ID", "rich_text"),
    prop("Item ID", "rich_text"),
    prop("Status", "status", STATUS_OPTIONS),
    prop("Intent", "select", ["delta", "absolute"]),
    prop("Amount", "rich_text"),
    prop("Reason", "rich_text"),
    prop("Expected Revision", "rich_text"),
    prop("Result", "rich_text"),
    prop("Applied Revision", "rich_text"),
    prop("Created by", "created_by"),
    prop("Last edited by", "last_edited_by"),
  ]),
  spec("primers", "MolBio Primers and Oligos", "primer", "two-way", [
    prop("Name", "title"),
    prop("MolBio ID", "rich_text"),
    prop("Sequence", "rich_text"),
    prop("Order Status", "status", ORDER_STATUS_OPTIONS),
    prop("Vendor", "rich_text"),
    prop("Target", "rich_text"),
  ]),
  spec("operations", "MolBio Operations and Evidence", "operation-report", "molbio-to-notion", [
    prop("Name", "title"),
    prop("MolBio ID", "rich_text"),
    prop("Operation", "rich_text"),
    prop("Source Path", "rich_text"),
    prop("Artifacts", "rich_text"),
    prop("Warnings", "number"),
  ]),
  spec("review", "MolBio Review Queue", "review", "two-way", [
    prop("Name", "title"),
    prop("MolBio ID", "rich_text"),
    prop("Review Status", "status", REVIEW_STATUS_OPTIONS),
    prop("Assignee", "rich_text"),
    prop("Due Date", "date"),
    prop("Source Path", "rich_text"),
  ]),
  spec("projects", "MolBio Projects and Experiments", "project", "two-way", [
    prop("Name", "title"),
    prop("MolBio ID", "rich_text"),
    prop("Owner", "rich_text"),
    prop("Status", "status", STATUS_OPTIONS),
    prop("Due Date", "date"),
  ]),
  spec("artifacts", "MolBio Artifacts", "artifact", "molbio-to-notion", [
    prop("Name", "title"),
    prop("MolBio ID", "rich_text"),
    prop("Path", "rich_text"),
    prop("MIME Type", "rich_text"),
    prop("Checksum", "rich_text"),
    prop("Role", "rich_text"),
  ]),
  spec("plates", "MolBio Plates", "plate-map", "molbio-to-notion", [
    prop("Name", "title"),
    prop("MolBio ID", "rich_text"),
    prop("Plate ID", "rich_text"),
    prop("Well", "rich_text"),
    prop("Sample", "rich_text"),
    prop("Inventory", "rich_text"),
    prop("Construct", "rich_text"),
    prop("Status", "status", STATUS_OPTIONS),
  ]),
  spec("sanger", "MolBio Sanger Verification", "verification", "two-way", [
    prop("Name", "title"),
    prop("MolBio ID", "rich_text"),
    prop("Trace", "rich_text"),
    prop("Reference", "rich_text"),
    prop("Status", "status", STATUS_OPTIONS),
    prop("Mean Q", "number"),
    prop("Identity", "number"),
    prop("Coverage", "number"),
  ]),
  spec("freezer", "MolBio Freezer Maps", "freezer-map", "two-way", [
    prop("Name", "title"),
    prop("MolBio ID", "rich_text"),
    prop("Freezer", "rich_text"),
    prop("Shelf", "rich_text"),
    prop("Box", "rich_text"),
    prop("Well", "rich_text"),
    prop("Barcode", "rich_text"),
    prop("Status", "status", STATUS_OPTIONS),
  ]),
  spec("sync-runs", "MolBio Sync Runs", "sync-run", "molbio-to-notion", [
    prop("Name", "title"),
    prop("Run ID", "rich_text"),
    prop("Started At", "date"),
    prop("Status", "status", STATUS_OPTIONS),
    prop("Created", "number"),
    prop("Updated", "number"),
    prop("Conflicts", "number"),
    prop("Warnings", "number"),
  ]),
  spec("object-revisions", "MolBio Object Revisions", "object-revision", "molbio-to-notion", [
    prop("Name", "title"),
    prop("MolBio ID", "rich_text"),
    prop("Sync Version", "rich_text"),
    prop("Source Hash", "rich_text"),
    prop("Conflict State", "status", STATUS_OPTIONS),
  ]),
  spec("sync-metadata", "MolBio Sync Metadata", "sync-metadata", "molbio-to-notion", [
    prop("Name", "title"),
    prop("Schema Version", "rich_text"),
    prop("API Version", "rich_text"),
    prop("Health", "status", STATUS_OPTIONS),
    prop("Updated At", "date"),
  ]),
];

export const NOTION_FIELD_OWNERSHIP: Record<string, NotionFieldOwner> = {
  sequence: "molbio",
  features: "molbio",
  topology: "molbio",
  length: "molbio",
  sourceHash: "molbio",
  artifacts: "molbio",
  provenance: "molbio",
  freezer: "molbio",
  shelf: "molbio",
  box: "molbio",
  well: "molbio",
  barcode: "molbio",
  amount: "molbio",
  assignee: "notion",
  owner: "notion",
  dueDate: "notion",
  orderStatus: "notion",
  vendorStatus: "notion",
  reviewStatus: "notion",
  inventoryStatus: "notion",
  displayName: "shared",
  tags: "shared",
  project: "shared",
  summary: "shared",
  verificationState: "shared",
};

const FIELD_TO_PROPERTY_NAME: Record<string, string> = {
  apiVersion: "API Version",
  artifacts: "Artifacts",
  assignee: "Assignee",
  barcode: "Barcode",
  box: "Box",
  checksum: "Checksum",
  conflictState: "Conflict State",
  conflicts: "Conflicts",
  construct: "Construct",
  coverage: "Coverage",
  created: "Created",
  displayName: "Name",
  dueDate: "Due Date",
  freezer: "Freezer",
  health: "Health",
  identity: "Identity",
  inventory: "Inventory",
  inventoryStatus: "Status",
  kind: "Kind",
  meanQ: "Mean Q",
  mimeType: "MIME Type",
  molbioId: "MolBio ID",
  name: "Name",
  operation: "Operation",
  orderStatus: "Order Status",
  owner: "Owner",
  path: "Path",
  plateId: "Plate ID",
  reference: "Reference",
  reviewStatus: "Review Status",
  role: "Role",
  runId: "Run ID",
  sample: "Sample",
  schemaVersion: "Schema Version",
  sequence: "Sequence",
  shelf: "Shelf",
  sourceHash: "Source Hash",
  sourcePath: "Source Path",
  startedAt: "Started At",
  status: "Status",
  syncVersion: "Sync Version",
  tags: "Tags",
  target: "Target",
  trace: "Trace",
  updated: "Updated",
  updatedAt: "Updated At",
  vendor: "Vendor",
  vendorStatus: "Order Status",
  warnings: "Warnings",
  well: "Well",
};

const PROPERTY_NAME_TO_FIELD = Object.fromEntries(Object.entries(FIELD_TO_PROPERTY_NAME).map(([field, property]) => [property, field])) as Record<string, string>;
PROPERTY_NAME_TO_FIELD["Name"] = "displayName";
PROPERTY_NAME_TO_FIELD["MolBio ID"] = "molbioId";
PROPERTY_NAME_TO_FIELD["Order Status"] = "orderStatus";

export function buildNotionTemplateManifest(): { apiVersion: string; schemaVersion: string; dataSources: readonly NotionDataSourceSpec[]; templateFeatures: string[] } {
  return {
    apiVersion: NOTION_API_VERSION,
    schemaVersion: MOLBIO_NOTION_SCHEMA_VERSION,
    dataSources: NOTION_DATA_SOURCE_SPECS,
    templateFeatures: [
      "Forms: construct requests, sequencing submissions, inventory changes, order requests",
      "Charts: review status, low inventory, weekly operations, verification pass rate",
      "Buttons: approve review, request Sanger, mark ordered, mark arrived",
      "Custom Agent instructions: answer from MolBio records, never edit sequence fields",
    ],
  };
}

export function buildNotionSyncPreflight(input: NotionSyncPreflightInput = {}): NotionSyncPreflight {
  const existing = input.existingDataSources ?? [];
  const mappingBySpec = mappingsBySpecId(input.dataSourceMappings);
  const mappedDataSources: NotionSyncPreflight["mappedDataSources"] = [];
  const missingDataSources: NotionDataSourceSpec[] = [];
  const warnings: string[] = [];
  const databaseId = clean(input.databaseId);

  for (const specEntry of NOTION_DATA_SOURCE_SPECS) {
    const mapping = mappingBySpec.get(specEntry.id);
    const match = mapping
      ? undefined
      : existing.find((candidate) => {
          const candidateSpecId = clean(candidate.specId);
          return candidateSpecId === specEntry.id || candidate.title.trim().toLowerCase() === specEntry.title.toLowerCase();
        });
    const mapped = mapping
      ? { ...mapping, title: mapping.title ?? specEntry.title }
      : match
        ? {
            specId: specEntry.id,
            notionDataSourceId: match.id,
            notionDatabaseId: match.databaseId,
            title: match.title,
            properties: match.properties,
          }
        : undefined;

    if (!mapped) {
      missingDataSources.push(specEntry);
      continue;
    }

    mappedDataSources.push(mapped);
    const props = new Set((mapped.properties ?? []).map((p) => p.toLowerCase()));
    if (props.size > 0) {
      const missingProps = specEntry.requiredProperties.filter((propertyName) => !props.has(propertyName.toLowerCase()));
      if (missingProps.length > 0) warnings.push(`${specEntry.title} is missing properties: ${missingProps.join(", ")}`);
    }
  }

  if (!clean(input.parentPageId) && !databaseId) warnings.push("No parent page id or database id supplied; setup must choose a Notion page for database creation or reuse a stored database mapping.");
  return {
    apiVersion: NOTION_API_VERSION,
    schemaVersion: MOLBIO_NOTION_SCHEMA_VERSION,
    parentPageId: clean(input.parentPageId) || undefined,
    databaseId: databaseId || undefined,
    expectedDataSources: [...NOTION_DATA_SOURCE_SPECS],
    missingDataSources,
    mappedDataSources,
    warnings,
  };
}

export function buildNotionSyncDryRun(input: NotionSyncDryRunInput): NotionSyncDryRun {
  if (!input || typeof input !== "object") throw new Error("notion sync dry-run input is required");
  if (!Array.isArray(input.records)) throw new Error("records must be an array");
  assertUniqueMolbioIds(input.records, "local records");
  assertUniqueMolbioIds(input.remoteRows ?? [], "remote rows");
  const generatedAt = normalizeIso(input.now) ?? new Date().toISOString();
  const remoteById = new Map((input.remoteRows ?? []).map((row) => [row.molbioId, row]));
  const mappingBySpec = mappingsBySpecId(input.dataSourceMappings);
  const items = input.records.map((record) => planRecord(record, remoteById.get(record.molbioId), mappingBySpec));
  const summary: Record<NotionSyncAction, number> & { total: number } = { create: 0, update: 0, skip: 0, conflict: 0, archive: 0, total: items.length };
  for (const item of items) summary[item.action] += 1;
  const mappingWarnings = items
    .filter((item) => item.unmappedDataSource && (item.action === "create" || item.action === "update"))
    .map((item) => `${item.molbioId}: no stored Notion data source mapping for ${item.dataSourceSpecId}; the apply plan will use the data source spec ID as a placeholder.`);
  return {
    generatedAt,
    apiVersion: NOTION_API_VERSION,
    schemaVersion: MOLBIO_NOTION_SCHEMA_VERSION,
    items,
    summary,
    warnings: [
      ...items.filter((item) => item.action === "conflict").map((item) => `${item.molbioId}: ${item.reason}`),
      ...mappingWarnings,
    ],
  };
}

export function buildNotionSyncApplyPlan(dryRun: NotionSyncDryRun): NotionSyncApplyPlan {
  if (!dryRun || typeof dryRun !== "object" || !Array.isArray(dryRun.items)) throw new Error("dryRun is required");
  const warnings = [...(dryRun.warnings ?? [])];
  const requests: NotionSyncApplyRequest[] = [];

  for (const item of dryRun.items) {
    if (item.action === "create") {
      requests.push({
        method: "POST",
        path: "/v1/pages",
        body: {
          parent: { type: "data_source_id", data_source_id: item.dataSourceId },
          properties: item.notionProperties,
        },
        molbioId: item.molbioId,
        action: "create_page",
        dataSourceSpecId: item.dataSourceSpecId,
        dataSourceId: item.dataSourceId,
      });
      continue;
    }

    if (item.action !== "update" && item.action !== "archive") continue;
    if (!item.notionPageId) {
      warnings.push(`${item.molbioId}: cannot ${item.action} without a Notion page id.`);
      continue;
    }

    requests.push({
      method: "PATCH",
      path: `/v1/pages/${encodeURIComponent(item.notionPageId)}`,
      body: item.action === "archive" ? { archived: true } : { properties: item.notionProperties },
      molbioId: item.molbioId,
      action: item.action === "archive" ? "archive_page" : "update_page",
      dataSourceSpecId: item.dataSourceSpecId,
      dataSourceId: item.dataSourceId,
      notionPageId: item.notionPageId,
    });
  }

  return {
    generatedAt: dryRun.generatedAt,
    apiVersion: NOTION_API_VERSION,
    schemaVersion: MOLBIO_NOTION_SCHEMA_VERSION,
    contract: NOTION_APPLY_PLAN_CONTRACT,
    requestCount: requests.length,
    requests,
    warnings,
  };
}

export function buildNotionSyncPullback(input: NotionSyncPullbackInput): NotionSyncPullback {
  if (!input || typeof input !== "object") throw new Error("notion sync pullback input is required");
  assertUniqueMolbioIds(input.localRecords, "local records");
  assertUniqueMolbioIds(input.remoteRows, "remote rows");
  const notionOwned = new Set([...(input.notionOwnedFields ?? ["assignee", "reviewStatus", "dueDate", "inventoryStatus", "orderStatus"])]);
  const localById = new Map(input.localRecords.map((record) => [record.molbioId, record]));
  const patches: NotionSyncPullback["patches"] = [];
  const conflicts: NotionSyncPullback["conflicts"] = [];
  for (const remote of input.remoteRows) {
    const local = localById.get(remote.molbioId);
    if (!local) continue;
    for (const [remoteField, remoteValue] of Object.entries(remote.fields)) {
      // Status is used by several schemas; its inventory meaning depends on
      // the local record, not the remote data source's opaque Notion id.
      const field = remoteField === "status" && local.kind === "inventory" ? "inventoryStatus" : remoteField;
      // These are record metadata, not independently editable shared fields.
      if ((field === "kind" || field === "sourcePath") && !(field in local.fields)) continue;
      const owner = NOTION_FIELD_OWNERSHIP[field] ?? (notionOwned.has(field) ? "notion" : "shared");
      const localValue = local.fields[field];
      if (stableJson(localValue) === stableJson(remoteValue)) continue;
      if (owner === "notion") {
        patches.push({ molbioId: local.molbioId, sourcePath: local.sourcePath, field, value: remoteValue, notionPageId: remote.notionPageId });
      } else if (owner === "shared") {
        conflicts.push({ molbioId: local.molbioId, field, localValue, remoteValue, reason: "shared field changed in Notion" });
      }
    }
  }
  return { patches, conflicts, warnings: conflicts.map((c) => `${c.molbioId}.${c.field} needs conflict review.`) };
}

function assertUniqueMolbioIds(records: readonly { molbioId: string }[], label: string): void {
  const seen = new Set<string>();
  for (const record of records) {
    const id = clean(record.molbioId);
    if (!id) throw new Error(`${label} contain a missing MolBio ID`);
    if (seen.has(id)) throw new Error(`${label} contain duplicate MolBio ID: ${id}`);
    seen.add(id);
  }
}

export function normalizeNotionDataSourceMappings(input?: NotionDataSourceMappingInput): NotionDataSourceMapping[] {
  if (!input) return [];
  if (Array.isArray(input)) {
    return input.map(normalizeMapping).filter((mapping): mapping is NotionDataSourceMapping => Boolean(mapping));
  }
  const out: NotionDataSourceMapping[] = [];
  for (const [specId, value] of Object.entries(input)) {
    if (typeof value === "string") {
      const notionDataSourceId = clean(value);
      if (clean(specId) && notionDataSourceId) out.push({ specId: clean(specId), notionDataSourceId });
    } else if (value && typeof value === "object") {
      const mapping = normalizeMapping({ ...value, specId: value.specId ?? specId });
      if (mapping) out.push(mapping);
    }
  }
  return out;
}

export function buildNotionDatabaseCreateBody(input: NotionDatabaseCreateBodyInput): Record<string, unknown> {
  const parentPageId = clean(input.parentPageId);
  if (!parentPageId) throw new Error("parentPageId is required to create a Notion database");
  const initialSpec = input.initialDataSourceSpec ?? NOTION_DATA_SOURCE_SPECS[0];
  return {
    parent: { type: "page_id", page_id: parentPageId },
    title: richText(input.title ?? "MolBio Team Workspace"),
    initial_data_source: {
      title: richText(initialSpec.title),
      properties: buildNotionDataSourcePropertySchema(initialSpec),
    },
  };
}

export function buildNotionDataSourceCreateBody(databaseId: string, specEntry: NotionDataSourceSpec): Record<string, unknown> {
  const cleanDatabaseId = clean(databaseId);
  if (!cleanDatabaseId) throw new Error("databaseId is required to create a Notion data source");
  return {
    parent: { type: "database_id", database_id: cleanDatabaseId },
    title: richText(specEntry.title),
    properties: buildNotionDataSourcePropertySchema(specEntry),
  };
}

export function buildNotionDataSourcePropertySchema(specEntry: NotionDataSourceSpec): Record<string, Record<string, unknown>> {
  return Object.fromEntries(specEntry.propertySchema.map((property) => [property.name, serializeNotionPropertySchema(property)]));
}

export function serializeNotionPropertySchema(property: NotionPropertySchemaSpec): Record<string, unknown> {
  if (property.type === "select" || property.type === "multi_select") {
    return { [property.type]: property.options?.length ? { options: property.options.map((name) => ({ name })) } : {} };
  }
  if (property.type === "status") return { status: {} };
  return { [property.type]: {} };
}

export function serializeRecordToNotionProperties(record: NotionSyncRecord, includeFields?: ReadonlySet<string>): NotionPageProperties {
  const specEntry = dataSourceForKind(record.kind);
  const schemaByName = propertySchemaByName(specEntry);
  const out: NotionPageProperties = {};
  const add = (fieldKey: string, propertyName: string, value: unknown) => {
    if (value === undefined) return;
    if (includeFields && !includeFields.has(fieldKey) && !includeFields.has(propertyName)) return;
    const schema = schemaByName.get(propertyName);
    if (!schema) return;
    out[propertyName] = serializeNotionPropertyValue(value, schema);
  };

  add("displayName", "Name", record.fields.displayName ?? record.fields.name ?? record.molbioId);
  add("molbioId", "MolBio ID", record.molbioId);
  add("kind", "Kind", record.kind);
  add("sourcePath", "Source Path", record.sourcePath);
  add("sourceHash", "Source Hash", record.sourceHash);

  for (const [fieldKey, value] of Object.entries(record.fields)) {
    const propertyName = notionFieldKeyToPropertyName(fieldKey, specEntry);
    if (!propertyName) continue;
    add(fieldKey, propertyName, value);
  }
  return out;
}

export function serializeNotionPropertyValue(value: unknown, property: NotionPropertySchemaSpec): Record<string, unknown> {
  switch (property.type) {
    case "title":
      return { title: richText(valueAsText(value)) };
    case "rich_text":
      return { rich_text: richText(valueAsText(value)) };
    case "number":
      return { number: finiteNumber(value) };
    case "checkbox":
      return { checkbox: Boolean(value) };
    case "date": {
      const start = normalizeDateStart(value);
      return { date: start ? { start } : null };
    }
    case "status":
      return { status: clean(value) ? { name: clean(value) } : null };
    case "select":
      return { select: clean(value) ? { name: clean(value) } : null };
    case "multi_select":
      return { multi_select: stringList(value).slice(0, 100).map((name) => ({ name })) };
    case "url":
      return { url: clean(value).slice(0, 2000) || null };
    case "email":
      return { email: clean(value).slice(0, 200) || null };
    case "phone_number":
      return { phone_number: clean(value).slice(0, 200) || null };
    case "created_by":
    case "last_edited_by":
      throw new Error("Notion system identity properties are read-only.");
  }
}

export function notionFieldKeyToPropertyName(fieldKey: string, specEntry: NotionDataSourceSpec = NOTION_DATA_SOURCE_SPECS[0]): string | undefined {
  const schemaNames = new Set(specEntry.propertySchema.map((property) => property.name));
  const direct = FIELD_TO_PROPERTY_NAME[fieldKey];
  if (direct && schemaNames.has(direct)) return direct;
  const titled = toTitle(fieldKey);
  if (schemaNames.has(titled)) return titled;
  return direct && schemaNames.has(direct) ? direct : undefined;
}

export function notionPropertyNameToFieldKey(propertyName: string): string {
  return PROPERTY_NAME_TO_FIELD[propertyName] ?? propertyName.replace(/\s+([a-zA-Z0-9])/g, (_, char: string) => char.toUpperCase()).replace(/^\w/, (m) => m.toLowerCase());
}

function planRecord(record: NotionSyncRecord, remote: NotionRemoteRow | undefined, mappingBySpec: ReadonlyMap<string, NotionDataSourceMapping>): NotionSyncPlanItem {
  const dataSource = dataSourceForKind(record.kind);
  const mapping = mappingBySpec.get(dataSource.id);
  const afterHash = record.sourceHash ?? hash(stableJson(record.fields));
  const dataSourceId = remote?.dataSourceId || mapping?.notionDataSourceId || dataSource.id;
  const base = {
    molbioId: record.molbioId,
    kind: record.kind,
    dataSourceSpecId: dataSource.id,
    dataSourceId,
    dataSourceTitle: dataSource.title,
    sourcePath: record.sourcePath,
    beforeHash: remote?.sourceHash,
    afterHash,
    unmappedDataSource: !mapping && !remote?.dataSourceId,
  };
  const notionProperties = serializeRecordToNotionProperties(record);

  if (record.archived) {
    return {
      ...base,
      action: remote ? "archive" : "skip",
      notionPageId: remote?.notionPageId,
      changedFields: [],
      notionProperties,
      reason: remote ? "MolBio record is archived." : "Archived record has no remote row.",
    };
  }
  if (!remote) {
    return {
      ...base,
      action: "create",
      changedFields: Object.keys(record.fields).sort(),
      notionProperties,
      reason: "No remote Notion row exists.",
    };
  }
  const changedFields = Object.keys(record.fields).filter((field) => record.fields[field] !== undefined && stableJson(record.fields[field]) !== stableJson(remote.fields[field])).sort();
  if (changedFields.length === 0 && remote.sourceHash === afterHash) {
    return {
      ...base,
      action: "skip",
      notionPageId: remote.notionPageId,
      changedFields: [],
      notionProperties,
      reason: "Remote row is current.",
    };
  }
  const conflicts = changedFields.filter((field) => (NOTION_FIELD_OWNERSHIP[field] ?? "shared") === "shared");
  const pushFields = changedFields.filter((field) => (NOTION_FIELD_OWNERSHIP[field] ?? "shared") === "molbio");
  const sourceChanged = remote.sourceHash !== afterHash;
  if (conflicts.length === 0 && pushFields.length === 0 && !sourceChanged) {
    return {
      ...base,
      action: "skip",
      notionPageId: remote.notionPageId,
      changedFields: [],
      notionProperties: {},
      reason: "Only Notion-owned fields changed; pullback owns those updates.",
    };
  }
  const fieldsToPush = new Set([...pushFields, ...(sourceChanged ? ["sourceHash"] : [])]);
  return {
    ...base,
    action: conflicts.length > 0 ? "conflict" : "update",
    notionPageId: remote.notionPageId,
    changedFields: conflicts.length > 0 ? changedFields : [...fieldsToPush],
    notionProperties: conflicts.length > 0 ? notionProperties : serializeRecordToNotionProperties(record, fieldsToPush),
    reason: conflicts.length > 0 ? `Shared fields changed: ${conflicts.join(", ")}` : "MolBio-owned fields changed.",
  };
}

function dataSourceForKind(kind: string): NotionDataSourceSpec {
  const cleanKind = clean(kind);
  return NOTION_DATA_SOURCE_SPECS.find((entry) => entry.kind === cleanKind)
    ?? NOTION_DATA_SOURCE_SPECS.find((entry) => entry.id === cleanKind)
    ?? NOTION_DATA_SOURCE_SPECS[0];
}

function spec(id: string, title: string, kind: string, syncDirection: NotionSyncDirection, propertySchema: readonly NotionPropertySchemaSpec[]): NotionDataSourceSpec {
  return {
    id,
    title,
    kind,
    syncDirection,
    requiredProperties: propertySchema.map((property) => property.name),
    propertySchema,
    description: `${title} data source for the MolBio Notion coordination mirror.`,
    templateFeatures: ["views", "filters", "relation-ready properties"],
  };
}

function prop(name: string, type: NotionPropertyType, options?: readonly string[]): NotionPropertySchemaSpec {
  return { name, type, ...(options ? { options } : {}) };
}

function mappingsBySpecId(input?: NotionDataSourceMappingInput): Map<string, NotionDataSourceMapping> {
  return new Map(normalizeNotionDataSourceMappings(input).map((mapping) => [mapping.specId, mapping]));
}

function normalizeMapping(value: NotionDataSourceMapping): NotionDataSourceMapping | undefined {
  const specId = clean(value.specId);
  const notionDataSourceId = clean(value.notionDataSourceId);
  if (!specId || !notionDataSourceId) return undefined;
  return {
    specId,
    notionDataSourceId,
    notionDatabaseId: clean(value.notionDatabaseId) || undefined,
    title: clean(value.title) || undefined,
    properties: value.properties ? [...value.properties] : undefined,
    updatedAt: normalizeIso(value.updatedAt) ?? undefined,
  };
}

function propertySchemaByName(specEntry: NotionDataSourceSpec): Map<string, NotionPropertySchemaSpec> {
  return new Map(specEntry.propertySchema.map((property) => [property.name, property]));
}

function richText(value: string): Array<{ type: "text"; text: { content: string } }> {
  return [{ type: "text", text: { content: value.slice(0, 2000) } }];
}

function stringList(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : value == null ? [] : [value];
  const out: string[] = [];
  for (const item of raw) {
    const text = clean(item);
    if (text && !out.includes(text)) out.push(text);
  }
  return out;
}

function valueAsText(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return stableJson(value);
}

function finiteNumber(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

function normalizeDateStart(value: unknown): string | undefined {
  if (value instanceof Date) return value.toISOString();
  const text = clean(value);
  if (!text) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function toTitle(key: string): string {
  return key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[-_]+/g, " ").replace(/\b\w/g, (m) => m.toUpperCase());
}

function stableJson(value: unknown): string {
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

function hash(value: string): string {
  let h = 2166136261;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeIso(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}
