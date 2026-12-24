/**
 * home-view.ts — MolBio Home: a persistent "front door" leaf.
 *
 * A calm, persistent place to land: a dashboard answering "what do I have, what am I
 * working on, and what can I do next?" without memorizing a command palette.
 *
 * It is intentionally THIN — a launcher, not a new engine. It classifies
 * notes cheaply from frontmatter `type`, lists the most recently modified
 * MolBio notes, and dispatches the EXISTING commands (library / inventory /
 * notebook / cloning) rather than re-implementing them.
 *
 * Note rows (Projects, Continue) behave like files in Obsidian's file
 * explorer through `attachFileRowConventions`: click opens the note,
 * Cmd/Ctrl-click opens a new tab, right-click shows the file menu, dragging
 * inserts a link, and Cmd/Ctrl-hover shows the page preview. Plasmid rows add
 * "Open in Molecular Workbench" to that menu.
 *
 * Interactive elements are native `<button type="button">` controls with
 * scoped reset styles. Styling uses Obsidian CSS variables only (no raw color
 * literals), so nothing leaks into body.molbio-theme-mono.
 */

import { ItemView, Menu, TFile, WorkspaceLeaf, setIcon, setTooltip, type App, type EventRef, type Workspace } from "obsidian";
import { isGeneratedFolderPath } from "../molbio-folders";
import { renderHomeMark } from "./home-mark";
import { dispatchCommand } from "./modal-footer-actions";
import type { NotebookPageTarget } from "./page-scale-views";
import { notify } from "../util/notify";
import { attachFileRowConventions } from "./file-row-conventions";
import { BUILT_IN_HOME_SECTIONS, homeSections, onHomeSectionsChanged, type HomeSectionEntry } from "../home-section-registry";
import { applyLayoutPrefs, LAYOUT_PREFS_CHANGED_EVENT, type LayoutPrefs } from "../layout-prefs";
import { noteDisplayName, type ClassifiedKind } from "../notebook-classify";
import { collectInventoryFromIndexedNotes } from "../inventory-index-collector";
import { isInventoryListingKnownPath } from "../inventory-stock-constraints";
import { isInventoryReservedNamespacePath } from "../notebook-inventory";
import { isTeamInventoryKnownStockPath, TEAM_INVENTORY_MARKER, teamInventoryAccessMode } from "../team-inventory-access";
import { countIndexedMolBioNotes, withoutRepresentedTraces, getOrCreateVaultNoteIndex, indexedNoteLength, type VaultNoteIndex, type VaultNoteIndexEntry, type VaultNotePathChange } from "../vault-note-index";
import {
  type HomeEntityKind,
  HOME_CONTINUE_LIMIT,
  homeContinueRows,
  homeContinueEntries,
  homeContinueEntryRowCount,
  homeIconForKind,
  homeKindLabel,
  homeRowTitle,
  homeFolderLabel,
  disambiguatedTitle,
  middleTruncatePath,
  repeatedTitles,
  recentHomePaths,
  updateRecentHomePaths,
  formatHomeLength,
  primerCountFromFrontmatter,
  HOME_PLASMID_WORKFLOWS,
} from "./home-model";

export { HOME_PLASMID_WORKFLOWS };

export const VIEW_TYPE_HOME = "molbio-home-view";

export const HOME_IMPORT_LABEL = "Import sequence files…";

/** `hover-link` source id for Home rows (Settings → Page preview lists it). */
export const HOME_HOVER_SOURCE = "molbio-home";

/**
 * Minimal host surface the Home view needs from the plugin. Declared locally
 * so this module never imports the plugin class (avoids a circular import);
 * the plugin satisfies it structurally.
 */
export interface MolBioHomeHost {
  registerHomeFileDrop?(view: MolBioHomeView): void;
  projectNavigatorLeaf?(): WorkspaceLeaf | undefined;
  openProjectNavigator?(): Promise<void>;
  manifest?: { id: string };
  settings?: { layout: { homeSections: LayoutPrefs }; vaultIncludeExports?: boolean; homeRecentPaths?: string[] };
  registerEvent?(event: EventRef): void;
  saveSettings?(): Promise<void>;
  saveSettingsData?(): Promise<void>;
  saveHomeRecentPaths?(): void;
  activateMolecularWorkbench(file?: TFile | null): Promise<void>;
  activateMolecularWorkbenchCloning(file?: TFile | null): Promise<void>;
  openNotebookEntry?(): void;
  activateNotebookHomeView?(target?: NotebookPageTarget): Promise<void>;
  watchProjectVerification?(project: TFile, status: HTMLElement): () => void;
  /** Open the AB1 import with `file` already chosen as the trace's reference. */
  importSangerTrace?(file: TFile): void;
}

export interface HomeRow {
  file: TFile;
  path: string;
  title: string;
  kind: HomeEntityKind;
  /** Parsed length for plasmid maps and stored length for other notes. */
  length: number | null;
  sequencePresent: boolean | null;
  hasPlasmidBlock: boolean;
  notebookKind: ClassifiedKind;
  mtime: number;
}

interface HomeTotals {
  kinds: Record<HomeEntityKind, number>;
  notebookNotes: number;
  inventoryItems: number;
  /** Primers the Primer library lists: each list entry, or one per primer note without a list. */
  primers: number;
}

function toHomeRow(entry: VaultNoteIndexEntry, kind: HomeEntityKind): HomeRow {
  const display = noteDisplayName({ path: entry.path, frontmatter: entry.frontmatter }).title;
  return {
    file: entry.file,
    path: entry.path,
    title: kind === "project" ? homeRowTitle(display, entry.file.parent?.path) : display,
    kind,
    notebookKind: entry.notebookKind,
    length: indexedNoteLength(entry),
    sequencePresent: entry.sequencePresent,
    hasPlasmidBlock: entry.hasPlasmidBlock,
    mtime: entry.mtime,
  };
}

const cachedInventoryCounts = new WeakMap<VaultNoteIndex, {
  signature: string;
  entries: readonly VaultNoteIndexEntry[];
  count: number;
}>();

/** Home's projection over the plugin-scoped vault note index. */
class HomeIndex {
  constructor(private readonly app: App, private readonly index: VaultNoteIndex) {}

  invalidateInventoryCache(): void {
    cachedInventoryCounts.delete(this.index);
  }

  subscribe(listener: () => void): () => void {
    let suppressInitialReady = !this.index.readyState;
    return this.index.subscribe(() => {
      if (suppressInitialReady) {
        if (!this.index.readyState) return;
        suppressInitialReady = false;
        return;
      }
      listener();
    });
  }

  ensureReady(): Promise<void> {
    return this.index.ensureReady();
  }

  async snapshot(): Promise<{ rows: HomeRow[]; totals: HomeTotals }> {
    await this.ensureReady();
    await this.index.settle();
    const entries = this.index.query({ excludeShareExports: true });
    const rows: HomeRow[] = [];
    const notebookEntries = withoutRepresentedTraces(this.app, entries, entry =>
      entry.notebookKind === "trace" ? entry.frontmatter ?? {} : null);
    const allEntries = this.index.allEntries();
    const mode = teamInventoryAccessMode(this.app.vault);
    const exportRootsKey = [...this.index.getExportRoots()].sort().join("\n");
    const inventoryEntries: VaultNoteIndexEntry[] = [];
    for (const entry of allEntries) {
      if (!/\.md$/i.test(entry.path) || !entry.frontmatter) continue;
      const rawKind = entry.frontmatter["molbio-kind"];
      const isInventory = Array.isArray(rawKind)
        ? rawKind.some((value) => typeof value === "string" && value.trim().toLowerCase() === "inventory")
        : typeof rawKind === "string" && rawKind.trim().toLowerCase() === "inventory";
      if (isInventory) inventoryEntries.push(entry);
    }
    const inventorySignature = `${mode}\0${exportRootsKey}\0${inventoryEntries.map((entry) => {
      const extra = mode === "single"
        ? ""
        : `:${isTeamInventoryKnownStockPath(this.app.vault, entry.path)}:${isInventoryListingKnownPath(this.app.vault, entry.path, String(entry.frontmatter?.id ?? ""))}`;
      return `${entry.path}:${entry.mtime}:${entry.size}${extra}`;
    }).join("\0")}`;
    const cachedInventory = cachedInventoryCounts.get(this.index);
    let inventoryItems: number;
    if (
      cachedInventory
      && cachedInventory.signature === inventorySignature
      && cachedInventory.entries.length === inventoryEntries.length
      && cachedInventory.entries.every((entry, index) => entry === inventoryEntries[index])
    ) {
      inventoryItems = cachedInventory.count;
    } else {
      inventoryItems = collectInventoryFromIndexedNotes(this.app, allEntries).items.length;
      cachedInventoryCounts.set(this.index, {
        signature: inventorySignature,
        entries: inventoryEntries,
        count: inventoryItems,
      });
    }
    const totals: HomeTotals = {
      kinds: { plasmid: 0, protein: 0, primer: 0, project: 0, report: 0, entry: 0, other: 0 },
      // The MolBio notes tab leaves stocks and inventory journals to Inventory.
      // The Notebook lists a Sanger trace's note in place of the trace file, so the file is not counted beside it.
      notebookNotes: countIndexedMolBioNotes(notebookEntries.filter((entry) =>
        entry.notebookKind !== "inventory" && !isInventoryReservedNamespacePath(entry.path),
      )).total,
      inventoryItems,
      primers: 0,
    };
    for (const entry of entries) {
      if (entry.file.extension.toLowerCase() !== "md" || entry.kind === null) continue;
      const row = toHomeRow(entry, entry.kind);
      rows.push(row);
      totals.kinds[row.kind]++;
      if (row.kind === "primer") totals.primers += primerCountFromFrontmatter(entry.frontmatter) ?? 1;
    }
    return { rows, totals };
  }
}

function homeIndex(app: App, host: MolBioHomeHost): HomeIndex {
  return new HomeIndex(app, getOrCreateVaultNoteIndex(app, host));
}

/** Reveal Home, reusing an empty startup tab only while it is still empty. */
export async function openHomeView(workspace: Workspace, emptyLeaf?: WorkspaceLeaf): Promise<void> {
  const existing = workspace.getLeavesOfType(VIEW_TYPE_HOME)[0];
  const leaf = existing ?? emptyLeaf ?? workspace.getLeaf("tab");
  await leaf.loadIfDeferred();
  if (!existing && emptyLeaf && emptyLeaf.getViewState().type !== "empty") return;
  await leaf.setViewState({ type: VIEW_TYPE_HOME, active: true });
  await workspace.revealLeaf(leaf);
}

/** The note a tab shows (a markdown view or the Molecular Workbench), from its saved state. */
function leafFilePath(leaf: WorkspaceLeaf | null): string | null {
  const file = leaf?.getViewState?.().state?.file;
  return typeof file === "string" && file.length > 0 ? file : null;
}

const HOME_RECENT_PERSIST_DEBOUNCE_MS = 1500;
const pendingHomeRecentSaves = new WeakMap<MolBioHomeHost, {
  timer: ReturnType<typeof setTimeout> | null;
  dirty: boolean;
}>();

async function writeHomeRecentPaths(host: MolBioHomeHost): Promise<void> {
  if (host.saveHomeRecentPaths) return host.saveHomeRecentPaths();
  if (!host.saveSettingsData && !host.saveSettings) return;
  try {
    await (host.saveSettingsData ? host.saveSettingsData() : host.saveSettings!());
  } catch (error) {
    console.warn("MolBio: could not save Home history", error);
  }
}

export async function flushPendingHomeRecentPaths(host: MolBioHomeHost): Promise<void> {
  const pending = pendingHomeRecentSaves.get(host);
  if (!pending) return;
  if (pending.timer !== null) {
    clearTimeout(pending.timer);
    pending.timer = null;
  }
  if (!pending.dirty) return;
  pending.dirty = false;
  await writeHomeRecentPaths(host);
}

function persistHomeRecentPaths(host: MolBioHomeHost, paths: string[]): void {
  if (!host.settings) return;
  host.settings.homeRecentPaths = recentHomePaths(paths);
  if (!host.saveHomeRecentPaths && !host.saveSettingsData && !host.saveSettings) return;
  let pending = pendingHomeRecentSaves.get(host);
  if (!pending) {
    pending = { timer: null, dirty: false };
    pendingHomeRecentSaves.set(host, pending);
  }
  const entry = pending;
  entry.dirty = true;
  if (entry.timer !== null) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    entry.timer = null;
    if (!entry.dirty) return;
    entry.dirty = false;
    void writeHomeRecentPaths(host);
  }, HOME_RECENT_PERSIST_DEBOUNCE_MS);
}

export function rememberHomeOpen(host: MolBioHomeHost, path: string | null): boolean {
  if (!path || !/\.md$/i.test(path)) return false;
  if (host.settings?.homeRecentPaths?.[0] === path) return false;
  const previous = recentHomePaths(host.settings?.homeRecentPaths ?? []);
  if (previous[0] === path) return false;
  persistHomeRecentPaths(host, [path, ...previous]);
  return true;
}

export function updateHomeRecentPath(host: MolBioHomeHost, change: VaultNotePathChange): void {
  const previous = host.settings?.homeRecentPaths ?? [];
  const next = updateRecentHomePaths(previous, change);
  if (next.join("\n") !== previous.join("\n")) persistHomeRecentPaths(host, next);
}

/** Persisted opens first, then Obsidian's recent files. */
function homeOpenedPaths(app: App, host: MolBioHomeHost): string[] {
  const paths = recentHomePaths(host.settings?.homeRecentPaths ?? []);
  const recent = (app.workspace as { getLastOpenFiles?: () => string[] }).getLastOpenFiles?.() ?? [];
  return [...new Set([...paths, ...recent])];
}

/** The plasmid Home's workflows act on, and the name Home shows for it. */
export interface HomeWorkflowPlasmid {
  file: TFile;
  name: string;
  /** True when the user opened it last; false when it is the newest edited. */
  opened: boolean;
}

/** The plasmid with bases the user opened last, else the newest-modified one with bases. */
function homeWorkflowPlasmid(
  rows: readonly HomeRow[],
  openedPaths: readonly string[],
): HomeWorkflowPlasmid | null {
  const plasmids = rows.filter((r) => r.kind === "plasmid");
  const recent = homeContinueRows(plasmids.filter((r) => r.hasPlasmidBlock && r.sequencePresent === true), 1, openedPaths)[0];
  if (!recent) return null;
  // Match the display name used by Continue rows, Library, and Notebook,
  // appending the file name when another plasmid shares it.
  const name = disambiguatedTitle(
    recent.title,
    recent.file.basename,
    recent.file.parent?.path,
    repeatedTitles(plasmids.map((r) => r.title)),
  );
  return { file: recent.file, name, opened: openedPaths.includes(recent.path) };
}

/**
 * The plasmid Welcome's workflows act on, for launchers outside Home. Only a
 * plasmid with bases qualifies: a map without bases has nothing to digest or
 * align, so Welcome then offers no workflow block at all.
 */
export async function resolveHomeWorkflowPlasmid(app: App, host: MolBioHomeHost): Promise<HomeWorkflowPlasmid | null> {
  const { rows } = await homeIndex(app, host).snapshot();
  // Welcome opens over the user's tab. A plasmid open there leads, so its
  // workflows act on the plasmid on screen, not on an older open in the history.
  const open = leafFilePath(app.workspace.getMostRecentLeaf?.() ?? null);
  return homeWorkflowPlasmid(rows, [...(open ? [open] : []), ...homeOpenedPaths(app, host)]);
}

/** Show the plasmid in the Workbench, then run the workflow command on it. */
export async function runHomePlasmidWorkflow(
  app: App,
  host: MolBioHomeHost,
  file: TFile,
  commandId: string,
  label: string,
): Promise<void> {
  await host.activateMolecularWorkbench(file);
  // "Sanger trace on pUC19" imports the trace with pUC19 as its reference,
  // so the dialog does not open on "No reference".
  if (commandId === "import-ab1" && host.importSangerTrace) {
    host.importSangerTrace(file);
    return;
  }
  dispatchCommand(app, commandId, label);
}

/** The focused control, recorded so a refresh can focus its replacement. */
interface FocusAnchor {
  /** `data-home-key` of the focused control, e.g. "continue:path/to/note.md". */
  key: string;
  /** Key prefix through the colon, e.g. "continue:". */
  group: string;
  /** Position among controls of the same group, used when the key is gone. */
  index: number;
}

export class MolBioHomeView extends ItemView {
  private renderGeneration = 0;
  private offHomeSections: (() => void) | null = null;
  private offHomeIndex: (() => void) | null = null;
  private offPathChanges: (() => void) | null = null;
  private sectionDisposers: Array<() => void> = [];
  private refreshTimer: number | null = null;
  private workflowFitFrame: number | null = null;
  private readonly workflowRowMetrics = new WeakMap<HTMLElement, {
    moreWidth: number;
    buttonWidths: number[];
    gap: number;
    paddingX: number;
  }>();
  /** A vault change arrived while Home was hidden, pressed, or dragging. */
  private stale = false;
  /** The opened-note order the current page was built from. */
  private renderedOpenedKey: string | null = null;
  private renderedMarkup: string | null = null;
  private pointerDown = false;
  private dragging = false;
  private readonly index: HomeIndex;

  constructor(leaf: WorkspaceLeaf, private host: MolBioHomeHost) {
    super(leaf);
    this.index = homeIndex(this.app, host);
  }

  getViewType(): string {
    return VIEW_TYPE_HOME;
  }

  getDisplayText(): string {
    return "MolBio Home";
  }

  getIcon(): string {
    return "house";
  }

  override async onOpen(): Promise<void> {
    this.contentEl.addClass("molbio-home");
    this.host.registerHomeFileDrop?.(this);
    this.registerEvent(this.app.workspace.on("layout-change", () => this.syncSidebarButton()));
    this.offHomeSections = onHomeSectionsChanged(() => this.scheduleRefresh());
    this.offHomeIndex = this.index.subscribe(() => this.scheduleRefresh());
    this.offPathChanges = getOrCreateVaultNoteIndex(this.app, this.host).subscribePathChanges((change) => {
      updateHomeRecentPath(this.host, change);
    });
    void this.render();
    // Continue follows the notes the user opens, so note each tab that
    // becomes active. A hidden Home catches up when its tab is shown again.
    this.seedOpenedFromLeaves();
    // The plugin records each open before these handlers run, so Home also
    // refreshes when the page was built from an older opened-note order.
    this.registerEvent(this.app.workspace.on("active-leaf-change", (leaf) => {
      if (leaf === this.leaf) this.scheduleFitWorkflowRow();
      if (this.recordOpened(leaf) || this.stale || this.openedChangedSinceRender()) this.scheduleRefresh();
    }));
    // Opening a note in the already-active tab (a new plasmid or an in-place
    // link) emits no leaf change, so "opened last" also tracks file-open.
    this.registerEvent(this.app.workspace.on("file-open", (file) => {
      if (this.recordOpenedPath(file?.path ?? null) || this.openedChangedSinceRender()) this.scheduleRefresh();
    }));
    // The Inventory count follows team membership and stock ownership, which
    // change without a note edit: the events Inventory itself listens for.
    const onInventoryScope = () => {
      this.index.invalidateInventoryCache();
      this.scheduleRefresh();
    };
    const onTeamFile = (file: { path: string }, oldPath?: string) => {
      if (file.path === TEAM_INVENTORY_MARKER || oldPath === TEAM_INVENTORY_MARKER) this.scheduleRefresh();
    };
    const hostEvents = (target: unknown) => target as { on(name: string, callback: (...args: never[]) => void): EventRef };
    this.registerEvent(hostEvents(this.app.workspace).on("molbio:team-inventory-changed", onInventoryScope));
    this.registerEvent(hostEvents(this.app.vault).on("molbio:inventory-changed", onInventoryScope));
    for (const name of ["create", "delete", "rename"]) this.registerEvent(hostEvents(this.app.vault).on(name, onTeamFile));
    // Replacing a row under a press drops the click, and replacing a dragged
    // row ends the drag, so a refresh waits for both to finish.
    const doc = this.contentEl.ownerDocument;
    this.registerDomEvent(this.contentEl, "pointerdown", () => { this.pointerDown = true; });
    this.registerDomEvent(doc, "pointerup", () => this.endGesture("pointer"));
    this.registerDomEvent(doc, "pointercancel", () => this.endGesture("pointer"));
    this.registerDomEvent(this.contentEl, "dragstart", () => { this.dragging = true; });
    this.registerDomEvent(this.contentEl, "dragend", () => this.endGesture("drag"));
    this.registerDomEvent(this.contentEl, "keydown", (evt) => this.moveFocusInList(evt));
    const onLayoutPrefsChanged = () => this.scheduleRefresh();
    doc.addEventListener(LAYOUT_PREFS_CHANGED_EVENT, onLayoutPrefsChanged);
    this.register(() => doc.removeEventListener(LAYOUT_PREFS_CHANGED_EVENT, onLayoutPrefsChanged));
  }

  override onResize(): void {
    this.syncSidebarButton();
    this.scheduleFitWorkflowRow();
    if (this.stale) this.scheduleRefresh();
  }

  override async onClose(): Promise<void> {
    ++this.renderGeneration;
    this.cancelWorkflowFitFrame();
    this.offHomeSections?.();
    this.offHomeSections = null;
    this.offHomeIndex?.();
    this.offHomeIndex = null;
    this.offPathChanges?.();
    this.offPathChanges = null;
    for (const dispose of this.sectionDisposers.splice(0)) dispose();
    if (this.refreshTimer !== null) {
      window.clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    this.stale = false;
    this.pointerDown = false;
    this.dragging = false;
    this.renderedMarkup = null;
    this.contentEl.empty();
  }

  private endGesture(kind: "pointer" | "drag"): void {
    if (kind === "pointer") this.pointerDown = false;
    else this.dragging = false;
    if (this.stale && !this.pointerDown && !this.dragging) this.scheduleRefresh();
  }

  private scheduleRefresh(): void {
    if (this.refreshTimer !== null) return;
    this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = null;
      if (this.pointerDown || this.dragging || !this.contentEl.isShown()) {
        this.stale = true;
        return;
      }
      this.stale = false;
      void this.render();
    }, 150);
  }

  // ── data ──────────────────────────────────────────────────────────────────

  private async collectRows(): Promise<HomeRow[]> {
    return (await this.index.snapshot()).rows;
  }

  /** Persisted opens first, then Obsidian's recent files. */
  private openedPaths(): string[] {
    return homeOpenedPaths(this.app, this.host);
  }

  /** Tabs used before Home opened still count, by their last activation. */
  private seedOpenedFromLeaves(): void {
    if ((this.host.settings?.homeRecentPaths?.length ?? 0) > 0) return;
    const leaves: Array<{ path: string; time: number }> = [];
    this.app.workspace.iterateAllLeaves?.((leaf) => {
      const path = leafFilePath(leaf);
      if (path) leaves.push({ path, time: (leaf as WorkspaceLeaf & { activeTime?: number }).activeTime ?? 0 });
    });
    for (const leaf of leaves.sort((a, b) => a.time - b.time)) this.recordOpenedPath(leaf.path);
  }

  /** Record the note `leaf` shows. True when that changes which note was opened last. */
  private recordOpened(leaf: WorkspaceLeaf | null): boolean {
    return this.recordOpenedPath(leafFilePath(leaf));
  }

  /** Record an opened note by path. True when that changes which note was opened last. */
  private recordOpenedPath(path: string | null): boolean {
    return rememberHomeOpen(this.host, path);
  }

  private openedKey(): string {
    return recentHomePaths(this.host.settings?.homeRecentPaths ?? []).join("\n");
  }

  /** True when Continue and the workflow plasmid would rank differently now. */
  private openedChangedSinceRender(): boolean {
    return this.renderedOpenedKey !== null && this.openedKey() !== this.renderedOpenedKey;
  }

  // ── render ────────────────────────────────────────────────────────────────

  private async render(): Promise<void> {
    const generation = ++this.renderGeneration;
    const { rows, totals } = await this.index.snapshot();
    if (generation !== this.renderGeneration) return;
    const page = this.contentEl.ownerDocument.createElement("div");
    page.addClass("molbio-home-page");
    const disposers: Array<() => void> = [];
    const hasExtensions = this.renderPage(page, rows, totals, generation, disposers);
    this.commitPage(page, disposers, hasExtensions);
  }

  /**
   * Swap in a page built off-DOM, in place. The new page is attached before
   * the old one is removed, so the scroller never measures an empty view and
   * keeps its scroll position. Focus moves to the matching control while the
   * old control still holds it, so a keyboard focus ring carries over.
   * Identical markup is dropped: edits to unrelated notes change nothing.
   */
  private commitPage(next: HTMLElement, disposers: Array<() => void>, hasExtensions: boolean): void {
    const root = this.contentEl;
    const previous = Array.from(root.children);
    const current = previous.length === 1 ? previous[0] : null;
    const markup = hasExtensions ? null : next.innerHTML;
    if (markup !== null && current?.classList.contains("molbio-home-page") && this.renderedMarkup === markup) {
      for (const dispose of disposers) dispose();
      return;
    }
    const active = root.ownerDocument.activeElement;
    const anchor = active && this.contentEl.contains(this.contentEl.ownerDocument.activeElement)
      ? this.focusAnchor(active)
      : null;
    const scrollTop = root.scrollTop;
    this.cancelWorkflowFitFrame();
    root.appendChild(next);
    this.fitWorkflowRow(next);
    if (anchor) this.restoreFocus(next, anchor);
    for (const dispose of this.sectionDisposers.splice(0)) dispose();
    for (const el of previous) el.remove();
    this.sectionDisposers = disposers;
    this.renderedMarkup = markup;
    root.scrollTop = scrollTop;
  }

  private focusAnchor(active: Element): FocusAnchor | null {
    const keyed = active.closest<HTMLElement>("[data-home-key]");
    const key = keyed?.dataset.homeKey;
    if (!keyed || !key) return null;
    const group = key.slice(0, key.indexOf(":") + 1);
    const peers = this.keyedControls(this.contentEl).filter((el) => el.dataset.homeKey?.startsWith(group));
    return { key, group, index: Math.max(0, peers.indexOf(keyed)) };
  }

  /** Focus the same control, else its neighbour in the same group, else the first control. */
  private restoreFocus(page: HTMLElement, anchor: FocusAnchor): void {
    const controls = this.keyedControls(page);
    const peers = controls.filter((el) => el.dataset.homeKey?.startsWith(anchor.group));
    const target = controls.find((el) => el.dataset.homeKey === anchor.key)
      ?? peers[Math.min(anchor.index, peers.length - 1)]
      ?? controls[0];
    target?.focus({ preventScroll: true });
  }

  private keyedControls(scope: HTMLElement): HTMLElement[] {
    return Array.from(scope.querySelectorAll<HTMLElement>("[data-home-key]"))
      .filter((el) => !el.hidden && !(el as HTMLButtonElement).disabled);
  }

  private cancelWorkflowFitFrame(): void {
    if (this.workflowFitFrame !== null && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(this.workflowFitFrame);
    }
    this.workflowFitFrame = null;
  }

  private scheduleFitWorkflowRow(): void {
    const row = this.contentEl.querySelector<HTMLElement>(".molbio-home-workflows");
    if (!row) return;
    // Coalesce burst resize notifications onto one animation frame once button
    // widths have been measured; environments without layout metrics stay synchronous.
    if (!this.workflowRowMetrics.has(row) || typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
      this.fitWorkflowRow(this.contentEl);
      return;
    }
    if (this.workflowFitFrame !== null) return;
    this.workflowFitFrame = window.requestAnimationFrame(() => {
      this.workflowFitFrame = null;
      this.fitWorkflowRow(this.contentEl);
    });
  }

  private fitWorkflowRow(scope: HTMLElement): void {
    const row = scope.querySelector<HTMLElement>(".molbio-home-workflows");
    if (!row?.clientWidth) return;
    const more = row.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]');
    if (!more) return;
    const buttons = Array.from(row.querySelectorAll("button")).filter((button) => button !== more);
    const available = row.clientWidth;
    const focused = row.ownerDocument.activeElement;

    // Reuse cached widths when font/zoom sizing is unchanged so resizes do not
    // unhide buttons or alternate layout reads with DOM writes.
    let metrics = this.workflowRowMetrics.get(row);
    if (metrics) {
      const liveMoreWidth = more.getBoundingClientRect().width || more.offsetWidth;
      if (liveMoreWidth > 0 && Math.abs(liveMoreWidth - metrics.moreWidth) > 0.5) {
        metrics = undefined;
      }
    }
    if (!metrics) {
      const anyHidden = buttons.some((button) => button.hidden);
      if (anyHidden) {
        for (const button of buttons) button.hidden = false;
      }
      const moreWidth = more.getBoundingClientRect().width || more.offsetWidth;
      const buttonWidths = buttons.map((button) => button.getBoundingClientRect().width || button.offsetWidth);
      const style = row.ownerDocument.defaultView?.getComputedStyle(row);
      const rawGap = style?.columnGap && style.columnGap !== "normal" ? style.columnGap : style?.gap;
      const gap = parseFloat(rawGap || "") || 0;
      const paddingX = (parseFloat(style?.paddingLeft || "") || 0) + (parseFloat(style?.paddingRight || "") || 0);
      if (moreWidth > 0 && buttonWidths.every((width) => width > 0)) {
        metrics = { moreWidth, buttonWidths, gap, paddingX };
        this.workflowRowMetrics.set(row, metrics);
      } else {
        // Fallback for layout-less DOM environments exposing only clientWidth/scrollWidth.
        if (!anyHidden) {
          for (const button of buttons) button.hidden = false;
        }
        for (let i = buttons.length - 1; i >= 0; i--) {
          if (row.scrollWidth <= available) break;
          if (buttons[i] === focused) more.focus({ preventScroll: true });
          buttons[i].hidden = true;
        }
        return;
      }
    }

    // Reserve room for More tools first, then keep leading actions that fit.
    const budget = Math.max(0, available - metrics.paddingX);
    let used = metrics.moreWidth;
    let visibleCount = 0;
    for (let i = 0; i < metrics.buttonWidths.length; i++) {
      const nextUsed = used + metrics.gap + metrics.buttonWidths[i];
      if (nextUsed > budget) break;
      used = nextUsed;
      visibleCount = i + 1;
    }

    // Apply final visibility in a single write pass, moving focus before hiding.
    for (let i = 0; i < buttons.length; i++) {
      const shouldHide = i >= visibleCount;
      if (shouldHide && buttons[i] === focused) more.focus({ preventScroll: true });
      if (buttons[i].hidden !== shouldHide) buttons[i].hidden = shouldHide;
    }
  }

  /** Arrow keys, Home, and End move between rows of a list; Tab still visits every row. */
  private moveFocusInList(evt: KeyboardEvent): void {
    if (evt.altKey || evt.ctrlKey || evt.metaKey || evt.shiftKey) return;
    if (evt.key !== "ArrowDown" && evt.key !== "ArrowUp" && evt.key !== "Home" && evt.key !== "End") return;
    const target = (evt.target as Element | null)?.closest<HTMLElement>("[data-home-key]") ?? null;
    const list = target?.closest<HTMLElement>("[data-home-nav]") ?? null;
    if (!target || !list) return;
    const items = this.keyedControls(list);
    const index = items.indexOf(target);
    if (index < 0) return;
    let next = index;
    if (evt.key === "ArrowDown") next = Math.min(items.length - 1, index + 1);
    else if (evt.key === "ArrowUp") next = Math.max(0, index - 1);
    else if (evt.key === "Home") next = 0;
    else next = items.length - 1;
    evt.preventDefault();
    items[next]?.focus();
  }

  private projectSidebar() {
    const leaf = this.host.projectNavigatorLeaf?.();
    if (!leaf) return;
    const root = leaf.getRoot();
    const { leftSplit, rightSplit } = this.app.workspace;
    const dock = [leftSplit, rightSplit].find(split => split === root);
    if (dock) return { dock, visible: !dock.collapsed && leaf.view.containerEl.isShown() };
  }

  private syncSidebarButton(button = this.contentEl.querySelector<HTMLButtonElement>(".molbio-home-sidebar")): void {
    if (!button) return;
    const sidebar = this.projectSidebar();
    const showing = sidebar?.visible;
    const side = sidebar && sidebar.dock === this.app.workspace.rightSplit ? "right" : "left";
    const label = showing ? "Hide project sidebar" : "Open project sidebar";
    if (button.textContent === label && button.dataset.side === side) return;
    button.dataset.side = side;
    button.replaceChildren();
    setIcon(button.createSpan({ attr: { "aria-hidden": "true" } }), `panel-${side}-${showing ? "close" : "open"}`);
    button.createSpan({ text: label });
  }

  private renderPage(page: HTMLElement, rows: HomeRow[], totals: HomeTotals, generation: number, disposers: Array<() => void>): boolean {
    const counts = totals.kinds;

    const hero = page.createDiv({ cls: "molbio-home-hero" });
    const heading = hero.createEl("h1", { cls: "molbio-home-title" });
    renderHomeMark(heading);
    heading.createSpan({ text: "MolBio Home" });
    const sidebar = this.createHomeButton(hero, "molbio-home-sidebar", () => {
      const current = this.projectSidebar();
      if (current?.visible) {
        current.dock.collapse();
        this.syncSidebarButton(sidebar);
      } else if (this.host.openProjectNavigator) {
        void this.host.openProjectNavigator().then(() => this.syncSidebarButton());
      } else {
        dispatchCommand(this.app, "open-project-navigator", "Project sidebar");
      }
    });
    sidebar.dataset.homeKey = "nav:projects";
    this.syncSidebarButton(sidebar);

    const samples = this.createHomeButton(page, "molbio-home-tour", () => {
      dispatchCommand(this.app, "explore-samples", "Explore samples");
    });
    samples.dataset.homeKey = "nav:samples";
    setIcon(samples.createSpan({ cls: "molbio-home-tour-icon", attr: { "aria-hidden": "true" } }), "gallery-horizontal-end");
    const text = samples.createSpan({ cls: "molbio-home-tour-text" });
    text.createEl("strong", { text: "Explore samples" });
    const sampleContents = "Project, notebook entry, inventory, MSA and cloning scheme";
    if (rows.length === 0) text.createSpan({ text: sampleContents });
    else {
      samples.title = sampleContents;
      samples.setAttribute("aria-description", sampleContents);
    }
    setIcon(samples.createSpan({ attr: { "aria-hidden": "true" } }), "chevron-right");

    // The index already applies the shared vault scope, so counts and rows
    // name the same notes as the Notebook destination.
    const listed = rows;
    const projects = listed.filter((r) => r.kind === "project").sort((a, b) => b.mtime - a.mtime);
    this.renderedOpenedKey = this.openedKey();
    const openedPaths = this.openedPaths();
    const opened = new Set(openedPaths);
    // A project shows once on Home: as its chip under Projects, the section
    // made for projects. Continue keeps a project only when Projects is
    // hidden or the project is past the eight chips Projects shows.
    const projectsShown = applyLayoutPrefs(
      [...BUILT_IN_HOME_SECTIONS.map((section) => section.id), ...homeSections([]).map((section) => section.id)],
      this.host.settings?.layout.homeSections,
    ).includes("projects");
    const projectChipPaths = new Set(projectsShown ? projects.slice(0, 8).map((p) => p.path) : []);
    const recentRows = homeContinueRows(listed, Number.POSITIVE_INFINITY, openedPaths)
      .filter((r) => !projectChipPaths.has(r.path));
    const continueEntries = homeContinueEntries(recentRows, HOME_CONTINUE_LIMIT, (r) => opened.has(r.path));
    const continueRows = continueEntries.flatMap((entry) => entry.type === "row" ? [entry.row] : entry.rows);
    const builtIns: HomeSectionEntry[] = [
      { ...BUILT_IN_HOME_SECTIONS[0], render: (containerEl) => {
        // The section stays at zero projects: it is where a new project starts.
        const sec = containerEl;
        if (projects.length === 0) {
          sec.createEl("p", {
            cls: "molbio-home-project-hint",
            text: "Group notebook entries and link inventory stocks.",
          });
        }
        const chips = sec.createDiv({ cls: "molbio-home-chips", attr: { "data-home-nav": "projects" } });
        const visibleProjects = projects.slice(0, 8);
        const repeatedProjects = repeatedTitles(visibleProjects.map((p) => p.title));
        for (const p of visibleProjects) {
          const chip = this.fileRow(chips, "molbio-home-chip", p, `project:${p.file.path}`);
          setIcon(chip.createSpan({ cls: "molbio-home-chip-icon", attr: { "aria-hidden": "true" } }), "folder");
          const text = chip.createSpan({ cls: "molbio-home-item-text" });
          text.createSpan({ cls: "molbio-home-chip-label", text: p.title });
          if (repeatedProjects.has(p.title)) {
            const folder = text.createSpan({
              cls: "molbio-home-item-path",
              text: middleTruncatePath(homeFolderLabel(p.file.parent?.path)),
            });
            setTooltip(folder, p.file.path);
          }
          if (this.host.watchProjectVerification) {
            const standing = text.createSpan({ cls: "molbio-home-item-path" });
            standing.hidden = true;
            disposers.push(this.host.watchProjectVerification(p.file, standing));
          }
        }
        if (projects.length) {
          const allProjects = this.createHomeButton(
            chips,
            "molbio-home-chip",
            () => { this.openNotebookTab({ tab: "projects" }); },
            "Browse all projects in Notebook",
          );
          allProjects.dataset.homeKey = "projects-all:notebook";
          setIcon(allProjects.createSpan({ cls: "molbio-home-chip-icon", attr: { "aria-hidden": "true" } }), "folders");
          allProjects.createSpan({ cls: "molbio-home-chip-label", text: projects.length > 8 ? `Browse all ${projects.length} projects` : "All projects" });
        }
        // The same project-record dialog as Notebook > New… > Project record.
        const newProject = this.createHomeButton(
          chips,
          projects.length ? "molbio-home-chip molbio-home-chip--add" : "molbio-home-chip molbio-home-chip--add is-primary",
          () => { dispatchCommand(this.app, "new-project-record", "New project"); },
          "New project",
        );
        newProject.dataset.homeKey = "projects-new:record";
        setIcon(newProject.createSpan({ cls: "molbio-home-chip-icon", attr: { "aria-hidden": "true" } }), "plus");
        newProject.createSpan({ cls: "molbio-home-chip-label", text: "New project" });
      } },
      { ...BUILT_IN_HOME_SECTIONS[1], render: (containerEl) => {
        const cont = containerEl;
        if (continueRows.length === 0) {
          containerEl.remove();
          return;
        }
        // Rows that share a name show their folder so they can be told apart.
        const repeated = repeatedTitles(listed.map((row) => row.title));
        const list = cont.createDiv({
          cls: "molbio-home-list",
          attr: { role: "group", "aria-label": "Recently opened and modified notes", "data-home-nav": "continue" },
        });
        for (const entry of continueEntries) {
          if (entry.type === "row") this.continueRow(list, entry.row, repeated.has(entry.row.title));
          else this.reportRunRow(list, entry.rows);
        }
        if (recentRows.length > homeContinueEntryRowCount(continueEntries)) {
          const more = this.createHomeButton(cont, "molbio-home-more", () => {
            this.openNotebookTab({ tab: "start", openedPaths: this.openedPaths() });
          });
          more.dataset.homeKey = "continue-more:notebook";
          more.setText("Show all in Notebook");
        }
      } },
      { ...BUILT_IN_HOME_SECTIONS[2], render: (containerEl) => {
        const start = containerEl;
        const startRow = start.createDiv({ cls: "molbio-home-start" });
        const workflowPlasmid = homeWorkflowPlasmid(listed, openedPaths);
        this.startButton(startRow, "notebook-pen", "New entry", "new-notebook-entry", continueRows.length > 0 || projectChipPaths.size > 0,
          () => this.host.openNotebookEntry
            ? this.host.openNotebookEntry()
            : dispatchCommand(this.app, "new-notebook-entry", "New entry"));
        // Named like the dialog it opens.
        this.startButton(startRow, "plus", "Start with a sequence", "new-plasmid", false);
        this.startButton(startRow, "upload", HOME_IMPORT_LABEL, "import-sequence-files", false);
        if (!workflowPlasmid && counts.plasmid === 0) return;
        // The same focused Cloning workspace the workbench dock launches — keep
        // one label + glyph for one command so the two launchers read as the same
        // task rather than sending Home users into the all-tools catalog. The
        // label matches the workspace heading, "Build a construct".
        // The plasmid the user opened last, else the newest-modified one.
        const planningFile = workflowPlasmid?.file ?? null;
        const planningName = workflowPlasmid?.name ?? "";
        const planButton = this.startButton(
          startRow,
          "wand-sparkles",
          "Build a construct",
          "open-cloning-workbench",
          false,
          () => { void this.host.activateMolecularWorkbenchCloning(planningFile); },
        );
        // With a plasmid, this line names the one the workflows act on and sits
        // above them; without one, it says why the workflows are missing.
        const context = start.createEl("p", {
          cls: "molbio-home-start-context",
          attr: { role: "note" },
        });
        if (planningFile) {
          // Keep the first tools in one row and the rest in a menu on that row.
          const workflows = start.createDiv({
            cls: "molbio-home-start molbio-home-workflows",
            attr: { role: "group", "aria-label": `Workflows for ${planningName}` },
          });
          const buttons = HOME_PLASMID_WORKFLOWS.slice(0, 3).map((workflow) => {
            const button = this.startButton(
              workflows,
              workflow.icon,
              workflow.label,
              workflow.commandId,
              false,
              () => { void runHomePlasmidWorkflow(this.app, this.host, planningFile, workflow.commandId, workflow.label); },
            );
            button.addClass("is-quiet");
            button.dataset.homeKey = `workflow:${workflow.commandId}`;
            button.setAttribute("aria-label", `${workflow.label} on ${planningName}`);
            return button;
          });
          const more = this.startButton(workflows, "chevron-down", "More tools", "more-plasmid-tools", false, () => {
            const menu = new Menu();
            for (const [index, workflow] of HOME_PLASMID_WORKFLOWS.entries()) {
              if (buttons[index] && !buttons[index].hidden) continue;
              menu.addItem((item) => item.setTitle(workflow.label).setIcon(workflow.icon).onClick(() => {
                void runHomePlasmidWorkflow(this.app, this.host, planningFile, workflow.commandId, workflow.label);
              }));
            }
            const rect = more.getBoundingClientRect();
            menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 }, more.ownerDocument);
          });
          more.addClass("is-quiet");
          more.dataset.homeKey = "workflow:more-plasmid-tools";
          more.setAttribute("aria-haspopup", "menu");
          // The context row is a wrapping flex container, so each text run is its
          // own flex item: the name and its comma share one item so the comma can
          // never wrap onto a new line by itself, and only the name is bold (and
          // ellipsized when long). The edge spaces keep the sentence readable as
          // text (screen readers, copy); a flex item trims them, so the layout is
          // unchanged.
          context.appendText("Tools below use ");
          const nameRun = context.createSpan({ cls: "molbio-home-start-context-lead" });
          nameRun.createEl("strong", {
            cls: "molbio-home-start-context-name",
            text: planningName,
          });
          nameRun.appendText(",");
          const openedHere = this.host.settings?.homeRecentPaths?.includes(planningFile.path);
          const fromRecent = openedHere ? " the plasmid you opened last." : " from your recent files.";
          context.createSpan({
            cls: "molbio-home-start-context-reason",
            text: workflowPlasmid?.opened ? fromRecent : " your most recently edited plasmid.",
          });
          planButton.setAttribute("aria-label", `Build a construct from ${planningName}`);
        } else {
          const reason = counts.plasmid > 0
            ? "Add a sequence to a plasmid to build a construct."
            : "Create or import a plasmid before building a construct.";
          context.setText(reason);
          planButton.disabled = true;
          planButton.setAttribute("aria-label", `Build a construct — ${reason}`);
        }

      } },
      { ...BUILT_IN_HOME_SECTIONS[3], render: (containerEl) => {
        const browse = containerEl;
        const cards = browse.createDiv({ cls: "molbio-home-cards" });
        this.card(cards, "library-big", "Plasmids", this.countLabel(counts.plasmid, "plasmid", "Plasmids & vectors"), "open-library");
        this.card(cards, "test-tubes", "Inventory", this.countLabel(totals.inventoryItems, "registered stock", "0 registered stocks"), "open-inventory");
        // Named like the dialog it opens, with the primers that dialog lists.
        this.card(cards, "ruler", "Primer library", this.countLabel(totals.primers, "primer", "Oligos & orders"), "primer-library");
        this.card(cards, "notebook-text", "Notebook", this.countLabel(totals.notebookNotes, "MolBio note", "Entries, projects, reports"), "open-notebook-index");
        if (listed.some(row => (row.kind === "plasmid" || row.kind === "primer") && isGeneratedFolderPath(row.path, "Samples"))) {
          browse.createEl("p", {
            cls: "molbio-home-library-note",
            text: "Counts include samples except in Inventory.",
          });
        }
      } },
    ];
    const entries = homeSections([builtIns[3], builtIns[0], builtIns[2], builtIns[1]]);
    const ordered = applyLayoutPrefs(entries.map((entry) => entry.id), this.host.settings?.layout.homeSections);
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    for (const id of ordered) this.renderSection(page, byId.get(id)!, generation, disposers);
    const footer = page.createDiv({ cls: "molbio-home-section molbio-home-footer" });
    // Welcome comes back from here, not only from the command palette.
    const welcome = this.createHomeButton(footer, "molbio-home-more", () => {
      dispatchCommand(this.app, "show-welcome", "Welcome");
    });
    welcome.dataset.homeKey = "footer:welcome";
    welcome.setText("Welcome");
    // This picker creates an individual plasmid independently of the sample project.
    const picker = this.createHomeButton(footer, "molbio-home-more", () => {
      dispatchCommand(this.app, "create-plasmid-from-sample", "Sample plasmids");
    });
    picker.dataset.homeKey = "footer:samples";
    picker.setText("Plasmid picker");
    // The starter Bases are tables of the same notes; this opens them or offers to create them.
    const tableViews = this.createHomeButton(footer, "molbio-home-more", () => {
      dispatchCommand(this.app, "open-table-views", "Table views");
    });
    tableViews.dataset.homeKey = "footer:table-views";
    tableViews.setText("Table views");
    const help = this.createHomeButton(footer, "molbio-home-more", () => {
      dispatchCommand(this.app, "show-shortcuts", "Help");
    });
    help.dataset.homeKey = "footer:help";
    help.setText("Help");
    const customize = this.createHomeButton(footer, "molbio-home-more", () => this.openHomeLayoutSettings());
    customize.dataset.homeKey = "settings:layout";
    customize.setText("Customize Home");
    return entries.length > builtIns.length;
  }

  /** Open Notebook on one tab, or through its command when the host cannot pick a tab. */
  private openNotebookTab(target: NotebookPageTarget): void {
    if (!this.host.activateNotebookHomeView) {
      if (target.tab === "projects") dispatchCommand(this.app, "open-notebook-home-projects", "Notebook Projects");
      else dispatchCommand(this.app, "open-notebook-index", "Notebook");
      return;
    }
    void this.host.activateNotebookHomeView(target).catch((error) => notify.error("Open Notebook", error));
  }

  private openHomeLayoutSettings(): void {
    const setting = (this.app as typeof this.app & {
      setting?: {
        open?: () => void;
        openTabById?: (id: string) => unknown;
        activeTab?: { revealLayoutSettings?: () => void } | null;
      };
    }).setting;
    if (typeof setting?.open !== "function") return;
    setting.open();
    if (typeof setting.openTabById !== "function" || !this.host.manifest?.id) return;
    try {
      setting.openTabById(this.host.manifest.id);
      // Layout is collapsed by default; the MolBio tab opens it and scrolls to it.
      window.requestAnimationFrame(() => setting.activeTab?.revealLayoutSettings?.());
    } catch { /* Settings is already open if tab navigation is unavailable. */ }
  }

  // ── render helpers ──────────────────────────────────────────────────────────

  private countLabel(n: number, noun: string, whenEmpty: string): string {
    if (n <= 0) return whenEmpty;
    return `${n} ${noun}${n === 1 ? "" : "s"}`;
  }

  private section(parent: HTMLElement, entry: HomeSectionEntry): HTMLElement {
    const sec = parent.createDiv({ cls: "molbio-home-section", attr: { "data-molbio-section": entry.id } });
    sec.createEl("h2", { cls: "molbio-home-section-title", text: entry.title });
    return sec;
  }

  private renderSection(page: HTMLElement, entry: HomeSectionEntry, generation: number, disposers: Array<() => void>): void {
    const section = this.section(page, entry);
    const fail = (error: unknown): void => {
      console.error(`MolBio Home section "${entry.id}" failed:`, error);
      if (generation !== this.renderGeneration) return;
      section.querySelectorAll(":scope > :not(h2)").forEach((element) => element.remove());
      section.createEl("p", { cls: "molbio-home-start-context", text: "This section failed to load." });
    };
    try {
      const result = entry.render(section, { app: this.app, refresh: () => this.scheduleRefresh() });
      if (result instanceof Promise) {
        void result.then((dispose) => {
          if (typeof dispose !== "function") return;
          if (generation !== this.renderGeneration) dispose();
          else disposers.push(dispose);
        }).catch(fail);
      } else if (typeof result === "function") disposers.push(result);
    } catch (error) { fail(error); }
  }

  /** One Continue row: kind glyph, note title, optional folder, and size. */
  private continueRow(list: HTMLElement, row: HomeRow, showFolder: boolean): void {
    const item = this.fileRow(list, "molbio-home-item", row, `continue:${row.file.path}`);
    const kindLabel = homeKindLabel(row.kind);
    const glyph = item.createSpan({ cls: "molbio-home-item-glyph", attr: { "aria-hidden": "true" } });
    setIcon(glyph, homeIconForKind(row.kind));
    setTooltip(glyph, kindLabel);
    const text = item.createSpan({ cls: "molbio-home-item-text" });
    const title = row.kind === "plasmid"
      ? disambiguatedTitle(row.title, row.file.basename, row.file.parent?.path, showFolder ? new Set([row.title]) : new Set())
      : row.title;
    text.createSpan({ cls: "molbio-home-item-name", text: title });
    if (showFolder && row.kind !== "plasmid") {
      const folder = text.createSpan({
        cls: "molbio-home-item-path",
        text: middleTruncatePath(homeFolderLabel(row.file.parent?.path)),
      });
      setTooltip(folder, row.file.path);
    }
    item.createSpan({ cls: "molbio-sr-only", text: kindLabel });
    // Right cluster: meaningful metadata (size) + recency, not an orphaned time.
    const meta = item.createSpan({ cls: "molbio-home-item-meta" });
    const size = formatHomeLength(row.length, row.kind);
    if (size) meta.createSpan({ cls: "molbio-home-item-bp", text: size });
  }

  /**
   * One line for a run of generated reports: the count and newest report name.
   * It opens the Reports tab in Notebook, which lists them.
   */
  private reportRunRow(list: HTMLElement, reports: HomeRow[]): void {
    const newest = reports[0];
    const label = `${reports.length} reports`;
    const item = this.createHomeButton(list, "molbio-home-item molbio-home-item--group", () => this.openNotebookTab({ tab: "reports" }));
    item.dataset.homeKey = `continue-reports:${newest.path}`;
    const glyph = item.createSpan({ cls: "molbio-home-item-glyph", attr: { "aria-hidden": "true" } });
    setIcon(glyph, homeIconForKind("report"));
    const text = item.createSpan({ cls: "molbio-home-item-text" });
    text.createSpan({ cls: "molbio-home-item-name", text: label });
    text.createSpan({ cls: "molbio-home-item-path", text: `Latest: ${newest.title}` });
    // A native title keeps the visible text as the accessible name.
    item.setAttribute("title", "Open the Reports tab in Notebook");
  }

  /**
   * A row for a note. Its accessible name comes from its content, and it
   * follows the file explorer's conventions (see the module comment).
   */
  private fileRow(parent: HTMLElement, cls: string, row: HomeRow, key: string): HTMLButtonElement {
    const el = this.createHomeButton(parent, cls);
    el.dataset.homeKey = key;
    el.dataset.path = row.file.path;
    const file = row.file;
    attachFileRowConventions(this.app, el, () => {
      // TFile objects follow renames; a deleted note resolves to null.
      const live = this.app.vault.getAbstractFileByPath(file.path);
      return live instanceof TFile ? live : null;
    }, {
      source: HOME_HOVER_SOURCE,
      hoverParent: this,
      leaf: this.leaf,
      extendMenu: row.kind === "plasmid" ? (menu) => this.addWorkbenchItem(menu, file) : undefined,
    });
    return el;
  }

  private addWorkbenchItem(menu: Menu, file: TFile): void {
    menu.addItem((item) => item
      .setSection("open")
      .setTitle("Open in molecular workbench")
      .setIcon("dna")
      .onClick(() => { void this.host.activateMolecularWorkbench(file); }));
  }

  private card(parent: HTMLElement, icon: string, label: string, sub: string, commandId: string): void {
    const card = this.createHomeButton(
      parent,
      "molbio-home-card",
      () => { dispatchCommand(this.app, commandId, label); },
      `Open ${label}`,
    );
    card.dataset.homeKey = `browse:${commandId}`;
    setIcon(card.createSpan({ cls: "molbio-home-card-icon", attr: { "aria-hidden": "true" } }), icon);
    const body = card.createSpan({ cls: "molbio-home-card-body" });
    body.createSpan({ cls: "molbio-home-card-label", text: label });
    body.createSpan({ cls: "molbio-home-card-sub", text: sub });
  }

  private startButton(
    parent: HTMLElement,
    icon: string,
    label: string,
    commandId: string,
    primary: boolean,
    onClick?: () => void,
  ): HTMLButtonElement {
    const btn = this.createHomeButton(
      parent,
      primary ? "molbio-home-start-btn is-primary" : "molbio-home-start-btn",
      onClick ?? (() => { dispatchCommand(this.app, commandId, label); }),
      label,
    );
    btn.dataset.homeKey = `start:${commandId}`;
    setIcon(btn.createSpan({ cls: "molbio-home-start-icon", attr: { "aria-hidden": "true" } }), icon);
    btn.createSpan({ cls: "molbio-home-start-label", text: label });
    return btn;
  }

  /**
   * A native button. Pass `ariaLabel` only when the visible text is not the
   * right name: Obsidian shows an aria-label as a hover tooltip.
   */
  private createHomeButton(parent: HTMLElement, cls: string, handler?: () => void, ariaLabel?: string): HTMLButtonElement {
    const button = parent.createEl("button", {
      cls,
      attr: ariaLabel ? { type: "button", "aria-label": ariaLabel } : { type: "button" },
    });
    if (handler) button.addEventListener("click", handler);
    return button;
  }
}
