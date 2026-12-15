import { prepareStandaloneExport, writeWithPrivateOwnership, StandaloneExportCancelled } from "../standalone-export-privacy";
import { logEpisode } from "./activity-log";
import {TEAM_INVENTORY_MARKER,teamInventoryAccessMode,teamInventoryForkResolutions} from "../team-inventory-access";
import type {TeamInventoryCommand,TeamInventoryStatus} from "../team-inventory";
/**
 * inventory-modal.ts — Inventory browser & registry editor.
 *
 * Tube/strain/oligo/plasmid-stock tracking. Three sub-views, all hosted
 * inside one Modal so context
 * never gets lost when the user toggles between table → register →
 * update → table:
 *
 *   1. Table view — search, filters, stats line, "Register new item"
 *      CTA. Each row clickable (opens the underlying note); per-row
 *      actions for Update + "Link to active construct".
 *   2. Register form — kind/name/status/location/amount/expiry/etc.
 *      writes a new file to `Inventory/<id>.md` via app.vault.create.
 *   3. Update form — same fields, pre-populated from an existing
 *      InventoryItem, writes via app.fileManager.processFrontMatter.
 *
 * The pure engine (src/notebook-inventory.ts) is read-only here. The
 * bootstrap supplies the index; the modal handles writes by re-using
 * the engine's `buildInventoryItemMarkdown` to produce a canonical
 * note body.
 */
import { App, Menu, TFile, TFolder, parseYaml, setIcon, type EventRef } from "obsidian";
import {
  buildInventoryIndex,
  buildInventoryItemMarkdown,
  INVENTORY_JOURNAL_FOLDER,
  mutateInventoryItemMarkdown,
  mutateInventoryFrontmatterListMarkdown,
  normalizeInventoryIdentity,
  parseInventoryFrontmatterMarkdown,
  parseInventoryItemMarkdown,
  parseInventoryAmount,
  inventoryAmountUnitError,
  inventoryWellError,
  validateInventoryAmount,
  inventoryAmountLabel,
  previewInventoryLegacyPropertiesRepair,
  stampInventoryOperationWitness,
  syncInventoryStockNoteLinks,
  updateInventoryIndexPath,
  isInventoryReservedNamespacePath,
  type InventoryItemMutationPatch,
  type InventoryIndexResult,
  type InventoryItem,
  type InventoryItemKind,
  type InventoryLocation,
  type InventoryStatus,
  INVENTORY_OPERATIONS_FOLDER,
} from "../notebook-inventory";
import { assertInventoryStockAvailable, describeSkippedStockNotes, withInventoryStockWrite, invalidateInventoryStockIndex, InventoryStockIndex } from "../inventory-stock-constraints";
import { computeVaultRevision, type VaultRevision } from "../vault-revision";
import {
  buildInventoryDriftReport,
  diffInventoryPlasmidLink,
  inventoryStockIdFromReference,
  samePlasmidPathIdentity,
  resolvePlasmidTarget,
  type PlasmidLinkCandidate,
  type PlasmidLinkResolution,
  type InventoryDriftReport,
} from "../plasmid-inventory-link";
import { parsePlasmidBlock } from "../plasmid/parse";
import { extractPlasmidBlockBody } from "../plasmid/feature-yaml";
import {
  advanceInventoryOperationJournal,
  awaitInventoryStartupRecovery,
  assertInventoryOperationTransactions,
  commitInventoryOperationTransactions,
  inventoryFormHistoryState,
  buildInventoryOperationJournalMarkdown,
  createInventoryOperationId,
  planInventoryOperationActivity,
  settleInventoryOperationActivity,
  inventoryOperationJournalPath,
  listInventoryOperationJournalFiles,
  parseInventoryOperationJournalMarkdown,
  recoverInventoryOperations,
  withInventoryOperationSourceLock,
  type InventoryOperationJournalRecord,
} from "../inventory-operation-journal";
import {
  buildInventoryHealthReport,
  type InventoryHealthIssue,
  type InventoryHealthReport,
} from "../inventory-health";
import { collectInventoryIndexAsync, updateInventoryIndexForPath } from "./inventory-modal-bootstrap";
import {
  InventoryHealthModal,
  inventoryHealthIssuePath,
  inventoryHealthStaleStock,
  renderInventoryStockListChange,
  type InventoryHealthRepairOutcome,
  type InventoryHealthSnapshot,
} from "./inventory-health-modal";
import {
  InventoryBulkImportModal,
  type InventoryBulkImportModalPlugin,
} from "./inventory-bulk-import-modal";
import type { PersistedModalPlugin } from "./persisted-modal-plugin";
import { createActionButton, modKeyGlyph, prefersReducedMotion, rafDebounce } from "./ui-utils";
import { confirmDialog, setModalTitleHeading } from "./modal-utils";
import { MolBioModal } from "./molbio-modal";
// Inventory-to-plasmid Excalidraw export helper, surfaced directly from the modal.
import {
  inventoryGraphToExcalidraw,
  wrapForObsidian,
} from "../notebook-excalidraw";
import {
  isExcalidrawInstalled,
  openInExcalidraw,
} from "../excalidraw-plugin-bridge";
import { findUnusedVaultPath } from "../vault-names";
import { notify } from "../util/notify";
import { SafeProcessConflictError } from "../util/frontmatter-safe";
import { type InventoryPickResult } from "../plasmid/msa-builder-parse";
import { getVaultNoteIndex } from "../vault-note-index";
// Pure form/transaction/history helpers + per-row sub-modals. The
// helpers carry every testable behavior (field round-trip, consume-transaction
// wiring, sticky-kind, lot-history parsing); the modal stays a rendering +
// vault-IO shell on top.
import {
  blankInventoryFormFields,
  buildInventoryFormHistory,
  buildDisposeTransaction,
  buildConsumeTransaction,
  buildLotHistory,
  formFieldsFromItem,
  inventoryItemFromFields,
  nextInventoryWell,
  sortInventoryItems,
  type InventorySortKey,
  parseInventoryTransactionMarkdown,
  type ConsumeInput,
  type DisposeInput,
  type InventoryFormFields,
  type ParsedInventoryTransaction,
} from "./inventory-ui-helpers";
import { readLotRecords } from "./inventory-lot-history";
import { InventoryConsumeModal, InventoryDisposeModal, InventoryHistoryModal } from "./inventory-row-modals";
import { EntryLinkSuggest, loadPlasmidLinkCandidates } from "./notebook-entry-links";
import { focusedView } from "../util/focused-view";
import { canonicalInventoryItemPath, readInventoryStockList, resolveImportedPlasmidPath, resolveInventoryImportPath, scanImportPlasmids } from "../notebook-inventory-import";
import {
  DEFAULT_INVENTORY_PAGE_SIZE,
  paginateInventoryRows,
  scheduleInventoryPaginationFocus,
  type InventoryPage,
} from "./inventory-pagination";

// ────────────────────────────────────────────────────────────────────────────
// Plugin contract for viewer-state persistence
// ────────────────────────────────────────────────────────────────────────────

export type InventoryModalView = "table" | "register" | "update";

/**
 * Snapshot persisted across sessions. The modal is HTML-only — no node
 * positions to track — so we only capture the search query, filter
 * dropdowns, last-viewed item id, and current sub-view. The "view" lets
 * a user reopen mid-edit (rare but possible if they accidentally close
 * the modal during a long form fill); the search/filter state lets
 * them resume their browsing without re-typing.
 */
export interface PersistedInventoryViewerState {
  search: string;
  kind: "all" | InventoryItemKind;
  status: "all" | InventoryStatus;
  location: string;
  /** Vault path of the last-opened item (used to land the user on the same row). */
  lastViewedItemPath?: string;
  /** Last sub-view. Only "table" is restored across sessions; register/update reopen as table. */
  view: InventoryModalView;
  /** Hash of the persisted view state — used as a cache key for invalidation. */
  cacheKey?: string;
  version: 1;
  savedAt: number;
}

export interface InventoryModalPlugin
  extends PersistedModalPlugin<"inventoryViewerState", PersistedInventoryViewerState> {
  /** Opens the team dashboard; `stock` opens it on that stock with the Use or Restock form showing. */
  openSampleInventory?(): Promise<void>;
  openTeamInventoryModal?(target?:{stock?:{path:string;kind:"use"|"restock"}}):Promise<void>;
  /** Durably retain this exact ID/body before submission. Never apply stock here. */
  stageTeamInventoryFormRequest?(input:InventoryTeamFormRequest):Promise<{requestId:string;status:TeamInventoryStatus;declinedReason?:string}>;
  /** Include durable outbox and authority registration intents after reopen. */
  teamInventoryRegistrationIds?():Promise<string[]>;
  settings: {
    inventoryViewerState?: PersistedInventoryViewerState;
    inventoryBulkImportState?: import("./inventory-bulk-import-modal").PersistedInventoryBulkImportState;
  };
}
export interface InventoryTeamFormRequest {
  requestId:string;
  command:Extract<TeamInventoryCommand,{kind:"register"|"edit"}>;
}

/** What a team form request changes, in words: "status depleted, amount 0 uL for T7 buffer" or "add T7 buffer". */
function describeTeamFormChange(command: InventoryTeamFormRequest["command"]): string {
  if (command.kind === "register") return `add ${command.item.name}`;
  const patch = command.patch as Record<string, unknown>;
  const changes = Object.entries(patch).filter(([, value]) => typeof value === "string" || typeof value === "number").slice(0, 3)
    .map(([field, value]) => `${field} ${String(value)}`);
  const stock = command.reason.replace(/^Update inventory metadata: /, "") || command.path;
  return `${changes.length ? changes.join(", ") : "details"} for ${stock}`;
}

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

/** On a member computer: where a stock change starts. */
const TEAM_CHANGE_STOCK = "To change stock, send a request: open Team inventory, Requests.";
const ALL_KINDS: ReadonlyArray<InventoryItemKind> = [
  "tube",
  "strain",
  "oligo",
  "plasmid-stock",
  "cell-line",
  "antibody",
  "chemical",
  "enzyme",
  "kit",
  "other",
];

const ALL_STATUSES: ReadonlyArray<InventoryStatus> = [
  "in-stock",
  "low",
  "depleted",
  "archived",
  "lost",
  "needs-review",
];

/**
 * Lucide icon per kind. Used in row icons + form headers + empty hero
 * cards. Derived from `KIND_INFO` (declared lower in the file) so a future
 * kind addition only edits one place — no drift between the icon and the
 * label/description.
 */
export const KIND_ICON: Record<InventoryItemKind, string> = {
  tube: "test-tube",
  strain: "microscope",
  oligo: "arrow-right",
  "plasmid-stock": "circle-dot",
  "cell-line": "hexagon",
  antibody: "shield",
  chemical: "flask-conical",
  enzyme: "puzzle",
  kit: "package",
  other: "box",
};

/** ID prefix per kind. Combined with YYYYMMDD + suffix to form the basename. */
const KIND_ID_PREFIX: Record<InventoryItemKind, string> = {
  tube: "TUBE",
  strain: "STRAIN",
  oligo: "OLIGO",
  "plasmid-stock": "PL",
  "cell-line": "CELL",
  antibody: "AB",
  chemical: "CHEM",
  enzyme: "ENZ",
  kit: "KIT",
  other: "ITEM",
};

const INVENTORY_FOLDER = "Inventory";
/** Where consume / use transaction records are written. */
const TRANSACTIONS_FOLDER = `${INVENTORY_FOLDER}/Transactions`;
/** Durable per-operation records; retained for health/recovery inspection. */
const OPERATIONS_FOLDER = `${INVENTORY_FOLDER}/Operations`;

interface InventoryIdAllocatorState {
  queue: Promise<void>;
  reservations: Set<string>;
}

const inventoryIdAllocators = new WeakMap<object, InventoryIdAllocatorState>();

function inventoryIdAllocatorFor(vault: object): InventoryIdAllocatorState {
  let state = inventoryIdAllocators.get(vault);
  if (!state) {
    state = { queue: Promise.resolve(), reservations: new Set() };
    inventoryIdAllocators.set(vault, state);
  }
  return state;
}

async function withInventoryIdAllocator<T>(
  vault: object,
  run: (state: InventoryIdAllocatorState) => Promise<T>,
): Promise<T> {
  const state = inventoryIdAllocatorFor(vault);
  const previous = state.queue;
  let release!: () => void;
  state.queue = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try {
    return await run(state);
  } finally {
    release();
  }
}

// Distinguish semantic table IDs when persistent pages and pickers coexist.
let inventoryTableInstanceId = 0;

/** A full-content CAS refused to rewrite a plasmid backlink target. */
class InventoryPlasmidRevisionConflictError extends Error {
  constructor(public readonly targetPath: string) {
    super(`${targetPath} changed externally — retry against the latest note.`);
    this.name = "InventoryPlasmidRevisionConflictError";
  }
}

class InventoryPlasmidTargetMovedError extends Error {
  constructor(path: string) {
    super(`Linked plasmid ${path} moved or was replaced before its backlink could be written.`);
    this.name = "InventoryPlasmidTargetMovedError";
  }
}

class InventoryStockUpdateRefusedError extends Error {}

class InventoryRegistrationRecoveryRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InventoryRegistrationRecoveryRequiredError";
  }
}

function inventoryPlasmidOperationConflict(
  path: string,
  cause: InventoryPlasmidRevisionConflictError,
): Error {
  const error = new Error(
    `${path} changed after this inventory operation started, so its backlink was left unchanged. `
      + "Cancel this edit and open Inventory Health to review or recover the pending operation, "
      + "then reopen the item before retrying.",
  );
  error.name = "InventoryPlasmidOperationConflictError";
  (error as Error & { cause?: unknown }).cause = cause;
  return error;
}

function isInventoryPlasmidRevisionConflict(error: unknown): boolean {
  return error instanceof Error
    && (error as Error & { cause?: unknown }).cause instanceof InventoryPlasmidRevisionConflictError;
}

function extractInventoryPlasmidBlock(source: string): string | null {
  if (typeof source !== "string") return null;
  try {
    return extractPlasmidBlockBody(source);
  } catch {
    return null;
  }
}

/** Validate only the plasmid identity fields needed for an exact-path link. */
function parsePlasmidLinkIdentity(block: string): { id?: unknown; name: string } | null {
  const fields = block.match(/^(?:id|name|length)[ \t]*:[^\r\n]*/gm) ?? [];
  let raw: unknown;
  try {
    raw = parseYaml(fields.join("\n"));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const identity = raw as Record<string, unknown>;
  if (typeof identity.name !== "string" && typeof identity.name !== "number") return null;
  if (!String(identity.name).trim()) return null;
  const length = typeof identity.length === "number"
    ? identity.length
    : typeof identity.length === "string" && /^\d+$/.test(identity.length.trim())
      ? Number(identity.length.trim())
      : NaN;
  if (!Number.isSafeInteger(length) || length <= 0) return null;
  if (Object.prototype.hasOwnProperty.call(identity, "id")
    && (typeof identity.id !== "string" || identity.id.trim().length === 0)) return null;
  return {
    name: String(identity.name).trim(),
    ...(identity.id !== undefined ? { id: identity.id } : {}),
  };
}

const INVENTORY_HEALTH_BATCH_SIZE = 24;
const INVENTORY_TABLE_RENDER_BATCH_SIZE = 4;
const LARGE_INVENTORY_MIN_ITEMS = 1_000;
const LARGE_INVENTORY_ROW_BATCH_SIZE = 24;
const LARGE_INVENTORY_ROW_FILL_BATCH_SIZE = 88;
const INVENTORY_HEALTH_IDLE_TIMEOUT_MS = 1_000;
const INVENTORY_HEALTH_FALLBACK_DELAY_MS = 180;

function yieldInventoryTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

// The form-state shape lives in `inventory-ui-helpers` (the
// pure, testable module) so the field round-trip can be exercised without an
// Obsidian shim. `FormState` stays as the in-modal alias to minimize churn at
// the ~30 `this.form.*` call sites.
type FormState = InventoryFormFields;

function formAmountError(form: FormState): string | undefined {
  const error = inventoryAmountUnitError(form.amount) || validateInventoryAmount(form.amount || undefined, form.status)[0];
  return form.status === "depleted" && error?.includes("exactly zero") ? "A depleted stock must have 0 left." : error;
}

export class InventoryModal extends MolBioModal {
  private index: InventoryIndexResult;
  private readonly plugin: InventoryModalPlugin | null;

  // View state
  private view: InventoryModalView = "table";
  private editingItem: InventoryItem | null = null;
  /** Strong full-note revision captured when the update form opened. */
  private editingItemRevision: VaultRevision | null = null;
  private editingItemSource: string | null = null;
  /** Transactions written during this modal session, before metadata cache catches up. */
  private recentTransactionRecords: ParsedInventoryTransaction[] = [];
  private healthReport: InventoryHealthReport;
  private healthJournals: InventoryOperationJournalRecord[] = [];
  private healthForkResolutions: NonNullable<import("../inventory-health").InventoryHealthInput["forkResolutions"]> = [];
  private healthPlasmidNotes: InventoryDriftPlasmidNote[] = [];
  private healthLegacyProperties: Array<{ path: string; changes: readonly string[]; repairable?: boolean }> = [];
  private healthContextReady = false;
  private healthCollection: { session: number; promise: Promise<InventoryHealthSnapshot | null> } | null = null;
  private cancelScheduledHealthScan: (() => void) | null = null;
  private healthOpenSession: number | null = null;
  private cancelScheduledHealthReport: (() => void) | null = null;

  // Filter state
  private search = "";
  private filterKind: "all" | InventoryItemKind = "all";
  private filterStatus: "all" | InventoryStatus = "all";
  private restockOnly = false;
  private filterLocation = "";
  /**
   * The plasmid whose stocks the table shows, set when a plasmid's stock
   * chip opens Inventory. Session-only and never persisted, so a later plain
   * open shows the whole inventory again.
   */
  private filterPlasmid: { path: string; label: string; stockIds: Set<string> } | null = null;
  private plasmidScopeChipEl: HTMLButtonElement | null = null;
  private sortKey: InventorySortKey = "name";
  private sortDirection: "asc" | "desc" = "asc";

  // Form state for register/update
  private form: FormState = createBlankForm();
  private teamInventoryChangedOff: (() => void) | null = null;
  private teamFormRequest: {form:FormState;mode:"register"|"update";input:InventoryTeamFormRequest;result?:{requestId:string;status:TeamInventoryStatus;declinedReason?:string}} | null = null;
  private teamFormSubmission:Promise<void>|null = null;
  private teamFormSubmissionForm:FormState|null = null;
  /** When true on the next form render, focus the kind dropdown instead of
   *  the name input. Used by the empty hero's "Any other kind…" card so the
   *  user lands on the picker without a preset. Cleared on read. */
  private pendingFocusKindOnRender = false;
  /**
   * Sticky kind — the kind of the most recently registered item.
   * `createNewItem` returns the user to the table (calm, unchanged), but a
   * "Register another <kind>" chip then appears so a user logging many items
   * of the same kind doesn't have to re-pick it every time. Null until the
   * first registration of the session.
   */
  private lastRegisteredKind: InventoryItemKind | null = null;
  private lastRegisteredLocation: InventoryLocation | null = null;

  // DOM refs
  private rootEl!: HTMLDivElement;
  private headerEl: HTMLDivElement | null = null;
  private bodyEl: HTMLDivElement | null = null;
  private searchInputEl: HTMLInputElement | null = null;
  private kindSelectEl: HTMLSelectElement | null = null;
  private statusSelectEl: HTMLSelectElement | null = null;
  private locationInputEl: HTMLInputElement | null = null;
  private statsEl: HTMLDivElement | null = null;
  private pendingRowFocusPath: string | null = null;
  private formEscapeHandler: ((event: KeyboardEvent) => void) | null = null;
  private lastFormFocus: HTMLElement | null = null;
  private openingForm = "";
  private formDiscardPending = false;
  private registerSaving = false;
  private resetChipEl: HTMLButtonElement | null = null;
  private plasmidSuggest: EntryLinkSuggest | null = null;
  private linkRepairHint: string | null = null;

  /** Set of inventory item ids already listed in the active note's
   *  `inventory-stocks` frontmatter array. Captured on modal open and after
   *  every successful link write so a row's "Linked" state stays in sync
   *  without rebuilding the table. */
  private linkedIdSet: Set<string> = new Set();

  // ──────────────────────────────────────────────────────────────────────
  // Search-key + location-key caches.
  // ──────────────────────────────────────────────────────────────────────
  /**
   * Pre-lowercased `id · name · tag1 · tag2 …` haystack keyed by item path.
   * Built lazily and refreshed when `this.index.items` is replaced (which
   * only happens after register / update / delete). Lets `applyFilters` do
   * a single `includes()` per row per keystroke instead of rebuilding the
   * concatenated lowercase string.
   */
  private searchKeyCache: Map<string, string> = new Map();
  /**
   * Pre-lowercased location haystack keyed by item path. Same lifecycle as
   * `searchKeyCache` (rebuilt when the index changes).
   */
  private locationKeyCache: Map<string, string> = new Map();
  /**
   * Identity sentinel for the items array the caches were built against.
   * When `this.index.items !== this.cacheBuiltFor` the cache is stale and
   * gets rebuilt at the start of `applyFilters`.
   */
  private cacheBuiltFor: ReadonlyArray<InventoryItem> | null = null;
  private nameOrder: {
    locale: string;
    direction: "asc" | "desc";
    source: InventoryItem[];
    names: string[];
    rows: InventoryItem[];
  } | null = null;
  private inventoryIdCacheFor: InventoryIndexResult | null = null;
  private inventoryIdCache = new Set<string>();

  /** Semantic page state; only this bounded slice is materialized in DOM. */
  private inventoryPage = 1;
  private restoreLastViewedPage = true;
  private inventoryTableRenderGeneration = 0;
  private newlyRegisteredPath: string | null = null;
  private newlyRegisteredHighlightTimer: number | null = null;
  private readonly inventoryTableId = `molbio-inventory-table-${++inventoryTableInstanceId}`;
  private cancelInventoryPaginationFocus: (() => void) | null = null;
  private narrowSortFocusTimer: number | null = null;
  private inventoryVaultEvents: EventRef[] = [];
  private inventoryRefreshTimer: number | null = null;
  private inventoryRefreshGeneration = 0;
  private inventoryPendingPaths = new Set<string>();
  private inventoryUpdateQueue: Promise<void> = Promise.resolve();
  private inventoryFullRefreshPending = false;
  private plasmidHealthTimer: number | null = null;
  private plasmidHealthPaths = new Set<string>();
  private plasmidHealthQueue: Promise<void> = Promise.resolve();

  // optional pre-fill option. When `initialLinkPlasmid`
  // is set, the modal opens directly into the register view with the
  // `plasmid-stock` kind selected and the plasmidPath field pre-filled, so
  // the plasmid view's "Register stock for this plasmid…" CTA actually
  // creates a stock linked to that plasmid (instead of an empty hero).
  private readonly initialLinkPlasmid: string | null;

  // caller's surface tag so the form view can
  // render a breadcrumb chip explaining how the user landed here (e.g.
  // "From Conflicts dashboard"). Null when opened directly.
  private readonly enteredFrom: "conflicts" | null;

  // MSA inventory picker mode.
  private readonly pickerMode: "view" | "msa-pick";
  private readonly onPickedCb: ((results: InventoryPickResult[]) => void) | null;
  /** Direct Register form opened as a child of Add to entry. */
  private readonly onRegistered?: (file: TFile, item: InventoryItem) => void;
  private readonly onDismissed?: () => void;
  /** IDs of items checked in msa-pick mode. */
  private pickerSelected: Set<string> = new Set();
  /** Sticky footer rendered in msa-pick mode so the count stays live. */
  private pickerFooterCountEl: HTMLElement | null = null;
  private pickerAddBtnEl: HTMLButtonElement | null = null;
  private activeRowEl: HTMLElement | null = null;
  private expiredItemsCacheFor: readonly InventoryItem[] | null = null;
  private expiredItemsCache: Set<InventoryItem> | null = null;

  constructor(
    app: App,
    index: InventoryIndexResult,
    plugin: InventoryModalPlugin | null = null,
    options?: {
      initialLinkPlasmid?: string;
      enteredFrom?: "conflicts";
      /** Open in sequence-picker mode for the MSA builder. */
      pickerMode?: "view" | "msa-pick";
      /** Called when the user confirms their selection. */
      onPicked?: (results: InventoryPickResult[]) => void;
      onRegistered?: (file: TFile, item: InventoryItem) => void;
      onDismissed?: () => void;
    },
  ) {
    const isPicker = options?.pickerMode === "msa-pick";
    super(app, { title: "Inventory" });
    if (isPicker) setModalTitleHeading(this.titleEl, "Inventory sequences");
    this.index = index;
    this.healthReport = buildInventoryHealthReport({ index });
    this.plugin = plugin;
    const initLink = options?.initialLinkPlasmid?.trim() ?? "";
    this.initialLinkPlasmid = initLink ? initLink : null;
    this.enteredFrom = options?.enteredFrom ?? null;
    this.pickerMode = isPicker ? "msa-pick" : "view";
    this.onPickedCb = options?.onPicked ?? null;
    this.onRegistered = options?.onRegistered;
    this.onDismissed = options?.onDismissed;
    // Don't restore persisted filter/view state in picker mode — always
    // start fresh so the user sees the full inventory.
    if (!isPicker && !this.onRegistered) this.restoreFromSettings();
  }

  onOpen(): void {
    super.onOpen();
    this.formEscapeHandler = (event) => {
      if (event.key !== "Escape" || this.view === "table") return;
      if (this.isEmbeddedPageSurface && (!focusedView(this.app)?.containerEl.contains(this.contentEl)
        || !this.contentEl.isShown())) return;
      const modals = document.querySelectorAll(".modal-container");
      if (modals.length > 0 && !modals[modals.length - 1].contains(this.modalEl)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      this.leaveForm("escape");
    };
    window.addEventListener("keydown", this.formEscapeHandler, true);
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-inventory-modal");
    if (this.pickerMode === "msa-pick") {
      contentEl.addClass("molbio-inventory-modal--picker");
    }
    // Health can inspect thousands of notes. Start it only in idle time and
    // yield between bounded batches so opening Inventory and saving a stock
    // stay responsive while the report warms in the background.
    this.scheduleInventoryHealthScan(this.captureModalSession());

    // snapshot the active note's `inventory-stocks` so each row
    // can render a "Linked" pill when this stock is already in the array.
    this.linkedIdSet = this.collectLinkedIds();

    this.rootEl = contentEl.createDiv({ cls: "molbio-inventory-root" });

    // Render whichever view the persistence layer or current state asks for.
    // Register/update always reopen as table (no half-finished form replay).
    if (this.view === "register") this.view = "table";
    if (this.view === "update") this.view = "table";
    // caller passed `initialLinkPlasmid` (typically the
    // plasmid view's CTA) — open straight into the register form with
    // `plasmid-stock` selected and the path pre-filled. Overrides any
    // restored "table" view because the user's intent is explicit.
    if (this.onRegistered || this.initialLinkPlasmid) {
      this.editingItem = null;
      this.form = createBlankForm(this.initialLinkPlasmid ? "plasmid-stock" : undefined);
      if (this.initialLinkPlasmid) this.form.plasmidPath = this.initialLinkPlasmid;
      this.view = "register";
    }
    if (this.view === "register") this.openingForm = JSON.stringify(this.form);
    this.renderActiveView();
    const onInventoryChange = (file: { path: string }, oldPath?: string) => {
      const isItemPath = (path: string | undefined) => Boolean(path?.toLowerCase().endsWith(".md")
        && !path.startsWith(`${OPERATIONS_FOLDER}/`)
        && !path.startsWith(`${TRANSACTIONS_FOLDER}/`));
      if (file instanceof TFolder) {
        if (!(file.path === INVENTORY_FOLDER || file.path.startsWith(`${INVENTORY_FOLDER}/`)
          || oldPath === INVENTORY_FOLDER || oldPath?.startsWith(`${INVENTORY_FOLDER}/`))) return;
        // Creating the Inventory folder adds no rows; child note creations
        // are patched by path below, avoiding a whole-vault rebuild on first save.
        if (!oldPath && this.app.vault.getAbstractFileByPath(file.path) === file) return;
        this.inventoryFullRefreshPending = true;
      } else {
        if (!isItemPath(file.path) && !isItemPath(oldPath)) return;
        if (isItemPath(oldPath)) this.inventoryPendingPaths.add(oldPath!);
        if (isItemPath(file.path)) this.inventoryPendingPaths.add(file.path);
      }
      ++this.inventoryRefreshGeneration;
      if (this.inventoryRefreshTimer !== null) window.clearTimeout(this.inventoryRefreshTimer);
      this.inventoryRefreshTimer = window.setTimeout(() => {
        this.inventoryRefreshTimer = null;
        if (this.inventoryFullRefreshPending) void this.refreshInventoryIndex();
        else this.flushInventoryPathUpdates();
      }, 120);
    };
    // Turning team inventory off or leaving it removes the team controls without a restart.
    const workspace = (this.app as { workspace?: { on?(name: string, callback: () => void): unknown; offref?(ref: unknown): void } }).workspace;
    if (workspace?.on) {
      const teamRef = workspace.on("molbio:team-inventory-changed", () => {
        if (this.rootEl?.isConnected) { void this.refreshInventoryIndex(); this.renderActiveView(); }
      });
      this.teamInventoryChangedOff = () => workspace.offref?.(teamRef);
    }
    // The team file coming or going changes this computer's team state; an open stock form redraws for it.
    const onTeamFile = (file: { path: string }, oldPath?: string) => {
      if (file.path !== TEAM_INVENTORY_MARKER && oldPath !== TEAM_INVENTORY_MARKER) return;
      window.setTimeout(() => { if (this.rootEl?.isConnected) this.renderActiveView(); }, 250);
    };
    this.inventoryVaultEvents = [
      // A MolBio event the vault does not type: the member's ownership listing changed (inventory-stock-constraints.ts).
      (this.app.vault as unknown as { on(name: string, callback: () => void): EventRef }).on("molbio:inventory-changed", () => { void this.refreshInventoryIndex(); }),
      this.app.vault.on("create", onTeamFile),
      this.app.vault.on("delete", onTeamFile),
      this.app.vault.on("rename", onTeamFile),
      this.app.vault.on("create", onInventoryChange),
      this.app.vault.on("modify", onInventoryChange),
      this.app.vault.on("delete", onInventoryChange),
      this.app.vault.on("rename", onInventoryChange),
      this.app.vault.on("modify", (file) => {
        if (!(file instanceof TFile) || !file.path.toLowerCase().endsWith(".md")
          || file.path.startsWith(`${INVENTORY_FOLDER}/`)) return;
        this.plasmidHealthPaths.add(file.path);
        if (this.plasmidHealthTimer !== null) window.clearTimeout(this.plasmidHealthTimer);
        this.plasmidHealthTimer = window.setTimeout(() => {
          this.plasmidHealthTimer = null;
          const paths = [...this.plasmidHealthPaths];
          this.plasmidHealthPaths.clear();
          void this.refreshPlasmidHealthPaths(paths);
        }, 120);
      }),
    ];

    // The persistent page mounts from metadata for an immediate first paint.
    // Verify its current sources after that paint, including notes whose
    // Obsidian cache has not arrived yet.
    if (this.isEmbeddedPageSurface) {
      const session = this.captureModalSession();
      window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
        if (!this.isModalSessionCurrent(session)) return;
        this.inventoryFullRefreshPending = true;
        void this.refreshInventoryIndex().catch((error) => {
          if (this.isModalSessionCurrent(session)) notify.error("Inventory refresh", error);
        });
      }));
    }

    // Mod+Enter: in table view activates Register; in form views submits.
    this.scope.register(["Mod"], "Enter", () => {
      if (this.view === "table") {
        const cta = this.rootEl.querySelector<HTMLButtonElement>(
          ".molbio-inventory-register-cta, .molbio-inventory-hero-cta",
        );
        cta?.click();
      } else {
        const submit = this.rootEl.querySelector<HTMLButtonElement>(
          ".molbio-inventory-form-submit",
        );
        submit?.click();
      }
    });

    // Esc on a form returns to the table without losing context.
    this.scope.register([], "Escape", (ev) => {
      if (this.view !== "table") {
        ev.preventDefault();
        this.leaveForm("escape");
        return false;
      }
    });
  }

  onClose(): void {
    this.teamInventoryChangedOff?.();
    this.teamInventoryChangedOff = null;
    if (this.formEscapeHandler) window.removeEventListener("keydown", this.formEscapeHandler, true);
    this.formEscapeHandler = null;
    this.lastFormFocus = null;
    this.formDiscardPending = false;
    // Fence every child workflow before detaching the root. Health/history,
    // consume, Excalidraw, and row navigation can all be waiting on a vault
    // read/write; none may repaint or notify after this parent closes.
    this.invalidateModalSession();
    this.cancelScheduledHealthScan?.();
    this.cancelScheduledHealthScan = null;
    this.cancelScheduledHealthReport?.();
    this.cancelScheduledHealthReport = null;
    this.plasmidSuggest?.close();
    this.plasmidSuggest = null;
    for (const event of this.inventoryVaultEvents) this.app.vault.offref(event);
    this.inventoryVaultEvents = [];
    if (this.inventoryRefreshTimer !== null) window.clearTimeout(this.inventoryRefreshTimer);
    this.inventoryRefreshTimer = null;
    this.inventoryPendingPaths.clear();
    this.inventoryFullRefreshPending = false;
    if (this.plasmidHealthTimer !== null) window.clearTimeout(this.plasmidHealthTimer);
    this.plasmidHealthTimer = null;
    this.plasmidHealthPaths.clear();
    if (this.newlyRegisteredHighlightTimer !== null) window.clearTimeout(this.newlyRegisteredHighlightTimer);
    this.newlyRegisteredHighlightTimer = null;
    this.newlyRegisteredPath = null;
    this.cancelInventoryPaginationFocus?.();
    this.cancelInventoryPaginationFocus = null;
    if (this.narrowSortFocusTimer !== null) window.clearTimeout(this.narrowSortFocusTimer);
    this.narrowSortFocusTimer = null;
    void this.persistToSettings();
    this.contentEl.empty();
    // Drop cache maps so the closed modal does not hold lowercase index data.
    this.searchKeyCache.clear();
    this.locationKeyCache.clear();
    this.cacheBuiltFor = null;
    this.nameOrder = null;
    this.inventoryIdCacheFor = null;
    this.inventoryIdCache.clear();
    this.activeRowEl = null;
    this.expiredItemsCacheFor = null;
    this.expiredItemsCache = null;
    this.inventoryPage = 1;
    this.restoreLastViewedPage = true;
    // Picker: clear selection + footer refs.
    this.pickerSelected.clear();
    this.pickerFooterCountEl = null;
    this.pickerAddBtnEl = null;
    super.onClose();
    this.onDismissed?.();
  }

  // ──────────────────────────────────────────────────────────────────────
  // View routing
  // ──────────────────────────────────────────────────────────────────────

  close(): void {
    if ((this.view !== "register" && this.view !== "update") || this.containerEl?.classList?.contains("is-closing")) {
      super.close();
      return;
    }
    if (!this.isEmbeddedPageSurface) this.confirmFormDiscard(() => super.close());
  }

  private confirmFormDiscard(dismiss: () => void): void {
    const request = this.teamFormRequest;
    if (this.view === "update" && request?.form === this.form && request.mode === "update" && request.result) {
      dismiss();
      return;
    }
    const updateSaving = this.view === "update"
      && this.rootEl?.querySelector('.molbio-inventory-form-submit[aria-busy="true"]');
    if (this.formDiscardPending || this.registerSaving || updateSaving) return;
    const badInput = Array.from(this.rootEl?.querySelectorAll("input") ?? []).some((input) => input.validity.badInput);
    if (JSON.stringify(this.form) === this.openingForm && !badInput) {
      dismiss();
      return;
    }
    const session = this.captureModalSession();
    const form = this.form;
    const view = this.view;
    const focus = this.lastFormFocus;
    this.formDiscardPending = true;
    void confirmDialog(this.app, {
      title: "Discard this draft?",
      message: "The values you typed will not be saved.",
      cancelText: "Keep editing",
      confirmText: "Discard",
      destructive: true,
    }).then((discard) => {
      if (!this.isModalSessionCurrent(session)) return;
      this.formDiscardPending = false;
      if (this.view !== view || this.form !== form) return;
      if (discard) dismiss();
      else if (focus && this.contentEl.contains(focus)) focus.focus({ preventScroll: true });
    });
  }

  private leaveForm(_source?: "escape"): void {
    if (this.onRegistered) {
      this.close();
      return;
    }
    const dismiss = () => {
      this.editingItem = null;
      this.form = createBlankForm();
      this.setView("table");
    };
    if (this.view === "register" || this.view === "update") this.confirmFormDiscard(dismiss);
    else dismiss();
  }

  private setView(next: InventoryModalView): void {
    const previous = this.view;
    this.view = next;
    if (next === "update" || (next === "register" && previous !== "register")) this.openingForm = JSON.stringify(this.form);
    this.renderActiveView();
    if (next === "table") {
      if (this.pendingRowFocusPath) this.focusInventoryRow(this.pendingRowFocusPath);
      else if (previous !== "table") (this.rootEl.querySelector<HTMLElement>(".molbio-inventory-register-cta")
        ?? this.searchInputEl)?.focus({ preventScroll: true });
    }
    void this.persistToSettings();
  }

  private setActiveInventoryRow(row: HTMLElement, syncButtons: boolean): void {
    const previous = this.activeRowEl;
    if (previous && previous !== row) {
      previous.tabIndex = -1;
      previous.querySelectorAll("button").forEach((button) => { button.tabIndex = -1; });
    }
    row.tabIndex = 0;
    if (syncButtons) {
      row.querySelectorAll("button").forEach((button) => { button.tabIndex = 0; });
    }
    this.activeRowEl = row;
  }

  private getExpiredItemsSet(): Set<InventoryItem> {
    const expired = this.index?.expired ?? [];
    if (!this.expiredItemsCache || this.expiredItemsCacheFor !== expired) {
      this.expiredItemsCache = new Set(expired);
      this.expiredItemsCacheFor = expired;
    }
    return this.expiredItemsCache;
  }

  private focusInventoryRow(path: string | null): void {
    const row = path && this.bodyEl?.querySelector<HTMLElement>(
      `.molbio-inventory-row[data-path="${cssEscape(path)}"]`,
    );
    if (row) {
      this.pendingRowFocusPath = null;
      this.setActiveInventoryRow(row, true);
      row.focus({ preventScroll: true });
    } else if (path) {
      this.pendingRowFocusPath = null;
      this.searchInputEl?.focus({ preventScroll: true });
    }
  }

  private async refreshInventoryIndex(): Promise<void> {
    const session = this.captureModalSession();
    const generation = ++this.inventoryRefreshGeneration;
    const index = await collectInventoryIndexAsync(this.app);
    if (!this.isModalSessionCurrent(session)) return;
    // Publish rebuilds on the same queue as path patches. A patch may have
    // captured the old index before this scan started, so publishing both
    // results in read-completion order could restore rows at obsolete paths.
    const publication = this.inventoryUpdateQueue.then(async () => {
      if (!this.isModalSessionCurrent(session)) return;
      if (generation !== this.inventoryRefreshGeneration) {
        if (this.inventoryFullRefreshPending && this.inventoryRefreshTimer === null) {
          this.inventoryRefreshTimer = window.setTimeout(() => {
            this.inventoryRefreshTimer = null;
            void this.refreshInventoryIndex();
          }, 120);
        }
        return;
      }
      this.inventoryFullRefreshPending = false;
      const emptyStateChanged = (this.index.items.length === 0) !== (index.items.length === 0);
      this.index = index;
      this.cacheBuiltFor = null;
      this.healthReport = buildInventoryHealthReport({
        index,
        journals: this.healthJournals,
        forkResolutions:this.healthForkResolutions,
        drift: this.healthContextReady ? this.buildHealthDrift(index.items) : undefined,
        legacyProperties: this.healthLegacyProperties,
      });
      if (this.view === "table") {
        if (emptyStateChanged) this.renderActiveView();
        else this.renderTableBody();
      }
      // Events received while a full snapshot was pending still get an
      // exact source update, even when the snapshot used an older cache hint.
      if (this.inventoryRefreshTimer === null) this.flushInventoryPathUpdates();
    });
    this.inventoryUpdateQueue = publication.catch((error) => { notify.error("Inventory refresh", error); });
    await this.inventoryUpdateQueue;
  }

  private flushInventoryPathUpdates(): void {
    if (this.inventoryPendingPaths.size === 0) return;
    const paths = [...this.inventoryPendingPaths];
    this.inventoryPendingPaths.clear();
    for (const path of paths) void this.updateInventoryPath(path);
  }

  private updateInventoryPath(path: string, exactSource?: string): Promise<void> {
    const session = this.captureModalSession();
    ++this.inventoryRefreshGeneration;
    this.inventoryUpdateQueue = this.inventoryUpdateQueue.then(async () => {
      if (!this.isModalSessionCurrent(session)) return;
      const next = await updateInventoryIndexForPath(this.app, this.index, path, exactSource);
      if (!this.isModalSessionCurrent(session)) return;
      if (next === this.index) return;
      const emptyStateChanged = (this.index.items.length === 0) !== (next.items.length === 0);
      this.index = next;
      this.cacheBuiltFor = null;
      this.healthLegacyProperties = this.healthLegacyProperties.filter((entry) => entry.path !== path);
      if (next.items.some((item) => item.path === path)) {
        const file = this.app.vault.getAbstractFileByPath(path);
        try {
          const source = exactSource ?? (file instanceof TFile ? await this.app.vault.cachedRead(file) : null);
          const draft = source ? previewInventoryLegacyPropertiesRepair(source, path) : null;
          if (draft) this.healthLegacyProperties.push({ path, changes: draft.changes });
        } catch (error) {
          this.healthLegacyProperties.push({ path, changes: [error instanceof Error ? error.message : String(error)], repairable: false });
        }
      }
      if (this.healthContextReady) {
        this.scheduleInventoryHealthReportRefresh();
      } else {
        this.healthReport = buildInventoryHealthReport({
          index: next,
          journals: this.healthJournals,
          forkResolutions:this.healthForkResolutions,
          legacyProperties: this.healthLegacyProperties,
        });
      }
      if (this.newlyRegisteredPath === path) {
        this.restoreLastViewedPage = true;
      }
      if (this.view === "table") {
        if (emptyStateChanged) this.renderActiveView();
        else this.renderTableBody();
      }
    }).catch((error) => { notify.error("Inventory refresh", error); });
    return this.inventoryUpdateQueue;
  }

  private refreshPlasmidHealthPaths(paths: readonly string[]): Promise<void> {
    const session = this.captureModalSession();
    this.plasmidHealthQueue = this.plasmidHealthQueue.then(async () => {
      if (!this.isModalSessionCurrent(session)) return;
      if (!this.healthContextReady) {
        await this.collectInventoryHealth(session);
        if (!this.isModalSessionCurrent(session) || !this.healthContextReady) return;
      }
      const notes = new Map(this.healthPlasmidNotes.map((note) => [note.path, note]));
      let changed = false;
      for (let index = 0; index < paths.length; index += 1) {
        if (index > 0 && index % INVENTORY_HEALTH_BATCH_SIZE === 0) await yieldInventoryTask();
        const path = paths[index];
        const file = this.app.vault.getAbstractFileByPath(path);
        if (!(file instanceof TFile)) continue;
        const source = await this.app.vault.cachedRead(file);
        if (!this.isModalSessionCurrent(session)) return;
        const frontmatter = extractFrontmatterRecord(source);
        const previous = notes.get(path)?.frontmatter;
        if (!INVENTORY_STOCK_LIST_KEYS.some((key) =>
          Object.prototype.hasOwnProperty.call(frontmatter ?? {}, key)
          || Object.prototype.hasOwnProperty.call(previous ?? {}, key))) continue;
        notes.set(path, { path, frontmatter });
        changed = true;
      }
      if (!changed) return;
      this.healthPlasmidNotes = [...notes.values()];
      this.scheduleInventoryHealthReportRefresh();
    }).catch((error) => { notify.error("Inventory health", error); });
    return this.plasmidHealthQueue;
  }

  /** Publish a successful registration from its exact saved bytes in place. */
  private publishSavedInventoryPath(
    path: string,
    source: string,
    item: InventoryItem,
    session: number,
  ): void {
    if (!this.isModalSessionCurrent(session)) return;
    // Invalidate an older full-vault inventory refresh before replacing the
    // current snapshot. Its eventual publication will retry or be discarded.
    ++this.inventoryRefreshGeneration;
    const reservedIds = this.inventoryIdsForCurrentIndex();
    reservedIds.add(normalizeInventoryIdentity(item.id));
    const frontmatter = parseInventoryFrontmatterMarkdown(source, path);
    const next = updateInventoryIndexPath(this.index, path, frontmatter);
    const emptyStateChanged = (this.index.items.length === 0) !== (next.items.length === 0);
    this.index = next;
    this.cacheBuiltFor = null;
    this.inventoryIdCacheFor = next;
    this.inventoryIdCache = reservedIds;
    this.healthLegacyProperties = this.healthLegacyProperties.filter((entry) => entry.path !== path);
    try {
      const draft = previewInventoryLegacyPropertiesRepair(source, path);
      if (draft) this.healthLegacyProperties.push({ path, changes: draft.changes });
    } catch (error) {
      this.healthLegacyProperties.push({
        path,
        changes: [error instanceof Error ? error.message : String(error)],
        repairable: false,
      });
    }
    if (this.healthContextReady) {
      this.scheduleInventoryHealthReportRefresh();
    } else {
      this.healthReport = buildInventoryHealthReport({
        index: next,
        journals: this.healthJournals,
        forkResolutions:this.healthForkResolutions,
        legacyProperties: this.healthLegacyProperties,
      });
    }
    if (this.newlyRegisteredPath === path) this.restoreLastViewedPage = true;
    if (this.view === "table") {
      if (emptyStateChanged) this.renderActiveView();
      else this.renderTableBody();
    }
  }

  private updateSavedPathAfterPaint(path: string, source: string, session: number): void {
    if (typeof window === "undefined") return;
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        if (this.isModalSessionCurrent(session)) void this.updateInventoryPath(path, source);
      });
    });
  }

  private renderActiveView(): void {
    if (this.view === "register" && this.registerSaving) return;
    this.lastFormFocus = null;
    this.plasmidSuggest?.close();
    this.plasmidSuggest = null;
    ++this.inventoryTableRenderGeneration;
    this.rootEl.empty();
    // Fade in the new view using opacity only (no transform) so transitions
    // never shift layout or jump scroll positions.
    if (!prefersReducedMotion()) {
      this.rootEl.addClass("molbio-inventory-fade-in");
      const session = this.captureModalSession();
      const renderedRoot = this.rootEl;
      window.setTimeout(() => {
        if (!this.isModalSessionCurrent(session) || this.rootEl !== renderedRoot) return;
        renderedRoot.removeClass("molbio-inventory-fade-in");
      }, 200);
    }
    if (this.view === "table") {
      this.renderTableView();
    } else if (this.view === "register") {
      this.renderFormView({ mode: "register" });
    } else {
      this.renderFormView({ mode: "update" });
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Table view
  // ──────────────────────────────────────────────────────────────────────

  private renderTableView(): void {
    const wrap = this.rootEl.createDiv({ cls: "molbio-inventory-table-wrap" });
    this.renderHeader(wrap);
    this.bodyEl = wrap.createDiv({ cls: "molbio-inventory-body" });
    this.renderTableBody();
    // Sticky picker footer below the scrollable body.
    if (this.pickerMode === "msa-pick") {
      this.renderPickerFooter(wrap);
    }
  }

  private renderHeader(parent: HTMLElement): void {
    const header = parent.createDiv({ cls: "molbio-inventory-header" });
    this.headerEl = header;

    // Stats + kbd hints line. Stats live-region is announced; kbd chips are
    // aria-hidden because the underlying controls expose their actions through
    // labels and visible button text, not native hover titles.
    const statsRow = header.createDiv({ cls: "molbio-inventory-stats-row" });
    const stats = statsRow.createDiv({
      cls: "molbio-inventory-stats",
      attr: { role: "status", "aria-live": "polite" },
    });
    this.statsEl = stats;
    if (this.pickerMode !== "msa-pick" && this.index.items.length) statsRow.createSpan({
      cls: "molbio-inventory-form-shortcut-hint",
      text: "On a row, press Right arrow for actions.",
    });
    // The stats row stays visible on an empty inventory, unlike the filter
    // row below, so the team entry is reachable before any stock exists.
    // A vault that is not in a team shows no team controls; the palette's "Team inventory: Open" still reaches setup.
    if (this.pickerMode !== "msa-pick" && teamInventoryAccessMode(this.app.vault) !== "single") this.renderTeamInventoryEntry(statsRow);

    // Filter row.
    const row = header.createDiv({ cls: "molbio-inventory-filter-row" });
    // An empty vault has nothing to filter — hide the whole toolbar
    // (search / kind / status / location / reset / export) so the empty-state
    // hero is the sole focus. The "N items · N kinds" stats row above stays. The
    // toolbar returns the moment items exist (a re-render rebuilds it unstyled).
    if (
      this.index.items.length === 0 ||
      (this.pickerMode === "msa-pick" && this.countInventorySequences() === 0)
    ) {
      row.hide();
    }

    const search = row.createEl("input", {
      type: "search",
      cls: "molbio-inventory-search",
      attr: {
        placeholder: "Search barcode, ID, name, tag…",
        "aria-label": "Search inventory items",
      },
    });
    search.value = this.search;
    this.searchInputEl = search;
    // Keep the search input mounted so the table refresh preserves its focus.
    const debouncedSearch = rafDebounce(() => {
      this.inventoryPage = 1;
      this.restoreLastViewedPage = false;
      this.renderTableBody();
      void this.persistToSettings();
    });
    search.addEventListener("input", () => {
      this.search = search.value;
      debouncedSearch();
    });
    search.addEventListener("keydown", (ev) => {
      if (ev.key !== "ArrowDown" || this.pickerMode === "msa-pick") return;
      ev.preventDefault();
      // Follow any search input queued for this frame before entering a row.
      requestAnimationFrame(() => this.bodyEl?.querySelector<HTMLElement>(".molbio-inventory-row")?.focus());
    });

    const kindSelect = row.createEl("select", {
      cls: "molbio-inventory-filter-select",
      attr: { "aria-label": "Filter by kind" },
    });
    appendOption(kindSelect, "all", "All kinds");
    for (const k of ALL_KINDS) appendOption(kindSelect, k, prettifyKind(k));
    kindSelect.value = this.filterKind;
    this.kindSelectEl = kindSelect;
    kindSelect.addEventListener("change", () => {
      const v = kindSelect.value;
      this.filterKind = v === "all" ? "all" : (v as InventoryItemKind);
      this.inventoryPage = 1;
      this.restoreLastViewedPage = false;
      this.renderTableBody();
      void this.persistToSettings();
    });

    if (this.pickerMode !== "msa-pick") {
      const statusSelect = row.createEl("select", {
        cls: "molbio-inventory-filter-select",
        attr: { "aria-label": "Filter by status" },
      });
      appendOption(statusSelect, "all", "All statuses");
      for (const s of ALL_STATUSES) appendOption(statusSelect, s, prettifyStatus(s));
      statusSelect.value = this.filterStatus;
      this.statusSelectEl = statusSelect;
      statusSelect.addEventListener("change", () => {
        const v = statusSelect.value;
        this.filterStatus = v === "all" ? "all" : (v as InventoryStatus);
        this.restockOnly = false;
        this.inventoryPage = 1;
        this.restoreLastViewedPage = false;
        this.renderTableBody();
        void this.persistToSettings();
      });

      const locationInput = row.createEl("input", {
        type: "text",
        cls: "molbio-inventory-location-input",
        attr: {
          placeholder: "Location",
          "aria-label": "Filter by location",
        },
      });
      locationInput.value = this.filterLocation;
      this.locationInputEl = locationInput;
      const debouncedLocation = rafDebounce(() => {
        this.inventoryPage = 1;
        this.restoreLastViewedPage = false;
        this.renderTableBody();
        void this.persistToSettings();
      });
      locationInput.addEventListener("input", () => {
        this.filterLocation = locationInput.value;
        debouncedLocation();
      });

      this.plasmidScopeChipEl = null;
      if (this.filterPlasmid) {
        const scope = this.filterPlasmid;
        const chip = row.createEl("button", {
          cls: "molbio-inventory-reset-chip molbio-inventory-plasmid-scope",
          attr: {
            type: "button",
            "aria-label": `Showing stocks of ${scope.label}. Show all items`,
          },
        });
        const chipIcon = chip.createSpan({ cls: "molbio-inventory-reset-icon" });
        setIcon(chipIcon, "package");
        chip.createSpan({ text: `Stocks of ${scope.label}` });
        const clearIcon = chip.createSpan({ cls: "molbio-inventory-reset-icon" });
        setIcon(clearIcon, "x");
        chip.addEventListener("click", () => this.clearPlasmidScope());
        this.plasmidScopeChipEl = chip;
      }
    } else {
      this.statusSelectEl = null;
      this.locationInputEl = null;
    }

    const reset = row.createEl("button", {
      cls: "molbio-inventory-reset-chip",
      attr: {
        type: "button",
        "aria-label": "Reset inventory filters",
      },
    });
    const resetIcon = reset.createSpan({ cls: "molbio-inventory-reset-icon" });
    setIcon(resetIcon, "rotate-ccw");
    reset.createSpan({ text: "Reset" });
    reset.addEventListener("click", () => this.resetFilters());
    this.resetChipEl = reset;

    // Excalidraw export chip (hidden in picker mode).
    if (this.pickerMode === "msa-pick") {
      // In picker mode, the Excalidraw export chip is not relevant.
      this.refreshStats();
      return;
    }

    // Export keeps the table format and the graph drawing separate.
    const exportChip = row.createEl("button", {
      cls: "molbio-inventory-reset-chip molbio-inventory-export-chip",
      attr: {
        type: "button",
        "aria-label": "Export inventory",
        "aria-haspopup": "menu",
      },
    });
    const exportIcon = exportChip.createSpan({ cls: "molbio-inventory-reset-icon" });
    setIcon(exportIcon, "image-down");
    exportChip.createSpan({ text: "Export" });
    exportChip.addEventListener("click", () => {
      const menu = new Menu();
      menu.addItem((item) => item.setTitle("CSV of visible rows").setIcon("table")
        .onClick(() => void this.exportVisibleInventoryCsv()));
      menu.addItem((item) => item.setTitle("Graph drawing (Excalidraw)").setIcon("image-down")
        .onClick(() => void this.exportInventoryToExcalidraw(exportChip, exportIcon)));
      const rect = exportChip.getBoundingClientRect();
      menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 }, exportChip.ownerDocument);
    });

    // The icon shows only in a narrow pane, where the four tool chips lose their words (CSS); the word stays in the DOM.
    const importChip = row.createEl("button", {
      cls: "molbio-inventory-reset-chip",
      attr: { type: "button", "aria-label": "Import CSV file" },
    });
    setIcon(importChip.createSpan({ cls: "molbio-inventory-reset-icon molbio-inventory-import-icon" }), "upload");
    importChip.createSpan({ text: "Import CSV" });
    const importSession = this.captureModalSession();
    importChip.addEventListener("click", () => {
      void import("./inventory-bulk-import-modal").then(({ InventoryBulkImportModal }) => {
        if (this.isModalSessionCurrent(importSession)) new InventoryBulkImportModal(this.app, this.plugin).open();
      });
    });

    const mapChip = row.createEl("button", {
      cls: "molbio-inventory-reset-chip molbio-inventory-map-chip",
      attr: { type: "button", "aria-label": "Open the freezer map" },
    });
    setIcon(mapChip.createSpan({ cls: "molbio-inventory-reset-icon" }), "layout-grid");
    mapChip.createSpan({ text: "Freezer map" });
    mapChip.addEventListener("click", () => this.openFreezerMap());

    // The primary action sits at the right end of the toolbar. The picker mode
    // returned above, so this never shows there — users are selecting, not
    // registering. It is also hidden on the empty vault: when there are no items
    // the hero (renderEmptyVault) presents the typed cards + a single "Register
    // new item" CTA, so this header CTA would be a second, co-equal generic
    // register button. Show it only once items exist (table state, incl.
    // filtered-to-zero) where it is the sole register entry point.
    if (this.index.items.length > 0) {
      const cta = createActionButton(row, {
        text: "Register new item",
        cta: true,
        cls: "molbio-inventory-register-cta",
        onClick: () => {
          this.editingItem = null;
          this.form = createBlankForm(this.lastRegisteredKind ?? undefined);
          if (this.lastRegisteredLocation) {
            this.form.location = { ...this.lastRegisteredLocation };
            this.form.location.well = nextInventoryWell(this.form.location.well ?? "");
          }
          this.setView("register");
        },
      });
      cta.type = "button";
      cta.setAttribute("aria-label", "Register new item in inventory");

    }

    this.refreshStats();
  }

  /**
   * Entry to the team inventory dashboard. It only calls the opener the host
   * injects, so this modal imports no team code. A host without the opener
   * gets a disabled button with a visible reason.
   */
  private renderTeamInventoryEntry(parent: HTMLElement): void {
    const plugin = this.plugin;
    const open = plugin?.openTeamInventoryModal ? () => plugin.openTeamInventoryModal!() : null;
    const button = createActionButton(parent, {
      text: "Team inventory",
      cls: "molbio-inventory-team-entry",
      disabled: !open,
      onClick: () => {
        if (!open || button.disabled) return;
        // Hold the button until the opener settles so a double click opens one dashboard.
        button.disabled = true;
        button.setAttribute("aria-busy", "true");
        void open()
          .catch((error) => notify.error("Open team inventory", error))
          .finally(() => {
            button.disabled = false;
            button.removeAttribute("aria-busy");
          });
      },
    });
    if (open) return;
    const reason = parent.createSpan({
      cls: "molbio-inventory-form-shortcut-hint molbio-inventory-team-entry-reason",
      text: "Team inventory opens from the Inventory page, not this window.",
      attr: { id: `${this.inventoryTableId}-team-entry-reason` },
    });
    button.setAttribute("aria-describedby", reason.id);
  }

  /**
   * a pick in the Sort menu redraws the table and the button that opened the menu is gone. Put keyboard focus on
   * the redrawn Sort button, once now and once after the menu has closed (closing the menu can hand focus to the page).
   */
  private refocusNarrowSort(): void {
    const focusSort = () => this.bodyEl?.querySelector<HTMLElement>(".molbio-inventory-sort-narrow")?.focus({ preventScroll: true });
    focusSort();
    // the retry is queued, so it belongs to this open of the window: a close (or a newer pick) cancels it.
    if (this.narrowSortFocusTimer !== null) window.clearTimeout(this.narrowSortFocusTimer);
    const session = this.captureModalSession();
    this.narrowSortFocusTimer = window.setTimeout(() => {
      this.narrowSortFocusTimer = null;
      if (!this.isModalSessionCurrent(session)) return;
      const active = this.bodyEl?.ownerDocument.activeElement;
      if (!active || active === active.ownerDocument.body) focusSort();
    }, 0);
  }

  private renderTableBody(focusControl?: "previous" | "next"): void {
    const focusedPath = this.bodyEl?.contains(document.activeElement)
      ? (document.activeElement as HTMLElement).closest<HTMLElement>(".molbio-inventory-row")?.dataset.path ?? null
      : null;
    const generation = ++this.inventoryTableRenderGeneration;
    const session = this.captureModalSession();
    const body = this.bodyEl;
    if (!body) return;
    this.cancelInventoryPaginationFocus?.();
    this.cancelInventoryPaginationFocus = null;
    body.empty();

    const rows = this.sortedTableRows();
    this.refreshStats(rows.length);

    if (this.index.items.length === 0 && this.pickerMode !== "msa-pick") {
      this.renderEmptyVault(body);
      return;
    }
    if (rows.length === 0) {
      this.renderEmptyResults(body);
      return;
    }

    const revealPath = this.pickerMode !== "msa-pick" ? this.newlyRegisteredPath : null;
    const restoredPath = this.pickerMode !== "msa-pick" && this.restoreLastViewedPage
      ? this.plugin?.settings?.inventoryViewerState?.lastViewedItemPath
      : undefined;
    const lastPath = revealPath ?? restoredPath ?? null;
    if (lastPath) {
      const lastIndex = rows.findIndex((item) => item.path === lastPath);
      if (lastIndex >= 0) this.inventoryPage = Math.floor(lastIndex / DEFAULT_INVENTORY_PAGE_SIZE) + 1;
    }
    this.restoreLastViewedPage = false;
    const page = paginateInventoryRows(rows, this.inventoryPage);
    this.inventoryPage = page.page;
    const paginationStatusId = `${this.inventoryTableId}-pagination-status`;

    const tableWrap = body.createDiv({ cls: "molbio-inventory-table-scroll" });
    const table = tableWrap.createEl("table", {
      cls: this.pickerMode === "msa-pick" ? "molbio-inventory-table molbio-inventory-table--picker" : "molbio-inventory-table",
      attr: {
        id: this.inventoryTableId,
        role: "table",
        "aria-rowcount": String(page.totalRows + 1),
        "aria-describedby": paginationStatusId,
      },
    });
    table.createEl("caption", {
      cls: "molbio-sr-only",
      text: this.pickerMode === "msa-pick" ? "Inventory items" : "Inventory items. Enter opens the note. Tab for actions.",
      attr: { id: `${this.inventoryTableId}-help` },
    });
    const thead = table.createEl("thead");
    const headRow = thead.createEl("tr");
    headRow.setAttribute("aria-rowindex", "1");
    // In picker mode, prepend a "Select" column and drop the Export chip.
    const colLabels = this.pickerMode === "msa-pick"
      ? ["Select", "", "ID", "Name", "Kind", "Sequence"]
      : ["", "Name", "Kind", "Location", "Status", "Amount", "Expiry", "Actions"];
    for (const label of colLabels) {
      const th = headRow.createEl("th");
      th.setAttribute("scope", "col");
      if (label === "Select") th.addClass("molbio-inventory-th-select");
      const key = label.toLowerCase() as InventorySortKey;
      if (this.pickerMode !== "msa-pick" && ["id", "name", "kind", "location", "status", "amount", "expiry"].includes(key)) {
        const button = th.createEl("button", {
          cls: "molbio-inventory-sort-button",
          text: label,
          attr: { type: "button", "aria-label": `Sort by ${label.toLowerCase()}` },
        });
        if (this.sortKey === key) {
          th.setAttribute("aria-sort", this.sortDirection === "asc" ? "ascending" : "descending");
          button.createSpan({ text: this.sortDirection === "asc" ? " ↑" : " ↓", attr: { "aria-hidden": "true" } });
        }
        const sortBy = (sortKey: InventorySortKey) => {
          this.sortDirection = this.sortKey === sortKey && this.sortDirection === "asc" ? "desc" : "asc";
          this.sortKey = sortKey;
          this.inventoryPage = 1;
          this.renderTableBody();
        };
        button.addEventListener("click", () => sortBy(key));
        if (key === "name") {
          // a narrow pane folds Kind, Location and Expiry under the name (CSS). Their sorts move into one "Sort"
          // menu here, shown only in that pane, so no sort a wide table has is lost and the active one stays visible.
          const folded: Array<[InventorySortKey, string]> = [["kind", "Kind"], ["location", "Location"], ["expiry", "Expiry"]];
          const active = folded.find(([foldedKey]) => foldedKey === this.sortKey);
          const arrow = this.sortDirection === "asc" ? "↑" : "↓";
          const sortMenu = th.createEl("button", {
            cls: "molbio-inventory-sort-narrow",
            text: active ? `${active[1]} ${arrow}` : "Sort ▾",
            attr: {
              type: "button",
              "aria-haspopup": "menu",
              "aria-label": active
                ? `Sort by kind, location or expiry; sorted by ${active[1].toLowerCase()}, ${this.sortDirection === "asc" ? "ascending" : "descending"}`
                : "Sort by kind, location or expiry",
            },
          });
          sortMenu.addEventListener("click", () => {
            const menu = new Menu();
            for (const [foldedKey, text] of folded) {
              menu.addItem((entry) => entry.setTitle(this.sortKey === foldedKey ? `${text} ${arrow}` : text).onClick(() => {
                sortBy(foldedKey);
                this.refocusNarrowSort();
              }));
            }
            const rect = sortMenu.getBoundingClientRect();
            menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 }, sortMenu.ownerDocument);
          });
        }
      } else if (label === "Actions") {
        // A narrow pane shows only the More button here; the name stays for screen readers.
        th.createSpan({ text: label, cls: "molbio-inventory-th-actions-label" });
      } else th.setText(label);
    }

    const tbody = table.createEl("tbody");
    this.activeRowEl = null;

    let batchSize = page.rows.length;
    if (this.newlyRegisteredPath !== null) batchSize = INVENTORY_TABLE_RENDER_BATCH_SIZE;
    else if (this.pickerMode !== "msa-pick" && this.index.items.length >= LARGE_INVENTORY_MIN_ITEMS && !lastPath && !focusedPath) {
      batchSize = LARGE_INVENTORY_ROW_BATCH_SIZE;
    }
    if (page.rows.length > batchSize) {
      const revealIndex = lastPath
        ? page.rows.findIndex((item) => item.path === lastPath)
        : -1;
      let nextIndex: number;
      if (revealIndex >= 0) {
        this.appendInventoryTableRow(tbody, page, revealIndex, true);
        this.revealInventoryTableRow(tableWrap, lastPath);
        nextIndex = 0;
      } else {
        nextIndex = batchSize;
        this.appendInventoryTableRows(tbody, page, 0, nextIndex);
      }
      // Start with a small visible batch. Fill the rest in two turns on a full page.
      const fillBatchSize = this.newlyRegisteredPath === null ? LARGE_INVENTORY_ROW_FILL_BATCH_SIZE : batchSize;
      this.renderInventoryRowsInChunks(tbody, tableWrap, page, nextIndex, lastPath, generation, session, revealIndex, fillBatchSize);
    } else {
      this.appendInventoryTableRows(tbody, page, 0, page.rows.length);
      this.revealInventoryTableRow(tableWrap, lastPath);
    }
    this.renderInventoryPagination(body, page, focusControl);
    if (this.pickerMode !== "msa-pick") {
      const firstRow = body.querySelector<HTMLElement>(".molbio-inventory-row");
      if (firstRow) this.setActiveInventoryRow(firstRow, false);
    }
    if (focusedPath && !focusControl) this.focusInventoryRow(focusedPath);
  }

  private appendInventoryTableRows(
    tbody: HTMLTableSectionElement,
    page: InventoryPage<InventoryItem>,
    start: number,
    end: number,
    options: { ordered?: boolean; skipIndex?: number } = {},
  ): void {
    if (start >= end) return;
    if (options.ordered === true) {
      const doc = tbody.ownerDocument;
      const beforeReveal = doc.createDocumentFragment();
      const afterReveal = doc.createDocumentFragment();
      const staging = doc.createElement("tbody");
      let revealBoundaryRowIndex = Infinity;
      let revealAnchor: Element | null = null;
      const skipIndex = options.skipIndex ?? -1;
      if (skipIndex >= 0) {
        revealBoundaryRowIndex = page.startIndex + skipIndex + 2;
        revealAnchor = Array.from(tbody.rows).find(
          (row) => Number(row.getAttribute("aria-rowindex")) > page.startIndex + Math.min(start, skipIndex) + 2,
        ) ?? null;
      }
      for (let index = start; index < end; index += 1) {
        if (index === skipIndex) continue;
        const tr = this.renderItemRow(staging, page.rows[index]);
        const rowIndex = page.startIndex + index + 2;
        tr.setAttribute("aria-rowindex", String(rowIndex));
        if (skipIndex >= 0 && rowIndex > revealBoundaryRowIndex) {
          afterReveal.appendChild(tr);
        } else {
          beforeReveal.appendChild(tr);
        }
      }
      if (beforeReveal.childNodes.length > 0) {
        if (revealAnchor) tbody.insertBefore(beforeReveal, revealAnchor);
        else if (tbody.rows.length > 0 && skipIndex < 0) {
          for (const tr of Array.from(beforeReveal.childNodes) as HTMLTableRowElement[]) {
            const rowIndex = Number(tr.getAttribute("aria-rowindex"));
            const before = Array.from(tbody.rows).find((row) => Number(row.getAttribute("aria-rowindex")) > rowIndex);
            if (before) tbody.insertBefore(tr, before);
            else tbody.appendChild(tr);
          }
        } else {
          tbody.appendChild(beforeReveal);
        }
      }
      if (afterReveal.childNodes.length > 0) {
        tbody.appendChild(afterReveal);
      }
      return;
    }
    const doc = tbody.ownerDocument;
    const staging = doc.createElement("tbody");
    const fragment = doc.createDocumentFragment();
    for (let index = start; index < end; index += 1) {
      if (index === options.skipIndex) continue;
      const tr = this.renderItemRow(staging, page.rows[index]);
      const rowIndex = page.startIndex + index + 2;
      tr.setAttribute("aria-rowindex", String(rowIndex));
      fragment.appendChild(tr);
    }
    if (fragment.childNodes.length > 0) tbody.appendChild(fragment);
  }

  private appendInventoryTableRow(
    tbody: HTMLTableSectionElement,
    page: InventoryPage<InventoryItem>,
    index: number,
    ordered: boolean,
  ): void {
    const tr = this.renderItemRow(tbody, page.rows[index]);
    const rowIndex = page.startIndex + index + 2;
    tr.setAttribute("aria-rowindex", String(rowIndex));
    if (!ordered) return;
    const before = Array.from(tbody.rows).find((row) => Number(row.getAttribute("aria-rowindex")) > rowIndex);
    if (before) tbody.insertBefore(tr, before);
  }

  private renderInventoryRowsInChunks(
    tbody: HTMLTableSectionElement,
    tableWrap: HTMLElement,
    page: InventoryPage<InventoryItem>,
    start: number,
    lastPath: string | null,
    generation: number,
    session: number,
    revealIndex: number,
    batchSize: number,
  ): void {
    let next = start;
    let timer: number;
    const appendNext = () => {
      if (generation !== this.inventoryTableRenderGeneration || !this.isModalSessionCurrent(session) || !tbody.isConnected) return;
      const end = Math.min(next + batchSize, page.rows.length);
      this.appendInventoryTableRows(tbody, page, next, end, { ordered: next < revealIndex, skipIndex: revealIndex });
      next = end;
      if (next < page.rows.length) timer = window.setTimeout(appendNext, 0);
      else this.revealInventoryTableRow(tableWrap, lastPath);
    };
    if (revealIndex < 0) {
      // Make the next row available to the existing ArrowDown handler even
      // if the user reaches the end of the mounted rows before the timer.
      tbody.addEventListener("keydown", (event) => {
        if (event.key !== "ArrowDown" || event.target !== tbody.lastElementChild || next >= page.rows.length) return;
        window.clearTimeout(timer);
        appendNext();
      }, { capture: true });
    }
    timer = window.setTimeout(appendNext, 0);
  }

  private revealInventoryTableRow(tableWrap: HTMLElement, lastPath: string | null): void {
    if (!lastPath) return;
    const row = tableWrap.querySelector<HTMLElement>(
      `.molbio-inventory-row[data-path="${cssEscape(lastPath)}"]`,
    );
    if (!row) return;
    row.scrollIntoView?.({ block: "nearest", behavior: prefersReducedMotion() ? "auto" : "smooth" });
    if (lastPath === this.newlyRegisteredPath) this.highlightNewlyRegisteredRow(row, lastPath);
  }

  private highlightNewlyRegisteredRow(row: HTMLElement, path: string): void {
    row.addClass("molbio-inventory-row--new");
    if (this.newlyRegisteredHighlightTimer !== null) return;
    this.newlyRegisteredHighlightTimer = window.setTimeout(() => {
      this.newlyRegisteredHighlightTimer = null;
      if (this.newlyRegisteredPath !== path) return;
      this.newlyRegisteredPath = null;
      this.bodyEl?.querySelector<HTMLElement>(
        `.molbio-inventory-row[data-path="${cssEscape(path)}"]`,
      )?.removeClass("molbio-inventory-row--new");
    }, 2200);
  }

  private beginNewlyRegisteredReveal(path: string): void {
    this.pendingRowFocusPath = path;
    if (this.newlyRegisteredHighlightTimer !== null) window.clearTimeout(this.newlyRegisteredHighlightTimer);
    this.newlyRegisteredHighlightTimer = null;
    if (this.newlyRegisteredPath) {
      this.bodyEl?.querySelector<HTMLElement>(
        `.molbio-inventory-row[data-path="${cssEscape(this.newlyRegisteredPath)}"]`,
      )?.removeClass("molbio-inventory-row--new");
    }
    this.newlyRegisteredPath = path;
  }

  private renderInventoryPagination(
    parent: HTMLElement,
    page: InventoryPage<InventoryItem>,
    focusControl?: "previous" | "next",
  ): void {
    if (page.totalPages <= 1) return;
    const statusId = `${this.inventoryTableId}-pagination-status`;
    const nav = parent.createEl("nav", {
      cls: "molbio-inventory-pagination",
      attr: { "aria-label": "Inventory table pages" },
    });
    const summary = nav.createDiv({ cls: "molbio-inventory-pagination-summary" });
    summary.createSpan({
      cls: "molbio-inventory-pagination-range",
      text: `Items ${(page.startIndex + 1).toLocaleString()}–${page.endIndex.toLocaleString()} of ${page.totalRows.toLocaleString()}`,
    });
    const status = summary.createSpan({
      cls: "molbio-inventory-pagination-page",
      text: `Page ${page.page.toLocaleString()} of ${page.totalPages.toLocaleString()}`,
      attr: {
        id: statusId,
        role: "status",
        "aria-live": "polite",
        tabindex: "-1",
      },
    });
    const controls = nav.createDiv({ cls: "molbio-inventory-pagination-controls" });
    const previous = controls.createEl("button", {
      cls: "molbio-inventory-page-btn molbio-inventory-page-prev",
      text: "Previous",
      attr: {
        type: "button",
        "aria-controls": this.inventoryTableId,
        "aria-label": `Previous inventory page${page.hasPrevious ? `, page ${page.page - 1}` : ""}`,
      },
    });
    previous.disabled = !page.hasPrevious;
    previous.addEventListener("click", () => {
      if (!page.hasPrevious) return;
      this.inventoryPage = page.page - 1;
      this.renderTableBody("previous");
    });

    const next = controls.createEl("button", {
      cls: "molbio-inventory-page-btn molbio-inventory-page-next",
      text: "Next",
      attr: {
        type: "button",
        "aria-controls": this.inventoryTableId,
        "aria-label": `Next inventory page${page.hasNext ? `, page ${page.page + 1}` : ""}`,
      },
    });
    next.disabled = !page.hasNext;
    next.addEventListener("click", () => {
      if (!page.hasNext) return;
      this.inventoryPage = page.page + 1;
      this.renderTableBody("next");
    });

    if (focusControl) {
      const session = this.captureModalSession();
      const preferred = focusControl === "previous" ? previous : next;
      const target = preferred.disabled ? status : preferred;
      this.cancelInventoryPaginationFocus = scheduleInventoryPaginationFocus(
        target,
        () => this.isModalSessionCurrent(session) && this.inventoryPage === page.page,
        window.requestAnimationFrame.bind(window),
        window.cancelAnimationFrame.bind(window),
      );
    }
  }

  private renderItemRow(tbody: HTMLElement, item: InventoryItem): HTMLTableRowElement {
    // Both picker and ordinary Inventory surfaces use the same authoritative
    // metadata-cache sequence lookup. Never manufacture an empty cart entry.
    const itemSeq = this.getItemSequence(item);
    const hasSeq = itemSeq !== undefined;

    const tr = tbody.createEl("tr", { cls: "molbio-inventory-row" });
    tr.setAttribute("data-path", item.path);
    tr.setAttribute("tabindex", "-1");
    tr.setAttribute("role", "row");
    tr.dataset.inventoryRowLabel = `${item.id} — ${item.name}`;
    tr.addEventListener("focus", () => {
      this.setActiveInventoryRow(tr, true);
    });

    // Status pill is hue-tinted, so attaching it as a class to the row gives
    // a subtle visual cue without a colored cell.
    tr.addClass(`molbio-inventory-row--${item.status}`);
    const isExpired = !!item.expiry && this.getExpiredItemsSet().has(item);
    if (isExpired) {
      tr.addClass("molbio-inventory-row--expired");
    }

    // Picker-mode row rendering branch.
    if (this.pickerMode === "msa-pick") {
      // Grey out items without a sequence field — they cannot be used in MSA.
      if (!hasSeq) {
        tr.addClass("molbio-inventory-picker-row--no-seq");
      }

      const isChecked = this.pickerSelected.has(item.id);

      // Select column — checkbox.
      const selectCell = tr.createEl("td", { cls: "molbio-inventory-cell molbio-inventory-cell-select" });
      const checkbox = selectCell.createEl("input", {
        type: "checkbox",
        cls: "molbio-inventory-picker-check",
        attr: {
          "aria-label": hasSeq
            ? `Select ${item.name || item.id} for MSA`
            : `${item.name || item.id} — no sequence, cannot select`,
          ...(isChecked ? { checked: "" } : {}),
          ...(hasSeq ? {} : { disabled: "" }),
        },
      }) as HTMLInputElement;
      checkbox.checked = isChecked;
      if (!hasSeq) checkbox.disabled = true;
      checkbox.addEventListener("change", (ev) => {
        ev.stopPropagation();
        this.togglePickerItem(item.id, checkbox.checked);
        if (checkbox.checked) {
          tr.addClass("molbio-inventory-picker-row--selected");
        } else {
          tr.removeClass("molbio-inventory-picker-row--selected");
        }
      });
      if (isChecked) tr.addClass("molbio-inventory-picker-row--selected");

      // Kind icon.
      const iconCell = tr.createEl("td", { cls: "molbio-inventory-cell molbio-inventory-cell-icon" });
      const iconEl = iconCell.createSpan({ cls: "molbio-inventory-kind-icon" });
      setIcon(iconEl, KIND_ICON[item.kind] ?? "box");
      iconEl.setAttribute("aria-hidden", "true");

      // ID. CSS ends a long ID in an ellipsis; the title keeps it readable.
      tr.createEl("td", {
        text: item.id,
        cls: "molbio-inventory-cell molbio-inventory-cell-id",
        attr: { title: item.id },
      });

      // Name.
      tr.createEl("td", { text: item.name || "(unnamed)", cls: "molbio-inventory-cell molbio-inventory-cell-name" });

      // Kind label.
      tr.createEl("td", { text: prettifyKind(item.kind), cls: "molbio-inventory-cell molbio-inventory-cell-kind" });

      // Sequence indicator.
      const seqCell = tr.createEl("td", { cls: "molbio-inventory-cell molbio-inventory-cell-seq" });
      if (hasSeq && itemSeq) {
        const seqPreview = seqCell.createSpan({
          cls: "molbio-inventory-picker-seq-preview",
          attr: {
            "aria-label": `${itemSeq.length} bp sequence available`,
            "data-sequence-preview": itemSeq.length > 40 ? itemSeq.slice(0, 40) + "…" : itemSeq,
          },
        });
        seqPreview.createSpan({
          cls: "molbio-inventory-picker-seq-len",
          text: `${itemSeq.length} bp`,
        });
      } else {
        seqCell.createSpan({
          cls: "molbio-inventory-picker-no-seq",
          text: "none",
        });
      }

      // Row click → toggle selection (if item has sequence).
      tr.addEventListener("click", (ev) => {
        if ((ev.target as HTMLElement).closest("input[type=checkbox]")) return;
        if (!hasSeq) return;
        checkbox.checked = !checkbox.checked;
        this.togglePickerItem(item.id, checkbox.checked);
        if (checkbox.checked) {
          tr.addClass("molbio-inventory-picker-row--selected");
        } else {
          tr.removeClass("molbio-inventory-picker-row--selected");
        }
      });
      tr.addEventListener("keydown", (ev) => {
        if (ev.target !== tr) return;
        if (ev.key === " " || ev.key === "Enter") {
          ev.preventDefault();
          if (!hasSeq) return;
          checkbox.checked = !checkbox.checked;
          this.togglePickerItem(item.id, checkbox.checked);
          if (checkbox.checked) {
            tr.addClass("molbio-inventory-picker-row--selected");
          } else {
            tr.removeClass("molbio-inventory-picker-row--selected");
          }
        }
      });

      return tr;
    }

    // ── View mode (default) — existing rendering below ────────────────────
    tr.setAttribute("aria-describedby", `${this.inventoryTableId}-help`);

    // Kind icon.
    const iconCell = tr.createEl("td", { cls: "molbio-inventory-cell molbio-inventory-cell-icon" });
    const iconEl = iconCell.createSpan({ cls: "molbio-inventory-kind-icon" });
    setIcon(iconEl, KIND_ICON[item.kind] ?? "box");
    iconEl.setAttribute("aria-hidden", "true");

    // Keep a distinct ID discoverable without spending a full table column.
    const nameCell = tr.createEl("td", {
      cls: "molbio-inventory-cell molbio-inventory-cell-name",
    });
    nameCell.createSpan({ text: item.name || "(unnamed)" });
    if (item.id !== item.name) {
      nameCell.createDiv({
        text: item.id,
        cls: "molbio-inventory-cell-id",
        attr: { title: item.id },
      });
    }
    // A narrow pane hides the Kind and Expiry columns; this line carries
    // them inside the row instead (CSS shows it only in that layout).
    nameCell.createDiv({
      cls: "molbio-inventory-cell-narrow-meta",
      text: [prettifyKind(item.kind), item.expiry ? `${isExpired ? "Expired" : "Expires"} ${item.expiry}` : ""]
        .filter(Boolean).join(" · "),
    });
    // the same narrow pane also folds Location under the name. A boxed stock's line keeps the freezer-map link
    // the Location column has, with the same single Tab stop per row.
    const narrowLocation = formatLocation(item.location);
    if (narrowLocation && item.location?.freezer && item.location?.box) {
      const link = nameCell.createEl("button", {
        cls: "molbio-inventory-cell-narrow-loc",
        text: narrowLocation,
        attr: { type: "button" },
      });
      link.tabIndex = -1;
      appendSrOnlyText(link, ", show in freezer map");
      link.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.openFreezerMap(item);
      });
    } else if (narrowLocation) {
      nameCell.createDiv({ cls: "molbio-inventory-cell-narrow-loc", text: narrowLocation });
    }

    // Kind label.
    tr.createEl("td", {
      text: prettifyKind(item.kind),
      cls: "molbio-inventory-cell molbio-inventory-cell-kind",
    });

    // Location. A boxed stock's location opens the freezer map at its well.
    const locationCell = tr.createEl("td", { cls: "molbio-inventory-cell molbio-inventory-cell-location" });
    const mapped = !!item.location?.freezer && !!item.location?.box;
    if (mapped) {
      const locationBtn = locationCell.createEl("button", {
        cls: "molbio-inventory-location-link",
        attr: { type: "button" },
      });
      // Each part is one unit, so a narrow cell breaks the line at a slash, never inside "Box C1".
      formatLocation(item.location).split(" / ").forEach((part, i) => {
        if (i) locationBtn.append(" / ");
        locationBtn.createSpan({ cls: "molbio-inventory-loc-part", text: part });
      });
      locationBtn.tabIndex = -1;
      appendSrOnlyText(locationBtn, ", show in freezer map");
      locationBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.openFreezerMap(item);
      });
    } else {
      locationCell.setText(formatLocation(item.location) || "—");
    }

    // Status pill.
    // Prefix a Lucide glyph so color-blind users get a
    // shape cue (✓ in-stock, ⚠ low, ✕ depleted, archive, ?) in addition
    // to the hue. Icon is `aria-hidden` — the pill's text + aria-label
    // already convey the status to assistive tech.
    const statusCell = tr.createEl("td", { cls: "molbio-inventory-cell molbio-inventory-cell-status" });
    const statusPill = statusCell.createSpan({
      cls: `molbio-inventory-status-pill molbio-inventory-status-pill--${item.status}`,
    });
    statusPill.setAttribute("aria-label", `Status: ${prettifyStatus(item.status)}`);
    const statusIcon = statusPill.createSpan({
      cls: "molbio-inventory-status-pill-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(statusIcon, statusIconName(item.status));
    statusPill.createSpan({
      cls: "molbio-inventory-status-pill-label",
      text: prettifyStatus(item.status),
    });

    // Amount.
    tr.createEl("td", {
      text: inventoryAmountLabel(item.amount) || "—",
      cls: "molbio-inventory-cell molbio-inventory-cell-amount",
    });

    // Expiry.
    const expiryCell = tr.createEl("td", { cls: "molbio-inventory-cell molbio-inventory-cell-expiry" });
    if (item.expiry) {
      const expirySpan = expiryCell.createSpan({ text: item.expiry });
      if (isExpired) {
        expirySpan.addClass("molbio-inventory-expiry--expired");
        expirySpan.setAttribute("aria-label", `${item.expiry}, past expiry`);
        expirySpan.dataset.inventoryState = "past-expiry";
      }
    } else {
      expiryCell.setText("—");
    }

    // Obsidian uses each action's aria-label as its hover tooltip too.
    const actionsCell = tr.createEl("td", { cls: "molbio-inventory-cell molbio-inventory-cell-actions" });
    const updateBtn = actionsCell.createEl("button", {
      cls: "clickable-icon molbio-inventory-action-btn",
      attr: {
        type: "button",
      },
    });
    updateBtn.tabIndex = -1;
    updateBtn.setAttribute("aria-label", `Update ${item.name}`);
    setIcon(updateBtn, "pencil");
    appendSrOnlyText(updateBtn, `Update ${item.name}`);
    updateBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      flashActionButton(updateBtn);
      void this.beginUpdate(item);
    });

    // Link button — disabled when no active note, since the action would no-op.
    const activeFile = this.app.workspace.getActiveFile();
    const canLink = !!activeFile && activeFile.extension.toLowerCase() === "md"
      && !activeFile.path.startsWith(`${INVENTORY_FOLDER}/`);
    // A backlink alone is not a complete relationship. Only render the row as
    // linked when the inventory note also points at this exact active plasmid
    // identity; otherwise the button remains actionable and repairs both sides.
    const alreadyLinked = canLink
      && this.linkedIdSet.has(normalizeInventoryIdentity(item.id))
      && samePlasmidPathIdentity(item.plasmidPath, activeFile?.path);
    const linkBtn = actionsCell.createEl("button", {
      cls: "clickable-icon molbio-inventory-action-btn molbio-inventory-action-btn--menu",
      attr: {
        type: "button",
      },
    });
    linkBtn.tabIndex = -1;
    const linkLabel = alreadyLinked
      ? `Already linked to ${activeFile?.basename ?? "the active note"}`
      : canLink
        ? `Link ${item.name} to ${activeFile?.basename ?? "active note"}`
        : item.plasmidPath ? "Change plasmid" : `Choose a plasmid for ${item.name}`;
    linkBtn.setAttribute("aria-label", linkLabel);
    if (alreadyLinked) {
      linkBtn.addClass("molbio-inventory-action-btn--linked");
      // Swap the icon to a check so "Linked" reads at a glance. Hidden text
      // below carries the full meaning for AT users.
      setIcon(linkBtn, "check");
      tr.addClass("molbio-inventory-row--linked");
    } else {
      setIcon(linkBtn, "link");
    }
    appendSrOnlyText(linkBtn, linkLabel);
    linkBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      flashActionButton(linkBtn);
      if (canLink) void this.linkToActiveConstruct(item);
      else void this.beginUpdate(item);
    });

    // per-row "Use / consume" affordance. Opens a compact sub-modal
    // that collects an amount draw and routes it through the engine's
    // transaction builder (OP_INVENTORY_TRANSACTION_BUILD), writing both the
    // transaction record and the item's decremented amount/status.
    // A word, as on the stock note card: "Use…" opens a dialog, so it reads as a verb.
    const consumeBtn = actionsCell.createEl("button", {
      text: "Use…",
      cls: "clickable-icon molbio-inventory-action-btn molbio-inventory-action-btn--text",
      attr: {
        type: "button",
      },
    });
    const canConsume = item.status !== "lost" && item.status !== "archived" && item.status !== "depleted"
      && (parseInventoryAmount(item.amount ?? "")?.value ?? 0) > 0;
    if (!canConsume) consumeBtn.remove();
    consumeBtn.tabIndex = -1;
    consumeBtn.setAttribute("aria-label", `Use or consume ${item.name}`);
    appendSrOnlyText(consumeBtn, `Use or consume ${item.name}`);
    consumeBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      flashActionButton(consumeBtn);
      void this.openConsumeModal(item);
    });

    const canDispose = item.status !== "archived" && item.status !== "lost";
    if (canDispose) {
      const disposeBtn = actionsCell.createEl("button", {
        cls: "clickable-icon molbio-inventory-action-btn molbio-inventory-action-btn--menu",
        attr: { type: "button" },
      });
      disposeBtn.tabIndex = -1;
      disposeBtn.setAttribute("aria-label", `Dispose ${item.name}`);
      setIcon(disposeBtn, "trash-2");
      appendSrOnlyText(disposeBtn, `Dispose ${item.name}`);
      disposeBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void this.openDisposeModal(item);
      });
    }

    // Per-row "Lot history" affordance. Lists the item's recorded
    // transactions (kind, before→after amount, timestamp, actor).
    const historyBtn = actionsCell.createEl("button", {
      cls: "clickable-icon molbio-inventory-action-btn molbio-inventory-action-btn--menu",
      attr: {
        type: "button",
      },
    });
    historyBtn.tabIndex = -1;
    historyBtn.setAttribute("aria-label", `Show lot history for ${item.name}`);
    setIcon(historyBtn, "history");
    appendSrOnlyText(historyBtn, `Show lot history for ${item.name}`);
    historyBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      flashActionButton(historyBtn);
      void this.openHistoryModal(item);
    });

    // Every row action in one menu: Right arrow on the row, or the More
    // button that stands in for the action buttons in a narrow pane.
    const showRowMenu = (anchor: HTMLElement) => {
      const menu = new Menu();
      if (item.plasmidPath) menu.addItem((action) => action.setTitle("Open plasmid").setIcon("dna").onClick(() => {
        const file = this.app.metadataCache.getFirstLinkpathDest?.(item.plasmidPath!, item.path)
          ?? this.resolvePlasmidFile(item.plasmidPath!);
        if (file) void this.app.workspace.openLinkText(file.path, item.path, this.preferredNavigationLeafMode);
        else notify.warn("Plasmid link no longer resolves. Choose the plasmid in Update.");
      }));
      menu.addItem((action) => action.setTitle(`Update ${item.name}`).setIcon("pencil").onClick(() => updateBtn.click()));
      menu.addItem((action) => action.setTitle(linkLabel).setIcon("link").onClick(() => linkBtn.click()));
      if (canConsume) menu.addItem((action) => action.setTitle(`Use or consume ${item.name}`).setIcon("minus-circle").onClick(() => consumeBtn.click()));
      if (canDispose) menu.addItem((action) => action.setTitle(`Dispose ${item.name}`).setIcon("trash-2").onClick(() => void this.openDisposeModal(item)));
      menu.addItem((action) => action.setTitle(`Lot history for ${item.name}`).setIcon("history").onClick(() => historyBtn.click()));
      if (mapped) menu.addItem((action) => action.setTitle("Show in freezer map").setIcon("layout-grid").onClick(() => this.openFreezerMap(item)));
      const rect = anchor.getBoundingClientRect();
      menu.showAtPosition({ x: rect.right, y: rect.top, left: true }, anchor.ownerDocument);
    };
    const moreBtn = actionsCell.createEl("button", {
      cls: "clickable-icon molbio-inventory-action-btn molbio-inventory-action-more",
      attr: { type: "button" },
    });
    moreBtn.tabIndex = -1;
    moreBtn.setAttribute("aria-label", `Show more actions for ${item.name}`);
    setIcon(moreBtn, "more-horizontal");
    appendSrOnlyText(moreBtn, `Show more actions for ${item.name}`);
    moreBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      showRowMenu(moreBtn);
    });

    // Row click → open underlying note.
    tr.addEventListener("click", () => this.openItemNote(item));
    tr.addEventListener("keydown", (ev) => {
      if (ev.target !== tr) return;
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        this.openItemNote(item);
      } else if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
        ev.preventDefault();
        const sibling = ev.key === "ArrowDown" ? tr.nextElementSibling : tr.previousElementSibling;
        const adjacent = sibling instanceof HTMLElement && sibling.classList.contains("molbio-inventory-row")
          ? sibling
          : null;
        const next = adjacent ?? (ev.key === "ArrowUp" ? this.searchInputEl : null);
        next?.focus({ preventScroll: true });
        next?.scrollIntoView?.({ block: "nearest" });
      } else if (ev.key === "ArrowRight") {
        ev.preventDefault();
        showRowMenu(tr);
      }
    });

    // selection chip (hidden by CSS when mode is off). Items with
    // no authoritative sequence expose no inert/lying add affordance.
    if (itemSeq) {
      const _selMode = (globalThis as Record<string, unknown>).__molbioMSASelMode as
        | { active: boolean; hasItem(id: string): boolean; toggleItem(item: unknown): string; syncChips(): void }
        | undefined;
      const _chipId = `inventory:${item.id}`;
      const _chipItem = {
        id: _chipId,
        name: item.name || item.id,
        sequence: itemSeq,
        quality: [] as number[],
        type: "FASTA",
        sourceLabel: `inventory: ${item.name || item.id}`,
        lengthBp: itemSeq.length,
      };
      const _isSelected = _selMode?.hasItem(_chipId) ?? false;
      const _chip = actionsCell.createEl("button", {
        cls: ["molbio-selection-chip", _isSelected ? "is-selected" : ""].filter(Boolean).join(" "),
        attr: {
          "data-selection-id": _chipId,
          "aria-pressed": String(_isSelected),
          "aria-label": _isSelected ? "Remove from MSA selection" : "Add to MSA selection",
          type: "button",
        },
      });
      _chip.textContent = "+";
      _chip.addEventListener("click", (e: MouseEvent) => {
        e.stopPropagation();
        const sm = (globalThis as Record<string, unknown>).__molbioMSASelMode as
          | { active: boolean; toggleItem(item: unknown): string; syncChips(): void }
          | undefined;
        if (!sm?.active) return;
        const result = sm.toggleItem(_chipItem);
        if (result === "blocked") return;
        const nowSelected = result === "added";
        _chip.classList.toggle("is-selected", nowSelected);
        _chip.setAttribute("aria-pressed", String(nowSelected));
        _chip.setAttribute("aria-label", nowSelected ? "Remove from MSA selection" : "Add to MSA selection");
        sm.syncChips();
      });
      _selMode?.syncChips();
    }

    return tr;
  }

  private renderEmptyVault(parent: HTMLElement): void {
    // Hero card: invites the user to register. Three concrete suggestion
    // buttons preset the kind so the form opens already pointed at a
    // common starting point. The fourth path (full picker) is the
    // catch-all CTA.
    const hero = parent.createDiv({ cls: "molbio-inventory-empty molbio-inventory-hero" });
    const icon = hero.createDiv({ cls: "molbio-inventory-hero-icon" });
    setIcon(icon, "package");
    hero.createEl("h3", {
      text: "No inventory items.",
      cls: "molbio-inventory-hero-title",
    });
    hero.createEl("p", {
      text: "Register physical stocks here. A plasmid or primer in your library can have several stocks.",
      cls: "molbio-inventory-hero-subtitle",
    });

    const plugin = this.plugin;
    if (plugin?.openSampleInventory) {
      const example = hero.createDiv({ cls: "molbio-inventory-example" });
      const sample = example.createEl("button", {
        cls: "molbio-action-btn molbio-inventory-sample",
        attr: { type: "button" },
        text: "View sample inventory",
      });
      sample.addEventListener("click", async () => {
        if (sample.disabled) return;
        sample.disabled = true;
        try {
          if (!this.isEmbeddedPageSurface) this.close();
          await plugin.openSampleInventory?.();
        } catch (error) {
          notify.error("Open sample inventory", error);
        } finally {
          sample.disabled = false;
        }
      });
      example.createSpan({ text: "This example adds no items to your inventory." });
    }

    const grid = hero.createDiv({ cls: "molbio-inventory-hero-grid" });
    const suggestions: ReadonlyArray<{ kind: InventoryItemKind; title: string; sub: string }> = [
      { kind: "tube", title: "Register a tube", sub: "Generic stock with a freezer location" },
      { kind: "strain", title: "Register a strain", sub: "Bacterial / yeast culture stock" },
      { kind: "oligo", title: "Register an oligo", sub: "Primer or probe with sequence" },
    ];
    for (const sug of suggestions) {
      const card = grid.createEl("button", {
        cls: "molbio-inventory-hero-card",
        attr: { type: "button", "aria-label": sug.title },
      });
      const cardIcon = card.createSpan({ cls: "molbio-inventory-hero-card-icon" });
      setIcon(cardIcon, KIND_ICON[sug.kind] ?? "box");
      const cardText = card.createSpan({ cls: "molbio-inventory-hero-card-text" });
      cardText.createSpan({ text: sug.title, cls: "molbio-inventory-hero-card-title" });
      cardText.createSpan({ text: sug.sub, cls: "molbio-inventory-hero-card-sub" });
      card.addEventListener("click", () => {
        this.editingItem = null;
        this.form = createBlankForm();
        this.form.kind = sug.kind;
        this.setView("register");
      });
    }

    // 4th card — catch-all for the remaining 6 kinds. Lands the user on the
    // form with the kind dropdown focused so they can pick without a preset.
    // Without this, antibody / kit / chemical / cell-line / plasmid-stock /
    // other-first users may briefly doubt support exists.
    const presetKindsSet = new Set<InventoryItemKind>(suggestions.map((s) => s.kind));
    const remainingKinds: InventoryItemKind[] = ALL_KINDS.filter((k) => !presetKindsSet.has(k));
    // Cap the catch-all subtitle to four example kinds plus an ellipsis so
    // the card stays one line and matches its sibling cards.
    const remainingLabelList = remainingKinds.map((k) => prettifyKind(k).toLowerCase());
    const remainingLabelsRaw =
      remainingLabelList.slice(0, 4).join(", ") + (remainingLabelList.length > 4 ? "…" : "");
    const remainingLabels = remainingLabelsRaw.charAt(0).toUpperCase() + remainingLabelsRaw.slice(1);
    const moreCard = grid.createEl("button", {
      cls: "molbio-inventory-hero-card",
      attr: { type: "button", "aria-label": "Register another kind" },
    });
    const moreIcon = moreCard.createSpan({ cls: "molbio-inventory-hero-card-icon" });
    // `boxes` is more semantic for "any other inventory
    // kind" than the generic 3-dot ellipsis.
    setIcon(moreIcon, "boxes");
    const moreText = moreCard.createSpan({ cls: "molbio-inventory-hero-card-text" });
    moreText.createSpan({ text: "Register another kind", cls: "molbio-inventory-hero-card-title" });
    moreText.createSpan({
      text: remainingLabels,
      cls: "molbio-inventory-hero-card-sub",
    });
    moreCard.addEventListener("click", () => {
      this.editingItem = null;
      this.form = createBlankForm();
      this.pendingFocusKindOnRender = true;
      this.setView("register");
    });

    const ctaRow = hero.createDiv({ cls: "molbio-inventory-hero-cta-row" });
    const cta = createActionButton(ctaRow, {
      text: "Register new item",
      cta: true,
      cls: "molbio-inventory-hero-cta",
      onClick: () => {
        this.editingItem = null;
        this.form = createBlankForm();
        this.setView("register");
      },
    });
    cta.type = "button";
    ctaRow.createSpan({
      text: `or press ${modKeyGlyph()} Enter`,
      cls: "molbio-inventory-hero-shortcut",
    });

    // Secondary path: bulk import from CSV/TSV. Lower visual weight than
    // the primary action, while staying discoverable for users importing
    // existing spreadsheets.
    const bulkRow = hero.createDiv({ cls: "molbio-inventory-hero-bulk-row" });
    const bulkLink = bulkRow.createEl("button", {
      cls: "molbio-inventory-hero-bulk-link",
      attr: {
        type: "button",
        "aria-label": "Open bulk-import wizard for CSV or TSV inventory",
      },
    });
    const bulkIcon = bulkLink.createSpan({
      cls: "molbio-inventory-hero-bulk-icon",
    });
    setIcon(bulkIcon, "file-spreadsheet");
    bulkLink.createSpan({
      text: "Have a list of items? Bulk import from CSV or TSV →",
    });
    bulkLink.addEventListener("click", () => {
      const bulkPlugin = this.plugin as
        | (InventoryModalPlugin & InventoryBulkImportModalPlugin)
        | null;
      this.close();
      new InventoryBulkImportModal(this.app, bulkPlugin).open();
    });
  }

  private renderEmptyResults(parent: HTMLElement): void {
    const empty = parent.createDiv({ cls: "molbio-inventory-empty molbio-modal-empty-state" });
    const icon = empty.createDiv({ cls: "molbio-library-empty-icon" });
    const picker = this.pickerMode === "msa-pick";
    const hasInventorySequences = picker && this.countInventorySequences() > 0;
    setIcon(icon, picker && !hasInventorySequences ? "database" : "filter");
    const scope = picker ? null : this.filterPlasmid;
    empty.createEl("p", {
      text: picker
        ? hasInventorySequences
          ? "No sequence matches."
          : "No inventory sequences."
        : scope
          ? `No items in Inventory are stocks of ${scope.label}.`
          : "No items match these filters.",
      cls: "molbio-modal-empty-state-title",
    });
    empty.createEl("p", {
      text: picker
        ? hasInventorySequences
          ? "Change search or filters."
          : "Add a sequence field to an inventory note."
        : scope
          ? "Clear the filter to see your full inventory."
          : "Adjust the search, kind, status, or location filters — or clear them all to see your full inventory again.",
      cls: "molbio-modal-empty-state-desc",
    });
    if (picker && !hasInventorySequences) return;
    const actions = empty.createDiv({ cls: "molbio-modal-empty-state-actions" });
    const clearBtn = actions.createEl("button", {
      text: "Clear filters",
      cls: "molbio-inventory-empty-clear-btn",
      attr: { type: "button", "aria-label": "Clear filters: Clear all inventory filters" },
    });
    clearBtn.addEventListener("click", () => this.resetFilters());
  }

  // ──────────────────────────────────────────────────────────────────────
  // Picker-mode helpers
  // ──────────────────────────────────────────────────────────────────────

  /**
   * Read the `sequence` frontmatter field for an inventory item via the
   * metadata cache. Returns the raw string (trimmed) or undefined if the
   * field is missing / empty. Does NOT modify the InventoryItem type.
   */
  private getItemSequence(item: InventoryItem): string | undefined {
    const cache = this.app.metadataCache.getCache(item.path);
    const raw = cache?.frontmatter?.["sequence"];
    if (typeof raw === "string" && raw.trim().length > 0) return raw.trim();
    return undefined;
  }

  private countInventorySequences(): number {
    let count = 0;
    for (const item of this.index.items) {
      if (this.getItemSequence(item)) count++;
    }
    return count;
  }

  /** Toggle an item ID in the picker selection set; update the footer. */
  private togglePickerItem(id: string, selected: boolean): void {
    if (selected) {
      this.pickerSelected.add(id);
    } else {
      this.pickerSelected.delete(id);
    }
    this.updatePickerFooter();
  }

  /**
   * Render the sticky footer for msa-pick mode below the body scroll area.
   * Contains a live count and [Cancel] / [Add] buttons.
   */
  private renderPickerFooter(parent: HTMLElement): void {
    const footer = parent.createDiv({ cls: "molbio-inventory-picker-footer" });

    this.pickerFooterCountEl = footer.createDiv({ cls: "molbio-inventory-picker-footer-count" });
    this.updatePickerFooter();

    const actions = footer.createDiv({ cls: "molbio-inventory-picker-footer-actions" });

    const cancelBtn = actions.createEl("button", {
      cls: "molbio-inventory-picker-cancel-btn",
      text: "Cancel",
      attr: { type: "button", "aria-label": "Cancel — return to MSA builder without adding items" },
    });
    cancelBtn.addEventListener("click", () => this.close());

    const addBtn = actions.createEl("button", {
      cls: "mod-cta molbio-inventory-picker-add-btn",
      text: "Add",
      attr: { type: "button", "aria-label": "Add selected items to the MSA builder read list" },
    }) as HTMLButtonElement;
    addBtn.disabled = true;
    this.pickerAddBtnEl = addBtn;
    addBtn.addEventListener("click", () => this.commitPickerSelection());
    this.updatePickerFooter();
  }

  /** Refresh the footer count label and Add button state from `pickerSelected`. */
  private updatePickerFooter(): void {
    const n = this.pickerSelected.size;
    if (this.pickerFooterCountEl) {
      this.pickerFooterCountEl.setText(
        n === 0
          ? "0 selected"
          : `${n} selected`,
      );
    }
    if (this.pickerAddBtnEl) {
      this.pickerAddBtnEl.disabled = n === 0;
      this.pickerAddBtnEl.setText(n === 0 ? "Add" : `Add ${n}`);
    }
  }

  /**
   * Collect selected items + their sequences and call the onPicked callback,
   * then close this modal.
   */
  private commitPickerSelection(): void {
    const results: import("../plasmid/msa-builder-parse").InventoryPickResult[] = [];
    for (const item of this.index.items) {
      if (!this.pickerSelected.has(item.id)) continue;
      const sequence = this.getItemSequence(item);
      if (!sequence) continue;
      results.push({ name: item.name || item.id, id: item.id, sequence });
    }
    if (results.length > 0 && this.onPickedCb) {
      this.onPickedCb(results);
    }
    this.close();
  }

  // ──────────────────────────────────────────────────────────────────────
  // Filter / stats
  // ──────────────────────────────────────────────────────────────────────

  private sortedTableRows(): InventoryItem[] {
    const items = this.index.items;
    const matches = this.applyFilters(items);
    if (this.sortKey !== "name" || matches.length < LARGE_INVENTORY_MIN_ITEMS) {
      return sortInventoryItems(matches, this.sortKey, this.sortDirection);
    }
    // Filtering a stable full sort preserves the source order of tied names.
    // Keep scanning the search keys in index order, including for narrow queries.
    const locale = new Intl.Collator().resolvedOptions().locale;
    const order = this.nameOrder;
    if (order && order.locale === locale && order.direction === this.sortDirection) {
      if (matches.length === items.length) return order.rows;
      const selected = new Set(matches);
      return order.rows.filter(item => selected.has(item));
    }
    const rows = sortInventoryItems(matches, this.sortKey, this.sortDirection);
    if (matches.length === items.length) {
      this.nameOrder = { locale, direction: this.sortDirection, source: matches, names: matches.map(item => item.name), rows };
    }
    return rows;
  }

  private applyFilters(items: ReadonlyArray<InventoryItem>): InventoryItem[] {
    const search = this.search.trim().toLowerCase();
    const location = this.filterLocation.trim().toLowerCase();
    // Normal writes replace the index. Also guard the cached order against an
    // in-place rename, row replacement or change in the order of equal names.
    const order = this.nameOrder;
    if (this.cacheBuiltFor !== items || (order && (order.source.length !== items.length ||
      items.some((item, i) => order.source[i] !== item || order.names[i] !== item.name)))) {
      this.rebuildSearchCaches(items);
    }
    const out: InventoryItem[] = [];
    for (const item of items) {
      if (this.pickerMode === "msa-pick" && !this.getItemSequence(item)) continue;
      if (this.filterKind !== "all" && item.kind !== this.filterKind) continue;
      if (this.filterStatus !== "all" && item.status !== this.filterStatus) continue;
      if (this.restockOnly && item.status !== "low" && item.status !== "depleted" && item.status !== "lost") continue;
      if (this.filterPlasmid && !this.isStockOfScopedPlasmid(item, this.filterPlasmid)) continue;
      if (search) {
        const key = this.searchKeyCache.get(item.path);
        if (!key || !key.includes(search)) continue;
      }
      if (location) {
        const key = this.locationKeyCache.get(item.path);
        if (!key || !key.includes(location)) continue;
      }
      out.push(item);
    }
    return out;
  }

  /**
   * An item is a stock of the scoped plasmid when the plasmid lists its ID in
   * `inventory-stocks`, or when the item's own plasmid link resolves to the
   * plasmid. Either side counts, so a one-sided link still shows its stock.
   */
  private isStockOfScopedPlasmid(
    item: InventoryItem,
    scope: { path: string; stockIds: Set<string> },
  ): boolean {
    if (scope.stockIds.has(normalizeInventoryIdentity(item.id))) return true;
    const link = item.plasmidPath?.trim();
    if (!link) return false;
    if (samePlasmidPathIdentity(link, scope.path) || samePlasmidPathIdentity(`${link}.md`, scope.path)) return true;
    const target = this.app.metadataCache.getFirstLinkpathDest?.(link.replace(/\.md$/i, ""), "");
    return target ? samePlasmidPathIdentity(target.path, scope.path) : false;
  }

  /**
   * Populate `searchKeyCache` and `locationKeyCache` for the current items
   * array. Cleared first so stale entries from a previous index do not leak
   * memory. Keep the original id/name/plasmid/tag key intact and append the
   * barcode, vendor catalog number and lot identifiers.
   */
  private rebuildSearchCaches(items: ReadonlyArray<InventoryItem>): void {
    this.nameOrder = null;
    this.searchKeyCache.clear();
    this.locationKeyCache.clear();
    for (const item of items) {
      const searchKey = [
        item.id,
        item.name,
        item.plasmidPath,
        item.plasmidPath?.split("/").pop()?.replace(/\.md$/i, ""),
        ...(item.tags ?? []),
        item.barcode,
        item.catalog,
        item.lot,
      ]
        .map((part) => String(part ?? "").toLowerCase())
        .join(" · ");
      this.searchKeyCache.set(item.path, searchKey);

      const loc = item.location ?? {};
      const locationKey = [loc.freezer, loc.shelf, loc.box, loc.well, loc.notes]
        .filter((value): value is string => typeof value === "string" && value.length > 0)
        .join(" · ")
        .toLowerCase();
      this.locationKeyCache.set(item.path, locationKey);
    }
    this.cacheBuiltFor = items;
  }

  private refreshStats(filteredCount?: number): void {
    if (!this.statsEl) return;
    const statItems = this.pickerMode === "msa-pick"
      ? this.index.items.filter((item) => this.getItemSequence(item))
      : this.index.items;
    const total = statItems.length;
    const visible = filteredCount ?? this.applyFilters(this.index.items).length;
    const distinctKinds = new Set(statItems.map((i) => i.kind)).size;
    const restock = this.pickerMode === "msa-pick" ? 0 : this.index.needsRestock.length;
    const expired = this.pickerMode === "msa-pick" ? 0 : this.index.expired.length;
    const filtered =
      this.search ||
      this.filterKind !== "all" ||
      this.filterStatus !== "all" ||
      this.filterLocation ||
      this.filterPlasmid ||
      this.restockOnly;

    this.statsEl.empty();
    // Total / filtered subset.
    const totalChip = this.statsEl.createSpan({ cls: "molbio-inventory-stat" });
    if (filtered) {
      totalChip.createSpan({
        text: `${visible} of ${total}`,
        cls: "molbio-inventory-stat-num",
      });
    } else {
      totalChip.createSpan({
        text: String(total),
        cls: "molbio-inventory-stat-num",
      });
    }
    totalChip.createSpan({
      text: this.pickerMode === "msa-pick"
        ? total === 1 ? " sequence" : " sequences"
        : total === 1 ? " item" : " items",
      cls: "molbio-inventory-stat-label",
    });

    this.statsEl.createSpan({ text: " · ", cls: "molbio-inventory-stat-sep" });

    const kindChip = this.statsEl.createSpan({ cls: "molbio-inventory-stat" });
    kindChip.createSpan({ text: String(distinctKinds), cls: "molbio-inventory-stat-num" });
    kindChip.createSpan({
      text: distinctKinds === 1 ? " kind" : " kinds",
      cls: "molbio-inventory-stat-label",
    });

    // Actionable counts: restock (warning) + expired (error). Render as
    // emphasized pills only when non-zero so a fully-stocked inventory
    // looks calm.
    if (restock > 0) {
      this.statsEl.createSpan({ text: " · ", cls: "molbio-inventory-stat-sep" });
      const pill = this.statsEl.createEl("button", {
        cls: "molbio-inventory-stat-pill molbio-inventory-stat-pill--warn",
        attr: { type: "button", "aria-label": "Show items that need restock", "aria-pressed": String(this.restockOnly) },
      });
      pill.addEventListener("click", () => {
        this.search = "";
        this.filterKind = "all";
        this.filterStatus = "all";
        this.filterLocation = "";
        this.filterPlasmid = null;
        if (this.searchInputEl) this.searchInputEl.value = "";
        if (this.kindSelectEl) this.kindSelectEl.value = "all";
        this.restockOnly = !this.restockOnly;
        if (this.statusSelectEl) this.statusSelectEl.value = "all";
        if (this.locationInputEl) this.locationInputEl.value = "";
        this.inventoryPage = 1;
        this.renderTableBody();
        this.statsEl?.querySelector<HTMLButtonElement>(".molbio-inventory-stat-pill--warn")?.focus({ preventScroll: true });
      });
      pill.createSpan({ text: String(restock), cls: "molbio-inventory-stat-num" });
      pill.createSpan({
        text: restock === 1 ? " needs restock" : " need restock",
        cls: "molbio-inventory-stat-label",
      });
    }
    if (expired > 0) {
      this.statsEl.createSpan({ text: " · ", cls: "molbio-inventory-stat-sep" });
      const pill = this.statsEl.createSpan({
        cls: "molbio-inventory-stat-pill molbio-inventory-stat-pill--error",
        attr: { "aria-label": "Items past their expiry date" },
      });
      pill.createSpan({ text: String(expired), cls: "molbio-inventory-stat-num" });
      pill.createSpan({
        text: expired === 1 ? " expired" : " expired",
        cls: "molbio-inventory-stat-label",
      });
    }
    const healthCount = this.healthReport.summary.issueCount;
    this.statsEl.createSpan({ text: " · ", cls: "molbio-inventory-stat-sep" });
    // The amber "issue" tint is only meaningful when there's an
    // actual issue to flag; an empty (0-item) inventory must not
    // show a warning-colored Health pill.
    const health = this.statsEl.createEl("button", {
      cls: [
        "molbio-inventory-stat-pill",
        "molbio-inventory-stat-pill--health",
        healthCount > 0 ? "is-attention" : "",
      ].filter(Boolean).join(" "),
      attr: {
        type: "button",
        "aria-label": healthCount > 0
          ? `Inventory health: ${healthCount} issue${healthCount === 1 ? "" : "s"} need${healthCount === 1 ? "s" : ""} review`
          : "Open inventory database health",
      },
    });
    if (healthCount > 0) {
      health.createSpan({ text: String(healthCount), cls: "molbio-inventory-stat-num" });
      health.createSpan({ text: healthCount === 1 ? " issue needs review" : " issues need review", cls: "molbio-inventory-stat-label" });
    } else {
      health.createSpan({ text: "Health", cls: "molbio-inventory-stat-label" });
    }
    health.addEventListener("click", () => this.openInventoryHealth());
  }

  /** Open the inventory-specific health center from the deterministic stats row. */
  private async openInventoryHealth(): Promise<void> {
    const session = this.captureModalSession();
    // Startup recovery can hold the scan; a second click must not stack a second dialog.
    if (this.healthOpenSession === session) return;
    this.healthOpenSession = session;
    try {
      const snapshot = await this.collectInventoryHealth(session);
      if (!snapshot || !this.isModalSessionCurrent(session)) return;
      new InventoryHealthModal(this.app, snapshot, {
        reload: () => this.collectInventoryHealth(session),
        repair: (issue, current) => this.repairInventoryHealthIssue(issue, current, session),
        repairAllProperties: (issues) => this.repairAllLegacyProperties(issues, session),
        restoreFocus: () => this.statsEl?.querySelector<HTMLButtonElement>(".molbio-inventory-stat-pill--health")?.focus({ preventScroll: true }),
        openPath: (path) => this.openHealthPath(path),
      }).open();
    } catch (err) {
      if (!this.isModalSessionCurrent(session)) return;
      notify.error("Inventory health", err);
    } finally {
      if (this.healthOpenSession === session) this.healthOpenSession = null;
    }
  }

  private scheduleInventoryHealthScan(session: number): void {
    if (this.healthContextReady || this.pickerMode === "msa-pick") return;
    const idleWindow = window as Window & {
      requestIdleCallback?: (callback: (deadline: { didTimeout: boolean; timeRemaining(): number }) => void, options?: { timeout: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    if (typeof idleWindow.requestIdleCallback === "function") {
      const handle = idleWindow.requestIdleCallback(() => {
        this.cancelScheduledHealthScan = null;
        void this.collectInventoryHealth(session).catch((err) => notify.error("Inventory health", err));
      }, { timeout: INVENTORY_HEALTH_IDLE_TIMEOUT_MS });
      this.cancelScheduledHealthScan = () => idleWindow.cancelIdleCallback?.(handle);
      return;
    }
    const handle = window.setTimeout(() => {
      this.cancelScheduledHealthScan = null;
      void this.collectInventoryHealth(session).catch((err) => notify.error("Inventory health", err));
    }, INVENTORY_HEALTH_FALLBACK_DELAY_MS);
    this.cancelScheduledHealthScan = () => window.clearTimeout(handle);
  }

  private scheduleInventoryHealthReportRefresh(): void {
    if (!this.healthContextReady) return;
    this.cancelScheduledHealthReport?.();
    this.cancelScheduledHealthReport = null;
    const session = this.captureModalSession();
    const refresh = () => {
      this.cancelScheduledHealthReport = null;
      if (!this.isModalSessionCurrent(session) || !this.healthContextReady) return;
      const drift = this.buildHealthDrift(this.index.items);
      this.healthReport = buildInventoryHealthReport({
        index: this.index,
        journals: this.healthJournals,
        forkResolutions:this.healthForkResolutions,
        drift,
        legacyProperties: this.healthLegacyProperties,
      });
      if (this.view === "table") this.refreshStats();
    };
    const idleWindow = window as Window & {
      requestIdleCallback?: (callback: (deadline: { didTimeout: boolean; timeRemaining(): number }) => void, options?: { timeout: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    if (typeof idleWindow.requestIdleCallback === "function") {
      const handle = idleWindow.requestIdleCallback(refresh, { timeout: INVENTORY_HEALTH_IDLE_TIMEOUT_MS });
      this.cancelScheduledHealthReport = () => idleWindow.cancelIdleCallback?.(handle);
      return;
    }
    const handle = window.setTimeout(refresh, INVENTORY_HEALTH_FALLBACK_DELAY_MS);
    this.cancelScheduledHealthReport = () => window.clearTimeout(handle);
  }

  /**
   * Refresh the index from exact note bytes and build the Health report.
   * Health runs this again after every repair, without replaying journals.
   * Null when the Inventory session ended during the scan.
   */
  private collectInventoryHealth(session: number): Promise<InventoryHealthSnapshot | null> {
    this.cancelScheduledHealthScan?.();
    this.cancelScheduledHealthScan = null;
    if (this.healthCollection?.session === session) return this.healthCollection.promise;
    const promise = this.collectInventoryHealthNow(session);
    const collection = { session, promise };
    this.healthCollection = collection;
    void promise.then(
      () => { if (this.healthCollection === collection) this.healthCollection = null; },
      () => { if (this.healthCollection === collection) this.healthCollection = null; },
    );
    return promise;
  }

  private async collectInventoryHealthNow(session: number): Promise<InventoryHealthSnapshot | null> {
    await awaitInventoryStartupRecovery();
    if (!this.isModalSessionCurrent(session)) return null;
    const journals: InventoryOperationJournalRecord[] = [];
    const journalPaths = listInventoryOperationJournalFiles(this.app.vault);
    const journalPathById = new Map<string, string>();
    for (let index = 0; index < journalPaths.length; index += 1) {
      if (index > 0 && index % INVENTORY_HEALTH_BATCH_SIZE === 0) await yieldInventoryTask();
      const listed = journalPaths[index];
      if (!this.isModalSessionCurrent(session)) return null;
      const file = this.app.vault.getAbstractFileByPath(listed.path);
      if (!(file instanceof TFile)) continue;
      const parsed = parseInventoryOperationJournalMarkdown(await this.app.vault.cachedRead(file), file.path);
      if (!this.isModalSessionCurrent(session)) return null;
      if (parsed) {
        journals.push(parsed);
        journalPathById.set(parsed.operationId, file.path);
      }
    }
    // Item events keep the open index source-backed without rescanning notes.
    this.linkedIdSet = this.collectLinkedIds();
    this.searchKeyCache.clear();
    this.locationKeyCache.clear();
    this.cacheBuiltFor = null;
    if (!this.isModalSessionCurrent(session)) return null;
    if (this.view === "table") this.renderTableBody();
    const plasmidNotes = await collectInventoryDriftPlasmidNotes(
      this.app,
      this.app.vault.getMarkdownFiles(),
      () => this.isModalSessionCurrent(session),
    );
    if (plasmidNotes === null) return null;
    this.healthJournals = journals;
    this.healthPlasmidNotes = plasmidNotes;
    const legacyProperties: Array<{ path: string; changes: readonly string[]; repairable?: boolean }> = [];
    for (let index = 0; index < this.index.items.length; index += 1) {
      if (index > 0 && index % INVENTORY_HEALTH_BATCH_SIZE === 0) await yieldInventoryTask();
      const item = this.index.items[index];
      if (!this.isModalSessionCurrent(session)) return null;
      const file = this.app.vault.getAbstractFileByPath(item.path);
      if (!(file instanceof TFile)) continue;
      const cache = this.app.metadataCache.getFileCache(file);
      const cachedFm = cache?.frontmatter as Record<string, unknown> | undefined;
      const mayHaveLegacyProperties = !cachedFm || isRecentlyModifiedVaultFile(file)
        || (cachedFm.location !== null && typeof cachedFm.location === "object")
        || typeof cachedFm.createdAt === "number" || typeof cachedFm.updatedAt === "number";
      if (!mayHaveLegacyProperties) continue;
      try {
        const draft = previewInventoryLegacyPropertiesRepair(await this.app.vault.cachedRead(file), file.path);
        if (draft) legacyProperties.push({ path: file.path, changes: draft.changes });
      } catch (error) {
        legacyProperties.push({ path: file.path, changes: [error instanceof Error ? error.message : String(error)], repairable: false });
      }
    }
    this.healthLegacyProperties = legacyProperties;
    if (teamInventoryAccessMode(this.app.vault) === "authority") {
      try { this.healthForkResolutions=await teamInventoryForkResolutions(this.app.vault); }
      catch { this.healthForkResolutions=[]; }
    }
    this.healthContextReady = true;
    const drift = this.buildHealthDrift(this.index.items);
    this.healthReport = buildInventoryHealthReport({ index: this.index, journals, drift, legacyProperties, forkResolutions:this.healthForkResolutions });
    if (!this.isModalSessionCurrent(session)) return null;
    if (this.view === "table") this.refreshStats();
    return { report: this.healthReport, journals, journalPathById, drift };
  }

  /**
   * Run one Health repair. A repair that writes asks first, naming the
   * file and the exact change. A repair that needs the user's judgment opens
   * the item's edit form or the note instead of guessing.
   */
  private async repairInventoryHealthIssue(
    issue: InventoryHealthIssue,
    snapshot: InventoryHealthSnapshot,
    session: number,
  ): Promise<InventoryHealthRepairOutcome> {
    if (!this.isModalSessionCurrent(session)) return "cancelled";
    if (issue.action === "add-backlink") return this.addMissingStockLink(issue, session);
    if (issue.action === "remove-backlink") return this.removeStaleStockLink(issue, snapshot, session);
    if (issue.action === "repair-properties") return this.repairLegacyProperties(issue.path, session);
    if (issue.action === "recover-operation") {
      const path = inventoryHealthIssuePath(issue, snapshot);
      if (!(this.app.vault.getAbstractFileByPath(path) instanceof TFile)) {
        notify.warn(`${path} no longer exists. Refresh Health to review the current operations.`);
        return "cancelled";
      }
      this.openHealthPath(path);
      return "opened";
    }
    if (issue.action === "fix-link" || issue.action === "correct-date") {
      const item = this.index.items.find((candidate) => candidate.path === issue.path);
      if (item) {
        this.linkRepairHint = issue.action === "fix-link" ? issue.detail : null;
        await this.beginUpdate(item);
        if (issue.action === "fix-link") {
          window.setTimeout(() => this.contentEl.querySelector<HTMLInputElement>("[data-inventory-plasmid-input]")?.focus(), 0);
        }
        return "opened";
      }
    }
    this.openHealthPath(issue.affectedPath && issue.kind === "stale-backlink" ? issue.affectedPath : inventoryHealthIssuePath(issue, snapshot));
    return "opened";
  }

  private openHealthPath(path: string): void {
    void this.app.workspace.openLinkText(path, "", this.isEmbeddedPageSurface);
  }

  private buildHealthDrift(items: readonly InventoryItem[]): InventoryDriftReport {
    return buildInventoryDriftReport(items, this.healthPlasmidNotes, (linkpath, sourcePath) =>
      this.app.metadataCache.getFirstLinkpathDest?.(linkpath.replace(/\.md$/i, ""), sourcePath)?.path ?? null);
  }

  private async repairLegacyProperties(path: string, session: number): Promise<InventoryHealthRepairOutcome> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) return "cancelled";
    const source = await this.app.vault.cachedRead(file);
    const draft = previewInventoryLegacyPropertiesRepair(source, path);
    if (!draft || !this.isModalSessionCurrent(session)) return "cancelled";
    const accepted = await confirmDialog(this.app, {
      title: "Repair inventory properties?",
      message: `Review the proposed changes to ${path}. The note body and all other properties stay as written.`,
      confirmText: "Repair properties",
      content: (el) => {
        el.createEl("p", { text: draft.changes.join("; ") });
        const details = el.createEl("details");
        details.createEl("summary", { text: "Preview complete repaired note" });
        details.createEl("pre", { text: draft.markdown });
      },
    });
    if (!accepted || !this.isModalSessionCurrent(session)) return "cancelled";
    if (typeof this.app.vault.process !== "function") throw new Error("This vault does not support safe note updates, which a properties repair needs. Update Obsidian or edit the note manually.");
    await withInventoryOperationSourceLock(path, () => this.app.vault.process(file, (latest) => {
      if (latest !== source) throw new Error(`${path} changed during review; reopen Health and preview it again.`);
      return draft.markdown;
    }));
    if (!this.isModalSessionCurrent(session)) return "cancelled";
    await this.updateInventoryPath(path, draft.markdown);
    notify.ok(`Repaired properties in ${file.basename}`);
    return "repaired";
  }

  private async repairAllLegacyProperties(
    issues: readonly InventoryHealthIssue[],
    session: number,
  ): Promise<InventoryHealthRepairOutcome> {
    const drafts: Array<{ file: TFile; source: string; markdown: string; changes: readonly string[] }> = [];
    for (const issue of issues) {
      if (issue.action !== "repair-properties") continue;
      const file = this.app.vault.getAbstractFileByPath(issue.path);
      if (!(file instanceof TFile)) throw new Error(`${issue.path} disappeared. Refresh Health and review again.`);
      const source = await this.app.vault.cachedRead(file);
      const draft = previewInventoryLegacyPropertiesRepair(source, file.path);
      if (draft) drafts.push({ file, source, markdown: draft.markdown, changes: draft.changes });
    }
    if (!this.isModalSessionCurrent(session) || drafts.length === 0) return "cancelled";
    const accepted = await confirmDialog(this.app, {
      title: `Repair ${drafts.length} inventory ${drafts.length === 1 ? "note" : "notes"}?`,
      message: "Review every proposed properties change before writing. Notes that change during review are left untouched.",
      confirmText: `Repair ${drafts.length} ${drafts.length === 1 ? "note" : "notes"}`,
      content: (el) => {
        for (const draft of drafts) {
          const details = el.createEl("details");
          details.createEl("summary", { text: `${draft.file.path}: ${draft.changes.join("; ")}` });
          details.createEl("pre", { text: draft.markdown });
        }
      },
    });
    if (!accepted || !this.isModalSessionCurrent(session)) return "cancelled";
    if (typeof this.app.vault.process !== "function") throw new Error("This vault does not support safe note updates, which a properties repair needs. Update Obsidian or edit the note manually.");
    let repaired = 0;
    for (const draft of drafts) {
      if (!this.isModalSessionCurrent(session)) break;
      try {
        await withInventoryOperationSourceLock(draft.file.path, () => this.app.vault.process(draft.file, (latest) => {
          if (latest !== draft.source) throw new Error("Note changed during review");
          return draft.markdown;
        }));
        repaired += 1;
        await this.updateInventoryPath(draft.file.path, draft.markdown);
      } catch (error) {
        notify.warn(`Stopped after ${repaired} ${repaired === 1 ? "repair" : "repairs"}. ${draft.file.path} was left unchanged: ${error instanceof Error ? error.message : String(error)}`);
        return repaired > 0 ? "repaired" : "cancelled";
      }
    }
    if (this.isModalSessionCurrent(session)) notify.ok(`Repaired properties in ${repaired} inventory ${repaired === 1 ? "note" : "notes"}`);
    return repaired > 0 ? "repaired" : "cancelled";
  }

  private async readStockIdsForRepair(plasmid: TFile): Promise<{ ids: string[]; revision: VaultRevision }> {
    const source = await this.app.vault.cachedRead(plasmid);
    const { key, ids } = readInventoryStockList(source);
    const raw = parseInventoryFrontmatterMarkdown(source, plasmid.path)[key];
    const rawIds = raw == null ? [] : Array.isArray(raw) ? raw : [raw];
    if (rawIds.length !== ids.length || rawIds.some((id, index) => id !== ids[index])) {
      throw new Error(`${plasmid.path} has duplicate or noncanonical ${key} values. Review the note before repairing its links.`);
    }
    return { ids, revision: computeVaultRevision(source) };
  }

  /** The stock links to the plasmid; add the stock to the plasmid's list. */
  private async addMissingStockLink(
    issue: InventoryHealthIssue,
    session: number,
  ): Promise<InventoryHealthRepairOutcome> {
    const item = this.index.items.find((candidate) => candidate.path === issue.affectedPath);
    const plasmid = this.app.vault.getAbstractFileByPath(issue.path);
    if (!item || !(plasmid instanceof TFile)) return "repaired";
    const stockFile = this.app.vault.getAbstractFileByPath(item.path);
    if (!(stockFile instanceof TFile)) return "cancelled";
    const stockSource = await this.app.vault.cachedRead(stockFile);
    const stock = parseInventoryItemMarkdown(stockSource, stockFile.path);
    if (normalizeInventoryIdentity(stock.id) !== normalizeInventoryIdentity(item.id)
      || !samePlasmidPathIdentity(stock.plasmidPath, plasmid.path)) return "cancelled";
    const stockRevision = computeVaultRevision(stockSource);
    const { ids: before, revision } = await this.readStockIdsForRepair(plasmid);
    if (!this.isModalSessionCurrent(session)) return "cancelled";
    if (before.some((id) => normalizeInventoryIdentity(id) === normalizeInventoryIdentity(item.id))) {
      notify.warn(`${plasmid.basename} already lists ${item.id}. Refresh Health to review the current links.`);
      return "cancelled";
    }
    const accepted = await confirmDialog(this.app, {
      title: "Add stock link?",
      message: `${item.id} links to ${plasmid.basename}, but ${plasmid.basename} does not list it. This adds ${item.id} to the plasmid's inventory-stocks.`,
      confirmText: "Add stock link",
      content: (el) => renderInventoryStockListChange(el, plasmid.path, before, [...before, item.id]),
    });
    if (!accepted || !this.isModalSessionCurrent(session)) return "cancelled";
    return withInventoryOperationSourceLock(item.path, async () => {
      if (!this.isModalSessionCurrent(session)
        || this.app.vault.getAbstractFileByPath(item.path) !== stockFile
        || this.app.vault.getAbstractFileByPath(plasmid.path) !== plasmid) return "cancelled";
      try {
        const currentSource = await this.app.vault.read(stockFile);
        if (computeVaultRevision(currentSource) !== stockRevision) return "cancelled";
        const current = parseInventoryItemMarkdown(currentSource, stockFile.path);
        if (normalizeInventoryIdentity(current.id) !== normalizeInventoryIdentity(item.id)
          || !samePlasmidPathIdentity(current.plasmidPath, plasmid.path)
          || !this.isModalSessionCurrent(session)) return "cancelled";
      } catch {
        return "cancelled";
      }
      return await this.linkInventoryToPlasmid(item, plasmid, { expectedRevision: revision }, session) ? "repaired" : "cancelled";
    });
  }

  /** The plasmid lists a stock ID that no inventory item has; drop it. */
  private async removeStaleStockLink(
    issue: InventoryHealthIssue,
    snapshot: InventoryHealthSnapshot,
    session: number,
  ): Promise<InventoryHealthRepairOutcome> {
    const stale = inventoryHealthStaleStock(issue, snapshot.drift);
    const plasmid = stale ? this.app.vault.getAbstractFileByPath(stale.plasmidPath) : null;
    if (!stale || !(plasmid instanceof TFile)) return "repaired";
    const { ids: before, revision } = await this.readStockIdsForRepair(plasmid);
    if (!this.isModalSessionCurrent(session)) return "cancelled";
    const staleIdentity = normalizeInventoryIdentity(stale.missingStockId);
    const after = before.filter((id) => normalizeInventoryIdentity(id) !== staleIdentity);
    if (after.length === before.length) {
      notify.warn(`${plasmid.basename} no longer lists ${stale.missingStockId}. Refresh Health to review the current links.`);
      return "cancelled";
    }
    const accepted = await confirmDialog(this.app, {
      title: "Remove stock link?",
      message: `No inventory item has the ID ${stale.missingStockId}. This removes it from ${plasmid.basename}'s inventory-stocks.`,
      confirmText: "Remove stock link",
      destructive: true,
      content: (el) => renderInventoryStockListChange(el, plasmid.path, before, after),
    });
    if (!accepted || !this.isModalSessionCurrent(session)) return "cancelled";
    return withInventoryOperationSourceLock(plasmid.path, async () => {
      if (!this.isModalSessionCurrent(session)
        || this.app.vault.getAbstractFileByPath(plasmid.path) !== plasmid) return "cancelled";
      const currentIndex = await collectInventoryIndexAsync(this.app);
      if (!this.isModalSessionCurrent(session)
        || currentIndex.identityResolutions.some((entry) => (
          normalizeInventoryIdentity(entry.id) === staleIdentity
        ))) return "cancelled";
      return await this.unlinkInventoryFromPlasmid(stale.missingStockId, plasmid, { expectedRevision: revision }, session) ? "repaired" : "cancelled";
    });
  }

  /**
   * Show one plasmid's stocks. Clears every other filter first, so a
   * search or location restored from an earlier session cannot hide the
   * stocks the plasmid's chip counted. Safe before the page mounts (onOpen
   * renders the scope) and on an Inventory page that is already open.
   */
  showPlasmidStocks(plasmidPath: string): void {
    const path = plasmidPath.trim();
    if (!path) return;
    const file = this.app.vault.getAbstractFileByPath(path);
    const label = file instanceof TFile
      ? file.basename
      : (path.split("/").pop() ?? path).replace(/\.md$/i, "");
    const frontmatter = file instanceof TFile
      ? this.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined
      : undefined;
    this.filterPlasmid = { path, label, stockIds: inventoryStockIdsFromFrontmatter(frontmatter) };
    this.search = "";
    this.filterKind = "all";
    this.filterStatus = "all";
    this.restockOnly = false;
    this.filterLocation = "";
    this.inventoryPage = 1;
    this.restoreLastViewedPage = false;
    this.editingItem = null;
    this.form = createBlankForm();
    this.view = "table";
    // Mounted means onOpen built the root inside this controller's content;
    // before that, onOpen renders the scope itself.
    if (this.rootEl && this.contentEl.contains(this.rootEl)) this.renderActiveView();
    void this.persistToSettings();
  }

  private clearPlasmidScope(): void {
    this.filterPlasmid = null;
    this.plasmidScopeChipEl?.remove();
    this.plasmidScopeChipEl = null;
    this.inventoryPage = 1;
    this.restoreLastViewedPage = false;
    this.renderTableBody();
  }

  private resetFilters(): void {
    this.search = "";
    this.filterKind = "all";
    this.filterStatus = "all";
    this.restockOnly = false;
    this.filterLocation = "";
    this.filterPlasmid = null;
    this.plasmidScopeChipEl?.remove();
    this.plasmidScopeChipEl = null;
    this.inventoryPage = 1;
    this.restoreLastViewedPage = false;
    if (this.searchInputEl) this.searchInputEl.value = "";
    if (this.kindSelectEl) this.kindSelectEl.value = "all";
    if (this.statusSelectEl) this.statusSelectEl.value = "all";
    if (this.locationInputEl) this.locationInputEl.value = "";
    this.renderTableBody();
    void this.persistToSettings();
  }

  private async exportVisibleInventoryCsv(): Promise<void> {
    const session = this.captureModalSession();
    try {
      const selectedRows = sortInventoryItems(this.applyFilters(this.index.items), this.sortKey, this.sortDirection);
      const sources = selectedRows.map(item => item.path);
      const privacy = await prepareStandaloneExport(this.app, sources);
      const rows = privacy.records(selectedRows, item => JSON.stringify(item));
      const columns = [
        "ID", "Name", "Kind", "Status", "Amount", "Unit", "Concentration", "Sequence",
        "Freezer", "Shelf", "Box", "Well", "Location notes", "Location", "Expiry", "Notes",
        "Tags", "Links", "Vendor", "Catalog", "Lot", "Barcode", "Received at", "Opened at",
        "Owner", "Biosafety", "Storage temperature", "Freeze-thaw count", "Plasmid path",
        "Derived from", "Initial amount", "Reorder threshold amount", "Reorder threshold percent",
        "Reorder target amount",
      ];
      const csvCell = (value: string): string => `"${value.replace(/"/g, '""')}"`;
      const lines = [columns.join(",")];
      for (const item of rows) {
        const tags = (item.tags ?? []).filter((tag) => !tag.startsWith("link:"));
        const links = (item.tags ?? []).filter((tag) => tag.startsWith("link:")).map((tag) => tag.slice(5));
        const amountUnit = parseInventoryAmount(item.amount ?? "")?.unit ?? "";
        lines.push([
          item.id, item.name, item.kind, item.status, item.amount ?? "", amountUnit, item.concentration ?? "",
          item.sequence ?? "", item.location?.freezer ?? "", item.location?.shelf ?? "",
          item.location?.box ?? "", item.location?.well ?? "", item.location?.notes ?? "",
          formatLocation(item.location), item.expiry ?? "", item.notes ?? "", JSON.stringify(tags),
          JSON.stringify(links), item.vendor ?? "", item.catalog ?? "", item.lot ?? "", item.barcode ?? "",
          item.receivedAt ?? "", item.openedAt ?? "", item.owner ?? "", item.biosafety ?? "",
          item.storageTemp ?? "", item.freezeThawCount === undefined ? "" : String(item.freezeThawCount),
          item.plasmidPath ?? "", item.derivativeOf ?? "", item.initialAmount ?? "",
          item.reorderThresholdAmount ?? "", item.reorderThresholdPercent === undefined
            ? "" : String(item.reorderThresholdPercent * 100), item.reorderTargetAmount ?? "",
        ].map((value) => csvCell(String(value))).join(","));
      }
      const filters = [
        this.search && `search “${this.search}”`,
        this.filterKind !== "all" && `kind ${prettifyKind(this.filterKind)}`,
        this.filterStatus !== "all" && `status ${prettifyStatus(this.filterStatus)}`,
        this.filterLocation && `location “${this.filterLocation}”`,
        this.filterPlasmid && `stocks of ${this.filterPlasmid.label}`,
      ].filter(Boolean).join(", ") || "all items";
      await this.ensureFolder(INVENTORY_FOLDER);
      const path = findUnusedVaultPath(this.app, `${INVENTORY_FOLDER}/Inventory export.csv`);
      const csv = privacy.text(`${lines.join("\r\n")}\r\n`);
      await writeWithPrivateOwnership(this.app, { privacy, sourcePaths: sources }, { path, content: csv });
      if (!this.isModalSessionCurrent(session)) return;
      const fragment = document.createDocumentFragment();
      fragment.append(`Exported ${rows.length} inventory rows (${filters}) to ${path}. `);
      const open = document.createElement("button");
      open.type = "button";
      open.textContent = "Open";
      open.addEventListener("click", () => new InventoryCsvPreviewModal(this.app, path, csv, rows.length).open());
      fragment.append(open);
      notify.actionable(fragment);
    } catch (error) {
      if (!(error instanceof StandaloneExportCancelled) && this.isModalSessionCurrent(session)) notify.error("Export inventory CSV", error);
    }
  }

  /**
   * Emit the inventory↔plasmid two-column scene as an Excalidraw
   * `.excalidraw.md` file, write it to the active note's folder
   * (or vault root), and open it inline when the Excalidraw plugin is
   * installed. The emitter (notebook-excalidraw.ts:inventoryGraphToExcalidraw)
   * lays items in the left column and their linked plasmids on the right
   * with arrows wired through `boundElements`. Items without `plasmidPath`
   * still appear (they're a useful artifact even when unwired).
   */
  private async exportInventoryToExcalidraw(
    chipEl?: HTMLButtonElement,
    chipIconEl?: HTMLElement,
  ): Promise<void> {
    const session = this.captureModalSession();
    if (chipEl && chipIconEl) {
      chipEl.disabled = true;
      chipEl.classList.add("is-loading");
      chipEl.setAttribute("aria-busy", "true");
      setIcon(chipIconEl, "loader-2");
    }
    try {
      // Build the engine input from the loaded inventory index. Items with a
      // plasmidPath (typically `kind === "plasmid-stock"`) link to a plasmid
      // node on the right; the `linkedPlasmids` array lets a single item map
      // to multiple plasmid nodes if the engine ever grows that capability.
      const sources = this.index.items.map(item => item.path);
      const privacy = await prepareStandaloneExport(this.app, sources);
      const checkedItems = privacy.records(this.index.items, item => JSON.stringify(item));
      const plasmidPathToId = new Map<string, string>();
      const plasmids: Array<{ id: string; name: string }> = [];
      for (const item of checkedItems) {
        const p = item.plasmidPath;
        if (!p) continue;
        if (plasmidPathToId.has(p)) continue;
        const id = `plasmid:${p}`;
        plasmidPathToId.set(p, id);
        // Display the basename without `.md` for readability; fall back to
        // the raw path if it's missing an extension.
        const base = p.replace(/^.*[\\/]/, "").replace(/\.md$/i, "") || p;
        plasmids.push({ id, name: base });
      }
      const items = checkedItems.map((item) => {
        const linkedPlasmids: string[] = [];
        if (item.plasmidPath) {
          const pid = plasmidPathToId.get(item.plasmidPath);
          if (pid) linkedPlasmids.push(pid);
        }
        return {
          id: `item:${item.id}`,
          name: item.name || item.id,
          kind: item.kind,
          linkedPlasmids,
        };
      });

      const scene = inventoryGraphToExcalidraw({
        items,
        plasmids,
      });
      const body = wrapForObsidian(scene) + [...privacy.notices].map(note => `\n> ${note}\n`).join("");
      await this.ensureFolder(INVENTORY_FOLDER);
      const desired = `${INVENTORY_FOLDER}/Inventory Graph.excalidraw.md`;
      // Avoid silent overwrites of pre-existing scenes: each export
      // lands at a fresh path (`-2`, `-3`, ...) so the user never loses prior
      // edits and is told where the new note went.
      const path = findUnusedVaultPath(this.app, desired, ".excalidraw.md");
      const created = await writeWithPrivateOwnership(this.app, { privacy, sourcePaths: sources }, { path, content: body });
      if (!this.isModalSessionCurrent(session)) return;
      const target: TFile | null = created instanceof TFile ? created : null;
      const displayName = path.split("/").pop() ?? path;
      notify.createdNote(displayName, path);

      if (!target) {
        return;
      }
      if (isExcalidrawInstalled(this.app)) {
        await openInExcalidraw(this.app, target);
        if (!this.isModalSessionCurrent(session)) return;
        this.close();
      } else {
        if (!this.isModalSessionCurrent(session)) return;
        notify.warn(
          `Install Obsidian-Excalidraw-Plugin via Community Plugins to view ${path} inline.`,
        );
      }
    } catch (err) {
      if (!this.isModalSessionCurrent(session)) return;
      notify.error("Export inventory to Excalidraw", err);
    } finally {
      if (chipEl && chipIconEl && this.isModalSessionCurrent(session)) {
        chipEl.disabled = false;
        chipEl.classList.remove("is-loading");
        chipEl.removeAttribute("aria-busy");
        setIcon(chipIconEl, "image-down");
      }
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Form view (register + update)
  // ──────────────────────────────────────────────────────────────────────

  private renderFormView(opts: { mode: "register" | "update" }): void {
    const teamMode=teamInventoryAccessMode(this.app.vault);
    const teamRequest=this.teamFormRequest?.form===this.form && this.teamFormRequest.mode===opts.mode ? this.teamFormRequest : null;
    const wrap = this.rootEl.createDiv({ cls: "molbio-inventory-form-wrap" });
    wrap.addEventListener("focusin", (event) => {
      const target = event.target as HTMLElement | null;
      if (target && this.contentEl.contains(target)) this.lastFormFocus = target;
    });
    const head = wrap.createDiv({ cls: "molbio-inventory-form-head" });

    if (!this.onRegistered) {
      const back = head.createEl("button", {
        cls: "molbio-inventory-form-back",
        attr: {
          type: "button",
          "aria-label": "Back to inventory list",
        },
      });
      setIcon(back, "arrow-left");
      back.addEventListener("click", () => this.leaveForm());
    }

    head.createEl("h3", {
      text: opts.mode === "register"
        ? "Register inventory item"
        : `Update ${this.editingItem?.name ?? "item"}`,
      cls: "molbio-inventory-form-title",
    });
    if (teamMode === "authority") {
      head.createEl("p", { text: "Send this form for review. Stock changes only after the request is previewed and applied in Team inventory. If sending is interrupted, sending again keeps the same request." });
    } else if (teamMode !== "single") {
      // A member sends a use or restock from Team inventory (through the shared folder or the Notion queue); a paused computer cannot.
      head.createEl("p", { cls: "molbio-inventory-team-readonly", text: teamMode === "follower"
        ? `Changes to a stock's details are made on the team hub. ${TEAM_CHANGE_STOCK}`
        : "Changes to a stock's details are made on the team hub." });
    }
    // Subtitle: in register mode preview the auto-generated id; in update
    // mode show the immutable id chip so users see what they're editing.
    if (opts.mode === "register") {
      const idPreview = head.createSpan({
        cls: "molbio-inventory-form-id-preview",
        attr: { "aria-label": "Auto-generated id preview" },
      });
      idPreview.dataset.role = "id-preview";
      idPreview.setText(teamRequest?.input.command.kind==="register"?teamRequest.input.command.item.id:this.previewIdForKind(this.form.kind));
    } else if (this.editingItem) {
      head.createSpan({
        cls: "molbio-inventory-form-id-preview molbio-inventory-form-id-preview--locked",
        text: this.editingItem.id,
        attr: { "aria-label": "Item id locked because it is derived from filename" },
      });
    }

    // When the form is opened from another
    // surface (currently: Conflicts dashboard) render a breadcrumb chip
    // so the user keeps the "I'm here because I clicked Register stock
    // on a broken-link conflict" context. Esc still closes the form
    // (the standard Modal Esc handler is intact); the chip is purely
    // informational and does not capture focus.
    if (opts.mode === "register" && this.enteredFrom === "conflicts") {
      const breadcrumb = wrap.createDiv({
        cls: "molbio-inventory-form-breadcrumb",
        attr: {
          role: "note",
          "aria-label": "Navigation context: opened from the Conflicts dashboard",
        },
      });
      const bcIcon = breadcrumb.createSpan({
        cls: "molbio-inventory-form-breadcrumb-icon",
        attr: { "aria-hidden": "true" },
      });
      setIcon(bcIcon, "arrow-left-circle");
      // Don't promise Esc returns to Conflicts — it doesn't.
      // The Conflicts dashboard is already closed when this modal opens
      // (see conflict-dashboard-modal.ts CTA flow), so there's nothing
      // for Esc to "return" to from a form view. Esc returns to the
      // inventory table; the inventory modal Esc then closes back to
      // whatever was behind it (the workspace, not Conflicts). Keep the
      // neutral provenance chip.
      breadcrumb.createSpan({ text: "Opened from Conflicts dashboard" });
    }

    const form = wrap.createEl("form", { cls: "molbio-inventory-form" });
    form.noValidate = true;
    const body = form.createDiv({ cls: "molbio-inventory-form-body" });
    // Submit handler is wired below once `nameInput` and the inline error
    // span are in scope (we need to focus the offending input + show an
    // inline message instead of relying on an easy-to-miss Notice toast).
    // Hoisted so the name input's onInput handler can also clear the span.
    let errorSpan: HTMLSpanElement | null = null;

    // ── Section: Identity ──
    const identitySection = createFormSection(body, "Identity");

    // Kind (required).
    const kindRow = createField(identitySection, "Kind", { required: true });
    const kindRowId = fieldInputId(kindRow);
    const kindSelect = kindRow.createEl("select", {
      cls: "molbio-inventory-form-input",
      attr: { required: "true", ...(kindRowId ? { id: kindRowId } : {}) },
    }) as HTMLSelectElement;
    // Use describeKind for the verbose parenthetical so a non-jargon user
    // understands what each kind means.
    for (const k of ALL_KINDS) appendOption(kindSelect, k, describeKind(k));
    kindSelect.value = this.form.kind;
    kindSelect.addEventListener("change", () => {
      if (this.registerSaving) {
        kindSelect.value = this.form.kind;
        return;
      }
      this.form.kind = kindSelect.value as InventoryItemKind;
      // The plasmid-stock picker only renders when kind === "plasmid-stock";
      // re-render the form to show/hide it.
      this.pendingFocusKindOnRender = true;
      this.renderActiveView();
    });

    // Name (required).
    const nameRow = createField(identitySection, "Display name", { required: true });
    const nameRowId = fieldInputId(nameRow);
    const nameInput = nameRow.createEl("input", {
      type: "text",
      cls: "molbio-inventory-form-input",
      attr: {
        required: "true",
        placeholder: "e.g., pET28a backbone tube #4",
        autocomplete: "off",
        ...(nameRowId ? { id: nameRowId } : {}),
      },
    }) as HTMLInputElement;
    const nameErrorSpan = nameRow.createEl("span", {
      cls: "molbio-inventory-form-error is-hidden",
      attr: { id: `${nameRowId ?? "inventory-name"}-error`, "aria-live": "assertive", role: "alert" },
    });
    nameInput.setAttribute("aria-describedby", nameErrorSpan.id);
    nameInput.value = this.form.name;
    nameInput.addEventListener("input", () => {
      this.form.name = nameInput.value;
      // Clear the invalid signal as soon as the user starts correcting it.
      // The inline error span is also cleared so AT users don't keep hearing
      // the stale "Name is required" announcement.
      // Clear errorSpan whenever aria-invalid is
      // cleared (not just when the input becomes non-empty). Otherwise
      // backspacing to empty after a fail leaves the stale error visible.
      if (nameInput.hasAttribute("aria-invalid")) {
        nameInput.removeAttribute("aria-invalid");
        nameErrorSpan.empty();
        nameErrorSpan.addClass("is-hidden");
        if (errorSpan) {
          errorSpan.empty();
          errorSpan.addClass("is-hidden");
        }
      }
    });

    this.bindFormField(identitySection, "barcode", "Barcode", {
      placeholder: "Scan or type a barcode",
      hint: "Checks duplicates on save.",
    });

    // ── Section: Lifecycle ──
    const lifecycleSection = createFormSection(body, "Lifecycle");

    // Status.
    const statusRow = createField(lifecycleSection, "Status");
    const statusRowId = fieldInputId(statusRow);
    const statusSelect = statusRow.createEl("select", {
      cls: "molbio-inventory-form-input",
      attr: statusRowId ? { id: statusRowId } : {},
    }) as HTMLSelectElement;
    for (const s of ALL_STATUSES) appendOption(statusSelect, s, describeStatus(s));
    statusSelect.value = this.form.status;

    // Amount.
    const amountRow = createField(lifecycleSection, "Amount");
    const amountRowId = fieldInputId(amountRow);
    const amountInput = amountRow.createEl("input", {
      type: "text",
      cls: "molbio-inventory-form-input",
      attr: { "data-inventory-form-field": "amount", placeholder: "e.g., 50 µL", ...(amountRowId ? { id: amountRowId } : {}) },
    }) as HTMLInputElement;
    const amountErrorSpan = amountRow.createEl("span", {
      cls: "molbio-inventory-form-error is-hidden",
      attr: { id: `${amountInput.id}-error`, "aria-live": "assertive", role: "alert" },
    });
    amountInput.setAttribute("aria-describedby", amountErrorSpan.id);
    const clearAmountError = () => {
      amountInput.removeAttribute("aria-invalid");
      amountErrorSpan.empty();
      amountErrorSpan.addClass("is-hidden");
    };
    amountInput.value = this.form.amount;
    amountInput.addEventListener("input", () => {
      this.form.amount = amountInput.value;
      clearAmountError();
    });
    statusSelect.addEventListener("change", () => {
      this.form.status = statusSelect.value as InventoryStatus;
      if (!amountInput.hasAttribute("aria-invalid")) return;
      const error = formAmountError(this.form);
      if (error) amountErrorSpan.setText(error);
      else clearAmountError();
    });

    // Concentration.
    const concRow = createField(lifecycleSection, "Concentration");
    const concRowId = fieldInputId(concRow);
    const concInput = concRow.createEl("input", {
      type: "text",
      cls: "molbio-inventory-form-input",
      attr: { placeholder: "e.g., 100 ng/µL, 10 mM", ...(concRowId ? { id: concRowId } : {}) },
    }) as HTMLInputElement;
    concInput.value = this.form.concentration;
    concInput.addEventListener("input", () => {
      this.form.concentration = concInput.value;
    });

    // Expiry.
    const expiryRow = createField(lifecycleSection, "Expiry");
    const expiryRowId = fieldInputId(expiryRow);
    const expiryInput = expiryRow.createEl("input", {
      type: "date",
      cls: "molbio-inventory-form-input",
      attr: expiryRowId ? { id: expiryRowId } : {},
    }) as HTMLInputElement;
    expiryInput.value = this.form.expiry;
    expiryInput.addEventListener("input", () => {
      this.form.expiry = expiryInput.value;
    });
    const expiryHint = expiryRow.createSpan({
      cls: "molbio-inventory-form-hint",
      text: "When the item should be discarded or re-checked.",
      attr: { id: `${expiryInput.id}-hint` },
    });
    expiryInput.setAttribute("aria-describedby", expiryHint.id);

    // ── Section: Location ──
    const locationSection = createFormSection(body, "Location");

    // Location: 4 sub-fields in a grid (full-width inside the section).
    const locationGroup = locationSection.createDiv({ cls: "molbio-inventory-form-group" });
    const locationGrid = locationGroup.createDiv({ cls: "molbio-inventory-form-location-grid" });
    const locationSuggestions = this.collectLocationSuggestions();
    this.bindLocationInput(locationGrid, "freezer", "Freezer", "Freezer 1", locationSuggestions.freezer);
    this.bindLocationInput(locationGrid, "shelf", "Shelf", "Shelf or rack", locationSuggestions.shelf);
    this.bindLocationInput(locationGrid, "box", "Box", "Box 1", locationSuggestions.box);
    this.bindLocationInput(locationGrid, "well", "Well", "A1", locationSuggestions.well);

    // ── Section: Linkage ──
    const linkageSection = createFormSection(body, "Linkage");

    // Derivative-of (autocompletes against existing items).
    const derivRow = createField(linkageSection, "Derived from", {
      hint: "Optional — id of the parent stock this item came from.",
    });
    const derivRowId = fieldInputId(derivRow);
    const derivInput = derivRow.createEl("input", {
      type: "text",
      cls: "molbio-inventory-form-input",
      attr: {
        placeholder: "Search existing inventory by id…",
        list: "molbio-inventory-derivative-list",
        autocomplete: "off",
        ...(derivRowId ? { id: derivRowId } : {}),
      },
    }) as HTMLInputElement;
    derivInput.value = this.form.derivativeOf;
    derivInput.addEventListener("input", () => {
      this.form.derivativeOf = derivInput.value;
    });
    const derivDatalist = linkageSection.createEl("datalist", {
      attr: { id: "molbio-inventory-derivative-list" },
    });
    for (const item of this.index.items) {
      derivDatalist.createEl("option", {
        attr: { value: item.id, label: item.name },
      });
    }

    // A plasmid stock or a glycerol strain can carry a plasmid.
    if (this.form.kind === "plasmid-stock" || this.form.kind === "strain" || this.form.plasmidPath.trim()) {
      const plasRow = createField(linkageSection, "Plasmid note", {
        hint: "Vault path of the underlying plasmid note (autocompletes).",
      });
      const plasRowId = fieldInputId(plasRow);
      const plasInput = plasRow.createEl("input", {
        type: "text",
        cls: "molbio-inventory-form-input",
        attr: {
          placeholder: "Search plasmid name or path…",
          autocomplete: "off",
          ...(plasRowId ? { id: plasRowId } : {}),
        },
      }) as HTMLInputElement;
      plasInput.value = this.form.plasmidPath;
      plasInput.dataset.inventoryPlasmidInput = "";
      if (this.linkRepairHint) {
        plasRow.createDiv({ cls: "molbio-form-hint", text: this.linkRepairHint });
        this.linkRepairHint = null;
      }
      let pickedName = "";
      plasInput.addEventListener("input", () => {
        if (plasInput.value !== pickedName) this.form.plasmidPath = plasInput.value;
      });
      const suggest = new EntryLinkSuggest(this.app, plasInput, () => loadPlasmidLinkCandidates(this.app));
      this.plasmidSuggest = suggest;
      suggest.onSelect((candidate) => {
        if (plasInput.disabled) return;
        this.form.plasmidPath = candidate.file.path;
        pickedName = candidate.file.path;
        suggest.setValue(candidate.file.path);
        suggest.close();
      });
    }

    // ── Section: Vendor & lot ──
    // Default-collapsed so the simple-register flow stays calm — the nine
    // provenance fields are there for users who track them but never crowd
    // the common path. All nine round-trip through buildInventoryItemMarkdown ↔
    // buildInventoryIndex unchanged.
    const vendorLotSection = createCollapsibleFormSection(
      body,
      "Vendor & lot",
      "Optional provenance — supplier, lot, storage, custody.",
    );
    this.bindFormField(vendorLotSection, "vendor", "Vendor", {
      placeholder: "e.g. NEB, Thermo, ATCC",
    });
    this.bindFormField(vendorLotSection, "catalog", "Catalog #", {
      placeholder: "e.g. C2987I",
    });
    this.bindFormField(vendorLotSection, "lot", "Lot / batch", {
      placeholder: "e.g. 10092612",
    });
    this.bindFormField(vendorLotSection, "owner", "Owner", {
      placeholder: "e.g. initials / name",
    });
    this.bindFormField(vendorLotSection, "storageTemp", "Storage temp", {
      placeholder: "e.g. -80°C, 4°C, RT",
    });
    this.bindFormField(vendorLotSection, "biosafety", "Biosafety", {
      placeholder: "e.g. BSL-1, BSL-2",
    });
    this.bindFormField(vendorLotSection, "receivedAt", "Received", {
      type: "date",
      hint: "Date received.",
    });
    this.bindFormField(vendorLotSection, "openedAt", "Opened", {
      type: "date",
      hint: "Date first opened.",
    });
    this.bindFormField(vendorLotSection, "freezeThawCount", "Freeze–thaw count", {
      type: "number",
      min: "0",
      step: "1",
      placeholder: "0",
      hint: "Non-negative integer.",
    });

    // ── Section: Notes & tags ──
    const notesSection = createFormSection(body, "Notes & tags");

    // Notes.
    const notesRow = createField(notesSection, "Notes", {
      fullWidth: true,
    });
    const notesRowId = fieldInputId(notesRow);
    const notesArea = notesRow.createEl("textarea", {
      cls: "molbio-inventory-form-input molbio-inventory-form-textarea",
      attr: {
        rows: "3",
        placeholder: "Source / lot / supplier / observations",
        ...(notesRowId ? { id: notesRowId } : {}),
      },
    }) as HTMLTextAreaElement;
    notesArea.value = this.form.notes;
    notesArea.addEventListener("input", () => {
      this.form.notes = notesArea.value;
    });

    // Tags (comma-separated).
    const tagsRow = createField(notesSection, "Tags", {
      hint: "Comma-separated, e.g., GFP, local-stock",
      fullWidth: true,
    });
    const tagsRowId = fieldInputId(tagsRow);
    const tagsInput = tagsRow.createEl("input", {
      type: "text",
      cls: "molbio-inventory-form-input",
      attr: { autocomplete: "off", ...(tagsRowId ? { id: tagsRowId } : {}) },
    }) as HTMLInputElement;
    tagsInput.value = this.form.tags;
    tagsInput.addEventListener("input", () => {
      this.form.tags = tagsInput.value;
    });

    // Inline error span — surfaces validation/save failures right next to
    // the actions row instead of relying on a 2.4s Notice toast that an AT
    // user might miss. `aria-live="assertive"` + `role="alert"` ensures the
    // message is announced when populated; hidden when empty.
    // Use an `is-hidden` modifier class instead of inline
    // style so external snippets / theme overrides can target the visible state.
    errorSpan = form.createEl("span", {
      cls: "molbio-inventory-form-error is-hidden",
      attr: { "aria-live": "assertive", role: "alert" },
    });

    // Submit row.
    const actions = form.createDiv({ cls: "molbio-inventory-form-actions" });
    actions.createSpan({
      text: "⌘ Enter to save",
      cls: "molbio-inventory-form-shortcut-hint",
    });
    const cancelBtn = actions.createEl("button", {
      text: "Cancel",
      cls: "molbio-inventory-form-cancel",
      attr: { type: "button" },
    });
    cancelBtn.addEventListener("click", () => this.leaveForm());
    const submitBtn = createActionButton(actions, {
      text: teamMode==="authority" ? teamRequest?.result ? "Open in Team inventory" : teamRequest ? "Send the same request again" : "Send for review" : opts.mode === "register" ? "Save inventory item" : "Save changes",
      cta: true,
      cls: "molbio-inventory-form-submit",
      // No-op click handler: the actual work runs in the form's submit
      // event listener below. This button must remain `type="submit"` so the
      // form fires submit on Enter / click; a listener here would be redundant.
      onClick: () => {},
    });
    submitBtn.type = "submit";
    // Members cannot edit stock details, so omit the Save button and shortcut
    // hint. Keeping the button disabled while detached ensures the submit
    // listener below also refuses (`is-hidden` alone has no CSS rule here).
    if (teamMode !== "single" && teamMode !== "authority") {
      submitBtn.disabled = true; submitBtn.remove();
      actions.querySelector(".molbio-inventory-form-shortcut-hint")?.remove();
    }
    const saveButtonLabel = opts.mode === "register" ? "Save inventory item" : "Save changes";
    const saveButtonAriaLabel = opts.mode === "register"
      ? "Save inventory item in Inventory folder"
      : "Save changes to the existing inventory note";
    submitBtn.setAttribute(
      "aria-label",
      teamMode==="authority" ? "Send this form to Team inventory for review" : saveButtonAriaLabel,
    );

    // Submit handler — runs validation + write, surfaces any failure inline
    // (focus + aria-invalid on the offending input + visible error span) so
    // a screen-reader user gets a clear, persistent signal instead of a
    // transient Notice toast.
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      if (submitBtn.disabled || this.registerSaving || this.formDiscardPending
        || this.containerEl?.classList.contains("is-closing")) return;
      const registering = opts.mode === "register";
      const submittedForm = this.form;
      const currentTeamRequest = () => {
        const request = this.teamFormRequest;
        return teamMode === "authority" && request?.form === submittedForm && request.mode === opts.mode ? request : null;
      };
      const lockedFields = registering ? this.lockInventoryFormFields() : [];
      const restoreSaveFocus = submitBtn.ownerDocument.activeElement === submitBtn;
      if (registering) {
        this.registerSaving = true;
        this.plasmidSuggest?.close();
      }
      submitBtn.disabled = true;
      submitBtn.setText("Saving…");
      submitBtn.setAttribute("aria-busy", "true");
      submitBtn.setAttribute("aria-label", opts.mode === "register" ? "Saving inventory item…" : "Saving changes…");
      const session = this.captureModalSession();
      void (async () => {
        let result: Awaited<ReturnType<typeof this.submitForm>>;
        try {
          // Give the progress label a paint before validation and vault work.
          await yieldInventoryTask();
          if (!this.isModalSessionCurrent(session)) return;
          result = await this.submitForm(opts.mode, session);
        } finally {
          if (registering) {
            this.registerSaving = false;
            if (!currentTeamRequest()) for (const field of lockedFields) field.disabled = false;
          }
        }
        // The form may have been closed while the vault mutation was in
        // flight. Do not write an old result into a detached/reopened form.
        if (!this.isModalSessionCurrent(session)) return;
        const request = currentTeamRequest();
        if (!result.ok) {
          submitBtn.disabled = false;
          submitBtn.setText(request ? request.result ? "Open in Team inventory" : "Send the same request again" : teamMode==="authority" ? "Send for review" : saveButtonLabel);
          submitBtn.removeAttribute("aria-busy");
          submitBtn.setAttribute("aria-label", saveButtonAriaLabel);
          if (result.fieldId !== "amount") clearAmountError();
          if (result.fieldId === "amount" || result.fieldId === "name") {
            errorSpan?.empty();
            errorSpan?.addClass("is-hidden");
            const input = result.fieldId === "amount" ? amountInput : nameInput;
            const message = result.fieldId === "amount" ? amountErrorSpan : nameErrorSpan;
            message.setText(result.error);
            message.removeClass("is-hidden");
            input.setAttribute("aria-invalid", "true");
            input.focus();
            input.scrollIntoView({ block: "center", behavior: "instant" });
          } else {
            errorSpan?.setText(result.error);
            errorSpan?.removeClass("is-hidden");
            if (result.stockRefused) {
              if (restoreSaveFocus && this.form === submittedForm && submitBtn.isConnected
                && submitBtn.ownerDocument.activeElement === submitBtn.ownerDocument.body) {
                submitBtn.focus({ preventScroll: true });
              }
              return;
            }
            const input = result.fieldId === "well" ? form.querySelector<HTMLInputElement>('[aria-label="Location well"]')
              : Array.from(form.querySelectorAll<HTMLElement>("[data-inventory-form-field]")).find(input => input.dataset.inventoryFormField === result.fieldId);
            if (input) {
              input.setAttribute("aria-invalid", "true");
              input.focus({ preventScroll: true });
            } else if (errorSpan) {
              errorSpan.tabIndex = -1;
              errorSpan.focus({ preventScroll: true });
            }
          }
        } else if (request) {
          submitBtn.disabled=false;submitBtn.setText("Open in Team inventory");submitBtn.removeAttribute("aria-busy");submitBtn.setAttribute("aria-label","Open the sent request in Team inventory");
        }
      })();
    });
    if(teamRequest)this.lockInventoryFormFields();
    if (teamMode !== "single" && teamMode !== "authority") this.makeTeamFormReadOnly();

    // Auto-focus name on first paint so the user can start typing — unless
    // the caller asked to focus the kind dropdown instead (e.g., the empty
    // hero's "Any other kind…" card opens the form pointed at the picker).
    if (this.pendingFocusKindOnRender) {
      this.pendingFocusKindOnRender = false;
      queueMicrotask(() => kindSelect.focus({ preventScroll: true }));
    } else {
      queueMicrotask(() => nameInput.focus({ preventScroll: true }));
    }
  }

  /**
   * bind a single-line form input to a string-valued FormState key.
   * Used for the 10 vendor/lot fields. The label is programmatically
   * associated with the input (via createField's minted id) so AT users hear
   * the field name and click-to-focus works.
   */
  private bindFormField(
    parent: HTMLElement,
    key:
      | "vendor"
      | "catalog"
      | "lot"
      | "barcode"
      | "owner"
      | "storageTemp"
      | "biosafety"
      | "receivedAt"
      | "openedAt"
      | "freezeThawCount",
    label: string,
    opts: { type?: string; hint?: string; placeholder?: string; min?: string; step?: string } = {},
  ): void {
    const row = createField(parent, label, opts.hint ? { hint: opts.hint } : {});
    const rowId = fieldInputId(row);
    const input = row.createEl("input", {
      type: opts.type ?? "text",
      cls: "molbio-inventory-form-input",
      attr: {
        autocomplete: "off",
        "data-inventory-form-field": key,
        ...(opts.placeholder ? { placeholder: opts.placeholder } : {}),
        ...(opts.min !== undefined ? { min: opts.min } : {}),
        ...(opts.step !== undefined ? { step: opts.step } : {}),
        ...(rowId ? { id: rowId } : {}),
      },
    }) as HTMLInputElement;
    input.value = this.form[key] ?? "";
    input.addEventListener("input", () => {
      this.form[key] = input.value;
    });
  }

  private collectLocationSuggestions(): Record<"freezer" | "shelf" | "box" | "well", string[]> {
    const keys = ["freezer", "shelf", "box", "well"] as const;
    const seen: Record<(typeof keys)[number], Map<string, string>> = {
      freezer: new Map(),
      shelf: new Map(),
      box: new Map(),
      well: new Map(),
    };
    for (const item of this.index.items) {
      const location = item.location;
      if (!location) continue;
      for (const key of keys) {
        const raw = location[key] ?? "";
        const trimmed = raw.trim();
        if (!trimmed) continue;
        const lower = trimmed.toLocaleLowerCase();
        if (!seen[key].has(lower)) seen[key].set(lower, trimmed);
      }
    }
    return {
      freezer: Array.from(seen.freezer.values()).sort((a, b) => a.localeCompare(b)),
      shelf: Array.from(seen.shelf.values()).sort((a, b) => a.localeCompare(b)),
      box: Array.from(seen.box.values()).sort((a, b) => a.localeCompare(b)),
      well: Array.from(seen.well.values()).sort((a, b) => a.localeCompare(b)),
    };
  }

  private bindLocationInput(
    parent: HTMLElement,
    key: keyof InventoryLocation,
    label: string,
    placeholder: string,
    precomputed?: readonly string[],
  ): void {
    // Build a per-field datalist from prior locations so users don't retype
    // "-80 main facility" five times. Deduped + sorted alphabetically. The list
    // id pattern matches the field name so each input only autocompletes
    // against its own column (freezer values into freezer, etc.).
    const listId = `molbio-inventory-loc-${key}-list`;
    // The caption stays above the box once it holds text; a placeholder would not.
    const field = createField(parent, label);
    const fieldId = fieldInputId(field);
    const input = field.createEl("input", {
      type: "text",
      cls: "molbio-inventory-form-input",
      attr: { placeholder, "aria-label": `Location ${key}`, list: listId, autocomplete: "off", title: `Choose an existing ${key} or enter a new one`, ...(fieldId ? { id: fieldId } : {}) },
    }) as HTMLInputElement;
    input.value = (this.form.location[key] as string | undefined) ?? "";
    input.addEventListener("input", () => {
      this.form.location[key] = input.value;
    });
    const datalist = field.createEl("datalist", { attr: { id: listId } });
    let sorted: string[];
    if (precomputed) {
      sorted = [...precomputed];
    } else {
      const seen = new Map<string, string>();
      for (const item of this.index.items) {
        const value = item.location?.[key] ?? "";
        const trimmed = value.trim();
        if (!trimmed || seen.has(trimmed.toLocaleLowerCase())) continue;
        seen.set(trimmed.toLocaleLowerCase(), trimmed);
      }
      sorted = Array.from(seen.values()).sort((a, b) => a.localeCompare(b));
    }
    if (sorted.length > 0) {
      const doc = field.ownerDocument;
      const frag = doc.createDocumentFragment();
      for (const value of sorted) {
        const option = doc.createElement("option");
        option.setAttribute("value", value);
        frag.appendChild(option);
      }
      datalist.appendChild(frag);
    }
    input.addEventListener("focus", () => {
      if (sorted.length > 0 && !input.value) {
        try { input.showPicker?.(); } catch { /* Older Electron versions do not expose text pickers. */ }
      }
    });
    input.addEventListener("blur", () => {
      const existing = sorted.find((value) => value.toLocaleLowerCase() === input.value.trim().toLocaleLowerCase());
      if (existing) {
        input.value = existing;
        this.form.location[key] = existing;
      }
    });
  }

  // ──────────────────────────────────────────────────────────────────────
  // Submit
  // ──────────────────────────────────────────────────────────────────────

  /** A member reads a stock's details here but cannot change them: text stays selectable, and nothing can be saved. */
  private makeTeamFormReadOnly(): void {
    const fields = this.rootEl?.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
      ".molbio-inventory-form input, .molbio-inventory-form textarea, .molbio-inventory-form select") ?? [];
    for (const field of Array.from(fields)) {
      // Tag names, not instanceof: the form may live in another window's document.
      if (field.tagName === "SELECT" || field.tagName === "INPUT" && ["checkbox", "radio"].includes((field as HTMLInputElement).type)) field.disabled = true;
      else (field as HTMLInputElement | HTMLTextAreaElement).readOnly = true;
      field.setAttribute("aria-readonly", "true");
      // The plugin's disabled look (dimmed, not-allowed cursor) comes from [aria-disabled="true"]; text stays selectable.
      field.setAttribute("aria-disabled", "true");
    }
  }

  private lockInventoryFormFields(): Array<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement> {
    const fields = this.rootEl?.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
      ".molbio-inventory-form input, .molbio-inventory-form textarea, .molbio-inventory-form select") ?? [];
    const enabled = Array.from(fields).filter(field => !field.disabled);
    for (const field of enabled) field.disabled = true;
    return enabled;
  }

  /** Keep an immutable outbox intent; the host persists it before dispatch. */
  private async stageTeamForm(mode:"register"|"update", session:number):Promise<void> {
    if (!this.plugin?.stageTeamInventoryFormRequest) throw new Error("This team hub needs the Team inventory request connection before saving registration or metadata edits.");
    if (this.teamFormSubmission) {
      if (this.teamFormSubmissionForm!==this.form) throw new Error("Finish the current team request before submitting another form.");
      return this.teamFormSubmission;
    }
    const form=this.form, fields=structuredClone(form), target=this.editingItem, reviewedRevision=this.editingItemRevision;
    const existing=this.teamFormRequest?.form===form && this.teamFormRequest.mode===mode ? this.teamFormRequest : null;
    // Capture the patch before the first await. A later sync read must never
    // replace the revision or fields that the user actually reviewed.
    const patch=mode==="update" && !existing ? this.inventoryMutationPatchFromForm() : null;
    const lockedFields=this.lockInventoryFormFields();
    this.teamFormSubmissionForm=form;
    const operation=(async()=>{
      let request=existing;
      if (!request) {
        let command:InventoryTeamFormRequest["command"];
        if (mode==="register") {
          const id=await this.allocateUniqueId(fields.kind);
          let built=false;
          try {
            const item=inventoryItemFromFields(fields,{id,createdAt:Date.now(),kind:fields.kind});
            item.path=canonicalInventoryItemPath(INVENTORY_FOLDER,item.id,[],2,item.name);
            if ((parseInventoryAmount(item.amount??"")?.value??0)>0) item.initialAmount=item.amount;
            buildInventoryItemMarkdown(item);
            command={kind:"register",item,reason:`New stock: ${item.name}`};
            built=true;
          } finally {if(!built)inventoryIdAllocatorFor(this.app.vault as object).reservations.delete(normalizeInventoryIdentity(id));}
        } else {
          if (!target || !reviewedRevision || !patch) throw new Error("Reopen this stock before submitting a metadata edit; its reviewed revision is missing.");
          command={kind:"edit",path:target.path,patch,reviewedRevision,reason:`Update inventory metadata: ${fields.name}`};
        }
        request={form,mode,input:{requestId:createInventoryOperationId("inventory-form"),command}};
        this.teamFormRequest=request;
      }
      this.lockInventoryFormFields();
      if (!request.result) {
        const result=await this.plugin!.stageTeamInventoryFormRequest!(structuredClone(request.input));
        if (result.requestId===request.input.requestId && result.status==="declined") {
          // A declined ID is final: the next Send starts a new request instead of resending this one.
          this.teamFormRequest=null;
          throw Object.assign(new Error(`This request was declined: ${result.declinedReason ?? "no reason was given"}.`), { plain: true });
        }
        if (result.requestId!==request.input.requestId || !["pending","accepted","conflict","failed"].includes(result.status)) throw new Error("The team hub's reply did not match this request. Send the same request again; the change won't apply twice.");
        request.result=result;
      }
      if (!this.isModalSessionCurrent(session)) return;
      notify.ok(`Sent for review: ${describeTeamFormChange(request.input.command)}. Apply it in Team inventory.`);
      await this.plugin!.openTeamInventoryModal?.();
    })();
    this.teamFormSubmission=operation;
    try {await operation;} finally {
      if(this.teamFormSubmission===operation){this.teamFormSubmission=null;this.teamFormSubmissionForm=null;}
      if(this.teamFormRequest?.form!==form && this.form===form && this.isModalSessionCurrent(session))for(const field of lockedFields)field.disabled=false;
    }
  }


  /**
   * Submit the form. Returns a discriminated-union result so the caller can
   * surface inline error UI (aria-invalid + focus return + visible span)
   * instead of relying solely on transient Notice toasts. The success branch
   * has already navigated back to the table view; the failure branch leaves
   * the form intact so the user can fix the offending field.
   */
  private async submitForm(
    mode: "register" | "update",
    session = this.captureModalSession(),
  ): Promise<{ ok: true } | { ok: false; error: string; fieldId: string | null; stockRefused?: true }> {
    if (!this.isModalSessionCurrent(session)) return { ok: true };
    const teamMode=teamInventoryAccessMode(this.app.vault);
    if (teamMode!=="single" && teamMode!=="authority") return {ok:false,error:"Only the team hub can add a stock or change its details. From this computer you can send a use or restock request: open Team inventory, Requests.",fieldId:null};
    if (teamMode==="authority" && this.teamFormRequest?.form===this.form && this.teamFormRequest.mode===mode) {
      try {await this.stageTeamForm(mode,session);return {ok:true};}
      catch(error){return {ok:false,error:`Sending was interrupted. Send the same request again; the change won't apply twice. ${error instanceof Error?error.message:String(error)}`,fieldId:null};}
    }
    if (!this.form.name.trim()) {
      return { ok: false, error: "Name is required.", fieldId: "name" };
    }
    const amountError = formAmountError(this.form);
    if (amountError) return { ok: false, error: amountError, fieldId: "amount" };
    const wellError = inventoryWellError(this.form.location);
    if (wellError) return { ok: false, error: wellError, fieldId: "well" };
    const parentId = this.form.derivativeOf.trim();
    if (parentId && parentId !== this.editingItem?.derivativeOf?.trim()) {
      const parent = this.index.items.find((item) => normalizeInventoryIdentity(item.id) === normalizeInventoryIdentity(parentId));
      if (!parent || parent.path === this.editingItem?.path) {
        return { ok: false, error: "Choose an existing, different inventory item for Derived from.", fieldId: null };
      }
      this.form.derivativeOf = parent.id;
    }
    try {
      if (teamMode==="authority") {
        await this.stageTeamForm(mode,session);
      } else if (mode === "register") {
        await this.createNewItem(session);
      } else {
        const refusal = await this.updateExistingItem(session);
        if (refusal) return { ok: false, error: refusal, fieldId: null, stockRefused: true };
      }
      if (!this.isModalSessionCurrent(session)) return { ok: true };
      return { ok: true };
    } catch (err) {
      if (err instanceof InventoryStockUpdateRefusedError) {
        if (this.isModalSessionCurrent(session)) notify.warn(err.message);
        return { ok: false, error: err.message, fieldId: null, stockRefused: true };
      }
      const action = mode === "register" ? "Register item" : "Update item";
      // Also surface as a Notice — write failures are infrequent enough that
      // the toast + inline span double-up is reasonable belt-and-braces.
      if (this.isModalSessionCurrent(session)) {
        if (err instanceof InventoryRegistrationRecoveryRequiredError) {
          const fragment = document.createDocumentFragment();
          const message = document.createElement("span");
          message.textContent = err.message;
          const button = document.createElement("button");
          button.className = "mod-cta";
          button.type = "button";
          button.textContent = "Open Inventory Health";
          button.addEventListener("click", () => { void this.openInventoryHealth(); });
          fragment.append(message, button);
          notify.actionable(fragment, 10_000);
        } else {
          notify.error(action, err);
        }
      }
      if (err instanceof Error && "plain" in err) return { ok: false, error: err.message, fieldId: null };
      const field = err && typeof err === "object" && "field" in err ? String(err.field) : null;
      const kept=teamMode==="authority" && this.teamFormRequest?.form===this.form ? "Saving was interrupted. Send the same request again; the change won't apply twice. " : "";
      const error = `${kept}${action} failed: ${err instanceof Error ? err.message : String(err)}`;
      return { ok: false, error, fieldId: field };
    }
  }

  private async createNewItem(session = this.captureModalSession()): Promise<void> {
    if (!this.isModalSessionCurrent(session)) return;
    const kind = this.form.kind;
    const id = await this.allocateUniqueId(kind);
    const allocator = inventoryIdAllocatorFor(this.app.vault as object);
    try {
      if (!this.isModalSessionCurrent(session)) return;
      await this.createNewItemWithId(id, kind, session);
    } finally {
      allocator.reservations.delete(normalizeInventoryIdentity(id));
    }
  }

  private async createNewItemWithId(
    id: string,
    kind: InventoryItemKind,
    session: number,
  ): Promise<void> {
    if (!this.isModalSessionCurrent(session)) return;
    const item = this.toInventoryItemFromForm(id, kind, Date.now());
    if ((parseInventoryAmount(item.amount ?? "")?.value ?? 0) > 0) item.initialAmount = item.amount;

    const path = resolveInventoryImportPath(INVENTORY_FOLDER, item, new Map(), this.app.vault, [], 0);
    item.path = path;
    let markdown = buildInventoryItemMarkdown(item);
    return withInventoryStockWrite(this.app.vault, item, () => withInventoryOperationSourceLock(path, async () => {
      const reverseLinkPath = item.plasmidPath ?? this.initialLinkPlasmid;
      let reverseTarget: (PlasmidLinkCandidate & { file: TFile; plasmid?: unknown; sourceText?: string }) | null = null;
      let file: TFile;
      let journalPath: string | null = null;
      let journal: InventoryOperationJournalRecord | null = null;
      let createdStockPath: string | null = null;
      if (reverseLinkPath) {
        const resolution = await this.resolvePlasmidReference(reverseLinkPath);
        if (!this.isModalSessionCurrent(session)) return;
        if (resolution.state !== "unique" || !resolution.target) {
          throw new Error(`Cannot link inventory item to plasmid (${resolution.state}): ${resolution.message}`);
        }
        reverseTarget = resolution.target;
        // Keep plasmid-block validation and the multi-note journal writes in
        // separate tasks; a large plasmid body can take a measurable turn to
        // parse even though only this one canonical note was read.
        await yieldInventoryTask();
        if (!this.isModalSessionCurrent(session)) return;
      }
      await this.ensureFolder(INVENTORY_FOLDER);
      if (reverseLinkPath) {
        await this.ensureFolder(INVENTORY_JOURNAL_FOLDER);
        const operationId = createInventoryOperationId("inventory-plasmid-register");
        // The operation witness must be part of the exact source bytes whose
        // post-CAS revision is journaled. Recovery otherwise cannot distinguish
        // an ABA source state from this register operation's write.
        markdown = stampInventoryOperationWitness(markdown, operationId);
        const createdAt = new Date().toISOString();
        journalPath = inventoryOperationJournalPath(operationId);
        if (!reverseTarget?.sourceText) {
          throw new Error(`Linked plasmid "${reverseLinkPath}" could not be read for a safe backlink.`);
        }
        const newPlasmidRevision = computeVaultRevision(reverseTarget.sourceText);
        journal = {
          operationId,
          kind: "inventory-plasmid-relink",
          sourcePath: path,
          expectedRevision: computeVaultRevision(""),
          afterRevision: computeVaultRevision(markdown),
          itemId: item.id,
          sourceCreated: true,
          sourceWitnessRequired: true,
          // Recovery addresses canonical vault paths, never UI aliases or an
          // ambiguous basename. Resolution above fails before any journal or
          // inventory record is written.
          newPlasmidPath: reverseTarget?.path ?? reverseLinkPath,
          newPlasmidRevision,
          phase: "prepared",
          createdAt,
          updatedAt: createdAt,
        };
        await this.app.vault.create(journalPath, buildInventoryOperationJournalMarkdown(journal));
      }
      const revalidateRegistrationTarget = async (): Promise<void> => {
        if (!reverseTarget || !journal || !journalPath) return;
        const targetFile = reverseTarget.file;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const observedPath = targetFile.path;
          if (this.app.vault.getAbstractFileByPath(observedPath) !== targetFile) {
            throw new Error(`Linked plasmid "${reverseLinkPath}" disappeared or was replaced before registration could finish.`);
          }
          const sourceText = await this.app.vault.cachedRead(targetFile);
          if (targetFile.path !== observedPath) continue;
          if (this.app.vault.getAbstractFileByPath(observedPath) !== targetFile) {
            throw new Error(`Linked plasmid "${reverseLinkPath}" disappeared or was replaced before registration could finish.`);
          }
          const refreshed = this.plasmidLinkCandidateFromSource(targetFile, sourceText);
          if (!refreshed.valid) {
            throw new Error(`Linked plasmid "${observedPath}" is no longer a valid plasmid note.`);
          }
          item.plasmidPath = observedPath;
          const nextMarkdown = stampInventoryOperationWitness(
            buildInventoryItemMarkdown(item),
            journal.operationId,
          );
          const nextPlasmidRevision = computeVaultRevision(sourceText);
          const nextAfterRevision = computeVaultRevision(nextMarkdown);
          if (journal.newPlasmidPath !== observedPath
            || journal.newPlasmidRevision !== nextPlasmidRevision
            || journal.afterRevision !== nextAfterRevision) {
            journal = await this.updateInventoryOperationJournal(
              journalPath,
              journal,
              {
                ...journal,
                newPlasmidPath: observedPath,
                newPlasmidRevision: nextPlasmidRevision,
                afterRevision: nextAfterRevision,
                updatedAt: new Date().toISOString(),
              },
            );
          }
          markdown = nextMarkdown;
          reverseTarget = { ...refreshed, file: targetFile, sourceText };
          if (targetFile.path === observedPath
            && this.app.vault.getAbstractFileByPath(observedPath) === targetFile) return;
        }
        throw new Error(`Linked plasmid "${reverseLinkPath}" kept moving during registration; retry after it settles.`);
      };
      let stockWasCreated = false;
      try {
        let commitTargetValidated = false;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          await revalidateRegistrationTarget();
          await this.assertInventoryIdAvailableAtCommit(id);
          const targetFile = reverseTarget?.file;
          if (!targetFile
            || targetFile.path === item.plasmidPath
              && this.app.vault.getAbstractFileByPath(targetFile.path) === targetFile) {
            commitTargetValidated = true;
            break;
          }
        }
        if (!commitTargetValidated) {
          throw new Error(`Linked plasmid "${reverseLinkPath}" kept moving during registration; retry after it settles.`);
        }
        let stockMarkdown = markdown;
        const skippedStock = await assertInventoryStockAvailable(this.app.vault, item, new InventoryStockIndex(this.app.metadataCache));
        if (skippedStock.length && this.isModalSessionCurrent(session)) notify.warn(describeSkippedStockNotes(skippedStock));
        if (!this.isModalSessionCurrent(session)) return;
        file = await this.app.vault.create(path, markdown);
        invalidateInventoryStockIndex(this.app.vault, path);
        createdStockPath = file.path;
        stockWasCreated = true;
        if (journal && journalPath) {
          journal = await this.updateInventoryOperationJournal(
            journalPath,
            journal,
            advanceInventoryOperationJournal(journal, "source-updated"),
          );
        }
        if (reverseLinkPath) {
          // The create + journal adapters can resolve entirely in the
          // microtask queue. Yield before parsing and writing the reciprocal
          // plasmid backlink so the two-note transaction stays responsive
          // with synchronous test or third-party vault adapters too.
          await yieldInventoryTask();
          let linked = false;
          for (let attempt = 0; attempt < 3 && !linked; attempt += 1) {
            await revalidateRegistrationTarget();
            if (markdown !== stockMarkdown) {
              if (typeof this.app.vault.process !== "function") {
                throw new Error(`${file.path} cannot follow a moved plasmid safely: this vault does not support safe note updates.`);
              }
              const expectedStockRevision = computeVaultRevision(stockMarkdown);
              const nextStockMarkdown = markdown;
              await this.app.vault.process(file, (latest) => {
                if (computeVaultRevision(latest) !== expectedStockRevision) {
                  throw new Error(`${file.path} changed while its moved plasmid link was being repaired; refusing to overwrite it.`);
                }
                return nextStockMarkdown;
              });
              stockMarkdown = nextStockMarkdown;
            }
            const plasmidFile = reverseTarget?.file;
            if (!plasmidFile) throw new Error(`Linked plasmid "${reverseLinkPath}" was not found.`);
            const expectedRevision = journal?.newPlasmidRevision;
            if (!expectedRevision) {
              throw new Error(`Linked plasmid "${plasmidFile.path}" is missing its journaled revision.`);
            }
            try {
              await this.linkInventoryToPlasmid(
                item,
                plasmidFile,
                {
                  throwOnFailure: true,
                  expectedRevision,
                  expectedTargetPath: item.plasmidPath,
                  ...(reverseTarget?.sourceText !== undefined ? { sourceText: reverseTarget.sourceText } : {}),
                  ...(reverseTarget?.plasmid !== undefined ? { plasmid: reverseTarget.plasmid } : {}),
                },
                session,
              );
              linked = true;
            } catch (error) {
              if (!(error instanceof InventoryPlasmidTargetMovedError) || attempt === 2) throw error;
            }
          }
        }
      } catch (err) {
        if (journal && journalPath) {
          try {
            const detail = err instanceof Error ? err.message : String(err);
            journal = await this.updateInventoryOperationJournal(
              journalPath,
              journal,
              stockWasCreated
                ? advanceInventoryOperationJournal(journal, "rollback-required", { error: detail })
                : advanceInventoryOperationJournal(journal, "rolled-back", { error: detail }),
            );
          } catch {
            /* The prepared journal remains evidence for startup recovery. */
          }
        }
        if (stockWasCreated) {
          const targetPath = reverseTarget?.file.path ?? reverseLinkPath ?? "the plasmid";
          const detail = err instanceof Error ? err.message : String(err);
          throw new InventoryRegistrationRecoveryRequiredError(
            `Stock "${item.name}" was saved at "${createdStockPath ?? path}", but its backlink to "${targetPath}" could not be confirmed. `
              + `Use Inventory Health to recover or review this registration. ${detail}`,
          );
        }
        throw err;
      }
      if (journal && journalPath) {
        const completedJournal = journal;
        const completedPath = journalPath;
        void (async () => {
          try {
            const linked = await this.updateInventoryOperationJournal(
              completedPath, completedJournal,
              advanceInventoryOperationJournal(completedJournal, "backlinks-updated"),
            );
            await this.updateInventoryOperationJournal(
              completedPath, linked, advanceInventoryOperationJournal(linked, "committed"),
            );
          } catch (error) {
            console.warn("[molbio] Inventory link journal awaits recovery:", error);
          }
        })();
      }
      if (!this.isModalSessionCurrent(session)) return;
      if (this.onRegistered) {
        this.closeNow();
        notify.ok(`Registered ${item.name}`);
        this.onRegistered(file, item);
        return;
      }
      // Give input a turn between completing the linked write and building
      // the table. Some vault adapters finish every write in microtasks.
      await yieldInventoryTask();
      if (!this.isModalSessionCurrent(session)) return;
      if (this.plugin?.settings) {
        const current = this.plugin.settings.inventoryViewerState ?? null;
        this.plugin.settings.inventoryViewerState = {
          search: current?.search ?? "",
          kind: current?.kind ?? "all",
          status: current?.status ?? "all",
          location: current?.location ?? "",
          view: "table",
          lastViewedItemPath: file.path,
          version: 1,
          savedAt: Date.now(),
        };
      }
      if (!this.isModalSessionCurrent(session)) return;
      this.lastRegisteredKind = kind;
      this.lastRegisteredLocation = { ...item.location };
      this.search = "";
      this.filterKind = "all";
      this.filterStatus = "all";
      this.filterLocation = "";
      this.filterPlasmid = null;
      this.restoreLastViewedPage = true;
      this.beginNewlyRegisteredReveal(file.path);
      // Apply only this saved note to the current inventory snapshot so the
      // row can paint now. The queued vault/index reconciliation is allowed to
      // finish later; it may be behind a whole-vault refresh or cold shared
      // note-index build and must never hold the successful save open.
      this.publishSavedInventoryPath(file.path, markdown, item, session);
      if (!this.isModalSessionCurrent(session)) return;
      this.editingItem = null;
      this.form = createBlankForm();
      this.setView("table");
      this.updateSavedPathAfterPaint(file.path, markdown, session);
      notify.ok(`Registered ${item.name}`);
    }));
  }

  /**
   * Resolve a plasmid without choosing an arbitrary first basename match.
   * Stable ID wins, followed by canonical path; a basename is accepted only
   * when exactly one indexed plasmid owns it. Write paths additionally call
   * `resolvePlasmidReference`, which reparses authoritative note bytes.
   */
  private resolvePlasmidFile(pathOrBasename: string): TFile | null {
    const trimmed = pathOrBasename.trim();
    if (!trimmed) return null;
    const candidates = this.collectPlasmidLinkCandidates();
    const stableIdMatch = candidates.some((candidate) => candidate.id?.trim() === trimmed);
    const canonicalInput = trimmed.replace(/\\/g, "/").replace(/^\.\//, "");
    const exactPath = candidates.find((candidate) => samePlasmidPathIdentity(candidate.path, canonicalInput))
      ?? (!canonicalInput.endsWith(".md")
        ? candidates.find((candidate) => samePlasmidPathIdentity(candidate.path, `${canonicalInput}.md`))
        : undefined);
    // Stable ids are authoritative. Only fall through to an exact path, then
    // the basename alias when no stable id claim matches the input.
    const selector = stableIdMatch
      ? { plasmidId: trimmed }
      : exactPath
        ? { path: exactPath.path }
        : { basename: trimmed.replace(/\.md$/i, "") };
    const resolution = resolvePlasmidTarget(candidates, selector);
    return resolution.state === "unique" && resolution.target
      ? resolution.target.file
      : null;
  }

  /** Candidate scan used by synchronous picker helpers; writes revalidate via the async parser. */
  private collectPlasmidLinkCandidates(): Array<PlasmidLinkCandidate & { file: TFile }> {
    const files = this.app.vault.getMarkdownFiles().filter((file) => file.extension.toLowerCase() === "md");
    return files.map((file) => {
      const fm = this.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined;
      const id = typeof fm?.["molbio_id"] === "string"
        ? fm["molbio_id"] as string
        : typeof fm?.["molbio-id"] === "string"
          ? fm["molbio-id"] as string
          : undefined;
      const rawKind = fm?.["molbio-kind"] ?? fm?.kind;
      const kind = typeof rawKind === "string" ? rawKind.trim().toLowerCase() : undefined;
      return {
        file,
        path: file.path,
        basename: file.basename,
        ...(id ? { id } : {}),
        kind,
        valid: kind === "plasmid",
      };
    });
  }

  private plasmidLinkCandidateFromSource(
    file: TFile,
    source: string | undefined,
    fallbackFrontmatter?: Record<string, unknown> | null,
    options: { identityOnly?: boolean } = {},
  ): PlasmidLinkCandidate & { file: TFile; plasmid?: unknown; sourceText?: string } {
    let parsedPlasmid: unknown;
    let valid = false;
    if (source !== undefined) {
      const block = extractInventoryPlasmidBlock(source);
      const parsed = block
        ? options.identityOnly ? parsePlasmidLinkIdentity(block) : parsePlasmidBlock(block)
        : null;
      if (parsed && ("ok" in parsed ? parsed.ok : true)) {
        parsedPlasmid = "plasmid" in parsed ? parsed.plasmid : parsed;
        valid = true;
      }
    }
    const fm = source === undefined ? fallbackFrontmatter ?? null : extractFrontmatterRecord(source);
    const frontmatterId = typeof fm?.["molbio_id"] === "string"
      ? (fm["molbio_id"] as string).trim()
      : typeof fm?.["molbio-id"] === "string"
        ? (fm["molbio-id"] as string).trim()
        : "";
    const parsedId = parsedPlasmid && typeof parsedPlasmid === "object"
      && typeof (parsedPlasmid as Record<string, unknown>).id === "string"
      ? ((parsedPlasmid as Record<string, unknown>).id as string).trim()
      : "";
    return {
      file,
      path: file.path,
      basename: file.basename,
      id: frontmatterId || parsedId || undefined,
      valid,
      parsed: valid,
      ...(frontmatterId && parsedId && frontmatterId !== parsedId ? { identityConflict: true } : {}),
      ...(parsedPlasmid !== undefined ? { plasmid: parsedPlasmid } : {}),
      ...(source !== undefined ? { sourceText: source } : {}),
    };
  }

  private async collectSharedPlasmidLinkCandidates(
    selector: string,
  ): Promise<Array<PlasmidLinkCandidate & { file: TFile; plasmid?: unknown; sourceText?: string }> | null> {
    const noteIndex = getVaultNoteIndex(this.app);
    if (!noteIndex?.settledState) return null;
    const trimmed = selector.trim();
    const normalizedPath = trimmed.replace(/\\/g, "/").replace(/^\.\//, "");
    const normalizedBasename = normalizedPath.split("/").pop()?.replace(/\.md$/i, "").toLocaleLowerCase("en-US") ?? "";
    const frontmatterId = (entry: ReturnType<typeof noteIndex.allEntries>[number]): string => {
      const value = entry.frontmatter?.["molbio_id"] ?? entry.frontmatter?.["molbio-id"];
      return typeof value === "string" ? value.trim() : "";
    };
    const entries = noteIndex.allEntries();
    const candidates: Array<PlasmidLinkCandidate & { file: TFile; plasmid?: unknown; sourceText?: string }> = [];
    const candidatePaths = new Set<string>();
    for (let index = 0; index < entries.length; index += 1) {
      if (index > 0 && index % INVENTORY_HEALTH_BATCH_SIZE === 0) await yieldInventoryTask();
      const entry = entries[index];
      if (entry.file.extension.toLowerCase() !== "md") continue;
      const basename = (entry.file.basename ?? entry.path.split("/").pop()?.replace(/\.md$/i, "") ?? "")
        .toLocaleLowerCase("en-US");
      const pathMatches = samePlasmidPathIdentity(entry.path, normalizedPath)
        || samePlasmidPathIdentity(entry.path, `${normalizedPath}.md`);
      const idMatches = frontmatterId(entry) === trimmed;
      // Plasmid notes are identified by the shared index. Other notes only
      // matter when they match the selector or make a stable-id claim.
      if (!entry.hasPlasmidBlock && !idMatches && basename !== normalizedBasename && !pathMatches) continue;
      let source = entry.sourceText;
      if (source === undefined && entry.hasPlasmidBlock) {
        try {
          source = await this.app.vault.cachedRead(entry.file);
        } catch {
          // Keep the cache's stable-id claim as an invalid candidate so an
          // unreadable note cannot disappear from duplicate-id checks.
        }
      }
      candidates.push(this.plasmidLinkCandidateFromSource(entry.file, source, entry.frontmatter));
      candidatePaths.add(entry.path);
    }
    // Keep duplicate stable-id detection complete without parsing unrelated
    // notes. The note index has already parsed their frontmatter for us.
    const plasmidIds = new Set(candidates.filter((candidate) => candidate.valid)
      .map((candidate) => candidate.id?.trim()).filter((id): id is string => Boolean(id)));
    if (plasmidIds.size > 0) {
      for (let index = 0; index < entries.length; index += 1) {
        if (index > 0 && index % INVENTORY_HEALTH_BATCH_SIZE === 0) await yieldInventoryTask();
        const entry = entries[index];
        const id = frontmatterId(entry);
        if (entry.file.extension.toLowerCase() !== "md" || candidatePaths.has(entry.path) || !plasmidIds.has(id)) continue;
        candidates.push(this.plasmidLinkCandidateFromSource(entry.file, undefined, entry.frontmatter));
      }
    }
    return candidates;
  }

  /**
   * Validate canonical paths directly; alias resolution uses the shared note
   * index when it is ready. This keeps a normal picker-selected save to one
   * source note while retaining ambiguity checks for aliases.
   */
  private async resolvePlasmidReference(
    pathOrBasename: string,
    strictOldAlias = false,
  ): Promise<PlasmidLinkResolution<PlasmidLinkCandidate & { file: TFile; plasmid?: unknown; sourceText?: string }>> {
    const directPath = pathOrBasename.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (directPath.endsWith(".md") || directPath.includes("/")) {
      const exact = this.app.vault.getAbstractFileByPath(directPath.endsWith(".md") ? directPath : `${directPath}.md`);
      if (exact instanceof TFile) {
        const source = await this.app.vault.cachedRead(exact);
        const candidate = this.plasmidLinkCandidateFromSource(exact, source, undefined, { identityOnly: true });
        // A canonical path already names one exact note. This backlink only
        // needs a valid plasmid identity header; its 50 kb sequence and
        // feature table are unchanged. Cross-note duplicate checks still
        // apply to aliases below.
        return resolvePlasmidTarget([candidate], { path: exact.path });
      }
    }
    const sharedCandidates = await this.collectSharedPlasmidLinkCandidates(pathOrBasename);
    if (sharedCandidates === null) {
      return {
        state: "not-found",
        matches: [],
        message: "The plasmid index is still updating. Choose the canonical path from suggestions and save again.",
      };
    }
    const candidates = sharedCandidates;
    const trimmed = pathOrBasename.trim();
    const stableIdMatch = candidates.some((candidate) => candidate.id?.trim() === trimmed);
    const canonicalInput = trimmed.replace(/\\/g, "/").replace(/^\.\//, "");
    const exactPath = candidates.find((candidate) => samePlasmidPathIdentity(candidate.path, canonicalInput))
      ?? (!canonicalInput.endsWith(".md")
        ? candidates.find((candidate) => samePlasmidPathIdentity(candidate.path, `${canonicalInput}.md`))
        : undefined);
    if (strictOldAlias && !canonicalInput.includes("/") && !canonicalInput.endsWith(".md")) {
      const query = canonicalInput.toLocaleLowerCase();
      const matches = candidates.filter((candidate) => candidate.valid && [
        candidate.id,
        candidate.basename,
        (candidate.plasmid as { name?: string } | undefined)?.name,
      ].some((value) => value?.toLocaleLowerCase() === query));
      if (new Set(matches.map((candidate) => candidate.path)).size > 1) {
        return { state: "ambiguous", matches, message: `Old plasmid reference "${pathOrBasename}" matches multiple notes.` };
      }
    }
    // The cached plasmid candidates plus matching frontmatter claims preserve
    // duplicate stable-id detection without rereading unrelated note sources.
    const selector = stableIdMatch
      ? { plasmidId: trimmed }
      : exactPath
        ? { path: exactPath.path }
        : { basename: trimmed.replace(/\.md$/i, "") };
    return resolvePlasmidTarget(candidates, selector);
  }

  /**
   * path-explicit reverse-link writer. Stamps `inventory-stocks`
   * on the target plasmid file's frontmatter. Mirrors the body of
   * `linkToActiveConstruct` but takes the target file as a parameter so
   * the register-with-context flow can write the reverse link to the
   * actually-linked plasmid, not whatever happens to be the active file.
   *
   * Failure is non-fatal: the primary create has already succeeded, so we
   * surface the error via Notice and return without throwing.
   */
  private async linkInventoryToPlasmid(
    item: InventoryItem,
    target: TFile,
    options: {
      throwOnFailure?: boolean;
      expectedRevision?: VaultRevision;
      expectedTargetPath?: string;
      sourceText?: string;
      plasmid?: unknown;
    } = {},
    session = this.captureModalSession(),
  ): Promise<boolean> {
    if (target.extension.toLowerCase() !== "md") {
      if (this.isModalSessionCurrent(session)) {
        notify.warn("Reverse link skipped: target is not a markdown file.");
      }
      if (options.throwOnFailure) throw new Error("Reverse link target is not a markdown file.");
      return false;
    }
    try {
      const source = options.sourceText ?? await this.app.vault.cachedRead(target);
      const block = options.plasmid === undefined ? extractInventoryPlasmidBlock(source) : null;
      const parsed = options.plasmid !== undefined
        ? { ok: true as const, plasmid: options.plasmid as { id?: unknown; name?: unknown } }
        : block ? parsePlasmidBlock(block) : null;
      if (!parsed || !parsed.ok) {
        throw new Error(`Reverse link target ${target.path} is not a valid plasmid note.`);
      }
      const fm = extractFrontmatterRecord(source)
        ?? this.app.metadataCache.getFileCache(target)?.frontmatter as Record<string, unknown> | undefined;
      const frontmatterId = typeof fm?.["molbio_id"] === "string"
        ? (fm["molbio_id"] as string).trim()
        : typeof fm?.["molbio-id"] === "string"
          ? (fm["molbio-id"] as string).trim()
          : "";
      const parsedId = typeof parsed.plasmid.id === "string" ? parsed.plasmid.id.trim() : "";
      if (frontmatterId && parsedId && frontmatterId !== parsedId) {
        throw new Error(`Reverse link target ${target.path} has conflicting stable plasmid ids (${frontmatterId} vs ${parsedId}).`);
      }
      const observedRevision = computeVaultRevision(source);
      const expectedRevision = options.expectedRevision ?? observedRevision;
      if (observedRevision !== expectedRevision) {
        throw new InventoryPlasmidRevisionConflictError(target.path);
      }
      const currentIds = readInventoryStockIds(source);
      const itemIdentity = normalizeInventoryIdentity(item.id);
      if (!currentIds.some((id) => normalizeInventoryIdentity(id) === itemIdentity)) currentIds.push(item.id);
      if (options.expectedTargetPath
        && (target.path !== options.expectedTargetPath
          || this.app.vault.getAbstractFileByPath(options.expectedTargetPath) !== target)) {
        throw new InventoryPlasmidTargetMovedError(options.expectedTargetPath);
      }
      await this.processPlasmidStockList(
        target,
        source,
        expectedRevision,
        currentIds,
        new Map([[item.id, item.path]]),
        options.expectedTargetPath,
      );
      // If the target happens to be the active note as well, keep the
      // in-memory linked-id set in sync so the row's Link icon flips on
      // the next render. (No-op otherwise — the next collectLinkedIds
      // on modal reopen will pick up the new state.)
      const active = this.app.workspace.getActiveFile();
      if (active && samePlasmidPathIdentity(active.path, target.path)) {
        if (this.isModalSessionCurrent(session)) this.linkedIdSet.add(itemIdentity);
      }
      const plasmidName = typeof parsed.plasmid.name === "string" ? parsed.plasmid.name.trim() : "";
      const targetLabel = plasmidName || target.basename;
      if (!options.throwOnFailure && this.isModalSessionCurrent(session)) notify.ok(`Linked ${item.name} → ${targetLabel}`);
      return true;
    } catch (err) {
      if (err instanceof SafeProcessConflictError) {
        if (this.isModalSessionCurrent(session)) {
          notify.warn(`${target.basename} changed externally — please retry the link.`);
        }
        if (options.throwOnFailure) throw err;
        return false;
      }
      if (options.throwOnFailure) {
        if (options.expectedRevision && err instanceof InventoryPlasmidRevisionConflictError) {
          throw inventoryPlasmidOperationConflict(target.path, err);
        }
        throw err;
      }
      if (this.isModalSessionCurrent(session)) notify.error("Link inventory", err instanceof Error ? err.message.replaceAll("inventory note", "plasmid note") : err);
      return false;
    }
  }

  private async unlinkInventoryFromPlasmid(
    itemId: string,
    target: TFile,
    options: { throwOnFailure?: boolean; expectedRevision?: VaultRevision } = {},
    session = this.captureModalSession(),
  ): Promise<boolean> {
    if (target.extension.toLowerCase() !== "md") {
      if (options.throwOnFailure) throw new Error("Reverse unlink target is not a markdown file.");
      return false;
    }
    try {
      const source = await this.app.vault.cachedRead(target);
      const observedRevision = computeVaultRevision(source);
      const expectedRevision = options.expectedRevision ?? observedRevision;
      if (observedRevision !== expectedRevision) {
        throw new InventoryPlasmidRevisionConflictError(target.path);
      }
      const itemIdentity = normalizeInventoryIdentity(itemId);
      const currentIds = readInventoryStockIds(source).filter(
        (id) => normalizeInventoryIdentity(id) !== itemIdentity,
      );
      await this.processPlasmidStockList(target, source, expectedRevision, currentIds);
      const active = this.app.workspace.getActiveFile();
      if (active && samePlasmidPathIdentity(active.path, target.path) && this.isModalSessionCurrent(session)) {
        this.linkedIdSet.delete(itemIdentity);
      }
      if (!options.throwOnFailure && this.isModalSessionCurrent(session)) notify.ok(`Unlinked ${itemId} ← ${target.basename}`);
      return true;
    } catch (err) {
      if (options.throwOnFailure) {
        if (options.expectedRevision && err instanceof InventoryPlasmidRevisionConflictError) {
          throw inventoryPlasmidOperationConflict(target.path, err);
        }
        throw err;
      }
      if (this.isModalSessionCurrent(session)) {
        notify.warn(`${target.basename} could not remove the stale inventory backlink; repair is required.`);
      }
      return false;
    }
  }

  private async processPlasmidStockList(
    target: TFile,
    source: string,
    expectedRevision: VaultRevision,
    ids: readonly string[],
    itemPaths: ReadonlyMap<string, string> = new Map(),
    expectedTargetPath?: string,
  ): Promise<void> {
    const { key } = readInventoryStockList(source);
    const write = (latest: string): string => {
      if (expectedTargetPath
        && (target.path !== expectedTargetPath
          || this.app.vault.getAbstractFileByPath(expectedTargetPath) !== target)) {
        throw new InventoryPlasmidTargetMovedError(expectedTargetPath);
      }
      if (computeVaultRevision(latest) !== expectedRevision) {
        throw new InventoryPlasmidRevisionConflictError(target.path);
      }
      // Preserve the one existing managed alias. Creating a second spelling
      // would make recovery ambiguous and could leave the old alias stale on
      // a later unlink. `readInventoryStockList` rejects notes that already
      // contain multiple aliases before any write is attempted.
      return syncInventoryStockNoteLinks(mutateInventoryFrontmatterListMarkdown(latest, key, ids), ids, itemPaths);
    };
    if (typeof this.app.vault.process === "function") {
      await this.app.vault.process(target, write);
    } else {
      // A separate read followed by modify cannot provide a CAS. Fail closed
      // for legacy/test adapters instead of claiming the final read protects
      // against an external writer in the gap before modify().
      throw new Error(`${target.path} cannot be safely relinked: this vault does not support safe note updates.`);
    }
  }

  private async updateExistingItem(session = this.captureModalSession()): Promise<string | void> {
    const target = this.editingItem;
    if (!target) {
      const message = "Nothing to update.";
      if (this.isModalSessionCurrent(session)) notify.warn(message);
      return message;
    }
    const missingMessage = `File ${target.path} no longer exists.`;
    const changedMessage = `${target.path} was changed externally since you opened it. `
      + "Close and reopen the item to see the latest version, then re-apply your changes.";
    const file = this.app.vault.getAbstractFileByPath(target.path);
    if (!(file instanceof TFile)) {
      if (this.isModalSessionCurrent(session)) notify.warn(missingMessage);
      return missingMessage;
    }
    const expectedRevision = this.editingItemRevision;
    const patch = this.inventoryMutationPatchFromForm();
    const intended = this.toInventoryItemFromForm(target.id, this.form.kind, target.createdAt);
    const stockPathRefusal = (): string | undefined => {
      const current = this.app.vault.getAbstractFileByPath(target.path);
      if (current !== file) return current instanceof TFile ? changedMessage : missingMessage;
    };
    const rethrowStockWriteError = (err: unknown): never => {
      const refusal = stockPathRefusal();
      if (refusal) throw new InventoryStockUpdateRefusedError(refusal);
      if (err instanceof Error && "code" in err && err.code === "ENOENT") {
        throw new InventoryStockUpdateRefusedError(missingMessage);
      }
      throw err;
    };
    return withInventoryStockWrite(this.app.vault, intended, () => withInventoryOperationSourceLock(target.path, async () => {
      // Optimistic-lock the complete note, not only file.stat.mtime. Content
      // revisions catch same-tick and sync-preserved edits, while the second
      // comparison inside Vault.process closes the read-to-write race.
      let source: string;
      try {
        source = await this.app.vault.cachedRead(file);
      } catch (err) {
        return rethrowStockWriteError(err);
      }
      if (!this.isModalSessionCurrent(session)) return;
      const pathRefusal = stockPathRefusal();
      if (pathRefusal) throw new InventoryStockUpdateRefusedError(pathRefusal);
      const currentRevision = computeVaultRevision(source);
      if (expectedRevision && currentRevision !== expectedRevision) {
        notify.warn(changedMessage);
        return changedMessage;
      }
      // Build the preservation-aware mutation before creating any journal or
      // relation side effects. The old/new link diff is part of the same
      // durable operation when the forward pointer changes.
      source = await settleInventoryOperationActivity(this.app, target.path, source);
      if (!this.isModalSessionCurrent(session)) return;
      const requestedOldPlasmidPath = target.plasmidPath?.trim() ?? "";
      const requestedNewPlasmidPath = typeof patch.plasmidPath === "string"
        ? patch.plasmidPath.trim()
        : "";
      const linkUnchanged = requestedOldPlasmidPath === requestedNewPlasmidPath;
      let repairedLegacyPath = "";
      if (linkUnchanged && requestedOldPlasmidPath && !this.app.vault.getAbstractFileByPath(requestedOldPlasmidPath)) {
        const resolved = resolveImportedPlasmidPath(requestedOldPlasmidPath, await scanImportPlasmids(this.app));
        if (resolved.state === "unique" && resolved.path) repairedLegacyPath = resolved.path;
      }
      const oldPlasmidHint = requestedOldPlasmidPath
        ? this.resolvePlasmidFile(requestedOldPlasmidPath)
        : null;
      const newPlasmidHint = requestedNewPlasmidPath
        ? this.resolvePlasmidFile(requestedNewPlasmidPath)
        : null;
      const oldResolution = requestedOldPlasmidPath
        ? await this.resolvePlasmidReference(requestedOldPlasmidPath, true)
        : null;
      const newResolution = requestedNewPlasmidPath
        ? await this.resolvePlasmidReference(requestedNewPlasmidPath)
        : null;
      if (!this.isModalSessionCurrent(session)) return;
      let oldPlasmidTarget = oldResolution?.state === "unique" && oldResolution.target
        ? oldResolution.target.file
        : null;
      // A bare legacy value can mean a stable id or a basename. If both
      // interpretations point at different notes, neither owns removal.
      const bareOldName = requestedOldPlasmidPath.includes("/") || requestedOldPlasmidPath.includes("\\")
        ? "" : requestedOldPlasmidPath.replace(/\.md$/i, "").toLocaleLowerCase();
      const oldBareMatches = bareOldName
        ? this.app.vault.getMarkdownFiles().filter((candidate) => candidate.basename.toLocaleLowerCase() === bareOldName)
        : [];
      if (oldPlasmidTarget && oldBareMatches.some((candidate) => candidate.path !== oldPlasmidTarget?.path)) {
        oldPlasmidTarget = null;
      }
      const newPlasmidTarget = newResolution?.state === "unique" && newResolution.target
        ? newResolution.target.file
        : null;
      if (requestedNewPlasmidPath && (!newPlasmidTarget || newResolution?.state !== "unique")) {
        throw new Error(`New linked plasmid "${requestedNewPlasmidPath}" is not safe to resolve (${newResolution?.state ?? "not-found"}); update was not applied.`);
      }
      if (repairedLegacyPath && newPlasmidTarget?.path !== repairedLegacyPath) {
        throw new Error(`Plasmid link "${requestedOldPlasmidPath}" resolved to conflicting targets; update was not applied.`);
      }
      // Keep the synchronous hints as a defensive sanity check for adapters
      // whose file list changes while the parse snapshot is being built.
      if (oldPlasmidTarget && oldPlasmidHint && oldPlasmidTarget.path !== oldPlasmidHint.path) {
        throw new Error(`Old linked plasmid "${requestedOldPlasmidPath}" changed while resolving; update was not applied.`);
      }
      if (newPlasmidTarget && newPlasmidHint && newPlasmidTarget.path !== newPlasmidHint.path) {
        throw new Error(`New linked plasmid "${requestedNewPlasmidPath}" changed while resolving; update was not applied.`);
      }
      // Store only canonical vault paths. Two UI aliases that resolve to the
      // same TFile are one identity, so normalizing before the diff avoids a
      // destructive remove/add journal for a relation that did not change.
      const oldPlasmidPath = repairedLegacyPath ? "" : oldPlasmidTarget?.path ?? "";
      const newPlasmidPath = newPlasmidTarget?.path ?? "";
      const uncertainOldBacklinks: string[] = [];
      if (requestedOldPlasmidPath && !oldPlasmidTarget && !linkUnchanged) {
        const possibleOldFiles = new Map<string, TFile>();
        for (const candidate of oldResolution?.matches ?? []) possibleOldFiles.set(candidate.path, candidate.file);
        for (const candidate of oldBareMatches) possibleOldFiles.set(candidate.path, candidate);
        for (const candidate of possibleOldFiles.values()) {
          if (candidate.path === newPlasmidPath) continue;
          try {
            if (readInventoryStockIds(await this.app.vault.cachedRead(candidate)).includes(target.id)) {
              uncertainOldBacklinks.push(candidate.path);
            }
          } catch {
            uncertainOldBacklinks.push(candidate.path);
          }
        }
      }
      if (!this.isModalSessionCurrent(session)) return;
      patch.plasmidPath = newPlasmidPath || null;
      if (linkUnchanged) delete patch.plasmidPath;
      let updated = mutateInventoryItemMarkdown(source, target, patch, {
        expectedRevision: computeVaultRevision(source),
        now: Date.now(),
      });
      let storedItem: InventoryItem | null = null;
      try { storedItem = parseInventoryItemMarkdown(source, target.path); } catch { /* an unreadable current note is checked as new */ }
      const skippedStock = await assertInventoryStockAvailable(this.app.vault, parseInventoryItemMarkdown(updated.markdown, target.path), new InventoryStockIndex(this.app.metadataCache), storedItem);
      if (skippedStock.length && this.isModalSessionCurrent(session)) notify.warn(describeSkippedStockNotes(skippedStock));
      if (!this.isModalSessionCurrent(session)) return;
      // Keep these explicit locals for the relation journal below.
      // Keep the forward-link transition explicit. The actual relation diff
      // below also handles unlinking (newPlasmidPath === ""), but this branch
      // makes the introduced/repointed-link invariant visible to readers of
      // the update path.
      if (newPlasmidPath && newPlasmidPath !== oldPlasmidPath) {
        // The journaled diff below removes any stale old target before adding
        // this new target.
      }
      // Resolve every intended target before touching the inventory source. A
      // basename is a valid UI alias, but the durable journal must carry the
      // canonical vault path and recovery must never guess a target after a
      // crash. Missing old/new targets fail closed with the source untouched.
      const linkChange = diffInventoryPlasmidLink(target.id, oldPlasmidPath, newPlasmidPath);
      const operationId = createInventoryOperationId(linkChange ? "inventory-plasmid-relink" : "inventory-edit");
      // History is additive and must be durable before the stock changes. The
      // same journal covers history-only edits and edits that also relink a stock.
      const history = buildInventoryFormHistory(
        target, updated.item, createInventoryOperationId("inventory-edit"), new Date().toISOString(),
      ).map(record => ({ ...record, markdown: inventoryFormHistoryState(record.markdown, operationId, "pending") }));
      let journalPath: string | null = null;
      let journal: InventoryOperationJournalRecord | null = null;
      if (linkChange || history.length > 0) {
        await this.ensureFolder(INVENTORY_JOURNAL_FOLDER);
        // Stamp before persisting the journal's afterRevision. The marker is a
        // durable source witness used to reject hash-only ABA recovery.
        const witnessedMarkdown = stampInventoryOperationWitness(updated.markdown, operationId);
        updated = {
          ...updated,
          markdown: witnessedMarkdown,
          afterRevision: computeVaultRevision(witnessedMarkdown),
        };
        const createdAt = new Date().toISOString();
        journalPath = inventoryOperationJournalPath(operationId);
        journal = {
          operationId,
          kind: "inventory-plasmid-relink",
          sourcePath: file.path,
          expectedRevision: updated.beforeRevision,
          // Persist the intended post-forward-link revision before the source
          // CAS. A crash after the source write but before the phase update can
          // then be recognized as a source mutation instead of being mistaken
          // for an untouched note.
          afterRevision: updated.afterRevision,
          itemId: target.id,
          sourceWitnessRequired: true,
          oldPlasmidPath: linkChange ? oldPlasmidPath || undefined : undefined,
          newPlasmidPath: linkChange ? newPlasmidTarget?.path : undefined,
          oldPlasmidRevision: linkChange && oldPlasmidPath && oldPlasmidTarget
            ? computeVaultRevision(await this.app.vault.cachedRead(oldPlasmidTarget))
            : undefined,
          newPlasmidRevision: linkChange && newPlasmidTarget
            ? computeVaultRevision(await this.app.vault.cachedRead(newPlasmidTarget))
            : undefined,
          phase: "prepared",
          bulkTransactions: history.map(record => ({
            path: `${TRANSACTIONS_FOLDER}/${record.transaction.id}.md`,
            itemId: record.transaction.itemId,
            transactionId: record.transaction.id,
            revision: computeVaultRevision(record.markdown),
            committedRevision: computeVaultRevision(inventoryFormHistoryState(record.markdown, operationId, "committed")),
          })),
          createdAt,
          updatedAt: createdAt,
        };
        await this.app.vault.create(journalPath, buildInventoryOperationJournalMarkdown(journal));
      }
      try {
        if (history.length > 0) {
          await this.ensureFolder(TRANSACTIONS_FOLDER);
          for (const record of history) {
            const path = `${TRANSACTIONS_FOLDER}/${record.transaction.id}.md`;
            await this.app.vault.create(path, record.markdown);
          }
          await assertInventoryOperationTransactions(this.app.vault, journal!);
        }
        if (typeof this.app.vault.process === "function") {
          invalidateInventoryStockIndex(this.app.vault, file.path);
          try {
            await this.app.vault.process(file, (latest) => {
              const refusal = stockPathRefusal();
              if (refusal) throw new InventoryStockUpdateRefusedError(refusal);
              if (computeVaultRevision(latest) !== updated.beforeRevision) {
                throw new InventoryStockUpdateRefusedError(changedMessage);
              }
              return updated.markdown;
            });
          } catch (err) {
            rethrowStockWriteError(err);
          }
        } else {
          throw new Error(`${target.path} cannot be safely updated: this vault does not support safe note updates.`);
        }
        if (journal && journalPath) {
          journal = await this.updateInventoryOperationJournal(
            journalPath,
            journal,
            advanceInventoryOperationJournal(journal, "source-updated", { afterRevision: updated.afterRevision }),
          );
        }
      } catch (err) {
        if (journal && journalPath) {
          try {
            journal = await this.updateInventoryOperationJournal(
              journalPath,
              journal,
              advanceInventoryOperationJournal(journal, "rollback-required", {
                afterRevision: updated.afterRevision,
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          } catch {
            /* The prepared journal remains evidence for startup recovery. */
          }
        }
        throw err;
      }
      // Bidirectional links on update: if a user opens an existing inventory
      // item and switches its kind to "plasmid-stock" (or points an existing
      // plasmid-stock at a new/different plasmid note), the forward
      // `plasmid-path` frontmatter is written on the inventory item and the
      // target plasmid's `inventory-stocks` array must be updated too. Mirror
      // the create flow (which uses `initialLinkPlasmid`): when the saved item
      // carries a `plasmidPath` AND that path is different from the pre-edit
      // value (or the pre-edit item had no plasmidPath at all), stamp the
      // reverse link onto the plasmid note. Avoids a no-op double-write when
      // the link is unchanged.
      if (linkChange && journal && journalPath) {
        try {
          if (linkChange.removeFrom) {
            const oldFile = oldPlasmidTarget;
            if (!oldFile) throw new Error(`Old linked plasmid "${linkChange.removeFrom}" was not found.`);
            const expectedRevision = journal.oldPlasmidRevision;
            if (!expectedRevision) {
              throw new Error(`Old linked plasmid "${oldFile.path}" is missing its journaled revision.`);
            }
            await this.unlinkInventoryFromPlasmid(
              updated.item.id,
              oldFile,
              { throwOnFailure: true, expectedRevision },
              session,
            );
          }
          if (linkChange.addTo) {
            const plasmidFile = newPlasmidTarget;
            if (!plasmidFile) throw new Error(`New linked plasmid "${newPlasmidPath}" was not found.`);
            let expectedRevision = journal.newPlasmidRevision;
            if (!expectedRevision) {
              throw new Error(`New linked plasmid "${plasmidFile.path}" is missing its journaled revision.`);
            }
            for (let attempt = 0; attempt < 3; attempt += 1) {
              try {
                await this.linkInventoryToPlasmid(
                  updated.item,
                  plasmidFile,
                  { throwOnFailure: true, expectedRevision },
                  session,
                );
                break;
              } catch (error) {
                if (!isInventoryPlasmidRevisionConflict(error)) throw error;
                // The forward inventory path is already durable and the old
                // backlink may already be removed. Rebase this one-list edit
                // onto the latest note, recording each observed revision so
                // recovery has the newest durable evidence.
              }
              const latestTarget = await this.app.vault.cachedRead(plasmidFile);
              expectedRevision = computeVaultRevision(latestTarget);
              journal = await this.updateInventoryOperationJournal(
                journalPath,
                journal,
                {
                  ...journal,
                  newPlasmidRevision: expectedRevision,
                  updatedAt: new Date().toISOString(),
                },
              );
              if (attempt === 2) {
                throw new Error(`Could not finish the inventory backlink after three concurrent edits to ${plasmidFile.path}.`);
              }
            }
          }
          await commitInventoryOperationTransactions(this.app.vault, journal);
          journal = await this.updateInventoryOperationJournal(
            journalPath,
            journal,
            advanceInventoryOperationJournal(journal, "backlinks-updated"),
          );
          await this.updateInventoryOperationJournal(
            journalPath,
            journal,
            advanceInventoryOperationJournal(journal, "committed"),
          );
        } catch (err) {
          try {
            await this.updateInventoryOperationJournal(
              journalPath,
              journal,
              advanceInventoryOperationJournal(journal, "rollback-required", {
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          } catch {
            /* Preserve the already-created journal for health/recovery. */
          }
          try {
            const recovery = await recoverInventoryOperations(this.app, INVENTORY_OPERATIONS_FOLDER, {
              operationId: journal.operationId,
              sourceLockHeldFor: file.path,
            });
            const journalFile = this.app.vault.getAbstractFileByPath(journalPath);
            if (!(journalFile instanceof TFile)) throw new Error("Relink journal disappeared during immediate recovery.");
            const recovered = parseInventoryOperationJournalMarkdown(
              await this.app.vault.cachedRead(journalFile),
              journalPath,
            );
            if (recovered?.phase === "committed") {
              journal = recovered;
            } else {
              const details = recovery.errors.map((entry) => entry.message).join("; ");
              throw new Error(details || "Immediate relink recovery did not converge both backlinks.");
            }
          } catch (recoveryError) {
            const recoveryMessage = recoveryError instanceof Error ? recoveryError.message : String(recoveryError);
            throw new Error(`${err instanceof Error ? err.message : String(err)} Immediate relink recovery failed: ${recoveryMessage}`);
          }
        }
      }
      if (journal && journalPath) {
        if (!linkChange) {
          await commitInventoryOperationTransactions(this.app.vault, journal);
          await this.updateInventoryOperationJournal(
            journalPath, journal, advanceInventoryOperationJournal(journal, "committed"),
          );
        }
      }
      for (const record of history) {
        const path = `${TRANSACTIONS_FOLDER}/${record.transaction.id}.md`;
        const parsed = parseInventoryTransactionMarkdown(inventoryFormHistoryState(record.markdown, operationId, "committed"), path);
        if (parsed) this.recentTransactionRecords.push(parsed);
      }
      // Report success only after the forward note and every reciprocal link
      // have committed. A source-only success notice would be misleading when
      // stale-backlink removal or new-link creation fails afterward.
      if (!this.isModalSessionCurrent(session)) return;
      const linkedName = (newResolution?.target?.plasmid as { name?: string } | undefined)?.name;
      notify.ok(linkChange && linkedName ? `Linked ${target.name} to ${linkedName}` : `Updated ${target.name}`);
      if (requestedOldPlasmidPath && !oldPlasmidTarget && !linkUnchanged) {
        const detail = uncertainOldBacklinks.length > 0
          ? `Old backlink for ${target.id} may remain in ${uncertainOldBacklinks.join(", ")}.`
          : oldResolution?.state === "not-found"
            ? `Could not find the old plasmid "${requestedOldPlasmidPath}"; its backlink could remain in a moved note.`
            : `No matching old plasmid note lists ${target.id}.`;
        notify.warn(`${detail} Review Inventory Health before removing any old backlink.`);
      }
      // Clear the revision snapshot after the complete operation so a stray
      // follow-up call cannot compare against a stale baseline.
      this.editingItemRevision = null;
      this.editingItemSource = null;
      if (this.plugin?.settings) {
        const current = this.plugin.settings.inventoryViewerState ?? null;
        this.plugin.settings.inventoryViewerState = {
          search: current?.search ?? "",
          kind: current?.kind ?? "all",
          status: current?.status ?? "all",
          location: current?.location ?? "",
          view: "table",
          lastViewedItemPath: target.path,
          version: 1,
          savedAt: Date.now(),
        };
      }
      if (!this.isModalSessionCurrent(session)) return;
      this.editingItem = null;
      this.form = createBlankForm();
      this.pendingRowFocusPath = file.path;
      this.setView("table");
      this.updateSavedPathAfterPaint(file.path, updated.markdown, session);
    }));
  }

  private toInventoryItemFromForm(
    id: string,
    kind: InventoryItemKind,
    createdAt: number,
  ): InventoryItem {
    // delegate the field → item mapping to the pure helper (which
    // also serializes the 10 vendor/lot fields). We overwrite `path` here
    // because the helper is path-agnostic; the modal knows the canonical
    // Inventory/<id>.md layout.
    const item = inventoryItemFromFields(this.form, { id, createdAt, kind });
    item.path = `${INVENTORY_FOLDER}/${id}.md`;
    return item;
  }

  /** Convert the complete form state into an explicit preservation-aware patch. */
  private inventoryMutationPatchFromForm(): InventoryItemMutationPatch {
    const target = this.editingItem;
    if (!target) throw new Error("Nothing is being edited");
    const next = this.toInventoryItemFromForm(target.id, this.form.kind, target.createdAt);
    const location = {
      freezer: next.location.freezer ?? null,
      shelf: next.location.shelf ?? null,
      box: next.location.box ?? null,
      well: next.location.well ?? null,
      notes: next.location.notes ?? null,
    } as unknown as InventoryLocation;
    return {
      name: next.name,
      kind: next.kind,
      status: next.status,
      location,
      amount: next.amount ?? null,
      ...(!target.initialAmount && target.amount !== next.amount && (parseInventoryAmount(target.amount ?? "")?.value ?? 0) > 0
        ? { initialAmount: target.amount } : {}),
      concentration: next.concentration ?? null,
      expiry: next.expiry ?? null,
      derivativeOf: next.derivativeOf ?? null,
      plasmidPath: next.plasmidPath ?? null,
      notes: next.notes ?? null,
      tags: next.tags ?? null,
      vendor: next.vendor ?? null,
      catalog: next.catalog ?? null,
      lot: next.lot ?? null,
      barcode: next.barcode ?? null,
      owner: next.owner ?? null,
      storageTemp: next.storageTemp ?? null,
      biosafety: next.biosafety ?? null,
      receivedAt: next.receivedAt ?? null,
      openedAt: next.openedAt ?? null,
      freezeThawCount: next.freezeThawCount ?? null,
    };
  }

  /**
   * Preview-only id for the form header. Mirrors the allocation pattern
   * (<KIND>-YYYYMMDD-NNNN) but doesn't reserve the file — actual
   * allocation happens at submit so two open registration tabs can't
   * collide silently. The preview helps the user understand the naming
   * scheme before they commit.
   */
  private previewIdForKind(kind: InventoryItemKind): string {
    const prefix = KIND_ID_PREFIX[kind] ?? "ITEM";
    const today = formatDateYYYYMMDD(new Date());
    // Probe for the next free suffix so the preview matches what
    // submission will actually pick.
    for (let suffix = 1; suffix < 10000; suffix++) {
      const id = `${prefix}-${today}-${String(suffix).padStart(4, "0")}`;
      const path = canonicalInventoryItemPath(INVENTORY_FOLDER, id, undefined, undefined, this.form.name);
      if (!this.app.vault.getAbstractFileByPath(path)
        && !this.app.vault.getAbstractFileByPath(`${INVENTORY_FOLDER}/${id}.md`)
        && !this.inventoryIdsForCurrentIndex().has(normalizeInventoryIdentity(id))) {
        return id;
      }
    }
    return `${prefix}-${today}-NNNN`;
  }

  private async allocateUniqueId(kind: InventoryItemKind): Promise<string> {
    return withInventoryIdAllocator(this.app.vault as object, async (allocator) => {
      const prefix = KIND_ID_PREFIX[kind] ?? "ITEM";
      const today = formatDateYYYYMMDD(new Date());
      const presentIds = await this.inventoryIdsPresentInVault();
      if(teamInventoryAccessMode(this.app.vault)==="authority" && this.plugin?.teamInventoryRegistrationIds) {
        const retained=await this.plugin.teamInventoryRegistrationIds();
        if(!Array.isArray(retained) || retained.some(id=>typeof id!=="string" || !id.trim()))throw new Error("Team registration IDs could not be verified. Review the saved outbox before registering another stock.");
        for(const id of retained)presentIds.add(normalizeInventoryIdentity(id));
      }
      for (let suffix = 1; ; suffix += 1) {
        const id = `${prefix}-${today}-${String(suffix).padStart(4, "0")}`;
        const path = canonicalInventoryItemPath(INVENTORY_FOLDER, id, undefined, undefined, this.form.name);
        const identity = normalizeInventoryIdentity(id);
        if (this.app.vault.getAbstractFileByPath(path)
          || this.app.vault.getAbstractFileByPath(`${INVENTORY_FOLDER}/${id}.md`)
          || presentIds.has(identity)
          || allocator.reservations.has(identity)) continue;
        allocator.reservations.add(identity);
        // Keep the modal-local cache useful for preview and compatibility,
        // while the vault-scoped reservation is authoritative across dialogs.
        this.inventoryIdsForCurrentIndex().add(identity);
        return id;
      }
    });
  }

  private async assertInventoryIdAvailableAtCommit(id: string): Promise<void> {
    const identity = normalizeInventoryIdentity(id);
    if ((await this.inventoryIdsPresentInVault()).has(identity)) {
      throw new Error(`Inventory ID "${id}" was taken during registration. No stock was saved; retry to allocate a new ID.`);
    }
  }

  private async inventoryIdsPresentInVault(): Promise<Set<string>> {
    const ids = new Set<string>();
    const indexedByPath = new Map<string, string>();
    for (const item of this.index.items) {
      if (!(this.app.vault.getAbstractFileByPath(item.path) instanceof TFile)) continue;
      const identity = normalizeInventoryIdentity(item.id);
      if (!identity) continue;
      ids.add(identity);
      indexedByPath.set(item.path, item.id);
    }

    const inventoryFolder = this.app.vault.getAbstractFileByPath(INVENTORY_FOLDER) as TFolder | null;
    type InventoryFolderChild = { path?: string; extension?: string; children?: unknown[] };
    const folderChildren = (inventoryFolder as unknown as { children?: InventoryFolderChild[] } | null)?.children;
    if (!Array.isArray(folderChildren)) return ids;
    const pending: InventoryFolderChild[] = [...folderChildren];
    let inspected = 0;
    while (pending.length > 0) {
      const child = pending.pop();
      if (!child?.path || isInventoryReservedNamespacePath(child.path)) continue;
      if (Array.isArray(child.children)) {
        pending.push(...child.children as InventoryFolderChild[]);
        continue;
      }
      if (child.extension?.toLowerCase() !== "md") continue;
      inspected += 1;
      const file = this.app.vault.getAbstractFileByPath(child.path);
      if (!(file instanceof TFile)) continue;
      const indexedId = indexedByPath.get(file.path);
      let frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | null | undefined;
      if (!frontmatter) {
        if (indexedId) {
          ids.add(normalizeInventoryIdentity(indexedId));
          continue;
        }
        let source: string;
        try {
          source = await this.app.vault.cachedRead(file);
        } catch (error) {
          throw new Error(`Could not check inventory IDs in ${file.path}: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (/^\uFEFF?---\r?\n/u.test(source)) {
          try {
            frontmatter = parseInventoryFrontmatterMarkdown(source, file.path);
          } catch (error) {
            throw new Error(`Could not safely check inventory IDs in ${file.path}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
      const rawKind = frontmatter?.["molbio-kind"];
      const isInventory = Array.isArray(rawKind)
        ? rawKind.some((value) => typeof value === "string" && value.trim().toLowerCase() === "inventory")
        : typeof rawKind === "string" && rawKind.trim().toLowerCase() === "inventory";
      if (isInventory && frontmatter) {
        for (const key of ["id", "inventoryId", "inventory-id", "inventory_id", "uid"]) {
          const rawId = frontmatter[key];
          const values = Array.isArray(rawId) ? rawId : [rawId];
          for (const value of values) {
            if (typeof value !== "string") continue;
            const identity = normalizeInventoryIdentity(value);
            if (identity) ids.add(identity);
          }
        }
      } else {
        if (indexedId) ids.add(normalizeInventoryIdentity(indexedId));
      }
      if (inspected % INVENTORY_HEALTH_BATCH_SIZE === 0) await yieldInventoryTask();
    }
    return ids;
  }

  private inventoryIdsForCurrentIndex(): Set<string> {
    if (this.inventoryIdCacheFor !== this.index) {
      this.inventoryIdCacheFor = this.index;
      this.inventoryIdCache = new Set(
        this.index.items.map((item) => normalizeInventoryIdentity(item.id)).filter(Boolean),
      );
    }
    return this.inventoryIdCache;
  }

  private async ensureFolder(folder: string): Promise<void> {
    // A top-level folder has no parent. slice(0, -1) would drop its last
    // character and recurse through every prefix ("_molbio" -> "_molbi" …).
    const slash = folder.lastIndexOf("/");
    const parent = slash > 0 ? folder.slice(0, slash) : "";
    if (parent) await this.ensureFolder(parent);
    const existing = this.app.vault.getAbstractFileByPath(folder);
    if (!existing) {
      await this.app.vault.createFolder(folder);
      return;
    }
    if (!(existing instanceof TFolder)) {
      throw new Error(`${folder} exists but is not a folder`);
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Row actions
  // ──────────────────────────────────────────────────────────────────────

  private openItemNote(item: InventoryItem): void {
    const session = this.captureModalSession();
    void (async () => {
      try {
        if (this.plugin?.settings) {
          const current = this.plugin.settings.inventoryViewerState ?? null;
          this.plugin.settings.inventoryViewerState = {
            search: this.search,
            kind: this.filterKind,
            status: this.filterStatus,
            location: this.filterLocation,
            view: "table",
            lastViewedItemPath: item.path,
            version: 1,
            savedAt: Date.now(),
          };
          void (current); // unused
          try {
            await this.plugin.saveSettings();
          } catch {
            /* best-effort */
          }
        }
        if (!this.isModalSessionCurrent(session)) return;
        await this.app.workspace.openLinkText(
          item.path,
          "",
          this.isEmbeddedPageSurface,
        );
        if (!this.isModalSessionCurrent(session)) return;
        this.close();
      } catch (err) {
        if (!this.isModalSessionCurrent(session)) return;
        notify.error(`Open ${item.path}`, err);
      }
    })();
  }

  private async beginUpdate(item: InventoryItem, preset?: Partial<FormState>): Promise<void> {
    const session = this.captureModalSession();
    this.pendingRowFocusPath = item.path;
    this.editingItem = null;
    this.editingItemRevision = null;
    this.editingItemSource = null;
    const file = this.app.vault.getAbstractFileByPath(item.path);
    try {
      if (!(file instanceof TFile)) throw new Error("The stock note no longer exists.");
      const source = await this.app.vault.read(file);
      if (!this.isModalSessionCurrent(session)) return;
      const captured = parseInventoryItemMarkdown(source, item.path);
      if (normalizeInventoryIdentity(captured.id) !== normalizeInventoryIdentity(item.id)) {
        throw new Error("The stock note was replaced.");
      }
      this.editingItem = captured;
      this.form = { ...formFromItem(captured), ...preset };
      this.editingItemSource = source;
      this.editingItemRevision = computeVaultRevision(source);
    } catch (err) {
      if (this.isModalSessionCurrent(session)) notify.error(`Cannot edit ${item.path}; reopen the inventory and retry`, err);
      return;
    }
    if (!this.isModalSessionCurrent(session)) return;
    this.setView("update");
  }

  // ──────────────────────────────────────────────────────────────────────
  // Consume / use + lot history
  // ──────────────────────────────────────────────────────────────────────

  /**
   * Open the freezer map, at the stock's box and well when given one. A
   * well's Use records the draw through this page's Use dialog.
   */
  private openFreezerMap(item?: InventoryItem): void {
    const session = this.captureModalSession();
    void import("./freezer-map-modal").then(({ FreezerMapModal }) => {
      if (!this.isModalSessionCurrent(session)) return;
      new FreezerMapModal(this.app, {
        location: item ? { ...item.location } : undefined,
        stockPath: item?.path,
        onHealth: () => void this.openInventoryHealth(),
        onUse: (stock) => void this.openConsumeModal(stock),
      }).open();
    }).catch((error) => notify.error("Open freezer map", error));
  }

  async reviewInventoryHealth(): Promise<void> { await this.openInventoryHealth(); }

  /** Open the Use dialog for the stock at `path` (from the freezer map or the note's item card). */
  async useStock(path: string, expectedId?: string): Promise<void> { await this.openStock(path, expectedId, false); }

  /** Open the Update form for the stock at `path` (from the note's item card). */
  async updateStock(path: string, expectedId?: string): Promise<void> { await this.openStock(path, expectedId, true); }

  private async openStock(path: string, expectedId: string | undefined, update: boolean): Promise<void> {
    const find = () => this.index.items.find((candidate) => candidate.path === path);
    if (!find()) await this.refreshInventoryIndex();
    const item = find();
    if (item && (!expectedId || item.id === expectedId)) await (update ? this.beginUpdate(item) : this.openConsumeModal(item));
    else notify.warn(`${path} is not in inventory.`);
  }

  /** Open the compact "Use / consume" sub-modal for a row. */
  private async openConsumeModal(item: InventoryItem): Promise<void> {
    const session = this.captureModalSession();
    if (!this.isModalSessionCurrent(session)) return;
    if (teamInventoryAccessMode(this.app.vault) !== "single") {
      // In a team, a use is a request: open the dashboard on this stock with the Use form showing.
      await this.plugin?.openTeamInventoryModal?.({ stock: { path: item.path, kind: "use" } });
      return;
    }
    const file = this.app.vault.getAbstractFileByPath(item.path);
    if (!(file instanceof TFile)) {
      if (this.isModalSessionCurrent(session)) notify.warn(`${item.path} no longer exists.`);
      return;
    }
    let source: string;
    try {
      source = await this.app.vault.read(file);
    } catch (err) {
      if (!this.isModalSessionCurrent(session)) return;
      notify.error(`Open consume dialog for ${item.name}`, err);
      return;
    }
    if (!this.isModalSessionCurrent(session)) return;
    let current: InventoryItem;
    try { current = this.readInventoryItemFromSource(item.path, source, item); }
    catch (error) { notify.error("Use stock", error); return; }
    const expectedRevision = computeVaultRevision(source);
    new InventoryConsumeModal(this.app, current, (input) =>
      this.consumeItem(current, input, expectedRevision, session),
      () => { if (this.isModalSessionCurrent(session)) this.focusInventoryRow(item.path); },
    ).open();
  }

  private async openDisposeModal(item: InventoryItem): Promise<void> {
    const session = this.captureModalSession();
    const mode=teamInventoryAccessMode(this.app.vault);
    if(mode!=="single") {
      if (mode === "authority") {
        // On the team hub a disposal is a request: the form opens set to depleted with nothing left, ready to send for review.
        const unit = /^\s*[\d.]+\s*(\S.*)$/.exec(item.amount ?? "")?.[1]?.trim();
        await this.beginUpdate(item, { status: "depleted", amount: unit ? `0 ${unit}` : "0" });
      } else {
        notify.warn(`A disposal is recorded on the team hub. ${TEAM_CHANGE_STOCK}`);
      }
      return;
    }
    const file = this.app.vault.getAbstractFileByPath(item.path);
    if (!(file instanceof TFile)) return;
    const source = await this.app.vault.cachedRead(file);
    if (!this.isModalSessionCurrent(session)) return;
    const expectedRevision = computeVaultRevision(source);
    new InventoryDisposeModal(this.app, item, (input) =>
      this.consumeItem(item, input, expectedRevision, session, "dispose"),
    ).open();
  }

  /**
   * Apply a consume / use draw: build the transaction via the engine, write
   * the transaction record into Inventory/Transactions/, and overwrite the
   * item note with the engine's decremented amount/status. Then refresh the
   * in-memory index and re-render so the row reflects the new state — mirrors
   * the post-write refresh pattern used by `createNewItem` /
   * `updateExistingItem`. Throws on write failure so the sub-modal can surface
   * the error inline (and keep itself open for a retry).
   */
  private async consumeItem(
    item: InventoryItem,
    input: ConsumeInput | DisposeInput,
    expectedRevision: VaultRevision,
    session = this.captureModalSession(),
    action: "use" | "dispose" = "use",
  ): Promise<void> {
    if(teamInventoryAccessMode(this.app.vault)!=="single")throw new Error("Use Team inventory requests for quantity changes. Disposal requires a reviewed metadata edit on the team hub; no stock change was saved.");
    if (!this.isModalSessionCurrent(session)) return;
    const file = this.app.vault.getAbstractFileByPath(item.path);
    if (!(file instanceof TFile)) {
      throw new Error(`${item.path} no longer exists.`);
    }
    return withInventoryOperationSourceLock(item.path, async () => {
      let sourceBeforeTransaction = await this.app.vault.cachedRead(file);
      if (!this.isModalSessionCurrent(session)) return;
      // Check the full content revision rather than file.stat.mtime alone,
      // since timestamps can miss same-tick or sync-preserved replacements.
      const currentRevision = computeVaultRevision(sourceBeforeTransaction);
      if (currentRevision !== expectedRevision) {
        throw new Error(`${item.path} changed since you opened the consume dialog. Reopen the item and retry.`);
      }
      sourceBeforeTransaction = await settleInventoryOperationActivity(this.app, item.path, sourceBeforeTransaction);
      expectedRevision = computeVaultRevision(sourceBeforeTransaction);
      if (!this.isModalSessionCurrent(session)) return;
      const currentItem = this.readInventoryItemFromSource(file.path, sourceBeforeTransaction, item);
      // Engine does the delta math + auto-status (in-stock → low → depleted).
      const result = action === "dispose"
        ? buildDisposeTransaction(currentItem, input as DisposeInput)
        : buildConsumeTransaction(currentItem, input as ConsumeInput);
      const patch = inventoryItemDiff(currentItem, result.item);
      // Compute the exact post-mutation revision before writing either side of
      // the multi-file operation. The journal persists this value alongside
      // `transaction-created`, so a crash after source CAS but before the next
      // journal phase can be recognized as a committed source mutation.
      let mutated = mutateInventoryItemMarkdown(sourceBeforeTransaction, currentItem, patch, {
        expectedRevision,
        now: result.item.updatedAt,
      });

      const operationId = createInventoryOperationId("inventory-consume");
      // The source witness is included in the exact bytes written by the CAS;
      // journal recovery can therefore distinguish this operation from an ABA
      // state that merely hashes like the intended post-consume note.
      const witnessedMarkdown = stampInventoryOperationWitness(mutated.markdown, operationId);
      mutated = {
        ...mutated,
        markdown: witnessedMarkdown,
        afterRevision: computeVaultRevision(witnessedMarkdown),
      };
      await this.ensureFolder(INVENTORY_JOURNAL_FOLDER);
      await this.ensureFolder(TRANSACTIONS_FOLDER);
      if (!this.isModalSessionCurrent(session)) return;
      const desired = `${TRANSACTIONS_FOLDER}/${result.transaction.id}.md`;
      const txnPath = findUnusedVaultPath(this.app, desired);
      const createdAt = new Date().toISOString();
      const activity = {
        id: operationId,
        action: `inventory-${action}`,
        detail: `${action === "use" ? "Used" : "Disposed"} ${inventoryAmountLabel(result.transaction.amountDelta ?? item.amount)} of ${item.name}; ${inventoryAmountLabel(result.item.amount)} left.`,
        by: result.transaction.actor ?? "user",
        time: createdAt,
        valid_from: result.transaction.timestamp,
      };
      const activityMarkdown = planInventoryOperationActivity(mutated.markdown, file.path, activity);
      let journal: InventoryOperationJournalRecord = {
        operationId,
        kind: "inventory-consume",
        activity,
        activityRevision: computeVaultRevision(activityMarkdown),
        sourcePath: file.path,
        expectedRevision,
        transactionPath: txnPath,
        itemId: result.transaction.itemId,
        transactionId: result.transaction.id,
        transactionRevision: computeVaultRevision(result.markdown),
        sourceWitnessRequired: true,
        phase: "prepared",
        createdAt,
        updatedAt: createdAt,
      };
      const journalPath = inventoryOperationJournalPath(operationId);
      await this.app.vault.create(journalPath, buildInventoryOperationJournalMarkdown(journal));
      // Write the transaction record first (additive; never overwrites).
      try {
        if (!this.isModalSessionCurrent(session)) return;
        await this.app.vault.create(txnPath, result.markdown);
        journal = await this.updateInventoryOperationJournal(
          journalPath,
          journal,
          advanceInventoryOperationJournal(journal, "transaction-created", { afterRevision: mutated.afterRevision }),
        );
        // Preserve custom frontmatter/body and keep the CAS inside process.
        await this.app.vault.process(file, (source) => {
          if (computeVaultRevision(source) !== mutated.beforeRevision) {
            throw new Error(`${file.path} changed while the consume transaction was being written. Reopen the item and retry.`);
          }
          return mutated.markdown;
        });
        // The source commit is durable; finish its journal even if the page closed.
        journal = await this.updateInventoryOperationJournal(
          journalPath,
          journal,
          advanceInventoryOperationJournal(journal, "source-updated", { afterRevision: mutated.afterRevision }),
        );
      } catch (err) {
        try {
          journal = await this.updateInventoryOperationJournal(
            journalPath,
            journal,
            advanceInventoryOperationJournal(journal, "rollback-required", { error: err instanceof Error ? err.message : String(err) }),
          );
        } catch {
          /* journal write failure is surfaced by the original operation error */
        }
        // Never delete the newly-created transaction here.  A crash or another
        // writer may have changed the target after create(); an unguarded
        // delete would erase that evidence (and potentially a user edit).  The
        // rollback-required journal carries the transaction identity + strong
        // revision, so startup recovery can CAS-mark a verified orphan as a
        // visible rolled-back tombstone.  If the source CAS succeeded, the
        // additive transaction is retained and recovery commits it instead of
        // creating a source-only event.
        throw err;
      }

      // Keep the journal pending until its Activity obligation is durable.
      // Recovery recognizes both exact post-images and reuses the operation id.
      try {
        await this.app.vault.process(file, source => {
          if (computeVaultRevision(source) !== journal.afterRevision) throw new Error("Stock changed before Activity was saved; run inventory recovery.");
          return activityMarkdown;
        });
        journal = await this.updateInventoryOperationJournal(
          journalPath,
          journal,
          advanceInventoryOperationJournal(journal, "committed"),
        );
      } catch {
        // The stock and history are already durable. Do not invite a second
        // use: leave the obligation pending for idempotent startup recovery.
        notify.warn("Stock saved; Activity is pending inventory recovery.");
      }
      if (!this.isModalSessionCurrent(session)) return;
      const parsedRecord = parseInventoryTransactionMarkdown(result.markdown, txnPath);
      if (parsedRecord) this.recentTransactionRecords.push(parsedRecord);

      const deltaNote = result.warnings.length
        ? ` (note: ${result.warnings[0]})`
        : "";
      if (!this.isModalSessionCurrent(session)) return;
      notify.ok(result.transaction.kind === "used"
        ? `Used ${inventoryAmountLabel(result.transaction.amountDelta)} of ${item.name}. ${inventoryAmountLabel(result.item.amount)} left.`
        : `Recorded ${result.transaction.kind} on ${item.name}${deltaNote}`);

      // Refresh in-memory index + re-render the table so the amount/status pill
      // updates immediately. No layout jump — we only repaint the body.
      if (!this.isModalSessionCurrent(session)) return;
      this.pendingRowFocusPath = file.path;
      await this.updateInventoryPath(file.path);
      window.setTimeout(() => {
        if (this.isModalSessionCurrent(session)) this.focusInventoryRow(file.path);
      }, 0);
    });
  }

  private readInventoryItemFromSource(path: string, source: string, fallback: InventoryItem): InventoryItem {
    const frontmatter = extractFrontmatterRecord(source);
    const parsed = buildInventoryIndex({
      candidates: [{ path, frontmatter }],
      now: Date.now(),
    });
    const current = parsed.items[0];
    if (!current || current.id !== fallback.id) {
      throw new Error(`${path} no longer contains inventory item ${fallback.id}.`);
    }
    return current;
  }

  private async updateInventoryOperationJournal(
    journalPath: string,
    previous: InventoryOperationJournalRecord,
    next: InventoryOperationJournalRecord,
  ): Promise<InventoryOperationJournalRecord> {
    const file = this.app.vault.getAbstractFileByPath(journalPath);
    if (!(file instanceof TFile)) throw new Error(`Inventory operation journal ${journalPath} is missing.`);
    if (typeof this.app.vault.process !== "function") {
      throw new Error(`${journalPath} cannot be safely advanced: this vault does not support safe note updates.`);
    }
    const expectedRevision = computeVaultRevision(buildInventoryOperationJournalMarkdown(previous));
    const markdown = buildInventoryOperationJournalMarkdown(next);
    await this.app.vault.process(file, (latest) => {
      if (computeVaultRevision(latest) !== expectedRevision) {
        throw new Error(`${journalPath} changed during operation recovery; refusing to overwrite newer evidence.`);
      }
      return markdown;
    });
    return next;
  }

  /** Scan the vault for this item's transaction records and open the history modal. */
  private async openHistoryModal(item: InventoryItem): Promise<void> {
    const session = this.captureModalSession();
    try {
      const records = await this.collectTransactionRecordsForItem(item.id, session);
      if (!records || !this.isModalSessionCurrent(session)) return;
      const history = buildLotHistory(records, item.id);
      if (!this.isModalSessionCurrent(session)) return;
      new InventoryHistoryModal(this.app, item, history).open();
    } catch (err) {
      if (!this.isModalSessionCurrent(session)) return;
      notify.error(`Lot history for ${item.name}`, err);
    }
  }

  /**
   * Read every `molbio-kind: inventory-transaction` note whose `item-id`
   * matches and parse it back into a structured record. We pre-filter on the
   * (cheap, synchronous) metadata cache so only the matching notes are read
   * from disk via `cachedRead`.
   */
  private async collectTransactionRecordsForItem(
    itemId: string,
    session = this.captureModalSession(),
  ): Promise<ParsedInventoryTransaction[] | null> {
    const result = await readLotRecords(this.app, itemId, () => this.isModalSessionCurrent(session), this.recentTransactionRecords);
    return result?.records ?? null;
  }

  /**
   * Relink an inventory item to the active plasmid as one durable two-sided
   * operation. The inventory note is authoritative for the forward pointer;
   * the plasmid `inventory-stocks` list is the reciprocal index. Neither side
   * may report success unless the journal reaches `committed`.
   */
  private async linkToActiveConstruct(item: InventoryItem): Promise<void> {
    const session = this.captureModalSession();
    const active = this.app.workspace.getActiveFile();
    if (!active) {
      if (this.isModalSessionCurrent(session)) notify.warn("Open a plasmid note first to link inventory.");
      return;
    }
    if (active.extension.toLowerCase() !== "md") {
      if (this.isModalSessionCurrent(session)) notify.warn("Linking only works on markdown notes.");
      return;
    }
    try {
      const activeResolution = await this.resolvePlasmidReference(active.path);
      if (!this.isModalSessionCurrent(session)) return;
      if (activeResolution.state !== "unique" || !activeResolution.target
        || !samePlasmidPathIdentity(activeResolution.target.file.path, active.path)) {
        notify.warn(activeResolution.state === "not-a-plasmid"
          ? `${active.basename} is not a plasmid note. No inventory link was written.`
          : `${active.basename} is not a uniquely resolvable plasmid note. No inventory link was written.`);
        return;
      }
      const newPlasmidTarget = activeResolution.target.file;
      const plasmidName = (activeResolution.target.plasmid as { name?: string } | undefined)?.name ?? newPlasmidTarget.basename;
      const itemFile = this.app.vault.getAbstractFileByPath(item.path);
      if (!(itemFile instanceof TFile)) {
        throw new Error(`${item.path} no longer exists.`);
      }
      await withInventoryOperationSourceLock(itemFile.path, async () => {
        const inventorySource = await this.app.vault.cachedRead(itemFile);
        const currentItem = this.readInventoryItemFromSource(itemFile.path, inventorySource, item);
        const newPlasmidSource = await this.app.vault.cachedRead(newPlasmidTarget);
        const newPlasmidRevision = computeVaultRevision(newPlasmidSource);
        const newPlasmidPath = newPlasmidTarget.path;

        let resolvedOldTarget: TFile | null = null;
        const requestedOldPath = currentItem.plasmidPath?.trim() ?? "";
        if (requestedOldPath) {
          const oldResolution = await this.resolvePlasmidReference(requestedOldPath);
          if (oldResolution.state !== "unique" || !oldResolution.target) {
            throw new Error(
              `Current plasmid link "${requestedOldPath}" is not safe to resolve (${oldResolution.state}); no relink was applied.`,
            );
          }
          resolvedOldTarget = oldResolution.target.file;
        }
        const oldPlasmidTarget = resolvedOldTarget
          && !samePlasmidPathIdentity(resolvedOldTarget.path, newPlasmidPath)
          ? resolvedOldTarget
          : null;
        const currentBacklinks = readInventoryStockIds(newPlasmidSource);
        const hasBacklink = currentBacklinks.some(
          (id) => normalizeInventoryIdentity(id) === normalizeInventoryIdentity(currentItem.id),
        );
        const forwardIsCanonical = currentItem.plasmidPath === newPlasmidPath;
        if (!oldPlasmidTarget && forwardIsCanonical && hasBacklink) {
          if (!this.isModalSessionCurrent(session)) return;
          this.linkedIdSet.add(normalizeInventoryIdentity(currentItem.id));
          if (this.view === "table") this.renderTableBody();
          notify.ok(`${currentItem.name} is already linked to ${plasmidName}.`);
          return;
        }

        let updated = mutateInventoryItemMarkdown(
          inventorySource,
          currentItem,
          { plasmidPath: newPlasmidPath },
          { expectedRevision: computeVaultRevision(inventorySource), now: Date.now() },
        );
        const operationId = createInventoryOperationId("inventory-plasmid-relink");
        const witnessedMarkdown = stampInventoryOperationWitness(updated.markdown, operationId);
        updated = {
          ...updated,
          markdown: witnessedMarkdown,
          afterRevision: computeVaultRevision(witnessedMarkdown),
        };
        await this.ensureFolder(INVENTORY_JOURNAL_FOLDER);
        const oldPlasmidRevision = oldPlasmidTarget
          ? computeVaultRevision(await this.app.vault.cachedRead(oldPlasmidTarget))
          : undefined;
        const createdAt = new Date().toISOString();
        let journal: InventoryOperationJournalRecord = {
          operationId,
          kind: "inventory-plasmid-relink",
          sourcePath: itemFile.path,
          expectedRevision: updated.beforeRevision,
          afterRevision: updated.afterRevision,
          itemId: currentItem.id,
          sourceWitnessRequired: true,
          oldPlasmidPath: oldPlasmidTarget?.path,
          oldPlasmidRevision,
          newPlasmidPath,
          newPlasmidRevision,
          phase: "prepared",
          createdAt,
          updatedAt: createdAt,
        };
        const journalPath = inventoryOperationJournalPath(operationId);
        await this.app.vault.create(journalPath, buildInventoryOperationJournalMarkdown(journal));
        try {
          if (typeof this.app.vault.process !== "function") {
            throw new Error(`${itemFile.path} cannot be safely relinked: this vault does not support safe note updates.`);
          }
          await this.app.vault.process(itemFile, (latest) => {
            if (computeVaultRevision(latest) !== updated.beforeRevision) {
              throw new Error(`${itemFile.path} changed while the relink was being prepared; retry against the latest note.`);
            }
            return updated.markdown;
          });
          journal = await this.updateInventoryOperationJournal(
            journalPath,
            journal,
            advanceInventoryOperationJournal(journal, "source-updated", { afterRevision: updated.afterRevision }),
          );
          if (oldPlasmidTarget && oldPlasmidRevision) {
            await this.unlinkInventoryFromPlasmid(
              currentItem.id,
              oldPlasmidTarget,
              { throwOnFailure: true, expectedRevision: oldPlasmidRevision },
              session,
            );
          }
          await this.linkInventoryToPlasmid(
            currentItem,
            newPlasmidTarget,
            { throwOnFailure: true, expectedRevision: newPlasmidRevision },
            session,
          );
          journal = await this.updateInventoryOperationJournal(
            journalPath,
            journal,
            advanceInventoryOperationJournal(journal, "backlinks-updated"),
          );
          await this.updateInventoryOperationJournal(
            journalPath,
            journal,
            advanceInventoryOperationJournal(journal, "committed"),
          );
        } catch (err) {
          try {
            await this.updateInventoryOperationJournal(
              journalPath,
              journal,
              advanceInventoryOperationJournal(journal, "rollback-required", {
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          } catch {
            /* Preserve the existing journal as recovery evidence. */
          }
          throw err;
        }
        if (!this.isModalSessionCurrent(session)) return;
        await this.updateInventoryPath(itemFile.path, updated.markdown);
        this.linkedIdSet.add(normalizeInventoryIdentity(currentItem.id));
        if (this.view === "table") this.renderTableBody();
        notify.ok(`Linked ${currentItem.name} to ${plasmidName}`);
      });
    } catch (err) {
      if (!this.isModalSessionCurrent(session)) return;
      notify.error("Link inventory", err);
    }
  }

  /** Read the active note's `inventory-stocks` frontmatter and return a set
   *  of item ids already linked. Tolerates the array / string / underscore /
   *  camelCase variants the engine accepts. Empty set when no active note. */
  private collectLinkedIds(): Set<string> {
    const out = new Set<string>();
    const active = this.app.workspace.getActiveFile();
    if (!active || active.extension.toLowerCase() !== "md") return out;
    const cache = this.app.metadataCache.getFileCache(active);
    return inventoryStockIdsFromFrontmatter(cache?.frontmatter as Record<string, unknown> | undefined);
  }

  // ──────────────────────────────────────────────────────────────────────
  // Persistence
  // ──────────────────────────────────────────────────────────────────────

  private restoreFromSettings(): void {
    const saved = this.plugin?.settings?.inventoryViewerState;
    if (!saved || saved.version !== 1) return;
    if (typeof saved.search === "string") this.search = saved.search;
    if (saved.kind === "all" || ALL_KINDS.includes(saved.kind as InventoryItemKind)) {
      this.filterKind = saved.kind;
    }
    if (saved.status === "all" || ALL_STATUSES.includes(saved.status as InventoryStatus)) {
      this.filterStatus = saved.status;
    }
    if (typeof saved.location === "string") this.filterLocation = saved.location;
    // We never restore "register" or "update" mid-session — see onOpen.
    if (saved.view === "table") this.view = "table";
  }

  private async persistToSettings(): Promise<void> {
    if (this.onRegistered) return;
    const plugin = this.plugin;
    if (!plugin || typeof plugin.saveSettings !== "function") return;
    try {
      const current = plugin.settings.inventoryViewerState ?? null;
      const next: PersistedInventoryViewerState = {
        search: this.search,
        kind: this.filterKind,
        status: this.filterStatus,
        location: this.filterLocation,
        view: this.view === "table" ? "table" : "table",
        lastViewedItemPath: current?.lastViewedItemPath,
        cacheKey: computeViewerCacheKey(
          this.search,
          this.filterKind,
          this.filterStatus,
          this.filterLocation,
        ),
        version: 1,
        savedAt: Date.now(),
      };
      plugin.settings.inventoryViewerState = next;
      await plugin.saveSettings();
    } catch (err) {
      console.warn("[molbio] failed to persist inventory viewer state:", err);
    }
  }

}

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────

// `createBlankForm` / `formFromItem` are thin aliases over the pure
// helpers so all existing call sites stay source-stable. `createBlankForm`
// accepts an optional kind so the "Register another" affordance can preserve
// the last-registered kind (sticky-kind) instead of snapping back to "tube".
function createBlankForm(kind?: InventoryItemKind): FormState {
  return blankInventoryFormFields(kind);
}

function formFromItem(item: InventoryItem): FormState {
  return formFieldsFromItem(item);
}

function appendOption(select: HTMLSelectElement, value: string, label: string): void {
  const opt = select.createEl("option", { value, text: label });
  void opt;
}

/**
 * Visual section wrapper inside the form. Groups fields with a quiet
 * heading + description so 13+ fields don't all blur together. The
 * inner element is a 2-column grid identical to the form-level grid,
 * so individual fields keep their established layout while gaining a
 * visible label.
 */
function createFormSection(
  parent: HTMLElement,
  label: string,
  description?: string,
): HTMLDivElement {
  const section = parent.createDiv({ cls: "molbio-inventory-form-section" });
  const head = section.createDiv({ cls: "molbio-inventory-form-section-head" });
  head.createEl("span", { text: label, cls: "molbio-inventory-form-section-title" });
  if (description) head.createEl("span", {
    text: description,
    cls: "molbio-inventory-form-section-desc",
  });
  const grid = section.createDiv({ cls: "molbio-inventory-form-section-grid" });
  return grid;
}

/**
 * default-collapsed form section built on a native `<details>` so
 * the disclosure is keyboard-accessible and adds no JS layout-jump risk
 * (the browser handles the open/close). Returns the inner 2-column grid the
 * caller appends fields into. Kept visually identical to `createFormSection`
 * so the collapsed "Vendor & lot" block reads as part of the same form.
 */
function createCollapsibleFormSection(
  parent: HTMLElement,
  label: string,
  description: string,
): HTMLDivElement {
  const details = parent.createEl("details", {
    cls: "molbio-inventory-form-section molbio-inventory-form-section--collapsible",
  });
  const summary = details.createEl("summary", {
    cls: "molbio-inventory-form-section-head molbio-inventory-form-section-summary",
  });
  const chevron = summary.createSpan({
    cls: "molbio-inventory-form-section-chevron",
    attr: { "aria-hidden": "true" },
  });
  setIcon(chevron, "chevron-right");
  summary.createEl("span", { text: label, cls: "molbio-inventory-form-section-title" });
  summary.createEl("span", {
    text: description,
    cls: "molbio-inventory-form-section-desc",
  });
  const grid = details.createDiv({ cls: "molbio-inventory-form-section-grid" });
  return grid;
}

/** Monotonic counter used to mint unique input ids inside the inventory form
 *  so that <label htmlFor> programmatically associates with its <input id>.
 *  AT users hear the visible label text (not the placeholder fallback) and
 *  click-on-label-to-focus works. Module-scoped so re-renders inside one
 *  modal session never collide with re-renders from another. */
let inventoryFieldIdSeq = 0;

function createField(
  parent: HTMLElement,
  label: string,
  opts: { required?: boolean; hint?: string; fullWidth?: boolean } = {},
): HTMLDivElement {
  const wrap = parent.createDiv({
    cls: `molbio-inventory-form-field${opts.fullWidth ? " molbio-inventory-form-field--full" : ""}`,
  });
  const inputId = `molbio-inventory-field-${++inventoryFieldIdSeq}`;
  const labelEl = wrap.createEl("label", { cls: "molbio-inventory-form-label" });
  labelEl.setAttribute("for", inputId);
  labelEl.setText(label);
  if (opts.required) {
    labelEl.createSpan({ text: "*", cls: "molbio-inventory-form-required", attr: { "aria-hidden": "true" } });
  }
  if (opts.hint) {
    wrap.createEl("span", { text: opts.hint, cls: "molbio-inventory-form-hint" });
  }
  // Stash the id on the wrapper so the caller can pull it onto the input
  // it appends. We do this via a data-attr instead of returning a tuple so
  // existing callers stay source-stable.
  wrap.dataset.molbioFieldId = inputId;
  return wrap;
}

/** Pull the id minted by the most recent `createField()` call from the wrapper
 *  so the caller can apply it to whichever input/select/textarea it appends.
 *  Returns null if `createField` wasn't used to make this wrapper. */
function fieldInputId(wrap: HTMLDivElement): string | null {
  return wrap.dataset.molbioFieldId ?? null;
}

/**
 * Single source of truth for kind labels + descriptions + icons.
 * `prettifyKind` and `describeKind` derive from this table so a future kind
 * addition only edits one place. The `icon` mirrors `KIND_ICON` above for
 * call sites that want all three pieces of info together (e.g., the empty
 * hero "Any other kind…" card).
 */
const KIND_INFO: Record<InventoryItemKind, { label: string; description: string; icon: string }> = {
  tube: { label: "Tube", description: "Tube (generic stock)", icon: "test-tube" },
  strain: { label: "Strain", description: "Strain (bacterial / yeast)", icon: "microscope" },
  oligo: { label: "Oligo", description: "Oligo (primer / probe)", icon: "arrow-right" },
  "plasmid-stock": {
    label: "Plasmid stock",
    description: "Plasmid stock (links to a plasmid note)",
    icon: "circle-dot",
  },
  "cell-line": { label: "Cell line", description: "Cell line (mammalian / insect)", icon: "hexagon" },
  antibody: { label: "Antibody", description: "Antibody (primary / secondary)", icon: "shield" },
  chemical: { label: "Chemical", description: "Chemical (reagent / buffer)", icon: "flask-conical" },
  enzyme: { label: "Enzyme", description: "Enzyme (restriction or reaction stock)", icon: "puzzle" },
  kit: { label: "Kit", description: "Kit (commercial assay)", icon: "package" },
  other: { label: "Other", description: "Other (catch-all)", icon: "box" },
};

function prettifyKind(kind: InventoryItemKind): string {
  return KIND_INFO[kind]?.label ?? kind.charAt(0).toUpperCase() + kind.slice(1);
}

/**
 * Verbose kind label for dropdowns where we have room for a parenthetical
 * gloss. Used in the registration form's kind picker so a non-jargon user
 * understands "oligo" means "primer / probe".
 */
function describeKind(kind: InventoryItemKind): string {
  return KIND_INFO[kind]?.description ?? prettifyKind(kind);
}

function prettifyStatus(status: InventoryStatus): string {
  switch (status) {
    case "in-stock":
      return "In stock";
    default:
      return status.charAt(0).toUpperCase() + status.slice(1);
  }
}

/**
 * Lucide glyph paired with each inventory status. The icon is rendered
 * inside the status pill so color-blind users get a shape cue alongside
 * the hue. Shape vocabulary:
 *   in-stock → "check"           (✓)
 *   low      → "alert-triangle"  (⚠)
 *   depleted → "x"               (✕)
 *   archived → "archive"
 *   lost     → "help-circle"
 */
function statusIconName(status: InventoryStatus): string {
  switch (status) {
    case "in-stock":
      return "check";
    case "low":
      return "alert-triangle";
    case "depleted":
      return "x";
    case "archived":
      return "archive";
    case "lost":
      return "help-circle";
    default:
      return "circle";
  }
}

/** Verbose status label for dropdowns. Pills/cells use prettifyStatus. */
function describeStatus(status: InventoryStatus): string {
  switch (status) {
    case "in-stock":
      return "In stock (ready to use)";
    case "low":
      return "Low (running out)";
    case "depleted":
      return "Depleted (used up, may reorder)";
    case "archived":
      return "Archived (kept but not active)";
    case "lost":
      return "Lost (cannot locate)";
    default:
      return prettifyStatus(status);
  }
}

function formatLocation(loc: InventoryLocation | undefined): string {
  if (!loc) return "";
  const parts: string[] = [];
  if (loc.freezer) parts.push(loc.freezer);
  if (loc.shelf) parts.push(loc.shelf);
  if (loc.box) parts.push(loc.box);
  if (loc.well) parts.push(loc.well);
  return parts.join(" / ");
}

function formatDateYYYYMMDD(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

function computeViewerCacheKey(
  search: string,
  kind: "all" | InventoryItemKind,
  status: "all" | InventoryStatus,
  location: string,
): string {
  const seed = `${search}|${kind}|${status}|${location}`;
  let hash = 5381;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 33) ^ seed.charCodeAt(i);
  }
  return (hash >>> 0).toString(36);
}

function extractFrontmatterRecord(source: string): Record<string, unknown> | null {
  const match = source.match(/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return null;
  try {
    const parsed = parseYaml(match[1]);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

const INVENTORY_STOCK_LIST_KEYS = ["inventory-stocks", "inventoryStocks", "inventory_stocks"] as const;

/** Normalized stock IDs a plasmid note lists in `inventory-stocks`. Tolerates
 *  the array / string / underscore / camelCase variants the engine accepts. */
function inventoryStockIdsFromFrontmatter(fm: Record<string, unknown> | null | undefined): Set<string> {
  const out = new Set<string>();
  if (!fm) return out;
  const raw = fm["inventory-stocks"] ?? fm["inventoryStocks"] ?? fm["inventory_stocks"];
  const entries = Array.isArray(raw) ? raw : [raw];
  for (const entry of entries) {
    if (typeof entry !== "string" || entry.trim().length === 0) continue;
    const id = inventoryStockIdFromReference(entry);
    if (id) out.add(normalizeInventoryIdentity(id));
  }
  return out;
}

/** Same 2-minute convergence window vault-utils / the inventory bootstrap
 * apply to their metadata-cache pre-filters: a note modified this recently
 * may not be reflected in metadataCache yet, so a negative cache record
 * must not be trusted. */
const RECENT_FILE_CACHE_BYPASS_MS = 2 * 60 * 1000;

function isRecentlyModifiedVaultFile(file: { stat?: { mtime?: number } }): boolean {
  return Date.now() - (file.stat?.mtime ?? 0) < RECENT_FILE_CACHE_BYPASS_MS;
}

export interface InventoryDriftPlasmidNote {
  path: string;
  frontmatter?: Record<string, unknown> | null;
}

/**
 * Collect the per-note inputs `buildInventoryDriftReport` consumes for the
 * Inventory Health center: every markdown note path (it feeds the
 * known-plasmid-path set, so missing paths would read as broken links) plus
 * each note's frontmatter record when it can contribute `inventory-stocks`
 * aliases.
 *
 * Perf pre-filter: the drift engine reads only the three inventory-stock
 * frontmatter aliases, so reading and parsing every markdown note would be
 * wasted work. Notes whose converged metadata-cache record exists,
 * carries none of those keys, and is not within the recent-modification
 * window cannot contribute stock claims, so their read is skipped and the
 * entry keeps `frontmatter: undefined` — identical to the `null` that
 * `extractFrontmatterRecord` produces for the same bytes. Cache-missing and
 * recently-modified notes are read.
 *
 * The metadata-cache frontmatter is consulted ONLY as a pre-filter signal;
 * read notes still parse their authoritative bytes via
 * `extractFrontmatterRecord` (Obsidian's cache parser and the plugin's YAML
 * parser have different shapes, so the cache record itself is never used as
 * the frontmatter value).
 *
 * Returns `null` when `isCurrent()` fails mid-scan.
 */
export async function collectInventoryDriftPlasmidNotes(
  app: App,
  files: readonly TFile[],
  isCurrent: () => boolean,
): Promise<InventoryDriftPlasmidNote[] | null> {
  const plasmidNotes: InventoryDriftPlasmidNote[] = [];
  for (let index = 0; index < files.length; index += 1) {
    if (index > 0 && index % INVENTORY_HEALTH_BATCH_SIZE === 0) await yieldInventoryTask();
    const file = files[index];
    if (!isCurrent()) return null;
    const fileCache = app.metadataCache?.getFileCache(file) ?? null;
    const cachedFm = fileCache?.frontmatter as Record<string, unknown> | undefined;
    // A converged cache record with no frontmatter at all rules out stock
    // claims as firmly as frontmatter that lacks every stock key; only a
    // missing cache record (cold start) forces the read.
    const cacheRulesOutStockFrontmatter =
      fileCache != null
      && (cachedFm == null || !INVENTORY_STOCK_LIST_KEYS.some((key) => Object.prototype.hasOwnProperty.call(cachedFm, key)))
      && !isRecentlyModifiedVaultFile(file);
    if (cacheRulesOutStockFrontmatter) {
      plasmidNotes.push({ path: file.path });
      continue;
    }
    try {
      const source = await app.vault.cachedRead(file);
      if (!isCurrent()) return null;
      plasmidNotes.push({ path: file.path, frontmatter: extractFrontmatterRecord(source) });
    } catch {
      /* An unreadable note is reported by its own surface, not as a false relation. */
    }
  }
  return plasmidNotes;
}

function readInventoryStockIds(source: string): string[] {
  return readInventoryStockList(source).ids;
}

function inventoryItemDiff(before: InventoryItem, after: InventoryItem): InventoryItemMutationPatch {
  const patch: InventoryItemMutationPatch = {};
  const scalarKeys = [
    "name", "kind", "status", "amount", "concentration", "expiry", "derivativeOf",
    "plasmidPath", "notes", "vendor", "catalog", "lot", "barcode", "owner", "storageTemp",
    "biosafety", "receivedAt", "openedAt", "freezeThawCount", "initialAmount",
    "reorderThresholdAmount", "reorderThresholdPercent", "reorderTargetAmount",
  ] as const;
  for (const key of scalarKeys) {
    const a = before[key];
    const b = after[key];
    if (a !== b) {
      (patch as Record<string, unknown>)[key] = b ?? null;
    }
  }
  if (JSON.stringify(before.location ?? {}) !== JSON.stringify(after.location ?? {})) {
    patch.location = {
      freezer: after.location?.freezer ?? null,
      shelf: after.location?.shelf ?? null,
      box: after.location?.box ?? null,
      well: after.location?.well ?? null,
      notes: after.location?.notes ?? null,
    } as unknown as InventoryLocation;
  }
  if (JSON.stringify(before.tags ?? []) !== JSON.stringify(after.tags ?? [])) {
    patch.tags = after.tags ?? null;
  }
  return patch;
}

/** Minimal CSS.escape polyfill for older runtimes (Obsidian on ESR, etc.). */
function cssEscape(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, "\\$&");
}

function appendSrOnlyText(parent: HTMLElement, text: string): void {
  parent.createSpan({ cls: "molbio-sr-only", text });
}

class InventoryCsvPreviewModal extends MolBioModal {
  constructor(app: App, private readonly path: string, private readonly csv: string, private readonly rowCount: number) {
    super(app, { title: "Inventory CSV preview", size: "lg" });
  }

  onOpen(): void {
    super.onOpen();
    this.contentEl.empty();
    this.contentEl.createEl("p", { text: `${this.rowCount} rows · ${this.path}` });
    const preview = this.contentEl.createEl("textarea", {
      cls: "molbio-inventory-csv-preview",
      attr: { readonly: "true", "aria-label": "Exported inventory CSV", rows: "18" },
    }) as HTMLTextAreaElement;
    preview.value = this.csv;
  }
}

/**
 * Quick 160ms accent ring on click → fade. Confirms the click landed
 * before the row navigates / form opens, which is otherwise easy to
 * miss with an icon-only button. Duration sits inside the calm-UI
 * ≤200ms band. Skipped under prefers-reduced-motion both here and via
 * the matching @media branch on the keyframe so we don't violate the
 * user's calm-UI setting.
 */
function flashActionButton(btn: HTMLElement): void {
  if (prefersReducedMotion()) return;
  btn.classList.remove("molbio-inventory-action-btn--flash");
  // Force reflow so the next class add restarts the animation.
  void btn.offsetWidth;
  btn.classList.add("molbio-inventory-action-btn--flash");
  window.setTimeout(() => {
    btn.classList.remove("molbio-inventory-action-btn--flash");
  }, 160);
}
