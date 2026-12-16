import type { App, MarkdownView, TFile } from "obsidian";
import { asError } from "../util/safe-error";
import { computeVaultRevision, type VaultRevision } from "../vault-revision";

function visitMarkdownLeaves(app: App, visit: (leaf: import("obsidian").WorkspaceLeaf) => void): void {
  if (app.workspace?.iterateAllLeaves) app.workspace.iterateAllLeaves(visit);
  else app.workspace?.getLeavesOfType?.("markdown").forEach(visit);
}

function openEditorConflict(app: App, file: TFile, text: string): "stale-file" | "unsaved" | undefined {
  const want = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  let conflict: "stale-file" | "unsaved" | undefined;
  visitMarkdownLeaves(app, (leaf) => {
    const view = leaf.view as unknown as { file?: TFile | null; editor?: { getValue?: () => string }; getMode?: () => string };
    // A Reading view's hidden editor can lag the file and cannot hold typing.
    if (!view?.editor || view.file?.path !== file.path || view.getMode?.() === "preview") return;
    if (view.file !== file) {
      conflict = "stale-file";
      return;
    }
    const value = view.editor.getValue?.();
    if (!conflict && typeof value === "string" && value.replace(/\r\n/g, "\n") !== want) conflict = "unsaved";
  });
  return conflict;
}

/** An open source editor has unsaved text or still points to a replaced file. */
export function openEditorDiffers(app: App, file: TFile, text: string): boolean {
  return openEditorConflict(app, file, text) !== undefined;
}

export function assertOpenEditorsCurrent(app: App, file: TFile, text: string): void {
  const conflict = openEditorConflict(app, file, text);
  if (conflict === "stale-file") throw new StaleMarkdownEditorError(file.path);
  if (conflict === "unsaved") throw new UnsavedEditorEditsError();
}

/** Start the native editor save in the same turn as the last source/draft check.
 * Later keystrokes then participate in the editor's usual save and reload ordering.
 * Another filesystem replacement or a second modify event would race that save. */
export function saveInOpenMarkdownEditor(app: App, file: TFile, source: string, next: string, readCommitted: () => Promise<string>): Promise<void> | undefined {
  const views: MarkdownView[] = [];
  visitMarkdownLeaves(app, leaf => {
    const view = leaf.view as MarkdownView;
    if (view.file === file && view.getMode?.() === "source" && view.editor
      && typeof view.setViewData === "function" && typeof view.save === "function") views.push(view);
  });
  if (!views.length) return;
  // Source bytes in an exact agent replay can carry a BOM or a different line-ending convention.
  // A closed editor uses the file writer, which preserves those bytes exactly.
  if (views.some(view => view.getViewData() !== source)) {
    throw new Error("Close the Markdown editor for this note, then retry to preserve its file formatting.");
  }
  const applied = new Map<MarkdownView, string>();
  const reconcile = (saved: string) => {
    for (const [view, text] of applied) {
      if (view.file === file && view.getViewData() === text && text !== saved) view.setViewData(saved, false);
    }
  };
  try {
    for (const view of views) {
      if (view.file !== file) throw new StaleMarkdownEditorError(file.path);
      view.setViewData(next, false);
      const rendered = view.getViewData();
      applied.set(view, rendered);
      if (rendered !== next) throw new Error("Close the Markdown editor for this note, then retry to preserve its file formatting.");
    }
    const writer = views.find(view => view.editor.hasFocus()) ?? views[0];
    if (writer.file !== file) throw new StaleMarkdownEditorError(file.path);
    return (async () => {
      let failure: unknown;
      try { await writer.save(); } catch (error) { failure = error; }
      // Native saves can be coalesced or fail after writing. Only authoritative
      // post-save bytes can confirm this replay for the history and agent ledger.
      const persisted = await readCommitted();
      if (persisted === next) return;
      reconcile(persisted);
      throw asError(failure, "The editor did not save the change. Wait for the note to finish saving, then try again.");
    })();
  } catch (error) {
    reconcile(source);
    throw error;
  }
}

export { saveInOpenMarkdownEditor as saveHistoryInEditor };

/** An editor can retain an earlier file object after a delete and recreate at the same path. */
export class StaleMarkdownEditorError extends Error {
  constructor(path: string) {
    super(`An open editor still refers to an earlier file at "${path}". Close that editor and reopen the note before trying again.`);
    this.name = "StaleMarkdownEditorError";
  }
}

/** Raised when a guarded write would replace text that has yet to be saved in the editor. */
export class UnsavedEditorEditsError extends Error {
  constructor() {
    super("The note has unsaved edits. Save or revert them in the editor, then try again.");
    this.name = "UnsavedEditorEditsError";
  }
}

/** Raised when a sequence-edit request targets bytes other than those rendered. */
export class WorkbenchSequenceEditConflictError extends Error {
  readonly code = "REVISION_CONFLICT" as const;
  readonly path: string;
  readonly expectedRevision: VaultRevision;
  readonly actualRevision: VaultRevision | null;

  constructor(
    path: string,
    expectedRevision: VaultRevision,
    actualRevision: VaultRevision | null,
  ) {
    super(
      `Cannot edit ${path}: the note changed after the sequence editor loaded it. ` +
      "Reload the note and retry the edit.",
    );
    this.name = "WorkbenchSequenceEditConflictError";
    this.path = path;
    this.expectedRevision = expectedRevision;
    this.actualRevision = actualRevision;
  }
}

/** Compare-and-swap guard for the exact note bytes used by sequence coordinates. */
export function assertWorkbenchSequenceEditRevision(
  path: string,
  expectedRevision: VaultRevision,
  currentSource: string,
): VaultRevision {
  const actualRevision = computeVaultRevision(currentSource);
  if (actualRevision !== expectedRevision) {
    throw new WorkbenchSequenceEditConflictError(path, expectedRevision, actualRevision);
  }
  return actualRevision;
}
