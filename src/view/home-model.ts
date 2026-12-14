/**
 * home-model.ts — pure data logic for the MolBio Home front door.
 *
 * Deliberately free of any `obsidian` import so it can be unit-tested under
 * `node --experimental-strip-types` (the view itself, home-view.ts, imports
 * obsidian and is only covered by source-text assertions). Keep this module
 * pure: classification + formatting only, no DOM, no app access.
 */

export type HomeEntityKind = "plasmid" | "protein" | "primer" | "project" | "report" | "entry" | "other";
// @ts-expect-error TS5097 -- test-runtime-compatible explicit TypeScript path.
import { classifyNotebookKind } from "../notebook-classify.ts";
// @ts-expect-error TS5097 -- test-runtime-compatible explicit TypeScript path.
import { isRepairStubFrontmatter } from "../notebook-repair-policy.ts";
// @ts-expect-error TS5097 -- test-runtime-compatible explicit TypeScript path.
import { isShareExportPath as isShareExportPathInScope } from "../vault-scope.ts";

/**
 * Counted kind for a note. This is exactly the Notebook's classifier result,
 * so Home's header counts match the Notebook tabs they open: a note the
 * Notebook files under Reports is a report on Home too, whatever its `type`.
 */
export function homeKindForNote(frontmatter: Record<string, unknown> | null | undefined, content = ""): HomeEntityKind | null {
  return countedHomeKind(classifyNotebookKind({ frontmatter, content }));
}

function countedHomeKind(kind: ReturnType<typeof classifyNotebookKind>): HomeEntityKind | null {
  if (kind === "primer-library") return "primer";
  if (kind === "operation-report") return "report";
  return kind === "plasmid" || kind === "protein" || kind === "project" ? kind : null;
}

/**
 * Kind for the Continue list, which shows every MolBio note rather than only
 * the counted kinds. Counted kinds come from `homeKindForNote` unchanged, so
 * the header counts still match Notebook Home. A note that is none of those
 * but carries MolBio notebook frontmatter (a `molbio-research-kind`, or a
 * `molbio-*` type such as `molbio-notebook` or `molbio-experiment`) is an
 * entry. Sidecars, inventory records, traces, canvases, and repair stubs stay
 * out.
 */
export function homeRecentKindForNote(frontmatter: Record<string, unknown> | null | undefined, content = ""): HomeEntityKind | null {
  const classified = classifyNotebookKind({ frontmatter, content });
  const counted = countedHomeKind(classified);
  if (counted !== null) return counted;
  if (!frontmatter || isRepairStubFrontmatter(frontmatter)) return null;
  const type = typeof frontmatter.type === "string" ? frontmatter.type.trim().toLowerCase() : "";
  if (HIDDEN_TYPES.has(type)) return null;
  if (!["other", "experiment", "protocol", "article", "artifact", "dataset", "eln-sync", "material", "result", "sample"].includes(classified)) return null;
  const researchKind = frontmatter["molbio-research-kind"];
  if (typeof researchKind === "string" && researchKind.trim()) return "entry";
  if (typeof frontmatter["molbio-kind"] === "string" && frontmatter["molbio-kind"].trim()) return "entry";
  return type.startsWith("molbio-") ? "entry" : null;
}

/**
 * The main plasmid workflows, one click from Home and Welcome. Each opens the
 * plasmid in the Workbench, then runs the same command the Workbench, the
 * Cloning tab and the palette run, under the same name.
 */
export const HOME_PLASMID_WORKFLOWS: ReadonlyArray<{ commandId: string; label: string; icon: string }> = [
  { commandId: "simulate-digest", label: "Restriction digest", icon: "scissors-line-dashed" },
  { commandId: "design-primers", label: "Design primers", icon: "test-tubes" },
  { commandId: "simulate-pcr", label: "PCR", icon: "flask-conical" },
  { commandId: "gibson-assembly", label: "Gibson assembly", icon: "combine" },
  { commandId: "golden-gate-assembly", label: "Golden Gate", icon: "shapes" },
  { commandId: "import-ab1", label: "Sanger trace", icon: "scan-line" },
  { commandId: "open-msa-builder", label: "Align Sanger traces", icon: "audio-waveform" },
  { commandId: "align-sequences", label: "Pairwise alignment", icon: "git-compare" },
  { commandId: "multi-sequence-alignment", label: "Align sequences", icon: "list-tree" },
  { commandId: "export-ro-crate-package", label: "Share project package", icon: "share-2" },
];

/** Internal sidecar `type`s — never surfaced on Home as entries or by bare type. */
export const HIDDEN_TYPES: ReadonlySet<string> = new Set<string>([
  "molbio-provenance",
  "molbio-alignment",
]);

/**
 * Classify a single frontmatter `type` value into a Home bucket.
 * Returns null for missing/internal types (so the caller skips the note).
 */
export function homeKindForType(type: string | null | undefined): HomeEntityKind | null {
  if (typeof type !== "string" || type.length === 0) return null;
  if (HIDDEN_TYPES.has(type)) return null;
  return homeKindForNote({ type }) ?? "other";
}

/**
 * Lucide icon name for a Home entity kind. Used by Continue rows (and
 * chips) so a recent construct reads as an intentional, typed entity rather
 * than a placeholder dot. `dna` matches the Molecular Workbench's own plasmid
 * entity glyph, so the same construct wears the same mark on Home and in the
 * workbench title.
 */
export const ICON_BY_KIND: Record<HomeEntityKind, string> = {
  plasmid: "dna",
  protein: "hexagon",
  primer: "ruler",
  project: "folder",
  report: "file-text",
  // Same glyph as the Start row's New entry button: one mark per kind.
  entry: "notebook-pen",
  other: "file",
};

/** Pick the glyph for a Home entity kind (falls back to a generic file icon). */
export function homeIconForKind(kind: HomeEntityKind): string {
  return ICON_BY_KIND[kind] ?? "file";
}

const LABEL_BY_KIND: Record<HomeEntityKind, string> = {
  plasmid: "Plasmid",
  protein: "Protein",
  primer: "Primer",
  project: "Project",
  report: "Report",
  entry: "Entry",
  other: "Note",
};

/** Singular, sentence-case name of a Home entity kind (glyph tooltip, screen readers). */
export function homeKindLabel(kind: HomeEntityKind): string {
  return LABEL_BY_KIND[kind] ?? "Note";
}

/** Kinds the Continue list shows. `other` is a type Home cannot name, so it stays out. */
export function isContinueKind(kind: HomeEntityKind): boolean {
  return kind !== "other";
}

/** Rows shown in Continue before "Show all in Notebook". */
export const HOME_CONTINUE_LIMIT = 8;

export function homeOpenedRank(openedPaths: readonly string[]): (path?: string) => number {
  const openedRank = new Map<string, number>();
  openedPaths.forEach((path, index) => { if (!openedRank.has(path)) openedRank.set(path, index); });
  return (path) => (path === undefined ? undefined : openedRank.get(path)) ?? Number.POSITIVE_INFINITY;
}

/**
 * Rows for Continue: notes the user opened most recently come first, in the
 * order of `openedPaths` (newest first, e.g. open tabs by last use, then
 * `workspace.getLastOpenFiles()`), then every other row newest-modified first.
 */
export function homeContinueRows<T extends { kind: HomeEntityKind; mtime: number; path?: string }>(
  rows: readonly T[],
  limit = HOME_CONTINUE_LIMIT,
  openedPaths: readonly string[] = [],
): T[] {
  const rank = homeOpenedRank(openedPaths);
  return rows
    .filter((row) => isContinueKind(row.kind))
    .sort((a, b) => rank(a.path) - rank(b.path) || b.mtime - a.mtime)
    .slice(0, Math.max(0, limit));
}

/** One Continue line: a note, or a run of reports folded into one line. */
export type HomeContinueEntry<T> = { type: "row"; row: T } | { type: "reports"; rows: T[] };

/**
 * Fold each run of two or more adjacent reports into one entry, so a batch of
 * generated reports takes one line instead of crowding out notes. A report
 * the user opened (`keepOpen`) stays its own line. Stops at `limit` entries.
 */
export function homeContinueEntries<T extends { kind: HomeEntityKind }>(
  ranked: readonly T[],
  limit = HOME_CONTINUE_LIMIT,
  keepOpen: (row: T) => boolean = () => false,
): Array<HomeContinueEntry<T>> {
  const entries: Array<HomeContinueEntry<T>> = [];
  const foldable = (row: T | undefined): row is T => row !== undefined && row.kind === "report" && !keepOpen(row);
  for (let i = 0; i < ranked.length && entries.length < limit; i++) {
    const row = ranked[i];
    if (foldable(row) && foldable(ranked[i + 1])) {
      const run: T[] = [row];
      while (foldable(ranked[i + 1])) run.push(ranked[++i]);
      entries.push({ type: "reports", rows: run });
    } else {
      entries.push({ type: "row", row });
    }
  }
  return entries;
}

/** Rows the entries cover, so the caller knows whether "Show all" has more. */
export function homeContinueEntryRowCount<T>(entries: ReadonlyArray<HomeContinueEntry<T>>): number {
  return entries.reduce((sum, entry) => sum + (entry.type === "row" ? 1 : entry.rows.length), 0);
}

/**
 * File names that say nothing about the note ("Project.md", "index.md").
 * Rows for these take their folder's name instead.
 */
const GENERIC_NOTE_NAMES: ReadonlySet<string> = new Set<string>([
  "project", "project overview", "index", "readme", "overview", "notes", "note", "home", "main", "summary", "untitled",
]);

/** Title for a Home row: the file name, or the parent folder's name when the file name is generic. */
export function homeRowTitle(basename: string, parentPath: string | null | undefined): string {
  const key = basename.trim().toLowerCase().replace(/\s+\d+$/, "");
  if (!GENERIC_NOTE_NAMES.has(key)) return basename;
  const folder = (parentPath ?? "").replace(/^\/+|\/+$/g, "");
  const name = folder.slice(folder.lastIndexOf("/") + 1);
  return name.length > 0 ? name : basename;
}

export function isShareExportPath(path: string): boolean {
  return isShareExportPathInScope(path);
}

/** Primers saved in a primer library note's `primers:` frontmatter list; null when it has no list. */
export function primerCountFromFrontmatter(frontmatter: Record<string, unknown> | null | undefined): number | null {
  const list = frontmatter?.primers;
  if (!Array.isArray(list)) return null;
  return list.filter((item) => {
    if (!item || typeof item !== "object") return false;
    const { name, sequence } = item as Record<string, unknown>;
    return typeof name === "string" && name.trim().length > 0 && typeof sequence === "string" && sequence.trim().length > 0;
  }).length;
}

/** Titles that occur more than once, so those rows can show their folder. */
export function repeatedTitles(titles: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const title of titles) {
    if (seen.has(title)) repeated.add(title);
    else seen.add(title);
  }
  return repeated;
}

/** Newest first; settings never retain unbounded or repeated paths. */
export function recentHomePaths(paths: readonly string[], limit = 50): string[] {
  return [...new Set(paths.filter((path) => typeof path === "string" && /\.md$/i.test(path)))].slice(0, limit);
}

export function updateRecentHomePaths(
  paths: readonly string[],
  change: { type: "rename"; oldPath: string; newPath: string; descendants: boolean }
    | { type: "delete"; path: string; descendants: boolean }
    | { type: "batch"; changes: readonly (
      | { type: "rename"; oldPath: string; newPath: string; descendants: boolean }
      | { type: "delete"; path: string; descendants: boolean }
    )[] },
): string[] {
  if (change.type === "batch") {
    return change.changes.reduce((current, item) => updateRecentHomePaths(current, item), [...paths]);
  }
  const matches = (path: string, target: string, descendants: boolean) =>
    path === target || (descendants && path.startsWith(`${target}/`));
  return recentHomePaths(paths.flatMap((path) => {
    if (change.type === "delete") return matches(path, change.path, change.descendants) ? [] : [path];
    return matches(path, change.oldPath, change.descendants)
      ? [change.newPath + path.slice(change.oldPath.length)] : [path];
  }));
}

/** Folder shown under a repeated name: the parent path, or "Vault root". */
export function homeFolderLabel(parentPath: string | null | undefined): string {
  const path = (parentPath ?? "").replace(/^\/+|\/+$/g, "");
  return path.length > 0 ? path : "Vault root";
}

/**
 * The fewest trailing folders that tell a note apart from the others with its
 * file name: "Project A/pET28a.md" beside "Project B/pET28a.md" is "Project A".
 * The root has an empty prefix, so joining it with "/name" cannot mimic a folder.
 */
export function distinguishingFolder(path: string, otherPaths: readonly string[]): string {
  const folders = (value: string): string[] => value.split("/").slice(0, -1);
  const mine = folders(path);
  const others = otherPaths.map(folders);
  for (let depth = 1; depth <= mine.length; depth++) {
    const tail = mine.slice(-depth).join("/");
    if (others.every((other) => other.slice(-depth).join("/") !== tail)) return tail;
  }
  return mine.join("/");
}

/**
 * A display name several notes share gets the file name, or the folder
 * when the file name is the same too, so "pUC19" never names two notes.
 */
export function disambiguatedTitle(
  title: string,
  basename: string,
  parentPath: string | null | undefined,
  repeated: ReadonlySet<string>,
): string {
  if (!repeated.has(title)) return title;
  return basename !== title ? `${title} (${basename})` : `${title} (${homeFolderLabel(parentPath)})`;
}

/**
 * Shorten a folder path from the middle so both ends stay readable:
 * "MolBio Notebook/Projects/aph/run-2" -> "MolBio Notebook/…/aph/run-2".
 * Keeps the first segment and as many trailing segments as fit in
 * `maxChars`; a single segment longer than the budget is cut in its middle.
 */
export function middleTruncatePath(path: string, maxChars = 44): string {
  const budget = Math.max(8, Math.floor(maxChars));
  if (path.length <= budget) return path;
  const segments = path.split("/").filter((segment) => segment.length > 0);
  if (segments.length >= 3) {
    const head = segments[0];
    const tail: string[] = [];
    for (let i = segments.length - 1; i > 0; i--) {
      const candidate = [segments[i], ...tail];
      if (head.length + 3 + candidate.join("/").length > budget) break;
      tail.unshift(segments[i]);
    }
    if (tail.length > 0) return `${head}/…/${tail.join("/")}`;
  }
  const keep = budget - 1;
  const front = Math.ceil(keep / 2);
  const back = keep - front;
  return `${path.slice(0, front)}…${path.slice(path.length - back)}`;
}

/**
 * Format a base-pair count with thousands separators, e.g. 2686 -> "2,686 bp".
 * Returns "" for missing/zero/non-finite input so callers can skip the chip.
 */
export function formatBp(length: number | null | undefined): string {
  if (typeof length !== "number" || !Number.isFinite(length) || length <= 0) return "";
  const n = Math.round(length);
  return `${n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",")} bp`;
}

/** Length with the unit for the kind: residues ("240 aa") for proteins, base pairs otherwise. */
export function formatHomeLength(length: number | null | undefined, kind: HomeEntityKind): string {
  const bp = formatBp(length);
  return kind === "protein" && bp ? `${bp.slice(0, -3)} aa` : bp;
}

/** Compact relative-time label (e.g., "3h ago"). `nowMs` is injected for testability. */
export function formatHomeRelTime(mtimeMs: number, nowMs: number): string {
  const diff = Math.max(0, nowMs - mtimeMs);
  const min = Math.floor(diff / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day}d ago`;
  const mo = Math.floor(day / 30);
  if (mo < 12) return `${mo}mo ago`;
  return `${Math.floor(mo / 12)}y ago`;
}
