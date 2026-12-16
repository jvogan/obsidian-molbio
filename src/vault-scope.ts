// @ts-expect-error TS5097 -- test-runtime-compatible explicit TypeScript path.
import { isManagedExportPath } from "./notebook-export-root.ts";

/** A host can opt in to showing fixture notes alongside ordinary vault notes. */
export interface VaultScopeHost {
  readonly __molbioIncludeUiFixtures?: unknown;
}

const TEST_PREFIXES = ["__test_", "__fixture_", "fixture_ui_", "__write_check"];
const SHARE_EXPORT_FOLDER = /^(?:share|sharing|shared|export|exported)[-_ ].*\d{8}T\d{6,9}Z$/i;

/** True for a timestamped share/export copy folder. */
export function isShareExportPath(path: string): boolean {
  const segments = path.replace(/\\/g, "/").split("/");
  segments.pop();
  return segments.some((segment) => SHARE_EXPORT_FOLDER.test(segment));
}

/** True for legacy activity sidecar notes stored at the provenance root. */
export function isLegacyProvenanceSidecarPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/").replace(/^\/+/, "");
  const parts = normalized.split("/");
  return parts.length === 3
    && parts[0].toLowerCase() === "molbio"
    && parts[1].toLowerCase() === "provenance"
    && parts[2].toLowerCase().endsWith(".md");
}

/** Editable templates are source files, not research records. */
export function isNotebookTemplatePath(path: string, folder = "MolBio Templates"): boolean {
  const normalized = path.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
  const root = folder.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase();
  return normalized.startsWith("molbio templates/") || (!!root && normalized.startsWith(`${root}/`));
}

export function isDefaultScopePath(
  path: string,
  options: {
    includeExports?: boolean;
    includeUiFixtures?: boolean;
    excludeShareExports?: boolean;
    exportRoots?: ReadonlySet<string>;
    notebookTemplatesFolder?: string;
  } = {},
): boolean {
  const normalized = path.replace(/\\/g, "/");
  if (isLegacyProvenanceSidecarPath(normalized)) return false;
  if (isNotebookTemplatePath(normalized, options.notebookTemplatesFolder)) return false;
  if (options.excludeShareExports && isShareExportPath(normalized)) return false;
  const basename = normalized.slice(normalized.lastIndexOf("/") + 1);
  const isTest = TEST_PREFIXES.some((prefix) => basename.startsWith(prefix));
  if (isTest && !(options.includeUiFixtures && (basename.startsWith("__fixture_ui_") || basename.startsWith("fixture_ui_")))) return false;
  if (options.includeExports) return true;
  return !isExportedPath(normalized, options.exportRoots);
}

/** True when a path belongs to a managed or RO-Crate export package. */
export function isExportedPath(path: string, exportRoots?: ReadonlySet<string>): boolean {
  const normalized = path.replace(/\\/g, "/");
  if (isManagedExportPath(normalized)) return true;
  const identity = normalized.toLowerCase();
  for (const root of exportRoots ?? []) {
    const clean = root.replace(/\\/g, "/").replace(/\/$/, "");
    const cleanIdentity = clean.toLowerCase();
    if (identity === cleanIdentity || identity.startsWith(cleanIdentity + "/")) return true;
  }
  return false;
}

export function splitRowsByVaultScope<T extends { path: string }>(
  rows: readonly T[],
  options: { includeUiFixtures?: boolean; excludeShareExports?: boolean; exportRoots?: ReadonlySet<string> } = {},
): { defaultRows: T[]; exportRows: T[] } {
  const defaultRows: T[] = [];
  const exportRows: T[] = [];
  for (const row of rows) {
    if (isDefaultScopePath(row.path, options)) {
      defaultRows.push(row);
    } else if (isDefaultScopePath(row.path, { ...options, includeExports: true })) {
      exportRows.push(row);
    }
  }
  return { defaultRows, exportRows };
}

export function exportRootsFromPaths(paths: Iterable<string>): Set<string> {
  const roots = new Set<string>();
  for (const path of paths) {
    const normalized = path.replace(/\\/g, "/");
    if (normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase() !== "ro-crate-metadata.json") continue;
    const slash = normalized.lastIndexOf("/");
    // A marker at vault root does not identify a separate export folder.
    if (slash > 0) roots.add(normalized.slice(0, slash));
  }
  return roots;
}

interface VaultFileLister {
  vault?: {
    getFiles?: () => Array<{ path: string }>;
    getMarkdownFiles?: () => Array<{ path: string }>;
    getAbstractFileByPath?: (path: string) => { path: string } | null;
  } | null;
}

/**
 * Export-package roots (folders holding `ro-crate-metadata.json`) in the vault.
 * Callers that already listed markdown files can pass them through, avoiding
 * a second vault listing. Hosts without path lookup use those markdown paths
 * as a best-effort fallback.
 */
export function vaultExportRoots(
  app: VaultFileLister | null | undefined,
  markdownFiles?: readonly { path: string }[],
): Set<string> {
  const vault = app?.vault;
  const markdown = markdownFiles ?? vault?.getMarkdownFiles?.();
  if (markdown && typeof vault?.getAbstractFileByPath === "function") {
    const folders = new Set<string>();
    const unseen: string[] = [];
    for (const file of markdown) {
      const path = file.path.includes("\\") ? file.path.replace(/\\/g, "/") : file.path;
      for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/", slash - 1)) {
        const folder = path.slice(0, slash);
        if (folders.has(folder)) break;
        unseen.push(folder);
      }
      // Insert parents first to retain discovery order. Every known folder
      // already has all its ancestors, so siblings skip the shared prefix.
      for (let i = unseen.length - 1; i >= 0; i--) folders.add(unseen[i]);
      unseen.length = 0;
    }
    const roots = new Set<string>();
    for (const folder of folders) {
      if (vault.getAbstractFileByPath(`${folder}/ro-crate-metadata.json`)) roots.add(folder);
    }
    return roots;
  }
  // A markdown-capable host must not enumerate binary attachments just to
  // discover export roots. getFiles remains for older hosts without it.
  const files = markdown ?? vault?.getFiles?.() ?? [];
  return exportRootsFromPaths(files.map((file) => file.path));
}
