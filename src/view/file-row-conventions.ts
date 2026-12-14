/**
 * file-row-conventions.ts
 *
 * Gives a MolBio list row the same mouse behaviour as a file in Obsidian's
 * file explorer, so people who already use Obsidian do not have to learn a
 * second convention:
 *
 * - Click opens the note (Cmd/Ctrl-click: new tab; Cmd/Ctrl+Alt: split;
 *   Cmd/Ctrl+Alt+Shift: new window), via `Keymap.isModEvent`.
 * - Right-click shows Obsidian's file menu, so items other plugins add to
 *   `file-menu` appear too. MolBio items can be added through `extendMenu`.
 * - Dragging the row carries the file, so dropping it in an editor inserts a
 *   link and dropping it on a folder in the file explorer moves it.
 * - Hovering with Cmd/Ctrl shows the page preview (`hover-link`).
 *
 * `dragManager` is not in obsidian.d.ts; it is the same internal API the
 * core file explorer uses and is guarded so a missing API degrades to a
 * plain row.
 */

import { App, Menu, TFile, type WorkspaceLeaf } from "obsidian";
import { duplicateNotebookEntry, isMolBioNotebookNote } from "../notebook-duplicate-id";
import { rowActionsFor, type MolBioRowSurface, type RowActionContext } from "../row-action-registry";
import { notify } from "../util/notify";
import { isResearchFrontmatterPrivate } from "../notebook-research";
import { openMolBioNote } from "./molbio-note-navigation";

export const NOTEBOOK_HOME_FILE_MENU_SOURCE = "molbio-notebook-home";

/** Register the note actions for Obsidian's own menus. Notebook rows supply their own. */
export function registerNotebookFileMenu(
  app: App,
  openSharePackage: (path: string) => void,
  setNotePrivacy: (file: TFile, isPrivate: boolean, expectedPrivate: boolean, expectedPath: string) => void,
) {
  return app.workspace.on("file-menu", (menu, file, source) => {
    if (source === NOTEBOOK_HOME_FILE_MENU_SOURCE || !(file instanceof TFile) || !isMolBioNotebookNote(app, file)) return;
    menu.addItem((item) => item.setTitle("Duplicate entry").setIcon("copy").onClick(() => {
      void duplicateNotebookEntry(app, file)
        .then((copy) => notify.createdNote(copy.basename, copy.path))
        .catch((error) => notify.error("Duplicate entry", error));
    }));
    menu.addItem((item) =>
      item.setTitle("Share project package").setIcon("share-2").onClick(() => openSharePackage(file.path)),
    );
    const isPrivate = isResearchFrontmatterPrivate(app.metadataCache.getFileCache(file)?.frontmatter);
    const expectedPath = file.path;
    menu.addItem((item) =>
      item.setTitle(isPrivate ? "Mark note public" : "Mark note private")
        .setIcon(isPrivate ? "unlock" : "lock")
        .onClick(() => setNotePrivacy(file, !isPrivate, isPrivate, expectedPath)),
    );
  });
}

export interface FileRowConventionOptions {
  /** Identifies the surface in `file-menu` and `hover-link` events, e.g. "molbio-library". */
  source: string;
  /** The view or component that owns hover previews (usually the ItemView). */
  hoverParent?: unknown;
  /** Leaf passed to `file-menu` listeners. */
  leaf?: WorkspaceLeaf;
  /** Called on a plain click before opening; return false to keep the row selected without opening. */
  onActivate?: (evt: MouseEvent) => boolean | void;
  /** Adds MolBio-specific items to the file menu before it is shown. */
  extendMenu?: (menu: Menu) => void;
  /** Skip opening when the click started on an interactive child (checkbox, button, link, input). */
  ignoreInteractiveTargets?: boolean;
}

interface DragManagerLike {
  dragFile(evt: DragEvent, file: TFile): unknown;
  onDragStart(evt: DragEvent, data: unknown): void;
}

const INTERACTIVE_SELECTOR = "button, a, input, select, textarea, label, [role='button'], [role='checkbox'], [contenteditable='true']";
const SURFACE_BY_SOURCE: Readonly<Record<string, MolBioRowSurface>> = {
  "molbio-library": "library",
  [NOTEBOOK_HOME_FILE_MENU_SOURCE]: "notebook-home",
  "molbio-home": "home",
};

function isInteractiveTarget(evt: Event, row: HTMLElement): boolean {
  const target = evt.target instanceof Element ? evt.target : null;
  if (!target) return false;
  const hit = target.closest(INTERACTIVE_SELECTOR);
  return Boolean(hit && hit !== row && row.contains(hit));
}

/** Open `file` honouring Obsidian's modifier-key conventions. */
export async function openFileFromEvent(app: App, file: TFile, evt?: MouseEvent | KeyboardEvent): Promise<void> {
  await openMolBioNote(app, file, evt);
}

/** Show Obsidian's file menu for `file` at the pointer. */
export function showFileMenu(app: App, file: TFile, evt: MouseEvent, options: Pick<FileRowConventionOptions, "source" | "leaf" | "extendMenu">): void {
  const menu = new Menu();
  options.extendMenu?.(menu);
  app.workspace.trigger("file-menu", menu, file, options.source, options.leaf);
  const surface = SURFACE_BY_SOURCE[options.source];
  if (surface) {
    const ctx: RowActionContext = { app, surface, source: options.source, leaf: options.leaf };
    for (const action of rowActionsFor(file, ctx)) {
      menu.addItem((item) => {
        item.setSection("molbio-extensions").setTitle(action.title);
        if (action.icon) item.setIcon(action.icon);
        // An extension's failure must not escape into Obsidian's menu handler.
        // Run synchronously so the click's user activation still applies.
        item.onClick(() => {
          const report = (error: unknown): void => console.error(`MolBio: row action "${action.id}" failed`, error);
          try {
            void Promise.resolve(action.run(file, ctx)).catch(report);
          } catch (error) {
            report(error);
          }
        });
      });
    }
  }
  menu.showAtMouseEvent(evt);
}

/**
 * Attach explorer-style behaviour to `row` for `file`. Returns a function that
 * removes the listeners. `resolveFile` lets rows re-resolve after a rename.
 */
export function attachFileRowConventions(
  app: App,
  row: HTMLElement,
  resolveFile: TFile | (() => TFile | null),
  options: FileRowConventionOptions,
): () => void {
  const getFile = (): TFile | null => (typeof resolveFile === "function" ? resolveFile() : resolveFile);
  const ignoreInteractive = options.ignoreInteractiveTargets ?? true;
  const surface = SURFACE_BY_SOURCE[options.source];
  if (surface) row.dataset.molbioRow = surface;
  const initialFile = getFile();
  if (initialFile && !row.hasAttribute("data-path")) row.dataset.path = initialFile.path;

  const onClick = (evt: MouseEvent): void => {
    if (evt.button !== 0) return;
    if (ignoreInteractive && isInteractiveTarget(evt, row)) return;
    const file = getFile();
    if (!file) return;
    if (options.onActivate?.(evt) === false) return;
    void openFileFromEvent(app, file, evt);
  };

  const onAuxClick = (evt: MouseEvent): void => {
    if (evt.button !== 1) return;
    const file = getFile();
    if (!file) return;
    evt.preventDefault();
    void openMolBioNote(app, file, evt, { background: true });
  };

  const onContextMenu = (evt: MouseEvent): void => {
    const file = getFile();
    if (!file) return;
    if (row.hasAttribute("data-path")) row.dataset.path = file.path;
    evt.preventDefault();
    evt.stopPropagation();
    showFileMenu(app, file, evt, options);
  };

  const onDragStart = (evt: DragEvent): void => {
    const file = getFile();
    const dragManager = (app as unknown as { dragManager?: DragManagerLike }).dragManager;
    if (!file || !dragManager || typeof dragManager.dragFile !== "function") return;
    const data = dragManager.dragFile(evt, file);
    dragManager.onDragStart(evt, data);
  };

  const onMouseOver = (evt: MouseEvent): void => {
    const file = getFile();
    if (!file) return;
    app.workspace.trigger("hover-link", {
      event: evt,
      source: options.source,
      hoverParent: options.hoverParent ?? row,
      targetEl: row,
      linktext: file.path,
      sourcePath: file.path,
    });
  };

  row.draggable = true;
  row.addEventListener("click", onClick);
  row.addEventListener("auxclick", onAuxClick);
  row.addEventListener("contextmenu", onContextMenu);
  row.addEventListener("dragstart", onDragStart);
  row.addEventListener("mouseover", onMouseOver);

  return () => {
    row.draggable = false;
    row.removeEventListener("click", onClick);
    row.removeEventListener("auxclick", onAuxClick);
    row.removeEventListener("contextmenu", onContextMenu);
    row.removeEventListener("dragstart", onDragStart);
    row.removeEventListener("mouseover", onMouseOver);
  };
}

/** Hover sources used by MolBio list rows, shown in Settings → Page preview. */
export const MOLBIO_ROW_HOVER_SOURCES: Readonly<Record<string, string>> = {
  "molbio-home": "MolBio Home rows",
  "molbio-project-navigator": "MolBio project sidebar rows",
  "molbio-library": "MolBio plasmid library rows",
  "molbio-notebook-home": "MolBio Notebook rows",
};

interface HoverSourceHost {
  registerHoverLinkSource?(id: string, info: { display: string; defaultMod: boolean }): void;
}

/**
 * Register the row hover sources once at plugin load so Cmd/Ctrl-hover
 * previews on MolBio rows follow the user's Page preview setting instead of
 * previewing on every hover.
 */
export function registerMolbioRowHoverSources(plugin: HoverSourceHost): void {
  if (typeof plugin.registerHoverLinkSource !== "function") return;
  for (const [id, display] of Object.entries(MOLBIO_ROW_HOVER_SOURCES)) {
    plugin.registerHoverLinkSource(id, { display, defaultMod: true });
  }
}
