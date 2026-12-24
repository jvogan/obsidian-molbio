/**
 * Team memory (GBrain): adapt vault notes for the GBrain projection and
 * describe the result in plain language for the in-app preview.
 *
 * The projection rules live in `addons/gbrain/src/projection.mjs` and the
 * output-folder rules in `addons/gbrain/src/projection-writer.mjs`; the CLI
 * uses the same two modules, so a projection written from Obsidian matches
 * one written by `molbio-gbrain project --apply` for the same vault. Nothing
 * here runs `gbrain` or touches the network.
 */
import { noteReferencePath } from "./note-references";
import {teamInventoryAcceptedProjection} from "./team-inventory-access";
import { canonicalInventoryStockList } from "./notebook-inventory-import";
import type { App, TFile } from "obsidian";
import { readCloningNoteMetadata } from "./cloning-note-metadata";
import { MOLBIO_ID_FIELDS, MOLBIO_PRIMARY_ID_FIELD, molbioIdValue, readMolBioId } from "../addons/gbrain/src/molbio-identity.mjs";
import { computeVaultRevision, type VaultRevision } from "./vault-revision";
import { safeProcessFrontMatter } from "./util/frontmatter-safe";
import { stableMolBioObjectId } from "./molbio-schema-registry";
import type { NotebookExportPlan, NotebookExportNoteFact } from "./notebook-export-plan";
import type { NotebookExportPrivacyDecision, NotebookExportReferenceOmission } from "./notebook-export-privacy";
import { existsSync, readdirSync, realpathSync, statSync } from "fs";
import { homedir } from "os";
import { isAbsolute, join } from "path";
import {
  gbrainRelationReferences,
  buildGBrainProjection,
  withGBrainPublicSequenceWhitelist,
  buildGBrainProjectionAsync,
  buildGBrainSetupPlan,
  PRIVATE_CONTENT_SKIP_REASON,
  UNREADABLE_NOTE_SKIP_REASON,
  shellQuote,
} from "../addons/gbrain/src/projection.mjs";
import {
  GBRAIN_PROJECTION_MANIFEST,
  isProjectionRecoveryArtifactName,
  canonicalOutputPath,
  outputVaultOverlap,
  writeProjection,
} from "../addons/gbrain/src/projection-writer.mjs";
import { isManagedExportPath } from "./notebook-export-root";
import { parseSourceFrontmatter, sourceFrontmatterAliasedValues } from "./util/source-frontmatter";

export type TeamMemoryProfile = "coordination" | "knowledge";
export const TEAM_MEMORY_PROFILES: readonly TeamMemoryProfile[] = ["coordination", "knowledge"];

/** Settings fields the Team memory modal reads and writes on the plugin. */
export interface TeamMemorySettings {
  gbrainOutputFolder: string;
  gbrainProfile: TeamMemoryProfile;
  gbrainIncludeExports: boolean;
  gbrainIncludeSequences?: boolean;
  gbrainLastProjection?: TeamMemoryLastProjection;
  /** The addons/gbrain folder of a repository clone; the plugin never reads it. */
  gbrainAddonFolder?: string;
  /** The reviewed local connection JSON; the plugin never reads it. */
  gbrainConnectionFile?: string;
}

export interface TeamMemoryLastProjection {
  /** ISO timestamp of the finished write. */
  at: string;
  pages: number;
  profile: TeamMemoryProfile;
  output: string;
}

export interface TeamMemoryProjectionOptions {
  profile: TeamMemoryProfile;
  includeExports: boolean;
  /** Inventory journals and transactions need an explicit opt-in. */
  includeInventoryHistory?: boolean;
  includeSequences?: boolean;
  /** Undefined means all eligible notes; an empty list means no notes. */
  scopePaths?: readonly string[];
  shareScope?: TeamMemoryShareScope;
}

export interface GBrainRecordInput {
  sourcePath: string;
  frontmatter: Record<string, unknown>;
  body: string;
  /** Exact captured source, used only when indexing private evidence. */
  sourceText?: string;
  /** Explicit per-vault public provenance, built with Share's shared rule. */
  publicSequenceWhitelist?: import("./notebook-export-privacy").NotebookExportPublicSequenceWhitelist;
  /** The synthetic private marker must not hide the unreadable YAML. */
  unreadableFrontmatter?: boolean;
  managedExport: boolean;
  /** Metadata-cache destinations rebound to source-backed IDs, never guessed from prose. */
  resolvedReferences?: Record<string, string>;
  /** Values under a YAML anchor or alias, by frontmatter key. A reference rewrite skips them. */
  aliasedValues?: Record<string, string[]>;
  /** Strong full-note revision, captured with the parsed body. */
  revision?: VaultRevision;
}

export interface GBrainProjectionPage {
  sourcePath: string;
  relativePath: string;
  slug: string;
  pageType: string;
  kind: string;
  title: string;
  markdown: string;
  contentHash: string;
  omittedFields: string[];
  redactions: string[];
}

export interface GBrainProjection {
  schemaVersion: string;
  packName: string;
  profile: TeamMemoryProfile;
  visibility: string;
  pages: GBrainProjectionPage[];
  skipped: Array<{ sourcePath: string; reason: string }>;
  warnings: string[];
  stats: {
    inputRecords: number;
    projectedPages: number;
    skippedRecords: number;
    privateNameSkips: number;
    privateContentSkips: number;
    redactions: number;
    omittedFields: number;
    byType: Record<string, number>;
  };
}

interface GBrainSetupPlan {
  sourceId: string;
  projectionPath: string;
  commands: Array<{ id: string; mutates: boolean; mayUseProviders: boolean; argv: string[]; shell: string }>;
}

// projection.mjs is plain JavaScript; give its two entry points the shapes
// this module relies on.
const projectRecords = buildGBrainProjection as unknown as (
  records: GBrainRecordInput[],
  options: TeamMemoryProjectionOptions & { visibility: string; vaultPaths?: readonly string[]; vaultRoots?: readonly string[] },
) => GBrainProjection;
const projectRecordsAsync = buildGBrainProjectionAsync as unknown as (
  records: GBrainRecordInput[],
  options: TeamMemoryProjectionOptions & { visibility: string; vaultPaths?: readonly string[]; vaultRoots?: readonly string[] },
  controls: { signal?: AbortSignal; onProgress?: (completed: number, total: number) => void },
) => Promise<GBrainProjection>;
const buildSetupPlan = buildGBrainSetupPlan as unknown as (
  input: { projectionPath: string; helperPath?: string; connectionPath?: string; exampleQuery?: string },
) => GBrainSetupPlan;

// ── Reading the vault ───────────────────────────────────────────────────────

/** The part of the vault the adapter reads. `teamMemorySourceFromApp` builds it from Obsidian. */
export interface TeamMemoryVaultSource {
  /** Vault-relative paths of Markdown notes. */
  markdownPaths: string[];
  /** Vault-relative paths of every file, used to find export packages. */
  allPaths: string[];
  vaultRoots?: readonly string[];
  /** The note's text, or a hold when the note may not be published from either version. */
  read(path: string): Promise<string | TeamMemoryHeldRead>;
  assertStable?():Promise<void>;
  resolveLinkpath?(linkpath: string, sourcePath: string): string | null;
}

/** A stock note whose vault file differs from its accepted version; neither copy is read into the projection. */
export interface TeamMemoryHeldRead {
  held: string;
  revision: VaultRevision;
}

export const TEAM_MEMORY_HELD_REASON = "Changed since its last accepted version; review the change in Team inventory first";
/** A stock note in a team vault with no accepted copy, for example one copied or renamed outside the app. */
export const TEAM_MEMORY_UNREGISTERED_REASON = "Not yet in the team record; register it in Team inventory first";

export interface TeamMemoryCollection {
  records: GBrainRecordInput[];
  /** Notes whose frontmatter could not be parsed. They are projected as private. */
  unreadable: Set<string>;
  /** Held notes and why. They are projected as private with no content. */
  held?: Map<string, string>;
  allPaths?: string[];
  vaultRoots?: readonly string[];
}

export function teamMemorySourceFromApp(app: App): TeamMemoryVaultSource {
  const files = app.vault.getMarkdownFiles();
  const base = teamMemoryVaultBasePath(app);
  const vaultRoots = base ? [base] : [];
  if (base) {
    try { vaultRoots.push(realpathSync(base)); } catch { /* Keep the path the app opened. */ }
  }
  const byPath = new Map<string, TFile>(files.map((file) => [file.path, file]));
  let accepted:ReturnType<typeof teamInventoryAcceptedProjection>|undefined;
  const snapshot=()=>accepted??=teamInventoryAcceptedProjection(app.vault);
  return {
    markdownPaths: files.map((file) => file.path),
    allPaths: app.vault.getFiles().map((file) => file.path),
    vaultRoots,
    resolveLinkpath: typeof app.metadataCache?.getFirstLinkpathDest === "function"
      ? (reference, sourcePath) => {
        const file = byPath.get(sourcePath);
        // Only use an entry for this exact current reference. Cached Properties
        // values are never authoritative for identity, privacy or note contents.
        const cached = file ? app.metadataCache.getFileCache?.(file)?.frontmatterLinks
          ?.find(link => link.original === reference) : undefined;
        const linkpath = (cached?.link ?? reference).trim().replace(/^\[\[/, "").replace(/\]\]$/, "").split(/[|#]/, 1)[0];
        return noteReferencePath(linkpath, app, sourcePath) || null;
      }
      : undefined,
    read: async (path) => {
      const approved=await snapshot();
      const file = byPath.get(path);
      if (!file) throw new Error(`Note not found: ${path}`);
      const head = approved?.heads.find((candidate) => candidate.path === path);
      const source = await (app.vault.read ? app.vault.read(file) : app.vault.cachedRead(file));
      if (head) {
        // The accepted copy is published only while the vault file still matches it.
        // A file marked private, or changed in any other way, holds the note.
        const revision = computeVaultRevision(source);
        return revision === head.revision ? head.source : { held: TEAM_MEMORY_HELD_REASON, revision };
      }
      const artifact=approved?.artifactHeads.find(head=>head.path===path);
      if(artifact?.stockList!==undefined && canonicalInventoryStockList(path,source)!==artifact.stockList)return {held:TEAM_MEMORY_HELD_REASON,revision:computeVaultRevision(source)};
      if(artifact && artifact.stockList===undefined && computeVaultRevision(source)!==artifact.revision)throw new Error("Accepted inventory evidence changed during projection; compare it before publishing.");
      if (approved && !artifact && [parseSourceFrontmatter(source).frontmatter?.["molbio-kind"]].flat()
        .some(kind => typeof kind === "string" && kind.trim().toLowerCase() === "inventory")) {
        return { held: TEAM_MEMORY_UNREGISTERED_REASON, revision: computeVaultRevision(source) };
      }
      return source;
    },
    assertStable:async()=>{const before=await snapshot();if(before && (await teamInventoryAcceptedProjection(app.vault))?.ledgerRevision!==before.ledgerRevision)throw new Error("Accepted team inventory changed during projection; refresh the preview.");},
  };
}

/** Absolute path of the vault folder, or null when the vault has no folder on disk. */
export function teamMemoryVaultBasePath(app: App): string | null {
  const adapter = app.vault.adapter as { getBasePath?: () => string };
  const base = typeof adapter?.getBasePath === "function" ? adapter.getBasePath() : "";
  return base ? base : null;
}

const FRONTMATTER_FENCE = /^\uFEFF?---[ \t]*\r?\n(?:---[ \t]*(?:\r?\n|$)|[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$))/;

/**
 * Read every Markdown note into a projection record.
 *
 * Frontmatter is parsed from the same `cachedRead` text as the body, not
 * taken from the metadata cache: a note marked private a moment ago must not
 * be projected from a stale cache entry. A note whose frontmatter cannot be
 * parsed is passed on as private, so it is left out and references to it are
 * redacted, and it is reported under "Needs attention".
 */
export async function collectTeamMemoryRecords(
  source: TeamMemoryVaultSource,
  onProgress?: (read: number, total: number) => void,
): Promise<TeamMemoryCollection> {
  const exportRoots = exportPackageRoots(source.allPaths);
  const paths = source.markdownPaths
    .filter((path) => !path.split("/").some((segment) => segment.startsWith(".") || segment === "node_modules"))
    .sort((a, b) => a.localeCompare(b));
  const records: GBrainRecordInput[] = [];
  const unreadable = new Set<string>();
  const held = new Map<string, string>();
  for (let index = 0; index < paths.length; index++) {
    const sourcePath = paths[index];
    const read = await source.read(sourcePath);
    if (typeof read !== "string") {
      held.set(sourcePath, read.held);
      const managedExport = isInExportPackage(sourcePath, exportRoots) || isManagedExportPath(sourcePath);
      records.push({ sourcePath, frontmatter: { "molbio-private": true }, body: "", sourceText: "", managedExport, revision: read.revision });
      continue;
    }
    const raw = read;
    const parsed = parseSourceFrontmatter(raw);
    const fence = raw.match(FRONTMATTER_FENCE);
    const body = fence ? raw.slice(fence[0].length) : raw;
    const managedExport = isInExportPackage(sourcePath, exportRoots) || isManagedExportPath(sourcePath);
    if (parsed.present && !parsed.frontmatter) {
      unreadable.add(sourcePath);
      records.push({ sourcePath, frontmatter: { "molbio-private": true }, body, sourceText: raw, unreadableFrontmatter: true, managedExport, revision: computeVaultRevision(raw) });
    } else {
      const aliasedValues = sourceFrontmatterAliasedValues(raw);
      records.push({
        sourcePath, frontmatter: readCloningNoteMetadata(raw, parsed.frontmatter), body, sourceText: raw, managedExport, revision: computeVaultRevision(raw),
        ...(Object.keys(aliasedValues).length ? { aliasedValues } : {}),
      });
    }
    if (onProgress && ((index + 1) % 100 === 0 || index + 1 === paths.length)) {
      onProgress(index + 1, paths.length);
      // Let the modal paint its progress line on large vaults.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }
  if (source.resolveLinkpath) {
    const byPath = new Map(records.map(record => [record.sourcePath, record]));
    for (const record of records) {
      const references = gbrainRelationReferences(record.frontmatter) as string[];
      const resolved: Record<string, string> = Object.create(null);
      for (const reference of references) {
        const path = source.resolveLinkpath(reference, record.sourcePath);
        const target = path ? byPath.get(path) : undefined;
        // Export copies never own identities; unresolved/outside targets stay unresolved.
        if (target && !isTeamMemoryExport(target)) resolved[reference] = teamMemoryRecordId(target) ?? target.sourcePath;
      }
      record.resolvedReferences = resolved;
    }
  }
  await source.assertStable?.();
  return {
    records: withGBrainPublicSequenceWhitelist(records),
    unreadable,
    ...(held.size ? { held } : {}),
    allPaths: [...source.allPaths].sort(),
    vaultRoots: source.vaultRoots?.slice(),
  };
}

/** Folders that hold an export package (`ro-crate-metadata.json`); "" is the vault root. */
function exportPackageRoots(paths: string[]): string[] {
  const roots: string[] = [];
  for (const path of paths) {
    const slash = path.lastIndexOf("/");
    if (path.slice(slash + 1).toLowerCase() !== "ro-crate-metadata.json") continue;
    roots.push(slash < 0 ? "" : path.slice(0, slash));
  }
  return roots;
}

function isInExportPackage(path: string, roots: string[]): boolean {
  return roots.some((root) => root === "" || path.startsWith(`${root}/`));
}

/** Immutable reviewed Share boundary; public copies carry its exact occurrence decisions. */
export interface TeamMemoryShareScope {
  readonly included: readonly Readonly<{ path: string; id: string; revision: string; content: string }>[];
  readonly exclusions: readonly string[];
  readonly withheldOccurrences: readonly Readonly<NotebookExportPrivacyDecision>[];
  readonly privacyDecisions: readonly Readonly<NotebookExportPrivacyDecision>[];
  readonly omissions: readonly Readonly<NotebookExportReferenceOmission>[];
  readonly sourceSnapshot: string;
}

export function teamMemoryCollectionSnapshot(collection: TeamMemoryCollection): string {
  return JSON.stringify({
    paths: collection.allPaths?.slice().sort(),
    sources: collection.records.map(record => [record.sourcePath, record.revision ?? "", JSON.stringify(record.resolvedReferences ?? {})])
      .sort((a, b) => a[0].localeCompare(b[0])),
  });
}

/** Called only after Share has settled its generation and every privacy choice. */
export function createTeamMemoryShareScope(
  plan: NotebookExportPlan,
  inputs: { notes: NotebookExportNoteFact[]; omitPrivateReferences: NotebookExportReferenceOmission[]; includePrivate: boolean },
  decisions: NotebookExportPrivacyDecision[],
  collection: TeamMemoryCollection,
): TeamMemoryShareScope {
  if (plan.failure || inputs.includePrivate) throw new Error("Team memory needs a public Share package. Review it in Share.");
  const byPath = new Map(collection.records.map(record => [record.sourcePath, record]));
  const facts = new Map(inputs.notes.map(note => [note.path, note]));
  const included = plan.manifestEntries.filter(entry => entry.kind === "research-object" || entry.kind === "operation-report").map(entry => {
    const path = entry.sourcePath;
    const fact = path ? facts.get(path) : undefined;
    const revision = entry.revision ?? fact?.revision;
    if (!path || !revision || byPath.get(path)?.revision !== revision) throw new Error("Share sources changed; refresh Share and review again.");
    if ((entry.emittedSourcePath && entry.emittedSourcePath !== path) || typeof entry.content !== "string") {
      throw new Error("Team memory cannot use this Share path. Refresh Share and review a different scope.");
    }
    return Object.freeze({ path, id: entry.id ?? fact?.object.id ?? "", revision, content: entry.content });
  });
  for (const fact of inputs.notes) {
    if (!fact.revision || byPath.get(fact.path)?.revision !== fact.revision) throw new Error("Share sources changed; refresh Share and review again.");
  }
  const includedPaths = new Set(included.map(note => note.path));
  const freezeItems = <T extends object>(items: readonly T[]): readonly Readonly<T>[] => Object.freeze(items.map(item => Object.freeze({ ...item })));
  return Object.freeze({
    included: Object.freeze(included),
    exclusions: Object.freeze(collection.records.filter(record => !includedPaths.has(record.sourcePath)).map(record => record.sourcePath)),
    withheldOccurrences: freezeItems(decisions.filter(decision => decision.decision === "withhold")),
    privacyDecisions: freezeItems(decisions),
    omissions: freezeItems(inputs.omitPrivateReferences),
    sourceSnapshot: teamMemoryCollectionSnapshot(collection),
  });
}

function reviewedShareCollection(collection: TeamMemoryCollection, scope: TeamMemoryShareScope): TeamMemoryCollection {
  if (teamMemoryCollectionSnapshot(collection) !== scope.sourceSnapshot) {
    throw new Error("Share sources changed; refresh Share and review again.");
  }
  const included = new Map(scope.included.map(note => [note.path, note]));
  return { ...collection, records: collection.records.map(record => {
    const note = included.get(record.sourcePath);
    if (!note || collection.held?.has(record.sourcePath)) return record;
    if (record.revision !== note.revision) throw new Error("Share sources changed; refresh Share and review again.");
    const parsed = parseSourceFrontmatter(note.content);
    if (parsed.present && !parsed.frontmatter) throw new Error("Team memory cannot read this Share copy. Refresh Share and review again.");
    const frontmatter = readCloningNoteMetadata(note.content, parsed.frontmatter);
    const sourceId = teamMemoryRecordId(record);
    const reviewedId = readMolBioId(frontmatter);
    if (reviewedId !== sourceId) {
      // Public Share copies remove the hidden provenance block. The reviewed
      // manifest still attests its ID; carry only that ID, never hidden fields
      // or bodies, back into the derived projection.
      if (sourceId && reviewedId === null && !hasTeamMemoryIdentity(frontmatter) && note.id === sourceId) {
        frontmatter[MOLBIO_PRIMARY_ID_FIELD] = sourceId;
      } else {
        throw new Error("Team memory cannot use this Share note's ID. Refresh Share and review again.");
      }
    }
    const fence = note.content.match(FRONTMATTER_FENCE);
    const aliasedValues = sourceFrontmatterAliasedValues(note.content);
    const { aliasedValues: _source, ...rest } = record;
    return { ...rest, frontmatter, body: fence ? note.content.slice(fence[0].length) : note.content,
      ...(Object.keys(aliasedValues).length ? { aliasedValues } : {}) };
  }) };
}

function hasTeamMemoryIdentity(frontmatter: Record<string, unknown>): boolean {
  return MOLBIO_ID_FIELDS.some(key => Object.prototype.hasOwnProperty.call(frontmatter, key));
}

function isTeamMemoryExport(record: GBrainRecordInput): boolean {
  return record.managedExport || isManagedExportPath(record.sourcePath);
}

export function teamMemoryRecordId(record: GBrainRecordInput): string | null {
  return readMolBioId(record.frontmatter);
}

export interface TeamMemoryIdAssignment { readonly path: string; readonly id: string; readonly revision: VaultRevision }

/** Read-only plan; generated IDs are held until the researcher applies these exact rows. */
export function planTeamMemoryMissingIds(collection: TeamMemoryCollection, preview: TeamMemoryPreview): readonly TeamMemoryIdAssignment[] {
  const shared = new Map(preview.projection.pages.map(page => [page.sourcePath, page]));
  return Object.freeze(collection.records.filter(record => shared.has(record.sourcePath)
    && !isTeamMemoryExport(record) && !hasTeamMemoryIdentity(record.frontmatter)).map(record => {
    if (!record.revision) throw new Error("Source revisions unavailable; refresh the preview.");
    return Object.freeze({ path: record.sourcePath, id: stableMolBioObjectId(shared.get(record.sourcePath)!.kind, record.sourcePath), revision: record.revision });
  }));
}

/** Preflight every row before any write, then enforce exact revisions inside each registration. */
export async function applyTeamMemoryMissingIds(app: App, assignments: readonly TeamMemoryIdAssignment[]): Promise<void> {
  const collection = await collectTeamMemoryRecords(teamMemorySourceFromApp(app));
  const records = new Map(collection.records.map(record => [record.sourcePath, record]));
  const ids = new Set<string>();
  for (const record of collection.records) {
    if (isTeamMemoryExport(record)) continue;
    const id = teamMemoryRecordId(record);
    if (!id) continue;
    if (ids.has(id)) throw new Error("Duplicate IDs; repair the records and review again.");
    ids.add(id);
  }
  const paths = new Set<string>();
  for (const assignment of assignments) {
    const record = records.get(assignment.path);
    if (!record || record.revision !== assignment.revision || isTeamMemoryExport(record)
      || hasTeamMemoryIdentity(record.frontmatter)) throw new Error("Source note changed; refresh and review the ID assignments again.");
    if (ids.has(assignment.id) || paths.has(assignment.path)) throw new Error("Duplicate IDs; repair the records and review again.");
    ids.add(assignment.id);
    paths.add(assignment.path);
  }
  // Also refuse IDs that would collide after page-path normalization, before registration.
  const proposed = new Map(assignments.map(assignment => [assignment.path, assignment.id]));
  projectRecords(collection.records.map(record => proposed.has(record.sourcePath)
    ? { ...record, frontmatter: { ...record.frontmatter, "molbio-id": proposed.get(record.sourcePath)! } } : record),
  { profile: "coordination", includeExports: false, includeInventoryHistory: true, visibility: "team" });
  for (const assignment of assignments) {
    const file = app.vault.getAbstractFileByPath(assignment.path) as TFile | null;
    if (!file) throw new Error("Source note moved; refresh and review the ID assignments again.");
    await safeProcessFrontMatter(app, file, frontmatter => {
      if (hasTeamMemoryIdentity(frontmatter)) throw new Error("An ID field is already present; repair it and review again.");
      frontmatter["molbio-id"] = assignment.id;
    }, { expectedRevision: assignment.revision, assertCurrent: () => {
      if (file.path !== assignment.path) throw new Error("Source note moved; refresh and review the ID assignments again.");
    } });
  }
}

// ── Projection and rows ─────────────────────────────────────────────────────

/** "private" and "export" are the two exclusions; "privacy" is a safety skip. */
export type TeamMemoryRowStatus = "shared" | "private" | "export" | "privacy" | "attention" | "other";

export interface TeamMemoryRow {
  sourcePath: string;
  title: string;
  type: string;
  status: TeamMemoryRowStatus;
  statusLabel: string;
  /** Why the note was not shared; empty for shared pages. */
  reason: string;
  /** Problems the researcher can fix: unreadable frontmatter, unresolved links. */
  attention: string[];
  page: GBrainProjectionPage | null;
}

export interface TeamMemoryCounts {
  willShare: number;
  privateExcluded: number;
  exportsExcluded: number;
  skippedForPrivacy: number;
  needsAttention: number;
  otherNotes: number;
}

export interface TeamMemoryPreview {
  profile: TeamMemoryProfile;
  includeExports: boolean;
  /** Undefined means all eligible notes; an empty list means no notes. */
  scopePaths?: readonly string[];
  projection: GBrainProjection;
  rows: TeamMemoryRow[];
  counts: TeamMemoryCounts;
  /** Changes whenever a written projection would differ. */
  fingerprint: string;
}

const STATUS_LABELS: Record<TeamMemoryRowStatus, string> = {
  shared: "Shared",
  private: "Excluded",
  export: "Excluded",
  privacy: "Skipped for privacy",
  attention: "Needs attention",
  other: "Not a MolBio record",
};

const SKIP_REASONS = {
  private: "Marked private",
  export: "Export copy",
  content: PRIVATE_CONTENT_SKIP_REASON,
  other: "Not a MolBio record",
};

const PRIVATE_NAME_REASON = "its name refers to private note ";

export function projectTeamMemory(
  collection: TeamMemoryCollection,
  options: TeamMemoryProjectionOptions,
): TeamMemoryPreview {
  const source = options.shareScope ? reviewedShareCollection(collection, options.shareScope) : collection;
  const scopePaths = options.shareScope ? options.shareScope.included.map(note => note.path) : options.scopePaths;
  const projection = projectRecords(withGBrainPublicSequenceWhitelist(source.records, undefined, scopePaths), {
    profile: options.profile,
    includeExports: options.includeExports,
    includeInventoryHistory: options.includeInventoryHistory === true,
    includeSequences: options.includeSequences === true,
    visibility: "team",
    scopePaths,
    vaultPaths: collection.allPaths,
    vaultRoots: collection.vaultRoots,
  });
  if (options.shareScope && (projection.pages.length !== scopePaths!.length || projection.pages.some(page => !scopePaths!.includes(page.sourcePath)))) {
    throw new Error("Some reviewed notes have no matching page. Refresh Share and review a different selection.");
  }
  return assembleTeamMemoryPreview(collection, { ...options, scopePaths }, projection);
}

export async function projectTeamMemoryAsync(
  collection: TeamMemoryCollection,
  options: TeamMemoryProjectionOptions,
  controls: { signal?: AbortSignal; onProgress?: (completed: number, total: number) => void } = {},
): Promise<TeamMemoryPreview> {
  const source = options.shareScope ? reviewedShareCollection(collection, options.shareScope) : collection;
  const scopePaths = options.shareScope ? options.shareScope.included.map(note => note.path) : options.scopePaths;
  const projection = await projectRecordsAsync(withGBrainPublicSequenceWhitelist(source.records, undefined, scopePaths), {
    profile: options.profile,
    includeExports: options.includeExports,
    includeInventoryHistory: options.includeInventoryHistory === true,
    includeSequences: options.includeSequences === true,
    visibility: "team",
    scopePaths,
    vaultPaths: collection.allPaths,
    vaultRoots: collection.vaultRoots,
  }, controls);
  if (controls.signal?.aborted) throw new DOMException("Projection cancelled", "AbortError");
  if (options.shareScope && (projection.pages.length !== scopePaths!.length || projection.pages.some(page => !scopePaths!.includes(page.sourcePath)))) {
    throw new Error("Some reviewed notes have no matching page. Refresh Share and review a different selection.");
  }
  return assembleTeamMemoryPreview(collection, { ...options, scopePaths }, projection);
}

function assembleTeamMemoryPreview(
  collection: TeamMemoryCollection,
  options: TeamMemoryProjectionOptions,
  projection: GBrainProjection,
): TeamMemoryPreview {
  const recordsByPath = new Map(collection.records.map((record) => [record.sourcePath, record]));
  const unreadableNames = new Set([...collection.unreadable].map((path) => path.split("/").pop()?.replace(/\.md$/i, "") ?? ""));
  const heldNames = new Set([...(collection.held?.keys() ?? [])].map((path) => path.split("/").pop()?.replace(/\.md$/i, "") ?? ""));
  const attentionByPath = pageAttention(projection);
  const rows: TeamMemoryRow[] = [];

  for (const page of projection.pages) {
    const attention = attentionByPath.get(page.sourcePath) ?? [];
    rows.push({
      sourcePath: page.sourcePath,
      title: page.title,
      type: page.kind === "protein" ? "Protein" : pageTypeLabel(page.pageType),
      status: "shared",
      statusLabel: STATUS_LABELS.shared,
      reason: "",
      attention,
      page,
    });
  }
  for (const skip of projection.skipped) {
    if (!skip.sourcePath) continue;
    const record = recordsByPath.get(skip.sourcePath);
    const base = {
      sourcePath: skip.sourcePath,
      title: recordTitle(skip.sourcePath, record?.frontmatter),
      type: recordTypeLabel(record?.frontmatter),
      page: null,
    };
    const heldReason = collection.held?.get(skip.sourcePath);
    if (heldReason) {
      rows.push({ ...base, status: "attention", statusLabel: STATUS_LABELS.attention, reason: heldReason, attention: [heldReason] });
      continue;
    }
    if (collection.unreadable.has(skip.sourcePath)) {
      rows.push({
        ...base,
        status: "attention",
        statusLabel: STATUS_LABELS.attention,
        reason: "Frontmatter could not be read",
        attention: ["Frontmatter could not be read. MolBio leaves this note out and treats it as private until the frontmatter is fixed."],
      });
      continue;
    }
    if (skip.reason === UNREADABLE_NOTE_SKIP_REASON) {
      rows.push({
        ...base,
        status: "attention",
        statusLabel: STATUS_LABELS.attention,
        reason: "A line could not be checked for sequences",
        attention: ["A line could not be checked for sequences. MolBio leaves this note out until the line is reworded. Look for one that starts with a quoted phrase holding a colon."],
      });
      continue;
    }
    const [status, reason] = skipStatus(skip.reason, unreadableNames, heldNames);
    rows.push({ ...base, status, statusLabel: STATUS_LABELS[status], reason, attention: [] });
  }
  for (const row of rows) {
    const frontmatter = recordsByPath.get(row.sourcePath)?.frontmatter;
    if (!frontmatter) continue;
    for (const key of MOLBIO_ID_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(frontmatter, key) && molbioIdValue(frontmatter[key]) === null) {
        row.attention.push(`Invalid ID field ${key}; repair it before assigning an ID.`);
      }
    }
  }
  rows.sort((a, b) => a.sourcePath.localeCompare(b.sourcePath));

  const counts: TeamMemoryCounts = {
    willShare: projection.pages.length,
    privateExcluded: rows.filter((row) => row.status === "private").length,
    exportsExcluded: rows.filter((row) => row.status === "export").length,
    skippedForPrivacy: rows.filter((row) => row.status === "privacy").length,
    needsAttention: rows.filter((row) => row.attention.length > 0).length,
    otherNotes: rows.filter((row) => row.status === "other").length,
  };
  const fingerprint = [
    projection.profile,
    teamMemoryCollectionSnapshot(collection),
    JSON.stringify({ includeExports: options.includeExports, includeInventoryHistory: options.includeInventoryHistory === true, includeSequences: options.includeSequences === true, scopePaths: options.scopePaths === undefined ? null : [...new Set(options.scopePaths)].sort() }),
    ...projection.pages.map((page) => `${page.relativePath}\t${page.contentHash}`),
    ...projection.skipped.map((skip) => `${skip.sourcePath}\t${skip.reason}`),
  ].join("\n");
  return { profile: options.profile, includeExports: options.includeExports, scopePaths: options.scopePaths === undefined ? undefined : [...options.scopePaths], projection, rows, counts, fingerprint };
}

function skipStatus(reason: string, unreadableNames: Set<string>, heldNames: Set<string>): [TeamMemoryRowStatus, string] {
  if (reason === "private note") return ["private", SKIP_REASONS.private];
  if (reason === "managed export copy") return ["export", SKIP_REASONS.export];
  if (reason.startsWith(PRIVATE_NAME_REASON)) {
    const name = reason.slice(PRIVATE_NAME_REASON.length);
    if (heldNames.has(name)) return ["privacy", `Name matches ${name}, a note held until its change is reviewed`];
    return ["privacy", unreadableNames.has(name)
      ? `Name matches ${name}, a note whose frontmatter could not be read`
      : `Name matches private note ${name}`];
  }
  if (reason === PRIVATE_CONTENT_SKIP_REASON) return ["privacy", SKIP_REASONS.content];
  return ["other", SKIP_REASONS.other];
}

/** Attach projection warnings ("<path>: …") to the pages they describe. */
function pageAttention(projection: GBrainProjection): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const pages = new Map(projection.pages.map((page) => [page.sourcePath, page]));
  for (const warning of projection.warnings) {
    let separator = warning.lastIndexOf(": ");
    let page: GBrainProjectionPage | undefined;
    while (separator >= 0) {
      page = pages.get(warning.slice(0, separator));
      if (page) break;
      separator = warning.lastIndexOf(": ", separator - 1);
    }
    if (!page) continue;
    const message = attentionMessage(warning.slice(page.sourcePath.length + 2), page);
    if (!message) continue;
    const list = out.get(page.sourcePath) ?? [];
    list.push(message);
    out.set(page.sourcePath, list);
  }
  return out;
}

function attentionMessage(detail: string, page: GBrainProjectionPage): string | null {
  if (detail.startsWith("Plain path in ")) return detail;
  const unresolved = detail.match(/^unresolved (\S+) reference (.+?)\.$/);
  if (unresolved) {
    let target = unresolved[2];
    try { target = String(JSON.parse(target)); } catch { /* Keep the literal reference. */ }
    return `Unresolved link in ${humanize(unresolved[1]).toLowerCase()}: ${target}.`;
  }
  if (detail.startsWith("projection slug collision")) {
    return `Another record uses the same ID, so this page is saved as ${page.relativePath}`;
  }
  return null;
}

function pageTypeLabel(pageType: string): string {
  return humanize(pageType.replace(/^molbio-/, "")) || "Note";
}

function recordTypeLabel(frontmatter: Record<string, unknown> | undefined): string {
  for (const key of ["molbio-kind", "molbio_kind", "molbio-research-kind", "molbio_research_kind", "type"]) {
    const value = frontmatter?.[key];
    if (typeof value === "string" && value.trim()) return humanize(value.trim());
  }
  return "Note";
}

function recordTitle(sourcePath: string, frontmatter: Record<string, unknown> | undefined): string {
  for (const key of ["title", "name", "displayName"]) {
    const value = frontmatter?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return sourcePath.split("/").pop()?.replace(/\.md$/i, "") || sourcePath;
}

function humanize(value: string): string {
  const text = value.replace(/[_-]+/g, " ").trim();
  return text ? text[0].toUpperCase() + text.slice(1) : "";
}

// ── Filters and summary ─────────────────────────────────────────────────────

export type TeamMemoryFilter = "all" | "shared" | "private" | "export" | "privacy" | "attention" | "other";

export const TEAM_MEMORY_FILTERS: ReadonlyArray<{ id: TeamMemoryFilter; label: string }> = [
  { id: "all", label: "All MolBio records" },
  { id: "shared", label: "Shared" },
  { id: "private", label: "Private notes excluded" },
  { id: "export", label: "Export copies excluded" },
  { id: "privacy", label: "Skipped for privacy" },
  { id: "attention", label: "Needs attention" },
  { id: "other", label: "Other notes" },
];

export function filterTeamMemoryRows(rows: TeamMemoryRow[], filter: TeamMemoryFilter, query = ""): TeamMemoryRow[] {
  const needle = query.trim().toLowerCase();
  return rows.filter((row) => {
    if (filter === "all" && row.status === "other") return false;
    if (filter === "attention" && row.attention.length === 0) return false;
    if (filter !== "all" && filter !== "attention" && row.status !== filter) return false;
    if (!needle) return true;
    return row.title.toLowerCase().includes(needle)
      || row.sourcePath.toLowerCase().includes(needle)
      || row.type.toLowerCase().includes(needle);
  });
}

export interface TeamMemorySummaryCard {
  filter: TeamMemoryFilter;
  caption: string;
  value: number;
  /** Full sentence for assistive technology, e.g. "Will share 12 pages". */
  text: string;
  tone: "share" | "withheld" | "attention";
}

export function teamMemorySummaryCards(counts: TeamMemoryCounts): TeamMemorySummaryCard[] {
  const pages = counts.willShare === 1 ? "page" : "pages";
  return [
    { filter: "shared", caption: "Will share", value: counts.willShare, text: `Will share ${counts.willShare.toLocaleString()} ${pages}`, tone: "share" },
    { filter: "private", caption: "Private notes excluded", value: counts.privateExcluded, text: `Private notes excluded: ${counts.privateExcluded.toLocaleString()}`, tone: "withheld" },
    { filter: "export", caption: "Export copies excluded", value: counts.exportsExcluded, text: `Export copies excluded: ${counts.exportsExcluded.toLocaleString()}`, tone: "withheld" },
    { filter: "privacy", caption: "Skipped for privacy", value: counts.skippedForPrivacy, text: `Skipped for privacy: ${counts.skippedForPrivacy.toLocaleString()}`, tone: "withheld" },
    { filter: "attention", caption: "Needs attention", value: counts.needsAttention, text: `Needs attention: ${counts.needsAttention.toLocaleString()}`, tone: "attention" },
  ];
}

export const TEAM_MEMORY_PROFILE_COPY: Record<TeamMemoryProfile, { label: string; description: string }> = {
  coordination: {
    label: "Coordination",
    description: "Shares titles, status, owners, inventory fields, and links between records. Note bodies stay in the vault.",
  },
  knowledge: {
    label: "Knowledge",
    description: "Also shares note bodies, with provenance blocks, credential-like lines, and private references removed. Use it only after your team agrees what GBrain and its model providers may receive.",
  },
};

export interface TeamMemoryPrivacyLine {
  label: string;
  value: string;
  /** "withheld" lines read as protections; "shared" lines read as disclosures. */
  kind: "shared" | "withheld";
}

/** What the chosen profile sends to the projection folder and what it keeps back. */
export function describeTeamMemoryPrivacy(profile: TeamMemoryProfile, includeExports: boolean, includeSequences = false): TeamMemoryPrivacyLine[] {
  const lines: TeamMemoryPrivacyLine[] = [
    {
      label: "Record fields",
      value: "title, status, owner, assignee, dates, tags, length, topology, sequence hash, inventory and storage fields, and links between records",
      kind: "shared",
    },
    { label: "Note paths", value: "shared, so each page names the vault path of its source note", kind: "shared" },
  ];
  if (profile === "knowledge") {
    lines.push(
      { label: "Note bodies", value: "included without provenance blocks or private references", kind: "shared" },
      { label: "Also removed from bodies", value: "embedded note snapshots and credential-like lines", kind: "withheld" },
      { label: "Sequences", value: includeSequences ? "included" : "withheld; length and hash kept", kind: includeSequences ? "shared" : "withheld" },
    );
  } else {
    lines.push({ label: "Note bodies", value: "withheld", kind: "withheld" });
  }
  lines.push(
    { label: "Trace and read fields", value: "withheld", kind: "withheld" },
    ...(profile === "coordination" ? [{ label: "Sequence fields", value: "withheld", kind: "withheld" as const }] : []),
    { label: "Credential-like fields", value: "withheld", kind: "withheld" },
    { label: "Private notes", value: "excluded, and links or paths to them removed", kind: "withheld" },
    includeExports
      ? { label: "Export copies", value: "included", kind: "shared" }
      : { label: "Export copies", value: "excluded", kind: "withheld" },
  );
  return lines;
}

export function formatTeamMemoryPrivacyLine(line: TeamMemoryPrivacyLine): string {
  return `${line.label}: ${line.value}`;
}

// ── Output folder ───────────────────────────────────────────────────────────

export type TeamMemoryOutputCheck =
  | { ok: true; path: string; state: "new" | "empty" | "projection" }
  | { ok: false; message: string };

export const TEAM_MEMORY_OUTPUT_EXAMPLE = "~/molbio-team-memory";

/**
 * Check the configured output folder before a write. The folder must be
 * outside the vault (and must not contain it), must be a folder, and must be
 * new, empty, or an earlier MolBio projection with its manifest.
 */
export function validateTeamMemoryOutputFolder(input: string, vaultBasePath: string | null): TeamMemoryOutputCheck {
  const raw = input.trim();
  if (!vaultBasePath) {
    return { ok: false, message: "This vault has no folder on disk, so MolBio cannot write team memory pages." };
  }
  if (!raw) {
    return { ok: false, message: `Enter a folder outside this vault, such as ${TEAM_MEMORY_OUTPUT_EXAMPLE}.` };
  }
  const expanded = /^~(?:[\\/]|$)/.test(raw) ? join(homedir(), raw.slice(1)) : raw;
  if (!isAbsolute(expanded)) {
    return { ok: false, message: `Enter a full folder path, such as ${TEAM_MEMORY_OUTPUT_EXAMPLE}.` };
  }
  let output: string;
  let vault: string;
  try {
    vault = realpathSync(vaultBasePath);
    output = canonicalOutputPath(expanded);
  } catch (error) {
    return { ok: false, message: `MolBio cannot use this folder: ${error instanceof Error ? error.message : String(error)}` };
  }
  const overlap = outputVaultOverlap(vault, output);
  if (overlap === "same" || overlap === "inside-vault") {
    return { ok: false, message: "This folder is inside the vault. Choose a folder outside the vault, so the generated pages do not become notes." };
  }
  if (overlap === "contains-vault") {
    return { ok: false, message: "This folder contains the vault. Choose a separate folder outside the vault." };
  }
  if (!existsSync(output)) return { ok: true, path: output, state: "new" };
  try {
    if (!statSync(output).isDirectory()) return { ok: false, message: "This path is a file. Choose a folder." };
    const entries = readdirSync(output).filter((name) => !/^(\.ds_store|thumbs\.db|desktop\.ini)$/i.test(name));
    if (entries.length === 0) return { ok: true, path: output, state: "empty" };
    if (entries.includes(GBRAIN_PROJECTION_MANIFEST) || entries.some(isProjectionRecoveryArtifactName)) return { ok: true, path: output, state: "projection" };
  } catch (error) {
    return { ok: false, message: `MolBio cannot read this folder: ${error instanceof Error ? error.message : String(error)}` };
  }
  return { ok: false, message: "This folder has other files. Choose a new or empty folder, or one MolBio wrote to before." };
}

/** A resolved folder as people type it, with the home folder as `~`. */
export function teamMemoryDisplayPath(path: string): string {
  const home = homedir();
  if (!home) return path;
  if (path === home) return "~";
  return path.startsWith(join(home, "/")) ? join("~", path.slice(home.length)) : path;
}

export function describeTeamMemoryOutputState(state: "new" | "empty" | "projection"): string {
  if (state === "new") return "MolBio will create this folder.";
  if (state === "empty") return "MolBio will write the pages here.";
  // Short, and still says that unshared pages go.
  return "MolBio updates these pages and removes unshared ones.";
}

// ── Writing ─────────────────────────────────────────────────────────────────

export interface TeamMemoryWriteResult {
  output: string;
  written: number;
  removed: number;
}

/**
 * Write the projection with the shared writer: manifest, stray-page guard,
 * symlink checks, and atomic page writes. Never runs `gbrain`.
 */
export async function writeTeamMemoryProjection(
  output: string,
  projection: GBrainProjection,
  onProgress?: (written: number, total: number) => void,
  options: { expectedGeneration?: string } = {},
): Promise<TeamMemoryWriteResult> {
  const result = await writeProjection(output, projection, {
    ...options,
    onProgress: (progress: { written: number; total: number }) => onProgress?.(progress.written, progress.total),
  });
  return { output: result.output, written: result.written, removed: result.removed };
}

/** The write result. The output folder field above it already shows the path. */
export function describeTeamMemoryWrite(result: TeamMemoryWriteResult): string {
  const pages = (n: number) => `${n} ${n === 1 ? "page" : "pages"}`;
  const removed = result.removed > 0 ? ` Removed ${pages(result.removed)}.` : "";
  return `Wrote ${pages(result.written)}.${removed}`;
}

export function readTeamMemoryLastProjection(value: unknown): TeamMemoryLastProjection | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.at !== "string" || !Number.isFinite(Date.parse(record.at))) return null;
  if (typeof record.pages !== "number" || !Number.isFinite(record.pages)) return null;
  if (record.profile !== "coordination" && record.profile !== "knowledge") return null;
  if (typeof record.output !== "string") return null;
  return { at: record.at, pages: record.pages, profile: record.profile, output: record.output };
}

export function formatTeamMemoryLastProjection(record: TeamMemoryLastProjection | null | undefined): string {
  if (!record) return "Last write: none yet";
  const when = new Date(record.at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  return `Last write: ${when}, ${record.pages.toLocaleString()} ${record.pages === 1 ? "page" : "pages"} (${TEAM_MEMORY_PROFILE_COPY[record.profile].label.toLowerCase()})`;
}

// ── Connecting GBrain ───────────────────────────────────────────────────────

export interface TeamMemorySetupStep {
  id: string;
  title: string;
  shell: string;
  /** True for the step that may send page text to model providers. */
  mayUseProviders: boolean;
}

// Short titles; each still names what the step checks, and sync keeps its access checks and what stays off.
const SETUP_STEP_TITLES: Record<string, string> = {
  "validate-pack": "Check the local GBrain runtime",
  "register-source": "Register the pages as a separate source",
  "bind-schema": "Confirm the MolBio schema binding",
  "preview-sync": "Review the generation, privacy policy and access",
  sync: "After access checks, sync approved pages with embeddings, extraction and models off",
  verify: "Verify citations, source access and deletion",
  query: "Search for a page and check its citation",
};

/** Shown as text only: it runs only from the root of a repository clone. */
export const TEAM_MEMORY_SCHEMA_PACK_COMMAND = "node addons/gbrain/bin/molbio-gbrain.mjs install-pack --connection '<reviewed-local-connection.json>' --apply";

export const TEAM_MEMORY_RUNNABLE_HINT = "Set both paths to copy commands that run as pasted.";
/** The commands use POSIX quoting, which cmd and PowerShell read differently. */
export const TEAM_MEMORY_WINDOWS_HINT = "Copying commands is off on Windows.";

/** Quote one argument for a POSIX shell, so a path with spaces or quotes survives pasting. */
export function teamMemoryShellQuote(value: string): string {
  return shellQuote(value);
}

export type TeamMemoryPathCheck = { ok: true; path: string } | { ok: false; empty: boolean; message: string };

/** Check a GBrain add-on folder or connection file path. Only the text is checked; the file is never read. */
export function validateTeamMemoryAbsolutePath(input: string, kind: "addon" | "connection"): TeamMemoryPathCheck {
  const raw = input.trim();
  if (!raw) return { ok: false, empty: true, message: "" };
  if (/[\0\r\n]/.test(raw)) return { ok: false, empty: false, message: "The path contains a line break or a null character." };
  if (!isAbsolute(raw)) {
    return { ok: false, empty: false, message: kind === "addon"
      ? "Use an absolute path to the addons/gbrain folder."
      : "Use an absolute path to the connection file." };
  }
  if (kind === "connection" && !/\.json$/i.test(raw)) return { ok: false, empty: false, message: "The connection file is a .json file." };
  return { ok: true, path: kind === "addon" ? raw.replace(/(.)[\\/]+$/, "$1") : raw };
}

/** Both paths when both are set and valid; commands are copyable only then. */
export function teamMemoryRunnablePaths(settings: Partial<TeamMemorySettings>): { addonFolder: string; connectionFile: string } | null {
  const addon = validateTeamMemoryAbsolutePath(settings.gbrainAddonFolder ?? "", "addon");
  const connection = validateTeamMemoryAbsolutePath(settings.gbrainConnectionFile ?? "", "connection");
  return addon.ok && connection.ok ? { addonFolder: addon.path, connectionFile: connection.path } : null;
}

function helperPath(addonFolder: string): string {
  return `${addonFolder}/bin/molbio-gbrain.mjs`;
}

/** The schema pack command: absolute with an add-on folder, otherwise the repository-root form. */
export function teamMemorySchemaPackCommand(runnable: { addonFolder: string; connectionFile: string } | null): string {
  return runnable ? ["node", helperPath(runnable.addonFolder), "install-pack", "--connection", runnable.connectionFile, "--apply"].map(teamMemoryShellQuote).join(" ") : TEAM_MEMORY_SCHEMA_PACK_COMMAND;
}

/** Numbered terminal commands for connecting a written projection to GBrain. */
export function teamMemorySetupSteps(
  projectionPath: string,
  runnable: { addonFolder: string; connectionFile: string } | null = null,
  exampleQuery?: string,
): TeamMemorySetupStep[] {
  const plan = buildSetupPlan(runnable
    ? { projectionPath, helperPath: helperPath(runnable.addonFolder), connectionPath: runnable.connectionFile, exampleQuery }
    : { projectionPath, exampleQuery });
  return plan.commands.map((command) => ({
    id: command.id,
    title: SETUP_STEP_TITLES[command.id] ?? command.id,
    shell: command.shell,
    mayUseProviders: command.mayUseProviders === true,
  }));
}
