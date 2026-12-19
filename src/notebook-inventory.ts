/**
 * notebook-inventory.ts — Pure inventory & registry engine.
 *
 * Tube/strain/oligo/plasmid-stock tracking with structured location
 * mapping, surfaced natively (Bases-first, with markdown notes carrying
 * frontmatter as the storage layer) as a registry with vault-grade
 * portability.
 *
 * This module is the engine layer:
 *   - Defensive frontmatter parsing (loose typing, multi-shape inputs).
 *   - Aggregate counts by kind / status.
 *   - Lookup, lineage walks, candidate validation.
 *
 * Pure module: no Obsidian APIs, no DOM, no fs. The caller (HTTP bridge,
 * MCP tool, modal) supplies pre-scanned candidates filtered to molbio-kind
 * = "inventory" and consumes the structured result. Markdown writes are the
 * caller's responsibility — operations only produce note bodies.
 */

import {
  computeVaultRevision,
  normalizeVaultRevision,
  type VaultRevision,
} from "./vault-revision";
import { isRepairStubFrontmatter } from "./notebook-repair-policy";
import { isAlias, isMap, isScalar, isSeq, parseDocument } from "./plasmid/yaml-browser";
import { sanitizeVaultSegment } from "./vault-names";
import {
  applyCloningNoteMetadataUpdates,
  CLONING_PROVENANCE_KEYS,
  readStoredCloningNoteMetadata,
  readStoredInventoryTimestampDisplay,
  writeCloningNoteMetadata,
} from "./cloning-note-metadata";
import {
  RESEARCH_PRIVACY_FRONTMATTER_KEYS,
  normalizeResearchFrontmatterKey,
} from "../addons/gbrain/src/notebook-privacy.mjs";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDateTime } from "./util/local-date.ts";

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export type InventoryItemKind =
  | "tube"
  | "strain"
  | "oligo"
  | "plasmid-stock"
  | "cell-line"
  | "antibody"
  | "chemical"
  | "enzyme"
  | "kit"
  | "other";

export type InventoryStatus = "in-stock" | "low" | "depleted" | "archived" | "lost" | "needs-review";

/**
 * Files moved here by a recoverable atomic rollback are evidence, not active
 * inventory records.  Keep the namespace explicit and make the exclusion a
 * shared collector policy so every index boundary agrees about quarantine.
 */
export const INVENTORY_RECOVERY_FOLDER = "Inventory/.recovery";
export const INVENTORY_OPERATIONS_FOLDER = "Inventory/Operations";
export const INVENTORY_JOURNAL_FOLDER = "_molbio/inventory-operations";
export const INVENTORY_TRANSACTIONS_FOLDER = "Inventory/Transactions";
const NORMALIZED_RESERVED_INVENTORY_NAMESPACES = [
  INVENTORY_OPERATIONS_FOLDER,
  INVENTORY_JOURNAL_FOLDER,
  INVENTORY_TRANSACTIONS_FOLDER,
  INVENTORY_RECOVERY_FOLDER,
].map(normalizePortableInventoryNamespace);

/** Durable source-side witness used by multi-file inventory journal recovery. */
const INVENTORY_OPERATION_WITNESS_RE = /(?:^|\r?\n)(?:%%\s*molbio-inventory-operation:\s*([A-Za-z0-9][A-Za-z0-9._-]{1,127})\s*%%|<!--\s*molbio-inventory-operation:\s*([A-Za-z0-9][A-Za-z0-9._-]{1,127})\s*-->)\s*$/u;

/**
 * Stamp the latest inventory operation on a note without touching its
 * frontmatter or user-authored body. The marker is deliberately plain
 * Markdown so it survives sync/history and can be checked without a vault
 * parser during crash recovery.
 */
export function stampInventoryOperationWitness(markdown: string, operationId: string): string {
  if (typeof markdown !== "string") throw new Error("markdown is required");
  if (typeof operationId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/u.test(operationId)) {
    throw new Error("operationId is not a safe inventory operation identity");
  }
  const marker = `%% molbio-inventory-operation: ${operationId} %%`;
  const withoutPrevious = markdown.replace(
    /(?:\r?\n)?(?:%%\s*molbio-inventory-operation:\s*[A-Za-z0-9][A-Za-z0-9._-]{1,127}\s*%%|<!--\s*molbio-inventory-operation:\s*[A-Za-z0-9][A-Za-z0-9._-]{1,127}\s*-->)(?=\s*$)/gu,
    "",
  );
  const newline = /\r\n/.test(markdown) ? "\r\n" : "\n";
  const base = withoutPrevious.endsWith("\n") || withoutPrevious.endsWith("\r")
    ? withoutPrevious.replace(/[\r\n]+$/u, "")
    : withoutPrevious;
  return `${base}${newline}${marker}${newline}`;
}

export function readInventoryOperationWitness(markdown: string): string | null {
  if (typeof markdown !== "string") return null;
  const match = markdown.match(INVENTORY_OPERATION_WITNESS_RE);
  return match?.[1] ?? match?.[2] ?? null;
}

export function isInventoryRecoveryPath(path: unknown): boolean {
  return isInventoryReservedNamespacePath(path, [INVENTORY_RECOVERY_FOLDER]);
}

/**
 * One portable boundary for plugin-owned inventory namespaces. Windows and
 * some sync providers fold case and ignore trailing dots/spaces, so aliases
 * such as `Inventory/Transactions. ` must be treated exactly like the
 * canonical folder. Callers may provide a narrower namespace list when they
 * intentionally operate on one of these stores (for example recovery).
 */
export function isInventoryReservedNamespacePath(
  path: unknown,
  namespaces?: readonly string[],
): boolean {
  if (typeof path !== "string") return false;
  const normalized = normalizePortableInventoryNamespace(path.trim().replace(/^\/+/, ""));
  const reservedNamespaces = namespaces ? namespaces.map(normalizePortableInventoryNamespace) : NORMALIZED_RESERVED_INVENTORY_NAMESPACES;
  return reservedNamespaces.some((reserved) => {
    return normalized === reserved || normalized.startsWith(`${reserved}/`);
  });
}

export type InventoryTransactionKind =
  | "created"
  | "restocked"
  | "adjusted"
  | "reconciled"
  | "merged"
  | "freeze-cycle"
  | "transferred"
  | "moved"
  | "reserved"
  | "released"
  | "aliquoted"
  | "used"
  | "depleted"
  | "disposed"
  | "thawed"
  | "status-change"
  | "note";

export interface InventoryLocation {
  /** Facility / room / freezer name (top-level location). */
  freezer?: string;
  /** Shelf / drawer within the freezer. */
  shelf?: string;
  /** Box / rack within the shelf. */
  box?: string;
  /** Position within the box (e.g., "A1", "C7"). */
  well?: string;
  /** Free-form notes if the structured fields don't fit. */
  notes?: string;
}

export interface InventoryItem {
  /** Vault-relative path of the inventory note (e.g., "Inventory/PL-20260508-1234.md"). */
  path: string;
  /** Stable ID — typically the basename without .md. */
  id: string;
  kind: InventoryItemKind;
  /** Human-readable display name. */
  name: string;
  status: InventoryStatus;
  location: InventoryLocation;
  /** Concentration if applicable (e.g., "100 ng/uL", "10 mM"). */
  concentration?: string;
  /** Oligo or other stored material sequence, when supplied. */
  sequence?: string;
  /** Volume / amount remaining (e.g., "50 uL", "2 boxes"). */
  amount?: string;
  /** Expiry date as YYYY-MM-DD. */
  expiry?: string;
  vendor?: string;
  catalog?: string;
  lot?: string;
  barcode?: string;
  receivedAt?: string;
  openedAt?: string;
  owner?: string;
  biosafety?: string;
  storageTemp?: string;
  freezeThawCount?: number;
  /** When this item was registered (epoch ms). */
  createdAt: number;
  /** Last modified (epoch ms). */
  updatedAt?: number;
  /** Optional vault paths for items derived from this one (e.g., aliquots). */
  derivativeOf?: string;
  /** Optional plasmid path this stock represents (only for kind="plasmid-stock"). */
  plasmidPath?: string;
  /** Stable baseline used for low-stock policy calculations. */
  initialAmount?: string;
  /** Absolute amount at which this item should be considered low. */
  reorderThresholdAmount?: string;
  /** Fraction of initialAmount at which this item should be considered low. */
  reorderThresholdPercent?: number;
  /** Optional target amount to request when restocking. */
  reorderTargetAmount?: string;
  /** Generated repair stub; never eligible for active inventory operations. */
  repairStub?: boolean;
  /** Free-form notes / source / lot number / supplier. */
  notes?: string;
  /** Tags for search (e.g., ["GFP", "local-stock"]). */
  tags?: string[];
}

export interface InventoryTransaction {
  id: string;
  itemId: string;
  kind: InventoryTransactionKind;
  timestamp: string;
  actor?: string;
  amountDelta?: string;
  remainingAmount?: string;
  fromLocation?: InventoryLocation;
  toLocation?: InventoryLocation;
  status?: InventoryStatus;
  /** Stable ids of every source consumed by a merge, including itemId. */
  sourceItemIds?: string[];
  /** Canonical vault paths for merge sources, when known. */
  sourcePaths?: string[];
  outputItemId?: string;
  outputPath?: string;
  reason?: string;
  note?: string;
  protocolRun?: string;
  lot?: string;
  barcode?: string;
}

export interface InventoryTransactionBuildInput {
  item: InventoryItem;
  transaction: Partial<InventoryTransaction> & { kind: InventoryTransactionKind };
  now?: string;
}

export interface InventoryTransactionResult {
  transaction: InventoryTransaction;
  item: InventoryItem;
  markdown: string;
  warnings: string[];
  /**
   * Explicitly prevents callers from mistaking lineage validation for a
   * multi-note commit. `multi-note-required` means this result only updates
   * the source item; a caller must provide a separate CAS+journal workflow
   * before claiming destination/source notes were changed.
   */
  commitScope: "source-note-only" | "multi-note-required";
}

export interface InventoryIndexInput {
  member?: boolean;
  knownStock?: (path: string, id: string) => boolean;
  /** Inventory note candidates (vault scan filtered to molbio-kind: inventory). */
  candidates: ReadonlyArray<{
    path: string;
    frontmatter: Record<string, unknown> | null | undefined;
  }>;
  /**
   * Optional reference epoch (ms) used to determine expiry. Defaults to
   * `Date.now()`. Pure callers (tests) inject a deterministic value.
   */
  now?: number;
}

export interface InventoryIndexResult {
  items: InventoryItem[];
  countsByKind: Record<InventoryItemKind, number>;
  countsByStatus: Record<InventoryStatus, number>;
  /** Items running low or depleted (status low / depleted). */
  needsRestock: InventoryItem[];
  /** Items past expiry. */
  expired: InventoryItem[];
  /** Vault-wide identity resolutions. Missing and duplicate records are quarantined. */
  identityResolutions: InventoryIdentityResolution[];
  /** Records intentionally excluded from active inventory views pending repair. */
  quarantined: InventoryQuarantinedRecord[];
  warnings: string[];
}

type InventoryCandidate = InventoryIndexInput["candidates"][number];
interface InventoryIndexAux {
  byPath: Map<string, InventoryItem>;
  resolutionKeyByPath: Map<string, string>;
  byNormalizedId: Map<string, Set<string>>;
}
const inventoryKnownStocks = new WeakMap<InventoryIndexResult, Pick<InventoryIndexInput, "knownStock" | "member">>();
const inventoryIndexCandidates = new WeakMap<InventoryIndexResult, Map<string, InventoryCandidate>>();
const inventoryIndexAux = new WeakMap<InventoryIndexResult, InventoryIndexAux>();

/** Return the frontmatter snapshot captured for one indexed inventory path, or null. */
export function getInventoryIndexFrontmatter(
  index: InventoryIndexResult,
  path: string,
): Readonly<Record<string, unknown>> | null {
  const fm = inventoryIndexCandidates.get(index)?.get(path)?.frontmatter;
  return isInventoryFrontmatter(fm) ? fm : null;
}

/** O(1) check whether a vault path is tracked in this inventory index snapshot. */
export function hasInventoryIndexPath(
  index: InventoryIndexResult,
  path: string,
): boolean {
  const candidates = inventoryIndexCandidates.get(index);
  if (candidates) return candidates.has(path);
  return index.identityResolutions.some((entry) => entry.path === path);
}

function comparePathCodeUnit(a: { path: string }, b: { path: string }): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

function compareItemCodeUnit(a: InventoryItem, b: InventoryItem): number {
  if (a.path !== b.path) return a.path < b.path ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function candidateResolutionKey(candidate: InventoryCandidate | undefined): string | null {
  if (!candidate || typeof candidate.path !== "string") return null;
  const path = candidate.path.trim();
  if (!path || !isSafeInventoryNotePath(path) || isInventoryReservedNamespacePath(path)) return null;
  const fm = isInventoryFrontmatter(candidate.frontmatter) ? candidate.frontmatter : {};
  const parsedId = parseIdWithState(fm, path);
  if (isRepairStubFrontmatter(fm)) return normalizedIdentity(parsedId.id);
  return parsedId.hasStableId ? normalizedIdentity(parsedId.id) : `missing:${path}`;
}

function getInventoryIndexAux(index: InventoryIndexResult): InventoryIndexAux {
  const cached = inventoryIndexAux.get(index);
  if (cached) return cached;
  const byPath = new Map<string, InventoryItem>();
  for (let i = 0; i < index.items.length; i++) {
    const item = index.items[i];
    byPath.set(item.path, item);
  }
  const resolutionKeyByPath = new Map<string, string>();
  const byNormalizedId = new Map<string, Set<string>>();
  for (let i = 0; i < index.identityResolutions.length; i++) {
    const entry = index.identityResolutions[i];
    const key = entry.state === "missing" ? `missing:${entry.path}` : normalizedIdentity(entry.id);
    resolutionKeyByPath.set(entry.path, key);
    let paths = byNormalizedId.get(key);
    if (!paths) {
      paths = new Set<string>();
      byNormalizedId.set(key, paths);
    }
    paths.add(entry.path);
  }
  const aux: InventoryIndexAux = { byPath, resolutionKeyByPath, byNormalizedId };
  inventoryIndexAux.set(index, aux);
  return aux;
}

function mergeFilteredSorted<T extends { path: string }>(
  existing: readonly T[],
  removedPaths: ReadonlySet<string>,
  addedSorted: readonly T[],
  compare: (a: T, b: T) => number,
): T[] {
  const out: T[] = [];
  let i = 0;
  let j = 0;
  const n = existing.length;
  const m = addedSorted.length;
  while (i < n && j < m) {
    const left = existing[i];
    if (removedPaths.has(left.path)) {
      i++;
      continue;
    }
    const right = addedSorted[j];
    if (compare(left, right) <= 0) {
      out.push(left);
      i++;
    } else {
      out.push(right);
      j++;
    }
  }
  while (i < n) {
    const left = existing[i++];
    if (!removedPaths.has(left.path)) out.push(left);
  }
  while (j < m) {
    out.push(addedSorted[j++]);
  }
  return out;
}

/** Apply a batch of path additions, updates, and deletions in one index transition. */
export function updateInventoryIndexPaths(
  index: InventoryIndexResult,
  updates: ReadonlyMap<string, Record<string, unknown> | null>,
  now: Date | number = Date.now(),
): InventoryIndexResult {
  const previous = inventoryIndexCandidates.get(index);
  if (!previous) throw new Error("Inventory index has no candidate snapshot");
  if (updates.size === 0) return index;

  const nowMs = now instanceof Date
    ? (Number.isFinite(now.getTime()) ? now.getTime() : Date.now())
    : (typeof now === "number" && Number.isFinite(now) ? now : Date.now());
  const candidates = new Map(previous);
  const aux = getInventoryIndexAux(index);
  const affectedPaths = new Set<string>();
  const affectedKeys = new Set<string>();

  for (const [rawPath, frontmatter] of updates) {
    const path = typeof rawPath === "string" ? rawPath.trim() : "";
    if (!path) continue;
    affectedPaths.add(path);
    const oldKey = aux.resolutionKeyByPath.get(path) ?? candidateResolutionKey(previous.get(path));
    if (oldKey !== null) affectedKeys.add(oldKey);
    if (frontmatter && isSafeInventoryNotePath(path) && !isInventoryReservedNamespacePath(path)) {
      const nextCandidate: InventoryCandidate = { path, frontmatter };
      candidates.set(path, nextCandidate);
      const newKey = candidateResolutionKey(nextCandidate);
      if (newKey !== null) affectedKeys.add(newKey);
    } else {
      candidates.delete(path);
    }
  }

  if (affectedPaths.size === 0) return index;

  for (const key of affectedKeys) {
    const groupPaths = aux.byNormalizedId.get(key);
    if (groupPaths) {
      for (const candidatePath of groupPaths) affectedPaths.add(candidatePath);
    }
  }

  const before: InventoryCandidate[] = [];
  const after: InventoryCandidate[] = [];
  for (const candidatePath of affectedPaths) {
    const prev = previous.get(candidatePath);
    if (prev) before.push(prev);
    const curr = candidates.get(candidatePath);
    if (curr) after.push(curr);
  }

  const knownStock = inventoryKnownStocks.get(index);
  const oldGroup = before.length > 0
    ? buildInventoryIndex({ candidates: before, now: nowMs, ...knownStock })
    : null;
  const newGroup = after.length > 0
    ? buildInventoryIndex({ candidates: after, now: nowMs, ...knownStock })
    : null;

  const items = mergeFilteredSorted(index.items, affectedPaths, newGroup?.items ?? [], compareItemCodeUnit);
  const countsByKind = { ...index.countsByKind };
  const countsByStatus = { ...index.countsByStatus };
  for (const item of oldGroup?.items ?? []) {
    countsByKind[item.kind]--;
    countsByStatus[item.status]--;
  }
  for (const item of newGroup?.items ?? []) {
    countsByKind[item.kind]++;
    countsByStatus[item.status]++;
  }

  let warnings: string[];
  if ((oldGroup?.warnings.length ?? 0) === 0 && (newGroup?.warnings.length ?? 0) === 0) {
    warnings = index.warnings.slice();
  } else {
    const removeCounts = new Map<string, number>();
    for (const warning of oldGroup?.warnings ?? []) {
      removeCounts.set(warning, (removeCounts.get(warning) ?? 0) + 1);
    }
    warnings = [];
    for (const warning of index.warnings) {
      const remaining = removeCounts.get(warning) ?? 0;
      if (remaining > 0) {
        removeCounts.set(warning, remaining - 1);
        continue;
      }
      warnings.push(warning);
    }
    for (const warning of newGroup?.warnings ?? []) warnings.push(warning);
    warnings.sort();
  }

  const next: InventoryIndexResult = {
    items,
    countsByKind,
    countsByStatus,
    needsRestock: mergeFilteredSorted(index.needsRestock, affectedPaths, newGroup?.needsRestock ?? [], comparePathCodeUnit),
    expired: mergeFilteredSorted(index.expired, affectedPaths, newGroup?.expired ?? [], comparePathCodeUnit),
    identityResolutions: mergeFilteredSorted(
      index.identityResolutions,
      affectedPaths,
      newGroup?.identityResolutions ?? [],
      comparePathCodeUnit,
    ),
    quarantined: mergeFilteredSorted(
      index.quarantined,
      affectedPaths,
      newGroup?.quarantined ?? [],
      comparePathCodeUnit,
    ),
    warnings,
  };

  // Copy-on-write auxiliary maps so the previous index snapshot remains immutable.
  const nextByPath = new Map(aux.byPath);
  const nextResolutionKeyByPath = new Map(aux.resolutionKeyByPath);
  const nextByNormalizedId = new Map(aux.byNormalizedId);
  const detachedSets = new Set<string>();
  const mutableSetFor = (key: string): Set<string> => {
    let set = nextByNormalizedId.get(key);
    if (!set) {
      set = new Set<string>();
      nextByNormalizedId.set(key, set);
      detachedSets.add(key);
    } else if (!detachedSets.has(key)) {
      set = new Set(set);
      nextByNormalizedId.set(key, set);
      detachedSets.add(key);
    }
    return set;
  };

  for (const candidatePath of affectedPaths) {
    nextByPath.delete(candidatePath);
    const prevKey = nextResolutionKeyByPath.get(candidatePath);
    if (prevKey !== undefined) {
      nextResolutionKeyByPath.delete(candidatePath);
      const set = mutableSetFor(prevKey);
      set.delete(candidatePath);
      if (set.size === 0) nextByNormalizedId.delete(prevKey);
    }
  }
  for (const item of newGroup?.items ?? []) {
    nextByPath.set(item.path, item);
  }
  for (const entry of newGroup?.identityResolutions ?? []) {
    const key = entry.state === "missing" ? `missing:${entry.path}` : normalizedIdentity(entry.id);
    nextResolutionKeyByPath.set(entry.path, key);
    mutableSetFor(key).add(entry.path);
  }

  inventoryIndexCandidates.set(next, candidates);
  inventoryIndexAux.set(next, {
    byPath: nextByPath,
    resolutionKeyByPath: nextResolutionKeyByPath,
    byNormalizedId: nextByNormalizedId,
  });
  if (knownStock) inventoryKnownStocks.set(next, knownStock);
  return next;
}

/** Replace one candidate without reparsing unrelated inventory notes. */
export function updateInventoryIndexPath(
  index: InventoryIndexResult,
  path: string,
  frontmatter: Record<string, unknown> | null,
  now: number | Date = Date.now(),
): InventoryIndexResult {
  return updateInventoryIndexPaths(index, new Map([[path, frontmatter]]), now);
}

export type InventoryIdentityState = "unique" | "missing" | "duplicate" | "repair-stub";

export interface InventoryIdentityResolution {
  state: InventoryIdentityState;
  /** Stable id when one was present; empty for a missing-id record. */
  id: string;
  /** All vault paths claiming this id for duplicate resolutions. */
  paths: string[];
  /** Path of the candidate represented by this resolution. */
  path: string;
}

export interface InventoryQuarantinedRecord {
  path: string;
  /** Best-effort display id; this is not treated as a stable identity. */
  id?: string;
  state: "missing" | "duplicate" | "repair-stub" | "invalid";
  duplicatePaths?: string[];
  outsideTeam?: boolean;
  reason: string;
}

export type InventoryCustomPropertyScalar = string | number | boolean;
export type InventoryCustomPropertyValue = InventoryCustomPropertyScalar | readonly string[];
export type InventoryCustomPropertiesPatch = Record<string, InventoryCustomPropertyValue | null>;

/** A mutation patch accepts null to explicitly remove an optional field. */
export type InventoryItemMutationPatch = {
  [K in keyof InventoryItem]?: InventoryItem[K] | null;
};

export interface InventoryMarkdownMutationOptions {
  /** Strong revision of the complete source note captured before editing. */
  expectedRevision?: string;
  /** Timestamp used for updatedAt. Defaults to Date.now(). */
  now?: number;
  /** Bulk import retains the user's exact validated plasmid link spelling. */
  preservePlasmidLink?: boolean;
  /** Replay version-1 box journals written before location edits preserved metadata. Recovery only. */
  legacyLocationMetadataMigration?: boolean;
  /** Validated custom frontmatter properties to set or remove (`null` deletes). */
  customProperties?: InventoryCustomPropertiesPatch;
}

export interface InventoryMarkdownMutationResult {
  item: InventoryItem;
  markdown: string;
  beforeRevision: VaultRevision;
  afterRevision: VaultRevision;
  changedFields: string[];
}

export class InventoryRevisionConflictError extends Error {
  readonly code = "INVENTORY_REVISION_CONFLICT" as const;
  constructor(
    public readonly expectedRevision: string,
    public readonly actualRevision: VaultRevision,
  ) {
    super(`Inventory note changed during mutation (expected ${expectedRevision}, found ${actualRevision}).`);
    this.name = "InventoryRevisionConflictError";
  }
}

export interface InventoryLookupQuery {
  /** Match by id (exact). */
  id?: string;
  /** Match by name (case-insensitive substring). */
  nameContains?: string;
  /** Filter by kind. */
  kind?: InventoryItemKind;
  /** Filter by location (any field substring match). */
  locationContains?: string;
  /** Filter by tag. */
  tag?: string;
  /** Filter by status. */
  status?: InventoryStatus;
}

export interface InventoryValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

// ────────────────────────────────────────────────────────────────────────────
// Constants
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
const TERMINAL_STATUSES: ReadonlySet<InventoryStatus> = new Set(["archived", "lost"]);
const UNKNOWN_AMOUNT_PATTERN = /^(?:unknown|not[ _-]?known|not[ _-]?recorded|unrecorded)$/i;

/**
 * Amounts are stored as strings, so binary floating-point arithmetic is not
 * an acceptable mutation primitive: 0.00001 uL must not disappear merely
 * because a formatter rounded the result to four places.  The parser below
 * keeps a signed decimal coefficient plus a base-10 power and only projects
 * to `number` for policy ratios/compatibility fields.
 */
const MAX_AMOUNT_LITERAL_DIGITS = 1024;
const MAX_AMOUNT_LITERAL_EXPONENT = 10_000;

interface DecimalValue {
  coefficient: bigint;
  power: number;
}

interface ParsedAmount {
  /** Number projection retained for legacy callers; comparisons use decimal. */
  value: number;
  unit: string | undefined;
  decimal: DecimalValue;
}

// ────────────────────────────────────────────────────────────────────────────
// Public builder
// ────────────────────────────────────────────────────────────────────────────

// Array.isArray alone widens readonly inputs to an untyped mutable array.
function isInventoryList<T>(values: readonly T[] | undefined): values is readonly T[] {
  return Array.isArray(values);
}

function isInventoryFrontmatter(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function buildInventoryIndex(input: InventoryIndexInput): InventoryIndexResult {
  const parsedItems: Array<{
    item: InventoryItem;
    hasStableId: boolean;
    isRepairStub: boolean;
    validationErrors: string[];
  }> = [];
  const warnings: string[] = [];

  const candidates = input && isInventoryList(input.candidates) ? input.candidates : [];
  const now = typeof input?.now === "number" && Number.isFinite(input.now) ? input.now : Date.now();
  const seenPaths = new Set<string>();
  const candidateSnapshot = new Map<string, InventoryCandidate>();
  const seenIds = new Map<string, string[]>();

  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object") {
      warnings.push("Inventory candidate is not an object; skipped");
      continue;
    }
    const path = typeof candidate.path === "string" ? candidate.path.trim() : "";
    if (!path) {
      warnings.push("Inventory candidate is missing a path; skipped");
      continue;
    }
    if (!isSafeInventoryNotePath(path)) {
      warnings.push(`Inventory path ${path} is not a safe vault-relative Markdown path; skipped`);
      continue;
    }
    // Recoverable rollback artifacts retain their original inventory note
    // bytes but live outside the active registry namespace.  Exclude them at
    // the pure-index boundary as well as in the Obsidian collector, so bridge
    // and MCP callers cannot accidentally reactivate a quarantined file.
    if (isInventoryReservedNamespacePath(path)) continue;
    if (seenPaths.has(path)) {
      warnings.push(`Inventory path ${path} appears more than once; later entries skipped`);
      continue;
    }
    seenPaths.add(path);
    candidateSnapshot.set(path, candidate.path === path ? candidate : { path, frontmatter: candidate.frontmatter });

    const fm = isInventoryFrontmatter(candidate.frontmatter) ? candidate.frontmatter : {};

    const parsedId = parseIdWithState(fm, path);
    const id = parsedId.id;
    // `needs-review` is a real lifecycle status for an otherwise valid
    // record. Only the explicit repair-stub marker quarantines a note; a
    // status-only review flag remains visible to the repair workflow.
    const isRepairStub = isRepairStubFrontmatter(fm);
    if (parsedId.hasStableId) {
      const paths = seenIds.get(normalizedIdentity(id)) ?? [];
      paths.push(path);
      seenIds.set(normalizedIdentity(id), paths);
    }

    const kind = parseKind(fm);
    const name = parseName(fm, id);
    const statusState = parseStatusWithState(fm);
    const status = statusState.status;
    const location = parseLocation(fm);

    const concentration = parseStringField(fm, ["concentration", "conc"]);
    const sequence = parseStringField(fm, ["sequence", "oligo-sequence"]);
    const amount = parseStringField(fm, ["amount", "volume", "qty", "quantity"]);
    const expiry = parseExpiry(fm);
    const vendor = parseStringField(fm, ["vendor", "supplier"]);
    const catalog = parseStringField(fm, ["catalog", "catalogNumber", "catalog_number", "sku"]);
    const lot = parseStringField(fm, ["lot", "lotNumber", "lot_number", "batch"]);
    const barcode = parseStringField(fm, ["barcode", "qr", "qrCode", "qr_code"]);
    const receivedAt = parseIsoDateField(fm, ["receivedAt", "received_at", "received"]);
    const openedAt = parseIsoDateField(fm, ["openedAt", "opened_at", "opened"]);
    const owner = parseStringField(fm, ["owner", "responsible", "custodian"]);
    const biosafety = parseStringField(fm, ["biosafety", "bsl", "hazard"]);
    const storageTemp = parseStringField(fm, ["storageTemp", "storage_temp", "temperature"]);
    const freezeThawCount = parseNumberField(fm, ["freezeThawCount", "freeze_thaw_count", "thaws"]);
    const createdAt = parseEpoch(fm, ["createdAt", "created_at", "created"], now);
    const updatedAt = parseEpoch(fm, ["updatedAt", "updated_at", "updated", "modified"], undefined);
    const derivativeOf = parseStringField(fm, ["derivativeOf", "derivative_of", "parent", "parentPath"]);
    const plasmidPath = parseInventoryPlasmidLink(parseStringField(fm, ["plasmidPath", "plasmid-path", "plasmid_path", "plasmid"]));
    const notes = parseStringField(fm, ["notes", "description", "summary"]);
    const tags = parseTags(fm);

    if (kind === "plasmid-stock" && !plasmidPath) {
      warnings.push(`Inventory item ${id} (${path}) has kind plasmid-stock but no plasmidPath`);
    }
    if (expiry !== undefined && !isValidIsoDate(expiry)) {
      warnings.push(`Inventory item ${id} (${path}) has invalid expiry "${expiry}"; expected YYYY-MM-DD`);
    }

    const item: InventoryItem = {
      path,
      id,
      kind,
      name,
      status,
      location,
      createdAt,
    };
    if (concentration !== undefined) item.concentration = concentration;
    if (sequence !== undefined) item.sequence = sequence;
    if (amount !== undefined) item.amount = amount;
    if (expiry !== undefined) item.expiry = expiry;
    if (vendor !== undefined) item.vendor = vendor;
    if (catalog !== undefined) item.catalog = catalog;
    if (lot !== undefined) item.lot = lot;
    if (barcode !== undefined) item.barcode = barcode;
    if (receivedAt !== undefined) item.receivedAt = receivedAt;
    if (openedAt !== undefined) item.openedAt = openedAt;
    if (owner !== undefined) item.owner = owner;
    if (biosafety !== undefined) item.biosafety = biosafety;
    if (storageTemp !== undefined) item.storageTemp = storageTemp;
    if (freezeThawCount !== undefined) item.freezeThawCount = freezeThawCount;
    if (updatedAt !== undefined) item.updatedAt = updatedAt;
    if (derivativeOf !== undefined) item.derivativeOf = derivativeOf;
    if (plasmidPath !== undefined) item.plasmidPath = plasmidPath;
    const initialAmount = parseStringField(fm, ["initialAmount", "initial_amount", "startingAmount", "baselineAmount"]);
    const reorderThresholdAmount = parseStringField(fm, ["reorderThresholdAmount", "reorder_threshold_amount", "lowStockAmount", "low_stock_amount"]);
    const reorderThresholdPercent = parseNumberField(fm, ["reorderThresholdPercent", "reorder_threshold_percent", "lowStockPercent", "low_stock_percent"]);
    const reorderTargetAmount = parseStringField(fm, ["reorderTargetAmount", "reorder_target_amount", "restockTarget", "restock_target"]);
    if (initialAmount !== undefined) item.initialAmount = initialAmount;
    if (reorderThresholdAmount !== undefined) item.reorderThresholdAmount = reorderThresholdAmount;
    if (reorderThresholdPercent !== undefined) item.reorderThresholdPercent = reorderThresholdPercent > 1 ? reorderThresholdPercent / 100 : reorderThresholdPercent;
    if (reorderTargetAmount !== undefined) item.reorderTargetAmount = reorderTargetAmount;
    if (isRepairStub) {
      item.repairStub = true;
      item.status = "needs-review";
    }
    if (notes !== undefined) item.notes = notes;
    if (tags !== undefined) item.tags = tags;

    // Identity-valid notes with unsafe stock quantities remain visible in the
    // Health queue, but never enter action-enabled inventory views. Other
    // recoverable metadata issues (for example an invalid expiry) retain the
    // established warning-only behavior.
    const policyValidation = validateInventoryPolicy(item);
    const invalidFreezeThawCount = hasFieldWithInvalidNonNegativeInteger(
      fm,
      ["freezeThawCount", "freeze_thaw_count", "thaws"],
    );
    const invalidPolicyPercent = hasFieldWithInvalidNumber(
      fm,
      ["reorderThresholdPercent", "reorder_threshold_percent", "lowStockPercent", "low_stock_percent"],
    );
    const validationErrors = [
      ...validateInventoryAmount(item.amount, item.status),
      ...policyValidation,
      ...(statusState.error ? [statusState.error] : []),
      ...(invalidFreezeThawCount
        ? ["freezeThawCount must be a non-negative safe integer when provided"]
        : []),
      ...(invalidPolicyPercent
        ? ["reorderThresholdPercent must be a finite number between 0 and 1 when provided"]
        : []),
    ];
    parsedItems.push({ item, hasStableId: parsedId.hasStableId, isRepairStub, validationErrors });
  }

  const teamCopies = new Map<string, string[]>(), teamHeld = new Map<string, string>();
  if (typeof input.knownStock === "function") for (const [id, paths] of seenIds) {
    if (paths.length < 2) continue;
    const held = paths.filter(path => input.knownStock!(path, id));
    if (held.length === 1) {
      seenIds.set(id, held);
      for (const path of paths) if (path !== held[0]) { teamCopies.set(path, paths); teamHeld.set(path, held[0]); }
    }
  }
  const identityResolutions: InventoryIdentityResolution[] = [];
  const quarantined: InventoryQuarantinedRecord[] = [];
  for (const { item, hasStableId, isRepairStub, validationErrors } of parsedItems) {
    if (teamCopies.has(item.path)) {
      identityResolutions.push({ state: "duplicate", id: item.id, path: item.path, paths: teamCopies.get(item.path)! });
      quarantined.push({ path: item.path, id: item.id, state: "duplicate", outsideTeam: true,
        reason: `${item.path} has the stock ID of ${teamHeld.get(item.path)}, the note the team record holds. ${input.member ? "Only the team hub can delete it." : "If it is a sync service's copy, delete it. If it is a different stock, delete it too, then add that stock through Team inventory."}` });
      continue;
    }
    if (isRepairStub) {
      identityResolutions.push({ state: "repair-stub", id: item.id, paths: [item.path], path: item.path });
      quarantined.push({
        path: item.path,
        id: item.id || undefined,
        state: "repair-stub",
        reason: "This inventory note was created to repair a missing link and is incomplete; review it before activating it.",
      });
      warnings.push(`Inventory note ${item.path} was created to repair a missing link; it stays quarantined until reviewed`);
      continue;
    }
    if (!hasStableId) {
      identityResolutions.push({ state: "missing", id: "", paths: [item.path], path: item.path });
      quarantined.push({
        path: item.path,
        id: item.id || undefined,
        state: "missing",
        reason: "Inventory note has no explicit stable id; assign one before activating it.",
      });
      warnings.push(`Inventory note ${item.path} has no stable id; quarantined until repaired`);
      continue;
    }
    const paths = seenIds.get(normalizedIdentity(item.id)) ?? [item.path];
    if (paths.length > 1) {
      identityResolutions.push({ state: "duplicate", id: item.id, paths: [...paths].sort(), path: item.path });
      quarantined.push({
        path: item.path,
        id: item.id,
        state: "duplicate",
        duplicatePaths: [...paths].sort(),
        reason: `Stable id "${item.id}" is claimed by multiple inventory notes; deliberate repair is required.`,
      });
      continue;
    }
    identityResolutions.push({ state: "unique", id: item.id, paths: [item.path], path: item.path });
    if (validationErrors.length > 0) {
      quarantined.push({
        path: item.path,
        id: item.id,
        state: "invalid",
        reason: `Inventory record is invalid: ${validationErrors.join("; ")}.`,
      });
      warnings.push(`Inventory note ${item.path} is invalid and was quarantined: ${validationErrors.join("; ")}`);
    }
  }

  const items = parsedItems
    .filter(({ item, hasStableId, isRepairStub, validationErrors }) => (
      !isRepairStub && !teamCopies.has(item.path)
      && hasStableId
      && validationErrors.length === 0
      && (seenIds.get(normalizedIdentity(item.id))?.length ?? 0) === 1
    ))
    .map(({ item }) => item);

  // Stable ordering: by path then by id.
  items.sort((a, b) => {
    if (a.path !== b.path) return a.path < b.path ? -1 : 1;
    if (a.id !== b.id) return a.id < b.id ? -1 : 1;
    return 0;
  });

  const countsByKind = emptyKindCounts();
  const countsByStatus = emptyStatusCounts();
  const needsRestock: InventoryItem[] = [];
  const expired: InventoryItem[] = [];

  for (const item of items) {
    countsByKind[item.kind] = (countsByKind[item.kind] ?? 0) + 1;
    countsByStatus[item.status] = (countsByStatus[item.status] ?? 0) + 1;
    if (item.status === "low" || item.status === "depleted" || item.status === "lost") {
      needsRestock.push(item);
    }
    if (item.expiry && isExpired(item.expiry, now)) {
      expired.push(item);
    }
  }

  const result: InventoryIndexResult = {
    items,
    countsByKind,
    countsByStatus,
    needsRestock,
    expired,
    identityResolutions: identityResolutions.sort(comparePathCodeUnit),
    quarantined: quarantined.sort(comparePathCodeUnit),
    warnings: warnings.sort(),
  };
  if (typeof input.knownStock === "function") inventoryKnownStocks.set(result, { knownStock: input.knownStock, member: input.member });
  inventoryIndexCandidates.set(result, candidateSnapshot);
  return result;
}

// ────────────────────────────────────────────────────────────────────────────
// Lookup
// ────────────────────────────────────────────────────────────────────────────

export function findInventoryItems(
  items: ReadonlyArray<InventoryItem>,
  query: InventoryLookupQuery,
): InventoryItem[] {
  if (!isInventoryList(items)) return [];
  const q = query ?? {};
  const id = typeof q.id === "string" && q.id.trim() ? normalizedIdentity(q.id) : undefined;
  const nameContainsRaw = typeof q.nameContains === "string" && q.nameContains.trim() ? q.nameContains.trim().toLowerCase() : undefined;
  const kind = typeof q.kind === "string" && KIND_SET.has(q.kind) ? (q.kind) : undefined;
  const locationContainsRaw = typeof q.locationContains === "string" && q.locationContains.trim() ? q.locationContains.trim().toLowerCase() : undefined;
  const tagRaw = typeof q.tag === "string" && q.tag.trim() ? q.tag.trim().toLowerCase() : undefined;
  const status = typeof q.status === "string" && STATUS_SET.has(q.status) ? (q.status) : undefined;

  const out: InventoryItem[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    if (id !== undefined && normalizedIdentity(item.id) !== id) continue;
    if (nameContainsRaw !== undefined && !item.name.toLowerCase().includes(nameContainsRaw)) continue;
    if (kind !== undefined && item.kind !== kind) continue;
    if (status !== undefined && item.status !== status) continue;
    if (locationContainsRaw !== undefined) {
      const loc = item.location ?? {};
      const haystack = [loc.freezer, loc.shelf, loc.box, loc.well, loc.notes]
        .filter((value): value is string => typeof value === "string" && value.length > 0)
        .join(" | ")
        .toLowerCase();
      if (!haystack.includes(locationContainsRaw)) continue;
    }
    if (tagRaw !== undefined) {
      const tags: ReadonlyArray<string> = Array.isArray(item.tags) ? item.tags : [];
      const matched = tags.some((tag: string) => typeof tag === "string" && tag.toLowerCase() === tagRaw);
      if (!matched) continue;
    }
    out.push(item);
  }
  return out;
}

// ────────────────────────────────────────────────────────────────────────────
// Lineage
// ────────────────────────────────────────────────────────────────────────────

/**
 * Walk the `derivativeOf` chain for a given item id. Returns a list ordered
 * from the queried item up through ancestors. Cycles are guarded — once an
 * id is visited the walk stops and the cycle is silently truncated. Items
 * not present in the input array stop the chain (no synthetic placeholders).
 */
export function inventoryLineageOf(
  items: ReadonlyArray<InventoryItem>,
  itemId: string,
): InventoryItem[] {
  if (!isInventoryList(items) || typeof itemId !== "string" || !itemId.trim()) return [];
  const target = normalizedIdentity(itemId);
  const byId = new Map<string, InventoryItem>();
  const byPath = new Map<string, InventoryItem>();
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    if (item.id) byId.set(normalizedIdentity(item.id), item);
    if (item.path) byPath.set(normalizeInventoryPathIdentity(item.path), item);
  }

  const start = byId.get(target);
  if (!start) return [];

  const chain: InventoryItem[] = [];
  const visited = new Set<string>();
  let current: InventoryItem | undefined = start;
  while (current && !visited.has(normalizedIdentity(current.id))) {
    visited.add(normalizedIdentity(current.id));
    chain.push(current);
    const parentRef: string | undefined = current.derivativeOf;
    if (!parentRef) break;
    // Lookup by id first, then by path. This lets callers reference parents
    // either with their id or with the vault path.
    current = byId.get(normalizedIdentity(parentRef)) ?? byPath.get(normalizeInventoryPathIdentity(parentRef));
  }
  return chain;
}

// ────────────────────────────────────────────────────────────────────────────
// Validation
// ────────────────────────────────────────────────────────────────────────────

/**
 * Validate a candidate before write. Required: id, name. Optional but
 * checked when present: kind, status, expiry, plasmidPath consistency.
 *
 * The function is permissive — it returns warnings rather than errors for
 * recoverable issues so callers can still proceed when defaults are wanted.
 */
export function validateInventoryItem(candidate: Partial<InventoryItem>): InventoryValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const c = candidate ?? {};

  if (typeof c.id !== "string" || !c.id.trim()) {
    errors.push("id is required");
  }
  if (typeof c.name !== "string" || !c.name.trim()) {
    errors.push("name is required");
  }

  if (c.kind !== undefined) {
    if (typeof c.kind !== "string" || !KIND_SET.has(c.kind)) {
      errors.push(`kind "${String(c.kind)}" is not one of ${ALL_KINDS.join(", ")}`);
    }
  } else {
    warnings.push("kind is missing; will default to \"other\"");
  }

  if (c.status !== undefined) {
    if (typeof c.status !== "string" || !STATUS_SET.has(c.status)) {
      errors.push(`status "${String(c.status)}" is not one of ${ALL_STATUSES.join(", ")}`);
    }
  } else {
    warnings.push("status is missing; will default to \"in-stock\"");
  }

  errors.push(...validateInventoryAmount(c.amount, c.status));
  errors.push(...validateInventoryPolicy(c));

  if (c.expiry !== undefined && !isValidIsoDate(c.expiry)) {
    errors.push(`expiry "${String(c.expiry)}" is not a valid YYYY-MM-DD date`);
  }
  if (c.receivedAt !== undefined && !isValidIsoDate(c.receivedAt)) {
    errors.push(`receivedAt "${String(c.receivedAt)}" is not a valid YYYY-MM-DD date`);
  }
  if (c.openedAt !== undefined && !isValidIsoDate(c.openedAt)) {
    errors.push(`openedAt "${String(c.openedAt)}" is not a valid YYYY-MM-DD date`);
  }
  if (c.freezeThawCount !== undefined && (!Number.isSafeInteger(c.freezeThawCount) || c.freezeThawCount < 0)) {
    errors.push("freezeThawCount must be a non-negative safe integer when provided");
  }
  if (c.kind === "plasmid-stock" && (typeof c.plasmidPath !== "string" || !c.plasmidPath.trim())) {
    warnings.push("plasmid-stock items should declare plasmidPath");
  }
  if (c.location !== undefined && (typeof c.location !== "object" || c.location === null || Array.isArray(c.location))) {
    errors.push("location must be an object when provided");
  }
  if (c.tags !== undefined && !Array.isArray(c.tags)) {
    errors.push("tags must be an array of strings when provided");
  }

  return { ok: errors.length === 0, errors, warnings };
}

/** Quantity units shared by CSV import, registration and consumption. Count units
 * remain distinct: a vial cannot be converted to a tube or a mass. */
const INVENTORY_UNIT_SCALES: Readonly<Record<string, readonly [string, number]>> = {
  pL: ["volume", -12], nL: ["volume", -9], uL: ["volume", -6], mL: ["volume", -3], L: ["volume", 0],
  pg: ["mass", -12], ng: ["mass", -9], ug: ["mass", -6], mg: ["mass", -3], g: ["mass", 0], kg: ["mass", 3],
  fmol: ["substance", -15], pmol: ["substance", -12], nmol: ["substance", -9], umol: ["substance", -6], mmol: ["substance", -3], mol: ["substance", 0],
  M: ["substance/volume", 0], mM: ["substance/volume", -3], uM: ["substance/volume", -6], nM: ["substance/volume", -9], pM: ["substance/volume", -12],
  U: ["activity", 0], kU: ["activity", 3],
};
const INVENTORY_COUNT_UNITS = new Set(["box", "boxes", "tube", "tubes", "vial", "vials", "bottle", "bottles", "kit", "kits", "plate", "plates", "reaction", "reactions", "rxn", "rxns", "test", "tests", "aliquot", "aliquots", "item", "items", "each", "count", "cell", "cells", "cfu"]);

function inventoryUnitScale(unit: string | undefined): readonly [string, number] | undefined {
  const key = normalizeAmountUnit(unit);
  if (Object.hasOwn(INVENTORY_UNIT_SCALES, key)) return INVENTORY_UNIT_SCALES[key];
  const parts = key.split("/");
  if (parts.length !== 2) return;
  const numerator = INVENTORY_UNIT_SCALES[parts[0]];
  const denominator = INVENTORY_UNIT_SCALES[parts[1]];
  if (numerator && denominator?.[0] === "volume" && ["mass", "substance", "activity"].includes(numerator[0])) {
    return [`${numerator[0]}/volume`, numerator[1] - denominator[1]];
  }
}

const INVENTORY_DIMENSION_ORDER = ["volume", "mass", "substance", "mass/volume", "substance/volume", "activity", "activity/volume"];

/** Where an amount sorts: its dimension's rank (counts rank last, grouped by unit) and its size in that
 * dimension's base unit. A compound such as "100 uM, 40 uL" reads as its first quantity. */
export function inventoryAmountSortKey(raw: string): { rank: number; unit: string; size: number } | null {
  const read = (text: string, needUnit: boolean): { rank: number; unit: string; size: number } | null => {
    const parsed = parseAmountString(text);
    if (!parsed || (needUnit && !parsed.unit)) return null;
    const scale = inventoryUnitScale(parsed.unit);
    const rank = scale ? INVENTORY_DIMENSION_ORDER.indexOf(scale[0]) : -1;
    if (scale && rank >= 0) return { rank, unit: "", size: parsed.value * 10 ** scale[1] };
    const unit = normalizeAmountUnit(parsed.unit);
    return !unit || INVENTORY_COUNT_UNITS.has(unit) ? { rank: INVENTORY_DIMENSION_ORDER.length, unit, size: parsed.value } : null;
  };
  return read(raw, false) ?? read(raw.split(/[,;]/)[0], true);
}

/** A single count unit reads singular: "1 tubes" shows as "1 tube". Stored amounts are not changed. */
export function inventoryAmountLabel(amount: string | undefined): string {
  return (amount ?? "").replace(/^(1(?:\.0+)?\s+(?:tube|vial|bottle|kit|plate|reaction|rxn|test|aliquot|item|cell|box))(?:es|s)$/i, "$1");
}

export function inventoryAmountUnitError(amount: unknown): string | undefined {
  if (typeof amount !== "string") return;
  const unit = parseAmountString(amount)?.unit;
  const key = normalizeAmountUnit(unit);
  if (key && !inventoryUnitScale(unit) && !INVENTORY_COUNT_UNITS.has(key)) {
    return `Unknown amount unit "${unit}"; use a volume, mass, molar amount, activity or stock count unit.`;
  }
}

/** MolBio does not record a box's size (the freezer map draws 9 × 9), and
 * 9 × 9 and 10 × 10 boxes and 8 × 12 racks are all common, so only a well no box can
 * have is refused: rows A–Z and columns 1–24, the map's own limits. */
export function inventoryWellError(location: InventoryLocation | undefined, rows = 26, columns = 24): string | undefined {
  const well = location?.well?.trim();
  if (!well) return;
  if (!normalizeInventoryWell(well, rows, columns)) {
    return `Well "${well}" is not a box well; enter a row letter and a column number, such as A1.`;
  }
}

/** Canonical box well shared by validation, stock claims and map selection. */
export function normalizeInventoryWell(value: unknown, rows = 26, columns = 24): string | undefined {
  const match = typeof value === "string" ? value.trim().toUpperCase().match(/^([A-Z])0*([1-9][0-9]?)$/) : null;
  if (!match || match[1].charCodeAt(0) - 65 >= rows || Number(match[2]) > columns) return;
  return `${match[1]}${Number(match[2])}`;
}

/** Convert with decimal powers, keeping tiny draws and the stock's unit spelling exact. */
function amountInStockUnit(amount: ParsedAmount, stockUnit: string | undefined): ParsedAmount | null {
  if (compatibleAmountUnits(amount.unit, stockUnit)) return amount;
  const from = inventoryUnitScale(amount.unit);
  const to = inventoryUnitScale(stockUnit);
  if (!from || !to || from[0] !== to[0]) return null;
  const decimal = normalizeDecimal({ coefficient: amount.decimal.coefficient, power: amount.decimal.power + from[1] - to[1] });
  return { decimal, unit: stockUnit, value: decimalToNumber(decimal) };
}

export function validateInventoryAmount(amount: unknown, status: unknown): string[] {
  if (isExplicitUnknownAmount(amount)) {
    return isTerminalInventoryStatus(status)
      ? []
      : [`amount "${String(amount)}" may be explicitly unknown only for terminal inventory status`];
  }
  if (amount === undefined || amount === null) {
    return status === "depleted"
      ? ["depleted inventory must record an amount of zero"]
      : [];
  }
  const raw = String(amount);
  const parsedAmount = parseAmountString(raw);
  if (!parsedAmount) {
    return [`amount "${raw}" must be a finite decimal quantity with an optional unit`];
  }
  if (decimalCompare(parsedAmount.decimal, ZERO_DECIMAL) < 0) {
    return [`amount "${raw}" must be non-negative`];
  }
  if (isActiveStockStatus(status) && decimalCompare(parsedAmount.decimal, ZERO_DECIMAL) <= 0) {
    return [`amount "${raw}" must be greater than zero for active ${String(status)} stock`];
  }
  if (status === "depleted" && decimalCompare(parsedAmount.decimal, ZERO_DECIMAL) !== 0) {
    return [`amount "${raw}" must be exactly zero for depleted inventory`];
  }
  if (status === "lost" && decimalCompare(parsedAmount.decimal, ZERO_DECIMAL) !== 0) {
    return [`amount "${raw}" must be zero or explicitly unknown for terminal ${String(status)} inventory`];
  }
  return [];
}

/**
 * Validate the optional low-stock policy quantities without coercing their
 * exact decimal representation. Policy fields are stored as strings for the
 * same reason as `amount`: binary floating point must not decide whether a
 * threshold has been crossed.
 *
 * `reorderThresholdPercent` is an in-memory fraction (0.01 means 1%). CSV
 * import normalises its user-facing 0–100 percentage into this representation
 * before it reaches this validator.
 */
function validateInventoryPolicy(candidate: Partial<InventoryItem>): string[] {
  const errors: string[] = [];
  const quantities: Array<{ field: string; raw: unknown; minimum: "positive" | "non-negative" }> = [
    { field: "initialAmount", raw: candidate.initialAmount, minimum: "positive" },
    { field: "reorderThresholdAmount", raw: candidate.reorderThresholdAmount, minimum: "non-negative" },
    { field: "reorderTargetAmount", raw: candidate.reorderTargetAmount, minimum: "positive" },
  ];
  const parsed = new Map<string, ParsedAmount>();

  for (const entry of quantities) {
    if (entry.raw === undefined || entry.raw === null || entry.raw === "") continue;
    const raw = quantityLiteral(entry.raw);
    const value = raw === undefined ? null : parseAmountString(raw);
    if (!value) {
      errors.push(`${entry.field} "${String(entry.raw)}" must be a finite decimal quantity with an optional unit`);
      continue;
    }
    if (entry.minimum === "positive" && decimalCompare(value.decimal, ZERO_DECIMAL) <= 0) {
      errors.push(`${entry.field} "${raw}" must be greater than zero`);
    } else if (entry.minimum === "non-negative" && decimalCompare(value.decimal, ZERO_DECIMAL) < 0) {
      errors.push(`${entry.field} "${raw}" must be non-negative`);
    }
    parsed.set(entry.field, value);
  }

  if (candidate.reorderThresholdPercent !== undefined && (
    typeof candidate.reorderThresholdPercent !== "number"
    || !Number.isFinite(candidate.reorderThresholdPercent)
    || candidate.reorderThresholdPercent < 0
    || candidate.reorderThresholdPercent > 1
  )) {
    errors.push("reorderThresholdPercent must be a fraction between 0 and 1 when provided");
  }
  if (candidate.reorderThresholdPercent !== undefined && !parsed.has("initialAmount")) {
    errors.push("initialAmount is required when reorderThresholdPercent is provided");
  }

  // Absolute policy quantities must describe the same physical unit as the
  // current amount/baseline. A unitless value is intentionally not considered
  // compatible with a unit-bearing value: silently accepting it makes a
  // threshold such as `5` ambiguous between 5 uL, 5 mg, and 5 tubes.
  const comparable: Array<{ field: string; value: ParsedAmount }> = [];
  if (candidate.amount !== undefined) {
    const raw = quantityLiteral(candidate.amount);
    const value = raw === undefined ? null : parseAmountString(raw);
    if (value) comparable.push({ field: "amount", value });
  }
  for (const field of ["initialAmount", "reorderThresholdAmount", "reorderTargetAmount"] as const) {
    const value = parsed.get(field);
    if (value) comparable.push({ field, value });
  }
  const reference = comparable.find((entry) => entry.field === "amount") ?? comparable[0];
  if (reference) {
    for (const entry of comparable) {
      if (!compatibleAmountUnits(reference.value.unit, entry.value.unit)) {
        errors.push(`${entry.field} unit "${entry.value.unit ?? ""}" is incompatible with ${reference.field} unit "${reference.value.unit ?? ""}"`);
      }
    }
  }

  const threshold = parsed.get("reorderThresholdAmount");
  const target = parsed.get("reorderTargetAmount");
  if (threshold && target && compatibleAmountUnits(threshold.unit, target.unit)
    && decimalCompare(target.decimal, threshold.decimal) < 0) {
    errors.push("reorderTargetAmount must be greater than or equal to reorderThresholdAmount");
  }
  return errors;
}

function quantityLiteral(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function hasFieldWithInvalidNumber(fm: Record<string, unknown>, keys: ReadonlyArray<string>): boolean {
  const matched = findFrontmatterKeys(fm, keys);
  for (const key of matched) {
    const raw = fm[key];
    if (typeof raw === "number") return !Number.isFinite(raw);
    if (typeof raw === "string" && raw.trim()) return !Number.isFinite(Number(raw));
    return true;
  }
  return false;
}

function hasFieldWithInvalidNonNegativeInteger(fm: Record<string, unknown>, keys: ReadonlyArray<string>): boolean {
  const matched = findFrontmatterKeys(fm, keys);
  for (const key of matched) {
    const raw = fm[key];
    const value = typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim() !== ""
        ? Number(raw)
        : NaN;
    if (!Number.isSafeInteger(value) || value < 0) return true;
  }
  return false;
}

// ────────────────────────────────────────────────────────────────────────────
// Markdown helpers (caller-driven write workflow)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build the canonical inventory note markdown body. The caller is
 * responsible for writing the file; this helper just produces the textual
 * payload (frontmatter + a body summary). Pure — no fs, no Obsidian.
 */
export function buildInventoryItemMarkdown(
  item: InventoryItem,
  options: {
    preservePlasmidLink?: boolean;
    customProperties?: Readonly<Record<string, InventoryCustomPropertyValue>>;
  } = {},
): string {
  const lines: string[] = [];
  lines.push("---");
  lines.push("molbio-kind: inventory");
  lines.push(`id: ${yamlString(item.id)}`);
  lines.push(`name: ${yamlString(item.name)}`);
  lines.push(`kind: ${yamlString(item.kind)}`);
  lines.push(`status: ${yamlString(item.status)}`);

  const loc = item.location ?? {};
  for (const key of ["freezer", "shelf", "box", "well", "notes"] as const) {
    if (loc[key]) lines.push(`${key === "notes" ? "locationNotes" : key}: ${yamlString(loc[key])}`);
  }

  if (item.concentration) lines.push(`concentration: ${yamlString(item.concentration)}`);
  if (item.sequence) lines.push(`sequence: ${yamlString(item.sequence)}`);
  if (item.amount) lines.push(`amount: ${yamlString(item.amount)}`);
  if (item.expiry) lines.push(`expiry: ${yamlString(item.expiry)}`);
  if (item.vendor) lines.push(`vendor: ${yamlString(item.vendor)}`);
  if (item.catalog) lines.push(`catalog: ${yamlString(item.catalog)}`);
  if (item.lot) lines.push(`lot: ${yamlString(item.lot)}`);
  if (item.barcode) lines.push(`barcode: ${yamlString(item.barcode)}`);
  if (item.receivedAt) lines.push(`receivedAt: ${yamlString(item.receivedAt)}`);
  if (item.openedAt) lines.push(`openedAt: ${yamlString(item.openedAt)}`);
  if (item.owner) lines.push(`owner: ${yamlString(item.owner)}`);
  if (item.biosafety) lines.push(`biosafety: ${yamlString(item.biosafety)}`);
  if (item.storageTemp) lines.push(`storageTemp: ${yamlString(item.storageTemp)}`);
  if (typeof item.freezeThawCount === "number") lines.push(`freezeThawCount: ${item.freezeThawCount}`);
  lines.push(`createdAt: ${yamlString(inventoryLocalTimestamp(item.createdAt))}`);
  if (typeof item.updatedAt === "number") lines.push(`updatedAt: ${yamlString(inventoryLocalTimestamp(item.updatedAt))}`);
  if (item.derivativeOf) lines.push(`derivativeOf: ${yamlString(item.derivativeOf)}`);
  // Emit canonical `plasmid-path` (the kebab-case form is
  // CANONICAL_PLASMID_LINK_KEY). The in-memory field stays camelCase
  // (item.plasmidPath) because that's the JS property convention; only the
  // serialized YAML key is canonical. Readers via PLASMID_LINK_KEYS
  // continue to accept either form for back-compat with existing notes.
  if (item.plasmidPath) lines.push(`plasmid-path: ${yamlString(options.preservePlasmidLink ? item.plasmidPath : inventoryPlasmidLink(item.plasmidPath))}`);
  if (item.initialAmount) lines.push(`initialAmount: ${yamlString(item.initialAmount)}`);
  if (item.reorderThresholdAmount) lines.push(`reorderThresholdAmount: ${yamlString(item.reorderThresholdAmount)}`);
  if (typeof item.reorderThresholdPercent === "number") lines.push(`reorderThresholdPercent: ${item.reorderThresholdPercent}`);
  if (item.reorderTargetAmount) lines.push(`reorderTargetAmount: ${yamlString(item.reorderTargetAmount)}`);
  if (item.repairStub) {
    lines.push("repair-stub: true");
  }
  if (item.notes) lines.push(`notes: ${yamlString(item.notes)}`);
  if (item.tags && item.tags.length > 0) {
    lines.push("tags:");
    for (const tag of item.tags) {
      lines.push(`  - ${yamlString(tag)}`);
    }
  }
  const normalizedCustom = normalizeInventoryCustomPropertiesInput(options.customProperties);
  if (normalizedCustom) {
    for (const [key, value] of Object.entries(normalizedCustom)) {
      if (value === null) continue;
      if (Array.isArray(value)) {
        lines.push(`${key}:`);
        for (const entry of value) {
          lines.push(`  - ${yamlString(entry)}`);
        }
      } else {
        lines.push(`${key}: ${formatCustomYamlScalar(value)}`);
      }
    }
  }
  // The body holds only the hidden metadata block below: the note's title and
  // item card already show the name, so no heading repeats it.
  lines.push("---");
  const markdown = `${lines.join("\n")}\n`;
  const timestampDisplays: Record<string, string> = {
    createdAt: inventoryLocalTimestamp(item.createdAt),
  };
  const machineTimestamps: Record<string, unknown> = {
    createdAt: inventoryTimestamp(item.createdAt),
    "molbio-inventory-timestamp-displays": timestampDisplays,
  };
  if (typeof item.updatedAt === "number") {
    machineTimestamps.updatedAt = inventoryTimestamp(item.updatedAt);
    timestampDisplays.updatedAt = inventoryLocalTimestamp(item.updatedAt);
  }
  const output = writeCloningNoteMetadata(markdown, machineTimestamps);
  assertInventoryWriteReadback(output, item, normalizedCustom);
  return output;
}

/**
 * Build the markdown body for an updated copy of an existing item — same
 * as `buildInventoryItemMarkdown` but ensures `updatedAt` is freshened.
 * Caller still owns the actual write.
 */
export function buildInventoryItemUpdate(
  existing: InventoryItem,
  patch: Partial<InventoryItem>,
  now: number = Date.now(),
): { item: InventoryItem; markdown: string } {
  const mergedLocation: InventoryLocation = {
    ...(existing.location ?? {}),
    ...stripUndefined((patch.location ?? {}) as Record<string, unknown>),
  };
  const merged: InventoryItem = {
    ...existing,
    ...stripUndefined(patch as Record<string, unknown>),
    location: mergedLocation,
    createdAt: existing.createdAt,
    // Inventory timestamps are an ordering aid for recovery and UI refreshes.
    // A backdated transaction must not make a newer note appear older.  Also
    // fail safe for direct callers that pass NaN/Infinity instead of relying
    // on the transaction builder's ISO validation.
    updatedAt: monotonicUpdatedAt(existing.updatedAt, now),
  };
  const validation = validateInventoryItem(merged);
  if (!validation.ok) throw new Error(`Updated inventory item is invalid: ${validation.errors.join("; ")}`);
  return { item: merged, markdown: buildInventoryItemMarkdown(merged) };
}

/**
 * Apply an inventory patch to an existing note without regenerating the note.
 *
 * Inventory notes are user documents, not opaque database rows. This helper
 * edits only the managed frontmatter keys named by `patch`, leaves unknown
 * keys/comments/order intact, and returns the original body byte-for-byte.
 * `null` explicitly removes an optional managed key; omitted keys are left
 * untouched. A strong content revision can be supplied to make the helper a
 * pure compare-and-swap operation.
 */
export function mutateInventoryItemMarkdown(
  source: string,
  existing: InventoryItem,
  patch: InventoryItemMutationPatch,
  options: InventoryMarkdownMutationOptions = {},
): InventoryMarkdownMutationResult {
  if (typeof source !== "string") throw new Error("source is required");
  if (!existing || typeof existing !== "object") throw new Error("existing inventory item is required");
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("patch is required");
  assertAllowedInventoryMutationPatch(patch);
  const beforeRevision = computeVaultRevision(source);
  const expected = options.expectedRevision === undefined
    ? undefined
    : normalizeVaultRevision(options.expectedRevision);
  if (options.expectedRevision !== undefined && !expected) {
    throw new Error("expectedRevision must be a strong sha256 revision");
  }
  if (expected && expected !== beforeRevision) {
    throw new InventoryRevisionConflictError(expected, beforeRevision);
  }
  if (Object.prototype.hasOwnProperty.call(patch, "id") && patch.id != null && patch.id !== existing.id) {
    throw new Error("Inventory stable ids are immutable; assign a new id and repair references explicitly.");
  }

  // The caller's parsed item is only an identity anchor. Re-parse the exact
  // source bytes before merging so stale location/tags/managed fields cannot
  // silently overwrite newer values that are present in the source but absent
  // from the caller snapshot. Also reject an id/path mismatch before emitting
  // a result whose in-memory identity disagrees with the note being edited.
  const current = parseInventoryItemMarkdown(source, existing.path, {
    allowRepairStub: patch.repairStub === null || patch.repairStub === false,
  });
  if (normalizedIdentity(current.id) !== normalizedIdentity(existing.id)) {
    throw new Error(
      `Inventory source ${existing.path} owns stable id ${current.id}, not caller id ${existing.id}; refusing mutation.`,
    );
  }

  const normalizedCustom = normalizeInventoryCustomPropertiesInput(options.customProperties);
  const beforeFm = normalizedCustom ? parseInventoryFrontmatterMarkdown(source, existing.path) : null;
  const now = typeof options.now === "number" && Number.isFinite(options.now) ? options.now : Date.now();
  const merged = mergeInventoryMutation(current, patch, now);
  const validation = validateInventoryItem(merged);
  if (!validation.ok) throw new Error(`Updated inventory item is invalid: ${validation.errors.join("; ")}`);
  const markdown = editInventoryFrontmatter(
    source,
    merged,
    patch,
    now,
    options.preservePlasmidLink,
    options.legacyLocationMetadataMigration,
    normalizedCustom,
  );
  assertInventoryWriteReadback(markdown, merged, normalizedCustom);
  const afterRevision = computeVaultRevision(markdown);
  const changedCustomFields: string[] = [];
  if (normalizedCustom && beforeFm) {
    for (const [key, desired] of Object.entries(normalizedCustom)) {
      const hadBefore = Object.prototype.hasOwnProperty.call(beforeFm, key);
      const prev = hadBefore ? beforeFm[key] : undefined;
      if (!customPropertyValuesEqual(prev, hadBefore, desired)) {
        changedCustomFields.push(`prop:${key}`);
      }
    }
  }
  const changedFields = Array.from(new Set([...Object.keys(patch), ...changedCustomFields, "updatedAt"]));
  return { item: merged, markdown, beforeRevision, afterRevision, changedFields };
}

/** Update a frontmatter string-list while preserving the rest of a note. */
export function mutateInventoryFrontmatterListMarkdown(
  source: string,
  key: string,
  values: readonly string[],
  options: { preserveValues?: boolean } = {},
): string {
  if (typeof source !== "string") throw new Error("source is required");
  const cleanKey = typeof key === "string" ? key.trim() : "";
  if (!/^[A-Za-z0-9_-]+$/.test(cleanKey)) throw new Error("frontmatter list key is invalid");
  const bounds = locateInventoryFrontmatter(source);
  if (!bounds) throw new Error("Inventory note has no YAML frontmatter");
  const newline = /\r\n/.test(source) ? "\r\n" : "\n";
  const lines = bounds.frontmatter.split(/\r?\n/);
  const normalized = options.preserveValues ? [...values] : uniqueStrings(values);
  const top = findTopLevelKeyLine(lines, [cleanKey]);
  const document = parseDocument(bounds.frontmatter);
  // Continuation values and flow maps need the parser's value range, not line filtering.
  if (top < 0 && isMap(document.contents) && document.contents.flow
    || top >= 0 && !isBlockScalarHeader(lines[top]) && lines.slice(top + 1, topLevelSectionEnd(lines, top))
      .some(line => line.trim() !== "" && !/^\s*(?:#|-\s+)/.test(line))) {
    editScalarField(lines, cleanKey, normalized, [cleanKey]);
  } else if (top < 0) {
    lines.push(`${cleanKey}:`);
    for (const value of normalized) lines.push(`  - ${yamlString(value)}`);
  } else {
    const original = lines[top];
    const end = isBlockScalarHeader(original)
      ? blockScalarPayloadEnd(lines, top)
      : topLevelSectionEnd(lines, top);
    const inlineComment = extractInlineComment(original);
    const replacement = `${original.slice(0, original.indexOf(":"))}:${inlineComment ? ` ${inlineComment}` : ""}`;
    // Remove managed list entries only. Preserve comments and any
    // user-authored non-list lines inside the section instead of treating
    // every line before the next key as generated payload.
    const bodyComments = isBlockScalarHeader(original)
      ? lines.slice(top + 1, end).filter((line) => line.trim() === "" || (!/^\s/.test(line) && /^\s*#/.test(line)))
      : lines.slice(top + 1, end).filter((line) => !/^\s*-\s+/.test(line));
    lines.splice(top, end - top, replacement, ...bodyComments, ...normalized.map((value) => `  - ${yamlString(value)}`));
  }
  const markdown = renderInventoryFrontmatter(bounds, lines, newline);
  const actual = parseInventoryFrontmatterMarkdown(markdown)[cleanKey] ?? [];
  if (JSON.stringify(actual) !== JSON.stringify(normalized)) throw new InventoryWriteReadbackError(cleanKey, "(plasmid note)", "does not match the intended stock");
  return markdown;
}

/** Keep Obsidian links beside stable stock IDs without changing machine lookups. */
export function syncInventoryStockNoteLinks(
  source: string,
  ids: readonly string[],
  itemPaths: ReadonlyMap<string, string> = new Map(),
): string {
  const fm = parseInventoryFrontmatterMarkdown(source, "(plasmid note)");
  const raw = fm["inventory-stock-notes"];
  const previous = Array.isArray(raw) ? raw : raw == null ? [] : [raw];
  if (previous.some((value) => typeof value !== "string")) {
    throw new Error("inventory-stock-notes must be a list of wikilinks");
  }
  const kept = new Map<string, string>();
  const userValues: string[] = [];
  const wanted = new Set(ids.map(normalizeInventoryIdentity));
  for (const value of previous as string[]) {
    const match = value.match(/^\[\[([^|\]]+)\|([^\]]+)\]\]$/u);
    if (!match) userValues.push(value);
    else if (wanted.has(normalizeInventoryIdentity(match[2]))) kept.set(normalizeInventoryIdentity(match[2]), value);
  }
  for (const id of ids) {
    const path = itemPaths.get(id);
    if (path) kept.set(normalizeInventoryIdentity(id), `[[${path.replace(/\.md$/i, "")}|${id}]]`);
  }
  if (kept.size === 0 && previous.length === 0) return source;
  return mutateInventoryFrontmatterListMarkdown(source, "inventory-stock-notes", [...userValues, ...kept.values()], { preserveValues: true });
}

/** Allowed top-level keys accepted by `InventoryItemMutationPatch`. */
export const ALLOWED_INVENTORY_MUTATION_PATCH_KEYS: ReadonlySet<string> = new Set<keyof InventoryItem>([
  "path",
  "id",
  "kind",
  "name",
  "status",
  "location",
  "concentration",
  "sequence",
  "amount",
  "expiry",
  "vendor",
  "catalog",
  "lot",
  "barcode",
  "receivedAt",
  "openedAt",
  "owner",
  "biosafety",
  "storageTemp",
  "freezeThawCount",
  "createdAt",
  "updatedAt",
  "derivativeOf",
  "plasmidPath",
  "initialAmount",
  "reorderThresholdAmount",
  "reorderThresholdPercent",
  "reorderTargetAmount",
  "repairStub",
  "notes",
  "tags",
]);

const ALLOWED_INVENTORY_LOCATION_PATCH_KEYS: ReadonlySet<string> = new Set<keyof InventoryLocation>([
  "freezer",
  "shelf",
  "box",
  "well",
  "notes",
]);

function assertAllowedInventoryMutationPatch(patch: InventoryItemMutationPatch): void {
  for (const key of Object.keys(patch)) {
    if (INVENTORY_PROTOTYPE_KEYS_LOWER.has(key.toLowerCase()) || !ALLOWED_INVENTORY_MUTATION_PATCH_KEYS.has(key)) {
      throw new Error(`Unsupported inventory mutation patch field "${key}".`);
    }
  }
  if (Object.hasOwn(patch, "location")) {
    const loc = patch.location;
    if (loc !== null && loc !== undefined && typeof loc === "object" && !Array.isArray(loc)) {
      for (const locKey of Object.keys(loc)) {
        if (
          INVENTORY_PROTOTYPE_KEYS_LOWER.has(locKey.toLowerCase())
          || !ALLOWED_INVENTORY_LOCATION_PATCH_KEYS.has(locKey)
        ) {
          throw new Error(`Unsupported inventory location patch field "${locKey}".`);
        }
      }
    }
  }
}

function mergeInventoryMutation(
  existing: InventoryItem,
  patch: InventoryItemMutationPatch,
  now: number,
): InventoryItem {
  assertAllowedInventoryMutationPatch(patch);
  const merged = { ...existing };
  for (const key of Object.keys(patch) as Array<keyof InventoryItem>) {
    if (!Object.hasOwn(patch, key) || !ALLOWED_INVENTORY_MUTATION_PATCH_KEYS.has(key)) continue;
    if (key === "path" || key === "id" || key === "createdAt") continue;
    const value = patch[key];
    if (key === "location") {
      if (value === null) merged.location = {};
      else if (value && typeof value === "object" && !Array.isArray(value)) {
        const nextLocation: InventoryLocation = { ...(existing.location ?? {}) };
        for (const locKey of ["freezer", "shelf", "box", "well", "notes"] as const) {
          if (!Object.hasOwn(value, locKey)) continue;
          const next = (value as Record<string, unknown>)[locKey];
          // An omitted nested field is not a deletion request. Preserve the
          // source value unless the caller explicitly supplies null/empty
          // string, which are the documented removal sentinels.
          if (next === null || next === "") delete nextLocation[locKey];
          else if (next !== undefined && typeof next === "string") nextLocation[locKey] = next;
        }
        merged.location = nextLocation;
      }
      continue;
    }
    if (value === null) {
      delete (merged as unknown as Record<string, unknown>)[key];
    } else if (value !== undefined) {
      Object.defineProperty(merged, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  merged.path = existing.path;
  merged.id = existing.id;
  merged.createdAt = existing.createdAt;
  merged.updatedAt = monotonicUpdatedAt(existing.updatedAt, now);
  return merged;
}

function monotonicUpdatedAt(previous: number | undefined, candidate: number): number {
  const safeCandidate = Number.isFinite(candidate) ? candidate : Date.now();
  const safePrevious = typeof previous === "number" && Number.isFinite(previous) ? previous : undefined;
  return safePrevious === undefined ? safeCandidate : Math.max(safePrevious, safeCandidate);
}

const INVENTORY_FRONTMATTER_ALIASES: Record<string, readonly string[]> = {
  name: ["name", "title", "label"],
  // `type` is accepted by parseKind for legacy notes, but it is also used
  // by older notebook schemas as a managed note-kind discriminator. Never
  // overwrite that field when an inventory editor changes the semantic
  // material kind; add/update the dedicated `kind` key instead.
  kind: ["kind", "category"],
  status: ["status", "state"],
  location: ["location"],
  freezer: ["freezer", "fridge"],
  shelf: ["shelf", "drawer"],
  box: ["box"],
  well: ["well", "position", "slot"],
  locationNotes: ["locationNotes"],
  concentration: ["concentration", "conc"],
  sequence: ["sequence", "oligo-sequence"],
  amount: ["amount", "volume", "qty", "quantity"],
  expiry: ["expiry", "expires", "expirationDate", "expiration"],
  vendor: ["vendor", "supplier"],
  catalog: ["catalog", "catalogNumber", "catalog_number", "sku"],
  lot: ["lot", "lotNumber", "lot_number", "batch"],
  barcode: ["barcode", "qr", "qrCode", "qr_code"],
  receivedAt: ["receivedAt", "received_at", "received"],
  openedAt: ["openedAt", "opened_at", "opened"],
  owner: ["owner", "responsible", "custodian"],
  biosafety: ["biosafety", "bsl", "hazard"],
  storageTemp: ["storageTemp", "storage_temp", "temperature"],
  freezeThawCount: ["freezeThawCount", "freeze_thaw_count", "thaws"],
  createdAt: ["createdAt", "created_at", "created"],
  updatedAt: ["updatedAt", "updated_at", "updated", "modified"],
  derivativeOf: ["derivativeOf", "derivative_of", "parent", "parentPath"],
  plasmidPath: ["plasmid-path", "plasmidPath", "plasmid_path", "plasmid"],
  initialAmount: ["initialAmount", "initial_amount", "startingAmount", "baselineAmount"],
  reorderThresholdAmount: ["reorderThresholdAmount", "reorder_threshold_amount", "lowStockAmount", "low_stock_amount"],
  reorderThresholdPercent: ["reorderThresholdPercent", "reorder_threshold_percent", "lowStockPercent", "low_stock_percent"],
  reorderTargetAmount: ["reorderTargetAmount", "reorder_target_amount", "restockTarget", "restock_target"],
  repairStub: ["repair-stub", "repair_stub", "repairStub"],
  notes: ["notes", "description", "summary"],
  tags: ["tags"],
  id: ["id", "molbio_id", "molbio-id", "inventoryId", "uid"],
};

/**
 * Frontmatter keys owned or parsed by MolBio's inventory engine.
 * `"type"` is intentionally omitted because legacy notes only use it as a
 * fallback kind discriminator when both `kind` and `category` are absent.
 */
export const INVENTORY_MANAGED_FRONTMATTER_KEYS: ReadonlySet<string> = new Set<string>([
  ...Object.values(INVENTORY_FRONTMATTER_ALIASES).flat(),
  "molbio-kind",
  "molbio_kind",
  "inventory-id",
  "inventory_id",
  "inventory-stocks",
  "inventoryStocks",
  "inventory_stocks",
  "repairstub",
  "molbio-inventory-timestamp-displays",
  "molbio-property-migration-conflicts",
  "molbio-operation",
  "molbio-inventory-operation",
]);

/** Lowercased privacy frontmatter keys excluded from custom inventory properties. */
export const INVENTORY_PRIVACY_FRONTMATTER_KEYS: ReadonlySet<string> = new Set<string>([
  ...Array.from(RESEARCH_PRIVACY_FRONTMATTER_KEYS, (key) => key.toLowerCase()),
  "molbio_private",
  "visibility",
]);

const INVENTORY_PROTOTYPE_KEYS_LOWER: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "__definegetter__",
  "__definesetter__",
  "__lookupgetter__",
  "__lookupsetter__",
]);

const INVENTORY_OBSIDIAN_WRITE_KEYS_LOWER: ReadonlySet<string> = new Set([
  "position",
  "cssclasses",
  "cssclass",
  "aliases",
  "alias",
  "tag",
  "tags",
]);

const INVENTORY_OBSIDIAN_READ_KEYS_LOWER: ReadonlySet<string> = new Set([
  "position",
  "cssclasses",
  "cssclass",
  "tag",
  "tags",
  "alias",
  "aliases",
]);

const INVENTORY_MANAGED_KEYS_LOWER: ReadonlySet<string> = new Set(
  Array.from(INVENTORY_MANAGED_FRONTMATTER_KEYS, (key) => key.toLowerCase()),
);

const CLONING_PROVENANCE_KEYS_LOWER: ReadonlySet<string> = new Set(
  Array.from(CLONING_PROVENANCE_KEYS, (key) => key.toLowerCase()),
);

const INVENTORY_RESERVED_EXTRA_KEYS_LOWER: ReadonlySet<string> = new Set([
  "type",
  "inventory-stock-notes",
  "inventory_stock_notes",
  "inventorystocknotes",
]);

const YAML_KEYWORD_KEYS_LOWER: ReadonlySet<string> = new Set([
  "true",
  "false",
  "null",
  "yes",
  "no",
  "on",
  "off",
  "y",
  "n",
  "nan",
  "inf",
]);

const CUSTOM_PROPERTY_KEY_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const CONTROL_OR_LINE_SEP_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

function isInventoryPrivacyKey(key: string): boolean {
  const lower = key.trim().toLowerCase();
  if (INVENTORY_PRIVACY_FRONTMATTER_KEYS.has(lower)) return true;
  const normalized = normalizeResearchFrontmatterKey(key);
  return RESEARCH_PRIVACY_FRONTMATTER_KEYS.has(normalized)
    || INVENTORY_PRIVACY_FRONTMATTER_KEYS.has(normalized);
}

function hasMolBioPrefixLower(lower: string): boolean {
  return lower === "molbio" || lower.startsWith("molbio-") || lower.startsWith("molbio_");
}

function hasNonEmptyFmField(fm: Readonly<Record<string, unknown>>, key: string): boolean {
  if (!Object.prototype.hasOwnProperty.call(fm, key)) return false;
  const val = fm[key];
  return typeof val === "string" ? val.trim().length > 0 : val !== null && val !== undefined;
}

/** Validate a custom frontmatter property key for writing into an inventory note. */
export function validateInventoryCustomPropertyKey(
  raw: unknown,
): { ok: true; key: string } | { ok: false; reason: string } {
  if (typeof raw !== "string" || raw.length === 0) {
    return { ok: false, reason: "Custom property key must be a non-empty string." };
  }
  if (CONTROL_OR_LINE_SEP_RE.test(raw)) {
    return { ok: false, reason: "Custom property key must not contain control characters or line breaks." };
  }
  if (raw.length > 64) {
    return { ok: false, reason: "Custom property key must be at most 64 characters." };
  }
  if (!CUSTOM_PROPERTY_KEY_RE.test(raw)) {
    return {
      ok: false,
      reason: "Custom property key must start with a letter and contain only letters, digits, hyphens, or underscores.",
    };
  }
  const lower = raw.toLowerCase();
  if (INVENTORY_PROTOTYPE_KEYS_LOWER.has(lower)) {
    return { ok: false, reason: `Custom property key "${raw}" is reserved.` };
  }
  if (isInventoryPrivacyKey(raw)) {
    return { ok: false, reason: `Custom property key "${raw}" is reserved for privacy metadata.` };
  }
  if (
    INVENTORY_OBSIDIAN_WRITE_KEYS_LOWER.has(lower)
    || hasMolBioPrefixLower(lower)
    || INVENTORY_MANAGED_KEYS_LOWER.has(lower)
    || CLONING_PROVENANCE_KEYS_LOWER.has(lower)
    || INVENTORY_RESERVED_EXTRA_KEYS_LOWER.has(lower)
    || YAML_KEYWORD_KEYS_LOWER.has(lower)
  ) {
    return { ok: false, reason: `Custom property key "${raw}" is reserved.` };
  }
  return { ok: true, key: raw };
}

/** Assert that a custom frontmatter key is safe to write and return it. */
export function assertSafeInventoryCustomPropertyKey(key: string): string {
  const result = validateInventoryCustomPropertyKey(key);
  if (!result.ok) throw new Error(result.reason);
  return result.key;
}

/** Suggest a valid, deduplicated custom property key from an arbitrary header label. */
export function suggestInventoryCustomPropertyKey(
  header: string,
  takenLower?: ReadonlySet<string>,
): string {
  const normalized = String(header ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[µμ]/g, "u")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");

  let base = normalized || "custom-field";
  if (!/^[a-z]/.test(base)) {
    base = `prop-${base}`;
  }
  base = base.slice(0, 64).replace(/[-_]+$/g, "") || "custom-field";
  if (!validateInventoryCustomPropertyKey(base).ok) {
    base = `custom-${base}`.slice(0, 64).replace(/[-_]+$/g, "") || "custom-field";
  }

  const isAvailable = (candidate: string): boolean => {
    if (!validateInventoryCustomPropertyKey(candidate).ok) return false;
    return !takenLower?.has(candidate.toLowerCase());
  };

  if (isAvailable(base)) return base;
  for (let suffix = 2; suffix < 100_000; suffix++) {
    const tail = `-${suffix}`;
    const stem = base.slice(0, 64 - tail.length).replace(/[-_]+$/g, "") || "custom-field";
    const candidate = `${stem}${tail}`;
    if (isAvailable(candidate)) return candidate;
  }
  return `custom-field-${Date.now().toString(36)}`.slice(0, 64);
}

/**
 * Check whether an existing frontmatter key is readable as a user custom
 * property. Permits legacy keys with spaces or dots while strictly blocking
 * prototype, Obsidian internal, MolBio managed, provenance, and privacy keys.
 */
export function isReadableCustomInventoryPropertyKey(
  key: string,
  fm?: Readonly<Record<string, unknown>> | null,
): boolean {
  if (typeof key !== "string" || CONTROL_OR_LINE_SEP_RE.test(key)) return false;
  const trimmed = key.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (INVENTORY_PROTOTYPE_KEYS_LOWER.has(lower)) return false;
  if (INVENTORY_OBSIDIAN_READ_KEYS_LOWER.has(lower)) return false;
  if (hasMolBioPrefixLower(lower)) return false;
  if (INVENTORY_MANAGED_KEYS_LOWER.has(lower)) return false;
  if (CLONING_PROVENANCE_KEYS_LOWER.has(lower)) return false;
  if (isInventoryPrivacyKey(trimmed)) return false;
  if (lower === "inventory-stock-notes" || lower === "inventory_stock_notes" || lower === "inventorystocknotes") {
    return false;
  }
  if (lower === "type" && fm != null && !hasNonEmptyFmField(fm, "kind") && !hasNonEmptyFmField(fm, "category")) {
    return false;
  }
  return true;
}

/**
 * Extract readable custom frontmatter properties into a fresh plain object
 * without mutating `InventoryItem`.
 */
export function extractCustomInventoryProperties(
  frontmatter: Readonly<Record<string, unknown>> | null | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isInventoryFrontmatter(frontmatter)) return out;
  for (const key of Object.keys(frontmatter)) {
    if (!isReadableCustomInventoryPropertyKey(key, frontmatter)) continue;
    const value = frontmatter[key];
    if (value === undefined || value === null) continue;
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/** Format a validated custom property scalar for safe YAML round-trip serialization. */
export function formatCustomYamlScalar(value: InventoryCustomPropertyScalar): string {
  if (typeof value === "string") return yamlString(value);
  if (typeof value === "boolean") return String(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("Custom inventory property number must be finite.");
    }
    return Object.is(value, -0) ? "0" : String(value);
  }
  throw new Error(`Unsupported custom inventory property scalar type: ${typeof value}`);
}

type NormalizedCustomPropertyValue = InventoryCustomPropertyScalar | string[] | null;

function normalizeInventoryCustomPropertiesInput(
  raw: Readonly<Record<string, InventoryCustomPropertyValue | null | undefined>> | undefined,
): Record<string, NormalizedCustomPropertyValue> | undefined {
  if (!raw) return undefined;
  const entries = Object.entries(raw);
  if (entries.length === 0) return undefined;
  const out: Record<string, NormalizedCustomPropertyValue> = {};
  let count = 0;
  for (const [rawKey, rawValue] of entries) {
    if (rawValue === undefined) continue;
    const key = assertSafeInventoryCustomPropertyKey(rawKey);
    let normalized: NormalizedCustomPropertyValue;
    if (rawValue === null) {
      normalized = null;
    } else if (typeof rawValue === "string") {
      normalized = rawValue.trim().length === 0 ? null : rawValue;
    } else if (typeof rawValue === "boolean") {
      normalized = rawValue;
    } else if (typeof rawValue === "number") {
      if (!Number.isFinite(rawValue)) {
        throw new Error(`Custom inventory property "${key}" must be a finite number.`);
      }
      normalized = Object.is(rawValue, -0) ? 0 : rawValue;
    } else if (Array.isArray(rawValue)) {
      const cleaned: string[] = [];
      for (const item of rawValue) {
        if (typeof item !== "string") {
          throw new Error(`Custom inventory property "${key}" list entries must be strings.`);
        }
        if (item.trim().length > 0) cleaned.push(item);
      }
      normalized = cleaned.length > 0 ? cleaned : null;
    } else {
      throw new Error(`Custom inventory property "${key}" has an unsupported value type.`);
    }
    Object.defineProperty(out, key, {
      value: normalized,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    count++;
  }
  return count > 0 ? out : undefined;
}

function customPropertyValuesEqual(
  prev: unknown,
  hadBefore: boolean,
  desired: NormalizedCustomPropertyValue,
): boolean {
  if (desired === null) return !hadBefore;
  if (!hadBefore) return false;
  if (Array.isArray(desired)) {
    return Array.isArray(prev)
      && prev.length === desired.length
      && desired.every((entry, idx) => typeof prev[idx] === "string" && prev[idx] === entry);
  }
  return Object.is(prev, desired);
}

function editCustomListField(lines: string[], key: string, values: readonly string[]): void {
  const source = lines.join("\n");
  const document = parseDocument(source, { keepSourceTokens: true });
  const root = document.contents;
  if (!isMap(root) || document.errors.length) {
    throw new InventoryWriteReadbackError(`prop:${key}`, "(inventory note)", "has unreadable YAML; repair its front matter before editing");
  }
  const pair = root.items.find((entry) => isScalar(entry.key) && String(entry.key.value) === key);
  const node = pair?.value;
  if (node) assertInventoryAnchorEditable(document, node, `prop:${key}`);
  if (isSeq(node)) {
    const existing: unknown = node.toJS(document);
    if (
      Array.isArray(existing)
      && existing.length === values.length
      && existing.every((entry, idx) => typeof entry === "string" && entry === values[idx])
    ) {
      return;
    }
  }
  if (root.flow) {
    editScalarField(lines, key, values, [key], yamlStringList(values));
    return;
  }
  const blockItems = values.map((entry) => `  - ${yamlString(entry)}`).join("\n");
  if (!pair) {
    const prefix = source.length > 0 ? `${source}\n` : "";
    const next = `${prefix}${key}:\n${blockItems}`;
    lines.splice(0, lines.length, ...next.split("\n"));
    return;
  }
  const keyStart = isScalar(pair.key) ? pair.key.range?.[0] : undefined;
  if (keyStart === undefined || !(isScalar(node) || isAlias(node) || isMap(node) || isSeq(node)) || !node.range) {
    throw new InventoryWriteReadbackError(`prop:${key}`, "(inventory note)", "has an unsupported YAML value");
  }
  const keyLineStart = source.lastIndexOf("\n", keyStart - 1) + 1;
  const keyLineEndRaw = source.indexOf("\n", keyStart);
  const keyLineEnd = keyLineEndRaw < 0 ? source.length : keyLineEndRaw;
  const keyLine = source.slice(keyLineStart, keyLineEnd);
  const keyEnd = isScalar(pair.key) && pair.key.range ? pair.key.range[1] : keyStart;
  const colonIdx = source.indexOf(":", keyEnd);
  if (colonIdx < 0 || colonIdx > keyLineEnd) {
    throw new InventoryWriteReadbackError(`prop:${key}`, "(inventory note)", "has an unsupported YAML key");
  }
  const keyPrefix = source.slice(keyLineStart, colonIdx + 1);
  const inlineComment = extractInlineComment(keyLine);
  const headerLine = `${keyPrefix}${inlineComment ? ` ${inlineComment}` : ""}`;
  const valueEnd = Math.max(keyLineEnd, node.range[1]);
  const replacedSlice = source.slice(keyLineStart, valueEnd);
  const needsTrailingNewline = replacedSlice.endsWith("\n");
  const next = source.slice(0, keyLineStart)
    + `${headerLine}\n${blockItems}`
    + (needsTrailingNewline ? "\n" : "")
    + source.slice(valueEnd);
  lines.splice(0, lines.length, ...next.split("\n"));
}

function editInventoryFrontmatter(
  source: string,
  item: InventoryItem,
  patch: InventoryItemMutationPatch,
  now: number,
  preservePlasmidLink = false,
  legacyLocationMetadataMigration = false,
  customProperties?: Readonly<Record<string, NormalizedCustomPropertyValue>>,
): string {
  assertAllowedInventoryMutationPatch(patch);
  const bounds = locateInventoryFrontmatter(source);
  if (!bounds) throw new Error("Inventory note has no YAML frontmatter");
  const newline = /\r\n/.test(source) ? "\r\n" : "\n";
  const lines = bounds.frontmatter.split(/\r?\n/);
  assertNoDuplicateManagedFrontmatterFields(lines, Object.hasOwn(patch, "location"));
  const hasCustomProperties = customProperties !== undefined && Object.keys(customProperties).length > 0;
  // A physical move changes only location and its update clock. Do not run
  // the Properties migration: it rewrites unrelated fields and hidden data.
  const locationOnly = !legacyLocationMetadataMigration
    && !hasCustomProperties
    && Object.keys(patch).length === 1 && Object.hasOwn(patch, "location");
  const touched = new Set(Object.keys(patch));
  touched.add("updatedAt");
  for (const field of touched) {
    if (field === "location" || field === "tags" || field === "id" || field === "path" || field === "createdAt") continue;
    if (!Object.hasOwn(INVENTORY_FRONTMATTER_ALIASES, field)) continue;
    let value = (item as unknown as Record<string, unknown>)[field];
    if (field === "plasmidPath" && typeof value === "string" && !preservePlasmidLink) value = inventoryPlasmidLink(value);
    if (field === "updatedAt" && typeof value === "number") value = locationOnly ? inventoryTimestamp(value) : inventoryLocalTimestamp(value);
    editScalarField(lines, field, value, undefined, undefined, true);
  }
  if (Object.hasOwn(patch, "location")) {
    editLocationField(lines, item.location ?? {});
  }
  if (Object.hasOwn(patch, "tags")) {
    editTagsField(lines, item.tags ?? []);
  }
  if (customProperties) {
    for (const [key, value] of Object.entries(customProperties)) {
      if (value === null) {
        editScalarField(lines, key, null, [key]);
      } else if (Array.isArray(value)) {
        editCustomListField(lines, key, value);
      } else {
        editScalarField(lines, key, value, [key], formatCustomYamlScalar(value));
      }
    }
  }
  const edited = renderInventoryFrontmatter(bounds, lines, newline);
  if (locationOnly || typeof item.updatedAt !== "number") return edited;

  const updates: Record<string, unknown> = { updatedAt: inventoryTimestamp(item.updatedAt) };
  const stored = readStoredCloningNoteMetadata(source);
  const originalCreatedAt = stored.createdAt;
  const generatedCreatedAtDisplay = readStoredInventoryTimestampDisplay(stored, "createdAt");
  const visibleCreatedAt = parseInventoryFrontmatterMarkdown(source, "(inventory note)").createdAt;
  if (
    typeof originalCreatedAt === "string"
    && Number.isFinite(Date.parse(originalCreatedAt))
    && typeof generatedCreatedAtDisplay === "string"
    && typeof visibleCreatedAt === "string"
    && visibleCreatedAt !== generatedCreatedAtDisplay
    && inventoryLocalTimestamp(item.createdAt) === visibleCreatedAt
  ) {
    // A standard local timestamp that no longer matches its witness was
    // edited in the current timezone. Persist the parsed instant with the
    // visible value so later readers in other timezones keep that edit.
    updates.createdAt = inventoryTimestamp(item.createdAt);
  }
  const migrated = applyCloningNoteMetadataUpdates(edited, updates);
  // The metadata migration can serialize the whole document. Apply only its
  // changed properties to our original nodes, retaining explicit keys and
  // untouched aliases/comments while using its updated hidden metadata body.
  const before = parseInventoryFrontmatterMarkdown(edited);
  const after = parseInventoryFrontmatterMarkdown(migrated);
  const migratedBounds = locateInventoryFrontmatter(migrated)!;
  const migratedDocument = parseDocument(migratedBounds.frontmatter);
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (JSON.stringify(before[key]) === JSON.stringify(after[key])) continue;
    const node = migratedDocument.get(key, true);
    const rendered = isScalar(node) && node.range && node.type !== "BLOCK_LITERAL" && node.type !== "BLOCK_FOLDED"
      ? migratedBounds.frontmatter.slice(node.range[0], node.range[1]) : undefined;
    editScalarField(lines, key, after[key], [key], rendered);
  }
  return renderInventoryFrontmatter({ ...bounds, body: migratedBounds.body }, lines, newline);
}

/** Replace a YAML value by its parsed range, keeping keys, anchors and unrelated bytes. */
function editScalarField(
  lines: string[],
  field: string,
  value: unknown,
  aliases = Object.hasOwn(INVENTORY_FRONTMATTER_ALIASES, field) ? INVENTORY_FRONTMATTER_ALIASES[field] : [field],
  renderedValue?: string,
  caseInsensitiveAliases = false,
): void {
  const source = lines.join("\n");
  const document = parseDocument(source, { keepSourceTokens: true });
  const root = document.contents;
  if (!isMap(root) || document.errors.length) {
    throw new InventoryWriteReadbackError(field, "(inventory note)", "has unreadable YAML; repair its front matter before editing");
  }
  let pair = root.items.find(entry => isScalar(entry.key) && aliases.includes(String(entry.key.value)));
  if (!pair && caseInsensitiveAliases) {
    const aliasesLower = new Set(aliases.map((alias) => alias.toLowerCase()));
    pair = root.items.find(entry => isScalar(entry.key) && aliasesLower.has(String(entry.key.value).toLowerCase()));
  }
  const node = pair?.value;
  const empty = value === undefined || value === null || value === "";
  if (isScalar(node) && node.value === value) return;
  if (node) assertInventoryAnchorEditable(document, node, field);
  const serialized = renderedValue ?? (typeof value === "number" || typeof value === "boolean"
    ? String(value) : value && typeof value === "object" ? JSON.stringify(value) : yamlString(String(value)));
  let next: string;
  if (pair && (isScalar(node) || isAlias(node) || isMap(node) || isSeq(node)) && node.range) {
    if (empty) {
      if (root.flow) {
        // Remove only this pair and one parser-identified comma, leaving
        // every other value, comment and space exactly as the user wrote it.
        const token = root.srcToken;
        const position = root.items.indexOf(pair);
        const keyStart = isScalar(pair.key) ? pair.key.range?.[0] : undefined;
        if (token?.type !== "flow-collection" || keyStart === undefined) {
          throw new InventoryWriteReadbackError(field, "(inventory note)", "has an unsupported flow key; use a text property name");
        }
        const current = token.items[position];
        const comma = (position > 0 ? current : token.items[position + 1])?.start.find(part => part.type === "comma");
        const ranges = [{ start: keyStart, end: node.range[1] },
          ...(comma ? [{ start: comma.offset, end: comma.offset + 1 }] : []),
          ...current.start.filter(part => ["anchor", "tag", "explicit-key-ind"].includes(part.type))
            .map(part => ({ start: part.offset, end: part.offset + part.source.length }))];
        next = source;
        for (const range of ranges.sort((a, b) => b.start - a.start)) next = next.slice(0, range.start) + next.slice(range.end);
      } else {
        const keyStart = isScalar(pair.key) ? pair.key.range?.[0] : undefined;
        if (keyStart === undefined) throw new InventoryWriteReadbackError(field, "(inventory note)", "has an unsupported key; use a text property name");
        const start = source.lastIndexOf("\n", keyStart - 1) + 1;
        next = source.slice(0, start) + source.slice(node.range[2]);
      }
    } else {
      // A block node owns its final newline, whereas a simple scalar does not.
      // Retain that separator and its header comment when replacing the payload.
      const old = source.slice(node.range[0], node.range[1]);
      const block = isScalar(node) && (node.type === "BLOCK_LITERAL" || node.type === "BLOCK_FOLDED");
      const comment = block ? extractInlineComment(old.split("\n")[0]) : undefined;
      // Empty scalars may start at their comment marker. Keep the inserted
      // value separate from that comment (and leave its original bytes alone).
      const emptyComment = node.range[0] === node.range[1] && source[node.range[1]] === "#";
      next = source.slice(0, node.range[0]) + (source[node.range[0] - 1] === ":" ? " " : "") + serialized + (comment ? ` ${comment}` : "")
        + (emptyComment ? " " : "") + (old.endsWith("\n") ? "\n" : "") + source.slice(node.range[1]);
    }
  } else if (empty) return;
  else if (root.flow && root.range) {
    const end = root.range[1] - 1;
    const prefix = source.slice(0, end);
    next = prefix + (root.items.length && !prefix.trimEnd().endsWith(",") ? ", " : " ")
      + `${aliases[0]}: ${serialized}` + source.slice(end);
  } else next = `${source}\n${aliases[0]}: ${serialized}`;
  lines.splice(0, lines.length, ...next.split("\n"));
}

/** An edited anchor must not silently change properties outside the edited value. */
function assertInventoryAnchorEditable(document: ReturnType<typeof parseDocument>, node: unknown, field: string): void {
  const children = (value: unknown): unknown[] => isMap(value)
    ? value.items.flatMap(pair => [pair.key, pair.value]) : isSeq(value) ? value.items : [];
  const within = new Set<unknown>();
  const collect = (value: unknown) => { within.add(value); children(value).forEach(collect); };
  collect(node);
  const check = (value: unknown) => {
    if (isAlias(value) && !within.has(value) && within.has(value.resolve(document))) {
      throw new InventoryWriteReadbackError(field, "(inventory note)",
        `uses anchor &${value.source} referenced by another property; replace those aliases with independent values before editing ${field}`);
    }
    children(value).forEach(check);
  };
  check(document.contents);
}

/** Freeze alias consumers before a location anchor is changed or removed. */
function materializeInventoryLocationAliases(lines: string[]): void {
  const source = lines.join("\n");
  const document = parseDocument(source);
  if (!isMap(document.contents) || document.errors.length) {
    throw new InventoryWriteReadbackError("location", "(inventory note)", "has unreadable YAML; repair its front matter before editing");
  }
  const names = new Set(["location", ...["freezer", "shelf", "box", "well", "locationNotes"].flatMap(field => INVENTORY_FRONTMATTER_ALIASES[field])]);
  const children = (value: unknown): unknown[] => isMap(value)
    ? value.items.flatMap(pair => [pair.key, pair.value]) : isSeq(value) ? value.items : [];
  const edited = new Set<unknown>();
  const collect = (value: unknown) => { edited.add(value); children(value).forEach(collect); };
  for (const pair of document.contents.items) {
    if (isScalar(pair.key) && names.has(String(pair.key.value))) collect(pair.value);
  }
  const replacements: { start: number; end: number; value: string }[] = [];
  const visit = (value: unknown) => {
    if (isAlias(value) && edited.has(value.resolve(document)) && value.range) {
      try {
        const resolved: unknown = value.toJS(document);
        // Check before JSON invokes Date.toJSON() or drops Set/Map entries.
        const seen = new Set<unknown>();
        const check = (item: unknown) => {
          if (!item || typeof item !== "object" || seen.has(item)) return;
          if (!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype) throw new Error("unsupported YAML type");
          seen.add(item);
          Object.values(item).forEach(check);
        };
        check(resolved);
        const literal = JSON.stringify(resolved, (_key, item: unknown) => {
          // JSON flow values preserve ordinary YAML data. Refuse numerical
          // values JSON would silently change, rather than altering a consumer.
          if (typeof item === "number" && (!Number.isFinite(item) || Object.is(item, -0))) throw new Error("unsupported number");
          return item;
        });
        if (literal === undefined) throw new Error("no literal value");
        replacements.push({ start: value.range[0], end: value.range[1], value: literal });
      } catch {
        throw new InventoryWriteReadbackError("location", "(inventory note)",
          `uses alias *${value.source} that cannot be preserved as a literal; replace that alias before editing location`);
      }
    }
    children(value).forEach(visit);
  };
  visit(document.contents);
  let next = source;
  for (const replacement of replacements.sort((a, b) => b.start - a.start)) {
    next = next.slice(0, replacement.start) + replacement.value + next.slice(replacement.end);
  }
  if (replacements.length) lines.splice(0, lines.length, ...next.split("\n"));
}

function editLocationField(lines: string[], location: InventoryLocation): void {
  materializeInventoryLocationAliases(lines);
  const source = lines.join("\n");
  const document = parseDocument(source);
  const root = document.contents;
  if (!isMap(root)) throw new InventoryWriteReadbackError("location", "(inventory note)", "must be a YAML map");
  const pair = root.items.find(entry => isScalar(entry.key) && entry.key.value === "location");
  const original = pair?.value;
  const desired: Record<string, string> = {};
  for (const key of ["freezer", "shelf", "box", "well", "notes"] as const) {
    const value = location[key];
    if (typeof value === "string" && value.trim()) desired[key] = value.trim();
  }
  const aliases = {
    freezer: ["freezer", "fridge", "facility", "room"],
    shelf: ["shelf", "drawer", "rack"],
    box: ["box"], well: ["well", "position", "slot"], notes: ["notes", "comments"],
  };
  // A move between existing scalar slots needs only value-range edits.
  // Leave unchanged slots and custom YAML (including tags and spacing) intact.
  const replacements: { start: number; end: number; value: string }[] = [];
  const canSplice = isMap(original) && Object.entries(aliases).every(([key, names]) => {
    const pairs = original.items.filter(entry => isScalar(entry.key) && names.includes(String(entry.key.value)));
    if (!pairs.length) return !desired[key];
    if (pairs.length !== 1 || !desired[key]) return false;
    const node = pairs[0].value;
    if (!(isScalar(node) || isAlias(node)) || !node.range
      || isScalar(node) && (node.type === "BLOCK_LITERAL" || node.type === "BLOCK_FOLDED")) return false;
    if (isScalar(node) && node.value === desired[key]) return true;
    const start = node.range[0];
    replacements.push({ start, end: node.range[1], value: (source[start - 1] === ":" ? " " : "") + yamlString(desired[key]) });
    return true;
  });
  // Keep all flat fallbacks in agreement without adding them to a nested map.
  const editFlat = (addMissing: boolean) => {
    for (const key of ["freezer", "shelf", "box", "well", "notes"] as const) {
      const field = key === "notes" ? "locationNotes" : key;
      const names = INVENTORY_FRONTMATTER_ALIASES[field];
      const present = names.filter(name => root.has(name));
      for (const name of present.length ? present : addMissing ? [names[0]] : []) {
        editScalarField(lines, field, desired[key], [name]);
      }
    }
  };
  if (!pair) { editFlat(true); return; }
  if (canSplice) {
    let next = source;
    for (const replacement of replacements.sort((a, b) => b.start - a.start)) {
      next = next.slice(0, replacement.start) + replacement.value + next.slice(replacement.end);
    }
    lines.splice(0, lines.length, ...next.split("\n"));
    editFlat(false);
    return;
  }
  if (!(isScalar(original) || isAlias(original) || isMap(original) || isSeq(original)) || !original.range) {
    throw new InventoryWriteReadbackError("location", "(inventory note)", "has no editable YAML value; use a location map");
  }
  const resolved = isAlias(original) ? original.resolve(document) : original;
  // Aliased maps become independent location values; their original definition
  // and other consumers keep their meaning, including unknown custom fields.
  const stored: unknown = isMap(resolved) ? resolved.clone() : document.createNode(desired);
  if (!isMap(stored)) throw new InventoryWriteReadbackError("location", "(inventory note)", "must be a YAML map");
  if (!isMap(original)) stored.flow = true;
  stored.anchor = undefined; // The existing anchor prefix lies outside the value range.
  for (const key of ["freezer", "shelf", "box", "well", "notes"] as const) {
    for (const alias of aliases[key]) {
      if (alias !== key || !desired[key]) stored.delete(alias);
    }
    if (desired[key]) {
      // Quote every managed value so a well such as 07 stays text on reread.
      // Keep unshared anchor definitions; their old consumers have already
      // become independent literals above.
      const current = stored.get(key, true);
      if (isScalar(current)) {
        current.value = desired[key];
        current.type = "QUOTE_DOUBLE";
      } else {
        const value = document.createNode(desired[key]);
        value.type = "QUOTE_DOUBLE";
        stored.set(key, value);
      }
    }
  }
  const output: import("yaml").Document = parseDocument("");
  output.contents = stored;
  let serialized: string;
  try {
    serialized = output.toString({ lineWidth: 0, verifyAliasOrder: false }).replace(/\n$/, "");
  } catch {
    throw new InventoryWriteReadbackError("location", "(inventory note)", "contains a YAML type that cannot be preserved; replace tagged custom values with ordinary YAML before editing location");
  }
  const start = original.range[0];
  const indent = start - source.lastIndexOf("\n", start - 1) - 1;
  const rendered = serialized.replace(/\n/g, `\n${" ".repeat(indent)}`);
  const old = source.slice(start, original.range[1]);
  const next = source.slice(0, start) + (source[start - 1] === ":" ? " " : "")
    + rendered + (old.endsWith("\n") ? "\n" : "") + source.slice(original.range[1]);
  lines.splice(0, lines.length, ...next.split("\n"));
  editFlat(false);
}

function editTagsField(lines: string[], tags: readonly string[]): void {
  const normalized = uniqueStrings(tags);
  const document = parseDocument(lines.join("\n"));
  if (!document.errors.length) {
    const fm: unknown = document.toJS();
    if (isInventoryFrontmatter(fm) && JSON.stringify(uniqueStrings(parseTags(fm) ?? [])) === JSON.stringify(normalized)) return;
  }
  // Parsed ranges handle explicit following keys and block-scalar payloads;
  // the common writer also refuses shared anchors with a tags-specific error.
  editScalarField(lines, "tags", normalized.length ? normalized : undefined);
}

/** YAML permits quoted property names in both block and flow maps. */
function inventoryYamlKey(line: string): string | undefined {
  const match = line.match(/^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[A-Za-z0-9_-]+)\s*:(?:\s|$)/);
  if (!match) return undefined;
  const token = match[1];
  if (token[0] !== '"' && token[0] !== "'") return token;
  const key: unknown = parseDocument(token).toJS();
  return typeof key === "string" ? key : undefined;
}

function findTopLevelKeyLine(lines: readonly string[], aliases: readonly string[]): number {
  const wanted = new Set(aliases);
  for (let i = 0; i < lines.length; i++) {
    const key = inventoryYamlKey(lines[i]);
    if (key && wanted.has(key)) return i;
  }
  return -1;
}

/**
 * Managed aliases are a schema boundary. Updating only the first occurrence
 * of `amount`/`qty`, for example, would leave two competing values and make
 * later readers disagree about the record. Refuse duplicate scalar fields
 * so the user can repair the ambiguity deliberately. A location patch is
 * different: its writer reconciles every alias for each location slot.
 */
function assertNoDuplicateManagedFrontmatterFields(lines: readonly string[], editingLocation = false): void {
  const occurrences = new Map<string, string[]>();
  const document = parseDocument(lines.join("\n"));
  const keys = isMap(document.contents) ? document.contents.items.map(pair => isScalar(pair.key) ? pair.key.value : undefined) : [];
  for (const key of keys) {
    if (typeof key !== "string") continue;
    const lowerKey = key.toLowerCase();
    const field = Object.entries(INVENTORY_FRONTMATTER_ALIASES)
      .find(([, aliases]) => aliases.some((alias) => alias.toLowerCase() === lowerKey))?.[0];
    if (!field || editingLocation && ["freezer", "shelf", "box", "well", "locationNotes"].includes(field)) continue;
    const keys = occurrences.get(field) ?? [];
    keys.push(key);
    occurrences.set(field, keys);
  }
  const duplicates = [...occurrences.entries()].filter(([, keys]) => keys.length > 1);
  if (duplicates.length > 0) {
    const detail = duplicates.map(([field, keys]) => `${field} (${keys.join(", ")})`).join("; ");
    throw new Error(`Inventory note has duplicate managed frontmatter fields; repair before mutation: ${detail}`);
  }
}

function topLevelSectionEnd(lines: readonly string[], start: number): number {
  for (let i = start + 1; i < lines.length; i++) {
    if (inventoryYamlKey(lines[i]) !== undefined) return i;
  }
  return lines.length;
}

function isBlockScalarHeader(line: string): boolean {
  const colon = line.indexOf(":");
  if (colon < 0) return false;
  const value = line.slice(colon + 1).trim();
  return /^(?:\||>)(?:[1-9])?(?:[+-])?(?:\s|$)/.test(value)
    || /^(?:\||>)(?:[+-])?(?:[1-9])?(?:\s|$)/.test(value);
}

function blockScalarPayloadEnd(lines: readonly string[], start: number): number {
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (inventoryYamlKey(line) !== undefined) return i;
    // Indented lines and blank separators belong to the block scalar. An
    // unindented comment is external user content and must remain intact.
    if (/^\s+/.test(line) || line.trim() === "") continue;
    return i;
  }
  return lines.length;
}

function renderInventoryFrontmatter(
  bounds: { opening: string; closing: string; body: string },
  lines: readonly string[],
  newline: string,
): string {
  const frontmatter = lines.join(newline);
  // `locateInventoryFrontmatter` strips the separator newline from the
  // payload. Put it back so mutations cannot produce `key: value---`.
  const separator = frontmatter.length > 0 ? newline : "";
  return `${bounds.opening}${frontmatter}${separator}${bounds.closing}${bounds.body}`;
}

function extractInlineComment(line: string): string | undefined {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (quote === null) quote = ch;
      else if (quote === ch) quote = null;
      continue;
    }
    // YAML comments begin outside a quoted scalar and must be separated from
    // the scalar by whitespace. A `#` inside "C# stock" is content.
    if (ch === "#" && quote === null && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(i).trim();
    }
  }
  return undefined;
}

function locateInventoryFrontmatter(source: string): { opening: string; frontmatter: string; closing: string; body: string } | null {
  const openingMatch = source.match(/^(?:\uFEFF)?---[ \t]*\r?\n/);
  if (!openingMatch) return null;
  const opening = openingMatch[0];
  const afterOpening = source.slice(opening.length);
  const closingMatch = afterOpening.match(/^---[ \t]*(?:\r?\n|$)/m);
  if (!closingMatch || closingMatch.index === undefined) return null;
  const frontmatter = afterOpening.slice(0, closingMatch.index).replace(/\r?\n$/, "");
  const closing = closingMatch[0];
  const body = afterOpening.slice(closingMatch.index + closing.length);
  return { opening, frontmatter, closing, body };
}

/** Parse frontmatter with the shared browser YAML parser before any mutation. */
export function parseInventoryFrontmatterMarkdown(
  source: string,
  path = "(inventory note)",
): Record<string, unknown> {
  const bounds = locateInventoryFrontmatter(source);
  if (!bounds) throw new Error(`Existing inventory note ${path} has no YAML frontmatter; refusing lossy overwrite.`);
  let document: ReturnType<typeof parseDocument>;
  try {
    document = parseDocument(bounds.frontmatter, {
      version: "1.2",
      uniqueKeys: true,
      stringKeys: true,
      prettyErrors: true,
      logLevel: "silent",
    });
  } catch (error) {
    throw new Error(
      `Existing inventory note ${path} has unreadable YAML frontmatter: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (document.errors.length > 0) {
    const detail = document.errors.map((error: Error) => error.message).join("; ");
    throw new Error(`Existing inventory note ${path} has unreadable YAML frontmatter: ${detail}`);
  }
  let value: unknown;
  try {
    value = document.toJS({ maxAliasCount: 50 });
  } catch (error) {
    throw new Error(
      `Existing inventory note ${path} has unreadable YAML frontmatter: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  // Blank or comment-only front matter has no contents; an explicit `null` does.
  if (value == null && document.contents == null) return {};
  if (!isInventoryFrontmatter(value)) {
    throw new Error(`Existing inventory note ${path} has unreadable YAML frontmatter.`);
  }
  preserveInventoryBarcodeYamlText(value, document);
  return value;
}

/** Barcodes are identifiers. Keep the spelling of numeric-looking YAML values. */
export function inventoryBarcodeYamlText(node: unknown): string | undefined {
  if (isScalar(node) && node.type === "PLAIN" && typeof node.value === "number") return node.source;
  return undefined;
}

export function preserveInventoryBarcodeYamlText(frontmatter: Record<string, unknown>, document: ReturnType<typeof parseDocument>): void {
  if (!isMap(document.contents)) return;
  for (const key of findFrontmatterKeys(frontmatter, INVENTORY_FRONTMATTER_ALIASES.barcode)) {
    if (typeof frontmatter[key] !== "number") continue;
    const node: unknown = document.get(key, true);
    const barcode = inventoryBarcodeYamlText(isAlias(node) ? node.resolve(document) : node);
    if (barcode !== undefined) frontmatter[key] = barcode;
  }
}

/** Reviewable, byte-preserving repair for the two legacy Properties shapes. */
export function previewInventoryLegacyPropertiesRepair(source: string, path = "(inventory note)"): { markdown: string; changes: string[] } | null {
  const bounds = locateInventoryFrontmatter(source);
  if (!bounds) return null;
  if (/\r\n/.test(bounds.frontmatter) && /(?<!\r)\n/.test(bounds.frontmatter)) {
    throw new Error(`${path} has mixed frontmatter line endings; review it manually`);
  }
  const fm = parseInventoryFrontmatterMarkdown(source, path);
  if (typeof fm["molbio-kind"] !== "string" || fm["molbio-kind"].trim().toLowerCase() !== "inventory") return null;
  const lines = bounds.frontmatter.split(/\r?\n/);
  const changes: string[] = [];
  const locationIndex = findTopLevelKeyLine(lines, ["location"]);
  if (locationIndex >= 0 && fm.location && typeof fm.location === "object" && !Array.isArray(fm.location)) {
    const location = fm.location as Record<string, unknown>;
    const fields = Object.entries(location);
    const flatNames: Record<string, string> = { freezer: "freezer", shelf: "shelf", box: "box", well: "well", notes: "locationNotes" };
    if (fields.some(([key, value]) => !Object.hasOwn(flatNames, key) || typeof value !== "string")) {
      throw new Error(`${path} has location fields that cannot be flattened safely`);
    }
    if (fields.some(([key]) => findTopLevelKeyLine(lines, [flatNames[key]]) >= 0)) {
      throw new Error(`${path} already has conflicting flat location fields`);
    }
    const end = topLevelSectionEnd(lines, locationIndex);
    const comments = lines.slice(locationIndex, end).filter((line) => line.trim() === "" || /^\s*#/.test(line));
    lines.splice(locationIndex, end - locationIndex,
      ...fields.map(([key, value]) => `${flatNames[key]}: ${yamlString(value as string)}`), ...comments);
    changes.push("location → flat freezer, shelf, box, well, and locationNotes fields");
  }
  for (const key of ["createdAt", "updatedAt"] as const) {
    const index = findTopLevelKeyLine(lines, [key]);
    const value = fm[key];
    if (index < 0 || typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) continue;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) throw new Error(`${path} has an invalid ${key} timestamp`);
    const original = lines[index];
    const comment = extractInlineComment(original);
    lines[index] = `${key}: ${yamlString(localDateTime(date))}${comment ? ` ${comment}` : ""}`;
    changes.push(`${key} → ${localDateTime(date)}`);
  }
  if (changes.length === 0) return null;
  const markdown = renderInventoryFrontmatter(bounds, lines, /\r\n/.test(source) ? "\r\n" : "\n");
  const timestamps = Object.fromEntries(changes.flatMap((change) => {
    const key = change.startsWith("createdAt") ? "createdAt" : change.startsWith("updatedAt") ? "updatedAt" : null;
    if (!key) return [];
    const value = fm[key];
    return typeof value === "number" && Number.isFinite(value) ? [[key, inventoryTimestamp(value)]] : [];
  }));
  const output = Object.keys(timestamps).length > 0 ? applyCloningNoteMetadataUpdates(markdown, timestamps) : markdown;
  const intended = parseInventoryItemMarkdown(source, path, { allowRepairStub: true });
  if (isRepairStubFrontmatter(fm)) intended.repairStub = true;
  assertInventoryWriteReadback(output, intended);
  return { markdown: output, changes };
}

/** Read ownership independently of action eligibility; an invalid quantity never frees a tube. */
export function readInventoryOwnershipClaims(frontmatter: Record<string, unknown>, path: string): Pick<InventoryItem, "id" | "path" | "status" | "location" | "barcode"> {
  const parsedId = parseIdWithState(frontmatter, path);
  return {
    path,
    id: parsedId.hasStableId ? parsedId.id : "",
    status: parseStatusWithState(frontmatter).status,
    location: parseLocation(frontmatter),
    barcode: parseStringField(frontmatter, ["barcode", "qr", "qrCode", "qr_code"]),
  };
}

type InventoryReadOptions = { allowRepairStub?: boolean; now?: number };

/** Parse an inventory item from the current source bytes, never from a stale caller snapshot. */
export function parseInventoryItemMarkdown(
  source: string,
  path: string,
  options: InventoryReadOptions = {},
): InventoryItem {
  return parseInventoryDocument(source, path).readItem(options);
}

/** Decode one fresh read. Ownership checks inspect the header before item
 * validation so a damaged item still reserves its known barcode and location. */
export function parseInventoryDocument(source: string, path: string) {
  const frontmatter = parseInventoryFrontmatterMarkdown(source, path);
  return {
    frontmatter,
    readItem: (options: InventoryReadOptions = {}) =>
      inventoryItemFromDocument(source, path, frontmatter, options),
  };
}

function inventoryItemFromDocument(
  source: string, path: string, frontmatter: Record<string, unknown>,
  options: InventoryReadOptions,
): InventoryItem {
  const kind = frontmatter["molbio-kind"];
  const hasInventoryKind = typeof kind === "string"
    ? kind.trim().toLowerCase() === "inventory"
    : Array.isArray(kind) && kind.some((entry) => typeof entry === "string" && entry.trim().toLowerCase() === "inventory");
  if (!hasInventoryKind) {
    throw new Error(`Existing note ${path} does not declare molbio-kind: inventory; refusing mutation.`);
  }
  let index = buildInventoryIndex({ candidates: [{ path, frontmatter }], now: options.now });
  let item = index.items.find((entry) => entry.path === path);
  if (!item && options.allowRepairStub && isRepairStubFrontmatter(frontmatter)) {
    // Explicit repair activation is the one mutation that is allowed to use
    // a quarantined source. Remove only the repair marker from the parsed
    // identity view; the caller's patch still removes it from the original
    // markdown while all other source fields remain authoritative.
    const repairFree = { ...frontmatter };
    delete repairFree["repair-stub"];
    delete repairFree.repair_stub;
    delete repairFree.repairStub;
    index = buildInventoryIndex({ candidates: [{ path, frontmatter: repairFree }], now: options.now });
    item = index.items.find((entry) => entry.path === path);
  }
  if (!item) {
    const invalid = index.quarantined.find(entry => entry.path === path && entry.state === "invalid");
    if (invalid) {
      const detail = invalid.reason.replace(/^Inventory record is invalid: /, "");
      const first = detail.match(/^(\w+)/)?.[1] ?? "";
      const field = Object.prototype.hasOwnProperty.call(INVENTORY_FRONTMATTER_ALIASES, first) ? first
        : /\bamount\b/.test(detail) ? "amount" : "frontmatter";
      throw new InventoryWriteReadbackError(field, path, `is invalid (${detail}); repair that field before editing`);
    }
    throw new Error(`Existing inventory note ${path} has a missing, duplicate, or quarantined stable id; refusing overwrite.`);
  }
  const hidden = readStoredCloningNoteMetadata(source);
  for (const key of ["createdAt", "updatedAt"] as const) {
    const raw = hidden[key];
    const epoch = typeof raw === "number" ? raw : typeof raw === "string" ? Date.parse(raw) : NaN;
    if (!Number.isFinite(epoch)) continue;
    const visible = INVENTORY_FRONTMATTER_ALIASES[key].map(alias => frontmatter[alias]).find(value => value != null);
    const generatedDisplay = readStoredInventoryTimestampDisplay(hidden, key);
    if (visible === (generatedDisplay ?? inventoryLocalTimestamp(epoch))) {
      if (key === "createdAt") item.createdAt = epoch;
      else item.updatedAt = epoch;
    }
  }
  return item;
}

export class InventoryWriteReadbackError extends Error {
  constructor(readonly field: string, path: string, detail: string) {
    super(`Cannot save ${path}: ${field} ${detail}; review the stock and retry.`);
    this.name = "InventoryWriteReadbackError";
  }
}

/** The bytes to be saved must describe the stock whose claims were checked. */
export function assertInventoryWriteReadback(
  source: string,
  intended: InventoryItem,
  expectedCustomProperties?: Readonly<InventoryCustomPropertiesPatch>,
): InventoryItem {
  const fail = (field: string, detail = "does not match the intended stock"): never => {
    throw new InventoryWriteReadbackError(field, intended.path, detail);
  };
  let actual: InventoryItem;
  let actualFm: Record<string, unknown>;
  try {
    // A pure builder may run before the stock has a path; read it back under a stand-in one.
    // Missing legacy creation clocks use a parser fallback; pin that fallback
    // to the captured stock rather than assigning a new instant on reread.
    const document = parseInventoryDocument(source, intended.path || "Inventory/unsaved-stock.md");
    actual = document.readItem({ allowRepairStub: intended.repairStub === true, now: intended.createdAt });
    actualFm = document.frontmatter;
  } catch (error) {
    return fail("frontmatter", `cannot be read back (${error instanceof Error ? error.message : String(error)})`);
  }
  const text = (value: string | undefined) => value?.trim() || undefined;
  for (const field of ["id", "name", "kind", "status", "barcode", "amount", "concentration", "sequence", "expiry", "vendor", "catalog", "lot",
    "receivedAt", "openedAt", "owner", "biosafety", "storageTemp", "derivativeOf", "initialAmount", "reorderThresholdAmount", "reorderTargetAmount", "notes"] as const) {
    if (text(actual[field]) !== text(intended[field])) fail(field);
  }
  if (text(actual.plasmidPath) !== parseInventoryPlasmidLink(text(intended.plasmidPath))) fail("plasmidPath");
  for (const field of ["createdAt", "updatedAt", "freezeThawCount", "reorderThresholdPercent"] as const) {
    if (actual[field] !== intended[field]) fail(field);
  }
  if ((actual.repairStub === true) !== (intended.repairStub === true)) fail("repairStub");
  if (JSON.stringify(uniqueStrings(actual.tags ?? [])) !== JSON.stringify(uniqueStrings(intended.tags ?? []))) fail("tags");
  for (const field of ["freezer", "shelf", "box", "well", "notes"] as const) {
    if (text(actual.location?.[field]) !== text(intended.location?.[field])) fail(`location.${field}`);
  }
  if (expectedCustomProperties) {
    const expectedEntries = Object.entries(expectedCustomProperties);
    if (expectedEntries.length > 0) {
      for (const [key, expected] of expectedEntries) {
        if (expected === undefined) continue;
        const hasKey = Object.prototype.hasOwnProperty.call(actualFm, key) && actualFm[key] !== undefined;
        const actualVal = hasKey ? actualFm[key] : undefined;
        if (expected === null) {
          if (hasKey) fail(`prop:${key}`, "was not removed");
        } else if (typeof expected === "string") {
          if (expected.trim().length === 0) {
            if (hasKey) fail(`prop:${key}`, "was not removed");
          } else if (!hasKey || typeof actualVal !== "string" || actualVal !== expected) {
            fail(`prop:${key}`);
          }
        } else if (typeof expected === "boolean") {
          if (!hasKey || actualVal !== expected) fail(`prop:${key}`);
        } else if (typeof expected === "number") {
          const expectedNum = Object.is(expected, -0) ? 0 : expected;
          if (!hasKey || typeof actualVal !== "number" || !Object.is(actualVal, expectedNum)) {
            fail(`prop:${key}`);
          }
        } else if (Array.isArray(expected)) {
          const expectedList = expected.filter((entry) => entry.trim().length > 0);
          if (expectedList.length === 0) {
            if (hasKey) fail(`prop:${key}`, "was not removed");
          } else if (
            !Array.isArray(actualVal)
            || actualVal.length !== expectedList.length
            || !expectedList.every((entry, idx) => typeof actualVal[idx] === "string" && actualVal[idx] === entry)
          ) {
            fail(`prop:${key}`);
          }
        }
      }
    }
  }
  return actual;
}

/**
 * Build one source-note transaction. This pure helper never creates or
 * mutates outputItemId/outputPath/sourceItemIds/sourcePaths notes. Merge and
 * aliquot lineage is validated and emitted as evidence, while the returned
 * `commitScope` explicitly tells vault callers that a multi-note CAS/journal
 * is still required before treating the workflow as complete.
 */
export function buildInventoryTransaction(input: InventoryTransactionBuildInput): InventoryTransactionResult {
  if (!input || typeof input !== "object") throw new Error("input is required");
  if (!input.item || typeof input.item !== "object") throw new Error("item is required");
  if (!input.transaction || typeof input.transaction !== "object") throw new Error("transaction is required");
  if (typeof input.item.id !== "string" || !input.item.id.trim()) throw new Error("item.id is required");
  const kind = input.transaction.kind;
  if (!isInventoryTransactionKind(kind)) throw new Error(`transaction.kind "${String(kind)}" is not supported`);
  const timestamp = normalizeIsoTimestamp(input.transaction.timestamp ?? input.now, "transaction timestamp");
  const status = input.transaction.status === undefined ? undefined : normalizeTransactionStatus(input.transaction.status);
  const requestedItemId = cleanString(input.transaction.itemId);
  if (requestedItemId && normalizedIdentity(requestedItemId) !== normalizedIdentity(input.item.id)) {
    throw new Error(`transaction itemId ${requestedItemId} does not match item id ${input.item.id}`);
  }
  const requestedTransactionId = cleanString(input.transaction.id);
  if (
    requestedTransactionId
    && sanitizeVaultSegment(requestedTransactionId, "inventory-transaction", 120) !== requestedTransactionId
  ) {
    throw new Error("transaction.id must be a safe vault filename segment of at most 120 characters");
  }
  const transaction: InventoryTransaction = {
    id: requestedTransactionId || transactionId(input.item.id, kind, timestamp),
    // Keep the durable transaction identity canonical to the source item even
    // when a caller supplied a case/Unicode-normalized alias.
    itemId: input.item.id,
    kind,
    timestamp,
  };
  const actor = cleanString(input.transaction.actor);
  const amountDelta = cleanString(input.transaction.amountDelta);
  const remainingAmount = cleanString(input.transaction.remainingAmount);
  const fromLocation = normalizeTransactionLocation(input.transaction.fromLocation, "fromLocation");
  const toLocation = normalizeTransactionLocation(input.transaction.toLocation, "toLocation");
  const outputItemId = cleanString(input.transaction.outputItemId);
  const rawOutputPath = cleanString(input.transaction.outputPath);
  const outputPath = rawOutputPath === undefined
    ? undefined
    : normalizeLineagePathInput(rawOutputPath, "outputPath");
  const sourceItemIds = normalizeTransactionStringList(input.transaction.sourceItemIds, "sourceItemIds");
  const sourcePaths = normalizeTransactionStringList(input.transaction.sourcePaths, "sourcePaths");
  const reason = cleanString(input.transaction.reason);
  const note = cleanString(input.transaction.note);
  const protocolRun = cleanString(input.transaction.protocolRun);
  const lot = cleanString(input.transaction.lot);
  const barcode = cleanString(input.transaction.barcode);
  if (actor) transaction.actor = actor;
  if (amountDelta) transaction.amountDelta = amountDelta;
  if (remainingAmount) transaction.remainingAmount = remainingAmount;
  if (fromLocation) transaction.fromLocation = fromLocation;
  if (toLocation) transaction.toLocation = toLocation;
  if (status) transaction.status = status;
  if (sourceItemIds) transaction.sourceItemIds = sourceItemIds;
  if (sourcePaths) transaction.sourcePaths = sourcePaths;
  if (outputItemId) transaction.outputItemId = outputItemId;
  if (outputPath) transaction.outputPath = outputPath;
  if (reason) transaction.reason = reason;
  if (note) transaction.note = note;
  if (protocolRun) transaction.protocolRun = protocolRun;
  if (lot) transaction.lot = lot;
  if (barcode) transaction.barcode = barcode;
  const normalized = normalizeConsumptionUnits(input.item, transaction);
  assertInventoryTransactionInvariant(input.item, normalized);
  return applyInventoryTransaction(input.item, transaction);
}

function assertInventoryTransactionInvariant(item: InventoryItem, transaction: InventoryTransaction): void {
  assertInventoryAmountInvariant(item);
  if (transaction.itemId !== item.id) {
    throw new Error(`transaction itemId ${String(transaction.itemId)} does not match item id ${item.id}`);
  }
  if (transaction.kind === "created") {
    throw new Error("created transactions require a creation-only path; use restocked for an existing inventory item");
  }
  if (transaction.kind === "used" && !transaction.amountDelta && !transaction.remainingAmount) {
    throw new Error("used transactions require amountDelta or remainingAmount");
  }
  if (transaction.kind === "depleted") {
    const current = item.amount && !isExplicitUnknownAmount(item.amount)
      ? parseAmountString(item.amount)
      : null;
    if (current && decimalCompare(current.decimal, ZERO_DECIMAL) > 0
      && !transaction.amountDelta && !transaction.remainingAmount && !transaction.reason) {
      throw new Error(
        "depleted transactions that consume positive stock require amountDelta, remainingAmount zero, or an explicit reconciliation/disposal reason",
      );
    }
  }
  if (transaction.kind === "aliquoted") {
    if (!transaction.outputItemId && !transaction.outputPath) {
      throw new Error("aliquoted transactions require outputItemId or outputPath");
    }
    assertDistinctOutputIdentity(item, transaction, "aliquoted");
    if (!transaction.amountDelta && !transaction.remainingAmount) {
      throw new Error("aliquoted transactions require amountDelta or remainingAmount");
    }
  }
  if (transaction.kind === "merged") {
    assertMergeLineage(item, transaction);
  }
  if (transaction.kind === "restocked") {
    if (!transaction.amountDelta && !transaction.remainingAmount) {
      throw new Error("restocked transactions require amountDelta or remainingAmount");
    }
    if (isTerminalInventoryStatus(item.status)) {
      throw new Error(`Cannot apply restocked to ${item.status} inventory; restore the item explicitly first`);
    }
    assertRestockAmount(item, transaction);
  }
  if ((transaction.kind === "adjusted" || transaction.kind === "reconciled") && !transaction.remainingAmount) {
    throw new Error(`${transaction.kind} transactions require remainingAmount`);
  }
  if (transaction.kind === "adjusted" || transaction.kind === "reconciled" || transaction.kind === "merged") {
    if (transaction.remainingAmount) {
      assertRemainingAmountCompatible(item, transaction, transaction.kind);
    }
  }
  if (isTerminalInventoryStatus(item.status)
    && ["used", "aliquoted", "restocked", "adjusted", "reconciled", "merged", "depleted", "disposed"].includes(transaction.kind)) {
    throw new Error(`Cannot apply ${transaction.kind} to ${item.status} inventory; restore the item explicitly first`);
  }
  if (item.status === "needs-review"
    && !["status-change", "note"].includes(transaction.kind)) {
    throw new Error(`Cannot apply ${transaction.kind} to needs-review inventory; complete the repair and activate it first`);
  }
  if (transaction.kind === "used" || transaction.kind === "aliquoted" || transaction.kind === "depleted") {
    assertConsumableAmount(item, transaction);
  }
  if ((transaction.kind === "moved" || transaction.kind === "transferred") && !transaction.toLocation) {
    throw new Error(`${transaction.kind} transactions require toLocation`);
  }
  if (transaction.kind === "status-change" && !transaction.status) {
    throw new Error("status-change transactions require status");
  }
  if (transaction.kind === "disposed") {
    if (!transaction.reason) throw new Error("disposed transactions require a reason");
    if (transaction.status && !isTerminalInventoryStatus(transaction.status)) {
      throw new Error("disposed transactions require a terminal status (archived or lost)");
    }
    assertTerminalAmountInput(item, transaction, "disposed");
  }
  if (transaction.kind === "status-change") {
    if (item.status && isTerminalInventoryStatus(item.status) && isActiveStockStatus(transaction.status)) {
      if (!transaction.reason) {
        throw new Error("Restoring terminal inventory to active stock requires an explicit reason");
      }
    }
    if (transaction.status && isTerminalInventoryStatus(transaction.status)) {
      if (!transaction.reason) throw new Error("Changing inventory to a terminal status requires a reason");
      if (transaction.status === "lost") assertTerminalAmountInput(item, transaction, "status-change");
    }
  }
}

function assertInventoryAmountInvariant(item: InventoryItem): void {
  if (!item.amount) {
    if (item.status === "depleted") {
      throw new Error("Depleted inventory must record an amount of zero.");
    }
    return;
  }
  if (isExplicitUnknownAmount(item.amount)) {
    if (!isTerminalInventoryStatus(item.status)) {
      throw new Error(`Inventory item amount "${item.amount}" may be explicitly unknown only for terminal inventory.`);
    }
    return;
  }
  const parsed = parseAmountString(item.amount);
  if (!parsed) throw new Error(`Inventory item amount "${item.amount}" is malformed or not finite.`);
  if (decimalCompare(parsed.decimal, ZERO_DECIMAL) < 0) {
    throw new Error(`Inventory item amount "${item.amount}" must be non-negative.`);
  }
  if (isActiveStockStatus(item.status) && decimalCompare(parsed.decimal, ZERO_DECIMAL) <= 0) {
    throw new Error(`Inventory item amount "${item.amount}" must be greater than zero for active ${item.status} stock.`);
  }
  if (item.status === "depleted" && decimalCompare(parsed.decimal, ZERO_DECIMAL) !== 0) {
    throw new Error(`Inventory item amount "${item.amount}" must be exactly zero for depleted inventory.`);
  }
}

/** Normalize a stable inventory id or vault-relative path for comparisons. */
export function normalizeInventoryIdentity(value: string | undefined): string {
  return (value ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".")
    .join("/")
    .normalize("NFC")
    .toLocaleLowerCase("en-US");
}

/**
 * Normalize a reserved inventory namespace using the cross-platform path
 * rules applied to generated filenames. Windows treats trailing dots/spaces
 * in path segments as equivalent to their trimmed spelling, so those aliases
 * must not reopen the recovery or operation-journal folders on another OS.
 */
export function normalizePortableInventoryNamespace(value: string): string {
  return normalizeInventoryIdentity(value)
    .split("/")
    .map((segment) => segment.replace(/[ .]+$/g, ""))
    .filter(Boolean)
    .join("/");
}

// Keep the internal call sites compact while exposing the exact same rule to
// the journal/recovery adapter. There must be one identity normalization rule
// across index, transactions, and reciprocal-link recovery.
const normalizedIdentity = normalizeInventoryIdentity;

function hasAsciiControl(path: string): boolean {
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

/**
 * Inventory candidates and lineage paths are vault-relative note identities.
 * Validate them at the index boundary as well as at transaction-input
 * boundaries; callers may supply candidates from a bridge or sync adapter
 * that did not inherit the UI's path checks.
 */
export function isSafeInventoryNotePath(path: string): boolean {
  if (!path || !path.endsWith(".md") || path.startsWith("/") || path.includes("\\")) return false;
  if (/^[A-Za-z]:/u.test(path) || /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(path)) return false;
  if (hasAsciiControl(path)) return false;
  const parts = path.split("/");
  return parts.length > 0 && parts.every((part) => Boolean(part) && part !== "." && part !== "..");
}

function normalizeInventoryPathIdentity(value: string | undefined): string {
  return (value ?? "").trim().replace(/\\/g, "/").normalize("NFC");
}

function assertDistinctOutputIdentity(
  item: InventoryItem,
  transaction: InventoryTransaction,
  kind: "aliquoted" | "merged",
): void {
  const sourceId = normalizedIdentity(item.id);
  const sourcePath = normalizedIdentity(item.path);
  if (transaction.outputItemId && normalizedIdentity(transaction.outputItemId) === sourceId) {
    throw new Error(`${kind} outputItemId must identify a distinct destination from the source item`);
  }
  if (transaction.outputPath && normalizedIdentity(transaction.outputPath) === sourcePath) {
    throw new Error(`${kind} outputPath must identify a distinct destination from the source path`);
  }
}

function assertMergeLineage(item: InventoryItem, transaction: InventoryTransaction): void {
  if (!transaction.outputItemId && !transaction.outputPath) {
    throw new Error("merged transactions require outputItemId or outputPath for the destination");
  }
  assertDistinctOutputIdentity(item, transaction, "merged");
  const sourceIds = transaction.sourceItemIds ?? [];
  const uniqueSourceIds = uniqueIdentityStrings(sourceIds);
  if (uniqueSourceIds.length !== sourceIds.length) {
    throw new Error("merged sourceItemIds must be unique");
  }
  if (uniqueSourceIds.length < 2) {
    throw new Error("merged transactions require at least two distinct source item ids");
  }
  if (!uniqueSourceIds.some((sourceId) => normalizedIdentity(sourceId) === normalizedIdentity(item.id))) {
    throw new Error("merged sourceItemIds must include the source itemId");
  }
  const destinationId = normalizedIdentity(transaction.outputItemId);
  if (destinationId && uniqueSourceIds.some((sourceId) => normalizedIdentity(sourceId) === destinationId)) {
    throw new Error("merged destination outputItemId must be distinct from every source item id");
  }
  const sourcePaths = transaction.sourcePaths ?? [];
  const uniqueSourcePaths = uniqueIdentityStrings(sourcePaths);
  if (uniqueSourcePaths.length !== sourcePaths.length) {
    throw new Error("merged sourcePaths must be unique");
  }
  if (transaction.outputPath) {
    const destinationPath = normalizedIdentity(transaction.outputPath);
    if (uniqueSourcePaths.some((sourcePath) => normalizedIdentity(sourcePath) === destinationPath)) {
      throw new Error("merged destination outputPath must be distinct from every source path");
    }
  }
}

function assertTerminalAmountInput(
  item: InventoryItem,
  transaction: InventoryTransaction,
  kind: "disposed" | "status-change",
): void {
  const raw = transaction.remainingAmount?.trim();
  if (!raw) return;
  if (isExplicitUnknownAmount(raw)) return;
  const next = parseAmountString(raw);
  if (!next || decimalCompare(next.decimal, ZERO_DECIMAL) !== 0) {
    throw new Error(`${kind} remainingAmount must be zero or explicitly unknown`);
  }
  const current = item.amount && !isExplicitUnknownAmount(item.amount)
    ? parseAmountString(item.amount)
    : null;
  if (current && !compatibleAmountUnits(current.unit, next.unit)) {
    throw new Error(`${kind} remainingAmount unit mismatch (current "${current.unit ?? ""}", remaining "${next.unit ?? ""}")`);
  }
}

function zeroAmountFor(currentAmount: string | undefined): string {
  if (currentAmount && !isExplicitUnknownAmount(currentAmount)) {
    const current = parseAmountString(currentAmount);
    if (current?.unit) return `0 ${current.unit}`;
  }
  return "0";
}

function assertResultingInventoryState(
  before: InventoryItem,
  transaction: InventoryTransaction,
  patch: Partial<InventoryItem>,
): void {
  const nextStatus = patch.status ?? before.status;
  const nextAmount = patch.amount !== undefined ? patch.amount : before.amount;
  if (transaction.kind === "restocked" && nextAmount && !isExplicitUnknownAmount(nextAmount)) {
    const parsed = parseAmountString(nextAmount);
    if (parsed && decimalCompare(parsed.decimal, ZERO_DECIMAL) > 0
      && (nextStatus === "depleted" || isTerminalInventoryStatus(nextStatus))) {
      throw new Error(`Positive restock cannot retain ${nextStatus} status`);
    }
  }
  if (isActiveStockStatus(nextStatus)) {
    // Quantity is optional for records such as location-only references. If a
    // quantity is present, however, active stock may not carry an unknown or
    // non-positive value.
    if (nextAmount !== undefined) {
      if (isExplicitUnknownAmount(nextAmount)) {
        throw new Error(`Active ${nextStatus} inventory requires a known positive amount when amount is present`);
      }
      const parsed = parseAmountString(nextAmount);
      if (!parsed || decimalCompare(parsed.decimal, ZERO_DECIMAL) <= 0) {
        throw new Error(`Active ${nextStatus} inventory requires a positive amount when amount is present`);
      }
    }
  }
  if (nextStatus === "depleted") {
    if (!nextAmount || isExplicitUnknownAmount(nextAmount)) {
      throw new Error("Depleted inventory requires a known zero amount");
    }
    const parsed = parseAmountString(nextAmount);
    if (!parsed || decimalCompare(parsed.decimal, ZERO_DECIMAL) !== 0) {
      throw new Error("Depleted inventory requires an amount of exactly zero");
    }
  }
  if (isTerminalInventoryStatus(nextStatus)) {
    if (nextStatus === "lost" && !nextAmount) throw new Error(`Terminal ${nextStatus} inventory requires zero or explicitly unknown amount`);
    if (nextStatus === "lost" && nextAmount && !isExplicitUnknownAmount(nextAmount)) {
      const parsed = parseAmountString(nextAmount);
      if (!parsed || decimalCompare(parsed.decimal, ZERO_DECIMAL) !== 0) {
        throw new Error(`Terminal ${nextStatus} inventory requires zero or explicitly unknown amount`);
      }
    }
    if (nextStatus !== before.status && !transaction.reason) {
      throw new Error("Changing inventory to a terminal status requires a reason");
    }
  }
  if (isTerminalInventoryStatus(before.status) && isActiveStockStatus(nextStatus)) {
    if (transaction.kind !== "status-change" || !transaction.reason) {
      throw new Error("Restoring terminal inventory to active stock requires an explicit reason");
    }
  }
  if (transaction.kind === "merged") {
    const sourceLifecycleClosed = nextStatus === "depleted" || isTerminalInventoryStatus(nextStatus);
    if (!sourceLifecycleClosed) {
      throw new Error("Merged inventory sources must finish depleted or in a terminal status");
    }
    if (!nextAmount) {
      throw new Error("Merged inventory sources must record zero or explicitly unknown remaining amount");
    }
    if (!isExplicitUnknownAmount(nextAmount)) {
      const parsed = parseAmountString(nextAmount);
      if (!parsed || decimalCompare(parsed.decimal, ZERO_DECIMAL) !== 0) {
        throw new Error("Merged inventory sources must record zero or explicitly unknown remaining amount");
      }
    }
  }
}

export function applyInventoryTransaction(item: InventoryItem, transaction: InventoryTransaction): InventoryTransactionResult {
  // Public callers can invoke the apply layer directly (including bridge
  // adapters), so do not rely on buildInventoryTransaction having performed
  // lifecycle and consumption validation first.
  transaction = {
    ...transaction,
    timestamp: normalizeIsoTimestamp(transaction.timestamp, "transaction timestamp"),
    itemId: transaction.itemId && normalizedIdentity(transaction.itemId) === normalizedIdentity(item.id)
      ? item.id
      : transaction.itemId,
  };
  transaction = normalizeConsumptionUnits(item, transaction);
  assertInventoryTransactionInvariant(item, transaction);
  const warnings: string[] = [];
  if (transaction.kind === "aliquoted" || transaction.kind === "merged") {
    // This pure builder updates exactly one source item and emits one
    // transaction note. outputItemId/outputPath/sourceItemIds/sourcePaths are
    // lineage evidence for a caller-owned follow-up write, not a claim that
    // destination/source notes were atomically created or mutated here.
    warnings.push(
      `${transaction.kind} lineage is source-note metadata only; destination and other source notes require a separate workflow that checks each note's revision`,
    );
  }
  const patch: Partial<InventoryItem> = {};
  // `used` / `aliquoted` / `depleted` transactions update `item.amount` from
  // an explicit `remainingAmount`. Agents and the HTTP/MCP bridge typically
  // express a consumption as `amountDelta: "10 uL"` (positive = removed),
  // expecting the engine to subtract from the current amount. Without that,
  // a stock decrement would silently no-op on the AMOUNT — only the markdown
  // transaction record would reflect the delta. We compute the
  // remaining amount when (a) the caller didn't pass `remainingAmount`, (b)
  // the caller did pass an `amountDelta`, and (c) the existing amount parses
  // as an exact decimal/scientific quantity + unit. Otherwise we leave behavior as-is.
  function computeRemainingFromDelta(): string | undefined {
    if (transaction.remainingAmount) return undefined;
    if (!transaction.amountDelta) return undefined;
    return subtractAmount(item.amount, transaction.amountDelta, warnings);
  }
  switch (transaction.kind) {
    case "created":
      break;
    case "restocked": {
      const remaining = transaction.remainingAmount ?? addAmount(item.amount, transaction.amountDelta, warnings);
      if (remaining) patch.amount = remaining;
      if (transaction.status) patch.status = transaction.status;
      // A positive restock revives depleted stock by default. A positive
      // result may not remain marked depleted or terminal; the resulting
      // state invariant below rejects an explicit contradictory status.
      else if (item.status === "depleted" && remaining) {
        const policyStatus = deriveStatusFromAmount(remaining, item.amount, item);
        patch.status = policyStatus ?? "in-stock";
      }
      break;
    }
    case "adjusted":
    case "reconciled":
      if (transaction.remainingAmount) patch.amount = transaction.remainingAmount;
      if (transaction.status) patch.status = transaction.status;
      break;
    case "merged":
      if (transaction.remainingAmount) patch.amount = transaction.remainingAmount;
      if (transaction.status) patch.status = transaction.status;
      break;
    case "freeze-cycle":
      patch.freezeThawCount = (item.freezeThawCount ?? 0) + 1;
      break;
    case "transferred":
    case "moved":
      patch.location = transaction.toLocation!;
      break;
    case "reserved":
      patch.tags = uniqueStrings([...(item.tags ?? []), "reserved"]);
      break;
    case "released":
      patch.tags = (item.tags ?? []).filter((tag) => tag.toLowerCase() !== "reserved");
      break;
    case "used": {
      // Compute remaining from delta when remainingAmount
      // is absent so the stock-decrement workflow works end-to-end.
      const remaining = transaction.remainingAmount ?? computeRemainingFromDelta();
      if (remaining) patch.amount = remaining;
      if (transaction.status) patch.status = transaction.status;
      break;
    }
    case "depleted": {
      patch.status = "depleted";
      const remaining = transaction.remainingAmount ?? computeRemainingFromDelta();
      patch.amount = remaining ?? zeroAmountFor(item.amount);
      break;
    }
    case "disposed": {
      patch.status = transaction.status ?? "archived";
      patch.tags = uniqueStrings([...(item.tags ?? []), "disposed"]);
      patch.amount = transaction.remainingAmount && isExplicitUnknownAmount(transaction.remainingAmount)
        ? "unknown"
        : transaction.remainingAmount ?? zeroAmountFor(item.amount);
      break;
    }
    case "thawed":
      patch.freezeThawCount = (item.freezeThawCount ?? 0) + 1;
      break;
    case "status-change":
      patch.status = transaction.status!;
      if (transaction.remainingAmount) patch.amount = transaction.remainingAmount;
      break;
    case "aliquoted": {
      const remaining = transaction.remainingAmount ?? computeRemainingFromDelta();
      if (remaining) patch.amount = remaining;
      break;
    }
    case "note":
      break;
  }
  // Explicit remaining amounts accept the same aliases as deltas, but the
  // stock keeps its own unit spelling in storage.
  if (patch.amount && item.amount) {
    const current = parseAmountString(item.amount);
    const next = parseAmountString(patch.amount);
    if (current?.unit && next && compatibleAmountUnits(current.unit, next.unit)) {
      patch.amount = `${decimalToString(next.decimal)} ${current.unit}`;
    }
  }
  if (transaction.lot) patch.lot = transaction.lot;
  if (transaction.barcode) patch.barcode = transaction.barcode;
  // Auto-status from remaining amount. When a consumption
  // transaction (`used` / `aliquoted` / `depleted`) lands AND the caller did
  // not explicitly set `transaction.status`, derive the new status from the
  // resulting `patch.amount` so the low-stock alert actually
  // fires without callers having to know the threshold. `depleted` ignores
  // this because it already pins status to "depleted" above. Low stock uses
  // the item's stable baseline percent or an explicitly configured absolute
  // policy in the same units; callers can still pin status explicitly.
  if (
    (transaction.kind === "used" || transaction.kind === "aliquoted")
    && !transaction.status
    && patch.amount
    && item.status !== "archived"
    && item.status !== "lost"
  ) {
    const autoStatus = deriveStatusFromAmount(patch.amount, item.amount);
    const policyStatus = (
      item.initialAmount
      || item.reorderThresholdAmount
      || item.reorderThresholdPercent !== undefined
    )
      ? deriveStatusFromAmount(patch.amount, item.amount, item)
      : autoStatus;
    if (policyStatus && policyStatus !== item.status) patch.status = policyStatus;
  }
  if (
    (transaction.kind === "used" || transaction.kind === "aliquoted" || transaction.kind === "depleted")
    && !item.initialAmount
    && item.amount
  ) {
    patch.initialAmount = item.amount;
  }
  assertResultingInventoryState(item, transaction, patch);
  assertTransactionChangesState(item, transaction, patch);
  const updated = buildInventoryItemUpdate(item, patch, Date.parse(transaction.timestamp));
  return {
    transaction,
    item: updated.item,
    markdown: buildInventoryTransactionMarkdown(transaction, item, updated.item),
    warnings,
    commitScope: transaction.kind === "aliquoted" || transaction.kind === "merged"
      ? "multi-note-required"
      : "source-note-only",
  };
}

/**
 * Reject ambiguous consumption requests before subtraction. A warning plus a
 * clamped zero leaves a transaction claiming more material was removed than
 * the source contained; a malformed or unit-mismatched request is safer as a
 * hard failure that the caller can correct or explicitly record as a
 * reconciliation.
 */
function normalizeConsumptionUnits(item: InventoryItem, transaction: InventoryTransaction): InventoryTransaction {
  if (!["used", "aliquoted", "depleted"].includes(transaction.kind)) return transaction;
  const current = item.amount ? parseAmountString(item.amount) : null;
  if (!current) return transaction;
  const result = { ...transaction };
  for (const field of ["amountDelta", "remainingAmount"] as const) {
    const raw = transaction[field];
    if (!raw) continue;
    const parsed = parseAmountString(raw);
    if (!parsed) continue; // The invariant supplies the malformed-quantity error.
    const unitError = inventoryAmountUnitError(item.amount) || inventoryAmountUnitError(raw);
    if (unitError) throw new Error(unitError);
    if (compatibleAmountUnits(parsed.unit, current.unit)) continue;
    const converted = amountInStockUnit(parsed, current.unit);
    if (!converted) throw new Error(`Enter the amount in ${current.unit || "the stock's unit"}.`);
    result[field] = `${decimalToString(converted.decimal)}${current.unit ? ` ${current.unit}` : ""}`;
  }
  return result;
}

function assertConsumableAmount(item: InventoryItem, transaction: InventoryTransaction): void {
  const rawDelta = transaction.amountDelta?.trim();
  const rawRemaining = transaction.remainingAmount?.trim();
  if (!rawDelta && !rawRemaining) return; // `used`/`aliquoted` invariants handle required presence.

  const current = item.amount ? parseAmountString(item.amount) : null;
  if (!current || decimalCompare(current.decimal, ZERO_DECIMAL) < 0) {
    throw new Error("Consumption requires a parseable current amount before applying a delta.");
  }

  let delta: ParsedAmount | null = null;
  let remaining: ParsedAmount | null = null;
  if (rawDelta) {
    delta = parseAmountString(rawDelta);
    if (!delta || decimalCompare(delta.decimal, ZERO_DECIMAL) <= 0) {
      throw new Error(`Consumption amountDelta must be a positive, parseable amount: "${rawDelta}".`);
    }
    if (!compatibleAmountUnits(current.unit, delta.unit)) {
      throw amountUnitError("Consumption", current.unit, delta.unit);
    }
    if (decimalCompare(delta.decimal, current.decimal) > 0) {
      throw new Error(`Only ${item.amount} left.`);
    }
  }
  if (rawRemaining) {
    remaining = parseAmountString(rawRemaining);
    if (!remaining || decimalCompare(remaining.decimal, ZERO_DECIMAL) < 0) {
      throw new Error(`Consumption remainingAmount must be a non-negative, parseable amount: "${rawRemaining}".`);
    }
    if (!compatibleAmountUnits(current.unit, remaining.unit)) {
      throw new Error(`Consumption remainingAmount unit mismatch (current "${current.unit ?? ""}", remaining "${remaining.unit ?? ""}").`);
    }
    if (decimalCompare(remaining.decimal, current.decimal) > 0) {
      throw new Error(`Consumption remainingAmount ${rawRemaining} exceeds available amount ${item.amount}.`);
    }
    if ((transaction.kind === "used" || transaction.kind === "aliquoted")
      && decimalCompare(remaining.decimal, current.decimal) === 0) {
      throw new Error("Consumption would leave the amount unchanged; provide a positive draw or an explicit reconciliation.");
    }
  }
  if (delta && remaining) {
    const expected = decimalSubtract(current.decimal, delta.decimal);
    if (decimalCompare(expected, remaining.decimal) !== 0) {
      throw new Error(`Consumption amountDelta and remainingAmount disagree (expected ${decimalToString(expected)}, found ${decimalToString(remaining.decimal)}).`);
    }
  }
}

/** An amount whose unit does not fit the stock's, said in the stock's units. */
function amountUnitError(kind: string, current: string | undefined, delta: string | undefined): Error {
  return new Error(current && !delta ? `The amount needs the stock's unit (${current}).`
    : current && delta ? `The amount is in ${delta} and the stock is in ${current}.`
      : `${kind} amountDelta unit mismatch (current "${current ?? ""}", delta "${delta ?? ""}").`);
}

/** Restocking is additive, so every supplied quantity must be finite and > 0. */
function assertRestockAmount(item: InventoryItem, transaction: InventoryTransaction): void {
  const rawDelta = transaction.amountDelta?.trim();
  const rawRemaining = transaction.remainingAmount?.trim();
  const current = item.amount ? parseAmountString(item.amount) : null;
  if (item.amount && (!current || decimalCompare(current.decimal, ZERO_DECIMAL) < 0)) {
    throw new Error(`Restock requires a parseable non-negative current amount: "${item.amount}".`);
  }
  const delta = rawDelta ? parseAmountString(rawDelta) : null;
  if (rawDelta && (!delta || decimalCompare(delta.decimal, ZERO_DECIMAL) <= 0)) {
    throw new Error(`Restock amountDelta must be a positive, finite amount: "${rawDelta}".`);
  }
  const remaining = rawRemaining ? parseAmountString(rawRemaining) : null;
  if (rawRemaining && (!remaining || decimalCompare(remaining.decimal, ZERO_DECIMAL) <= 0)) {
    throw new Error(`Restock remainingAmount must be a positive, finite amount: "${rawRemaining}".`);
  }
  if (current && delta && !compatibleAmountUnits(current.unit, delta.unit)) {
    throw amountUnitError("Restock", current.unit, delta.unit);
  }
  if (current && remaining && !compatibleAmountUnits(current.unit, remaining.unit)) {
    throw new Error(`Restock remainingAmount unit mismatch (current "${current.unit ?? ""}", remaining "${remaining.unit ?? ""}").`);
  }
  if (current && remaining && decimalCompare(remaining.decimal, current.decimal) < 0) {
    throw new Error(`Restock remainingAmount must exceed current amount ${item.amount}; found ${rawRemaining}.`);
  }
  if (delta && remaining) {
    if (!current && !compatibleAmountUnits(delta.unit, remaining.unit)) {
      throw new Error(`Restock amountDelta and remainingAmount unit mismatch (delta "${delta.unit ?? ""}", remaining "${remaining.unit ?? ""}").`);
    }
    const expected = current ? decimalAdd(current.decimal, delta.decimal) : delta.decimal;
    if (decimalCompare(expected, remaining.decimal) !== 0) {
      throw new Error(`Restock amountDelta and remainingAmount disagree (expected ${decimalToString(expected)}, found ${decimalToString(remaining.decimal)}).`);
    }
  }
}

/** Validate an explicit replacement quantity against the item's current unit. */
function assertRemainingAmountCompatible(
  item: InventoryItem,
  transaction: InventoryTransaction,
  kind: "adjusted" | "reconciled" | "merged",
): void {
  const raw = transaction.remainingAmount?.trim() ?? "";
  const next = parseAmountString(raw);
  if (!next || decimalCompare(next.decimal, ZERO_DECIMAL) < 0) {
    throw new Error(`${kind} remainingAmount must be a non-negative, finite amount: "${raw}".`);
  }
  const current = item.amount ? parseAmountString(item.amount) : null;
  if (item.amount && !current) {
    throw new Error(`${kind} requires a parseable current amount before changing it.`);
  }
  if (current && !compatibleAmountUnits(current.unit, next.unit)) {
    throw new Error(`${kind} remainingAmount unit mismatch (current "${current.unit ?? ""}", remaining "${next.unit ?? ""}").`);
  }
}

function compatibleAmountUnits(left: string | undefined, right: string | undefined): boolean {
  const a = normalizeAmountUnit(left);
  const b = normalizeAmountUnit(right);
  return a === b;
}

/** Normalize only aliases: SI prefixes and molar M remain case-sensitive. */
export function normalizeInventoryAmountUnit(unit: string | undefined): string {
  return (unit ?? "").trim().replace(/[μµ]/g, "u").split("/").map(value => {
    const part = value.trim();
    const word = part.toLowerCase();
    if (/^[pnumk]?[Ll]$/.test(part)) return part.slice(0, -1) + "L";
    // U is not an SI prefix, so an all-caps UL can only be microlitres; an
    // all-caps MM or ML stays refused (millimolar or millimetre? megalitre?).
    if (part === "UL") return "uL";
    if (word === "unit" || word === "units") return "U";
    if (word === "boxes") return "box";
    if (/^(tube|vial|bottle|kit|plate|reaction|rxn|test|aliquot|item|cell)s$/.test(word)) return word.slice(0, -1);
    if (INVENTORY_COUNT_UNITS.has(word)) return word;
    return part;
  }).join("/");
}
const normalizeAmountUnit = normalizeInventoryAmountUnit;

/** State-changing transaction kinds must not be allowed to append a no-op. */
function assertTransactionChangesState(
  before: InventoryItem,
  transaction: InventoryTransaction,
  patch: Partial<InventoryItem>,
): void {
  if (transaction.kind === "note") return;
  const managedKeys: ReadonlyArray<keyof InventoryItem> = [
    "amount",
    "status",
    "location",
    "tags",
    "freezeThawCount",
    "lot",
    "barcode",
    "initialAmount",
  ];
  const changed = managedKeys.some((key) => {
    const requested = patch[key];
    // `buildInventoryItemUpdate` merges partial location updates with the
    // existing structured location. Compare that effective value here so a
    // request that repeats only the already-present freezer field cannot
    // append a state-changing event that leaves the item unchanged.
    const next = key === "location" && requested !== undefined
      ? {
        ...(before.location ?? {}),
        ...stripUndefined((requested ?? {}) as Record<string, unknown>),
      }
      : requested === undefined ? before[key] : requested;
    return !inventoryValuesEqual(next, before[key], key);
  });
  if (!changed) {
    throw new Error(`${transaction.kind} transaction would not change inventory item ${before.id}.`);
  }
}

function inventoryValuesEqual(
  left: unknown,
  right: unknown,
  key: keyof InventoryItem,
): boolean {
  if (key === "amount" && typeof left === "string" && typeof right === "string") {
    const a = parseAmountString(left);
    const b = parseAmountString(right);
    if (a && b) {
      return decimalCompare(a.decimal, b.decimal) === 0
        && compatibleAmountUnits(a.unit, b.unit);
    }
  }
  if (key === "tags" && Array.isArray(left) && Array.isArray(right)) {
    const normalizeTags = (tags: unknown[]): string[] => tags
      .filter((tag): tag is string => typeof tag === "string")
      .map((tag) => tag.trim().toLowerCase())
      .filter(Boolean)
      .sort();
    return JSON.stringify(normalizeTags(left)) === JSON.stringify(normalizeTags(right));
  }
  return JSON.stringify(stableInventoryValue(left)) === JSON.stringify(stableInventoryValue(right));
}

function stableInventoryValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => stableInventoryValue(entry));
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, stableInventoryValue(record[key])]),
    );
  }
  return value;
}

/**
 * Subtract a quantity expressed as `<number><unit>` from a
 * current amount expressed the same way. Returns
 * the new amount string, preserving the original unit. Returns `undefined`
 * (the no-op) when either side fails to parse so callers fall back to
 * leaving `item.amount` unchanged.
 *
 * Positive deltas are treated as removal. The transaction kind encodes the
 * direction, so signed negative deltas are rejected at the public boundary
 * rather than being interpreted ambiguously. Sub-zero results clamp
 * to "0 <unit>" rather than going negative; the auto-status derivation
 * above will flip the item to `depleted` when amount <= 0.
 */
function subtractAmount(currentAmount: string | undefined, delta: string, warnings: string[]): string | undefined {
  if (!currentAmount || typeof currentAmount !== "string") {
    warnings.push("cannot apply amountDelta: current amount is unset");
    return undefined;
  }
  const cur = parseAmountString(currentAmount);
  if (!cur) {
    warnings.push(`cannot apply amountDelta: current amount "${currentAmount}" is not parseable`);
    return undefined;
  }
  const del = parseAmountString(delta);
  if (!del) {
    warnings.push(`cannot apply amountDelta: delta "${delta}" is not parseable`);
    return undefined;
  }
  // Unit mismatch — only allow when one side is unit-less (rare) OR they
  // match case-insensitively. Otherwise refuse rather than do a silent
  // wrong-unit subtraction.
  const curUnit = (cur.unit ?? "").trim();
  const delUnit = (del.unit ?? "").trim();
  if (curUnit && delUnit && !compatibleAmountUnits(curUnit, delUnit)) {
    warnings.push(`cannot apply amountDelta: unit mismatch (current "${curUnit}", delta "${delUnit}")`);
    return undefined;
  }
  const magnitude = decimalAbs(del.decimal);
  const remainingValue = decimalSubtract(cur.decimal, magnitude);
  // Clamp to zero — never produce a negative amount in user-facing storage.
  // The auto-status derivation picks up the zero case and flips to depleted.
  // The legacy source contract was `const clamped = remainingValue < 0 ? 0 : remainingValue`;
  // the exact decimal comparison below is the same clamp without lossy number coercion.
  const clamped = decimalCompare(remainingValue, ZERO_DECIMAL) < 0 ? ZERO_DECIMAL : remainingValue;
  const out = curUnit ? `${decimalToString(clamped)} ${curUnit}` : decimalToString(clamped);
  return out;
}

function addAmount(currentAmount: string | undefined, delta: string | undefined, warnings: string[]): string | undefined {
  if (!delta) return currentAmount;
  const del = parseAmountString(delta);
  if (!del) {
    warnings.push(`cannot apply amountDelta: delta "${delta}" is not parseable`);
    return undefined;
  }
  if (!currentAmount) return `${decimalToString(decimalAbs(del.decimal))}${del.unit ? ` ${del.unit}` : ""}`;
  const cur = parseAmountString(currentAmount);
  if (!cur) {
    warnings.push(`cannot apply amountDelta: current amount "${currentAmount}" is not parseable`);
    return undefined;
  }
  const curUnit = (cur.unit ?? "").trim();
  const delUnit = (del.unit ?? "").trim();
  if (curUnit && delUnit && !compatibleAmountUnits(curUnit, delUnit)) {
    warnings.push(`cannot apply amountDelta: unit mismatch (current "${curUnit}", delta "${delUnit}")`);
    return undefined;
  }
  const total = decimalAdd(cur.decimal, decimalAbs(del.decimal));
  return `${decimalToString(total)}${curUnit || delUnit ? ` ${curUnit || delUnit}` : ""}`;
}

/**
 * Parse a complete decimal/scientific quantity such as "50 uL", "10mM",
 * "1e-3 uL", or "-10 uL" into `{ value, unit }`. Returns `null` for a
 * malformed literal or a non-finite number projection. Sign is preserved so
 * validation can distinguish a tiny positive quantity from exact zero.
 */
export function parseInventoryAmount(raw: string): { value: number; unit: string | undefined } | null {
  const parsed = parseAmountString(raw);
  if (!parsed) return null;
  return { value: parsed.value, unit: parsed.unit };
}

/** Exact sign check for validation paths that must distinguish tiny positive
 * scientific values from an actual zero after a `number` projection. */
export function inventoryAmountSign(raw: string): -1 | 0 | 1 | null {
  const parsed = parseAmountString(raw);
  if (!parsed) return null;
  const compared = decimalCompare(parsed.decimal, ZERO_DECIMAL);
  return compared < 0 ? -1 : compared > 0 ? 1 : 0;
}

function parseAmountString(raw: string): ParsedAmount | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Capture a complete decimal/scientific literal before treating the rest as
  // a unit.  In particular, `1e-3 uL` must be 0.001 uL, not 1 with unit
  // `e-3 uL`. A malformed exponent is rejected rather than reclassified as a
  // unit when it is attached directly to the numeric prefix.
  const match = trimmed.match(/^([+-]?(?:(?:[0-9]+(?:\.[0-9]*)?)|(?:\.[0-9]+))(?:[eE][+-]?[0-9]+)?)\s*(.*)$/);
  if (!match) return null;
  const literal = match[1];
  if (/^[eE][+-]?(?:\s|$)/.test(trimmed.slice(literal.length))) {
    // The only valid attached `e` spelling is already consumed by the regex.
    // This catches inputs such as `1e` without rejecting ordinary `1 enzyme`.
    return null;
  }
  const decimal = parseDecimalLiteral(literal);
  if (!decimal) return null;
  const value = decimalToNumber(decimal);
  if (!Number.isFinite(value)) return null;
  const rawUnit = match[2].trim();
  return { value, unit: rawUnit.length > 0 ? rawUnit : undefined, decimal };
}

const ZERO_DECIMAL: DecimalValue = { coefficient: 0n, power: 0 };

function parseDecimalLiteral(literal: string): DecimalValue | null {
  const match = literal.match(/^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/);
  if (!match) return null;
  const sign = match[1] === "-" ? -1n : 1n;
  const integerDigits = match[2] ?? "";
  const fractionDigits = match[3] ?? match[4] ?? "";
  const exponent = match[5] ? Number(match[5]) : 0;
  if (!Number.isInteger(exponent) || Math.abs(exponent) > MAX_AMOUNT_LITERAL_EXPONENT) return null;
  const digits = `${integerDigits}${fractionDigits}`.replace(/^0+(?=\d)/, "");
  if (digits.length === 0 || digits.length > MAX_AMOUNT_LITERAL_DIGITS) return null;
  let coefficient: bigint;
  try {
    coefficient = sign * BigInt(digits);
  } catch {
    return null;
  }
  return normalizeDecimal({ coefficient, power: exponent - fractionDigits.length });
}

function decimalFromNumber(value: number): DecimalValue | null {
  if (!Number.isFinite(value)) return null;
  return parseDecimalLiteral(String(value));
}

function decimalToNumber(value: DecimalValue): number {
  if (value.coefficient === 0n) return 0;
  const projected = Number(`${value.coefficient.toString()}e${value.power}`);
  return projected;
}

function normalizeDecimal(value: DecimalValue): DecimalValue {
  let coefficient = value.coefficient;
  let power = value.power;
  if (coefficient === 0n) return ZERO_DECIMAL;
  while (coefficient % 10n === 0n) {
    coefficient /= 10n;
    power += 1;
  }
  return { coefficient, power };
}

function decimalAdd(left: DecimalValue, right: DecimalValue): DecimalValue {
  const power = Math.min(left.power, right.power);
  const coefficient = left.coefficient * tenTo(powerDifference(left.power, power))
    + right.coefficient * tenTo(powerDifference(right.power, power));
  return normalizeDecimal({ coefficient, power });
}

function decimalSubtract(left: DecimalValue, right: DecimalValue): DecimalValue {
  return decimalAdd(left, { coefficient: -right.coefficient, power: right.power });
}

function decimalMultiply(left: DecimalValue, right: DecimalValue): DecimalValue {
  return normalizeDecimal({ coefficient: left.coefficient * right.coefficient, power: left.power + right.power });
}

function decimalAbs(value: DecimalValue): DecimalValue {
  return value.coefficient < 0n ? { coefficient: -value.coefficient, power: value.power } : value;
}

function decimalCompare(left: DecimalValue, right: DecimalValue): number {
  if (left.coefficient === right.coefficient && left.power === right.power) return 0;
  const leftNegative = left.coefficient < 0n;
  const rightNegative = right.coefficient < 0n;
  if (leftNegative !== rightNegative) return leftNegative ? -1 : 1;
  const power = Math.min(left.power, right.power);
  const leftAligned = left.coefficient * tenTo(powerDifference(left.power, power));
  const rightAligned = right.coefficient * tenTo(powerDifference(right.power, power));
  // Coefficients retain their sign, so a direct aligned comparison already
  // orders negative quantities correctly (-2 is less than -1).
  return leftAligned < rightAligned ? -1 : leftAligned > rightAligned ? 1 : 0;
}

function powerDifference(high: number, low: number): number {
  const difference = high - low;
  if (!Number.isSafeInteger(difference) || difference < 0 || difference > MAX_AMOUNT_LITERAL_EXPONENT * 2) {
    throw new Error("Inventory amount precision exceeds the supported decimal scale.");
  }
  return difference;
}

function tenTo(power: number): bigint {
  return 10n ** BigInt(power);
}

function decimalToString(value: DecimalValue): string {
  if (value.coefficient === 0n) return "0";
  const negative = value.coefficient < 0n;
  const digits = (negative ? -value.coefficient : value.coefficient).toString();
  const decimalIndex = digits.length + value.power;
  let body: string;
  if (decimalIndex <= 0) body = `0.${"0".repeat(-decimalIndex)}${digits}`;
  else if (decimalIndex >= digits.length) body = `${digits}${"0".repeat(decimalIndex - digits.length)}`;
  else body = `${digits.slice(0, decimalIndex)}.${digits.slice(decimalIndex)}`;
  return negative ? `-${body}` : body;
}

function isActiveStockStatus(status: unknown): status is "in-stock" | "low" {
  return status === "in-stock" || status === "low";
}

function isTerminalInventoryStatus(status: unknown): status is "archived" | "lost" {
  return typeof status === "string" && TERMINAL_STATUSES.has(status as InventoryStatus);
}

function isExplicitUnknownAmount(value: unknown): value is string {
  return typeof value === "string" && UNKNOWN_AMOUNT_PATTERN.test(value.trim());
}

/**
 * Pick the auto-derived status from a resulting amount.
 * Returns "depleted" when the new amount parses as <= 0, "low" when the
 * new amount falls below the stable baseline percentage or an explicitly
 * configured absolute threshold in the same units, and `undefined`
 * otherwise. There is intentionally no universal unit-agnostic threshold.
 */
function deriveStatusFromAmount(newAmount: string, oldAmount?: string, policyItem?: InventoryItem): InventoryStatus | undefined {
  const next = parseAmountString(newAmount);
  if (!next) return undefined;
  if (decimalCompare(next.decimal, ZERO_DECIMAL) <= 0) return "depleted";

  const original = policyItem?.initialAmount
    ? parseAmountString(policyItem.initialAmount)
    : (oldAmount ? parseAmountString(oldAmount) : null);
  if (original && decimalCompare(original.decimal, ZERO_DECIMAL) > 0) {
    const percent = typeof policyItem?.reorderThresholdPercent === "number"
      ? policyItem.reorderThresholdPercent
      : 0.10;
    const percentDecimal = decimalFromNumber(percent);
    if (percent > 0 && percentDecimal && decimalCompare(next.decimal, decimalMultiply(original.decimal, percentDecimal)) <= 0) return "low";
  }

  // Do not apply one universal absolute threshold across units. Five
  // nanograms, five litres, and five plasmid tubes have no shared meaning.
  // A research team may opt into an absolute threshold explicitly; otherwise the
  // stable baseline-percent policy above is the only low-stock heuristic.
  const threshold = policyItem?.reorderThresholdAmount
    ? parseAmountString(policyItem.reorderThresholdAmount)
    : undefined;
  if (threshold && decimalCompare(threshold.decimal, ZERO_DECIMAL) >= 0) {
    const thresholdUnit = (threshold.unit ?? "").trim();
    const nextUnit = (next.unit ?? "").trim();
    if (!thresholdUnit || !nextUnit || compatibleAmountUnits(thresholdUnit, nextUnit)) {
      if (decimalCompare(next.decimal, threshold.decimal) <= 0) return "low";
    }
  }
  return undefined;
}

export function buildInventoryTransactionMarkdown(transaction: InventoryTransaction, before: InventoryItem, after: InventoryItem): string {
  const lines: string[] = ["---", "molbio-kind: inventory-transaction", `transaction-id: ${yamlString(transaction.id)}`, `item-id: ${yamlString(transaction.itemId)}`, `kind: ${yamlString(transaction.kind)}`, `timestamp: ${yamlString(transaction.timestamp)}`];
  if (transaction.actor) lines.push(`actor: ${yamlString(transaction.actor)}`);
  if (transaction.protocolRun) lines.push(`protocol-run: ${yamlString(transaction.protocolRun)}`);
  if (transaction.sourceItemIds?.length) lines.push(`source-item-ids: ${yamlStringList(transaction.sourceItemIds)}`);
  if (transaction.sourcePaths?.length) lines.push(`source-paths: ${yamlStringList(transaction.sourcePaths)}`);
  if (transaction.outputItemId) lines.push(`output-item-id: ${yamlString(transaction.outputItemId)}`);
  if (transaction.outputPath) lines.push(`output-path: ${yamlString(transaction.outputPath)}`);
  if (transaction.reason) lines.push(`reason: ${yamlString(transaction.reason)}`);
  if (transaction.lot) lines.push(`lot: ${yamlString(transaction.lot)}`);
  if (transaction.barcode) lines.push(`barcode: ${yamlString(transaction.barcode)}`);
  const changedAmount = before.amount !== after.amount;
  const changedStatus = before.status !== after.status;
  const beforeFreezeThaw = before.freezeThawCount ?? 0;
  const afterFreezeThaw = after.freezeThawCount ?? 0;
  const changedFreezeThaw = beforeFreezeThaw !== afterFreezeThaw;
  // History reads these values independently of the markdown summary and free-text notes.
  const summary = {
    amountDelta: transaction.amountDelta,
    remainingAmount: transaction.remainingAmount,
    beforeAmount: changedAmount ? before.amount : undefined,
    afterAmount: changedAmount ? after.amount : undefined,
    beforeStatus: changedStatus ? before.status : undefined,
    afterStatus: changedStatus ? after.status : undefined,
    fromLocation: transaction.fromLocation ? formatLocation(transaction.fromLocation) : undefined,
    toLocation: transaction.toLocation ? formatLocation(transaction.toLocation) : undefined,
    beforeFreezeThaw: changedFreezeThaw ? String(beforeFreezeThaw) : undefined,
    afterFreezeThaw: changedFreezeThaw ? String(afterFreezeThaw) : undefined,
  };
  lines.push(`transaction-summary: ${JSON.stringify(summary)}`);
  lines.push("---", "", `# Inventory transaction: ${transaction.kind}`, "", `- Item: ${before.id} (${before.name})`, `- Timestamp: ${transaction.timestamp}`);
  if (transaction.actor) lines.push(`- Actor: ${transaction.actor}`);
  if (transaction.sourceItemIds?.length) lines.push(`- Source items: ${transaction.sourceItemIds.join(", ")}`);
  if (transaction.sourcePaths?.length) lines.push(`- Source paths: ${transaction.sourcePaths.join(", ")}`);
  if (transaction.sourceItemIds?.length && (transaction.outputItemId || transaction.outputPath)) {
    const destination = transaction.outputItemId ?? transaction.outputPath!;
    lines.push(`- Lineage: ${transaction.sourceItemIds.join(" + ")} -> ${destination}`);
  }
  if (transaction.outputItemId) lines.push(`- Output item: ${transaction.outputItemId}`);
  if (transaction.outputPath) lines.push(`- Output path: ${transaction.outputPath}`);
  if (transaction.reason) lines.push(`- Reason: ${transaction.reason}`);
  if (transaction.lot) lines.push(`- Lot: ${transaction.lot}`);
  if (transaction.barcode) lines.push(`- Barcode: ${transaction.barcode}`);
  if (transaction.amountDelta) lines.push(`- Amount delta: ${transaction.amountDelta}`);
  if (transaction.remainingAmount) lines.push(`- Remaining amount: ${transaction.remainingAmount}`);
  if (summary.fromLocation) lines.push(`- From: ${summary.fromLocation}`);
  if (summary.toLocation) lines.push(`- To: ${summary.toLocation}`);
  if (changedStatus) lines.push(`- Status: ${summary.beforeStatus} -> ${summary.afterStatus}`);
  if (changedAmount) lines.push(`- Amount: ${summary.beforeAmount ?? "(unset)"} -> ${summary.afterAmount ?? "(unset)"}`);
  if (changedFreezeThaw) lines.push(`- Freeze-thaw count: ${summary.beforeFreezeThaw} -> ${summary.afterFreezeThaw}`);
  if (transaction.note) lines.push("", transaction.note);
  return `${lines.join("\n")}\n`;
}

export function summarizeInventoryTransactions(transactions: readonly InventoryTransaction[]): Record<InventoryTransactionKind, number> {
  const counts = emptyTransactionCounts();
  for (const tx of transactions) {
    const kind: unknown = tx?.kind;
    if (isInventoryTransactionKind(kind)) counts[kind] += 1;
  }
  return counts;
}

// ────────────────────────────────────────────────────────────────────────────
// Internal helpers
// ────────────────────────────────────────────────────────────────────────────

function emptyKindCounts(): Record<InventoryItemKind, number> {
  const out = {} as Record<InventoryItemKind, number>;
  for (const kind of ALL_KINDS) out[kind] = 0;
  return out;
}

function emptyStatusCounts(): Record<InventoryStatus, number> {
  const out = {} as Record<InventoryStatus, number>;
  for (const status of ALL_STATUSES) out[status] = 0;
  return out;
}

function emptyTransactionCounts(): Record<InventoryTransactionKind, number> {
  const out = {} as Record<InventoryTransactionKind, number>;
  for (const kind of ["created", "restocked", "adjusted", "reconciled", "merged", "freeze-cycle", "transferred", "moved", "reserved", "released", "aliquoted", "used", "depleted", "disposed", "thawed", "status-change", "note"] as const) out[kind] = 0;
  return out;
}

function parseIdWithState(fm: Record<string, unknown>, path: string): { id: string; hasStableId: boolean } {
  const explicit = parseStringField(fm, ["id", "molbio_id", "molbio-id", "inventoryId", "uid"]);
  if (explicit) return { id: explicit, hasStableId: true };
  // Fallback: derive from basename without extension.
  const base = path.split("/").pop() ?? path;
  return { id: base.replace(/\.md$/i, "").trim() || path, hasStableId: false };
}

function parseKind(fm: Record<string, unknown>): InventoryItemKind {
  const raw = parseStringField(fm, ["kind", "category", "type"]);
  if (raw && KIND_SET.has(raw)) return raw as InventoryItemKind;
  return "other";
}

function parseName(fm: Record<string, unknown>, fallback: string): string {
  const raw = parseStringField(fm, ["name", "title", "label"]);
  return raw ?? fallback;
}

function findFrontmatterKeys(fm: Record<string, unknown>, keys: ReadonlyArray<string>): string[] {
  const matched: string[] = [];
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (Object.hasOwn(fm, key) && !matched.includes(key)) {
      matched.push(key);
    }
  }
  const ownKeys = Object.keys(fm);
  if (ownKeys.length === 0) return matched;
  for (let k = 0; k < keys.length; k++) {
    const targetLower = keys[k].toLowerCase();
    for (let i = 0; i < ownKeys.length; i++) {
      const ownKey = ownKeys[i];
      if (ownKey.length === targetLower.length && ownKey.toLowerCase() === targetLower && !matched.includes(ownKey)) {
        matched.push(ownKey);
      }
    }
  }
  return matched;
}

function parseStatusWithState(fm: Record<string, unknown>): { status: InventoryStatus; error?: string } {
  for (const key of findFrontmatterKeys(fm, ["status", "state"])) {
    const raw = fm[key];
    const text = typeof raw === "string" ? raw.trim() : "";
    if (text && STATUS_SET.has(text)) return { status: text as InventoryStatus };
    return {
      status: "in-stock",
      error: `status "${typeof raw === "string" ? raw : String(raw)}" is not one of ${ALL_STATUSES.join(", ")}`,
    };
  }
  return { status: "in-stock" };
}

/**
 * Split a slash-separated path kept whole in `freezer` ("Freezer 1 / Rack 4 /
 * Box 4 / D4") into freezer, shelf, box and well. Only a location whose shelf,
 * box and well are all empty is split, into 2 to 4 non-empty parts, and a
 * fourth part must be a box well. Anything else is returned as typed.
 */
export function splitInventoryLocationPath(location: InventoryLocation): InventoryLocation {
  const { freezer, shelf, box, well, notes } = location;
  if (!freezer || shelf || box || well) return location;
  const parts = freezer.split("/").map(part => part.trim());
  if (parts.length < 2 || parts.length > 4 || parts.includes("") || parts.length === 4 && !normalizeInventoryWell(parts[3])) return location;
  const out: InventoryLocation = {};
  (["freezer", "shelf", "box", "well"] as const).forEach((key, i) => { if (parts[i]) out[key] = parts[i]; });
  if (notes) out.notes = notes;
  return out;
}

function parseLocation(fm: Record<string, unknown>): InventoryLocation {
  const directKey = findFrontmatterKeys(fm, ["location"])[0];
  const direct = directKey !== undefined ? fm[directKey] : undefined;
  if (direct && typeof direct === "object" && !Array.isArray(direct)) {
    const loc = direct as Record<string, unknown>;
    const out: InventoryLocation = {};
    const freezer = parseStringField(loc, ["freezer", "fridge", "facility", "room"]);
    const shelf = parseStringField(loc, ["shelf", "drawer", "rack"]);
    const box = parseStringField(loc, ["box"]);
    const well = parseStringField(loc, ["well", "position", "slot"]);
    const notes = parseStringField(loc, ["notes", "comments"]);
    if (freezer) out.freezer = freezer;
    if (shelf) out.shelf = shelf;
    if (box) out.box = box;
    if (well) out.well = well;
    if (notes) out.notes = notes;
    return out;
  }
  // Fallback: top-level fields.
  const out: InventoryLocation = {};
  const freezer = parseStringField(fm, ["freezer", "fridge"]);
  const shelf = parseStringField(fm, ["shelf", "drawer"]);
  const box = parseStringField(fm, ["box"]);
  const well = parseStringField(fm, ["well", "position", "slot"]);
  const notes = parseStringField(fm, ["locationNotes"]);
  if (freezer) out.freezer = freezer;
  if (shelf) out.shelf = shelf;
  if (box) out.box = box;
  if (well) out.well = well;
  if (notes) out.notes = notes;
  return out;
}

function parseStringField(fm: Record<string, unknown>, keys: ReadonlyArray<string>): string | undefined {
  for (const key of findFrontmatterKeys(fm, keys)) {
    const v = fm[key];
    if (typeof v === "string") {
      const trimmed = v.trim();
      if (trimmed) return trimmed;
    }
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return undefined;
}

function parseExpiry(fm: Record<string, unknown>): string | undefined {
  for (const key of findFrontmatterKeys(fm, ["expiry", "expires", "expirationDate", "expiration"])) {
    const raw = fm[key];
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed) return trimmed;
    }
    if (raw instanceof Date) {
      return raw.toISOString().slice(0, 10);
    }
  }
  return undefined;
}

function parseIsoDateField(fm: Record<string, unknown>, keys: ReadonlyArray<string>): string | undefined {
  return parseStringField(fm, keys);
}

function parseNumberField(fm: Record<string, unknown>, keys: ReadonlyArray<string>): number | undefined {
  for (const key of findFrontmatterKeys(fm, keys)) {
    const v = fm[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim()) {
      const n = Number(v);
      if (Number.isFinite(n)) return n;
    }
  }
  return undefined;
}

function parseEpoch(fm: Record<string, unknown>, keys: ReadonlyArray<string>, fallback: number): number;
function parseEpoch(fm: Record<string, unknown>, keys: ReadonlyArray<string>, fallback: undefined): number | undefined;
function parseEpoch(
  fm: Record<string, unknown>,
  keys: ReadonlyArray<string>,
  fallback: number | undefined,
): number | undefined {
  for (const key of findFrontmatterKeys(fm, keys)) {
    const v = fm[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string") {
      const trimmed = v.trim();
      if (!trimmed) continue;
      // ISO date or epoch-as-string.
      const asNumber = Number(trimmed);
      if (Number.isFinite(asNumber) && trimmed.length >= 10 && /^[0-9]+$/.test(trimmed)) {
        return asNumber;
      }
      const asDate = Date.parse(trimmed);
      if (Number.isFinite(asDate)) return asDate;
    }
    if (v instanceof Date) {
      const epoch = v.getTime();
      if (Number.isFinite(epoch)) return epoch;
    }
  }
  return fallback;
}

function parseTags(fm: Record<string, unknown>): string[] | undefined {
  for (const key of findFrontmatterKeys(fm, ["tags"])) {
    const raw = fm[key];
    if (Array.isArray(raw)) {
      const out: string[] = [];
      for (const tag of raw) {
        if (typeof tag === "string") {
          const trimmed = tag.trim();
          if (trimmed) out.push(trimmed);
        } else if (typeof tag === "number" && Number.isFinite(tag)) {
          out.push(String(tag));
        }
      }
      if (out.length > 0) return out;
      continue;
    }
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const split = trimmed.split(/[,\s]+/).map((part) => part.trim()).filter(Boolean);
      if (split.length > 0) return split;
    }
  }
  return undefined;
}

function isValidIsoDate(value: string): boolean {
  if (typeof value !== "string") return false;
  const match = value.match(/^([0-9]{4})-([0-9]{2})-([0-9]{2})$/);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

function isExpired(expiry: string, nowEpoch: number): boolean {
  if (!isValidIsoDate(expiry)) return false;
  const expiryEpoch = Date.parse(`${expiry}T23:59:59Z`);
  if (!Number.isFinite(expiryEpoch)) return false;
  return expiryEpoch < nowEpoch;
}

function yamlString(value: string): string {
  // Conservative double-quoted form: works across Bases / Obsidian / yaml.load.
  return JSON.stringify(value)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function yamlStringList(values: readonly string[]): string {
  return `[${values.map((value) => yamlString(value)).join(", ")}]`;
}

function inventoryTimestamp(epoch: number): string | number {
  // Date truncates sub-millisecond epochs; retain their exact numeric value.
  if (Number.isFinite(epoch) && !Number.isInteger(epoch)) return epoch;
  const date = new Date(epoch);
  return Number.isFinite(date.getTime()) ? date.toISOString() : String(epoch);
}

function inventoryLocalTimestamp(epoch: number): string {
  const date = new Date(epoch);
  return Number.isFinite(date.getTime()) ? localDateTime(date) : String(epoch);
}

function parseInventoryPlasmidLink(value: string | undefined): string | undefined {
  if (!value?.startsWith("[[") || !value.endsWith("]]")) return value;
  const target = value.slice(2, -2).split("|")[0].split("#")[0].trim();
  return target || undefined;
}

function inventoryPlasmidLink(path: string): string {
  const target = parseInventoryPlasmidLink(path) ?? path;
  // Keep unusual legacy paths lossless when they cannot be expressed as a wikilink.
  return /[[\]|#\r\n]/.test(target) ? target : `[[${target}]]`;
}

function stripUndefined<T extends Record<string, unknown>>(input: T): T {
  const out = {} as T;
  for (const key of Object.keys(input)) {
    if (INVENTORY_PROTOTYPE_KEYS_LOWER.has(key.toLowerCase())) continue;
    const value = (input as Record<string, unknown>)[key];
    if (value !== undefined) {
      Object.defineProperty(out, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return out;
}

function isInventoryTransactionKind(value: unknown): value is InventoryTransactionKind {
  return typeof value === "string" && ["created", "restocked", "adjusted", "reconciled", "merged", "freeze-cycle", "transferred", "moved", "reserved", "released", "aliquoted", "used", "depleted", "disposed", "thawed", "status-change", "note"].includes(value);
}

function normalizeIsoTimestamp(value: string | undefined, label: string): string {
  if (value !== undefined) {
    if (Number.isFinite(Date.parse(value))) return new Date(value).toISOString();
    throw new Error(`${label} "${String(value)}" is not a valid date/time`);
  }
  return new Date().toISOString();
}

function normalizeTransactionStatus(value: unknown): InventoryStatus {
  if (typeof value === "string" && STATUS_SET.has(value)) return value as InventoryStatus;
  throw new Error(`transaction.status "${String(value)}" is not one of ${ALL_STATUSES.join(", ")}`);
}

function normalizeTransactionStringList(value: unknown, label: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`transaction.${label} must be an array of strings when provided`);
  const values = value.map((entry) => {
    if (typeof entry !== "string" || !entry.trim()) {
      throw new Error(`transaction.${label} must contain only non-empty strings`);
    }
    const trimmed = entry.trim();
    return label === "sourcePaths"
      ? normalizeLineagePathInput(trimmed, label)
      : trimmed;
  });
  const unique = uniqueIdentityStrings(values);
  if (unique.length !== values.length) {
    throw new Error(`transaction.${label} must be unique after identity normalization`);
  }
  return unique.length > 0 ? unique : undefined;
}

function normalizeLineagePathInput(value: string, label: string): string {
  const normalized = value.trim().replace(/\\/g, "/");
  if (
    normalized.startsWith("/")
    || /^[A-Za-z]:/.test(normalized)
    || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(normalized)
  ) {
    throw new Error(`transaction.${label} must be a vault-relative path`);
  }
  if (hasAsciiControl(normalized)) {
    throw new Error(`transaction.${label} must not contain control characters`);
  }
  const segments = normalized.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error(`transaction.${label} must not contain dot path segments`);
  }
  const clean = segments.filter(Boolean).join("/");
  if (!clean) throw new Error(`transaction.${label} must be a non-empty vault-relative path`);
  return clean;
}

function normalizeTransactionLocation(value: InventoryLocation | undefined, label: string): InventoryLocation | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`transaction.${label} must be an object when provided`);
  const out: InventoryLocation = {};
  for (const key of ["freezer", "shelf", "box", "well", "notes"] as const) {
    const cleaned = cleanString((value as Record<string, unknown>)[key]);
    if (cleaned) out[key] = cleaned;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function transactionId(itemId: string, kind: InventoryTransactionKind, timestamp: string): string {
  const stamp = timestamp.replace(/[^0-9TZ]/g, "").replace(/\.\d+Z$/, "Z");
  transactionSequence = transactionSequenceStamp === stamp ? transactionSequence + 1 : 0;
  transactionSequenceStamp = stamp;
  const itemStem = sanitizeVaultSegment(itemId, "inventory-item", 64);
  return `${itemStem}-${kind}-${stamp}-${transactionSequence.toString(36)}-${randomToken(8)}`;
}

let transactionSequenceStamp = "";
let transactionSequence = -1;

function randomToken(length: number): string {
  try {
    const cryptoObject = typeof crypto === "undefined" ? undefined : crypto;
    if (cryptoObject?.randomUUID) return cryptoObject.randomUUID().replace(/-/g, "").slice(0, length);
    if (cryptoObject?.getRandomValues) {
      const bytes = cryptoObject.getRandomValues(new Uint8Array(Math.ceil(length / 2)));
      return Array.from(bytes).map((value) => value.toString(16).padStart(2, "0")).join("").slice(0, length);
    }
  } catch {
    /* fall through to the non-cryptographic uniqueness fallback */
  }
  return Math.random().toString(36).slice(2, 2 + length).padEnd(length, "0");
}

function cleanString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function uniqueStrings(values: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function uniqueIdentityStrings(values: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (!trimmed) continue;
    const key = normalizedIdentity(trimmed);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function formatLocation(location: InventoryLocation): string {
  const parts = [location.freezer, location.shelf, location.box, location.well].filter((part): part is string => typeof part === "string" && part.length > 0);
  return parts.length > 0 ? parts.join(" / ") : location.notes ?? "(location)";
}
