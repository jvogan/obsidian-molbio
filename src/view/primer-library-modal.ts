/**
 * primer-library-modal.ts — Browse and manage the primer library.
 *
 * Reads and writes the root Primers.md or the linked primer library.
 * Uses parsePrimerLibrary / serializePrimerLibrary from primer-library.ts.
 *
 * Layout:
 *   - Top bar: search input + purpose filter dropdown
 *   - Table: name | sequence | source | Tm | anneal Tm | GC% | purpose | actions
 *   - Bottom: "Add new primer..." form
 */

import { viewAction } from "./view-action";
import {
  activePrimerLibraryPath, addPrimerViewButton, appendDesignedPrimers, nextPrimerLibraryControlId,
  notifyPrimerLibraryView, parentFolder, primerNumber, PRIMER_VIEW_NOTICE, PURPOSE_OPTIONS, recordPrimerActivity,
} from "./save-to-library-dialog";
import { prepareStandaloneExport, copyStandaloneExport, writeWithPrivateOwnership, StandaloneExportCancelled } from "../standalone-export-privacy";
import { App, TFile, normalizePath, setIcon } from "obsidian";
import { PRIMERS_PATH, assertPrimerLibraryOutsideExports, findPrimerLibraryFile, findActivePrimerLibraryFile, findUserPrimerLibraryFile, userPrimerLibraryPath, rememberPrimerLibrary, isBundledSamplePrimerPath } from "../primer-library-file";
import { ensureGeneratedOutputFolder } from "../vault-names";
import { notify } from "../util/notify";
import {
  type LibraryPrimer,
  needsPrimerLibraryView,
  addPrimersToDoc,
  findPrimerBindingSites,
  primerLibraryCsv,
  primerLibraryExportTimestamp,
  primerLibraryFasta,
  primerNameComparisonKey,
  type PrimerLibraryDoc,
  type SourcedPrimer,
  PrimerLibrarySaveError,
  parsePrimerLibrary,
  partitionPrimerBatchBySequence,
  primerBasesSearchText,
  primersFromVaultNote,
  serializePrimerLibrary,
  restorePrimerLibraryFrontmatter,
  validatePrimer,
} from "../plasmid/primer-library";
import { extractFirstPlasmidBlock, loadVaultPlasmids } from "../vault-utils";
import { parsePlasmidBlock } from "../plasmid/parse";
import { PRIMER_TM_METHOD, tmNearestNeighbor } from "../plasmid/primer";
import { findPcrPrimerBindings } from "../plasmid/pcr";
import { dnaIupacBasesCompatible } from "../plasmid/iupac-match";
import { gcContent, reverseComplement } from "../plasmid/bio";
import { rafDebounce } from "./ui-utils";
import { parseDelimitedTable } from "../util/delimited-records";
import { parseFasta } from "../plasmid/fasta";
import { attachFuzzySourcePicker } from "./fuzzy-source-picker";
import { renderModalFooter } from "./modal-footer-actions";
import { MolBioModal } from "./molbio-modal";
import { isDefaultScopePath, vaultExportRoots } from "../vault-scope";
import { classifyNotebookKind } from "../notebook-classify";
import { computeVaultRevision } from "../vault-revision";
import { offerPrimerLibraryMigration } from "./primer-library-migration-modal";
import { openEditorsDiffer } from "../util/open-note-editor";

// Form labels carry no trailing colon.

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

export { SaveToLibraryDialog, notifyPrimerLibraryView, notifyPrimerSaved, type SaveToLibraryOptions, type PrimerSaveSource } from "./save-to-library-dialog";
export { PRIMERS_PATH, findPrimerLibraryFile, isBundledSamplePrimerPath, findUserPrimerLibraryFile, userPrimerLibraryPath } from "../primer-library-file";

// Reopened controllers share the transaction through its Activity write and
// refresh, so a newly opened library cannot edit a pre-commit snapshot.
const primerLibraryChanges = new WeakMap<App, { pending: boolean; views: Set<PrimerLibraryModal> }>();

const PRIMER_HEADING_RE = /^(?:(?:[^\r\n]*[ \t])?primers|Primer library):?[ \t]*$/i;

function shouldReadOtherNoteForPrimers(
  fileCache: ReturnType<App["metadataCache"]["getFileCache"]> | null | undefined,
): boolean {
  if (!fileCache) return true;
  const fm = fileCache.frontmatter;
  if (fm && ("primers" in fm || "sequence" in fm || "primer-sequence" in fm)) return true;
  const headings = fileCache.headings;
  const sections = fileCache.sections;
  if (!Array.isArray(sections) && !Array.isArray(headings)) return true;
  if (Array.isArray(headings) && headings.some((heading) => PRIMER_HEADING_RE.test(heading.heading))) {
    return true;
  }
  if (Array.isArray(sections)) {
    for (const sec of sections) {
      if (sec.type === "table" || sec.type === "code") return true;
      if (sec.type === "yaml" && !fm) return true;
      if (sec.type === "heading" && !Array.isArray(headings)) return true;
    }
  }
  return false;
}

// Golden Gate stores annealing Tm in the numeric field and identifies the annealing region in the note.
const goldenGateAnnealingNote = /^Golden Gate [^;]+; fragment \d+; annealing region \d+ nt:/;

function primerAnnealingTm(primer: LibraryPrimer): string | undefined {
  if (goldenGateAnnealingNote.test(primer.note ?? "")) return primer.tm?.toFixed(1);
  return primer.note?.match(/\bAnnealing part: \d+ nt · Tm ([+-]?\d+(?:\.\d+)?) °C/)?.[1];
}

// ────────────────────────────────────────────────────────────────────────────
// Conflict sentinel
// ────────────────────────────────────────────────────────────────────────────

/**
 * thrown from inside `saveDoc`'s `vault.process` callback when
 * Primers.md has been externally rewritten between the modal-open snapshot
 * and the Save click. Carries both mtimes so the UI can render an informative
 * "Primers.md changed externally — reload?" notice.
 *
 * Symmetric in spirit to `SafeProcessConflictError` (frontmatter-safe.ts) and
 * `PlasmidSourceDriftError` (http-bridge.ts): the callback throws so the
 * vault.process atomic write is aborted instead of committing the stale blob.
 */
export class PrimerLibraryConflictError extends Error {
  constructor(
    public readonly path: string,
    public readonly expectedMtime: number | null,
    public readonly actualMtime: number | null,
  ) {
    super(
      expectedMtime === null
        ? `Primer library at "${path}" was created externally after this dialog opened (mtime ${actualMtime}).`
        : actualMtime === null
          ? `Primer library at "${path}" was deleted externally after this dialog opened.`
          : `Primer library at "${path}" changed externally: expected mtime ${expectedMtime}, found ${actualMtime}.`,
    );
    this.name = "PrimerLibraryConflictError";
  }
}

class UnsavedPrimerLibraryError extends Error {}

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

/**
 * Each rendered primer row is tracked with its
 * precomputed lowercase haystack + purpose so search keystrokes toggle
 * `style.display` instead of `tableBody.empty()`-and-recreate. The
 * empty-state row is pre-built (hidden) and flipped on by
 * `updatePrimerVisibility` when the visible count hits zero.
 *
 * Sort changes are out of scope for the show/hide path (this modal has
 * no sort UI), but data mutations (add primer, delete primer) still go
 * through the full rebuild path because the rows themselves change.
 */
interface PrimerRowEntry {
  /** The row's elements. Above PRIMER_WINDOW_THRESHOLD primers they exist only while the row is in the window. */
  tr?: HTMLTableRowElement;
  detailTr?: HTMLTableRowElement;
  checkbox?: HTMLInputElement;
  primer: LibraryPrimer;
  source: SourcedPrimer;
  haystack: string;
  /** True while the search and purpose filter let the row show. */
  visible: boolean;
}

/** Above this many primers the table draws only the rows in view, as the plasmid table does. */
const PRIMER_WINDOW_THRESHOLD = 50;
/** Rows drawn beyond the viewport on each side of a window. */
const PRIMER_WINDOW_BUFFER = 10;
/** Row height before one is measured. */
const PRIMER_ROW_HEIGHT_FALLBACK = 37;

export class PrimerLibraryModal extends MolBioModal {
  // Named `libraryDoc` rather than `doc` because Obsidian's `Modal` defines a
  // getter-only `doc` property, which ES2020 class-field assignment throws on.
  private libraryDoc: PrimerLibraryDoc = { primers: [] };
  private notePrimers: SourcedPrimer[] = [];
  private libraryPath = PRIMERS_PATH;
  private searchQuery = "";
  private purposeFilter: LibraryPrimer["purpose"] | "all" = "all";
  private readonly initialQuery: string;
  private readonly onAdded?: (file: TFile, primer: LibraryPrimer) => void;
  private readonly onDismissed?: () => void;
  private addFormSaving = false;
  /** Timestamp for conflict diagnostics; source bytes are the save authority. */
  private srcMtimeAtOpen: number | null = null;
  private srcContentAtOpen: string | null = null;
  /** Hold through the note write, Activity entry and refreshed source snapshot. */
  private primerChangePending = false;
  private primerRefreshRequired = false;
  private libraryLoadGeneration = 0;

  // UI refs
  private viewNoticeEl: HTMLElement | null = null;
  private tableBody!: HTMLElement;
  private countEl!: HTMLElement;
  private addFormEl!: HTMLElement;
  private addFormVisible = false;
  private editingPrimer: LibraryPrimer | null = null;
  private armedDeletePrimerIndex: number | null = null;
  private deleteAnnounceEl: HTMLElement | null = null;
  /** Materialized rows for show/hide filtering. */
  private rowEntries: PrimerRowEntry[] = [];
  private selectedPrimers = new Set<LibraryPrimer>();
  private selectAllCheckbox: HTMLInputElement | null = null;
  private idtButtons: HTMLButtonElement[] = [];
  private runPairBtn?: HTMLButtonElement;
  private disarmDelete?: () => void;
  private exportCsvBtn: HTMLButtonElement | null = null;
  private exportFastaBtn: HTMLButtonElement | null = null;
  /** Empty-state row — built once during `refreshTable`, toggled by show/hide. */
  private emptyTr: HTMLTableRowElement | null = null;
  /** The scrolling frame of the table, and the state of the row window above PRIMER_WINDOW_THRESHOLD. */
  private tableWrap: HTMLElement | null = null;
  private windowed = false;
  private primerRowHeight = PRIMER_ROW_HEIGHT_FALLBACK;
  private renderedWindow = "";
  private windowRaf = 0;
  private expandedPrimers = new Set<LibraryPrimer>();
  private initialFocusRaf = 0;
  private sortBy: "name" | "tm" | "gc" = "name";
  private bindingTemplates: Array<{ path: string; name: string; sequence: string; circular: boolean }> | null = null;

  constructor(app: App, opts: {
    initialQuery?: string;
    onAdded?: (file: TFile, primer: LibraryPrimer) => void;
    onDismissed?: () => void;
  } = {}) {
    super(app, opts.onAdded ? { title: "Add primer", size: "md" } : { title: "Primer library", size: "lg" });
    this.initialQuery = opts.initialQuery?.trim() ?? "";
    this.searchQuery = this.initialQuery;
    this.onAdded = opts.onAdded;
    this.onDismissed = opts.onDismissed;
  }

  async onOpen(): Promise<void> {
    super.onOpen();
    const session = this.captureModalSession();
    this.primerChanges().views.add(this);
    this.primerChangePending = this.primerChanges().pending;
    this.primerRefreshRequired = false;
    // Keep controller reuse deterministic: the newly-created controls start
    // at these defaults, so their backing state must do the same. Otherwise a
    // reopened "All purposes" select can still filter by the prior value and
    // the first Add-primer click can merely clear a stale visibility flag.
    this.searchQuery = this.initialQuery;
    this.purposeFilter = "all";
    this.addFormVisible = false;
    this.editingPrimer = null;
    this.armedDeletePrimerIndex = null;
    this.sortBy = "name";
    this.selectedPrimers.clear();
    this.bindingTemplates = null;
    // Use the wide canvas preset so the 7-column primer table renders without truncation.
    if (!this.onAdded) this.setVizCanvasSize();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-primer-library-modal");

    // Load data
    if (!await this.loadDoc(session)) return;
    if (!this.isModalSessionCurrent(session)) return;

    this.buildUI(contentEl);
  }

  close(): void {
    if (this.onAdded && this.addFormSaving) return;
    super.close();
  }

  onClose(): void {
    this.primerChanges().views.delete(this);
    if (this.initialFocusRaf !== 0) {
      cancelAnimationFrame(this.initialFocusRaf);
      this.initialFocusRaf = 0;
    }
    if (this.windowRaf !== 0) {
      cancelAnimationFrame(this.windowRaf);
      this.windowRaf = 0;
    }
    this.rowEntries = [];
    this.selectedPrimers.clear();
    this.expandedPrimers.clear();
    this.selectAllCheckbox = null;
    this.emptyTr = null;
    this.tableWrap = null;
    this.deleteAnnounceEl = null;
    this.viewNoticeEl = null;
    this.contentEl.empty();
    super.onClose();
    this.onDismissed?.();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Data I/O
  // ──────────────────────────────────────────────────────────────────────────

  private primerChanges() {
    let changes = primerLibraryChanges.get(this.app);
    if (!changes) {
      changes = { pending: false, views: new Set<PrimerLibraryModal>() };
      primerLibraryChanges.set(this.app, changes);
    }
    return changes;
  }

  private beginPrimerChange(): void {
    const changes = this.primerChanges();
    changes.pending = true;
    for (const view of changes.views) view.primerChangePending = true;
    this.primerChangePending = true;
  }

  /** Read the committed records and revision into every open controller before
   * allowing its next edit, including controllers opened during the write. */
  private async finishPrimerChange(originSession = this.captureModalSession(), saved = true): Promise<void> {
    const changes = this.primerChanges();
    try {
      for (const view of changes.views) {
        // A refused write leaves the initiating session's records untouched,
        // including their identities and the restored delete selection.
        if (view === this && !saved && view.isModalSessionCurrent(originSession)) continue;
        const session = view.captureModalSession();
        try {
          if (!await view.loadDoc(session) || !view.isModalSessionCurrent(session)) continue;
          if (view.onAdded) {
            if (!view.addFormEl?.isConnected) view.buildUI(view.contentEl);
          } else if (!view.tableBody?.isConnected) view.buildUI(view.contentEl);
          else { view.refreshViewNotice(); view.refreshTable(); }
          view.primerRefreshRequired = false;
        } catch {
          if (!view.isModalSessionCurrent(session)) continue;
          view.primerRefreshRequired = true;
          notify.warn("The change finished, but the library could not refresh. Reopen it before making another change.");
        }
      }
    } finally {
      changes.pending = false;
      this.primerChangePending = false;
      for (const view of changes.views) view.primerChangePending = false;
    }
  }

  private async loadDoc(session = this.captureModalSession()): Promise<boolean> {
    const generation = ++this.libraryLoadGeneration;
    const current = () => this.isModalSessionCurrent(session) && generation === this.libraryLoadGeneration;
    const active = findActivePrimerLibraryFile(this.app);
    this.libraryPath = this.onAdded && (!active || isBundledSamplePrimerPath(active.path))
      ? userPrimerLibraryPath(this.app, `Plasmids/${PRIMERS_PATH}`)
      : active?.path ?? activePrimerLibraryPath(this.app);
    const file = active?.path === this.libraryPath ? active : this.app.vault.getAbstractFileByPath(this.libraryPath);
    if (file instanceof TFile) rememberPrimerLibrary(this.app, file.path);
    if (file instanceof TFile) {
      const content = await this.app.vault.read(file);
      if (!current()) return false;
      this.srcContentAtOpen = content;
      this.libraryDoc = parsePrimerLibrary(content);
      // Keep the timestamp guard too, but only the captured bytes bind this
      // read to its records if another write settled while read() was pending.
      this.srcMtimeAtOpen = file.stat.mtime;
    } else {
      if (!current()) return false;
      // File does not exist yet; start empty. There is nothing to race
      // against on the first-write path.
      this.libraryDoc = { primers: [] };
      this.srcMtimeAtOpen = null;
      this.srcContentAtOpen = null;
    }
    if (this.onAdded) return true;
    const notePrimers: SourcedPrimer[] = [];
    const exportRoots = vaultExportRoots(this.app);
    for (const note of this.app.vault.getMarkdownFiles()) {
      const primary = note.path === this.libraryPath;
      if (!primary && !isDefaultScopePath(note.path, { exportRoots })) continue;
      const fileCache = this.app.metadataCache.getFileCache(note);
      const frontmatter = fileCache?.frontmatter;
      const declared = classifyNotebookKind({ path: note.path, frontmatter });
      if (!primary && declared !== "other" && declared !== "primer-library") continue;
      if (!primary && declared === "other" && !shouldReadOtherNoteForPrimers(fileCache)) continue;
      const content = primary && this.srcContentAtOpen !== null
        ? this.srcContentAtOpen : await this.app.vault.cachedRead(note);
      if (!current()) return false;
      const records = primersFromVaultNote({ path: note.path, frontmatter: primary ? undefined : frontmatter, content });
      // Both primary and secondary notes use the same collector. Only the
      // primary YAML records already in libraryDoc have supported write paths.
      const saved = primary ? new Set(this.libraryDoc.primers.map(p => JSON.stringify([p.name, p.sequence]))) : new Set<string>();
      notePrimers.push(...records.filter(({ primer: p }) => !saved.has(JSON.stringify([p.name, p.sequence]))));
    }
    if (!current()) return false;
    this.notePrimers = notePrimers;
    return true;
  }

  private allPrimers(): SourcedPrimer[] {
    return [
      ...this.libraryDoc.primers.map((primer) => ({ primer, sourcePath: this.libraryPath, writable: true })),
      ...this.notePrimers,
    ];
  }

  /** Refuse stale snapshots inside the atomic write, including reads raced by
   * another save and writes whose timestamps happen to be identical. */
  private async saveDoc(action: "saving" | "deleting" = "saving"): Promise<TFile> {
    const session = this.captureModalSession();
    const path = normalizePath(this.libraryPath);
    const snapshotDoc = { ...this.libraryDoc, primers: [...this.libraryDoc.primers] };
    const existing = this.app.vault.getAbstractFileByPath(path);
    if (existing instanceof TFile) {
      const expectedMtime = this.srcMtimeAtOpen;
      const expectedSource = this.srcContentAtOpen;
      let savedSource: string | null = null;
      await this.app.vault.process(existing, (src) => {
        assertPrimerLibraryOutsideExports(this.app, existing.path);
        if (existing.path !== path || this.app.vault.getAbstractFileByPath(path) !== existing) {
          throw new PrimerLibraryConflictError(path, expectedMtime, null);
        }
        if (openEditorsDiffer(this.app, existing.path, src)) {
          throw new UnsavedPrimerLibraryError(`"${existing.path}" has unsaved edits. Save the note in its editor, then try ${action} the primer again.`);
        }
        if (expectedSource === null || src !== expectedSource || expectedMtime === null || existing.stat.mtime !== expectedMtime) {
          throw new PrimerLibraryConflictError(
            existing.path,
            expectedMtime,
            existing.stat.mtime,
          );
        }
        savedSource = serializePrimerLibrary(snapshotDoc, src);
        return savedSource;
      });
      if (!this.isModalSessionCurrent(session)) return existing;
      // Save succeeded → refresh the snapshot so subsequent saves don't
      // false-positive against our own write.
      this.srcMtimeAtOpen = existing.stat.mtime;
      this.srcContentAtOpen = savedSource;
      if (savedSource !== null) {
        notifyPrimerLibraryView(this.app, existing, savedSource, () => this.refreshAfterViewAdded(session));
      }
      this.refreshViewNotice();
      return existing;
    } else {
      if (this.srcMtimeAtOpen !== null) {
        // The modal loaded an existing library, but it disappeared before
        // Save. Recreating it would silently undo an external delete.
        throw new PrimerLibraryConflictError(path, this.srcMtimeAtOpen, null);
      }
      // First-write path: the file was absent both at load and at commit.
      await ensureGeneratedOutputFolder(this.app, parentFolder(path));
      assertPrimerLibraryOutsideExports(this.app, path);
      const savedSource = serializePrimerLibrary(snapshotDoc);
      const created = await this.app.vault.create(path, savedSource);
      if (!this.isModalSessionCurrent(session)) return created;
      this.srcContentAtOpen = savedSource;
      const fresh = this.app.vault.getAbstractFileByPath(path);
      if (fresh instanceof TFile) {
        this.srcMtimeAtOpen = fresh.stat.mtime;
      }
      return created;
    }
  }

  private async recordPrimerActivity(path: string, action: string, detail: string): Promise<void> {
    await recordPrimerActivity(this.app, path, action, detail);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // UI builder
  // ──────────────────────────────────────────────────────────────────────────

  private refreshViewNotice(): void {
    this.viewNoticeEl?.remove();
    this.viewNoticeEl = null;
    if (this.onAdded || this.srcContentAtOpen === null || !needsPrimerLibraryView(this.srcContentAtOpen)) return;
    const file = this.app.vault.getAbstractFileByPath(this.libraryPath);
    if (!(file instanceof TFile)) return;
    const notice = this.contentEl.createEl("p", { cls: "molbio-primer-note-notice", text: PRIMER_VIEW_NOTICE + " " });
    this.contentEl.prepend(notice);
    this.viewNoticeEl = notice;
    const session = this.captureModalSession();
    addPrimerViewButton(notice, this.app, file, () => this.refreshAfterViewAdded(session));
  }

  private async refreshAfterViewAdded(session: number): Promise<void> {
    if (this.isModalSessionCurrent(session) && await this.loadDoc(session)) {
      this.refreshViewNotice();
      this.refreshTable();
    }
  }

  private buildUI(parent: HTMLElement): void {
    if (this.onAdded) {
      this.addFormEl = parent.createDiv({ cls: "molbio-primer-library-add-form" });
      this.buildAddForm(this.addFormEl);
      this.focusInitialControl(this.addFormEl.querySelector("input"));
      return;
    }
    this.refreshViewNotice();
    // ── Top bar ─────────────────────────────────────────────────────────────
    const topBar = parent.createDiv({ cls: "molbio-primer-library-topbar" });

    const searchInput = topBar.createEl("input", {
      cls: "molbio-primer-library-search",
      attr: { type: "text", placeholder: "Search primers…", "aria-label": "Search primers" },
    });
    if (this.initialQuery) {
      searchInput.value = this.initialQuery;
    }
    // Search keystrokes use a build-once + toggle
    // visibility path. The full rebuild (`refreshTable`) only fires on
    // data mutations (load, add, delete) or on initial mount.
    const onSearchInput = rafDebounce(() => this.updatePrimerVisibility());
    searchInput.addEventListener("input", () => {
      this.searchQuery = searchInput.value;
      onSearchInput();
    });
    searchInput.addEventListener("keydown", (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && searchInput.value) {
        ev.preventDefault();
        ev.stopPropagation();
        searchInput.value = "";
        this.searchQuery = "";
        this.updatePrimerVisibility();
      }
    });

    const purposeSel = topBar.createEl("select", {
      cls: "molbio-primer-library-purpose-filter",
      attr: { "aria-label": "Filter primers by purpose" },
    });
    purposeSel.createEl("option", { value: "all", text: "All purposes" });
    for (const p of PURPOSE_OPTIONS) {
      purposeSel.createEl("option", { value: p, text: p });
    }
    purposeSel.addEventListener("change", () => {
      this.purposeFilter = purposeSel.value as LibraryPrimer["purpose"] | "all";
      // Purpose changes are also a pure filter pass —
      // no row mutations — so they ride the same show/hide path as the
      // search input.
      this.updatePrimerVisibility();
    });

    const sortSel = topBar.createEl("select", {
      cls: "molbio-primer-library-sort",
      attr: { "aria-label": "Sort primers" },
    });
    for (const [value, label] of [
      ["name", "Name"], ["tm", "Tm"], ["gc", "GC%"],
    ]) sortSel.createEl("option", { value, text: `Sort: ${label}` });
    sortSel.addEventListener("change", () => {
      this.sortBy = sortSel.value as "name" | "tm" | "gc";
      this.refreshTable();
    });

    this.countEl = topBar.createSpan({ cls: "molbio-primer-library-count", attr: { "aria-live": "polite" } });
    // Wide dialogs break the line here, so longer export names after a tick do not move the table.
    topBar.createSpan({ cls: "molbio-primer-library-break", attr: { "aria-hidden": "true" } });
    const exportCsv = topBar.createEl("button", { text: "Export CSV", attr: { type: "button" } });
    const exportFasta = topBar.createEl("button", { text: "Export FASTA", attr: { type: "button" } });
    this.idtButtons = [];
    for (const [format, label] of [["idt", "Export IDT bulk order"], ["idt-copy", "Copy IDT bulk order"]] as const) {
      const button = topBar.createEl("button", { text: label, attr: { type: "button" } });
      this.idtButtons.push(button);
      button.addEventListener("click", () => void this.exportLibrary(format));
    }
    this.exportCsvBtn = exportCsv;
    this.exportFastaBtn = exportFasta;
    exportCsv.addEventListener("click", () => { void this.exportLibraryCsv(); });
    exportFasta.addEventListener("click", () => { void this.exportLibraryFasta(); });

    // sr-only live region for armed-delete announcements.
    this.deleteAnnounceEl = parent.createDiv({
      cls: "molbio-sr-only molbio-offscreen-live-region",
      attr: { "aria-live": "polite", "aria-atomic": "true" },
    });

    // ── Table ───────────────────────────────────────────────────────────────
    const tableWrap = parent.createDiv({ cls: "molbio-primer-library-table-wrap" });
    this.tableWrap = tableWrap;
    tableWrap.addEventListener("scroll", () => this.onTableScroll(), { passive: true });
    const table = tableWrap.createEl("table", { cls: "molbio-primer-library-table" });

    const thead = table.createEl("thead");
    const hr = thead.createEl("tr");
    // Tm/GC% headers get a right-aligned modifier class so they sit
    // over their right-aligned tabular-nums values.
    const primerLibraryHeaders: readonly { label: string; numeric?: boolean; title?: string }[] = [
      { label: "Name" },
      { label: "Sequence" },
      { label: "Source" },
      { label: "Tm °C", numeric: true, title: "Full length, including any 5′ tail" },
      { label: "Anneal °C", numeric: true, title: "The part that binds the template" },
      { label: "GC%", numeric: true },
      { label: "Purpose" },
      { label: "Actions" },
    ];
    for (const col of primerLibraryHeaders) {
      const th = hr.createEl("th");
      if (col.label === "Name") {
        const label = th.createDiv({ cls: "molbio-primer-library-name-row" });
        this.selectAllCheckbox = label.createEl("input", {
          attr: { type: "checkbox", "aria-label": "Select visible primers" },
        });
        this.selectAllCheckbox.addEventListener("change", () => {
          const checked = this.selectAllCheckbox!.checked;
          for (const entry of this.rowEntries) {
            if (!entry.visible) continue;
            if (checked) this.selectedPrimers.add(entry.primer);
            else this.selectedPrimers.delete(entry.primer);
          }
          this.updatePrimerVisibility(false);
        });
        label.createSpan({ text: col.label });
      } else if (col.label === "Actions") {
        // Two icon buttons need no visible header; screen readers still get one.
        th.createSpan({ cls: "molbio-sr-only", text: col.label });
      } else th.setText(col.label);
      if (col.title) {
        th.title = col.title;
        th.setAttribute("aria-label", `${col.label}: ${col.title}`);
      }
      if (col.numeric) th.addClass("molbio-primer-library-th--num");
    }

    this.tableBody = table.createEl("tbody");
    this.refreshTable();

    const tmNote = parent.createEl("details", { cls: "molbio-primer-tm-method" });
    tmNote.createEl("summary", { text: "Tm method" });
    // A saved or imported Tm keeps whatever conditions it was recorded under, so the rows never claim this method.
    tmNote.createEl("p", { text: `Tm values MolBio calculates use ${PRIMER_TM_METHOD} A Tm saved or imported with a primer is shown as recorded; its conditions may differ.` });

    // ── Add-new form ─────────────────────────────────────────────────────────
    const addSection = parent.createDiv({ cls: "molbio-primer-library-add-section" });

    const addBtn = addSection.createEl("button", {
      text: "Add primer",
      cls: "molbio-primer-library-add-btn",
    });

    this.addFormEl = addSection.createDiv({ cls: "molbio-primer-library-add-form" });
    this.addFormEl.id = nextPrimerLibraryControlId("add-form");
    this.addFormEl.hide();
    this.buildAddForm(this.addFormEl);
    addBtn.setAttribute("aria-expanded", "false");
    addBtn.setAttribute("aria-controls", this.addFormEl.id);

    addBtn.addEventListener("click", () => {
      this.addFormVisible = !this.addFormVisible;
      this.editingPrimer = null;
      this.addFormEl.empty();
      this.buildAddForm(this.addFormEl);
      this.addFormEl.style.display = this.addFormVisible ? "" : "none";
      addBtn.setAttribute("aria-expanded", String(this.addFormVisible));
      if (this.addFormVisible) {
        addBtn.setText("Cancel");
        this.addFormEl.querySelector<HTMLInputElement>("input")?.focus();
      } else {
        addBtn.setText("Add primer");
      }
    });

    const bulk = addSection.createEl("details");
    bulk.createEl("summary", { text: "Import CSV / FASTA…" });
    const paste = bulk.createEl("textarea", { attr: { "aria-label": "Primer CSV or FASTA", placeholder: "Name,Sequence or FASTA records" } });
    const fileInput = bulk.createEl("input", { type: "file", attr: { accept: ".csv,.fa,.fasta,.fna,.txt", "aria-label": "Primer file" } });
    const importBtn = bulk.createEl("button", { text: "Import primers", attr: { type: "button" } });
    const status = bulk.createDiv({ attr: { role: "status" } });
    let inputGeneration = 0;
    let reading = false;
    let importing = false;
    const syncImportButton = () => { importBtn.disabled = reading || importing; };
    paste.addEventListener("input", () => {
      inputGeneration++;
      reading = false;
      fileInput.value = "";
      status.setText("");
      syncImportButton();
    });
    fileInput.addEventListener("change", viewAction("Read primer file", async () => {
      const file = fileInput.files?.[0];
      const generation = ++inputGeneration;
      const session = this.captureModalSession();
      const isCurrent = () => generation === inputGeneration && this.isModalSessionCurrent(session);
      reading = !!file;
      status.setText(reading ? "Reading primer file…" : "");
      syncImportButton();
      if (!file) return;
      try {
        const content = await file.text();
        if (isCurrent()) {
          paste.value = content;
          status.setText("");
        }
      } catch (error) {
        if (isCurrent()) {
          status.setText("Could not read the primer file.");
          notify.error("Read primer file", error);
        }
      } finally {
        if (isCurrent()) {
          reading = false;
          syncImportButton();
        }
      }
    }));
    importBtn.addEventListener("click", viewAction("Import primers", async () => {
      if (importBtn.disabled || this.primerChangePending || this.primerRefreshRequired) return;
      const session = this.captureModalSession();
      let saved = false;
      this.beginPrimerChange();
      importing = true;
      syncImportButton();
      const generation = inputGeneration;
      try {
        const submitted = paste.value;
        const primers = parseBulkPrimers(submitted);
        const result = await PrimerLibraryModal.appendPrimersDedupedBySequence(this.app, primers, this.libraryPath);
        saved = result.newCount > 0;
        if (this.isModalSessionCurrent(session)) {
          if (generation === inputGeneration && paste.value === submitted) { paste.value = ""; fileInput.value = ""; }
          status.setText(`${result.newCount} added · ${result.alreadyCount} already in library`);
        }
      } catch (error) {
        if (this.isModalSessionCurrent(session)) status.setText(error instanceof Error ? error.message : String(error));
      } finally {
        await this.finishPrimerChange(session, saved);
        importing = false;
        syncImportButton();
      }
    }));
    const footer = parent.createDiv();
    const { closeBtn } = renderModalFooter(footer, this, {});
    const run = this.runPairBtn = closeBtn.parentElement!.createEl("button", { text: "Run PCR with selected pair", attr: { type: "button" } });
    run.hidden = this.selectedPrimers.size < 1 || this.selectedPrimers.size > 2;
    run.addEventListener("click", viewAction("Open PCR", async () => {
      const primers = [...this.selectedPrimers];
      if (!primers.length || primers.length > 2) return;
      const [first, second] = primers;
      if (second && first.purpose === second.purpose && (first.purpose === "forward" || first.purpose === "reverse")) {
        notify.warn(`Both primers are marked ${first.purpose}. Check their directions in PCR.`);
      }
      const swap = first.purpose === "reverse" || (second?.purpose === "forward" && first.purpose !== "forward");
      const [forward, other] = swap ? [second, first] : [first, second];
      const template = first.templatePath && primers.every(p => p.templatePath === first.templatePath)
        ? this.app.vault.getAbstractFileByPath(first.templatePath) : null;
      const { PcrModal } = await import("./pcr-modal");
      if (!run.isConnected) return;
      this.closeNow();
      new PcrModal(this.app, { suggestedTemplate: template instanceof TFile ? template : undefined, preloadedPrimerPair: { fwd: forward?.sequence ?? "", rev: other?.sequence ?? "", name: primers.map(p => p.name).join(" / ") } }).open();
    }));

    // Auto-focus the search input on open so typing
    // immediately searches the library instead of triggering Obsidian's
    // command palette. The `requestAnimationFrame` wait lets Obsidian's
    // modal-mount lifecycle finish before we steal focus; without it
    // the focus call sometimes lands before the modal is the active
    // surface and the focus snaps back to the editor. When an
    // initialQuery is set we additionally select the text so the user
    // can immediately overtype the suggestion.
    const session = this.captureModalSession();
    this.initialFocusRaf = requestAnimationFrame(() => {
      this.initialFocusRaf = requestAnimationFrame(() => {
        this.initialFocusRaf = 0;
        if (!this.isModalSessionCurrent(session) || !searchInput.isConnected || this.addFormVisible) return;
        searchInput.focus();
        if (this.initialQuery) searchInput.select();
      });
    });
  }

  private async exportLibraryCsv(): Promise<void> {
    await this.exportLibrary("csv");
  }

  private async exportLibraryFasta(): Promise<void> {
    await this.exportLibrary("fasta");
  }

  private async exportLibrary(format: "csv" | "fasta" | "idt" | "idt-copy"): Promise<void> {
    const hasSelection = this.rowEntries.some(({ primer }) => this.selectedPrimers?.has(primer));
    const entries = this.rowEntries
      .filter((entry) => hasSelection ? this.selectedPrimers.has(entry.primer)
        : this.windowed ? entry.visible : entry.tr?.style.display !== "none");
    const primers = entries.map(({ primer }) => primer);
    if (primers.length === 0) {
      notify.warn("No primers to export.");
      return;
    }
    const folder = this.libraryPath.includes("/")
      ? this.libraryPath.slice(0, this.libraryPath.lastIndexOf("/") + 1)
      : "";
    const stamp = primerLibraryExportTimestamp();
    const extension = format === "fasta" ? "fasta" : "csv";
    const stem = `${folder}${format.startsWith("idt") ? "IDT Bulk Order" : "Primers export"} ${stamp}`;
    const basePath = normalizePath(`${stem}.${extension}`);
    let path = basePath;
    let suffix = 2;
    while (this.app.vault.getAbstractFileByPath(path)) {
      path = normalizePath(`${stem} (${suffix++}).${extension}`);
    }

    try {
      const sources = [...new Set(entries.map(entry => entry.source.sourcePath))];
      if (format === "idt-copy") {
        await copyStandaloneExport(this.app, privacy => primerBulkOrder(privacy.records(primers, p => p.name + "\n" + p.sequence)), sources);
        notify.copied("IDT bulk order");
        return;
      }
      const privacy = await prepareStandaloneExport(this.app, sources);
      const safe = privacy.records(primers, primer => `${primer.name}\n${primer.sequence}`);
      const projected = privacy.text(format === "idt" ? primerBulkOrder(safe) : format === "csv" ? primerLibraryCsv(safe) : primerLibraryFasta(safe), format === "fasta" ? ";" : "#");
      const file = await writeWithPrivateOwnership(this.app, { privacy, sourcePaths: sources }, { path: privacy.label(path), content: projected });
      const fragment = document.createDocumentFragment();
      const label = document.createElement("span");
      label.textContent = `Exported ${safe.length} ${hasSelection ? "selected" : "visible"} primer${safe.length === 1 ? "" : "s"} to ${file.path}. `;
      const openButton = document.createElement("button");
      openButton.type = "button";
      openButton.className = "mod-cta";
      openButton.textContent = "Open";
      openButton.setAttribute("aria-label", `Open ${file.path}`);
      fragment.append(label, openButton);
      const notice = notify.actionable(fragment, 8000);
      openButton.addEventListener("click", () => {
        void this.app.workspace.openLinkText(file.path, "", false);
        notice.hide();
      });
    } catch (err) {
      if (!(err instanceof StandaloneExportCancelled)) notify.error(`Export primer ${format.toUpperCase()}`, err);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Table rendering
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Hard rebuild path — used on initial mount and
   * after data mutations (add, delete, delete-arm). Builds every primer
   * row once, registers it in `rowEntries` with a precomputed
   * lowercased haystack, then defers visibility to
   * `updatePrimerVisibility`. Keystroke filtering never reaches this
   * method.
   */
  private refreshTable(): void {
    if (!this.tableBody) return;
    this.tableBody.empty();
    this.rowEntries = [];
    this.emptyTr = null;

    // Build every primer row up-front. Filtering is done by show/hide
    // in `updatePrimerVisibility` — we keep the full set materialized
    // so keystrokes never have to rebuild the DOM.
    const sorted = this.allPrimers().sort((a, b) => {
      const comparison = this.sortBy === "name"
        ? a.primer.name.localeCompare(b.primer.name, undefined, { sensitivity: "base" })
        : (a.primer[this.sortBy] ?? Number.MAX_VALUE) - (b.primer[this.sortBy] ?? Number.MAX_VALUE);
      return comparison;
    });
    const available = new Set(sorted.map(({ primer }) => primer));
    for (const primer of this.selectedPrimers) {
      if (!available.has(primer)) this.selectedPrimers.delete(primer);
    }
    // Only saved Gibson primers record an annealing Tm. With none, the
    // column would show a dash in every row, so it folds away.
    this.tableBody.parentElement?.toggleClass("molbio-primer-library-table--no-anneal",
      !sorted.some(({ primer }) => primerAnnealingTm(primer) !== undefined));
    this.windowed = sorted.length > PRIMER_WINDOW_THRESHOLD;
    // A rebuild after an add or delete starts with every row closed, as it always has.
    this.expandedPrimers.clear();
    this.tableWrap?.toggleClass("molbio-primer-library-table-wrap--windowed", this.windowed);
    this.renderedWindow = "";
    for (const entry of sorted) {
      const primer = entry.primer;
      // A long list draws its rows later, in the window the reader scrolls to.
      const rendered = this.windowed ? {} : this.renderPrimerRow(entry);
      // Precompute the lowercased haystack ONCE — mirrors what
      // `searchPrimers` would compute internally but the show/hide path
      // needs the row reference too. We index name + sequence + purpose
      // + optional note so the matchable surface is identical to the
      // existing `searchPrimers` helper.
      const haystack = primerNameComparisonKey([
        primer.name,
        primer.sequence,
        primerBasesSearchText(primer.sequence),
        primer.purpose ?? "",
        primer.note ?? "",
        entry.sourcePath,
        primer.templateName ?? "",
        primer.templatePath ?? "",
        primer.bindingStart ?? "",
        primer.bindingEnd ?? "",
      ]
        .join(" "));
      this.rowEntries.push({ ...rendered, primer, source: entry, haystack, visible: true });
    }

    // Pre-build the empty-state row, hidden by default. Flipped on by
    // `updatePrimerVisibility` when no rows match. Lives inside the
    // tbody so the table chrome stays stable.
    if (!this.windowed) this.emptyTr = this.buildEmptyRow();

    // First-pass visibility — covers initial query + purpose filter.
    this.updatePrimerVisibility();
  }

  private buildEmptyRow(): HTMLTableRowElement {
    const emptyRow = this.tableBody.createEl("tr");
    const emptyTd = emptyRow.createEl("td", {
      cls: "molbio-primer-library-empty",
      attr: { colspan: "8" },
    });
    const empty = emptyTd.createDiv({ cls: "molbio-modal-empty-state" });
    const iconEl = empty.createDiv({ cls: "molbio-library-empty-icon" });
    setIcon(iconEl, "pencil");
    empty.createEl("p", {
      text: "No primers.",
      cls: "molbio-modal-empty-state-title",
    });
    empty.createEl("p", {
      text: "Design primers from a selection or add one manually.",
      cls: "molbio-modal-empty-state-desc",
    });
    emptyRow.hide();
    return emptyRow;
  }

  /**
   * Walk the materialized rows, toggle each tr's
   * `style.display` based on the live search + purpose filter. Updates
   * the count badge + empty-state row in the same pass.
   *
   * Filter semantics:
   *   - search match against name/sequence/purpose/note (lowercased)
   *   - purpose match (exact, when filter !== "all")
   */
  private updatePrimerVisibility(redrawWindow = true): void {
    if (!this.countEl) return;
    // `refreshTable` hasn't run yet (e.g. mid-`buildUI` first call) —
    // just bail; the initial `refreshTable` invocation will call us back.
    if (this.rowEntries.length === 0 && !this.emptyTr) return;

    const q = primerNameComparisonKey(this.searchQuery);
    let visibleCount = 0;
    let selectedVisibleCount = 0;
    let selectedCount = 0;
    for (const entry of this.rowEntries) {
      let show = true;
      if (this.purposeFilter !== "all" && entry.primer.purpose !== this.purposeFilter) {
        show = false;
      }
      if (show && q) {
        show = entry.haystack.includes(q) || entry.haystack.includes(q.replace(/\s+/g, ""));
      }
      entry.visible = show;
      const selected = this.selectedPrimers.has(entry.primer);
      if (entry.tr && entry.detailTr && entry.checkbox) {
        // Above the threshold the window draws only visible rows.
        if (!this.windowed) {
          entry.tr.style.display = show ? "" : "none";
          if (!show) entry.detailTr.hide();
          else if (entry.tr.dataset.expanded === "true") entry.detailTr.show();
        }
        entry.checkbox.checked = selected;
        entry.tr.setAttribute("aria-selected", String(selected));
      }
      if (selected) selectedCount++;
      if (show) {
        visibleCount++;
        if (selected) selectedVisibleCount++;
      }
    }

    if (this.runPairBtn) {
      this.runPairBtn.hidden = selectedCount < 1 || selectedCount > 2;
      this.runPairBtn.setText(selectedCount === 1 ? "Run PCR with selected primer" : "Run PCR with selected pair");
    }
    this.idtButtons?.forEach((button, i) => {
      button.disabled = selectedCount === 0 && visibleCount === 0;
      button.setText(`${i === 0 ? "Export" : "Copy"} IDT bulk order${selectedCount ? ` (${selectedCount} selected)` : ""}`);
    });
    const total = this.allPrimers().length;
    this.countEl.setText(selectedCount > 0 ? `${selectedCount} selected` : visibleCount === total
      ? `${total} primer${total === 1 ? "" : "s"}`
      : `${visibleCount} of ${total} primers`);

    for (const [button, format] of [[this.exportCsvBtn, "CSV"], [this.exportFastaBtn, "FASTA"]] as const) {
      if (!button) continue;
      button.disabled = selectedCount === 0 && visibleCount === 0;
      button.setText(selectedCount ? `Export ${selectedCount} selected (${format})` : `Export ${format}`);
    }

    if (this.selectAllCheckbox) {
      this.selectAllCheckbox.checked = visibleCount > 0 && selectedVisibleCount === visibleCount;
      this.selectAllCheckbox.indeterminate = selectedVisibleCount > 0 && selectedVisibleCount < visibleCount;
      this.selectAllCheckbox.disabled = visibleCount === 0;
    }
    if (this.windowed) {
      // A filter change can leave the same count and first row with other rows after it.
      if (redrawWindow) {
        this.renderedWindow = "";
        this.renderPrimerWindow();
      }
    } else if (this.emptyTr) {
      this.emptyTr.style.display = visibleCount === 0 ? "" : "none";
    }
    if (visibleCount === 0) this.describeEmptyRow(total);
  }

  /**
   * The empty row is titled "No primers." either way. Its description, and data-empty-state, tell an empty
   * library from a search or purpose filter that hides every primer.
   */
  private describeEmptyRow(total: number): void {
    const desc = this.emptyTr?.querySelector(".molbio-modal-empty-state-desc");
    if (!desc) return;
    const typed = this.searchQuery.trim();
    const query = typed.length > 40 ? `${typed.slice(0, 40)}…` : typed;
    const purpose = this.purposeFilter === "all" ? "" : this.purposeFilter;
    const filtered = total > 0 && (query !== "" || purpose !== "");
    desc.closest(".molbio-modal-empty-state")?.setAttribute("data-empty-state", filtered ? "filtered" : "empty");
    if (!filtered) {
      desc.setText("Design primers from a selection or add one manually.");
      return;
    }
    const none = !query ? `None have purpose "${purpose}"`
      : `None${purpose ? ` with purpose "${purpose}"` : ""} match "${query}"`;
    const undo = [query ? "clear the search" : "", purpose ? "choose All purposes" : ""].filter(Boolean).join(" and ");
    desc.setText(`${none}. ${undo[0].toUpperCase()}${undo.slice(1)} to see ${total === 1 ? "the saved primer" : `all ${total} primers`}.`);
  }

  private onTableScroll(): void {
    if (!this.windowed || this.windowRaf !== 0) return;
    this.windowRaf = requestAnimationFrame(() => {
      this.windowRaf = 0;
      if (this.tableWrap?.isConnected) this.renderPrimerWindow();
    });
  }

  /**
   * Draw the rows in view, plus a buffer, between two spacer rows that keep
   * the scroll height. Rows keep their selection, and an open row stays open,
   * because both live on the modal rather than on the row's elements.
   */
  private renderPrimerWindow(): void {
    const wrap = this.tableWrap;
    if (!wrap) return;
    const visible = this.rowEntries.filter((entry) => entry.visible);
    const rowHeight = this.primerRowHeight;
    const first = Math.floor(wrap.scrollTop / rowHeight);
    const last = Math.ceil((wrap.scrollTop + (wrap.clientHeight || 400)) / rowHeight);
    const start = Math.min(Math.max(0, first - PRIMER_WINDOW_BUFFER), Math.max(0, visible.length - 1));
    const end = Math.min(visible.length, last + PRIMER_WINDOW_BUFFER);
    const windowKey = `${start}:${end}:${visible.length}:${visible[start]?.primer.name ?? ""}`;
    if (windowKey === this.renderedWindow && this.tableBody.childElementCount > 0) return;
    this.renderedWindow = windowKey;

    // The rebuild replaces every row; hand keyboard focus to the same control in its new row.
    const active = this.tableBody.ownerDocument.activeElement as HTMLElement | null;
    const controls = (tr: HTMLTableRowElement) => Array.from(tr.querySelectorAll<HTMLElement>("input, button, [tabindex]"));
    const focused = active && this.tableBody.contains(active)
      ? this.rowEntries.find((entry) => entry.tr?.contains(active)) : undefined;
    const focusedAt = focused?.tr ? controls(focused.tr).indexOf(active as HTMLElement) : -1;

    for (const entry of this.rowEntries) {
      entry.tr = undefined;
      entry.detailTr = undefined;
      entry.checkbox = undefined;
    }
    this.tableBody.empty();
    const spacer = (cls: string, rows: number) => {
      const td = this.tableBody.createEl("tr", { cls }).createEl("td", { cls: "molbio-primer-library-spacer-cell", attr: { colspan: "8" } });
      td.style.height = `${rows * rowHeight}px`;
    };
    spacer("molbio-primer-library-spacer-top", start);
    for (let k = start; k < end; k++) {
      const entry = visible[k];
      Object.assign(entry, this.renderPrimerRow(entry.source));
      const selected = this.selectedPrimers.has(entry.primer);
      entry.checkbox!.checked = selected;
      entry.tr!.setAttribute("aria-selected", String(selected));
    }
    spacer("molbio-primer-library-spacer-bot", visible.length - end);
    this.emptyTr = this.buildEmptyRow();
    this.emptyTr.style.display = visible.length === 0 ? "" : "none";

    const measured = visible[start]?.tr?.offsetHeight ?? 0;
    if (measured > 0 && !this.expandedPrimers.has(visible[start].primer)) this.primerRowHeight = measured;
    if (focused && focusedAt >= 0 && focused.tr) controls(focused.tr)[focusedAt]?.focus({ preventScroll: true });
  }

  private renderPrimerRow(entry: SourcedPrimer): { tr: HTMLTableRowElement; detailTr: HTMLTableRowElement; checkbox: HTMLInputElement } {
    const { primer } = entry;
    const tr = this.tableBody.createEl("tr", { cls: "molbio-primer-library-row" });
    const expandedAtStart = this.expandedPrimers?.has(primer) ?? false;
    tr.dataset.expanded = String(expandedAtStart);

    // The name wraps in its column, so a long one reads without hovering; the
    // full value also stays on data-full-text.
    const nameTd = tr.createEl("td", {
      cls: "molbio-primer-library-cell-name",
      attr: { "data-full-text": primer.name },
    });
    const nameRow = nameTd.createDiv({ cls: "molbio-primer-library-name-row" });
    const checkbox = nameRow.createEl("input", {
      attr: { type: "checkbox", "aria-label": `Select ${primer.name}` },
    });
    checkbox.checked = this.selectedPrimers?.has(primer) ?? false;
    checkbox.addEventListener("click", (event) => event.stopPropagation());
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) this.selectedPrimers.add(primer);
      else this.selectedPrimers.delete(primer);
      this.updatePrimerVisibility(false);
    });
    const openBtn = nameRow.createSpan({ cls: "molbio-primer-library-open" });
    // A name breaks at spaces and hyphens on its own; an underscore gets a
    // break point too, so M13_fwd splits before any letter does.
    primer.name.split("_").forEach((part, index) => {
      if (index > 0) {
        openBtn.append("_");
        openBtn.createEl("wbr");
      }
      openBtn.append(part);
    });
    openBtn.setAttribute("role", "button");
    openBtn.setAttribute("tabindex", "0");
    openBtn.setAttribute("aria-expanded", "false");
    if (expandedAtStart) openBtn.setAttribute("aria-expanded", "true");

    const seqTd = tr.createEl("td", {
      cls: "molbio-primer-library-cell-seq",
      attr: { "data-full-text": primer.sequence, title: primer.sequence },
    });
    seqTd.createEl("code", { text: primer.sequence || "—" });

    const sourceTemplate = primer.templateName
      ?? primer.templatePath?.split("/").pop()?.replace(/\.md$/i, "");
    const strandLabel = primer.strand === -1 ? "−" : primer.strand === 1 ? "+" : "";
    const bindingSite = Number.isFinite(primer.bindingStart) && Number.isFinite(primer.bindingEnd)
      ? `${primer.bindingStart}–${primer.bindingEnd}${strandLabel ? ` ${strandLabel}` : ""}`
      : "";
    // A library file shows its name; the tooltip holds the full path.
    const sourceSummary = sourceTemplate
      ? `${sourceTemplate}${bindingSite ? ` · ${bindingSite}` : ""}`
      : entry.sourcePath.split("/").pop() ?? entry.sourcePath;
    const sourceTd = tr.createEl("td", {
      cls: "molbio-primer-library-cell-source",
      attr: { title: sourceTemplate ? sourceSummary : entry.sourcePath, "data-full-text": sourceSummary },
    });
    // The cell wraps, but a binding site never does.
    if (sourceTemplate) {
      sourceTd.append(sourceTemplate);
      if (bindingSite) {
        sourceTd.append(" · ");
        sourceTd.createSpan({ cls: "molbio-primer-library-site", text: bindingSite });
      }
    } else {
      sourceTd.append(sourceSummary);
    }

    const fullTm = goldenGateAnnealingNote.test(primer.note ?? "")
      ? (/^[ACGT]{2,}$/.test(primer.sequence) ? tmNearestNeighbor(primer.sequence) : undefined)
      : primer.tm;
    tr.createEl("td", {
      text: primer.sequence ? primerNumber(fullTm) : "—",
      cls: "molbio-primer-library-cell-num molbio-primer-library-cell-tm",
    });
    // Saved Gibson primers record the annealing measurement in this note.
    // Read that value rather than treating the full oligo Tm as annealing Tm.
    const annealingTm = primerAnnealingTm(primer);
    const annealingLabel = annealingTm === undefined ? undefined : `Tm (annealing): ${annealingTm}\u00a0°C`;
    tr.createEl("td", {
      text: annealingTm === undefined ? "—" : Number(annealingTm).toFixed(1),
      cls: "molbio-primer-library-cell-num molbio-primer-library-cell-anneal",
    });
    tr.createEl("td", {
      text: primer.sequence ? primerNumber(primer.gc) : "—",
      cls: "molbio-primer-library-cell-num",
    });
    tr.createEl("td", {
      text: primer.purpose ?? "—",
      cls: "molbio-primer-library-cell-purpose",
      attr: { "data-full-text": primer.purpose ?? "—" },
    });

    // Copy + Delete are compact 24px icon buttons in one inline row
    // (matches the feature-library modal's edit/delete icon-button family)
    // so both fit on a single 36px-tall line inside a 96px column instead
    // of stacking as full-text buttons.
    const actionsTd = tr.createEl("td", { cls: "molbio-primer-library-cell-actions" });
    const actionsRow = actionsTd.createDiv({ cls: "molbio-primer-library-actions-row" });

    // Keep Copy/Delete in their 80 px column; the source action belongs beside
    // the source label, whose cell already wraps long paths and template names.
    const sourceAction = `Open ${entry.sourcePath.split("/").pop()}`;
    const sourceBtn = sourceTd.createEl("button", {
      cls: "molbio-primer-library-icon-btn",
      attr: { type: "button", "aria-label": sourceAction },
    });
    setIcon(sourceBtn, "file-text");
    sourceBtn.addEventListener("click", viewAction("Open source note", async () => {
      const file = this.app.vault.getAbstractFileByPath(entry.sourcePath);
      if (!(file instanceof TFile)) {
        notify.warn("The source note moved or was deleted. Reopen the library.");
        return;
      }
      if (file.basename === "Primers") rememberPrimerLibrary(this.app, file.path);
      try { await this.app.workspace.getLeaf(false).openFile(file); }
      catch (err) { notify.error("Open source note", err); }
    }));

    // Copy sequence
    if (primer.sequence) {
      const copyBtn = actionsRow.createEl("button", {
        cls: "molbio-primer-library-icon-btn",
        attr: { type: "button" },
      });
      setIcon(copyBtn, "copy");
      const copyLabelId = nextPrimerLibraryControlId("copy-label");
      copyBtn.setAttribute("aria-labelledby", copyLabelId);
      // The same words, where Obsidian looks for a tooltip.
      copyBtn.setAttribute("aria-label", `Copy sequence for ${primer.name}`);
      copyBtn.createSpan({
        cls: "molbio-sr-only",
        text: `Copy sequence for ${primer.name}`,
        attr: { id: copyLabelId },
      });
      copyBtn.addEventListener("click", () => {
        if (entry.sourcePath.split("/").pop() === "Primers.md") rememberPrimerLibrary(this.app, entry.sourcePath);
        copyStandaloneExport(this.app, primer.sequence, [entry.sourcePath])
          .then(() => notify.copied("primer sequence"))
          .catch((err) => { if (!(err instanceof StandaloneExportCancelled)) notify.error("Copy primer sequence", err); });
      });
    }

    // Delete
    const primerIndex = this.libraryDoc.primers.indexOf(primer);
    const deleteArmed = primerIndex >= 0 && this.armedDeletePrimerIndex === primerIndex;
    if (entry.writable) {
      const editBtn = actionsRow.createEl("button", {
        cls: "molbio-primer-library-icon-btn",
        attr: { type: "button", "aria-label": `Edit primer ${primer.name}` },
      });
      setIcon(editBtn, "pencil");
      editBtn.addEventListener("click", () => this.editPrimer(primer));
      const delBtn = actionsRow.createEl("button", {
        cls: `molbio-primer-library-icon-btn molbio-primer-library-icon-btn-delete${deleteArmed ? " is-armed" : ""}`,
        attr: { type: "button" },
      });
      const cancel = actionsRow.createEl("button", { text: "Cancel", attr: { type: "button" } });
      const show = (armed: boolean) => {
        cancel.hidden = !armed;
        delBtn.empty();
        delBtn.toggleClass("is-armed", armed);
        delBtn.setAttribute("aria-label", `${armed ? "Confirm delete" : "Delete"} primer ${primer.name}`);
        if (armed) delBtn.setText("Confirm delete"); else setIcon(delBtn, "trash-2");
      };
      show(deleteArmed);
      cancel.addEventListener("click", () => {
        this.armedDeletePrimerIndex = null;
        this.disarmDelete = undefined;
        show(false);
        delBtn.focus();
      });
      delBtn.addEventListener("click", () => {
        if (this.armedDeletePrimerIndex !== primerIndex) {
          this.disarmDelete?.();
          this.disarmDelete = () => show(false);
          void this.deletePrimer(primer);
          show(this.armedDeletePrimerIndex === primerIndex);
          delBtn.focus();
        } else void this.deletePrimer(primer);
      });
    }

    const detailTr = this.tableBody.createEl("tr", { cls: "molbio-primer-library-detail-row" });
    detailTr.style.display = expandedAtStart ? "" : "none";
    detailTr.id = nextPrimerLibraryControlId("details");
    openBtn.setAttribute("aria-controls", detailTr.id);
    const detailCell = detailTr.createEl("td", { attr: { colspan: "8" } });
    const details = detailCell.createDiv({ cls: "molbio-primer-library-details" });
    details.createEl("strong", { text: primer.name });
    details.createEl("p", { text: `Library file: ${entry.sourcePath}` });
    details.createEl("button", {
      text: sourceAction,
      attr: { type: "button" },
    }).addEventListener("click", () => sourceBtn.click());
    if (primer.sequence) {
      details.createEl("code", { text: primer.sequence, cls: "molbio-primer-library-full-seq" });
      details.createEl("p", { text: `${primer.sequence.length} nt · Tm (full) ${primerNumber(fullTm)}\u00a0°C · GC ${primerNumber(primer.gc)}% · ${primer.purpose ?? "—"}` });
    } else {
      details.createEl("p", { text: "No sequence found in this primer note." });
    }
    if (primer.note) {
      const note = annealingLabel
        ? primer.note.replace(/(Annealing part: \d+ nt · )Tm /, "$1Tm (annealing): ")
        : primer.note;
      details.createEl("p", { text: note.replace(/ °C/g, "\u00a0°C") });
    }
    if (primer.templateName || primer.templatePath) {
      const position = primer.bindingStart && primer.bindingEnd
        ? ` · ${primer.bindingStart}–${primer.bindingEnd} ${primer.strand === -1 ? "−" : "+"}`
        : "";
      details.createEl("p", { text: `Designed for ${primer.templateName ?? primer.templatePath}${position}` });
    }
    const sitesEl = details.createDiv({ text: primer.sequence ? "Loading templates…" : "" });
    let loaded = false;
    const load = (): void => {
      if (loaded || !primer.sequence) return;
      loaded = true;
      void this.showBindingSites(primer, sitesEl);
    };
    if (expandedAtStart) load();
    const toggle = (): void => {
      const expanded = tr.dataset.expanded !== "true";
      tr.dataset.expanded = String(expanded);
      if (expanded) this.expandedPrimers?.add(primer);
      else this.expandedPrimers?.delete(primer);
      openBtn.setAttribute("aria-expanded", String(expanded));
      detailTr.style.display = expanded ? "" : "none";
      if (expanded) load();
    };
    tr.addEventListener("click", (event) => {
      const button = (event.target as HTMLElement).closest("button");
      if (button && button !== openBtn) return;
      toggle();
    });
    openBtn.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        toggle();
      }
    });
    return { tr, detailTr, checkbox };
  }

  private async showBindingSites(primer: LibraryPrimer, output: HTMLElement): Promise<void> {
    const session = this.captureModalSession();
    try {
      if (!this.bindingTemplates) {
        const plasmids = await loadVaultPlasmids(this.app);
        if (!this.isModalSessionCurrent(session) || !output.isConnected) return;
        this.bindingTemplates = plasmids
          .filter((entry) => entry.path !== this.libraryPath && Boolean(entry.plasmid.sequence))
          .map((entry) => ({
            path: entry.path,
            name: entry.plasmid.name,
            sequence: entry.plasmid.sequence!,
            circular: entry.plasmid.topology === "circular",
          }));
      }
      output.empty();
      const picker = output.createEl("select", { attr: { "aria-label": "Binding site template" } });
      picker.createEl("option", { value: "*", text: "All templates", attr: { "data-source-pinned": "true", "data-source-note": "Search the vault" } });
      for (const template of this.bindingTemplates) {
        picker.createEl("option", { value: template.path, text: `${template.name} · ${template.path}` });
      }
      if (primer.templatePath && this.bindingTemplates.some((item) => item.path === primer.templatePath)) {
        picker.value = primer.templatePath;
      }
      attachFuzzySourcePicker(this.app, picker, { label: "Binding site template", emptyText: "All templates" });
      const results = output.createDiv({ cls: "molbio-primer-binding-results" });
      const render = (): void => {
        results.empty();
        const selected = this.bindingTemplates?.filter((item) => picker.value === "*" || item.path === picker.value) ?? [];
        const hits = selected.flatMap(template => {
          const length = template.sequence.length;
          const plasmid = { name: template.name, length, sequence: template.sequence, features: [], topology: template.circular ? "circular" as const : "linear" as const };
          return (["forward", "reverse"] as const).flatMap(direction =>
            findPcrPrimerBindings(plasmid, primer.sequence, direction, 2).filter(hit => hit.start < length)
              .map(hit => {
                const top = direction === "forward" ? hit.annealing : reverseComplement(hit.annealing);
                const mismatches = [...top].filter((base, i) => !dnaIupacBasesCompatible(base, template.sequence[(hit.start + i) % length])).length;
                return { template, site: { start: hit.start + 1, end: (hit.start + top.length - 1) % length + 1,
                  strand: direction === "reverse" ? -1 : 1, tail: hit.tail.length, mismatches } };
              }));
        });
        if (!hits.length) {
          results.setText("No binding sites meeting the PCR criteria with up to 2 mismatches.");
          return;
        }
        const table = results.createEl("table", { cls: "molbio-primer-binding-table" });
        const header = table.createEl("thead").createEl("tr");
        for (const label of ["Template", "Position", "Strand", "5′ tail (nt)", "Mismatches"]) header.createEl("th", { text: label });
        const body = table.createEl("tbody");
        for (const { template, site } of hits) {
          const row = body.createEl("tr");
          const cell = row.createEl("td");
          const link = cell.createEl("a", { text: template.name, href: "#" });
          link.addEventListener("click", (event) => {
            event.preventDefault();
            void this.app.workspace.openLinkText(template.path, "", false);
          });
          cell.createDiv({ text: template.path, cls: "molbio-primer-binding-path" });
          row.createEl("td", { text: `${site.start}–${site.end}` });
          row.createEl("td", { text: site.strand === -1 ? "−" : "+" });
          row.createEl("td", { text: String(site.tail) });
          row.createEl("td", { text: String(site.mismatches) });
        }
      };
      picker.addEventListener("change", render);
      render();
    } catch (err) {
      if (this.isModalSessionCurrent(session) && output.isConnected) {
        output.setText("Could not search plasmid binding sites.");
      }
    }
  }

  private async deletePrimer(primer: LibraryPrimer): Promise<void> {
    if (this.primerRefreshRequired) {
      notify.warn("Reopen the Primer library before making another change.");
      return;
    }
    if (this.primerChangePending) {
      notify.warn("Wait for the current primer change to finish, then try again.");
      return;
    }
    const session = this.captureModalSession();
    const path = this.libraryPath;
    const primerIndex = this.libraryDoc.primers.indexOf(primer);
    if (primerIndex < 0) return;
    if (this.armedDeletePrimerIndex !== primerIndex) {
      this.armedDeletePrimerIndex = primerIndex;
      notify.warn(`Press Confirm Delete to remove primer "${primer.name}".`);
      if (this.deleteAnnounceEl) {
        this.deleteAnnounceEl.setText(
          `Click again to confirm delete of primer ${primer.name}.`,
        );
      }
      return;
    }
    this.beginPrimerChange();
    const snapshot = [...this.libraryDoc.primers];
    const sourceBefore = this.srcContentAtOpen;
    this.libraryDoc.primers = this.libraryDoc.primers.filter((p) => p !== primer);
    this.armedDeletePrimerIndex = null;
    let saved = false;
    try {
      await this.saveDoc("deleting");
      saved = true;
      const deletedSource = this.srcContentAtOpen;
      const undoSource = await recordPrimerActivity(this.app, path, "delete-primer", `Deleted primer ${primer.name}`) ?? deletedSource;
      if (!this.isModalSessionCurrent(session)) return;
      if (sourceBefore !== null && undoSource !== null && deletedSource !== null) {
        this.offerDeleteUndo(path, primer.name, sourceBefore, undoSource, deletedSource);
      }
      else notify.ok(`Deleted "${primer.name}".`);
      if (this.deleteAnnounceEl) {
        this.deleteAnnounceEl.setText(`Deleted primer ${primer.name}.`);
      }
    } catch (err) {
      if (!this.isModalSessionCurrent(session)) return;
      this.libraryDoc.primers = snapshot;
      if (err instanceof UnsavedPrimerLibraryError) {
        notify.warn(err.message);
      } else if (err instanceof PrimerLibraryConflictError) {
        // foreign write detected between modal-open and Save.
        // Surface a clear "reload" affordance so the user understands their
        // delete was NOT silently applied on top of stale data.
        notify.warn(
          `"${err.path}" changed externally — your delete was not saved. Please close and re-open the Primer library.`,
        );
        await this.handleExternalReload(session);
      } else {
        notify.warn(err instanceof PrimerLibrarySaveError ? err.message : "Save failed — your change was reverted.");
      }
    } finally {
      await this.finishPrimerChange(session, saved);
    }
    if (!this.isModalSessionCurrent(session)) return;
    this.refreshTable();
  }

  private offerDeleteUndo(path: string, name: string, before: string, expected: string, deletedSource: string): void {
    const file = this.app.vault.getAbstractFileByPath(path);
    const fragment = document.createDocumentFragment();
    fragment.append(`Deleted "${name}". `);
    const undo = document.createElement("button");
    undo.type = "button";
    undo.textContent = "Undo";
    fragment.append(undo);
    const notice = notify.actionable(fragment, 10000);
    undo.addEventListener("click", viewAction("Undo delete", async () => {
      if (undo.disabled || this.primerChanges().pending) return;
      undo.disabled = true;
      const session = this.captureModalSession();
      this.beginPrimerChange();
      let saved = false;
      try {
        if (!(file instanceof TFile)) throw new Error("The library moved or was deleted; this delete cannot be undone.");
        await this.app.vault.process(file, source => {
          assertPrimerLibraryOutsideExports(this.app, file.path);
          if (file.path !== path || this.app.vault.getAbstractFileByPath(path) !== file || source !== expected
            || restorePrimerLibraryFrontmatter(source, deletedSource) !== source) {
            throw new Error("The primer library changed; this delete cannot be undone.");
          }
          return restorePrimerLibraryFrontmatter(source, before);
        });
        saved = true;
        await this.recordPrimerActivity(path, "restore-primer", `Restored primer ${name}`);
        notice.hide();
        notify.ok(`Restored "${name}".`);
      } catch (error) { notify.error("Undo delete", error); }
      finally { await this.finishPrimerChange(session, saved); }
    }));
  }

  /**
   * re-load Primers.md after a conflict was detected. Discards
   * any in-flight in-memory edits (caller has already restored the pre-edit
   * snapshot) and re-renders the table against the fresh on-disk state.
   * Best-effort — if reload itself fails we leave the modal as-is and the
   * user can close+re-open manually.
   */
  private async handleExternalReload(session = this.captureModalSession()): Promise<void> {
    try {
      await this.loadDoc(session);
    } catch (err) {
      if (this.isModalSessionCurrent(session)) notify.error("Reload primer library", err);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Add form
  // ──────────────────────────────────────────────────────────────────────────

  private editPrimer(primer: LibraryPrimer): void {
    if (this.primerChangePending || this.primerRefreshRequired) {
      notify.warn("Wait for the library to refresh, then try again.");
      return;
    }
    this.editingPrimer = primer;
    this.addFormVisible = true;
    this.addFormEl.empty();
    this.buildAddForm(this.addFormEl);
    this.addFormEl.show();
    this.addFormEl.querySelector<HTMLInputElement>("input")?.focus();
    const addBtn = this.contentEl.querySelector<HTMLButtonElement>(".molbio-primer-library-add-btn");
    addBtn?.setText("Cancel");
    addBtn?.setAttribute("aria-expanded", "true");
  }

  private buildAddForm(parent: HTMLElement): void {
    const editing = this.editingPrimer;
    const grid = parent.createDiv({ cls: "molbio-primer-library-add-grid" });

    // Pre-allocate the error span id so we
    // can wire each input's aria-describedby to it BEFORE the inputs are
    // created. The error span carries the actual message; the inputs are
    // marked aria-invalid only when validation fails.
    const errorElId = nextPrimerLibraryControlId("add-error");

    const nameInput = this.addInput(grid, "Name", "text", "e.g. M13_fwd", errorElId);
    const seqInput = this.addInput(grid, "Sequence (5′→3′)", "text", "ACGT…", errorElId);
    const purposeSel = this.addPurposeSelect(grid);
    const noteInput = this.addInput(grid, "Note (optional)", "textarea", "", errorElId);
    if (editing) {
      nameInput.value = editing.name;
      seqInput.value = editing.sequence;
      purposeSel.value = editing.purpose ?? "";
      noteInput.value = editing.note ?? "";
    }

    const initialName = nameInput.value;
    const initialSequence = seqInput.value;
    const initialPurpose = purposeSel.value;
    const initialNote = noteInput.value;

    const errorEl = parent.createDiv({ cls: "molbio-primer-library-add-error" });
    errorEl.id = errorElId;
    errorEl.setAttribute("role", "alert");
    errorEl.setAttribute("aria-live", "polite");
    errorEl.hide();

    const actions = this.onAdded ? this.contentEl.createDiv({ cls: "molbio-primer-library-footer" }) : parent;
    if (this.onAdded) {
      const cancel = actions.createEl("button", { text: "Cancel", attr: { type: "button" } });
      cancel.addEventListener("click", () => this.close());
    }
    const saveBtn = actions.createEl("button", {
      text: "Save primer",
      cls: "mod-cta molbio-primer-library-save-btn",
    });

    // Clear aria-invalid the moment the user starts editing a
    // field — they're correcting it, so the stale invalid state would
    // mislead SR users back-tabbing through the form.
    nameInput.addEventListener("input", () => nameInput.setAttribute("aria-invalid", "false"));
    seqInput.addEventListener("input", () => seqInput.setAttribute("aria-invalid", "false"));

    saveBtn.addEventListener("click", viewAction("Save primer", async () => {
      if (this.containerEl?.classList.contains("is-closing")) return;
      if (this.primerChangePending) {
        errorEl.setText("Wait for the current primer change to finish, then try again.");
        errorEl.show();
        return;
      }
      if (this.primerRefreshRequired) {
        const session = this.captureModalSession();
        this.beginPrimerChange();
        await this.finishPrimerChange();
        if (!this.isModalSessionCurrent(session) || this.primerRefreshRequired) return;
      }
      errorEl.hide();
      nameInput.setAttribute("aria-invalid", "false");
      seqInput.setAttribute("aria-invalid", "false");

      const normalized = seqInput.value.toUpperCase().replace(/\s/g, "");
      const sequenceChanged = !editing || (seqInput.value !== initialSequence
        && normalized !== editing.sequence.toUpperCase().replace(/\s/g, ""));
      const rawSeq = sequenceChanged ? normalized : editing.sequence;
      const name = editing && nameInput.value === initialName ? editing.name : nameInput.value.trim();
      const entry: LibraryPrimer = { ...editing, name, sequence: rawSeq };
      if (!editing || purposeSel.value !== initialPurpose) {
        entry.purpose = (purposeSel.value || undefined) as LibraryPrimer["purpose"];
      }
      // Clearing an existing note removes the key; an explicit "" written by hand or by an agent stays.
      if (editing ? noteInput.value !== initialNote : noteInput.value !== "") entry.note = editing && noteInput.value === "" ? undefined : noteInput.value;
      if (!editing) entry.createdAt = new Date().toISOString();
      if (sequenceChanged) {
        entry.tm = undefined;
        entry.gc = undefined;
        if (/^[ACGT]+$/.test(rawSeq)) {
          try {
            entry.tm = parseFloat(tmNearestNeighbor(rawSeq).toFixed(1));
            entry.gc = parseFloat(gcContent(rawSeq).toFixed(1));
          } catch {
            entry.tm = 0;
            entry.gc = 0;
          }
        }
      }

      try {
        validatePrimer(entry, {
          existing: this.libraryDoc.primers.filter(p => p !== editing),
          original: editing ?? undefined,
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        errorEl.setText(msg);
        errorEl.show();
        const isDuplicateName = msg.startsWith("Primer name already exists");
        nameInput.setAttribute("aria-invalid", String(name.length === 0 || isDuplicateName));
        seqInput.setAttribute("aria-invalid", String(sequenceChanged && (rawSeq.length === 0 || !/^[ACGTRYSWKMBDHVN]+$/.test(rawSeq))));
        if (isDuplicateName) nameInput.focus();
        return;
      }

      if (editing && !this.libraryDoc.primers.includes(editing)) {
        errorEl.setText("This primer changed. Reopen Edit and try again.");
        errorEl.show();
        return;
      }

      if (editing && !sequenceChanged && entry.name === editing.name
        && entry.note === editing.note && entry.purpose === editing.purpose) {
        this.addFormVisible = false;
        this.addFormEl.hide();
        this.editingPrimer = null;
        const addBtn = this.contentEl.querySelector<HTMLButtonElement>(".molbio-primer-library-add-btn");
        addBtn?.setText("Add primer");
        addBtn?.setAttribute("aria-expanded", "false");
        return;
      }

      this.beginPrimerChange();
      this.addFormSaving = true;
      if (this.onAdded) saveBtn.disabled = true;
      const addSnapshot = [...this.libraryDoc.primers];
      const editSnapshot = editing ? { ...editing } : null;
      if (editing) Object.assign(editing, entry);
      else this.libraryDoc.primers.push(entry);
      const session = this.captureModalSession();
      const path = this.libraryPath;
      let saved = false;

      let bindingNotice = "";
      await (async () => {
        if (editing && sequenceChanged && (editing.templatePath || editing.templateName
          || editing.bindingStart !== undefined || editing.bindingEnd !== undefined || editing.strand !== undefined)) {
          bindingNotice = await this.refreshEditedBinding(editing);
        }
        return this.saveDoc();
      })()
        .then(async (file) => {
          saved = true;
          await this.recordPrimerActivity(path, editing ? "edit-primer" : "add-primer",
            editing && initialName !== name
              ? `Renamed ${initialName} to ${name}${sequenceChanged ? `; sequence ${rawSeq.length} nt` : ""}`
              : `${editing ? "Edited" : "Added"} primer ${name} (${rawSeq.length} nt)`);
          if (!this.isModalSessionCurrent(session)) return;
          notify.ok(`Saved "${name}" to ${this.libraryPath}.${bindingNotice ? " " + bindingNotice : ""}`);
          if (this.onAdded) {
            this.closeNow();
            this.onAdded(file, entry);
            return;
          }
          // Reset form
          nameInput.value = "";
          seqInput.value = "";
          noteInput.value = "";
          purposeSel.value = "";
          this.refreshTable();
          this.addFormVisible = false;
          this.addFormEl.hide();
          this.editingPrimer = null;
          const addBtn = this.contentEl.querySelector<HTMLButtonElement>(".molbio-primer-library-add-btn");
          addBtn?.setText("Add primer");
          addBtn?.setAttribute("aria-expanded", "false");
        })
        .catch(async (err) => {
          if (!this.isModalSessionCurrent(session)) return;
          this.libraryDoc.primers = addSnapshot;
          if (editing && editSnapshot) {
            for (const key of Object.keys(editing)) delete (editing as unknown as Record<string, unknown>)[key];
            Object.assign(editing, editSnapshot);
          }
          if (err instanceof UnsavedPrimerLibraryError) {
            if (!editing) this.primerRefreshRequired = true;
            notify.warn(err.message);
          } else if (err instanceof PrimerLibraryConflictError) {
            // same conflict path as deletePrimer. Reload the
            // fresh on-disk doc so the user can re-decide their add against
            // current state (the duplicate-name guard might now reject it).
            notify.warn(
              `"${err.path}" changed externally — your primer was not saved. Please close and re-open the Primer library.`,
            );
            await this.handleExternalReload(session);
            if (!this.isModalSessionCurrent(session)) return;
            if (!this.onAdded) this.refreshTable();
          } else {
            notify.warn(err instanceof PrimerLibrarySaveError ? err.message : "Save failed — your change was reverted.");
            offerPrimerLibraryMigration(errorEl, this.app, this.libraryPath, err, () => this.refreshAfterViewAdded(session));
          }
        })
        .finally(() => {
          this.addFormSaving = false;
          if (this.onAdded) saveBtn.disabled = false;
          return this.finishPrimerChange(session, saved);
        });
    }));
  }

  /** A changed sequence must earn its binding coordinates again from current DNA. */
  private async refreshEditedBinding(primer: LibraryPrimer): Promise<string> {
    primer.bindingStart = undefined;
    primer.bindingEnd = undefined;
    primer.strand = undefined;
    try {
      const named = !primer.templatePath && primer.templateName
        ? this.app.vault.getMarkdownFiles().filter(file => file.basename === primer.templateName) : [];
      const file = primer.templatePath ? this.app.vault.getAbstractFileByPath(primer.templatePath)
        : named.length === 1 ? named[0] : null;
      if (file instanceof TFile) {
        const block = extractFirstPlasmidBlock(await this.app.vault.read(file));
        const parsed = block ? parsePlasmidBlock(block) : null;
        if (parsed?.ok && parsed.plasmid.sequence) {
          const sites = findPrimerBindingSites(parsed.plasmid.sequence, primer.sequence, parsed.plasmid.topology === "circular");
          if (sites.length === 1) {
            primer.bindingStart = sites[0].start;
            primer.bindingEnd = sites[0].end;
            primer.strand = sites[0].strand;
            return "Binding site updated.";
          }
          if (sites.length === 0) {
            const candidates = (["forward", "reverse"] as const).flatMap(direction =>
              findPcrPrimerBindings(parsed.plasmid, primer.sequence, direction, 0)
                .filter(hit => hit.start < parsed.plasmid.sequence!.length)
                .map(hit => ({ ...hit, strand: direction === "forward" ? 1 as const : -1 as const })));
            // Like the PCR status row, prefer the longest 3′ annealing part;
            // shorter suffix matches do not make that part non-unique.
            const longest = candidates.reduce((length, hit) => Math.max(length, hit.annealing.length), 0);
            const hits = candidates.filter(hit => hit.annealing.length === longest);
            if (hits.length === 1) {
              const hit = hits[0], length = parsed.plasmid.sequence.length;
              primer.bindingStart = (hit.start % length) + 1;
              primer.bindingEnd = ((hit.start + hit.annealing.length - 1) % length) + 1;
              primer.strand = hit.strand;
              return hit.tail ? `Binding site updated; 5′ tail of ${hit.tail.length} nt.` : "Binding site updated.";
            }
          }
          return "Previous binding coordinates cleared: no unique exact site in the template.";
        }
      }
    } catch { /* The primer can still be saved without a claimed binding site. */ }
    return "Previous binding coordinates cleared: template unavailable.";
  }

  private addInput(
    parent: HTMLElement,
    label: string,
    type: string,
    placeholder: string,
    describedById?: string,
  ): HTMLInputElement | HTMLTextAreaElement {
    const row = parent.createDiv({ cls: "molbio-primer-library-field-row" });
    const id = nextPrimerLibraryControlId(label.toLowerCase().replace(/[^a-z0-9]+/g, "-"));
    // Associate the visible label with the input via `for`/`id` for sighted and screen-reader users.
    row.createEl("label", {
      text: label,
      cls: "molbio-primer-library-field-label",
      attr: { for: id },
    });
    // When the caller passes a describedById
    // (the shared error span for the form), link the input to it so any
    // validation error fired against this form is spoken when the user is
    // on any of the input fields.
    const attrs: Record<string, string> = { id, placeholder };
    if (type !== "textarea") attrs.type = type;
    if (describedById) {
      attrs["aria-describedby"] = describedById;
    }
    const input = row.createEl(type === "textarea" ? "textarea" : "input", {
      cls: "molbio-primer-library-field-input",
      attr: attrs,
    }) as HTMLInputElement | HTMLTextAreaElement;
    input.setAttribute("aria-invalid", "false");
    return input;
  }

  private addPurposeSelect(parent: HTMLElement): HTMLSelectElement {
    const row = parent.createDiv({ cls: "molbio-primer-library-field-row" });
    const id = nextPrimerLibraryControlId("purpose");
    row.createEl("label", {
      text: "Purpose",
      cls: "molbio-primer-library-field-label",
      attr: { for: id },
    });
    const sel = row.createEl("select", {
      cls: "molbio-primer-library-field-input",
      attr: { id },
    });
    sel.createEl("option", { value: "", text: "Unspecified" });
    for (const p of PURPOSE_OPTIONS) {
      sel.createEl("option", { value: p, text: p });
    }
    return sel;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Public: append a primer from an external caller (e.g. primer-design-modal)
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Append a single primer to Primers.md without opening the full modal.
   * Used by the "Save to library" button in PrimerDesignModal.
   *
   * Throws if `primer.name` already exists in the library.
   * Callers (SaveToLibraryDialog) catch the throw and surface the message
   * back to the user instead of silently appending a duplicate.
   *
   * Parse+mutate must happen INSIDE the vault.process
   * callback using its `src` argument. Reading, parsing and pushing first and
   * then calling `vault.process(file, () => precomputedBlob)` would let
   * any other write that landed between `read` and `vault.process` get
   * silently overwritten (e.g. a concurrent DELETE /primers from MCP, or
   * the full modal's saveDoc). By re-parsing `src` inside the callback we
   * derive the new content from the version the vault layer is about to
   * commit against, preserving any concurrent foreign writes. The
   * duplicate-name check also re-runs against the live `src`, so a primer
   * that was added by a concurrent write will still throw correctly here.
   */
  static async appendPrimer(app: App, primer: LibraryPrimer, templatePath?: string, validateBeforeWrite?: () => void, path = activePrimerLibraryPath(app)): Promise<string> {
    return appendDesignedPrimers(app, [primer], validateBeforeWrite, path);
  }

  static async appendPrimerPair(app: App, primers: [LibraryPrimer, LibraryPrimer], templatePath?: string, validateBeforeWrite?: () => void, path = activePrimerLibraryPath(app)): Promise<string> {
    return appendDesignedPrimers(app, primers, validateBeforeWrite, path);
  }

  /** Append a recovered set in one vault transaction; identical retries are no-ops. */
  static async appendPrimers(app: App, primers: readonly LibraryPrimer[]): Promise<void> {
    if (primers.length === 0) return;
    const path = normalizePath(PRIMERS_PATH);
    const file = findUserPrimerLibraryFile(app);
    if (file instanceof TFile) {
      let savedSource = "";
      await app.vault.process(file, (src) => {
        assertPrimerLibraryOutsideExports(app, file.path);
        return savedSource = serializePrimerLibrary(addPrimersToDoc(parsePrimerLibrary(src), primers), src);
      });
      notifyPrimerLibraryView(app, file, savedSource);
      return;
    }
    await app.vault.create(path, serializePrimerLibrary(addPrimersToDoc({ primers: [] }, primers)));
  }

  /**
   * Atomically append a designed batch to the chosen primer note and count
   * sequence matches. Bundled sample notes are never a destination.
   */
  static async appendPrimersDedupedBySequence(
    app: App,
    primers: readonly LibraryPrimer[],
    destination?: string,
    expectedFile?: TFile | null,
    expectedRevision?: string | null,
    validateBeforeWrite?: () => void,
  ): Promise<{ newCount: number; alreadyCount: number }> {
    let summary = { newCount: 0, alreadyCount: 0 };
    const path = normalizePath(destination ?? PRIMERS_PATH);
    assertPrimerLibraryOutsideExports(app, path);
    if (isBundledSamplePrimerPath(path)) throw new Error("Choose a primer note outside bundled samples.");
    if (primers.length === 0) return summary;
    const existing = app.vault.getAbstractFileByPath(path);
    if (existing && !(existing instanceof TFile)) throw new Error(`Primer destination is not a note: ${path}`);
    const file = destination === undefined ? findUserPrimerLibraryFile(app) : existing;
    const assertDestinationIdentity = (): void => {
      // undefined means the caller did not capture an identity; null means
      // the preview explicitly reviewed a destination that did not exist.
      if (expectedFile !== undefined && ((app.vault.getAbstractFileByPath(path) ?? null) !== expectedFile
        || (expectedFile && expectedFile.path !== path))) {
        throw new Error(`The primer library destination changed (${path}). Refresh the preview before saving primers.`);
      }
    };
    let savedSource = "";
    const append = (source: string): string => {
      validateBeforeWrite?.();
      assertPrimerLibraryOutsideExports(app, file?.path ?? path);
      assertDestinationIdentity();
      if (expectedRevision != null && computeVaultRevision(source) !== expectedRevision) {
        throw new Error(`${path} changed. Refresh the preview.`);
      }
      const doc = parsePrimerLibrary(source);
      const partition = partitionPrimerBatchBySequence(primers, doc.primers);
      summary = { newCount: partition.newPrimers.length, alreadyCount: partition.alreadyCount };
      return savedSource = serializePrimerLibrary(addPrimersToDoc(doc, partition.newPrimers), source);
    };
    if (file instanceof TFile) {
      assertDestinationIdentity();
      await app.vault.process(file, append);
      notifyPrimerLibraryView(app, file, savedSource);
    } else {
      await ensureGeneratedOutputFolder(app, path.split("/").slice(0, -1).join("/"));
      assertDestinationIdentity();
      await app.vault.create(path, append(serializePrimerLibrary({ primers: [] })));
    }
    return summary;
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Bulk primer import and export
// ────────────────────────────────────────────────────────────────────────────

export function primerBulkOrder(primers: readonly LibraryPrimer[]): string {
  return primers.filter(p => p.sequence).map(p => {
    const name = /[",\r\n]/.test(p.name) ? '"' + p.name.replace(/"/g, '""') + '"' : p.name;
    return `${name},${p.sequence},25nm,STD`;
  }).join("\n");
}

export function parseBulkPrimers(text: string): LibraryPrimer[] {
  let records: Omit<LibraryPrimer, "createdAt">[];
  if (text.trimStart().startsWith(">")) {
    const parsed = parseFasta(text.trim());
    if (!parsed.ok || parsed.errors.length) throw new Error(parsed.errors.join(" "));
    records = parsed.records.map(r => ({ name: r.header, sequence: r.sequence }));
  } else {
    const { rows } = parseDelimitedTable(text.trim(), "csv");
    const header = rows[0]?.cells.map(c => c.trim().toLowerCase()) ?? [];
    const hasHeader = header.includes("name") && header.includes("sequence");
    records = (hasHeader ? rows.slice(1) : rows).map(row => {
      if (row.endedInQuotes || row.textAfterQuote) throw new Error(`Invalid quoting on row ${row.rowNumber}.`);
      const field = (key: string) => hasHeader ? row.cells[header.indexOf(key)]?.trim() : undefined;
      const purpose = field("purpose")?.toLowerCase();
      const knownPurpose = PURPOSE_OPTIONS.find(value => value === purpose);
      if (purpose && !knownPurpose) throw new Error(`Unknown purpose on row ${row.rowNumber}: ${purpose}.`);
      const note = field("note");
      const templatePath = field("templatepath") || field("template");
      return { ...(knownPurpose && { purpose: knownPurpose }), ...(note && { note }), ...(templatePath && { templatePath }),
        name: row.cells[hasHeader ? header.indexOf("name") : 0]?.trim() ?? "",
        sequence: row.cells[hasHeader ? header.indexOf("sequence") : 1]?.trim().toUpperCase() ?? "" };
    });
  }
  if (!records.length) throw new Error("Enter at least one primer.");
  const createdAt = new Date().toISOString();
  return records.map(record => {
    const primer = { ...record, createdAt, ...(/^[ACGT]+$/.test(record.sequence)
      ? { tm: Number(tmNearestNeighbor(record.sequence).toFixed(1)), gc: Number(gcContent(record.sequence).toFixed(1)) } : {}) };
    validatePrimer(primer);
    return primer;
  });
}
