import { TFile, type App } from "obsidian";
import { cleanVaultPathReference } from "./note-references";
import type { LibraryPrimer } from "./plasmid/primer-library";
import { vaultLocalStorageKey } from "./util/vault-namespace";
import { generatedOutputFolder } from "./vault-names";

const cleanVaultPath = (path: string): string =>
  path.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "") || "/";

export const PRIMERS_PATH = "Primers.md";

/** A saved selection puts its source link before the base range in the note. */
export function primerPlasmidReference(primer: LibraryPrimer): string {
  const selectionRef = primer.note?.match(/^\s*(\[\[[^\]\r\n]+\]\])\s*·\s*Bases \d+\.\.\d+\b/)?.[1];
  return cleanVaultPathReference(primer.templatePath || selectionRef || "");
}

/** True for a path inside any bundled `MolBio Samples` folder. */
export function isBundledSamplePrimerPath(path: string): boolean {
  return path.split("/").some((part) => part.toLowerCase() === "molbio samples");
}

const lastLibrary = new WeakMap<App, string>();

export function rememberPrimerLibrary(app: App, path: string): void {
  lastLibrary.set(app, path);
  try { localStorage.setItem(vaultLocalStorageKey(app, "molbio.primer-library.last"), path); } catch { /* Storage is optional. */ }
}

export function findActivePrimerLibraryFile(app: App): TFile | null {
  let path = lastLibrary.get(app);
  try { path ??= localStorage.getItem(vaultLocalStorageKey(app, "molbio.primer-library.last")) ?? undefined; } catch { /* Storage is optional. */ }
  const last = app.vault.getAbstractFileByPath(path ?? "");
  return last instanceof TFile ? last : findPrimerLibraryFile(app);
}

export function findPrimerLibraryFile(app: App): TFile | null {
  const root = app.vault.getAbstractFileByPath(PRIMERS_PATH);
  if (root instanceof TFile) return root;
  const userLibrary = app.vault.getMarkdownFiles?.().find((file) =>
    file.basename === "Primers" && !isBundledSamplePrimerPath(file.path));
  if (userLibrary) return userLibrary;
  return app.metadataCache.getFirstLinkpathDest("Primers", "") ?? null;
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
  const safeFolder = isBundledSamplePrimerPath(folder) ? "Plasmids" : folder;
  return cleanVaultPath(safeFolder ? `${safeFolder}/${PRIMERS_PATH}` : PRIMERS_PATH);
}

