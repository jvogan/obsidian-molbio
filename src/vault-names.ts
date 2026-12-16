import type { App, TAbstractFile } from "obsidian";
// @ts-expect-error TS5097 -- test-runtime-compatible explicit TypeScript path.
import { isAgentLedgerPath } from "./agent-write-ledger.ts";
// @ts-expect-error TS5097 -- test-runtime-compatible explicit TypeScript path.
import { generatedFolder, isGeneratedFolderPath } from "./molbio-folders.ts";

/** Blank setting follows the source note, except bundled samples. */
export function generatedOutputFolder(app: App, sourcePath?: string): string {
  const registry = (app as App & { plugins?: { plugins?: Record<string, { settings?: { defaultOutputFolder?: string } }> } }).plugins?.plugins;
  const plugin = registry?.molbio ?? registry?.["obsidian-molbio"];
  const configured = plugin?.settings?.defaultOutputFolder?.trim();
  if (configured) return sanitizeFolderPath(configured);
  const parent = sourcePath?.split("/").slice(0, -1).join("/") ?? "";
  return isGeneratedFolderPath(parent, "Samples", true) ? "Plasmids" : parent;
}

export function configuredImportFolder(app: App): string {
  return configuredFolder(app, "defaultImportFolder", "");
}

export function configuredReportFolder(app: App): string {
  return configuredFolder(app, "defaultReportFolder", generatedFolder(app, "Reports"));
}

function configuredFolder(app: App, key: "defaultImportFolder" | "defaultReportFolder", fallback: string): string {
  const registry = (app as App & { plugins?: { plugins?: Record<string, { settings?: Record<string, unknown> }> } }).plugins?.plugins;
  const value = registry?.molbio?.settings?.[key] ?? registry?.["obsidian-molbio"]?.settings?.[key];
  return typeof value === "string" && value.trim() ? sanitizeFolderPath(value) : fallback;
}

// Keep the identity returned by createFolder for the lifetime of each save.
// A folder that reappears at the same path belongs to a different writer.
const createdFolderOwners = new WeakMap<readonly string[], Map<string, TAbstractFile | null>>();

export async function removeEmptyGeneratedOutputFolders(app: App, created: readonly string[]): Promise<void> {
  const owners = createdFolderOwners.get(created);
  if (!owners) return;
  for (const name of [...created].reverse()) {
    const entry = app.vault.getAbstractFileByPath(name);
    if (!entry || entry.path !== name || owners.get(name) !== entry) continue;
    if (!("children" in entry) || !Array.isArray(entry.children) || entry.children.length) continue;
    // The index can lag filesystem changes, especially during sync.
    if (app.vault.adapter?.list) {
      const contents = await app.vault.adapter.list(name);
      if (contents.files.length || contents.folders.length) continue;
    }
    if (app.vault.getAbstractFileByPath(name) !== entry || entry.path !== name || entry.children.length) continue;
    await app.vault.delete(entry, false);
  }
}

export async function ensureGeneratedOutputFolder(app: App, folder: string, isCurrent?: () => boolean, created: string[] = []): Promise<boolean> {
  // Lightweight vault stubs may model file writes without folder operations.
  if (!folder.trim() || typeof app.vault.createFolder !== "function") return isCurrent?.() ?? true;
  let path = "";
  for (const segment of sanitizeFolderPath(folder).split("/").filter(Boolean)) {
    if (isCurrent && !isCurrent()) {
      await removeEmptyGeneratedOutputFolders(app, created);
      return false;
    }
    path = path ? `${path}/${segment}` : segment;
    if (app.vault.getAbstractFileByPath(path)) continue;
    const folderEntry = await app.vault.createFolder(path);
    let owners = createdFolderOwners.get(created);
    if (!owners) {
      owners = new Map<string, TAbstractFile | null>();
      createdFolderOwners.set(created, owners);
    }
    owners.set(path, folderEntry ?? app.vault.getAbstractFileByPath(path));
    created.push(path);
    if (isCurrent && !isCurrent()) {
      await removeEmptyGeneratedOutputFolders(app, created);
      return false;
    }
  }
  return true;
}

export interface GeneratedOutputNameOptions {
  fallback?: string;
  extension?: string;
  folder?: string;
  displayMax?: number;
  fileStemMax?: number;
  preserveGeneratedPrefix?: boolean;
  preserveLeadingUnderscores?: boolean;
}

export interface GeneratedOutputName {
  displayName: string;
  fileStem: string;
  filePath: string;
  provenanceName: string;
  truncated: boolean;
}

const DEFAULT_DISPLAY_MAX = 42;
const DEFAULT_FILE_STEM_MAX = 64;
const RESERVED_WINDOWS_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export function compactDisplayName(
  raw: string,
  fallback = "MolBio output",
  maxLength = DEFAULT_DISPLAY_MAX,
): string {
  const normalized = normalizeNameText(raw) || fallback;
  return truncateMiddle(normalized, Math.max(12, maxLength));
}

export function sanitizeVaultSegment(
  raw: string,
  fallback = "molbio-output",
  maxLength = DEFAULT_FILE_STEM_MAX,
): string {
  const normalized = normalizeNameText(raw)
    .replace(/[\\/:*?"<>|#^[\]]+/g, "_")
    .replace(/^[_ .-]+|[_ .-]+$/g, "");
  const safe = normalized && !RESERVED_WINDOWS_NAMES.test(normalized) ? normalized : fallback;
  const truncated = truncateEnd(safe, Math.max(12, maxLength)).replace(/^[_ .-]+|[_ .-]+$/g, "");
  return truncated && !RESERVED_WINDOWS_NAMES.test(truncated) ? truncated : fallback;
}

/** A slash in a "Save as" name makes a folder under the vault root. A path that would leave the vault (a `..` or empty segment) stays one flat name in the import folder. */
export function importNotePath(app: App, raw: string, fallback: string): { folder: string; safe: string; path: string } {
  const parts = raw.split("/");
  const leaf = parts.pop()!;
  const nested = parts.length > 0 && parts.every((p) => p.trim() && !/^\.+$/.test(p.trim()));
  const folder = nested ? sanitizeFolderPath(parts.join("/")) : configuredImportFolder(app);
  const safe = sanitizeVaultSegment(nested ? leaf : raw, fallback);
  return { folder, safe, path: `${folder ? `${folder}/` : ""}${safe}.md` };
}

export function findUnusedVaultPath(app: App, desiredPath: string, suffix?: string, isReserved?: (path: string) => boolean): string {
  // The agent ledger's path counts as taken even before the ledger exists.
  const taken = (path: string) => isAgentLedgerPath(path, "ledger") || !!app.vault.getAbstractFileByPath(path) || isReserved?.(path);
  if (!taken(desiredPath)) return desiredPath;
  const dot = desiredPath.lastIndexOf(".");
  const ext = suffix && desiredPath.endsWith(suffix) ? suffix : dot > 0 ? desiredPath.slice(dot) : "";
  const stem = ext ? desiredPath.slice(0, -ext.length) : desiredPath;
  for (let i = 2; i < 10_000; i++) {
    const candidate = `${stem}-${i}${ext}`;
    if (!taken(candidate)) return candidate;
  }
  throw new Error(`Unable to find an unused vault path for ${desiredPath}`);
}

export function generatedOutputName(
  app: App,
  rawName: string,
  opts: GeneratedOutputNameOptions = {},
): GeneratedOutputName {
  const fallback = opts.fallback ?? "molbio-output";
  const extension = (opts.extension ?? "md").replace(/^\.+/, "") || "md";
  const provenanceName = normalizeNameText(rawName) || fallback;
  const outputName = opts.preserveGeneratedPrefix ? provenanceName : (stripGeneratedTestPrefix(provenanceName) || fallback);
  const displayName = compactDisplayName(outputName, fallback, opts.displayMax ?? DEFAULT_DISPLAY_MAX);
  const fileStem = opts.preserveLeadingUnderscores
    ? sanitizeVaultSegmentPreservingLeadingUnderscores(outputName, fallback, opts.fileStemMax ?? DEFAULT_FILE_STEM_MAX)
    : sanitizeVaultSegment(outputName, fallback, opts.fileStemMax ?? DEFAULT_FILE_STEM_MAX);
  const desired = `${opts.folder ? `${sanitizeFolderPath(opts.folder)}/` : ""}${fileStem}.${extension}`;
  const filePath = findUnusedVaultPath(app, desired);
  return {
    displayName,
    fileStem,
    filePath,
    provenanceName,
    truncated: displayName !== provenanceName || fileStem !== sanitizeVaultSegment(provenanceName, fallback, 10_000),
  };
}

export function outputIdentityName(naming: GeneratedOutputName): string {
  const pathStem = vaultPathStem(naming.filePath);
  const provenance = normalizeNameText(naming.provenanceName);

  // Sequence blocks resolve most reliably through the vault note basename.
  // If the created path had to be sanitized, truncated, stripped of a generated
  // fixture prefix, or de-duped with a suffix, use that actual basename as the
  // plasmid identity so the `sequence` block, `plasmid` block, H1, and file
  // title all point at the same note immediately after creation.
  if (pathStem && pathStem !== provenance) return pathStem;
  if (provenance) return provenance;
  return pathStem || normalizeNameText(naming.displayName) || naming.fileStem;
}

function vaultPathStem(path: string): string {
  const base = String(path ?? "").split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  return normalizeNameText(dot > 0 ? base.slice(0, dot) : base);
}

function sanitizeVaultSegmentPreservingLeadingUnderscores(
  raw: string,
  fallback: string,
  maxLength: number,
): string {
  const normalized = normalizeNameText(raw)
    .replace(/[\\/:*?"<>|#^[\]]+/g, "_")
    .replace(/[ .-]+$/g, "");
  const leading = normalized.match(/^_+/)?.[0] ?? "";
  const body = normalized
    .slice(leading.length)
    .replace(/[._-]{2,}/g, "_")
    .replace(/^[_ .-]+|[ .-]+$/g, "");
  const preserved = body ? `${leading}${body}` : "";
  const safe = preserved && !RESERVED_WINDOWS_NAMES.test(body) ? preserved : fallback;
  const truncated = truncateEnd(safe, Math.max(12, maxLength)).replace(/[ .-]+$/g, "");
  return truncated && !RESERVED_WINDOWS_NAMES.test(truncated) ? truncated : fallback;
}

function normalizeNameText(raw: string): string {
  return String(raw ?? "")
    .replace(/\s+/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim();
}

/**
 * The end of a name usually tells it apart (the second name in "A vs B", a
 * "-ligation" suffix, a version), so the end keeps most of the room. Each
 * cut moves to a nearby space so neither end shows half a word.
 */
function truncateMiddle(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  const marker = "…";
  const keep = Math.max(1, maxLength - marker.length);
  const snap = keep / 4;
  let tailStart = value.length - Math.ceil(keep * 0.62);
  const space = value.indexOf(" ", tailStart);
  if (space >= 0 && space + 1 < value.length && space - tailStart <= snap) tailStart = space + 1;
  const tail = value.slice(tailStart);
  let head = value.slice(0, keep - tail.length);
  const headSpace = head.lastIndexOf(" ");
  if (headSpace > 0 && head.length - headSpace <= snap) head = head.slice(0, headSpace + 1);
  return `${head}${marker}${tail}`;
}

function truncateEnd(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return value.slice(0, maxLength).replace(/[_ .-]+$/g, "");
}

function stripGeneratedTestPrefix(value: string): string {
  return value.trim().replace(/^_+(?=(?:fixture|test|write_check)(?:[_\s-]|$))/i, "");
}

/**
 * Sanitize a vault FOLDER path. Unlike `sanitizeVaultSegment` (which is meant
 * for filename stems), this preserves internal spaces - "MolBio Reports" must
 * round-trip as "MolBio Reports", NOT collapse to "MolBio_Reports". The
 * underscore variant was the source of a long-running folder split where the
 * write-path created `MolBio_Reports/` while the ensureFolder probe was
 * `MolBio Reports/`, leaving two parallel folders in the vault.
 *
 * Filters: cross-platform illegal characters (< > : " | ? * \\), control
 * chars, and Windows-reserved per-segment names. Collapses runs of internal
 * whitespace to a single space. Leading/trailing whitespace and dots are
 * trimmed per segment.
 */
export function sanitizeFolderPath(folder: string): string {
  return folder
    .split("/")
    .map((segment) => sanitizeFolderSegment(segment, "MolBio"))
    .filter(Boolean)
    .join("/");
}

function sanitizeFolderSegment(raw: string, fallback: string): string {
  const cleaned = String(raw ?? "")
    // Drop control chars so they cannot sneak into a folder name. Spaces stay
    // intact so "MolBio Reports" survives unchanged.
    .replace(/[\u0000-\u001f\u007f]/g, "")
    // Replace OS-illegal characters (Windows + path separators) with `_`.
    .replace(/[\\/:*?"<>|]/g, "_")
    // Collapse runs of whitespace to a single space.
    .replace(/\s+/g, " ")
    // Trim leading/trailing dots, spaces, and underscores per segment.
    .replace(/^[._\s]+|[._\s]+$/g, "");
  if (!cleaned) return fallback;
  if (RESERVED_WINDOWS_NAMES.test(cleaned)) return fallback;
  return cleaned;
}
