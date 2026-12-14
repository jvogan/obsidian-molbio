import { MOLBIO_PRIMARY_ID_FIELD } from "../addons/gbrain/src/molbio-identity.mjs";
/**
 * notebook-research.ts - Pure ELN/research-object helpers.
 *
 * This module intentionally avoids Obsidian APIs and external dependencies.
 * It gives agents and UI surfaces one typed vocabulary for articles,
 * artifacts, materials, samples, protocols, experiments, projects, datasets,
 * results, and cross-ELN links.
 */

import {
  buildPlainMolBioNotebookMarkdown,
  createMolBioNotebookDocument,
  type MolBioFrontmatterInputValue,
} from "./notebook-schema";
import { buildMolBioBasesProjection } from "./notebook-bases-metadata";
import { neutralizeSpreadsheetFormula } from "./plasmid/feature-table-csv";
import { portableIdentityKey, sanitizePortablePathSegment } from "./portable-path";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDate } from "./util/local-date.ts";
import { formatFrontmatterNoteReferences, type NoteReferenceFormatOptions } from "./note-references";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { molbioFolder } from "./molbio-folders.ts";

import {
  RAW_RESEARCH_PRIVACY_FRONTMATTER_KEYS,
  normalizeResearchFrontmatterKey,
} from "../addons/gbrain/src/notebook-privacy.mjs";
export {
  RESEARCH_PRIVACY_FRONTMATTER_KEYS,
  normalizeResearchFrontmatterKey,
  isResearchFrontmatterPrivate,
} from "../addons/gbrain/src/notebook-privacy.mjs";

export const MOLBIO_RESEARCH_SCHEMA_VERSION = "molbio.research.v1";

/** Frontmatter keys owned by the research-object builder. Arbitrary caller
 * metadata must not be able to replace an id, kind, schema, lifecycle state,
 * or a derived projection field and leave the typed object out of sync with
 * the note it serialized. */
const RAW_RESERVED_RESEARCH_FRONTMATTER_KEYS = [
  "type",
  "molbio-kind",
  "molbio-research-kind",
  "research_object_type",
  "research-object-type",
  "researchobjecttype",
  "molbio-research-schema",
  "molbio-notebook-schema",
  "molbio-schema",
  "molbio-schema-version",
  "molbio_id",
  "molbio-id",
  "id",
  "kind",
  "molbio-status",
  "status",
  "state",
  "title",
  "name",
  "project",
  "source",
  "created",
  "created-at",
  "created_at",
  "updated",
  "updated-at",
  "updated_at",
  "doi",
  "citekey",
  "tags",
  "identifiers",
  "citation",
  "artifacts",
  "links",
  "modules",
  "molbio-node-role",
  "molbio-node-state",
  "molbio-review-badges",
  "molbio-curation-state",
  "molbio-evidence-count",
  "molbio-lineage-depth",
  // Repair policy markers/aliases are managed by graph/database repair tools.
  "repair-stub",
  "repair_stub",
  "repairStub",
  "repairstub",
  "molbio-repair-stub",
  "molbio-repair_stub",
  "molbioRepairStub",
  "repair-status",
  "repair_status",
  "repairStatus",
  "molbio-repair-status",
  "molbio-repair_status",
  "molbioRepairStatus",
  // Privacy markers are interpreted by export and review flows.
  ...RAW_RESEARCH_PRIVACY_FRONTMATTER_KEYS,
  // Source/provenance aliases are consumed by graph and review projections.
  "source-note",
  "source_note",
  "sourceNote",
  "source-plasmid",
  "source_plasmid",
  "sourcePlasmid",
  "source-part",
  "source_part",
  "sourcePart",
  "source-links",
  "source_links",
  "sourceLinks",
  "source-url",
  "source_url",
  "sourceUrl",
  "molbio-source-note",
  "molbio_source_note",
  "molbioSourceNote",
  "molbio-source-plasmid",
  "molbio_source_plasmid",
  "molbioSourcePlasmid",
  "molbio-source-part",
  "molbio_source_part",
  "molbioSourcePart",
  "molbio-source-links",
  "molbio_source_links",
  "molbioSourceLinks",
  "molbio-source-url",
  "molbio_source_url",
  "molbioSourceUrl",
];

export const RESERVED_RESEARCH_FRONTMATTER_KEYS: ReadonlySet<string> = new Set([
  ...RAW_RESERVED_RESEARCH_FRONTMATTER_KEYS,
  ...RAW_RESERVED_RESEARCH_FRONTMATTER_KEYS.map(normalizeResearchFrontmatterKey),
]);

export type ResearchNoteKind =
  | "article"
  | "artifact"
  | "material"
  | "sample"
  | "protocol"
  | "experiment"
  | "project"
  | "dataset"
  | "result"
  | "eln-sync";

export const RESEARCH_NOTE_KINDS: readonly ResearchNoteKind[] = [
  "article",
  "artifact",
  "material",
  "sample",
  "protocol",
  "experiment",
  "project",
  "dataset",
  "result",
  "eln-sync",
];

/** Privacy is part of the research-object type, not an untyped metadata hint. */
export const RESEARCH_SENSITIVITY_VALUES = [
  "public",
  "private",
  "restricted",
  "confidential",
] as const;
export type ResearchSensitivity = typeof RESEARCH_SENSITIVITY_VALUES[number];

export type ResearchArtifactKind =
  | "pdf"
  | "image"
  | "sequencing-trace"
  | "genbank"
  | "fasta"
  | "alignment"
  | "tree"
  | "snapgene"
  | "structure"
  | "spreadsheet"
  | "table"
  | "archive"
  | "notebook"
  | "text"
  | "data"
  | "other";

export interface ResearchPerson {
  given?: string;
  family?: string;
  name?: string;
  orcid?: string;
}

export interface ResearchIdentifier {
  scheme: "doi" | "pmid" | "pmcid" | "orcid" | "url" | "accession" | "local" | "other";
  value: string;
}

export interface ResearchArtifact {
  id?: string;
  name: string;
  path?: string;
  filename?: string;
  mimeType?: string;
  kind?: ResearchArtifactKind;
  sizeBytes?: number;
  checksum?: string;
  description?: string;
  identifiers?: ResearchIdentifier[];
  /** Explicit artifact sensitivity; a non-public value implies private. */
  sensitivity?: ResearchSensitivity;
  /** Convenience privacy flag for legacy artifact records. */
  private?: boolean;
  /** Relationship of a package-generated artifact to the research entry. */
  relationshipToEntry?: "linked" | "derived-from";
  /** Source note revision required before a generated artifact can be written. */
  generatedFrom?: { path: string; revision: string };
  /** Complete, byte-derived registration evidence.  This is intentionally
   * part of the persisted artifact record rather than an untrusted caller
   * hint, so later exports can tell which source revision was scanned. */
  scanEvidence?: Record<string, unknown>;
}

export interface ResearchCitation {
  title: string;
  doi?: string;
  url?: string;
  year?: number;
  journal?: string;
  volume?: string;
  issue?: string;
  pages?: string;
  authors?: ResearchPerson[];
  citekey?: string;
  identifiers?: ResearchIdentifier[];
}

export interface ResearchObjectLink {
  relation: string;
  target: string;
  label?: string;
}

export interface ResearchObjectExportMetadata {
  objectType?: string;
  relationshipToEntry?: "linked" | "derived-from";
  location?: Partial<Record<"freezer" | "shelf" | "box" | "well" | "notes", string>>;
  primerRecords?: Array<{
    id: string;
    name: string;
    sequence: string;
    tm?: number;
    gc?: number;
    purpose?: string;
  }>;
}

export interface ResearchObject {
  kind: ResearchNoteKind;
  title: string;
  id?: string;
  summary?: string;
  createdAt?: string;
  updatedAt?: string;
  status?: string;
  /** Explicit privacy state used by creation, review, and export gates. */
  sensitivity?: ResearchSensitivity;
  /** Convenience flag; non-public sensitivity always implies private. */
  private?: boolean;
  tags?: string[];
  project?: string;
  source?: string;
  doi?: string;
  citekey?: string;
  citation?: ResearchCitation;
  identifiers?: ResearchIdentifier[];
  artifacts?: ResearchArtifact[];
  links?: ResearchObjectLink[];
  modules?: string[];
  metadata?: Record<string, MolBioFrontmatterInputValue>;
  body?: string;
  /** Export-only typed facts; these are not written into source frontmatter. */
  exportMetadata?: ResearchObjectExportMetadata;
}

export interface ResearchArtifactClassification {
  kind: ResearchArtifactKind;
  extension: string;
  mimeType: string;
  confidence: "high" | "medium" | "low";
}

export interface ResearchNoteBuildResult {
  title: string;
  suggestedPath: string;
  frontmatter: Record<string, MolBioFrontmatterInputValue>;
  markdown: string;
}

export interface ResearchObjectCreationInput extends Omit<ResearchObject, "createdAt" | "updatedAt" | "sensitivity" | "private"> {
  createdAt?: string;
  updatedAt?: string;
  sensitivity?: ResearchSensitivity | string;
  private?: boolean;
}

export interface RoCrateBuildInput {
  root: ResearchObject;
  objects?: ResearchObject[];
  artifacts?: ResearchArtifact[];
  baseId?: string;
  datePublished?: string;
  /** Whether already-resolved private records may be represented in the crate. */
  includePrivate?: boolean;
  /**
   * Plugin version recorded as `version` on the `#software-molbio`
   * SoftwareApplication entity. RO-Crate exports need
   * provenance metadata for ELN compliance. Falls back to `"unknown"` when
   * the caller cannot resolve a plugin manifest (e.g. tests, the pure
   * `buildNotebookExportPlan` helper invoked without an Obsidian app).
   */
  pluginVersion?: string;
  /**
   * Resolved package folder basename (after any `-2` collision suffix from
   * `findUnusedFolder`). When the modal writes a
   * package to `MolBio/Exports/MyExport-2`, the embedded
   * `ro-crate-metadata.json` would otherwise keep the original title in both
   * the root `@id` and `name`, leaving a folder-vs-manifest mismatch.
   * When provided, this overrides the root entity's `name` and seeds the
   * `@id` so the metadata stays in lockstep with the on-disk folder.
   */
  rootFolderName?: string;
}

export interface RoCrateJsonLd {
  "@context": "https://w3id.org/ro/crate/1.1/context";
  "@graph": Array<Record<string, unknown>>;
}

export interface ElabftwCsvRow {
  title: string;
  category: string;
  date: string;
  tags: string;
  body: string;
  metadata: string;
  source: string;
  doi: string;
  citekey: string;
  links: string;
  artifacts: string;
}

const EXTENSION_KIND: Record<string, ResearchArtifactKind> = {
  ".ab1": "sequencing-trace",
  ".abi": "sequencing-trace",
  ".scf": "sequencing-trace",
  ".gb": "genbank",
  ".gbk": "genbank",
  ".gbff": "genbank",
  ".fa": "fasta",
  ".fas": "fasta",
  ".fasta": "fasta",
  ".fna": "fasta",
  ".aln": "alignment",
  ".sto": "alignment",
  ".stockholm": "alignment",
  ".nwk": "tree",
  ".newick": "tree",
  ".tree": "tree",
  ".dna": "snapgene",
  ".pdb": "structure",
  ".cif": "structure",
  ".mmcif": "structure",
  ".pdf": "pdf",
  ".png": "image",
  ".jpg": "image",
  ".jpeg": "image",
  ".tif": "image",
  ".tiff": "image",
  ".svg": "image",
  ".csv": "table",
  ".tsv": "table",
  ".xlsx": "spreadsheet",
  ".xls": "spreadsheet",
  ".ods": "spreadsheet",
  ".ipynb": "notebook",
  ".md": "text",
  ".txt": "text",
  ".json": "data",
  ".canvas": "data",
  ".xml": "data",
  ".zip": "archive",
  ".tar": "archive",
  ".gz": "archive",
};

export function isResearchNoteKind(value: unknown): value is ResearchNoteKind {
  return typeof value === "string" && (RESEARCH_NOTE_KINDS as readonly string[]).includes(value);
}

export function normalizeDoi(value: string | undefined | null): string {
  if (value == null) return "";
  const compact = value
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "")
    .replace(/^doi:\s*/i, "")
    .replace(/\s+/g, "");
  const match = compact.match(/(10\.\d{4,9}\/[-._;()/:A-Z0-9]+)$/i);
  return (match ? match[1] : compact).toLowerCase();
}

export function deriveCitekey(citation: ResearchCitation | ResearchObject): string {
  const source = "citation" in citation && citation.citation ? citation.citation : undefined;
  const title = source?.title ?? citation.title;
  const author = firstAuthorKey(source?.authors ?? ("authors" in citation ? citation.authors : undefined));
  const yearValue = source?.year ?? ("year" in citation ? citation.year : undefined);
  const year = typeof yearValue === "number" && Number.isFinite(yearValue) ? String(yearValue) : "undated";
  const titleWord = firstTitleWord(title);
  return [author || "anon", year, titleWord].filter((part) => part.length > 0).join("").toLowerCase();
}

export function classifyArtifact(filename: string, mimeType = ""): ResearchArtifactClassification {
  const cleanMime = mimeType.trim().toLowerCase();
  const extension = fileExtension(filename);
  const byExtension = EXTENSION_KIND[extension];
  const byMime = kindFromMime(cleanMime);
  const kind = byExtension === "text" && byMime && byMime !== "text" ? byMime : byExtension ?? byMime ?? "other";
  const confidence = byExtension && byMime && byExtension !== byMime
    ? "medium"
    : byExtension || byMime
      ? "high"
      : "low";
  return {
    kind,
    extension,
    mimeType: cleanMime,
    confidence,
  };
}

export function normalizeResearchObject(input: ResearchObject): ResearchObject {
  const citation = input.citation ? normalizeCitation(input.citation) : undefined;
  const doi = normalizeDoi(input.doi ?? citation?.doi);
  const citekey = input.citekey?.trim() || (citation ? deriveCitekey(citation) : undefined);
  const requestedSensitivity = normalizeResearchSensitivity(input.sensitivity);
  const sensitivity = input.private === true
    ? (requestedSensitivity && requestedSensitivity !== "public" ? requestedSensitivity : "private")
    : requestedSensitivity;
  const isPrivate = input.private === true || (sensitivity != null && sensitivity !== "public");
  const normalized: ResearchObject = {
    ...input,
    kind: isResearchNoteKind(input.kind) ? input.kind : "artifact",
    title: cleanText(input.title) || "Untitled research object",
    summary: cleanText(input.summary ?? ""),
    doi: doi || undefined,
    citekey,
    citation,
    tags: uniqueStrings(input.tags ?? []),
    modules: uniqueStrings(input.modules ?? []),
    identifiers: normalizeIdentifiers(input.identifiers ?? []),
    artifacts: (input.artifacts ?? []).map(normalizeResearchArtifact),
    links: (input.links ?? []).map(normalizeLink).filter((link) => link.relation && link.target),
  };
  if (sensitivity !== undefined) normalized.sensitivity = sensitivity;
  if (isPrivate || input.private === false) normalized.private = isPrivate;
  return normalized;
}

/**
 * Convert a captured YAML `citation` value into the canonical typed citation
 * shape used by research objects and RO-Crate export. Frontmatter is an
 * untrusted boundary: ignore malformed scalar/object fields, but preserve
 * every well-formed author (including same-display-name authors with distinct
 * ORCIDs) so downstream Person identity remains lossless.
 */
export function researchCitationFromFrontmatter(value: unknown): ResearchCitation | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const authors = Array.isArray(raw.authors)
    ? raw.authors.flatMap((author) => researchPersonFromFrontmatter(author))
    : [];
  const title = frontmatterString(raw.title);
  const doi = frontmatterString(raw.doi);
  const url = frontmatterString(raw.url);
  const year = typeof raw.year === "number" && Number.isFinite(raw.year) ? raw.year : undefined;
  const journal = frontmatterString(raw.journal);
  const volume = frontmatterString(raw.volume);
  const issue = frontmatterString(raw.issue);
  const pages = frontmatterString(raw.pages);
  const citekey = frontmatterString(raw.citekey);
  const identifiers = safeResearchIdentifiers(raw.identifiers);
  // Check the captured fields before normalization. `normalizeCitation`
  // derives a fallback citekey, so using its output for this decision would
  // turn an empty or wholly malformed YAML object into `anonundated`.
  if (!title && !doi && !url && year === undefined && !journal && !volume && !issue && !pages
    && authors.length === 0 && !citekey && identifiers.length === 0) {
    return undefined;
  }
  const citation = normalizeCitation({
    title: title ?? "",
    doi,
    url,
    year,
    journal,
    volume,
    issue,
    pages,
    authors,
    citekey,
    identifiers,
  });
  return citation;
}

/** Adapter seam for a complete captured frontmatter record. Keeping this
 * pure lets export regressions begin at the same boundary as the modal rather
 * than constructing an already-normalized ResearchObject. */
export function researchCitationFromCapturedFrontmatter(
  frontmatter: Record<string, unknown> | undefined,
): ResearchCitation | undefined {
  return researchCitationFromFrontmatter(frontmatter?.citation);
}

function researchPersonFromFrontmatter(value: unknown): ResearchPerson[] {
  if (typeof value === "string") {
    const name = value.trim();
    return name ? [{ name }] : [];
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const raw = value as Record<string, unknown>;
  const person: ResearchPerson = {
    given: frontmatterString(raw.given),
    family: frontmatterString(raw.family),
    name: frontmatterString(raw.name),
    orcid: normalizeOrcidForRoCrate(frontmatterString(raw.orcid)),
  };
  return person.given || person.family || person.name || person.orcid ? [person] : [];
}

function frontmatterString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Normalize user-facing sensitivity labels without accepting arbitrary
 * strings into the typed research-object model. */
export function normalizeResearchSensitivity(value: ResearchSensitivity | string | undefined): ResearchSensitivity | undefined {
  if (typeof value !== "string") return undefined;
  const clean = value.trim().toLowerCase();
  if ((RESEARCH_SENSITIVITY_VALUES as readonly string[]).includes(clean)) return clean as ResearchSensitivity;
  throw new Error(`Invalid research sensitivity "${value}". Expected one of: ${RESEARCH_SENSITIVITY_VALUES.join(", ")}.`);
}

export function isResearchObjectPrivate(object: Pick<ResearchObject, "private" | "sensitivity">): boolean {
  const sensitivity = typeof object.sensitivity === "string" ? object.sensitivity.trim().toLowerCase() : "";
  return object.private === true || (sensitivity.length > 0 && sensitivity !== "public");
}

/**
 * Shared privacy predicate for artifact export edges. Sensitivity is
 * restrictive by default: any non-public value remains private even when a
 * legacy record omitted the convenience `private` flag.
 */
export function isResearchArtifactPrivate(
  artifact: Pick<ResearchArtifact, "private" | "sensitivity">,
): boolean {
  const sensitivity = typeof artifact.sensitivity === "string" ? artifact.sensitivity.trim().toLowerCase() : "";
  return artifact.private === true || (sensitivity.length > 0 && sensitivity !== "public");
}

/**
 * Create a typed research object with canonical timestamps and privacy state.
 * `private: true` is normalized to `sensitivity: "private"`; callers cannot
 * create an object whose privacy flag and sensitivity disagree.
 */
export function createResearchObject(input: ResearchObjectCreationInput): ResearchObject {
  if (!input || typeof input !== "object") throw new Error("Research object input is required.");
  if (!isResearchNoteKind(input.kind)) throw new Error(`Invalid research object kind "${String(input.kind)}".`);
  if (typeof input.title !== "string" || input.title.trim().length === 0) throw new Error("Research object title is required.");
  const createdAt = input.createdAt?.trim() || new Date().toISOString();
  const requestedSensitivity = normalizeResearchSensitivity(input.sensitivity);
  const sensitivity = input.private === true
    ? (requestedSensitivity && requestedSensitivity !== "public" ? requestedSensitivity : "private")
    : requestedSensitivity;
  return normalizeResearchObject({
    ...input,
    createdAt,
    updatedAt: input.updatedAt?.trim() || createdAt,
    sensitivity,
    private: input.private === true || sensitivity != null && sensitivity !== "public",
  });
}

export function buildResearchObjectFrontmatter(input: ResearchObject, options: NoteReferenceFormatOptions = {}): Record<string, MolBioFrontmatterInputValue> {
  const object = normalizeResearchObject(input);
  const metadata = dropUndefined(object.metadata ?? {});
  const collisions = Object.keys(metadata).filter((key) => RESERVED_RESEARCH_FRONTMATTER_KEYS.has(normalizeResearchFrontmatterKey(key)));
  if (collisions.length > 0) {
    throw new Error(
      `Research-object metadata cannot override managed frontmatter key${collisions.length === 1 ? "" : "s"}: ${collisions.join(", ")}. ` +
      "Place arbitrary values under a namespaced metadata object instead.",
    );
  }
  const identifiers = [...(object.identifiers ?? [])];
  if (object.doi) identifiers.unshift({ scheme: "doi", value: object.doi });
  if (object.citation?.url) identifiers.push({ scheme: "url", value: object.citation.url });

  return formatFrontmatterNoteReferences(dropUndefined({
    type: "molbio-research-object",
    "molbio-kind": notebookKindForResearchObject(object.kind),
    "molbio-research-kind": object.kind,
    ...buildMolBioBasesProjection({
      kind: notebookKindForResearchObject(object.kind),
      researchKind: object.kind,
      status: object.status,
      evidenceCount: (object.artifacts?.length ?? 0) + (object.links?.length ?? 0),
      lineageDepth: (object.links?.length ?? 0) > 0 ? 1 : 0,
    }),
    "molbio-research-schema": MOLBIO_RESEARCH_SCHEMA_VERSION,
    [MOLBIO_PRIMARY_ID_FIELD]: object.id,
    "molbio-status": object.status,
    "molbio-sensitivity": object.sensitivity,
    "molbio-private": object.private === true ? true : undefined,
    title: object.title,
    project: object.project,
    source: object.source,
    created: object.createdAt ? localDate(object.createdAt) : undefined,
    updated: object.updatedAt ? localDate(object.updatedAt) : undefined,
    doi: object.doi,
    citekey: object.citekey,
    tags: standardResearchTags(object),
    identifiers: identifiers.length > 0 ? dedupeIdentifiers(identifiers) : undefined,
    citation: object.citation as Record<string, unknown> | undefined,
    artifacts: object.artifacts && object.artifacts.length > 0 ? object.artifacts : undefined,
    links: object.links && object.links.length > 0 ? object.links : undefined,
    modules: object.modules && object.modules.length > 0 ? object.modules : undefined,
    ...metadata,
  }), options);
}

/**
 * A research note and where to save it: in `folder`, which a writer takes
 * from the folder layout for its vault, else in MolBio/Research.
 */
export function buildResearchObjectNote(input: ResearchObject, options: NoteReferenceFormatOptions & { folder?: string } = {}): ResearchNoteBuildResult {
  const object = normalizeResearchObject(input);
  const createdAt = object.createdAt ?? new Date().toISOString();
  const frontmatter = buildResearchObjectFrontmatter({ ...object, createdAt }, options);
  const cells = [
    { kind: "markdown" as const, title: "Summary", body: object.summary || "" },
    { kind: "markdown" as const, title: "Links", body: renderLinks(object) },
    { kind: "table" as const, title: "Artifacts", language: "tsv", body: renderArtifactsTsv(object.artifacts ?? []) },
  ];
  if (object.body && object.body.trim().length > 0) {
    cells.push({ kind: "markdown" as const, title: "Notes", body: object.body.trim() });
  }
  const notebook = createMolBioNotebookDocument({
    title: object.title,
    summary: object.summary ?? "",
    source: object.source ?? "MolBio research object",
    createdAt,
    frontmatter,
    cells,
  });

  return {
    title: object.title,
    suggestedPath: `${options.folder ?? molbioFolder("Research")}/${safeFileName(object.title)}.md`,
    frontmatter,
    markdown: buildPlainMolBioNotebookMarkdown(notebook, ["molbio-notebook-schema", "created_at"]),
  };
}

export function buildRoCrateJsonLd(input: RoCrateBuildInput): RoCrateJsonLd {
  const includePrivate = input.includePrivate === true;
  const normalizeCrateObject = (object: ResearchObject): ResearchObject => {
    const normalized = normalizeResearchObject(object);
    if (includePrivate || !normalized.artifacts?.some((artifact) => isResearchArtifactPrivate(artifact))) return normalized;
    return {
      ...normalized,
      artifacts: normalized.artifacts.filter((artifact) => !isResearchArtifactPrivate(artifact)),
    };
  };
  const root = normalizeCrateObject(input.root);
  const objects = [root, ...(input.objects ?? []).map(normalizeCrateObject)];
  const artifacts = [...(input.artifacts ?? []), ...objects.flatMap((object) => object.artifacts ?? [])]
    .map(normalizeResearchArtifact)
    .filter((artifact) => includePrivate || !isResearchArtifactPrivate(artifact));
  const baseId = portableCrateBaseId(input.baseId);
  // When the caller threads in the resolved package folder
  // basename (after any `-2` collision suffix), use it as both the root
  // `@id` filename hint and the visible `name` so the metadata stays in
  // lockstep with the on-disk folder. Falls back to
  // title-based naming when no folder name is provided (pure tests,
  // standalone CSV/zip callers, etc.).
  const rootFolderName = input.rootFolderName?.trim();
  const portableRootName = rootFolderName
    ? sanitizePortablePathSegment(portablePath(rootFolderName).split("/").pop() ?? rootFolderName, {
      fallback: "ResearchObject",
    })
    : "";
  const rootName = portableRootName || sanitizePortablePathSegment(root.title, {
    fallback: "ResearchObject",
  });
  const rootId = rootFolderName
    ? roCrateIdFromFolder(root, baseId, rootFolderName)
    : roCrateId(root, baseId);

  // Emit provenance metadata for ELN compliance. Preserve
  // authorship on every exported research object, not only on the package
  // root. Person identity is keyed by ORCID when present, otherwise by a
  // stable hash of structured name fields; a display name is presentation
  // data, never the identity key.
  const authorPersonsByObject = new Map<ResearchObject, Array<Record<string, unknown>>>();
  const authorPersons: Array<Record<string, unknown>> = [];
  const seenAuthorIds = new Set<string>();
  for (const object of objects) {
    const persons = collectRoCrateAuthors(object);
    authorPersonsByObject.set(object, persons);
    for (const person of persons) {
      const id = String(person["@id"] ?? "");
      if (!id || seenAuthorIds.has(id)) continue;
      seenAuthorIds.add(id);
      authorPersons.push(person);
    }
  }
  const rootAuthorPersons = authorPersonsByObject.get(root) ?? [];
  const pluginVersion = input.pluginVersion?.trim() || "unknown";
  const rootDateCreated = root.createdAt ?? new Date().toISOString();
  const objectIds = objects.slice(1).map((object) => roCrateId(object, baseId));
  const primerRecordEntities = objects.flatMap((object) => (object.exportMetadata?.primerRecords ?? []).map((record) => ({
    object,
    record,
    id: `#primer-${portableFragment(`${object.id ?? object.title}-${record.id}`)}`,
  })));
  const entityIds = new Set<string>();
  addUniquePortableId(entityIds, "ro-crate-metadata.json", "RO-Crate entity");
  addUniquePortableId(entityIds, rootId, "RO-Crate entity");
  for (const person of authorPersons) {
    addUniquePortableId(entityIds, String(person["@id"] ?? ""), "RO-Crate entity");
  }
  addUniquePortableId(entityIds, "#software-molbio", "RO-Crate entity");
  for (const objectId of objectIds) addUniquePortableId(entityIds, objectId, "RO-Crate entity");
  for (const record of primerRecordEntities) addUniquePortableId(entityIds, record.id, "RO-Crate primer entity");
  const artifactIds = artifacts.map((artifact) => {
    const candidate = artifactCrateId(artifact, baseId);
    // `ro-crate-metadata.json` is a reserved descriptor name.  The package
    // materializer already gives an artifact with that source path a `-2`
    // suffix; keep the JSON-LD identifier in lockstep with that portable
    // destination instead of emitting duplicate @id nodes.
    if (candidate === "ro-crate-metadata.json" && entityIds.has(portableIdentityKey(candidate))) {
      const adjusted = uniquifyCratePath(candidate, entityIds);
      addUniquePortableId(entityIds, adjusted, "RO-Crate entity");
      return adjusted;
    }
    addUniquePortableId(entityIds, candidate, "RO-Crate entity");
    return candidate;
  });

  const graph: Array<Record<string, unknown>> = [
    {
      "@id": "ro-crate-metadata.json",
      "@type": "CreativeWork",
      "about": { "@id": rootId },
      "conformsTo": { "@id": "https://w3id.org/ro/crate/1.1" },
      "datePublished": input.datePublished ?? root.createdAt ?? new Date().toISOString(),
    },
    {
      "@id": rootId,
      "@type": roCrateType(root.kind),
      "name": rootName,
      "description": root.summary ?? "",
      "keywords": root.tags ?? [],
      "identifier": identifiersForCrate(root),
      "dateCreated": rootDateCreated,
      "author": rootAuthorPersons.length > 0
        ? rootAuthorPersons.map((person) => ({ "@id": person["@id"] as string }))
        : undefined,
      "creator": { "@id": "#software-molbio" },
      "publisher": { "@id": "#software-molbio" },
      "conformsTo": { "@id": "https://w3id.org/ro/crate/1.1" },
      "hasPart": [
        ...objectIds.map((id) => ({ "@id": id })),
        ...primerRecordEntities.map((record) => ({ "@id": record.id })),
        ...artifactIds.map((id) => ({ "@id": id })),
      ],
    },
    ...authorPersons,
    {
      "@id": "#software-molbio",
      "@type": "SoftwareApplication",
      "name": "Obsidian MolBio Plugin",
      "version": pluginVersion,
      "url": "https://github.com/jvogan/obsidian-molbio",
    },
  ];

  for (const object of objects.slice(1)) {
    const objectAuthorPersons = authorPersonsByObject.get(object) ?? [];
    graph.push({
      "@id": roCrateId(object, baseId),
      "@type": roCrateType(object.kind),
      "name": object.title,
      "description": object.summary ?? "",
      "identifier": identifiersForCrate(object),
      "author": objectAuthorPersons.length > 0
        ? objectAuthorPersons.map((person) => ({ "@id": person["@id"] as string }))
        : undefined,
      "isPartOf": { "@id": rootId },
      "additionalProperty": roCrateExportProperties(object.exportMetadata),
    });
  }
  for (const { id, record } of primerRecordEntities) {
    graph.push({
      "@id": id,
      "@type": "BioChemEntity",
      "name": record.name,
      "additionalProperty": roCratePrimerProperties(record),
      "isPartOf": { "@id": rootId },
    });
  }
  for (const [index, artifact] of artifacts.entries()) {
    graph.push({
      "@id": artifactIds[index],
      "@type": artifact.kind === "pdf" ? "ScholarlyArticle" : "File",
      "name": artifact.name,
      "encodingFormat": artifact.mimeType || undefined,
      "description": artifact.description ?? "",
      "contentSize": artifact.sizeBytes,
      "sha256": artifact.checksum,
      "additionalProperty": [
        { "@type": "PropertyValue", name: "MolBio object type", value: artifact.kind ?? "artifact" },
        ...(artifact.relationshipToEntry ? [{
          "@type": "PropertyValue",
          "name": "Relationship to entry",
          "value": artifact.relationshipToEntry === "derived-from" ? "derived from" : "linked",
        }] : []),
        ...(artifact.generatedFrom ? [{
          "@type": "PropertyValue",
          "name": "Generated from",
          value: artifact.generatedFrom.path,
        }] : []),
      ],
    });
  }
  const prunedGraph = pruneUndefinedFromGraph(graph);
  assertUniqueGraphIds(prunedGraph);
  return {
    "@context": "https://w3id.org/ro/crate/1.1/context",
    "@graph": prunedGraph,
  };
}

function roCrateExportProperties(metadata: ResearchObjectExportMetadata | undefined): Array<Record<string, unknown>> | undefined {
  if (!metadata) return undefined;
  const properties: Array<Record<string, unknown>> = [];
  if (metadata.objectType) {
    properties.push({ "@type": "PropertyValue", name: "MolBio object type", value: metadata.objectType });
  }
  if (metadata.relationshipToEntry) {
    properties.push({
      "@type": "PropertyValue",
      name: "Relationship to entry",
      value: metadata.relationshipToEntry === "derived-from" ? "derived from" : "linked",
    });
  }
  for (const key of ["freezer", "shelf", "box", "well", "notes"] as const) {
    const value = metadata.location?.[key];
    if (typeof value === "string" && value.trim()) {
      properties.push({ "@type": "PropertyValue", name: `Location ${key}`, value: value.trim() });
    }
  }
  return properties.length > 0 ? properties : undefined;
}

function roCratePrimerProperties(record: NonNullable<ResearchObjectExportMetadata["primerRecords"]>[number]): Array<Record<string, unknown>> {
  const properties: Array<Record<string, unknown>> = [
    { "@type": "PropertyValue", name: "MolBio object type", value: "primer" },
    { "@type": "PropertyValue", name: "Relationship to entry", value: "linked" },
    { "@type": "PropertyValue", name: "Sequence", value: record.sequence },
  ];
  if (record.purpose) properties.push({ "@type": "PropertyValue", name: "Purpose", value: record.purpose });
  if (typeof record.tm === "number" && Number.isFinite(record.tm)) properties.push({ "@type": "PropertyValue", name: "Tm (°C)", value: record.tm });
  if (typeof record.gc === "number" && Number.isFinite(record.gc)) properties.push({ "@type": "PropertyValue", name: "GC (%)", value: record.gc });
  return properties;
}

/** Rebind the root entity to its collision-safe package folder without rebuilding object metadata. */
export function bindRoCrateRootFolderName(
  crate: RoCrateJsonLd,
  rootInput: ResearchObject,
  folderName: string,
  baseId = "./",
): RoCrateJsonLd {
  const root = normalizeResearchObject(rootInput);
  const normalizedBaseId = portableCrateBaseId(baseId);
  const oldRootId = roCrateId(root, normalizedBaseId);
  const newRootId = roCrateIdFromFolder(root, normalizedBaseId, folderName);
  const rootName = sanitizePortablePathSegment(
    portablePath(folderName).split("/").pop() ?? folderName,
    { fallback: "ResearchObject" },
  );
  let reboundRoot = false;
  const graph = crate["@graph"].map((entity) => {
    if (entity["@id"] === oldRootId) {
      reboundRoot = true;
      return { ...entity, "@id": newRootId, name: rootName };
    }
    const about = entity.about;
    if (about && typeof about === "object" && !Array.isArray(about)
      && (about as Record<string, unknown>)["@id"] === oldRootId) {
      return { ...entity, about: { ...(about as Record<string, unknown>), "@id": newRootId } };
    }
    const isPartOf = entity.isPartOf;
    if (isPartOf && typeof isPartOf === "object" && !Array.isArray(isPartOf)
      && (isPartOf as Record<string, unknown>)["@id"] === oldRootId) {
      return { ...entity, isPartOf: { ...(isPartOf as Record<string, unknown>), "@id": newRootId } };
    }
    return entity;
  });
  if (!reboundRoot) throw new Error("RO-Crate root entity could not be rebound to the reserved package folder.");
  assertUniqueGraphIds(graph);
  return { ...crate, "@graph": graph };
}

/**
 * Collect the unique author Person entities for one RO-Crate research object.
 * Pulls from citation.authors (the canonical authorship source).
 * ORCID is the preferred identity; otherwise the ID is derived from a stable
 * structured hash so same-display-name contributors do not collapse.
 */
function collectRoCrateAuthors(object: ResearchObject): Array<Record<string, unknown>> {
  const persons = object.citation?.authors ?? [];
  const seen = new Set<string>();
  const out: Array<Record<string, unknown>> = [];
  for (const person of persons) {
    const orcid = normalizeOrcidForRoCrate(person.orcid);
    const name = personDisplayName(person) || (orcid ? `ORCID ${orcid}` : "");
    if (!name && !orcid) continue;
    const id = orcid
      ? `#person-orcid-${orcid}`
      : `#person-hash-${stableStructuredPersonHash(person)}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const entity: Record<string, unknown> = {
      "@id": id,
      "@type": "Person",
      "name": name,
    };
    if (person.given) entity.givenName = person.given;
    if (person.family) entity.familyName = person.family;
    if (orcid) entity.identifier = `https://orcid.org/${orcid}`;
    out.push(entity);
  }
  return out;
}

function personDisplayName(person: ResearchPerson): string {
  if (person.name && person.name.trim().length > 0) return person.name.trim();
  const family = (person.family ?? "").trim();
  const given = (person.given ?? "").trim();
  if (family && given) return `${given} ${family}`;
  return family || given;
}

function normalizeOrcidForRoCrate(value: string | undefined): string | undefined {
  const candidate = (value ?? "")
    .trim()
    .replace(/^https?:\/\/(?:www\.)?orcid\.org\//i, "")
    .replace(/^orcid:\s*/i, "")
    .trim()
    .toUpperCase();
  if (!/^\d{4}-\d{4}-\d{4}-[\dX]{4}$/.test(candidate)) return undefined;
  const compact = candidate.replace(/-/g, "");
  let total = 0;
  for (const digit of compact.slice(0, 15)) total = (total + Number(digit)) * 2;
  const remainder = (12 - (total % 11)) % 11;
  const checkDigit = remainder === 10 ? "X" : String(remainder);
  return checkDigit === compact[15] ? candidate : undefined;
}

function stableStructuredPersonHash(person: ResearchPerson): string {
  // Hash the structured fields, not the rendered display name. FNV-1a over
  // UTF-16 code units is deterministic in the plugin and avoids introducing
  // a Node-only crypto dependency into the bundled Obsidian code.
  const structured = JSON.stringify({
    given: (person.given ?? "").trim(),
    family: (person.family ?? "").trim(),
    name: (person.name ?? "").trim(),
    orcid: (person.orcid ?? "").trim(),
  });
  let hash = 14695981039346656037n;
  for (let index = 0; index < structured.length; index += 1) {
    hash ^= BigInt(structured.charCodeAt(index));
    hash = BigInt.asUintN(64, hash * 1099511628211n);
  }
  return hash.toString(16).padStart(16, "0");
}

export function researchObjectToElabftwCsvRow(input: ResearchObject): ElabftwCsvRow {
  const object = normalizeResearchObject(input);
  return {
    title: object.title,
    category: object.kind,
    date: object.createdAt ? localDate(object.createdAt) : object.updatedAt ? localDate(object.updatedAt) : "",
    tags: (object.tags ?? []).join("|"),
    body: object.body ?? object.summary ?? "",
    metadata: JSON.stringify(buildResearchObjectFrontmatter(object)),
    source: object.source ?? "",
    doi: object.doi ?? "",
    citekey: object.citekey ?? "",
    links: JSON.stringify(object.links ?? []),
    artifacts: JSON.stringify(object.artifacts ?? []),
  };
}

export function buildElabftwCsv(rows: ResearchObject[]): string {
  const header: Array<keyof ElabftwCsvRow> = [
    "title",
    "category",
    "date",
    "tags",
    "body",
    "metadata",
    "source",
    "doi",
    "citekey",
    "links",
    "artifacts",
  ];
  const csvRows = rows.map((row) => researchObjectToElabftwCsvRow(row));
  return [
    header.join(","),
    ...csvRows.map((row) => header.map((key) => csvEscape(row[key])).join(",")),
  ].join("\n");
}

function normalizeCitation(input: ResearchCitation): ResearchCitation {
  const doi = normalizeDoi(input.doi);
  const authors = (input.authors ?? []).map(normalizePerson).filter((person) => person.name || person.family || person.given || person.orcid);
  const citation: ResearchCitation = {
    title: cleanText(input.title),
    doi: doi || undefined,
    url: input.url?.trim() || undefined,
    year: typeof input.year === "number" && Number.isFinite(input.year) ? input.year : undefined,
    journal: cleanText(input.journal ?? "") || undefined,
    volume: cleanText(input.volume ?? "") || undefined,
    issue: cleanText(input.issue ?? "") || undefined,
    pages: cleanText(input.pages ?? "") || undefined,
    authors,
    identifiers: normalizeIdentifiers(safeResearchIdentifiers(input.identifiers)),
  };
  return {
    ...citation,
    citekey: input.citekey?.trim() || deriveCitekey(citation),
  };
}

export function normalizeResearchArtifact(input: ResearchArtifact): ResearchArtifact {
  const source = input && typeof input === "object" ? input as Partial<ResearchArtifact> : {};
  const filenameSource = typeof source.filename === "string"
    ? source.filename
    : typeof source.path === "string"
      ? source.path
      : typeof source.name === "string"
        ? source.name
        : "";
  const filename = typeof source.filename === "string" && source.filename.trim()
    ? source.filename.trim()
    : fileBasename(filenameSource);
  const mimeType = typeof source.mimeType === "string" ? source.mimeType.trim().toLowerCase() : "";
  const classification = classifyArtifact(filenameSource, mimeType);
  const normalized: ResearchArtifact = {
    name: cleanText(typeof source.name === "string" ? source.name : "") || fileBasename(filenameSource) || "Untitled artifact",
    filename: filename || undefined,
    mimeType: mimeType || classification.mimeType || undefined,
    kind: isResearchArtifactKind(source.kind) ? source.kind : classification.kind,
    identifiers: normalizeIdentifiers(safeResearchIdentifiers(source.identifiers)),
  };
  if (typeof source.id === "string" && source.id.trim()) normalized.id = source.id.trim();
  if (typeof source.path === "string" && source.path.trim()) normalized.path = source.path.trim();
  if (typeof source.sizeBytes === "number" && Number.isFinite(source.sizeBytes) && source.sizeBytes >= 0) {
    normalized.sizeBytes = source.sizeBytes;
  }
  if (typeof source.checksum === "string" && source.checksum.trim()) normalized.checksum = source.checksum.trim();
  if (typeof source.description === "string" && source.description.trim()) normalized.description = source.description.trim();
  const sensitivity = normalizeResearchSensitivity(source.sensitivity);
  if (sensitivity !== undefined) normalized.sensitivity = sensitivity;
  if (source.private === true || sensitivity !== undefined && sensitivity !== "public") normalized.private = true;
  else if (source.private === false) normalized.private = false;
  if (source.scanEvidence && typeof source.scanEvidence === "object" && !Array.isArray(source.scanEvidence)) {
    normalized.scanEvidence = JSON.parse(JSON.stringify(source.scanEvidence)) as Record<string, unknown>;
  }
  if (source.relationshipToEntry === "linked" || source.relationshipToEntry === "derived-from") {
    normalized.relationshipToEntry = source.relationshipToEntry;
  }
  if (source.generatedFrom && typeof source.generatedFrom.path === "string" && typeof source.generatedFrom.revision === "string") {
    normalized.generatedFrom = {
      path: source.generatedFrom.path,
      revision: source.generatedFrom.revision,
    };
  }
  return normalized;
}

function isResearchArtifactKind(value: unknown): value is ResearchArtifactKind {
  return typeof value === "string" && [
    "pdf", "image", "sequencing-trace", "genbank", "fasta", "alignment", "tree", "snapgene",
    "structure", "spreadsheet", "table", "archive", "notebook", "text", "data", "other",
  ].includes(value);
}

function safeResearchIdentifiers(value: unknown): ResearchIdentifier[] {
  if (!Array.isArray(value)) return [];
  const schemes = new Set<ResearchIdentifier["scheme"]>(["doi", "pmid", "pmcid", "orcid", "url", "accession", "local", "other"]);
  return value.filter((item): item is ResearchIdentifier => {
    if (!item || typeof item !== "object") return false;
    const candidate = item as Partial<ResearchIdentifier>;
    return schemes.has(candidate.scheme as ResearchIdentifier["scheme"]) && typeof candidate.value === "string";
  });
}

function normalizePerson(input: ResearchPerson): ResearchPerson {
  const name = cleanText(input.name ?? [input.given, input.family].filter(Boolean).join(" "));
  return {
    given: cleanText(input.given ?? "") || undefined,
    family: cleanText(input.family ?? "") || undefined,
    name: name || undefined,
    orcid: normalizeOrcidForRoCrate(input.orcid),
  };
}

function normalizeIdentifiers(input: ResearchIdentifier[]): ResearchIdentifier[] {
  return dedupeIdentifiers(input.map((identifier) => ({
    scheme: identifier.scheme,
    value: identifier.scheme === "doi" ? normalizeDoi(identifier.value) : identifier.value.trim(),
  })).filter((identifier) => identifier.value.length > 0));
}

function normalizeLink(input: ResearchObjectLink): ResearchObjectLink {
  return {
    relation: cleanText(input.relation).toLowerCase(),
    target: cleanText(input.target),
    label: cleanText(input.label ?? "") || undefined,
  };
}

function standardResearchTags(object: ResearchObject): string[] {
  return uniqueStrings(["molbio", "research", object.kind, ...(object.tags ?? [])]);
}

function notebookKindForResearchObject(_kind: ResearchNoteKind): string {
  return "other";
}

function firstAuthorKey(authors: ResearchPerson[] | undefined): string {
  const first = authors?.[0];
  const value = first?.family ?? first?.name ?? "";
  return slugPart(value);
}

function firstTitleWord(title: string): string {
  const stopWords = new Set(["a", "an", "and", "for", "from", "in", "of", "on", "the", "to", "with"]);
  for (const word of title.split(/\s+/)) {
    const clean = slugPart(word);
    if (clean && !stopWords.has(clean)) return clean;
  }
  return "";
}

function slugPart(value: string): string {
  // Unicode-safe slug: keep letters/numbers from any script (Cyrillic, Greek,
  // CJK, etc.) instead of stripping to ASCII. Diacritics are still removed
  // via NFKD + combining-mark filter. A title like "\u0411\u0430\u043a\u0442\u0435\u0440\u0438\u043e\u0444\u0430\u0433 \u03bb" would
  // collapse to "" (and lose the whole filename) in an ASCII-only slug; here
  // it round-trips.
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .toLowerCase();
}

function kindFromMime(mimeType: string): ResearchArtifactKind | undefined {
  if (!mimeType) return undefined;
  if (mimeType === "application/pdf") return "pdf";
  if (mimeType.startsWith("image/")) return "image";
  if (mimeType.includes("spreadsheet") || mimeType.includes("excel")) return "spreadsheet";
  if (mimeType === "text/csv" || mimeType === "text/tab-separated-values") return "table";
  if (mimeType === "application/json" || mimeType.endsWith("+json")) return "data";
  if (mimeType.startsWith("text/")) return "text";
  if (mimeType.includes("zip") || mimeType.includes("gzip") || mimeType.includes("tar")) return "archive";
  return undefined;
}

function fileExtension(filename: string): string {
  const clean = filename.split(/[?#]/)[0].trim().toLowerCase();
  const index = clean.lastIndexOf(".");
  return index >= 0 ? clean.slice(index) : "";
}

function fileBasename(filename: string): string {
  return filename.split(/[\\/]/).pop()?.split(/[?#]/)[0] ?? "";
}

function renderLinks(object: ResearchObject): string {
  const links = object.links ?? [];
  if (links.length === 0) return "- Related note:";
  return links.map((link) => `- ${link.relation}: ${link.label ? `${link.label} ` : ""}${link.target}`).join("\n");
}

function renderArtifactsTsv(artifacts: ResearchArtifact[]): string {
  if (artifacts.length === 0) return "Name\tKind\tPath\tDescription";
  return [
    "Name\tKind\tPath\tDescription",
    ...artifacts.map((artifact) => [
      artifact.name,
      artifact.kind ?? classifyArtifact(artifact.filename ?? artifact.path ?? artifact.name, artifact.mimeType).kind,
      artifact.path ?? artifact.filename ?? "",
      artifact.description ?? "",
    ].map(tsvCell).join("\t")),
  ].join("\n");
}

function tsvCell(value: string): string {
  return value.replace(/\t/g, " ").replace(/\r?\n/g, " ");
}

function roCrateId(object: ResearchObject, baseId: string): string {
  return object.id ? `#${portableFragment(object.id)}` : `${baseId}${portableFileName(object.title)}.md`;
}

function addUniquePortableId(seen: Set<string>, id: string, label: string): void {
  const clean = id.trim();
  if (!clean) throw new Error(`${label} is missing an @id.`);
  const key = portableIdentityKey(clean);
  if (seen.has(key)) throw new Error(`${label} portable ID collision: ${clean}`);
  seen.add(key);
}

function uniquifyCratePath(path: string, seen: Set<string>): string {
  const dot = path.lastIndexOf(".");
  const stem = dot > 0 ? path.slice(0, dot) : path;
  const extension = dot > 0 ? path.slice(dot) : "";
  for (let index = 2; index < 10_000; index++) {
    const candidate = `${stem}-${index}${extension}`;
    if (!seen.has(portableIdentityKey(candidate))) return candidate;
  }
  throw new Error(`Unable to allocate a unique portable RO-Crate ID for ${path}.`);
}

function assertUniqueGraphIds(graph: Array<Record<string, unknown>>): void {
  const seen = new Set<string>();
  for (const node of graph) {
    const id = typeof node["@id"] === "string" ? node["@id"] : "";
    if (!id) throw new Error("RO-Crate graph entity is missing an @id.");
    addUniquePortableId(seen, id, "RO-Crate graph entity");
  }
}

/**
 * Derive the root entity `@id` from the resolved on-disk
 * folder basename so the manifest stays aligned with the folder Obsidian
 * actually created (including any `-2` collision suffix). Honours an
 * explicit `object.id` first because that's still the canonical identity
 * if the caller pinned one; otherwise drops the `.md` extension since the
 * folder itself is the root dataset.
 */
function roCrateIdFromFolder(object: ResearchObject, baseId: string, folderName: string): string {
  if (object.id) return `#${portableFragment(object.id)}`;
  const cleanFolder = sanitizePortablePathSegment(
    portablePath(folderName).replace(/\/+$/g, "").split("/").pop() ?? folderName,
    { fallback: "ResearchObject" },
  );
  // The root entity is the containing package folder, not a note. Appending
  // `.md` here made the manifest identify a file that did not exist.
  return `${baseId}${cleanFolder}`;
}

function artifactCrateId(artifact: ResearchArtifact, baseId: string): string {
  if (artifact.path) return joinCratePath(baseId, portablePath(artifact.path));
  if (artifact.id) return `#${portableFragment(artifact.id)}`;
  // Preserve the historical `./name` spelling for filename-only artifacts;
  // path-backed artifacts use the normalized bare package-relative form.
  const fallback = portablePath(artifact.filename ?? safeFileName(artifact.name));
  return `${baseId}${fallback}`.replace(/\/+/g, "/") || "./artifact";
}

/** Join a package-relative base and path without manufacturing a leading
 * `./`. RO-Crate accepts both forms; the bare form preserves the historical
 * artifact IDs while still remaining package-relative and portable. */
function joinCratePath(baseId: string, path: string): string {
  const cleanPath = path.replace(/^\/+/, "");
  if (baseId === "./") return cleanPath || "artifact";
  return `${baseId}${cleanPath}`.replace(/\/+/g, "/").replace(/\/$/, "") || "artifact";
}

function roCrateType(kind: ResearchNoteKind): string {
  switch (kind) {
    case "article":
      return "ScholarlyArticle";
    case "dataset":
      return "Dataset";
    case "protocol":
      return "HowTo";
    case "project":
      return "Project";
    case "material":
    case "sample":
      return "BioSample";
    case "experiment":
    case "result":
      return "CreativeWork";
    case "artifact":
    case "eln-sync":
    default:
      return "CreativeWork";
  }
}

function identifiersForCrate(object: ResearchObject): string[] {
  const identifiers = [...(object.identifiers ?? [])];
  if (object.doi) identifiers.unshift({ scheme: "doi", value: object.doi });
  if (object.citekey) identifiers.push({ scheme: "local", value: object.citekey });
  return dedupeIdentifiers(identifiers).map((identifier) => `${identifier.scheme}:${identifier.value}`);
}

function dedupeIdentifiers(input: ResearchIdentifier[]): ResearchIdentifier[] {
  const seen = new Set<string>();
  const out: ResearchIdentifier[] = [];
  for (const identifier of input) {
    const key = `${identifier.scheme}:${identifier.value.toLowerCase()}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(identifier);
    }
  }
  return out;
}

function pruneUndefinedFromGraph(graph: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return graph.map((node) => {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      if (value !== undefined) Object.defineProperty(out, key, { value, writable: true, enumerable: true, configurable: true });
    }
    return out;
  });
}

function csvEscape(value: string): string {
  const safe = neutralizeSpreadsheetFormula(value);
  if (!/[",\n\r]/.test(safe)) return safe;
  return `"${safe.replace(/"/g, "\"\"")}"`;
}

function safeFileName(title: string): string {
  return sanitizePortablePathSegment(cleanText(title), { fallback: "Untitled research object" });
}

/** Return a package-relative, portable base prefix. Never preserve an
 * absolute path, drive letter, URL scheme, or `..` traversal segment in an
 * exported RO-Crate identifier. */
function portableCrateBaseId(value: string | undefined): string {
  const raw = cleanText(value ?? "").replace(/\\/g, "/");
  // A caller-provided absolute/URL base is not portable package metadata;
  // discard it instead of turning `/Users/alice/...` into a leaked relative
  // path under the crate.
  const clean = /^\/+/.test(raw) || /^[A-Za-z]:\//.test(raw) || /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)
    ? ""
    : portablePath(raw);
  return clean ? `${clean.replace(/\/+$/g, "")}/` : "./";
}

function portablePath(value: string): string {
  let clean = cleanText(value).replace(/\\/g, "/");
  const isAbsolute = /^\/+/.test(clean) || /^[A-Za-z]:\//.test(clean) || /^[a-z][a-z0-9+.-]*:\/\//i.test(clean);
  if (isAbsolute) {
    // Absolute source paths are external to the package. Keep only the
    // portable basename; do not encode machine usernames or vault roots.
    clean = clean.split("/").filter(Boolean).pop() ?? "";
  }
  const out: string[] = [];
  for (const rawSegment of clean.split("/")) {
    if (!rawSegment || rawSegment === ".") continue;
    if (rawSegment === "..") continue;
    const segment = portableSegment(rawSegment);
    if (segment) out.push(segment);
  }
  return out.join("/");
}

function portableFileName(value: string): string {
  const path = portablePath(safeFileName(value));
  const basename = path.split("/").pop() ?? "Untitled research object";
  return basename || "Untitled research object";
}

function portableFragment(value: string): string {
  return cleanText(value)
    .replace(/[\\/]+/g, "-")
    .replace(/\.\.+/g, "-")
    .replace(/[^A-Za-z0-9._~-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    || "entity";
}

function portableSegment(value: string): string {
  return sanitizePortablePathSegment(value, { fallback: "" });
}

function cleanText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function uniqueStrings(input: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of input) {
    const clean = cleanText(value);
    const key = clean.toLowerCase();
    if (clean && !seen.has(key)) {
      seen.add(key);
      out.push(clean);
    }
  }
  return out;
}

function dropUndefined(input: Record<string, MolBioFrontmatterInputValue | undefined>): Record<string, MolBioFrontmatterInputValue> {
  const out: Record<string, MolBioFrontmatterInputValue> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}
