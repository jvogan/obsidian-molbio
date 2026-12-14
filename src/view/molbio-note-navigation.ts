import { Keymap, type App, type TFile, type WorkspaceLeaf } from "obsidian";
import { extractPlasmidBlockBody } from "../plasmid/feature-yaml";
import { isWorkbenchMarkdownRevealPending, openMolecularWorkbenchFile, resolveWorkbenchLeaf } from "./molecular-workbench-navigation";
import { generatedOutputFolder } from "../vault-names";
import { isExportedPath, vaultExportRoots } from "../vault-scope";
import { isResearchFrontmatterPrivate } from "../notebook-research";
import { isGeneratedFolderPath } from "../molbio-folders";

function safePlasmidFolder(app: App, folder: string, exportRoots: ReadonlySet<string>): boolean {
  if (!folder || folder === "/") return false;
  const registry = (app as App & { plugins?: { plugins?: Record<string, { settings?: {
    notebookTemplatesFolder?: string; privateFolders?: string[]; privacyPrivateFolders?: string[];
  } }> } }).plugins?.plugins;
  const settings = (registry?.molbio ?? registry?.["obsidian-molbio"])?.settings;
  const path = folder.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const lower = path.toLowerCase();
  const privateFolders = [settings?.privateFolders, settings?.privacyPrivateFolders]
    .flatMap((items) => Array.isArray(items) ? items : []);
  const excluded = [settings?.notebookTemplatesFolder, ...privateFolders]
    .filter((item): item is string => typeof item === "string" && item.trim() !== "")
    .map((item) => item.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase());
  return !isExportedPath(path, exportRoots)
    && !isGeneratedFolderPath(path, "Samples", true)
    && !path.split("/").some((part) => /^(?:templates?|personal|private|exports?)$/i.test(part))
    && !excluded.some((root) => lower === root || lower.startsWith(`${root}/`));
}

/** Follow Obsidian's new-note location without inheriting a sample folder. */
export function defaultCreatePlasmidFolder(app: App): string {
  const markdownFiles = app.vault?.getMarkdownFiles?.() ?? [];
  const exportRoots = vaultExportRoots(app, markdownFiles);
  const configured = generatedOutputFolder(app);
  if (configured && safePlasmidFolder(app, configured, exportRoots)) return configured;
  const counts = new Map<string, number>();
  for (const file of markdownFiles) {
    const fm = app.metadataCache?.getFileCache?.(file)?.frontmatter;
    const tags = Array.isArray(fm?.tags) ? fm.tags : typeof fm?.tags === "string" ? fm.tags.split(/[\s,]+/) : [];
    if (fm?.type !== "plasmid" && fm?.["molbio-kind"] !== "plasmid" && !tags.some((tag: unknown) => String(tag).replace(/^#/, "").toLowerCase() === "plasmid")) continue;
    const slash = file.path.lastIndexOf("/");
    const folder = slash < 0 ? "" : file.path.slice(0, slash);
    if (safePlasmidFolder(app, folder, exportRoots) && !isResearchFrontmatterPrivate(fm)) {
      counts.set(folder, (counts.get(folder) ?? 0) + 1);
    }
  }
  const common = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  if (common) return common[0];
  const path = app.fileManager.getNewFileParent("")?.path ?? "";
  return safePlasmidFolder(app, path, exportRoots) ? path : "";
}

const recentMarkdown = new WeakMap<App, WorkspaceLeaf>();

function isMarkdownLeaf(leaf: WorkspaceLeaf | null | undefined): leaf is WorkspaceLeaf {
  return leaf?.view?.getViewType() === "markdown";
}

function leafFilePath(leaf: WorkspaceLeaf): string | null {
  const file = (leaf.view as { file?: TFile | null }).file;
  if (file?.path) return file.path;
  const state = leaf.getViewState().state;
  return typeof state?.file === "string" ? state.file : null;
}

/** Track the last Markdown tab even while Home or Workbench has focus. */
export function rememberMolBioMarkdownLeaf(app: App, leaf: WorkspaceLeaf | null): void {
  if (isMarkdownLeaf(leaf)) recentMarkdown.set(app, leaf);
}

/** Open a note with the same modifiers as Obsidian's file explorer. */
export async function openMolBioNote(
  app: App,
  file: TFile,
  evt?: MouseEvent | KeyboardEvent,
  options: { background?: boolean; paneType?: boolean | "tab" | "split" | "window"; created?: boolean } = {},
): Promise<WorkspaceLeaf> {
  const workspace = app.workspace;
  const paneType = options.paneType ?? (evt && "button" in evt && evt.button === 1 ? "tab" : evt ? Keymap.isModEvent(evt) : false);
  const markdownLeaves = workspace.getLeavesOfType("markdown");
  // A plasmid note usually shows in a Workbench tab, not a Markdown one: reveal
  // that tab, or the open would convert a second tab into a duplicate Workbench.
  const existing = !paneType && !options.created
    ? markdownLeaves.find((leaf) => leafFilePath(leaf) === file.path) ?? resolveWorkbenchLeaf(app, file.path)
    : null;
  const remembered = recentMarkdown.get(app);
  const mostRecent = workspace.getMostRecentLeaf();
  // A new note may reuse only the tab in front of the user, and only when it
  // holds a note or nothing; background tabs keep their files.
  const unpinned = (leaf: WorkspaceLeaf) => !leaf.getViewState().pinned;
  const reusable = options.created
    ? mostRecent && unpinned(mostRecent) && (mostRecent.view.getViewType() === "markdown" || mostRecent.view.getViewType() === "empty") ? mostRecent : null
    : isMarkdownLeaf(mostRecent) && unpinned(mostRecent) ? mostRecent
      : remembered && markdownLeaves.includes(remembered) && unpinned(remembered) ? remembered
        : markdownLeaves.filter(unpinned).at(-1);
  const leaf = existing ?? (paneType ? workspace.getLeaf(paneType) : reusable ?? workspace.getLeaf("tab"));
  if (!existing) await leaf.openFile(file, { active: !options.background });
  if (options.created && !existing) moveCreatedPlasmidCaretOutsideBlock(leaf);
  if (!options.background) {
    await workspace.revealLeaf(leaf);
    // Revealing an already-open tab does not focus it; without this the
    // editor stays inert until the user clicks into it.
    workspace.setActiveLeaf?.(leaf, { focus: true });
    rememberMolBioMarkdownLeaf(app, leaf);
  }
  return leaf;
}

/** Preserve an existing current-tab handoff while keeping a new map visible in Live Preview. */
export async function openCreatedPlasmidNote(app: App, file: TFile): Promise<void> {
  const leaf = app.workspace.getLeaf(false);
  await leaf.openFile(file);
  moveCreatedPlasmidCaretOutsideBlock(leaf);
}

/** Live Preview edits a fenced block while the caret is inside it. */
function moveCreatedPlasmidCaretOutsideBlock(leaf: WorkspaceLeaf): void {
  const editor = (leaf.view as { editor?: {
    getValue(): string;
    getCursor(): { line: number; ch: number };
    setCursor(pos: { line: number; ch: number }): void;
  } } | undefined)?.editor;
  if (!editor) return;
  const lines = editor.getValue().split(/\r?\n/);
  const start = lines.findIndex((line) => /^\s*```plasmid\s*$/i.test(line));
  if (start < 0) return;
  const endOffset = lines.slice(start + 1).findIndex((line) => /^\s*```\s*$/.test(line));
  if (endOffset < 0) return;
  const end = start + 1 + endOffset;
  const cursor = editor.getCursor();
  if (cursor.line < start || cursor.line > end) return;
  const heading = lines.findIndex((line, index) => index < start && /^#\s+\S/.test(line));
  const line = heading >= 0 ? heading : Math.min(end + 1, lines.length - 1);
  editor.setCursor({ line, ch: lines[line].length });
}

interface MarkdownActionView {
  file: TFile | null;
  editor?: { getValue(): string };
  addAction(icon: string, title: string, callback: () => void): HTMLElement;
}

/** Keep one workbench action on each open plasmid Markdown view. */
export function registerPlasmidMarkdownActions(
  app: App,
  _openWorkbench: (file: TFile) => void,
  keepLivePreview: () => boolean = () => false,
): () => void {
  // Keep the callback argument for existing registrars. This action must use
  // the new-tab navigator so it cannot replace another open construct.
  const actions = new Map<MarkdownActionView, HTMLElement>();
  const revisions = new WeakMap<MarkdownActionView, number>();
  const viewCache = new WeakMap<MarkdownActionView, { path: string; mtime: number; hasPlasmid: boolean }>();
  let stopped = false;
  let syncScheduled = false;
  let fullSyncPending = false;
  const dirtyPaths = new Set<string>();
  const sync = async (): Promise<void> => {
    if (stopped) return;
    const fullSync = fullSyncPending;
    const targets = fullSync ? null : new Set(dirtyPaths);
    fullSyncPending = false;
    dirtyPaths.clear();
    if (!fullSync && (!targets || targets.size === 0)) return;
    const leaves = app.workspace.getLeavesOfType("markdown");
    const views = fullSync ? new Set<MarkdownActionView>() : null;
    for (const leaf of leaves) {
      const view = leaf.view as unknown as MarkdownActionView;
      views?.add(view);
      const file = view.file;
      if (!fullSync && (!file || !targets?.has(file.path))) continue;
      const revision = (revisions.get(view) ?? 0) + 1;
      revisions.set(view, revision);
      if (!file || file.extension !== "md") {
        viewCache.delete(view);
        actions.get(view)?.remove();
        actions.delete(view);
        continue;
      }
      try {
        const mtime = (file as { stat?: { mtime?: number } }).stat?.mtime;
        const cached = viewCache.get(view);
        let isPlasmid: boolean;
        if (cached && cached.path === file.path && typeof mtime === "number" && cached.mtime === mtime) {
          isPlasmid = cached.hasPlasmid;
        } else {
          const source = view.editor?.getValue() ?? await app.vault.cachedRead(file);
          if (stopped || revisions.get(view) !== revision || view.file?.path !== file.path) continue;
          isPlasmid = false;
          try { extractPlasmidBlockBody(source); isPlasmid = true; } catch { /* Plain Markdown note. */ }
          if (typeof mtime === "number") viewCache.set(view, { path: file.path, mtime, hasPlasmid: isPlasmid });
          else viewCache.delete(view);
        }
        if (!isPlasmid) {
          actions.get(view)?.remove();
          actions.delete(view);
        } else if (!actions.has(view)) {
          actions.set(view, view.addAction("microscope", "Open in workbench", () => {
            if (view.file) void openMolecularWorkbenchFile(app, view.file, "sequence", undefined, true);
          }));
        }
      } catch { /* A removed or unreadable file has no action. */ }
    }
    if (views) {
      for (const [view, action] of actions) {
        if (!views.has(view)) {
          action.remove();
          actions.delete(view);
          viewCache.delete(view);
        }
      }
    }
  };
  const scheduleSync = (changedPath?: string): void => {
    if (stopped) return;
    if (changedPath !== undefined) dirtyPaths.add(changedPath);
    else fullSyncPending = true;
    if (syncScheduled) return;
    syncScheduled = true;
    queueMicrotask(() => {
      syncScheduled = false;
      void sync();
    });
  };
  // Explorer opens bypass openMolBioNote and inherit Obsidian's Markdown
  // mode. Live Preview can expose long sequence fences even with its caret
  // outside the block; use the full sequence/map surface for that open only.
  // Reading view and an explicit Source choice retain normal Markdown access.
  // Obsidian also fires file-open when re-activating an existing tab. Only hand
  // over a tab that newly shows the file, so a Markdown tab kept open via "Open
  // source" stays in Markdown when switching back. `shown` stores the TFile so
  // tracking survives note or folder renames.
  const shown = new WeakMap<WorkspaceLeaf, TFile>();
  const openPlasmidFile = async (file: TFile | null): Promise<void> => {
    if (stopped || !file) return;
    const leaf = app.workspace.getMostRecentLeaf();
    // The event is this tab's only when the tab shows the event's file. A note or a PDF activated in a sidebar fires
    // file-open too, and the most recent main tab must not take that event for its own.
    if (!leaf || (leaf.view as { file?: TFile | null } | undefined)?.file?.path !== file.path) return;
    if (file.extension !== "md" || !isMarkdownLeaf(leaf)) { shown.delete(leaf); return; }
    const again = shown.get(leaf) === file;
    shown.set(leaf, file);
    if (again || keepLivePreview() || isWorkbenchMarkdownRevealPending(app, file.path)) return;
    const view = leaf.view as unknown as MarkdownActionView;
    const isCurrentLivePreview = (): boolean => {
      const state = leaf.getViewState().state;
      return !stopped && !keepLivePreview() && !isWorkbenchMarkdownRevealPending(app, file.path)
        && leaf.view === (view as unknown) && view.file?.path === file.path
        && state?.file === file.path && state.mode === "source" && state.source === false;
    };
    if (!isCurrentLivePreview()) return;
    // file-open can precede replacement of the previous note in the editor.
    const source = await app.vault.cachedRead(file);
    if (!isCurrentLivePreview()) return;
    try { extractPlasmidBlockBody(source); } catch { return; }
    // Obsidian silently ignores setViewState while openFile is still busy.
    // Yield and retry until the handoff takes effect, checking the user's
    // file/mode choice each turn so a later navigation always wins. The
    // bound keeps a handoff that never lands from spinning.
    for (let attempt = 0; attempt < 50 && isCurrentLivePreview(); attempt++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (!isCurrentLivePreview()) return;
      await leaf.setViewState({
        type: "molbio-molecular-workbench",
        state: { file: file.path, activeTab: "sequence" },
      });
    }
    // The tab is the Workbench now: a later open of the note in this tab is a new open.
    if (!isMarkdownLeaf(leaf)) shown.delete(leaf);
  };
  const onFileOpen = app.workspace.on("file-open", (file) => {
    void openPlasmidFile(file).catch((error) => console.warn("MolBio: could not open plasmid workbench", error));
    scheduleSync();
  });
  const onActiveLeaf = app.workspace.on("active-leaf-change", (leaf) => {
    rememberMolBioMarkdownLeaf(app, leaf);
    scheduleSync();
  });
  const onLayout = app.workspace.on("layout-change", () => { scheduleSync(); });
  const onModify = app.vault.on("modify", (file) => {
    let matched = false;
    for (const leaf of app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view as unknown as MarkdownActionView;
      if (view.file?.path === file.path) {
        viewCache.delete(view);
        matched = true;
      }
    }
    if (matched) scheduleSync(file.path);
  });
  scheduleSync();
  return () => {
    stopped = true;
    dirtyPaths.clear();
    app.workspace.offref(onFileOpen);
    app.workspace.offref(onActiveLeaf);
    app.workspace.offref(onLayout);
    app.vault.offref(onModify);
    for (const action of actions.values()) action.remove();
    actions.clear();
  };
}
