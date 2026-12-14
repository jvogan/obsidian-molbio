import type { App, MarkdownView } from "obsidian";

/** Whether an open Markdown editor has changes the caller would overwrite. */
export function openEditorsDiffer(app: App, path: string, source: string): boolean {
  return app.workspace?.getLeavesOfType?.("markdown").some((leaf) => {
    const view = leaf.view as Partial<MarkdownView>;
    return view.file?.path === path && !!view.editor && view.editor.getValue() !== source;
  }) ?? false;
}
