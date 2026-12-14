/**
 * "Add to entry" on an open notebook entry: a labelled action in the note's
 * header, an item in the editor's right-click menu and in the note's file
 * menu. Each opens the New entry pickers against the open note, so a
 * construct, primer, stock, map or saved result can be linked without typing
 * a link by hand.
 */
import { MarkdownView, TFile, type App, type Editor, type Menu, type TAbstractFile, type WorkspaceLeaf } from "obsidian";
import { addToExistingEntry, entryScope, isLinkableProject, isProjectEntryFrontmatter, isProjectFrontmatter, type EntryLinkKind } from "./notebook-entry-links";
import type { NotebookEntryModalOptions } from "./notebook-entry-modal";
import { classifyNotebookKind } from "../notebook-classify";
import { notify } from "../util/notify";
import { processEditorSafeText } from "../util/editor-safe-write";
import { StaleMarkdownEditorError, UnsavedEditorEditsError } from "./workbench-sequence-edit-guard";
import { teamInventoryAccessMode } from "../team-inventory-access";
import { NotebookEvidenceModal } from "./notebook-evidence";

function addToEntryLabel(app: App, file: TFile): string {
  return isProjectFrontmatter(app.metadataCache.getFileCache(file)?.frontmatter) ? "Add to project" : "Add to entry";
}

/** Whether `file` is a notebook entry or project that items can be added to. */
export function isNotebookEntryFile(app: App, file: TAbstractFile | null | undefined): file is TFile {
  if (!(file instanceof TFile) || file.extension !== "md") return false;
  // Templates, exports and Share copies carry entry properties too; adding to them is not adding to an entry.
  const frontmatter = app.metadataCache.getFileCache(file)?.frontmatter;
  return (isLinkableProject(frontmatter) || isProjectEntryFrontmatter(frontmatter)) && entryScope(app)(file.path);
}

/** Creators that the plugin lends "Add to entry". */
export interface EntryNoteActionsHost extends Pick<NotebookEntryModalOptions, "newPrimer" | "newStock"> {
  /** Open Start with a sequence; the note it makes and `entry` link to each other. */
  newSequence?: (entry: TFile) => void;
}

/**
 * A sequence made from an entry with "Start with a sequence": the new note says which
 * entry it was made for, and the entry links it beside its other constructs.
 * Each note changes by one atomic edit that adds only those lines.
 */
export async function linkNewSequenceToEntry(app: App, entry: TFile, created: TFile, kind: "sequence" | "trace" = "sequence"): Promise<void> {
  const entryPath = entry.path;
  const createdPath = created.path;
  const checkPair = () => {
    if (entry.path !== entryPath || app.vault.getAbstractFileByPath(entryPath) !== entry
      || created.path !== createdPath || app.vault.getAbstractFileByPath(createdPath) !== created) {
      throw new Error("A note moved or was replaced before it could be linked. Reopen the entry and add the link again.");
    }
  };
  const link = app.fileManager.generateMarkdownLink(created, entryPath);
  // Typing in the entry while the import ran is saved first; a write that still meets
  // unsaved typing waits and tries again, so the new note is never left unlinked silently.
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await new Promise((resolve) => window.setTimeout(resolve, 1500));
    checkPair();
    if (!await saveOpenEditors(app, entry)) continue;
    try {
      await processEditorSafeText(app, entry, entryPath, text =>
        addToExistingEntry(text, kind === "trace" ? { trace: [link] } : { plasmid: [link] }, [], entryPath, app).markdown,
      checkPair);
    } catch (error) {
      if (error instanceof UnsavedEditorEditsError) continue;
      throw error;
    }
    // Obsidian Backlinks already shows the entry on the linked note. Add the
    // explicit origin to sequence notes only, without disturbing a newer draft.
    if (kind === "sequence") {
      const back = app.fileManager.generateMarkdownLink(entry, createdPath);
      try {
        await processEditorSafeText(app, created, createdPath, text => withEntryBackLink(text, back), checkPair);
      } catch (error) {
        notify.warn(`Saved the link in ${entry.basename}. Could not add its backlink in ${created.basename}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return;
  }
  notify.warn(`${created.basename} was not linked in ${entry.basename}, which kept changing. Type ${link} where it belongs in the entry.`);
}

/**
 * Save the open editors of `file` once, so a write starts from what the
 * scientist sees. Returns false, saving nothing, when two editors of the note
 * hold different text.
 */
async function saveOpenEditors(app: App, file: TFile): Promise<boolean> {
  const views = (app.workspace?.getLeavesOfType?.("markdown") ?? []).map((leaf) => leaf.view)
    .filter((view): view is MarkdownView => view instanceof MarkdownView && view.file?.path === file.path && view.getMode?.() !== "preview");
  if (views.some(view => view.file !== file)) throw new StaleMarkdownEditorError(file.path);
  if (new Set(views.map((view) => view.editor.getValue())).size > 1) return false;
  if (views[0]) await views[0].save();
  return true;
}

/**
 * A "Notebook entry: <link>" line at the end of a note's text, above its
 * hidden metadata block when it has one. A note that already names the entry
 * is left as it is.
 */
export function withEntryBackLink(text: string, link: string): string {
  if (text.includes(link)) return text;
  const marker = text.indexOf("\n<!-- molbio:cloning-provenance:start -->");
  const at = marker >= 0 ? marker + 1 : text.length;
  const head = text.slice(0, at).replace(/\n*$/, "");
  return `${head}\n\nNotebook entry: ${link}\n${marker >= 0 ? "\n" : ""}${text.slice(at)}`;
}

/**
 * Save any open editor of the entry, read its text as the baseline the write
 * checks against, and open "Add to entry" on it.
 */
export async function openAddToEntry(
  app: App,
  file: TFile,
  host: EntryNoteActionsHost = {},
  options: { focusField?: EntryLinkKind } = {},
): Promise<void> {
  try {
    if (!await saveOpenEditors(app, file)) {
      notify.warn(`${file.basename} is open in two places with different changes. Close one, then add again.`);
      return;
    }
    const baseline = await app.vault.read(file);
    const { NotebookEntryModal } = await import("./notebook-entry-modal");
    const newSequence = host.newSequence;
    new NotebookEntryModal(app, undefined, undefined, {
      addTo: file,
      baseline,
      ...(options.focusField ? { focusField: options.focusField } : {}),
      ...(newSequence ? { newSequence: () => newSequence(file) } : {}),
      newPrimer: host.newPrimer,
      newStock: teamInventoryAccessMode(app.vault) === "single" ? host.newStock : undefined,
    }).open();
  } catch (error) {
    notify.error(addToEntryLabel(app, file), error);
  }
}

/**
 * Revalidate an open notebook entry and open the entry dialog focused on its
 * trace/file attachment picker, preserving existing edits.
 */
export async function openAttachToEntry(app: App, file: TFile, host: EntryNoteActionsHost = {}): Promise<void> {
  if (!isNotebookEntryFile(app, file) || addToEntryLabel(app, file) !== "Add to entry") {
    notify.warn(`${file.basename} cannot take file attachments in its current state.`);
    return;
  }
  const live = typeof app.vault.getAbstractFileByPath === "function" ? app.vault.getAbstractFileByPath(file.path) : undefined;
  if (live !== undefined && live !== file) {
    notify.warn(`${file.basename} moved or changed. Reopen the note and try again.`);
    return;
  }
  await openAddToEntry(app, file, host, { focusField: "trace" });
}

interface ActionView {
  file: TFile | null;
  metadataEditor?: { containerEl?: HTMLElement };
  addAction(icon: string, title: string, callback: () => void): HTMLElement;
}

const MACHINE_PROPERTY_KEY_RE = /^(?:molbio[-_]|repair[-_]|research[-_]?object[-_]?type$|researchobjecttype$)/i;

interface TechnicalFoldState {
  path: string;
  expanded: boolean;
  foldedRows: Map<HTMLElement, { hidden: string | null; ariaHidden: string | null; display: string; priority: string }>;
  containerEl: HTMLElement | null;
  toggleEl: HTMLButtonElement | null;
  observer?: MutationObserver;
  syncing: boolean;
}

function isExperimentFoldTarget(app: App, file: TFile | null): boolean {
  if (!file || !isNotebookEntryFile(app, file) || addToEntryLabel(app, file) !== "Add to entry") return false;
  const fm = app.metadataCache.getFileCache(file)?.frontmatter;
  return classifyNotebookKind({ frontmatter: fm, path: file.path }) === "experiment";
}

function propertyRowKey(row: HTMLElement): string {
  const attr = row.getAttribute("data-property-key")?.trim();
  if (attr) return attr;
  const input = row.querySelector<HTMLInputElement>(".metadata-property-key-input")?.value?.trim();
  if (input) return input;
  return row.querySelector<HTMLElement>(".metadata-property-key")?.textContent?.trim() ?? "";
}

function machinePropertyRows(containerEl: HTMLElement): HTMLElement[] {
  const rows: HTMLElement[] = [];
  for (const row of Array.from(containerEl.querySelectorAll<HTMLElement>(".metadata-property"))) {
    const key = propertyRowKey(row);
    if (key && MACHINE_PROPERTY_KEY_RE.test(key)) rows.push(row);
  }
  return rows;
}

function foldRow(state: TechnicalFoldState, row: HTMLElement): void {
  if (state.foldedRows.has(row)) return;
  state.foldedRows.set(row, { hidden: row.getAttribute("hidden"), ariaHidden: row.getAttribute("aria-hidden"),
    display: row.style.display, priority: row.style.getPropertyPriority("display") });
  row.setAttribute("data-molbio-machine-folded", "true");
  row.hidden = true;
  row.setAttribute("aria-hidden", "true");
  row.hide();
}

function unfoldRow(state: TechnicalFoldState, row: HTMLElement): void {
  const previous = state.foldedRows.get(row);
  if (!previous) return;
  row.removeAttribute("data-molbio-machine-folded");
  if (previous.hidden === null) row.removeAttribute("hidden");
  else row.setAttribute("hidden", previous.hidden);
  if (previous.ariaHidden === null) row.removeAttribute("aria-hidden");
  else row.setAttribute("aria-hidden", previous.ariaHidden);
  if (previous.display) row.style.setProperty("display", previous.display, previous.priority);
  else row.style.removeProperty("display");
  state.foldedRows.delete(row);
}

function restoreFoldedRows(state: TechnicalFoldState): void {
  for (const row of state.foldedRows.keys()) unfoldRow(state, row);
}

function clearTechnicalFold(fold: TechnicalFoldState): void {
  fold.syncing = true;
  try {
    fold.observer?.disconnect();
    fold.observer = undefined;
    restoreFoldedRows(fold);
    fold.toggleEl?.remove();
    fold.toggleEl = null;
  } finally {
    fold.syncing = false;
  }
}

/**
 * Keep one labelled "Add to entry" action, trace/file attach control and
 * reversible machine-details properties fold on each open entry note, and add
 * the entry/attach items to the editor and file menus. Returns the cleanup fn.
 */
export function registerEntryNoteActions(app: App, host: EntryNoteActionsHost = {}): () => void {
  const actions = new Map<ActionView, { path: string; label: string; el: HTMLElement; attach?: HTMLElement; evidence?: HTMLElement }>();
  const folds = new Map<ActionView, TechnicalFoldState>();
  let stopped = false;

  const ensureFoldObserver = (view: ActionView, state: TechnicalFoldState, containerEl: HTMLElement): void => {
    if (state.observer || typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(() => {
      if (!stopped && !state.syncing && folds.get(view) === state) syncFold(view, view.file);
    });
    observer.observe(containerEl, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-property-key"] });
    state.observer = observer;
  };

  const syncFold = (view: ActionView, file: TFile | null): void => {
    const existing = folds.get(view);
    const containerEl = view.metadataEditor?.containerEl ?? null;
    if (!file || !containerEl || !isExperimentFoldTarget(app, file)) {
      if (existing) {
        clearTechnicalFold(existing);
        folds.delete(view);
      }
      return;
    }
    let state = existing;
    if (!state || state.path !== file.path || state.containerEl !== containerEl) {
      if (state) clearTechnicalFold(state);
      state = { path: file.path, expanded: false, foldedRows: new Map(), containerEl, toggleEl: null, syncing: false };
      folds.set(view, state);
    }
    const rows = machinePropertyRows(containerEl);
    if (rows.length === 0) {
      state.syncing = true;
      try {
        restoreFoldedRows(state);
        state.toggleEl?.remove();
        state.toggleEl = null;
      } finally {
        state.syncing = false;
      }
      ensureFoldObserver(view, state, containerEl);
      return;
    }

    const activeEl = containerEl.ownerDocument?.activeElement as Node | null;
    if (activeEl && rows.some((row) => row.contains(activeEl))) {
      state.expanded = true;
    }

    const collapsed = !state.expanded;
    state.syncing = true;
    try {
      const rowSet = new Set(rows);
      for (const prev of state.foldedRows.keys()) {
        if (!rowSet.has(prev)) unfoldRow(state, prev);
      }
      for (const row of rows) {
        if (collapsed) foldRow(state, row);
        else unfoldRow(state, row);
      }

      if (!state.toggleEl) {
        const doc = containerEl.ownerDocument ?? document;
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.className = "molbio-technical-details-toggle metadata-add-button text-icon-button";
        const current = state;
        btn.addEventListener("click", () => {
          if (stopped || folds.get(view) !== current) return;
          current.expanded = !current.expanded;
          syncFold(view, view.file);
        });
        state.toggleEl = btn;
      }
      const btn = state.toggleEl;
      btn.setAttribute("aria-expanded", collapsed ? "false" : "true");
      const label = collapsed
        ? `Show technical details (${rows.length})`
        : `Hide technical details (${rows.length})`;
      if (btn.textContent !== label) btn.textContent = label;
      const propsEl = containerEl.querySelector<HTMLElement>(".metadata-properties");
      if (propsEl?.parentElement) {
        if (btn.parentElement !== propsEl.parentElement || btn.previousElementSibling !== propsEl) {
          propsEl.parentElement.insertBefore(btn, propsEl.nextSibling);
        }
      } else if (btn.parentElement !== containerEl) {
        containerEl.appendChild(btn);
      }
    } finally {
      state.syncing = false;
    }

    ensureFoldObserver(view, state, containerEl);
  };

  const sync = (): void => {
    if (stopped) return;
    const views = new Set<ActionView>();
    for (const leaf of app.workspace.getLeavesOfType("markdown") as WorkspaceLeaf[]) {
      const view = leaf.view as unknown as ActionView;
      views.add(view);
      const file = view.file;
      syncFold(view, file);
      const current = actions.get(view);
      const label = isNotebookEntryFile(app, file) ? addToEntryLabel(app, file) : null;
      if (current && (!label || current.path !== file?.path || current.label !== label)) {
        current.el.remove();
        current.attach?.remove();
        current.evidence?.remove();
        actions.delete(view);
      }
      if (!label || !file || actions.has(view)) continue;
      const el = view.addAction("circle-plus", label, () => {
        if (view.file && isNotebookEntryFile(app, view.file)) void openAddToEntry(app, view.file, host);
      });
      el.addClass("molbio-entry-add-action");
      el.createSpan({ cls: "molbio-entry-add-action-label", text: label });
      const attach = label === "Add to entry" ? view.addAction("file-plus", "Attach trace or file", () => {
        if (view.file && isNotebookEntryFile(app, view.file) && addToEntryLabel(app, view.file) === "Add to entry") {
          void openAttachToEntry(app, view.file, host);
        }
      }) : undefined;
      attach?.addClass("molbio-entry-add-action");
      attach?.createSpan({ cls: "molbio-entry-add-action-label", text: "Attach file" });
      // Projects already open Evidence details from their Entries card.
      const evidence = label === "Add to entry" ? view.addAction("paperclip", "Evidence", () => {
        if (view.file && isNotebookEntryFile(app, view.file)) new NotebookEvidenceModal(app, [view.file]).open();
      }) : undefined;
      evidence?.addClass("molbio-entry-add-action");
      evidence?.createSpan({ cls: "molbio-entry-add-action-label", text: "Evidence" });
      actions.set(view, { path: file.path, label, el, attach, evidence });
    }
    for (const [view, action] of actions) {
      if (!views.has(view)) { action.el.remove(); action.attach?.remove(); action.evidence?.remove(); actions.delete(view); }
    }
    for (const [view, fold] of folds) {
      if (!views.has(view)) { clearTechnicalFold(fold); folds.delete(view); }
    }
  };
  const menuItem = (menu: Menu, file: TFile) => {
    const label = addToEntryLabel(app, file);
    menu.addItem((item) => item
      .setTitle(`${label}…`)
      .setIcon("circle-plus")
      .setSection("action")
      .onClick(() => { void openAddToEntry(app, file, host); }));
    if (label === "Add to entry") {
      menu.addItem((item) => item
        .setTitle("Attach trace or file…")
        .setIcon("file-plus")
        .setSection("action")
        .onClick(() => { void openAttachToEntry(app, file, host); }));
    }
  };
  const refs = [
    app.workspace.on("file-open", sync),
    app.workspace.on("active-leaf-change", sync),
    app.workspace.on("layout-change", sync),
    app.workspace.on("editor-menu", (menu: Menu, _editor: Editor, info) => {
      const file = info.file;
      if (isNotebookEntryFile(app, file)) menuItem(menu, file);
    }),
    app.workspace.on("file-menu", (menu: Menu, file: TAbstractFile) => {
      if (isNotebookEntryFile(app, file)) menuItem(menu, file);
    }),
  ];
  // Properties decide what a note is; a changed `type` adds or removes the action.
  const onChanged = app.metadataCache.on("changed", (file) => {
    if (app.workspace.getLeavesOfType("markdown").some((leaf) => (leaf.view as unknown as ActionView).file?.path === file.path)) sync();
  });
  queueMicrotask(sync);
  return () => {
    stopped = true;
    for (const ref of refs) app.workspace.offref(ref);
    app.metadataCache.offref(onChanged);
    for (const action of actions.values()) {
      action.el.remove();
      action.attach?.remove();
      action.evidence?.remove();
    }
    actions.clear();
    for (const fold of folds.values()) {
      clearTechnicalFold(fold);
    }
    folds.clear();
  };
}
