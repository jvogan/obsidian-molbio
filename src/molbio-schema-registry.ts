import {
  buildMolBioBasesProjection,
  effectiveDirectVerification,
  legacyMolBioEvidenceCount,
  effectiveMolBioNodeRole,
  effectiveMolBioNodeState,
  effectivePlasmidReviewBadges,
} from "./notebook-bases-metadata";
import type { MolBioFrontmatterInputValue } from "./notebook-schema";

export const MOLBIO_SCHEMA_REGISTRY_VERSION = "molbio.schema-registry.v1";

export type MolBioProjectionProfile = "minimal" | "bases" | "eln" | "agent";
export type MolBioSchemaKey =
  | "plasmid" | "part" | "assembly-level" | "primer" | "operation-report" | "inventory" | "protocol-run" | "audit-event"
  | "article" | "artifact" | "material" | "sample" | "protocol" | "experiment" | "project"
  | "dataset" | "result" | "eln-sync" | "other";
export type MolBioSchemaFieldType = "string" | "number" | "boolean" | "date" | "string-list" | "object" | "object-list" | "link" | "link-list";
export type MolBioSchemaRepairSeverity = "error" | "warning" | "info";

export interface MolBioSchemaField {
  key: string;
  type: MolBioSchemaFieldType;
  description: string;
  required?: boolean;
  recommended?: boolean;
  queryable?: boolean;
  aliases?: readonly string[];
}

export interface MolBioObjectSchema {
  key: MolBioSchemaKey;
  title: string;
  notebookKind: string;
  researchKind?: string;
  version: string;
  description: string;
  fields: readonly MolBioSchemaField[];
}

export interface MolBioSchemaProjectionInput {
  path?: string;
  frontmatter: Record<string, unknown> | null | undefined;
  profile?: MolBioProjectionProfile;
}

export interface MolBioSchemaProjectionResult {
  schemaKey: MolBioSchemaKey;
  schemaVersion: string;
  projection: Record<string, MolBioFrontmatterInputValue>;
  warnings: string[];
}

export interface MolBioSchemaNoteFact {
  path: string;
  frontmatter: Record<string, unknown> | null | undefined;
}

export interface MolBioSchemaRepairIssue {
  path: string;
  schemaKey: MolBioSchemaKey | "unknown";
  severity: MolBioSchemaRepairSeverity;
  field: string;
  message: string;
  suggestedPatch?: Record<string, MolBioFrontmatterInputValue>;
}

export interface MolBioSchemaRepairReport {
  registryVersion: typeof MOLBIO_SCHEMA_REGISTRY_VERSION;
  noteCount: number;
  schemaCounts: Record<string, number>;
  issueCounts: Record<MolBioSchemaRepairSeverity, number>;
  issues: MolBioSchemaRepairIssue[];
}

const BASE_FIELDS: readonly MolBioSchemaField[] = [
  field("molbio-kind", "string", "Notebook object kind.", { required: true, queryable: true }),
  field("molbio_id", "string", "Stable object id.", { recommended: true, queryable: true, aliases: ["molbio-id", "id"] }),
  field("molbio-schema-version", "string", "Current metadata schema version.", { recommended: true, queryable: true }),
  field("molbio-status", "string", "Lifecycle status.", { recommended: true, queryable: true, aliases: ["status", "state"] }),
  field("molbio-graph-role", "string", "Graph role used by notebook relationship views.", { queryable: true }),
  field("tags", "string-list", "Obsidian tags.", { recommended: true, queryable: true }),
];

const SCHEMAS: readonly MolBioObjectSchema[] = [
  schema("plasmid", "Plasmid construct", "plasmid", "Sequence-backed construct note.", [
    field("molbio-length", "number", "Declared length.", { queryable: true, aliases: ["length"] }),
    field("molbio-topology", "string", "Circular or linear.", { queryable: true, aliases: ["topology"] }),
    field("molbio-has-sequence", "boolean", "Whether sequence is stored.", { queryable: true }),
    field("molbio-verification-status", "string", "Verification state.", { queryable: true, aliases: ["verification-status"] }),
    field("molbio-parent-notes", "link-list", "Parent constructs.", { queryable: true }),
    field("inventory-stocks", "link-list", "Linked inventory stocks.", { queryable: true }),
    field("inventory-stock-notes", "link-list", "Stock notes linked beside stable inventory IDs.", { queryable: true }),
    field("molbio-primers-used", "link-list", "Primers used.", { queryable: true }),
  ]),
  schema("primer", "Primer / oligo", "primer", "Oligonucleotide note.", [
    field("sequence", "string", "Primer sequence.", { required: true, queryable: true }),
    field("target-plasmid", "link", "Target construct.", { queryable: true, aliases: ["targetPlasmid"] }),
  ]),
  schema("part", "Sequence part", "part", "Reusable DNA part record for assembly planning.", [
    field("part-id", "string", "Stable part id.", { recommended: true, queryable: true, aliases: ["partId", "id"] }),
    field("part-status", "string", "Design lifecycle status for this reusable part.", { recommended: true, queryable: true, aliases: ["partStatus"] }),
    field("curation-status", "string", "Curation/review state for source, syntax, and relationship metadata.", { recommended: true, queryable: true, aliases: ["curationStatus", "molbio-review-status"] }),
    field("part-level", "string", "Assembly level for this part, such as L0 or L1.", { recommended: true, queryable: true, aliases: ["partLevel", "level"] }),
    field("part-role", "string", "Functional role, such as promoter, CDS, terminator, or backbone.", { recommended: true, queryable: true, aliases: ["partRole", "role", "type"] }),
    field("assembly-system", "string", "Assembly system this part is designed for.", { queryable: true, aliases: ["assemblySystem", "system"] }),
    field("assembly-grammar", "string", "Named assembly grammar or syntax.", { queryable: true, aliases: ["assemblyGrammar", "grammar", "syntax"] }),
    field("level-slot", "string", "Slot name within the assembly level or grammar.", { queryable: true, aliases: ["levelSlot", "slot", "part-slot", "partSlot"] }),
    field("part-family", "string", "Part family label for grouping related variants.", { queryable: true, aliases: ["partFamily", "family"] }),
    field("part-module", "string", "Module or cassette label for in-vault organization.", { queryable: true, aliases: ["partModule", "module"] }),
    field("fusion-sites", "string-list", "Fusion sites or overhangs flanking the part.", { queryable: true, aliases: ["fusionSites", "overhangs"] }),
    field("domestication-status", "string", "Domestication status for internal restriction sites and syntax.", { queryable: true, aliases: ["domesticationStatus"] }),
    field("sequence-hash", "string", "Sequence checksum/hash for drift detection.", { queryable: true, aliases: ["sequenceHash", "sequence-checksum", "sequenceChecksum", "sha256", "sha-256"] }),
    field("molbio-verification-status", "string", "Sequence or assembly verification state.", { queryable: true, aliases: ["verification-status"] }),
    field("molbio-parent-notes", "link-list", "Upstream parts, constructs, or source notes.", { queryable: true, aliases: ["parents", "parent-parts", "input-parts"] }),
    field("molbio-child-notes", "link-list", "Downstream parts, assemblies, or constructs using this part.", { queryable: true, aliases: ["children", "child-parts", "output-assemblies"] }),
    field("source-links", "string-list", "Source notes, URLs, accessions, or citations supporting the part.", { queryable: true, aliases: ["sourceLinks", "sources", "references"] }),
    field("source-part", "link", "Source part note.", { queryable: true, aliases: ["sourcePart"] }),
    field("source-plasmid", "link", "Source plasmid note.", { queryable: true, aliases: ["sourcePlasmid"] }),
    field("inventory-stocks", "link-list", "Linked inventory stocks or physical source records when available.", { queryable: true, aliases: ["inventoryStocks", "inventory-links", "inventoryLinks"] }),
    field("inventory-placeholders", "string-list", "Named physical records to create when a matching inventory note exists.", { queryable: true, aliases: ["inventoryPlaceholders", "stock-placeholders", "stockPlaceholders"] }),
    field("sequence", "string", "Optional part sequence.", { queryable: true }),
  ]),
  schema("assembly-level", "Assembly level", "assembly-level", "Reusable assembly-level definition for part organization.", [
    field("assembly-level", "string", "Level label, such as L0, L1, or L2.", { recommended: true, queryable: true, aliases: ["assemblyLevel", "level"] }),
    field("assembly-system", "string", "Assembly system or syntax, such as Golden Gate or GoldenBraid.", { recommended: true, queryable: true, aliases: ["assemblySystem", "system"] }),
    field("assembly-grammar", "string", "Named grammar/syntax used to interpret slots and fusion-site compatibility.", { recommended: true, queryable: true, aliases: ["assemblyGrammar", "grammar", "syntax"] }),
    field("curation-status", "string", "Curation/review state for this level definition.", { recommended: true, queryable: true, aliases: ["curationStatus", "molbio-review-status"] }),
    field("level-scope", "string", "Scope label for the level, such as entry, transcriptional unit, or multigene.", { queryable: true, aliases: ["levelScope", "scope"] }),
    field("level-slots", "string-list", "Named slots accepted by this level.", { queryable: true, aliases: ["levelSlots", "slots"] }),
    field("accepted-fusion-sites", "string-list", "Fusion sites accepted at this level.", { queryable: true, aliases: ["acceptedFusionSites", "fusion-sites", "fusionSites"] }),
    field("part-roles", "string-list", "Part roles expected at this level.", { queryable: true, aliases: ["partRoles", "roles"] }),
    field("entry-parts", "link-list", "Input part notes for this level.", { queryable: true, aliases: ["entryParts", "input-parts"] }),
    field("output-parts", "link-list", "Output part or assembly notes produced at this level.", { queryable: true, aliases: ["outputParts", "outputs"] }),
    field("molbio-parent-notes", "link-list", "Upstream assembly levels or source notes.", { queryable: true, aliases: ["parents", "parent-levels"] }),
    field("molbio-child-notes", "link-list", "Downstream assembly levels or constructs.", { queryable: true, aliases: ["children", "child-levels"] }),
    field("source-links", "string-list", "Source notes, URLs, or citations supporting the grammar definition.", { queryable: true, aliases: ["sourceLinks", "sources", "references"] }),
    field("domestication-rules", "object", "Syntax or enzyme constraints for domestication.", { queryable: true, aliases: ["domesticationRules"] }),
    field("molbio-verification-status", "string", "Review state for the level definition.", { queryable: true, aliases: ["verification-status"] }),
    field("output-molecule-type", "string", "Expected output molecule type for assemblies at this level.", { queryable: true, aliases: ["outputMoleculeType", "output-type", "outputType"] }),
  ]),
  schema("operation-report", "Operation report", "operation-report", "Durable operation report.", [
    field("operation", "string", "Operation name.", { required: true, queryable: true, aliases: ["operationName"] }),
    field("artifacts", "object-list", "Generated artifacts.", { queryable: true }),
  ]),
  schema("inventory", "Inventory item", "inventory", "Physical material or stock.", [
    field("id", "string", "Inventory id.", { required: true, queryable: true, aliases: ["inventoryId"] }),
    field("name", "string", "Display name.", { required: true, queryable: true, aliases: ["title"] }),
    field("kind", "string", "Inventory kind.", { queryable: true, aliases: ["category", "type"] }),
    field("status", "string", "Stock status.", { queryable: true, aliases: ["state"] }),
    field("location", "object", "Freezer/shelf/box/well.", { queryable: true }),
    field("lot", "string", "Lot/batch.", { queryable: true, aliases: ["lotNumber", "batch"] }),
    field("barcode", "string", "Barcode or QR payload.", { queryable: true }),
    field("plasmid-path", "link", "Linked plasmid note.", { queryable: true, aliases: ["plasmidPath", "plasmid"] }),
    field("source-note", "link", "Linked source or provenance note.", { queryable: true, aliases: ["sourceNote", "source"] }),
  ]),
  schema("protocol-run", "Protocol run", "protocol-run", "Executed protocol with pinned version.", [
    field("protocol-id", "string", "Protocol id.", { required: true, queryable: true }),
    field("protocol-version", "string", "Protocol version.", { required: true, queryable: true }),
    field("protocol-hash", "string", "SHA-256 of protocol body.", { queryable: true }),
    field("run-status", "string", "Run status.", { queryable: true }),
    field("materials", "link-list", "Materials used.", { queryable: true }),
    field("outputs", "link-list", "Outputs produced.", { queryable: true }),
  ]),
  schema("audit-event", "Audit event", "audit-event", "Append-only provenance event.", [
    field("audit-id", "string", "Audit id.", { required: true, queryable: true }),
    field("audit-action", "string", "Action.", { required: true, queryable: true }),
  ]),
  researchSchema("article", "Article / paper"),
  researchSchema("artifact", "Artifact"),
  researchSchema("material", "Material"),
  researchSchema("sample", "Sample"),
  researchSchema("protocol", "Protocol"),
  researchSchema("experiment", "Experiment"),
  researchSchema("project", "Project"),
  researchSchema("dataset", "Dataset"),
  researchSchema("result", "Result"),
  researchSchema("eln-sync", "ELN sync"),
  schema("other", "Other MolBio note", "other", "Fallback schema.", []),
];

const BY_KEY = new Map<MolBioSchemaKey, MolBioObjectSchema>(SCHEMAS.map((item) => [item.key, item]));
const RESEARCH_KEYS = new Set(SCHEMAS.filter((item) => item.researchKind).map((item) => item.researchKind));

export function listMolBioSchemas(): readonly MolBioObjectSchema[] {
  return SCHEMAS;
}

export function getMolBioSchema(key: string | undefined): MolBioObjectSchema {
  return BY_KEY.get(normalize(key) as MolBioSchemaKey) ?? BY_KEY.get("other")!;
}

export function inferMolBioSchemaKey(frontmatter: Record<string, unknown> | null | undefined): MolBioSchemaKey {
  const fm = safeFrontmatter(frontmatter);
  const researchKind = normalize(asString(fm["molbio-research-kind"]));
  if (RESEARCH_KEYS.has(researchKind)) return researchKind as MolBioSchemaKey;
  const molbioKind = normalize(asString(fm["molbio-kind"]));
  if (BY_KEY.has(molbioKind as MolBioSchemaKey)) return molbioKind as MolBioSchemaKey;
  const looseKind = normalize(asString(fm.kind) ?? asString(fm.type));
  if (BY_KEY.has(looseKind as MolBioSchemaKey)) return looseKind as MolBioSchemaKey;
  if (looseKind === "run" || hasAnyKey(fm, ["run-id", "runId", "protocol-id", "protocolId", "protocol-hash", "protocolHash"])) return "protocol-run";
  if (hasAnyKey(fm, ["audit-id", "auditId", "audit-action", "auditAction", "eventHash", "ledgerVersion"])) return "audit-event";
  if (hasAnyKey(fm, ["operation", "operationName", "artifacts"]) && hasAnyKey(fm, ["outputs", "outputIds", "molbio-operation-output"])) return "operation-report";
  if (looksLikeInventory(fm, looseKind)) return "inventory";
  if (looksLikeAssemblyLevel(fm, looseKind)) return "assembly-level";
  if (looksLikePart(fm, looseKind)) return "part";
  if (looksLikePrimer(fm, looseKind)) return "primer";
  if (hasAnyKey(fm, ["molbio-length", "length", "molbio-topology", "topology", "molbio-parent-notes", "inventory-stocks"])) return "plasmid";
  return "other";
}

export function buildMolBioSchemaProjection(input: MolBioSchemaProjectionInput): MolBioSchemaProjectionResult {
  const fm = safeFrontmatter(input.frontmatter);
  const schema = getMolBioSchema(inferMolBioSchemaKey(fm));
  const profile = input.profile ?? "bases";
  const graphRole = effectiveMolBioNodeRole(fm, schema.notebookKind) || graphRoleFor(schema);
  const projection: Record<string, MolBioFrontmatterInputValue> = {
    "molbio-schema-registry": MOLBIO_SCHEMA_REGISTRY_VERSION,
    "molbio-schema-version": schema.version,
    "molbio-object-kind": schema.key,
    ...(graphRole ? { "molbio-graph-role": graphRole } : {}),
    ...buildMolBioBasesProjection({
      kind: asString(fm["molbio-kind"]) ?? schema.notebookKind,
      researchKind: asString(fm["molbio-research-kind"]) ?? schema.researchKind,
      status: asString(fm["molbio-status"]) ?? asString(fm["part-status"]) ?? asString(fm["assembly-status"]) ?? asString(fm.status) ?? asString(fm.state),
      curationStatus: asString(fm["curation-status"]) ?? asString(fm["molbio-curation-status"]) ?? asString(fm["molbio-review-status"]),
      verificationStatus: effectiveDirectVerification(fm),
      hasSequence: asBoolean(fm["molbio-has-sequence"]),
      nodeRole: effectiveMolBioNodeRole(fm, schema.notebookKind),
      nodeState: effectiveMolBioNodeState(fm, {
        hasSequence: asBoolean(fm["molbio-has-sequence"]),
        verificationStatus: effectiveDirectVerification(fm),
      }),
      evidenceCount: legacyMolBioEvidenceCount(fm),
      lineageDepth: numberValue(fm["molbio-lineage-depth"]),
      reviewBadges: reviewBadges(fm, schema),
    }),
    "molbio-query-label": asString(fm.title) ?? asString(fm.name) ?? asString(fm.id) ?? (input.path?.split("/").pop()?.replace(/\.md$/i, "") ?? "Untitled"),
    "molbio-relationship-count": relationshipCount(fm),
    "molbio-inventory-placeholder-count": listCount(fm["inventory-placeholders"]) + listCount(fm["inventoryPlaceholders"]),
  };
  if (profile === "eln" || profile === "agent") {
    projection["molbio-identity-status"] = identityStatus(fm, schema);
    projection["molbio-required-fields"] = schema.fields.filter((item) => item.required).map((item) => item.key);
    projection["molbio-recommended-fields"] = schema.fields.filter((item) => item.recommended).map((item) => item.key);
  }
  if (profile === "agent") {
    projection["molbio-schema-title"] = schema.title;
    projection["molbio-queryable-fields"] = schema.fields.filter((item) => item.queryable).map((item) => item.key);
  }
  return {
    schemaKey: schema.key,
    schemaVersion: schema.version,
    projection: dropUndefined(projection),
    warnings: schema.key === "other" ? [`Could not infer a specific MolBio schema for ${input.path ?? "note"}.`] : [],
  };
}

export function buildMolBioSchemaRepairReport(notes: readonly MolBioSchemaNoteFact[]): MolBioSchemaRepairReport {
  const issues: MolBioSchemaRepairIssue[] = [];
  const schemaCounts: Record<string, number> = {};
  for (const note of Array.isArray(notes) ? notes : []) {
    const path = typeof note?.path === "string" && note.path.trim() ? note.path.trim() : "(missing path)";
    const fm = safeFrontmatter(note?.frontmatter);
    const schema = getMolBioSchema(inferMolBioSchemaKey(fm));
    schemaCounts[schema.key] = (schemaCounts[schema.key] ?? 0) + 1;
    const declaredSchemaVersion = asString(fm["molbio-schema-version"]);
    if (declaredSchemaVersion && declaredSchemaVersion !== schema.version) {
      issues.push({
        path,
        schemaKey: schema.key,
        severity: "warning",
        field: "molbio-schema-version",
        message: `Schema version "${declaredSchemaVersion}" is stale; current version is "${schema.version}".`,
        suggestedPatch: { "molbio-schema-version": schema.version },
      });
    }
    for (const info of schema.fields) {
      const value = firstValue(fm, [info.key, ...(info.aliases ?? [])]);
      if (value === undefined && (info.required || info.recommended)) {
        issues.push({
          path,
          schemaKey: schema.key,
          severity: info.required ? "error" : "warning",
          field: info.key,
          message: `${info.required ? "Required" : "Recommended"} field "${info.key}" is missing.`,
          suggestedPatch: defaultPatch(info, schema, path),
        });
      }
      for (const alias of info.aliases ?? []) {
        if (fm[alias] !== undefined && fm[info.key] === undefined) {
          issues.push({
            path,
            schemaKey: schema.key,
            severity: "info",
            field: info.key,
            message: `Alias "${alias}" is present; canonical key is "${info.key}".`,
            suggestedPatch: { [info.key]: fm[alias] as MolBioFrontmatterInputValue },
          });
        }
      }
    }
  }
  const issueCounts: Record<MolBioSchemaRepairSeverity, number> = { error: 0, warning: 0, info: 0 };
  for (const issue of issues) issueCounts[issue.severity] += 1;
  return {
    registryVersion: MOLBIO_SCHEMA_REGISTRY_VERSION,
    noteCount: Array.isArray(notes) ? notes.length : 0,
    schemaCounts,
    issueCounts,
    issues: issues.sort((a, b) => rank(a.severity) - rank(b.severity) || a.path.localeCompare(b.path) || a.field.localeCompare(b.field)),
  };
}

export function stableMolBioObjectId(kind: string, path: string): string {
  const raw = `${normalize(kind) || "molbio"}:${path}`;
  let hash = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    hash ^= raw.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const stem = (path.split("/").pop() ?? path).replace(/\.md$/i, "").replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase();
  return `${normalize(kind) || "molbio"}-${stem || "note"}-${(hash >>> 0).toString(36)}`;
}

function schema(key: MolBioSchemaKey, title: string, notebookKind: string, description: string, fields: readonly MolBioSchemaField[]): MolBioObjectSchema {
  return { key, title, notebookKind, version: `${key}.v1`, description, fields: [...BASE_FIELDS, ...fields] };
}

function researchSchema(key: MolBioSchemaKey, title: string): MolBioObjectSchema {
  return {
    ...schema(key, title, "other", `${title} research object.`, [
      field("molbio-research-kind", "string", "Research object kind.", { required: true, queryable: true }),
      field("doi", "string", "DOI.", { queryable: true }),
      field("citekey", "string", "Citation key.", { queryable: true }),
      field("artifacts", "object-list", "Artifacts.", { queryable: true }),
      field("links", "object-list", "Typed links.", { queryable: true }),
    ]),
    researchKind: key,
  };
}

function field(key: string, type: MolBioSchemaFieldType, description: string, rest: Omit<MolBioSchemaField, "key" | "type" | "description"> = {}): MolBioSchemaField {
  return { key, type, description, ...rest };
}

function safeFrontmatter(frontmatter: Record<string, unknown> | null | undefined): Record<string, unknown> {
  return frontmatter && typeof frontmatter === "object" && !Array.isArray(frontmatter) ? frontmatter : {};
}

function normalize(value: string | undefined): string {
  return value?.trim().toLowerCase().replace(/[_\s]+/g, "-") ?? "";
}

function asString(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "string" && /^(true|false)$/i.test(value.trim())) return value.trim().toLowerCase() === "true";
  return undefined;
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function firstValue(fm: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) if (fm[key] !== undefined && fm[key] !== null && fm[key] !== "") return fm[key];
  return undefined;
}

function hasAnyKey(fm: Record<string, unknown>, keys: readonly string[]): boolean {
  return firstValue(fm, keys) !== undefined;
}

function looksLikeInventory(fm: Record<string, unknown>, looseKind: string): boolean {
  const inventoryKinds = new Set(["tube", "strain", "oligo", "antibody", "plasmid-stock", "reagent", "kit", "media", "cell-line", "sample", "equipment"]);
  const hasInventoryField = hasAnyKey(fm, [
    "inventoryId", "location", "freezer", "shelf", "box", "well",
    "lot", "lotNumber", "batch", "barcode", "amount", "concentration", "expiry", "plasmidPath", "plasmid-path",
    "storageTemp", "storage_temp", "freezeThawCount", "freeze_thaw_count",
  ]);
  return hasInventoryField || (inventoryKinds.has(looseKind) && hasAnyKey(fm, ["id", "name", "title", "status", "state"]));
}

function looksLikeAssemblyLevel(fm: Record<string, unknown>, looseKind: string): boolean {
  const assemblyKinds = new Set(["assembly-level", "assembly", "moclo-level", "golden-gate-level"]);
  const hasAssemblyField = hasAnyKey(fm, [
    "assembly-level", "assemblyLevel", "assembly-system", "assemblySystem", "accepted-fusion-sites", "acceptedFusionSites",
    "assembly-grammar", "assemblyGrammar", "level-scope", "levelScope", "level-slots", "levelSlots",
    "part-roles", "partRoles", "entry-parts", "entryParts", "output-parts", "outputParts",
    "domestication-rules", "domesticationRules", "output-molecule-type", "outputMoleculeType",
  ]);
  return hasAssemblyField || (assemblyKinds.has(looseKind) && hasAnyKey(fm, ["id", "name", "title", "level", "system", "status", "state"]));
}

function looksLikePart(fm: Record<string, unknown>, looseKind: string): boolean {
  const partKinds = new Set(["part", "dna-part", "genetic-part", "basic-part", "composite-part", "transcriptional-unit"]);
  const hasPartField = hasAnyKey(fm, [
    "part-id", "partId", "part-status", "partStatus", "part-role", "partRole", "part-level", "partLevel",
    "assembly-system", "assemblySystem", "assembly-grammar", "assemblyGrammar", "level-slot", "levelSlot", "part-family", "partFamily", "part-module", "partModule",
    "fusion-sites", "fusionSites", "domestication-status", "domesticationStatus", "sequence-hash", "sequenceHash",
    "source-part", "sourcePart", "inventory-stocks", "inventoryStocks", "inventory-placeholders", "inventoryPlaceholders",
  ]);
  return hasPartField || (partKinds.has(looseKind) && hasAnyKey(fm, ["id", "name", "title", "sequence", "role", "level", "status", "state"]));
}

function looksLikePrimer(fm: Record<string, unknown>, looseKind: string): boolean {
  if (looseKind === "primer" || looseKind === "oligo") return hasAnyKey(fm, ["sequence", "target-plasmid", "targetPlasmid"]);
  const sequence = asString(fm.sequence);
  return !!sequence && /^[ACGTRYSWKMBDHVN\s-]+$/i.test(sequence) && hasAnyKey(fm, ["target-plasmid", "targetPlasmid", "tm", "gc", "purpose"]);
}

function relationshipCount(fm: Record<string, unknown>): number {
  let count = 0;
  for (const key of [
    "molbio-parent-notes",
    "parents",
    "parent-parts",
    "parent-levels",
    "input-parts",
    "molbio-child-notes",
    "children",
    "child-parts",
    "child-levels",
    "output-assemblies",
    "source-links",
    "sourceLinks",
    "sources",
    "references",
    "source-part",
    "sourcePart",
    "source-plasmid",
    "sourcePlasmid",
    "source-note",
    "sourceNote",
    "source",
    "entry-parts",
    "entryParts",
    "output-parts",
    "outputParts",
    "outputs",
    "inventory-stocks",
    "inventoryStocks",
    "inventory-links",
    "inventoryLinks",
    "target-plasmid",
    "targetPlasmid",
    "plasmid-path",
    "plasmidPath",
    "plasmid",
  ]) {
    count += listCount(fm[key]);
  }
  return count;
}

function listCount(value: unknown): number {
  if (Array.isArray(value)) return value.filter((item) => item !== undefined && item !== null && item !== "").length;
  if (typeof value === "string" && value.trim()) return 1;
  return 0;
}

function reviewBadges(fm: Record<string, unknown>, schema: MolBioObjectSchema): string[] {
  if (schema.key === "plasmid") {
    return effectivePlasmidReviewBadges(fm, {
      hasSequence: typeof fm["molbio-has-sequence"] === "boolean"
        ? fm["molbio-has-sequence"]
        : undefined,
      verificationStatus: effectiveDirectVerification(fm),
      featureCount: numberValue(fm["molbio-features"]),
    });
  }
  if (Object.prototype.hasOwnProperty.call(fm, "molbio-review-badges")) {
    const explicit = fm["molbio-review-badges"];
    if (Array.isArray(explicit)) return explicit.filter((item): item is string => typeof item === "string");
    return typeof explicit === "string" && explicit.trim() ? [explicit.trim()] : [];
  }
  const out: string[] = [];
  const status = normalize(asString(fm["molbio-status"]) ?? asString(fm["part-status"]) ?? asString(fm.status));
  const curation = normalize(asString(fm["curation-status"]) ?? asString(fm["molbio-curation-status"]) ?? asString(fm["molbio-review-status"]));
  const verification = normalize(effectiveDirectVerification(fm, ""));
  if (status === "review" || status === "needs-review") out.push("review");
  if (curation === "draft" || curation === "unreviewed" || curation === "needs-review") out.push(`curation:${curation}`);
  if (verification && verification !== "verified") out.push(`verification:${verification}`);
  for (const info of schema.fields) if (info.required && firstValue(fm, [info.key, ...(info.aliases ?? [])]) === undefined) out.push(`missing:${info.key}`);
  return [...new Set(out)].sort();
}

function identityStatus(fm: Record<string, unknown>, schema: MolBioObjectSchema): string {
  if (schema.fields.some((info) => info.required && firstValue(fm, [info.key, ...(info.aliases ?? [])]) === undefined)) return "missing-required";
  if (!asString(fm["molbio_id"])) return "missing-id";
  return "identified";
}

function defaultPatch(info: MolBioSchemaField, schema: MolBioObjectSchema, path: string): Record<string, MolBioFrontmatterInputValue> | undefined {
  if (info.key === "molbio-kind") return { "molbio-kind": schema.notebookKind };
  if (info.key === "molbio-research-kind" && schema.researchKind) return { "molbio-research-kind": schema.researchKind };
  if (info.key === "molbio-schema-version") return { "molbio-schema-version": schema.version };
  if (info.key === "molbio_id") return { "molbio_id": stableMolBioObjectId(schema.key, path) };
  return undefined;
}

function graphRoleFor(schema: MolBioObjectSchema): string | undefined {
  if (schema.key === "part") return "part";
  if (schema.key === "assembly-level") return "assembly-level";
  if (schema.key === "primer") return "primer";
  return undefined;
}

function rank(severity: MolBioSchemaRepairSeverity): number {
  return severity === "error" ? 0 : severity === "warning" ? 1 : 2;
}

function dropUndefined(input: Record<string, MolBioFrontmatterInputValue | undefined>): Record<string, MolBioFrontmatterInputValue> {
  return Object.fromEntries(Object.entries(input).filter((entry): entry is [string, MolBioFrontmatterInputValue] => entry[1] !== undefined));
}
