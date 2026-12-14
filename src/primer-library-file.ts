import { TFile, type App } from "obsidian";
import { cleanVaultPathReference } from "./note-references";
import type { LibraryPrimer } from "./plasmid/primer-library";
import { vaultLocalStorageKey } from "./util/vault-namespace";
import { generatedOutputFolder } from "./vault-names";
import { isGeneratedFolderPath } from "./molbio-folders";
import { isExportedPath, vaultExportRoots } from "./vault-scope";

const cleanVaultPath = (path: string): string =>
  path.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "") || "/";

export const PRIMERS_PATH = "Primers.md";

/** A saved selection puts its source link before the base range in the note. */
export function primerPlasmidReference(primer: LibraryPrimer): string {
  const selectionRef = primer.note?.match(/^\s*(\[\[[^\]\r\n]+\]\])\s*·\s*Bases \d+\.\.\d+\b/)?.[1];
  return cleanVaultPathReference(primer.templatePath || selectionRef || "");
}

/** True for a path inside a bundled samples folder of either generation, at any depth. */
export function isBundledSamplePrimerPath(path: string): boolean {
  return isGeneratedFolderPath(path, "Samples", true);
}

export function isExportedPrimerPath(app: App, path: string): boolean {
  // A new destination or cached link may not appear in the Markdown listing yet.
  return isExportedPath(path, vaultExportRoots(app, [{ path }]));
}

export function isUserPrimerLibraryCandidate(app: App, file: TFile): boolean {
  return file.basename === "Primers" && !isBundledSamplePrimerPath(file.path) && !isExportedPrimerPath(app, file.path);
}

export function assertPrimerLibraryOutsideExports(app: App, path: string): void {
  if (isExportedPrimerPath(app, path)) throw new Error("Exported primer libraries are read-only.");
}

const lastLibrary = new WeakMap<App, string>();

export function rememberPrimerLibrary(app: App, path: string): void {
  if (isExportedPrimerPath(app, path)) return;
  lastLibrary.set(app, path);
  try { localStorage.setItem(vaultLocalStorageKey(app, "molbio.primer-library.last"), path); } catch { /* Storage is optional. */ }
}

export function findActivePrimerLibraryFile(app: App): TFile | null {
  let path = lastLibrary.get(app);
  try { path ??= localStorage.getItem(vaultLocalStorageKey(app, "molbio.primer-library.last")) ?? undefined; } catch { /* Storage is optional. */ }
  const last = app.vault.getAbstractFileByPath(path ?? "");
  return last instanceof TFile && !isExportedPrimerPath(app, last.path) ? last : findPrimerLibraryFile(app);
}

export function findPrimerLibraryFile(app: App): TFile | null {
  const root = app.vault.getAbstractFileByPath(PRIMERS_PATH);
  if (root instanceof TFile) return root;
  const userLibrary = app.vault.getMarkdownFiles?.().find(file => isUserPrimerLibraryCandidate(app, file));
  if (userLibrary) return userLibrary;
  const linked = app.metadataCache.getFirstLinkpathDest("Primers", "");
  return linked && !isExportedPrimerPath(app, linked.path) ? linked : null;
}

/**
 * The user-owned library used by the bridge and existing import workflows.
 */
export function findUserPrimerLibraryFile(app: App): TFile | null {
  const file = findPrimerLibraryFile(app);
  return file && !isBundledSamplePrimerPath(file.path) ? file : null;
}

/**
 * The user-owned destination for bridge and existing import workflows.
 */
export function userPrimerLibraryPath(app: App, sourcePath?: string): string {
  const library = findUserPrimerLibraryFile(app);
  if (library) return library.path;
  const folder = generatedOutputFolder(app, sourcePath);
  const path = cleanVaultPath(`${folder}/${PRIMERS_PATH}`);
  return isBundledSamplePrimerPath(path) || isExportedPrimerPath(app, path) ? fallbackPrimerLibraryPath(app) : path;
}

export function fallbackPrimerLibraryPath(app: App): string {
  const path = `Plasmids/${PRIMERS_PATH}`;
  return isExportedPrimerPath(app, path) ? PRIMERS_PATH : path;
}

