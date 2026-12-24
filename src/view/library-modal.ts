import { viewAction } from "./view-action";
import { savedReviewStandingLabel } from "./direct-review-standing";
/**
 * library-modal.ts — Searchable, sortable plasmid library modal.
 *
 * Shows all plasmid notes in the vault as a database-style table.
 * Columns: name, length (bp), topology, features, GC%, unique cutters,
 * verification, folder.
 * Rows follow the file explorer's conventions (file-row-conventions.ts):
 * click opens (Cmd/Ctrl for a new tab), right-click shows the file menu,
 * dragging carries the file, Cmd-hover previews. Rows are keyboard
 * focusable. Search to filter, click headers to sort. Tag chip row and a
 * collapsible folder tree for faceted filtering; dropping rows on a folder
 * moves the notes.
 */

import { App, Keymap, Menu, TAbstractFile, TFile, TFolder, setIcon, type EventRef, type HoverPopover } from "obsidian";
import { notify } from "../util/notify";
import { vaultPathLockKey, withVaultPathLocks } from "../vault-write-lock";
import { vaultLocalStorageKey } from "../util/vault-namespace";
import { annotateDuplicatePlasmidIds, loadFreshVaultPlasmidByPath, loadVaultPlasmidsFromCandidates, loadVaultPlasmids, type VaultPlasmid } from "../vault-utils";
import { splitRowsByVaultScope, vaultExportRoots } from "../vault-scope";
import type { VaultScopeHost } from "../vault-scope";
import { classifyNotebookKind, noteDisplayName } from "../notebook-classify";
import { isResearchFrontmatterPrivate } from "../notebook-research";
import { getMolBioPlugin } from "../plugin-id";
import { getVaultNoteIndex, type VaultNoteIndex, type VaultNoteIndexEntry } from "../vault-note-index";
import { attachFileRowConventions, showFileMenu } from "./file-row-conventions";
import { holdOneTabWorkbenchPlace, openMolecularWorkbenchFile } from "./molecular-workbench-navigation";
import type { WorkbenchTab } from "./molecular-workbench-state";
import { appendMiddleTruncatedName, appendPrivateNoteBadge, createActionButton, rafDebounce } from "./ui-utils";
import { executeWorkbenchCommand } from "./workbench-actions";
import { MolBioModal } from "./molbio-modal";
import { afterFirstPaint } from "./modal-utils";
import { featureSearchMatches, featureSearchText } from "../plasmid/feature-search-text";
import { disambiguatedTitle } from "./home-model";
import { promptDialog } from "./modal-utils";
import { isMap, isScalar, isSeq, parseDocument, stringify } from "../plasmid/yaml-browser";
import { plasmidFeatureCount } from "../plasmid/display-features";
import { COMMON_ENZYMES } from "../plasmid/restrict";

// ────────────────────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────────────────────

export interface LibraryRow {
  vp: VaultPlasmid;
  displayTitle: string;
  secondaryTitle: string | null;
  gc: number;
  uniqueCutters: number;
  /** Annotations shown in the Workbench; the whole-record GenBank source is metadata. */
  featureCount: number;
  folder: string;
  isPrivate: boolean;
  tags: string[];  // deduplicated, lowercase, no leading #
  addedAt: number | null;
  addedSource: "imported" | "created" | "file creation" | null;
  /**
   * Pre-lowercased haystack used by the text search filter. Built once when
   * the row is constructed in `onOpen` so each keystroke does a single
   * `includes()` instead of rebuilding the feature-name string per row.
   * Format: `${name} ${folder} ${topology} ${featureNames+types}` lowercased,
   * which mirrors the original `applyFilter` haystack verbatim.
   */
  searchKey: string;
}

type SortKey = "name" | "length" | "topology" | "features" | "gc" | "uniqueCutters" | "verification" | "added" | "folder";
type SortDir = "asc" | "desc";

interface LibraryColumn {
  key: SortKey;
  label: string;
  /**
   * Explicit column width on the `<th>` for fixed table layout. Name omits it
   * and absorbs the space left by the visible metadata columns.
   *
   * Widths are px, not `ch`: `ch` is the width of one "0" and ignores both
   * the cell's 16px horizontal padding and the sort caret the header appends,
   * so at the 12px table font every one of them would clip its own header
   * ("GC%" → "GC…", "unverified" → "unve…"). They are measured to hold the
   * WIDER of the header-plus-caret and the longest realistic value. Folder is
   * capped at 160px so it cannot crowd Name.
   */
  width?: string;
  /** Right-aligns the header so it sits over its right-aligned values. */
  numeric?: boolean;
}

/**
 * Column spec shared by the real table and the loading skeleton, so the
 * skeleton does not reflow the grid when the vault scan resolves.
 */
const LIBRARY_COLUMNS: readonly LibraryColumn[] = [
  { key: "name", label: "Name" },
  // "1,000,000" in tabular figures, right-aligned.
  { key: "length", label: "bp", width: "84px", numeric: true },
  // Holds the "circular" topology chip including its own chip padding.
  { key: "topology", label: "Topology", width: "92px" },
  // Spelled out: "Feat." was an abbreviation of a word that now fits.
  { key: "features", label: "Features", width: "88px", numeric: true },
  // "100.0%" plus the "GC%" header and its sort caret.
  { key: "gc", label: "GC%", width: "68px", numeric: true },
  { key: "uniqueCutters", label: "Cutters", width: "80px", numeric: true },
  // "Unverified" is the longest verification label.
  { key: "verification", label: "Verify", width: "88px" },
  { key: "added", label: "Added", width: "108px" },
  { key: "folder", label: "Folder", width: "160px" },
] as const;

/** The trailing non-sortable action column, appended after LIBRARY_COLUMNS. */
const LIBRARY_ACTION_COLUMN_LABEL = "Open";
/** `data-col` of the action column; the sort columns use their SortKey. */
const LIBRARY_ACTION_COLUMN_KEY = "open";

/** Columns in the order they fold away. The first is shown as folded whenever any other is. */
const LIBRARY_FOLD_ORDER: readonly SortKey[] = ["uniqueCutters", "gc", "features", "added", "topology", "verification"];

const LIBRARY_SKELETON_COLUMNS: readonly { key: string; label: string; width?: string }[] = [
  ...LIBRARY_COLUMNS.map((column) => ({ key: column.key, label: column.label, width: column.width })),
  { key: LIBRARY_ACTION_COLUMN_KEY, label: LIBRARY_ACTION_COLUMN_LABEL, width: "64px" },
];

/** `source` for `file-menu` and `hover-link` events raised by library rows. */
const LIBRARY_ROW_SOURCE = "molbio-library";
/** localStorage base key (namespaced per vault) for expanded folder-tree paths. */
const FOLDER_TREE_EXPANDED_KEY = "molbio-library-folder-tree-expanded";
/** Tree key of the "All plasmids" item; real folder keys are vault paths. */
const FOLDER_TREE_ALL_KEY = "";
/** vault-utils records notes at the vault root under this folder sentinel. */
const VAULT_ROOT_FOLDER = "/";

let folderTreeLabelSeq = 0;

/** The Library displays and sorts the same standing from its source-only projection. */
function libraryVerificationLabel(vp: VaultPlasmid): string {
  return vp.verificationNeedsReview ? "Review again" : vp.verificationStanding ? savedReviewStandingLabel(vp.verificationStanding) : formatVerificationLabel(vp.verificationStatus);
}

function formatVerificationLabel(status: string): string {
  if (!status) return "—";
  return status.charAt(0).toUpperCase() + status.slice(1);
}

function frontmatterForPath(app: App, path: string): Record<string, unknown> | undefined {
  const file = app.vault.getAbstractFileByPath(path);
  const metadataCache = (app as App & {
    metadataCache?: { getFileCache?: (file: TFile) => { frontmatter?: unknown } | null };
  }).metadataCache;
  if (!(file instanceof TFile) || !metadataCache?.getFileCache) return undefined;
  return metadataCache.getFileCache(file)?.frontmatter;
}

export function libraryAddedAt(frontmatter?: Record<string, unknown> | null, ctime?: number): number | null {
  for (const raw of [frontmatter?.imported, frontmatter?.created]) {
    const value = raw instanceof Date ? raw.getTime() :
      typeof raw === "number" ? raw : typeof raw === "string" ? parseLibraryDate(raw) : NaN;
    if (Number.isFinite(value)) return value;
  }
  return typeof ctime === "number" && Number.isFinite(ctime) && ctime > 0 ? ctime : null;
}

function parseLibraryDate(value: string): number {
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!dateOnly) return Date.parse(value);
  const [, year, month, day] = dateOnly;
  const local = new Date(0);
  local.setFullYear(Number(year), Number(month) - 1, Number(day));
  local.setHours(0, 0, 0, 0);
  return local.getFullYear() === Number(year) && local.getMonth() === Number(month) - 1 && local.getDate() === Number(day)
    ? local.getTime() : NaN;
}

function libraryAddedSource(frontmatter?: Record<string, unknown> | null, ctime?: number): LibraryRow["addedSource"] {
  for (const key of ["imported", "created"] as const) {
    if (libraryAddedAt({ [key]: frontmatter?.[key] }) !== null) return key;
  }
  return typeof ctime === "number" && Number.isFinite(ctime) && ctime > 0 ? "file creation" : null;
}

export function addedWithinLast30Days(addedAt: number | null, now = Date.now()): boolean {
  if (addedAt === null || addedAt > now) return false;
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - 29);
  return addedAt >= start.getTime();
}

export function addLibraryTagToFrontmatter(frontmatter: Record<string, unknown>, tag: string): void {
  const existing: unknown[] = Array.isArray(frontmatter.tags) ? frontmatter.tags :
    typeof frontmatter.tags === "string" ? frontmatter.tags.split(/[\s,]+/) : [];
  const tags = existing.filter((value): value is string => typeof value === "string" && value.trim() !== "");
  if (!tags.some((value) => value.replace(/^#/, "").toLowerCase() === tag.toLowerCase())) {
    frontmatter.tags = typeof frontmatter.tags === "string" ? `${frontmatter.tags.trimEnd()} ${tag}` : [...tags, tag];
  }
}

/** Add a tag without reserializing unrelated frontmatter or changing tag style. */
export function addLibraryTagToSource(source: string, tag: string): string {
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const yamlTag = stringify(tag, { blockQuote: false, lineWidth: 0 }).trimEnd();
  const empty = source.match(/^(\uFEFF?---[ \t]*\r?\n)(---[ \t]*(?:\r?\n|$))/);
  if (empty) return empty[1] + `tags: [${yamlTag}]${newline}` + source.slice(empty[1].length);
  const match = source.match(/^(\uFEFF?---[ \t]*\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/);
  if (!match) {
    if (/^\uFEFF?---[ \t]*(?:\r?\n|$)/.test(source)) throw new Error("Cannot add a tag to unterminated YAML frontmatter.");
    const bom = source.startsWith("\uFEFF") ? "\uFEFF" : "";
    return `${bom}---${newline}tags: [${yamlTag}]${newline}---${newline}${source.slice(bom.length)}`;
  }
  const body = match[2];
  const doc = parseDocument(body, { uniqueKeys: true, stringKeys: true, keepSourceTokens: true, logLevel: "silent" });
  if (doc.errors.length || !isMap(doc.contents)) throw new Error("Cannot add a tag to malformed YAML frontmatter.");
  const pair = doc.contents.items.find((item) => isScalar(item.key) && item.key.value === "tags");
  const value = pair?.value;
  const existing = value?.toJSON();
  const tags = Array.isArray(existing) ? existing : typeof existing === "string" ? existing.split(/[\s,]+/) : [];
  if (tags.some((entry) => typeof entry === "string" && entry.replace(/^#/, "").toLowerCase() === tag.toLowerCase())) return source;
  let at: number;
  let insert: string;
  if (!pair) {
    at = match[1].length + body.length;
    insert = `${body.endsWith("\n") || !body ? "" : newline}tags: [${yamlTag}]`;
  } else if (isScalar(value)) {
    if (value.type === "BLOCK_FOLDED" || value.type === "BLOCK_LITERAL") {
      throw new Error("Cannot safely edit block scalar tags.");
    }
    const range = value.range;
    if (!range) throw new Error("Cannot locate the tags value.");
    at = match[1].length + range[1];
    if (value.value === null && !value.tag) {
      const start = match[1].length + range[0];
      const leftSpace = /[ \t]/.test(body[range[0] - 1] ?? "") ? "" : " ";
      const rightSpace = body[range[1]] === "#" ? " " : "";
      return source.slice(0, start) + `${leftSpace}[${yamlTag}]${rightSpace}` + source.slice(at);
    }
    if (typeof value.value !== "string") throw new Error("Tags must be text or a list.");
    if (value.type === "QUOTE_DOUBLE" || value.type === "QUOTE_SINGLE") at--;
    insert = ` ${tag}`;
  } else if (isSeq(value)) {
    const range = value.range;
    if (!range) throw new Error("Cannot locate the tags list.");
    if (value.flow) {
      const close = range[1] - 1;
      const token = value.srcToken;
      const tail = token?.type === "flow-collection" ? token.items.at(-1) : undefined;
      const trailingComma = tail && !tail.key && !tail.value && tail.start.some((part) => part.type === "comma");
      const lineStart = body.lastIndexOf("\n", close - 1) + 1;
      const startsLine = !body.slice(lineStart, close).trim();
      const padding = startsLine ? " ".repeat(Math.max(0, (token?.indent ?? 0) + 1 - (close - lineStart))) : "";
      const separator = !value.items.length ? "" : trailingComma ? (startsLine ? "" : " ") : ", ";
      at = match[1].length + close;
      insert = `${padding}${separator}${yamlTag}`;
    } else {
      const end = range[1];
      at = match[1].length + end;
      const last = value.items.at(-1);
      const itemStart = last?.range?.[0] ?? range[0];
      const lineStart = body.lastIndexOf("\n", itemStart - 1) + 1;
      const seqLineStart = body.lastIndexOf("\n", range[0] - 1) + 1;
      const prefix = body.slice(lineStart, itemStart).match(/^[ \t]*-[ \t]+/)?.[0]
        ?? `${body.slice(seqLineStart, range[0])}- `;
      const item = `${prefix}${yamlTag}`;
      insert = body[end - 1] === "\n" ? `${item}${newline}` : `${newline}${item}`;
    }
  } else {
    throw new Error("Tags must be text or a list.");
  }
  return source.slice(0, at) + insert + source.slice(at);
}

function searchTexts(value: unknown): string[] {
  return (Array.isArray(value) ? value : [value]).filter((text): text is string => typeof text === "string");
}

/** Build the table row model for one indexed plasmid note. */
export function createLibraryRow(vp: VaultPlasmid, frontmatter?: Record<string, unknown> | null, ctime?: number): LibraryRow {
  // Pre-compute the lowercase haystack once per row
  // so `applyFilter` doesn't rebuild featureText.toLowerCase() per row per
  // keystroke. Mirrors the original concat order exactly.
  const featureText = vp.plasmid.features.map(feature => featureSearchText(feature)).join(" ");
  const display = noteDisplayName({ path: vp.path, frontmatter, constructName: vp.name, preferBasename: true });
  // A construct is also found by the name it carries, its aliases and its id,
  // typed with or without punctuation: a rename to a numbered id keeps "pET28a" working.
  const identity = [vp.name, ...searchTexts(frontmatter?.aliases ?? frontmatter?.alias),
    ...searchTexts(frontmatter?.molbio_id ?? frontmatter?.["molbio-id"] ?? frontmatter?.id), vp.plasmid.id]
    .filter((text): text is string => typeof text === "string" && text.trim() !== "").map((text) => text.toLowerCase());
  const compact = identity.map((text) => text.replace(/[^\p{L}\p{N}]+/gu, "")).filter((text) => text && !identity.includes(text));
  const searchKey = `${display.title} ${display.secondary ?? ""} ${vp.folder} ${vp.plasmid.topology} ${featureText} ${identity.join(" ")} ${compact.join(" ")}`.toLowerCase();
  return {
    vp,
    displayTitle: display.title,
    secondaryTitle: display.secondary,
    gc: vp.gc ?? -1,
    // A note without a sequence has no cutter count; -1 shows "—", as GC% does.
    uniqueCutters: vp.uniqueCuttersReady === false ? -1 : vp.uniqueCutters ?? -1,
    featureCount: plasmidFeatureCount(vp.plasmid),
    folder: vp.folder,
    isPrivate: vp.isPrivate === true || isResearchFrontmatterPrivate(frontmatter),
    // Every indexed row is a plasmid, including new notes with molbio-kind
    // but no explicit tags. Keep user tags and the identity facet together.
    tags: [...new Set([...vp.tags, "plasmid"])],
    addedAt: libraryAddedAt(frontmatter, ctime ?? (vp as VaultPlasmid & { ctime?: number }).ctime),
    addedSource: libraryAddedSource(frontmatter, ctime ?? (vp as VaultPlasmid & { ctime?: number }).ctime),
    searchKey,
  };
}

/** Match the name in the visible Library row to the same note label Home uses. */
export function libraryRowTitle(row: LibraryRow, collidingNames: ReadonlySet<string>): string {
  const path = row.vp.path;
  const basename = path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/i, "");
  const repeated = collidingNames.has(row.displayTitle.toLocaleLowerCase())
    ? new Set([row.displayTitle]) : new Set<string>();
  return disambiguatedTitle(row.displayTitle, basename, libraryFolderOfPath(path), repeated);
}

/** Parent folder of a vault path, using the vault-root sentinel for top-level files. */
export function libraryFolderOfPath(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash > 0 ? path.slice(0, slash) : VAULT_ROOT_FOLDER;
}

/** True when a note in `rowFolder` belongs under the selected tree folder (the folder itself or any subfolder). */
export function libraryFolderMatches(rowFolder: string, selectedFolder: string | null): boolean {
  if (selectedFolder === null) return true;
  if (selectedFolder === VAULT_ROOT_FOLDER) return rowFolder === VAULT_ROOT_FOLDER;
  return rowFolder === selectedFolder || rowFolder.startsWith(`${selectedFolder}/`);
}

/**
 * The end of a folder path for a narrow cell: the last two segments behind a
 * leading ellipsis ("…/graph-final-20260919T210950266Z/A"). Shorter paths are
 * returned whole. CSS clips any remaining overflow from the left, so the most
 * specific segment stays visible.
 */
export function libraryFolderTail(folder: string): string {
  if (!folder || folder === VAULT_ROOT_FOLDER) return "Vault root";
  const parts = folder.split("/").filter(Boolean);
  if (parts.length <= 2) return parts.join("/");
  return `…/${parts.slice(-2).join("/")}`;
}

export interface LibraryFolderNode {
  /** Vault path of the folder, e.g. "Projects/run-1/A". */
  path: string;
  /** Last path segment, shown in the tree. */
  name: string;
  /** Plasmid notes in this folder and all of its subfolders. */
  count: number;
  children: LibraryFolderNode[];
}

/**
 * Nest the folders of every library row into a tree. Each row contributes
 * one to its own folder and every ancestor, so a folder's count is what the
 * table shows when that folder is selected. Notes at the vault root are
 * counted separately (`rootCount`); they have no folder node.
 */
export function buildLibraryFolderTree(rowFolders: readonly string[]): { nodes: LibraryFolderNode[]; rootCount: number } {
  const top: LibraryFolderNode[] = [];
  const byPath = new Map<string, LibraryFolderNode>();
  let rootCount = 0;
  for (const folder of rowFolders) {
    if (!folder || folder === VAULT_ROOT_FOLDER) {
      rootCount += 1;
      continue;
    }
    const parts = folder.split("/").filter(Boolean);
    let siblings = top;
    let path = "";
    for (const part of parts) {
      path = path ? `${path}/${part}` : part;
      let node = byPath.get(path);
      if (!node) {
        node = { path, name: part, count: 0, children: [] };
        byPath.set(path, node);
        siblings.push(node);
      }
      node.count += 1;
      siblings = node.children;
    }
  }
  const sortNodes = (nodes: LibraryFolderNode[]): void => {
    nodes.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
    for (const node of nodes) sortNodes(node.children);
  };
  sortNodes(top);
  return { nodes: top, rootCount };
}

/** Every folder path in `rowFolders` plus all of their ancestors (the paths a tree item can select). */
export function libraryFolderPaths(rowFolders: readonly string[]): Set<string> {
  const paths = new Set<string>();
  for (const folder of rowFolders) {
    if (!folder || folder === VAULT_ROOT_FOLDER) {
      paths.add(VAULT_ROOT_FOLDER);
      continue;
    }
    const parts = folder.split("/").filter(Boolean);
    for (let i = 1; i <= parts.length; i++) paths.add(parts.slice(0, i).join("/"));
  }
  return paths;
}

/** Lowercased names that appear more than once in `names`. */
export function libraryCollidingNames(names: Iterable<string>): Set<string> {
  const counts = new Map<string, number>();
  for (const name of names) {
    const key = name.toLocaleLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const colliding = new Set<string>();
  for (const [key, count] of counts) if (count > 1) colliding.add(key);
  return colliding;
}

type DraggedLibraryNote = { path: string; name: string; file: TFile | null };

interface LibraryIntakeHost {
  registerLibraryFileDrop(host: HTMLElement, acceptsFiles: () => boolean): void;
}

export interface LibraryMovePlan {
  moves: Array<{ from: string; to: string }>;
  /** File names that already exist in the destination folder. */
  existing: string[];
  /** File names shared by two or more of the files being moved. */
  duplicates: string[];
}

/**
 * Plan a move of `files` into `destination` ("" is the vault root). The move
 * is refused as a whole when any target path is taken or two moving files
 * share a name; `pathExists` answers for the vault.
 */
export function planLibraryMove(
  files: ReadonlyArray<{ path: string; name: string }>,
  destination: string,
  pathExists: (path: string) => boolean,
): LibraryMovePlan {
  const moves: Array<{ from: string; to: string }> = [];
  const existing: string[] = [];
  const duplicates: string[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    const to = destination ? `${destination}/${file.name}` : file.name;
    if (to === file.path) continue;
    const key = vaultPathLockKey(to);
    if (seen.has(key)) {
      if (!duplicates.includes(file.name)) duplicates.push(file.name);
      continue;
    }
    seen.add(key);
    if (pathExists(to)) {
      existing.push(file.name);
      continue;
    }
    moves.push({ from: file.path, to });
  }
  return { moves, existing, duplicates };
}

function listNames(names: readonly string[]): string {
  const shown = names.slice(0, 3).join(", ");
  return names.length > 3 ? `${shown} and ${names.length - 3} more` : shown;
}

/** Cmd/Ctrl-click and middle-click ask for a Workbench tab of their own. */
function opensInNewWorkbenchTab(evt?: MouseEvent | KeyboardEvent): boolean {
  return Boolean(evt && (Keymap.isModEvent(evt) || ("button" in evt && evt.button === 1)));
}

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

/**
 * Each materialized `<tr>` in the non-virtualized
 * path is tracked with its `LibraryRow` so we can toggle `style.display`
 * on keystroke instead of clearing + recreating the tbody. Eliminates
 * filter-flash + scroll-jump on every input event.
 *
 * The virtualized path (>50 rows) keeps its existing scroll-window
 * rebuild — virtualization fundamentally requires DOM churn, and the
 * filter pass there sorts/filters into `filteredRows` then re-renders
 * a fresh window. We still avoid the keystroke-flash by debouncing,
 * and on the non-virtualized path (most vaults) the show/hide path
 * keeps things instant.
 */
interface MaterializedRow {
  tr: HTMLTableRowElement;
  row: LibraryRow;
}

export class PlasmidLibraryModal extends MolBioModal {
  private rows: LibraryRow[] = [];
  private defaultRows: LibraryRow[] = [];
  private exportRows: LibraryRow[] = [];
  private exportFiles: TFile[] = [];
  private exportRowsLoaded = false;
  private exportLoadPromise: Promise<void> | null = null;
  private includeExports = false;
  private scopedIncludeExports = false;
  private noteIndex: VaultNoteIndex | null = null;
  private offNoteIndex: (() => void) | null = null;
  private indexLoadGeneration = 0;
  private indexedEntrySnapshots = new Map<string, VaultNoteIndexEntry>();
  private indexedScopeKey: string | null = null;
  private pendingIndexPaths = new Set<string>();
  private pendingFullIndexRefresh = false;
  private indexRefreshTimer: number | null = null;
  private indexRefreshIdleId: number | null = null;
  private visibilityDisposers: Array<() => void> = [];
  private indexRefreshRunning = false;
  private indexedRefreshPending = false;
  private bulkIndexWriteDepth = 0;
  private libraryBuilt = false;
  private cutterPaintSession: number | null = null;
  private restoreRowFocusOnReturn = false;
  private filteredRows: LibraryRow[] = [];
  private sortKey: SortKey = "name";
  private sortDir: SortDir = "asc";
  private searchQuery = "";
  private searchInputValue = "";
  private selectedFolder: string | null = null;  // null = all; a folder selects its subfolders too
  private selectedTags: Set<string> = new Set();  // empty = all
  private hasSequenceOnly = false;
  private addedRecentlyOnly = false;
  private tableBody!: HTMLElement;
  private tableWrap!: HTMLElement;
  private statsEl!: HTMLElement;
  private summaryEl: HTMLElement | null = null;
  private bodyEl: HTMLElement | null = null;
  private folderSidebarEl!: HTMLElement;
  /** Folder paths whose children are shown; persisted per vault. */
  private expandedFolders: Set<string> = new Set();
  /** Tree key of the item that holds the folder tree's single tab stop. */
  private folderFocusKey: string = FOLDER_TREE_ALL_KEY;
  /** Row path that holds the table's single tab stop (roving tabindex). */
  private focusedRowPath: string | null = null;
  /** Row path of the note most recently opened from the library. */
  private activeRowPath: string | null = null;
  /** The one-tab place the newest row click holds; an older click opens nothing. */
  private activationPlace: ReturnType<typeof holdOneTabWorkbenchPlace> | undefined;
  /** Files carried by the row drag in progress, for drops on the folder tree. */
  private dragFiles: DraggedLibraryNote[] = [];
  /** Lowercased names shown more than once in the current table view. */
  private collidingNames: Set<string> = new Set();
  /** Page preview (`hover-link`) stores its popover on the hover parent. */
  hoverPopover: HoverPopover | null = null;
  private selectedPaths: Set<string> = new Set();
  private selectionAnchorPath: string | null = null;
  private selectAllCheckbox: HTMLInputElement | null = null;
  private bulkToolbarEl: HTMLElement | null = null;
  private bulkCountEl: HTMLElement | null = null;
  private bulkOpenBtn: HTMLButtonElement | null = null;
  private bulkCopyBtn: HTMLButtonElement | null = null;
  private bulkTagBtn: HTMLButtonElement | null = null;
  private bulkExportBtn: HTMLButtonElement | null = null;
  private bulkCompareBtn: HTMLButtonElement | null = null;
  private compareOpening = false;
  private bulkStatusEl: HTMLElement | null = null;
  /**
   * When the dataset fits below VIRTUAL_THRESHOLD,
   * every row is materialized once and kept mounted. Keystroke filtering
   * toggles `style.display` on each tr; sort changes re-order them but
   * never re-mount. Cleared whenever we cross the virtualization
   * threshold or re-enter via `renderTable`.
   */
  private materializedRows: MaterializedRow[] = [];
  /** Empty-state container — pre-built once and toggled on/off. */
  private emptyTr: HTMLTableRowElement | null = null;
  private emptyTd: HTMLTableCellElement | null = null;
  /** Search query represented by the currently materialized small-vault rows. */
  private materializedSearchQuery = "";

  // Virtualization state. Rows differ in height (a folder line, a warning
  // line), so positions are prefix sums of measured heights, not index x one
  // height: a row's own height once it has rendered, before that the height
  // of a rendered row of the same shape. Both reset when the width changes.
  private rowHeight = 0;          // a plain row; the fallback when nothing lays out
  private rowHeights = new Map<string, number>();
  private shapeHeights = new Map<string, number>();
  private heightsWidth = -1;
  /** Row tops and a path-to-index map for `filteredRows`, kept between scroll frames; dropped when a height, the width or a row changes. */
  private rowOffsetsCache: { rows: LibraryRow[]; offsets: number[]; index: Map<string, number> } | null = null;
  private renderedScrollTop = -1;
  private scrollListenerAdded = false;
  private rafPending = false;     // throttle scroll via requestAnimationFrame
  private scrollRafId = 0;
  private bulkStatusTimer = 0;
  private tagRowEl: HTMLElement | null = null;

  /** Threshold: only virtualize when there are more rows than this. */
  private static readonly VIRTUAL_THRESHOLD = 50;
  /** Number of off-screen rows to keep rendered above/below the viewport. */
  private static readonly BUFFER = 20;
  /** Number of columns in the table. Spanning cells use visibleColumnCount(): with
   *  table-layout: fixed, a colspan wider than the visible header creates phantom
   *  columns that take width from Name (every name collapsed to "…" at 1100 px). */
  private static readonly N_COLS = 10;

  constructor(app: App) {
    super(app, { title: "Plasmid library" });
  }

  async onOpen(): Promise<void> {
    super.onOpen();
    this.libraryBuilt = false;
    this.indexedEntrySnapshots.clear();
    this.pendingIndexPaths.clear();
    this.pendingFullIndexRefresh = false;
    this.indexedRefreshPending = false;
    this.installVisibilityListeners();
    this.installIndexPathListeners();
    const session = this.captureModalSession();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-library-modal");

    const loader = this.renderLoadingShell("Scanning vault for plasmids…");
    this.noteIndex = getVaultNoteIndex(this.app);
    if (this.noteIndex) {
      this.offNoteIndex?.();
      this.offNoteIndex = this.noteIndex.subscribe(() => this.onIndexNotification());
      await this.noteIndex.ensureReady();
      if (!this.isModalSessionCurrent(session)) return;
      this.includeExports = this.noteIndex.includeExports;
      loader.update("Loading indexed metadata…");
      await this.loadIndexedRows(session);
      if (!this.isModalSessionCurrent(session)) return;
    } else {
      // Tolerate modal-only test hosts and older external hosts. The plugin's
      // normal lifecycle initializes the shared index before registering views.
      const plasmids = await loadVaultPlasmids(this.app);
      if (!this.isModalSessionCurrent(session)) return;
      loader.update("Loading indexed metadata…");
      const markdownFiles = this.app.vault.getMarkdownFiles();
      const exportRoots = vaultExportRoots(this.app, markdownFiles);
      const scopedPlasmids = splitRowsByVaultScope(plasmids, { exportRoots }).defaultRows;
      this.defaultRows = scopedPlasmids.flatMap((vp) => {
        const frontmatter = frontmatterForPath(this.app, vp.path);
        const kind = classifyNotebookKind({ frontmatter, path: vp.path, hasPlasmid: true });
        return kind === "plasmid" ? [createLibraryRow(vp, frontmatter, this.fileForPath(vp.path)?.stat?.ctime)] : [];
      });
      this.exportFiles = splitRowsByVaultScope(markdownFiles, { exportRoots }).exportRows;
      this.exportRows = [];
      this.exportRowsLoaded = false;
      this.exportLoadPromise = null;
      await this.loadExportRows(session);
      if (!this.isModalSessionCurrent(session)) return;
    }
    this.applyScopeToLibraryRows();
    this.reconcileFacetsWithRows();

    loader.remove();
    this.libraryBuilt = true;
    this.buildUI();
    if (this.indexedRefreshPending || this.pendingIndexPaths.size > 0 || this.pendingFullIndexRefresh) {
      this.scheduleIndexedRefresh();
    }
  }

  private async loadIndexedRows(session: number): Promise<void> {
    const index = this.noteIndex;
    if (!index) return;
    const generation = ++this.indexLoadGeneration;
    this.indexedScopeKey = index.scopeKey;
    const entries = index.query({
      includeExports: true,
      includeUiFixtures: Boolean((globalThis as VaultScopeHost).__molbioIncludeUiFixtures),
    });
    this.indexedEntrySnapshots = new Map(entries.map((entry) => [entry.path, entry]));
    const candidates = entries.filter((entry) => entry.file.extension.toLowerCase() === "md" && entry.hasPlasmidBlock);
    const plasmids = await loadVaultPlasmidsFromCandidates(this.app, candidates.map((entry) => ({
      file: entry.file,
      sourceText: entry.sourceText,
      mtime: entry.mtime,
      size: entry.size,
    })));
    if (!this.isModalSessionCurrent(session) || generation !== this.indexLoadGeneration || this.noteIndex !== index) return;
    const entryByPath = new Map(candidates.map((entry) => [entry.path, entry]));
    const defaultRows: LibraryRow[] = [];
    const exportRows: LibraryRow[] = [];
    for (const plasmid of plasmids) {
      const entry = entryByPath.get(plasmid.path);
      const frontmatter = entry?.frontmatter ?? undefined;
      const kind = classifyNotebookKind({ frontmatter, path: plasmid.path, hasPlasmid: true });
      if (kind !== "plasmid") continue;
      (entry?.isExport ? exportRows : defaultRows).push(createLibraryRow(plasmid, frontmatter, entry?.file.stat?.ctime));
    }
    this.defaultRows = defaultRows;
    this.exportRows = exportRows;
    this.exportFiles = [];
    this.exportRowsLoaded = true;
    this.exportLoadPromise = null;
    this.includeExports = index.includeExports;
    this.applyScopeToLibraryRows();
    this.reconcileFacetsWithRows();
  }

  private async refreshIndexedRows(): Promise<void> {
    this.cancelScheduledIndexRefresh();
    if (!this.noteIndex || !this.libraryBuilt) return;
    if (this.bulkIndexWriteDepth > 0 || !this.isLibraryVisible()) {
      this.indexedRefreshPending = true;
      return;
    }
    if (this.indexRefreshRunning) {
      this.indexedRefreshPending = true;
      return;
    }

    const session = this.captureModalSession();
    this.indexRefreshRunning = true;
    try {
      do {
        this.indexedRefreshPending = false;
        await this.applyIndexedChanges(session);
      } while (
        this.indexedRefreshPending
        && this.isModalSessionCurrent(session)
        && this.bulkIndexWriteDepth === 0
        && this.isLibraryVisible()
      );
    } finally {
      this.indexRefreshRunning = false;
      if (this.indexedRefreshPending) this.scheduleIndexedRefresh();
    }
  }

  private onIndexNotification(): void {
    const index = this.noteIndex;
    if (!index) return;
    this.includeExports = index.includeExports;
    const toggle = this.contentEl.querySelector?.<HTMLInputElement>('input[name="molbio-library-exports"]');
    if (toggle) toggle.checked = this.includeExports;
    if (this.indexedScopeKey !== index.scopeKey) this.pendingFullIndexRefresh = true;
    if (!this.libraryBuilt) return;
    if (this.pendingIndexPaths.size === 0 && !this.pendingFullIndexRefresh) this.pendingFullIndexRefresh = true;
    if (this.bulkIndexWriteDepth > 0 || !this.isLibraryVisible()) {
      this.indexedRefreshPending = true;
      return;
    }
    this.scheduleIndexedRefresh();
  }

  private scheduleIndexedRefresh(): void {
    this.indexedRefreshPending = true;
    if (!this.noteIndex || !this.libraryBuilt || this.bulkIndexWriteDepth > 0 || this.indexRefreshRunning) return;
    if (!this.isLibraryVisible() || this.indexRefreshTimer !== null || this.indexRefreshIdleId !== null) return;
    this.indexRefreshTimer = window.setTimeout(() => {
      this.indexRefreshTimer = null;
      if (!this.isLibraryVisible()) return;
      const win = this.contentEl.ownerDocument.defaultView as (Window & {
        requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
      }) | null;
      if (win?.requestIdleCallback) {
        this.indexRefreshIdleId = win.requestIdleCallback(() => {
          this.indexRefreshIdleId = null;
          void this.refreshIndexedRows().catch((error) => notify.error("Refresh the plasmid library", error));
        }, { timeout: 250 });
      } else {
        void this.refreshIndexedRows().catch((error) => notify.error("Refresh the plasmid library", error));
      }
    }, 32);
  }

  private cancelScheduledIndexRefresh(): void {
    if (this.indexRefreshTimer !== null) {
      window.clearTimeout(this.indexRefreshTimer);
      this.indexRefreshTimer = null;
    }
    if (this.indexRefreshIdleId !== null) {
      const win = this.contentEl.ownerDocument.defaultView as (Window & {
        cancelIdleCallback?: (id: number) => void;
      }) | null;
      win?.cancelIdleCallback?.(this.indexRefreshIdleId);
      this.indexRefreshIdleId = null;
    }
  }

  private isLibraryVisible(): boolean {
    if (!this.contentEl?.isConnected || this.contentEl.ownerDocument.hidden) return false;
    if (!this.isEmbeddedPageSurface) return true;
    const leaf = this.contentEl.closest<HTMLElement>(".workspace-leaf");
    return !leaf || leaf.classList.contains("mod-active");
  }

  private installVisibilityListeners(): void {
    this.removeVisibilityListeners();
    const onVisibilityChange = (): void => {
      if (this.indexedRefreshPending && this.isLibraryVisible()) this.scheduleIndexedRefresh();
      if (this.restoreRowFocusOnReturn && this.isLibraryVisible()) {
        this.restoreRowFocusOnReturn = false;
        void afterFirstPaint().then(() => {
          if (!this.isLibraryVisible()) return;
          const index = this.filteredRows.findIndex(row => row.vp.path === this.focusedRowPath);
          if (index >= 0) this.focusRowAt(index);
        });
      }
    };
    const doc = this.contentEl.ownerDocument;
    doc.addEventListener("visibilitychange", onVisibilityChange);
    this.visibilityDisposers.push(() => doc.removeEventListener("visibilitychange", onVisibilityChange));
    const workspace = this.app.workspace;
    if (workspace?.on && workspace?.offref) {
      const activeLeafRef = workspace.on("active-leaf-change", onVisibilityChange);
      const layoutRef = workspace.on("layout-change", onVisibilityChange);
      this.visibilityDisposers.push(() => workspace.offref(activeLeafRef));
      this.visibilityDisposers.push(() => workspace.offref(layoutRef));
    }
  }

  private removeVisibilityListeners(): void {
    for (const dispose of this.visibilityDisposers.splice(0)) dispose();
  }

  private installIndexPathListeners(): void {
    const vault = this.app.vault as typeof this.app.vault & {
      offref?: (ref: EventRef) => void;
    };
    if (vault?.on && vault.offref) {
      const collectPath = (file: { path?: string }): void => {
        if (file?.path) this.pendingIndexPaths.add(file.path);
      };
      const onRename = (file: TAbstractFile, oldPath: string): void => {
        if (!oldPath || !file?.path) return;
        this.pendingIndexPaths.add(oldPath);
        this.pendingIndexPaths.add(file.path);
        if (!(file instanceof TFile)) this.pendingFullIndexRefresh = true;
      };
      const onDelete = (file: TAbstractFile): void => {
        if (!file?.path) return;
        this.pendingIndexPaths.add(file.path);
        if (!(file instanceof TFile)) this.pendingFullIndexRefresh = true;
      };
      const createRef = vault.on("create", collectPath);
      const modifyRef = vault.on("modify", collectPath);
      this.visibilityDisposers.push(() => vault.offref(createRef));
      this.visibilityDisposers.push(() => vault.offref(modifyRef));
      const renameRef = vault.on("rename", onRename);
      const deleteRef = vault.on("delete", onDelete);
      this.visibilityDisposers.push(() => vault.offref(renameRef));
      this.visibilityDisposers.push(() => vault.offref(deleteRef));
    }
    const metadataCache = this.app.metadataCache as App["metadataCache"] & {
      offref?: (ref: EventRef) => void;
    };
    if (metadataCache?.on && metadataCache.offref) {
      const ref = metadataCache.on("changed", (file) => {
        if (file?.path) this.pendingIndexPaths.add(file.path);
      });
      this.visibilityDisposers.push(() => metadataCache.offref(ref));
    }
  }

  private async applyIndexedChanges(session: number): Promise<void> {
    const index = this.noteIndex;
    if (!index || !this.isModalSessionCurrent(session)) return;
    if (!index.settledState) {
      const tracked = [...this.selectedPaths, this.focusedRowPath, this.activeRowPath, this.selectionAnchorPath];
      const hasPendingMove = tracked.some((path) => {
        const entry = path === null ? undefined : this.indexedEntrySnapshots.get(path);
        return entry && entry.file.path !== path;
      });
      if (hasPendingMove) {
        // Let the new paths reach the index before pruning selection to the rows.
        await index.settle();
        if (!this.isModalSessionCurrent(session) || this.noteIndex !== index) return;
        if (!this.isLibraryVisible()) {
          this.indexedRefreshPending = true;
          return;
        }
      }
    }
    const scopeKey = index.scopeKey;
    const refreshAll = this.pendingFullIndexRefresh || this.indexedScopeKey !== scopeKey;
    this.pendingFullIndexRefresh = false;
    const changedPaths = new Set(this.pendingIndexPaths);
    this.pendingIndexPaths.clear();
    const currentByPath = new Map<string, VaultNoteIndexEntry>();
    if (refreshAll) {
      const entries = index.query({
        includeExports: true,
        includeUiFixtures: Boolean((globalThis as VaultScopeHost).__molbioIncludeUiFixtures),
      });
      for (const entry of entries) currentByPath.set(entry.path, entry);
      for (const [path, previous] of this.indexedEntrySnapshots) {
        if (currentByPath.get(path) !== previous) changedPaths.add(path);
      }
      for (const [path, current] of currentByPath) {
        if (this.indexedEntrySnapshots.get(path) !== current) changedPaths.add(path);
      }
    } else {
      for (const path of changedPaths) {
        const entry = index.get(path);
        if (entry && index.isInScope(path, {
          includeExports: true,
          includeUiFixtures: Boolean((globalThis as VaultScopeHost).__molbioIncludeUiFixtures),
        })) currentByPath.set(path, entry);
      }
    }
    if (changedPaths.size === 0) {
      if (refreshAll) this.indexedScopeKey = scopeKey;
      if (refreshAll && this.scopedIncludeExports !== index.includeExports) {
        this.includeExports = index.includeExports;
        this.applyScopeToLibraryRows();
        this.reconcileFacetsWithRows();
        this.applyFilter();
        this.renderTable(true);
      }
      return;
    }

    const previousRows = new Map<string, LibraryRow>();
    for (const path of changedPaths) {
      const row = this.defaultRows.find((candidate) => candidate.vp.path === path)
        ?? this.exportRows.find((candidate) => candidate.vp.path === path);
      if (row) previousRows.set(path, row);
    }
    const relevantPaths = [...changedPaths].filter((path) =>
      previousRows.has(path) || currentByPath.get(path)?.hasPlasmidBlock,
    );
    if (!refreshAll) {
      // Paths that never produce a row can advance now. Row paths advance
      // only once their rows are applied below, so an interrupted refresh
      // can pick them up again.
      const relevant = new Set(relevantPaths);
      for (const path of changedPaths) {
        if (relevant.has(path)) continue;
        const entry = currentByPath.get(path);
        if (entry) this.indexedEntrySnapshots.set(path, entry);
        else this.indexedEntrySnapshots.delete(path);
      }
    }
    if (relevantPaths.length === 0) {
      if (refreshAll) {
        this.indexedEntrySnapshots = currentByPath;
        this.indexedScopeKey = scopeKey;
      }
      return;
    }
    const parsedRows = new Map<string, LibraryRow | null>();
    for (let start = 0; start < relevantPaths.length; start += 4) {
      if (!this.isModalSessionCurrent(session) || !this.isLibraryVisible()) {
        // Hidden (or closed) between batches: nothing parsed so far is
        // applied, so requeue the whole batch for the next visible refresh.
        for (const path of changedPaths) this.pendingIndexPaths.add(path);
        if (refreshAll) this.pendingFullIndexRefresh = true;
        this.indexedRefreshPending = true;
        return;
      }
      const paths = relevantPaths.slice(start, start + 4);
      const candidates = paths.flatMap((path) => {
        const entry = currentByPath.get(path);
        if (!entry?.hasPlasmidBlock || entry.file.extension.toLowerCase() !== "md") return [];
        return [{ file: entry.file, sourceText: entry.sourceText, mtime: entry.mtime, size: entry.size }];
      });
      const plasmids = candidates.length > 0
        ? await loadVaultPlasmidsFromCandidates(this.app, candidates)
        : [];
      const plasmidByPath = new Map(plasmids.map((plasmid) => [plasmid.path, plasmid]));
      for (const path of paths) {
        const entry = currentByPath.get(path);
        if (entry && index.get(path) !== entry) {
          // The note changed again while parsing; refresh it next pass.
          this.pendingIndexPaths.add(path);
          this.indexedRefreshPending = true;
          continue;
        }
        const plasmid = entry && classifyNotebookKind({
          frontmatter: entry.frontmatter,
          path,
          hasPlasmid: entry.hasPlasmidBlock,
        }) === "plasmid" ? plasmidByPath.get(path) : undefined;
        parsedRows.set(path, plasmid && entry
          ? createLibraryRow(plasmid, entry.frontmatter, entry.file.stat?.ctime)
          : null);
      }
      if (start + 4 < relevantPaths.length) await this.yieldToUi();
    }

    if (!this.isModalSessionCurrent(session)) return;
    if (index.scopeKey !== scopeKey) {
      this.pendingFullIndexRefresh = true;
      this.indexedRefreshPending = true;
      return;
    }
    const previousTagSignature = this.tagSignature(this.rows);
    const replacedTargets = new Map<string, string | null>();
    for (const path of relevantPaths) {
      const file = this.indexedEntrySnapshots.get(path)?.file;
      if (!file || !previousRows.has(path)) continue;
      const currentPath = this.fileForPath(file.path) === file ? file.path : null;
      if (currentPath !== path) replacedTargets.set(path, currentPath);
    }
    const incrementalRows = !refreshAll && replacedTargets.size === 0 && relevantPaths.every((path) => {
      const previous = previousRows.get(path);
      const next = parsedRows.get(path);
      const entry = currentByPath.get(path);
      return Boolean(previous && next && entry)
        && previous!.folder === next!.folder
        && previous!.displayTitle === next!.displayTitle
        && (previous!.vp.id ?? previous!.vp.plasmid.id) === (next!.vp.id ?? next!.vp.plasmid.id)
        && this.libraryRowsShareFilterMembership(previous!, next!)
        && this.libraryRowsKeepSortPosition(previous!, next!);
    });
    if (!refreshAll) {
      for (const path of relevantPaths) {
        const current = currentByPath.get(path);
        if (current) this.indexedEntrySnapshots.set(path, current);
        else this.indexedEntrySnapshots.delete(path);
      }
    } else {
      this.indexedEntrySnapshots = currentByPath;
      this.indexedScopeKey = scopeKey;
    }

    if (incrementalRows) {
      const changedRowPaths = new Set<string>();
      for (const path of relevantPaths) {
        const previous = previousRows.get(path)!;
        let next = parsedRows.get(path)!;
        if (previous.vp.identityConflict) {
          next = { ...next, vp: { ...next.vp, identityConflict: previous.vp.identityConflict } };
        }
        const defaultIndex = this.defaultRows.findIndex((row) => row.vp.path === path);
        const exportIndex = this.exportRows.findIndex((row) => row.vp.path === path);
        if (defaultIndex >= 0) this.defaultRows[defaultIndex] = next;
        if (exportIndex >= 0) this.exportRows[exportIndex] = next;
        const rowIndex = this.rows.findIndex((row) => row.vp.path === path);
        if (rowIndex >= 0) this.rows[rowIndex] = next;
        const filteredIndex = this.filteredRows.findIndex((row) => row.vp.path === path);
        if (filteredIndex >= 0) {
          this.filteredRows[filteredIndex] = next;
          this.rowOffsetsCache = null;
        }
        changedRowPaths.add(path);
      }
      const nextTagSignature = this.tagSignature(this.rows);
      if (previousTagSignature !== nextTagSignature) this.refreshTagRow();
      const totalBp = this.filteredRows.reduce((sum, row) => sum + row.vp.plasmid.length, 0);
      this.statsEl.setText(
        `${this.filteredRows.length} note${this.filteredRows.length === 1 ? "" : "s"} with maps · ` +
        `${totalBp.toLocaleString()} total bp` +
        (this.filteredRows.length < this.rows.length ? ` (filtered from ${this.rows.length})` : ""),
      );
      this.statsEl.title = "Plasmid notes in the default scope; managed exports and test notes are excluded.";
      this.syncSelectionState();
      this.patchExistingRows(changedRowPaths);
      return;
    }

    let folderTreeChanged = false;
    const changedRowPaths = new Set<string>();
    for (const path of relevantPaths) {
      if (!parsedRows.has(path)) continue;
      const previous = previousRows.get(path);
      const next = parsedRows.get(path) ?? null;
      const entry = currentByPath.get(path);
      this.defaultRows = this.defaultRows.filter((row) => row.vp.path !== path);
      this.exportRows = this.exportRows.filter((row) => row.vp.path !== path);
      if (next && entry) (entry.isExport ? this.exportRows : this.defaultRows).push(next);
      if (previous?.folder !== next?.folder || Boolean(previous) !== Boolean(next)) folderTreeChanged = true;
      changedRowPaths.add(path);
    }
    this.remapRowTargets(replacedTargets);
    this.applyScopeToLibraryRows();
    this.reconcileFacetsWithRows();
    const previousOrder = this.filteredRows.map((row) => row.vp.path);
    const previousCount = previousOrder.length;
    this.applyFilter();
    if (folderTreeChanged) this.renderFolderTree();
    if (previousTagSignature !== this.tagSignature(this.rows)) this.refreshTagRow();
    this.patchChangedRows(changedRowPaths, previousOrder, previousCount);
  }

  private libraryRowsShareFilterMembership(previous: LibraryRow, next: LibraryRow): boolean {
    const matches = (row: LibraryRow): boolean =>
      libraryFolderMatches(row.folder, this.selectedFolder)
      && [...this.selectedTags].every((tag) => row.tags.includes(tag))
      && (!this.hasSequenceOnly || row.vp.hasSequence)
      && (!this.addedRecentlyOnly || addedWithinLast30Days(row.addedAt))
      && (!this.searchQuery || featureSearchMatches(row.searchKey, this.searchQuery));
    return matches(previous) === matches(next);
  }

  private libraryRowsKeepSortPosition(previous: LibraryRow, next: LibraryRow): boolean {
    switch (this.sortKey) {
      case "length": return previous.vp.plasmid.length === next.vp.plasmid.length;
      case "topology": return previous.vp.plasmid.topology === next.vp.plasmid.topology;
      case "features": return previous.featureCount === next.featureCount;
      case "gc": return previous.gc === next.gc;
      case "uniqueCutters": return previous.uniqueCutters === next.uniqueCutters;
      case "verification": return libraryVerificationLabel(previous.vp) === libraryVerificationLabel(next.vp);
      case "added": return previous.addedAt === next.addedAt;
      case "folder": return previous.folder === next.folder;
      case "name": return previous.displayTitle === next.displayTitle;
    }
  }

  private tagSignature(rows: readonly LibraryRow[]): string {
    return [...new Set(rows.flatMap((row) => row.tags))].sort().join("\u0000");
  }

  private refreshTagRow(): void {
    const parent = this.tagRowEl?.parentElement;
    if (!parent) return;
    this.tagRowEl?.remove();
    this.buildTagRow(parent);
  }

  private patchChangedRows(paths: ReadonlySet<string>, previousOrder: readonly string[], previousCount: number): void {
    const nextOrder = this.filteredRows.map((row) => row.vp.path);
    const sameOrder = previousCount === nextOrder.length
      && previousOrder.every((path, index) => nextOrder[index] === path);
    const wasVirtual = previousCount > PlasmidLibraryModal.VIRTUAL_THRESHOLD;
    const isVirtual = nextOrder.length > PlasmidLibraryModal.VIRTUAL_THRESHOLD;
    if (!sameOrder || wasVirtual !== isVirtual || nextOrder.length === 0) {
      this.renderTable(true);
      return;
    }

    const rowsByPath = new Map(this.rows.map((row) => [row.vp.path, row]));
    const materializedByPath = new Map(this.materializedRows.map((item) => [item.row.vp.path, item]));
    const domRowsByPath = new Map(
      Array.from(this.tableBody.querySelectorAll<HTMLTableRowElement>("tr[data-path]"))
        .map((tr) => [tr.dataset.path ?? "", tr]),
    );
    this.rowOffsetsCache = null;
    for (const path of paths) {
      const row = rowsByPath.get(path);
      const materialized = materializedByPath.get(path);
      this.rowHeights.delete(path);
      const existing = materialized?.tr ?? domRowsByPath.get(path) ?? null;
      if (!row || !existing) continue;
      const replacement = this.appendDataRow(this.tableBody, row);
      replacement.style.display = existing.style.display;
      const hadFocus = existing.contains(existing.ownerDocument.activeElement);
      existing.replaceWith(replacement);
      if (hadFocus) replacement.focus();
      if (materialized) {
        materialized.tr = replacement;
        materialized.row = row;
      }
    }
  }

  private patchExistingRows(paths: ReadonlySet<string>): void {
    const rowsByPath = new Map<string, LibraryRow>();
    for (const path of paths) {
      const row = this.rows.find((candidate) => candidate.vp.path === path);
      if (row) rowsByPath.set(path, row);
    }
    const materializedByPath = new Map(
      this.materializedRows.filter((item) => paths.has(item.row.vp.path)).map((item) => [item.row.vp.path, item]),
    );
    const domRowsByPath = new Map<string, HTMLTableRowElement>();
    for (const child of Array.from(this.tableBody.children)) {
      const tr = child as HTMLTableRowElement;
      const path = tr.dataset.path;
      if (path && paths.has(path)) domRowsByPath.set(path, tr);
    }
    this.rowOffsetsCache = null;
    for (const path of paths) {
      const row = rowsByPath.get(path);
      const materialized = materializedByPath.get(path);
      this.rowHeights.delete(path);
      const existing = materialized?.tr ?? domRowsByPath.get(path);
      if (!row || !existing) continue;
      const replacement = this.appendDataRow(this.tableBody, row);
      replacement.style.display = existing.style.display;
      const hadFocus = existing.contains(existing.ownerDocument.activeElement);
      existing.replaceWith(replacement);
      if (hadFocus) replacement.focus();
      if (materialized) {
        materialized.tr = replacement;
        materialized.row = row;
      }
    }
  }

  private yieldToUi(): Promise<void> {
    return new Promise((resolve) => window.setTimeout(resolve, 0));
  }

  private applyScopeToLibraryRows(): void {
    const clean = (row: LibraryRow): LibraryRow => ({
      ...row,
      vp: row.vp.identityConflict
        ? (() => {
          const vp = Object.defineProperties({}, Object.getOwnPropertyDescriptors(row.vp)) as VaultPlasmid;
          delete vp.identityConflict;
          return vp;
        })()
        : row.vp,
    });
    const defaultRows = this.defaultRows.map(clean);
    const exportRows = this.exportRows.map(clean);
    const activeRows = this.includeExports ? [...defaultRows, ...exportRows] : defaultRows;
    const conflicts = new Map(annotateDuplicatePlasmidIds(activeRows.map((row) => row.vp)).map((vp) => [vp.path, vp]));
    this.defaultRows = defaultRows.map((row) => ({ ...row, vp: conflicts.get(row.vp.path) ?? row.vp }));
    this.exportRows = exportRows.map((row) => ({ ...row, vp: conflicts.get(row.vp.path) ?? row.vp }));
    this.rows = activeRows.map((row) => ({ ...row, vp: conflicts.get(row.vp.path) ?? row.vp }));
    this.scopedIncludeExports = this.includeExports;
    const exportsLabel = this.contentEl.querySelector<HTMLElement>(".molbio-library-exports");
    if (exportsLabel) {
      exportsLabel.hidden = this.exportRows.length === 0;
      exportsLabel.querySelector("span")?.setText(`Include exports (${this.exportRows.length})`);
    }
  }

  private async loadExportRows(session: number): Promise<void> {
    if (this.exportRowsLoaded) return;
    if (this.exportLoadPromise) return this.exportLoadPromise;
    this.exportLoadPromise = (async () => {
      const rows: LibraryRow[] = [];
      for (const file of this.exportFiles) {
        const frontmatter = frontmatterForPath(this.app, file.path);
        const kind = classifyNotebookKind({ frontmatter, path: file.path, hasPlasmid: true });
        if (kind !== "plasmid") continue;
        const plasmid = await loadFreshVaultPlasmidByPath(this.app, file.path);
        if (!this.isModalSessionCurrent(session)) return;
        if (plasmid) rows.push(createLibraryRow(plasmid, frontmatter, file.stat?.ctime));
      }
      this.exportRows = rows;
      this.exportRowsLoaded = true;
    })();
    try {
      await this.exportLoadPromise;
    } finally {
      this.exportLoadPromise = null;
    }
  }

  /**
   * Reconcile preserved filters with the loaded library. A folder can
   * disappear while the modal is closed, or empty out after a move; retaining
   * such a filter would produce an empty table with no active control
   * available to clear it (especially when the sidebar is omitted entirely).
   * Intermediate tree folders count as available: selecting one shows its
   * subfolders' notes.
   */
  private reconcileFacetsWithRows(): void {
    const availableFolders = libraryFolderPaths(this.rows.map((row) => row.folder));
    if (this.selectedFolder !== null && !availableFolders.has(this.selectedFolder)) {
      this.selectedFolder = null;
    }
    const availableTags = new Set(this.rows.flatMap((row) => row.tags));
    for (const tag of [...this.selectedTags]) {
      if (!availableTags.has(tag)) this.selectedTags.delete(tag);
    }
  }

  onClose(): void {
    this.cancelScheduledIndexRefresh();
    this.removeVisibilityListeners();
    this.offNoteIndex?.();
    this.offNoteIndex = null;
    this.indexLoadGeneration++;
    this.libraryBuilt = false;
    this.indexedEntrySnapshots.clear();
    this.pendingIndexPaths.clear();
    this.pendingFullIndexRefresh = false;
    this.indexedRefreshPending = false;
    if (this.scrollRafId !== 0) {
      cancelAnimationFrame(this.scrollRafId);
      this.scrollRafId = 0;
    }
    if (this.bulkStatusTimer !== 0) {
      window.clearTimeout(this.bulkStatusTimer);
      this.bulkStatusTimer = 0;
    }
    this.scrollListenerAdded = false;
    this.rafPending = false;
    this.resetRowHeights();
    this.dragFiles = [];
    this.contentEl.empty();
    super.onClose();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // UI
  // ──────────────────────────────────────────────────────────────────────────

  private renderLoadingShell(initialText: string): { update: (text: string) => void; remove: () => void } {
    const shell = this.contentEl.createDiv({
      cls: "molbio-library-loading-shell",
      attr: { "aria-busy": "true" },
    });
    const status = shell.createDiv({
      cls: "molbio-library-loading-status",
      attr: { role: "status", "aria-live": "polite" },
    });
    status.createSpan({ cls: "molbio-loading-spinner", attr: { "aria-hidden": "true" } });
    const statusText = status.createSpan({ cls: "molbio-loading-text", text: initialText });
    shell.createDiv({ cls: "molbio-library-loading-search", attr: { "aria-hidden": "true" } });

    const tableWrap = shell.createDiv({
      cls: "molbio-library-table-wrap molbio-library-loading-table-wrap",
      attr: { "aria-hidden": "true" },
    });
    const table = tableWrap.createEl("table", { cls: "molbio-library-table" });
    const thead = table.createEl("thead");
    const headerRow = thead.createEl("tr");
    // Mirror the real header labels + widths so the skeleton doesn't reflow the
    // column grid the moment the scan resolves.
    for (const column of LIBRARY_SKELETON_COLUMNS) {
      const th = headerRow.createEl("th", {
        cls: "molbio-library-th",
        text: column.label,
        attr: { "data-col": column.key },
      });
      if (column.width) th.style.width = column.width;
    }
    const tbody = table.createEl("tbody");
    for (let rowIndex = 0; rowIndex < 6; rowIndex++) {
      const row = tbody.createEl("tr", { cls: "molbio-library-row molbio-library-loading-row" });
      for (let colIndex = 0; colIndex < PlasmidLibraryModal.N_COLS; colIndex++) {
        const td = row.createEl("td", { attr: { "data-col": LIBRARY_SKELETON_COLUMNS[colIndex]?.key ?? "" } });
        td.createSpan({
          cls: `molbio-library-loading-cell molbio-library-loading-cell-${colIndex + 1}`,
          text: "\u00a0",
        });
      }
    }
    return {
      update: (text: string) => statusText.setText(text),
      remove: () => shell.remove(),
    };
  }

  private resetTableLifecycle(): void {
    if (this.scrollRafId !== 0) {
      cancelAnimationFrame(this.scrollRafId);
      this.scrollRafId = 0;
    }
    this.scrollListenerAdded = false;
    this.rafPending = false;
    this.resetRowHeights();
    this.materializedRows = [];
    this.emptyTr = null;
    this.emptyTd = null;
    this.tagRowEl = null;
  }

  private buildUI(): void {
    const { contentEl } = this;
    this.resetTableLifecycle();

    // Header row: the live library summary on the left, the one primary action
    // on the right, sharing a baseline directly under the "Plasmid library"
    // title.
    const libraryHeader = contentEl.createDiv({ cls: "molbio-library-header-row" });
    // The summary and the selection toolbar share one grid cell: while rows
    // are selected the toolbar replaces the summary text. Sharing the cell
    // avoids reserving a separate band between the search field and the
    // table, which would leave an empty gap whenever nothing is selected.
    this.summaryEl = libraryHeader.createDiv({ cls: "molbio-library-summary" });
    this.statsEl = this.summaryEl.createDiv({
      cls: "molbio-library-stats",
      attr: { role: "status", "aria-live": "polite", "aria-atomic": "true" },
    });
    this.buildBulkToolbar(this.summaryEl);
    // Route through createActionButton so the primary
    // library CTA picks up the shared `molbio-action-btn` tokens.
    const createBtn = createActionButton(libraryHeader, {
      text: "Start with a sequence",
      cta: true,
      cls: "molbio-library-primary-action",
      onClick: () => {
        this.close();
        executeWorkbenchCommand(this.app, "new-plasmid", "Could not open Start with a sequence.");
      },
    });
    createBtn.type = "button";
    createBtn.setAttribute("aria-label", "Start with a sequence: create or import a sequence-backed plasmid note.");
    createBtn.setAttribute("data-full-text", "Create or import a sequence-backed plasmid note.");

    // Main body: grid with sidebar + content
    const bodyEl = contentEl.createDiv({ cls: "molbio-library-body" });
    this.bodyEl = bodyEl;

    // Left: folder sidebar
    this.buildFolderSidebar(bodyEl);

    // Right: tag row + search + table
    const rightEl = bodyEl.createDiv({ cls: "molbio-library-right" });
    const registry = (this.app as App & { plugins?: { plugins?: Record<string, LibraryIntakeHost> } }).plugins?.plugins;
    getMolBioPlugin(registry)?.registerLibraryFileDrop?.(rightEl, () => this.dragFiles.length === 0);

    // Tag chip row (above search)
    this.buildTagRow(rightEl);

    // Search bar
    const searchRow = rightEl.createDiv({ cls: "molbio-library-search-row" });
    const searchControl = searchRow.createDiv({ cls: "molbio-library-search-control" });
    const searchInput = searchControl.createEl("input", {
      type: "text",
      placeholder: "Search by name, folder, topology, or feature…",
      cls: "molbio-library-search",
      attr: {
        name: "plasmid-library-search",
        autocomplete: "off",
        "aria-label": "Search plasmid library",
      },
    });
    // The remaining facets intentionally survive controller reuse, so restore
    // the search text too; otherwise the blank control can conceal an active
    // query that still filters the table.
    searchInput.value = this.searchInputValue;
    const clearSearchBtn = searchControl.createEl("button", {
      text: "×",
      cls: "molbio-library-search-clear",
      attr: { type: "button", "aria-label": "Clear search" },
    });
    clearSearchBtn.hidden = !searchInput.value;
    const clearSearch = (): void => {
      searchInput.value = "";
      this.searchInputValue = "";
      this.searchQuery = "";
      const InputEvent = searchInput.ownerDocument.defaultView?.Event ?? Event;
      searchInput.dispatchEvent(new InputEvent("input", { bubbles: true }));
      searchInput.focus();
    };
    clearSearchBtn.addEventListener("click", clearSearch);
    // Keystroke filtering uses a show/hide pass on
    // the already-materialized rows when the dataset fits below the
    // virtualization threshold. When the dataset is large enough that
    // virtualization is in play we fall back to a full filter+render
    // (the windowed render is the cheap one in that case — the visible
    // viewport is what gets re-built, not 1000+ rows).
    const onSearchInput = rafDebounce(() => {
      if (this.canUseShowHideFilter()) {
        this.applyShowHideFilter();
      } else {
        this.applyFilter();
        this.renderTable();
      }
    });
    searchInput.addEventListener("input", () => {
      this.searchInputValue = searchInput.value;
      this.searchQuery = searchInput.value.toLowerCase();
      clearSearchBtn.hidden = !searchInput.value;
      onSearchInput();
    });
    searchInput.addEventListener("keydown", (evt) => {
      if (evt.key === "ArrowDown" || evt.key === "Enter") {
        evt.preventDefault();
        evt.stopPropagation();
        // Flush the current query before acting; its animation-frame filter may still be pending.
        this.applyFilter();
        this.renderTable();
        if (evt.key === "ArrowDown") this.focusRowAt(0);
        else if (this.filteredRows[0]) this.activateRow(this.filteredRows[0], evt);
        return;
      }
      if (evt.key !== "Escape" || !searchInput.value) return;
      evt.preventDefault();
      evt.stopPropagation();
      clearSearch();
    });
    const exportsLabel = searchRow.createEl("label", {
      cls: "molbio-library-exports molbio-notebook-checkbox",
      attr: { title: "Default scope excludes managed exports and test notes. Material records stay out of the plasmid list." },
    });
    exportsLabel.hidden = this.exportRows.length === 0;
    const exportsToggle = exportsLabel.createEl("input", {
      attr: { type: "checkbox", name: "molbio-library-exports" },
    });
    exportsToggle.checked = this.includeExports;
    exportsLabel.createSpan({ text: `Include exports (${this.exportRows.length})` });
    exportsToggle.addEventListener("change", viewAction("Update library scope", async () => {
      this.includeExports = exportsToggle.checked;
      if (this.noteIndex) {
        void this.noteIndex.setIncludeExports(this.includeExports).catch((error) => notify.error("Save export scope", error));
      }
      if (this.includeExports) {
        const session = this.captureModalSession();
        await this.loadExportRows(session);
        if (!this.isModalSessionCurrent(session)) return;
      }
      this.applyScopeToLibraryRows();
      this.reconcileFacetsWithRows();
      this.contentEl.empty();
      this.buildUI();
    }));
    // The primary creation CTA does not sit in the search row (stranded
    // mid-modal between the search box and the table); a modal's primary
    // action belongs with the title — it lives in the header row (see `buildUI`).

    // Columns fold as the pane narrows (styles.css); this line names the ones not shown.
    const folded = rightEl.createDiv({ cls: "molbio-library-folded-columns", text: "Widen the pane to see " });
    const foldedSort = folded.createEl("button", {
      cls: "molbio-library-folded-sort",
      attr: { type: "button" },
    });
    folded.prepend(foldedSort);
    for (const [index, key] of LIBRARY_FOLD_ORDER.entries()) {
      const label = LIBRARY_COLUMNS.find((column) => column.key === key)?.label ?? "";
      folded.createSpan({ text: index ? `, ${label}` : label, attr: { "data-folded": key } });
    }

    // Table
    this.tableWrap = rightEl.createDiv({ cls: "molbio-library-table-wrap" });
    const tableWrap = this.tableWrap;
    const table = tableWrap.createEl("table", { cls: "molbio-library-table" });
    table.toggleClass("has-single-folder", new Set(this.rows.map((row) => row.folder)).size === 1);

    // Header
    const thead = table.createEl("thead");
    const headerRow = thead.createEl("tr");

    const headers = LIBRARY_COLUMNS;

    const headerCells: Array<{ key: SortKey; th: HTMLElement }> = [];
    // Trailing action column (non-sortable). Lives outside `headers` because
    // it doesn't map to a SortKey; rendered below after the sort columns so
    // it always sits in the rightmost slot.
    const updateSortIndicators = () => {
      const sorted = headers.find((column) => column.key === this.sortKey);
      if (sorted) {
        const ascending = this.sortDir === "asc";
        foldedSort.dataset.sortColumn = sorted.key;
        foldedSort.setText(`Sorted by ${sorted.label} ${ascending ? "↑" : "↓"}`);
        foldedSort.setAttribute("aria-label", `Sorted by ${sorted.label} ${ascending ? "ascending" : "descending"}. Reverse sort`);
      }
      for (const { key, th } of headerCells) {
        th.removeClass("molbio-sorted-asc");
        th.removeClass("molbio-sorted-desc");
        if (this.sortKey === key) {
          th.addClass(this.sortDir === "asc" ? "molbio-sorted-asc" : "molbio-sorted-desc");
          th.setAttribute("aria-sort", this.sortDir === "asc" ? "ascending" : "descending");
        } else {
          th.setAttribute("aria-sort", "none");
        }
      }
    };

    const sortBy = (key: SortKey) => {
      this.sortDir = this.sortKey === key && this.sortDir === "asc" ? "desc" : "asc";
      this.sortKey = key;
      this.applyFilter();
      this.renderTable();
      updateSortIndicators();
    };
    foldedSort.addEventListener("click", () => sortBy(this.sortKey));
    for (const h of headers) {
      const th = headerRow.createEl("th", {
        cls: h.numeric ? "molbio-library-th molbio-library-th--num" : "molbio-library-th",
        attr: { "data-col": h.key },
      });
      th.setAttribute("scope", "col");
      if (h.key === "uniqueCutters") th.title = `Enzymes that cut once, of ${COMMON_ENZYMES.length} common enzymes`;
      th.setAttribute("aria-sort", "none");
      if (h.width) th.style.width = h.width;
      if (h.key === "name") {
        const selectAllLabel = th.createEl("label", {
          cls: "molbio-library-select-all-label",
        });
        this.selectAllCheckbox = selectAllLabel.createEl("input", {
          cls: "molbio-library-select-all",
          attr: {
            type: "checkbox",
            "aria-label": "Select all visible plasmids",
          },
        });
        selectAllLabel.addEventListener("click", (ev) => ev.stopPropagation());
        this.selectAllCheckbox.addEventListener("keydown", (ev) => ev.stopPropagation());
        this.selectAllCheckbox.addEventListener("change", () => this.toggleVisibleSelection());
      }
      const sortBtn = th.createEl("button", {
        cls: "molbio-library-th-button",
        attr: {
          type: "button",
          "aria-label": `Sort by ${h.label}`,
          "data-full-text": `Sort by ${h.label}`,
        },
      });
      sortBtn.createSpan({ cls: "molbio-library-th-label", text: h.label });
      // The arrow's slot is always there, so the label never moves when the
      // column becomes the sorted one.
      sortBtn.createSpan({ cls: "molbio-library-th-arrow", attr: { "aria-hidden": "true" } });
      // The whole header cell sorts; the button is its keyboard target and
      // its clicks bubble here. The select-all box stops its own clicks.
      th.addEventListener("click", () => sortBy(h.key));
      headerCells.push({ key: h.key, th });
    }
    // Trailing "Open" action column header. Surfaces a visible "Open"
    // affordance so the row's click-to-open behavior is discoverable.
    // Header is non-sortable.
    const openTh = headerRow.createEl("th", {
      cls: "molbio-library-th molbio-library-action-th",
      attr: { "data-col": LIBRARY_ACTION_COLUMN_KEY },
    });
    openTh.setAttribute("scope", "col");
    openTh.setAttribute("aria-label", "Open plasmid");
    openTh.createSpan({ text: LIBRARY_ACTION_COLUMN_LABEL, cls: "molbio-library-action-th-label" });
    updateSortIndicators();

    this.tableBody = table.createEl("tbody");

    // Dismissal only. The primary CTA does not sit here, in the very
    // bottom-right corner of the frame, where it would land under the modal's
    // native resize grip and — in the page-scale presentation, which hides
    // Close entirely — under Obsidian's own status-bar corner. It lives in
    // the header row beside the title (see `buildUI`), which is also where a
    // table's "create" action belongs.
    const btnRow = contentEl.createDiv({ cls: "molbio-library-btn-row" });
    const closeBtn = btnRow.createEl("button", {
      text: "Close",
      cls: "molbio-library-close",
      attr: { type: "button" },
    });
    closeBtn.addEventListener("click", () => this.close());

    // Initial render
    this.applyFilter();
    this.renderTable();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Folder sidebar
  // ──────────────────────────────────────────────────────────────────────────

  private buildFolderSidebar(parent: HTMLElement): void {
    this.folderSidebarEl = parent.createDiv({ cls: "molbio-library-folder-sidebar" });
    this.expandedFolders = this.loadExpandedFolders();
    // Open the tree down to a folder filter kept from the previous session, so
    // the active item is visible. Not persisted: the reader's own expand and
    // collapse choices are what the tree remembers.
    if (this.selectedFolder !== null && this.selectedFolder !== VAULT_ROOT_FOLDER) {
      const parts = this.selectedFolder.split("/");
      for (let i = 1; i < parts.length; i++) this.expandedFolders.add(parts.slice(0, i).join("/"));
      this.folderFocusKey = this.selectedFolder;
    }
    this.renderFolderTree();
  }

  /**
   * Render the folder tree from the loaded rows: "All plasmids", "Vault root"
   * when notes live there, then the vault's folders nested by path, each with
   * the number of plasmid notes at or below it. Re-run on expand/collapse and
   * after a move changes the counts.
   */
  private renderFolderTree(): void {
    const sidebar = this.folderSidebarEl;
    if (!sidebar) return;
    const scrollTop = sidebar.scrollTop;
    sidebar.empty();
    const tree = buildLibraryFolderTree(this.rows.map((row) => row.folder));

    // With no real (non-root) folders the tree collapses to just "All" +
    // "Vault root" — pure noise taking the left third of the modal for a flat
    // vault. Hide it and let the table span full width (mirrors buildTagRow's
    // skip-when-empty idiom). Keep the empty element so refreshSidebarActive's
    // querySelector stays null-safe; selectedFolder is already null, so no
    // folder filtering is lost.
    const flat = tree.nodes.length === 0;
    sidebar.toggleClass("molbio-library-folder-sidebar--hidden", flat);
    this.bodyEl?.toggleClass("molbio-library-body--no-folders", flat);
    if (flat) return;

    const labelId = `molbio-library-folders-label-${++folderTreeLabelSeq}`;
    sidebar.createEl("h3", { text: "Folders", cls: "molbio-library-sidebar-label", attr: { id: labelId } });
    const treeEl = sidebar.createDiv({
      cls: "molbio-library-folder-tree",
      attr: { role: "tree", "aria-labelledby": labelId },
    });
    treeEl.addEventListener("keydown", (evt) => this.onFolderTreeKeydown(evt));

    this.createFolderTreeItem(treeEl, {
      key: FOLDER_TREE_ALL_KEY,
      folder: null,
      label: "All plasmids",
      count: this.rows.length,
      level: 1,
    });
    if (tree.rootCount > 0) {
      this.createFolderTreeItem(treeEl, {
        key: VAULT_ROOT_FOLDER,
        folder: VAULT_ROOT_FOLDER,
        label: "Vault root",
        count: tree.rootCount,
        level: 1,
      });
    }
    for (const node of tree.nodes) this.renderFolderNode(treeEl, node, 1);

    this.syncFolderTreeTabStop();
    sidebar.scrollTop = scrollTop;
  }

  private renderFolderNode(parent: HTMLElement, node: LibraryFolderNode, level: number): void {
    const expandable = node.children.length > 0;
    const expanded = expandable && this.expandedFolders.has(node.path);
    const item = this.createFolderTreeItem(parent, {
      key: node.path,
      folder: node.path,
      label: node.name,
      count: node.count,
      level,
      expandable,
      expanded,
    });
    if (!expanded) return;
    const group = item.createDiv({ cls: "molbio-library-tree-children", attr: { role: "group" } });
    for (const child of node.children) this.renderFolderNode(group, child, level + 1);
  }

  private createFolderTreeItem(
    parent: HTMLElement,
    spec: {
      key: string;
      folder: string | null;
      label: string;
      count: number;
      level: number;
      expandable?: boolean;
      expanded?: boolean;
    },
  ): HTMLElement {
    const item = parent.createDiv({ cls: "molbio-library-tree-item", attr: { role: "none" } });
    const self = item.createDiv({
      cls: "molbio-library-tree-self",
      attr: {
        role: "treeitem",
        tabindex: "-1",
        "aria-level": String(spec.level),
        "data-folder-key": spec.key,
      },
    });
    const { folder } = spec;
    if (folder !== null) self.setAttribute("data-folder", folder);
    if (spec.expandable) self.setAttribute("aria-expanded", String(Boolean(spec.expanded)));

    // Chevron slot on every item keeps labels aligned across siblings.
    const toggle = self.createSpan({ cls: "molbio-library-tree-toggle", attr: { "aria-hidden": "true" } });
    if (spec.expandable && folder !== null) {
      setIcon(toggle, "right-triangle");
      toggle.toggleClass("is-collapsed", !spec.expanded);
      toggle.addEventListener("click", (evt) => {
        evt.stopPropagation();
        this.toggleFolderExpanded(folder);
      });
    }
    self.createSpan({ cls: "molbio-library-tree-label", text: spec.label });
    self.createSpan({ cls: "molbio-library-tree-count", text: spec.count.toLocaleString() });
    if (folder !== null && folder !== VAULT_ROOT_FOLDER) {
      // Obsidian shows `aria-label` as the hover tooltip. The tree prints one
      // segment per level, so the tooltip carries the full vault path.
      self.setAttribute("aria-label", folder);
      self.setAttribute("data-tooltip-position", "right");
    }
    this.applyFolderTreeItemState(self);
    self.addEventListener("click", () => this.selectFolder(folder, spec.key));
    if (folder !== null) this.attachFolderDropTarget(self, folder);
    return item;
  }

  private applyFolderTreeItemState(self: HTMLElement): void {
    const folder = self.getAttribute("data-folder");
    const active = folder === null ? this.selectedFolder === null : this.selectedFolder === folder;
    self.toggleClass("is-active", active);
    self.setAttribute("aria-selected", String(active));
  }

  private refreshSidebarActive(): void {
    for (const self of this.folderTreeItems()) this.applyFolderTreeItemState(self);
  }

  private folderTreeItems(): HTMLElement[] {
    if (!this.folderSidebarEl) return [];
    return Array.from(this.folderSidebarEl.querySelectorAll<HTMLElement>(".molbio-library-tree-self"));
  }

  private selectFolder(folder: string | null, key: string): void {
    this.selectedFolder = folder;
    this.folderFocusKey = key;
    this.applyFilter();
    this.renderTable();
    this.refreshSidebarActive();
    this.syncFolderTreeTabStop();
  }

  private toggleFolderExpanded(folder: string, expand?: boolean): void {
    const next = expand ?? !this.expandedFolders.has(folder);
    if (next === this.expandedFolders.has(folder)) return;
    if (next) {
      this.expandedFolders.add(folder);
    } else {
      this.expandedFolders.delete(folder);
    }
    this.saveExpandedFolders();
    const doc = this.folderSidebarEl.ownerDocument;
    const hadFocus = this.folderSidebarEl.contains(doc.activeElement);
    // Collapsing hides the children; keep the tab stop on the folder itself.
    this.folderFocusKey = folder;
    this.renderFolderTree();
    if (hadFocus) this.folderTreeItems().find((el) => el.dataset.folderKey === folder)?.focus();
  }

  /** Exactly one tree item is in the tab order: the focused or selected one. */
  private syncFolderTreeTabStop(): void {
    const items = this.folderTreeItems();
    const stop = items.find((el) => el.dataset.folderKey === this.folderFocusKey) ?? items[0] ?? null;
    if (stop) this.folderFocusKey = stop.dataset.folderKey ?? FOLDER_TREE_ALL_KEY;
    for (const el of items) el.tabIndex = el === stop ? 0 : -1;
  }

  private focusFolderTreeItem(el: HTMLElement | undefined): void {
    if (!el) return;
    this.folderFocusKey = el.dataset.folderKey ?? FOLDER_TREE_ALL_KEY;
    this.syncFolderTreeTabStop();
    el.focus();
  }

  /** Tree keyboard model (WAI-ARIA tree view): arrows move and expand, Enter/Space filters. */
  private onFolderTreeKeydown(evt: KeyboardEvent): void {
    const target = evt.target instanceof HTMLElement ? evt.target.closest<HTMLElement>(".molbio-library-tree-self") : null;
    if (!target) return;
    const items = this.folderTreeItems();
    const index = items.indexOf(target);
    if (index < 0) return;
    const folder = target.getAttribute("data-folder");
    const expandable = target.hasAttribute("aria-expanded");
    const expanded = target.getAttribute("aria-expanded") === "true";
    switch (evt.key) {
      case "ArrowDown":
        this.focusFolderTreeItem(items[Math.min(items.length - 1, index + 1)]);
        break;
      case "ArrowUp":
        this.focusFolderTreeItem(items[Math.max(0, index - 1)]);
        break;
      case "Home":
        this.focusFolderTreeItem(items[0]);
        break;
      case "End":
        this.focusFolderTreeItem(items[items.length - 1]);
        break;
      case "ArrowRight":
        if (expandable && !expanded && folder !== null) {
          this.toggleFolderExpanded(folder, true);
        } else if (expanded) {
          this.focusFolderTreeItem(items[index + 1]);
        }
        break;
      case "ArrowLeft":
        if (expanded && folder !== null) {
          this.toggleFolderExpanded(folder, false);
        } else {
          this.focusFolderTreeItem(this.parentFolderTreeItem(target) ?? undefined);
        }
        break;
      case "Enter":
      case " ":
        this.selectFolder(folder, target.dataset.folderKey ?? FOLDER_TREE_ALL_KEY);
        break;
      default:
        return;
    }
    evt.preventDefault();
  }

  private parentFolderTreeItem(self: HTMLElement): HTMLElement | null {
    const group = self.parentElement?.parentElement;
    if (!group?.classList.contains("molbio-library-tree-children")) return null;
    return group.parentElement?.querySelector<HTMLElement>(":scope > .molbio-library-tree-self") ?? null;
  }

  private loadExpandedFolders(): Set<string> {
    try {
      const raw = window.localStorage.getItem(vaultLocalStorageKey(this.app, FOLDER_TREE_EXPANDED_KEY));
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      return new Set(Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : []);
    } catch {
      return new Set();
    }
  }

  private saveExpandedFolders(): void {
    try {
      window.localStorage.setItem(
        vaultLocalStorageKey(this.app, FOLDER_TREE_EXPANDED_KEY),
        JSON.stringify([...this.expandedFolders].sort()),
      );
    } catch {
      // Storage can be unavailable (private window, quota); the tree still works for this session.
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Moving notes by dropping rows on the folder tree
  // ──────────────────────────────────────────────────────────────────────────

  private attachFolderDropTarget(self: HTMLElement, folder: string): void {
    const target = folder === VAULT_ROOT_FOLDER ? this.app.vault.getRoot?.() : this.app.vault.getAbstractFileByPath(folder);
    self.addEventListener("dragover", (evt) => {
      if (!this.canDropRowsOn(folder)) return;
      evt.preventDefault();
      const transfer = evt.dataTransfer;
      if (transfer && /^(all|move|copyMove|linkMove|uninitialized)$/.test(transfer.effectAllowed)) {
        transfer.dropEffect = "move";
      }
      self.addClass("is-drop-target");
    });
    self.addEventListener("dragleave", (evt) => {
      const next = evt.relatedTarget;
      if (next instanceof Node && self.contains(next)) return;
      self.removeClass("is-drop-target");
    });
    self.addEventListener("drop", (evt) => {
      self.removeClass("is-drop-target");
      if (!this.canDropRowsOn(folder)) return;
      evt.preventDefault();
      evt.stopPropagation();
      const files = this.dragFiles;
      this.onRowDragEnd();
      void this.moveNotesToFolder(files, folder, target);
    });
  }

  /** A drop is useful when at least one dragged note lives outside `folder`. */
  private canDropRowsOn(folder: string): boolean {
    return this.dragFiles.some(({ path }) => libraryFolderOfPath(path) !== folder);
  }

  private onRowDragStart(path: string): void {
    // Dragging a checked row carries the whole checked set, as the file
    // explorer does with a multi-selection; any other row travels alone.
    const paths = this.selectedPaths.has(path)
      ? this.filteredRows.filter(row => this.selectedPaths.has(row.vp.path)).map(row => row.vp.path)
      : [path];
    this.dragFiles = paths.map(path => ({
      path, name: path.slice(path.lastIndexOf("/") + 1), file: this.fileForRow(path),
    }));
    this.bodyEl?.addClass("is-dragging-rows");
  }

  private onRowDragEnd(): void {
    this.dragFiles = [];
    this.bodyEl?.removeClass("is-dragging-rows");
    for (const el of this.folderTreeItems()) el.removeClass("is-drop-target");
  }

  /** Keep the reviewed selection and destination across asynchronous, link-preserving renames. */
  private async moveNotesToFolder(
    dragged: readonly DraggedLibraryNote[], folder: string, target: TAbstractFile | null,
  ): Promise<void> {
    const session = this.captureModalSession();
    const vault = this.app.vault;
    const destination = folder === VAULT_ROOT_FOLDER ? "" : folder;
    const label = destination || "Vault root";
    const moved = new Map<string, string>();
    const missing: string[] = [];
    let failed = 0;
    let problem = "";
    const folderCurrent = () => target instanceof TFolder
      && (destination ? vault.getAbstractFileByPath(destination) === target && target.path === destination : vault.getRoot() === target);
    const sourceCurrent = (item: DraggedLibraryNote) =>
      item.file !== null && item.file.path === item.path && this.fileForPath(item.path) === item.file;
    // Two drops in this vault can target the same destination before the first rename finishes.
    const keys = dragged.flatMap(({ path, name }) => [
      vaultPathLockKey(path), vaultPathLockKey(destination ? `${destination}/${name}` : name),
    ]);
    await withVaultPathLocks(vault, keys, async () => {
      if (!(target instanceof TFolder) || !folderCurrent()) {
        problem = `Destination folder changed: ${label}.`;
        return;
      }
      const candidates = dragged.filter(item => {
        if (sourceCurrent(item)) return true;
        missing.push(item.path);
        return false;
      });
      const files = new Map(candidates.map(item => [item.path, item]));
      const occupied = new Set(target.children.map(child => vaultPathLockKey(child.path)));
      const plan = planLibraryMove(candidates, destination, path =>
        !!vault.getAbstractFileByPath(path) || occupied.has(vaultPathLockKey(path)));
      if (plan.existing.length) {
        problem = `${label} already has ${listNames(plan.existing)}.`;
        return;
      }
      if (plan.duplicates.length) {
        problem = `The selection contains duplicate filenames: ${listNames(plan.duplicates)}.`;
        return;
      }
      for (const { from, to } of plan.moves) {
        const item = files.get(from)!;
        if (!item.file || !sourceCurrent(item)) {
          missing.push(from);
          continue;
        }
        if (!folderCurrent()) {
          problem = `Destination folder changed: ${label}.`;
          break;
        }
        const key = vaultPathLockKey(to);
        if (vault.getAbstractFileByPath(to) || target.children.some(child => vaultPathLockKey(child.path) === key)) {
          problem = `${label} already has ${item.name}.`;
          break;
        }
        try {
          await this.app.fileManager.renameFile(item.file, to);
        } catch (error) {
          problem = `${from}: ${error instanceof Error ? error.message : String(error)}.`;
          // A host may finish the rename and then fail while updating links.
          if (item.file.path === to && this.fileForPath(to) === item.file) moved.set(from, to);
          else failed++;
          break;
        }
        if (item.file.path !== to || this.fileForPath(to) !== item.file) {
          problem = `The note at ${to} changed during the move.`;
          failed++;
          break;
        }
        moved.set(from, to);
      }
    });
    if (moved.size && this.isModalSessionCurrent(session)) this.relocateRows(moved);
    const skipped = dragged.length - moved.size - failed;
    const counts = `Move to ${label}: ${dragged.length} requested, ${moved.size} moved, ${skipped} skipped, ${failed} failed.`;
    if (missing.length || problem) {
      const missingText = missing.length ? `Source moved or replaced: ${listNames(missing)}.` : "";
      notify.warn([counts, missingText, problem].filter(Boolean).join(" "));
    } else {
      notify.ok(counts);
    }
  }

  /** Point moved rows (and any state keyed by their paths) at the new paths, then redraw. */
  private relocateRows(moved: ReadonlyMap<string, string>): void {
    this.rows = this.rows.map((row) => {
      const next = moved.get(row.vp.path);
      if (next === undefined) return row;
      return createLibraryRow(
        { ...row.vp, path: next, folder: libraryFolderOfPath(next) },
        frontmatterForPath(this.app, next) ?? { title: row.displayTitle },
        this.fileForPath(next)?.stat?.ctime,
      );
    });
    this.remapRowTargets(moved);
    this.reconcileFacetsWithRows();
    if (this.selectedFolder === null) this.folderFocusKey = FOLDER_TREE_ALL_KEY;
    this.renderFolderTree();
    this.applyFilter();
    this.renderTable();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Tag chip row
  // ──────────────────────────────────────────────────────────────────────────

  private buildTagRow(parent: HTMLElement): void {
    // Collect all tags across all rows
    const allTags = new Set<string>();
    for (const r of this.rows) for (const t of r.tags) allTags.add(t);

    const row = parent.createDiv({ cls: "molbio-library-tag-row" });
    this.tagRowEl = row;
    // "Tags" (no colon), sentence-case label.
    if (allTags.size > 0) row.createSpan({ text: "Tags", cls: "molbio-library-tag-label" });
    const syncClearTagControl = (): void => {
      const clear = row.querySelector<HTMLButtonElement>(".molbio-library-tag-clear");
      if (clear) clear.hidden = this.selectedTags.size === 0;
    };
    for (const t of [...allTags].sort()) {
      const chip = row.createEl("button", {
        text: `#${t}`,
        cls: "molbio-library-tag-chip molbio-library-filter-tag-chip",
        attr: { type: "button" },
      });
      chip.setAttribute("aria-pressed", String(this.selectedTags.has(t)));
      if (this.selectedTags.has(t)) chip.addClass("is-active");
      chip.addEventListener("click", () => {
        if (this.selectedTags.has(t)) {
          this.selectedTags.delete(t);
          chip.removeClass("is-active");
        } else {
          this.selectedTags.add(t);
          chip.addClass("is-active");
        }
        chip.setAttribute("aria-pressed", String(this.selectedTags.has(t)));
        syncClearTagControl();
        this.applyFilter();
        this.renderTable();
      });
    }
    // An outlined toggle even when off, so it reads as a control rather than
    // a label; tag chips stay plain text links.
    const sequenceChip = row.createEl("button", {
      text: "Has sequence",
      cls: "molbio-library-tag-chip molbio-library-facet-chip",
      attr: { type: "button", "aria-label": "Has sequence" },
    });
    // A facet, not a tag: keep it ahead of the "Tags" label.
    row.prepend(sequenceChip);
    sequenceChip.setAttribute("aria-pressed", String(this.hasSequenceOnly));
    if (this.hasSequenceOnly) sequenceChip.addClass("is-active");
    sequenceChip.addEventListener("click", () => {
      this.hasSequenceOnly = !this.hasSequenceOnly;
      sequenceChip.toggleClass("is-active", this.hasSequenceOnly);
      sequenceChip.setAttribute("aria-pressed", String(this.hasSequenceOnly));
      this.applyFilter();
      this.renderTable();
    });
    const recentChip = row.createEl("button", {
      text: "Added in the last 30 days",
      cls: "molbio-library-tag-chip molbio-library-facet-chip",
      attr: { type: "button" },
    });
    row.prepend(recentChip);
    recentChip.setAttribute("aria-pressed", String(this.addedRecentlyOnly));
    recentChip.toggleClass("is-active", this.addedRecentlyOnly);
    recentChip.addEventListener("click", () => {
      this.addedRecentlyOnly = !this.addedRecentlyOnly;
      recentChip.toggleClass("is-active", this.addedRecentlyOnly);
      recentChip.setAttribute("aria-pressed", String(this.addedRecentlyOnly));
      this.applyFilter();
      this.renderTable();
    });
    // Keep the reset action out of the idle toolbar until a tag is active.
    const clearBtn = row.createEl("button", {
      text: "Clear tags",
      cls: "molbio-library-tag-clear",
      attr: { type: "button" },
    });
    clearBtn.addEventListener("click", () => {
      this.selectedTags.clear();
      row.querySelectorAll(".molbio-library-filter-tag-chip").forEach((el) => {
        el.removeClass("is-active");
        el.setAttribute("aria-pressed", "false");
      });
      this.applyFilter();
      this.renderTable();
      syncClearTagControl();
    });
    syncClearTagControl();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Filter + sort
  // ──────────────────────────────────────────────────────────────────────────

  private applyFilter(): void {
    let rows = [...this.rows];

    // Folder filter — a tree folder shows its own notes and its subfolders'.
    if (this.selectedFolder !== null) {
      const selectedFolder = this.selectedFolder;
      rows = rows.filter((r) => libraryFolderMatches(r.folder, selectedFolder));
    }

    // Tag filter (AND semantics: row must have ALL selected tags)
    if (this.selectedTags.size > 0) {
      rows = rows.filter(r => {
        for (const t of this.selectedTags) {
          if (!r.tags.includes(t)) return false;
        }
        return true;
      });
    }

    if (this.hasSequenceOnly) {
      rows = rows.filter((r) => r.vp.hasSequence);
    }
    if (this.addedRecentlyOnly) rows = rows.filter((r) => addedWithinLast30Days(r.addedAt));

    // Search filter — matches name, folder, topology, and each feature's name,
    // type, gene/product/note qualifiers and notes (featureSearchText).
    // Uses the row's pre-built `searchKey` (computed once at index time in
    // `onOpen`) so each keystroke costs one `includes()` per row instead of
    // rebuilding the feature-name string.
    if (this.searchQuery) {
      rows = rows.filter((r) => featureSearchMatches(r.searchKey, this.searchQuery));
    }

    // Sorting by cutters explicitly requests counts for the whole result.
    if (this.sortKey === "uniqueCutters") for (const row of rows) row.uniqueCutters = row.vp.uniqueCutters ?? -1;
    // Sort
    const dir = this.sortDir === "asc" ? 1 : -1;
    rows.sort((a, b) => {
      switch (this.sortKey) {
        case "name":
          return a.displayTitle.localeCompare(b.displayTitle) * dir;
        case "length":
          return (a.vp.plasmid.length - b.vp.plasmid.length) * dir;
        case "topology":
          return a.vp.plasmid.topology.localeCompare(b.vp.plasmid.topology) * dir;
        case "features":
          return (a.featureCount - b.featureCount) * dir;
        case "gc":
          return (a.gc - b.gc) * dir;
        case "uniqueCutters":
          return (a.uniqueCutters - b.uniqueCutters) * dir;
        case "verification":
          return libraryVerificationLabel(a.vp).localeCompare(libraryVerificationLabel(b.vp)) * dir;
        case "added":
          return ((a.addedAt ?? -Infinity) - (b.addedAt ?? -Infinity)) * dir;
        case "folder":
          return a.folder.localeCompare(b.folder) * dir;
        default:
          return 0;
      }
    });

    this.filteredRows = rows;
    this.collidingNames = libraryCollidingNames(rows.map((r) => r.displayTitle));

    // Update stats. "(filtered from N)" only when a filter hid something.
    const totalBp = this.filteredRows.reduce((s, r) => s + r.vp.plasmid.length, 0);
    this.statsEl.setText(
      `${this.filteredRows.length} note${this.filteredRows.length === 1 ? "" : "s"} with maps · ` +
      `${totalBp.toLocaleString()} total bp` +
      (this.filteredRows.length < this.rows.length ? ` (filtered from ${this.rows.length})` : ""),
    );
    this.statsEl.title = "Plasmid notes in the default scope; managed exports and test notes are excluded.";
    this.pruneSelectionToLoadedRows();
    this.syncSelectionState();
  }

  private renderTable(preserveScroll = false): void {
    // Always reset scroll to top when the full data set changes (filter/sort).
    const scrollTop = preserveScroll ? this.tableWrap?.scrollTop ?? 0 : 0;
    if (this.tableWrap) this.tableWrap.scrollTop = scrollTop;

    // A real renderTable() call (sort change, facet
    // change, threshold cross) invalidates the materialized cache; if
    // we don't clear it the show/hide path could resurrect stale rows
    // on the next keystroke.
    this.materializedRows = [];
    this.emptyTr = null;
    this.emptyTd = null;
    this.rowHeights.clear();
    this.rowOffsetsCache = null;

    if (this.filteredRows.length === 0) {
      this.tableBody.empty();
      const tr = this.tableBody.createEl("tr");
      const td = tr.createEl("td", { cls: "molbio-library-empty" });
      td.setAttribute("colspan", String(this.visibleColumnCount()));
      this.populateEmptyStateContent(td);
      this.syncSelectionState();
      return;
    }

    // Small vaults: skip virtualization entirely.
    if (this.filteredRows.length <= PlasmidLibraryModal.VIRTUAL_THRESHOLD) {
      this.renderAllRows();
      return;
    }

    // Large vaults: windowed rendering.
    this.ensureScrollListener();
    this.renderWindow(scrollTop);
  }

  private emptyAction(parent: HTMLElement, label: string, commandId: string): void {
    const btn = parent.createEl("button", {
      text: label,
      cls: "molbio-library-empty-cta",
      attr: { type: "button" },
    });
    btn.addEventListener("click", () => {
      this.close();
      executeWorkbenchCommand(this.app, commandId, `Could not open MolBio command: ${label}`);
    });
  }

  /** Render all rows without virtualization (used when count <= threshold). */
  private renderAllRows(): void {
    this.tableBody.empty();
    // When we materialize the full filtered set, also
    // build the empty-state row up-front (hidden). Keystroke show/hide
    // flips its visibility based on the live visible-row count, no
    // tbody.empty() needed.
    this.materializedRows = [];
    this.emptyTr = null;
    this.emptyTd = null;
    this.materializedSearchQuery = this.searchQuery;
    for (const row of this.filteredRows) {
      const tr = this.appendDataRow(this.tableBody, row);
      this.materializedRows.push({ tr, row });
    }
    // Hidden empty-state row — flipped on by `applyShowHideFilter` when
    // every materialized row matches no rows. (Rendering an inline empty
    // row inside the table keeps the empty UX identical to the current
    // "no results" branch in `renderTable`.)
    this.buildEmptyStateRow();
    this.syncRowTabStops();
    this.syncSelectionState();
  }

  /**
   * Returns true when the active dataset is small
   * enough to materialize every row and toggle `display` on keystroke.
   * Mirrors the threshold used by `renderTable` so virtualization
   * decisions stay coherent across the two paths.
   *
   * Also requires `materializedRows` to actually be populated — if a
   * sort change cleared them we fall back to the full rebuild path
   * until the next non-virtualized render lands.
   */
  private canUseShowHideFilter(): boolean {
    if (this.rows.length === 0) return false;
    if (this.rows.length > PlasmidLibraryModal.VIRTUAL_THRESHOLD) return false;
    // A narrower query can reuse the existing materialized superset. A
    // broader query must rebuild, because previously omitted rows do not
    // exist in the DOM to reveal.
    if (!this.searchQuery.startsWith(this.materializedSearchQuery)) return false;
    return this.materializedRows.length > 0;
  }

  /**
   * Keystroke-driven visibility update. Walks the
   * materialized rows once, toggling `style.display` based on the row's
   * precomputed `searchKey` against the live folder, tag, and sequence facets
   * too (so the search field cooperates with active filters without
   * re-running `applyFilter`).
   *
   * Updates the stats bar + empty-state row in the same pass so the
   * counts always agree with the visible rows.
   */
  private applyShowHideFilter(): void {
    let visibleCount = 0;
    let visibleBp = 0;
    const visibleRows: LibraryRow[] = [];
    for (const { tr, row } of this.materializedRows) {
      let show = true;
      // Folder facet — keep mirrored against the dropdown selection so
      // search inside a folder doesn't reveal rows from other folders.
      if (!libraryFolderMatches(row.folder, this.selectedFolder)) {
        show = false;
      }
      // Tag facet — AND semantics, identical to `applyFilter`.
      if (show && this.selectedTags.size > 0) {
        for (const t of this.selectedTags) {
          if (!row.tags.includes(t)) {
            show = false;
            break;
          }
        }
      }
      // Sequence facet — use the already-indexed VaultPlasmid field.
      if (show && this.hasSequenceOnly && !row.vp.hasSequence) {
        show = false;
      }
      if (show && this.addedRecentlyOnly && !addedWithinLast30Days(row.addedAt)) show = false;
      // Search query — precomputed lowercase haystack on the row.
      if (show && this.searchQuery) {
        show = featureSearchMatches(row.searchKey, this.searchQuery);
      }
      tr.style.display = show ? "" : "none";
      if (show) {
        visibleCount++;
        visibleBp += row.vp.plasmid.length;
        visibleRows.push(row);
      }
    }
    // Filtering preserves the selected column order without rebuilding rows.
    this.orderVisibleRows(visibleRows);
    // Selection and bulk actions consume filteredRows. Keep it aligned with
    // the visible DOM so Select all never includes rows hidden by live search.
    this.filteredRows = visibleRows;
    // Keep note identity stable when the filter hides its namesake.
    this.collidingNames = libraryCollidingNames(this.rows.map((row) => row.displayTitle));
    for (const { tr, row } of this.materializedRows) {
      tr.toggleClass("has-name-collision", this.collidingNames.has(row.displayTitle.toLocaleLowerCase()));
      const title = libraryRowTitle(row, this.collidingNames);
      tr.querySelector<HTMLInputElement>(".molbio-library-row-select")?.setAttribute("aria-label", `Select plasmid ${title}`);
      const name = tr.querySelector<HTMLElement>(".molbio-library-name-label");
      const label = name?.querySelector<HTMLElement>(".molbio-dense-label-block");
      if (name) name.dataset.fullText = title;
      if (label) { label.remove(); appendMiddleTruncatedName(name!, title); }
    }
    this.syncRowTabStops();

    // Stats — mirror the format `applyFilter` would have produced.
    this.statsEl.setText(
      `${visibleCount} note${visibleCount === 1 ? "" : "s"} with maps · ` +
      `${visibleBp.toLocaleString()} total bp` +
      (visibleCount < this.rows.length ? ` (filtered from ${this.rows.length})` : ""),
    );
    this.statsEl.title = "Plasmid notes in the default scope; managed exports and test notes are excluded.";

    // Empty-state row — flipped on when nothing matches. Re-text it to
    // either the "no rows yet" or "no rows match this filter" copy.
    if (this.emptyTr && this.emptyTd) {
      if (visibleCount === 0) {
        this.populateEmptyStateContent(this.emptyTd);
        this.emptyTd.setAttribute("colspan", String(this.visibleColumnCount()));
        this.emptyTr.style.removeProperty("display");
      } else {
        this.emptyTr.hide();
      }
    }
    this.syncSelectionState();
    this.scheduleVisibleCutterCounts();
  }

  /** Move the visible materialized rows into `ordered`'s order, when they are not in it already. */
  private orderVisibleRows(ordered: readonly LibraryRow[]): void {
    const trByRow = new Map(this.materializedRows.map(({ tr, row }) => [row, tr]));
    const wanted = ordered.map((row) => trByRow.get(row)).filter((tr): tr is HTMLTableRowElement => tr !== undefined);
    const wantedSet = new Set<Element>(wanted);
    const current = Array.from(this.tableBody.children).filter((el) => wantedSet.has(el));
    if (current.every((el, index) => el === wanted[index])) return;
    for (const tr of wanted) this.tableBody.appendChild(tr);
  }

  /**
   * Pre-build the empty-state row once during
   * `renderAllRows`. Hidden by default; toggled on by
   * `applyShowHideFilter` when the visible-row count hits zero. Lives
   * in the same tbody as the data rows so the table chrome doesn't
   * jump when it appears.
   */
  /** Header cells the container queries leave visible (the empty-state row spans exactly these). */
  private visibleColumnCount(): number {
    const header = this.tableBody?.closest("table")?.querySelectorAll("thead th");
    if (!header || header.length === 0) return PlasmidLibraryModal.N_COLS;
    let count = 0;
    header.forEach((th) => { if (getComputedStyle(th).display !== "none") count++; });
    return Math.max(1, count);
  }

  private buildEmptyStateRow(): void {
    const tr = this.tableBody.createEl("tr");
    const td = tr.createEl("td", { cls: "molbio-library-empty" });
    td.setAttribute("colspan", String(PlasmidLibraryModal.N_COLS));
    tr.hide();
    this.emptyTr = tr;
    this.emptyTd = td;
  }

  /**
   * Re-populates the empty-state cell with either the "vault is empty"
   * or "no results match" message. Called from `applyShowHideFilter`
   * when toggling the row on, so the copy always matches the live state
   * even after the user clears their query.
   */
  private populateEmptyStateContent(td: HTMLElement): void {
    td.empty();
    const icon = td.createDiv({
      cls: "molbio-library-empty-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(icon, this.rows.length === 0 ? "database" : "search");
    td.createEl("h3", {
      text: this.rows.length === 0
        ? "No plasmid notes."
        : "No plasmids match this view.",
    });
    td.createEl("p", {
      text: this.rows.length === 0
        ? "Drop sequence files here or choose files to import."
        : "Clear the search or filters.",
    });
    const actions = td.createDiv({ cls: "molbio-library-empty-actions" });
    this.emptyAction(actions, "Start with a sequence", "new-plasmid");
    this.emptyAction(actions, "Import sequence files…", "import-sequence-files");
    if (this.rows.length > 0) this.emptyAction(actions, "Notebook", "open-notebook-index");
  }

  private scheduleVisibleCutterCounts(): void {
    const session = this.captureModalSession();
    if (this.cutterPaintSession === session) return;
    this.cutterPaintSession = session;
    void afterFirstPaint().then(() => {
      if (this.cutterPaintSession === session) this.cutterPaintSession = null;
      if (!this.isModalSessionCurrent(session) || !this.contentEl.isConnected) return;
      const byPath = new Map(this.rows.map(row => [row.vp.path, row]));
      for (const tr of Array.from(this.tableBody.querySelectorAll<HTMLTableRowElement>("tr.molbio-library-row[data-path]"))) {
        if (tr.style.display === "none") continue;
        const row = byPath.get(tr.dataset.path!);
        if (!row || row.uniqueCutters >= 0) continue;
        row.uniqueCutters = row.vp.uniqueCutters ?? -1;
        tr.querySelector<HTMLElement>('[data-col="uniqueCutters"]')?.setText(row.uniqueCutters >= 0 ? String(row.uniqueCutters) : "—");
      }
    });
  }

  /** Append a single data <tr> to the given container. Returns the tr so
   * the show/hide path can stash it in `materializedRows`. */
  private appendDataRow(container: HTMLElement, row: LibraryRow): HTMLTableRowElement {
    const tr = container.createEl("tr", { cls: "molbio-library-row" });
    const path = row.vp.path;
    const identityWarnings: string[] = [];
    if (row.vp.identityConflict) {
      identityWarnings.push(`duplicate construct id ${row.vp.identityConflict.id}`);
    }
    if (row.vp.featureIdentityConflict) {
      identityWarnings.push(
        `${row.vp.featureIdentityConflict.groups.length} duplicate feature id group${row.vp.featureIdentityConflict.groups.length === 1 ? "" : "s"}`,
      );
    }
    tr.setAttribute("data-full-text", `Open ${row.displayTitle}`);
    tr.setAttribute("data-path", path);
    // The label replaces the row's content for a screen reader, so it names the lock too.
    if (!row.vp.hasSequence) tr.setAttribute("aria-label", `Open ${libraryRowTitle(row, this.collidingNames)}${row.isPrivate ? ", Private note" : ""}, No sequence`);
    // Roving tab stop: `syncRowTabStops` leaves exactly one row at tabindex 0,
    // and the arrow keys move between rows (see `onRowKeydown`).
    tr.tabIndex = path === this.focusedRowPath ? 0 : -1;
    tr.toggleClass("is-active", path === this.activeRowPath);
    tr.toggleClass("has-name-collision", this.collidingNames.has(row.displayTitle.toLocaleLowerCase()));
    // File explorer conventions: click opens (Cmd/Ctrl for a new tab),
    // right-click shows the file menu, dragging carries the file, Cmd-hover
    // previews. Clicks on the checkbox and Open button stay with those
    // controls. `onActivate` returns false because the library opens the workbench
    // itself: it foregrounds the target leaf, never replaces the page-scale
    // library, and closes the dialog presentation afterwards.
    attachFileRowConventions(this.app, tr, () => this.fileForRow(path), {
      source: LIBRARY_ROW_SOURCE,
      hoverParent: this,
      onActivate: (evt) => {
        this.activateRow(row, evt);
        return false;
      },
      extendMenu: (menu) => this.addRowMenuItems(menu, row),
    });
    tr.addEventListener("dragstart", () => this.onRowDragStart(path));
    tr.addEventListener("dragend", () => this.onRowDragEnd());
    tr.addEventListener("keydown", (evt) => this.onRowKeydown(evt, tr, row));
    tr.addEventListener("focus", () => this.setRowTabStop(path));

    // Name (bold)
    const nameTd = tr.createEl("td", { cls: "molbio-library-name", attr: { "data-col": "name" } });
    nameTd.setAttribute("data-full-text", row.displayTitle);
    const nameInner = nameTd.createDiv({ cls: "molbio-library-name-row" });
    const title = libraryRowTitle(row, this.collidingNames);
    const selectLabel = nameInner.createEl("label", {
      cls: "molbio-library-row-select-label",
    });
    const selectInput = selectLabel.createEl("input", {
      cls: "molbio-library-row-select",
      attr: {
        type: "checkbox",
        "aria-label": `Select plasmid ${title}`,
        "data-path": path,
      },
    });
    // The focused row owns the keyboard (Space toggles this box), so the box
    // is not a second tab stop per row.
    selectInput.tabIndex = -1;
    selectInput.checked = this.selectedPaths.has(path);
    let shiftSelection = false;
    selectLabel.addEventListener("click", (ev) => {
      ev.stopPropagation();
      shiftSelection ||= (ev as MouseEvent).shiftKey;
    });
    selectInput.addEventListener("keydown", (ev) => ev.stopPropagation());
    selectInput.addEventListener("change", () => {
      const targetIndex = this.filteredRows.findIndex((candidate) => candidate.vp.path === path);
      const anchorIndex = shiftSelection && this.selectionAnchorPath !== null
        ? this.filteredRows.findIndex((candidate) => candidate.vp.path === this.selectionAnchorPath)
        : -1;
      const first = anchorIndex < 0 ? targetIndex : Math.min(anchorIndex, targetIndex);
      const last = anchorIndex < 0 ? targetIndex : Math.max(anchorIndex, targetIndex);
      for (let index = first; index <= last; index++) {
        const selectedPath = this.filteredRows[index]?.vp.path;
        if (!selectedPath) continue;
        if (selectInput.checked) this.selectedPaths.add(selectedPath);
        else this.selectedPaths.delete(selectedPath);
      }
      this.selectionAnchorPath = path;
      shiftSelection = false;
      this.syncSelectionState();
    });
    const nameStack = nameInner.createDiv({ cls: "molbio-library-name-stack" });
    const nameLabel = nameStack.createEl("strong", {
      cls: "molbio-library-name-label",
      attr: { "data-full-text": title },
    });
    appendMiddleTruncatedName(nameLabel, title);
    if (row.secondaryTitle) {
      nameStack.createDiv({
        text: `Construct: ${row.secondaryTitle}`,
        cls: "molbio-library-name-path",
        attr: { "data-full-text": `Construct: ${row.secondaryTitle}` },
      });
    }
    // Folder line under the name. CSS shows it when another visible row has
    // the same name (`has-name-collision`) and whenever the Folder column is
    // collapsed for width, so same-named notes stay distinguishable.
    this.renderFolderPath(nameStack, row.folder, "molbio-library-name-path");
    if (identityWarnings.length > 0) {
      const warning = nameStack.createSpan({
        text: "Identity needs review",
        cls: "molbio-library-identity-warning",
        attr: { "data-full-text": identityWarnings.join("; ") },
      });
      warning.setAttribute("aria-label", `Identity needs review: ${identityWarnings.join(", ")}`);
    }
    if (row.vp.staleProduct) nameStack.createSpan({
      text: "Stale cloning product",
      cls: "molbio-library-identity-warning",
      attr: { "data-stale-cloning-product": "", "data-full-text": `${row.vp.staleProduct} changed during save; this product must be re-made.` },
    });
    if (row.isPrivate) appendPrivateNoteBadge(nameInner);
    if (!row.vp.hasSequence) nameInner.createSpan({ text: "No sequence", cls: "molbio-no-sequence-label" });

    // Length
    tr.createEl("td", {
      text: row.vp.plasmid.length.toLocaleString(),
      cls: "molbio-library-num",
      attr: { "data-col": "length" },
    });

    // Topology
    const topoTd = tr.createEl("td", { attr: { "data-col": "topology" } });
    topoTd.createSpan({
      text: row.vp.plasmid.topology,
      cls: `molbio-library-topo molbio-library-topo-${row.vp.plasmid.topology}`,
    });

    // Features count
    tr.createEl("td", {
      text: String(row.featureCount) + (row.vp.plasmid.multipart?.features.length ? ` · ${row.vp.plasmid.multipart.features.length} multipart` : ""),
      cls: "molbio-library-num",
      attr: { "data-col": "features" },
    });

    // GC%
    tr.createEl("td", {
      text: row.gc >= 0 ? `${row.gc.toFixed(1)}%` : "—",
      cls: "molbio-library-num",
      attr: { "data-col": "gc" },
    });

    // Counts are filled only after rows paint, and only for rendered rows.
    this.scheduleVisibleCutterCounts();
    // Unique cutters
    tr.createEl("td", {
      text: row.uniqueCutters >= 0 ? String(row.uniqueCutters) : "—",
      cls: "molbio-library-num",
      attr: { "data-col": "uniqueCutters" },
    });

    // Verification status. The raw lowercase status stays on the class hook and
    // drives sorting; the cell shows it capitalized as a state label.
    const verifyTd = tr.createEl("td", {
      text: libraryVerificationLabel(row.vp),
      cls: "molbio-library-verify",
      attr: { "data-col": "verification" },
    });
    verifyTd.addClass(`molbio-library-verify-${row.vp.verificationStatus}`);
    if (row.vp.verificationSummary) {
      verifyTd.setAttribute("data-full-text", row.vp.verificationSummary);
    }

    tr.createEl("td", {
      text: row.addedAt === null ? "—" : new Date(row.addedAt).toLocaleDateString(),
      cls: "molbio-library-added",
      attr: { "data-col": "added", title: row.addedAt === null ? "No added date" : `${new Date(row.addedAt).toLocaleString()} · ${row.addedSource === "file creation" ? "File creation time" : `${row.addedSource} property`}` },
    });

    // Folder: the end of the path, full path in the tooltip.
    const folderLabel = row.folder === VAULT_ROOT_FOLDER ? "Vault root" : row.folder;
    const folderTd = tr.createEl("td", {
      cls: "molbio-library-folder",
      attr: { "data-col": "folder", "data-full-text": folderLabel },
    });
    this.renderFolderPath(folderTd, row.folder);

    // Explicit action keeps opening discoverable for pointer users; keyboard
    // users open the focused row with Enter.
    const openTd = tr.createEl("td", {
      cls: "molbio-library-action-cell",
      attr: { "data-col": LIBRARY_ACTION_COLUMN_KEY },
    });
    const openBtn = openTd.createEl("button", {
      text: "Open",
      cls: "molbio-library-open-btn",
      attr: {
        type: "button",
        "aria-label": `Open ${row.displayTitle}`,
        "data-full-text": `Open ${row.displayTitle}`,
      },
    });
    openBtn.tabIndex = -1;
    openBtn.addEventListener("click", (e) => {
      // Stop propagation so the row's click handler doesn't double-fire and
      // re-open the same file after the modal has closed.
      e.stopPropagation();
      this.activateRow(row, e);
    });
    // Keep activation local to the button.
    openBtn.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.stopPropagation();
      }
    });

    this.applyRowSelectionState(tr);
    return tr;
  }

  /**
   * A folder path that fits a narrow cell: `libraryFolderTail` text, clipped
   * from the left by CSS if it still overflows, with the full path as the
   * tooltip (Obsidian renders `aria-label` as one).
   */
  private renderFolderPath(parent: HTMLElement, folder: string, extraCls?: string): HTMLElement {
    const full = folder === VAULT_ROOT_FOLDER ? "Vault root" : folder;
    const el = parent.createSpan({
      cls: extraCls ? `molbio-library-path ${extraCls}` : "molbio-library-path",
      attr: { "aria-label": full, "data-tooltip-position": "top" },
    });
    el.createEl("bdi", { text: libraryFolderTail(folder), attr: { dir: "ltr" } });
    return el;
  }

  private buildBulkToolbar(parent: HTMLElement): void {
    const bulk = parent.createDiv({
      cls: "molbio-library-bulk-toolbar",
      attr: {
        role: "group",
        "aria-label": "Selected plasmid actions",
      },
    });
    bulk.hidden = true;
    this.bulkToolbarEl = bulk;
    this.bulkCountEl = bulk.createSpan({ cls: "molbio-library-bulk-count", text: "0 selected" });
    this.bulkOpenBtn = bulk.createEl("button", {
      text: "Open first",
      cls: "molbio-library-bulk-btn",
      attr: { type: "button" },
    });
    this.bulkCopyBtn = bulk.createEl("button", {
      text: "Copy paths",
      cls: "molbio-library-bulk-btn",
      attr: { type: "button" },
    });
    this.bulkTagBtn = bulk.createEl("button", {
      text: "Add tag…", cls: "molbio-library-bulk-btn", attr: { type: "button" },
    });
    this.bulkCompareBtn = bulk.createEl("button", {
      text: "Compare (2 selected)", cls: "molbio-library-bulk-btn", attr: { type: "button" },
    });
    this.bulkExportBtn = bulk.createEl("button", {
      text: "Share package",
      cls: "molbio-library-bulk-btn",
      attr: { type: "button" },
    });
    const clearBtn = bulk.createEl("button", {
      text: "Clear",
      cls: "molbio-library-bulk-btn",
      attr: { type: "button" },
    });
    this.bulkStatusEl = bulk.createSpan({
      cls: "molbio-library-bulk-status",
      attr: { "aria-live": "polite" },
    });

    this.bulkOpenBtn.addEventListener("click", () => {
      const first = this.visibleSelectionRows()[0];
      if (first) void this.openPlasmid(first.vp);
    });
    this.bulkCopyBtn.addEventListener("click", () => this.copySelectedPaths());
    this.bulkExportBtn.addEventListener("click", () => void this.exportSelectedPackage());
    this.bulkTagBtn.addEventListener("click", () => void this.addTagToSelected());
    this.bulkCompareBtn.addEventListener("click", () => void this.compareSelected().catch((error) => notify.error("Open comparison", error)));
    clearBtn.addEventListener("click", () => {
      this.selectedPaths.clear();
      this.selectionAnchorPath = null;
      this.syncSelectionState();
    });
  }

  private selectedRows(): LibraryRow[] {
    return this.rows.filter((row) => this.selectedPaths.has(row.vp.path));
  }

  private async exportSelectedPackage(): Promise<void> {
    const selected = this.visibleSelectionRows();
    if (selected.length === 0) return;
    try {
      const registry = (this.app as unknown as {
        plugins?: { plugins?: Record<string, { manifest?: { version?: string } }> };
      }).plugins?.plugins;
      const plugin = getMolBioPlugin<{ manifest?: { version?: string } }>(registry);
      const { ExportPackageModal } = await import("./export-package-modal");
      new ExportPackageModal(
        this.app,
        plugin?.manifest?.version,
        undefined,
        selected.map((row) => row.vp.path),
      ).open();
    } catch (error) {
      notify.error("Open the research package export", error);
    }
  }

  private async compareSelected(): Promise<void> {
    const selected = this.visibleSelectionRows();
    if (selected.length !== 2 || this.compareOpening) return;
    this.compareOpening = true;
    if (this.bulkCompareBtn) this.bulkCompareBtn.disabled = true;
    this.bulkStatusEl?.setText("Opening Compare…");
    try {
      const { ComparisonModal } = await import("./comparison-modal");
      new ComparisonModal(this.app, {
        plasmidAPath: selected[0].vp.path,
        plasmidBPath: selected[1].vp.path,
      }).open();
    } finally {
      this.compareOpening = false;
      this.bulkStatusEl?.setText("");
      this.syncSelectionState();
    }
  }

  private async addTagToSelected(): Promise<void> {
    const files = this.visibleSelectionRows().map((row) => this.fileForRow(row.vp.path));
    if (files.length === 0) return;
    const answer = await promptDialog(this.app, {
      title: "Add tag", message: `Add a tag to ${files.length} selected plasmid${files.length === 1 ? "" : "s"}.`,
      placeholder: "Tag", submitText: "Add tag",
      suggestions: [...new Set(this.rows.flatMap((row) => row.tags))].sort(),
      validate: (value) => /^#?[\p{L}\p{N}_/-]+$/u.test(value) ? null : "Use letters, numbers, _, /, or -.",
    });
    if (!answer) return;
    const tag = answer.replace(/^#/, "");
    let updated = 0;
    let missing = 0;
    let failed = 0;
    this.bulkIndexWriteDepth++;
    try {
      for (let index = 0; index < files.length; index++) {
        const file = files[index];
        this.bulkStatusEl?.setText(`Adding tag · ${index + 1}/${files.length}`);
        await this.yieldToUi();
        if (!file || this.fileForPath(file.path) !== file) { missing++; continue; }
        try {
          const path = file.path;
          await this.app.vault.process(file, (source) => {
            if (file.path !== path || this.fileForPath(path) !== file) throw new Error("The selected note moved or was replaced during the write.");
            return addLibraryTagToSource(source, tag);
          });
          updated++;
        } catch (error) {
          if (this.fileForPath(file.path) === file) failed++;
          else missing++;
        }
      }
    } finally {
      this.bulkIndexWriteDepth = Math.max(0, this.bulkIndexWriteDepth - 1);
    }
    try {
      if (updated) {
        await this.noteIndex?.settle();
        await this.refreshIndexedRows();
      }
    } finally {
      this.bulkStatusEl?.setText("");
    }
    const result = `Add tag: ${files.length} requested, ${updated} updated, ${missing} missing, ${failed} failed.`;
    if (failed || missing) notify.warn(result);
    else notify.ok(result);
  }

  private visibleSelectionRows(): LibraryRow[] {
    return this.filteredRows.filter(({ vp: { path } }) =>
      this.selectedPaths.has(path) && (!this.indexedEntrySnapshots.has(path) || this.fileForRow(path)));
  }

  private remapRowTargets(paths: ReadonlyMap<string, string | null>): void {
    if (paths.size === 0) return;
    const resolve = (path: string | null): string | null => {
      const mapped = path === null ? undefined : paths.get(path);
      return mapped === undefined ? path : mapped;
    };
    this.selectedPaths = new Set([...this.selectedPaths].map(resolve).filter((path): path is string => path !== null));
    this.focusedRowPath = resolve(this.focusedRowPath);
    this.activeRowPath = resolve(this.activeRowPath);
    this.selectionAnchorPath = resolve(this.selectionAnchorPath);
  }

  private pruneSelectionToLoadedRows(): void {
    const paths = new Set(this.rows.map((row) => row.vp.path));
    for (const path of Array.from(this.selectedPaths)) {
      if (!paths.has(path)) this.selectedPaths.delete(path);
    }
  }

  private toggleVisibleSelection(): void {
    const rows = this.filteredRows;
    if (rows.length === 0) return;
    const allSelected = rows.every((row) => this.selectedPaths.has(row.vp.path));
    for (const row of rows) {
      if (allSelected) {
        this.selectedPaths.delete(row.vp.path);
      } else {
        this.selectedPaths.add(row.vp.path);
      }
    }
    this.syncSelectionState();
  }

  private syncSelectionState(): void {
    const selected = this.selectedRows();
    const visibleSelected = this.visibleSelectionRows();
    if (this.bulkToolbarEl) this.bulkToolbarEl.hidden = selected.length === 0;
    this.summaryEl?.toggleClass("has-selection", selected.length > 0);
    if (this.bulkCountEl) {
      const hidden = selected.length - visibleSelected.length;
      this.bulkCountEl.setText(`${visibleSelected.length} selected${hidden ? `, ${hidden} hidden by filter` : ""}`);
      this.bulkCountEl.setAttribute("data-visible-selected", String(visibleSelected.length));
    }
    if (this.bulkOpenBtn) this.bulkOpenBtn.disabled = visibleSelected.length === 0;
    if (this.bulkCopyBtn) this.bulkCopyBtn.disabled = visibleSelected.length === 0;
    if (this.bulkTagBtn) this.bulkTagBtn.disabled = visibleSelected.length === 0;
    if (this.bulkExportBtn) this.bulkExportBtn.disabled = visibleSelected.length === 0;
    if (this.bulkCompareBtn) this.bulkCompareBtn.disabled = visibleSelected.length !== 2;
    if (this.selectAllCheckbox) {
      const total = this.filteredRows.length;
      const allVisibleSelected = total > 0 && visibleSelected.length === total;
      this.selectAllCheckbox.checked = allVisibleSelected;
      this.selectAllCheckbox.indeterminate = visibleSelected.length > 0 && !allVisibleSelected;
      this.selectAllCheckbox.disabled = total === 0;
    }
    this.tableBody?.querySelectorAll<HTMLTableRowElement>(".molbio-library-row[data-path]")
      .forEach((tr) => this.applyRowSelectionState(tr));
  }

  private applyRowSelectionState(tr: HTMLTableRowElement): void {
    const path = tr.dataset.path ?? "";
    const selected = this.selectedPaths.has(path);
    tr.toggleClass("is-selected", selected);
    tr.setAttribute("aria-selected", String(selected));
    const check = tr.querySelector<HTMLInputElement>(".molbio-library-row-select");
    if (check) check.checked = selected;
  }

  private copySelectedPaths(): void {
    const paths = this.visibleSelectionRows().map((row) => row.vp.path);
    if (paths.length === 0) return;
    const text = paths.join("\n");
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text)
        .then(() => {
          if (!this.bulkStatusEl?.isConnected) return;
          this.bulkStatusEl?.setText(`Copied ${paths.length} path${paths.length === 1 ? "" : "s"}.`);
          if (this.bulkStatusTimer !== 0) window.clearTimeout(this.bulkStatusTimer);
          this.bulkStatusTimer = window.setTimeout(() => {
            this.bulkStatusTimer = 0;
            if (this.bulkStatusEl?.isConnected) this.bulkStatusEl.setText("");
          }, 1800);
        })
        .catch(() => notify.warn("Could not copy selected plasmid paths."));
    } else {
      notify.warn("Clipboard is unavailable.");
    }
  }

  /**
   * Measure a plain row by inserting a probe row, reading its height, then
   * removing it. Result is cached in `this.rowHeight`.
   */
  private measureRowHeight(): number {
    if (this.rowHeight > 0) return this.rowHeight;

    const probe = this.tableBody.createEl("tr", { cls: "molbio-library-row" });
    const probeNameTd = probe.createEl("td", { cls: "molbio-library-name" });
    const probeNameInner = probeNameTd.createDiv({ cls: "molbio-library-name-row" });
    probeNameInner
      .createEl("label", { cls: "molbio-library-row-select-label" })
      .createEl("input", {
        cls: "molbio-library-row-select",
        attr: { type: "checkbox", "aria-label": "Probe selection" },
      });
    const probeNameStack = probeNameInner.createDiv({ cls: "molbio-library-name-stack" });
    probeNameStack
      .createEl("strong", { cls: "molbio-library-name-label" })
      .createSpan({ text: "probe", cls: "molbio-dense-label-block" });
    // Pad with remaining cells so CSS rules apply fully.
    for (let k = 1; k < PlasmidLibraryModal.N_COLS; k++) {
      probe.createEl("td", { text: "—" });
    }
    const h = probe.getBoundingClientRect().height;
    probe.remove();
    // Fallback to 28px if the DOM isn't laid out yet (unlikely but safe).
    this.rowHeight = h > 0 ? h : 28;
    return this.rowHeight;
  }

  private resetRowHeights(): void {
    this.rowHeight = 0;
    this.rowHeights.clear();
    this.shapeHeights.clear();
    this.rowOffsetsCache = null;
  }

  /** What decides a row's height: the folder line, warning lines and the marks beside the name. */
  private rowShape(row: LibraryRow): string {
    const vp = row.vp;
    return [
      this.collidingNames.has(row.displayTitle.toLocaleLowerCase()) ? "c" : "",
      vp.identityConflict || vp.featureIdentityConflict ? "i" : "",
      vp.staleProduct ? "s" : "",
      row.secondaryTitle ? "t" : "",
      row.isPrivate ? "p" : "",
      vp.hasSequence ? "" : "n",
    ].join("");
  }

  /** A row's height: its own once rendered, else that of a real row of its shape, rendered once and removed. */
  private heightOf(row: LibraryRow): number {
    const own = this.rowHeights.get(row.vp.path);
    if (own !== undefined) return own;
    const shape = this.rowShape(row);
    let h = this.shapeHeights.get(shape);
    if (h === undefined) {
      const tr = this.appendDataRow(this.tableBody, row);
      h = tr.getBoundingClientRect().height;
      tr.remove();
      if (!(h > 0)) h = this.measureRowHeight();
      this.shapeHeights.set(shape, h);
    }
    return h;
  }

  /** Top of every row in content pixels; the last entry is the total height. */
  private rowOffsets(): number[] {
    const width = this.tableWrap?.clientWidth ?? 0;
    if (width !== this.heightsWidth) {
      this.resetRowHeights();
      this.heightsWidth = width;
    }
    if (this.rowOffsetsCache?.rows === this.filteredRows && this.rowOffsetsCache.offsets.length === this.filteredRows.length + 1) {
      return this.rowOffsetsCache.offsets;
    }
    const offsets = new Array<number>(this.filteredRows.length + 1);
    const index = new Map<string, number>();
    offsets[0] = 0;
    for (let k = 0; k < this.filteredRows.length; k++) {
      offsets[k + 1] = offsets[k] + this.heightOf(this.filteredRows[k]);
      if (!index.has(this.filteredRows[k].vp.path)) index.set(this.filteredRows[k].vp.path, k);
    }
    this.rowOffsetsCache = { rows: this.filteredRows, offsets, index };
    return offsets;
  }

  /** Index of the row that covers content offset `y`. */
  private static rowIndexAt(offsets: readonly number[], y: number): number {
    let lo = 0;
    let hi = offsets.length - 2;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (offsets[mid] <= y) lo = mid;
      else hi = mid - 1;
    }
    return Math.max(0, lo);
  }

  /**
   * Register the scroll listener on `tableWrap` exactly once.
   * Throttles re-renders via requestAnimationFrame.
   */
  private ensureScrollListener(): void {
    if (this.scrollListenerAdded) return;
    this.scrollListenerAdded = true;

    this.tableWrap.addEventListener("scroll", () => {
      if (this.rafPending) return;
      this.rafPending = true;
      this.scrollRafId = requestAnimationFrame(() => {
        this.scrollRafId = 0;
        this.rafPending = false;
        // A list filtered down to the threshold or fewer is fully rendered: a
        // frame queued before the filter must not window it again.
        if (!this.tableWrap?.isConnected || this.filteredRows.length <= PlasmidLibraryModal.VIRTUAL_THRESHOLD) return;
        if (Math.abs(this.tableWrap.scrollTop - this.renderedScrollTop) < 1) return;
        this.renderWindow(this.tableWrap.scrollTop, true);
      });
    }, { passive: true });
  }

  /**
   * The first rendered row the reader can see (below the sticky header, above the bottom edge) and its top within
   * the table body, read from the DOM before a rebuild. None after a jump into a spacer: the jump's own position holds.
   */
  private viewportAnchor(): { path: string; offset: number } | null {
    const box = this.tableWrap.getBoundingClientRect();
    const top = Math.max(box.top, this.tableWrap.querySelector("thead")?.getBoundingClientRect().bottom ?? box.top);
    const bottom = box.top + (this.tableWrap.clientHeight || box.height || 400);
    const bodyTop = this.tableBody.getBoundingClientRect().top;
    for (const tr of Array.from(this.tableBody.querySelectorAll<HTMLTableRowElement>("tr.molbio-library-row[data-path]"))) {
      const r = tr.getBoundingClientRect();
      if (r.top >= bottom) break;
      if (r.height > 0 && r.bottom > top) return { path: tr.dataset.path ?? "", offset: r.top - bodyTop };
    }
    return null;
  }

  /**
   * Re-render the tbody to show only the window of rows visible at `scrollTop`
   * plus a buffer on each side, with spacer rows above and below to preserve
   * the correct scroll height.
   */
  private renderWindow(scrollTop: number, keepAnchor = false): void {
    // The window rebuild replaces every row element; hand keyboard focus to
    // the replacement row so arrow-key scrolling past the window keeps going.
    const focusedPath   = this.rowPathWithFocus();
    // On a scroll, the row at the top of the viewport stays where the reader
    // sees it, whatever the heights did since the last render (a row measured
    // for the first time, a width change).
    const anchor        = keepAnchor ? this.viewportAnchor() : null;
    const offsets       = this.rowOffsets();
    const anchorIdx     = anchor ? (this.rowOffsetsCache?.index.get(anchor.path) ?? -1) : -1;
    const at            = anchorIdx >= 0 ? Math.max(0, scrollTop + offsets[anchorIdx] - anchor!.offset) : scrollTop;
    const viewportH     = this.tableWrap.clientHeight || 400;
    const total         = this.filteredRows.length;
    const buffer        = PlasmidLibraryModal.BUFFER;

    const firstVisible  = PlasmidLibraryModal.rowIndexAt(offsets, at);
    const lastVisible   = PlasmidLibraryModal.rowIndexAt(offsets, at + viewportH) + 1;
    const startIdx      = Math.max(0, firstVisible - buffer);
    const endIdx        = Math.min(total, lastVisible + buffer);

    this.tableBody.empty();

    // Top spacer — `height` on <tr> is not a standard CSS property. Put it on
    // the <td> instead so a future Electron/Chromium update can't break
    // virtualization.
    const topSpacer     = this.tableBody.createEl("tr", { cls: "molbio-library-spacer-top" });
    // Spacers only carry height; one cell avoids phantom fixed-layout columns.
    const topTd         = topSpacer.createEl("td");
    topTd.style.height = `${offsets[startIdx]}px`;

    // Visible rows
    const rendered: HTMLTableRowElement[] = [];
    for (let k = startIdx; k < endIdx; k++) {
      rendered.push(this.appendDataRow(this.tableBody, this.filteredRows[k]));
    }

    // Bottom spacer
    const botSpacer     = this.tableBody.createEl("tr", { cls: "molbio-library-spacer-bot" });
    const botTd         = botSpacer.createEl("td");
    botTd.style.height = `${offsets[total] - offsets[endIdx]}px`;

    // Keep each rendered row's real height; a row that differs from its
    // shape's height moves every row below it, so the anchor is read again.
    let shiftAbove = 0;
    rendered.forEach((tr, i) => {
      const k = startIdx + i;
      const h = tr.getBoundingClientRect().height;
      const was = offsets[k + 1] - offsets[k];
      if (!(h > 0) || Math.abs(h - was) < 0.5) return;
      this.rowHeights.set(this.filteredRows[k].vp.path, h);
      this.rowOffsetsCache = null;
      if (k < (anchorIdx >= 0 ? anchorIdx : firstVisible)) shiftAbove += h - was;
    });
    // An anchored row is put back exactly where it was read, sub-pixel row snapping included.
    const anchorTr = anchorIdx >= startIdx && anchorIdx < endIdx ? rendered[anchorIdx - startIdx] : null;
    const target = anchorTr
      ? scrollTop + anchorTr.getBoundingClientRect().top - this.tableBody.getBoundingClientRect().top - anchor!.offset
      : at + shiftAbove;
    if (Math.abs(target - scrollTop) >= 0.5) this.tableWrap.scrollTop = target;
    this.renderedScrollTop = this.tableWrap.scrollTop;
    if (focusedPath) this.findRenderedRow(focusedPath)?.focus({ preventScroll: true });
    this.syncRowTabStops();
    this.syncSelectionState();
  }

  private async openPlasmid(vp: VaultPlasmid, evt?: MouseEvent | KeyboardEvent): Promise<void> {
    await this.openInWorkbench(vp, "sequence", opensInNewWorkbenchTab(evt));
  }

  private fileForPath(path: string): TFile | null {
    const file = this.app.vault.getAbstractFileByPath(path);
    return file instanceof TFile ? file : null;
  }

  private fileForRow(path: string): TFile | null {
    const indexed = this.indexedEntrySnapshots.get(path);
    const file = this.fileForPath(path);
    return !indexed || indexed.file === file ? file : null;
  }

  private async openInWorkbench(vp: VaultPlasmid, tab: WorkbenchTab, newTab = false): Promise<void> {
    const file = this.fileForRow(vp.path);
    if (!file) {
      notify.warn(`File not found: ${vp.path}.`);
      return;
    }
    try {
      await openMolecularWorkbenchFile(this.app, file, tab, undefined, newTab);
      this.restoreRowFocusOnReturn = this.isEmbeddedPageSurface;
      this.close();
    } catch (error) {
      notify.error(`Open ${vp.name} in the molecular workbench`, error);
    }
  }

  /** Mark the row as the one last opened, then open its workbench. */
  private activateRow(row: LibraryRow, evt?: MouseEvent | KeyboardEvent): void {
    const session = this.captureModalSession();
    // Take this open's place in the one-tab order before the paint wait, so a
    // command or another open requested meanwhile is ordered after this click
    // and, being later, wins the tab.
    const place = holdOneTabWorkbenchPlace(this.app, opensInNewWorkbenchTab(evt));
    this.activationPlace = place;
    this.activeRowPath = row.vp.path;
    this.focusedRowPath = row.vp.path;
    this.tableBody?.querySelectorAll<HTMLTableRowElement>("tr.molbio-library-row[data-path]").forEach((tr) => {
      tr.toggleClass("is-active", tr.dataset.path === this.activeRowPath);
    });
    this.syncRowTabStops();
    void afterFirstPaint().then(() => {
      if (!this.isModalSessionCurrent(session) || !this.contentEl.isConnected || this.activeRowPath !== row.vp.path
        || this.activationPlace !== place) return;
      // A later Workbench request took the one tab, so this click opens
      // nothing. The library still closes, as the click asked, so it does not
      // cover the tab that request opened.
      if (place?.isSuperseded()) {
        this.close();
        return;
      }
      void this.openPlasmid(row.vp, evt);
    });
  }

  /**
   * MolBio actions added to Obsidian's file menu. They join the menu's "open"
   * and "action" sections, next to the items Obsidian and other plugins add
   * through the `file-menu` event.
   */
  private addRowMenuItems(menu: Menu, row: LibraryRow): void {
    const path = row.vp.path;
    menu.addItem((item) => item
      .setTitle("Open in molecular workbench")
      .setIcon("dna")
      .setSection("open")
      .onClick(() => void this.openInWorkbench(row.vp, "sequence")));
    menu.addItem((item) => item
      .setTitle("Open map")
      .setIcon("circle-dot")
      .setSection("open")
      .onClick(() => void this.openInWorkbench(row.vp, "map")));
    const selected = this.selectedPaths.has(path);
    menu.addItem((item) => item
      .setTitle(selected ? "Deselect" : "Select")
      .setIcon(selected ? "square" : "check-square")
      .setSection("action")
      .onClick(() => this.toggleRowSelection(path)));
    const count = selected ? this.visibleSelectionRows().length : 0;
    if (count > 1) {
      menu.addItem((item) => item
        .setTitle(`Copy ${count} selected paths`)
        .setIcon("copy")
        .setSection("action")
        .onClick(() => this.copySelectedPaths()));
    }
  }

  private toggleRowSelection(path: string): void {
    if (this.selectedPaths.has(path)) {
      this.selectedPaths.delete(path);
    } else {
      this.selectedPaths.add(path);
    }
    this.syncSelectionState();
  }

  /**
   * Row keyboard model. Enter opens (Cmd/Ctrl+Enter in a new tab), Space
   * toggles the row's checkbox, Up/Down/Home/End move focus between rows, and
   * the context-menu key or Shift+F10 opens the file menu.
   */
  private onRowKeydown(evt: KeyboardEvent, tr: HTMLTableRowElement, row: LibraryRow): void {
    // Keys pressed on the checkbox or Open button stay with those controls.
    if (evt.target !== tr) return;
    switch (evt.key) {
      case "Enter":
        this.activateRow(row, evt);
        break;
      case " ":
        this.toggleRowSelection(row.vp.path);
        break;
      case "ArrowDown":
        this.moveRowFocus(row.vp.path, 1);
        break;
      case "ArrowUp":
        this.moveRowFocus(row.vp.path, -1);
        break;
      case "Home":
        this.focusRowAt(0);
        break;
      case "End":
        this.focusRowAt(this.filteredRows.length - 1);
        break;
      case "ContextMenu":
        this.showRowMenuFromKeyboard(tr, row);
        break;
      case "F10":
        if (!evt.shiftKey) return;
        this.showRowMenuFromKeyboard(tr, row);
        break;
      default:
        return;
    }
    evt.preventDefault();
  }

  private showRowMenuFromKeyboard(tr: HTMLTableRowElement, row: LibraryRow): void {
    const file = this.fileForPath(row.vp.path);
    if (!file) return;
    const rect = tr.getBoundingClientRect();
    const view = tr.ownerDocument.defaultView ?? window;
    const anchor = new view.MouseEvent("contextmenu", { clientX: rect.left + 24, clientY: rect.bottom });
    showFileMenu(this.app, file, anchor, {
      source: LIBRARY_ROW_SOURCE,
      extendMenu: (menu) => this.addRowMenuItems(menu, row),
    });
  }

  private moveRowFocus(path: string, delta: number): void {
    const index = this.filteredRows.findIndex((row) => row.vp.path === path);
    if (index < 0) return;
    this.focusRowAt(index + delta);
  }

  /** Focus the visible row at `index`, rendering its window first when the table is virtualized. */
  private focusRowAt(index: number): void {
    const total = this.filteredRows.length;
    if (total === 0 || !this.tableBody) return;
    const target = this.filteredRows[Math.max(0, Math.min(total - 1, index))];
    let tr = this.findRenderedRow(target.vp.path);
    if (!tr && this.materializedRows.length === 0 && this.tableWrap) {
      const offsets = this.rowOffsets();
      const viewportH = this.tableWrap.clientHeight || 400;
      const top = Math.max(0, offsets[this.filteredRows.indexOf(target)] - viewportH / 2);
      this.tableWrap.scrollTop = top;
      this.renderWindow(top);
      tr = this.findRenderedRow(target.vp.path);
    }
    if (!tr) return;
    this.focusedRowPath = target.vp.path;
    this.syncRowTabStops();
    tr.focus({ preventScroll: true });
    tr.scrollIntoView?.({ block: "nearest" });
  }

  private findRenderedRow(path: string): HTMLTableRowElement | null {
    if (!this.tableBody) return null;
    for (const tr of Array.from(this.tableBody.querySelectorAll<HTMLTableRowElement>("tr.molbio-library-row[data-path]"))) {
      if (tr.dataset.path === path && tr.style.display !== "none") return tr;
    }
    return null;
  }

  private rowPathWithFocus(): string | null {
    const body = this.tableBody;
    if (!body) return null;
    const active = body.ownerDocument.activeElement;
    if (!active || !body.contains(active)) return null;
    return active.closest<HTMLElement>("tr.molbio-library-row[data-path]")?.dataset.path ?? null;
  }

  private setRowTabStop(path: string): void {
    if (this.focusedRowPath === path) return;
    this.focusedRowPath = path;
    this.syncRowTabStops();
  }

  /** Exactly one visible row is in the tab order: the focused one, else the first. */
  private syncRowTabStops(): void {
    if (!this.tableBody) return;
    const rows = Array.from(this.tableBody.querySelectorAll<HTMLTableRowElement>("tr.molbio-library-row[data-path]"));
    const visible = rows.filter((tr) => tr.style.display !== "none");
    const stop = visible.find((tr) => tr.dataset.path === this.focusedRowPath) ?? visible[0] ?? null;
    for (const tr of rows) tr.tabIndex = tr === stop ? 0 : -1;
  }
}
