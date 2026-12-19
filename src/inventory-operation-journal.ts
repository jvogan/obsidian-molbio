/**
 * Durable journal records for inventory operations that touch more than one
 * vault note. Obsidian has file-level atomic writes, not cross-file
 * transactions; the journal turns a partial consume/relink or bulk import
 * into an explicit, replayable state instead of an orphan event hidden in the
 * vault.
 *
 * Pure helpers only. The modal/bridge owns the actual vault IO and calls these
 * functions before and after each idempotent phase.
 */

import {
  mutateInventoryFrontmatterListMarkdown,
  syncInventoryStockNoteLinks,
  normalizeInventoryIdentity,
  parseInventoryItemMarkdown,
  readInventoryOperationWitness,
  stampInventoryOperationWitness,
  INVENTORY_RECOVERY_FOLDER,
  INVENTORY_OPERATIONS_FOLDER,
  INVENTORY_JOURNAL_FOLDER,
  isInventoryReservedNamespacePath,
  isSafeInventoryNotePath,
} from "./notebook-inventory";
import { parseDocument } from "./plasmid/yaml-browser";
import { computeVaultRevision, normalizeVaultRevision, type VaultRevision } from "./vault-revision";
import { acquireVaultPathLocks, vaultPathLockKey } from "./vault-write-lock";
import { planNoteTextWithActivity, type ActivityRecordInput } from "./view/activity-log";
import { sanitizeVaultSegment } from "./vault-names";

export type InventoryOperationPhase =
  | "prepared"
  | "transaction-created"
  | "source-updated"
  | "backlinks-updated"
  | "committed"
  | "rollback-required"
  | "rolled-back"
  | "needs-review";

type InventoryOperationActivity = ActivityRecordInput & { id: string; time: string; valid_from: string };

const MAX_BULK_JOURNAL_TARGETS = 25_000;
const MAX_BULK_JOURNAL_OVERWRITE_TARGETS = 5_000;
const MAX_BULK_JOURNAL_PREIMAGE_BYTES = 16 * 1024 * 1024;
const TRANSACTION_PATH_PREFIX = "Inventory/Transactions/";
const LEGACY_TRANSACTION_FILENAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/u;
const UNSAFE_TRANSACTION_PATH = "Transaction target is outside Inventory/Transactions or has an unsafe path.";

/**
 * One target in an atomic inventory bulk-import journal.  The pre-image is
 * intentionally kept in the journal rather than in process memory: a plugin
 * reload or renderer crash must have enough evidence to restore an overwrite
 * or quarantine a newly-created note without guessing.
 */
export interface InventoryBulkImportJournalTarget {
  path: string;
  /** Stable inventory identity expected at this exact target path. */
  itemId?: string;
  originalSource: string | null;
  originalRevision: VaultRevision | null;
  afterRevision: VaultRevision;
  /** `true` when the target was absent before the import. */
  created: boolean;
  /** Operation marker stamped into the durable post-image. */
  witness?: string;
  /** Best-effort progress marker; recovery also verifies bytes directly. */
  state?: "pending" | "written" | "skipped" | "restored" | "quarantined";
}

/** Exact plasmid pre/post-images for the reciprocal side of an atomic import. */
export interface InventoryBulkImportBacklinkTarget {
  path: string;
  originalSource: string;
  originalRevision: VaultRevision;
  afterRevision: VaultRevision;
  itemIds: string[];
}

export interface InventoryBulkImportTransactionTarget {
  path: string;
  itemId: string;
  transactionId: string;
  revision: VaultRevision;
  /** Form edits create excluded pending History before the source CAS. */
  committedRevision?: VaultRevision;
}

export interface InventoryOperationJournalRecord {
  operationId: string;
  kind: "inventory-consume" | "inventory-plasmid-relink" | "inventory-bulk-import";
  sourcePath: string;
  expectedRevision: string;
  afterRevision?: string;
  /** Activity is part of the operation; this exact post-image proves replay. */
  activity?: InventoryOperationActivity;
  activityRevision?: VaultRevision;
  /** Stable inventory identity touched by the operation. Required for new journals. */
  itemId?: string;
  transactionPath?: string;
  /** Transaction identity/evidence. Legacy records may omit these and fail closed. */
  transactionId?: string;
  transactionRevision?: VaultRevision;
  /** Whether the source note is expected to be newly created (register + relink). */
  sourceCreated?: boolean;
  /** New journals require an operation marker in the source after CAS. */
  sourceWitnessRequired?: boolean;
  oldPlasmidPath?: string;
  newPlasmidPath?: string;
  oldPlasmidRevision?: VaultRevision;
  newPlasmidRevision?: VaultRevision;
  /** Durable pre-images and expected post-images for atomic bulk imports. */
  bulkTargets?: InventoryBulkImportJournalTarget[];
  bulkBacklinks?: InventoryBulkImportBacklinkTarget[];
  /** Additive lot-history notes covered by the same rollback journal. */
  bulkTransactions?: InventoryBulkImportTransactionTarget[];
  /** Exact input fingerprint approved by the preview, when applicable. */
  inputSha256?: VaultRevision;
  bulkCommitMode?: "atomic";
  /** Terminal journal retained only summary evidence; rollback bytes removed. */
  bulkEvidenceCompacted?: boolean;
  phase: InventoryOperationPhase;
  createdAt: string;
  updatedAt: string;
  error?: string;
}

/** Keep the source witness last while appending the journal's stable event. */
export function planInventoryOperationActivity(source: string, path: string, activity: InventoryOperationActivity): string {
  const id = activity.id;
  const marker = `%% molbio-inventory-operation: ${id} %%`;
  const at = source.lastIndexOf(marker);
  if (!id || readInventoryOperationWitness(source) !== id || at < 0) throw new Error("Inventory Activity requires this operation's source witness.");
  return stampInventoryOperationWitness(planNoteTextWithActivity(source.slice(0, at), path, activity), id);
}

/** Caller holds the source lock and has checked the reviewed revision. Settle
 * its last Activity obligation before a new edit replaces the source witness. */
export async function settleInventoryOperationActivity(app: InventoryJournalApp, path: string, source: string): Promise<string> {
  const id = readInventoryOperationWitness(source);
  if (!id) return source;
  const journalPath = inventoryOperationJournalPath(id);
  const file = app.vault.getAbstractFileByPath(journalPath);
  if (!file) return source;
  const record = parseInventoryOperationJournalMarkdown(await app.vault.cachedRead(file), journalPath);
  if (!record) throw new Error("Inventory journal cannot be read; run inventory recovery before editing this stock.");
  if (record.kind === "inventory-plasmid-relink" && record.bulkTransactions?.length
    && !["committed", "rolled-back", "needs-review"].includes(record.phase)) {
    const report = await recoverInventoryOperations(app, INVENTORY_OPERATIONS_FOLDER, { operationId: id, sourceLockHeldFor: path });
    if (report.errors.length || report.needsReview || report.recovered !== 1) {
      throw new Error("Inventory History is still pending; run inventory recovery before editing this stock.");
    }
  }
  // An operation recovery set aside for review no longer blocks the stock.
  if (!record.activity || record.phase === "committed" || record.phase === "rolled-back" || record.phase === "needs-review") return source;
  const revision = computeVaultRevision(source);
  const recover = () => recoverInventoryOperations(app, INVENTORY_OPERATIONS_FOLDER, { operationId: id, sourceLockHeldFor: path });
  // Edited bytes cannot take the Activity: recovery keeps it in the journal for review, and the edit proceeds.
  // A renamed stock still carries this operation's witness and exact bytes; recovery follows it.
  if (revision !== record.afterRevision && revision !== record.activityRevision) {
    const review = await recover();
    if (review.needsReview === 1 && !review.errors.length) return source;
    throw new Error("Stock changed before Activity was saved; run inventory recovery before editing it.");
  }
  const next = revision === record.activityRevision ? source : planInventoryOperationActivity(source, path, record.activity);
  if (computeVaultRevision(next) !== record.activityRevision) throw new Error("Inventory Activity does not match its journal; run inventory recovery.");
  const report = await recover();
  if (report.errors.length || report.needsReview || report.recovered !== 1) throw new Error("Activity is still pending; run inventory recovery before editing this stock.");
  return next;
}

export function createInventoryOperationId(prefix = "inv-op"): string {
  const nowNumber = Date.now();
  const now = nowNumber.toString(36);
  operationIdCounter = operationIdCounter < nowNumber ? nowNumber : operationIdCounter + 1;
  let random = "";
  try {
    const cryptoObject = (globalThis as { crypto?: { randomUUID?: () => string; getRandomValues?: (array: Uint8Array) => Uint8Array } }).crypto;
    if (cryptoObject?.randomUUID) random = cryptoObject.randomUUID().replace(/-/g, "").slice(0, 12);
    else if (cryptoObject?.getRandomValues) {
      random = Array.from(cryptoObject.getRandomValues(new Uint8Array(6)))
        .map((value) => value.toString(16).padStart(2, "0")).join("");
    }
  } catch {
    /* non-cryptographic fallback below */
  }
  if (!random) random = Math.random().toString(36).slice(2, 14).padEnd(12, "0");
  return `${prefix}-${now}-${operationIdCounter.toString(36)}-${random}`;
}

let operationIdCounter = 0;

/** Plugin-owned text records use a non-Markdown extension, so they are not notes. */
export function inventoryOperationJournalPath(operationId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/u.test(operationId)) {
    throw new Error("Invalid inventory operation id.");
  }
  return `${INVENTORY_JOURNAL_FOLDER}/${operationId}.journal`;
}

export function listInventoryOperationJournalFiles(
  vault: Pick<InventoryJournalVault, "getMarkdownFiles" | "getFiles" | "getAbstractFileByPath" | "supportsFolderListings">,
  operationsFolder = INVENTORY_OPERATIONS_FOLDER,
): ReadonlyArray<{ path: string }> {
  const legacyPrefixes = [INVENTORY_OPERATIONS_FOLDER, operationsFolder].map((folder) => `${folder.replace(/\/+$/, "")}/`);
  const folders = [...new Set([INVENTORY_OPERATIONS_FOLDER, operationsFolder, INVENTORY_JOURNAL_FOLDER])]
    .map((path) => vault.getAbstractFileByPath?.(path));
  // Obsidian exposes loaded folder children directly. Walk descendants so
  // legacy operation notes in dated subfolders are replayed as well.
  const listed: Array<{ path: string }> = [];
  const visited = new Set<string>();
  let complete = vault.supportsFolderListings === true;
  if (complete) {
    const pending = folders.filter((folder): folder is { path: string } => !!folder && typeof (folder as { path?: unknown }).path === "string");
    for (let cursor = 0; cursor < pending.length; cursor += 1) {
      const folder = pending[cursor];
      if (visited.has(folder.path)) continue;
      visited.add(folder.path);
      const children = (folder as { children?: unknown }).children;
      if (!Array.isArray(children)) { complete = false; break; }
      for (const child of children) {
        if (!child || typeof child.path !== "string") continue;
        if (Array.isArray((child as { children?: unknown }).children)) pending.push(child);
        else if (child.path.endsWith(".md") || child.path.endsWith(".journal")) listed.push(child);
        else { complete = false; break; }
      }
      if (!complete) break;
    }
  }
  const files = complete ? listed : [...vault.getMarkdownFiles(), ...(vault.getFiles?.() ?? [])];
  return [...new Map(files.filter((file) => typeof file?.path === "string" && (
    legacyPrefixes.some((prefix) => file.path.startsWith(prefix)) && file.path.endsWith(".md")
    || file.path.startsWith(`${INVENTORY_JOURNAL_FOLDER}/`) && file.path.endsWith(".journal")
  )).map((file) => [file.path, file])).values()];
}

export function buildInventoryOperationJournalMarkdown(record: InventoryOperationJournalRecord): string {
  const lines = [
    "---",
    "molbio-kind: inventory-operation",
    `operation-id: ${yamlString(record.operationId)}`,
    `operation-kind: ${yamlString(record.kind)}`,
    `source-path: ${yamlString(record.sourcePath)}`,
    `expected-revision: ${yamlString(record.expectedRevision)}`,
    ...(record.afterRevision ? [`after-revision: ${yamlString(record.afterRevision)}`] : []),
    ...(record.activity ? [`activity: ${yamlString(JSON.stringify(record.activity))}`] : []),
    ...(record.activityRevision ? [`activity-revision: ${yamlString(record.activityRevision)}`] : []),
    ...(record.itemId ? [`item-id: ${yamlString(record.itemId)}`] : []),
    ...(record.transactionPath ? [`transaction-path: ${yamlString(record.transactionPath)}`] : []),
    ...(record.transactionId ? [`transaction-id: ${yamlString(record.transactionId)}`] : []),
    ...(record.transactionRevision ? [`transaction-revision: ${yamlString(record.transactionRevision)}`] : []),
    ...(record.sourceCreated ? ["source-created: true"] : []),
    ...(record.sourceWitnessRequired ? ["source-witness-required: true"] : []),
    ...(record.oldPlasmidPath ? [`old-plasmid-path: ${yamlString(record.oldPlasmidPath)}`] : []),
    ...(record.newPlasmidPath ? [`new-plasmid-path: ${yamlString(record.newPlasmidPath)}`] : []),
    ...(record.oldPlasmidRevision ? [`old-plasmid-revision: ${yamlString(record.oldPlasmidRevision)}`] : []),
    ...(record.newPlasmidRevision ? [`new-plasmid-revision: ${yamlString(record.newPlasmidRevision)}`] : []),
    ...(record.inputSha256 ? [`input-sha256: ${yamlString(record.inputSha256)}`] : []),
    ...(record.bulkCommitMode ? [`bulk-commit-mode: ${yamlString(record.bulkCommitMode)}`] : []),
    ...(record.bulkEvidenceCompacted ? ["bulk-evidence-compacted: true"] : []),
    ...(record.bulkTargets ? [`bulk-targets: ${yamlString(JSON.stringify(record.bulkTargets))}`] : []),
    ...(record.bulkTransactions?.length ? [`bulk-transactions: ${yamlString(JSON.stringify(record.bulkTransactions))}`] : []),
    ...(record.bulkBacklinks ? [`bulk-backlinks: ${yamlString(JSON.stringify(record.bulkBacklinks))}`] : []),
    `phase: ${yamlString(record.phase)}`,
    `created-at: ${yamlString(record.createdAt)}`,
    `updated-at: ${yamlString(record.updatedAt)}`,
    ...(record.error ? [`error: ${yamlString(record.error)}`] : []),
    "---",
    "",
    `# Inventory operation ${record.operationId}`,
    "",
    `- Phase: ${record.phase}`,
    `- Source: ${record.sourcePath}`,
    `- Updated: ${record.updatedAt}`,
    ...(record.error ? ["", `Error: ${record.error}`] : []),
  ];
  return `${lines.join("\n")}\n`;
}

export function advanceInventoryOperationJournal(
  record: InventoryOperationJournalRecord,
  phase: InventoryOperationPhase,
  patch: Partial<InventoryOperationJournalRecord> = {},
): InventoryOperationJournalRecord {
  return {
    ...record,
    ...patch,
    phase,
    updatedAt: new Date().toISOString(),
  };
}

/** Remove potentially large pre-images only after recovery is no longer legal. */
export function compactTerminalBulkImportJournal(
  record: InventoryOperationJournalRecord,
): InventoryOperationJournalRecord {
  if (record.kind !== "inventory-bulk-import"
    || record.phase !== "committed" && record.phase !== "rolled-back"
    || !record.bulkTargets) return record;
  return {
    ...record,
    bulkEvidenceCompacted: true,
    bulkTargets: record.bulkTargets.map((target) => ({
      ...target,
      originalSource: null,
      originalRevision: null,
    })),
    bulkBacklinks: record.bulkBacklinks?.map((target) => ({ ...target, originalSource: "" })),
  };
}

export function parseInventoryOperationJournalMarkdown(
  markdown: string,
  path?: string,
): InventoryOperationJournalRecord | null {
  if (typeof markdown !== "string") return null;
  const match = markdown.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return null;
  const fm: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const line of match[1].split(/\r?\n/)) {
    const field = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (field) {
      if (Object.prototype.hasOwnProperty.call(fm, field[1])) return null;
      fm[field[1]] = parseScalar(field[2]);
    }
  }
  if ((fm["molbio-kind"] ?? "").trim().toLowerCase() !== "inventory-operation") return null;
  const operationId = fm["operation-id"]?.trim();
  const sourcePath = fm["source-path"]?.trim();
  const expectedRevision = fm["expected-revision"]?.trim();
  const phase = fm.phase as InventoryOperationPhase | undefined;
  if (!operationId || !sourcePath || !expectedRevision || !phase) return null;
  if (!["prepared", "transaction-created", "source-updated", "backlinks-updated", "committed", "rollback-required", "rolled-back", "needs-review"].includes(phase)) return null;
  const kindRaw = fm["operation-kind"];
  if (kindRaw !== "inventory-consume" && kindRaw !== "inventory-plasmid-relink" && kindRaw !== "inventory-bulk-import") return null;
  const kind = kindRaw;
  const record: InventoryOperationJournalRecord = {
    operationId,
    kind,
    sourcePath,
    expectedRevision,
    phase,
    createdAt: fm["created-at"] ?? new Date(0).toISOString(),
    updatedAt: fm["updated-at"] ?? fm["created-at"] ?? new Date(0).toISOString(),
  };
  if (fm["after-revision"]) record.afterRevision = fm["after-revision"];
  if (fm.activity || fm["activity-revision"]) {
    try {
      const activity = JSON.parse(fm.activity);
      const revision = normalizeVaultRevision(fm["activity-revision"]);
      if (kind !== "inventory-consume" || !revision || !activity
        || activity.id !== operationId || !["inventory-use", "inventory-dispose"].includes(activity.action)
        || typeof activity.detail !== "string" || typeof activity.by !== "string"
        || typeof activity.time !== "string" || !Number.isFinite(Date.parse(activity.time))
        || typeof activity.valid_from !== "string" || !Number.isFinite(Date.parse(activity.valid_from))) return null;
      record.activity = activity;
      record.activityRevision = revision;
    } catch { return null; }
  }
  if (fm["item-id"]) record.itemId = fm["item-id"];
  if (fm["transaction-path"]) record.transactionPath = fm["transaction-path"];
  if (fm["transaction-id"]) record.transactionId = fm["transaction-id"];
  const transactionRevision = normalizeVaultRevision(fm["transaction-revision"]);
  if (transactionRevision) record.transactionRevision = transactionRevision;
  if (fm["source-created"] === "true") record.sourceCreated = true;
  if (fm["source-witness-required"] === "true") record.sourceWitnessRequired = true;
  if (fm["old-plasmid-path"]) record.oldPlasmidPath = fm["old-plasmid-path"];
  if (fm["new-plasmid-path"]) record.newPlasmidPath = fm["new-plasmid-path"];
  const oldPlasmidRevision = normalizeVaultRevision(fm["old-plasmid-revision"]);
  if (oldPlasmidRevision) record.oldPlasmidRevision = oldPlasmidRevision;
  const newPlasmidRevision = normalizeVaultRevision(fm["new-plasmid-revision"]);
  if (newPlasmidRevision) record.newPlasmidRevision = newPlasmidRevision;
  const inputSha256 = normalizeVaultRevision(fm["input-sha256"]);
  if (inputSha256) record.inputSha256 = inputSha256;
  if (fm["bulk-commit-mode"] === "atomic") record.bulkCommitMode = "atomic";
  if (fm["bulk-evidence-compacted"] === "true") record.bulkEvidenceCompacted = true;
  if (fm["bulk-targets"]) {
    try {
      const parsedTargets: unknown = JSON.parse(fm["bulk-targets"]);
      if (!Array.isArray(parsedTargets)) return null;
      if (parsedTargets.length > MAX_BULK_JOURNAL_TARGETS) return null;
      const targets: InventoryBulkImportJournalTarget[] = [];
      let overwriteTargets = 0;
      let preimageBytes = 0;
      for (const target of parsedTargets) {
        if (!target || typeof target !== "object") return null;
        const value = target as Record<string, unknown>;
        if (typeof value.path !== "string" || typeof value.originalSource !== "string" && value.originalSource !== null) return null;
        if (typeof value.originalSource === "string") {
          overwriteTargets += 1;
          if (overwriteTargets > MAX_BULK_JOURNAL_OVERWRITE_TARGETS) return null;
          preimageBytes += new TextEncoder().encode(value.originalSource).byteLength;
          if (preimageBytes > MAX_BULK_JOURNAL_PREIMAGE_BYTES) return null;
        }
        const originalRevision = value.originalRevision === null
          ? null
          : normalizeVaultRevision(value.originalRevision);
        const afterRevision = normalizeVaultRevision(value.afterRevision);
        if (!afterRevision || (value.originalRevision !== null && !originalRevision)) return null;
        if (typeof value.created !== "boolean") return null;
        const witness = value.witness === undefined ? undefined : value.witness;
        if (witness !== undefined && (typeof witness !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/u.test(witness))) return null;
        const state = value.state === undefined ? undefined : value.state;
        if (state !== undefined && !["pending", "written", "skipped", "restored", "quarantined"].includes(String(state))) return null;
        const itemId = value.itemId === undefined ? undefined : value.itemId;
        if (itemId !== undefined && (typeof itemId !== "string" || !normalizeInventoryIdentity(itemId))) return null;
        targets.push({
          path: value.path,
          ...(itemId === undefined ? {} : { itemId }),
          originalSource: value.originalSource,
          originalRevision,
          afterRevision,
          created: value.created,
          ...(witness === undefined ? {} : { witness }),
          ...(state === undefined ? {} : { state: state as InventoryBulkImportJournalTarget["state"] }),
        });
      }
      record.bulkTargets = targets;
    } catch {
      return null;
    }
  }
  if (fm["bulk-backlinks"]) {
    try {
      const parsed: unknown = JSON.parse(fm["bulk-backlinks"]);
      if (!Array.isArray(parsed) || parsed.length > MAX_BULK_JOURNAL_TARGETS) return null;
      let bytes = 0;
      record.bulkBacklinks = parsed.map((value: Record<string, unknown>) => {
        if (!value || typeof value.path !== "string" || typeof value.originalSource !== "string"
          || !Array.isArray(value.itemIds) || value.itemIds.some((id) => typeof id !== "string" || !normalizeInventoryIdentity(id))) {
          throw new Error("Invalid bulk backlink target.");
        }
        bytes += new TextEncoder().encode(value.originalSource).byteLength;
        if (bytes > MAX_BULK_JOURNAL_PREIMAGE_BYTES) throw new Error("Bulk backlink evidence is too large.");
        const originalRevision = normalizeVaultRevision(value.originalRevision);
        const afterRevision = normalizeVaultRevision(value.afterRevision);
        if (!originalRevision || !afterRevision) throw new Error("Invalid bulk backlink revision.");
        return { path: value.path, originalSource: value.originalSource, originalRevision, afterRevision, itemIds: value.itemIds as string[] };
      });
    } catch { return null; }
  }
  if (fm["bulk-transactions"]) {
    try {
      const parsed: unknown = JSON.parse(fm["bulk-transactions"]);
      if (!Array.isArray(parsed) || parsed.length > MAX_BULK_JOURNAL_TARGETS) return null;
      record.bulkTransactions = parsed.map((value: Record<string, unknown>) => {
        const revision = normalizeVaultRevision(value?.revision);
        if (!revision || typeof value.path !== "string" || !isSafeTransactionPath(value.path)
          || typeof value.itemId !== "string" || !normalizeInventoryIdentity(value.itemId)
          || typeof value.transactionId !== "string" || !value.transactionId) throw new Error("Invalid bulk transaction evidence.");
        const committedRevision = value.committedRevision === undefined ? undefined : normalizeVaultRevision(value.committedRevision);
        if (value.committedRevision !== undefined && !committedRevision) throw new Error("Invalid committed History revision.");
        return { path: value.path, itemId: value.itemId, transactionId: value.transactionId, revision,
          ...(committedRevision ? { committedRevision } : {}) };
      });
      if (new Set(record.bulkTransactions.map(value => value.path)).size !== record.bulkTransactions.length) return null;
    } catch { return null; }
  }
  if (fm.error) record.error = fm.error;
  void path;
  return record;
}

export function journalRevision(markdown: string): VaultRevision {
  return computeVaultRevision(markdown);
}

/**
 * Minimal vault/app shape used by startup recovery. Keeping this adapter
 * duck-typed means the pure journal module remains usable by the bridge and
 * node tests without importing Obsidian's runtime classes.
 */
export interface InventoryJournalVault {
  getMarkdownFiles(): ReadonlyArray<{ path: string }>;
  getFiles?(): ReadonlyArray<{ path: string }>;
  /** Obsidian folder children are the authoritative loaded-file listing. */
  supportsFolderListings?: boolean;
  cachedRead(file: unknown): Promise<string>;
  getAbstractFileByPath(path: string): unknown;
  modify(file: unknown, content: string): Promise<unknown>;
  /** Optional primitives used to quarantine newly-created bulk-import notes. */
  createFolder?(path: string): Promise<unknown>;
  rename?(file: unknown, newPath: string): Promise<unknown>;
  /** Comparison and rename must be one adapter-level atomic operation. */
  renameIfRevision?(file: unknown, newPath: string, expectedRevision: VaultRevision): Promise<boolean>;
  /** Atomic source transform used for CAS-gated relationship recovery/tombstones. */
  process?(file: unknown, processor: (source: string) => string | Promise<string>): Promise<unknown>;
}

export interface InventoryJournalApp {
  vault: InventoryJournalVault;
}

export interface InventoryJournalRecoveryReport {
  inspected: number;
  recovered: number;
  needsReview: number;
  errors: Array<{ path: string; message: string }>;
}

export interface InventoryJournalRecoveryOptions {
  /** Recover only this durable operation when called from a foreground repair. */
  operationId?: string;
  /** The caller already holds the source lock for this path. */
  sourceLockHeldFor?: string;
}

// Multi-file inventory operations are serialized by their authoritative
// source note. Vault.process() gives us a CAS for one file, but it cannot keep
// a recovery replay from changing reciprocal plasmid notes while a normal
// relink advances the source in between awaits. Keeping this lock in the
// shared journal module means every InventoryModal instance and startup/
// health recovery use the same queue within the plugin runtime.
const inventorySourceOperationTails = new Map<string, Promise<void>>();
let startupRecovery: Promise<void> | null = null;
let startupRecoveryPending = false;

/** Hold foreground inventory writes until startup replay has been reported. */
export function setInventoryStartupRecovery(recovery: Promise<void> | null): void {
  startupRecovery = recovery;
  startupRecoveryPending = recovery !== null;
  const finished = () => { if (startupRecovery === recovery) startupRecoveryPending = false; };
  void recovery?.then(finished, finished);
}

export function isInventoryStartupRecoveryPending(): boolean { return startupRecoveryPending; }

export function awaitInventoryStartupRecovery(): Promise<void> {
  return startupRecovery ?? Promise.resolve();
}

export async function withInventoryOperationSourceLock<T>(
  sourcePath: string,
  operation: () => Promise<T>,
  recovering = false,
): Promise<T> {
  if (!recovering && startupRecovery) await startupRecovery;
  // Inventory note paths are portable, case-insensitive identities. Use the
  // same normalization as index/recovery so casing aliases cannot acquire two
  // independent foreground/recovery queues for one source note.
  const key = normalizeInventoryIdentity(sourcePath);
  if (!key) throw new Error("Inventory operation source path is required.");
  const previous = inventorySourceOperationTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => gate, () => gate);
  inventorySourceOperationTails.set(key, tail);
  await previous.catch(() => undefined);
  try {
    return await operation();
  } finally {
    release();
    if (inventorySourceOperationTails.get(key) === tail) inventorySourceOperationTails.delete(key);
  }
}

/**
 * Replay incomplete inventory operations. This is intentionally idempotent:
 * terminal records are ignored, and every non-terminal transition is written
 * back before the function returns. A use that an older build set to review
 * only for its transaction file name is retried, and written only to commit.
 * Callers may run it on startup, when opening Inventory Health, and after a
 * sync event.
 *
 * A transaction-created crash is handled conservatively. A transaction note
 * is touched only after its path, identity, and strong content revision have
 * all been checked. Recovery uses an atomic `process` transform to mark an
 * orphaned transaction as rolled back; adapters without that primitive leave
 * the note untouched and surface `needs-review`.
 */
export async function recoverInventoryOperations(
  app: InventoryJournalApp,
  operationsFolder = INVENTORY_OPERATIONS_FOLDER,
  options: InventoryJournalRecoveryOptions = {},
): Promise<InventoryJournalRecoveryReport> {
  const report: InventoryJournalRecoveryReport = { inspected: 0, recovered: 0, needsReview: 0, errors: [] };
  const vault = app?.vault;
  if (!vault || typeof vault.getMarkdownFiles !== "function") {
    report.errors.push({ path: operationsFolder, message: "Inventory journal recovery requires a vault adapter." });
    return report;
  }
  const files = listInventoryOperationJournalFiles(vault, operationsFolder);
  for (const file of files) {
    report.inspected += 1;
    let retryLegacyReview = false;
    try {
      // The first read only selects the source-keyed queue. Re-read the
      // journal after the lock is held because a foreground operation may
      // have advanced it while recovery was waiting.
      const candidateMarkdown = await vault.cachedRead(file);
      const candidate = parseInventoryOperationJournalMarkdown(candidateMarkdown, file.path);
      if (!candidate) {
        // A malformed operation note is not an ordinary user note merely
        // because parsing failed. Surface operation-shaped evidence so a
        // crash during journal creation cannot disappear from Health.
        if (/^operation-kind:\s*["']?inventory-(?:bulk-import|consume|plasmid-relink)/mu.test(candidateMarkdown)) {
          report.needsReview += 1;
          report.errors.push({ path: file.path, message: "Inventory operation journal is malformed; refusing recovery." });
        }
        continue;
      }
      if (options.operationId && candidate.operationId !== options.operationId) continue;
      retryLegacyReview = canRetryLegacyTransactionPath(candidate);
      if (["committed", "rolled-back", "needs-review"].includes(candidate.phase) && !retryLegacyReview) continue;
      const recoverCandidate = async (): Promise<void> => {
        const sourceMarkdown = await vault.cachedRead(file);
        let record = parseInventoryOperationJournalMarkdown(sourceMarkdown, file.path);
        if (!record) return;
        retryLegacyReview = canRetryLegacyTransactionPath(record);
        if (["committed", "rolled-back", "needs-review"].includes(record.phase) && !retryLegacyReview) return;
        if (record.sourcePath !== candidate.sourcePath) {
          throw new Error("Inventory operation journal changed source path while waiting for recovery serialization.");
        }

        // Bulk imports have no authoritative single source note. Their
        // journal stores a durable pre-image + expected post-image for every
        // target and is therefore recovered before the single-source branches
        // below try to interpret sourcePath. The existing Inventory startup /
        // recovery entry point calls this function, so renderer crashes during
        // atomic imports are handled without a second recovery entry point.
        if (record.kind === "inventory-bulk-import") {
          // The foreground writer holds the journal and every target-path
          // lease continuously from journal creation through its terminal
          // phase. Recovery must take the same combined lease and re-read
          // after acquiring it; taking the journal first and targets later
          // would deadlock with a queued foreground batch that acquires the
          // same keys as one sorted set.
          const heldTargetPaths = new Set([
            ...(record.bulkTargets ?? []).map((target) => target.path),
            ...(record.bulkBacklinks ?? []).map((target) => target.path),
            ...(record.bulkTransactions ?? []).map((target) => target.path),
          ]);
          // Shared folder locks are deliberately short-lived. Holding the
          // recovery folder while waiting for a foreground journal/target can
          // deadlock that writer when it needs to quarantine during rollback.
          const heldFolderPaths = new Set<string>();
          const lease = await acquireVaultPathLocks(vault, [
            vaultPathLockKey(file.path),
            ...[...heldTargetPaths].map(vaultPathLockKey),
          ]);
          try {
            const lockedSource = await vault.cachedRead(file);
            const lockedRecord = parseInventoryOperationJournalMarkdown(lockedSource, file.path);
            if (!lockedRecord || ["committed", "rolled-back", "needs-review"].includes(lockedRecord.phase)) return;
            if (lockedRecord.kind !== "inventory-bulk-import" || lockedRecord.sourcePath !== record.sourcePath) {
              throw new Error("Inventory bulk-import journal changed identity while waiting for recovery serialization.");
            }
            const lockedTargetPaths = [
              ...(lockedRecord.bulkTargets ?? []).map((target) => target.path),
              ...(lockedRecord.bulkBacklinks ?? []).map((target) => target.path),
              ...(lockedRecord.bulkTransactions ?? []).map((target) => target.path),
            ];
            if (lockedTargetPaths.length !== heldTargetPaths.size
              || lockedTargetPaths.some((path) => !heldTargetPaths.has(path))) {
              throw new Error("Inventory bulk-import target set changed while waiting for recovery serialization.");
            }
            const result = await recoverBulkImportRecord(vault, lockedRecord, heldTargetPaths, heldFolderPaths);
            const next = compactTerminalBulkImportJournal(
              advanceInventoryOperationJournal(lockedRecord, result.phase, result.patch),
            );
            const journalFile = vault.getAbstractFileByPath(file.path);
            if (!journalFile) throw new Error("Bulk-import journal file disappeared during recovery.");
            if (typeof vault.process !== "function") {
              throw new Error("Inventory journal recovery requires Vault.process() for a strong journal revision check.");
            }
            const expectedJournalRevision = computeVaultRevision(lockedSource);
            await vault.process(journalFile, (latest) => {
              if (computeVaultRevision(latest) !== expectedJournalRevision) {
                throw new Error("Inventory bulk-import journal changed during recovery; refusing to overwrite newer evidence.");
              }
              return buildInventoryOperationJournalMarkdown(next);
            });
            if (result.phase === "needs-review") report.needsReview += 1;
            else report.recovered += 1;
          } finally {
            lease.release();
          }
          return;
        }
        if (retryLegacyReview) record = { ...record, phase: "source-updated", error: undefined };
        // An older build's review is finished only at the recorded path; a copy elsewhere is not followed.
        const sourceFile = retryLegacyReview ? vault.getAbstractFileByPath(record.sourcePath) : await operationSource(vault, record);
        const currentSource = sourceFile ? await vault.cachedRead(sourceFile) : null;
        const sourcePath = filePathOf(sourceFile) ?? record.sourcePath;
        const currentRevision = currentSource === null
          ? (record.sourceCreated ? computeVaultRevision("") : null)
          : computeVaultRevision(currentSource);
        const activitySaved = !!record.activityRevision && currentRevision === record.activityRevision;
        const sourceAfterMatches = currentRevision === record.afterRevision || activitySaved;
        const sourceWitnessMatches = currentSource !== null
          && readInventoryOperationWitness(currentSource) === record.operationId;
        let nextPhase: InventoryOperationPhase | null = null;
        let patch: Partial<InventoryOperationJournalRecord> = {};

        // A transaction note is an additive record, not an arbitrary path
        // that recovery may delete. Legacy journals do not carry enough identity
        // or content-addressed evidence to safely touch their target; they are
        // permanently surfaced for review instead.
        const transactionEvidence = record.kind === "inventory-consume"
          ? await validateTransactionTarget(vault, record)
          : { ok: true as const, file: null, source: null, alreadyRolledBack: false, absent: false };
        const preparedBeforeTransactionCreate = record.kind === "inventory-consume"
          && record.phase === "prepared"
          && currentRevision === record.expectedRevision
          && transactionEvidence.absent;
        if (!transactionEvidence.ok && !preparedBeforeTransactionCreate) {
          nextPhase = "needs-review";
          patch.error = transactionEvidence.error;
        }

        if (nextPhase) {
          // Keep the evidence transition below; do not enter any branch that
          // could delete, commit, or mutate an unverified transaction target.
        } else if (
          record.kind === "inventory-plasmid-relink"
          && record.phase === "prepared"
          && record.sourceCreated
          && currentSource === null
        ) {
          // Registration journals are prepared before their source note is
          // created, and reciprocal backlinks are written only after that
          // create succeeds. A still-missing source therefore proves this
          // operation never owned a backlink mutation, even for witness-aware
          // journals. Close it without touching either plasmid target.
          nextPhase = "rolled-back";
        } else if (
          record.kind === "inventory-plasmid-relink"
          && (record.phase === "prepared" || record.phase === "rollback-required")
          && !record.sourceWitnessRequired
          && currentRevision === record.expectedRevision
        ) {
          // Reciprocal plasmid edits happen only after the source CAS. If the
          // source still has its exact pre-operation revision, the relink never
          // owned any backlink mutation. Converging the intended rollback here
          // can delete a backlink that already existed before the journal was
          // prepared, because legacy journal records do not capture per-target
          // membership. Close the untouched source as a no-op rollback and
          // leave pre-existing plasmid relations alone.
          nextPhase = "rolled-back";
        } else if (
          record.kind === "inventory-plasmid-relink"
          && (record.phase === "prepared" || record.phase === "rollback-required")
        ) {
          nextPhase = await recoverRelink(vault, record, currentRevision, sourceWitnessMatches);
          if (nextPhase === "needs-review") patch.error = "Construct revision changed or relink evidence is incomplete; review the construct links before retrying.";
        } else if (record.phase === "prepared" && preparedBeforeTransactionCreate) {
          // The journal was durably prepared, the source still has its exact
          // pre-operation revision, and the constrained transaction target does
          // not exist: the crash happened before the additive create.  Nothing
          // was committed and there is no target to touch, so close this journal
          // as a safe no-op rollback.
          nextPhase = "rolled-back";
        } else if (record.phase === "prepared") {
          if (currentRevision === record.expectedRevision) {
            if (record.sourceWitnessRequired && !sourceWitnessMatches && !transactionEvidence.absent) {
              // With a durable witness requirement, a prepared journal whose
              // source has returned to its expected hash is ambiguous: the
              // source may never have been written, or it may have gone
              // expected→after→expected before recovery. Do not retire a
              // transaction on hash evidence alone.
              nextPhase = "needs-review";
              patch.error = "The stock note is back at its expected version but does not carry this operation's marker, so MolBio cannot tell whether the operation ran; review the stock note before retrying.";
            } else {
              nextPhase = await retireVerifiedTransaction(vault, record, transactionEvidence);
              if (nextPhase === "needs-review") patch.error = "Prepared transaction could not be safely retired; review is required.";
            }
          } else {
            nextPhase = "needs-review";
            patch.error = "Prepared operation source no longer matches expectedRevision.";
          }
        } else if (record.phase === "transaction-created" || record.phase === "rollback-required") {
          if (record.afterRevision && sourceAfterMatches) {
            if (record.sourceWitnessRequired && !sourceWitnessMatches) {
              nextPhase = "needs-review";
              patch.error = "The stock note reached the expected new version but does not carry this operation's marker; something else may have changed it, so recovery stopped instead of committing.";
            } else {
              // The source CAS succeeded before the crash. Never delete the event
              // that now describes the durable source mutation.
              nextPhase = transactionEvidence.alreadyRolledBack ? "needs-review" : "committed";
              if (nextPhase === "needs-review") patch.error = "Source reached afterRevision but the transaction note was already retired or is not durable.";
            }
          } else if (currentRevision === record.expectedRevision) {
            if (record.sourceWitnessRequired && !sourceWitnessMatches) {
              nextPhase = "needs-review";
              patch.error = "The stock note is back at its expected version but does not carry this operation's marker; recovery stopped instead of rolling back.";
            } else {
              nextPhase = await retireVerifiedTransaction(vault, record, transactionEvidence);
              if (nextPhase === "needs-review") patch.error = "Transaction could not be safely retired; review is required.";
            }
          } else {
            nextPhase = "needs-review";
            patch.error = "Source revision is neither expectedRevision nor journaled afterRevision.";
          }
        } else if (record.phase === "source-updated" || record.phase === "backlinks-updated") {
          if (record.afterRevision && sourceAfterMatches
            && record.sourceWitnessRequired && !sourceWitnessMatches) {
            nextPhase = "needs-review";
            patch.error = "The stock note reached the expected new version but does not carry this operation's marker; something else may have changed it, so recovery stopped instead of committing.";
          } else if (record.kind === "inventory-consume" && record.afterRevision && sourceAfterMatches && transactionEvidence.ok && !transactionEvidence.alreadyRolledBack) {
            nextPhase = "committed";
          } else if (record.kind === "inventory-plasmid-relink") {
            nextPhase = await recoverRelink(vault, record, currentRevision, sourceWitnessMatches);
            if (nextPhase === "needs-review") patch.error = "Construct revision changed or relink evidence is incomplete; review the construct links before retrying.";
          } else {
            nextPhase = "needs-review";
            patch.error = patch.error ?? "Incomplete operation requires relationship verification.";
          }
        } else if (record.kind === "inventory-plasmid-relink") {
          nextPhase = await recoverRelink(vault, record, currentRevision, sourceWitnessMatches);
          if (nextPhase === "needs-review") patch.error = "Construct revision changed or relink evidence is incomplete; review the construct links before retrying.";
        }

        if (!nextPhase || (retryLegacyReview && nextPhase !== "committed")) return;
        retryLegacyReview = false;
        if (nextPhase === "committed" && record.kind === "inventory-plasmid-relink") {
          try { await commitInventoryOperationTransactions(vault, { ...record, sourcePath }); }
          catch (error) {
            nextPhase = "needs-review";
            patch.error = error instanceof Error ? error.message : String(error);
          }
        }
        if (nextPhase === "committed" && record.activity && !activitySaved) {
          if (!sourceFile || currentSource === null || !vault.process) throw new Error("Activity recovery requires the current stock and Vault.process().");
          const withActivity = planInventoryOperationActivity(currentSource, sourcePath, record.activity);
          if (computeVaultRevision(withActivity) !== record.activityRevision) throw new Error("Inventory Activity no longer matches its journal; review the stock before retrying.");
          await vault.process(sourceFile, latest => {
            if (computeVaultRevision(latest) !== currentRevision) throw new Error("Stock changed during Activity recovery; retry recovery.");
            return withActivity;
          });
        }
        const next = advanceInventoryOperationJournal(record, nextPhase, sourcePath === record.sourcePath ? patch : { ...patch, sourcePath });
        const journalFile = vault.getAbstractFileByPath(file.path);
        if (!journalFile) throw new Error("Journal file disappeared during recovery.");
        if (typeof vault.process !== "function") {
          throw new Error("Inventory journal recovery requires Vault.process() for a strong journal revision check.");
        }
        const expectedJournalRevision = computeVaultRevision(sourceMarkdown);
        await vault.process(journalFile, (latest) => {
          if (computeVaultRevision(latest) !== expectedJournalRevision) {
            throw new Error("Inventory operation journal changed during recovery; refusing to overwrite newer evidence.");
          }
          return buildInventoryOperationJournalMarkdown(next);
        });
        if (nextPhase === "needs-review") report.needsReview += 1;
        else report.recovered += 1;
      };
      if (options.sourceLockHeldFor === candidate.sourcePath) await recoverCandidate();
      else await withInventoryOperationSourceLock(candidate.sourcePath, recoverCandidate, true);
    } catch (error) {
      if (!retryLegacyReview) {
        report.errors.push({ path: file.path, message: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  return report;
}

interface BulkImportRecoveryResult {
  phase: InventoryOperationPhase;
  patch: Partial<InventoryOperationJournalRecord>;
}

/**
 * Recover an interrupted atomic bulk import from its durable pre-images.
 *
 * This is deliberately a rollback-only protocol. A restart never resumes a
 * half-import and never treats a matching path as sufficient evidence: each
 * target must be exactly its journaled pre-image or its journaled post-image.
 * Any other revision is a concurrent/user edit and transitions the journal to
 * `needs-review` without touching that target. Existing notes are restored via
 * Vault.process(); newly-created notes are moved to the recoverable inventory
 * quarantine only when the adapter exposes the same CAS evidence plus rename.
 */
async function recoverBulkImportRecord(
  vault: InventoryJournalVault,
  record: InventoryOperationJournalRecord,
  heldTargetPaths: ReadonlySet<string> = new Set(),
  heldFolderPaths: ReadonlySet<string> = new Set(),
): Promise<BulkImportRecoveryResult> {
  const targets = record.bulkTargets;
  if (record.bulkEvidenceCompacted) {
    return {
      phase: "needs-review",
      patch: { error: "Atomic bulk-import rollback evidence was compacted after a terminal transition." },
    };
  }
  if (!targets || targets.length === 0 || record.bulkCommitMode !== "atomic") {
    return {
      phase: "needs-review",
      patch: { error: "Atomic bulk-import journal is missing durable target evidence or mode." },
    };
  }
  if (new Set(targets.map((target) => normalizeInventoryIdentity(target.path))).size !== targets.length) {
    return {
      phase: "needs-review",
      patch: { error: "Atomic bulk-import journal contains duplicate target paths." },
    };
  }

  const backlinks = record.bulkBacklinks ?? [];
  const targetIds = new Set(targets.map((target) => normalizeInventoryIdentity(target.itemId)));
  for (const transaction of record.bulkTransactions ?? []) {
    if (!targetIds.has(normalizeInventoryIdentity(transaction.itemId))) {
      return { phase: "needs-review", patch: { error: "Bulk transaction belongs to an unjournaled item." } };
    }
    const evidence = await validateTransactionTarget(vault, bulkTransactionRecord(record, transaction));
    if (!evidence.ok && !evidence.absent) return { phase: "needs-review", patch: { error: evidence.error } };
  }
  if (new Set(backlinks.map((target) => normalizeInventoryIdentity(target.path))).size !== backlinks.length
    || backlinks.some((target) => !isSafeBulkBacklinkPath(target.path)
      || computeVaultRevision(target.originalSource) !== target.originalRevision
      || !/^\s*```plasmid\b/m.test(target.originalSource)
      || target.itemIds.some((id) => !targetIds.has(normalizeInventoryIdentity(id))))) {
    return { phase: "needs-review", patch: { error: "Atomic bulk-import backlink evidence is invalid." } };
  }
  // Check every reciprocal note before changing any target. An unrelated edit
  // must leave the import available for review, not produce a half rollback.
  const backlinkPostImages: Array<{ path: string; file: unknown; source: string }> = [];
  for (const backlink of backlinks) {
    const file = vault.getAbstractFileByPath(backlink.path);
    const source = file ? await vault.cachedRead(file) : null;
    const revision = source === null ? null : computeVaultRevision(source);
    if (revision !== backlink.originalRevision && revision !== backlink.afterRevision) {
      return { phase: "needs-review", patch: { error: `${backlink.path}: backlink changed after import; refusing rollback.` } };
    }
    if (revision === backlink.afterRevision && revision !== backlink.originalRevision) {
      backlinkPostImages.push({ path: backlink.path, file, source: source as string });
    }
  }
  if (backlinkPostImages.length > 0) {
    for (const target of targets) {
      if (!isSafeBulkImportTargetPath(target)
        || target.created !== (target.originalSource === null)
        || target.originalSource !== null && (
          computeVaultRevision(target.originalSource) !== target.originalRevision
          || validateBulkImportInventoryNote(target.path, target.originalSource, target.itemId ?? "", false) !== null
        )) {
        return { phase: "needs-review", patch: { error: `${target.path}: inventory target evidence is invalid; backlinks were left untouched.` } };
      }
      const file = vault.getAbstractFileByPath(target.path);
      const source = file ? await vault.cachedRead(file) : null;
      const revision = source === null ? null : computeVaultRevision(source);
      if (revision !== target.originalRevision && revision !== target.afterRevision) {
        return { phase: "needs-review", patch: { error: `${target.path}: inventory target changed after import; backlinks were left untouched.` } };
      }
      if (revision === target.afterRevision && revision !== target.originalRevision
        && (source === null || readInventoryOperationWitness(source) !== record.operationId
          || validateBulkImportInventoryNote(target.path, source, target.itemId ?? "", target.created) !== null
          || target.created && typeof vault.renameIfRevision !== "function")) {
        return { phase: "needs-review", patch: { error: `${target.path}: inventory target cannot be safely rolled back; backlinks were left untouched.` } };
      }
    }
  }
  for (const backlink of backlinks) {
    const post = backlinkPostImages.find((entry) => entry.path === backlink.path);
    if (!post) continue;
    if (typeof vault.process !== "function") {
      return { phase: "needs-review", patch: { error: `${backlink.path}: this vault cannot safely restore the plasmid link.` } };
    }
    try {
      await vault.process(post.file, (latest) => {
        if (computeVaultRevision(latest) !== backlink.afterRevision) throw new Error("backlink changed during restore");
        return backlink.originalSource;
      });
    } catch (error) {
      return { phase: "needs-review", patch: { error: `${backlink.path}: ${error instanceof Error ? error.message : String(error)}` } };
    }
  }

  const nextTargets = targets.map((target) => ({ ...target }));
  const failures: string[] = [];
  let changed = false;
  for (let index = nextTargets.length - 1; index >= 0; index -= 1) {
    const target = nextTargets[index];
    if (!isSafeBulkImportTargetPath(target)) {
      failures.push(`${target.path}: target path is outside the active inventory namespace.`);
      continue;
    }
    if (target.created !== (target.originalSource === null)) {
      failures.push(`${target.path}: journal created/originalSource state is inconsistent.`);
      continue;
    }
    if ((target.originalSource === null) !== (target.originalRevision === null)
      || (target.originalSource !== null && computeVaultRevision(target.originalSource) !== target.originalRevision)) {
      failures.push(`${target.path}: the saved copy of the original note does not match its recorded revision.`);
      continue;
    }
    if (target.originalSource !== null) {
      const originalValidation = validateBulkImportInventoryNote(target.path, target.originalSource, target.itemId ?? "", false);
      if (originalValidation) {
        failures.push(`${target.path}: journal pre-image does not match the inventory record (${originalValidation}).`);
        continue;
      }
    }
    const file = vault.getAbstractFileByPath(target.path);
    const currentSource = file ? await vault.cachedRead(file) : null;
    const currentRevision = currentSource === null ? null : computeVaultRevision(currentSource);
    const originalMatches = target.originalSource === null
      ? currentSource === null
      : currentRevision === target.originalRevision;
    const afterMatches = currentRevision === target.afterRevision;

    if (originalMatches) {
      target.state = target.created ? "restored" : "restored";
      continue;
    }
    if (!afterMatches) {
      failures.push(`${target.path}: the note matches neither the saved original nor the expected result of the import; rollback stopped.`);
      continue;
    }
    if (target.witness !== record.operationId
      || currentSource === null
      || readInventoryOperationWitness(currentSource) !== target.witness) {
      failures.push(`${target.path}: the saved result does not carry this operation's marker; rollback stopped.`);
      continue;
    }
    const postImageValidation = currentSource === null
      ? "the note is missing"
      : validateBulkImportInventoryNote(target.path, currentSource, target.itemId ?? "", target.created);
    if (postImageValidation) {
      failures.push(`${target.path}: the saved result is not a valid inventory note (${postImageValidation}).`);
      continue;
    }
    if (target.state === "skipped") {
      failures.push(`${target.path}: the journal says the row was skipped but the note exists; rollback stopped.`);
      continue;
    }
    if (target.created) {
      if (!file || typeof vault.renameIfRevision !== "function") {
        failures.push(`${target.path}: this vault cannot safely rename a note that the import created.`);
        continue;
      }
      try {
        const lease = await acquireVaultPathLocks(vault, [
          ...(heldTargetPaths.has(target.path) ? [] : [vaultPathLockKey(target.path)]),
          ...(heldFolderPaths.has(INVENTORY_RECOVERY_FOLDER) ? [] : [vaultPathLockKey(INVENTORY_RECOVERY_FOLDER)]),
        ]);
        try {
          const lockedFile = vault.getAbstractFileByPath(target.path);
          if (!lockedFile) throw new Error("created target disappeared before quarantine");
          if (typeof vault.createFolder === "function") {
            try {
              await vault.createFolder(INVENTORY_RECOVERY_FOLDER);
            } catch {
              // The folder may already exist; the rename below is the
              // authoritative operation and will surface a real failure.
            }
          }
          const quarantinePath = findBulkRecoveryPath(vault, target.path, target.afterRevision);
          // Verify durable ownership, then delegate the final exact-revision
          // comparison and rename as one atomic adapter operation.
          const finalFile = vault.getAbstractFileByPath(target.path);
          if (!finalFile || filePathOf(finalFile) !== target.path) {
            throw new Error("created target changed path or disappeared before quarantine");
          }
          const finalSource = await vault.cachedRead(finalFile);
          const finalValidation = validateBulkImportInventoryNote(target.path, finalSource, target.itemId ?? "", true);
          const finalItem = finalValidation ? null : parseInventoryItemMarkdown(finalSource, target.path);
          if (computeVaultRevision(finalSource) !== target.afterRevision
            || readInventoryOperationWitness(finalSource) !== target.witness
            || !target.itemId
            || normalizeInventoryIdentity(finalItem?.id) !== normalizeInventoryIdentity(target.itemId)
            || finalValidation) {
            throw new Error(`created target ownership changed before quarantine${finalValidation ? ` (${finalValidation})` : ""}`);
          }
          const renamed = await vault.renameIfRevision(finalFile, quarantinePath, target.afterRevision);
          if (!renamed) throw new Error("created target changed before atomic quarantine rename");
          target.state = "quarantined";
          changed = true;
        } finally {
          lease.release();
        }
      } catch (error) {
        failures.push(`${target.path}: ${error instanceof Error ? error.message : String(error)}`);
      }
      continue;
    }
    if (!file || typeof vault.process !== "function" || target.originalSource === null) {
      failures.push(`${target.path}: this vault cannot safely restore an existing note.`);
      continue;
    }
    try {
      await vault.process(file, (latest) => {
        if (filePathOf(file) !== target.path || vault.getAbstractFileByPath(target.path) !== file
          || computeVaultRevision(latest) !== target.afterRevision) {
          throw new Error("existing target changed during restore");
        }
        return target.originalSource as string;
      });
      target.state = "restored";
      changed = true;
    } catch (error) {
      failures.push(`${target.path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (failures.length === 0) failures.push(...await retireBulkImportTransactions(vault, record));
  if (failures.length > 0) {
    return {
      phase: "needs-review",
      patch: {
        bulkTargets: nextTargets,
        error: `Atomic bulk-import recovery is incomplete: ${failures.join(" ")}`,
      },
    };
  }
  return {
    phase: "rolled-back",
    patch: { bulkTargets: nextTargets, error: changed ? undefined : record.error },
  };
}

/** A consume source moved after its write is the one note that carries this operation's witness
 * and exact bytes; a note that took its old path does not. */
async function operationSource(vault: InventoryJournalVault, record: InventoryOperationJournalRecord): Promise<unknown> {
  const file = vault.getAbstractFileByPath(record.sourcePath);
  const carries = async (candidate: unknown) => {
    const source = await vault.cachedRead(candidate);
    return readInventoryOperationWitness(source) === record.operationId
      && [record.afterRevision, record.activityRevision].includes(computeVaultRevision(source));
  };
  if (record.kind !== "inventory-consume" || !record.sourceWitnessRequired || file && await carries(file)) return file;
  const moved = [];
  for (const candidate of vault.getMarkdownFiles()) {
    if (!isInventoryReservedNamespacePath(candidate.path) && await carries(candidate).catch(() => false)) moved.push(candidate);
  }
  return moved.length === 1 ? moved[0] : file;
}

function isSafeBulkBacklinkPath(path: string): boolean {
  return typeof path === "string" && path.endsWith(".md") && !path.startsWith("/")
    && !path.startsWith("_molbio/")
    && !path.includes("\\") && !path.includes("\u0000")
    && path.split("/").every((part) => Boolean(part) && part !== "." && part !== "..");
}

function isSafeBulkImportTargetPath({ path, created }: InventoryBulkImportJournalTarget): boolean {
  return isSafeInventoryNotePath(path) && !isInventoryReservedNamespacePath(path)
    && (!created || path.startsWith("Inventory/"));
}

function filePathOf(file: unknown): string | null {
  if (!file || typeof file !== "object") return null;
  const path = (file as { path?: unknown }).path;
  return typeof path === "string" ? path.trim().replace(/\\/g, "/") : null;
}

/**
 * Validate the note shape that a bulk import can legitimately own. Revision
 * hashes prove only that bytes are self-consistent; they do not prove that a
 * forged journal's pre-image belongs to this inventory target. Keep this
 * check local to recovery so arbitrary markdown can never be restored over a
 * valid inventory note. Only newly created notes must use an import-generated
 * filename. An overwrite can target an existing stock at its renamed path.
 */
function validateBulkImportInventoryNote(path: string, source: string, expectedId: string, requireGeneratedFilename: boolean): string | null {
  try {
    const item = parseInventoryItemMarkdown(source, path);
    if (!item.id.trim()) return "stable id is empty";
    if (normalizeInventoryIdentity(item.id) !== normalizeInventoryIdentity(expectedId)) {
      return `stable id ${item.id} differs from journaled item ${expectedId}`;
    }
    if (!requireGeneratedFilename) return null;
    const basename = path.slice(path.lastIndexOf("/") + 1);
    const extension = basename.endsWith(".md") ? basename.slice(0, -3) : "";
    const identity = canonicalBulkImportFileName(item.id);
    const titled = `${truncateBulkImportFileName(canonicalBulkImportFileName(item.name), 80)} — ${truncateBulkImportFileName(identity, 120)}`;
    const named = truncateBulkImportFileName(canonicalBulkImportFileName(item.name), 120);
    const suffixed = `${named} — ${truncateBulkImportFileName(identity, 30)}`;
    const normalizedExtension = normalizeInventoryIdentity(extension);
    const ownsName = [identity, titled, named, suffixed].some((candidate) =>
      normalizeInventoryIdentity(candidate) === normalizedExtension)
      || normalizedExtension.startsWith(`${normalizeInventoryIdentity(suffixed)}-`)
        && /^[2-9]\d*$/.test(normalizedExtension.slice(suffixed.length + 1));
    if (!extension || !ownsName) {
      return `stable id ${item.id} does not own target filename ${basename}`;
    }
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function canonicalBulkImportFileName(value: string): string {
  value = value.normalize("NFC").replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g, "");
  let safe = value
    .replace(/[\\/:*?"<>|#^[\]\u0000-\u001F\u007F]+/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[ .]+$/g, "");
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.[^.]*)?$/iu.test(safe)) safe = `_${safe}`;
  if (safe.length > 120) safe = safe.slice(0, 120).replace(/[ .]+$/g, "");
  return safe || "inventory-item";
}

function truncateBulkImportFileName(value: string, maxBytes: number): string {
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

function findBulkRecoveryPath(
  vault: InventoryJournalVault,
  path: string,
  revision: VaultRevision,
): string {
  const basename = path.slice(path.lastIndexOf("/") + 1);
  const dot = basename.lastIndexOf(".");
  const stem = dot > 0 ? basename.slice(0, dot) : basename;
  const extension = dot > 0 ? basename.slice(dot) : ".md";
  const token = revision.replace(/^sha256:/, "").slice(0, 12);
  const base = `${INVENTORY_RECOVERY_FOLDER}/${stem}.bulk-rollback-${token}`;
  for (let index = 1; index < 10_000; index += 1) {
    const candidate = `${base}${index === 1 ? "" : `-${index}`}${extension}`;
    if (!vault.getAbstractFileByPath(candidate)) return candidate;
  }
  throw new Error(`Unable to allocate a recoverable rollback path for ${path}`);
}

interface TransactionTargetEvidence {
  ok: boolean;
  file: unknown;
  source: string | null;
  alreadyRolledBack: boolean;
  /** A safe, absent target is expected before the transaction create phase. */
  absent: boolean;
  error?: string;
}

interface TransactionIdentity {
  transactionId: string;
  itemId: string;
  kind: string;
  rolledBack: boolean;
  rollbackOperationId?: string;
}

const TRANSACTION_KINDS = new Set([
  "created", "restocked", "adjusted", "reconciled", "merged", "freeze-cycle", "transferred",
  "moved", "reserved", "released", "aliquoted", "used", "depleted", "disposed", "thawed",
  "status-change", "note",
]);

function canRetryLegacyTransactionPath(record: InventoryOperationJournalRecord): boolean {
  const path = record.transactionPath;
  return record.phase === "needs-review" && record.kind === "inventory-consume"
    && record.error === UNSAFE_TRANSACTION_PATH && !!record.afterRevision && !!record.activityRevision && !!path
    && isSafeTransactionPath(path) && !LEGACY_TRANSACTION_FILENAME.test(path.slice(TRANSACTION_PATH_PREFIX.length));
}

/** Transaction paths are generated under this folder and may not escape it. */
function isSafeTransactionPath(path: string): boolean {
  // Validate the exact string handed to the vault.  Silently canonicalizing
  // backslashes here could let an adapter resolve a different target than the
  // one we constrained below.
  if (path.includes("\\")) return false;
  const normalized = path;
  if (!normalized.startsWith(TRANSACTION_PATH_PREFIX)) return false;
  const relative = normalized.slice(TRANSACTION_PATH_PREFIX.length);
  if (!relative || relative.includes("/") || relative === "." || relative === "..") return false;
  if (relative.split("/").some((part) => part === "." || part === ".." || !part)) return false;
  if (LEGACY_TRANSACTION_FILENAME.test(relative)) return true;
  // The writer's rule; it can leave a double space where it dropped a control character.
  const stem = relative.slice(0, -3).replace(/ +/g, " ");
  return relative.endsWith(".md") && !!stem && stem === sanitizeVaultSegment(stem, "", stem.length);
}

function parseTransactionIdentity(markdown: string): TransactionIdentity | null {
  const match = typeof markdown === "string"
    ? markdown.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
    : null;
  if (!match) return null;
  const fm: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const line of match[1].split(/\r?\n/)) {
    const field = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (field) {
      if (Object.prototype.hasOwnProperty.call(fm, field[1])) return null;
      fm[field[1]] = parseScalar(field[2]);
    }
  }
  if ((fm["molbio-kind"] ?? "").trim().toLowerCase() !== "inventory-transaction") return null;
  const transactionId = (fm["transaction-id"] ?? "").trim();
  const itemId = (fm["item-id"] ?? "").trim();
  const kind = (fm.kind ?? "").trim();
  if (!transactionId || !itemId || !TRANSACTION_KINDS.has(kind) || !(fm.timestamp ?? "").trim()) return null;
  return {
    transactionId,
    itemId,
    kind,
    rolledBack: (fm["transaction-state"] ?? "").trim().toLowerCase() === "rolled-back",
    rollbackOperationId: (fm["rollback-operation-id"] ?? "").trim() || undefined,
  };
}

function bulkTransactionRecord(record: InventoryOperationJournalRecord, target: InventoryBulkImportTransactionTarget): InventoryOperationJournalRecord {
  return { ...record, transactionPath: target.path, itemId: target.itemId, transactionId: target.transactionId, transactionRevision: target.revision };
}

/** Exact additive History must exist before a form edit can commit its source. */
export async function assertInventoryOperationTransactions(
  vault: Pick<InventoryJournalVault, "getAbstractFileByPath" | "cachedRead" | "process">,
  record: InventoryOperationJournalRecord,
): Promise<void> {
  for (const target of record.bulkTransactions ?? []) {
    if (normalizeInventoryIdentity(target.itemId) !== normalizeInventoryIdentity(record.itemId)) {
      throw new Error(`${target.path}: History belongs to another stock; review the inventory operation.`);
    }
    const evidence = await validateTransactionTarget(vault, bulkTransactionRecord(record, target), target.committedRevision);
    if (!evidence.ok || evidence.alreadyRolledBack) {
      throw new Error(`${target.path}: ${evidence.error ?? "History was rolled back"}; run inventory recovery.`);
    }
  }
}

/** Pending notes are visibly marked and excluded from normal lot History. */
export function inventoryFormHistoryState(source: string, operationId: string, state: "pending" | "committed"): string {
  const match = source.match(/^(\uFEFF?---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/);
  if (!match) throw new Error("Inventory History has no frontmatter.");
  const lines = match[2].split(/\r?\n/).filter(line => !/^(?:transaction-state|pending-operation-id):/.test(line));
  lines.push(`transaction-state: ${yamlString(state)}`, `pending-operation-id: ${yamlString(operationId)}`);
  return `${match[1]}${lines.join("\n")}${match[3]}${source.slice(match[0].length)}`;
}

/** Promote only the exact pending History after a durable, witnessed source CAS. */
export async function commitInventoryOperationTransactions(
  vault: Pick<InventoryJournalVault, "getAbstractFileByPath" | "cachedRead" | "process">,
  record: InventoryOperationJournalRecord,
): Promise<void> {
  await assertInventoryOperationTransactions(vault, record);
  for (const target of record.bulkTransactions ?? []) {
    if (!target.committedRevision) continue; // Existing import/legacy History is already final.
    const sourceFile = vault.getAbstractFileByPath(record.sourcePath);
    const source = sourceFile ? await vault.cachedRead(sourceFile) : null;
    if (source === null || computeVaultRevision(source) !== record.afterRevision
      || readInventoryOperationWitness(source) !== record.operationId) {
      throw new Error("Stock changed before History was committed; review the inventory operation.");
    }
    const file = vault.getAbstractFileByPath(target.path);
    if (!file || !vault.process) throw new Error(`${target.path}: History cannot be committed safely.`);
    await vault.process(file, latest => {
      const revision = computeVaultRevision(latest);
      if (revision === target.committedRevision) return latest;
      if (revision !== target.revision) throw new Error(`${target.path}: History changed before commit.`);
      const committed = inventoryFormHistoryState(latest, record.operationId, "committed");
      if (computeVaultRevision(committed) !== target.committedRevision) throw new Error(`${target.path}: committed History does not match its journal.`);
      return committed;
    });
  }
}

/** Preserve cancelled lot history as visible tombstones, using exact identity and CAS evidence. */
export async function retireBulkImportTransactions(
  vault: Pick<InventoryJournalVault, "getAbstractFileByPath" | "cachedRead" | "process">,
  record: InventoryOperationJournalRecord,
): Promise<string[]> {
  const failures: string[] = [];
  for (const target of record.bulkTransactions ?? []) {
    const transactionRecord = bulkTransactionRecord(record, target);
    try {
      const evidence = await validateTransactionTarget(vault, transactionRecord);
      if (evidence.absent) continue;
      if (!evidence.ok || await retireVerifiedTransaction(vault, transactionRecord, evidence) !== "rolled-back") {
        failures.push(`${target.path}: ${evidence.error ?? "lot history could not be retired"}`);
      }
    } catch (error) { failures.push(`${target.path}: ${error instanceof Error ? error.message : String(error)}`); }
  }
  return failures;
}

async function validateTransactionTarget(
  vault: Pick<InventoryJournalVault, "getAbstractFileByPath" | "cachedRead" | "process">,
  record: InventoryOperationJournalRecord,
  committedRevision?: VaultRevision,
): Promise<TransactionTargetEvidence> {
  if (!record.itemId || !record.transactionId || !record.transactionRevision) {
    return {
      ok: false,
      file: null,
      source: null,
      alreadyRolledBack: false,
      absent: false,
      error: "The journal is incomplete: it lacks the transaction identity and revision records that recovery needs.",
    };
  }
  if (!record.transactionPath || !isSafeTransactionPath(record.transactionPath)) {
    return {
      ok: false,
      file: null,
      source: null,
      alreadyRolledBack: false,
      absent: false,
      error: UNSAFE_TRANSACTION_PATH,
    };
  }
  const file = vault.getAbstractFileByPath(record.transactionPath);
  if (!file) {
    return {
      ok: false,
      file: null,
      source: null,
      alreadyRolledBack: false,
      absent: true,
      error: "Journaled transaction note is missing.",
    };
  }
  const source = await vault.cachedRead(file);
  const identity = parseTransactionIdentity(source);
  if (!identity
    || identity.transactionId !== record.transactionId
    || normalizeInventoryIdentity(identity.itemId) !== normalizeInventoryIdentity(record.itemId)) {
    return {
      ok: false,
      file,
      source,
      alreadyRolledBack: false,
      absent: false,
      error: "Journaled transaction note is not a valid matching inventory transaction.",
    };
  }
  if (computeVaultRevision(source) !== record.transactionRevision && computeVaultRevision(source) !== committedRevision) {
    // Recovery writes the transaction tombstone before advancing the journal.
    // If the renderer dies between those file-level commits, a retry must
    // recognize its own exact operation marker instead of treating the
    // tombstone as foreign content. No further transaction mutation occurs
    // on this path; any other revision drift still fails closed.
    if (identity.rolledBack && identity.rollbackOperationId === record.operationId) {
      return { ok: true, file, source, alreadyRolledBack: true, absent: false };
    }
    return {
      ok: false,
      file,
      source,
      alreadyRolledBack: false,
      absent: false,
      error: "Journaled transaction note changed after the operation; refusing to touch it.",
    };
  }
  return { ok: true, file, source, alreadyRolledBack: identity.rolledBack, absent: false };
}

/** Add an atomic, visible tombstone without deleting the original note. */
function markTransactionRolledBack(markdown: string, operationId: string): string {
  const match = markdown.match(/^(\uFEFF?---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/);
  if (!match) throw new Error("Transaction note has no frontmatter delimiter.");
  const lines = match[2].split(/\r?\n/);
  const marker = `transaction-state: ${yamlString("rolled-back")}`;
  const operation = `rollback-operation-id: ${yamlString(operationId)}`;
  const markerIndex = lines.findIndex((line) => /^transaction-state:\s*/.test(line));
  if (markerIndex >= 0) lines[markerIndex] = marker;
  else lines.push(marker);
  const operationIndex = lines.findIndex((line) => /^rollback-operation-id:\s*/.test(line));
  if (operationIndex >= 0) lines[operationIndex] = operation;
  else lines.push(operation);
  return `${match[1]}${lines.join("\n")}${match[3]}${markdown.slice(match[0].length)}`;
}

async function retireVerifiedTransaction(
  vault: Pick<InventoryJournalVault, "process">,
  record: InventoryOperationJournalRecord,
  evidence: TransactionTargetEvidence,
): Promise<InventoryOperationPhase> {
  if (!evidence.ok || !evidence.file || !evidence.source) return "needs-review";
  if (evidence.alreadyRolledBack) return "rolled-back";
  if (typeof vault.process !== "function") return "needs-review";
  await vault.process(evidence.file, (latest) => {
    if (computeVaultRevision(latest) !== record.transactionRevision) {
      throw new Error("Transaction note changed during safe rollback; refusing to modify it.");
    }
    return markTransactionRolledBack(latest, record.operationId);
  });
  return "rolled-back";
}

const PLASMID_STOCK_KEYS = ["inventory-stocks", "inventoryStocks", "inventory_stocks"] as const;

interface PlasmidRecoveryTarget {
  listKey: typeof PLASMID_STOCK_KEYS[number];
  stockIds: string[];
}

function parsePlasmidRecoveryTarget(path: string, markdown: string): PlasmidRecoveryTarget | null {
  // A journal may be hand-edited. A matching hash alone must never authorize
  // recovery to rewrite an arbitrary Markdown note, so constrain both the
  // vault-relative path and the current file's plasmid identity.
  if (!isSafeVaultMarkdownPath(path)) return null;
  const match = markdown.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return null;
  try {
    const document = parseDocument(match[1], { uniqueKeys: true });
    if (document.errors.length > 0) return null;
    const value: unknown = document.toJS({ maxAliasCount: 50 });
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const frontmatter = value as Record<string, unknown>;
    const kind = typeof frontmatter["molbio-kind"] === "string"
      ? frontmatter["molbio-kind"].trim().toLowerCase()
      : "";
    // Keep this guard aligned with the shared plasmid-block locator: both
    // backtick and tilde fences are valid Markdown, including longer runs
    // used to contain nested code examples.
    const hasPlasmidBlock = /^ {0,3}(?:`{3,}|~{3,})plasmid(?:[ \t].*)?\r?$/mu.test(markdown);
    if (kind !== "plasmid" && !hasPlasmidBlock) return null;

    const presentKeys = PLASMID_STOCK_KEYS.filter((key) => Object.prototype.hasOwnProperty.call(frontmatter, key));
    if (presentKeys.length > 1) return null;
    const listKey = presentKeys[0] ?? "inventory-stocks";
    const raw = frontmatter[listKey];
    if (raw == null) return { listKey, stockIds: [] };
    const values = Array.isArray(raw) ? raw : [raw];
    if (values.some((entry) => typeof entry !== "string")) return null;
    const stockIds = Array.from(new Set(values
      .map((entry) => (entry as string).trim())
      .filter(Boolean)));
    return { listKey, stockIds };
  } catch {
    return null;
  }
}

function isSafeVaultMarkdownPath(path: string): boolean {
  if (typeof path !== "string" || !path.endsWith(".md") || path.includes("\\") || path.startsWith("/")) return false;
  const parts = path.split("/");
  return parts.length > 0 && parts.every((part) => Boolean(part) && part !== "." && part !== "..");
}

async function convergePlasmidLink(
  vault: InventoryJournalVault,
  path: string | undefined,
  itemId: string | undefined,
  itemPath: string,
  shouldContain: boolean,
  reviewedRevision: VaultRevision | undefined,
): Promise<boolean> {
  if (!path) return true;
  if (!itemId || !reviewedRevision) return false;
  if (typeof vault.process !== "function") return false;
  const file = vault.getAbstractFileByPath(path);
  if (!file) return false;
  const normalizedItemId = normalizeInventoryIdentity(itemId);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const source = await vault.cachedRead(file);
    if (computeVaultRevision(source) !== reviewedRevision) return false;
    const parsed = parsePlasmidRecoveryTarget(path, source);
    if (!parsed) return false;
    const present = parsed.stockIds.some((id) => normalizeInventoryIdentity(id) === normalizedItemId);
    if (present === shouldContain) return true;
    const expectedRevision = computeVaultRevision(source);
    try {
      await vault.process(file, (latest) => {
        if (computeVaultRevision(latest) !== expectedRevision) {
          throw new Error(`Plasmid link target ${path} changed during recovery.`);
        }
        const latestParsed = parsePlasmidRecoveryTarget(path, latest);
        if (!latestParsed) throw new Error(`Relink target ${path} is no longer a valid plasmid note.`);
        const latestPresent = latestParsed.stockIds.some((id) => normalizeInventoryIdentity(id) === normalizedItemId);
        if (latestPresent === shouldContain) return latest;
        const nextStockIds = shouldContain
          ? [...latestParsed.stockIds, itemId]
          : latestParsed.stockIds.filter((id) => normalizeInventoryIdentity(id) !== normalizedItemId);
        // Keep the stock-note wikilinks beside the IDs in the same write.
        return syncInventoryStockNoteLinks(
          mutateInventoryFrontmatterListMarkdown(latest, latestParsed.listKey, nextStockIds),
          nextStockIds,
          shouldContain ? new Map([[itemId, itemPath]]) : new Map(),
        );
      });
      return true;
    } catch {
      // Retry only the exact reviewed revision; never adopt changed bytes.
    }
  }
  return false;
}

async function recoverRelink(
  vault: InventoryJournalVault,
  record: InventoryOperationJournalRecord,
  currentRevision: VaultRevision | null,
  sourceWitnessMatches = false,
): Promise<InventoryOperationPhase> {
  const isForward = Boolean(record.afterRevision && currentRevision === record.afterRevision);
  const isOriginal = currentRevision === record.expectedRevision;
  if (!isForward && !isOriginal) return "needs-review";
  if (record.sourceWitnessRequired && !sourceWitnessMatches) return "needs-review";
  const forward = isForward;
  const oldOk = await convergePlasmidLink(
    vault,
    record.oldPlasmidPath,
    record.itemId,
    record.sourcePath,
    !forward,
    record.oldPlasmidRevision,
  );
  const newOk = await convergePlasmidLink(
    vault,
    record.newPlasmidPath,
    record.itemId,
    record.sourcePath,
    forward,
    record.newPlasmidRevision,
  );
  if (!oldOk || !newOk) return "needs-review";
  return forward ? "committed" : "rolled-back";
}

function yamlString(value: string): string {
  return JSON.stringify(value)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function parseScalar(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      /* fall through */
    }
  }
  return trimmed.replace(/^['"]|['"]$/g, "");
}
