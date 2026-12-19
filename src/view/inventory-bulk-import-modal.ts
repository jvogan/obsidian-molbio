/**
 * inventory-bulk-import-modal.ts — Bulk-import wizard for the Inventory
 * registry.
 *
 * 3-stage wizard:
 *   1. Source — paste, drop, or choose a delimited file or workbook. Live row
 *      counter + header preview as the user types so they get instant
 *      feedback on what we'll parse.
 *   2. Preview — per-row pass/fail table with status icons + drill-down
 *      detail panel. Optional column-mapping override overlay so users
 *      can rescue an Excel paste with non-standard headers.
 *   3. Result — summary + lists of created / skipped / errored rows with
 *      links to each created note.
 *
 * Pure engine work lives in `src/notebook-inventory-import.ts`. This
 * file is the rendering + interaction layer only — it never validates
 * rows itself, never builds InventoryItems itself, never writes the
 * vault directly. All of that delegates to the engine.
 *
 * Design choices:
 *   - aria-live region announces stage transitions so screen reader
 *     users know they've moved to a new step.
 *   - Stage transitions are 200ms opacity fade. Reduced motion → no
 *     transition. Layout never jumps because the entire stage container
 *     is wiped + re-rendered (no shift inside a persistent wrapper).
 *   - Esc closes the modal from stage 1 and from stage 3 (final step).
 *     From stage 2, Esc returns to stage 1 (preserving the paste).
 *   - Mod+Enter advances to the next stage on each step.
 *   - An unfinished paste and preview are saved as a per-vault local draft
 *     when the modal closes, including an accidental outside click.
 *   - The banner CTA "Map a name column" opens the mapping overlay with the
 *     name select focused (not kind).
 */
import { viewAction } from "./view-action";
import { App, TFile, setIcon } from "obsidian";
import { notify } from "../util/notify";
import { createFormDraft, type FormDraftStorage } from "../util/form-draft";
import {
  readTabularFile as readTabularFileWithBudget,
  TABULAR_FILE_ACCEPT,
  worksheetColumnView,
  worksheetToCsvWithRows,
  type TabularFile,
  type TabularImportBudget,
  type TabularWorkbook,
  type TabularWorksheet,
  type WorksheetCellError,
} from "../util/tabular-import";
import {
  addVaultLinkName,
  applySavedImportMapping,
  autoDetectAndParse,
  buildVaultLinkNameIndex,
  bulkImport,
  detectColumnMapping,
  extractRowCustomProperties,
  isPrivacyImportHeader,
  mergeImportColumnMapping,
  parseCustomImportCell,
  resolveCustomImportColumns,
  sanitizeSavedInventoryImportMappings,
  validateRow,
  MAX_CUSTOM_COLUMNS_PER_IMPORT,
  MAX_IMPORT_MAPPING_NAME_LENGTH,
  MAX_SAVED_IMPORT_MAPPINGS,
  type BulkImportReport,
  type CustomImportColumnSpec,
  type CustomImportValueType,
  type InventoryImportReview,
  type ImportColumnMapping,
  type ImportRow,
  type ParseResult,
  type ResolvedCustomImportColumn,
  type SavedInventoryImportMapping,
  canonicalInventoryFileName,
  allocateGeneratedImportIds,
  collectInventoryItemPaths,
  resolveInventoryImportPath,
  removeImportedPlasmidBacklinks,
  resolveImportedPlasmidPath,
  indexImportedPlasmidReferences,
  rowToInventoryItem,
  scanImportPlasmids,
  type ImportedPlasmidReference,
  inventoryImportClearFields,
} from "../notebook-inventory-import";
import { paginateInventoryRows } from "./inventory-pagination";
import type { PersistedModalPlugin } from "./persisted-modal-plugin";
import {
  createActionButton,
  modKeyGlyph,
  prefersReducedMotion,
  rafDebounce,
  setButtonDisabledReason,
  showLoadingOverlay,
} from "./ui-utils";
import { MolBioModal } from "./molbio-modal";
import { computeVaultRevision } from "../vault-revision";
import { atomicProcessVaultText } from "../util/source-frontmatter";
import {
  buildInventoryItemMarkdown,
  parseInventoryFrontmatterMarkdown,
  parseInventoryItemMarkdown,
  normalizeInventoryIdentity,
  suggestInventoryCustomPropertyKey,
  validateInventoryCustomPropertyKey,
  type InventoryCustomPropertyValue,
  type InventoryItem,
} from "../notebook-inventory";
import { createInventoryOperationId } from "../inventory-operation-journal";
import { isUnlinkedPlasmidStock } from "../plasmid-inventory-link";
import { inventoryBarcodeConflictMessage, inventoryImportConflictMessage, inventoryStockHoldsTube, refreshInventoryStockIndex, assertInventoryStockClaimsAvailable, InventoryStockConflictError } from "../inventory-stock-constraints";

// ────────────────────────────────────────────────────────────────────────────
// Plugin contract — persisted state
// ────────────────────────────────────────────────────────────────────────────

/**
 * The only thing we persist is the column-mapping override the user set
 * the last time they ran the wizard. This way returning users with a
 * non-standard "freezer-loc" / "Box #" header layout don't need to
 * re-map every time. Paste text is intentionally not persisted (privacy
 * + a fresh slate is usually what the user wants).
 */
export interface PersistedInventoryBulkImportState {
  mapping: Partial<ImportColumnMapping>;
  mappingHeaders?: string[];
  customColumns?: CustomImportColumnSpec[];
  activePresetId?: string;
  version: 1;
  savedAt: number;
}

export type InventoryBulkImportModalPlugin = PersistedModalPlugin<
  "inventoryBulkImportState",
  PersistedInventoryBulkImportState
> & {
  settings: {
    inventoryBulkImportState?: PersistedInventoryBulkImportState;
    savedInventoryImportMappings?: SavedInventoryImportMapping[];
  };
  updateSettingsCollections?: (changes: {
    savedInventoryImportMappings?: SavedInventoryImportMapping[];
  }) => Promise<void>;
};

interface WorkbookSource {
  fileName: string;
  workbook: TabularWorkbook;
  sheetIndex: number;
  sheet: TabularWorksheet | null;
  headerRow: number | undefined;
  includeHiddenRows?: boolean;
  includeHiddenColumns?: boolean;
}

interface InventoryTableSource {
  label?: string;
  worksheetRows?: [number, number][];
  errors?: Record<number, readonly WorksheetCellError[]>;
  problem?: string;
  rowScope?: string;
}

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

// Surface silent-default fields (e.g. kind defaults
// to "other" when unmapped, per validateRow/buildItem in the engine) so
// users understand the field isn't strictly optional — it just has a
// reasonable fallback. Rendered next to the field label in the mapping
// overlay.
const MAPPABLE_FIELDS: ReadonlyArray<{
  key: keyof ImportColumnMapping;
  label: string;
  required: boolean;
  defaultValue?: string;
}> = [
  { key: "kind", label: "Kind", required: false, defaultValue: "other" },
  { key: "name", label: "Name", required: true },
  { key: "id", label: "ID", required: false },
  { key: "status", label: "Status", required: false },
  { key: "amount", label: "Amount", required: false },
  { key: "unit", label: "Unit", required: false },
  { key: "concentration", label: "Concentration", required: false },
  { key: "sequence", label: "Sequence", required: false },
  { key: "freezer", label: "Freezer", required: false },
  { key: "shelf", label: "Shelf", required: false },
  { key: "box", label: "Box", required: false },
  { key: "well", label: "Well", required: false },
  { key: "locationNotes", label: "Location notes", required: false },
  { key: "expiry", label: "Expiry date", required: false },
  { key: "receivedAt", label: "Received", required: false },
  { key: "openedAt", label: "Opened date", required: false },
  { key: "vendor", label: "Vendor", required: false },
  { key: "catalog", label: "Catalog", required: false },
  { key: "lot", label: "Lot", required: false },
  { key: "barcode", label: "Barcode", required: false },
  { key: "owner", label: "Owner", required: false },
  { key: "biosafety", label: "Biosafety", required: false },
  { key: "storageTemp", label: "Storage temperature", required: false },
  { key: "freezeThawCount", label: "Freeze-thaw count", required: false },
  { key: "initialAmount", label: "Initial amount", required: false },
  { key: "reorderThresholdAmount", label: "Reorder amount", required: false },
  { key: "reorderThresholdPercent", label: "Reorder percent", required: false },
  { key: "reorderTargetAmount", label: "Reorder target", required: false },
  { key: "notes", label: "Notes", required: false },
  { key: "tags", label: "Tags", required: false },
  { key: "links", label: "Links", required: false },
  { key: "plasmidPath", label: "Plasmid", required: false },
  { key: "derivativeOf", label: "Derived from", required: false },
];

const PLACEHOLDER_TEXT =
  "kind,name,freezer,shelf,box,amount,unit,expiry\n" +
  "plasmid-stock,pUC19,Research freezer,−80°C,Box 12,50,uL,2027-12-31\n" +
  "strain,DH5α,Research freezer,−80°C,Box 1,500,uL,\n" +
  "oligo,FW-primer-1,4°C fridge,Shelf B,Tube rack,100,uM,2026-12-31";

const MAX_PERSISTED_PASTE_DRAFT_CHARS = 512_000;
const DRAFT_CHECKPOINT_INTERVAL_MS = 1_000;
const PREVIEW_YIELD_INTERVAL = 250;
const PREVIEW_PAGE_SIZE = 200;
const STAGE3_PAGE_SIZE = 100;
const CUSTOM_MAPPING_SENTINEL = "__custom__";
const CUSTOM_EXISTING_PREFIX = "__custom_existing__:";
const BULK_IMPORT_TABULAR_BUDGET: TabularImportBudget = {
  maxRows: 50_000,
  maxCells: 1_000_000,
  maxBytes: 16 * 1024 * 1024,
};

const CUSTOM_VALUE_TYPE_OPTIONS: ReadonlyArray<{ value: CustomImportValueType; label: string }> = [
  { value: "text", label: "Text" },
  { value: "number", label: "Number" },
  { value: "boolean", label: "Boolean" },
  { value: "date", label: "Date" },
  { value: "list", label: "List" },
];

function readTabularFile(file: File): Promise<TabularFile> {
  return readTabularFileWithBudget(file, BULK_IMPORT_TABULAR_BUDGET);
}

type PreviewStatusFilter = "all" | "ok" | "warn" | "conflict" | "error";

type WizardStage = 1 | 2 | 3;

interface PreviewRow {
  row: ImportRow;
  errors: string[];
  /**
   * Preview-row status:
   *   - "ok": row passes validation and the target slot is free.
   *   - "warn": row passes validation BUT will collide with an existing
   *     vault note (would be skipped without overwrite).
   *   - "conflict": row would overwrite a file that was
   *     hand-edited between CSV load and this preview. The default
   *     conflict policy ("skip") preserves the user's edits.
   *   - "error": row has validation errors.
   */
  status: "ok" | "warn" | "conflict" | "error";
  /** Optional mapped cells that this row's preview approves for clearing. */
  clearFields: string[];
  itemId: string;
  itemName: string;
  itemKind: string;
  /** Set when a plasmid column is mapped and the row names a plasmid. */
  plasmid?: PreviewPlasmid;
  /** A plasmid stock this import writes with no plasmid link; the health check flags each one. */
  unlinkedPlasmidStock: boolean;
  barcode: string;
  location: string;
  amount: string;
  expiry: string;
  /** Parsed custom frontmatter property values for this row, if any custom columns are mapped. */
  customValues?: Readonly<Record<string, InventoryCustomPropertyValue>>;
}

/** Whether a row's plasmid reference names exactly one plasmid note. */
export interface PreviewPlasmid {
  reference: string;
  state: "unique" | "missing" | "ambiguous";
  path?: string;
  message?: string;
}

/**
 * Resolve a row's plasmid reference exactly as the writer does. The
 * writer skips a row whose reference is missing or ambiguous, so the preview
 * must count that row as an error, not as ready.
 */
export function resolvePreviewPlasmid(
  reference: string | undefined,
  references: readonly ImportedPlasmidReference[],
  index?: ReturnType<typeof indexImportedPlasmidReferences>,
): PreviewPlasmid | undefined {
  const trimmed = reference?.trim();
  if (!trimmed) return undefined;
  const resolved = index ? index.resolve(trimmed) : resolveImportedPlasmidPath(trimmed, references);
  return resolved.path
    ? { reference: trimmed, state: resolved.state, path: resolved.path }
    : { reference: trimmed, state: resolved.state, ...(resolved.message ? { message: resolved.message } : {}) };
}

/** The preview heading counts only the rows the import will write. */
export function bulkImportPreviewTitle(readyCount: number, total: number): string {
  if (total === 0) return "No rows to import";
  if (readyCount === total) return `${total} ${total === 1 ? "row" : "rows"} ready to import`;
  return `${readyCount} of ${total} ${total === 1 ? "row" : "rows"} ready to import`;
}

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

export class InventoryBulkImportModal extends MolBioModal {
  private readonly plugin: InventoryBulkImportModalPlugin | null;

  // Wizard state
  private stage: WizardStage = 1;
  private pasteText = "";
  private readonly pasteDraft: FormDraftStorage<{
    version: 1;
    text: string;
    preview: boolean;
    mappingOverride: Partial<ImportColumnMapping>;
    mappingOverrideHeaders?: string[];
    customColumns?: CustomImportColumnSpec[];
    activePresetId?: string;
    source?: InventoryTableSource;
    unknownKindsAsOther?: boolean;
    batchId?: string;
    csvLoadedAt?: number;
    rowIds?: Record<number, string>;
    committedRows?: number[];
    committedRowPaths?: Record<number, string>;
    completedBacklinkRows?: number[];
  }>;
  /** Shared by every restored instance of one paste so source rows keep IDs. */
  private importBatchId = "";
  /** Stable generated IDs survive a close between durable row writes. */
  private importRowIds: Record<number, string> = {};
  /** CSV source rows whose inventory notes were already durably written. */
  private committedImportRows = new Set<number>();
  private committedImportRowPaths: Record<number, string> = {};
  /** Rows whose required plasmid backlink was durably written. */
  private completedImportBacklinkRows = new Set<number>();
  /** Monotonic identity for the exact bytes currently in the textarea. */
  private pasteGeneration = 0;
  private sourceLoadGeneration = 0;
  private sourceLoading = false;
  private source: InventoryTableSource = {};
  private failedWorkbook: WorkbookSource | null = null;
  private workbookSource: WorkbookSource | null = null;
  private worksheetRows: ReadonlyMap<number, number> | null = null;
  /**
   * Snapshot approved by the Preview CTA. Import must consume this exact
   * string + generation, never whatever a late File.text() continuation may
   * have placed in `pasteText`.
   */
  private approvedInput: {
    text: string;
    generation: number;
    sha256: string;
  } | null = null;
  private parsed: ParseResult | null = null;
  private mapping: ImportColumnMapping = {};
  /** User-supplied override on top of `mapping`. */
  private mappingOverride: Partial<ImportColumnMapping> = {};
  /** Headers active when `mappingOverride` was saved, so stale ignores never hide new columns. */
  private mappingOverrideHeaders: string[] | null = null;
  /** User-configured custom frontmatter column mappings. */
  private customColumns: CustomImportColumnSpec[] = [];
  /** Currently selected saved mapping preset ID, if any. */
  private activePresetId: string | null = null;
  /** Reusable mapping presets loaded from plugin settings. */
  private savedMappings: SavedInventoryImportMapping[] = [];
  /** Workspace event ref keeping presets synced across windows and bridge calls. */
  private inventoryViewsChangedRef: unknown = null;
  /** Live callback refreshing the open mapping overlay presets bar when presets change externally. */
  private onSavedMappingsChanged: (() => void) | null = null;
  /** Cached vault custom property keys discovered from existing inventory notes. */
  private vaultCustomPropertyKeys: string[] | null = null;
  private unknownKindsAsOther = false;
  private previewRows: PreviewRow[] = [];
  private previewPage = 1;
  private previewStatusFilter: PreviewStatusFilter = "all";
  private stage3VisibleLimits = {
    created: STAGE3_PAGE_SIZE,
    conflicts: STAGE3_PAGE_SIZE,
    skipped: STAGE3_PAGE_SIZE,
    errors: STAGE3_PAGE_SIZE,
    warnings: STAGE3_PAGE_SIZE,
  };
  private reviewedImport: InventoryImportReview | null = null;
  private previewGeneration = 0;
  /** Columns in the rendered preview table; detail rows span all of them. */
  private previewColumnCount = 8;
  private lastReport: BulkImportReport | null = null;

  // DOM refs
  private rootEl!: HTMLDivElement;
  private stageEl: HTMLDivElement | null = null;
  private liveRegionEl: HTMLDivElement | null = null;

  // Stage 1 refs
  private textareaEl: HTMLTextAreaElement | null = null;
  private workbookSourceEl: HTMLDivElement | null = null;
  private sourceStatusEl: HTMLDivElement | null = null;
  private rowCounterEl: HTMLSpanElement | null = null;
  private headerPreviewEl: HTMLDivElement | null = null;
  private continueBtn: HTMLButtonElement | null = null;
  private continueHintEl: HTMLSpanElement | null = null;

  // Stage 2 refs
  private mappingOverlayEl: HTMLDivElement | null = null;
  private importBtn: HTMLButtonElement | null = null;
  private mappingOverlayKeyHandler: ((ev: KeyboardEvent) => void) | null = null;
  private stageEscapeHandler: ((ev: KeyboardEvent) => void) | null = null;
  /** Focusin guard that keeps Tab focus trapped inside
   *  the nested column-mapping dialog. Without this, a user tabbing
   *  past the last Apply button would jump back into the parent wizard
   *  (still rendered behind the overlay) and the screen-reader virtual
   *  cursor could read outer-modal controls as if they were live. */
  private mappingOverlayFocusGuard: ((ev: FocusEvent) => void) | null = null;
  /** Element the mapping overlay was opened from — restore focus on close. */
  private mappingOverlayOpenerEl: HTMLElement | null = null;

  // Pending failure surfaced as an inline error region
  // on stage 2 (Obsidian's Notice API has no action-button hook so we render
  // the retry/show-details affordances inside the modal). Cleared when the
  // user changes the paste, edits the mapping, or closes the modal.
  private lastImportError: { message: string; stack: string } | null = null;

  // Undo state for the just-completed batch. Tracks
  // whether the undo CTA has already been used so the button can stay
  // disabled with an "already undone" reason after one click.
  private undoState: "idle" | "running" | "done" = "idle";
  private undoneCount = 0;
  private undoTotalAttempted = 0;
  /** Set of created file paths that have been deleted by the undo flow. */
  private undonePaths: Set<string> = new Set();

  // AbortController for an in-flight bulk import. Set in runImport,
  // cleared when the import completes or is cancelled. onClose aborts it
  // so closing the modal stops vault writes within one row's latency.
  private importController: AbortController | null = null;
  /**
   * Cancellation fence for the post-import undo flow. Undo has its own
   * controller because an import can already be complete when the user
   * starts undoing; closing the modal must stop that later flow before its
   * next destructive boundary (trash) and before any UI continuation.
   */
  private undoController: AbortController | null = null;
  /**
   * Invalidates async continuations whenever this modal instance closes or
   * reopens. A controller identity alone is insufficient because an old run
   * may settle after a later open has installed a new controller.
   */
  private modalLifecycleGeneration = 0;

  /**
   * Epoch-ms timestamp captured at the moment the user
   * clicked "Continue" on stage 1 (i.e., committed to this CSV snapshot).
   * Threaded through to `bulkImport` so the writer can refuse to
   * overwrite any target whose mtime has advanced since (someone
   * hand-edited the note between CSV load and import). Stage-2 preview
   * uses this for per-row "conflict" status (file edited since CSV load).
   *
   * Null until the user advances past stage 1; cleared when the modal
   * is closed.
   */
  private csvLoadedAt: number | null = null;

  constructor(app: App, plugin: InventoryBulkImportModalPlugin | null = null) {
    super(app, { title: "Bulk import inventory" });
    this.plugin = plugin;
    this.pasteDraft = createFormDraft(app, { key: "inventory-bulk-import", expectedVersion: 1 });
    this.restoreFromSettings();
  }

  private setDisabledReason(
    btn: HTMLButtonElement | null | undefined,
    disabled: boolean,
    reason: string,
    describedBy?: HTMLElement | null,
  ): void {
    setButtonDisabledReason(btn, disabled, reason, describedBy);
    btn?.removeAttribute("title");
  }

  // ──────────────────────────────────────────────────────────────────────
  // Lifecycle
  // ──────────────────────────────────────────────────────────────────────

  onOpen(): void {
    super.onOpen();
    this.modalLifecycleGeneration += 1;
    const draftMeta = this.pasteDraft.loadWithMeta();
    const draft = draftMeta?.state ?? null;
    if (draft?.text) {
      this.setPasteText(draft.text, null, draft.source);
      this.mappingOverride = draft.mappingOverride ?? {};
      this.mappingOverrideHeaders = Array.isArray(draft.mappingOverrideHeaders)
        ? draft.mappingOverrideHeaders.filter((h): h is string => typeof h === "string")
        : null;
      this.customColumns = sanitizeCustomColumnList(draft.customColumns);
      this.activePresetId = typeof draft.activePresetId === "string" && draft.activePresetId.trim() ? draft.activePresetId : null;
      this.unknownKindsAsOther = draft.unknownKindsAsOther === true;
      this.csvLoadedAt = draft.csvLoadedAt ?? draftMeta?.savedAt ?? null;
      this.importBatchId = draft.batchId
        ?? restoredImportBatchId(draft.text, draftMeta?.savedAt ?? Date.now());
      this.importRowIds = { ...(draft.rowIds ?? {}) };
      this.committedImportRows = new Set(draft.committedRows ?? []);
      this.committedImportRowPaths = { ...(draft.committedRowPaths ?? {}) };
      this.completedImportBacklinkRows = new Set(draft.completedBacklinkRows ?? []);
      if (!draft.batchId) this.saveImportDraft(draft.text, draft.preview, this.mappingOverride);
    }
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-bulk-import-modal");

    this.rootEl = contentEl.createDiv({ cls: "molbio-bulk-import-root" });

    // aria-live announcer (visually hidden) — stage transitions get
    // announced so non-visual users hear which step they're on.
    this.liveRegionEl = contentEl.createDiv({
      cls: "molbio-bulk-import-live",
      attr: { role: "status", "aria-live": "polite" },
    });

    this.renderActiveStage();
    if (draft?.text && draft.preview && !this.source.problem) {
      const generation = this.modalLifecycleGeneration;
      this.parsePasteText();
      this.csvLoadedAt = draft.csvLoadedAt ?? draftMeta?.savedAt ?? Date.now();
      const pasteGeneration = this.pasteGeneration;
      void this.buildPreviewRows().then((ready) => {
        if (ready && generation === this.modalLifecycleGeneration && this.stage === 1
          && pasteGeneration === this.pasteGeneration && this.pasteText === draft.text) this.goToStage(2);
      }).catch((error) => notify.error("Restore import preview", error));
    }

    const workspaceEvents = this.app.workspace as unknown as {
      on?: (name: string, cb: () => void) => unknown;
    };
    if (typeof workspaceEvents?.on === "function") {
      this.inventoryViewsChangedRef = workspaceEvents.on("molbio:inventory-views-changed", () => {
        if (!this.plugin) return;
        this.savedMappings = sanitizeSavedInventoryImportMappings(
          this.plugin.settings.savedInventoryImportMappings,
        );
        if (this.activePresetId && !this.savedMappings.some((item) => item.id === this.activePresetId)) {
          this.activePresetId = null;
        }
        this.onSavedMappingsChanged?.();
      });
    }

    this.stageEscapeHandler = (ev) => {
      if (ev.key !== "Escape" || this.stage !== 2 || this.mappingOverlayEl) return;
      const modals = document.querySelectorAll(".modal-container");
      if (modals.length > 0 && !modals[modals.length - 1].contains(this.modalEl)) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      this.goToStage(1);
    };
    window.addEventListener("keydown", this.stageEscapeHandler, true);

    // Mod+Enter advances on every stage unless the mapping overlay is open.
    this.scope.register(["Mod"], "Enter", (ev) => {
      if (this.mappingOverlayEl) {
        ev.preventDefault();
        return false;
      }
      ev.preventDefault();
      this.advance();
    });

    // Esc closes the mapping overlay first, then returns from stage 2 to stage 1.
    this.scope.register([], "Escape", (ev) => {
      if (this.mappingOverlayEl) {
        ev.preventDefault();
        ev.stopPropagation();
        this.closeMappingOverlay();
        return false;
      }
      if (this.stage === 2) {
        ev.preventDefault();
        ev.stopPropagation();
        this.goToStage(1);
        return false;
      }
    });

    // Focus init: put a keyboard user directly at the textarea where they paste.
    // The textarea is mounted in renderActiveStage() above.
    const modalSession = this.captureModalSession();
    queueMicrotask(() => {
      if (!this.isModalSessionCurrent(modalSession)) return;
      this.textareaEl?.focus({ preventScroll: true });
    });
  }

  onClose(): void {
    const pendingBacklinks = this.pendingImportBacklinkCount();
    if (this.pasteText.trim() && (this.stage !== 3 || pendingBacklinks > 0)) {
      this.saveImportDraft(this.pasteText, this.stage === 2 || this.stage === 3);
    } else {
      this.clearBatchDraft();
    }
    if (this.stageEscapeHandler) window.removeEventListener("keydown", this.stageEscapeHandler, true);
    this.stageEscapeHandler = null;
    if (this.inventoryViewsChangedRef !== null) {
      const workspaceEvents = this.app.workspace as unknown as { offref?: (ref: unknown) => void };
      workspaceEvents?.offref?.(this.inventoryViewsChangedRef);
      this.inventoryViewsChangedRef = null;
    }
    this.onSavedMappingsChanged = null;
    this.invalidateModalSession();
    this.previewGeneration += 1;
    this.modalLifecycleGeneration += 1;
    void this.persistToSettings();
    // The mapping dialog installs document-level keydown/focusin listeners.
    // Remove both before the parent content is emptied; otherwise a stale
    // focus guard can hijack focus in a later open of this modal.
    this.closeMappingOverlay(false);
    // abort any in-flight import so vault writes stop within one row's
    // latency after the modal is closed.
    const controller = this.importController;
    this.importController = null;
    controller?.abort();
    const undoController = this.undoController;
    this.undoController = null;
    undoController?.abort();
    // Drop transient state so a re-open doesn't
    // carry over a stale error region or undo state from the previous run.
    this.lastImportError = null;
    this.undoState = "idle";
    this.undoneCount = 0;
    this.undoTotalAttempted = 0;
    this.undonePaths = new Set();
    // reset the CSV-load timestamp so a reopen + fresh
    // paste starts with a clean baseline.
    this.csvLoadedAt = null;
    this.stage = 1;
    this.pasteText = "";
    this.sourceLoading = false;
    this.workbookSource = null;
    this.failedWorkbook = null;
    this.source = {};
    this.worksheetRows = null;
    this.workbookSourceEl = null;
    this.sourceStatusEl = null;
    this.importBatchId = "";
    this.importRowIds = {};
    this.committedImportRows.clear();
    this.committedImportRowPaths = {};
    this.completedImportBacklinkRows.clear();
    this.pasteGeneration += 1;
    this.approvedInput = null;
    this.parsed = null;
    this.previewPage = 1;
    this.previewStatusFilter = "all";
    this.vaultCustomPropertyKeys = null;
    this.contentEl.empty();
    super.onClose();
  }

  private clearBatchDraft(): void {
    const draft = this.pasteDraft.load();
    if (draft?.batchId === this.importBatchId) this.pasteDraft.clear();
  }

  /** Replace input bytes and invalidate any Preview approval derived from them. */
  private setPasteText(text: string, workbookSource: WorkbookSource | null = null, source: InventoryTableSource = {}): void {
    if (text !== this.pasteText || JSON.stringify(source.errors) !== JSON.stringify(this.source.errors)) {
      this.clearBatchDraft();
      this.importBatchId = createInventoryOperationId("inventory-import");
      this.importRowIds = {};
      this.committedImportRows.clear();
      this.committedImportRowPaths = {};
      this.completedImportBacklinkRows.clear();
    }
    this.pasteText = text;
    this.pasteGeneration += 1;
    this.approvedInput = null;
    this.lastImportError = null;
    this.sourceLoading = false;
    this.worksheetRows = source.worksheetRows ? new Map(source.worksheetRows) : null;
    this.workbookSource = workbookSource;
    this.failedWorkbook = null;
    this.source = source;
    this.renderWorkbookSource();
    if (this.textareaEl) this.textareaEl.readOnly = Boolean(source.errors);
    this.sourceStatusEl?.setAttribute("role", "status");
    this.sourceStatusEl?.setText("");
  }

  private saveImportDraft(
    text = this.pasteText,
    preview = this.stage === 2,
    mappingOverride = this.mappingOverride,
    batchId = this.importBatchId,
    csvLoadedAt = this.csvLoadedAt,
    progress?: {
      rowIds: Readonly<Record<number, string>>;
      committedRows: readonly number[];
      committedRowPaths: Readonly<Record<number, string>>;
      completedBacklinkRows: readonly number[];
    },
    customColumns = this.customColumns,
    activePresetId = this.activePresetId,
  ): void {
    if (text.length > MAX_PERSISTED_PASTE_DRAFT_CHARS) {
      this.clearBatchDraft();
      return;
    }
    const savedDraft = this.pasteDraft.load();
    if (progress && !savedDraft) return;
    if (savedDraft?.batchId && savedDraft.batchId !== batchId) return;
    if (this.pasteText.trim() && (this.pasteText !== text || (this.importBatchId && this.importBatchId !== batchId))) return;
    const cleanCustom = sanitizeCustomColumnList(customColumns);
    try {
      this.pasteDraft.save({
        version: 1,
        text,
        preview,
        mappingOverride,
        ...(this.mappingOverrideHeaders ? { mappingOverrideHeaders: [...this.mappingOverrideHeaders] } : {}),
        ...(cleanCustom.length > 0 ? { customColumns: cleanCustom } : {}),
        ...(activePresetId ? { activePresetId } : {}),
        source: progress && savedDraft ? savedDraft.source : this.source,
        unknownKindsAsOther: this.unknownKindsAsOther,
        batchId: batchId || createInventoryOperationId("inventory-import"),
        csvLoadedAt: csvLoadedAt ?? undefined,
        rowIds: { ...(progress?.rowIds ?? this.importRowIds) },
        committedRows: [...(progress?.committedRows ?? this.committedImportRows)].sort((a, b) => a - b),
        committedRowPaths: { ...(progress?.committedRowPaths ?? this.committedImportRowPaths) },
        completedBacklinkRows: [...(progress?.completedBacklinkRows ?? this.completedImportBacklinkRows)].sort((a, b) => a - b),
      });
    } catch {
      // Local storage quota errors are non-fatal for large imports.
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Stage routing
  // ──────────────────────────────────────────────────────────────────────

  private goToStage(next: WizardStage): void {
    if (next === 1 && this.importController) return;
    if (next === 1 && this.stage !== 1) {
      // Returning from an approved Preview starts a fresh paste session. This
      // invalidates both the approved bytes and any File.text() continuation
      // that began before Preview; a new upload captures the new generation.
      this.pasteGeneration += 1;
      this.approvedInput = null;
    }
    // Leaving stage 2 (in either direction) drops the
    // pending failure region so it doesn't reappear when the user returns.
    if (this.stage === 2 && next !== 2) this.lastImportError = null;
    this.stage = next;
    this.renderActiveStage();
    this.focusStageHeading();
    this.announce(this.stageAnnouncement(next));
  }

  private focusStageHeading(): void {
    const heading = this.stageEl?.querySelector<HTMLElement>("h3");
    if (!heading) return;
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
  }

  private renderActiveStage(): void {
    this.rootEl.empty();
    this.stageEl = this.rootEl.createDiv({
      cls: "molbio-bulk-import-stage",
    });
    const renderedStageEl = this.stageEl;
    const lifecycleGeneration = this.modalLifecycleGeneration;
    const modalSession = this.captureModalSession();
    if (!prefersReducedMotion()) {
      renderedStageEl.addClass("molbio-bulk-import-fade-in");
      window.setTimeout(() => {
        // A fast stage transition, close/reopen, or a second modal render
        // must not let an old timer mutate the newly rendered stage.
        if (this.modalLifecycleGeneration !== lifecycleGeneration) return;
        if (!this.isModalSessionCurrent(modalSession)) return;
        if (this.stageEl !== renderedStageEl) return;
        renderedStageEl.removeClass("molbio-bulk-import-fade-in");
      }, 200);
    }
    this.renderStageProgress();
    if (this.stage === 1) this.renderStage1();
    else if (this.stage === 2) this.renderStage2();
    else this.renderStage3();
  }

  private renderStageProgress(): void {
    if (!this.stageEl) return;
    // role="list" with aria-current="step" matches the WAI-ARIA APG
    // wizard pattern. role="progressbar" was wrong here — that role is
    // for continuous progress (0–100%), not discrete step indicators.
    const progress = this.stageEl.createDiv({
      cls: "molbio-bulk-import-progress",
      attr: { role: "list", "aria-label": "Bulk import wizard steps" },
    });
    const labels = ["Paste", "Preview", "Result"];
    labels.forEach((label, idx) => {
      const stageNum = (idx + 1) as WizardStage;
      const isActive = stageNum === this.stage;
      const isDone = stageNum < this.stage;
      const dot = progress.createDiv({
        cls: `molbio-bulk-import-progress-step ${
          isActive ? "is-active" : isDone ? "is-done" : ""
        }`,
        attr: {
          role: "listitem",
          "aria-label": `Step ${stageNum} of 3: ${label}${isActive ? " (current)" : isDone ? " (completed)" : ""}`,
          ...(isActive ? { "aria-current": "step" } : {}),
        },
      });
      dot.createSpan({
        cls: "molbio-bulk-import-progress-dot",
        text: isDone ? "✓" : String(stageNum),
        attr: { "aria-hidden": "true" },
      });
      dot.createSpan({
        cls: "molbio-bulk-import-progress-label",
        text: label,
        attr: { "aria-hidden": "true" },
      });
    });
  }

  private advance(): void {
    if (this.mappingOverlayEl) return;
    if (this.stage === 1) {
      if (this.continueBtn && !this.continueBtn.disabled) {
        this.continueBtn.click();
      }
    } else if (this.stage === 2) {
      if (this.importBtn && !this.importBtn.disabled) {
        this.importBtn.click();
      }
    }
    // Stage 3 has a "Done" CTA that closes the modal — Mod+Enter just
    // closes it.
    else if (this.stage === 3) {
      this.close();
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Stage 1 — paste / upload
  // ──────────────────────────────────────────────────────────────────────

  private renderStage1(): void {
    if (!this.stageEl) return;
    const modalSession = this.captureModalSession();
    const renderedStageEl = this.stageEl;
    const wrap = this.stageEl.createDiv({ cls: "molbio-bulk-import-stage1" });

    const hero = wrap.createDiv({ cls: "molbio-bulk-import-hero" });
    const icon = hero.createDiv({
      cls: "molbio-bulk-import-hero-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(icon, "file-spreadsheet");
    hero.createEl("h3", {
      text: "Bulk import inventory",
      cls: "molbio-bulk-import-hero-title",
    });
    hero.createEl("p", {
      text: "Paste a table, or drop or upload a CSV, TSV, or Excel (.xlsx) file.",
      cls: "molbio-bulk-import-hero-subtitle",
    });

    // Teach what we accept inline so users don't have to consult docs.
    // Surface the supported inventory kinds up front.
    const acceptsRow = hero.createDiv({ cls: "molbio-bulk-import-hero-accepts" });
    acceptsRow.createSpan({
      cls: "molbio-bulk-import-hero-accepts-label",
      text: "Kinds",
    });
    const kindList = acceptsRow.createSpan({
      cls: "molbio-bulk-import-hero-accepts-values",
    });
    kindList.setText(
      "tube · strain · oligo · plasmid-stock · enzyme · antibody · kit · chemical · cell-line · other",
    );

    // Sample-data link — frictionless onboarding for users who landed
    // here exploring before they have data ready.
    const sampleRow = hero.createDiv({ cls: "molbio-bulk-import-hero-sample-row" });
    const sampleLink = sampleRow.createEl("button", {
      cls: "molbio-bulk-import-hero-sample-link",
      attr: {
        type: "button",
        "aria-label": "Load 3 sample rows",
      },
    });
    const sampleIcon = sampleLink.createSpan({
      cls: "molbio-bulk-import-hero-sample-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(sampleIcon, "sparkles");
    sampleLink.createSpan({ text: "Load sample" });
    sampleLink.addEventListener("click", () => {
      this.setPasteText(PLACEHOLDER_TEXT);
      if (this.textareaEl) {
        this.textareaEl.value = PLACEHOLDER_TEXT;
        this.textareaEl.focus();
      }
      this.refreshStage1Preview();
      this.announce(
        "Loaded 3-row sample. Press Continue or Mod+Enter to preview.",
      );
    });

    // Upload + textarea
    const inputArea = wrap.createDiv({ cls: "molbio-bulk-import-input-area" });

    const toolbar = inputArea.createDiv({ cls: "molbio-bulk-import-toolbar" });
    const fileInput = toolbar.createEl("input", {
      type: "file",
      cls: "molbio-bulk-import-file-input-hidden",
      attr: {
        accept: TABULAR_FILE_ACCEPT,
        "aria-hidden": "true",
        tabindex: "-1",
      },
    });
    fileInput.addEventListener("change", () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      void this.handleFileUpload(file);
      fileInput.value = ""; // reset so picking the same file again re-fires.
    });

    const uploadBtn = toolbar.createEl("button", {
      cls: "molbio-bulk-import-upload-btn",
      attr: { type: "button", "aria-label": "Upload file from computer" },
    });
    const uploadIcon = uploadBtn.createSpan({
      cls: "molbio-bulk-import-upload-icon",
    });
    setIcon(uploadIcon, "upload");
    uploadBtn.createSpan({ text: "Upload file" });
    uploadBtn.addEventListener("click", () => fileInput.click());

    // Live row counter + header preview occupy the right side of the toolbar.
    this.rowCounterEl = toolbar.createSpan({
      cls: "molbio-bulk-import-row-counter",
      attr: { role: "status", "aria-live": "polite" },
    });

    this.sourceStatusEl = inputArea.createDiv({ cls: "molbio-bulk-import-textarea-hint molbio-bulk-import-source-status", attr: { role: "status" } });
    this.workbookSourceEl = inputArea.createDiv({ cls: "molbio-bulk-import-workbook-source" });
    this.renderWorkbookSource();

    let dragDepth = 0;
    inputArea.addEventListener("dragenter", (event) => {
      if (!event.dataTransfer?.types.includes("Files")) return;
      dragDepth++;
      inputArea.addClass("is-drag-over");
    });
    inputArea.addEventListener("dragover", (event) => {
      if (!event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    });
    inputArea.addEventListener("dragleave", (event) => {
      if (!event.dataTransfer?.types.includes("Files")) return;
      dragDepth = Math.max(0, dragDepth - 1);
      inputArea.toggleClass("is-drag-over", dragDepth > 0);
    });
    inputArea.addEventListener("drop", (event) => {
      if (!event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      event.stopPropagation();
      dragDepth = 0;
      inputArea.removeClass("is-drag-over");
      this.handleSourceFiles(event.dataTransfer.files);
    });
    inputArea.addEventListener("paste", (event) => {
      const files = event.clipboardData?.files;
      if (!files?.length || event.clipboardData?.types.includes("text/plain")) return;
      event.preventDefault();
      this.handleSourceFiles(files);
    });

    // Textarea
    const textareaId = "molbio-bulk-import-textarea";
    const labelEl = inputArea.createEl("label", {
      cls: "molbio-bulk-import-textarea-label",
      attr: { for: textareaId },
    });
    labelEl.createSpan({ text: "Table content" });

    this.textareaEl = inputArea.createEl("textarea", {
      cls: "molbio-bulk-import-textarea",
      attr: {
        id: textareaId,
        placeholder: PLACEHOLDER_TEXT,
        spellcheck: "false",
        autocapitalize: "off",
        autocorrect: "off",
        "aria-describedby": "molbio-bulk-import-textarea-hint",
      },
    });
    this.textareaEl.value = this.pasteText;
    this.textareaEl.readOnly = Boolean(this.source.errors);
    this.renderSourceProblem();

    inputArea.createDiv({
      cls: "molbio-bulk-import-textarea-hint",
      text: "Columns are detected automatically.",
      attr: { id: "molbio-bulk-import-textarea-hint" },
    });

    // Header preview lives below the textarea in its own card.
    this.headerPreviewEl = inputArea.createDiv({
      cls: "molbio-bulk-import-header-preview",
    });

    // Wire the textarea: 200ms-debounced parse + UI refresh.
    const refresh = rafDebounce(() => {
      if (!this.isModalSessionCurrent(modalSession) || this.stageEl !== renderedStageEl) return;
      this.refreshStage1Preview();
    });
    let debounceTimer: number | null = null;
    this.textareaEl.addEventListener("input", () => {
      if (!this.isModalSessionCurrent(modalSession) || this.stageEl !== renderedStageEl || this.textareaEl?.readOnly) return;
      this.setPasteText(this.textareaEl?.value ?? "");
      this.announce("");
      if (debounceTimer !== null) window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(() => {
        debounceTimer = null;
        if (!this.isModalSessionCurrent(modalSession) || this.stageEl !== renderedStageEl) return;
        refresh();
      }, 200);
    });

    // Footer / actions.
    const actions = wrap.createDiv({ cls: "molbio-bulk-import-actions" });
    actions.createSpan({
      cls: "molbio-bulk-import-shortcut-hint",
      text: `${modKeyGlyph()}↩ to continue · Esc to close`,
    });

    const cancelBtn = actions.createEl("button", {
      text: "Cancel",
      cls: "molbio-bulk-import-cancel",
      attr: { type: "button" },
    });
    cancelBtn.addEventListener("click", () => this.close());

    // Inline status text describes why Continue is disabled without a
    // native hover tooltip, keeping the wizard calm for pointer users
    // while keyboard and screen-reader users get the same reason.
    this.continueHintEl = actions.createSpan({
      cls: "molbio-bulk-import-continue-hint",
      attr: { role: "status", "aria-live": "polite" },
    });

    this.continueBtn = createActionButton(actions, {
      text: "Preview",
      cta: true,
      cls: "molbio-bulk-import-continue",
      onClick: viewAction("Preview inventory import", async () => {
        if (this.sourceLoading || this.source.problem) return;
        this.workbookSourceEl?.querySelector<HTMLInputElement>('input[name="header-row"]')?.blur();
        this.parsePasteText();
        const approved = this.approvedInput;
        if (!this.parsed || this.parsed.rows.length === 0) {
          this.announce("No rows detected — paste at least one data row.");
          return;
        }
        // pin the CSV-load timestamp here. From this
        // moment forward, any inventory note whose mtime advances
        // past `csvLoadedAt` is considered "hand-edited since the user
        // loaded this CSV" and the writer refuses to clobber it.
        this.csvLoadedAt = Date.now();
        const ready = await this.buildPreviewRows();
        if (!ready || !this.isModalSessionCurrent(modalSession) || this.approvedInput !== approved) return;
        this.goToStage(2);
      }),
    });

    // Initial refresh based on persisted/restored paste content (currently
    // always empty, but defensively harmless).
    this.refreshStage1Preview();
  }

  private refreshStage1Preview(): void {
    if (!this.rowCounterEl || !this.headerPreviewEl) return;

    if (this.source.problem && !this.sourceLoading) {
      this.setDisabledReason(this.continueBtn, true, "Choose a source to continue", this.sourceStatusEl);
      return;
    }
    if (this.sourceLoading) {
      this.setDisabledReason(this.continueBtn, true, "Wait for the selected source to load", this.sourceStatusEl ?? undefined);
      return;
    }
    const text = this.pasteText.trim();
    if (!text) {
      this.rowCounterEl.setText("");
      this.headerPreviewEl.empty();
      this.headerPreviewEl.createSpan({
        cls: "molbio-bulk-import-header-empty",
        text: "Paste or upload a table to see its columns.",
      });
      this.continueHintEl?.setText("");
      this.setDisabledReason(
        this.continueBtn,
        true,
        "Paste content first to continue",
      );
      this.continueBtn?.removeAttribute("aria-describedby");
      this.continueHintEl?.toggleClass("is-visible", false);
      return;
    }

    const parsed = autoDetectAndParse(this.pasteText);
    const rowCount = parsed.rows.length;
    const delimiter = { csv: "Commas", tsv: "Tabs", semicolon: "Semicolons" }[parsed.detectedDelimiter];

    if (rowCount === 0) {
      this.rowCounterEl.setText(`${delimiter} detected · 0 rows`);
      this.rowCounterEl.toggleClass("is-warn", true);
    } else {
      this.rowCounterEl.setText(
        `${delimiter} detected · ${rowCount} ${rowCount === 1 ? "row" : "rows"}`,
      );
      this.rowCounterEl.toggleClass("is-warn", false);
    }

    // Header preview table.
    this.headerPreviewEl.empty();
    if (parsed.headers.length === 0) {
      this.headerPreviewEl.createSpan({
        cls: "molbio-bulk-import-header-empty",
        text: "No header row detected — first line should contain column names.",
      });
    } else {
      // amber banner for any parse-level warnings (duplicate headers, etc.)
      if (parsed.warnings.length > 0) {
        const warnBanner = this.headerPreviewEl.createDiv({
          cls: "molbio-bulk-import-banner is-warn",
          attr: { role: "alert" },
        });
        const warnIcon = warnBanner.createSpan({ cls: "molbio-bulk-import-banner-icon", attr: { "aria-hidden": "true" } });
        warnIcon.setText("\u26A0");
        const warnText = warnBanner.createDiv({ cls: "molbio-bulk-import-banner-text" });
        const warnStrong = warnText.createEl("strong");
        warnStrong.setText(
          parsed.warnings.length === 1
            ? "1 parser warning"
            : parsed.warnings.length + " parser warnings"
        );
        const warnList = warnText.createEl("ul", { cls: "molbio-bulk-import-warning-list" });
        for (const w of parsed.warnings) {
          warnList.createEl("li", { text: this.describeSourceWarning(w) });
        }
      }
      const detected = mergeImportColumnMapping(
        detectColumnMapping(parsed.headers),
        this.applicableMappingOverride(parsed.headers),
      );
      const activeCustom = resolveCustomImportColumns(
        parsed.headers,
        detected,
        this.applicableCustomColumns(parsed.headers),
      ).columns;
      const customByHeader = new Map(activeCustom.map((spec) => [spec.header, spec]));
      const headerRow = this.headerPreviewEl.createDiv({
        cls: "molbio-bulk-import-header-row",
      });
      headerRow.createSpan({
        cls: "molbio-bulk-import-header-label",
        text: "Detected columns:",
      });
      const chips = headerRow.createDiv({
        cls: "molbio-bulk-import-header-chips",
      });
      for (const [index, header] of parsed.headers.entries()) {
        const matchedField = (
          Object.entries(detected) as Array<
            [keyof ImportColumnMapping, string | undefined]
          >
        ).find(([, value]) => value === header)?.[0];
        const customSpec = matchedField ? undefined : customByHeader.get(header);
        const mappingState = matchedField ? "mapped" : customSpec ? "custom" : "unmapped";
        const chip = chips.createSpan({
          cls: `molbio-bulk-import-header-chip ${matchedField ? "is-mapped" : customSpec ? "is-custom" : "is-unmapped"}`,
          attr: {
            "aria-label": matchedField
              ? `Header ${header} maps to ${matchedField}`
              : customSpec
                ? `Header ${header} maps to custom property ${customSpec.propertyKey}`
                : header ? `Header ${header} unmapped — will be ignored` : `Column ${index + 1} has no header`,
            "data-mapping-state": mappingState,
          },
        });
        chip.createSpan({
          cls: "molbio-bulk-import-header-chip-name",
          text: header || `Column ${index + 1}`,
        });
        if (matchedField) {
          chip.createSpan({
            cls: "molbio-bulk-import-header-chip-target",
            text: MAPPABLE_FIELDS.find(field => field.key === matchedField)?.label ?? matchedField,
          });
        } else if (customSpec) {
          chip.createSpan({
            cls: "molbio-bulk-import-header-chip-target is-custom",
            text: customSpec.propertyKey,
          });
        } else {
          chip.createSpan({
            cls: "molbio-bulk-import-header-chip-ignored",
            text: " · ignored",
          });
        }
      }
      if (this.pasteText.length > MAX_PERSISTED_PASTE_DRAFT_CHARS && !this.source.problem && this.sourceStatusEl && !this.sourceStatusEl.textContent) {
        this.sourceStatusEl.setText("Large table loaded — local draft autosave is paused for tables over 512 KB.");
      }
    }

    // Continue button enabled when ≥1 valid row is detected.
    if (parsed.rows.length === 0) {
      // Wire aria-describedby so AT users hear the
      // visible status text as the disabled reason.
      this.continueHintEl?.setText(
        "Header row detected, but no data rows yet — add at least one.",
      );
      this.setDisabledReason(
        this.continueBtn,
        true,
        "Need at least one data row",
        this.continueHintEl,
      );
      this.continueHintEl?.toggleClass("is-visible", true);
    } else {
      this.setDisabledReason(this.continueBtn, false, "");
      this.continueHintEl?.setText("");
      this.continueHintEl?.toggleClass("is-visible", false);
    }
  }

  private handleSourceFiles(files: FileList): void {
    if (files.length > 1) {
      this.sourceLoadGeneration++;
      this.showSourceError("Choose one table file at a time.");
      return;
    }
    if (files[0]) void this.handleFileUpload(files[0]);
  }

  private captureSourceLoad(message: string): () => boolean {
    const lifecycleGeneration = this.modalLifecycleGeneration;
    const modalSession = this.captureModalSession();
    const pasteGeneration = ++this.pasteGeneration;
    const sourceGeneration = ++this.sourceLoadGeneration;
    this.approvedInput = null;
    this.sourceLoading = true;
    this.sourceStatusEl?.setText(message);
    this.refreshStage1Preview();
    return () =>
      this.modalLifecycleGeneration === lifecycleGeneration
      && this.isModalSessionCurrent(modalSession)
      && this.stage === 1
      && this.pasteGeneration === pasteGeneration
      && this.sourceLoadGeneration === sourceGeneration
      && this.approvedInput === null;
  }

  private async handleFileUpload(file: File): Promise<void> {
    const isCurrentUpload = this.captureSourceLoad(`Reading ${file.name}…`);
    try {
      const source = await readTabularFile(file);
      if (!isCurrentUpload()) return;
      if (source.kind === "text") {
        this.applySourceText(source.text, null, { label: file.name });
        if (source.encodingNotice) this.sourceStatusEl?.setText(source.encodingNotice);
      } else {
        const workbook = source.workbook;
        const sheetIndex = Math.max(0, workbook.sheets.findIndex(sheet => !sheet.hidden));
        const selection = { fileName: file.name, workbook, sheetIndex };
        try {
          const sheet = await workbook.readSheet(sheetIndex);
          if (!isCurrentUpload()) return;
          this.applyWorkbookSource({ ...selection, sheet, headerRow: sheet.rows[0]?.rowNumber });
        } catch (error) {
          if (!isCurrentUpload()) return;
          this.failedWorkbook = { ...selection, sheet: null, headerRow: undefined };
          this.renderWorkbookSource();
          this.showSourceError(error);
          return;
        }
      }
      this.announce(`Loaded ${file.name}.`);
    } catch (error) {
      if (isCurrentUpload()) this.showSourceError(error);
    }
  }

  private showSourceError(error: unknown): void {
    this.sourceLoading = false;
    this.approvedInput = null;
    this.source.problem = error instanceof Error ? error.message : String(error);
    this.renderWorkbookSource();
    this.renderSourceProblem();
    this.refreshStage1Preview();
  }

  private renderSourceProblem(): void {
    const status = this.sourceStatusEl;
    if (!status || !this.source.problem) return;
    status.empty();
    status.removeAttribute("role");
    const message = status.createSpan({ text: this.source.problem, attr: { role: "status" } });
    if (!this.pasteText.trim()) return;
    const label = this.source.label ?? "previously entered table";
    message.createSpan({ text: ` Previous table: ${label}. `, attr: { title: label } });
    const resume = status.createEl("button", { text: "Resume previous table", attr: { type: "button", "aria-label": `Resume ${label}` } });
    resume.addEventListener("click", () => {
      this.sourceLoadGeneration++;
      this.sourceLoading = false;
      delete this.source.problem;
      this.failedWorkbook = null;
      this.renderWorkbookSource();
      status.setAttribute("role", "status");
      status.setText(`Using ${label}.`);
      this.refreshStage1Preview();
      this.continueBtn?.focus();
    });
  }

  private applySourceText(text: string, workbook: WorkbookSource | null = null, source: InventoryTableSource = {}): void {
    this.setPasteText(text, workbook, source);
    if (this.textareaEl) this.textareaEl.value = text;
    this.refreshStage1Preview();
  }

  private applyWorkbookSource(source: WorkbookSource): void {
    if (!source.sheet) return;
    const includeHiddenColumns = source.includeHiddenColumns === true;
    const sheet = worksheetColumnView(source.sheet, includeHiddenColumns);
    const { text, worksheetRows, cellErrors } = worksheetToCsvWithRows(
      sheet,
      source.headerRow,
      source.includeHiddenRows === true,
      BULK_IMPORT_TABULAR_BUDGET,
    );
    const hiddenColumns = source.sheet.hiddenColumns?.length ?? 0;
    const previous = this.workbookSource;
    if (hiddenColumns && (previous?.sheet !== source.sheet || previous.headerRow !== source.headerRow
      || (previous.includeHiddenColumns === true) !== includeHiddenColumns)) {
      const rawHeaders = source.sheet.rows.find(row => row.rowNumber === source.headerRow)?.cells ?? [];
      const headers = sheet.rows.find(row => row.rowNumber === source.headerRow)?.cells ?? [];
      const visible = new Set(headers.map(header => header.trim()));
      const ambiguous = new Set<string>();
      const seen = new Set<string>();
      for (const header of rawHeaders.map(value => value.trim())) {
        if (seen.has(header)) ambiguous.add(header);
        seen.add(header);
      }
      // A reviewed header name can be reused only if it still identifies the
      // same column. Excluding a duplicate header must not rebind an override.
      this.mappingOverride = Object.fromEntries(Object.entries(this.mappingOverride)
        .filter(([, header]) => header === "" || (header && visible.has(header) && !ambiguous.has(header))));
      if (this.mappingOverrideHeaders) {
        this.mappingOverrideHeaders = this.mappingOverrideHeaders.filter(
          (header) => visible.has(header) && !ambiguous.has(header),
        );
      }
      this.customColumns = this.customColumns.filter(
        (spec) => visible.has(spec.header) && !ambiguous.has(spec.header),
      );
    }
    const hiddenCount = source.sheet.rows.filter(row => row.hidden && row.rowNumber > (source.headerRow ?? 0)).length;
    const scope = [
      hiddenCount ? `${hiddenCount} hidden ${hiddenCount === 1 ? "row" : "rows"} ${source.includeHiddenRows ? "included" : "excluded"}.` : "",
      hiddenColumns ? `${hiddenColumns} hidden ${hiddenColumns === 1 ? "column" : "columns"} ${includeHiddenColumns ? "included" : "excluded"}.` : "",
    ].filter(Boolean).join(" ");
    this.applySourceText(text, source, {
      label: `${source.fileName} (${source.workbook.sheets[source.sheetIndex].name})`,
      worksheetRows: [...worksheetRows],
      ...(scope && { rowScope: scope }),
      ...(Object.keys(cellErrors).length ? { errors: cellErrors } : {}),
    });
  }

  private sourceRowLabel(rowNumber: number): string {
    const worksheetRow = this.worksheetRows?.get(rowNumber);
    return worksheetRow === undefined ? `Row ${rowNumber}` : `Worksheet row ${worksheetRow}`;
  }

  private describeSourceWarning(warning: string): string {
    return warning.replace(/^Row (\d+)/, (_, rowNumber: string) => this.sourceRowLabel(Number(rowNumber)));
  }

  private renderWorkbookSource(): void {
    const sourceEl = this.workbookSourceEl;
    if (!sourceEl) return;
    const focusName = sourceEl.querySelector(":focus")?.getAttribute("name");
    sourceEl.empty();
    if (this.source.errors) {
      const hint = sourceEl.createDiv({ cls: "molbio-bulk-import-textarea-hint" });
      const count = Object.values(this.source.errors).reduce((total, cells) => total + cells.length, 0);
      hint.createSpan({ text: `${count} Excel error ${count === 1 ? "cell" : "cells"}. Rows with errors in mapped columns are skipped. To change values, reload a corrected workbook or ` });
      const replace = hint.createEl("button", { text: "Paste a new table", attr: { type: "button" } });
      replace.addEventListener("click", () => { this.applySourceText(""); this.textareaEl?.focus(); });
    }
    const source = this.failedWorkbook ?? this.workbookSource;
    if (!source) {
      if (this.source.rowScope) sourceEl.createDiv({
        cls: "molbio-bulk-import-textarea-hint",
        text: `${this.source.rowScope} Reload ${this.source.label} to change which rows or columns to import.`,
      });
      return;
    }
    const sourceId = window.crypto.randomUUID();
    const sheetField = sourceEl.createDiv({ cls: "molbio-bulk-import-source-field" });
    sheetField.createEl("label", { text: "Worksheet", attr: { for: sourceId + "-sheet" } });
    const select = sheetField.createEl("select", { attr: { name: "worksheet", id: sourceId + "-sheet" } });
    select.setAttribute("data-source-file", source.fileName);
    source.workbook.sheets.forEach((sheet, index) => {
      select.createEl("option", { text: sheet.hidden ? `${sheet.name} (hidden)` : sheet.name, value: String(index) });
    });
    select.value = String(source.sheetIndex);
    select.addEventListener("change", () => void this.changeWorkbookSheet(source, select));
    const headerField = sourceEl.createDiv({ cls: "molbio-bulk-import-source-field" });
    headerField.createEl("label", { text: "Header row", attr: { for: sourceId + "-header" } });
    const header = headerField.createEl("input", {
      type: "text",
      attr: { name: "header-row", id: sourceId + "-header", inputmode: "numeric", "aria-describedby": sourceId + "-header-hint" },
    });
    header.value = String(source.headerRow ?? "");
    const paused = Boolean(this.source.problem && !this.failedWorkbook);
    select.disabled = paused;
    header.disabled = paused || source.headerRow === undefined;
    const controlHint = sourceEl.createDiv({ cls: "molbio-bulk-import-textarea-hint", attr: { id: sourceId + "-header-hint", role: "status" } });
    const commitHeader = (keyboard = false) => {
      // Chromium can commit a pending change while the focused input is
      // being removed. Its old source must not trigger a second render.
      if (header.disabled || !sourceEl.contains(header) || (this.failedWorkbook ?? this.workbookSource) !== source) return;
      const row = Number(header.value);
      if (row === source.headerRow) {
        header.value = String(row);
        controlHint.setText("");
        return;
      }
      const selection = keyboard && header.ownerDocument.activeElement === header
        ? { start: header.selectionStart ?? header.value.length, end: header.selectionEnd ?? header.value.length,
          direction: header.selectionDirection ?? "none" }
        : null;
      this.sourceLoadGeneration++;
      try {
        this.applyWorkbookSource({ ...source, headerRow: row });
        if (selection) {
          const replacement = sourceEl.querySelector<HTMLInputElement>('input[name="header-row"]');
          if (replacement && !replacement.disabled) {
            replacement.focus({ preventScroll: true });
            replacement.setSelectionRange(selection.start, selection.end, selection.direction);
          }
        }
      } catch (error) {
        header.value = String(source.headerRow);
        controlHint.setText(`${error instanceof Error ? error.message : String(error)} Using row ${source.headerRow}.`);
      }
    };
    header.addEventListener("change", () => commitHeader());
    header.addEventListener("keydown", event => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "Enter") { event.preventDefault(); commitHeader(true); return; }
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      event.preventDefault();
      const rows = source.sheet?.rows ?? [];
      const index = rows.findIndex(row => row.rowNumber === source.headerRow);
      const next = rows[index + (event.key === "ArrowUp" ? 1 : -1)];
      if (next) { header.value = String(next.rowNumber); commitHeader(true); }
    });
    const hiddenCount = source.sheet?.rows.filter(row => row.hidden && row.rowNumber > (source.headerRow ?? 0)).length ?? 0;
    if (hiddenCount) {
      const label = sourceEl.createEl("label");
      const include = label.createEl("input", { type: "checkbox", attr: { name: "include-hidden-rows" } });
      include.checked = source.includeHiddenRows === true;
      include.disabled = paused;
      label.createSpan({ text: `Include ${hiddenCount} hidden ${hiddenCount === 1 ? "row" : "rows"}` });
      include.addEventListener("change", () => {
        try { this.applyWorkbookSource({ ...source, includeHiddenRows: include.checked }); }
        catch (error) { this.showSourceError(error); }
      });
      if (focusName === "include-hidden-rows") include.focus();
    }
    const hiddenColumns = source.sheet?.hiddenColumns?.length ?? 0;
    if (hiddenColumns) {
      const label = sourceEl.createEl("label");
      const include = label.createEl("input", { type: "checkbox", attr: { name: "include-hidden-columns" } });
      include.checked = source.includeHiddenColumns === true;
      include.disabled = paused;
      label.createSpan({ text: `Include ${hiddenColumns} hidden ${hiddenColumns === 1 ? "column" : "columns"}` });
      include.addEventListener("change", () => {
        if (include.disabled || !sourceEl.contains(include)) return;
        this.sourceLoadGeneration++;
        try { this.applyWorkbookSource({ ...source, includeHiddenColumns: include.checked }); }
        catch (error) { this.showSourceError(error); }
      });
      if (focusName === "include-hidden-columns") include.focus();
    }
    if (source.sheet?.rows.find(row => row.rowNumber === source.headerRow)?.hidden) {
      sourceEl.createDiv({ text: "The selected header row is hidden in Excel.", cls: "molbio-bulk-import-textarea-hint" });
    }
    const sheet = source.sheet && worksheetColumnView(source.sheet, source.includeHiddenColumns === true);
    const sourceInfo = sheet && (sheet.rows.length ? sheet.warnings.join(" ") : "This worksheet has no populated cells.");
    if (sourceInfo) sourceEl.createDiv({ text: sourceInfo, cls: "molbio-bulk-import-textarea-hint" });
    if (focusName === "worksheet") select.focus();
  }

  private async changeWorkbookSheet(source: WorkbookSource, select: HTMLSelectElement): Promise<void> {
    const sheetIndex = Number(select.value);
    if (sheetIndex === source.sheetIndex && !this.source.problem) {
      this.sourceLoadGeneration++;
      this.sourceLoading = false;
      this.sourceStatusEl?.setText("");
      this.refreshStage1Preview();
      return;
    }
    const isCurrentUpload = this.captureSourceLoad(`Reading ${source.workbook.sheets[sheetIndex]?.name ?? "worksheet"}…`);
    try {
      const sheet = await source.workbook.readSheet(sheetIndex);
      if (!isCurrentUpload()) return;
      this.applyWorkbookSource({ ...source, sheetIndex, sheet, includeHiddenRows: false, includeHiddenColumns: false, headerRow: sheet.rows[0]?.rowNumber });
    } catch (error) {
      if (!isCurrentUpload()) return;
      this.failedWorkbook = { ...source, sheetIndex, sheet: null, headerRow: undefined };
      this.renderWorkbookSource();
      this.showSourceError(error);
    }
  }

  private applicableMappingOverride(headers: readonly string[]): Partial<ImportColumnMapping> {
    const headerSet = new Set(headers);
    const detected = detectColumnMapping(headers);
    const overrideHeaderSet = this.mappingOverrideHeaders ? new Set(this.mappingOverrideHeaders) : null;
    const filtered: Partial<ImportColumnMapping> = {};
    for (const [key, value] of Object.entries(this.mappingOverride ?? {}) as Array<[keyof ImportColumnMapping, string | undefined]>) {
      if (value === "") {
        if (overrideHeaderSet) {
          const detectedHeader = detected[key];
          if (detectedHeader && overrideHeaderSet.has(detectedHeader)) {
            filtered[key] = "";
          }
        } else {
          filtered[key] = "";
        }
      } else if (typeof value === "string" && headerSet.has(value)) {
        filtered[key] = value;
      }
    }
    return filtered;
  }

  private applicableCustomColumns(headers: readonly string[]): CustomImportColumnSpec[] {
    const headerSet = new Set(headers);
    return sanitizeCustomColumnList(this.customColumns).filter((spec) => headerSet.has(spec.header));
  }

  private activeCustomColumns(): ResolvedCustomImportColumn[] {
    if (!this.parsed) return [];
    return resolveCustomImportColumns(
      this.parsed.headers,
      this.mapping,
      this.applicableCustomColumns(this.parsed.headers),
    ).columns;
  }

  private discoverVaultCustomPropertyKeys(): string[] {
    if (this.vaultCustomPropertyKeys !== null) return this.vaultCustomPropertyKeys;
    const counts = new Map<string, number>();
    const files = this.app.vault?.getMarkdownFiles?.() ?? [];
    for (const file of files) {
      const fm = this.app.metadataCache?.getFileCache?.(file)?.frontmatter;
      if (!fm || typeof fm !== "object") continue;
      const kind = (fm as Record<string, unknown>)["molbio-kind"];
      const isInv = typeof kind === "string"
        ? kind.trim().toLowerCase() === "inventory"
        : Array.isArray(kind) && kind.some((v) => typeof v === "string" && v.trim().toLowerCase() === "inventory");
      if (!isInv) continue;
      for (const key of Object.keys(fm)) {
        if (validateInventoryCustomPropertyKey(key).ok) {
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
      }
    }
    this.vaultCustomPropertyKeys = [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 50)
      .map(([key]) => key);
    return this.vaultCustomPropertyKeys;
  }

  private parsePasteText(): void {
    this.parsed = autoDetectAndParse(this.pasteText, this.source.errors);
    const detected = detectColumnMapping(this.parsed.headers);
    this.mapping = mergeImportColumnMapping(detected, this.applicableMappingOverride(this.parsed.headers));
    // Keep the approved input tied to the bytes and generation used to build
    // the preview. Mapping changes can revalidate the same approved bytes,
    // but never silently approve a new input snapshot.
    if (
      !this.approvedInput
      || this.approvedInput.generation !== this.pasteGeneration
      || this.approvedInput.text !== this.pasteText
    ) {
      this.approvedInput = {
        text: this.pasteText,
        generation: this.pasteGeneration,
        sha256: computeVaultRevision(this.pasteText),
      };
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Stage 2 — preview
  // ──────────────────────────────────────────────────────────────────────

  private hasPendingImportBacklink(row: ImportRow): boolean {
    return this.committedImportRows.has(row.rowNumber)
      && !this.completedImportBacklinkRows.has(row.rowNumber)
      && Boolean(pickCell(row, this.mapping.plasmidPath));
  }

  private pendingImportBacklinkCount(): number {
    return this.parsed?.rows.filter((row) => this.hasPendingImportBacklink(row)).length ?? 0;
  }

  private async buildPreviewRows(): Promise<boolean> {
    const generation = ++this.previewGeneration;
    this.reviewedImport = null;
    if (!this.parsed) return false;
    this.csvLoadedAt ??= Date.now();
    const review: InventoryImportReview = { rows: [], constructs: [] };
    const seenConstructPaths = new Set<string>();
    const parsed = this.parsed;
    const pasteGeneration = this.pasteGeneration;
    const activeCustomColumns = this.activeCustomColumns();
    const importVault = this.app.vault as unknown as Parameters<typeof collectInventoryItemPaths>[0];
    const stockClaims = await refreshInventoryStockIndex(this.app.vault, undefined, undefined, true, false);
    const plannedRows = new Map<string, number>();
    const inventoryPaths = await collectInventoryItemPaths(importVault);
    const existingLinkNames = buildVaultLinkNameIndex(importVault);
    const generatedIds = new Map(allocateGeneratedImportIds(
      parsed.rows,
      this.mapping,
      this.csvLoadedAt ?? Date.now(),
      inventoryPaths,
      this.importBatchId,
      this.unknownKindsAsOther,
      activeCustomColumns,
    ));
    for (const [rowNumberText, id] of Object.entries(this.importRowIds)) {
      const rowNumber = Number(rowNumberText);
      if (Number.isInteger(rowNumber) && rowNumber > 0) generatedIds.set(rowNumber, id);
    }
    // The same plasmid index the writer resolves references against.
    const plasmidReferences = this.mapping.plasmidPath ? await scanImportPlasmids(this.app) : [];
    const plasmidIndex = indexImportedPlasmidReferences(plasmidReferences);
    if (generation !== this.previewGeneration || this.parsed !== parsed || pasteGeneration !== this.pasteGeneration) return false;
    const totalInputRows = parsed.rows.length;
    const previewLoader = totalInputRows >= PREVIEW_YIELD_INTERVAL && this.rootEl
      ? showLoadingOverlay(this.rootEl, { text: `Validating 0 of ${totalInputRows}…` })
      : null;
    try {
      this.previewRows = [];
      this.previewPage = 1;
      const vault = (this.app as unknown as { vault?: { getAbstractFileByPath?: (p: string) => unknown } }).vault;
      const seenTargetPaths = new Set<string>();
      const seenIdentityKeys = new Set<string>();
      const seenBarcodes = new Map<string, { id: string; path: string }>();
      const ownBarcodes = new Map<string, string>();
      for (const file of this.app.vault.getMarkdownFiles()) {
        if (!file.path.startsWith("Inventory/") || file.path.startsWith("Inventory/Operations/")) continue;
        const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
        if (typeof fm?.barcode !== "string" || !fm.barcode.trim() || !inventoryStockHoldsTube(fm)) continue;
        const owner = String(fm.id ?? file.basename);
        seenBarcodes.set(fm.barcode.trim().toLocaleLowerCase(), { id: owner, path: file.path });
        ownBarcodes.set(normalizeInventoryIdentity(owner), fm.barcode.trim().toLocaleLowerCase());
      }
      for (let rowIndex = 0; rowIndex < parsed.rows.length; rowIndex++) {
        if (rowIndex > 0 && rowIndex % PREVIEW_YIELD_INTERVAL === 0) {
          const progressText = `Validating ${rowIndex} of ${totalInputRows}…`;
          if (previewLoader) {
            const labelEl = this.rootEl?.querySelector<HTMLElement>(".molbio-loading-text");
            if (labelEl) labelEl.setText(progressText);
          }
          if (this.stage === 1 && this.sourceStatusEl) {
            this.sourceStatusEl.setText(progressText);
          }
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          if (generation !== this.previewGeneration || this.parsed !== parsed || pasteGeneration !== this.pasteGeneration) return false;
        }
        const row = parsed.rows[rowIndex];
        if (this.committedImportRows.has(row.rowNumber)) {
          if (this.hasPendingImportBacklink(row)) {
            const pending = plasmidIndex.resolve(pickCell(row, this.mapping.plasmidPath));
            const reference = pending.path ? plasmidIndex.byPath.get(pending.path) : undefined;
            if (reference && !seenConstructPaths.has(reference.path)) {
              seenConstructPaths.add(reference.path);
              review.constructs.push({ ...reference });
            }
          }
          continue;
        }
        // Blank cells retain saved fields. Read the matching stock before
        // validating cross-field policy rules, just as the importer does.
        let existingItem: InventoryItem | undefined;
        let existingFrontmatter: Record<string, unknown> | null = null;
        const existingPaths = inventoryPaths.get(normalizeInventoryIdentity(pickCell(row, this.mapping.id)));
        let readError: string | undefined;
        if (existingPaths?.length === 1) {
          const existingPath = existingPaths[0];
          const cached = stockClaims.get(existingPath);
          if (cached?.item && typeof cached.source === "string") {
            existingItem = cached.item;
            if (activeCustomColumns.length > 0) {
              try { existingFrontmatter = parseInventoryFrontmatterMarkdown(cached.source, existingPath); } catch { existingFrontmatter = null; }
            }
          } else {
            const file = this.app.vault.getAbstractFileByPath(existingPath);
            if (file instanceof TFile) {
              try {
                const source = await (this.app.vault.read ?? this.app.vault.cachedRead).call(this.app.vault, file);
                existingItem = parseInventoryItemMarkdown(source, file.path);
                if (activeCustomColumns.length > 0) {
                  try { existingFrontmatter = parseInventoryFrontmatterMarkdown(source, file.path); } catch { existingFrontmatter = null; }
                }
              } catch (error) {
                readError = `Cannot read ${file.path}: ${error instanceof Error ? error.message : String(error)}`;
              }
            }
          }
        }
        if (generation !== this.previewGeneration || this.parsed !== parsed || pasteGeneration !== this.pasteGeneration) return false;
        const errors = validateRow(row, this.mapping, this.unknownKindsAsOther, existingItem, [], activeCustomColumns);
        if (readError) errors.push({ rowNumber: row.rowNumber, field: "stock", message: readError });
        let status: PreviewRow["status"] = errors.length > 0 ? "error" : "ok";
        const errorMessages = errors.map((e) => importIssueText(e.field, e.message));
        const candidate = status === "ok"
          ? rowToInventoryItem(row, this.mapping, this.csvLoadedAt ?? Date.now(), generatedIds.get(row.rowNumber), this.unknownKindsAsOther, existingItem, [], activeCustomColumns)
          : null;
        const extractedCustom = activeCustomColumns.length > 0
          ? extractRowCustomProperties(row, activeCustomColumns).properties
          : undefined;
        const hasExtractedCustom = extractedCustom !== undefined && Object.keys(extractedCustom).length > 0;
        let existingTarget = false;
        // The writer checks the plasmid link before barcodes and targets,
        // so an unresolved row never claims either. Mirror that order here.
        const plasmid = this.mapping.plasmidPath
          ? resolvePreviewPlasmid(candidate?.plasmidPath ?? pickCell(row, this.mapping.plasmidPath), plasmidReferences, plasmidIndex)
          : undefined;
        if (status === "ok" && plasmid && plasmid.state !== "unique") {
          status = "error";
          errorMessages.push(
            plasmid.message ?? (plasmid.state === "ambiguous"
              ? `Plasmid "${plasmid.reference}" matches more than one plasmid note. Use the note's vault path.`
              : `Plasmid "${plasmid.reference}" does not match a plasmid note. Use the note's vault path.`),
          );
        }

        const itemKind = candidate?.kind === "other" && this.unknownKindsAsOther
          ? "Other"
          : candidate?.kind ?? pickCell(row, this.mapping.kind) ?? "—";
        const itemName = pickCell(row, this.mapping.name) || "(no name)";
        const rawId = pickCell(row, this.mapping.id);
        const rawIdentity = candidate?.id ?? (rawId || "—");
        const normalizedIdentity = normalizeInventoryIdentity(rawIdentity);
        const barcode = candidate && inventoryStockHoldsTube(candidate) ? candidate.barcode?.trim().toLocaleLowerCase() : undefined;
        if (status === "ok" && barcode) {
          const owner = seenBarcodes.get(barcode);
          // A stock that already holds this barcode keeps it, even when an older stock shares it.
          if (owner && normalizeInventoryIdentity(owner.id) !== normalizedIdentity
            && ownBarcodes.get(normalizedIdentity) !== barcode) {
            status = "error";
            errorMessages.push(inventoryBarcodeConflictMessage(candidate!.barcode, owner));
          }
        }

        // peek vault for a pre-existing note at the expected path so
        // the user sees "will collide" before pressing the irreversible CTA.
        // when the existing file's mtime is newer than the
        // CSV-load timestamp, escalate the status to "conflict" — the user
        // hand-edited the note since loading the CSV, and the writer will
        // skip the row instead of clobbering those edits.
        let collisionMessage: string | undefined;
        const itemId = rawIdentity === "—"
          ? "—"
          : canonicalInventoryFileName(rawIdentity);
        const identityKey = rawIdentity === "—" ? "" : normalizedIdentity;
        if (status === "ok" && identityKey) {
          if (seenIdentityKeys.has(identityKey)) {
            status = "warn";
            collisionMessage =
              "duplicates an earlier row's normalized identity — this row will be skipped by the importer";
          }
        }
        let candidatePath: string | undefined;
        if (status === "ok" && itemId !== "—" && candidate) {
          const targetPath = resolveInventoryImportPath("Inventory", candidate, inventoryPaths, importVault, [], row.rowNumber, seenTargetPaths, existingLinkNames);
          candidatePath = targetPath;
          if (seenTargetPaths.has(normalizeInventoryIdentity(targetPath))) {
            status = "warn";
            collisionMessage =
              "duplicates an earlier row's target " + targetPath + " after filename sanitization — this row will be skipped";
          } else {
            // Rejected rows must not reserve a target or barcode.
            const existing = vault?.getAbstractFileByPath?.(targetPath);
            if (existing) {
              existingTarget = true;
              const fileMtime = readPreviewFileMtime(existing);
              const csvLoadedAt = this.csvLoadedAt;
              if (
                csvLoadedAt !== null
                && fileMtime !== null
                && fileMtime > csvLoadedAt
              ) {
                status = "conflict";
                collisionMessage =
                  targetPath
                  + " was hand-edited after the CSV was loaded — re-importing would silently overwrite those edits. "
                  + "Default action: skip this row. Reload the CSV after reviewing the note, or rename the target note before importing.";
              } else {
                status = "warn";
                collisionMessage =
                  "will collide with existing " + targetPath + " — re-import would be skipped without an overwrite flag";
              }
            }
          }
        }

        if (status === "ok" && candidate && candidatePath) {
          const path = candidatePath;
          candidate.path = path;
          try {
            assertInventoryStockClaimsAvailable(candidate, stockClaims);
            stockClaims.set(path, { file: { path }, stamp: "preview", version: 0, item: candidate });
            plannedRows.set(path, row.rowNumber);
          } catch (error) {
            status = "error";
            const conflict = error instanceof InventoryStockConflictError ? error : undefined;
            const earlier = conflict?.owner ? plannedRows.get(conflict.owner.path) : undefined;
            errorMessages.push(earlier
              ? conflict?.field === "well" ? `Well ${candidate.location.well} is already used by row ${earlier}.` : `Same as row ${earlier}. Remove one.`
              : inventoryImportConflictMessage(error, candidate.location.well));
          }
        }

        if (status === "ok") {
          if (barcode && candidatePath) seenBarcodes.set(barcode, { id: rawIdentity, path: candidatePath });
          if (identityKey) seenIdentityKeys.add(identityKey);
          if (candidatePath) {
            seenTargetPaths.add(normalizeInventoryIdentity(candidatePath));
            addVaultLinkName(existingLinkNames, candidatePath);
          }
          if (candidate && candidatePath) {
            const linked = plasmid?.path ? plasmidIndex.byPath.get(plasmid.path) : undefined;
            if (linked && !seenConstructPaths.has(linked.path)) {
              seenConstructPaths.add(linked.path);
              review.constructs.push({ ...linked });
            }
            const reviewedItem = { ...candidate, path: candidatePath, ...(linked ? { plasmidPath: `[[${linked.path}]]` } : {}) };
            review.rows.push({
              rowNumber: row.rowNumber,
              id: candidate.id,
              path: candidatePath,
              plannedContentHash: computeVaultRevision(buildInventoryItemMarkdown(reviewedItem, {
                preservePlasmidLink: true,
                ...(hasExtractedCustom ? { customProperties: extractedCustom } : {}),
              })),
            });
          }
        }
        const location = formatLocation(row, this.mapping);
        const amount = formatAmount(row, this.mapping);
        const expiry = pickCell(row, this.mapping.expiry) || "";
        const clearFields = candidate && existingTarget
          ? inventoryImportClearFields(row, this.mapping, existingItem, activeCustomColumns, existingFrontmatter)
          : [];

        this.previewRows.push({
          row,
          errors: collisionMessage ? [...errorMessages, collisionMessage] : errorMessages,
          status,
          itemId,
          itemName,
          itemKind,
          ...(plasmid ? { plasmid } : {}),
          unlinkedPlasmidStock: status === "ok" && !!candidate
            && isUnlinkedPlasmidStock({ kind: candidate.kind, plasmidPath: plasmid?.path ?? candidate.plasmidPath }),
          barcode: pickCell(row, this.mapping.barcode) || "",
          location,
          amount,
          expiry,
          clearFields,
          ...(hasExtractedCustom ? { customValues: extractedCustom } : {}),
        });
      }
      this.reviewedImport = review;
      return true;
    } finally {
      previewLoader?.hide();
    }
  }

  private renderStage2(): void {
    if (!this.stageEl) return;
    const wrap = this.stageEl.createDiv({ cls: "molbio-bulk-import-stage2" });

    const okCount = this.previewRows.filter((r) => r.status === "ok").length;
    const pendingBacklinks = this.pendingImportBacklinkCount();
    const backlinksOnly = okCount === 0 && pendingBacklinks > 0;
    const collideCount = this.previewRows.filter((r) => r.status === "warn").length;
    // "conflict" = file edited since CSV load. Distinct
    // from plain "will collide" because the existing file has unsaved
    // user work that the import would clobber.
    const conflictCount = this.previewRows.filter((r) => r.status === "conflict").length;
    const errorCount = this.previewRows.filter((r) => r.status === "error")
      .length;
    const unlinkedCount = this.previewRows.filter((r) => r.unlinkedPlasmidStock).length;
    const total = this.previewRows.length;

    // Header
    const head = wrap.createDiv({ cls: "molbio-bulk-import-preview-head" });
    head.createEl("h3", {
      text: backlinksOnly ? `${pendingBacklinks} stock ${pendingBacklinks === 1 ? "link" : "links"} to finish` : bulkImportPreviewTitle(okCount, total),
      cls: "molbio-bulk-import-preview-title",
    });
    if (this.source.rowScope) head.createDiv({ text: this.source.rowScope, cls: "molbio-bulk-import-textarea-hint" });
    const chipRow = head.createDiv({ cls: "molbio-bulk-import-preview-chips" });
    chipRow.createSpan({
      cls: "molbio-bulk-import-preview-chip is-ok",
      text: `${okCount} OK`,
      attr: { "aria-label": `${okCount} ${okCount === 1 ? "row" : "rows"} parsed without errors` },
    });
    if (collideCount > 0) {
      chipRow.createSpan({
        cls: "molbio-bulk-import-preview-chip is-warn",
        text: collideCount + " will collide",
        attr: { "aria-label": `${collideCount} ${collideCount === 1 ? "row matches" : "rows match"} existing inventory notes and would be skipped` },
      });
    }
    // render the "conflicts" chip in the warn slot. The
    // engine routes these rows through `onConflict: "skip"` by default so
    // user edits stay intact; the chip exists to make that visible.
    if (conflictCount > 0) {
      chipRow.createSpan({
        cls: "molbio-bulk-import-preview-chip is-conflict",
        text: conflictCount + " conflict" + (conflictCount === 1 ? "" : "s"),
        attr: {
          "aria-label": conflictCount + " row" + (conflictCount === 1 ? "" : "s")
            + " target file" + (conflictCount === 1 ? " was" : "s were")
            + " hand-edited after the CSV was loaded — these rows are skipped by default to protect your edits.",
        },
      });
    }
    chipRow.createSpan({
      cls: `molbio-bulk-import-preview-chip${errorCount > 0 ? " is-error" : ""}`,
      text: `${errorCount} ${errorCount === 1 ? "error" : "errors"}`,
      attr: { "aria-label": `${errorCount} ${errorCount === 1 ? "row has" : "rows have"} validation errors` },
    });
    // The same rule as the inventory health check, so the list's count holds no surprise.
    if (unlinkedCount > 0) {
      chipRow.createSpan({
        cls: "molbio-bulk-import-preview-chip is-warn is-unlinked",
        text: `${unlinkedCount} without a plasmid link`,
        attr: { "aria-label": `${unlinkedCount} plasmid ${unlinkedCount === 1 ? "stock imports" : "stocks import"} without a plasmid link. Inventory health lists ${unlinkedCount === 1 ? "it" : "each one"} for review.` },
      });
    }

    // Mapping override link. Honest microcopy: this isn't a "dry run"
    // (no vault writes ever happen until the Import CTA), it's a
    // re-validate-after-edit affordance for users who returned from
    // the mapping overlay.
    const mappingLinkRow = wrap.createDiv({
      cls: "molbio-bulk-import-mapping-link-row",
    });
    const mappingLink = mappingLinkRow.createEl("button", {
      cls: "molbio-bulk-import-mapping-link",
      text: "Adjust column mapping…",
      attr: {
        type: "button",
        "aria-label": "Adjust column mapping…: Adjust column mapping (rescue Excel pastes with non-standard headers)",
      },
    });
    mappingLink.addEventListener("click", () => this.openMappingOverlay(undefined, mappingLink));

    const unknownKindLabel = mappingLinkRow.createEl("label", { cls: "molbio-bulk-import-unknown-kind" });
    const unknownKindCheckbox = unknownKindLabel.createEl("input", { type: "checkbox" });
    unknownKindCheckbox.checked = this.unknownKindsAsOther;
    unknownKindLabel.createSpan({ text: "Import unknown kinds as Other" });
    unknownKindCheckbox.addEventListener("change", viewAction("Update inventory preview", async () => {
      this.unknownKindsAsOther = unknownKindCheckbox.checked;
      this.saveImportDraft();
      if (!await this.buildPreviewRows() || !unknownKindCheckbox.isConnected) return;
      this.renderActiveStage();
      this.focusStageHeading();
    }));

    const dryRunBtn = mappingLinkRow.createEl("button", {
      cls: "molbio-bulk-import-mapping-link",
      text: "Re-validate rows",
      attr: {
        type: "button",
        "aria-label": "Re-validate rows: Re-run validation against the current mapping",
      },
    });
    dryRunBtn.addEventListener("click", viewAction("Revalidate inventory rows", async () => {
      if (!await this.buildPreviewRows() || !dryRunBtn.isConnected) return;
      this.renderActiveStage();
      this.focusStageHeading();
      this.announce("Re-validated rows against the current mapping.");
    }));

    // Header banner errors (e.g., no name column).
    if (!this.mapping.name) {
      const banner = wrap.createDiv({
        cls: "molbio-bulk-import-banner is-error",
        attr: { role: "alert" },
      });
      banner.createSpan({
        cls: "molbio-bulk-import-banner-icon",
        text: "✗",
        attr: { "aria-hidden": "true" },
      });
      const bannerText = banner.createSpan({
        cls: "molbio-bulk-import-banner-text",
      });
      bannerText.appendText(
        'No "name" column detected — every row will fail without one. ',
      );
      const fixLink = bannerText.createEl("button", {
        cls: "molbio-bulk-import-banner-action",
        text: "Map a name column →",
        attr: { type: "button" },
      });
      // The banner promises "Map a name column" so
      // open the mapping overlay with focus on the `name` select rather
      // than the default first select (`kind`). Otherwise keyboard
      // users land on the kind row and have to tab to find the name row
      // the banner just told them to map.
      fixLink.addEventListener("click", () =>
        this.openMappingOverlay("name", fixLink),
      );
    }

    // Preview table
    // Status filter tabs appear on large previews or when validation errors exist.
    const showFilterTabs = this.previewRows.length > PREVIEW_PAGE_SIZE || errorCount > 0;
    if (!showFilterTabs && this.previewStatusFilter !== "all") {
      this.previewStatusFilter = "all";
    }
    if (showFilterTabs) {
      const tabs = wrap.createDiv({
        cls: "molbio-bulk-import-filter-tabs",
        attr: { role: "tablist", "aria-label": "Filter preview rows by status" },
      });
      const tabDefs: ReadonlyArray<{ id: PreviewStatusFilter; label: string; count: number }> = [
        { id: "all", label: "All", count: total },
        { id: "ok", label: "Ready", count: okCount },
        { id: "warn", label: "Collisions", count: collideCount },
        { id: "conflict", label: "Conflicts", count: conflictCount },
        { id: "error", label: "Errors", count: errorCount },
      ];
      for (const tab of tabDefs) {
        const active = this.previewStatusFilter === tab.id;
        const tabBtn = tabs.createEl("button", {
          cls: `molbio-bulk-import-filter-tab${active ? " is-active" : ""}`,
          text: `${tab.label} (${tab.count})`,
          attr: {
            type: "button",
            role: "tab",
            "aria-selected": active ? "true" : "false",
            "data-filter-tab": tab.id,
          },
        });
        tabBtn.addEventListener("click", () => {
          if (this.previewStatusFilter === tab.id) return;
          this.previewStatusFilter = tab.id;
          this.previewPage = 1;
          this.renderActiveStage();
          this.stageEl?.querySelector<HTMLButtonElement>(
            `.molbio-bulk-import-filter-tab[data-filter-tab="${tab.id}"]`,
          )?.focus({ preventScroll: true });
        });
      }
      if (this.previewStatusFilter !== "all") {
        wrap.createDiv({
          cls: "molbio-bulk-import-filter-scope-note",
          text: `Filter narrows the preview only — Import processes all ${okCount} valid ${okCount === 1 ? "row" : "rows"}.`,
        });
      }
    }

    const indexedPreviewRows = this.previewRows
      .map((preview, index) => ({ preview, index }))
      .filter(({ preview }) => this.previewStatusFilter === "all" || preview.status === this.previewStatusFilter);
    const previewPage = paginateInventoryRows(indexedPreviewRows, this.previewPage, PREVIEW_PAGE_SIZE);
    this.previewPage = previewPage.page;

    const activeCustomColumns = this.activeCustomColumns();
    const hasCustomCols = activeCustomColumns.length > 0;
    const tableScroll = wrap.createDiv({
      cls: `molbio-bulk-import-preview-scroll${hasCustomCols ? " has-custom-cols" : ""}`,
    });
    const table = tableScroll.createEl("table", {
      cls: `molbio-bulk-import-preview-table${hasCustomCols ? " has-custom-cols" : ""}`,
      attr: {
        "aria-label": "Bulk inventory import preview",
      },
    });
    table.createEl("caption", {
      cls: "molbio-bulk-import-sr-only",
      text: "Bulk inventory import preview. Activate a row to expand validation details.",
    });
    const thead = table.createEl("thead");
    const headerRow = thead.createEl("tr");
    // With a plasmid column mapped, each row shows whether it resolved.
    const showPlasmid = Boolean(this.mapping.plasmidPath);
    const showBarcode = Boolean(this.mapping.barcode);
    const baseHeadersBeforeStatus = [
      "#",
      "kind",
      "name",
      ...(showPlasmid ? ["plasmid"] : []),
      "id",
      ...(showBarcode ? ["barcode"] : []),
      "location",
      "amount",
      "expiry",
    ];
    const headers = [
      ...baseHeadersBeforeStatus,
      ...activeCustomColumns.map((spec) => spec.propertyKey),
      "status",
    ];
    this.previewColumnCount = headers.length;
    const headerIds: string[] = [];
    const headerId = (name: string): string => headerIds[baseHeadersBeforeStatus.indexOf(name)];
    const statusHeaderId = () => headerIds[headers.length - 1];
    const customHeaderId = (customIndex: number): string => headerIds[baseHeadersBeforeStatus.length + customIndex];
    for (const [headerIndex, h] of headers.entries()) {
      const id = `molbio-bulk-import-preview-header-${headerIndex}`;
      headerIds.push(id);
      const isCustomCol = headerIndex >= baseHeadersBeforeStatus.length && headerIndex < headers.length - 1;
      headerRow.createEl("th", {
        text: h === "#" && this.worksheetRows ? "Sheet row" : h,
        ...(isCustomCol ? { cls: "molbio-bulk-import-preview-th-custom" } : {}),
        attr: { id, scope: "col" },
      });
    }

    const tbody = table.createEl("tbody");
    if (previewPage.rows.length === 0) {
      // Surface the Esc/Back affordance inline in the
      // empty state so users on stage 2 with 0 rows aren't stranded.
      const emptyTr = tbody.createEl("tr");
      const emptyTd = emptyTr.createEl("td", {
        attr: { colspan: String(headers.length) },
        cls: "molbio-bulk-import-preview-empty",
      });
      emptyTd.createDiv({
        cls: "molbio-bulk-import-preview-empty-line",
        text: this.previewRows.length > 0
          ? "No rows match this status filter."
          : backlinksOnly ? "The stock notes are saved. Finish their construct links." : "No rows to preview.",
      });
      if (!backlinksOnly && this.previewRows.length === 0) emptyTd.createDiv({
        cls: "molbio-bulk-import-preview-empty-hint",
        text: "Press Esc or click Back to adjust your paste.",
      });
    }

    previewPage.rows.forEach(({ preview, index: idx }) => {
      const errorSummary =
        preview.errors.length > 0
          ? ` — ${preview.errors.length} validation ${preview.errors.length === 1 ? "error" : "errors"}`
          : "";
      const tr = tbody.createEl("tr", {
        cls: `molbio-bulk-import-preview-row is-${preview.status}`,
        attr: {
          // role="button" tells AT this row toggles a panel; combined
          // with aria-expanded below, the user hears "expanded"/"collapsed".
          role: "button",
          "aria-expanded": "false",
          tabindex: "0",
        },
      });
      const clearSummary = preview.clearFields.length > 0
        ? ` ${preview.clearFields.length} blank ${preview.clearFields.length === 1 ? "field" : "fields"} would clear on overwrite.`
        : "";
      const rowSummary = `${this.sourceRowLabel(preview.row.rowNumber)}: ${preview.itemName}, ${preview.status}${errorSummary}.${clearSummary} Activate to view details.`;
      tr.dataset.previewRowSummary = rowSummary;
      tr.createEl("td", {
        text: String(this.worksheetRows?.get(preview.row.rowNumber) ?? preview.row.rowNumber),
        cls: "molbio-bulk-import-preview-cell-num",
        attr: { headers: headerId("#") },
      });
      tr.createEl("td", { text: preview.itemKind, cls: "molbio-bulk-import-preview-cell-token", attr: { headers: headerId("kind") } });
      // Render the "(no name)" placeholder muted
      // (var(--text-faint)) so it reads as missing rather than as the
      // row's identifier. Real names keep the normal-weight style.
      const isNoNameFallback = preview.itemName === "(no name)";
      tr.createEl("td", {
        text: preview.itemName,
        cls: `molbio-bulk-import-preview-cell-name${isNoNameFallback ? " is-placeholder" : ""}`,
        attr: { headers: headerId("name") },
      });
      if (showPlasmid) renderPreviewPlasmidCell(tr, preview.plasmid, headerId("plasmid"));
      tr.createEl("td", {
        text: preview.itemId,
        cls: "molbio-bulk-import-preview-cell-id",
        attr: { headers: headerId("id") },
      });
      if (showBarcode) tr.createEl("td", { text: preview.barcode, cls: "molbio-bulk-import-preview-cell-token", attr: { headers: headerId("barcode") } });
      tr.createEl("td", { text: preview.location, attr: { headers: headerId("location") } });
      tr.createEl("td", { text: preview.amount, attr: { headers: headerId("amount") } });
      tr.createEl("td", { text: preview.expiry, cls: "molbio-bulk-import-preview-cell-token", attr: { headers: headerId("expiry") } });
      activeCustomColumns.forEach((spec, customIndex) => {
        const customVal = preview.customValues && Object.prototype.hasOwnProperty.call(preview.customValues, spec.propertyKey)
          ? preview.customValues[spec.propertyKey]
          : undefined;
        tr.createEl("td", {
          text: customVal !== undefined ? formatCustomPreviewValue(customVal) : "",
          cls: "molbio-bulk-import-preview-cell-custom",
          attr: { headers: customHeaderId(customIndex) },
        });
      });
      const statusTd = tr.createEl("td", {
        cls: "molbio-bulk-import-preview-cell-status",
        attr: { headers: statusHeaderId() },
      });
      // the new "conflict" status reuses the "⚠" glyph
      // (warns the user) but with distinct screen-reader copy so AT
      // users understand the row is being skipped to protect their
      // edits, not because of a generic id-collision.
      const statusGlyph =
        preview.status === "ok"
          ? "✓"
          : (preview.status === "warn" || preview.status === "conflict")
            ? "⚠"
            : "✗";
      const statusSrText =
        preview.status === "ok"
          ? "Row will be imported"
          : preview.status === "warn"
            ? "Row will be skipped"
            : preview.status === "conflict"
              ? "Row will be skipped to preserve user edits since the CSV was loaded"
              : "Row has errors";
      // The glyph is decoration only; screen readers get the verbose
      // status from the visually-hidden span below + the row's own
      // aria-label. Avoids "checkmark Row will be imported" double-read.
      statusTd.createSpan({
        cls: `molbio-bulk-import-preview-status-icon is-${preview.status}`,
        text: statusGlyph,
        attr: { "aria-hidden": "true" },
      });
      statusTd.createSpan({
        cls: "molbio-bulk-import-sr-only",
        text: statusSrText,
      });
      if (preview.clearFields.length > 0) {
        statusTd.createSpan({
          cls: "molbio-bulk-import-preview-clear-count",
          text: `${preview.clearFields.length} blank ${preview.clearFields.length === 1 ? "field" : "fields"} clear on overwrite`,
        });
      }

      // Click expands a detail panel below the row.
      const detailId = `molbio-bulk-import-preview-detail-${idx}`;
      tr.dataset.previewDetailId = detailId;
      tr.addEventListener("click", () => this.toggleDetailRow(idx, tbody, tr));
      tr.addEventListener("keydown", (ev: KeyboardEvent) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          this.toggleDetailRow(idx, tbody, tr);
        }
      });
    });

    if (previewPage.totalPages > 1) {
      const pager = wrap.createDiv({
        cls: "molbio-bulk-import-pagination",
        attr: { role: "navigation", "aria-label": "Preview table pages" },
      });
      pager.createSpan({
        cls: "molbio-bulk-import-pagination-summary",
        text: `Showing ${previewPage.startIndex + 1}–${previewPage.endIndex} of ${previewPage.totalRows} rows`,
      });
      const pagerControls = pager.createDiv({ cls: "molbio-bulk-import-pagination-controls" });
      const prevBtn = pagerControls.createEl("button", {
        text: "Previous",
        cls: "molbio-bulk-import-cancel molbio-bulk-import-pagination-btn",
        attr: { type: "button", "data-page-action": "prev" },
      });
      this.setDisabledReason(prevBtn, !previewPage.hasPrevious, "Already on the first page");
      prevBtn.addEventListener("click", () => {
        if (!previewPage.hasPrevious) return;
        this.previewPage = previewPage.page - 1;
        this.renderActiveStage();
        const nextFocus = this.stageEl?.querySelector<HTMLButtonElement>(
          '.molbio-bulk-import-pagination-btn[data-page-action="prev"]:not(:disabled)',
        ) ?? this.stageEl?.querySelector<HTMLButtonElement>(
          '.molbio-bulk-import-pagination-btn[data-page-action="next"]:not(:disabled)',
        );
        nextFocus?.focus({ preventScroll: true });
      });
      pagerControls.createSpan({
        cls: "molbio-bulk-import-pagination-page",
        text: `Page ${previewPage.page} of ${previewPage.totalPages}`,
      });
      const nextBtn = pagerControls.createEl("button", {
        text: "Next",
        cls: "molbio-bulk-import-cancel molbio-bulk-import-pagination-btn",
        attr: { type: "button", "data-page-action": "next" },
      });
      this.setDisabledReason(nextBtn, !previewPage.hasNext, "Already on the last page");
      nextBtn.addEventListener("click", () => {
        if (!previewPage.hasNext) return;
        this.previewPage = previewPage.page + 1;
        this.renderActiveStage();
        const nextFocus = this.stageEl?.querySelector<HTMLButtonElement>(
          '.molbio-bulk-import-pagination-btn[data-page-action="next"]:not(:disabled)',
        ) ?? this.stageEl?.querySelector<HTMLButtonElement>(
          '.molbio-bulk-import-pagination-btn[data-page-action="prev"]:not(:disabled)',
        );
        nextFocus?.focus({ preventScroll: true });
      });
    }

    // Surface the previous import failure inline (above
    // the actions row) with Show details + Retry buttons. Obsidian's Notice
    // API doesn't support clickable action buttons, so this is an
    // in-modal region. Cleared on any paste/mapping mutation that
    // re-renders the stage.
    if (this.lastImportError) {
      const errBlock = wrap.createDiv({
        cls: "molbio-bulk-import-error-region",
        attr: { role: "alert" },
      });
      const errTop = errBlock.createDiv({
        cls: "molbio-bulk-import-error-top",
      });
      errTop.createSpan({
        cls: "molbio-bulk-import-error-icon",
        text: "✗",
        attr: { "aria-hidden": "true" },
      });
      const errText = errTop.createDiv({
        cls: "molbio-bulk-import-error-text",
      });
      errText.createDiv({
        cls: "molbio-bulk-import-error-title",
        text: "Import failed",
      });
      errText.createDiv({
        cls: "molbio-bulk-import-error-message",
        text: this.lastImportError.message,
      });
      const errActions = errBlock.createDiv({
        cls: "molbio-bulk-import-error-actions",
      });
      const detailsBtn = errActions.createEl("button", {
        text: "Show details",
        cls: "molbio-bulk-import-cancel",
        attr: {
          type: "button",
          "aria-label": "Show details: Copy the error stack to clipboard and log to console",
        },
      });
      detailsBtn.addEventListener("click", () => {
        if (!this.lastImportError) return;
        const { message, stack } = this.lastImportError;
        const session = this.captureModalSession();
        // Console first — even if clipboard fails (focus / permission)
        // the dev still has structured access to the trace.
        console.error("[molbio] Bulk import failed:", message, "\n", stack);
        void (async () => {
          try {
            if (!navigator.clipboard?.writeText) {
              throw new Error("Clipboard access is unavailable in this Obsidian context.");
            }
            await navigator.clipboard.writeText(`${message}\n\n${stack}`);
            if (!this.isModalSessionCurrent(session)) return;
            notify.ok("Error details copied to clipboard. Logged to console.");
            this.announce("Error details copied to clipboard.");
          } catch (err) {
            if (!this.isModalSessionCurrent(session)) return;
            const reason = err instanceof Error ? err.message : String(err);
            notify.warn(`Could not copy error details (${reason}). The stack was logged to the console.`);
            this.announce("Could not copy error details. The stack was logged to the console.");
          }
        })();
      });
      const retryBtn = errActions.createEl("button", {
        text: "Retry import",
        cls: "molbio-bulk-import-cancel mod-cta",
        attr: { type: "button" },
      });
      retryBtn.addEventListener("click", () => {
        // Clear immediately so the alert region disappears in the same
        // frame as the new in-flight import — no stale "failed" UI under
        // the spinner overlay.
        this.lastImportError = null;
        void this.runImport();
      });
    }


    // Footer / actions
    const actions = wrap.createDiv({ cls: "molbio-bulk-import-actions" });
    actions.createSpan({
      cls: "molbio-bulk-import-shortcut-hint",
      text: `${modKeyGlyph()}↩ to import · Esc to go back`,
    });

    const backBtn = actions.createEl("button", {
      text: "← Back",
      cls: "molbio-bulk-import-cancel",
      attr: { type: "button" },
    });
    backBtn.addEventListener("click", () => this.goToStage(1));
    const cancelBtn = actions.createEl("button", {
      text: "Cancel", cls: "molbio-bulk-import-cancel", attr: { type: "button" },
    });
    cancelBtn.addEventListener("click", () => this.close());

    // Visible inline status referenced by
    // aria-describedby on the Import CTA. Same pattern as the continue
    // hint on stage 1, avoiding hidden hover-only disabled reasons.
    const importHintEl = actions.createSpan({
      cls: "molbio-bulk-import-continue-hint",
      attr: { role: "status", "aria-live": "polite" },
    });

    const importLabel =
      backlinksOnly ? "Finish stock links" : okCount > 0
        ? `Import ${okCount} valid ${okCount === 1 ? "row" : "rows"} →`
        : "Import all valid rows →";
    this.importBtn = createActionButton(actions, {
      text: importLabel,
      cta: true,
      cls: "molbio-bulk-import-continue",
      onClick: () => void this.runImport(),
    });

    if (okCount === 0 && !backlinksOnly) {
      importHintEl.setText(
        "Fix errors or adjust the column mapping to enable import.",
      );
      importHintEl.toggleClass("is-visible", true);
      this.setDisabledReason(
        this.importBtn,
        true,
        "No valid rows to import — fix errors or adjust the column mapping",
        importHintEl,
      );
    } else {
      this.setDisabledReason(this.importBtn, false, "");
      importHintEl.setText("");
      importHintEl.toggleClass("is-visible", false);
    }
  }

  private toggleDetailRow(
    idx: number,
    tbody: HTMLElement,
    rowEl: HTMLElement,
  ): void {
    const detailClass = `molbio-bulk-import-preview-detail-${idx}`;
    const detailId = `molbio-bulk-import-preview-detail-${idx}`;
    const existing = tbody.querySelector(`.${detailClass}`);
    if (existing) {
      existing.remove();
      rowEl.removeClass("is-expanded");
      rowEl.setAttribute("aria-expanded", "false");
      rowEl.removeAttribute("aria-controls");
      return;
    }
    // Collapse other open detail rows (one-at-a-time keeps the table tidy).
    tbody.querySelectorAll(".molbio-bulk-import-preview-detail").forEach((el) => el.remove());
    tbody.querySelectorAll(".molbio-bulk-import-preview-row.is-expanded").forEach((el) => {
      el.removeClass("is-expanded");
      (el as HTMLElement).setAttribute("aria-expanded", "false");
      (el as HTMLElement).removeAttribute("aria-controls");
    });

    const preview = this.previewRows[idx];
    if (!preview) return;
    rowEl.addClass("is-expanded");
    rowEl.setAttribute("aria-expanded", "true");
    rowEl.setAttribute("aria-controls", detailId);

    const detail = tbody.createEl("tr", {
      cls: `molbio-bulk-import-preview-detail ${detailClass}`,
      attr: { id: detailId },
    });
    const detailTd = detail.createEl("td", {
      attr: { colspan: String(this.previewColumnCount) },
    });
    const detailWrap = detailTd.createDiv({
      cls: "molbio-bulk-import-preview-detail-wrap",
    });
    if (preview.plasmid?.path) {
      detailWrap.createDiv({
        cls: "molbio-bulk-import-preview-plasmid-path",
        text: `Links to ${preview.plasmid.path}`,
      });
    }
    if (preview.clearFields.length > 0) {
      detailWrap.createDiv({
        cls: "molbio-bulk-import-preview-clear-fields",
        text: `Blank cells would clear on overwrite: ${preview.clearFields.map(inventoryClearFieldLabel).join(", ")}.`,
      });
    }

    if (preview.errors.length > 0) {
      const errorsList = detailWrap.createDiv({
        cls: "molbio-bulk-import-preview-errors",
      });
      errorsList.createSpan({
        cls: "molbio-bulk-import-preview-errors-label",
        text: "Validation errors:",
      });
      const ul = errorsList.createEl("ul");
      for (const err of preview.errors) {
        ul.createEl("li", { text: err });
      }
    }

    const activeCustomColumns = this.activeCustomColumns();
    if (activeCustomColumns.length > 0) {
      detailWrap.createDiv({
        cls: "molbio-bulk-import-preview-raw-label molbio-bulk-import-preview-custom-label",
        text: "Custom frontmatter properties:",
      });
      const customTable = detailWrap.createEl("table", {
        cls: "molbio-bulk-import-preview-raw-table molbio-bulk-import-preview-custom-table",
      });
      const customTbody = customTable.createEl("tbody");
      for (const spec of activeCustomColumns) {
        const tr = customTbody.createEl("tr");
        const keyTd = tr.createEl("td", { cls: "molbio-bulk-import-preview-raw-key" });
        keyTd.createSpan({ text: spec.propertyKey });
        keyTd.createSpan({
          cls: "molbio-bulk-import-preview-custom-type",
          text: ` (${spec.type})`,
        });
        const val = preview.customValues && Object.prototype.hasOwnProperty.call(preview.customValues, spec.propertyKey)
          ? preview.customValues[spec.propertyKey]
          : undefined;
        tr.createEl("td", {
          text: val !== undefined ? formatCustomPreviewValue(val) : "—",
          cls: "molbio-bulk-import-preview-raw-value",
        });
      }
    }

    detailWrap.createDiv({
      cls: "molbio-bulk-import-preview-raw-label",
      text: "Raw cells:",
    });
    const rawTable = detailWrap.createEl("table", {
      cls: "molbio-bulk-import-preview-raw-table",
    });
    const rawTbody = rawTable.createEl("tbody");
    for (const [key, value] of Object.entries(preview.row.raw)) {
      const tr = rawTbody.createEl("tr");
      tr.createEl("td", { text: key, cls: "molbio-bulk-import-preview-raw-key" });
      tr.createEl("td", {
        text: value || "—",
        cls: "molbio-bulk-import-preview-raw-value",
      });
    }

    // Insert the detail row immediately after the parent row, keeping both
    // the parent row and detail heading visible below the sticky table header.
    rowEl.after(detail);
    const scrollEl = rowEl.closest<HTMLElement>(".molbio-bulk-import-preview-scroll");
    const thead = rowEl.closest("table")?.querySelector("thead");
    if (scrollEl && thead && scrollEl.clientHeight > 0) {
      const headerHeight = thead.offsetHeight || 40;
      const scrollRect = scrollEl.getBoundingClientRect();
      const rowRect = rowEl.getBoundingClientRect();
      const detailRect = detail.getBoundingClientRect();
      const visibleTop = scrollRect.top + headerHeight + 4;
      if (rowRect.top < visibleTop) {
        scrollEl.scrollTop -= visibleTop - rowRect.top;
      } else if (detailRect.bottom > scrollRect.bottom) {
        const maxShiftDown = Math.max(0, rowRect.top - visibleTop);
        const needed = detailRect.bottom - scrollRect.bottom + 8;
        scrollEl.scrollTop += Math.min(needed, maxShiftDown);
      }
    } else {
      rowEl.scrollIntoView({ block: "nearest" });
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Mapping override overlay
  // ──────────────────────────────────────────────────────────────────────

  /**
   * Open the column-mapping overlay.
   *
   * @param initialFocusKey — which mapping field's `<select>` should
   *   receive focus. Defaults to the first select (`kind`). The "no name
   *   column detected" banner passes `"name"` so the user lands on the
   *   field its CTA promised to map.
   */
  private openMappingOverlay(
    initialFocusKey?: keyof ImportColumnMapping,
    openerEl?: HTMLElement | null,
  ): void {
    if (this.mappingOverlayEl) {
      this.closeMappingOverlay();
      return;
    }
    if (!this.parsed) return;

    // Capture the opener so focus returns there when the overlay closes
    // (a11y best practice for non-modal-Modal stacked dialogs).
    const active = openerEl ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    this.mappingOverlayOpenerEl = active;

    // Make the underlying wizard inert and hidden from assistive tech while the overlay is open.
    this.rootEl.inert = true;
    this.rootEl.setAttribute("aria-hidden", "true");

    const overlay = this.contentEl.createDiv({
      cls: "molbio-bulk-import-mapping-overlay",
      attr: { role: "dialog", "aria-modal": "true", "aria-label": "Adjust column mapping" },
    });
    this.mappingOverlayEl = overlay;

    const card = overlay.createDiv({
      cls: "molbio-bulk-import-mapping-card",
    });
    card.createEl("h3", {
      text: "Adjust column mapping",
      cls: "molbio-bulk-import-mapping-title",
    });
    card.createEl("p", {
      cls: "molbio-bulk-import-mapping-desc",
      text: "Choose an inventory field or custom frontmatter property for each source column. Leave unused columns set to Ignore.",
    });

    const headers = this.parsed.headers;
    const sampleRows = this.parsed.rows;
    const detectedAutomatically = detectColumnMapping(headers);
    const effective = mergeImportColumnMapping(detectedAutomatically, this.applicableMappingOverride(headers));
    const resolvedInitialCustom = resolveCustomImportColumns(
      headers,
      effective,
      this.applicableCustomColumns(headers),
    ).columns;
    const session = this.captureModalSession();

    // Keep all overlay edits in local draft state until the user explicitly applies them.
    const draftSelected = new Map<string, keyof ImportColumnMapping>();
    for (const field of MAPPABLE_FIELDS) {
      const header = effective[field.key];
      if (header && headers.includes(header)) draftSelected.set(header, field.key);
    }
    const draftCustom = new Map<string, { propertyKey: string; type: CustomImportValueType }>();
    for (const spec of resolvedInitialCustom) {
      if (!draftSelected.has(spec.header)) {
        draftCustom.set(spec.header, { propertyKey: spec.propertyKey, type: spec.type });
      }
    }
    let draftActivePresetId: string | null = this.activePresetId && this.savedMappings.some((item) => item.id === this.activePresetId)
      ? this.activePresetId
      : null;
    let draftSelectedPresetId: string | null = draftActivePresetId;
    let draftPresetModified = false;
    let draftResetToAuto = false;
    let draftUnknownKinds = this.unknownKindsAsOther;
    let draftPresetName = "";
    if (draftSelectedPresetId) {
      const existingPreset = this.savedMappings.find((item) => item.id === draftSelectedPresetId);
      if (existingPreset) draftPresetName = existingPreset.name;
    }

    const buildDraftOverrides = (): Partial<ImportColumnMapping> => {
      const overrides: Partial<ImportColumnMapping> = {};
      for (const option of MAPPABLE_FIELDS) overrides[option.key] = "";
      for (const [source, target] of draftSelected) overrides[target] = source;
      for (const option of MAPPABLE_FIELDS) {
        if (overrides[option.key] === "" && !detectedAutomatically[option.key]) {
          delete overrides[option.key];
        }
      }
      return overrides;
    };

    const buildDraftCustomColumns = (): CustomImportColumnSpec[] => {
      const out: CustomImportColumnSpec[] = [];
      for (const header of headers) {
        const entry = draftCustom.get(header);
        if (!entry) continue;
        out.push({
          header,
          propertyKey: entry.propertyKey.trim(),
          type: entry.type,
        });
      }
      return out;
    };

    const takenCustomKeysLower = (excludeHeader?: string): Set<string> => {
      const taken = new Set<string>();
      for (const [hdr, entry] of draftCustom) {
        if (hdr === excludeHeader) continue;
        const lower = entry.propertyKey.trim().toLowerCase();
        if (lower) taken.add(lower);
      }
      return taken;
    };

    let applyBtn: HTMLButtonElement | null = null;
    let savePresetBtn: HTMLButtonElement | null = null;
    let presetStatusEl: HTMLDivElement | null = null;
    let presetSelectEl: HTMLSelectElement | null = null;
    let matchBadgeEl: HTMLSpanElement | null = null;
    let toolsStatusEl: HTMLDivElement | null = null;
    let presetBusy = false;

    const showToolsStatus = (message: string): void => {
      if (!toolsStatusEl) return;
      toolsStatusEl.setText(message);
      toolsStatusEl.toggleClass("is-hidden", !message);
    };

    const updateSaveButtonLabel = (): void => {
      if (!savePresetBtn) return;
      const selectedPreset = draftSelectedPresetId
        ? this.savedMappings.find((item) => item.id === draftSelectedPresetId) ?? null
        : null;
      const matchesSelected = Boolean(
        selectedPreset && draftPresetName.trim().toLowerCase() === selectedPreset.name.toLowerCase(),
      );
      savePresetBtn.setText(matchesSelected ? "Update mapping" : "Save mapping");
    };

    const updatePresetSelectionIndicator = (): void => {
      const selectedPreset = draftSelectedPresetId
        ? this.savedMappings.find((item) => item.id === draftSelectedPresetId) ?? null
        : null;
      if (presetSelectEl) {
        for (const opt of Array.from(presetSelectEl.options)) {
          if (!opt.value) continue;
          const preset = this.savedMappings.find((item) => item.id === opt.value);
          if (!preset) continue;
          opt.textContent = draftPresetModified && selectedPreset?.id === preset.id
            ? `${preset.name} (Modified)`
            : preset.name;
        }
      }
      if (matchBadgeEl) {
        if (!selectedPreset) {
          matchBadgeEl.setText("");
          matchBadgeEl.addClass("is-hidden");
          matchBadgeEl.removeClass("is-modified");
        } else if (draftPresetModified) {
          matchBadgeEl.setText("Modified");
          matchBadgeEl.removeClass("is-hidden");
          matchBadgeEl.addClass("is-modified");
        } else {
          const applied = applySavedImportMapping(selectedPreset, headers);
          const totalCols = applied.matchedHeaders.length + applied.unmatchedHeaders.length;
          matchBadgeEl.setText(`${applied.matchedHeaders.length}/${totalCols} columns`);
          matchBadgeEl.removeClass("is-hidden");
          matchBadgeEl.removeClass("is-modified");
        }
      }
      updateSaveButtonLabel();
    };

    const markDraftPresetModified = (): void => {
      draftActivePresetId = null;
      if (draftSelectedPresetId) {
        draftPresetModified = true;
        updatePresetSelectionIndicator();
      }
    };

    interface CustomRowWidgets {
      wrap: HTMLDivElement;
      keyInput: HTMLInputElement | null;
      typeSelect: HTMLSelectElement | null;
      samplesEl: HTMLDivElement | null;
      errorEl: HTMLDivElement | null;
    }
    const selects = new Map<string, HTMLSelectElement>();
    const customWidgets = new Map<string, CustomRowWidgets>();

    const updateSamplesForRow = (header: string): void => {
      const widgets = customWidgets.get(header);
      const entry = draftCustom.get(header);
      if (!widgets?.samplesEl || !entry) return;
      const samples: string[] = [];
      for (const row of sampleRows) {
        const cell = pickCell(row, header);
        if (!cell) continue;
        samples.push(cell);
        if (samples.length >= 3) break;
      }
      widgets.samplesEl.empty();
      if (samples.length === 0) {
        widgets.samplesEl.createSpan({
          cls: "molbio-bulk-import-custom-sample-empty",
          text: "Samples: (all blank in loaded rows)",
        });
        return;
      }
      widgets.samplesEl.createSpan({
        cls: "molbio-bulk-import-custom-sample-label",
        text: "Samples: ",
      });
      samples.forEach((rawValue, idx) => {
        const check = parseCustomImportCell(rawValue, {
          header,
          propertyKey: entry.propertyKey.trim() || "property",
          type: entry.type,
        }, idx + 2);
        widgets.samplesEl?.createSpan({
          cls: `molbio-bulk-import-custom-sample-val${check.ok ? "" : " is-invalid"}`,
          text: check.ok && check.value !== undefined ? formatCustomPreviewValue(check.value) : `${rawValue} (invalid ${entry.type})`,
        });
      });
    };

    const validateAllCustomRows = (): { ok: boolean; firstError: string } => {
      const counts = new Map<string, number>();
      for (const entry of draftCustom.values()) {
        const lower = entry.propertyKey.trim().toLowerCase();
        if (lower) counts.set(lower, (counts.get(lower) ?? 0) + 1);
      }
      const overCap = draftCustom.size > MAX_CUSTOM_COLUMNS_PER_IMPORT;
      let firstError = overCap
        ? `At most ${MAX_CUSTOM_COLUMNS_PER_IMPORT} custom columns can be mapped per import.`
        : "";
      for (const [header, widgets] of customWidgets) {
        const entry = draftCustom.get(header);
        if (!entry || !widgets.errorEl || !widgets.keyInput) continue;
        const keyRaw = entry.propertyKey.trim();
        let rowError = "";
        const check = validateInventoryCustomPropertyKey(keyRaw);
        if (!check.ok) {
          rowError = check.reason;
        } else if ((counts.get(keyRaw.toLowerCase()) ?? 0) > 1) {
          rowError = `Duplicate custom property key "${keyRaw}". Choose a unique key.`;
        } else if (overCap) {
          rowError = `Too many custom columns (limit ${MAX_CUSTOM_COLUMNS_PER_IMPORT}).`;
        }
        widgets.keyInput.toggleClass("is-invalid", Boolean(rowError));
        widgets.errorEl.setText(rowError);
        widgets.errorEl.toggleClass("is-hidden", !rowError);
        if (rowError && !firstError) firstError = rowError;
      }
      const hasError = Boolean(firstError);
      this.setDisabledReason(applyBtn, hasError, firstError || "");
      if (!presetBusy) {
        this.setDisabledReason(savePresetBtn, hasError, firstError || "");
      }
      return { ok: !hasError, firstError };
    };

    const syncRowCustomEditor = (header: string): void => {
      const widgets = customWidgets.get(header);
      if (!widgets) return;
      const entry = draftCustom.get(header);
      widgets.wrap.empty();
      widgets.keyInput = null;
      widgets.typeSelect = null;
      widgets.samplesEl = null;
      widgets.errorEl = null;
      if (!entry) {
        widgets.wrap.addClass("is-hidden");
        return;
      }
      widgets.wrap.removeClass("is-hidden");
      const controls = widgets.wrap.createDiv({ cls: "molbio-bulk-import-custom-controls" });
      const keyInput = controls.createEl("input", {
        type: "text",
        cls: "molbio-bulk-import-custom-key",
        attr: {
          maxlength: "64",
          placeholder: "property-key",
          "aria-label": `Custom property key for ${header}`,
        },
      });
      keyInput.value = entry.propertyKey;
      const typeSelect = controls.createEl("select", {
        cls: "molbio-bulk-import-custom-type",
        attr: { "aria-label": `Value type for ${header}` },
      });
      for (const opt of CUSTOM_VALUE_TYPE_OPTIONS) {
        typeSelect.createEl("option", { text: opt.label, attr: { value: opt.value } });
      }
      typeSelect.value = entry.type;
      const samplesEl = widgets.wrap.createDiv({ cls: "molbio-bulk-import-custom-samples" });
      const errorEl = widgets.wrap.createDiv({
        cls: "molbio-bulk-import-custom-error is-hidden",
        attr: { role: "alert" },
      });
      widgets.keyInput = keyInput;
      widgets.typeSelect = typeSelect;
      widgets.samplesEl = samplesEl;
      widgets.errorEl = errorEl;

      keyInput.addEventListener("input", () => {
        const current = draftCustom.get(header);
        if (!current) return;
        current.propertyKey = keyInput.value;
        draftResetToAuto = false;
        markDraftPresetModified();
        validateAllCustomRows();
      });
      typeSelect.addEventListener("change", () => {
        const current = draftCustom.get(header);
        if (!current) return;
        current.type = typeSelect.value as CustomImportValueType;
        draftResetToAuto = false;
        markDraftPresetModified();
        updateSamplesForRow(header);
        validateAllCustomRows();
      });
      updateSamplesForRow(header);
    };

    const syncAllRowControls = (): void => {
      for (const header of headers) {
        const select = selects.get(header);
        if (!select) continue;
        if (draftSelected.has(header)) {
          select.value = draftSelected.get(header) ?? "";
        } else if (draftCustom.has(header)) {
          select.value = CUSTOM_MAPPING_SENTINEL;
        } else {
          select.value = "";
        }
        syncRowCustomEditor(header);
      }
      validateAllCustomRows();
    };

    // Saved mappings bar (rendered only when a plugin settings store is available).
    const presetsBar = this.plugin
      ? card.createDiv({ cls: "molbio-bulk-import-presets-bar" })
      : null;

    const showPresetStatus = (message: string, isError = false): void => {
      if (!presetStatusEl) return;
      presetStatusEl.setText(message);
      presetStatusEl.toggleClass("is-error", isError);
      presetStatusEl.toggleClass("is-hidden", !message);
    };

    const renderPresetsBar = (): void => {
      if (!presetsBar || !this.plugin) return;
      presetsBar.empty();
      savePresetBtn = null;
      presetStatusEl = null;
      presetSelectEl = null;
      matchBadgeEl = null;

      if (this.savedMappings.length > 0) {
        const selectRow = presetsBar.createDiv({ cls: "molbio-bulk-import-presets-row" });
        const presetSelect = selectRow.createEl("select", {
          cls: "molbio-bulk-import-preset-select",
          attr: { "aria-label": "Saved column mappings" },
        });
        presetSelectEl = presetSelect;
        presetSelect.createEl("option", { text: "Saved mappings…", attr: { value: "" } });
        for (const preset of this.savedMappings) {
          presetSelect.createEl("option", { text: preset.name, attr: { value: preset.id } });
        }
        const selectedPreset = draftSelectedPresetId
          ? this.savedMappings.find((item) => item.id === draftSelectedPresetId) ?? null
          : null;
        if (!selectedPreset) {
          draftSelectedPresetId = null;
          draftActivePresetId = null;
          draftPresetModified = false;
        }
        presetSelect.value = selectedPreset ? selectedPreset.id : "";

        const matchBadge = selectRow.createSpan({
          cls: `molbio-bulk-import-preset-badge${selectedPreset ? "" : " is-hidden"}`,
        });
        matchBadgeEl = matchBadge;

        const deleteBtn = selectRow.createEl("button", {
          text: "Delete",
          cls: "molbio-bulk-import-cancel molbio-bulk-import-preset-delete",
          attr: { type: "button", "aria-label": "Delete selected saved mapping" },
        });
        this.setDisabledReason(deleteBtn, !selectedPreset, "Select a saved mapping to delete");

        presetSelect.addEventListener("change", () => {
          const picked = this.savedMappings.find((item) => item.id === presetSelect.value) ?? null;
          draftActivePresetId = picked ? picked.id : null;
          draftSelectedPresetId = picked ? picked.id : null;
          draftPresetModified = false;
          draftResetToAuto = false;
          this.setDisabledReason(deleteBtn, !picked, "Select a saved mapping to delete");
          if (!picked) {
            updatePresetSelectionIndicator();
            return;
          }
          draftPresetName = picked.name;
          const nameInputEl = presetsBar.querySelector<HTMLInputElement>(".molbio-bulk-import-preset-name");
          if (nameInputEl) nameInputEl.value = picked.name;
          const applied = applySavedImportMapping(picked, headers);
          const merged = mergeImportColumnMapping(detectedAutomatically, applied.mappingOverride);
          draftSelected.clear();
          for (const field of MAPPABLE_FIELDS) {
            const header = merged[field.key];
            if (header && headers.includes(header)) draftSelected.set(header, field.key);
          }
          draftCustom.clear();
          for (const spec of applied.customColumns) {
            if (!draftSelected.has(spec.header) && headers.includes(spec.header)) {
              draftCustom.set(spec.header, {
                propertyKey: spec.propertyKey,
                type: spec.type ?? "text",
              });
            }
          }
          if (typeof picked.unknownKindsAsOther === "boolean") {
            draftUnknownKinds = picked.unknownKindsAsOther;
          }
          syncAllRowControls();
          updatePresetSelectionIndicator();
          showPresetStatus("");
          showToolsStatus("");
        });

        deleteBtn.addEventListener("click", () => {
          const targetId = presetSelect.value;
          if (!targetId || !this.plugin || presetBusy) return;
          const nextSaved = this.savedMappings.filter((item) => item.id !== targetId);
          presetBusy = true;
          this.setDisabledReason(deleteBtn, true, "Deleting saved mapping…");
          void this.persistSavedMappings(nextSaved).then(
            () => {
              presetBusy = false;
              if (draftActivePresetId === targetId) draftActivePresetId = null;
              if (draftSelectedPresetId === targetId) {
                draftSelectedPresetId = null;
                draftPresetModified = false;
              }
              if (this.activePresetId === targetId) this.activePresetId = null;
              if (this.mappingOverlayEl && this.isModalSessionCurrent(session)) {
                renderPresetsBar();
                showPresetStatus("Deleted saved mapping.");
                validateAllCustomRows();
              }
            },
            (err) => {
              presetBusy = false;
              if (this.mappingOverlayEl && this.isModalSessionCurrent(session)) {
                renderPresetsBar();
                showPresetStatus(
                  `Could not delete saved mapping: ${err instanceof Error ? err.message : String(err)}`,
                  true,
                );
                validateAllCustomRows();
              }
              notify.error("Delete saved import mapping", err);
            },
          );
        });
      }

      const saveRow = presetsBar.createDiv({ cls: "molbio-bulk-import-presets-save-row" });
      const nameInput = saveRow.createEl("input", {
        type: "text",
        cls: "molbio-bulk-import-preset-name",
        attr: {
          maxlength: String(MAX_IMPORT_MAPPING_NAME_LENGTH),
          placeholder: "Save mapping as…",
          "aria-label": "Mapping name",
        },
      });
      nameInput.value = draftPresetName;
      nameInput.addEventListener("input", () => {
        draftPresetName = nameInput.value;
        updateSaveButtonLabel();
      });
      savePresetBtn = saveRow.createEl("button", {
        text: "Save mapping",
        cls: "molbio-bulk-import-cancel molbio-bulk-import-preset-save",
        attr: { type: "button" },
      });
      presetStatusEl = presetsBar.createDiv({
        cls: "molbio-bulk-import-preset-status is-hidden",
        attr: { role: "alert" },
      });
      updatePresetSelectionIndicator();

      savePresetBtn.addEventListener("click", () => {
        if (!this.plugin || presetBusy) return;
        const validation = validateAllCustomRows();
        if (!validation.ok) {
          showPresetStatus(validation.firstError, true);
          return;
        }
        const trimmedName = nameInput.value.trim().slice(0, MAX_IMPORT_MAPPING_NAME_LENGTH);
        if (!trimmedName) {
          showPresetStatus("Enter a name before saving this column mapping.", true);
          nameInput.focus();
          return;
        }
        const existingIndex = this.savedMappings.findIndex(
          (item) => item.name.toLowerCase() === trimmedName.toLowerCase(),
        );
        const existing = existingIndex >= 0 ? this.savedMappings[existingIndex] : null;
        if (existing && existing.id !== draftSelectedPresetId) {
          showPresetStatus(
            `A saved mapping named "${existing.name}" already exists. Choose a different name, or select "${existing.name}" first to update it.`,
            true,
          );
          nameInput.focus();
          return;
        }
        if (existingIndex < 0 && this.savedMappings.length >= MAX_SAVED_IMPORT_MAPPINGS) {
          showPresetStatus(`You can save at most ${MAX_SAVED_IMPORT_MAPPINGS} mappings. Delete one first.`, true);
          return;
        }
        const nowMs = Date.now();
        const customCols = buildDraftCustomColumns();
        const nextRecord: SavedInventoryImportMapping = {
          id: existing?.id ?? createInventoryOperationId("import-mapping"),
          name: trimmedName,
          mapping: buildDraftOverrides(),
          ...(customCols.length > 0 ? { customColumns: customCols } : {}),
          unknownKindsAsOther: draftUnknownKinds,
          version: 1,
          createdAt: existing?.createdAt ?? nowMs,
          updatedAt: nowMs,
        };
        const updatedList = existingIndex >= 0
          ? this.savedMappings.map((item, i) => (i === existingIndex ? nextRecord : item))
          : [...this.savedMappings, nextRecord];
        const sanitized = sanitizeSavedInventoryImportMappings(updatedList);
        presetBusy = true;
        this.setDisabledReason(savePresetBtn, true, "Saving mapping…");
        void this.persistSavedMappings(sanitized).then(
          () => {
            presetBusy = false;
            draftActivePresetId = nextRecord.id;
            draftSelectedPresetId = nextRecord.id;
            draftPresetModified = false;
            draftPresetName = nextRecord.name;
            if (this.mappingOverlayEl && this.isModalSessionCurrent(session)) {
              renderPresetsBar();
              showPresetStatus(existing ? `Updated "${nextRecord.name}".` : `Saved "${nextRecord.name}".`);
              validateAllCustomRows();
            }
            this.announce(existing ? `Updated column mapping ${nextRecord.name}.` : `Saved column mapping ${nextRecord.name}.`);
          },
          (err) => {
            presetBusy = false;
            if (this.mappingOverlayEl && this.isModalSessionCurrent(session)) {
              renderPresetsBar();
              showPresetStatus(
                `Could not save mapping: ${err instanceof Error ? err.message : String(err)}`,
                true,
              );
              validateAllCustomRows();
            }
            notify.error("Save import mapping", err);
          },
        );
      });
    };

    renderPresetsBar();
    this.onSavedMappingsChanged = () => {
      if (!this.mappingOverlayEl || presetBusy) return;
      renderPresetsBar();
      validateAllCustomRows();
    };

    const vaultKeys = this.discoverVaultCustomPropertyKeys();

    const toolsRow = card.createDiv({ cls: "molbio-bulk-import-mapping-tools" });
    const mapUnmappedBtn = toolsRow.createEl("button", {
      text: "Map unmapped as custom",
      cls: "molbio-bulk-import-cancel molbio-bulk-import-map-unmapped",
      attr: { type: "button" },
    });
    toolsStatusEl = card.createDiv({
      cls: "molbio-bulk-import-mapping-tools-status is-hidden",
      attr: { role: "status", "aria-live": "polite" },
    });
    mapUnmappedBtn.addEventListener("click", () => {
      const taken = takenCustomKeysLower();
      let added = 0;
      let skippedByCap = 0;
      for (const header of headers) {
        if (!header.trim() || isPrivacyImportHeader(header)) continue;
        if (draftSelected.has(header) || draftCustom.has(header)) continue;
        if (draftCustom.size >= MAX_CUSTOM_COLUMNS_PER_IMPORT) {
          skippedByCap += 1;
          continue;
        }
        const suggested = suggestCustomPropertyKeyPreferringVault(header, vaultKeys, taken);
        taken.add(suggested.toLowerCase());
        draftCustom.set(header, { propertyKey: suggested, type: "text" });
        const sel = selects.get(header);
        if (sel) sel.value = CUSTOM_MAPPING_SENTINEL;
        syncRowCustomEditor(header);
        added += 1;
      }
      if (added > 0) {
        draftResetToAuto = false;
        markDraftPresetModified();
        validateAllCustomRows();
      }
      if (skippedByCap > 0) {
        const notice = added > 0
          ? `Mapped ${added} ${added === 1 ? "column" : "columns"} as custom; ${skippedByCap} ${skippedByCap === 1 ? "column remains" : "columns remain"} ignored due to the ${MAX_CUSTOM_COLUMNS_PER_IMPORT}-column limit.`
          : `All ${MAX_CUSTOM_COLUMNS_PER_IMPORT} custom column slots are in use; ${skippedByCap} unmapped ${skippedByCap === 1 ? "column remains" : "columns remain"} ignored.`;
        showToolsStatus(notice);
        this.announce(notice);
      } else if (added > 0) {
        const notice = `Mapped ${added} unmapped ${added === 1 ? "column" : "columns"} as custom properties.`;
        showToolsStatus(notice);
        this.announce(notice);
      }
    });

    const grid = card.createDiv({ cls: "molbio-bulk-import-mapping-grid" });

    for (const [index, header] of headers.entries()) {
      const row = grid.createDiv({ cls: "molbio-bulk-import-mapping-row" });
      const label = row.createEl("label", {
        cls: "molbio-bulk-import-mapping-label",
        text: header,
      });
      const select = row.createEl("select", {
        cls: "molbio-bulk-import-mapping-select",
      });
      const labelId = `molbio-bulk-import-map-source-${index}`;
      label.setAttribute("for", labelId);
      select.id = labelId;
      select.createEl("option", {
        text: "Ignore column",
        attr: { value: "" },
      });
      for (const field of MAPPABLE_FIELDS) {
        select.createEl("option", {
          text: field.required ? `${field.label} *` : field.label,
          attr: { value: field.key },
        });
      }
      select.createEl("option", {
        text: "Custom property…",
        attr: { value: CUSTOM_MAPPING_SENTINEL },
      });
      if (vaultKeys.length > 0) {
        const group = select.createEl("optgroup", { attr: { label: "Existing custom properties" } });
        for (const existingKey of vaultKeys) {
          group.createEl("option", {
            text: existingKey,
            attr: { value: `${CUSTOM_EXISTING_PREFIX}${existingKey}` },
          });
        }
      }
      const customWrap = row.createDiv({ cls: "molbio-bulk-import-custom-wrap is-hidden" });
      customWidgets.set(header, {
        wrap: customWrap,
        keyInput: null,
        typeSelect: null,
        samplesEl: null,
        errorEl: null,
      });

      if (draftSelected.has(header)) {
        select.value = draftSelected.get(header) ?? "";
      } else if (draftCustom.has(header)) {
        select.value = CUSTOM_MAPPING_SENTINEL;
        syncRowCustomEditor(header);
      } else {
        select.value = "";
      }
      selects.set(header, select);

      select.addEventListener("change", () => {
        const rawValue = select.value;
        draftResetToAuto = false;
        markDraftPresetModified();
        if (rawValue === CUSTOM_MAPPING_SENTINEL || rawValue.startsWith(CUSTOM_EXISTING_PREFIX)) {
          draftSelected.delete(header);
          const chosenExisting = rawValue.startsWith(CUSTOM_EXISTING_PREFIX)
            ? rawValue.slice(CUSTOM_EXISTING_PREFIX.length)
            : null;
          const prev = draftCustom.get(header);
          const propertyKey = chosenExisting
            ?? prev?.propertyKey
            ?? suggestCustomPropertyKeyPreferringVault(header, vaultKeys, takenCustomKeysLower(header));
          draftCustom.set(header, { propertyKey, type: prev?.type ?? "text" });
          select.value = CUSTOM_MAPPING_SENTINEL;
          syncRowCustomEditor(header);
          validateAllCustomRows();
          return;
        }
        const field = rawValue as keyof ImportColumnMapping | "";
        draftSelected.delete(header);
        draftCustom.delete(header);
        syncRowCustomEditor(header);
        if (field) {
          for (const [otherHeader, otherField] of draftSelected) {
            if (otherField !== field) continue;
            draftSelected.delete(otherHeader);
            const otherSelect = selects.get(otherHeader);
            if (otherSelect) otherSelect.value = "";
          }
          draftSelected.set(header, field);
        }
        validateAllCustomRows();
      });
    }

    const actions = card.createDiv({ cls: "molbio-bulk-import-mapping-actions" });
    const resetBtn = actions.createEl("button", {
      text: "Reset to auto",
      cls: "molbio-bulk-import-cancel",
      attr: { type: "button" },
    });
    resetBtn.addEventListener("click", () => {
      draftSelected.clear();
      for (const field of MAPPABLE_FIELDS) {
        const header = detectedAutomatically[field.key];
        if (header && headers.includes(header)) draftSelected.set(header, field.key);
      }
      draftCustom.clear();
      draftActivePresetId = null;
      draftSelectedPresetId = null;
      draftPresetModified = false;
      draftResetToAuto = true;
      syncAllRowControls();
      renderPresetsBar();
      showToolsStatus("Reset draft to auto-detected columns. Click Apply mapping to update the preview.");
      this.announce("Reset column mapping draft to auto-detected columns.");
    });

    const cancelOverlayBtn = actions.createEl("button", {
      text: "Cancel",
      cls: "molbio-bulk-import-cancel",
      attr: { type: "button" },
    });
    cancelOverlayBtn.addEventListener("click", () => this.closeMappingOverlay());

    applyBtn = createActionButton(actions, {
      text: "Apply mapping",
      cta: true,
      onClick: viewAction("Apply column mapping", async () => {
        const validation = validateAllCustomRows();
        if (!validation.ok) return;
        if (draftResetToAuto) {
          this.mappingOverride = {};
          this.mappingOverrideHeaders = null;
        } else {
          this.mappingOverride = buildDraftOverrides();
          this.mappingOverrideHeaders = [...headers];
        }
        this.customColumns = buildDraftCustomColumns();
        this.activePresetId = draftActivePresetId;
        this.unknownKindsAsOther = draftUnknownKinds;
        this.saveImportDraft();
        this.closeMappingOverlay();
        // Re-merge: detected ∪ override.
        if (this.parsed) {
          this.mapping = mergeImportColumnMapping(
            detectColumnMapping(this.parsed.headers),
            this.applicableMappingOverride(this.parsed.headers),
          );
        }
        if (!await this.buildPreviewRows() || !this.isModalSessionCurrent(session) || this.stage !== 2) return;
        this.renderActiveStage();
        this.focusStageHeading();
        this.announce("Column mapping updated.");
      }),
    });

    validateAllCustomRows();

    // Click outside the card closes the overlay without committing draft edits.
    overlay.addEventListener("click", (ev) => {
      if (ev.target === overlay) this.closeMappingOverlay();
    });
    // Esc closes the overlay, Tab / Shift+Tab wrap bidirectionally inside it,
    // and Mod+Enter is blocked from triggering the underlying wizard stage.
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        this.closeMappingOverlay();
        return;
      }
      if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        return;
      }
      if (ev.key === "Tab" && this.mappingOverlayEl) {
        const focusables = getOverlayFocusables(this.mappingOverlayEl);
        if (focusables.length === 0) {
          ev.preventDefault();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        if (ev.shiftKey) {
          if (!activeEl || activeEl === first || !this.mappingOverlayEl.contains(activeEl)) {
            ev.preventDefault();
            ev.stopImmediatePropagation();
            last.focus();
          }
        } else if (!activeEl || activeEl === last || !this.mappingOverlayEl.contains(activeEl)) {
          ev.preventDefault();
          ev.stopImmediatePropagation();
          first.focus();
        }
      }
    };
    this.mappingOverlayKeyHandler = onKey;
    window.addEventListener("keydown", onKey, true);

    // Focusin guard. When focus drifts to anything outside the overlay card
    // bounce it back to the first enabled focusable inside the card.
    const focusGuard = (ev: FocusEvent) => {
      const target = ev.target instanceof HTMLElement ? ev.target : null;
      if (!target) return;
      if (!this.mappingOverlayEl) return;
      if (this.mappingOverlayEl.contains(target)) return;
      const focusables = getOverlayFocusables(this.mappingOverlayEl);
      const first = focusables[0] ?? this.mappingOverlayEl;
      ev.stopPropagation();
      try { first.focus(); } catch { /* no-op */ }
    };
    this.mappingOverlayFocusGuard = focusGuard;
    document.addEventListener("focusin", focusGuard, true);

    // Initial focus: caller can request a specific field (e.g. "name"
    // when arriving from the no-name-column banner).
    // When that target isn't mapped yet, prefer the first unmapped column's
    // select, then fall back to the first column select overall.
    let initialFocusEl: HTMLSelectElement | null = null;
    if (initialFocusKey) {
      const source = [...draftSelected].find(([, field]) => field === initialFocusKey)?.[0];
      initialFocusEl = source
        ? selects.get(source) ?? null
        : Array.from(selects.values()).find((select) => !select.value) ?? null;
    }
    if (!initialFocusEl) {
      initialFocusEl = selects.get(headers[0]) ?? card.querySelector<HTMLSelectElement>(".molbio-bulk-import-mapping-select");
    }
    initialFocusEl?.focus();
  }

  private closeMappingOverlay(restoreFocus = true): void {
    if (this.mappingOverlayKeyHandler) {
      window.removeEventListener("keydown", this.mappingOverlayKeyHandler, true);
      this.mappingOverlayKeyHandler = null;
    }
    // Tear down the focusin guard alongside the keydown
    // handler so we don't leak global listeners on overlay close.
    if (this.mappingOverlayFocusGuard) {
      document.removeEventListener("focusin", this.mappingOverlayFocusGuard, true);
      this.mappingOverlayFocusGuard = null;
    }
    this.onSavedMappingsChanged = null;
    const overlay = this.mappingOverlayEl;
    this.mappingOverlayEl = null;
    overlay?.remove();
    if (this.rootEl) {
      this.rootEl.inert = false;
      this.rootEl.removeAttribute("aria-hidden");
    }
    const opener = this.mappingOverlayOpenerEl;
    this.mappingOverlayOpenerEl = null;
    if (!restoreFocus) return;
    // Restore focus to the trigger element — without this, screen
    // reader users land at the top of the modal after dismissing.
    const target = opener && opener.isConnected && document.contains(opener)
      ? opener
      : this.rootEl?.querySelector<HTMLElement>(".molbio-bulk-import-mapping-link") ?? null;
    if (target) {
      try {
        target.focus();
      } catch {
        /* no-op */
      }
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Run the import
  // ──────────────────────────────────────────────────────────────────────

  private async runImport(): Promise<void> {
    if (this.mappingOverlayEl) return;
    const modalSession = this.captureModalSession();
    if (!this.isModalSessionCurrent(modalSession)) return;
    if (!this.parsed) return;
    if (!this.importBtn) return;
    if (this.importController) return;
    const approved = this.approvedInput;
    if (
      !approved
      || approved.generation !== this.pasteGeneration
      || approved.text !== this.pasteText
      || this.stage !== 2
    ) {
      // A late file read or an external caller must never turn a preview of
      // one byte sequence into an import of another. Return to the paste
      // stage and require an explicit new Preview approval.
      notify.warn("Preview expired because the input changed. Preview the current CSV again before importing.");
      this.announce("Preview expired because the input changed. Preview the current CSV again before importing.");
      this.goToStage(1);
      return;
    }
    const rowsRemaining = this.parsed.rows.filter((row) => !this.committedImportRows.has(row.rowNumber));
    const pendingBacklinks = this.pendingImportBacklinkCount();
    if (rowsRemaining.length === 0 && pendingBacklinks === 0) {
      this.clearBatchDraft();
      this.setPasteText("");
      this.parsed = null;
      notify.ok("This import was already completed.");
      this.goToStage(1);
      return;
    }
    const previousLabel = this.importBtn.textContent ?? "Import all valid rows →";
    this.setDisabledReason(this.importBtn, true, "Importing…");
    this.importBtn.setText("Importing…");

    // Clear any prior failure region — the new attempt
    // either succeeds (we move to stage 3) or fails again and we re-render it.
    this.lastImportError = null;

    // Reset any undo state from a prior batch so the
    // freshly-opened stage 3 starts in the "Undo this batch" idle state.
    this.undoState = "idle";
    this.undoneCount = 0;
    this.undoTotalAttempted = 0;
    this.undonePaths = new Set();

    // Spinner overlay anchored under the wizard root so users with 100+
    // rows see a clear "we're working" affordance instead of a frozen
    // button. Debounced 150ms — sub-debounce imports never insert DOM.
    const okCount = this.previewRows.filter((r) => r.status === "ok").length;
    const progress = okCount === 0 && pendingBacklinks > 0
      ? "Finishing stock links"
      : `Importing ${okCount} ${okCount === 1 ? "item" : "items"}`;
    const loader = showLoadingOverlay(this.rootEl, { text: `${progress}\u2026` });
    this.announce(`${progress}. Please wait.`);

    // Create an AbortController for this import run. onClose aborts it
    // when the user closes the modal. For large batches we also surface a
    // Cancel button so the user can stop without closing the modal.
    const controller = new AbortController();
    this.importController = controller;
    // Keep Escape, Back, and mapping controls tied to the submitted batch until
    // the writer settles. The modal close button still cancels at a row boundary.
    const submittedStage = this.stageEl;
    if (submittedStage) submittedStage.inert = true;
    const { signal } = controller;
    const lifecycleGeneration = this.modalLifecycleGeneration;
    const isCurrentRun = () => (
      this.importController === controller
      && this.modalLifecycleGeneration === lifecycleGeneration
      && this.isModalSessionCurrent(modalSession)
    );

    let cancelBtn: HTMLButtonElement | null = null;
    if (okCount > 50) {
      cancelBtn = this.rootEl.createEl("button", {
        cls: "molbio-bulk-import-cancel-import-btn",
        text: "Cancel import",
        attr: { type: "button" },
      });
      cancelBtn.addEventListener("click", () => {
        controller.abort();
      });
    }

    let flushRunProgress: (() => void) | null = null;
    try {
      const importNow = this.csvLoadedAt ?? Date.now();
      if (!this.importBatchId) this.importBatchId = createInventoryOperationId("inventory-import");
      const importBatchId = this.importBatchId;
      const approvedMapping = this.applicableMappingOverride(this.parsed.headers);
      const approvedCustomColumns = this.applicableCustomColumns(this.parsed.headers);
      const reviewedPlan = this.reviewedImport;
      if (!reviewedPlan) throw new Error("Preview the CSV again before importing.");
      for (const entry of reviewedPlan.rows) {
        this.importRowIds[entry.rowNumber] = entry.id;
      }
      this.saveImportDraft(approved.text, true, approvedMapping, importBatchId, importNow, undefined, approvedCustomColumns);
      const runRowIds = { ...this.importRowIds };
      const completedBeforeRun = new Set(this.committedImportRows);
      const runCommittedRows = new Set(completedBeforeRun);
      const runCommittedRowPaths = { ...this.committedImportRowPaths };
      const runCompletedBacklinkRows = new Set(this.completedImportBacklinkRows);
      let lastProgressSaveAt = 0;
      let progressDirty = false;
      const saveRunProgress = (force = false): void => {
        const nowMs = Date.now();
        if (!force && nowMs - lastProgressSaveAt < DRAFT_CHECKPOINT_INTERVAL_MS) {
          progressDirty = true;
          return;
        }
        progressDirty = false;
        lastProgressSaveAt = nowMs;
        this.saveImportDraft(
          approved.text,
          true,
          approvedMapping,
          importBatchId,
          importNow,
          {
            rowIds: runRowIds,
            committedRows: [...runCommittedRows],
            committedRowPaths: runCommittedRowPaths,
            completedBacklinkRows: [...runCompletedBacklinkRows],
          },
          approvedCustomColumns,
        );
      };
      flushRunProgress = () => {
        if (progressDirty) saveRunProgress(true);
      };
      // Thread the CSV-load timestamp + default
      // skip-on-conflict policy through to the engine so any file the
      // user hand-edited between CSV load and Import is skipped with a
      // structured entry in `report.conflicts[]` rather than silently
      // overwritten.
      const report = await bulkImport(approved.text, this.app, {
        reviewedPlan,
        worksheetErrors: this.source.errors,
        mapping: approvedMapping,
        ...(approvedCustomColumns.length > 0 ? { customColumns: approvedCustomColumns } : {}),
        dryRun: false,
        signal,
        now: importNow,
        rowIds: runRowIds,
        batchId: importBatchId,
        unknownKindsAsOther: this.unknownKindsAsOther,
        completedRows: [...completedBeforeRun],
        completedBacklinkRows: [...runCompletedBacklinkRows],
        committedRowPaths: runCommittedRowPaths,
        clearFieldsByRow: Object.fromEntries(this.previewRows
          .filter((preview) => preview.clearFields.length > 0)
          .map((preview) => [preview.row.rowNumber, preview.clearFields])),
        onRowCommitted: (entry) => {
          runRowIds[entry.rowNumber] = entry.id;
          runCommittedRows.add(entry.rowNumber);
          runCommittedRowPaths[entry.rowNumber] = entry.path;
          if (isCurrentRun()) {
            this.importRowIds[entry.rowNumber] = entry.id;
            this.committedImportRows.add(entry.rowNumber);
            this.committedImportRowPaths[entry.rowNumber] = entry.path;
          }
          saveRunProgress();
        },
        onBacklinkRowsCommitted: (rows) => {
          for (const rowNumber of rows) runCompletedBacklinkRows.add(rowNumber);
          if (isCurrentRun()) {
            for (const rowNumber of rows) this.completedImportBacklinkRows.add(rowNumber);
          }
          saveRunProgress();
        },
        csvLoadedAt: this.csvLoadedAt ?? undefined,
        onConflict: "skip",
        // The engine verifies the same SHA-256 used for the approved
        // Preview snapshot, protecting the preview/import boundary even if
        // a caller mutates modal state between awaits.
        approvedInputSha256: approved.sha256,
      });
      if (!isCurrentRun()) return;
      report.total = rowsRemaining.length;
      this.lastReport = report;
      this.stage3VisibleLimits = {
        created: STAGE3_PAGE_SIZE,
        conflicts: STAGE3_PAGE_SIZE,
        skipped: STAGE3_PAGE_SIZE,
        errors: STAGE3_PAGE_SIZE,
        warnings: STAGE3_PAGE_SIZE,
      };
      this.goToStage(3);
    } catch (err) {
      if (!isCurrentRun()) return;
      // Preserve the full error (message + stack) so
      // the inline error region's "Show details" button can copy the stack
      // to clipboard and log to console. The Notice copy hints at the inline
      // affordances available on stage 2.
      const errObj = err instanceof Error ? err : new Error(String(err));
      const msg = errObj.message;
      const stack = errObj.stack || `${errObj.name}: ${msg}`;
      this.lastImportError = { message: msg, stack };
      notify.warn(
        `Import failed (showed ${okCount} ${okCount === 1 ? "row" : "rows"}). Review the error details — Show details copies the stack, and Retry re-runs the import.`,
      );
      this.announce(
        `Bulk import failed: ${msg}. Use Show details or Retry to continue.`,
      );
      this.setDisabledReason(this.importBtn, false, "");
      this.importBtn.setText(previousLabel);
      // Re-render so the inline error region appears right above the
      // actions row without forcing the user to click anywhere first.
      this.renderActiveStage();
    } finally {
      flushRunProgress?.();
      cancelBtn?.remove();
      if (submittedStage) submittedStage.inert = false;
      loader.hide();
      if (this.importController === controller) {
        this.importController = null;
      }
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Stage 3 — result
  // ──────────────────────────────────────────────────────────────────────

  private renderStage3(): void {
    if (!this.stageEl) return;
    const report = this.lastReport;
    const wrap = this.stageEl.createDiv({ cls: "molbio-bulk-import-stage3" });

    if (!report) {
      wrap.createEl("p", { text: "No import report available." });
      return;
    }

    // Three result modes for honest copy + accurate iconography:
    //   - all imported (success): green check
    //   - some imported (partial): amber list-checks
    //   - none imported (failure): red x-circle so the visual reads "stop, fix"
    const pendingBacklinks = this.pendingImportBacklinkCount();
    const backlinksOnly = report.total === 0 && this.committedImportRows.size > 0;
    const allOk = backlinksOnly ? report.commitStatus === "committed"
      : pendingBacklinks === 0 && report.created.length === report.total && report.total > 0;
    const noneCreated = report.created.length === 0 && !allOk;
    const summaryMode = allOk ? "is-ok" : noneCreated ? "is-error" : "is-mixed";

    const head = wrap.createDiv({ cls: "molbio-bulk-import-result-head" });
    // After a successful undo, switch the summary icon
    // to "circle-slash" so the result panel visually reads "this batch is
    // gone now" rather than the original success / mixed iconography.
    const undoneAll = this.undoState === "done" && this.undoneCount > 0;
    const summaryIcon = head.createDiv({
      cls: `molbio-bulk-import-result-icon ${undoneAll ? "is-undone" : summaryMode}`,
      attr: { "aria-hidden": "true" },
    });
    setIcon(
      summaryIcon,
      undoneAll
        ? "circle-slash"
        : allOk
          ? "check-circle"
          : noneCreated
            ? "x-circle"
            : "list-checks",
    );

    head.createEl("h3", {
      text: this.undoState === "done" && this.undoneCount > 0
        ? `Undid ${this.undoneCount} of ${report.created.length} ${report.created.length === 1 ? "item" : "items"}`
        : backlinksOnly
        ? allOk ? "Stock links finished" : "Stock links still need attention"
        : noneCreated
        ? `No items imported (${report.total} attempted)`
        : `Imported ${report.created.length} of ${report.total} ${
            report.total === 1 ? "item" : "items"
          }`,
      cls: "molbio-bulk-import-result-title",
    });
    // tailor the subtitle based on the dominant skip-reason family.
    let noneCreatedSubtitle =
      "Every row failed validation. Adjust the column mapping or fix the source data and try again — no notes were created.";
    if (noneCreated && report.skipped.length > 0) {
      const allCollision = report.skipped.every((s) => s.reason.startsWith("id-collision"));
      const allDuplicate = report.skipped.every((s) => s.reason.startsWith("duplicate-id-in-import"));
      if (allCollision) {
        noneCreatedSubtitle =
          `All ${report.skipped.length} ` +
          `${report.skipped.length === 1 ? "row matches" : "rows match"} existing inventory notes — bulk import skips existing IDs. ` +
          "Update those items in Inventory, delete the existing notes, or change the IDs in your source data.";
      } else if (allDuplicate) {
        noneCreatedSubtitle =
          "Multiple rows share the same id. Make ids unique in your source data.";
      }
    }
    head.createEl("p", {
      text: backlinksOnly || pendingBacklinks > 0
        ? "The stock notes are saved."
        : noneCreated
        ? noneCreatedSubtitle
        : "New notes are stored in your \"Inventory\" folder. Click any name in the Created list to open it.",
      cls: "molbio-bulk-import-result-subtitle",
    });

    // Created list (auto-expanded if anything was created)
    if (report.created.length > 0) {
      const section = wrap.createDiv({
        cls: "molbio-bulk-import-result-section",
      });
      // When the undo flow has run, soften the section
      // title so the user reads "(N undone of M created)" rather than just
      // "(M)" — keeps the original count visible without the post-undo
      // stale-feeling.
      const undoneInThisSection = report.created.filter((c) =>
        this.undonePaths.has(c.path),
      ).length;
      const titleText =
        undoneInThisSection > 0
          ? `Created (${report.created.length}) — ${undoneInThisSection} undone`
          : `Created (${report.created.length})`;
      const heading = section.createEl("h4", {
        cls: "molbio-bulk-import-result-section-title",
        text: titleText,
      });
      void heading;
      const list = section.createEl("ul", {
        cls: "molbio-bulk-import-result-list",
      });
      const visibleCreated = report.created.slice(0, this.stage3VisibleLimits.created);
      for (const created of visibleCreated) {
        const isUndone = this.undonePaths.has(created.path);
        const li = list.createEl("li", {
          cls: isUndone
            ? "molbio-bulk-import-result-li is-undone"
            : "molbio-bulk-import-result-li",
        });
        const link = li.createEl("a", {
          cls: "molbio-bulk-import-result-link",
          text: `${created.name} (${created.id})`,
          attr: {
            href: "#",
            ...(isUndone
              ? { "aria-label": `${created.name} (${created.id}) — deleted by undo`, tabindex: "-1" }
              : {}),
          },
        });
        link.addEventListener("click", (ev) => {
          ev.preventDefault();
          // Don't try to open a file we just deleted — friendlier than the
          // generic "File not found" Notice from openCreatedNote.
          if (isUndone) {
            notify.warn("This note was deleted by Undo this batch.");
            return;
          }
          this.openCreatedNote(created.path);
        });
        li.createSpan({
          cls: "molbio-bulk-import-result-path",
          text: ` — ${created.path}`,
        });
        if (isUndone) {
          li.createSpan({
            cls: "molbio-bulk-import-result-undone-badge",
            text: " (deleted)",
            attr: { "aria-hidden": "true" },
          });
        }
      }
      this.appendStage3ShowMore(section, report.created.length, "created");
    }

    // Conflicts list (file edited since CSV load). Surfaces
    // ABOVE the generic skipped list so users see the "your edits were
    // protected" story before the catch-all skip enumeration. Auto-expanded
    // when present so the user doesn't have to discover it.
    if (report.conflicts && report.conflicts.length > 0) {
      const section = wrap.createDiv({
        cls: "molbio-bulk-import-result-section",
      });
      const details = section.createEl("details", {
        cls: "molbio-bulk-import-result-details",
        attr: { open: "true" },
      });
      const conflictTitle = details.createEl("summary", {
        cls: "molbio-bulk-import-result-section-title is-warn",
      });
      conflictTitle.setText(
        "Conflicts (" + report.conflicts.length + ") — files edited since CSV load",
      );
      const explain = details.createEl("p", {
        cls: "molbio-bulk-import-result-conflicts-explain",
      });
      explain.setText(
        "These inventory notes were modified after you pasted the CSV. "
          + "By default, the import skips them so your edits stay intact. "
          + "Re-paste the CSV and re-import to overwrite them.",
      );
      const list = details.createEl("ul", {
        cls: "molbio-bulk-import-result-list",
      });
      for (const conflict of report.conflicts.slice(0, this.stage3VisibleLimits.conflicts)) {
        const li = list.createEl("li");
        li.createSpan({
          cls: "molbio-bulk-import-result-row-num",
          text: `${this.sourceRowLabel(conflict.rowNumber)}: `,
        });
        li.createSpan({
          cls: "molbio-bulk-import-result-conflict-id",
          text: conflict.id,
        });
        li.createSpan({
          cls: "molbio-bulk-import-result-conflict-action",
          text: " — " + (conflict.action === "skipped"
            ? "skipped (your edits preserved)"
            : "overwritten (you confirmed the overwrite)"),
        });
      }
      this.appendStage3ShowMore(details, report.conflicts.length, "conflicts");
    }

    // Skipped list (collapsed by default)
    const errorRows = new Set(report.errors.map((error) => error.rowNumber));
    const conflictRows = new Set(report.conflicts.map((conflict) => conflict.rowNumber));
    const visibleSkipped = report.skipped.filter((skip) => !errorRows.has(skip.rowNumber) && !conflictRows.has(skip.rowNumber));
    if (visibleSkipped.length > 0) {
      const section = wrap.createDiv({
        cls: "molbio-bulk-import-result-section",
      });
      const details = section.createEl("details", {
        cls: "molbio-bulk-import-result-details",
      });
      details.createEl("summary", {
        cls: "molbio-bulk-import-result-section-title",
        text: `Skipped (${visibleSkipped.length})`,
      });
      const list = details.createEl("ul", {
        cls: "molbio-bulk-import-result-list",
      });
      for (const skip of visibleSkipped.slice(0, this.stage3VisibleLimits.skipped)) {
        const li = list.createEl("li");
        li.createSpan({
          cls: "molbio-bulk-import-result-row-num",
          text: `${this.sourceRowLabel(skip.rowNumber)}: `,
        });
        li.createSpan({
          cls: "molbio-bulk-import-result-skip-reason",
          text: skip.reason,
        });
      }
      this.appendStage3ShowMore(details, visibleSkipped.length, "skipped");
    }

    // Open refusals so every row reason is visible.
    if (report.errors.length > 0) {
      const section = wrap.createDiv({
        cls: "molbio-bulk-import-result-section",
      });
      const details = section.createEl("details", {
        cls: "molbio-bulk-import-result-details",
      });
      details.createEl("summary", {
        cls: "molbio-bulk-import-result-section-title is-error",
        text: `Errors (${report.errors.length})`,
      });
      const list = details.createEl("ul", {
        cls: "molbio-bulk-import-result-list",
      });
      details.open = true;
      for (const err of report.errors.slice(0, this.stage3VisibleLimits.errors)) {
        const li = list.createEl("li");
        li.createSpan({
          cls: "molbio-bulk-import-result-row-num",
          text: `${this.sourceRowLabel(err.rowNumber)}: `,
        });
        li.createSpan({
          cls: "molbio-bulk-import-result-error-msg",
          text: importIssueText(err.field, err.message),
        });
      }
      this.appendStage3ShowMore(details, report.errors.length, "errors");
    }


    // parser warnings (duplicate headers, row-width, unclosed quotes,
    // invisible id chars, etc.) — collected into report.warnings by the engine.
    if (report.warnings && report.warnings.length > 0) {
      const warnSection = wrap.createDiv({ cls: "molbio-bulk-import-result-section" });
      const warnDetails = warnSection.createEl("details", { cls: "molbio-bulk-import-result-details" });
      const warnSummary = warnDetails.createEl("summary", {
        cls: "molbio-bulk-import-result-section-title is-warn",
      });
      warnSummary.setText("Parser warnings (" + report.warnings.length + ")");
      const warnList = warnDetails.createEl("ul", { cls: "molbio-bulk-import-result-list" });
      for (const w of report.warnings.slice(0, this.stage3VisibleLimits.warnings)) {
        warnList.createEl("li", { text: this.describeSourceWarning(w), cls: "molbio-bulk-import-result-warn-msg" });
      }
      this.appendStage3ShowMore(warnDetails, report.warnings.length, "warnings");
    }

    // Footer / actions
    const actions = wrap.createDiv({ cls: "molbio-bulk-import-actions" });
    head.after(actions);

    // Failure mode: surface a primary "Back to preview" CTA so users
    // can quickly fix the mapping. The "Done" button stays as a less-
    // prominent secondary because nothing was actually finished.
    if (noneCreated) {
      actions.createSpan({
        cls: "molbio-bulk-import-shortcut-hint",
        text: `${modKeyGlyph()}↩ to dismiss`,
      });
      const dismissBtn = actions.createEl("button", {
        text: "Dismiss",
        cls: "molbio-bulk-import-cancel",
        attr: { type: "button" },
      });
      dismissBtn.addEventListener("click", () => this.close());
      createActionButton(actions, {
        text: "← Back to preview",
        cta: true,
        onClick: () => {
          // Keep the paste + override in place so users can iterate
          // on the column mapping without re-pasting. Preserved on the back-jump:
          //   - this.pasteText is never cleared on the failure path,
          //   - this.mappingOverride is preserved,
          //   - this.previewRows is preserved from the prior buildPreviewRows,
          //   - this.lastImportError is dropped via goToStage(2)'s side-
          //     effect (we're entering stage 2, so the leaving-stage-2
          //     guard doesn't fire — but lastImportError is already null
          //     because we never threw on this path).
          this.lastReport = null;
          this.goToStage(2);
        },
      });
      return;
    }

    // "Undo this batch" CTA. Tracks the file paths
    // already created (report.created[].path) and deletes each via
    // vault.delete after re-resolving the abstract handle. Skips entries
    // whose abstract file is no longer a TFile (already deleted, moved, or
    // never persisted as TFile in the first place). Idempotent — once
    // run, the button stays disabled with an "already undone" reason.
    //
    // Icon + label are stable child spans so we can swap the label text
    // (Undoing… / Already undone (N/M)) without nuking the icon span — a
    // setText() on the button itself would have replaced both children.
    const undoBtn = actions.createEl("button", {
      cls: "molbio-bulk-import-cancel molbio-bulk-import-undo",
      attr: {
        type: "button",
        "aria-label": `Delete the ${report.created.length} just-created inventory ${report.created.length === 1 ? "item" : "items"}`,
      },
    });
    const undoIcon = undoBtn.createSpan({
      cls: "molbio-bulk-import-undo-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(undoIcon, "rotate-ccw");
    const undoLabel = undoBtn.createSpan({
      cls: "molbio-bulk-import-undo-label",
    });
    if (this.undoState === "done") {
      // Already undone — show post-action label, keep disabled with a
      // descriptive aria-disabled reason so AT users hear why.
      undoLabel.setText(
        `Already undone (${this.undoneCount}/${this.undoTotalAttempted})`,
      );
      this.setDisabledReason(
        undoBtn,
        true,
        "This batch was already undone — re-run requires a fresh import",
      );
    } else if (this.undoState === "running") {
      // Defensive — we re-render after the await chain finishes, so
      // the visible state should normally be "idle" or "done". Cover the
      // mid-flight render anyway.
      undoLabel.setText("Undoing…");
      this.setDisabledReason(undoBtn, true, "Undo in progress");
    } else if (report.created.length === 0) {
      // Nothing to undo (partial-fail with all-skipped) — hide the button
      // entirely so the action row doesn't carry a dead control.
      undoLabel.setText("Undo this batch");
      undoBtn.hide();
    } else {
      undoLabel.setText("Undo this batch");
      undoBtn.addEventListener("click", () =>
        void this.runUndoLastBatch(undoBtn, undoIcon, undoLabel),
      );
    }

    const againLink = actions.createEl("button", {
      text: "Import another batch",
      cls: "molbio-bulk-import-cancel",
      attr: { type: "button" },
    });
    againLink.addEventListener("click", () => {
      // Keep `mappingOverride` across within-session
      // re-imports. Users who carefully tuned a column mapping for an
      // unusual Excel layout shouldn't have to redo that work for the
      // next batch. The mapping persists in plugin settings anyway, so
      // dropping it here would give an inconsistent within-session UX.
      this.setPasteText("");
      this.parsed = null;
      this.previewRows = [];
      this.lastReport = null;
      // Undo state belongs to the report we're
      // about to throw away.
      this.undoState = "idle";
      this.undoneCount = 0;
      this.undoTotalAttempted = 0;
      this.undonePaths = new Set();
      // (intentionally NOT clearing this.mappingOverride)
      this.goToStage(1);
      this.textareaEl?.focus({ preventScroll: true });
    });
    actions.createSpan({
      cls: "molbio-bulk-import-shortcut-hint",
      text: `${modKeyGlyph()}↩ to close`,
    });
    createActionButton(actions, {
      text: "Done",
      cta: true,
      onClick: () => this.close(),
    });
  }

  /**
   * Delete every file the most-recent batch created.
   *
   * Mirrors the Connections Center Export chip's is-loading pattern (the
   * shared `.is-loading` scoped class on a button + spinner via setIcon
   * "loader-2"). Re-clicks while in flight are no-ops because we set
   * `disabled = true` on the very first click and only re-enable in the
   * "done" branch (which is already disabled with a different reason).
   */
  private async runUndoLastBatch(
    btn: HTMLButtonElement,
    iconEl: HTMLElement,
    labelEl: HTMLElement,
  ): Promise<void> {
    const report = this.lastReport;
    if (!report || report.created.length === 0) return;
    if (this.undoState !== "idle") return;
    const modalSession = this.captureModalSession();
    if (!this.isModalSessionCurrent(modalSession)) return;

    // Undo runs after the import has completed, so it cannot reuse the
    // import controller. Capture both a controller identity and the modal
    // generation. onClose aborts this controller and advances the generation;
    // every awaited/destructive boundary below checks both before continuing.
    if (this.undoController) return;
    const controller = new AbortController();
    this.undoController = controller;
    const lifecycleGeneration = this.modalLifecycleGeneration;
    const isCurrentRun = () =>
      this.undoController === controller
      && !controller.signal.aborted
      && this.modalLifecycleGeneration === lifecycleGeneration
      && this.isModalSessionCurrent(modalSession);

    this.undoState = "running";
    this.undoTotalAttempted = report.created.length;
    this.undoneCount = 0;
    this.undonePaths = new Set();

    // Pointer + AT busy state. `aria-busy="true"` paired with the spinner
    // icon mirrors the Export chip pattern in connections-center-modal.ts.
    // We update the label span directly rather than the button so the icon
    // span survives — `setText()` on the button would replace both children.
    btn.disabled = true;
    btn.setAttribute("aria-busy", "true");
    btn.classList.add("is-loading");
    setIcon(iconEl, "loader-2");
    labelEl.setText("Undoing…");
    this.announce(
      `Undoing ${report.created.length} just-created inventory ${report.created.length === 1 ? "item" : "items"}.`,
    );

    try {
      let undone = 0;
      for (const created of report.created) {
        // A close/reopen can happen while the previous file is being read or
        // trashed. Stop before resolving or mutating the next path.
        if (!isCurrentRun()) return;
        try {
          const file = this.app.vault.getAbstractFileByPath(created.path);
          if (file instanceof TFile) {
            if (!created.contentHash) {
              console.warn(`[molbio] undo skip: ${created.path} has no committed content revision`);
              continue;
            }
            // Validate inside the same per-path atomic text queue used by other
            // preservation-aware mutations. Returning the unchanged source is a
            // read-only CAS check; a mismatched revision fails before undo can
            // move the file. The final action uses Obsidian's recoverable trash
            // rather than irreversible Vault.delete, so an external edit in the
            // unavoidable check-to-move interval remains recoverable.
            await atomicProcessVaultText(this.app, file, (current) => {
              if (!isCurrentRun()) {
                throw new Error("Undo cancelled because the import window changed or closed");
              }
              if (computeVaultRevision(current) !== created.contentHash) {
                const error = new Error(
                  `${created.path} changed since import; leaving user edits intact`,
                ) as Error & { code?: string };
                error.code = "REVISION_CONFLICT";
                throw error;
              }
              return current;
            });
            if (!isCurrentRun()) return;
            const authoritative = await this.app.vault.read(file);
            if (!isCurrentRun()) return;
            if (computeVaultRevision(authoritative) !== created.contentHash) {
              console.warn(
                `[molbio] undo skip: ${created.path} changed after validation; leaving user edits intact`,
              );
              continue;
            }
            // Keep the cancellation check immediately adjacent to the
            // recoverable trash operation. JavaScript cannot interleave an
            // onClose callback between this check and the call itself.
            if (!isCurrentRun()) return;
            await this.app.fileManager.trashFile(file);
            if (!isCurrentRun()) return;
            this.undonePaths.add(created.path);
            this.committedImportRows.delete(created.rowNumber);
            delete this.committedImportRowPaths[created.rowNumber];
            this.completedImportBacklinkRows.delete(created.rowNumber);
            for (const [rowKey, committedPath] of Object.entries(this.committedImportRowPaths)) {
              if (committedPath !== created.path) continue;
              const rowNum = Number(rowKey);
              this.committedImportRows.delete(rowNum);
              delete this.committedImportRowPaths[rowNum];
              this.completedImportBacklinkRows.delete(rowNum);
            }
            undone += 1;
          } else {
            // Skip entries that were deleted, moved or removed from the index.
            console.warn(
              `[molbio] undo skip: ${created.path} (not a TFile, possibly already deleted or moved)`,
            );
          }
        } catch (err) {
          if (!isCurrentRun()) return;
          // Log + continue. Partial undo is better than aborting on the first
          // missing file — the user wanted "delete this batch", not "atomic".
          console.warn(`[molbio] undo failed for ${created.path}:`, err);
        }
      }
      if (!isCurrentRun()) return;
      const backlinkWarnings = await removeImportedPlasmidBacklinks(
        this.app, report.backlinkAdditions ?? [], this.undonePaths,
      );
      if (!isCurrentRun()) return;
      for (const warning of backlinkWarnings) console.warn(`[molbio] undo: ${warning}`);

      this.undoneCount = undone;
      this.undoState = "done";
      if (undone > 0) {
        this.clearBatchDraft();
      }

      // Announce completion in the persistent live region so screen
      // readers can pick it up even after the Notice disappears.
      const total = report.created.length;
      notify.ok(`Undid ${undone} of ${total} ${total === 1 ? "item" : "items"}`);
      this.announce(`Undid ${undone} of ${total} ${total === 1 ? "item" : "items"}.`);

      // Re-render stage 3 so:
      //  (a) the summary icon flips to "circle-slash" (undone state),
      //  (b) the Created list shows strike-through + "(deleted)" badge for
      //      every entry whose path is in `this.undonePaths`,
      //  (c) the Undo button disables with the "Already undone" reason.
      if (!isCurrentRun()) return;
      this.renderActiveStage();

      // undo focus restore: the re-render above destroyed the
      // button the user just clicked, so keyboard / SR users would land on
      // <body>. Re-aim focus at the freshly created (now-disabled) Undo button
      // so the focus ring stays where the user expects. Native HTML disabled
      // buttons are not programmatically focusable, so we set tabindex="0" on
      // the disabled button — it still announces "Already undone" via its
      // aria-label/aria-disabled pair, and now keyboard users can find it.
      // Wrapped in queueMicrotask so the new DOM is committed before .focus().
      queueMicrotask(() => {
        if (
          controller.signal.aborted
          || this.modalLifecycleGeneration !== lifecycleGeneration
          || !this.isModalSessionCurrent(modalSession)
          || this.stage !== 3
        ) return;
        const restoredUndoBtn = this.contentEl.querySelector<HTMLElement>(
          ".molbio-bulk-import-undo",
        );
        if (restoredUndoBtn) {
          restoredUndoBtn.setAttribute("tabindex", "0");
          restoredUndoBtn.focus({ preventScroll: true });
        }
      });
    } finally {
      if (this.undoController === controller) this.undoController = null;
    }
  }

  private appendStage3ShowMore(
    container: HTMLElement,
    totalCount: number,
    bucket: keyof InventoryBulkImportModal["stage3VisibleLimits"],
  ): void {
    const shown = this.stage3VisibleLimits[bucket];
    if (totalCount <= shown) return;
    const remaining = totalCount - shown;
    const footer = container.createDiv({ cls: "molbio-bulk-import-result-more-row" });
    footer.createSpan({
      cls: "molbio-bulk-import-result-more-count",
      text: `Showing ${shown} of ${totalCount}`,
    });
    const moreBtn = footer.createEl("button", {
      text: `Show ${STAGE3_PAGE_SIZE} more`,
      cls: "molbio-bulk-import-cancel molbio-bulk-import-result-more",
      attr: {
        type: "button",
        "aria-label": `Show next ${Math.min(STAGE3_PAGE_SIZE, remaining)} of ${remaining} remaining items`,
      },
    });
    moreBtn.addEventListener("click", () => {
      this.stage3VisibleLimits[bucket] += STAGE3_PAGE_SIZE;
      this.renderActiveStage();
    });
  }

  private openCreatedNote(path: string): void {
    const session = this.captureModalSession();
    if (!this.isModalSessionCurrent(session)) return;
    try {
      const file = this.app.vault.getAbstractFileByPath(path);
      if (file instanceof TFile) {
        void this.app.workspace.getLeaf(false).openFile(file).catch((err) => {
          if (this.isModalSessionCurrent(session)) notify.error("Open note", err);
        });
        this.close();
        return;
      }
      if (this.isModalSessionCurrent(session)) notify.warn(`File not found: ${path}`);
    } catch (err) {
      if (this.isModalSessionCurrent(session)) notify.error("Open note", err);
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Persistence
  // ──────────────────────────────────────────────────────────────────────

  private async persistSavedMappings(nextMappings: SavedInventoryImportMapping[]): Promise<void> {
    if (!this.plugin) return;
    const sanitized = sanitizeSavedInventoryImportMappings(nextMappings);
    if (typeof this.plugin.updateSettingsCollections === "function") {
      await this.plugin.updateSettingsCollections({ savedInventoryImportMappings: sanitized });
      this.savedMappings = sanitizeSavedInventoryImportMappings(
        this.plugin.settings.savedInventoryImportMappings ?? sanitized,
      );
    } else {
      const prevSaved = [...this.savedMappings];
      const prevSettings = Array.isArray(this.plugin.settings.savedInventoryImportMappings)
        ? [...this.plugin.settings.savedInventoryImportMappings]
        : [];
      this.plugin.settings.savedInventoryImportMappings = sanitized;
      try {
        await this.plugin.saveSettings();
      } catch (err) {
        this.savedMappings = prevSaved;
        this.plugin.settings.savedInventoryImportMappings = prevSettings;
        throw err;
      }
      this.savedMappings = sanitized;
    }
    (this.app.workspace as unknown as { trigger?: (name: string, ...data: unknown[]) => void } | undefined)
      ?.trigger?.("molbio:inventory-views-changed");
  }

  private restoreFromSettings(): void {
    if (!this.plugin) return;
    this.savedMappings = sanitizeSavedInventoryImportMappings(
      this.plugin.settings.savedInventoryImportMappings,
    );
    const state = this.plugin.settings.inventoryBulkImportState;
    if (!state || state.version !== 1) return;
    if (state.mapping && typeof state.mapping === "object") {
      const restoredMapping: Partial<ImportColumnMapping> = { ...state.mapping };
      if (Array.isArray(state.mappingHeaders)) {
        this.mappingOverrideHeaders = state.mappingHeaders.filter((h): h is string => typeof h === "string");
      } else {
        this.mappingOverrideHeaders = null;
        const emptyKeys = (Object.entries(restoredMapping) as Array<[keyof ImportColumnMapping, string | undefined]>)
          .filter(([, value]) => value === "")
          .map(([key]) => key);
        if (emptyKeys.length >= 10) {
          for (const key of emptyKeys) delete restoredMapping[key];
        }
      }
      this.mappingOverride = restoredMapping;
    }
    this.customColumns = sanitizeCustomColumnList(state.customColumns);
    this.activePresetId = typeof state.activePresetId === "string" && state.activePresetId.trim()
      ? state.activePresetId
      : null;
  }

  private async persistToSettings(): Promise<void> {
    if (!this.plugin) return;
    try {
      const cleanCustom = sanitizeCustomColumnList(this.customColumns);
      this.plugin.settings.inventoryBulkImportState = {
        mapping: { ...this.mappingOverride },
        ...(this.mappingOverrideHeaders ? { mappingHeaders: [...this.mappingOverrideHeaders] } : {}),
        ...(cleanCustom.length > 0 ? { customColumns: cleanCustom } : {}),
        ...(this.activePresetId ? { activePresetId: this.activePresetId } : {}),
        version: 1,
        savedAt: Date.now(),
      };
      await this.plugin.saveSettings();
    } catch (err) {
      // Persist failures are non-fatal — log + carry on.
      console.warn("[molbio] failed to persist bulk-import state:", err);
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Helpers
  // ──────────────────────────────────────────────────────────────────────

  protected announce(text: string): void {
    if (!this.liveRegionEl) return;
    this.liveRegionEl.setText(text);
  }

  private stageAnnouncement(stage: WizardStage): string {
    if (stage === 1) return "Step 1 of 3: paste or upload your table.";
    if (stage === 2) return "Step 2 of 3: preview rows before import.";
    return "Step 3 of 3: import results.";
  }
}

function restoredImportBatchId(text: string, savedAt: number): string {
  const inputSuffix = computeVaultRevision(text).replace(/[^A-Za-z0-9]/gu, "").slice(-16);
  return `inventory-import-restored-${Math.max(0, Math.floor(savedAt)).toString(36)}-${inputSuffix}`;
}

// ────────────────────────────────────────────────────────────────────────────
// Helpers (file-local)
// ────────────────────────────────────────────────────────────────────────────

function getOverlayFocusables(overlay: HTMLElement): HTMLElement[] {
  const candidates = overlay.querySelectorAll<HTMLElement>(
    'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
  );
  return Array.from(candidates).filter(
    (el) => !el.closest(".is-hidden, [hidden], [inert]") && !(el as HTMLButtonElement).disabled,
  );
}

function normalizeCustomPropertyKeyForMatch(key: string): string {
  return key.trim().toLowerCase().replace(/[_-]+/g, "-");
}

function suggestCustomPropertyKeyPreferringVault(
  header: string,
  vaultKeys: readonly string[],
  takenLower: ReadonlySet<string>,
): string {
  const suggested = suggestInventoryCustomPropertyKey(header);
  const normalizedSuggested = normalizeCustomPropertyKeyForMatch(suggested);
  const rawTrimmedLower = header.trim().toLowerCase();
  const exactMatch = vaultKeys.find(
    (key) => key.toLowerCase() === rawTrimmedLower && !takenLower.has(key.toLowerCase()),
  );
  if (exactMatch) return exactMatch;
  const normalizedMatch = vaultKeys.find(
    (key) =>
      normalizeCustomPropertyKeyForMatch(key) === normalizedSuggested
      && !takenLower.has(key.toLowerCase()),
  );
  if (normalizedMatch) return normalizedMatch;
  return suggestInventoryCustomPropertyKey(header, takenLower);
}

/** A resolved row shows the plasmid note it links to; an unresolved row
 *  shows its reference and why it will not import. */
function renderPreviewPlasmidCell(tr: HTMLElement, plasmid: PreviewPlasmid | undefined, headers: string): void {
  const td = tr.createEl("td", { cls: "molbio-bulk-import-preview-cell-plasmid", attr: { headers } });
  if (!plasmid) {
    td.createSpan({ text: "—", cls: "molbio-bulk-import-preview-plasmid-none" });
    return;
  }
  const state = plasmid.state === "unique" ? "resolved" : plasmid.state;
  const marker = td.createSpan({
    cls: `molbio-bulk-import-preview-plasmid is-${state}`,
    attr: { "data-plasmid-state": state },
  });
  marker.createSpan({
    cls: "molbio-bulk-import-preview-plasmid-icon",
    text: state === "resolved" ? "✓" : state === "ambiguous" ? "⚠" : "✗",
    attr: { "aria-hidden": "true" },
  });
  marker.createSpan({
    cls: "molbio-bulk-import-preview-plasmid-name",
    text: state === "resolved" && plasmid.path
      ? (plasmid.path.split("/").pop() ?? plasmid.path).replace(/\.md$/i, "")
      : plasmid.reference,
  });
  if (state !== "resolved") {
    marker.createSpan({
      cls: "molbio-bulk-import-preview-plasmid-state",
      text: state === "ambiguous" ? "several matches" : "not found",
    });
  }
  marker.createSpan({
    cls: "molbio-bulk-import-sr-only",
    text: state === "resolved"
      ? `Plasmid resolved to ${plasmid.path}`
      : state === "ambiguous"
        ? "Plasmid matches more than one note"
        : "Plasmid not found",
  });
}

function pickCell(row: ImportRow, header: string | undefined): string {
  if (!header) return "";
  if (!Object.prototype.hasOwnProperty.call(row.raw, header)) return "";
  const v = row.raw[header];
  return typeof v === "string" ? v.trim() : "";
}

function sanitizeCustomColumnList(raw: unknown): CustomImportColumnSpec[] {
  if (!Array.isArray(raw)) return [];
  const out: CustomImportColumnSpec[] = [];
  const seenHeaders = new Set<string>();
  const seenKeysLower = new Set<string>();
  for (const item of raw) {
    if (out.length >= MAX_CUSTOM_COLUMNS_PER_IMPORT) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const spec = item as Record<string, unknown>;
    const header = typeof spec.header === "string" ? spec.header : "";
    if (!header.trim() || seenHeaders.has(header)) continue;
    const keyCheck = validateInventoryCustomPropertyKey(spec.propertyKey);
    if (!keyCheck.ok) continue;
    const lowerKey = keyCheck.key.toLowerCase();
    if (seenKeysLower.has(lowerKey)) continue;
    const type = typeof spec.type === "string"
      && CUSTOM_VALUE_TYPE_OPTIONS.some((opt) => opt.value === spec.type)
      ? (spec.type as CustomImportValueType)
      : undefined;
    seenHeaders.add(header);
    seenKeysLower.add(lowerKey);
    out.push({ header, propertyKey: keyCheck.key, ...(type ? { type } : {}) });
  }
  return out;
}

function formatCustomPreviewValue(value: InventoryCustomPropertyValue): string {
  if (Array.isArray(value)) return value.join(", ");
  if (typeof value === "boolean") return value ? "true" : "false";
  return String(value);
}

function inventoryClearFieldLabel(field: string): string {
  if (field.startsWith("prop:")) return `custom property "${field.slice(5)}"`;
  const labels: Record<string, string> = {
    amount: "amount", concentration: "concentration", sequence: "sequence", expiry: "expiry",
    notes: "notes", vendor: "vendor", catalog: "catalog", lot: "lot", barcode: "barcode",
    receivedAt: "received date", openedAt: "opened date", owner: "owner", biosafety: "biosafety",
    storageTemp: "storage temperature", freezeThawCount: "freeze-thaw count", plasmidPath: "plasmid path",
    derivativeOf: "derived from", initialAmount: "initial amount", reorderThresholdAmount: "reorder threshold amount",
    reorderThresholdPercent: "reorder threshold percent", reorderTargetAmount: "reorder target amount",
    "location.freezer": "freezer", "location.shelf": "shelf", "location.box": "box", "location.well": "well",
    "location.notes": "location notes", tags: "tags", links: "links",
  };
  return labels[field] ?? field;
}

function importIssueText(field: string, message: string): string {
  const raw = message.toLowerCase().startsWith(`${field.toLowerCase()} `)
    ? message : `${field}: ${message}`;
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

function formatLocation(row: ImportRow, mapping: ImportColumnMapping): string {
  const parts: string[] = [];
  const f = pickCell(row, mapping.freezer);
  const s = pickCell(row, mapping.shelf);
  const b = pickCell(row, mapping.box);
  const w = pickCell(row, mapping.well);
  if (f) parts.push(f);
  if (s) parts.push(s);
  if (b) parts.push(b);
  if (w) parts.push(w);
  return parts.length > 0 ? parts.join(" / ") : "";
}

function formatAmount(row: ImportRow, mapping: ImportColumnMapping): string {
  const a = pickCell(row, mapping.amount);
  const u = pickCell(row, mapping.unit);
  if (!a) return "";
  // Don't double-up if the amount already carries unit-like trailing letters.
  if (u && !a.match(/[a-zA-Z%]+\s*$/)) return `${a} ${u}`;
  return a;
}

/**
 * Best-effort mtime reader for the preview-row conflict
 * detection. Obsidian's `TFile` exposes `stat.mtime` synchronously, but
 * `getAbstractFileByPath` returns `TAbstractFile` (which could be a
 * folder lacking a `stat`). Returns null when the shape doesn't carry an
 * mtime so the conflict check degrades to a no-op rather than throwing
 * inside the render loop.
 */
function readPreviewFileMtime(existing: unknown): number | null {
  if (!existing || typeof existing !== "object") return null;
  const stat = (existing as { stat?: { mtime?: unknown } }).stat;
  if (!stat || typeof stat !== "object") return null;
  return typeof stat.mtime === "number" && Number.isFinite(stat.mtime) ? stat.mtime : null;
}
