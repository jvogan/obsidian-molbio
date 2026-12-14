import { notebookNodeTitle } from "../notebook-graph";
/**
 * molecular-workbench-relations.ts - relationship model for the Workbench tabs.
 *
 * This module is intentionally a projection over existing graph facts. It does
 * not keep its own relationship store; callers supply MolBioGraphIndex facts
 * plus lightweight note-local links, and this file classifies them for the
 * Entity Map and Relevant Items tabs.
 */

import { realpath, stat } from "fs/promises";
import { isAbsolute } from "path";
import type { App, EventRef, FileSystemAdapter, TFile } from "obsidian";
import {
  buildInventoryIndex,
  parseInventoryFrontmatterMarkdown,
  type InventoryItem,
} from "../notebook-inventory";
import {
  buildConnectionsViewFromVaultFacts,
  findReverseVerificationLinks,
  type ConnectionsVaultFacts,
} from "../connections-vault-facts";
import {
  readAllRelationFromKeys,
  VERIFICATIONS_KEYS,
} from "../molbio-relation-keys";
import { classifyNotebookKind, type ClassifiedKind } from "../notebook-classify";
import { isContainedDesktopPath, parseSourceFrontmatter } from "../util/source-frontmatter";
import { extractLineageParentAssertions } from "../plasmid/lineage-canvas";
import { parsePlasmidBlock } from "../plasmid/parse";
import { primersFromVaultNote } from "../plasmid/primer-library";
import { primerPlasmidReference } from "../primer-library-file";
import { noteReferencePath } from "../note-references";
import { extractFirstPlasmidBlock } from "../vault-utils";
import { unresolvedVaultPath } from "../vault-path-resolver";
import { FASTA_IMPORT_EXTENSIONS, GENBANK_IMPORT_EXTENSIONS } from "./sequence-file-note";
import { isGeneratedFolderPath } from "../molbio-folders";
import type {
  ConnectionsEdge,
  ConnectionsLens,
  ConnectionsNode,
  NotebookConnectionsView,
} from "../notebook-connections";

export type WorkbenchEntityGroupKey =
  | "parents"
  | "derived"
  | "stocks"
  | "primers"
  | "operations"
  | "verification"
  | "relatedNotes";

/**
 * What a related item IS, named by the shared Notebook classifier
 * (`classifyNotebookKind`), so a report reads "Report" here, in the Notebook,
 * and on Home. How it relates to the open note is the Reference column's job.
 */
export type WorkbenchRelevantItemType =
  | "plasmid"
  | "part"
  | "protein"
  | "primer"
  | "inventory"
  | "result"
  | "experiment"
  | "protocol"
  | "project"
  | "sample"
  | "material"
  | "dataset"
  | "article"
  | "artifact"
  | "report"
  | "operation"
  | "verification"
  | "trace"
  | "alignment"
  | "canvas"
  | "note";

const RELATION_TYPE_META: Record<WorkbenchRelevantItemType, { label: string; plural: string; icon: string }> = {
  plasmid: { label: "Plasmid", plural: "Plasmids", icon: "dna" },
  part: { label: "Part", plural: "Parts", icon: "puzzle" },
  protein: { label: "Protein", plural: "Proteins", icon: "hexagon" },
  primer: { label: "Primer", plural: "Primers", icon: "pipette" },
  inventory: { label: "Inventory", plural: "Inventory", icon: "package" },
  result: { label: "Result", plural: "Results", icon: "flask-conical" },
  experiment: { label: "Experiment", plural: "Experiments", icon: "notebook-pen" },
  protocol: { label: "Protocol", plural: "Protocols", icon: "list-checks" },
  project: { label: "Project", plural: "Projects", icon: "folder" },
  sample: { label: "Sample", plural: "Samples", icon: "test-tube" },
  material: { label: "Material", plural: "Materials", icon: "box" },
  dataset: { label: "Dataset", plural: "Datasets", icon: "table" },
  article: { label: "Article", plural: "Articles", icon: "book-open" },
  artifact: { label: "Artifact", plural: "Artifacts", icon: "paperclip" },
  report: { label: "Report", plural: "Reports", icon: "file-text" },
  operation: { label: "Operation", plural: "Operations", icon: "workflow" },
  verification: { label: "Verification", plural: "Verification", icon: "badge-check" },
  trace: { label: "Trace", plural: "Traces", icon: "activity" },
  alignment: { label: "Alignment", plural: "Alignments", icon: "align-left" },
  canvas: { label: "Canvas", plural: "Canvases", icon: "git-fork" },
  note: { label: "Note", plural: "Notes", icon: "file" },
};

/** Table order: sequence records first, then working records, then evidence and plain notes. */
const RELATION_TYPE_ORDER: readonly WorkbenchRelevantItemType[] = [
  "plasmid",
  "part",
  "protein",
  "primer",
  "inventory",
  "result",
  "experiment",
  "protocol",
  "project",
  "sample",
  "material",
  "dataset",
  "report",
  "operation",
  "verification",
  "trace",
  "alignment",
  "article",
  "artifact",
  "canvas",
  "note",
];

export function workbenchRelationTypeLabel(type: WorkbenchRelevantItemType): string {
  return RELATION_TYPE_META[type]?.label ?? "Note";
}

export function workbenchRelationTypeIcon(type: WorkbenchRelevantItemType, verdict?: string): string {
  if (verdict === "Verdict out of date") return "triangle-alert";
  return RELATION_TYPE_META[type]?.icon ?? "file";
}

/** Type filter options: "All" plus only the kinds present in this table. */
export function workbenchRelationTypeFilterOptions(
  items: readonly Pick<WorkbenchRelationItem, "type">[],
): Array<["all" | WorkbenchRelevantItemType, string]> {
  const present = new Set(items.map((item) => item.type));
  return [
    ["all", "All"],
    ...RELATION_TYPE_ORDER
      .filter((type) => present.has(type))
      .map((type): [WorkbenchRelevantItemType, string] => [type, RELATION_TYPE_META[type].plural]),
  ];
}

/**
 * Map the Notebook's classified kind onto a Relations type. `fallback` is the
 * relation-derived guess, used only when the note itself names no kind.
 */
export function workbenchRelationTypeForKind(
  kind: ClassifiedKind,
  fallback: WorkbenchRelevantItemType,
): WorkbenchRelevantItemType {
  switch (kind) {
    case "plasmid": return "plasmid";
    case "protein": return "protein";
    case "primer-library": return "primer";
    case "operation-report": return "report";
    case "msa": return "alignment";
    case "cloning-canvas": return "canvas";
    case "provenance": return "operation";
    case "trace": return "trace";
    case "inventory": return "inventory";
    case "project":
    case "experiment":
    case "protocol":
    case "article":
    case "artifact":
    case "dataset":
    case "material":
    case "result":
    case "sample":
      return kind;
    case "eln-sync": return "note";
    default: return fallback;
  }
}

export interface WorkbenchRelationLink {
  path: string;
  title?: string;
  /** A review's verdict, in the Notebook's words ("Verified over 96–161 (66 of 815 bp)"). */
  verdict?: string;
}

export interface WorkbenchRelationItem {
  id: string;
  path: string;
  title: string;
  role: string;
  type: WorkbenchRelevantItemType;
  group: WorkbenchEntityGroupKey;
  relation: string;
  direction: "incoming" | "outgoing" | "linked";
  sources: string[];
  references: string[];
  depth: number;
  verdict?: string;
  missingParent?: true;
  /** A row for a primer within a shared note, with that note as its destination. */
  primerRecord?: true;
}

export interface MolecularWorkbenchRelations {
  target: {
    path: string;
    title: string;
  };
  groups: Record<WorkbenchEntityGroupKey, WorkbenchRelationItem[]>;
  relevantItems: WorkbenchRelationItem[];
  importSource?: WorkbenchImportSource;
  summary: {
    total: number;
    graphEdges: number;
    warnings: string[];
  };
}

interface WorkbenchImportSource {
  name: string;
  path?: string;
  recordedPath?: string;
  lineageReference?: string;
  labelKey?: "import_source" | "source";
}

interface WorkbenchPlasmidOrigins {
  parents: ReadonlySet<string>;
  declaredReferences: ReadonlyMap<string, string>;
  importSource?: WorkbenchImportSource;
}

const SEQUENCE_IMPORT_EXTENSIONS = new Set([...GENBANK_IMPORT_EXTENSIONS, ...FASTA_IMPORT_EXTENSIONS, "dna"]);

function importFileName(label: unknown): string | undefined {
  if (typeof label !== "string") return undefined;
  const name = label.trim().replace(/ \(FASTA record \d+\)$/, "").split(/[\\/]/).pop()!;
  const dot = name.lastIndexOf(".");
  return dot >= 0 && SEQUENCE_IMPORT_EXTENSIONS.has(name.slice(dot + 1).toLowerCase()) ? name : undefined;
}

function recordedImportSource(
  frontmatter: Record<string, unknown> | null | undefined, source: string,
): WorkbenchImportSource | undefined {
  const stored = frontmatter?.import_source_path;
  const reviewLabel = source.match(/^## Review[ \t]*\r?\n(?:[ \t]*\r?\n)*- Source: ([^\r\n]+)/m)?.[1];
  const reviewName = importFileName(reviewLabel);
  const legacy = frontmatter?.source;
  const oldBlurb = source.match(/^Imported from (.+) on (\d{4}-\d{2}-\d{2})\b/m);
  const legacyLabel = typeof legacy === "string" && oldBlurb?.[1] === legacy.trim()
    && oldBlurb?.[2] === frontmatter?.imported
    ? legacy : undefined;
  // Workbench file imports record their vault path in Derived from and
  // the parent list and independently record the filename in Review.
  const derived = readFirstString(frontmatter?.["molbio-derived-from"]);
  const derivedName = importFileName(derived);
  const derivedImportPath = typeof stored !== "string" && derived && derivedName
    && (derivedName === reviewName || derivedName === reviewName?.replace(/^(?:GenBank|SnapGene) /, ""))
    && readAllRelationFromKeys(frontmatter, ["molbio-parent-notes"]).some((link) => cleanLinkText(link) === derived)
    ? derived : undefined;
  const recorded = typeof stored === "string" ? stored.trim() : derivedImportPath;
  const labelName = importFileName(frontmatter?.import_source);
  const legacyName = importFileName(legacyLabel);
  const name = importFileName(recorded) ?? labelName ?? reviewName ?? legacyName;
  if (!name) return undefined;
  const recordedPath = recorded && importFileName(recorded) && !/^(?:[\\/]|[a-z][a-z\d+.-]*:)/i.test(recorded)
    && !/(?:^|[\\/])\.\.?(?:[\\/]|$)/.test(recorded) ? recorded : undefined;
  return { name, recordedPath, lineageReference: derivedImportPath, labelKey: labelName ? "import_source" : legacyName ? "source" : undefined };
}

export function collectWorkbenchPlasmidOrigins(
  app: App, file: TFile, source: string, pathResolver: ConnectionsVaultFacts["pathResolver"],
): WorkbenchPlasmidOrigins | undefined {
  const { frontmatter } = parseSourceFrontmatter(source);
  if (classifyNotebookKind({ frontmatter, content: source, path: file.path }) !== "plasmid") return undefined;

  const importSource = frontmatter?.imported != null ? recordedImportSource(frontmatter, source) : undefined;
  const parents = new Set<string>();
  const declaredReferences = new Map<string, string>();
  const importReference = importSource?.lineageReference;
  const recordedPath = importSource?.recordedPath;
  if (recordedPath) declaredReferences.set(recordedPath, "");
  if (importReference) declaredReferences.set(importReference, "");
  for (const { reference, frontmatterKey } of extractLineageParentAssertions({ path: file.path, frontmatter: frontmatter ?? undefined, content: source })) {
    const target = cleanLinkText(reference).replace(/\\/g, "/");
    if (!target || isExternalPath(target)) continue;
    // Older file imports mirrored their source in two keys and the generated
    // Derived from line. Keep separately declared parents.
    if (target === importReference && (!frontmatterKey
      || frontmatterKey === "molbio-parent-notes" || frontmatterKey === "molbio-derived-from")) continue;
    const relative = /^\.\.?\//.test(target);
    const indexed = relative ? undefined : pathResolver?.resolve(reference);
    if (indexed === "ambiguous") continue;
    // Notebook gives an exact vault path priority over a Markdown namesake.
    const exact = !relative && target.includes("/") && !/\.md$/i.test(target) && target !== recordedPath
      ? app.vault.getAbstractFileByPath(target) : null;
    const resolved = isFileLike(exact) ? exact.path : indexed && indexed !== "unresolved" ? indexed
      : noteReferencePath(reference, relative ? undefined : app, file.path);
    const keepResolvedPath = /\.md$/i.test(resolved) || (resolved && resolved !== recordedPath
      && (isFileLike(exact) || isFileLike(app.vault.getAbstractFileByPath(resolved))));
    const parentPath = keepResolvedPath ? resolved
      : unresolvedVaultPath(relative ? resolved : target);
    if (parentPath && !samePath(parentPath, file.path)) {
      parents.add(parentPath);
      declaredReferences.set(target, parentPath);
    }
  }
  return { parents, declaredReferences, importSource };
}

export const WORKBENCH_ENTITY_GROUPS: readonly {
  key: WorkbenchEntityGroupKey;
  label: string;
}[] = [
  { key: "parents", label: "Parents" },
  { key: "derived", label: "Derived" },
  { key: "stocks", label: "Stocks" },
  { key: "primers", label: "Primers" },
  { key: "operations", label: "Operations" },
  { key: "verification", label: "Verification" },
  { key: "relatedNotes", label: "Related notes" },
] as const;

export function collectWorkbenchPrimerLinks(app: App, facts: ConnectionsVaultFacts, targetPath: string): WorkbenchRelationLink[] {
  const links: WorkbenchRelationLink[] = [];
  for (const note of facts.sourceNotes ?? []) {
    if (!Array.isArray(note.frontmatter?.primers)) continue;
    for (const { primer } of primersFromVaultNote({ ...note, content: note.content ?? "" })) {
      const reference = primerPlasmidReference(primer);
      if (!reference) continue;
      const direct = app.vault.getAbstractFileByPath(reference);
      const path = isFileLike(direct) ? direct.path : noteReferencePath(reference, app, note.path);
      if (path === targetPath) links.push({ path: note.path, title: primer.name });
    }
  }
  return links;
}

export function buildMolecularWorkbenchRelationsFromFacts(input: {
  facts: ConnectionsVaultFacts;
  targetPath: string;
  targetTitle: string;
  maxDepth?: number;
  wikiLinks?: readonly WorkbenchRelationLink[];
  verificationLinks?: readonly WorkbenchRelationLink[];
  inventoryItems?: readonly InventoryItem[];
  primerLinks?: readonly WorkbenchRelationLink[];
  origins?: WorkbenchPlasmidOrigins;
}): MolecularWorkbenchRelations {
  const targetPath = normalizeVaultPath(input.targetPath);
  const view = buildConnectionsViewFromVaultFacts(
    input.facts,
    targetPath,
    input.maxDepth ?? 4,
  );
  return buildMolecularWorkbenchRelations({
    view,
    targetPath,
    targetTitle: input.targetTitle,
    wikiLinks: input.wikiLinks ?? [],
    verificationLinks: input.verificationLinks ?? [],
    inventoryItems: input.inventoryItems ?? [],
    primerLinks: input.primerLinks ?? [],
    origins: input.origins,
  });
}

/** Obsidian's desktop lookup may return files mounted outside the vault. */
export async function findWorkbenchRelationFile(app: App, path: string): Promise<TFile | null> {
  if (/^(?:\/|[a-z][a-z\d+.-]*:)|[\\\0]|(?:^|\/)\.\.?(?:\/|$)/i.test(path)) return null;
  const file = app.vault.getAbstractFileByPath(path);
  if (!isFileLike(file) || file.path !== path || (file.vault && file.vault !== app.vault)) return null;
  const adapter = app.vault.adapter as Partial<FileSystemAdapter> | undefined;
  // In-memory adapters have no filesystem. A real Vault must be able to prove its root.
  if (!adapter?.getBasePath) return file.vault || typeof app.vault.getFileByPath === "function" ? null : file;
  if (file.vault !== app.vault || app.vault.getFileByPath?.(path) !== file) return null;
  try {
    const base = adapter.getBasePath();
    const fullPath = adapter.getFullPath?.(path);
    if (!isAbsolute(base) || !fullPath || !isAbsolute(fullPath)) return null;
    const [root, target] = await Promise.all([realpath(base), realpath(fullPath)]);
    return target !== root && isContainedDesktopPath(root, target) && (await stat(target)).isFile()
      && app.vault.getFileByPath(path) === file && file.path === path ? file : null;
  } catch {
    return null;
  }
}

/**
 * Keep declared missing parents visible, and name each existing item's type
 * from the note itself. Frontmatter is parsed from the same source bytes the
 * kind is read from, so a note an agent just wrote is typed correctly before
 * Obsidian's metadata cache catches up.
 */
export async function resolveWorkbenchRelationNotes(
  app: App,
  relations: MolecularWorkbenchRelations,
  origins?: WorkbenchPlasmidOrigins,
): Promise<MolecularWorkbenchRelations> {
  const resolved = new Map<string, { title: string; kind: ClassifiedKind | null; linear?: boolean }>();
  await Promise.all([...new Set(relations.relevantItems.map(item => item.path))].map(async (path) => {
    const file = await findWorkbenchRelationFile(app, path);
    if (!file) return;
    const facts = await readRelationNoteFacts(app, file);
    const genericTitle = /^(plasmid|untitled|new plasmid)$/i.test(titleFromPath(path));
    resolved.set(path, {
      title: genericTitle && facts.kind === "plasmid" ? facts.plasmidName ?? "" : "",
      kind: facts.kind,
      linear: facts.linear,
    });
  }));
  const apply = (item: WorkbenchRelationItem): WorkbenchRelationItem => {
    if (item.primerRecord) return item;
    const note = resolved.get(item.path);
    if (!note) return { ...item, title: notebookNodeTitle({ title: titleFromPath(item.path), missing: true }), missingParent: true };
    return {
      ...item,
      title: note.title || item.title,
      // Linear DNA is a part, the Lineage legend's building-block sequence, not a plasmid.
      type: note.kind === "plasmid" && note.linear ? "part"
        : note.kind ? workbenchRelationTypeForKind(note.kind, item.type) : item.type,
    };
  };
  const keep = (item: WorkbenchRelationItem): boolean => resolved.has(item.path)
    || (item.group === "parents" && origins?.parents.has(item.path) === true);
  for (const group of Object.keys(relations.groups) as WorkbenchEntityGroupKey[]) {
    relations.groups[group] = relations.groups[group]
      .filter(keep)
      .map(apply);
  }
  relations.relevantItems = relations.relevantItems
    .filter(keep)
    .map(apply)
    .sort(compareRelevantItems);
  const source = relations.importSource;
  if (source?.recordedPath) {
    source.path = (await findWorkbenchRelationFile(app, source.recordedPath))?.path;
  }
  relations.summary.total = relations.relevantItems.length;
  return relations;
}

interface RelationNoteFacts {
  kind: ClassifiedKind | null;
  plasmidName: string | null;
  linear?: boolean;
}

/** Per-vault memo keyed by file stamp: a live refresh re-reads only notes that changed. */
const relationNoteFactsCache = new WeakMap<object, Map<string, { stamp: string; facts: RelationNoteFacts }>>();

async function readRelationNoteFacts(app: App, file: TFile): Promise<RelationNoteFacts> {
  const stamp = fileStamp(file);
  const vaultKey = app.vault as unknown as object;
  let cache = relationNoteFactsCache.get(vaultKey);
  if (!cache) {
    cache = new Map();
    relationNoteFactsCache.set(vaultKey, cache);
  }
  const cached = stamp ? cache.get(file.path) : undefined;
  if (cached && cached.stamp === stamp) return cached.facts;

  const cachedFrontmatter = (app.metadataCache?.getFileCache?.(file)?.frontmatter ?? null) as Record<string, unknown> | null;
  let facts: RelationNoteFacts;
  if (!/\.md$/i.test(file.path)) {
    facts = { kind: classifyNotebookKind({ frontmatter: null, path: file.path }), plasmidName: null };
  } else {
    try {
      const source = await app.vault.cachedRead(file);
      const parsed = parseSourceFrontmatter(source);
      const frontmatter = parsed.present ? parsed.frontmatter ?? cachedFrontmatter : null;
      const block = extractFirstPlasmidBlock(source);
      const map = block ? parsePlasmidBlock(block) : null;
      const name = map?.ok ? map.plasmid.name : block?.match(/^name:\s*(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, "");
      const topology = map?.ok ? map.plasmid.topology : frontmatter?.["molbio-topology"] ?? frontmatter?.topology;
      facts = {
        kind: classifyNotebookKind({ frontmatter, content: source, path: file.path }),
        plasmidName: name || null,
        linear: /^["']?linear["']?$/i.test(String(topology ?? "").trim()),
      };
    } catch {
      // Unreadable now: classify from the cache and do not memoize the guess.
      return { kind: classifyNotebookKind({ frontmatter: cachedFrontmatter, path: file.path }), plasmidName: null };
    }
  }
  if (stamp) cache.set(file.path, { stamp, facts });
  return facts;
}

function fileStamp(file: TFile): string | null {
  const stat = (file as { stat?: { mtime?: number; size?: number } }).stat;
  return typeof stat?.mtime === "number" ? `${stat.mtime}:${stat.size ?? ""}` : null;
}

export function resolveWorkbenchWikiLinks(
  app: App,
  links: readonly string[],
  sourcePath: string,
  declaredReferences?: ReadonlyMap<string, string>,
): WorkbenchRelationLink[] {
  const out: WorkbenchRelationLink[] = [];
  const seen = new Set<string>();
  for (const raw of links) {
    const cleaned = cleanLinkText(raw);
    if (!cleaned) continue;
    const declaredPath = declaredReferences?.get(cleaned.replace(/\\/g, "/"));
    if (declaredPath === "") continue;
    const resolved = declaredPath ? app.vault.getAbstractFileByPath(declaredPath)
      : app.metadataCache.getFirstLinkpathDest(cleaned, sourcePath);
    const path = isFileLike(resolved)
      ? resolved.path
      : declaredPath ?? normalizeVaultPath(cleaned);
    if (!path || seen.has(path) || isExternalPath(path)) continue;
    seen.add(path);
    out.push({
      path,
      title: isFileLike(resolved) ? resolved.basename : titleFromPath(path),
    });
  }
  return out;
}

const inventoryFrontmatterCache = new WeakMap<
  object,
  Map<string, { stamp: string; candidate: { path: string; frontmatter: Record<string, unknown> } | null }>
>();

export async function collectWorkbenchInventoryItems(app: App): Promise<InventoryItem[]> {
  const isInventoryKind = (value: unknown): boolean =>
    (typeof value === "string" && value.trim().toLowerCase() === "inventory")
    || (Array.isArray(value) && value.some(isInventoryKind));
  const vaultKey = app.vault as unknown as object;
  let memo = inventoryFrontmatterCache.get(vaultKey);
  if (!memo) {
    memo = new Map();
    inventoryFrontmatterCache.set(vaultKey, memo);
  }
  const stocks = memo;
  const candidates = await Promise.all(app.vault.getMarkdownFiles()
    .filter((file) => file.path.toLowerCase().startsWith("inventory/")
      || isInventoryKind(app.metadataCache.getFileCache(file)?.frontmatter?.["molbio-kind"]))
    .map(async (file) => {
      const stamp = fileStamp(file);
      const cached = stamp ? stocks.get(file.path) : undefined;
      if (cached && cached.stamp === stamp) return cached.candidate;
      try {
        const source = await app.vault.read(file);
        const frontmatter = parseInventoryFrontmatterMarkdown(source, file.path);
        const candidate = isInventoryKind(frontmatter["molbio-kind"])
          ? { path: file.path, frontmatter }
          : null;
        // A live Relations refresh re-reads only stock notes whose bytes changed.
        if (stamp) stocks.set(file.path, { stamp, candidate });
        return candidate;
      } catch {
        return null;
      }
    }));
  return buildInventoryIndex({
    candidates: candidates.filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== null),
  }).items.map(item => {
    if (!item.plasmidPath) return item;
    const resolved = app.metadataCache.getFirstLinkpathDest?.(cleanLinkText(item.plasmidPath), item.path);
    return isFileLike(resolved) ? { ...item, plasmidPath: resolved.path } : item;
  });
}

export function collectWorkbenchVerificationLinks(
  app: App,
  file: TFile,
  verdictOf?: (path: string) => string | null,
): WorkbenchRelationLink[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (value: string): void => {
    const cleaned = cleanLinkText(value);
    if (!cleaned) return;
    const resolved = app.metadataCache.getFirstLinkpathDest(cleaned, file.path);
    const path = isFileLike(resolved)
      ? resolved.path
      : normalizeVaultPath(cleaned);
    if (!path || seen.has(path) || isExternalPath(path)) return;
    seen.add(path);
    out.push(path);
  };

  const fm = (app.metadataCache.getFileCache(file)?.frontmatter ?? null) as
    | Record<string, unknown>
    | null;
  if (fm) {
    for (const key of VERIFICATIONS_KEYS) {
      for (const value of readStringList(fm[key])) add(value);
    }
  }
  for (const reverse of findReverseVerificationLinks(app, file.path)) {
    add(reverse);
  }

  return out.map((path) => {
    const resolved = app.vault.getAbstractFileByPath(path);
    const verdict = verdictOf?.(path);
    return {
      path,
      title: isFileLike(resolved) ? resolved.basename : titleFromPath(path),
      ...(verdict ? { verdict } : {}),
    };
  });
}

function buildMolecularWorkbenchRelations(input: {
  view: NotebookConnectionsView;
  targetPath: string;
  targetTitle: string;
  wikiLinks: readonly WorkbenchRelationLink[];
  verificationLinks: readonly WorkbenchRelationLink[];
  inventoryItems: readonly InventoryItem[];
  primerLinks: readonly WorkbenchRelationLink[];
  origins?: WorkbenchPlasmidOrigins;
}): MolecularWorkbenchRelations {
  const targetPath = normalizeVaultPath(input.targetPath || input.view.targetPath);
  const targetTitle = input.targetTitle || titleFromPath(targetPath);
  const groups = emptyGroups();
  const byKey = new Map<string, WorkbenchRelationItem>();
  const nodesById = new Map<string, ConnectionsNode>();
  const nodesByPath = new Map<string, ConnectionsNode>();
  const rejectedParents = new Set<string>();
  const notebookAttachmentParents = new Set<string>();
  const source = input.origins?.importSource;
  const importReference = source?.lineageReference ?? source?.recordedPath;
  const importNotePath = importReference ? unresolvedVaultPath(importReference) : undefined;

  for (const node of input.view.nodes) {
    nodesById.set(node.id, node);
    nodesByPath.set(normalizeVaultPath(node.path), node);
  }

  const addItem = (item: Omit<WorkbenchRelationItem, "id">): void => {
    const path = normalizeVaultPath(item.path);
    if (!path || isExternalPath(path) || samePath(path, targetPath)) return;
    if (input.origins?.importSource?.recordedPath === path) return;
    const key = `${item.group}\u0000${item.type}\u0000${path}${item.primerRecord ? `\u0000${item.title}` : ""}`;
    const existing = byKey.get(key);
    if (existing) {
      if (item.sources.includes("Inventory")) {
        existing.title = item.title;
        existing.role = item.role;
        existing.relation = item.relation;
      }
      existing.sources = uniqueSorted([...existing.sources, ...item.sources]);
      existing.references = uniqueSorted([...existing.references, ...item.references]);
      existing.depth = Math.min(existing.depth, item.depth);
      existing.verdict ??= item.verdict;
      return;
    }
    const next: WorkbenchRelationItem = {
      ...item,
      id: stableRelationId(key),
      path,
      title: item.title || titleFromPath(path),
      role: item.role || "note",
      sources: uniqueSorted(item.sources),
      references: uniqueSorted(item.references),
    };
    byKey.set(key, next);
    groups[next.group].push(next);
  };

  for (const edge of input.view.edges) {
    const from = nodesById.get(edge.fromId);
    const to = nodesById.get(edge.toId);
    if (!from || !to) continue;
    const fromIsTarget = samePath(from.path, targetPath);
    const toIsTarget = samePath(to.path, targetPath);
    if (!fromIsTarget && !toIsTarget) continue;
    const neighbor = fromIsTarget ? to : from;
    const direction = fromIsTarget ? "outgoing" : "incoming";
    const group = classifyEdge(edge, neighbor, direction);
    // Notebook calls its parent edges "derivative", while lineage uses "derived from".
    const notebookParent = direction === "incoming" && edge.source === "notebook" && edge.relation === "derivative";
    const declaredParents = group === "parents" || notebookParent ? input.origins?.parents : undefined;
    const importLabel = source?.labelKey && edge.evidence && edge.evidence.frontmatterKey === source.labelKey
      && samePath(edge.evidence.sourceFile, targetPath);
    const mirroredImport = neighbor.path === importNotePath && !input.origins?.parents.has(neighbor.path)
      && (edge.relation === "source-of" || (direction === "outgoing" && edge.relation === "links to"));
    if ((declaredParents && !declaredParents.has(neighbor.path)) || importLabel || mirroredImport) {
      rejectedParents.add(normalizeVaultPath(neighbor.path));
      continue;
    }
    if (notebookParent && !/\.md$/i.test(neighbor.path)) notebookAttachmentParents.add(neighbor.path);
    addItem({
      path: neighbor.path,
      // The vault lookup below decides whether a declared parent is missing.
      title: declaredParents ? neighbor.title : notebookNodeTitle(neighbor),
      role: neighbor.role,
      type: typeForRelation(group, neighbor.role),
      group,
      relation: edge.relation || "related",
      direction,
      sources: [sourceLabel(edge.source)],
      references: [edge.relation || edge.source],
      depth: neighbor.depth,
    });
  }

  for (const path of input.origins?.parents ?? []) {
    if (notebookAttachmentParents.has(path) || groups.parents.some((parent) => parent.path === path)) continue;
    addItem({
      path, title: titleFromPath(path), role: "plasmid", type: "plasmid", group: "parents",
      relation: "parent", direction: "incoming", sources: ["Parent links"], references: ["parent"], depth: 1,
    });
  }

  for (const node of input.view.nodes) {
    if (samePath(node.path, targetPath)) continue;
    if (node.depth !== 1) continue;
    const directPath = normalizeVaultPath(node.path);
    if (rejectedParents.has(directPath)) continue;
    const alreadyDirect = [...byKey.values()].some((item) => samePath(item.path, directPath));
    if (alreadyDirect) continue;
    const group = groupForRole(node.role);
    addItem({
      path: node.path,
      title: notebookNodeTitle(node),
      role: node.role,
      type: typeForRelation(group, node.role),
      group,
      relation: "related",
      direction: "linked",
      sources: node.sources.map(sourceLabel),
      references: ["graph neighbor"],
      depth: node.depth,
    });
  }

  for (const link of input.wikiLinks) {
    const node = nodesByPath.get(normalizeVaultPath(link.path));
    const group = node ? groupForRole(node.role) : "relatedNotes";
    addItem({
      path: link.path,
      title: link.title ?? node?.title ?? titleFromPath(link.path),
      role: node?.role ?? "note",
      type: typeForRelation(group, node?.role ?? "note"),
      group,
      relation: "wikilink",
      direction: "linked",
      sources: ["Notebook"],
      references: ["wikilink"],
      depth: 1,
    });
  }

  for (const link of input.verificationLinks) {
    const node = nodesByPath.get(normalizeVaultPath(link.path));
    addItem({
      path: link.path,
      title: link.title ?? node?.title ?? titleFromPath(link.path),
      role: node?.role ?? "trace",
      type: "verification",
      group: "verification",
      relation: "verification",
      direction: "linked",
      sources: ["Verification"],
      references: ["verification note"],
      depth: node?.depth ?? 1,
      verdict: link.verdict,
    });
  }

  for (const stock of input.inventoryItems) {
    if (!samePath(stock.plasmidPath ?? "", targetPath) || !stock.path) continue;
    const location = formatWorkbenchStockLocation(stock.location);
    addItem({
      path: stock.path,
      title: stock.name?.trim() || stock.id || titleFromPath(stock.path),
      role: stock.kind,
      type: "inventory",
      group: "stocks",
      relation: "stocked as",
      direction: "incoming",
      sources: ["Inventory"],
      references: [[location || "Location not set", stock.status.replace(/-/g, " "), stock.amount || "Amount not set"].join(" · ")],
      depth: 1,
    });
  }

  for (const link of input.primerLinks) {
    addItem({
      path: link.path,
      title: link.title ?? titleFromPath(link.path),
      role: "primer",
      type: "primer",
      group: "primers",
      relation: "primer template",
      direction: "incoming",
      sources: ["Primer library"],
      references: ["primer template"],
      depth: 1,
      primerRecord: true,
    });
  }

  for (const group of Object.values(groups)) {
    group.sort(compareRelationItems);
  }

  // v22 #3: the same target can reach the entity via more than one group (e.g. a
  // lineage edge AND a notebook wikilink to the same plasmid). `groups` keeps the
  // per-group instances, but the flat Relations TABLE must show ONE row per path —
  // otherwise a single plasmid renders as two near-identical rows that differ only
  // in their Source/Reference cell. Merge the duplicate group-instances by path
  // (union their sources/references, keep the shallowest depth). Clone first so we
  // never mutate the items still held in `groups`.
  const relevantByPath = new Map<string, WorkbenchRelationItem>();
  for (const item of WORKBENCH_ENTITY_GROUPS.flatMap((entry) => groups[entry.key])) {
    const key = item.primerRecord ? item.id : item.path;
    const existing = relevantByPath.get(key);
    if (existing) {
      existing.sources = uniqueSorted([...existing.sources, ...item.sources]);
      existing.references = uniqueSorted([...existing.references, ...item.references]);
      existing.depth = Math.min(existing.depth, item.depth);
      existing.verdict ??= item.verdict;
    } else {
      relevantByPath.set(key, { ...item });
    }
  }
  const relevantItems = [...relevantByPath.values()].sort(compareRelevantItems);

  return {
    target: { path: targetPath, title: targetTitle },
    groups,
    relevantItems,
    ...(input.origins?.importSource ? { importSource: input.origins.importSource } : {}),
    summary: {
      total: relevantItems.length,
      graphEdges: input.view.edges.length,
      warnings: input.view.warnings,
    },
  };
}

export function formatWorkbenchStockLocation(location: InventoryItem["location"]): string {
  const entries: Array<[string, string | undefined]> = [
    ["Freezer", location?.freezer],
    ["Shelf", location?.shelf],
    ["Box", location?.box],
    ["Well", location?.well],
  ];
  return entries
    .filter((entry): entry is [string, string] => Boolean(entry[1]?.trim()))
    .map(([label, value]) => {
      const trimmed = value.trim();
      return label === "Shelf" || label === "Box" || trimmed.toLowerCase().startsWith(`${label.toLowerCase()} `) ? trimmed : `${label} ${trimmed}`;
    })
    .join(" · ");
}

function emptyGroups(): Record<WorkbenchEntityGroupKey, WorkbenchRelationItem[]> {
  return {
    parents: [],
    derived: [],
    stocks: [],
    primers: [],
    operations: [],
    verification: [],
    relatedNotes: [],
  };
}

function classifyEdge(
  edge: ConnectionsEdge,
  node: ConnectionsNode,
  direction: "incoming" | "outgoing",
): WorkbenchEntityGroupKey {
  const relation = edge.relation.toLowerCase();
  const role = node.role.toLowerCase();
  if (/\.report\.md$/i.test(node.path) || isGeneratedFolderPath(node.path, "Reports")) return "operations";
  if (relation.includes("derived") || relation.includes("parent")) {
    return direction === "incoming" ? "parents" : "derived";
  }
  if (relation.includes("stock") || role.includes("stock") || role.includes("inventory")) {
    return "stocks";
  }
  if (relation.includes("primer") || role.includes("primer")) {
    return "primers";
  }
  if (relation.includes("trace") || relation.includes("verify") || relation.includes("verification")) {
    return "verification";
  }
  if (relation.includes("report")) {
    return "operations";
  }
  if (
    relation.includes("output-of")
    || relation.includes("input-of")
    || relation.includes("operation")
    || role.includes("operation")
  ) {
    return "operations";
  }
  return groupForRole(role);
}

function groupForRole(role: string): WorkbenchEntityGroupKey {
  const value = role.toLowerCase();
  if (value.includes("stock") || value.includes("inventory")) return "stocks";
  if (value.includes("primer")) return "primers";
  if (value.includes("operation") || value === "report") return "operations";
  if (value.includes("trace") || value.includes("verification")) return "verification";
  return "relatedNotes";
}

/**
 * Relation-derived guess, used until (or unless) the note's own kind is read
 * in `resolveWorkbenchRelationNotes`. Lineage membership alone does not make a
 * note a plasmid: the lineage engine tags every node it sees as "plasmid".
 */
function typeForRelation(
  group: WorkbenchEntityGroupKey,
  role: string,
): WorkbenchRelevantItemType {
  const value = role.toLowerCase();
  if (value.includes("report")) return "report";
  if (value.includes("operation")) return "operation";
  if (group === "stocks") return "inventory";
  if (group === "primers") return "primer";
  if (group === "operations") return "operation";
  if (group === "verification") return "verification";
  if (value.includes("plasmid") || value.includes("construct")) return "plasmid";
  return "note";
}

function sourceLabel(source: ConnectionsLens | string): string {
  if (source === "lineage") return "Parent links";
  if (source === "deps") return "Cloning history";
  if (source === "notebook") return "Notebook";
  if (source === "similarity") return "Similarity";
  if (source === "provenance") return "Provenance";
  return titleCase(source);
}

function compareRelationItems(a: WorkbenchRelationItem, b: WorkbenchRelationItem): number {
  if (a.depth !== b.depth) return a.depth - b.depth;
  return a.title.localeCompare(b.title) || a.path.localeCompare(b.path);
}

function compareRelevantItems(a: WorkbenchRelationItem, b: WorkbenchRelationItem): number {
  if (a.type !== b.type) return typeOrder(a.type) - typeOrder(b.type);
  return compareRelationItems(a, b);
}

function typeOrder(type: WorkbenchRelevantItemType): number {
  const idx = RELATION_TYPE_ORDER.indexOf(type);
  return idx >= 0 ? idx : RELATION_TYPE_ORDER.length;
}

const LINEAGE_RELATION_RE = /deriv|parent|source.plasmid/i;

/**
 * Relation column: how the item relates to the OPEN note, with lineage
 * direction explicit. Graph lineage edges run parent → child, so an incoming
 * lineage edge names a parent and an outgoing one names a child. A child must
 * never read "Derived from", which is the parent-side phrase.
 */
export function workbenchReferenceLabel(
  item: Pick<WorkbenchRelationItem, "group" | "references" | "relation" | "direction" | "verdict"> & Partial<Pick<WorkbenchRelationItem, "type">>,
): string {
  // A review names its verdict, not just that it is one.
  if (item.verdict) return item.verdict;
  // Inventory references contain stored location values, not property keys.
  if (item.group === "stocks" && item.relation === "stocked as") {
    return item.references[0]?.trim() || "Location not set";
  }
  if (item.group === "parents") return "Parent";
  // An alignment that read this sequence is not DNA made from it.
  const child = item.type === "alignment" ? "Aligns this" : "Made from this";
  if (item.group === "derived") return child;
  const relations = [item.relation, ...item.references].map((value) => (value ?? "").trim()).filter(Boolean);
  const lineage = relations.some((value) => LINEAGE_RELATION_RE.test(value));
  const source = relations.some((value) => value.toLowerCase() === "source");
  if ((lineage || source) && item.direction !== "linked") {
    if (item.direction === "outgoing") return child;
    return lineage ? "Parent" : "Source";
  }
  if (relations.some((value) => value.toLowerCase() === "references") && item.direction !== "linked") {
    return item.direction === "incoming" ? "Referenced" : "References this";
  }
  // A primer relation sits beside Type "Primer", so name the role rather than
  // the kind again: this construct used the primer, or the primer targets it.
  if (item.group === "primers" || relations.some((value) => /primer/i.test(value))) {
    if (item.direction === "outgoing") return "Primer used";
    if (item.direction === "incoming") return "Targets this";
  }
  const raw = item.references[0] || item.relation;
  // A body link names the note it comes from: an incoming edge is a note that links here.
  if (raw.toLowerCase() === "links to") return item.direction === "incoming" ? "Links to this" : item.direction === "outgoing" ? "Linked from this" : "Linked note";
  const label = raw.replace(/^molbio[-_]/i, "").replace(/[-_]+/g, " ").trim();
  return label ? label.charAt(0).toUpperCase() + label.slice(1) : "Linked note";
}

/** Stable fingerprint of what the table shows; equal fingerprints skip a re-render. */
export function workbenchRelationsSignature(relations: MolecularWorkbenchRelations): string {
  const rows = relations.relevantItems.map((item) => [
    item.path,
    item.title,
    item.type,
    item.group,
    item.direction,
    item.relation,
    item.references.join("|"),
    item.sources.join("|"),
    item.verdict,
    item.missingParent,
  ].join("\u0001"));
  return [relations.importSource?.name, relations.importSource?.path, ...rows].join("\u0002");
}

// ── Live refresh ──────────────────────────────────────────────────────────

/** The slice of MolBioGraphIndex the Relations tab consumes. */
export interface WorkbenchRelationsFactsSource<F> {
  /** Coherent commits only; replays the current result on subscribe. Null when bound to another App. */
  subscribe(app: App, listener: (facts: F) => void): (() => void) | null;
  getOrInit(app: App): Promise<F>;
}

export interface WorkbenchRelationsLiveRefreshOptions<F> {
  app: App;
  source: WorkbenchRelationsFactsSource<F>;
  /** True while this Relations table is the visible tab of a shown leaf. */
  isVisible(): boolean;
  /** True once the panel this controller serves has left the document. */
  isDetached(): boolean;
  /** Recompute and re-render in place, keeping the reader's place. */
  refresh(): void;
  /** Coalesces a burst of commits (an agent writing several notes). */
  debounceMs?: number;
  /** Note this table belongs to; a re-mount for the same note inherits the reader's state. */
  ownerPath?: string;
  /** Reads the reader's filter/sort/selection/scroll from this table. */
  captureUi?(): WorkbenchRelationsUiState | null;
  attachmentPaths?(): ReadonlySet<string> | undefined;
  commitKey?(facts: F): string;
  isLoading?(): boolean;
}

type WorkspaceEventSource = {
  on?: (name: string, callback: () => void) => unknown;
  offref?: (ref: unknown) => void;
};

/**
 * Keeps an open Relations table current with committed graph-index
 * generations. The index computes per-file deltas; this controller only
 * re-projects the open note's neighborhood after a commit it has not yet
 * shown. While the tab is hidden or the view is closed it holds no index
 * subscription and does no work; showing the tab again catches up once.
 */
export class WorkbenchRelationsLiveRefresh<F> {
  private stop: (() => void) | null = null;
  private seen: F | undefined;
  private seenKey: string | undefined;
  private pending = false;
  private timer: number | null = null;
  private active = true;
  private disposed = false;
  private attachGeneration = 0;
  private readonly workspaceRefs: unknown[] = [];
  private readonly vaultRefs: EventRef[] = [];

  constructor(private readonly opts: WorkbenchRelationsLiveRefreshOptions<F>) {
    // Binary/FASTA evidence changes do not commit a Markdown graph delta.
    // They can still change a Sanger verdict or an import source link.
    const sourceChanged = (file: { path: string }, oldPath?: string): void => {
      if (this.disposed) return;
      const dependencies = opts.attachmentPaths?.();
      const folder = "children" in file;
      const affects = (path: string): boolean => {
        // A subscriber without a dependency list keeps the original non-Markdown refresh.
        if (!opts.attachmentPaths) return !/\.md$/i.test(path);
        if (!dependencies?.size || (/\.md$/i.test(path) && !folder)) return false;
        return dependencies.has(path) || (folder && [...dependencies].some((dep) => dep.startsWith(`${path}/`)));
      };
      if (!affects(file.path) && !(oldPath && affects(oldPath))) return;
      this.pending = true;
      this.schedule();
    };
    for (const ref of [
      opts.attachmentPaths && opts.app.vault?.on?.("create", sourceChanged),
      opts.app.vault?.on?.("modify", sourceChanged),
      opts.app.vault?.on?.("delete", sourceChanged),
      opts.app.vault?.on?.("rename", sourceChanged),
    ]) {
      if (ref) this.vaultRefs.push(ref);
    }
    const workspace = opts.app.workspace as unknown as WorkspaceEventSource | undefined;
    if (typeof workspace?.on === "function") {
      for (const name of ["active-leaf-change", "layout-change"]) {
        this.workspaceRefs.push(workspace.on(name, () => this.resume()));
      }
    }
    this.attach();
  }

  get subscribed(): boolean {
    return this.stop !== null;
  }

  loadSettled(): void {
    if (this.pending) this.schedule();
  }

  /**
   * Reader state for a table that replaces this one for the same note (an
   * edit to the open note re-mounts the tab). Null for a different note.
   */
  takeUiState(ownerPath: string): WorkbenchRelationsUiState | null {
    if (this.disposed || !this.opts.captureUi || this.opts.ownerPath !== ownerPath) return null;
    try {
      return this.opts.captureUi();
    } catch {
      return null;
    }
  }

  /** Follow the Workbench tab strip: only the visible Relations tab listens. */
  setActive(active: boolean): void {
    if (this.disposed) return;
    this.active = active;
    if (active) this.resume();
    else this.detach();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detach();
    const workspace = this.opts.app.workspace as unknown as WorkspaceEventSource | undefined;
    for (const ref of this.workspaceRefs) workspace?.offref?.(ref);
    this.workspaceRefs.length = 0;
    for (const ref of this.vaultRefs) this.opts.app.vault?.offref?.(ref);
    this.vaultRefs.length = 0;
  }

  private attach(): void {
    if (this.disposed || this.stop) return;
    const generation = ++this.attachGeneration;
    const listener = (facts: F): void => this.onCommit(facts);
    const stop = this.opts.source.subscribe(this.opts.app, listener);
    if (stop) {
      this.stop = stop;
      return;
    }
    // The index is not bound to this App yet. Bind it with one read, then
    // subscribe; that read's result is what the first render consumed.
    void this.opts.source.getOrInit(this.opts.app).then((facts) => {
      if (this.disposed || !this.active || this.stop || generation !== this.attachGeneration) return;
      if (this.seen === undefined) this.onCommit(facts);
      const retry = this.opts.source.subscribe(this.opts.app, listener);
      if (retry) this.stop = retry;
    }).catch(() => undefined);
  }

  private detach(): void {
    this.attachGeneration++;
    this.stop?.();
    this.stop = null;
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private onCommit(facts: F): void {
    if (this.disposed || facts === this.seen) return;
    const key = this.opts.commitKey?.(facts);
    const changed = this.seen !== undefined && (key === undefined || key !== this.seenKey);
    this.seen = facts;
    this.seenKey = key;
    if (!changed) return;
    this.pending = true;
    this.schedule();
  }

  private schedule(): void {
    if (this.timer !== null || this.disposed) return;
    this.timer = window.setTimeout(() => {
      this.timer = null;
      this.flush();
    }, this.opts.debounceMs ?? 120);
  }

  private flush(): void {
    if (this.disposed || !this.pending) return;
    if (this.opts.isDetached()) {
      this.dispose();
      return;
    }
    if (!this.active || !this.opts.isVisible()) {
      // Hidden: release the index until the tab is shown again.
      this.detach();
      return;
    }
    if (this.opts.isLoading?.()) return;
    this.pending = false;
    this.opts.refresh();
  }

  private resume(): void {
    if (this.disposed || !this.active) return;
    if (this.opts.isDetached()) {
      this.dispose();
      return;
    }
    if (!this.opts.isVisible()) return;
    if (!this.stop) {
      // Vault events while unsubscribed only marked the index stale. One read
      // rebuilds it; that commit reaches us through the new subscription.
      this.attach();
      void this.opts.source.getOrInit(this.opts.app)
        .then((facts) => this.onCommit(facts))
        .catch(() => undefined);
    }
    if (this.pending) this.schedule();
  }
}

// ── Reader state across a live re-render ──────────────────────────────────

export interface WorkbenchRelationsUiState {
  filter: string | null;
  query: string | null;
  sort: { col: number; dir: "asc" | "desc" } | null;
  checkedPaths: string[];
  focus:
    | { kind: "row"; path: string; part: "title" | "check" }
    | { kind: "control"; selector: string; selectionStart: number | null; selectionEnd: number | null }
    | null;
  bodyScrollTop: number;
  tableScrollLeft: number;
}

const RELATIONS_CONTROL_SELECTORS = [
  ".molbio-molecular-workbench-relevant-toolbar select",
  ".molbio-molecular-workbench-relevant-search input",
  ".molbio-molecular-workbench-relevant-row--head .molbio-molecular-workbench-relevant-check input",
] as const;

/** Read filter, search, sort, checked rows, focus, and scroll from a rendered table. */
export function captureWorkbenchRelationsUiState(body: HTMLElement): WorkbenchRelationsUiState {
  const filter = body.querySelector<HTMLSelectElement>(RELATIONS_CONTROL_SELECTORS[0]);
  const search = body.querySelector<HTMLInputElement>(RELATIONS_CONTROL_SELECTORS[1]);
  const heads = Array.from(body.querySelectorAll<HTMLElement>(".molbio-molecular-workbench-relevant-th"));
  let sort: WorkbenchRelationsUiState["sort"] = null;
  heads.forEach((th, col) => {
    if (th.classList.contains("is-sort-asc")) sort = { col, dir: "asc" };
    else if (th.classList.contains("is-sort-desc")) sort = { col, dir: "desc" };
  });
  const checkedPaths = Array.from(body.querySelectorAll<HTMLElement>(".molbio-molecular-workbench-relevant-row--item"))
    .filter((row) => row.querySelector<HTMLInputElement>(".molbio-molecular-workbench-relevant-check input")?.checked)
    .map((row) => row.dataset.relationKey ?? row.dataset.path ?? "")
    .filter(Boolean);
  const active = body.ownerDocument.activeElement as HTMLElement | null;
  let focus: WorkbenchRelationsUiState["focus"] = null;
  if (active && body.contains(active)) {
    const row = active.closest<HTMLElement>(".molbio-molecular-workbench-relevant-row--item");
    const rowKey = row?.dataset.relationKey ?? row?.dataset.path;
    if (rowKey) {
      focus = {
        kind: "row",
        path: rowKey,
        part: active.closest(".molbio-molecular-workbench-relevant-check") ? "check" : "title",
      };
    } else {
      const selector = RELATIONS_CONTROL_SELECTORS.find((candidate) => active.matches(candidate));
      if (selector) {
        const input = active as HTMLInputElement;
        focus = {
          kind: "control",
          selector,
          selectionStart: typeof input.selectionStart === "number" ? input.selectionStart : null,
          selectionEnd: typeof input.selectionEnd === "number" ? input.selectionEnd : null,
        };
      }
    }
  }
  return {
    filter: filter?.value ?? null,
    query: search?.value ?? null,
    sort,
    checkedPaths,
    focus,
    bodyScrollTop: body.scrollTop,
    tableScrollLeft: body.querySelector<HTMLElement>(".molbio-molecular-workbench-relevant-table")?.scrollLeft ?? 0,
  };
}

/**
 * Re-apply a captured reader state to a freshly rendered table through its own
 * controls, so the table's filter/sort/selection bookkeeping stays the single
 * source of truth. Rows that no longer exist simply drop out of the selection.
 */
export function restoreWorkbenchRelationsUiState(body: HTMLElement, state: WorkbenchRelationsUiState): void {
  const doc = body.ownerDocument;
  const view = doc.defaultView;
  const fire = (target: HTMLElement, type: string): void => {
    target.dispatchEvent(view ? new view.Event(type, { bubbles: true }) : new Event(type, { bubbles: true }));
  };
  const filter = body.querySelector<HTMLSelectElement>(RELATIONS_CONTROL_SELECTORS[0]);
  if (filter && state.filter !== null && state.filter !== filter.value) {
    // A type that vanished from this neighborhood falls back to All.
    const available = Array.from(filter.options).some((option) => option.value === state.filter);
    filter.value = available ? state.filter : "all";
    fire(filter, "change");
  }
  const search = body.querySelector<HTMLInputElement>(RELATIONS_CONTROL_SELECTORS[1]);
  if (search && state.query) {
    search.value = state.query;
    fire(search, "input");
  }
  if (state.sort) {
    const th = body.querySelectorAll<HTMLElement>(".molbio-molecular-workbench-relevant-th")[state.sort.col];
    if (th) {
      th.click();
      if (state.sort.dir === "desc") th.click();
    }
  }
  if (state.checkedPaths.length > 0) {
    const wanted = new Set(state.checkedPaths);
    for (const row of Array.from(body.querySelectorAll<HTMLElement>(".molbio-molecular-workbench-relevant-row--item"))) {
      const check = row.querySelector<HTMLInputElement>(".molbio-molecular-workbench-relevant-check input");
      if (!check || check.disabled || !wanted.has(row.dataset.relationKey ?? row.dataset.path ?? "")) continue;
      check.checked = true;
      fire(check, "change");
    }
  }
  body.scrollTop = state.bodyScrollTop;
  const table = body.querySelector<HTMLElement>(".molbio-molecular-workbench-relevant-table");
  if (table) table.scrollLeft = state.tableScrollLeft;
  const focus = state.focus;
  if (!focus) return;
  let target: HTMLElement | null = null;
  if (focus.kind === "row") {
    const row = Array.from(body.querySelectorAll<HTMLElement>(".molbio-molecular-workbench-relevant-row--item"))
      .find((candidate) => (candidate.dataset.relationKey ?? candidate.dataset.path) === focus.path && !candidate.hidden);
    target = row?.querySelector<HTMLElement>(focus.part === "check"
      ? ".molbio-molecular-workbench-relevant-check input"
      : ".molbio-molecular-workbench-relevant-title") ?? null;
  } else {
    target = body.querySelector<HTMLElement>(focus.selector);
  }
  if (!target) return;
  target.focus({ preventScroll: true });
  if (focus.kind === "control" && focus.selectionStart !== null && target.tagName === "INPUT") {
    try {
      (target as HTMLInputElement).setSelectionRange(focus.selectionStart, focus.selectionEnd ?? focus.selectionStart);
    } catch { /* checkbox inputs have no text selection */ }
  }
}

function readStringList(value: unknown): string[] {
  if (value == null) return [];
  if (typeof value === "string") return parseInlineList(value);
  if (Array.isArray(value)) return value.flatMap((entry) => readStringList(entry));
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const candidate =
      readFirstString(obj.path)
      ?? readFirstString(obj.name)
      ?? readFirstString(obj.note)
      ?? readFirstString(obj.target)
      ?? readFirstString(obj.value);
    return candidate ? [candidate] : [];
  }
  return [];
}

function parseInlineList(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  return trimmed
    .split(/[,;\n]+/)
    .map(cleanLinkText)
    .filter((part) => part.length > 0);
}

function readFirstString(value: unknown): string | undefined {
  if (typeof value === "string") {
    const cleaned = cleanLinkText(value);
    return cleaned.length > 0 ? cleaned : undefined;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const candidate = readFirstString(entry);
      if (candidate) return candidate;
    }
  }
  return undefined;
}

function cleanLinkText(raw: string): string {
  return String(raw ?? "")
    .trim()
    .replace(/^\[\[/, "")
    .replace(/\]\]$/, "")
    .split("|")[0]
    .split("#")[0]
    .trim();
}

function normalizeVaultPath(raw: string): string {
  const cleaned = cleanLinkText(raw).replace(/^\/+/, "");
  if (!cleaned) return "";
  if (isExternalPath(cleaned)) return cleaned;
  const basename = cleaned.split("/").pop() ?? cleaned;
  return /\.[^./\\]+$/.test(basename) ? cleaned : `${cleaned}.md`;
}

function samePath(a: string, b: string): boolean {
  return normalizeVaultPath(a).toLowerCase() === normalizeVaultPath(b).toLowerCase();
}

function isExternalPath(path: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(path);
}

function titleFromPath(path: string): string {
  const basename = path.split("/").filter(Boolean).pop() ?? path;
  return basename.replace(/\.[^.]+$/, "") || basename || "(untitled)";
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.trim().length > 0))]
    .sort((a, b) => a.localeCompare(b));
}

function titleCase(value: string): string {
  const cleaned = value.trim().replace(/[-_]+/g, " ");
  if (!cleaned) return "Graph";
  return cleaned.replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function stableRelationId(seed: string): string {
  let hash = 2166136261;
  for (let idx = 0; idx < seed.length; idx++) {
    hash ^= seed.charCodeAt(idx);
    hash = Math.imul(hash, 16777619);
  }
  return `wb-rel-${(hash >>> 0).toString(36)}`;
}

function isFileLike(value: unknown): value is TFile {
  return !!value
    && typeof value === "object"
    && "path" in (value as Record<string, unknown>)
    && !("children" in (value as Record<string, unknown>));
}
