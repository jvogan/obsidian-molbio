import type { WorksheetCellError } from "./util/tabular-import";
import { asError } from "./util/safe-error";
import { parseDelimitedTable, type DelimitedFormat } from "./util/delimited-records";
import { inventoryStockFileVersion, prepareInventoryStockOwnership, inventoryImportConflictMessage, inventoryNoteReadFailure, assertInventoryStockAvailable, assertInventoryStockClaimsAvailable, describeSkippedStockNotes, inventoryStockHoldsTube, rawFrontmatterDeclaresInventory, inventoryStockWriteKeys, InventoryStockConflictError, refreshInventoryStockIndex, inventoryStockIdentityPaths, invalidateInventoryStockIndex, InventoryStockIndex, type StockMetadataCache } from "./inventory-stock-constraints";
import { assertVaultOutputPath } from "./operation-refusal";
import { assertTeamInventoryWriteAllowed } from "./team-inventory-access";
import { buildInventoryFormHistory } from "./view/inventory-ui-helpers";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDate } from "./util/local-date.ts";
/**
 * notebook-inventory-import.ts — Bulk inventory import engine.
 *
 * Pure CSV/TSV → InventoryItem[] pipeline plus a vault-aware writer for the
 * `inventory_bulk_import` operation. Intended for users migrating from
 * Excel: paste a column-list, get a structured per-row pass/fail report,
 * then either dry-run preview or commit to the vault.
 *
 * Pipeline:
 *   raw text
 *     → autoDetectAndParse() → ParseResult { headers, rows[] }
 *     → detectColumnMapping(headers) → ImportColumnMapping
 *     → for each row: validateRow + rowToInventoryItem
 *     → writer (when not dry-run): upsertVaultText() per row
 *     → BulkImportReport { created[], skipped[], errors[], dryRun }
 *
 * Design choices (load-bearing):
 *   - Parsing is hand-rolled (no node-csv dep) — matches the plugin's
 *     zero-runtime-dependency rule. The RFC-4180 state machine keeps quoted
 *     multiline cells together, handles escaped quotes (`""` → `"`), and
 *     counts delimiters only outside quoted regions.
 *   - Auto-detect uses the header and nearby records to choose commas, tabs
 *     or semicolons. Excel's explicit separator line takes priority.
 *   - Column mapping is case-insensitive and tolerant of `_-` vs space
 *     (e.g., "Freezer Location" === "freezer_location" === "freezer-loc-").
 *   - `bulkImport()` is the only function that touches the vault. The
 *     pure stages above are individually testable + reusable from a
 *     dry-run preview UI without ever instantiating an Obsidian App.
 *   - **ID collisions:** if an existing vault file already lives at the
 *     target path AND options.overwrite is not true (default), the row is
 *     skipped with reason "id-collision: <path> already exists". This is
 *     the safest default — agents/UI can opt into overwrite via the
 *     `overwrite` option.
 *   - **Duplicate ids within the same import:** the second occurrence is
 *     skipped with reason "duplicate-id-in-import: <id>". This protects
 *     users from a paste that contains two rows with the same id.
 *
 * No Obsidian APIs in the pure helpers. The writer uses a `VaultLike`
 * shape (same as operations.ts) so tests can pass a mock app.
 */

import {
  buildInventoryItemMarkdown,
  buildInventoryTransaction,
  buildInventoryTransactionMarkdown,
  INVENTORY_RECOVERY_FOLDER,
  INVENTORY_OPERATIONS_FOLDER,
  INVENTORY_TRANSACTIONS_FOLDER,
  inventoryAmountSign,
  inventoryAmountUnitError,
  normalizeInventoryAmountUnit,
  inventoryWellError,
  isInventoryReservedNamespacePath,
  mutateInventoryItemMarkdown,
  parseInventoryAmount,
  parseInventoryFrontmatterMarkdown,
  parseInventoryItemMarkdown,
  readInventoryOperationWitness,
  splitInventoryLocationPath,
  stampInventoryOperationWitness,
  validateInventoryItem,
  validateInventoryAmount,
  normalizeInventoryIdentity,
  mutateInventoryFrontmatterListMarkdown,
  syncInventoryStockNoteLinks,
  type InventoryItem,
  type InventoryItemMutationPatch,
  type InventoryItemKind,
  type InventoryLocation,
  type InventoryStatus,
  type InventoryTransaction,
} from "./notebook-inventory";
import {
  acquireVaultPathLocks,
  vaultPathLockKey,
  type VaultPathLockLease,
} from "./vault-write-lock";
import {
  computeVaultRevision,
  normalizeVaultRevision,
  type VaultRevision,
} from "./vault-revision";
import {
  OperationRevisionConflictError,
  OperationRevisionRequiredError,
} from "./operation-registry";
import {
  advanceInventoryOperationJournal,
  awaitInventoryStartupRecovery,
  inventoryOperationJournalPath,
  buildInventoryOperationJournalMarkdown,
  compactTerminalBulkImportJournal,
  createInventoryOperationId,
  retireBulkImportTransactions,
  settleInventoryOperationActivity,
  withInventoryOperationSourceLock,
  type InventoryBulkImportJournalTarget,
  type InventoryBulkImportBacklinkTarget,
  type InventoryOperationJournalRecord,
} from "./inventory-operation-journal";
import { parseDocument } from "./plasmid/yaml-browser";
import { normalizePlasmidPathIdentity, inventoryStockIdFromReference } from "./plasmid-inventory-link";

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export interface ImportRow {
  /** Raw row data, header-keyed. Cells trimmed of leading/trailing whitespace. */
  raw: Record<string, string>;
  worksheetErrors?: { header: string; address: string; value: string }[];
  /** 1-indexed physical source line where the logical record begins. */
  rowNumber: number;
}

export interface ImportColumnMapping {
  kind?: string;
  name?: string;
  id?: string;
  status?: string;
  amount?: string;
  unit?: string;
  concentration?: string;
  sequence?: string;
  freezer?: string;
  shelf?: string;
  box?: string;
  well?: string;
  locationNotes?: string;
  expiry?: string;
  notes?: string;
  tags?: string;
  links?: string;
  vendor?: string;
  catalog?: string;
  lot?: string;
  barcode?: string;
  receivedAt?: string;
  openedAt?: string;
  owner?: string;
  biosafety?: string;
  storageTemp?: string;
  freezeThawCount?: string;
  plasmidPath?: string;
  derivativeOf?: string;
  initialAmount?: string;
  reorderThresholdAmount?: string;
  reorderThresholdPercent?: string;
  reorderTargetAmount?: string;
}

export interface ParseResult {
  headers: string[];
  rows: ImportRow[];
  detectedDelimiter: DelimitedFormat;
  warnings: string[];
  /** Normalized header collisions are ambiguous and cannot be committed. */
  duplicateHeaders?: string[];
}

export interface ValidationError {
  rowNumber: number;
  field: string;
  message: string;
}

export interface BulkImportReport {
  /** Engine preview snapshot for UI/receipt consumers. */
  reviewedPlan?: InventoryImportReview;
  total: number;
  created: {
    rowNumber: number;
    id: string;
    name: string;
    path: string;
    /** Strong revision of the bytes actually committed (or planned in dry-run). */
    contentHash?: string;
    /** Hash of the canonical generated draft before preserving existing content. */
    plannedContentHash?: string;
  }[];
  /** Reverse links this import actually added, paired with the created note. */
  backlinkAdditions?: Array<{ plasmidPath: string; itemPath: string; itemId: string }>;
  skipped: { rowNumber: number; reason: string }[];
  errors: ValidationError[];
  /**
   * per-row conflicts where the existing vault note's
   * mtime is newer than the CSV-load timestamp. The note was hand-edited
   * since the CSV was loaded, so re-importing would silently overwrite
   * the user's edits. Each conflict carries the row + target path +
   * the action that was taken (which is determined by the options:
   * `onConflict: "skip" | "overwrite"`; merge is not supported).
   */
  conflicts: {
    rowNumber: number;
    id: string;
    path: string;
    fileMtime: number;
    csvLoadedAt: number;
    action: "skipped" | "overwritten";
  }[];
  /** Parse-level + id-sanitisation warnings surfaced to the UI. */
  warnings: string[];
  dryRun: boolean;
  commitMode?: "atomic" | "best-effort";
  /** Durable outcome of the requested batch, including rollback status. */
  commitStatus?: "preview" | "committed" | "aborted" | "partially-committed" | "rolled-back" | "partially-rolled-back";
  /** Truthful cancellation timing relative to the durable commit boundary. */
  cancellationOutcome?:
    | "cancelled-before-write"
    | "cancelled-and-rolled-back"
    | "committed-before-cancellation"
    | "commit-state-unknown";
  /** SHA-256 of the exact approved input text, including line endings. */
  inputSha256?: VaultRevision;
  /** Recovery evidence when an atomic batch cannot be fully restored. */
  recoveryManifest?: {
    rolledBackPaths: string[];
    rollbackFailures: Array<{ path: string; message: string }>;
    actions: Array<{
      path: string;
      action: "restored" | "quarantined" | "already-absent" | "already-restored" | "failed";
      originalRevision: VaultRevision | null;
    }>;
    /** Parent folders created by this atomic import and removed only when still empty. */
    removedFolders: string[];
  };
}

export interface InventoryImportReview {
  rows: Array<{ rowNumber: number; id: string; path: string; plannedContentHash?: string }>;
  constructs: ImportedPlasmidReference[];
}

export interface BulkImportOptions {
  /** Excel error cells keyed by the physical CSV line of their record. */
  worksheetErrors?: Readonly<Record<number, readonly WorksheetCellError[]>>;
  /** Exact accepted rows and construct bytes shown in the UI preview. */
  reviewedPlan?: InventoryImportReview;
  /** Internal team executor guard for the exact backlink pre-images at Apply. */
  expectedBacklinkRevisions?: Readonly<Record<string, VaultRevision | null>>;
  dryRun?: boolean;
  /** Registered agent saves record the same lot history as the inventory UI. */
  historyActor?: string;
  /** Exact transaction drafts keyed by CSV row number (the first data row is 2). */
  transactionsByRow?: Readonly<Record<number, InventoryTransaction>>;
  /** Explicitly accept unrecognised source kinds as Other. */
  unknownKindsAsOther?: boolean;
  /** Overrides for header → field mapping. Wins over auto-detection. */
  mapping?: Partial<ImportColumnMapping>;
  /**
   * If true, existing vault files at the target path are overwritten.
   * Default false (collisions skipped).
   */
  overwrite?: boolean;
  /** Optional reference epoch (ms) used for `createdAt`. Defaults to `Date.now()`. */
  now?: number;
  /** Stable row identities restored from an interrupted inventory draft. */
  rowIds?: Readonly<Record<number, string>>;
  /** Stable identity persisted with the draft; makes row IDs repeat across windows. */
  batchId?: string;
  /** Source row numbers already durably written by an earlier attempt. */
  completedRows?: readonly number[];
  /** Rows whose plasmid relationship was already durably completed. */
  completedBacklinkRows?: readonly number[];
  /** Durable target paths for rows recorded by a previous modal instance. */
  committedRowPaths?: Readonly<Record<number, string>>;
  /** Called after a row's inventory note has been durably written. */
  onRowCommitted?: (entry: { rowNumber: number; id: string; name: string; path: string }) => void;
  /** Called after all required plasmid backlinks for these source rows are durable. */
  onBacklinkRowsCommitted?: (rowNumbers: readonly number[]) => void;
  /**
   * Optional folder for new inventory notes. Default: "Inventory".
   * New notes use a readable name plus stable id; existing identities retain their paths.
   */
  folder?: string;
  /** When provided, the per-row loop checks this signal after each vault write
   *  and returns the partial report immediately if aborted. */
  signal?: AbortSignal;
  /**
   * epoch-ms timestamp captured when the user pasted /
   * uploaded the CSV. When set, the writer compares it against each
   * existing target file's mtime; if `existing.stat.mtime > csvLoadedAt`,
   * the file was hand-edited between CSV load and import, and the writer
   * routes the row through `onConflict` rather than silently overwriting.
   */
  csvLoadedAt?: number;
  /**
   * what to do when a row's existing target was edited
   * since `csvLoadedAt`. Default "skip" (safest: preserve user edits).
   * "overwrite" honours the user's explicit choice to clobber. "merge"
   * is not supported and is treated as "skip".
   * Only consulted when `csvLoadedAt` is set AND `overwrite === true`
   * (an unedited collision still respects the bare `overwrite` flag).
   */
  onConflict?: "skip" | "overwrite" | "merge";
  /** Strong revision for a single existing target (transport If-Match). */
  expectedRevision?: string;
  /** Strong revisions keyed by normalized target path for bulk overwrites. */
  expectedRevisions?: Readonly<Record<string, string>>;
  /** Row-specific blank-cell clears approved by the import preview. */
  clearFieldsByRow?: Readonly<Record<number, readonly string[]>>;
  /** If supplied, refuse to commit a preview for different input bytes. */
  approvedInputSha256?: string;
  /** Bridge/MCP callers must supply CAS before overwriting existing notes. */
  requireRevision?: boolean;
  /**
   * `best-effort` commits valid rows independently. `atomic` is strict: every
   * input row and collision/conflict decision must be writable at preflight or
   * no target is written. It then persists a rollback journal before the first
   * target write and restores/quarantines the complete inclusion set if a
   * later write fails or the renderer restarts before commit.
   */
  commitMode?: "atomic" | "best-effort";
}

// Minimal vault shim; matches operations.ts `VaultLike`.
// getAbstractFileByPath returns `unknown` but the
// conflict detection needs `stat.mtime`. We use a duck-type check at
// the call site rather than tightening this shape (some callers — the
// mocked vault in tests — return a bare object with just `path`).
/** Every stock writer settles a pending Use Activity under the stock's source lock before it plans. */
function settledInventorySource(vault: unknown, path: string, source: string | null): Promise<string | null> {
  return source === null ? Promise.resolve(null)
    : withInventoryOperationSourceLock(path, () => settleInventoryOperationActivity({ vault } as never, path, source));
}

interface BulkImportVault {
  vault?: {
    getAbstractFileByPath?: (path: string) => unknown;
    getMarkdownFiles?: () => ReadonlyArray<unknown>;
    create?: (path: string, content: string) => Promise<unknown>;
    delete?: (file: unknown) => Promise<unknown>;
    modify?: (file: unknown, content: string) => Promise<unknown>;
    read?: (file: unknown) => Promise<string>;
    cachedRead?: (file: unknown) => Promise<string>;
    process?: (file: unknown, processor: (source: string) => string | Promise<string>) => Promise<unknown>;
    rename?: (file: unknown, newPath: string) => Promise<unknown>;
    /** Adapter-provided atomic compare-and-rename; absent adapters fail closed. */
    renameIfRevision?: (file: unknown, newPath: string, expectedRevision: VaultRevision) => Promise<boolean>;
    createFolder?: (path: string) => Promise<unknown>;
  };
}

interface ResumedStockTarget {
  file: unknown;
  revision: VaultRevision;
}

export interface ImportedPlasmidReference {
  path: string; id?: string; name?: string; aliases?: string[];
  revision?: VaultRevision; vaultName?: string; identityConflict?: boolean; valid?: boolean;
  /** Retain conflicting block ids so selecting one reports the conflict. */
  claimedIds?: string[];
}

export function resolveImportedPlasmidPath(
  reference: string, candidates: readonly ImportedPlasmidReference[],
): { state: "unique" | "missing" | "ambiguous"; path?: string; message?: string } {
  return indexImportedPlasmidReferences(candidates).resolve(reference);
}

/** One snapshot per batch: paths, names and ids retain the same ambiguity rules. */
export function indexImportedPlasmidReferences(candidates: readonly ImportedPlasmidReference[]) {
  const paths = new Map<string, ImportedPlasmidReference[]>();
  const names = new Map<string, ImportedPlasmidReference[]>();
  const identityPaths = new Map<string, ImportedPlasmidReference[]>();
  const ids = new Map<string, ImportedPlasmidReference[]>();
  const stableIds = new Map<string, ImportedPlasmidReference[]>();
  const byPath = new Map<string, ImportedPlasmidReference>();
  const vaults = new Set<string>();
  const order = new Map<ImportedPlasmidReference, number>();
  const add = (map: Map<string, ImportedPlasmidReference[]>, key: string, candidate: ImportedPlasmidReference) => {
    const bucket = map.get(key);
    if (bucket) { if (bucket[bucket.length - 1] !== candidate) bucket.push(candidate); }
    else map.set(key, [candidate]);
  };
  for (const [position, candidate] of candidates.entries()) {
    order.set(candidate, position);
    if (!byPath.has(candidate.path)) byPath.set(candidate.path, candidate);
    if (candidate.vaultName) vaults.add(candidate.vaultName);
    add(paths, normalizeInventoryIdentity(candidate.path), candidate);
    add(identityPaths, normalizePlasmidPathIdentity(candidate.path), candidate);
    for (const name of [candidate.name, candidate.path.split("/").pop()?.replace(/\.md$/i, ""), ...candidate.aliases ?? []]) {
      if (name) add(names, normalizeInventoryIdentity(name), candidate);
    }
    if (candidate.id?.trim()) {
      add(ids, candidate.id.trim(), candidate);
      add(stableIds, candidate.id.trim(), candidate);
    }
    for (const id of candidate.claimedIds ?? []) add(ids, id, candidate);
  }
  const conflictingPaths = new Set<string>();
  for (const [path, bucket] of identityPaths) {
    if (bucket.some(candidate => candidate.identityConflict || (candidate.id?.trim() && (stableIds.get(candidate.id.trim())?.length ?? 0) > 1))) conflictingPaths.add(path);
  }
  const resolve = (reference: string): { state: "unique" | "missing" | "ambiguous"; path?: string; message?: string } => {
    let target = reference.trim();
    const wiki = target.match(/^\[\[([^\]]+)\]\]$/u);
    const markdown = target.match(/^\[[^\]]*\]\(<?([^>]*?)>?\)$/u);
    target = wiki?.[1].split("|")[0] ?? markdown?.[1] ?? target;
    if (/^obsidian:/i.test(target)) {
      try {
        const link = new URL(target);
        const vault = link.searchParams.get("vault");
        if (link.hostname !== "open" || (vault && !vaults.has(vault))) return { state: "missing" };
        target = link.searchParams.get("file") ?? "";
      } catch { return { state: "missing" }; }
    } else if (markdown) {
      target = target.replace(/\s+(?:"[^"]*"|'[^']*')$/, "");
      try { target = decodeURIComponent(target); } catch { return { state: "missing" }; }
    }
    const query = target.split("#")[0].trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (!query) return { state: "missing" };
    const key = normalizeInventoryIdentity(query);
    const explicitPath = query.includes("/") || /\.md$/i.test(query) || target.startsWith("./");
    const byId = explicitPath ? [] : ids.get(query) ?? [];
    const matches = byId.length ? byId : explicitPath
      ? [...new Set([...(paths.get(key) ?? []), ...(paths.get(normalizeInventoryIdentity(`${query}.md`)) ?? [])])].sort((a, b) => order.get(a)! - order.get(b)!)
      : names.get(key) ?? [];
    if (matches.some(candidate => conflictingPaths.has(normalizePlasmidPathIdentity(candidate.path)))) {
      const related = new Set(matches);
      for (const candidate of matches) {
        if (candidate.id) for (const other of stableIds.get(candidate.id.trim()) ?? []) {
          if (other.id === candidate.id) related.add(other);
        }
      }
      const conflictPaths = [...new Set([...related].sort((a, b) => order.get(a)! - order.get(b)!).map(candidate => candidate.path))];
      return { state: "ambiguous", message: `Plasmid identity is duplicated or conflicting in ${conflictPaths.join(", ")}; assign a fresh molbio_id to each duplicate and make its block id agree, then preview again.` };
    }
    const matchedPaths = [...new Set(matches.filter(candidate => candidate.valid !== false).map(candidate => candidate.path))];
    return matchedPaths.length === 1 ? { state: "unique", path: matchedPaths[0] }
      : { state: matchedPaths.length > 1 ? "ambiguous" : "missing" };
  };
  return { resolve, byPath };
}

interface AtomicBulkImportPlan {
  rowNumber: number;
  item: InventoryItem;
  path: string;
  originalSource: string | null;
  originalRevision: VaultRevision | null;
  afterRevision: VaultRevision;
  created: boolean;
  /** Exact operation-owned post-image written to the target. */
  content: string;
  /** Durable marker carried by the post-image and checked during recovery. */
  witness: string;
}

interface AtomicBulkImportContext {
  vault: NonNullable<BulkImportVault["vault"]>;
  operationId: string;
  journalPath: string;
  journal: InventoryOperationJournalRecord;
  journalRevision: VaultRevision;
  /**
   * Held from immediately before journal creation through the terminal
   * journal transition. Startup/health recovery takes the same path lease,
   * so it cannot roll back a foreground import between those two points.
   */
  operationLease: VaultPathLockLease;
  /** Target paths covered by operationLease; nested helpers must not reacquire them. */
  heldTargetPaths: ReadonlySet<string>;
  /** Stable-id keys covered by operationLease; nested helpers must not reacquire them. */
  heldIdentityKeys: ReadonlySet<string>;
  heldStockWriteKeys: ReadonlySet<string>;
  /** Folder keys covered by operationLease (normally empty; creation is short-lived). */
  heldFolderPaths: ReadonlySet<string>;
  /** Stable target → bulkTargets index, avoiding an O(n) scan per checkpoint. */
  targetIndexes: ReadonlyMap<string, number>;
  /** Stable target → prepared plan, avoiding a per-row O(n) scan. */
  plansByPath: ReadonlyMap<string, AtomicBulkImportPlan>;
  /** Stable target → rollback snapshot, avoiding a per-row O(n) scan. */
  snapshotsByPath: ReadonlyMap<string, AtomicBulkImportContext["snapshots"][number]>;
  /** Batch identity index refreshed under all candidate identity leases. */
  identityIndex: ReadonlyMap<string, readonly string[]>;
  plans: AtomicBulkImportPlan[];
  backlinkPlans: InventoryBulkImportBacklinkTarget[];
  history: Array<{ path: string; markdown: string }>;
  snapshots: Array<{
    path: string;
    file: unknown;
    source: string | null;
    afterRevision?: VaultRevision;
    witness: string;
    itemId: string;
  }>;
}

const MAX_ATOMIC_BULK_IMPORT_TARGETS = 5_000;
const MAX_ATOMIC_BULK_PREIMAGE_BYTES = 16 * 1024 * 1024;

class AtomicImportPreflightAbort extends Error {
  constructor(
    message: string,
    readonly skipped: BulkImportReport["skipped"] = [],
    readonly conflicts: BulkImportReport["conflicts"] = [],
    readonly errors: BulkImportReport["errors"] = [],
  ) {
    super(message);
    this.name = "AtomicImportPreflightAbort";
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Constants — header aliases
// ────────────────────────────────────────────────────────────────────────────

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

const KIND_SET: ReadonlySet<string> = new Set(ALL_KINDS);
const STATUS_SET: ReadonlySet<string> = new Set(ALL_STATUSES);

/**
 * Header alias table. Keys are the InventoryItem field name, values are
 * the alternative header strings (already normalised — see `normaliseHeader`).
 *
 * The first alias for each field becomes the canonical header used when
 * the user supplies an explicit mapping override but didn't include a
 * particular alias.
 */
const HEADER_ALIASES: Record<keyof ImportColumnMapping, ReadonlyArray<string>> = {
  kind: ["kind", "type", "category", "item type", "item kind"],
  name: ["name", "label", "title", "display name", "item", "item name", "reagent"],
  id: ["id", "identifier", "uid", "item id"],
  status: ["status", "state"],
  amount: ["amount", "volume", "qty", "quantity"],
  unit: ["unit", "units"],
  concentration: ["concentration", "conc", "conc."],
  sequence: ["sequence", "oligo sequence", "dna sequence", "nucleotide sequence"],
  freezer: ["freezer", "fridge", "facility", "room", "location", "freezer location", "location freezer", "freezer name"],
  shelf: ["shelf", "drawer", "rack", "shelf location", "shelf position"],
  box: ["box", "container", "box location"],
  well: ["well", "position", "slot", "well position"],
  locationNotes: ["location notes", "location note", "storage notes"],
  expiry: ["expiry", "expires", "expiration", "expiration date", "exp date", "exp"],
  notes: ["notes", "comments", "description", "summary", "remark", "remarks"],
  tags: ["tags", "tag", "keywords"],
  links: ["links", "link", "linked notes", "linked"],
  vendor: ["vendor", "supplier", "manufacturer"],
  catalog: ["catalog", "catalog number", "catalog no", "catalog id", "catalogue", "sku"],
  lot: ["lot", "lot number", "lot no", "batch", "batch number"],
  barcode: ["barcode", "bar code", "qr", "qr code"],
  receivedAt: ["receivedAt", "received at", "received", "received date", "date received", "date"],
  openedAt: ["openedAt", "opened at", "opened", "opened date", "date opened"],
  owner: ["owner", "responsible", "custodian", "scientist"],
  biosafety: ["biosafety", "bsl", "hazard", "hazard class"],
  storageTemp: ["storageTemp", "storage temp", "storage temperature", "temperature", "temp"],
  freezeThawCount: ["freezeThawCount", "freeze thaw count", "freeze thaws", "freeze thaw", "thaws"],
  plasmidPath: ["plasmid path", "plasmid", "plasmid note", "plasmid file"],
  derivativeOf: ["derivative of", "parent", "derived from", "parent id"],
  initialAmount: ["initial amount", "starting amount", "baseline amount"],
  reorderThresholdAmount: ["reorder threshold amount", "low stock amount", "low threshold"],
  reorderThresholdPercent: ["reorder threshold percent", "low stock percent", "low threshold percent"],
  reorderTargetAmount: ["reorder target amount", "restock target", "target amount"],
};

/**
 * Lowercase + replace `[_-]` with ` ` + collapse whitespace + trim.
 * The same normalisation is applied to user headers and to the alias
 * table at lookup time so matching is case-insensitive and tolerant of
 * common Excel/Sheets column naming styles.
 */
function normaliseHeader(raw: string): string {
  if (typeof raw !== "string") return "";
  return raw
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// ────────────────────────────────────────────────────────────────────────────
// Parsing
// ────────────────────────────────────────────────────────────────────────────

function parseInventoryTable(text: string, format?: DelimitedFormat): ParseResult {
  const warnings: string[] = [];
  const { rows: records, format: detectedDelimiter } = parseDelimitedTable(text, format);
  const [header, ...data] = records;
  if (header?.textAfterQuote) {
    return { headers: [], rows: [], detectedDelimiter, warnings: [`Row ${header.rowNumber}: unexpected text after a closing quote; correct the header before importing`] };
  }
  const headers = header?.cells ?? [];
  if (header?.endedInQuotes) warnings.push("Header has an unclosed quoted field");
  const seen = new Set<string>();
  const duplicateHeaders: string[] = [];
  for (const h of headers) {
    const normalized = normaliseHeader(h);
    if (normalized && seen.has(normalized)) {
      duplicateHeaders.push(h);
      warnings.push(`Duplicate header "${h}" after normalization; import requires deliberate header repair`);
    }
    if (normalized) seen.add(normalized);
  }
  const rows: ImportRow[] = [];
  const populatedUnnamedColumns = new Set<number>();
  for (const { cells, rowNumber, endedInQuotes, textAfterQuote } of data) {
    if (textAfterQuote) {
      warnings.push(`Row ${rowNumber}: unexpected text after a closing quote; quoted record was not committed`);
      continue;
    }
    // unclosed quoted field within a single line
    if (endedInQuotes) {
      warnings.push(
        `Row ${rowNumber}: opening quote not closed; quoted record was not committed`,
      );
      continue;
    }
    // row-width mismatch
    const count = Math.abs(cells.length - headers.length);
    if (count) {
      const extra = cells.length > headers.length;
      warnings.push(`Row ${rowNumber}: ${count} ${extra ? "extra" : "missing"} cell${count === 1 ? "" : "s"} ${extra ? "dropped" : "filled with empty"}`);
    }
    // CSV headers are untrusted data. A normal object lets a `__proto__`
    // column mutate the row prototype instead of recording the cell, which
    // also makes an explicit column override read a non-string inherited
    // value. Keep every header as an ordinary own key.
    const raw: Record<string, string> = {};
    for (let j = 0; j < headers.length; j++) {
      const header = headers[j];
      if (!header) {
        if (cells[j]) populatedUnnamedColumns.add(j + 1);
        continue;
      }
      Object.defineProperty(raw, header, {
        value: cells[j] ?? "",
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    rows.push({ raw, rowNumber });
  }
  for (const column of populatedUnnamedColumns) {
    warnings.push(`Column ${column} contains values and has no header. Name the column to map its data.`);
  }
  return { headers, rows, detectedDelimiter, warnings, duplicateHeaders };
}

export function parseCsv(text: string): ParseResult {
  return parseInventoryTable(text, "csv");
}

export function parseTsv(text: string): ParseResult {
  return parseInventoryTable(text, "tsv");
}

export function autoDetectAndParse(text: string, worksheetErrors?: BulkImportOptions["worksheetErrors"]): ParseResult {
  const parsed = parseInventoryTable(text);
  if (worksheetErrors) for (const row of parsed.rows) {
    const errors = worksheetErrors[row.rowNumber];
    if (errors?.length) row.worksheetErrors = errors.map(({ column, address, value }) => ({
      header: parsed.headers[column], address, value,
    }));
  }
  return parsed;
}

// ────────────────────────────────────────────────────────────────────────────
// Column mapping
// ────────────────────────────────────────────────────────────────────────────

/**
 * Detect which user header maps to each known InventoryItem field. The
 * returned object has, for each field, the **original** header name from
 * the input (preserving case + delimiters) so the validator/materialiser
 * can look up cells via `row.raw[mapping.<field>]`. Fields with no match
 * stay undefined.
 */
export function detectColumnMapping(headers: ReadonlyArray<string>): ImportColumnMapping {
  const mapping: ImportColumnMapping = {};
  if (!Array.isArray(headers)) return mapping;
  // Build a lookup from normalised header → original header (first wins).
  const byNormalised = new Map<string, string>();
  for (const h of headers) {
    if (typeof h !== "string") continue;
    const n = normaliseHeader(h);
    if (!n) continue;
    if (!byNormalised.has(n)) byNormalised.set(n, h);
  }
  const fields = Object.keys(HEADER_ALIASES) as Array<keyof ImportColumnMapping>;
  for (const field of fields) {
    const aliases = HEADER_ALIASES[field];
    for (const alias of [field, ...aliases]) {
      const match = byNormalised.get(normaliseHeader(alias));
      if (match) {
        mapping[field] = match;
        break;
      }
    }
  }
  return mapping;
}

export function mergeImportColumnMapping(detected: ImportColumnMapping, override?: Partial<ImportColumnMapping>): ImportColumnMapping {
  if (!override || typeof override !== "object") return detected;
  const out: ImportColumnMapping = { ...detected };
  for (const key of Object.keys(override) as Array<keyof ImportColumnMapping>) {
    const value = override[key];
    if (typeof value === "string" && value.trim()) out[key] = value;
    else if (value === "") delete out[key];
  }
  return out;
}

// ────────────────────────────────────────────────────────────────────────────
// Per-row validation + materialisation
// ────────────────────────────────────────────────────────────────────────────

function readCell(row: ImportRow, header: string | undefined): string {
  if (!header) return "";
  const raw = row.raw[header];
  if (typeof raw !== "string") return "";
  return raw.trim();
}

/**
 * Resolve the amount + optional unit columns without guessing when both
 * columns carry a unit. A unit column is an explicit assertion; accepting a
 * conflicting embedded suffix would silently change the physical quantity.
 */
function amountCellWithUnit(amountRaw: string, unitRaw: string): { value?: string; conflict?: string } {
  if (!amountRaw) return {};
  if (amountRaw.trim().toLowerCase() === "unknown") return { value: "unknown" };
  if (!unitRaw) return { value: amountRaw };
  const parsed = parseInventoryAmount(amountRaw);
  if (parsed?.unit && normalizeInventoryAmountUnit(parsed.unit) !== normalizeInventoryAmountUnit(unitRaw)) {
    return {
      value: amountRaw,
      conflict: `unit column "${unitRaw}" conflicts with embedded amount unit "${parsed.unit}"`,
    };
  }
  if (parsed?.unit) return { value: amountRaw };
  return { value: `${amountRaw} ${unitRaw}`.trim() };
}

function isValidIsoDate(value: string): boolean {
  if (typeof value !== "string") return false;
  const match = value.match(/^([0-9]{4})-([0-9]{2})-([0-9]{2})$/);
  if (!match) return false;
  const epoch = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(epoch)) return false;
  const date = new Date(epoch);
  return (
    date.getUTCFullYear() === Number(match[1])
    && date.getUTCMonth() + 1 === Number(match[2])
    && date.getUTCDate() === Number(match[3])
  );
}

function parseListCell(raw: string): string[] {
  if (!raw) return [];
  if (raw.trimStart().startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.every((value) => typeof value === "string")) return parsed;
    } catch { /* Keep accepting the legacy comma/semicolon list form. */ }
  }
  const parts = raw
    .split(/[,;]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return parts;
}

/** Identify optional fields a blank mapped cell can clear from this existing item. */
export function inventoryImportClearFields(
  row: ImportRow,
  mapping: ImportColumnMapping,
  current?: InventoryItem,
): string[] {
  if (!current) return [];
  const clear: string[] = [];
  const scalarFields: ReadonlyArray<[keyof ImportColumnMapping, keyof InventoryItem]> = [
    ["amount", "amount"],
    ["concentration", "concentration"],
    ["sequence", "sequence"],
    ["expiry", "expiry"],
    ["notes", "notes"],
    ["vendor", "vendor"],
    ["catalog", "catalog"],
    ["lot", "lot"],
    ["barcode", "barcode"],
    ["receivedAt", "receivedAt"],
    ["openedAt", "openedAt"],
    ["owner", "owner"],
    ["biosafety", "biosafety"],
    ["storageTemp", "storageTemp"],
    ["freezeThawCount", "freezeThawCount"],
    ["plasmidPath", "plasmidPath"],
    ["derivativeOf", "derivativeOf"],
    ["initialAmount", "initialAmount"],
    ["reorderThresholdAmount", "reorderThresholdAmount"],
    ["reorderThresholdPercent", "reorderThresholdPercent"],
    ["reorderTargetAmount", "reorderTargetAmount"],
  ];
  for (const [mappingKey, itemKey] of scalarFields) {
    const header = mapping[mappingKey];
    const value = current[itemKey];
    if (header && Object.prototype.hasOwnProperty.call(row.raw, header) && !readCell(row, header)
      && value !== undefined && value !== null && value !== "") clear.push(String(itemKey));
  }
  for (const [mappingKey, locationKey, clearKey] of [
    ["freezer", "freezer", "location.freezer"],
    ["shelf", "shelf", "location.shelf"],
    ["box", "box", "location.box"],
    ["well", "well", "location.well"],
    ["locationNotes", "notes", "location.notes"],
  ] as const) {
    const header = mapping[mappingKey];
    const value = current.location?.[locationKey];
    if (header && Object.prototype.hasOwnProperty.call(row.raw, header) && !readCell(row, header)
      && value !== undefined && value !== null && value !== "") clear.push(clearKey);
  }
  const currentTags = current.tags ?? [];
  if (mapping.tags && Object.prototype.hasOwnProperty.call(row.raw, mapping.tags) && !readCell(row, mapping.tags)
    && currentTags.some((tag) => !tag.startsWith("link:"))) clear.push("tags");
  if (mapping.links && Object.prototype.hasOwnProperty.call(row.raw, mapping.links) && !readCell(row, mapping.links)
    && currentTags.some((tag) => tag.startsWith("link:"))) clear.push("links");
  return clear;
}

function normalizeKindValue(raw: string): InventoryItemKind | undefined {
  const normalized = raw.trim().toLowerCase().replace(/\s+/g, "-");
  const aliases: Record<string, InventoryItemKind> = {
    primer: "oligo", probe: "oligo", oligonucleotide: "oligo",
    plasmid: "plasmid-stock", "plasmid-stock-tube": "plasmid-stock",
    reagent: "chemical", "cell-culture": "cell-line",
  };
  if (aliases[normalized]) return aliases[normalized];
  if (KIND_SET.has(normalized)) return normalized as InventoryItemKind;
  return undefined;
}

function normalizeStatusValue(raw: string): InventoryStatus | undefined {
  const normalized = raw.trim().toLowerCase().replace(/\s+/g, "-");
  if (STATUS_SET.has(normalized)) return normalized as InventoryStatus;
  return undefined;
}

/** Stable registry-style ID for a row without an explicit source ID. */
export function generatedInventoryImportId(
  kind: InventoryItemKind,
  name: string,
  rowNumber: number,
  now: number,
  batchId?: string,
): string {
  const prefixes: Record<InventoryItemKind, string> = {
    tube: "TUBE", strain: "STRAIN", oligo: "OLIGO", "plasmid-stock": "PL",
    "cell-line": "CELL", antibody: "AB", chemical: "CHEM", enzyme: "ENZ", kit: "KIT", other: "ITEM",
  };
  const date = localDate(now).replace(/-/g, "");
  let hash = 2166136261;
  const rowIdentity = `${name.normalize("NFC").toLowerCase()}|${rowNumber}${batchId ? `|${batchId}` : ""}`;
  for (const char of rowIdentity) {
    hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  }
  return `${prefixes[kind]}-${date}-${String((hash >>> 0) % 10000).padStart(4, "0")}`;
}

export function allocateGeneratedImportIds(
  rows: readonly ImportRow[],
  mapping: ImportColumnMapping,
  now: number,
  existingIds: ReadonlyMap<string, readonly string[]>,
  batchId?: string,
  unknownKindsAsOther = false,
): ReadonlyMap<number, string> {
  const reserved = new Set(existingIds.keys());
  for (const row of rows) {
    const explicit = readCell(row, mapping.id);
    if (explicit) reserved.add(normalizeInventoryIdentity(explicit));
  }
  const allocated = new Map<number, string>();
  for (const row of rows) {
    if (readCell(row, mapping.id) || validateRow(row, mapping, unknownKindsAsOther).length > 0) continue;
    const name = readCell(row, mapping.name);
    const kind = normalizeKindValue(readCell(row, mapping.kind)) ?? (readCell(row, mapping.plasmidPath) ? "plasmid-stock" : "other");
    const base = generatedInventoryImportId(kind, name, row.rowNumber, now, batchId);
    let id = base;
    // The batch identity is hashed into the short ID. Resolve a real vault
    // collision here; persisted rowIds remain authoritative on resume.
    for (let suffix = 1; reserved.has(normalizeInventoryIdentity(id)); suffix += 1) {
      id = `${base}-${suffix}`;
    }
    reserved.add(normalizeInventoryIdentity(id));
    allocated.set(row.rowNumber, id);
  }
  return allocated;
}

/**
 * Validate a parsed row against the column mapping. Returns an array of
 * per-field errors (empty array = row is acceptable). Does NOT throw.
 *
 * Rules:
 *   - kind: optional; a nonblank value must be one of the 10 enum values.
 *     Blank cells keep the saved kind on updates or default to "other".
 *   - name: required (non-empty after trim).
 *   - status: optional; if present must be one of the 5 enum values.
 *   - amount: optional; if present must parse as a complete finite decimal or
 *     scientific quantity with an optional unit (e.g., "50 uL" or "1e-3 uL").
 *     Active stock must be strictly positive; depleted stock may be zero.
 *   - expiry: optional; must be ISO YYYY-MM-DD if present.
 *   - tags / links: comma- or semicolon-separated lists, no validation.
 */
export function validateRow(row: ImportRow, mapping: ImportColumnMapping, unknownKindsAsOther = false, retained?: InventoryStatus | Partial<InventoryItem>, approvedClearFields: readonly string[] = []): ValidationError[] {
  const saved = typeof retained === "string" ? { status: retained } : retained;
  const retainedStatus = saved?.status;
  const errors: ValidationError[] = [];
  if (!row || typeof row !== "object") {
    return [{ rowNumber: 0, field: "row", message: "row is not an object" }];
  }

  for (const error of row.worksheetErrors ?? []) {
    for (const [field, header] of Object.entries(mapping)) {
      if (header && header === error.header) {
        errors.push({ rowNumber: row.rowNumber, field, message: `Excel cell ${error.address} contains ${error.value}. Correct the workbook or unmap this column.` });
      }
    }
  }
  const name = readCell(row, mapping.name);
  if (!name) {
    errors.push({ rowNumber: row.rowNumber, field: "name", message: "name is required" });
  }

  if (mapping.kind) {
    const kindRaw = readCell(row, mapping.kind);
    if (kindRaw && !normalizeKindValue(kindRaw) && !unknownKindsAsOther) {
      errors.push({
        rowNumber: row.rowNumber,
        field: "kind",
        message: `kind "${kindRaw}" is not one of ${ALL_KINDS.join(", ")}`,
      });
    }
  }

  if (mapping.status) {
    const statusRaw = readCell(row, mapping.status);
    if (statusRaw && !normalizeStatusValue(statusRaw)) {
      errors.push({
        rowNumber: row.rowNumber,
        field: "status",
        message: `status "${statusRaw}" is not one of ${ALL_STATUSES.join(", ")}`,
      });
    }
  }

  if (mapping.amount) {
    const amountRaw = readCell(row, mapping.amount);
    const unitRaw = readCell(row, mapping.unit);
    const resolvedAmount = amountCellWithUnit(amountRaw, unitRaw);
    if (resolvedAmount.conflict) {
      errors.push({
        rowNumber: row.rowNumber,
        field: "unit",
        message: resolvedAmount.conflict,
      });
    }
    if (amountRaw) {
      const unitError = inventoryAmountUnitError(resolvedAmount.value ?? amountRaw);
      if (unitError) errors.push({ rowNumber: row.rowNumber, field: "unit", message: unitError });
      const status = normalizeStatusValue(readCell(row, mapping.status)) ?? retainedStatus ?? "in-stock";
      for (const message of validateInventoryAmount(resolvedAmount.value ?? amountRaw, status)) {
        errors.push({ rowNumber: row.rowNumber, field: "amount", message });
      }
    }
  }

  for (const [field, header, minimum] of [
    ["initialAmount", mapping.initialAmount, "positive"],
    ["reorderThresholdAmount", mapping.reorderThresholdAmount, "non-negative"],
    ["reorderTargetAmount", mapping.reorderTargetAmount, "positive"],
  ] as const) {
    const value = readCell(row, header);
    if (!value) continue;
    const parsed = parseInventoryAmount(value);
    const sign = inventoryAmountSign(value);
    if (!parsed || !Number.isFinite(parsed.value)) {
      errors.push({
        rowNumber: row.rowNumber,
        field,
        message: `${field} "${value}" must be a finite decimal quantity with an optional unit`,
      });
    } else if (minimum === "positive" && sign !== 1) {
      errors.push({
        rowNumber: row.rowNumber,
        field,
        message: `${field} "${value}" must be greater than zero`,
      });
    } else if (minimum === "non-negative" && sign === -1) {
      errors.push({
        rowNumber: row.rowNumber,
        field,
        message: `${field} "${value}" must be non-negative`,
      });
    }
  }

  const wellError = inventoryWellError({ ...saved?.location, well: readCell(row, mapping.well) || saved?.location?.well });
  if (wellError) errors.push({ rowNumber: row.rowNumber, field: "well", message: wellError });

  if (mapping.expiry) {
    const expiryRaw = readCell(row, mapping.expiry);
    if (expiryRaw && !isValidIsoDate(expiryRaw)) {
      errors.push({
        rowNumber: row.rowNumber,
        field: "expiry",
        message: `expiry "${expiryRaw}" is not a valid YYYY-MM-DD date`,
      });
    }
  }

  for (const [field, header] of [
    ["receivedAt", mapping.receivedAt],
    ["openedAt", mapping.openedAt],
  ] as const) {
    const value = readCell(row, header);
    if (value && !isValidIsoDate(value)) {
      errors.push({
        rowNumber: row.rowNumber,
        field,
        message: `${field} "${value}" is not a valid YYYY-MM-DD date`,
      });
    }
  }

  if (mapping.freezeThawCount) {
    const value = readCell(row, mapping.freezeThawCount);
    if (value) {
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 0) {
        errors.push({
          rowNumber: row.rowNumber,
          field: "freezeThawCount",
          message: `freezeThawCount "${value}" must be a non-negative integer`,
        });
      }
    }
  }

  if (mapping.reorderThresholdPercent) {
    const value = readCell(row, mapping.reorderThresholdPercent);
    if (value) {
      const parsed = readImportPercent(value);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
        errors.push({
          rowNumber: row.rowNumber,
          field: "reorderThresholdPercent",
          message: `reorderThresholdPercent "${value}" must be between 0 and 100`,
        });
      }
    }
  }

  // The field-level checks above provide precise CSV diagnostics. Re-run the
  // engine's policy validator for cross-field invariants as well: absolute
  // policy amounts must use the same unit as the current amount, a percent
  // policy needs an initial baseline, and a target cannot undershoot its
  // threshold. Keep only these cross-field messages here so malformed/sign
  // errors are not duplicated from the row-local checks above.
  const policyCandidate: Partial<InventoryItem> = {
    id: readCell(row, mapping.id) || "row",
    name: name || "row",
    kind: normalizeKindValue(readCell(row, mapping.kind)) ?? saved?.kind ?? "other",
    status: normalizeStatusValue(readCell(row, mapping.status)) ?? retainedStatus ?? "in-stock",
    ...inventoryRowPolicy(row, mapping, saved, approvedClearFields),
  };
  const crossFieldPolicyErrors = validateInventoryItem(policyCandidate).errors.filter((message) => (
    message.startsWith("initialAmount is required")
    || message.includes("unit \"") && message.includes("incompatible with")
    || message.startsWith("reorderTargetAmount must be greater than or equal")
  ));
  for (const message of crossFieldPolicyErrors) {
    const field = message.includes("unit \"")
      ? "policy"
      : message.startsWith("initialAmount")
      ? "reorderThresholdPercent"
      : message.startsWith("reorderTargetAmount")
        ? "reorderTargetAmount"
        : "policy";
    if (!errors.some((error) => error.field === field && error.message === message)) {
      errors.push({ rowNumber: row.rowNumber, field, message });
    }
  }

  return errors;
}

function readImportPercent(raw: string): number {
  const value = raw.replace(/\s*%$/, "").trim();
  return value ? Number(value) : NaN;
}

/** Validation of a partial overwrite uses the saved status without turning it into a supplied cell. */
function retainedInventoryRow(row: ImportRow, mapping: ImportColumnMapping, index: InventoryStockIndex, overwrite: boolean): InventoryItem | undefined {
  if (!overwrite) return undefined;
  const paths = index.identities.get(normalizeInventoryIdentity(readCell(row, mapping.id)));
  return paths?.length === 1 ? index.get(paths[0])?.item ?? undefined : undefined;
}

/** Validate the policy that the blank-preserving patch will actually save. */
function inventoryRowPolicy(row: ImportRow, mapping: ImportColumnMapping, retained?: Partial<InventoryItem>, approvedClearFields: readonly string[] = []): Partial<InventoryItem> {
  const policy: Partial<InventoryItem> = {};
  for (const field of ["amount", "initialAmount", "reorderThresholdAmount", "reorderThresholdPercent", "reorderTargetAmount"] as const) {
    const header = mapping[field];
    const raw = readCell(row, header);
    const cleared = !raw && header && Object.prototype.hasOwnProperty.call(row.raw, header) && approvedClearFields.includes(field);
    const value = raw ? field === "reorderThresholdPercent" ? readImportPercent(raw) / 100
      : field === "amount" ? amountCellWithUnit(raw, readCell(row, mapping.unit)).value : raw
      : cleared ? undefined : retained?.[field];
    if (field === "reorderThresholdPercent") policy[field] = value as number | undefined;
    else policy[field] = value as string | undefined;
  }
  return policy;
}

/**
 * Materialise a row into an `InventoryItem`. Returns `null` when the row
 * fails validation (callers should still call `validateRow` first if they
 * want the structured errors). The `now` parameter sets the default
 * createdAt epoch; tests inject a deterministic value.
 *
 * Notes:
 *   - missing ids receive a deterministic identity from kind, name, row and date.
 *   - amount + unit are concatenated (e.g., "50" + "uL" → "50 uL") when
 *     both columns are present; if amount already contains a unit suffix
 *     the unit column is appended only when missing.
 *   - tags + links columns become `tags[]` (links are tagged with
 *     "link:" prefix to keep them inside the existing schema until a
 *     dedicated relationship column lands).
 */
export function rowToInventoryItem(
  row: ImportRow,
  mapping: ImportColumnMapping,
  now: number = Date.now(),
  generatedId?: string,
  unknownKindsAsOther = false,
  retained?: Partial<InventoryItem>,
  approvedClearFields: readonly string[] = [],
): InventoryItem | null {
  if (!row || typeof row !== "object") return null;
  const errors = validateRow(row, mapping, unknownKindsAsOther, retained, approvedClearFields);
  if (errors.length > 0) return null;

  const name = readCell(row, mapping.name);
  if (!name) return null;

  const idRaw = readCell(row, mapping.id);
  const kindRaw = readCell(row, mapping.kind);
  const kind: InventoryItemKind = kindRaw ? (normalizeKindValue(kindRaw) ?? "other") : retained?.kind ?? (readCell(row, mapping.plasmidPath) ? "plasmid-stock" : "other");
  const id = idRaw || generatedId || generatedInventoryImportId(kind, name, row.rowNumber, now);
  if (!id) return null;

  const statusRaw = readCell(row, mapping.status);
  const status: InventoryStatus = statusRaw ? (normalizeStatusValue(statusRaw) ?? "in-stock") : retained?.status ?? "in-stock";

  const location: InventoryLocation = {};
  const freezer = readCell(row, mapping.freezer);
  const shelf = readCell(row, mapping.shelf);
  const box = readCell(row, mapping.box);
  const well = readCell(row, mapping.well);
  const locationNotes = readCell(row, mapping.locationNotes);
  if (freezer) location.freezer = freezer;
  if (shelf) location.shelf = shelf;
  if (box) location.box = box;
  if (well) location.well = well;
  if (locationNotes) location.notes = locationNotes;

  const concentration = readCell(row, mapping.concentration);
  const sequence = readCell(row, mapping.sequence);
  const expiry = readCell(row, mapping.expiry);
  const notes = readCell(row, mapping.notes);
  const vendor = readCell(row, mapping.vendor);
  const catalog = readCell(row, mapping.catalog);
  const lot = readCell(row, mapping.lot);
  const barcode = readCell(row, mapping.barcode);
  const receivedAt = readCell(row, mapping.receivedAt);
  const openedAt = readCell(row, mapping.openedAt);
  const owner = readCell(row, mapping.owner);
  const biosafety = readCell(row, mapping.biosafety);
  const storageTemp = readCell(row, mapping.storageTemp);
  const freezeThawRaw = readCell(row, mapping.freezeThawCount);
  const freezeThawCount = freezeThawRaw ? Number(freezeThawRaw) : undefined;
  const plasmidPath = readCell(row, mapping.plasmidPath);
  const derivativeOf = readCell(row, mapping.derivativeOf);
  const tags = parseListCell(readCell(row, mapping.tags));
  const linkTags = parseListCell(readCell(row, mapping.links)).map((link) => `link:${link}`);
  const allTags = [...tags, ...linkTags];

  const item: InventoryItem = {
  path: "", // resolved by the writer/caller without renaming existing identities
    id,
    name,
    kind,
    status,
    location: splitInventoryLocationPath(location),
    createdAt: now,
  };
  if (concentration) item.concentration = concentration;
  if (sequence) item.sequence = sequence.replace(/\s+/g, "").toUpperCase();
  if (expiry) item.expiry = expiry;
  if (kindRaw && !normalizeKindValue(kindRaw) && unknownKindsAsOther) {
    item.notes = [notes, `Imported kind: ${kindRaw}`].filter(Boolean).join("\n");
  } else if (notes) item.notes = notes;
  if (vendor) item.vendor = vendor;
  if (catalog) item.catalog = catalog;
  if (lot) item.lot = lot;
  if (barcode) item.barcode = barcode;
  if (receivedAt) item.receivedAt = receivedAt;
  if (openedAt) item.openedAt = openedAt;
  if (owner) item.owner = owner;
  if (biosafety) item.biosafety = biosafety;
  if (storageTemp) item.storageTemp = storageTemp;
  if (typeof freezeThawCount === "number" && Number.isFinite(freezeThawCount)) item.freezeThawCount = freezeThawCount;
  if (plasmidPath) item.plasmidPath = plasmidPath;
  if (derivativeOf) item.derivativeOf = derivativeOf;
  if (allTags.length > 0) item.tags = allTags;

  // Defensive — run the engine validator one more time. If it disagrees
  // with us, we fall back to null so callers see an "unmapped failure"
  // surfaced through validateRow.
  Object.assign(item, inventoryRowPolicy(row, mapping, retained, approvedClearFields));
  const validation = validateInventoryItem(item);
  if (!validation.ok) return null;

  return item;
}

// ────────────────────────────────────────────────────────────────────────────
// Bulk import (writes to vault when not dryRun)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Run a full bulk import pipeline. Pure parse → per-row materialise →
 * (optional) vault writes → BulkImportReport.
 *
 * When `options.dryRun !== true`, this requires a vault-shaped `app` with
 * `vault.create` (mock acceptable for tests). When `dryRun` is true, the
 * `app` is unused and may be `undefined`.
 *
 * **Error semantics:** validation failures appear in `report.errors[]`
 * and the row also appears in `skipped[]` with reason
 * "validation-failed". Vault collisions appear only in `skipped[]` (no
 * entry in `errors[]` since the row is otherwise valid). Duplicate ids
 * within the same import appear only in `skipped[]` with reason
 * "duplicate-id-in-import".
 */
export async function bulkImport(
  text: string,
  app: unknown,
  options: BulkImportOptions = {},
  /** Internal reuse by staging and journaled rows of this batch. */
  batch?: { stockIndex: InventoryStockIndex; plasmidReferences?: readonly ImportedPlasmidReference[]; plasmidIndex?: ReturnType<typeof indexImportedPlasmidReferences>; constructCache?: ImportConstructCache; ownershipPlanning?: boolean; ownershipPrepared?: boolean },
): Promise<BulkImportReport> {
  const inputSha256 = stableTextHash(typeof text === "string" ? text : "");
  if (options.approvedInputSha256 !== undefined) {
    const approved = normalizeVaultRevision(options.approvedInputSha256);
    if (!approved || approved !== inputSha256) {
      throw new Error(`Approved inventory import input does not match (expected ${options.approvedInputSha256}, found ${inputSha256}).`);
    }
  }
  const dryRun = options.dryRun === true;
  const teamVault = (app as { vault?: object } | null)?.vault;
  if (!dryRun && teamVault) assertTeamInventoryWriteAllowed(teamVault);
  if (!dryRun) await awaitInventoryStartupRecovery();
  const commitMode = options.commitMode ?? "best-effort";
  const overwrite = options.overwrite === true;
  const folder = normalizeInventoryFolder(options.folder);
  const now = typeof options.now === "number" && Number.isFinite(options.now) ? options.now : Date.now();
  const signal = options.signal;
  // capture the CSV-load timestamp + conflict policy.
  // When `csvLoadedAt` is unset (callers who don't
  // care about race detection), the conflict check degenerates to a no-op
  // and the report's `conflicts` array stays empty.
  const csvLoadedAt = typeof options.csvLoadedAt === "number" && Number.isFinite(options.csvLoadedAt)
    ? options.csvLoadedAt
    : null;
  const onConflict: "skip" | "overwrite" | "merge" = options.onConflict ?? "skip";

  const parsed = autoDetectAndParse(text, options.worksheetErrors);
  const mapping = mergeImportColumnMapping(detectColumnMapping(parsed.headers), options.mapping);
  const mappedHeaders = new Set(Object.values(mapping));
  for (const header of parsed.headers) {
    if (header.trim() && !mappedHeaders.has(header)) parsed.warnings.push(`Column "${header}" is ignored; map it before importing if it contains stock data.`);
  }

  const errors: ValidationError[] = [];
  const created: BulkImportReport["created"] = [];
  const skipped: BulkImportReport["skipped"] = [];
  const conflicts: BulkImportReport["conflicts"] = [];
  const fnWarnings: string[] = [];
  // InventoryIndex uses normalizeInventoryIdentity (trim, slash folding,
  // NFC, en-US case folding). Keep the import boundary on that exact rule so
  // existing `ABC` and imported `abc`, or two Unicode aliases in one batch,
  // cannot bypass duplicate quarantine by spelling alone.
  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();
  const stockIndex = batch?.stockIndex ?? new InventoryStockIndex((app as { metadataCache?: StockMetadataCache } | null)?.metadataCache);
  let stockIndexError: Error | undefined;
  try { if (!(dryRun && batch?.ownershipPlanning)) await refreshInventoryStockIndex((app as BulkImportVault)?.vault ?? {}, stockIndex, undefined, false); }
  catch (error) { stockIndexError = asError(error, "Could not read the stock index."); }
  const skippedStockNotes = describeSkippedStockNotes(stockIndex.unreadableNotes());
  if (skippedStockNotes) parsed.warnings.push(skippedStockNotes);
  const seenBarcodes = new Map<string, string>();
  const ownBarcodes = new Map<string, string>();
  const previousStocks = new Map<string, InventoryItem>();
  const previewStocks = new InventoryStockIndex();
  if (dryRun) for (const [path, entry] of stockIndex) previewStocks.set(path, entry);
  for (const { item } of stockIndex.values()) {
    if (item) previousStocks.set(normalizeInventoryIdentity(item.id), item);
    if (!item?.barcode || !inventoryStockHoldsTube(item)) continue;
    seenBarcodes.set(item.barcode.trim().toLocaleLowerCase(), item.id);
    ownBarcodes.set(normalizeInventoryIdentity(item.id), item.barcode.trim().toLocaleLowerCase());
  }
  // Blank or omitted CSV fields preserve the saved status and barcode on overwrite.
  // A historical barcode on a released stock is data, not a current tube claim.
  const rowBarcodeKey = (item: InventoryItem, row: ImportRow): string | undefined => {
    const previous = overwrite ? previousStocks.get(normalizeInventoryIdentity(item.id)) : undefined;
    const patch = previous ? inventoryImportMutationPatch(item, previous, row, mapping, options.clearFieldsByRow?.[row.rowNumber]) : undefined;
    const status = patch?.status ?? previous?.status ?? item.status;
    const barcode = patch?.barcode === null ? undefined : patch?.barcode ?? previous?.barcode ?? item.barcode;
    return inventoryStockHoldsTube({ status }) ? barcode?.trim().toLocaleLowerCase() : undefined;
  };
  /** The stock holding this barcode, unless it is this row's own stock (which keeps a barcode it already shares). */
  const barcodeHeldByOther = (item: InventoryItem, barcodeKey: string): string | undefined => {
    const owner = seenBarcodes.get(barcodeKey);
    if (!owner || normalizeInventoryIdentity(owner) === normalizeInventoryIdentity(item.id)) return undefined;
    return ownBarcodes.get(normalizeInventoryIdentity(item.id)) === barcodeKey ? undefined : owner;
  };
  const constructCache = batch?.constructCache ?? new Map();
  const plasmidReferences = batch?.plasmidReferences ?? (mapping.plasmidPath && app ? await scanImportPlasmids(app, constructCache) : []);
  const plasmidIndex = batch?.plasmidIndex ?? indexImportedPlasmidReferences(plasmidReferences);
  const batchContext = { stockIndex, plasmidReferences, plasmidIndex, constructCache, ownershipPrepared: batch?.ownershipPrepared ?? false };
  if (!dryRun && options.reviewedPlan) {
    const fresh = await bulkImport(text, app, { ...options, reviewedPlan: undefined, dryRun: true, now, onRowCommitted: undefined, onBacklinkRowsCommitted: undefined });
    const rows = (entries: BulkImportReport["created"]) => entries.map(({ rowNumber, id, path, plannedContentHash }) => ({ rowNumber, id, path, plannedContentHash }));
    const reviewed = options.reviewedPlan.rows.filter(entry => !options.completedRows?.includes(entry.rowNumber));
    const changedConstruct = options.reviewedPlan.constructs.some(before => {
      const current = plasmidIndex.byPath.get(before.path);
      return !current || current.revision !== before.revision || current.id !== before.id || current.identityConflict;
    });
    if (changedConstruct || JSON.stringify(rows(fresh.created)) !== JSON.stringify(reviewed)) {
      throw new Error("Inventory or construct details changed after preview; preview the CSV again before importing.");
    }
    const accepted = new Set(reviewed.map(entry => entry.rowNumber));
    errors.push(...fresh.errors.filter(entry => !accepted.has(entry.rowNumber)));
    skipped.push(...fresh.skipped.filter(entry => !accepted.has(entry.rowNumber)));
  }
  const reviewedRows = options.reviewedPlan ? new Set(options.reviewedPlan.rows.map(entry => entry.rowNumber)) : undefined;
  const inventoryPaths = new Map(inventoryStockIdentityPaths(stockIndex));
  const unreadableIdentities = new Map<string, { path: string; reason: string }>();
  for (const [id, paths] of inventoryPaths) for (const path of paths) {
    const entry = stockIndex.get(path);
    if (entry?.unreadable && !entry.unreadable.ordinary || entry?.claims?.quarantined) {
      unreadableIdentities.set(id, { path, reason: entry?.unreadable?.reason ?? "stock details cannot be read cleanly" });
    }
  }
  const generatedIds = new Map(allocateGeneratedImportIds(parsed.rows, mapping, now, inventoryPaths, options.batchId, options.unknownKindsAsOther));
  for (const [rowNumberText, id] of Object.entries(options.rowIds ?? {})) {
    const rowNumber = Number(rowNumberText);
    if (Number.isInteger(rowNumber) && rowNumber > 0 && id.trim()) generatedIds.set(rowNumber, id);
  }
  const completedRows = new Set(options.completedRows ?? []);
  const completedBacklinkRows = new Set(options.completedBacklinkRows ?? []);
  const nestedBacklinkAdditions: NonNullable<BulkImportReport["backlinkAdditions"]> = [];
  const reviewedConstructs = new Map<string, ImportedPlasmidReference>();
  const importedPlasmidLinks = new Map<string, Map<string, string>>();
  const importedPlasmidLinkRows = new Map<string, Set<number>>();
  const resumedStockTargets = new Map<string, ResumedStockTarget>();
  const rememberPlasmidLink = (item: InventoryItem, rowNumber: number) => {
    if (!item.plasmidPath) return;
    const path = plasmidIndex.resolve(item.plasmidPath).path;
    if (!path) return;
    const ids = importedPlasmidLinks.get(path) ?? new Map<string, string>();
    ids.set(item.id, item.path);
    importedPlasmidLinks.set(path, ids);
    const rowNumbers = importedPlasmidLinkRows.get(path) ?? new Set<number>();
    rowNumbers.add(rowNumber);
    importedPlasmidLinkRows.set(path, rowNumbers);
  };

  // Sanity: must have at least a name column or we can't produce anything
  // useful. Surface this as a top-of-report error so the UI can show it.
  if (!mapping.name) {
    errors.push({
      rowNumber: 0,
      field: "header",
      message: "no name column detected (one of: name, label, title, display name, item, item name)",
    });
  }

  const rows = parsed.rows;
  if ((parsed.duplicateHeaders?.length ?? 0) > 0) {
    const duplicateNames = parsed.duplicateHeaders ?? [];
    const duplicateErrors = duplicateNames.map((header) => ({
      rowNumber: 1,
      field: "header",
      message: `duplicate normalized header "${header}"; rename or remove the ambiguous column before import`,
    }));
    return {
      total: rows.length,
      created: [],
      skipped: [],
      conflicts: [],
      errors: duplicateErrors,
      warnings: [...parsed.warnings, "Inventory import aborted because normalized headers are ambiguous."],
      dryRun,
      commitMode,
      commitStatus: "aborted",
      inputSha256,
    };
  }
  if (!dryRun && commitMode === "atomic") {
    for (const row of rows) {
      if (validateRow(row, mapping, options.unknownKindsAsOther, retainedInventoryRow(row, mapping, stockIndex, overwrite), options.clearFieldsByRow?.[row.rowNumber]).length > 0) continue;
      const item = rowToInventoryItem(row, mapping, now, generatedIds.get(row.rowNumber), options.unknownKindsAsOther, retainedInventoryRow(row, mapping, stockIndex, overwrite), options.clearFieldsByRow?.[row.rowNumber]);
      const barcodeKey = item ? rowBarcodeKey(item, row) : undefined;
      const owner = item && barcodeKey ? barcodeHeldByOther(item, barcodeKey) : undefined;
      if (owner && item) {
        return {
          total: rows.length, created: [], skipped: [{ rowNumber: row.rowNumber, reason: "duplicate-barcode" }],
          conflicts: [], errors: [{ rowNumber: row.rowNumber, field: "barcode", message: `barcode is already used by ${owner}` }],
          warnings: parsed.warnings, dryRun: false, commitMode, commitStatus: "aborted", inputSha256,
        };
      }
    }
  }
  if (!dryRun && commitMode === "atomic" && overwrite && options.requireRevision === true && !signal?.aborted) {
    await preflightBulkImportRevisions(rows, mapping, app, {
      folder,
      now,
      csvLoadedAt,
      onConflict,
      expectedRevision: options.expectedRevision,
      expectedRevisions: options.expectedRevisions,
      unknownKindsAsOther: options.unknownKindsAsOther,
      clearFieldsByRow: options.clearFieldsByRow,
    }, generatedIds, stockIndex);
  }
  if (!dryRun && commitMode === "atomic" && !signal?.aborted) {
    // Reuse the pure stages to stage every row before touching the vault. Any
    // parse/validation/duplicate failure aborts the whole batch up front.
    const staged = await bulkImport(text, app, {
      ...options,
      dryRun: true,
      commitMode: "best-effort",
      now,
      signal: undefined,
    }, batchContext);
    if (staged.errors.length > 0 || staged.skipped.length > 0) {
      return {
        total: rows.length,
        created: [],
        skipped: staged.skipped,
        conflicts: [],
        errors: staged.errors,
        warnings: [
          ...parsed.warnings,
          ...staged.warnings,
          "Atomic inventory batch was not committed because staging found invalid or duplicate rows.",
        ],
        dryRun: false,
        commitMode,
        commitStatus: "aborted",
        inputSha256,
      };
    }
    const stagedVault = (app as BulkImportVault)?.vault;
    if (stagedVault?.getAbstractFileByPath && !overwrite) {
      const collisions = staged.created.filter((entry) => stagedVault.getAbstractFileByPath?.(entry.path));
      if (collisions.length > 0) {
        return {
          total: rows.length,
          created: [],
          skipped: collisions.map((entry) => ({ rowNumber: entry.rowNumber, reason: `id-collision: ${entry.path} already exists` })),
          conflicts: [],
          errors: [],
          warnings: [...parsed.warnings, ...fnWarnings, "Atomic inventory batch was not committed because one or more target paths already exist."],
          dryRun: false,
          commitMode,
          commitStatus: "aborted",
          inputSha256,
        };
      }
    }
  }

  // Atomic imports persist the complete rollback plan before the first note
  // write. The in-memory snapshots remain useful for the immediate report,
  // but the journal is the authority after a renderer crash/restart.
  let atomicContext: AtomicBulkImportContext | null = null;
  if (!dryRun && commitMode === "atomic") {
    try {
      atomicContext = await prepareAtomicBulkImportContext(
        rows,
        mapping,
        app,
        {
          folder,
          now,
          overwrite,
          csvLoadedAt,
          onConflict,
          inputSha256,
          expectedRevision: options.expectedRevision,
          expectedRevisions: options.expectedRevisions,
          expectedBacklinkRevisions: options.expectedBacklinkRevisions,
          requireRevision: options.requireRevision,
          plasmidReferences,
          unknownKindsAsOther: options.unknownKindsAsOther,
          clearFieldsByRow: options.clearFieldsByRow,
          historyActor: options.historyActor,
          transactionsByRow: options.transactionsByRow,
        },
        fnWarnings,
        generatedIds,
        stockIndex,
        plasmidIndex,
      );
    } catch (error) {
      if (!(error instanceof AtomicImportPreflightAbort)) throw error;
      return {
        total: rows.length,
        created: [],
        skipped: error.skipped,
        conflicts: error.conflicts,
        errors: error.errors,
        warnings: [...parsed.warnings, ...fnWarnings, error.message],
        dryRun: false,
        commitMode,
        commitStatus: "aborted",
        inputSha256,
      };
    }
  }
  try {
    if (!dryRun && !signal?.aborted && !stockIndexError) {
      try {
        // One durable intent for every accepted row, before the first stock write. The
        // normal row checks still verify fresh claims and revisions immediately at save.
        const planned = atomicContext ? atomicContext.plans.map(plan => parseInventoryItemSource(plan.content, plan.path)) : [];
        if (!atomicContext) {
          const staged = await bulkImport(text, app, { ...options, dryRun: true, now, reviewedPlan: undefined,
            onRowCommitted: undefined, onBacklinkRowsCommitted: undefined }, { ...batchContext, ownershipPlanning: true });
          const accepted = new Map(staged.created.map(entry => [entry.rowNumber, entry.path]));
          for (const row of rows) {
            const path = accepted.get(row.rowNumber);
            if (!path || completedRows.has(row.rowNumber) || reviewedRows && !reviewedRows.has(row.rowNumber)) continue;
            const item = rowToInventoryItem(row, mapping, now, generatedIds.get(row.rowNumber), options.unknownKindsAsOther,
              retainedInventoryRow(row, mapping, stockIndex, overwrite), options.clearFieldsByRow?.[row.rowNumber]);
            if (!item) continue;
            item.path = path;
            const vault = (app as BulkImportVault)?.vault, existing = vault?.getAbstractFileByPath?.(path);
            let source = stockIndex.get(path)?.source, current = stockIndex.get(path)?.item;
            // Minimal adapters may expose exact-path reads without a vault-wide file list.
            if (!current && existing && vault) {
              try {
                source = await readInventoryVaultText(vault, existing);
                if (source !== null) current = parseInventoryItemSource(source, path);
              } catch { continue; }
            }
            if (source && current) {
              if (normalizeInventoryIdentity(current.id) !== normalizeInventoryIdentity(item.id)) continue;
              const next = mutateInventoryItemMarkdown(source, current,
                inventoryImportMutationPatch(item, current, row, mapping, options.clearFieldsByRow?.[row.rowNumber]),
                { now, preservePlasmidLink: true }).item;
              try { assertInventoryStockClaimsAvailable(next, stockIndex, current); }
              catch { continue; } // Leave the normal row writer to report its precise refusal.
              planned.push(next);
            } else if (!existing) {
              try { assertInventoryStockClaimsAvailable(item, stockIndex); }
              catch { continue; }
              planned.push(item);
            }
          }
        }
        await prepareInventoryStockOwnership((app as BulkImportVault)?.vault ?? {}, planned, batchContext.ownershipPrepared);
        batchContext.ownershipPrepared = true;
      } catch (error) { stockIndexError = asError(error, "Could not read the stock index."); }
    }
    const atomicSnapshots = atomicContext?.snapshots ?? [];
    const atomicCreatedFolders: string[] = [];
    const cancellationReport = async (durableWriteObserved = created.length > 0): Promise<BulkImportReport> => {
      if (atomicContext) {
        await markAtomicBulkImportJournal(atomicContext, "rollback-required", "Atomic inventory batch was cancelled.").catch(() => undefined);
      }
      const recoveryManifest = commitMode === "atomic"
        ? await restoreAtomicInventoryBatch(
          (app as BulkImportVault)?.vault,
          atomicSnapshots,
          atomicCreatedFolders,
          atomicContext?.heldTargetPaths,
          atomicContext?.heldFolderPaths,
          atomicContext?.journal,
        )
        : undefined;
      const atomicRollbackIncomplete = Boolean(recoveryManifest && recoveryManifest.rollbackFailures.length > 0);
      const allBestEffortRowsCommitted = commitMode === "best-effort"
        && new Set([...completedRows, ...created.map((entry) => entry.rowNumber)]).size === rows.length
        && importedPlasmidLinkRows.size === 0
        && errors.length === 0 && skipped.length === 0;
      const commitStatus = commitMode === "atomic"
        ? (atomicRollbackIncomplete ? "partially-rolled-back" : "rolled-back")
        : allBestEffortRowsCommitted
          ? "committed"
          : (created.length > 0 ? "partially-committed" : "aborted");
      if (commitMode === "atomic") created.length = 0;
      if (atomicContext) {
        await markAtomicBulkImportJournal(
          atomicContext,
          atomicRollbackIncomplete ? "needs-review" : "rolled-back",
          atomicRollbackIncomplete ? "Atomic inventory batch rollback was incomplete." : undefined,
        ).catch(() => undefined);
      }
      return {
        total: rows.length,
        created,
        skipped,
        conflicts,
        errors,
        warnings: [
          ...parsed.warnings,
          ...fnWarnings,
          ...(commitMode === "atomic" ? ["Atomic inventory batch was cancelled; rollback was attempted."] : []),
        ],
        dryRun,
        commitMode,
        commitStatus,
        cancellationOutcome: atomicRollbackIncomplete
          ? "commit-state-unknown"
          : durableWriteObserved
            ? (commitMode === "atomic" ? "cancelled-and-rolled-back" : "committed-before-cancellation")
            : "cancelled-before-write",
        inputSha256,
        recoveryManifest,
      };
    };
    for (const row of rows) {
    if (reviewedRows && !reviewedRows.has(row.rowNumber) && !completedRows.has(row.rowNumber)) continue;
    if (completedRows.has(row.rowNumber)) {
      if (completedBacklinkRows.has(row.rowNumber)) continue;
      const rowErrors = validateRow(row, mapping, options.unknownKindsAsOther, retainedInventoryRow(row, mapping, stockIndex, overwrite), options.clearFieldsByRow?.[row.rowNumber]);
      if (rowErrors.length > 0) {
        errors.push(...rowErrors);
        continue;
      }
      const item = rowToInventoryItem(row, mapping, now, generatedIds.get(row.rowNumber), options.unknownKindsAsOther, retainedInventoryRow(row, mapping, stockIndex, overwrite), options.clearFieldsByRow?.[row.rowNumber]);
      if (!item?.plasmidPath) continue;
      const resolved = plasmidIndex.resolve(item.plasmidPath);
      if (resolved.state !== "unique" || !resolved.path) {
        errors.push({ rowNumber: row.rowNumber, field: "plasmid", message: resolved.message ?? `plasmid "${item.plasmidPath}" is ${resolved.state}; use an exact vault path` });
        continue;
      }
      const vault = (app as BulkImportVault)?.vault;
      item.path = options.committedRowPaths?.[row.rowNumber]
        ?? resolveInventoryImportPath(folder, item, inventoryPaths, vault, fnWarnings, row.rowNumber);
      try {
        const file = vault?.getAbstractFileByPath?.(item.path);
        if (!vault || !file || isVaultFolderLike(file)) throw new Error("the saved stock note is missing");
        const source = await readInventoryVaultText(vault, file);
        if (source === null || vault.getAbstractFileByPath?.(item.path) !== file) throw new Error("the saved stock note could not be read");
        const current = parseInventoryItemSource(source, item.path);
        if (normalizeInventoryIdentity(current.id) !== normalizeInventoryIdentity(item.id)) throw new Error("the saved stock note now has a different ID");
        if (!current.plasmidPath || plasmidIndex.resolve(current.plasmidPath).path !== resolved.path) {
          throw new Error("the saved stock note no longer links to the same construct");
        }
        resumedStockTargets.set(item.path, { file, revision: computeVaultRevision(source) });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        errors.push({ rowNumber: row.rowNumber, field: "vault", message: `Cannot resume the backlink for ${item.path}: ${detail}.` });
        continue;
      }
      rememberPlasmidLink(item, row.rowNumber);
      continue;
    }
    // honour abort signal between rows
    if (signal?.aborted) {
      return await cancellationReport();
    }
    const rowErrors = validateRow(row, mapping, options.unknownKindsAsOther, retainedInventoryRow(row, mapping, stockIndex, overwrite), options.clearFieldsByRow?.[row.rowNumber]);
    if (rowErrors.length > 0) {
      errors.push(...rowErrors);
      skipped.push({
        rowNumber: row.rowNumber,
        reason: `validation-failed: ${rowErrors.map((e) => e.field).join(", ")}`,
      });
      continue;
    }

    const item = rowToInventoryItem(row, mapping, now, generatedIds.get(row.rowNumber), options.unknownKindsAsOther, retainedInventoryRow(row, mapping, stockIndex, overwrite), options.clearFieldsByRow?.[row.rowNumber]);
    if (!item) {
      errors.push({
        rowNumber: row.rowNumber,
        field: "row",
        message: "row could not be materialised into an InventoryItem",
      });
      skipped.push({ rowNumber: row.rowNumber, reason: "materialise-failed" });
      continue;
    }
    if (item.plasmidPath && app) {
      const resolved = plasmidIndex.resolve(item.plasmidPath);
      if (resolved.state !== "unique" || !resolved.path) {
        errors.push({ rowNumber: row.rowNumber, field: "plasmid", message: resolved.message ?? `plasmid "${item.plasmidPath}" is ${resolved.state}; use an exact vault path` });
        skipped.push({ rowNumber: row.rowNumber, reason: "plasmid-link-unresolved" });
        continue;
      }
      item.plasmidPath = `[[${resolved.path}]]`;
    }

    const barcodeKey = rowBarcodeKey(item, row);
    if (barcodeKey) {
      const owner = barcodeHeldByOther(item, barcodeKey);
      if (owner) {
        errors.push({ rowNumber: row.rowNumber, field: "barcode", message: `barcode is already used by ${owner}` });
        skipped.push({ rowNumber: row.rowNumber, reason: "duplicate-barcode" });
        continue;
      }
    }

    const identityKey = normalizeInventoryIdentity(item.id);
    const unreadableIdentity = unreadableIdentities.get(identityKey);
    if (unreadableIdentity) {
      errors.push({ rowNumber: row.rowNumber, field: "id", message: `Cannot verify inventory identity for ${unreadableIdentity.path}: ${unreadableIdentity.reason.replace(/\.$/, "")}. Open this note and repair its stock details, then retry.` });
      skipped.push({ rowNumber: row.rowNumber, reason: "unreadable-stock-identity" });
      continue;
    }
    if (seenIds.has(identityKey)) {
      skipped.push({ rowNumber: row.rowNumber, reason: `duplicate-id-in-import: ${item.id}` });
      continue;
    }

    const path = resolveInventoryImportPath(folder, item, inventoryPaths, (app as BulkImportVault)?.vault, fnWarnings, row.rowNumber, seenPaths);
    const pathIdentity = normalizeInventoryIdentity(path);
    if (seenPaths.has(pathIdentity)) {
      skipped.push({ rowNumber: row.rowNumber, reason: `duplicate-target-path-in-import: ${path}` });
      continue;
    }
    const reserveRowClaims = () => {
      seenIds.add(identityKey);
      seenPaths.add(pathIdentity);
      if (barcodeKey) seenBarcodes.set(barcodeKey, item.id);
    };

    item.path = path;
    const markdown = buildInventoryItemMarkdown(item, { preservePlasmidLink: true });
    const atomicPlan = atomicContext?.plansByPath.get(path);
    const writeContent = atomicPlan?.content ?? markdown;
    const plannedContentHash = stableTextHash(writeContent);

    if (dryRun) {
      // The dry run must not promise an overwrite the CAS writer will refuse.
      // Re-check again at commit: a preview does not reserve the stock note.
      if (overwrite) {
        const vault = (app as BulkImportVault)?.vault;
        const existing = vault?.getAbstractFileByPath?.(path);
        try {
          const rawExpected = options.expectedRevisions?.[path] ?? options.expectedRevision;
          const expected = rawExpected === undefined ? undefined : normalizeVaultRevision(rawExpected);
          if ((rawExpected !== undefined && !expected) || (existing && options.requireRevision && !expected)) {
            throw new OperationRevisionRequiredError({ path });
          }
          if (expected) {
            const source = existing && vault ? await readInventoryVaultText(vault, existing) : null;
            const current = source === null ? null : computeVaultRevision(source);
            if (current !== expected) throw new OperationRevisionConflictError({ path }, expected, current);
          }
          if (existing && vault && options.transactionsByRow?.[row.rowNumber]) {
            const source = await readInventoryVaultText(vault, existing);
            if (source === null) throw new Error(`Cannot read ${path}.`);
            const current = parseInventoryItemSource(source, path);
            const next = mutateInventoryItemMarkdown(source, current,
              inventoryImportMutationPatch(item, current, row, mapping, options.clearFieldsByRow?.[row.rowNumber]),
              { now, preservePlasmidLink: true }).item;
            inventoryImportHistory(current, next, options, row.rowNumber, "preview");
          }
        } catch (error) {
          const revisionProblem = error instanceof OperationRevisionRequiredError || error instanceof OperationRevisionConflictError;
          errors.push({ rowNumber: row.rowNumber, field: revisionProblem ? "revision" : "transaction", message: error instanceof Error ? error.message : String(error) });
          skipped.push({ rowNumber: row.rowNumber, reason: revisionProblem ? "revision-check-failed" : "transaction-check-failed" });
          continue;
        }
      }
      // New-stock previews must account for existing notes and earlier accepted rows,
      // using the same ownership check the writer repeats against fresh bytes.
      // Overwrite plans are merged and checked by the atomic update preflight.
      if (!overwrite) {
        if ((app as BulkImportVault)?.vault?.getAbstractFileByPath?.(path)) {
          skipped.push({ rowNumber: row.rowNumber, reason: `id-collision: ${path} already exists` });
          continue;
        }
        try {
          assertInventoryStockClaimsAvailable(item, previewStocks);
          previewStocks.set(path, { file: { path }, stamp: "preview", version: 0, item });
        } catch (error) {
          const message = inventoryImportConflictMessage(error, item.location?.well);
          errors.push({ rowNumber: row.rowNumber, field: error instanceof InventoryStockConflictError ? error.field === "well" ? "duplicate" : error.field : "vault", message });
          skipped.push({ rowNumber: row.rowNumber, reason: "write-failed" });
          continue;
        }
      }
      reserveRowClaims();
      if (item.plasmidPath) {
        const target = plasmidIndex.resolve(item.plasmidPath).path;
        const reference = target ? plasmidIndex.byPath.get(target) : undefined;
        if (reference) reviewedConstructs.set(reference.path, { ...reference });
      }
      created.push({ rowNumber: row.rowNumber, id: item.id, name: item.name, path, contentHash: plannedContentHash, plannedContentHash });
      continue;
    }

    // Live write — single attempt per row, errors land in `errors[]`.
    // Atomic snapshots were captured and journaled before entering this loop;
    // do not re-read them here and accidentally replace a durable baseline
    // with a stale post-race value.
    let atomicSnapshot: (typeof atomicSnapshots)[number] | undefined;
    try {
      if (commitMode === "atomic") {
        const liveVault = (app as BulkImportVault)?.vault;
        // Capture folders before the write attempt so a later failure can
        // clean up only directories created by this batch. The upsert helper
        // repeats its existence check under the same path lease.
        if (liveVault) {
          const createdFolders = await ensureVaultFolderLocked(
            liveVault,
            parentFolder(path),
            (folderPath) => {
              if (!atomicCreatedFolders.includes(folderPath)) atomicCreatedFolders.push(folderPath);
            },
          );
          for (const folderPath of createdFolders) {
            if (!atomicCreatedFolders.includes(folderPath)) atomicCreatedFolders.push(folderPath);
          }
        }
        atomicSnapshot = atomicContext?.snapshotsByPath.get(path);
        if (!atomicSnapshot) throw new Error(`Atomic import plan is missing ${path}.`);
      }
      if (stockIndexError) throw stockIndexError;
      let relationChanged = false;
      let relationExpectedRevision: VaultRevision | undefined;
      const relationTarget = (app as BulkImportVault)?.vault?.getAbstractFileByPath?.(path);
      const relationTargetMtime = readFileMtime(relationTarget);
      const relationConflict = csvLoadedAt !== null && relationTargetMtime !== null
        && relationTargetMtime > csvLoadedAt && onConflict !== "overwrite";
      if (!atomicContext && overwrite && mapping.plasmidPath && relationTarget && !relationConflict
        && (readCell(row, mapping.plasmidPath) || options.clearFieldsByRow?.[row.rowNumber]?.includes("plasmidPath"))) {
        const source = await readInventoryVaultText((app as BulkImportVault).vault!, relationTarget);
        if (source === null) throw new Error(`Cannot read ${path}.`);
        const current = parseInventoryItemSource(source, path);
        const nextLink = item.plasmidPath ?? "";
        const canonical = (link: string) => normalizeInventoryIdentity(plasmidIndex.resolve(link).path ?? link);
        relationChanged = canonical(current.plasmidPath ?? "") !== canonical(nextLink);
        relationExpectedRevision = computeVaultRevision(source);
      }
      if (relationChanged || (!atomicContext && overwrite && relationTarget && !relationConflict && options.historyActor)) {
        // Each best-effort row with history or a link move is its own atomic
        // operation: stock, lot history and backlinks share a rollback plan.
        const quote = (value: string) => `"${value.replace(/"/g, '""')}"`;
        const headers = Object.keys(row.raw);
        const rowText = [headers.map(quote).join(","), headers.map(header => quote(row.raw[header])).join(",")].join("\n");
        const result = await bulkImport(rowText, app, {
          ...options, mapping, commitMode: "atomic", now, approvedInputSha256: undefined, reviewedPlan: undefined, worksheetErrors: undefined,
          rowIds: { 2: item.id }, completedRows: [], completedBacklinkRows: [],
          expectedRevisions: { ...options.expectedRevisions, [path]: options.expectedRevisions?.[path] ?? options.expectedRevision ?? relationExpectedRevision! },
          clearFieldsByRow: { 2: options.clearFieldsByRow?.[row.rowNumber] ?? [] },
          transactionsByRow: options.transactionsByRow?.[row.rowNumber] ? { 2: options.transactionsByRow[row.rowNumber] } : undefined,
          onRowCommitted: entry => options.onRowCommitted?.({ ...entry, rowNumber: row.rowNumber }),
          onBacklinkRowsCommitted: () => options.onBacklinkRowsCommitted?.([row.rowNumber]),
        }, batchContext);
        if (result.created.length) reserveRowClaims();
        created.push(...result.created.map(entry => ({ ...entry, rowNumber: row.rowNumber })));
        errors.push(...result.errors.map(entry => ({ ...entry, rowNumber: row.rowNumber })));
        skipped.push(...result.skipped.map(entry => ({ ...entry, rowNumber: row.rowNumber })));
        conflicts.push(...result.conflicts.map(entry => ({ ...entry, rowNumber: row.rowNumber })));
        fnWarnings.push(...result.warnings);
        nestedBacklinkAdditions.push(...(result.backlinkAdditions ?? []));
        if (result.commitStatus === "partially-rolled-back") {
          return {
            ...result, total: rows.length, created, errors, skipped, conflicts, commitMode, inputSha256,
            warnings: [...parsed.warnings, ...fnWarnings, "Import stopped because construct links need review; remaining rows were not imported."],
          };
        }
        continue;
      }
      const result = await upsertInventoryNote(app, path, writeContent, overwrite, {
        csvLoadedAt,
        onConflict,
        expectedRevision: atomicPlan?.originalRevision
          ?? options.expectedRevisions?.[path]
          ?? options.expectedRevision
          ?? relationExpectedRevision,
        expectedAbsent: atomicPlan?.created,
        writeNow: now,
        requireRevision: options.requireRevision === true,
        heldStockWriteKey: atomicContext !== null,
        heldStockWriteKeys: atomicContext?.heldStockWriteKeys,
        heldTargetPath: atomicContext?.heldTargetPaths.has(path) === true,
        heldIdentityKey: atomicContext?.heldIdentityKeys.has(normalizeInventoryIdentity(item.id)) === true,
        heldFolderPaths: atomicContext?.heldFolderPaths,
        parentFolderPrepared: atomicContext !== null,
        operationWitness: atomicPlan?.witness,
        identityIndex: atomicContext?.identityIndex,
        stockIndex,
        mapping,
        row,
        approvedClearFields: options.clearFieldsByRow?.[row.rowNumber],
        constructCache,
        construct: item.plasmidPath ? plasmidIndex.byPath.get(plasmidIndex.resolve(item.plasmidPath).path ?? "") : undefined,
      }, item);
      if (atomicSnapshot && result.createdFolders) {
        for (const folderPath of result.createdFolders) {
          if (!atomicCreatedFolders.includes(folderPath)) atomicCreatedFolders.push(folderPath);
        }
      }
      if (atomicSnapshot && result.afterRevision) {
        atomicSnapshot.afterRevision = result.afterRevision;
      }
      // A target write is already durable at this point. Cancellation must be
      // observed before any later row or terminal journal transition and must
      // drive rollback rather than letting the final row fall through to a
      // misleading committed outcome.
      if (signal?.aborted && atomicContext
        && result.action !== "skipped" && result.action !== "conflict-skipped") {
        return await cancellationReport(true);
      }
      if (result.action === "skipped") {
        if (atomicContext) {
          throw new Error(`Atomic inventory preflight drifted: ${path} became a collision before write.`);
        }
        if (atomicContext && atomicPlan) {
          await updateAtomicBulkImportJournal(atomicContext, path, "skipped");
        }
        skipped.push({ rowNumber: row.rowNumber, reason: `id-collision: ${path} already exists` });
        continue;
      }
      if (result.action === "conflict-skipped") {
        if (atomicContext) {
          throw new Error(`Atomic inventory preflight drifted: ${path} became a conflict before write.`);
        }
        // file was edited since the CSV was loaded AND the
        // user's conflict policy was "skip". Record both for the report's
        // conflicts surface AND in skipped[] for the legacy summary.
        conflicts.push({
          rowNumber: row.rowNumber,
          id: item.id,
          path,
          fileMtime: result.fileMtime ?? 0,
          csvLoadedAt: csvLoadedAt ?? 0,
          action: "skipped",
        });
        skipped.push({
          rowNumber: row.rowNumber,
          reason: `external-edit-since-csv-load: ${path} was modified after the CSV was loaded`,
        });
        if (atomicContext && atomicPlan) {
          await updateAtomicBulkImportJournal(atomicContext, path, "skipped");
        }
        continue;
      }
      reserveRowClaims();
      if (result.action === "conflict-overwritten") {
        // User explicitly chose "overwrite" despite the foreign edit.
        conflicts.push({
          rowNumber: row.rowNumber,
          id: item.id,
          path,
          fileMtime: result.fileMtime ?? 0,
          csvLoadedAt: csvLoadedAt ?? 0,
          action: "overwritten",
        });
        created.push({
          rowNumber: row.rowNumber,
          id: item.id,
          name: item.name,
          path,
          contentHash: result.afterRevision,
          plannedContentHash,
        });
        options.onRowCommitted?.({ rowNumber: row.rowNumber, id: item.id, name: item.name, path });
        rememberPlasmidLink(item, row.rowNumber);
        if (atomicContext && atomicPlan) {
          await updateAtomicBulkImportJournal(atomicContext, path, "written", result.afterRevision);
        }
        if (signal?.aborted) return await cancellationReport(true);
        continue;
      }
      created.push({
        rowNumber: row.rowNumber,
        id: item.id,
        name: item.name,
        path,
        contentHash: result.afterRevision,
        plannedContentHash,
      });
      options.onRowCommitted?.({ rowNumber: row.rowNumber, id: item.id, name: item.name, path });
      rememberPlasmidLink(item, row.rowNumber);
      if (atomicContext && atomicPlan) {
        await updateAtomicBulkImportJournal(atomicContext, path, "written", result.afterRevision);
      }
      if (signal?.aborted) return await cancellationReport(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push({ rowNumber: row.rowNumber, field: err instanceof InventoryStockConflictError ? err.field === "well" ? "duplicate" : err.field : "vault", message: err instanceof InventoryStockConflictError ? inventoryImportConflictMessage(err, item.location?.well) : `write failed: ${msg}` });
      skipped.push({ rowNumber: row.rowNumber, reason: `write-failed: ${msg}` });
      if (commitMode === "atomic") {
        if (atomicContext) {
          await markAtomicBulkImportJournal(atomicContext, "rollback-required", msg).catch(() => undefined);
        }
        const recoveryManifest = await restoreAtomicInventoryBatch(
          (app as BulkImportVault)?.vault,
          atomicSnapshots,
          atomicCreatedFolders,
          atomicContext?.heldTargetPaths,
          atomicContext?.heldFolderPaths,
          atomicContext?.journal,
        );
        created.length = 0;
        if (atomicContext) {
          await markAtomicBulkImportJournal(
            atomicContext,
            recoveryManifest.rollbackFailures.length > 0 ? "needs-review" : "rolled-back",
            recoveryManifest.rollbackFailures.length > 0
              ? "Atomic inventory batch rollback was incomplete."
              : undefined,
          ).catch(() => undefined);
        }
        warningsForAtomicRollback(
          fnWarnings,
          recoveryManifest.rollbackFailures.length > 0
            ? "Atomic inventory batch rollback was incomplete; inspect recoveryManifest before retrying."
            : "Atomic inventory batch rolled back after a write failure.",
        );
        // Keep the manifest on the final report through the loop-scoped
        // variable below; a later row cannot legally continue an atomic batch.
        return {
          total: rows.length,
          created,
          skipped,
          conflicts,
          errors,
          warnings: [...parsed.warnings, ...fnWarnings],
          dryRun,
          commitMode,
          commitStatus: recoveryManifest.rollbackFailures.length > 0 ? "partially-rolled-back" : "rolled-back",
          inputSha256,
          recoveryManifest,
        };
      }
    }
    }

    if (signal?.aborted) return await cancellationReport();
    let backlinkAdditions: NonNullable<BulkImportReport["backlinkAdditions"]> = [];
    if (atomicContext) {
      try {
        for (const history of atomicContext.history) {
          await ensureVaultFolderLocked(atomicContext.vault, parentFolder(history.path));
          if (atomicContext.vault.getAbstractFileByPath?.(history.path)) throw new Error(`Lot history already exists: ${history.path}.`);
          await atomicContext.vault.create!(history.path, history.markdown);
        }
        backlinkAdditions = await applyAtomicImportedBacklinks(
          atomicContext,
          importedPlasmidLinks,
          importedPlasmidLinkRows,
          (rowNumbers) => {
            options.onBacklinkRowsCommitted?.(rowNumbers);
            for (const rowNumber of rowNumbers) completedBacklinkRows.add(rowNumber);
          },
        );
        await markAtomicBulkImportJournal(atomicContext, "committed");
        for (const plan of atomicContext.backlinkPlans) {
          for (const reference of plasmidReferences) {
            if (reference.path === plan.path && reference.revision === plan.originalRevision) reference.revision = plan.afterRevision;
          }
        }
      } catch (error) {
        // A relationship or final journal write failure leaves a prepared
        // journal. Restore both sides with their recorded revisions.
        const message = error instanceof Error ? error.message : String(error);
        errors.push({ rowNumber: 0, field: "journal", message: `atomic inventory commit failed: ${message}` });
        await markAtomicBulkImportJournal(atomicContext, "rollback-required", message).catch(() => undefined);
        const backlinkFailures = await restoreAtomicImportedBacklinks(atomicContext);
        const recoveryManifest = await restoreAtomicInventoryBatch(
          (app as BulkImportVault)?.vault,
          atomicSnapshots,
          atomicCreatedFolders,
          atomicContext?.heldTargetPaths,
          atomicContext?.heldFolderPaths,
          atomicContext?.journal,
        );
        created.length = 0;
        const incomplete = recoveryManifest.rollbackFailures.length > 0 || backlinkFailures.length > 0;
        await markAtomicBulkImportJournal(
          atomicContext,
          incomplete ? "needs-review" : "rolled-back",
          incomplete ? "Atomic inventory batch rollback was incomplete after relationship commit failure." : message,
        ).catch(() => undefined);
        return {
          total: rows.length,
          created,
          skipped,
          conflicts,
          errors,
          warnings: [...parsed.warnings, ...fnWarnings, "Atomic inventory commit failed; rollback was attempted."],
          dryRun,
          commitMode,
          commitStatus: incomplete ? "partially-rolled-back" : "rolled-back",
          inputSha256,
          recoveryManifest,
        };
      }
      // Once the terminal journal CAS succeeds, rollback would contradict the
      // durable state. A cancellation arriving in that interval is truthfully
      // reported as committed-before-cancellation.
      if (signal?.aborted) {
        return {
          total: rows.length,
          created,
          backlinkAdditions,
          skipped,
          conflicts,
          errors,
          warnings: [...parsed.warnings, ...fnWarnings, "Cancellation arrived after the atomic batch committed."],
          dryRun,
          commitMode,
          commitStatus: "committed",
          cancellationOutcome: "committed-before-cancellation",
          inputSha256,
        };
      }
    } else {
      backlinkAdditions = [...nestedBacklinkAdditions, ...(!dryRun && importedPlasmidLinks.size > 0
        ? await addImportedPlasmidBacklinks(
          app,
          importedPlasmidLinks,
          importedPlasmidLinkRows,
          plasmidIndex.byPath,
          resumedStockTargets,
          fnWarnings,
          (rowNumbers) => {
            options.onBacklinkRowsCommitted?.(rowNumbers);
            for (const rowNumber of rowNumbers) completedBacklinkRows.add(rowNumber);
          },
        )
        : [])];
    }
    const committedStockRows = new Set([...completedRows, ...created.map((entry) => entry.rowNumber)]);
    const pendingBacklinkRows = [...importedPlasmidLinkRows.values()]
      .flatMap((rowNumbers) => [...rowNumbers])
      .filter((rowNumber) => !completedBacklinkRows.has(rowNumber));
    const allRowsCommitted = committedStockRows.size === rows.length;
    const commitStatus = dryRun
      ? "preview"
      : allRowsCommitted && pendingBacklinkRows.length === 0 && errors.length === 0 && skipped.length === 0
        ? "committed"
        : committedStockRows.size > 0 || pendingBacklinkRows.length > 0
          ? "partially-committed"
          : "aborted";
    return {
      total: rows.length,
      created,
      backlinkAdditions,
      skipped,
      conflicts,
      errors,
      warnings: [...parsed.warnings, ...fnWarnings],
      dryRun,
      commitMode,
      commitStatus,
      inputSha256,
      ...(dryRun ? { reviewedPlan: {
        rows: created.map(({ rowNumber, id, path, plannedContentHash }) => ({ rowNumber, id, path, plannedContentHash })),
        constructs: [...reviewedConstructs.values()],
      } } : {}),
    };
  } finally {
    if (atomicContext) stockIndex.pendingFinal = undefined;
    atomicContext?.operationLease.release();
  }
}

/** Capture strong revisions and retain the verified bytes for this call's import planning. */
export async function collectInventoryItemRevisions(app: unknown, stockIndex = new InventoryStockIndex((app as { metadataCache?: StockMetadataCache } | null)?.metadataCache)): Promise<Record<string, VaultRevision>> {
  const revisions: Record<string, VaultRevision> = {};
  const index = await refreshInventoryStockIndex((app as BulkImportVault)?.vault ?? {}, stockIndex);
  const blocked = index.unreadableNotes().filter(note => note.readFailure && !note.ordinary);
  if (blocked.length) throw new Error(`Cannot verify stock revisions. ${describeSkippedStockNotes(blocked)}`);
  for (const [path, { source }] of index) {
    if (typeof source !== "string" || !rawFrontmatterDeclaresInventory(source)) continue;
    Object.defineProperty(revisions, path, { value: computeVaultRevision(source), enumerable: true, configurable: true, writable: true });
  }
  return revisions;
}

type ImportConstructCache = Map<string, { file: unknown; stamp: string; references: ImportedPlasmidReference[] }>;

export async function scanImportPlasmids(app: unknown, cache?: ImportConstructCache): Promise<ImportedPlasmidReference[]> {
  const vault = (app as BulkImportVault)?.vault;
  if (!vault?.getMarkdownFiles) return [];
  const references: ImportedPlasmidReference[] = [];
  for (const file of vault.getMarkdownFiles()) {
    const path = filePathOf(file);
    if (!path || isInventoryReservedNamespacePath(path)) continue;
    const stat = (file as { stat?: { ctime?: number; mtime?: number; size?: number } }).stat;
    const stamp = `${stat?.ctime}:${stat?.mtime}:${stat?.size}:${inventoryStockFileVersion(vault, path)}`;
    const previous = cache?.get(path);
    if (previous && previous.file === file && typeof stat?.mtime === "number" && previous.stamp === stamp) {
      references.push(...previous.references);
      continue;
    }
    const start = references.length;
    // Cache empty results too: stock notes and ordinary notes are most of a large vault.
    const remembered: ImportedPlasmidReference[] = [];
    cache?.set(path, { file, stamp, references: remembered });
    let source: string | null;
    try { source = await readInventoryVaultText(vault, file); }
    catch { cache?.delete(path); continue; }
    if (source === null) { cache?.delete(path); continue; }
    let fm: Record<string, unknown>;
    try { fm = /^\uFEFF?---[ \t]*\r?\n/.test(source) ? parseInventoryFrontmatterMarkdown(source, path) : {}; } catch { continue; }
    const frontmatterIds = [fm.molbio_id, fm["molbio-id"]].filter((id): id is string => typeof id === "string" && !!id.trim()).map(id => id.trim());
    const blocks: Record<string, unknown>[] = [];
    for (const match of source.matchAll(/^\s*```plasmid[^\r\n]*\r?\n([\s\S]*?)\r?\n^\s*```/gim)) {
      try {
        const document = parseDocument(match[1], { version: "1.2", uniqueKeys: true, stringKeys: true, logLevel: "silent" });
        if (document.errors.length > 0) continue;
        const value = document.toJS({ maxAliasCount: 50 }) as Record<string, unknown>;
        if (!value || typeof value !== "object" || Array.isArray(value)) continue;
        if (typeof value.name !== "string" || !value.name.trim()) continue;
        const length = value.length ?? (typeof value.sequence === "string" ? value.sequence.replace(/\s/g, "").length : undefined);
        if (!Number.isSafeInteger(length) || Number(length) <= 0) continue;
        blocks.push(value);
      } catch { /* A malformed block cannot establish a link target. */ }
    }
    if (!blocks.length && !frontmatterIds.length) continue;
    const aliases = fm.aliases ?? fm.alias;
    for (const value of blocks.length ? blocks : [undefined]) {
      const blockId = typeof value?.id === "string" && value.id.trim() ? value.id.trim() : undefined;
      const ids = [...new Set([...frontmatterIds, ...blockId ? [blockId] : []])];
      references.push({
        path, id: frontmatterIds[0] ?? blockId, name: value ? String(value.name) : undefined, valid: !!value,
        aliases: (Array.isArray(aliases) ? aliases : [aliases]).filter((alias): alias is string => typeof alias === "string"),
        claimedIds: ids, identityConflict: ids.length > 1,
        revision: computeVaultRevision(source),
        vaultName: (vault as { getName?: () => string }).getName?.(),
      });
    }
    remembered.push(...references.slice(start));
  }
  return references;
}

const IMPORT_STOCK_KEYS = ["inventory-stocks", "inventoryStocks", "inventory_stocks"] as const;

export function readInventoryStockList(source: string, path = "(plasmid note)"): { key: typeof IMPORT_STOCK_KEYS[number]; ids: string[]; values: string[] } {
  if (!/^\uFEFF?---[ \t]*\r?\n/.test(source)) return { key: "inventory-stocks", ids: [], values: [] };
  const fm = parseInventoryFrontmatterMarkdown(source, path);
  const present = IMPORT_STOCK_KEYS.filter((key) => Object.prototype.hasOwnProperty.call(fm, key));
  if (present.length > 1) throw new Error(`Plasmid note contains conflicting inventory-stock aliases: ${present.join(", ")}.`);
  const key = present[0] ?? "inventory-stocks";
  const raw = fm[key];
  const values = raw == null ? [] : Array.isArray(raw) ? raw : [raw];
  if (values.some((value) => typeof value !== "string")) {
    throw new Error(`${key} must be a string or list of strings.`);
  }
  const seen = new Set<string>();
  const originalValues = values as string[];
  const ids = originalValues.map((value) => inventoryStockIdFromReference(value))
    .filter((id) => {
      const identity = normalizeInventoryIdentity(id);
      if (!identity || seen.has(identity)) return false;
      seen.add(identity);
      return true;
    });
  return { key, ids, values: originalValues };
}

/** Team decisions hold only a plasmid's stock lists. Revisions still hash the complete note.
 * the fence test is the import scanner's (any case, any suffix), and the values are compared as written under
 * each key the import reads, so a kept list the reader would reject still equals itself. No list, null and [] are one value. */
export function canonicalInventoryStockList(path: string, source: string): string | null {
  if (isInventoryReservedNamespacePath(path) || rawFrontmatterDeclaresInventory(source) || !/^\s*```plasmid/im.test(source)) return null;
  try {
    const all = /^\uFEFF?---[ \t]*\r?\n/.test(source) ? parseInventoryFrontmatterMarkdown(source, path) : {};
    return JSON.stringify(["inventory-stocks", "inventoryStocks", "inventory_stocks", "inventory-stock-notes"].map(key => {
      const value = all[key];
      return value == null || Array.isArray(value) && !value.length ? null : value;
    }));
  } catch { return null; }
}

function stockReferenceIdentity(value: string): string {
  const wiki = value.trim().match(/^\[\[([^|#\]]+)(?:[|#][^\]]*)?\]\]$/u);
  if (!wiki) return `id:${normalizeInventoryIdentity(value)}`;
  const target = wiki[1].trim().replace(/\\/g, "/");
  const path = /\.md$/i.test(target) ? target : `${target}.md`;
  return `path:${normalizeInventoryIdentity(path)}`;
}

export function inventoryStockAddition(
  source: string, path: string, linkedItems: ReadonlyMap<string, string>,
): { markdown: string; added: Array<{ plasmidPath: string; itemPath: string; itemId: string }> } {
  const { key, values } = readInventoryStockList(source, path);
  const existing = new Set(values.map(stockReferenceIdentity));
  const added = [...linkedItems].filter(([id, itemPath]) =>
    !existing.has(`id:${normalizeInventoryIdentity(id)}`) && !existing.has(`path:${normalizeInventoryIdentity(itemPath)}`))
    .map(([itemId, itemPath]) => ({ plasmidPath: path, itemPath, itemId }));
  return {
    markdown: added.length > 0
      ? syncInventoryStockNoteLinks(
          mutateInventoryFrontmatterListMarkdown(source, key, [...values, ...added.map((entry) => entry.itemId)], { preserveValues: true }),
          [...values.map(inventoryStockIdFromReference), ...added.map((entry) => entry.itemId)],
          new Map(added.map((entry) => [entry.itemId, entry.itemPath])),
        )
      : source,
    added,
  };
}

export function inventoryStockRemoval(source: string, path: string, items: ReadonlyMap<string, string>): string {
  if (items.size === 0) return source;
  const { key, values } = readInventoryStockList(source, path);
  const identities = new Set([...items].flatMap(([id, itemPath]) => [`id:${normalizeInventoryIdentity(id)}`, `path:${normalizeInventoryIdentity(itemPath)}`]));
  const kept = values.filter(value => !identities.has(stockReferenceIdentity(value)));
  return syncInventoryStockNoteLinks(mutateInventoryFrontmatterListMarkdown(source, key, kept, { preserveValues: true }), kept.map(inventoryStockIdFromReference));
}

async function addImportedPlasmidBacklinks(
  app: unknown,
  links: ReadonlyMap<string, ReadonlyMap<string, string>>,
  rowsByPath: ReadonlyMap<string, ReadonlySet<number>>,
  constructs: ReadonlyMap<string, ImportedPlasmidReference>,
  resumedStocks: ReadonlyMap<string, ResumedStockTarget>,
  warnings: string[],
  onCommitted: (rowNumbers: readonly number[]) => void,
): Promise<NonNullable<BulkImportReport["backlinkAdditions"]>> {
  const additions: NonNullable<BulkImportReport["backlinkAdditions"]> = [];
  const vault = (app as BulkImportVault)?.vault;
  if (!vault?.getAbstractFileByPath || !vault.process) {
    for (const path of links.keys()) warnings.push(`Could not add inventory backlinks to ${path}: vault processing is unavailable.`);
    return additions;
  }
  for (const [path, linkedItems] of links) {
    const revision = constructs.get(path)?.revision;
    const file = vault.getAbstractFileByPath(path);
    if (!file) {
      warnings.push(`Could not add inventory backlinks to missing plasmid ${path}.`);
      continue;
    }
    try {
      const resumedTargets = [...linkedItems.values()].flatMap(stockPath => {
        const target = resumedStocks.get(stockPath);
        return target ? [{ path: stockPath, ...target }] : [];
      });
      for (const target of resumedTargets) {
        const source = await readInventoryVaultText(vault, target.file);
        if (source === null || computeVaultRevision(source) !== target.revision) {
          throw new Error(`Saved stock ${target.path} changed while resuming; review it before adding the backlink.`);
        }
      }
      let added: typeof additions = [];
      await vault.process(file, (source) => {
        const movedStock = resumedTargets.find(target => vault.getAbstractFileByPath?.(target.path) !== target.file);
        if (movedStock) throw new Error(`Saved stock ${movedStock.path} moved or was replaced while resuming.`);
        if (!revision || vault.getAbstractFileByPath?.(path) !== file || computeVaultRevision(source) !== revision) {
          throw new Error(`Construct ${path} changed since it was checked; review the stock link before importing again.`);
        }
        const result = inventoryStockAddition(source, path, linkedItems);
        added = result.added;
        return result.markdown;
      });
      additions.push(...added);
      onCommitted([...(rowsByPath.get(path) ?? [])]);
    } catch (error) {
      warnings.push(`Could not add inventory backlinks to ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return additions;
}

async function applyAtomicImportedBacklinks(
  context: AtomicBulkImportContext,
  links: ReadonlyMap<string, ReadonlyMap<string, string>>,
  rowsByPath: ReadonlyMap<string, ReadonlySet<number>>,
  onCommitted: (rowNumbers: readonly number[]) => void,
): Promise<NonNullable<BulkImportReport["backlinkAdditions"]>> {
  const additions: NonNullable<BulkImportReport["backlinkAdditions"]> = [];
  const vault = context.vault;
  for (const plan of context.backlinkPlans) {
    if (plan.originalRevision === plan.afterRevision) {
      onCommitted([...(rowsByPath.get(plan.path) ?? [])]);
      continue;
    }
    const file = vault.getAbstractFileByPath?.(plan.path);
    if (!file || !vault.process) throw new Error(`Plasmid backlink target disappeared: ${plan.path}.`);
    await vault.process(file, (source) => {
      if (computeVaultRevision(source) !== plan.originalRevision) {
        throw new Error(`Plasmid backlink target changed during import: ${plan.path}.`);
      }
      const removed = new Map<string, string>();
      const desiredLinks = new Map<string, string>();
      for (const stock of context.plans) {
        const next = parseInventoryItemSource(stock.content, stock.path);
        // Only ids recorded in this backlink plan belong to this operation.
        if (!plan.itemIds.includes(next.id)) continue;
        if (next.plasmidPath && resolveImportedPlasmidPath(next.plasmidPath, context.backlinkPlans.map(target => ({ path: target.path }))).path === plan.path) desiredLinks.set(next.id, next.path);
        else removed.set(next.id, next.path);
      }
      const result = inventoryStockAddition(inventoryStockRemoval(source, plan.path, removed), plan.path, desiredLinks);
      if (computeVaultRevision(result.markdown) !== plan.afterRevision) {
        throw new Error(`Plasmid backlink plan changed during import: ${plan.path}.`);
      }
      additions.push(...result.added);
      return result.markdown;
    });
    onCommitted([...(rowsByPath.get(plan.path) ?? [])]);
  }
  return additions;
}

async function restoreAtomicImportedBacklinks(context: AtomicBulkImportContext): Promise<string[]> {
  const failures: string[] = [];
  for (const plan of [...context.backlinkPlans].reverse()) {
    if (plan.originalRevision === plan.afterRevision) continue;
    const file = context.vault.getAbstractFileByPath?.(plan.path);
    if (!file || !context.vault.process) { failures.push(plan.path); continue; }
    try {
      await context.vault.process(file, (source) => {
        const revision = computeVaultRevision(source);
        if (revision === plan.originalRevision) return source;
        if (revision !== plan.afterRevision) throw new Error("Plasmid changed after import.");
        return plan.originalSource;
      });
    } catch { failures.push(plan.path); }
  }
  return failures;
}

/** Remove only links recorded as added by inventory files successfully undone. */
export async function removeImportedPlasmidBacklinks(
  app: unknown,
  additions: ReadonlyArray<NonNullable<BulkImportReport["backlinkAdditions"]>[number]>,
  undonePaths: ReadonlySet<string>,
): Promise<string[]> {
  const warnings: string[] = [];
  const vault = (app as BulkImportVault)?.vault;
  if (!vault?.getAbstractFileByPath || !vault.process) return ["Could not remove inventory backlinks: vault process is unavailable."];
  const byPath = new Map<string, Set<string>>();
  for (const addition of additions) {
    if (!undonePaths.has(addition.itemPath)) continue;
    const ids = byPath.get(addition.plasmidPath) ?? new Set<string>();
    ids.add(`id:${normalizeInventoryIdentity(addition.itemId)}`);
    byPath.set(addition.plasmidPath, ids);
  }
  for (const [path, removeIds] of byPath) {
    const file = vault.getAbstractFileByPath(path);
    if (!file) { warnings.push(`Could not remove inventory backlinks from missing plasmid ${path}.`); continue; }
    try {
      await vault.process(file, (source) => {
        const { key, values } = readInventoryStockList(source, path);
        const identities = values.map(stockReferenceIdentity);
        const kept = values.filter((_, index) => !removeIds.has(identities[index]));
        return kept.length === values.length ? source : syncInventoryStockNoteLinks(
          mutateInventoryFrontmatterListMarkdown(source, key, kept, { preserveValues: true }),
          kept.map(inventoryStockIdFromReference),
        );
      });
    } catch (error) {
      warnings.push(`Could not remove inventory backlinks from ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return warnings;
}

function inventoryImportHistory(
  current: InventoryItem,
  next: InventoryItem,
  options: Pick<BulkImportOptions, "transactionsByRow" | "historyActor" | "now">,
  rowNumber: number,
  idPrefix: string,
): Array<{ transaction: InventoryTransaction; markdown: string }> {
  const explicit = options.transactionsByRow?.[rowNumber];
  if (!explicit) return buildInventoryFormHistory(current, next, idPrefix, new Date(options.now ?? Date.now()).toISOString(), options.historyActor);
  const result = buildInventoryTransaction({ item: current, transaction: { ...explicit, actor: explicit.actor ?? options.historyActor } });
  if (result.commitScope === "multi-note-required") throw new Error("This transaction needs a separate multi-note workflow; bulk import cannot commit its destination notes.");
  for (const key of ["amount", "status", "location", "freezeThawCount"] as const) {
    if (JSON.stringify(result.item[key]) !== JSON.stringify(next[key])) throw new Error(`Transaction ${explicit.id} does not match the imported ${key}; draft and preview again.`);
  }
  return [{ transaction: result.transaction, markdown: buildInventoryTransactionMarkdown(result.transaction, current, next) }];
}

async function prepareAtomicBulkImportContext(
  rows: readonly ImportRow[],
  mapping: ImportColumnMapping,
  app: unknown,
  options: {
    folder: string;
    now: number;
    overwrite: boolean;
    csvLoadedAt: number | null;
    onConflict: "skip" | "overwrite" | "merge";
    inputSha256: VaultRevision;
    expectedRevision?: string;
    expectedRevisions?: Readonly<Record<string, string>>;
    expectedBacklinkRevisions?: BulkImportOptions["expectedBacklinkRevisions"];
    requireRevision?: boolean;
    plasmidReferences: readonly ImportedPlasmidReference[];
    unknownKindsAsOther?: boolean;
    clearFieldsByRow?: Readonly<Record<number, readonly string[]>>;
    historyActor?: string;
    transactionsByRow?: Readonly<Record<number, InventoryTransaction>>;
  },
  warnings: string[],
  generatedIds: ReadonlyMap<number, string>,
  stockIndex: InventoryStockIndex,
  plasmidIndex: ReturnType<typeof indexImportedPlasmidReferences>,
): Promise<AtomicBulkImportContext> {
  const vault = (app as BulkImportVault)?.vault;
  if (!vault?.getAbstractFileByPath || typeof vault.create !== "function" || typeof vault.process !== "function") {
    throw new Error("Atomic inventory import requires vault get/create/process primitives for durable journaling.");
  }
  const inventoryPaths = inventoryStockIdentityPaths(await refreshInventoryStockIndex(vault, stockIndex, undefined, false));
  const candidates: Array<{ rowNumber: number; item: InventoryItem; path: string; row: ImportRow }> = [];
  const plans: AtomicBulkImportPlan[] = [];
  const history: AtomicBulkImportContext["history"] = [];
  const snapshots: AtomicBulkImportContext["snapshots"] = [];
  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();
  for (const row of rows) {
    const rowErrors = validateRow(row, mapping, options.unknownKindsAsOther, retainedInventoryRow(row, mapping, stockIndex, options.overwrite), options.clearFieldsByRow?.[row.rowNumber]);
    if (rowErrors.length > 0) continue;
    const item = rowToInventoryItem(row, mapping, options.now, generatedIds.get(row.rowNumber), options.unknownKindsAsOther, retainedInventoryRow(row, mapping, stockIndex, options.overwrite), options.clearFieldsByRow?.[row.rowNumber]);
    if (!item) continue;
    if (item.plasmidPath) {
      const resolved = plasmidIndex.resolve(item.plasmidPath);
      if (resolved.state !== "unique" || !resolved.path) {
        throw new AtomicImportPreflightAbort(
          `Plasmid "${item.plasmidPath}" is ${resolved.state}; use an exact vault path.`,
          [{ rowNumber: row.rowNumber, reason: "plasmid-link-unresolved" }],
        );
      }
      item.plasmidPath = `[[${resolved.path}]]`;
    }
    const identityKey = normalizeInventoryIdentity(item.id);
    if (seenIds.has(identityKey)) continue;
    seenIds.add(identityKey);
    const path = resolveInventoryImportPath(options.folder, item, inventoryPaths, vault, warnings, row.rowNumber, seenPaths);
    if (seenPaths.has(normalizeInventoryIdentity(path))) continue;
    seenPaths.add(normalizeInventoryIdentity(path));
    item.path = path;
    candidates.push({ rowNumber: row.rowNumber, item, path, row });
  }
  if (candidates.length === 0) {
    throw new Error("Atomic inventory batch has no valid rows to journal.");
  }
  if (candidates.length > MAX_ATOMIC_BULK_IMPORT_TARGETS) {
    throw new AtomicImportPreflightAbort(
      `Atomic inventory batch exceeds the ${MAX_ATOMIC_BULK_IMPORT_TARGETS}-target journal limit; split it into smaller batches.`,
    );
  }

  const operationId = createInventoryOperationId("inventory-bulk-import");
  const journalPath = inventoryOperationJournalPath(operationId);
  const plannedLinks = new Map<string, Map<string, string>>();
  for (const candidate of candidates) {
    if (!candidate.item.plasmidPath) continue;
    const path = plasmidIndex.resolve(candidate.item.plasmidPath).path;
    if (!path) continue;
    const links = plannedLinks.get(path) ?? new Map<string, string>();
    links.set(candidate.item.id, candidate.path);
    plannedLinks.set(path, links);
  }
  // Serialize the complete batch against other atomic imports touching any
  // of the same target paths. The lease is acquired before reading the
  // pre-images, so a queued batch snapshots the winner's terminal state
  // rather than rolling it back later when the post-images happen to match.
  const oldLinkPaths = new Set<string>();
  const stockWriteKeys = new Set(candidates.flatMap(candidate => inventoryStockWriteKeys(candidate.item)));
  const finalStocks = new Map<string, InventoryItem>();
  for (const candidate of candidates) {
    const existing = vault.getAbstractFileByPath(candidate.path);
    if (!existing) { finalStocks.set(normalizeInventoryIdentity(candidate.path), candidate.item); continue; }
    const source = await readInventoryVaultText(vault, existing);
    if (source === null) throw new Error(`Cannot read ${candidate.path}.`);
    const previous = parseInventoryItemSource(source, candidate.path);
    const prospective = mutateInventoryItemMarkdown(source, previous,
      inventoryImportMutationPatch(candidate.item, previous, candidate.row, mapping, options.clearFieldsByRow?.[candidate.rowNumber]),
      { now: options.now, preservePlasmidLink: true }).item;
    finalStocks.set(normalizeInventoryIdentity(candidate.path), prospective);
    for (const key of inventoryStockWriteKeys(prospective)) stockWriteKeys.add(key);
    const old = previous.plasmidPath;
    const relationIntent = mapping.plasmidPath && (candidate.item.plasmidPath || prospective.plasmidPath !== old);
    if (!old || !relationIntent) continue;
    const resolved = plasmidIndex.resolve(old);
    if (resolved.state !== "unique" || !resolved.path) throw new AtomicImportPreflightAbort(`Previous construct "${old}" needs review before relinking.`);
    oldLinkPaths.add(resolved.path);
  }
  const heldTargetPaths = new Set([
    ...candidates.map((candidate) => candidate.path),
    ...plannedLinks.keys(),
    ...oldLinkPaths,
  ]);
  const heldIdentityKeys = new Set(candidates.map((candidate) => normalizeInventoryIdentity(candidate.item.id)));
  // Target and stable-identity leases span the complete batch. Shared folder
  // ancestors do not: holding the journal folder for that
  // lifetime needlessly serialized disjoint batches. Folder creation takes a
  // short ordered lease at the exact creation window instead.
  const heldFolderPaths = new Set<string>();
  const operationLease = await acquireVaultPathLocks(
    vault,
    [
      ...stockWriteKeys,
      vaultPathLockKey(journalPath),
      ...[...heldTargetPaths].map(vaultPathLockKey),
      ...[...heldIdentityKeys].map((identity) => vaultPathLockKey(`Inventory/.identity/${identity}`)),
    ],
  );
  try {
    // Scan/parse the vault once under every candidate identity lease. A
    // per-row duplicate scan would be O(rows × vault notes) and make large atomic
    // imports spend most of their lock lifetime reparsing unchanged Markdown.
    const identityIndex = inventoryStockIdentityPaths(await refreshInventoryStockIndex(vault, stockIndex));
    let aggregatePreimageBytes = 0;
    for (const candidate of candidates) {
      const { item, path, rowNumber, row } = candidate;
    const existing = vault.getAbstractFileByPath(path);
    if (existing && isVaultFolderLike(existing)) {
      throw new Error(`Cannot overwrite folder at inventory note path: ${path}`);
    }
    if (existing && !options.overwrite) {
      throw new AtomicImportPreflightAbort(
        "Atomic inventory batch was not committed because one or more target paths already exist.",
        [{ rowNumber, reason: `id-collision: ${path} already exists` }],
      );
    }
    const originalSource = existing ? await settledInventorySource(vault, path, await readInventoryVaultText(vault, existing)) : null;
    if (existing && originalSource === null) {
      throw new Error(`Cannot read existing atomic import target ${path}; refusing to journal an unverifiable pre-image.`);
    }
    const rawExpectedRevision = options.expectedRevisions?.[path] ?? options.expectedRevision;
    const expectedRevision = rawExpectedRevision === undefined
      ? undefined
      : normalizeVaultRevision(rawExpectedRevision);
    if (rawExpectedRevision !== undefined && !expectedRevision) {
      throw new OperationRevisionRequiredError({ path });
    }
    const originalRevision = originalSource === null ? null : computeVaultRevision(originalSource);
    aggregatePreimageBytes += originalSource === null ? 0 : new TextEncoder().encode(originalSource).byteLength;
    if (aggregatePreimageBytes > MAX_ATOMIC_BULK_PREIMAGE_BYTES) {
      throw new AtomicImportPreflightAbort(
        `Atomic inventory rollback evidence exceeds ${MAX_ATOMIC_BULK_PREIMAGE_BYTES} bytes; split the import into smaller batches.`,
      );
    }
    if (expectedRevision && originalRevision !== expectedRevision) {
      throw new OperationRevisionConflictError({ path }, expectedRevision, originalRevision);
    }
    if (options.requireRevision && existing && !expectedRevision) {
      throw new OperationRevisionRequiredError({ path });
    }
    if (expectedRevision && !existing) {
      throw new OperationRevisionConflictError({ path }, expectedRevision, null);
    }
    assertInventoryIdentityIndex(identityIndex, path, item);
    const currentItem = originalSource === null ? null : parseInventoryItemSource(originalSource, path);
    if (currentItem) {
      const targetItem = currentItem;
      if (normalizeInventoryIdentity(targetItem.id) !== normalizeInventoryIdentity(item.id)) {
        throw new Error(`Inventory target ${path} belongs to stable id ${targetItem.id}, not ${item.id}.`);
      }
    }
    const editedSinceLoad = Boolean(
      existing
      && options.csvLoadedAt !== null
      && readFileMtime(existing) !== null
      && (readFileMtime(existing) as number) > options.csvLoadedAt
      && options.onConflict !== "overwrite",
    );
    if (editedSinceLoad) {
      const fileMtime = readFileMtime(existing) ?? 0;
      throw new AtomicImportPreflightAbort(
        "Atomic inventory batch was not committed because a target changed after the CSV was loaded.",
        [{ rowNumber, reason: `external-edit-since-csv-load: ${path} was modified after the CSV was loaded` }],
        [{
          rowNumber,
          id: item.id,
          path,
          fileMtime,
          csvLoadedAt: options.csvLoadedAt ?? 0,
          action: "skipped",
        }],
      );
    }
    const materializedContent = originalSource === null
      ? buildInventoryItemMarkdown(item, { preservePlasmidLink: true })
      : mutateInventoryItemMarkdown(
        originalSource,
        currentItem as InventoryItem,
        inventoryImportMutationPatch(item, currentItem as InventoryItem, row, mapping, options.clearFieldsByRow?.[rowNumber]),
        { expectedRevision: originalRevision as VaultRevision, now: item.updatedAt ?? options.now, preservePlasmidLink: true },
      ).markdown;
    const witness = operationId;
    const content = stampInventoryOperationWitness(materializedContent, witness);
    const afterRevision = computeVaultRevision(content);
    if (currentItem && options.historyActor) {
      const next = parseInventoryItemSource(content, path);
      const records = inventoryImportHistory(currentItem, next, options, rowNumber, `${operationId}-${rowNumber}`);
      for (const record of records) history.push({ path: `${INVENTORY_TRANSACTIONS_FOLDER}/${operationId}-${rowNumber}-${record.transaction.id}.md`, markdown: record.markdown });
    }
    plans.push({
      rowNumber,
      item,
      path,
      originalSource,
      originalRevision,
      afterRevision,
      created: originalSource === null,
      content,
      witness,
    });
    snapshots.push({
      path,
      file: existing ?? null,
      source: originalSource,
      afterRevision,
      witness,
      itemId: item.id,
    });
    }
    if (plans.length === 0) {
      throw new Error("Atomic inventory batch has no valid rows to journal.");
    }
    // Planning runs before the lease: an intervening edit can change a claim
    // that an omitted CSV cell preserves. Only locked preimages may authorize
    // the batch's final ownership, and every resulting claim must match the plan.
    const lockedFinalStocks = new Map<string, InventoryItem>();
    const claims = (stock: InventoryItem): string[] => inventoryStockHoldsTube(stock) ? inventoryStockWriteKeys(stock).sort() : [];
    for (const plan of plans) {
      const next = parseInventoryItemSource(plan.content, plan.path);
      const planned = finalStocks.get(normalizeInventoryIdentity(plan.path));
      if (!planned || JSON.stringify(claims(next)) !== JSON.stringify(claims(planned))) {
        throw new AtomicImportPreflightAbort(`Stock ownership changed during import; preview ${plan.path} again.`);
      }
      lockedFinalStocks.set(normalizeInventoryIdentity(plan.path), next);
    }
    stockIndex.pendingFinal = new Map([...lockedFinalStocks.values()].map(item => [item.path, item]));
    // External adapters can preserve file stats. Verify possible stocks once more after the
    // locked preimages; the final stock checks reread every candidate, including nonstocks.
    for (const [path, entry] of stockIndex) if (entry.item || entry.unreadable) stockIndex.delete(path);
    // A draft does not reserve a tube: recheck every final claim under the commit lease,
    // before creating a journal or writing stock/history notes.
    for (const plan of plans) {
      const previous = plan.originalSource === null ? null : parseInventoryItemSource(plan.originalSource, plan.path);
      try { await assertInventoryStockAvailable(vault, lockedFinalStocks.get(normalizeInventoryIdentity(plan.path))!, stockIndex, previous); }
      catch (error) {
        const message = inventoryImportConflictMessage(error, lockedFinalStocks.get(normalizeInventoryIdentity(plan.path))?.location?.well);
        throw new AtomicImportPreflightAbort(message, [], [],
          [{ rowNumber: plan.rowNumber, field: error instanceof InventoryStockConflictError ? error.field === "well" ? "duplicate" : error.field : "id", message }]);
      }
    }
  const removals = new Map<string, Map<string, string>>();
  plannedLinks.clear();
  for (const plan of plans) {
    const previous = plan.originalSource === null ? null : parseInventoryItemSource(plan.originalSource, plan.path);
    const next = parseInventoryItemSource(plan.content, plan.path);
    if (!mapping.plasmidPath || (!plan.item.plasmidPath && previous?.plasmidPath === next.plasmidPath)) continue;
    const oldPath = previous?.plasmidPath ? plasmidIndex.resolve(previous.plasmidPath).path : undefined;
    const newPath = next.plasmidPath ? plasmidIndex.resolve(next.plasmidPath).path : undefined;
    if (oldPath && oldPath !== newPath) {
      if (!heldTargetPaths.has(oldPath)) throw new Error(`Previous construct changed during import; review ${plan.path}.`);
      const ids = removals.get(oldPath) ?? new Map<string, string>();
      ids.set(next.id, next.path);
      removals.set(oldPath, ids);
    }
    if (newPath) {
      const links = plannedLinks.get(newPath) ?? new Map<string, string>();
      links.set(next.id, next.path);
      plannedLinks.set(newPath, links);
    }
  }
  const backlinkPlans: InventoryBulkImportBacklinkTarget[] = [];
  for (const path of new Set([...plannedLinks.keys(), ...removals.keys()])) {
    const links = plannedLinks.get(path) ?? new Map<string, string>();
    const file = vault.getAbstractFileByPath(path);
    if (!file || isVaultFolderLike(file)) throw new AtomicImportPreflightAbort(`Plasmid backlink target is missing: ${path}.`);
    const originalSource = await readInventoryVaultText(vault, file);
    if (originalSource === null) throw new AtomicImportPreflightAbort(`Cannot read plasmid backlink target: ${path}.`);
    const originalRevision = computeVaultRevision(originalSource);
    if (options.expectedBacklinkRevisions && options.expectedBacklinkRevisions[path] !== originalRevision) {
      throw new Error(`${path} changed after review. Compare it before sending a new request.`);
    }
    const removed = inventoryStockRemoval(originalSource, path, removals.get(path) ?? new Map());
    const planned = inventoryStockAddition(removed, path, links);
    aggregatePreimageBytes += new TextEncoder().encode(originalSource).byteLength;
    if (aggregatePreimageBytes > MAX_ATOMIC_BULK_PREIMAGE_BYTES) {
      throw new AtomicImportPreflightAbort(`Atomic inventory rollback evidence exceeds ${MAX_ATOMIC_BULK_PREIMAGE_BYTES} bytes; split the import into smaller batches.`);
    }
    backlinkPlans.push({
      path, originalSource, originalRevision,
      afterRevision: computeVaultRevision(planned.markdown),
      itemIds: [...new Set([...links.keys(), ...(removals.get(path)?.keys() ?? [])])],
    });
  }
  const createdAt = new Date().toISOString();
  const journalTargets: InventoryBulkImportJournalTarget[] = plans.map((plan) => ({
    path: plan.path,
    itemId: plan.item.id,
    originalSource: plan.originalSource,
    originalRevision: plan.originalRevision,
    afterRevision: plan.afterRevision,
    created: plan.created,
    witness: plan.witness,
    state: "pending",
  }));
  const targetIndexes = new Map(journalTargets.map((target, index) => [target.path, index] as const));
  const plansByPath = new Map(plans.map((plan) => [plan.path, plan] as const));
  const snapshotsByPath = new Map(snapshots.map((snapshot) => [snapshot.path, snapshot] as const));
  if (history.length > MAX_ATOMIC_BULK_IMPORT_TARGETS) throw new Error("Lot history exceeds the batch limit; split the import into smaller batches.");
  const journal: InventoryOperationJournalRecord = {
    operationId,
    kind: "inventory-bulk-import",
    sourcePath: journalPath,
    expectedRevision: options.inputSha256,
    inputSha256: options.inputSha256,
    bulkCommitMode: "atomic",
    bulkTargets: journalTargets,
    bulkBacklinks: backlinkPlans,
    bulkTransactions: history.map(entry => {
      const metadata = parseInventoryFrontmatterMarkdown(entry.markdown, entry.path);
      return { path: entry.path, itemId: String(metadata["item-id"]), transactionId: String(metadata["transaction-id"]), revision: computeVaultRevision(entry.markdown) };
    }),
    phase: "prepared",
    createdAt,
    updatedAt: createdAt,
  };
    // Folder creation is deliberately after all caller CAS checks and target
    // pre-images. A hostile/slow adapter must not be able to change a target
    // while the operations namespace is prepared and thereby replace the
    // caller's expected revision with a later snapshot.
    await ensureVaultFolderLocked(vault, parentFolder(journalPath));
    await vault.create(journalPath, buildInventoryOperationJournalMarkdown(journal));
    return {
      vault,
      operationId,
      journalPath,
      journal,
      journalRevision: computeVaultRevision(buildInventoryOperationJournalMarkdown(journal)),
      operationLease,
      heldTargetPaths,
      heldIdentityKeys,
      heldStockWriteKeys: stockWriteKeys,
      heldFolderPaths,
      targetIndexes,
      plansByPath,
      snapshotsByPath,
      identityIndex,
      plans,
      backlinkPlans,
      history,
      snapshots,
    };
  } catch (error) {
    stockIndex.pendingFinal = undefined;
    operationLease.release();
    throw error;
  }
}

async function updateAtomicBulkImportJournal(
  context: AtomicBulkImportContext,
  path: string,
  state: InventoryBulkImportJournalTarget["state"],
  afterRevision?: VaultRevision,
): Promise<void> {
  const targetIndex = context.targetIndexes.get(path);
  const targets = context.journal.bulkTargets;
  if (targetIndex === undefined || !targets?.[targetIndex]) {
    throw new Error(`Atomic inventory journal has no target checkpoint for ${path}.`);
  }
  // This array is owned by the in-memory operation context. Mutating one slot
  // is intentional: written-row checkpoints are deferred and therefore must
  // not allocate/copy the complete O(n) target list for every row.
  targets[targetIndex] = {
    ...targets[targetIndex],
    state,
    ...(afterRevision ? { afterRevision } : {}),
  };
  // A journal stores the complete target array in one frontmatter scalar.
  // Rewriting that array after every successful row makes a large import
  // quadratic in both serialization work and vault writes. Written rows are
  // still held in the in-memory plan and are durably checkpointed by the next
  // exceptional/terminal transition; recovery can prove them from their
  // witnessed post-images even while their state remains `pending`. Persist
  // skips immediately because a matching post-image for an intentionally
  // skipped row is otherwise ambiguous during recovery.
  context.journal = { ...context.journal, bulkTargets: targets };
  if (state === "written") return;
  await markAtomicBulkImportJournal(context, "source-updated");
}

async function markAtomicBulkImportJournal(
  context: AtomicBulkImportContext,
  phase: "source-updated" | "rollback-required" | "committed" | "rolled-back" | "needs-review",
  error?: string,
  targetOverride?: InventoryBulkImportJournalTarget[],
): Promise<void> {
  const vault = context.vault;
  const targets = targetOverride ?? context.journal.bulkTargets;
  const next = compactTerminalBulkImportJournal(
    advanceInventoryOperationJournal(context.journal, phase, {
      bulkTargets: targets?.map((target) => ({ ...target })),
      ...(error === undefined ? { error: undefined } : { error }),
    }),
  );
  const journalFile = vault.getAbstractFileByPath?.(context.journalPath);
  if (!journalFile || typeof vault.process !== "function") {
    throw new Error("The import journal cannot be advanced because its file cannot be updated safely.");
  }
  const expectedRevision = context.journalRevision;
  await vault.process(journalFile, (latest) => {
    if (computeVaultRevision(latest) !== expectedRevision) {
      throw new Error("Atomic inventory journal changed during commit; refusing to overwrite newer evidence.");
    }
    return buildInventoryOperationJournalMarkdown(next);
  });
  context.journal = next;
  context.journalRevision = computeVaultRevision(buildInventoryOperationJournalMarkdown(next));
}

function warningsForAtomicRollback(warnings: string[], message: string): void {
  if (!warnings.includes(message)) warnings.push(message);
}

async function restoreAtomicInventoryBatch(
  vault: BulkImportVault["vault"] | undefined,
  snapshots: readonly {
    path: string;
    file: unknown;
    source: string | null;
    afterRevision?: VaultRevision;
    witness: string;
    itemId: string;
  }[],
  createdFolders: readonly string[] = [],
  heldTargetPaths: ReadonlySet<string> = new Set(),
  heldFolderPaths: ReadonlySet<string> = new Set(),
  journal?: InventoryOperationJournalRecord,
): Promise<{
  rolledBackPaths: string[];
  rollbackFailures: Array<{ path: string; message: string }>;
  actions: Array<{
      path: string;
      action: "restored" | "quarantined" | "already-absent" | "already-restored" | "failed";
      originalRevision: VaultRevision | null;
    }>;
  removedFolders: string[];
}> {
  const rolledBackPaths: string[] = [];
  const rollbackFailures: Array<{ path: string; message: string }> = [];
  const actions: Array<{
    path: string;
    action: "restored" | "quarantined" | "already-absent" | "already-restored" | "failed";
    originalRevision: VaultRevision | null;
  }> = [];
  const removedFolders: string[] = [];
  if (!vault) {
    for (const snapshot of snapshots) {
      const message = "Vault adapter unavailable during atomic rollback.";
      rollbackFailures.push({ path: snapshot.path, message });
      actions.push({ path: snapshot.path, action: "failed", originalRevision: snapshot.source === null ? null : computeVaultRevision(snapshot.source) });
    }
    return { rolledBackPaths, rollbackFailures, actions, removedFolders };
  }
  for (let i = snapshots.length - 1; i >= 0; i--) {
    const snapshot = snapshots[i];
    const originalRevision = snapshot.source === null ? null : computeVaultRevision(snapshot.source);
    try {
      const current = vault.getAbstractFileByPath?.(snapshot.path);
      const currentSource = current ? await readInventoryVaultText(vault, current) : null;
      const currentRevision = currentSource === null ? null : computeVaultRevision(currentSource);

      // The durable atomic plan contains every target, including rows that
      // may not have been reached when a later CAS failed. If an untouched
      // target is still exactly its pre-image, it is already restored and
      // must not be mistaken for a rollback failure merely because its
      // journaled post-image was never written.
      const originalMatches = snapshot.source === null
        ? currentSource === null
        : currentRevision === originalRevision;
      if (originalMatches) {
        rolledBackPaths.push(snapshot.path);
        actions.push({ path: snapshot.path, action: "already-restored", originalRevision });
      } else if (!current) {
        if (snapshot.source === null) {
          // The new-file snapshot is already absent; no destructive action is
          // needed. A missing pre-existing file is instead a rollback failure.
          rolledBackPaths.push(snapshot.path);
          actions.push({ path: snapshot.path, action: "already-restored", originalRevision });
        } else {
          const message = "Original inventory file disappeared before rollback; refusing to recreate it automatically.";
          rollbackFailures.push({ path: snapshot.path, message });
          actions.push({ path: snapshot.path, action: "failed", originalRevision });
        }
      } else if (!snapshot.afterRevision || currentRevision !== snapshot.afterRevision) {
        // Never overwrite/delete content that changed after this batch. This
        // is the rollback equivalent of the normal write CAS and preserves a
        // user edit made while a later batch row was failing.
        const message = snapshot.afterRevision
          ? `Rollback refused for ${snapshot.path}: current revision ${currentRevision ?? "missing"} differs from import revision ${snapshot.afterRevision}.`
          : `Rollback refused for ${snapshot.path}: post-write revision was not captured.`;
        rollbackFailures.push({ path: snapshot.path, message });
        actions.push({ path: snapshot.path, action: "failed", originalRevision });
      } else if (snapshot.source !== null && current && typeof vault.process === "function") {
        if (currentRevision === originalRevision) {
          rolledBackPaths.push(snapshot.path);
          actions.push({ path: snapshot.path, action: "already-restored", originalRevision });
        } else {
          // The branch guard above requires process(), so this callback is
          // the only write primitive used for an existing-file restore.
          await vault.process(current, (latest) => {
            const latestRevision = computeVaultRevision(latest);
            if (latestRevision !== snapshot.afterRevision) {
              throw new Error(`Rollback failed for ${snapshot.path}: the file changed during restore.`);
            }
            return snapshot.source as string;
          });
          rolledBackPaths.push(snapshot.path);
          actions.push({ path: snapshot.path, action: "restored", originalRevision });
        }
      } else if (snapshot.source === null && typeof vault.renameIfRevision === "function") {
        // A newly-created file is moved only through an adapter capability
        // whose comparison and rename share one atomic boundary. Vault.process
        // followed by Vault.rename is not sufficient against external editors.
        const lease = await acquireVaultPathLocks(vault, [
          ...(heldTargetPaths.has(snapshot.path) ? [] : [vaultPathLockKey(snapshot.path)]),
          ...(heldFolderPaths.has(INVENTORY_RECOVERY_FOLDER) ? [] : [vaultPathLockKey(INVENTORY_RECOVERY_FOLDER)]),
        ]);
        try {
          await ensureVaultFolder(vault, INVENTORY_RECOVERY_FOLDER);
          const lockedCurrent = vault.getAbstractFileByPath?.(snapshot.path);
          if (!lockedCurrent || isVaultFolderLike(lockedCurrent)) {
            throw new Error(`Rollback quarantine source changed type or disappeared: ${snapshot.path}.`);
          }
          const quarantinePath = findRollbackQuarantinePath(vault, snapshot.path, snapshot.afterRevision);
          // Validate witness/path/stable identity on the bytes whose exact
          // revision the capability compares at its rename boundary.
          const finalFile = vault.getAbstractFileByPath?.(snapshot.path);
          if (!finalFile || isVaultFolderLike(finalFile) || filePathOf(finalFile) !== snapshot.path) {
            throw new Error(`Rollback quarantine source changed path or type: ${snapshot.path}.`);
          }
          const finalSource = await readInventoryVaultText(vault, finalFile);
          if (finalSource === null
            || computeVaultRevision(finalSource) !== snapshot.afterRevision
            || readInventoryOperationWitness(finalSource) !== snapshot.witness) {
            throw new Error(`Rollback quarantine source changed after verification: ${snapshot.path}.`);
          }
          const finalItem = parseInventoryItemMarkdown(finalSource, snapshot.path);
          if (normalizeInventoryIdentity(finalItem.id) !== normalizeInventoryIdentity(snapshot.itemId)) {
            throw new Error(`Rollback quarantine source changed stable identity: ${snapshot.path}.`);
          }
          const renamed = await vault.renameIfRevision(finalFile, quarantinePath, snapshot.afterRevision);
          if (!renamed) {
            throw new Error(`Rollback could not set aside ${snapshot.path}: the note changed before it was renamed.`);
          }
        } finally {
          lease.release();
        }
        rolledBackPaths.push(snapshot.path);
        actions.push({ path: snapshot.path, action: "quarantined", originalRevision });
      } else if (snapshot.source === null) {
        // No atomic delete or recoverable quarantine primitive: leave the file
        // in place and make the batch outcome explicitly partial.
        const message = "This vault cannot safely rename a newly created file; leaving it in place for manual recovery.";
        rollbackFailures.push({ path: snapshot.path, message });
        actions.push({ path: snapshot.path, action: "failed", originalRevision });
      } else {
        const message = "Vault lacks the operation needed to restore this snapshot.";
        rollbackFailures.push({ path: snapshot.path, message });
        actions.push({ path: snapshot.path, action: "failed", originalRevision });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      rollbackFailures.push({ path: snapshot.path, message });
      actions.push({ path: snapshot.path, action: "failed", originalRevision });
    }
  }
  if (journal && rollbackFailures.length === 0) {
    const failures = await retireBulkImportTransactions({
      getAbstractFileByPath: path => vault.getAbstractFileByPath?.(path),
      cachedRead: async file => { const source = await readInventoryVaultText(vault, file); if (source === null) throw new Error("Cannot read lot history."); return source; },
      process: vault.process?.bind(vault),
    }, journal);
    for (const message of failures) rollbackFailures.push({ path: journal.sourcePath, message });
  }
  // Parent directories are part of the atomic import surface only when this
  // batch created them. Remove them from deepest to shallowest, and only while
  // they are still empty. A user or another import may have populated a
  // folder after the write; in that case leave it untouched and do not turn a
  // safe rollback into a destructive recursive cleanup.
  if (typeof vault.delete === "function") {
    const uniqueFolders = [...new Set(createdFolders)]
      .sort((a, b) => b.split("/").length - a.split("/").length || b.localeCompare(a));
    for (const folderPath of uniqueFolders) {
      const lease = await acquireVaultPathLocks(vault, [
        ...(heldFolderPaths.has(folderPath) ? [] : [vaultPathLockKey(folderPath)]),
      ]);
      try {
        const folder = vault.getAbstractFileByPath?.(folderPath);
        if (!folder || !isVaultFolderLike(folder)) continue;
        const children = (folder as { children?: unknown[] }).children;
        if (!Array.isArray(children) || children.length > 0) continue;
        // Roll back only an empty folder created by this import batch.
        await vault.delete(folder);
        removedFolders.push(folderPath);
      } catch (error) {
        // Folder cleanup is non-destructive and best-effort, but it is still
        // part of the reported atomic outcome. Preserve exact recovery
        // evidence instead of silently dropping the cleanup failure.
        rollbackFailures.push({
          path: folderPath,
          message: `Rollback could not remove a created folder: ${error instanceof Error ? error.message : String(error)}`,
        });
      } finally {
        lease.release();
      }
    }
  }
  return { rolledBackPaths, rollbackFailures, actions, removedFolders };
}

function findRollbackQuarantinePath(
  vault: NonNullable<BulkImportVault["vault"]>,
  path: string,
  revision: VaultRevision | undefined,
): string {
  const token = (revision ?? "sha256:unknown").replace(/^sha256:/, "").slice(0, 12);
  const basename = path.slice(path.lastIndexOf("/") + 1);
  const dot = basename.lastIndexOf(".");
  const stem = dot > 0 ? basename.slice(0, dot) : basename;
  const extension = dot > 0 ? basename.slice(dot) : ".md";
  const base = `${INVENTORY_RECOVERY_FOLDER}/${stem}.rollback-${token}`;
  for (let i = 1; i < 10_000; i++) {
    const candidate = `${base}${i === 1 ? "" : `-${i}`}${extension}`;
    if (!vault.getAbstractFileByPath?.(candidate)) return candidate;
  }
  throw new Error(`Unable to allocate a recoverable rollback path for ${path}`);
}

/**
 * Validate all existing overwrite targets before the first row is changed.
 * Per-file `vault.process()` checks still run at commit time, but this pass
 * prevents an ordinary missing/stale token on a later CSV row from leaving a
 * partially imported batch.
 */
async function preflightBulkImportRevisions(
  rows: readonly ImportRow[],
  mapping: ImportColumnMapping,
  app: unknown,
  options: {
    folder: string;
    now: number;
    csvLoadedAt: number | null;
    onConflict: "skip" | "overwrite" | "merge";
    expectedRevision?: string;
    expectedRevisions?: Readonly<Record<string, string>>;
    unknownKindsAsOther?: boolean;
    clearFieldsByRow?: Readonly<Record<number, readonly string[]>>;
  },
  generatedIds: ReadonlyMap<number, string>,
  stockIndex: InventoryStockIndex,
): Promise<void> {
  const vault = (app as BulkImportVault)?.vault;
  if (!vault?.getAbstractFileByPath) return;
  const inventoryPaths = inventoryStockIdentityPaths(await refreshInventoryStockIndex(vault, stockIndex, undefined, false));
  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();

  for (const row of rows) {
    if (validateRow(row, mapping, options.unknownKindsAsOther, retainedInventoryRow(row, mapping, stockIndex, true), options.clearFieldsByRow?.[row.rowNumber]).length > 0) continue;
    const item = rowToInventoryItem(row, mapping, options.now, generatedIds.get(row.rowNumber), options.unknownKindsAsOther, retainedInventoryRow(row, mapping, stockIndex, true), options.clearFieldsByRow?.[row.rowNumber]);
    if (!item) continue;
    const identityKey = normalizeInventoryIdentity(item.id);
    if (seenIds.has(identityKey)) continue;
    seenIds.add(identityKey);
    const path = resolveInventoryImportPath(options.folder, item, inventoryPaths, vault, [], row.rowNumber, seenPaths);
    const pathIdentity = normalizeInventoryIdentity(path);
    if (seenPaths.has(pathIdentity)) continue;
    seenPaths.add(pathIdentity);

    const existing = vault.getAbstractFileByPath(path);
    if (!existing || isVaultFolderLike(existing)) continue;
    const fileMtime = readFileMtime(existing);
    if (
      options.csvLoadedAt !== null
      && fileMtime !== null
      && fileMtime > options.csvLoadedAt
      && options.onConflict !== "overwrite"
    ) {
      continue;
    }

    const rawExpected = options.expectedRevisions?.[path] ?? options.expectedRevision;
    const expected = rawExpected ? normalizeVaultRevision(rawExpected) : undefined;
    if (!expected) throw new OperationRevisionRequiredError({ path });
    const currentSource = await readInventoryVaultText(vault, existing);
    const currentRevision = currentSource == null ? null : computeVaultRevision(currentSource);
    if (currentRevision !== expected) {
      throw new OperationRevisionConflictError({ path }, expected, currentRevision);
    }
  }
}

/**
 * Verify the note being overwritten still owns the requested stable id and
 * that no other active inventory note claims it. The normal UI index performs
 * this quarantine globally; imports must enforce the same boundary instead of
 * constructing a one-candidate index for the target path.
 */
async function assertInventoryTargetIdentity(
  vault: NonNullable<BulkImportVault["vault"]>,
  cleanPath: string,
  desiredItem: InventoryItem,
  targetMayBeMissing = false,
): Promise<void> {
  const target = vault.getAbstractFileByPath?.(cleanPath);
  if (!target && !targetMayBeMissing) {
    throw new Error(`Inventory target ${cleanPath} disappeared or is not a note; refusing identity-unsafe overwrite.`);
  }
  if (target) {
    if (isVaultFolderLike(target)) {
      throw new Error(`Inventory target ${cleanPath} is a folder; refusing identity-unsafe write.`);
    }
    const targetSource = await readInventoryVaultText(vault, target);
    if (targetSource === null) {
      throw new Error(`Inventory target ${cleanPath} could not be read; refusing identity-unsafe overwrite.`);
    }
    const targetItem = parseInventoryItemSource(targetSource, cleanPath);
    if (normalizeInventoryIdentity(targetItem.id) !== normalizeInventoryIdentity(desiredItem.id)) {
      throw new Error(
        `Inventory target ${cleanPath} owns stable id ${targetItem.id}, not requested id ${desiredItem.id}; refusing overwrite.`,
      );
    }
  }

  // Test adapters and legacy callers may not expose a vault-wide markdown
  // scan. They still receive the strong target-path/id check above; the real
  // Obsidian vault does expose getMarkdownFiles(), so production imports also
  // enforce duplicate quarantine across every inventory note.
  const files = vault.getMarkdownFiles?.();
  if (!files) return;
  const duplicatePaths: string[] = [];
  for (const file of files) {
    const candidatePath = filePathOf(file);
    if (!candidatePath || candidatePath === cleanPath || isInventoryReservedNamespacePath(candidatePath)) continue;
    const candidateSource = await readInventoryVaultText(vault, file);
    if (candidateSource === null) continue;
    let frontmatter: Record<string, unknown>;
    try {
      frontmatter = parseInventoryFrontmatterMarkdown(candidateSource, candidatePath);
    } catch (error) {
      // Malformed ordinary notes are outside the inventory identity namespace,
      // but a malformed note that still declares inventory kind cannot be
      // proven not to claim this id. Quarantine that ambiguity fail-closed.
      if (rawFrontmatterDeclaresInventory(candidateSource)) {
        throw new Error(
          `Cannot verify inventory identity for ${candidatePath}; refusing overwrite: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      continue;
    }
    if (!hasInventoryKindFrontmatter(frontmatter["molbio-kind"])) continue;
    let candidateItem: InventoryItem;
    try {
      candidateItem = parseInventoryItemMarkdown(candidateSource, candidatePath);
    } catch (error) {
      throw new Error(
        `Cannot verify inventory identity for ${candidatePath}; refusing overwrite: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (normalizeInventoryIdentity(candidateItem.id) === normalizeInventoryIdentity(desiredItem.id)) duplicatePaths.push(candidatePath);
  }
  if (duplicatePaths.length > 0) {
    throw new Error(
      `Inventory stable id ${desiredItem.id} is duplicated at ${[cleanPath, ...duplicatePaths].join(", ")}; repair quarantine before overwrite.`,
    );
  }
}

function filePathOf(file: unknown): string | undefined {
  if (!file || typeof file !== "object") return undefined;
  const path = (file as { path?: unknown }).path;
  return typeof path === "string" ? normalizeVaultPath(path) : undefined;
}

function hasInventoryKindFrontmatter(value: unknown): boolean {
  if (typeof value === "string") return value.trim().toLowerCase() === "inventory";
  if (Array.isArray(value)) return value.some((entry) => hasInventoryKindFrontmatter(entry));
  return false;
}

function stableTextHash(text: string): VaultRevision {
  // This fingerprint is displayed as evidence that the approved preview is
  // the exact payload committed later. Use the same SHA-256 revision contract
  // as every other vault write; a short non-cryptographic hash is not
  // collision-safe enough for that purpose.
  return computeVaultRevision(text);
}

// ────────────────────────────────────────────────────────────────────────────
// Vault writer (mirrors operations.ts upsertVaultText)
// ────────────────────────────────────────────────────────────────────────────

/**
 * extended return shape that lets the caller distinguish
 * an "id-collision skip" (file existed, overwrite=false) from a
 * "conflict skip" (file existed AND was edited since the CSV was loaded;
 * onConflict="skip"). The conflict variants also carry the file's
 * current `mtime` so the caller can populate the report's `conflicts[]`.
 */
type UpsertResult =
  | { action: "created"; afterRevision?: VaultRevision; createdFolders?: string[] }
  | { action: "updated"; afterRevision?: VaultRevision; createdFolders?: string[] }
  | { action: "skipped"; afterRevision?: VaultRevision; createdFolders?: string[] }
  | { action: "conflict-skipped"; fileMtime: number; afterRevision?: VaultRevision; createdFolders?: string[] }
  | { action: "conflict-overwritten"; fileMtime: number; afterRevision?: VaultRevision; createdFolders?: string[] };

interface UpsertConflictOpts {
  csvLoadedAt: number | null;
  onConflict: "skip" | "overwrite" | "merge";
  expectedRevision?: string;
  /** Atomic imports use this to prove a target remained absent since staging. */
  expectedAbsent?: boolean;
  /** Deterministic timestamp shared by preflight and the eventual writer. */
  writeNow?: number;
  requireRevision?: boolean;
  /** The enclosing atomic batch already owns this target-path lease. */
  heldTargetPath?: boolean;
  /** The enclosing atomic batch already owns this stable-id lease. */
  heldIdentityKey?: boolean;
  heldStockWriteKey?: boolean;
  heldStockWriteKeys?: ReadonlySet<string>;
  stockIndex?: InventoryStockIndex;
  /** Parent-folder keys owned by the enclosing atomic batch. */
  heldFolderPaths?: ReadonlySet<string>;
  /** Caller created/verified the parent under a short folder lease. */
  parentFolderPrepared?: boolean;
  /** Stamp the exact operation identity onto an atomic post-image. */
  operationWitness?: string;
  /** Capture the exact source supplied by Vault.process for atomic rollback. */
  captureExistingSource?: (source: string) => void;
  /** Immutable identity snapshot owned by an enclosing atomic batch. */
  identityIndex?: ReadonlyMap<string, readonly string[]>;
  mapping?: ImportColumnMapping;
  row?: ImportRow;
  approvedClearFields?: readonly string[];
  construct?: ImportedPlasmidReference;
  constructCache?: ImportConstructCache;
}

/** Re-read a reviewed construct at the write boundary; no filename fallback after review. */
async function assertImportConstructCurrent(vault: NonNullable<BulkImportVault["vault"]>, construct?: ImportedPlasmidReference, cache?: ImportConstructCache): Promise<void> {
  if (!construct) return;
  const file = vault.getAbstractFileByPath?.(construct.path);
  const source = file ? await readInventoryVaultText(vault, file) : null;
  if (source === null || !construct.revision || computeVaultRevision(source) !== construct.revision) {
    throw new Error(`Construct ${construct.path} changed after preview; preview the CSV again before importing.`);
  }
  const resolved = resolveImportedPlasmidPath(construct.path, await scanImportPlasmids({ vault }, cache));
  if (resolved.state !== "unique") throw new Error(resolved.message ?? `Construct ${construct.path} changed identity; preview the CSV again before importing.`);
}

async function upsertInventoryNote(
  app: unknown,
  path: string,
  content: string,
  overwrite: boolean,
  conflictOpts: UpsertConflictOpts = { csvLoadedAt: null, onConflict: "skip" },
  desiredItem?: InventoryItem,
): Promise<UpsertResult> {
  const cleanPath = normalizeVaultPath(path);
  if (!cleanPath) throw new Error("path is required");
  const vault = (app as BulkImportVault).vault;
  if (!vault || typeof vault.create !== "function") {
    throw new Error("Vault write APIs are unavailable for this operation");
  }
  // Prepare parent folders under a short shared path lease before taking the
  // file lease. Atomic callers do this explicitly immediately before upsert so
  // disjoint batches do not hold common Inventory ancestors for their lifetime.
  const parent = parentFolder(cleanPath);
  const createdFolders = conflictOpts.parentFolderPrepared
    ? []
    : conflictOpts.heldFolderPaths?.has(parent)
    ? await ensureVaultFolder(vault, parent)
    : await ensureVaultFolderLocked(vault, parent);
  // The lock spans the final existence check, conflict decision, revision
  // read, and modify/create call.  This closes the stat-then-modify
  // window where another in-process writer could replace the target after
  // the mtime check but before the write.
  const lockKeys = conflictOpts.heldTargetPath ? [] : [vaultPathLockKey(cleanPath)];
  if (desiredItem && !conflictOpts.heldIdentityKey) {
    // Serialize imports that claim the same stable identity even when they
    // arrive at different target paths. This makes the vault-wide duplicate
    // check below a useful in-process quarantine boundary.
    lockKeys.push(vaultPathLockKey(`Inventory/.identity/${normalizeInventoryIdentity(desiredItem.id)}`));
  }
  if (desiredItem && !conflictOpts.heldStockWriteKey) {
    let intended = desiredItem;
    const existing = vault.getAbstractFileByPath?.(cleanPath);
    const mtime = readFileMtime(existing);
    const editedSinceLoad = conflictOpts.csvLoadedAt !== null && mtime !== null
      && mtime > conflictOpts.csvLoadedAt && conflictOpts.onConflict !== "overwrite";
    if (existing && overwrite && !editedSinceLoad && !isVaultFolderLike(existing) && typeof vault.process === "function") {
      const source = await readInventoryVaultText(vault, existing);
      if (source === null) throw new Error(`Cannot read ${cleanPath}.`);
      const current = parseInventoryItemSource(source, cleanPath);
      const patch = conflictOpts.mapping && conflictOpts.row
        ? inventoryImportMutationPatch(desiredItem, current, conflictOpts.row, conflictOpts.mapping, conflictOpts.approvedClearFields) : {};
      intended = mutateInventoryItemMarkdown(source, current, patch, { now: conflictOpts.writeNow, preservePlasmidLink: true }).item;
    }
    lockKeys.push(...inventoryStockWriteKeys(intended));
  }
  if (conflictOpts.construct && !conflictOpts.heldTargetPath) lockKeys.push(vaultPathLockKey(conflictOpts.construct.path));
  const heldStockKeys = new Set(conflictOpts.heldStockWriteKeys ?? lockKeys);
  const lease = await acquireVaultPathLocks(vault, lockKeys);
  try {
    // The final shared stock check below verifies IDs, barcodes and wells in one
    // fresh scan after the intended mutation is known; do not scan twice per save.
    const existing = vault.getAbstractFileByPath?.(cleanPath);
    const expected = conflictOpts.expectedRevision
      ? normalizeVaultRevision(conflictOpts.expectedRevision)
      : undefined;
    if (conflictOpts.expectedRevision !== undefined && !expected) {
      throw new OperationRevisionRequiredError({ path: cleanPath });
    }
    if (conflictOpts.expectedAbsent && existing) {
      throw new Error(`Atomic inventory target ${cleanPath} was created after staging; refusing overwrite.`);
    }
    if (existing) {
      if (!overwrite) return { action: "skipped", createdFolders };
      if (isVaultFolderLike(existing)) {
        throw new Error(`Cannot overwrite folder at inventory note path: ${cleanPath}`);
      }
      // even when overwrite is on, refuse to clobber a file
      // that was hand-edited between CSV load and import unless the user
      // explicitly chose `onConflict: "overwrite"`.
      const fileMtime = readFileMtime(existing);
      if (
        conflictOpts.csvLoadedAt !== null
        && fileMtime !== null
        && fileMtime > conflictOpts.csvLoadedAt
        && conflictOpts.onConflict !== "overwrite"
      ) {
        // "skip" (default) or "merge" (not supported → treated as skip).
        return { action: "conflict-skipped", fileMtime, createdFolders };
      }
      if (conflictOpts.requireRevision && !conflictOpts.expectedRevision) {
        throw new OperationRevisionRequiredError({ path: cleanPath });
      }
      // mtime is only a user-facing hint. When the caller supplied a CSV
      // baseline, also capture a strong content revision so an edit that lands
      // after the mtime check but before Vault.process() cannot be clobbered.
      let csvBaselineRevision: VaultRevision | undefined;
      if (conflictOpts.csvLoadedAt !== null) {
        const baselineSource = await readInventoryVaultText(vault, existing);
        if (baselineSource === null) {
          throw new Error(`Cannot safely compare ${cleanPath}: existing source is unreadable.`);
        }
        csvBaselineRevision = computeVaultRevision(baselineSource);
      }
      let afterRevision: VaultRevision | undefined;
      let racedCsvBaseline = false;
      let ownershipRevision: VaultRevision | undefined;
      let originalSource: string | undefined;
      if (typeof vault.process === "function") {
        if (desiredItem && !conflictOpts.identityIndex && !conflictOpts.stockIndex) {
          await assertInventoryTargetIdentity(vault, cleanPath, desiredItem);
        } else if (desiredItem && conflictOpts.identityIndex) {
          assertInventoryIdentityIndex(conflictOpts.identityIndex, cleanPath, desiredItem);
        }
        if (desiredItem) {
          const latest = await settledInventorySource(vault, cleanPath, await readInventoryVaultText(vault, existing));
          if (latest === null) throw new Error(`Cannot read ${cleanPath}.`);
          const current = parseInventoryItemSource(latest, cleanPath);
          if (normalizeInventoryIdentity(current.id) !== normalizeInventoryIdentity(desiredItem.id)) {
            throw new Error(`Inventory target ${cleanPath} owns stable id ${current.id}, not ${desiredItem.id}.`);
          }
          const patch = conflictOpts.mapping && conflictOpts.row
            ? inventoryImportMutationPatch(desiredItem, current, conflictOpts.row, conflictOpts.mapping, conflictOpts.approvedClearFields) : {};
          const prospective = mutateInventoryItemMarkdown(latest, current, patch, { now: conflictOpts.writeNow, preservePlasmidLink: true });
          if (inventoryStockWriteKeys(prospective.item).some(key => !heldStockKeys.has(key))) {
            throw new Error(`Stock ownership changed while waiting to save ${cleanPath}; review and retry.`);
          }
          ownershipRevision = computeVaultRevision(latest);
          await assertInventoryStockAvailable(vault, prospective.item, conflictOpts.stockIndex, current);
          await prepareInventoryStockOwnership(vault, [prospective.item], true);
        }
        // Vault.process() supplies the latest source and commits the callback
        // result atomically.  Keep the revision check inside that callback so
        // an external edit between a separate read and modify cannot be
        // silently overwritten.  The path lease still serializes in-process
        // inventory writers.
        await assertImportConstructCurrent(vault, conflictOpts.construct, conflictOpts.constructCache);
        await vault.process(existing, (currentSource) => {
          originalSource = currentSource;
          conflictOpts.captureExistingSource?.(currentSource);
          const currentRevision = computeVaultRevision(currentSource);
          if (expected && currentRevision !== expected) {
            throw new OperationRevisionConflictError({ path: cleanPath }, expected, currentRevision);
          }
          if (csvBaselineRevision && currentRevision !== csvBaselineRevision) {
            // Return the latest bytes unchanged so Vault.process() commits no
            // destructive write; the result below is surfaced as a regular
            // conflict-skipped row for both default and explicit-overwrite
            // callers. They can retry from the newly observed revision.
            racedCsvBaseline = true;
            afterRevision = currentRevision;
            return currentSource;
          }
          if (ownershipRevision && currentRevision !== ownershipRevision) {
            throw new OperationRevisionConflictError({ path: cleanPath }, ownershipRevision, currentRevision);
          }
          const currentItem = desiredItem ? parseInventoryItemSource(currentSource, cleanPath) : null;
          if (desiredItem && currentItem
            && normalizeInventoryIdentity(currentItem.id) !== normalizeInventoryIdentity(desiredItem.id)) {
            throw new Error(`Inventory target ${cleanPath} owns stable id ${currentItem.id}, not ${desiredItem.id}.`);
          }
          let output = !desiredItem || !currentItem
            ? content
            : mutateInventoryItemMarkdown(
              currentSource,
              currentItem,
              conflictOpts.mapping && conflictOpts.row
                ? inventoryImportMutationPatch(desiredItem, currentItem, conflictOpts.row, conflictOpts.mapping, conflictOpts.approvedClearFields)
                : {},
              { expectedRevision: currentRevision, now: conflictOpts.writeNow ?? desiredItem.updatedAt ?? Date.now(), preservePlasmidLink: true },
              ).markdown;
          if (conflictOpts.operationWitness) {
            output = stampInventoryOperationWitness(output, conflictOpts.operationWitness);
          }
          afterRevision = computeVaultRevision(output);
          return output;
        });
      } else {
        // A separate read followed by modify() cannot protect the complete
        // source from an external writer in the gap before the write.  The
        // inventory import is explicitly CAS-gated; fail closed on adapters
        // without Vault.process() instead of silently replacing user edits.
        throw new Error(`Cannot safely overwrite ${cleanPath}: this vault does not support safe note updates.`);
      }
      try {
        await assertImportConstructCurrent(vault, conflictOpts.construct, conflictOpts.constructCache);
      } catch (error) {
        if (originalSource !== undefined && afterRevision && vault.process) {
          await vault.process(existing, source => {
            if (computeVaultRevision(source) !== afterRevision) throw new Error(`Construct changed while saving ${cleanPath}; review the stock note before retrying.`);
            return originalSource!;
          });
          invalidateInventoryStockIndex(vault, cleanPath);
        }
        throw error;
      }
      if (racedCsvBaseline) {
        return { action: "conflict-skipped", fileMtime: fileMtime ?? 0, afterRevision, createdFolders };
      }
      invalidateInventoryStockIndex(vault, cleanPath);
      return (
        conflictOpts.csvLoadedAt !== null
        && fileMtime !== null
        && fileMtime > conflictOpts.csvLoadedAt
      )
        ? { action: "conflict-overwritten", fileMtime, afterRevision, createdFolders }
        : { action: "updated", afterRevision, createdFolders };
    }
    if (expected) {
      // A revision token proves the caller staged an existing target. If that
      // target was deleted before the locked write, recreating it would
      // resurrect user-deleted data and violate the same CAS contract used by
      // the existing-file branch.
      throw new OperationRevisionConflictError({ path: cleanPath }, expected, null);
    }
    // A missing target is a safe create-only operation even when the bridge
    // enables its global requireRevision policy. A caller-supplied revision,
    // however, proves that the target was expected to exist and is handled as
    // a conflict above. This keeps create-only best-effort imports usable
    // without weakening overwrite CAS.
    if (desiredItem && conflictOpts.identityIndex) {
      assertInventoryIdentityIndex(conflictOpts.identityIndex, cleanPath, desiredItem);
    } else if (desiredItem && !conflictOpts.stockIndex) {
      // The identity lease is already held here. Scan immediately before the
      // create so two in-process imports cannot claim one stable id at
      // different paths and leave both records quarantined afterward.
      await assertInventoryTargetIdentity(vault, cleanPath, desiredItem, true);
    }
    if (desiredItem) {
      await assertInventoryStockAvailable(vault, desiredItem, conflictOpts.stockIndex);
      await prepareInventoryStockOwnership(vault, [desiredItem], true);
    }
    await assertImportConstructCurrent(vault, conflictOpts.construct, conflictOpts.constructCache);
    await vault.create(cleanPath, content);
    try {
      await assertImportConstructCurrent(vault, conflictOpts.construct, conflictOpts.constructCache);
    } catch (error) {
      // An external replacement can land inside create(). Remove only our exact new bytes.
      const created = vault.getAbstractFileByPath?.(cleanPath);
      const source = created ? await readInventoryVaultText(vault, created) : null;
      if (!created || source !== content || !vault.delete) throw new Error(`Construct changed while saving ${cleanPath}; review the stock note before retrying.`);
      await vault.delete(created);
      invalidateInventoryStockIndex(vault, cleanPath);
      throw error;
    }
    invalidateInventoryStockIndex(vault, cleanPath);
    return { action: "created", afterRevision: computeVaultRevision(content), createdFolders };
  } finally {
    lease.release();
  }
}

function assertInventoryIdentityIndex(
  index: ReadonlyMap<string, readonly string[]>,
  targetPath: string,
  desiredItem: InventoryItem,
): void {
  const cleanPath = normalizeVaultPath(targetPath);
  const duplicates = (index.get(normalizeInventoryIdentity(desiredItem.id)) ?? [])
    .filter((path) => normalizeInventoryIdentity(path) !== normalizeInventoryIdentity(cleanPath));
  if (duplicates.length > 0) {
    throw new Error(
      `Inventory stable id ${desiredItem.id} is duplicated at ${[cleanPath, ...duplicates].join(", ")}; repair quarantine before overwrite.`,
    );
  }
}

/** Parse a current note just far enough to feed the canonical mutation helper. */
function parseInventoryItemSource(source: string, path: string): InventoryItem {
  return parseInventoryItemMarkdown(source, path);
}

function inventoryImportMutationPatch(
  item: InventoryItem,
  current: InventoryItem,
  row: ImportRow,
  mapping: ImportColumnMapping,
  approvedClearFields: readonly string[] = [],
): InventoryItemMutationPatch {
  const patch: Record<string, unknown> = {};
  const clearFields = new Set(approvedClearFields);
  const hasMappedCell = (key: keyof ImportColumnMapping): boolean => {
    const header = mapping[key];
    return typeof header === "string" && Object.prototype.hasOwnProperty.call(row.raw, header);
  };
  const setScalar = (mappingKey: keyof ImportColumnMapping, itemKey: keyof InventoryItem): void => {
    if (!hasMappedCell(mappingKey)) return;
    const header = mapping[mappingKey] as string;
    const raw = readCell(row, header);
    if (!raw) {
      if (clearFields.has(String(itemKey)) && current[itemKey] !== undefined && current[itemKey] !== null) {
        patch[itemKey] = null;
      }
      return;
    }
    const next = item[itemKey];
    if (next !== undefined && !Object.is(next, current[itemKey])) patch[itemKey] = next;
  };

  setScalar("name", "name");
  setScalar("kind", "kind");
  setScalar("status", "status");
  for (const [mappingKey, itemKey] of [
    ["amount", "amount"], ["concentration", "concentration"], ["sequence", "sequence"],
    ["expiry", "expiry"], ["notes", "notes"], ["vendor", "vendor"], ["catalog", "catalog"],
    ["lot", "lot"], ["barcode", "barcode"], ["receivedAt", "receivedAt"], ["openedAt", "openedAt"],
    ["owner", "owner"], ["biosafety", "biosafety"], ["storageTemp", "storageTemp"],
    ["freezeThawCount", "freezeThawCount"], ["plasmidPath", "plasmidPath"], ["derivativeOf", "derivativeOf"],
    ["initialAmount", "initialAmount"], ["reorderThresholdAmount", "reorderThresholdAmount"],
    ["reorderThresholdPercent", "reorderThresholdPercent"], ["reorderTargetAmount", "reorderTargetAmount"],
  ] as const) setScalar(mappingKey, itemKey);

  const locationPatch: Record<string, string | null> = {};
  for (const [mappingKey, locationKey] of [
    ["freezer", "freezer"], ["shelf", "shelf"], ["box", "box"], ["well", "well"],
    ["locationNotes", "notes"],
  ] as const) {
    const next = item.location?.[locationKey];
    // A path split out of the freezer cell also fills the shelf, box and well that have no cell of their own.
    if (!hasMappedCell(mappingKey) && next === undefined) continue;
    const raw = hasMappedCell(mappingKey) ? readCell(row, mapping[mappingKey]) : "";
    const clearKey = `location.${locationKey}`;
    if (!raw && next === undefined) {
      if (clearFields.has(clearKey) && current.location?.[locationKey] !== undefined) locationPatch[locationKey] = null;
      continue;
    }
    if (next !== undefined && next !== current.location?.[locationKey]) locationPatch[locationKey] = next;
  }
  if (Object.keys(locationPatch).length > 0) patch.location = locationPatch;

  if (hasMappedCell("tags") || hasMappedCell("links")) {
    const currentTags = current.tags ?? [];
    const currentPlainTags = currentTags.filter((tag) => !tag.startsWith("link:"));
    const currentLinks = currentTags.filter((tag) => tag.startsWith("link:")).map((tag) => tag.slice(5));
    const plainTags = hasMappedCell("tags")
      ? readCell(row, mapping.tags) ? parseListCell(readCell(row, mapping.tags))
        : clearFields.has("tags") ? [] : currentPlainTags
      : currentPlainTags;
    const links = hasMappedCell("links")
      ? readCell(row, mapping.links) ? parseListCell(readCell(row, mapping.links))
        : clearFields.has("links") ? [] : currentLinks
      : currentLinks;
    const nextTags = [...plainTags, ...links.map((link) => `link:${link}`)];
    if (nextTags.length !== currentTags.length || nextTags.some((tag, index) => tag !== currentTags[index])) {
      patch.tags = nextTags.length > 0 ? nextTags : null;
    }
  }
  return patch;
}

async function readInventoryVaultText(
  vault: NonNullable<BulkImportVault["vault"]>,
  file: unknown,
): Promise<string | null> {
  if (typeof vault.read === "function") return vault.read(file);
  if (typeof vault.cachedRead === "function") return vault.cachedRead(file);
  const body = file && typeof file === "object" ? (file as { body?: unknown }).body : undefined;
  return typeof body === "string" ? body : null;
}

/**
 * best-effort read of an existing vault entry's mtime.
 * Returns null when the shape doesn't carry one (test doubles, folder
 * entries, etc.) so the conflict check degrades to a no-op rather than
 * throwing.
 */
function readFileMtime(existing: unknown): number | null {
  if (!existing || typeof existing !== "object") return null;
  const stat = (existing as { stat?: { mtime?: unknown } }).stat;
  if (!stat || typeof stat !== "object") return null;
  return typeof stat.mtime === "number" && Number.isFinite(stat.mtime) ? stat.mtime : null;
}

async function ensureVaultFolder(
  vault: NonNullable<BulkImportVault["vault"]>,
  folder: string,
  onCreated?: (path: string) => void,
): Promise<string[]> {
  if (!folder || typeof vault.createFolder !== "function") return [];
  const created: string[] = [];
  const parts = folder.split("/").filter(Boolean);
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    const existing = vault.getAbstractFileByPath?.(current);
    if (!existing) {
      await vault.createFolder(current);
      created.push(current);
      onCreated?.(current);
    } else if (!isVaultFolderLike(existing)) {
      throw new Error(`${current} exists but is not a folder`);
    }
  }
  return created;
}

async function ensureVaultFolderLocked(
  vault: NonNullable<BulkImportVault["vault"]>,
  folder: string,
  onCreated?: (path: string) => void,
): Promise<string[]> {
  if (!folder || typeof vault.createFolder !== "function") return [];
  const parts = folder.split("/").filter(Boolean);
  const paths: string[] = [];
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    paths.push(current);
  }
  const lease = await acquireVaultPathLocks(vault, paths.map(vaultPathLockKey));
  try {
    return await ensureVaultFolder(vault, folder, onCreated);
  } finally {
    lease.release();
  }
}

function isVaultFolderLike(entry: unknown): boolean {
  return Boolean(
    entry
      && typeof entry === "object"
      && Array.isArray((entry as { children?: unknown }).children),
  );
}

export function normalizeInventoryFolder(folder: unknown): string {
  const clean = normalizeSafeVaultPath(typeof folder === "string" ? folder : "Inventory") || "Inventory";
  if (clean !== "Inventory" && !clean.startsWith("Inventory/")) {
    throw new Error('Inventory bulk import folder must be "Inventory" or a subfolder of "Inventory".');
  }
  if (isInventoryReservedNamespacePath(clean)) {
    throw new Error(
      `Inventory bulk import folder cannot use reserved recovery or operation-journal namespaces (${INVENTORY_RECOVERY_FOLDER}, ${INVENTORY_OPERATIONS_FOLDER}, or ${INVENTORY_TRANSACTIONS_FOLDER}).`,
    );
  }
  assertVaultOutputPath(clean, "Inventory bulk import folder");
  return clean;
}

function normalizeVaultPath(path: string): string {
  return normalizeSafeVaultPath(path);
}

function normalizeSafeVaultPath(path: string): string {
  const raw = path.trim().replace(/\\/g, "/");
  if (!raw) return "";
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw) || /[\u0000-\u001F\u007F]/.test(raw)) {
    throw new Error("path must be a safe vault-relative path");
  }
  const clean = raw.replace(/\/{2,}/g, "/");
  const segments = clean.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error("path must not contain empty, . or .. segments");
  }
  return clean;
}

function parentFolder(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash > 0 ? path.slice(0, slash) : "";
}

/**
 * Canonical inventory filename stem shared by preview and writer surfaces.
 * The result is deterministic across platforms: NFC + invisible-character
 * stripping, path-hostile replacement, Windows trailing-dot/device-name
 * guards, and a bounded stem length. The stable id remains in frontmatter;
 * truncation affects only the vault path.
 */
export function canonicalInventoryFileName(value: string, warnSink?: string[], rowNumber?: number): string {
  // NFC normalise so combining sequences don't produce unexpected path bytes.
  value = value.normalize("NFC");
  // Strip zero-width + bidi format characters: they produce visually
  // identical filenames that are byte-distinct.
  const before = value.length;
  value = value.replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g, "");
  if (value.length !== before && warnSink && rowNumber !== undefined) {
    warnSink.push("Row " + rowNumber + ": 1 or more invisible characters removed from id");
  }
  // Replace path-hostile characters with underscore. Mirrors operations.ts
  // safeVaultFileName but inlined to keep this engine free of operations.ts
  // imports (avoids circular module dep risk).
  let safe = value
    .replace(/[\\/:*?"<>|#^[\]\u0000-\u001F\u007F]+/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  // Windows-compatible vault paths: trim terminal dots/spaces and avoid
  // device names even when the import originated on macOS/Linux.
  safe = safe.replace(/[ .]+$/g, "");
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.[^.]*)?$/i.test(safe)) safe = `_${safe}`;
  // Keep generated paths comfortably below common filesystem limits while
  // retaining deterministic identity. The stable id remains in frontmatter.
  if (safe.length > 120) safe = safe.slice(0, 120).replace(/[ .]+$/g, "");
  return safe || "inventory-item";
}

/** Resolve the exact canonical vault path used by the bulk-import writer. */
export function canonicalInventoryItemPath(
  folder: unknown,
  id: string,
  warnSink?: string[],
  rowNumber?: number,
  name?: string,
): string {
  const identity = canonicalInventoryFileName(id, warnSink, rowNumber);
  const title = name?.trim() ? truncateInventoryFileName(canonicalInventoryFileName(name), 120) : identity;
  return `${normalizeInventoryFolder(folder)}/${title}.md`;
}

/** Keep existing stable identities at their current paths, including legacy ID filenames. */
export async function collectInventoryItemPaths(
  vault: BulkImportVault["vault"],
): Promise<ReadonlyMap<string, readonly string[]>> {
  const paths = new Map<string, string[]>();
  if (!vault?.getMarkdownFiles) return paths;
  for (const file of vault.getMarkdownFiles()) {
    const path = filePathOf(file);
    if (!path || isInventoryReservedNamespacePath(path)) continue;
    const source = await readInventoryVaultText(vault, file);
    if (source === null) continue;
    try {
      const fm = parseInventoryFrontmatterMarkdown(source, path);
      if (!hasInventoryKindFrontmatter(fm["molbio-kind"])) continue;
      const item = parseInventoryItemMarkdown(source, path);
      const key = normalizeInventoryIdentity(item.id);
      paths.set(key, [...(paths.get(key) ?? []), path]);
    } catch {
      // Identity validation at the write boundary still rejects malformed notes.
    }
  }
  return paths;
}

export function resolveInventoryImportPath(
  folder: unknown,
  item: InventoryItem,
  paths: ReadonlyMap<string, readonly string[]>,
  vault: { getAbstractFileByPath?: (path: string) => unknown; getMarkdownFiles?: () => ReadonlyArray<unknown> } | undefined,
  warnings: string[],
  rowNumber: number,
  reservedPaths: ReadonlySet<string> = new Set(),
): string {
  const existing = paths.get(normalizeInventoryIdentity(item.id)) ?? [];
  if (existing.length === 1) return existing[0];
  const legacy = canonicalInventoryItemPath(folder, item.id, warnings, rowNumber);
  // Modern vaults have already proved existing ID ownership in `paths`.
  // The fallback is for older bridge shims without a file listing.
  if (!vault?.getMarkdownFiles && vault?.getAbstractFileByPath?.(legacy)) return legacy;
  const named = canonicalInventoryItemPath(folder, item.id, warnings, rowNumber, item.name);
  if (!vault?.getAbstractFileByPath?.(named)
    && !reservedPaths.has(normalizeInventoryIdentity(named))
    && !vaultHasOtherNoteWithLinkName(vault, named)) return named;
  const stem = named.replace(/\.md$/i, "");
  const suffix = truncateInventoryFileName(canonicalInventoryFileName(item.id), 30);
  let candidate = `${stem} — ${suffix}.md`;
  for (let number = 2; vault?.getAbstractFileByPath?.(candidate) || reservedPaths.has(normalizeInventoryIdentity(candidate)); number++) {
    candidate = `${stem} — ${suffix}-${number}.md`;
  }
  return candidate;
}

/**
 * Obsidian resolves a bare [[name]] link or ![[name]] embed by file name, ignoring case, in any folder. A new
 * stock note that shares its name with an existing note (a stock called "pUC19" next to the plasmid pUC19)
 * would take over that note's bare links and embeds, so such a stock is named with its ID instead.
 */
function vaultHasOtherNoteWithLinkName(
  vault: { getMarkdownFiles?: () => ReadonlyArray<unknown> } | undefined,
  candidatePath: string,
): boolean {
  const files = vault?.getMarkdownFiles?.();
  if (!files) return false;
  const wanted = inventoryLinkNameKey(candidatePath);
  // One pass over the listing per row. A name length that differs rules a note out without building its key,
  // which keeps the pass cheap in a vault of thousands of notes (names with non-ASCII letters skip the shortcut).
  const asciiLength = /[^\x00-\x7f]/.test(wanted) ? -1 : wanted.length;
  const own = candidatePath.toLowerCase();
  for (const file of files) {
    const path = file && typeof file === "object" ? (file as { path?: unknown }).path : undefined;
    if (typeof path !== "string") continue;
    if (asciiLength >= 0 && inventoryLinkNameLength(path) !== asciiLength) continue;
    if (inventoryLinkNameKey(path) !== wanted) continue;
    if (path.toLowerCase() !== own) return true;
  }
  return false;
}

/** Start and end of a note's file name without its folder or ".md". */
function inventoryLinkNameBounds(path: string): [number, number] {
  const dot = path.length - 3;
  const markdown = dot > 0 && path.charCodeAt(dot) === 46 && (path.charCodeAt(dot + 1) | 32) === 109 && (path.charCodeAt(dot + 2) | 32) === 100;
  return [path.lastIndexOf("/") + 1, markdown ? dot : path.length];
}

function inventoryLinkNameLength(path: string): number {
  const [start, end] = inventoryLinkNameBounds(path);
  return end - start;
}

function inventoryLinkNameKey(path: string): string {
  const [start, end] = inventoryLinkNameBounds(path);
  const key = path.slice(start, end).toLowerCase();
  // Only names with non-ASCII letters can differ by Unicode normalisation alone.
  return /[^\x00-\x7f]/.test(key) ? key.normalize("NFC") : key;
}

function truncateInventoryFileName(value: string, maxBytes: number): string {
  let result = "";
  let bytes = 0;
  const encoder = new TextEncoder();
  for (const character of value) {
    bytes += encoder.encode(character).length;
    if (bytes > maxBytes) break;
    result += character;
  }
  return result.replace(/[ .]+$/g, "");
}
