import type { App, Constructor, TFile, View, WorkspaceLeaf } from "obsidian";
import type { WorkbenchMapProjection, WorkbenchTab } from "./molecular-workbench-state";

const MOLECULAR_WORKBENCH_VIEW_TYPE = "molbio-molecular-workbench";
export const MOLBIO_WORKBENCH_FILE_CHANGE_EVENT = "molbio-workbench-file-change";

export interface MolecularWorkbenchFileChange {
  filePath: string | null;
  /** The Workbench leaf that changed file; absent from older senders. */
  leaf?: WorkspaceLeaf | null;
}

/**
 * Workbench leaves, the active one first, then the most recently active.
 * Obsidian stamps `activeTime` on a leaf whenever it becomes active; leaves
 * never activated this session (restored background tabs) keep layout order.
 * Every path that needs "the" Workbench (commands, agent context, bridge,
 * feature search) goes through this one ordering.
 */
export function workbenchLeavesByRecency(app: App): WorkspaceLeaf[] {
  const leaves = app.workspace.getLeavesOfType?.(MOLECULAR_WORKBENCH_VIEW_TYPE) ?? [];
  // Every view is an Object, so asking for that type returns whichever view has focus.
  const active = app.workspace.getActiveViewOfType?.(Object as unknown as Constructor<View>)?.leaf ?? null;
  return leaves
    .map((leaf, index) => ({
      leaf,
      index,
      time: leaf === active ? Number.POSITIVE_INFINITY : leafActiveTime(leaf),
    }))
    .sort((a, b) => b.time - a.time || a.index - b.index)
    .map((entry) => entry.leaf);
}

function leafActiveTime(leaf: WorkspaceLeaf): number {
  const time = (leaf as WorkspaceLeaf & { activeTime?: unknown }).activeTime;
  return typeof time === "number" && Number.isFinite(time) ? time : 0;
}

/** The file a Workbench leaf shows, including a deferred leaf's saved file. */
export function workbenchLeafFilePath(leaf: WorkspaceLeaf): string | null {
  const view = leaf.view as { getCurrentFile?: () => TFile | null } | undefined;
  if (typeof view?.getCurrentFile === "function") return view.getCurrentFile()?.path ?? null;
  const state = leaf.getViewState?.().state;
  const path = state && typeof state === "object" ? (state as Record<string, unknown>).file : null;
  return typeof path === "string" ? path : null;
}

/** The active-or-most-recent Workbench leaf, limited to one file when given. */
export function resolveWorkbenchLeaf(app: App, filePath?: string | null): WorkspaceLeaf | null {
  for (const leaf of workbenchLeavesByRecency(app)) {
    if (!filePath || workbenchLeafFilePath(leaf) === filePath) return leaf;
  }
  return null;
}

/**
 * True for the active-or-most-recent Workbench tab while it is on screen:
 * the only tab whose file changes may redirect shared panels such as the
 * plasmid side panel's Activity. Background tabs load without redirecting.
 */
export function isWorkbenchLeafInView(app: App, leaf: WorkspaceLeaf): boolean {
  if (resolveWorkbenchLeaf(app) !== leaf) return false;
  const containerEl = (leaf.view as { containerEl?: HTMLElement } | undefined)?.containerEl;
  return typeof containerEl?.isShown !== "function" || containerEl.isShown();
}

function isWorkbenchLeafShown(leaf: WorkspaceLeaf): boolean {
  const containerEl = (leaf.view as { containerEl?: HTMLElement } | undefined)?.containerEl;
  return typeof containerEl?.isShown === "function"
    ? containerEl.isShown()
    : Boolean(containerEl?.isConnected && !containerEl.closest("[hidden]"));
}

export const WORKBENCH_FOCUSABLE_SELECTOR =
  "input:not([disabled]):not([type='hidden']), textarea:not([disabled]), select:not([disabled]), button:not([disabled]), a[href], [tabindex]:not([tabindex='-1'])";

/** Focus `el` when mounted, visible, enabled, and not inside `excludeSelector`. */
export function tryFocusElement(
  el: Element | null | undefined,
  excludeSelector?: string,
): boolean {
  if (!el || !el.isConnected) return false;
  if (el.closest("[hidden], [inert], [aria-hidden='true']")) return false;
  if (excludeSelector && el.closest(excludeSelector)) return false;
  if ("disabled" in el && (el as HTMLButtonElement).disabled) return false;
  const focusable = el as HTMLElement;
  if (typeof focusable.focus !== "function") return false;
  const doc = el.ownerDocument;
  const style = doc?.defaultView?.getComputedStyle?.(el);
  if (style && (style.display === "none" || style.visibility === "hidden")) return false;
  focusable.focus({ preventScroll: true });
  return doc?.activeElement === el;
}

/** Focus the first visible enabled control inside `container`. */
export function focusFirstIn(
  container: Element | null | undefined,
  selector = WORKBENCH_FOCUSABLE_SELECTOR,
  excludeSelector?: string,
): boolean {
  if (!container) return false;
  for (const candidate of Array.from(container.querySelectorAll(selector))) {
    if (tryFocusElement(candidate, excludeSelector)) return true;
  }
  return false;
}

/** Prefer a visible Workbench leaf showing `filePath`, then any visible Workbench leaf, then a matching leaf. */
export function resolveVisibleWorkbenchLeaf(app: App, filePath?: string | null): WorkspaceLeaf | null {
  const leaves = workbenchLeavesByRecency(app);
  if (filePath) {
    const visibleMatch = leaves.find(
      (leaf) => workbenchLeafFilePath(leaf) === filePath && isWorkbenchLeafShown(leaf),
    );
    if (visibleMatch) return visibleMatch;
  }
  const anyVisible = leaves.find((leaf) => isWorkbenchLeafShown(leaf));
  if (anyVisible) return anyVisible;
  if (filePath) {
    const anyMatch = leaves.find((leaf) => workbenchLeafFilePath(leaf) === filePath);
    if (anyMatch) return anyMatch;
  }
  return leaves[0] ?? null;
}

/** Move keyboard focus into `leaf`'s current Workbench pane, falling back to its first control or container. */
export function focusWorkbenchLeafView(leaf: WorkspaceLeaf | null | undefined): boolean {
  if (!leaf) return false;
  const view = leaf.view as {
    focusCurrentPane?: () => boolean;
    contentEl?: HTMLElement;
    containerEl?: HTMLElement;
  } | undefined;
  if (typeof view?.focusCurrentPane === "function" && view.focusCurrentPane()) {
    return true;
  }
  const root = view?.contentEl ?? view?.containerEl;
  if (!root?.isConnected || root.closest("[hidden], [inert]")) return false;
  if (focusFirstIn(root)) return true;
  if (!root.hasAttribute("tabindex")) root.tabIndex = -1;
  return tryFocusElement(root);
}

/** Activate `leaf`, move keyboard focus into its current pane, and re-apply after an async reveal. */
export function returnFocusToWorkbenchLeaf(app: App, leaf: WorkspaceLeaf | null | undefined): void {
  if (!leaf) return;
  const workspace = app.workspace;
  workspace.setActiveLeaf?.(leaf, { focus: true });
  focusWorkbenchLeafView(leaf);
  const reveal: unknown = workspace.revealLeaf?.(leaf);
  if (typeof (reveal as PromiseLike<unknown> | undefined)?.then === "function") {
    void Promise.resolve(reveal).then(() => {
      workspace.setActiveLeaf?.(leaf, { focus: true });
      focusWorkbenchLeafView(leaf);
    }).catch(() => {});
  }
}

/**
 * Reveal, activate, and move keyboard focus into an existing Workbench leaf
 * showing `file` without changing its active tab. Opens the file in Workbench
 * only when no existing leaf holds it.
 */
export async function focusMolecularWorkbenchFile(app: App, file: TFile): Promise<void> {
  const workspace = app.workspace;
  const leaves = workbenchLeavesByRecency(app);
  const existing =
    leaves.find((leaf) => workbenchLeafFilePath(leaf) === file.path && isWorkbenchLeafShown(leaf))
    ?? resolveWorkbenchLeaf(app, file.path);
  if (existing) {
    await existing.loadIfDeferred?.();
    await workspace.revealLeaf(existing);
    workspace.setActiveLeaf?.(existing, { focus: true });
    focusWorkbenchLeafView(existing);
    return;
  }
  await openMolecularWorkbenchFile(app, file);
  const opened = resolveWorkbenchLeaf(app, file.path);
  if (opened) {
    workspace.setActiveLeaf?.(opened, { focus: true });
    focusWorkbenchLeafView(opened);
  }
}

/** The "Open plasmids in one Workbench tab" setting (off by default). */
export function opensPlasmidsInOneWorkbenchTab(app: App): boolean {
  // Mirrors getMolBioPlugin (plugin-id.ts); tests load this module unbundled.
  const registry = (app as App & { plugins?: { plugins?: Record<string, { settings?: Record<string, unknown> }> } })
    .plugins?.plugins;
  const plugin = registry?.molbio ?? registry?.["obsidian-molbio"];
  return plugin?.settings?.openPlasmidsInOneWorkbenchTab === true;
}

/**
 * The existing leaf that should show `filePath`: the Workbench tab already
 * showing it; else, with the one-tab setting or no file, the active-or-recent
 * Workbench. Null means open a new Workbench tab.
 */
export function resolveWorkbenchLeafForOpen(app: App, filePath: string | null): WorkspaceLeaf | null {
  if (filePath) {
    const shown = resolveWorkbenchLeaf(app, filePath);
    if (shown) return shown;
  }
  return !filePath || opensPlasmidsInOneWorkbenchTab(app) ? resolveWorkbenchLeaf(app) : null;
}

export type PostCommitNavigationResult =
  | { ok: true }
  | { ok: false; error: unknown };

const pendingMarkdownReveal = new WeakMap<App["workspace"], Map<string, Promise<void>>>();

/** An explicit source/result reveal must keep its Markdown tab. */
export function isWorkbenchMarkdownRevealPending(app: App, filePath: string): boolean {
  return pendingMarkdownReveal.get(app.workspace)?.has(filePath) === true;
}

/**
 * Run navigation after a file mutation has already committed without letting
 * a workspace failure reclassify that successful mutation as a failed create.
 */
export async function attemptPostCommitNavigation(
  navigate: () => void | Promise<void>,
): Promise<PostCommitNavigationResult> {
  try {
    await navigate();
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

/** Keep legacy tracking surfaces on the exact construct selected in Workbench.
 * A same-leaf state change does not emit Obsidian's active-leaf/file-open
 * events, so consumers need this explicit context signal. */
export function announceMolecularWorkbenchFile(filePath: string | null, leaf?: WorkspaceLeaf | null): void {
  document.dispatchEvent(new CustomEvent<MolecularWorkbenchFileChange>(
    MOLBIO_WORKBENCH_FILE_CHANGE_EVENT,
    { detail: { filePath, leaf: leaf ?? null } },
  ));
}

function leafFilePath(leaf: WorkspaceLeaf): string | null {
  const liveFile = (leaf.view as { file?: TFile | null }).file;
  if (liveFile?.path) return liveFile.path;

  const state = leaf.getViewState().state;
  const deferredPath = state && typeof state === "object"
    ? (state as Record<string, unknown>).file
    : null;
  return typeof deferredPath === "string" ? deferredPath : null;
}

/** A receipt preserves the initiating tab and reveals the saved file if it is already open. */
export async function openReceiptFile(app: App, file: TFile, source?: Document): Promise<void> {
  const workspace = app.workspace;
  let existing: WorkspaceLeaf | undefined;
  workspace.iterateAllLeaves?.((leaf) => {
    if (leafFilePath(leaf) !== file.path) return;
    if (file.path.endsWith(".canvas") && leaf.getViewState().type !== "canvas") return;
    if (!existing || (isWorkbenchLeafShown(leaf) &&
        (!isWorkbenchLeafShown(existing) || (source && leaf.view.containerEl?.ownerDocument === source)))) existing = leaf;
  });
  if (existing) {
    await workspace.revealLeaf(existing);
    workspace.setActiveLeaf?.(existing, { focus: true });
  } else {
    await workspace.getLeaf("tab").openFile(file, { active: true });
  }
}

/**
 * Reveal a Workbench-owned note target without duplicating an already-open or
 * deferred markdown tab. Loading a file and foregrounding its leaf are separate
 * Obsidian operations, so both steps are explicit and awaited.
 */
export async function revealWorkbenchFile(app: App, file: TFile): Promise<void> {
  const workspace = app.workspace;
  let pending = pendingMarkdownReveal.get(workspace);
  if (!pending) {
    pending = new Map();
    pendingMarkdownReveal.set(workspace, pending);
  }
  const underway = pending.get(file.path);
  if (underway) return underway;
  const navigation = Promise.resolve().then(async () => {
    let existing = workspace
      .getLeavesOfType("markdown")
      .find((leaf) => leafFilePath(leaf) === file.path);
    if (!existing) workspace.iterateAllLeaves((leaf) => {
      if (!existing && leaf.getViewState().type !== MOLECULAR_WORKBENCH_VIEW_TYPE
        && leafFilePath(leaf) === file.path) existing = leaf;
    });
    const leaf = existing ?? workspace.getLeaf("tab");

    if (!existing) await leaf.openFile(file, { active: true });
    await workspace.revealLeaf(leaf);
    // Revealing an existing tab does not make it active; commands and the file
    // explorer would otherwise keep acting on the previously active view.
    workspace.setActiveLeaf?.(leaf, { focus: true });
  });
  pending.set(file.path, navigation);
  try {
    await navigation;
  } finally {
    pending.delete(file.path);
  }
}

const pendingWorkbenchOpen = new WeakMap<App["workspace"], Map<string, Promise<WorkspaceLeaf>>>();
const pendingOneTabWorkbenchOpen = new WeakMap<App["workspace"], Promise<WorkspaceLeaf>>();
const latestOneTabPlace = new WeakMap<App["workspace"], number>();

function takeOneTabPlace(workspace: App["workspace"]): number {
  const place = (latestOneTabPlace.get(workspace) ?? 0) + 1;
  latestOneTabPlace.set(workspace, place);
  return place;
}

export interface HeldOneTabPlace {
  /** A one-tab open of a named file was requested after this place was taken. */
  isSuperseded(): boolean;
}

/**
 * Take a place in the one-tab order now, for an open that must wait (the
 * library paints its clicked row first) before it can call
 * `openMolecularWorkbenchFile`. When the wait ends, an open that is
 * superseded must not open anything: a later request already owns the tab.
 * Null when this open is not ordered: multi-tab mode, or an explicit new tab.
 */
export function holdOneTabWorkbenchPlace(app: App, newTab: boolean): HeldOneTabPlace | null {
  if (newTab || !opensPlasmidsInOneWorkbenchTab(app)) return null;
  const workspace = app.workspace;
  const place = takeOneTabPlace(workspace);
  return { isSuperseded: () => latestOneTabPlace.get(workspace) !== place };
}

export interface WorkbenchOpenReservation {
  /** "Open plasmids in one Workbench tab" is on and this open is not an explicit new tab. */
  oneTab: boolean;
  /** The leaf an earlier open of the same file produced, once that open succeeded. */
  underwayLeaf: WorkspaceLeaf | null;
}

/**
 * Run one Workbench open in its place. The reservation is made before any
 * await or workspace callback, so a second open cannot create a leaf the first
 * has not finished initializing: opens of one file follow each other, and in
 * one-tab mode every open follows the one before it, so the last request wins.
 * A failed earlier open rejects only its own caller. `open` returns the leaf
 * it showed. A null `filePath` reserves a place in the one-tab order only.
 */
export async function reserveWorkbenchOpen(
  app: App,
  filePath: string | null,
  newTab: boolean,
  open: (reservation: WorkbenchOpenReservation) => Promise<WorkspaceLeaf>,
): Promise<void> {
  const workspace = app.workspace;
  let pending = pendingWorkbenchOpen.get(workspace);
  if (!pending) {
    pending = new Map();
    pendingWorkbenchOpen.set(workspace, pending);
  }
  const reservationKey = newTab ? null : filePath;
  const underway = reservationKey === null ? undefined : pending.get(reservationKey);
  const oneTab = !newTab && opensPlasmidsInOneWorkbenchTab(app);
  const previousOneTabOpen = oneTab ? pendingOneTabWorkbenchOpen.get(workspace) : undefined;
  // Defer initialization until the promise is reserved, before any await or
  // workspace callback can allow another ordinary open to create a leaf.
  const navigation = Promise.resolve().then(async () => {
    // Different files can reuse the same leaf in one-tab mode, so preserve
    // request order across paths too. A failed prior open must not block the next.
    if (previousOneTabOpen) await previousOneTabOpen.catch(() => undefined);
    const underwayLeaf = !oneTab && underway ? await underway.catch(() => null) : null;
    return open({ oneTab, underwayLeaf });
  });
  if (reservationKey !== null) pending.set(reservationKey, navigation);
  if (oneTab) {
    // A request that names no file asks for no plasmid, so it cannot supersede one.
    if (filePath !== null) takeOneTabPlace(workspace);
    pendingOneTabWorkbenchOpen.set(workspace, navigation);
  }
  try {
    await navigation;
  } finally {
    if (reservationKey !== null && pending.get(reservationKey) === navigation) pending.delete(reservationKey);
    if (pendingOneTabWorkbenchOpen.get(workspace) === navigation) pendingOneTabWorkbenchOpen.delete(workspace);
  }
}

/**
 * Open one exact vault file in a first-class Molecular Workbench facet: focus
 * the tab already showing it, else open a new tab (or reuse the active-or-recent
 * Workbench when the user keeps one tab).
 */
export async function openMolecularWorkbenchFile(
  app: App,
  file: TFile,
  activeTab?: WorkbenchTab,
  mapProjection?: WorkbenchMapProjection,
  newTab = false,
): Promise<void> {
  const workspace = app.workspace;
  await reserveWorkbenchOpen(app, file.path, newTab, async ({ underwayLeaf }) => {
    const existingLeaf = underwayLeaf ?? (newTab ? null : resolveWorkbenchLeafForOpen(app, file.path));
    const leaf = existingLeaf ?? workspace.getLeaf("tab");
    await leaf.loadIfDeferred();
    const existingViewState = existingLeaf?.getViewState();
    const existingState: Record<string, unknown> =
      existingViewState?.type === MOLECULAR_WORKBENCH_VIEW_TYPE
      && existingViewState.state
      && typeof existingViewState.state === "object"
        ? { ...existingViewState.state }
        : {};
    // Reading position belongs to the file it was saved on; do not carry it
    // across a one-tab switch to another plasmid.
    delete existingState.readingAnchorBp;
    delete existingState.readingAnchorOffsetPx;

    const resolvedTab = activeTab
      ?? (typeof existingState.activeTab === "string" ? existingState.activeTab : undefined);
    await setWorkbenchLeafViewState(leaf, {
      ...existingState,
      file: file.path,
      ...(resolvedTab ? { activeTab: resolvedTab } : existingLeaf ? {} : { activeTab: "sequence" }),
      ...(mapProjection ? { mapProjection } : {}),
    });
    await workspace.revealLeaf(leaf);
    return leaf;
  });
}

const requestedLeafStates = new WeakMap<WorkspaceLeaf, Record<string, unknown>>();

/**
 * Show `state` in a Workbench leaf. Obsidian runs a new view's onOpen before
 * it delivers the state, so the view reads the requested file here instead of
 * first loading whichever plasmid another tab saved last.
 */
export async function setWorkbenchLeafViewState(
  leaf: WorkspaceLeaf,
  state: Record<string, unknown>,
): Promise<void> {
  requestedLeafStates.set(leaf, state);
  try {
    await leaf.setViewState({ type: MOLECULAR_WORKBENCH_VIEW_TYPE, state, active: true });
  } finally {
    requestedLeafStates.delete(leaf);
  }
}

/** The state a pending setWorkbenchLeafViewState call is delivering to `leaf`. */
export function requestedWorkbenchLeafState(leaf: WorkspaceLeaf): Record<string, unknown> | null {
  return requestedLeafStates.get(leaf) ?? null;
}
