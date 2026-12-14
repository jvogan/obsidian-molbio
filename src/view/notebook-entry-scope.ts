import type { App } from "obsidian";
import { getMolBioPlugin } from "../plugin-id";
import { exportRootsFromPaths, isDefaultScopePath } from "../vault-scope";

/** The scientist's own Notebook notes, excluding templates and export copies. */
export function entryTemplatesFolder(app: App): string | undefined {
  const plugins = (app as unknown as { plugins?: { plugins?: Record<string, { settings?: { notebookTemplatesFolder?: string } }> } }).plugins?.plugins;
  return getMolBioPlugin(plugins)?.settings?.notebookTemplatesFolder;
}

export function entryScope(app: App, files = app.vault.getFiles?.() ?? []): (path: string) => boolean {
  const notebookTemplatesFolder = entryTemplatesFolder(app);
  const exportRoots = exportRootsFromPaths(files.map(file => file.path));
  return path => isDefaultScopePath(path, { notebookTemplatesFolder, excludeShareExports: true, exportRoots });
}
