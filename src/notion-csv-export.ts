import { buildInventoryIndex } from "./notebook-inventory";
import { analyzeNotebookSubject, buildMolBioIdCounts, type NotebookReviewSubject } from "./notebook-review";
import { classifyNotebookKind } from "./notebook-classify";
import { isResearchFrontmatterPrivate } from "./notebook-research";
import { effectiveMolBioNodeState } from "./notebook-bases-metadata";
import { neutralizeSpreadsheetFormula } from "./plasmid/feature-table-csv";
import { parseSourceFrontmatter } from "./util/source-frontmatter";
import { readCloningNoteMetadata, readStoredCloningNoteMetadata } from "./cloning-note-metadata";
import { exportRootsFromPaths, isDefaultScopePath } from "./vault-scope";

export const NOTION_INVENTORY_COLUMNS = [
  "Name", "Kind", "MolBio ID", "Location", "Amount", "Status", "Linked construct", "Source note", "Updated",
] as const;

export const NOTION_REVIEW_COLUMNS = [
  "Title", "Kind", "Review reasons", "Folder", "Vault path", "MolBio ID", "Modified",
] as const;

export const NOTION_PLASMID_COLUMNS = [
  "Title", "MolBio ID", "Length (bp)", "Topology", "Folder", "Vault path", "Modified",
] as const;

export const NOTION_EXPERIMENT_COLUMNS = [
  "Title", "MolBio ID", "Project", "Date", "Status", "Folder", "Vault path", "Modified",
] as const;

export interface NotionCsvNote {
  path: string;
  frontmatter: Record<string, unknown> | null;
  content?: string;
  modified?: number;
}

export interface NotionCsvTable {
  csv: string;
  rowCount: number;
  excludedPrivate: number;
  excludedExports: number;
  excludedQuarantined?: number;
}

export interface NotionCsvExports {
  inventory: NotionCsvTable;
  reviewQueue: NotionCsvTable;
  plasmids: NotionCsvTable;
  experiments: NotionCsvTable;
  skippedPaths: string[];
}

export async function collectNotionCsvExports<File extends { path: string; stat: { mtime: number } }>(input: {
  files: readonly File[];
  read: (file: File) => Promise<string>;
  vaultPaths: readonly string[];
}): Promise<NotionCsvExports> {
  const notes: NotionCsvNote[] = [];
  const skippedPaths: string[] = [];
  for (const file of input.files) {
    const content = await input.read(file);
    const parsed = parseSourceFrontmatter(content);
    if (parsed.present && !parsed.frontmatter) {
      skippedPaths.push(file.path);
      continue;
    }
    notes.push({ path: file.path, frontmatter: parsed.frontmatter, content, modified: file.stat.mtime });
  }
  return buildNotionCsvExports({ notes, skippedPaths, vaultPaths: input.vaultPaths });
}

function textField(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function inventoryKind(fm: Record<string, unknown> | null): boolean {
  const value = fm?.["molbio-kind"];
  return typeof value === "string"
    ? value.trim().toLowerCase() === "inventory"
    : Array.isArray(value) && value.some((part) => typeof part === "string" && part.trim().toLowerCase() === "inventory");
}

function noteId(note: NotionCsvNote, kind: string): string {
  const fm = note.frontmatter ?? {};
  const declared = textField(fm["molbio-kind"]);
  return textField(fm.molbio_id) || textField(fm["molbio-id"])
    || (kind === "inventory" ? textField(fm.id) || textField(fm.inventoryId) || textField(fm.uid)
      : declared === "inventory-operation" ? textField(fm["operation-id"])
        : declared === "inventory-transaction" ? textField(fm["transaction-id"]) : "");
}

function noteTitle(note: NotionCsvNote): string {
  return textField(note.frontmatter?.title) || textField(note.frontmatter?.name)
    || note.path.split("/").pop()!.replace(/\.md$/i, "");
}

function isoDate(epoch: number | undefined): string {
  if (typeof epoch !== "number" || !Number.isFinite(epoch) || epoch < 0) return "";
  const date = new Date(epoch);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

function timestampEpoch(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function folderOf(path: string): string {
  return path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "/";
}

function csvField(value: string): string {
  const safe = neutralizeSpreadsheetFormula(value);
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function csv(columns: readonly string[], rows: readonly (readonly string[])[]): string {
  return `\uFEFF${[columns, ...rows].map((row) => row.map(csvField).join(",")).join("\r\n")}\r\n`;
}

function linkedConstruct(path: string | undefined, privateNames: ReadonlySet<string>): string {
  if (!path) return "";
  const name = path.replace(/^\[\[/, "").replace(/\]\]$/, "").split("|")[0].split("/").pop()!.replace(/\.md$/i, "");
  return privateNames.has(name.toLowerCase()) ? "" : name;
}

/** One-way MolBio → Notion snapshots. Only allowlisted metadata reaches CSV. */
export function buildNotionCsvExports(input: {
  notes: readonly NotionCsvNote[];
  skippedPaths?: readonly string[];
  vaultPaths?: readonly string[];
}): NotionCsvExports {
  const exportRoots = exportRootsFromPaths(input.vaultPaths ?? input.notes.map((note) => note.path));
  const scoped: NotionCsvNote[] = [];
  const privateNames = new Set<string>();
  const excluded = {
    inventoryPrivate: 0, inventoryExports: 0,
    reviewPrivate: 0, reviewExports: 0,
    plasmidPrivate: 0, plasmidExports: 0,
    experimentPrivate: 0, experimentExports: 0,
  };

  for (const note of input.notes) {
    const inventory = inventoryKind(note.frontmatter);
    const kind = inventory ? "inventory" : classifyNotebookKind({ frontmatter: note.frontmatter, content: note.content, path: note.path });
    const inScope = isDefaultScopePath(note.path, { exportRoots });
    const privateNote = isResearchFrontmatterPrivate(note.frontmatter);
    if (privateNote) privateNames.add(note.path.split("/").pop()!.replace(/\.md$/i, "").toLowerCase());
    if (!inScope) {
      if (inventory) excluded.inventoryExports++;
      excluded.reviewExports++;
      if (kind === "plasmid") excluded.plasmidExports++;
      if (kind === "experiment") excluded.experimentExports++;
    } else if (privateNote) {
      if (inventory) excluded.inventoryPrivate++;
      excluded.reviewPrivate++;
      if (kind === "plasmid") excluded.plasmidPrivate++;
      if (kind === "experiment") excluded.experimentPrivate++;
    } else {
      scoped.push(note);
    }
  }

  const inventory = buildInventoryIndex({
    candidates: scoped.filter((note) => inventoryKind(note.frontmatter))
      .map((note) => ({ path: note.path, frontmatter: note.frontmatter })),
  });
  const noteByPath = new Map(scoped.map((note) => [note.path, note]));
  const inventoryRows = inventory.items.sort((a, b) => a.path.localeCompare(b.path)).map((item) => {
    const note = noteByPath.get(item.path);
    const hiddenUpdatedAt = note ? readStoredCloningNoteMetadata(note.content ?? "").updatedAt : undefined;
    const updatedAt = timestampEpoch(hiddenUpdatedAt) ?? item.updatedAt;
    const location = [item.location.freezer, item.location.shelf, item.location.box, item.location.well]
      .filter((part): part is string => Boolean(part)).join(" / ");
    return [item.name, item.kind, item.id, location, item.amount ?? "", item.status,
      linkedConstruct(item.plasmidPath, privateNames), item.path, isoDate(updatedAt ?? note?.modified)];
  });

  const plasmidRows: string[][] = [];
  const experimentRows: string[][] = [];
  for (const note of scoped.sort((a, b) => a.path.localeCompare(b.path))) {
    const kind = classifyNotebookKind({ frontmatter: note.frontmatter, content: note.content, path: note.path });
    const fm = readCloningNoteMetadata(note.content ?? "", note.frontmatter);
    if (kind === "plasmid") {
      const length = fm["molbio-length"] ?? fm.length ?? fm["length-bp"];
      plasmidRows.push([noteTitle(note), noteId(note, kind), typeof length === "number" && Number.isFinite(length) ? String(length) : "",
        textField(fm["molbio-topology"]) || textField(fm.topology), folderOf(note.path), note.path, isoDate(note.modified)]);
    } else if (kind === "experiment") {
      const state = textField(fm["molbio-status"]) || textField(fm.status) || textField(fm.state)
        || effectiveMolBioNodeState(fm);
      experimentRows.push([noteTitle(note), noteId(note, kind),
        linkedConstruct(textField(fm.project) || textField(fm["molbio-project"]), privateNames),
        textField(fm.date) || textField(fm.created),
        state,
        folderOf(note.path), note.path, isoDate(note.modified)]);
    }
  }

  const subjects = scoped.map((note) => {
    const kind = inventoryKind(note.frontmatter) ? "inventory" : classifyNotebookKind({ frontmatter: note.frontmatter, content: note.content, path: note.path });
    const fm = readCloningNoteMetadata(note.content ?? "", note.frontmatter);
    const subject: NotebookReviewSubject = {
      kind, name: noteTitle(note), path: note.path, frontmatter: fm, content: note.content,
      molbioId: noteId(note, kind),
      hasSequence: typeof fm["molbio-has-sequence"] === "boolean" ? fm["molbio-has-sequence"] as boolean
        : typeof fm["has-sequence"] === "boolean" ? fm["has-sequence"] : null,
      staleMetadata: kind === "plasmid" && (
        fm["molbio-last-sync"] == null
        || (fm["molbio-gc"] == null && fm["gc-percent"] == null && fm.gc == null)
        || (fm["molbio-features"] == null && fm["molbio-feature-count"] == null && fm["feature-count"] == null)
        || (fm["molbio-has-sequence"] == null && fm["has-sequence"] == null)
      ),
    };
    return { note, subject };
  });
  const context = {
    molbioIdCounts: buildMolBioIdCounts(subjects.map(({ subject }) => subject)),
    knownNotePaths: subjects.map(({ note }) => note.path),
    knownNoteNames: subjects.map(({ subject }) => subject.name),
  };
  const reviewRows = subjects.sort((a, b) => a.note.path.localeCompare(b.note.path)).flatMap(({ note, subject }) => {
    const review = analyzeNotebookSubject(subject, context);
    if (review.status !== "needs-review") return [];
    const folder = note.path.includes("/") ? note.path.slice(0, note.path.lastIndexOf("/")) : "/";
    return [[subject.name, subject.kind, review.reasons.filter((reason) => reason.severity !== "info")
      .map((reason) => reason.label).join("; "), folder, note.path, subject.molbioId ?? "", isoDate(note.modified)]];
  });

  return {
    skippedPaths: [...(input.skippedPaths ?? [])].sort((a, b) => a.localeCompare(b)),
    inventory: {
      csv: csv(NOTION_INVENTORY_COLUMNS, inventoryRows), rowCount: inventoryRows.length,
      excludedPrivate: excluded.inventoryPrivate, excludedExports: excluded.inventoryExports,
      excludedQuarantined: inventory.quarantined.length,
    },
    reviewQueue: {
      csv: csv(NOTION_REVIEW_COLUMNS, reviewRows), rowCount: reviewRows.length,
      excludedPrivate: excluded.reviewPrivate, excludedExports: excluded.reviewExports,
    },
    plasmids: {
      csv: csv(NOTION_PLASMID_COLUMNS, plasmidRows), rowCount: plasmidRows.length,
      excludedPrivate: excluded.plasmidPrivate, excludedExports: excluded.plasmidExports,
    },
    experiments: {
      csv: csv(NOTION_EXPERIMENT_COLUMNS, experimentRows), rowCount: experimentRows.length,
      excludedPrivate: excluded.experimentPrivate, excludedExports: excluded.experimentExports,
    },
  };
}
