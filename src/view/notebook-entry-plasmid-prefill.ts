import type { App, TFile } from "obsidian";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { classifyNotebookKind } from "../notebook-classify.ts";

/** Resolve a real plasmid note for the notebook-entry modal's plasmid link. */
export async function resolveNotebookEntryPlasmidPrefill(
  app: App,
  candidates: readonly (TFile | null | undefined)[],
): Promise<TFile | null> {
  const seen = new Set<string>();
  for (const file of candidates) {
    if (!file || file.extension !== "md" || seen.has(file.path)) continue;
    seen.add(file.path);

    const frontmatter = app.metadataCache.getFileCache(file)?.frontmatter ?? null;
    const frontmatterKind = classifyNotebookKind({ frontmatter, path: file.path });
    if (frontmatterKind === "plasmid") return file;
    if (frontmatterKind !== "other") continue;

    try {
      const content = await app.vault.cachedRead(file);
      if (classifyNotebookKind({ frontmatter, content, path: file.path }) === "plasmid") return file;
    } catch {
      // A stale or unreadable candidate should not block opening the dialog.
    }
  }
  return null;
}
