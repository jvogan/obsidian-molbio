/**
 * inventory-views.ts — Pure saved inventory views model, sanitization,
 * structural dirty-state detection, and CRUD helpers.
 *
 * Pure module: zero Obsidian or DOM imports.
 */

import {
  isReadableCustomInventoryPropertyKey,
  type InventoryStatus,
} from "./notebook-inventory";
import {
  DEFAULT_TOGGLEABLE_COLUMNS,
  INVENTORY_COLUMN_SCOPES,
  OPTIONAL_BUILTIN_COLUMNS,
  sanitizeInventoryKindColumnConfig,
  type InventoryColumnScopeKey,
  type InventoryKindColumnConfig,
  type InventoryTableSortKey,
} from "./view/inventory-columns";
import {
  sanitizeInventoryFilters,
  type InventoryFilterPill,
} from "./inventory-filters";

// ────────────────────────────────────────────────────────────────────────────
// Types & constants
// ────────────────────────────────────────────────────────────────────────────

export const MAX_SAVED_INVENTORY_VIEWS = 100;
export const MAX_SAVED_INVENTORY_VIEW_NAME_LENGTH = 80;

export interface InventoryViewSnapshot {
  search: string;
  kind: InventoryColumnScopeKey;
  status: "all" | InventoryStatus;
  location: string;
  restockOnly?: boolean;
  filters: InventoryFilterPill[];
  sortKey: InventoryTableSortKey;
  sortDirection: "asc" | "desc";
  /**
   * Explicitly records whether this view captures column layout (distinguishing
   * a view saved with the default 5-column layout from a filters-only view).
   */
  includeColumnLayout?: boolean;
  columnConfig?: InventoryKindColumnConfig;
}

export interface SavedInventoryView extends InventoryViewSnapshot {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
}

export interface UpsertSavedInventoryViewInput extends InventoryViewSnapshot {
  id?: string;
  name: string;
}

export interface UpsertSavedInventoryViewOptions {
  /**
   * When false, saving without an explicit matching `id` rejects duplicate
   * case-folded view names instead of overwriting the existing view.
   * Defaults to true.
   */
  allowOverwrite?: boolean;
}

const SCOPE_SET: ReadonlySet<string> = new Set(INVENTORY_COLUMN_SCOPES);
const STATUS_SET: ReadonlySet<string> = new Set([
  "all",
  "in-stock",
  "low",
  "depleted",
  "archived",
  "lost",
  "needs-review",
]);
const BUILTIN_SORT_KEY_SET: ReadonlySet<string> = new Set<string>([
  "name",
  ...DEFAULT_TOGGLEABLE_COLUMNS.map((c) => c.key),
  ...OPTIONAL_BUILTIN_COLUMNS.map((c) => c.key),
]);
const PROTOTYPE_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);
const MAX_VIEW_ID_LENGTH = 80;
const MAX_SEARCH_LENGTH = 200;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSafeViewId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_VIEW_ID_LENGTH) return false;
  if (PROTOTYPE_KEYS.has(trimmed)) return false;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 32 || code === 127) return false;
  }
  return true;
}

function normalizeViewName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim().slice(0, MAX_SAVED_INVENTORY_VIEW_NAME_LENGTH).trim();
}

function normalizeSortKey(raw: unknown): InventoryTableSortKey {
  if (typeof raw !== "string") return "name";
  if (BUILTIN_SORT_KEY_SET.has(raw)) return raw as InventoryTableSortKey;
  if (raw.startsWith("prop:")) {
    const propKey = raw.slice(5);
    if (propKey.length > 0 && propKey === propKey.trim() && isReadableCustomInventoryPropertyKey(propKey)) {
      return raw as `prop:${string}`;
    }
  }
  return "name";
}

function sanitizeViewSnapshot(raw: Partial<InventoryViewSnapshot> | Record<string, unknown>): InventoryViewSnapshot {
  const kind: InventoryColumnScopeKey = typeof raw.kind === "string" && SCOPE_SET.has(raw.kind)
    ? (raw.kind as InventoryColumnScopeKey)
    : "all";
  const status: "all" | InventoryStatus = typeof raw.status === "string" && STATUS_SET.has(raw.status)
    ? (raw.status as "all" | InventoryStatus)
    : "all";
  const search = typeof raw.search === "string" ? raw.search.trim().slice(0, MAX_SEARCH_LENGTH) : "";
  const location = typeof raw.location === "string" ? raw.location.trim().slice(0, MAX_SEARCH_LENGTH) : "";
  const filters = sanitizeInventoryFilters(raw.filters);
  const sortKey = normalizeSortKey(raw.sortKey);
  const sortDirection: "asc" | "desc" = raw.sortDirection === "desc" ? "desc" : "asc";
  const includeColumnLayout = typeof raw.includeColumnLayout === "boolean"
    ? raw.includeColumnLayout
    : undefined;
  const columnConfig = includeColumnLayout === false
    ? undefined
    : (sanitizeInventoryKindColumnConfig(raw.columnConfig) ?? undefined);

  const snapshot: InventoryViewSnapshot = {
    search,
    kind,
    status,
    location,
    filters,
    sortKey,
    sortDirection,
  };
  if (raw.restockOnly === true) snapshot.restockOnly = true;
  if (includeColumnLayout !== undefined) snapshot.includeColumnLayout = includeColumnLayout;
  if (columnConfig) snapshot.columnConfig = columnConfig;
  return snapshot;
}

function canonicalizeRecord<T>(record: Readonly<Record<string, T>> | undefined): Record<string, T> | undefined {
  if (!record) return undefined;
  const keys = Object.keys(record).sort();
  if (keys.length === 0) return undefined;
  const out: Record<string, T> = {};
  for (const key of keys) {
    Object.defineProperty(out, key, {
      value: record[key],
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

function canonicalizeColumnConfig(config: InventoryKindColumnConfig | undefined): unknown {
  const sanitized = sanitizeInventoryKindColumnConfig(config);
  if (!sanitized) return null;
  return {
    hiddenBuiltIns: sanitized.hiddenBuiltIns ?? null,
    visibleOptionalBuiltIns: sanitized.visibleOptionalBuiltIns ?? null,
    visibleCustomKeys: sanitized.visibleCustomKeys ?? null,
    customLabels: canonicalizeRecord(sanitized.customLabels) ?? null,
    columnOrder: sanitized.columnOrder ?? null,
    columnWidths: canonicalizeRecord(sanitized.columnWidths) ?? null,
    pinnedColumns: sanitized.pinnedColumns ?? null,
  };
}

function canonicalSnapshotKey(snapshot: InventoryViewSnapshot): string {
  const normalized = sanitizeViewSnapshot(snapshot);
  const includeColumnLayout = normalized.includeColumnLayout ?? (normalized.columnConfig !== undefined);
  return JSON.stringify({
    search: normalized.search,
    kind: normalized.kind,
    status: normalized.status,
    location: normalized.location,
    restockOnly: normalized.restockOnly === true,
    filters: normalized.filters.map((pill) => [pill.field, pill.operator, pill.value ?? ""]),
    sortKey: normalized.sortKey,
    sortDirection: normalized.sortDirection,
    includeColumnLayout,
    columnConfig: includeColumnLayout ? canonicalizeColumnConfig(normalized.columnConfig) : null,
  });
}

function generateSavedViewId(name: string, existingIds: ReadonlySet<string>, now: number): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "view";
  const base = `view-${slug}-${Math.max(0, Math.floor(now)).toString(36)}`;
  if (!existingIds.has(base)) return base;
  for (let i = 2; i < 10_000; i++) {
    const candidate = `${base}-${i}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `view-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

// ────────────────────────────────────────────────────────────────────────────
// Public sanitization, diffing & CRUD helpers
// ────────────────────────────────────────────────────────────────────────────

/**
 * Validate and normalize persisted saved inventory views:
 * deduplicates IDs and case-folded names, trims names to 1..80 characters,
 * sanitizes filters and column configuration, and caps the list at 100 views.
 */
export function sanitizeSavedInventoryViews(raw: unknown): SavedInventoryView[] {
  if (!Array.isArray(raw)) return [];
  const out: SavedInventoryView[] = [];
  const seenIds = new Set<string>();
  const seenNamesLower = new Set<string>();

  for (let i = 0; i < raw.length && out.length < MAX_SAVED_INVENTORY_VIEWS; i++) {
    const entry = raw[i];
    if (!isPlainRecord(entry)) continue;
    if (!isSafeViewId(entry.id)) continue;
    const id = entry.id.trim();
    if (seenIds.has(id)) continue;

    const name = normalizeViewName(entry.name);
    if (!name) continue;
    const nameKey = name.toLowerCase();
    if (seenNamesLower.has(nameKey)) continue;

    const snapshot = sanitizeViewSnapshot(entry);
    const createdAt = typeof entry.createdAt === "number" && Number.isFinite(entry.createdAt)
      ? entry.createdAt
      : 0;
    const rawUpdatedAt = typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt)
      ? entry.updatedAt
      : createdAt;
    const updatedAt = Math.max(createdAt, rawUpdatedAt);

    seenIds.add(id);
    seenNamesLower.add(nameKey);
    out.push({
      id,
      name,
      ...snapshot,
      createdAt,
      updatedAt,
    });
  }

  return out;
}

/** Deterministic structural diff between a saved view and the active table state. */
export function isSavedInventoryViewModified(
  view: SavedInventoryView,
  activeSnapshot: InventoryViewSnapshot,
): boolean {
  return canonicalSnapshotKey(view) !== canonicalSnapshotKey(activeSnapshot);
}

/** Insert a new saved view or update an existing one without mutating `views`. */
export function upsertSavedInventoryView(
  views: readonly SavedInventoryView[],
  input: UpsertSavedInventoryViewInput,
  nowOrOptions: number | UpsertSavedInventoryViewOptions = Date.now(),
  options?: UpsertSavedInventoryViewOptions,
): { views: SavedInventoryView[]; view: SavedInventoryView } {
  const resolvedNow = typeof nowOrOptions === "number" ? nowOrOptions : Date.now();
  const resolvedOptions = typeof nowOrOptions === "object" && nowOrOptions !== null
    ? nowOrOptions
    : options;
  const allowOverwrite = resolvedOptions?.allowOverwrite !== false;

  const cleanViews = sanitizeSavedInventoryViews(views);
  const name = normalizeViewName(input.name);
  if (!name) {
    throw new Error("Saved view name is required.");
  }
  const safeNow = Number.isFinite(resolvedNow) ? resolvedNow : Date.now();
  const snapshot = sanitizeViewSnapshot(input);
  const nameLower = name.toLowerCase();
  const requestedId = input.id !== undefined ? input.id.trim() : undefined;
  if (requestedId !== undefined && !isSafeViewId(requestedId)) {
    throw new Error("Saved view id is invalid.");
  }

  let existingIndex = requestedId !== undefined
    ? cleanViews.findIndex((v) => v.id === requestedId)
    : -1;

  if (existingIndex < 0 && requestedId === undefined && allowOverwrite) {
    existingIndex = cleanViews.findIndex((v) => v.name.toLowerCase() === nameLower);
  }

  const nameConflict = cleanViews.findIndex(
    (v, idx) => idx !== existingIndex && v.name.toLowerCase() === nameLower,
  );
  if (nameConflict >= 0) {
    throw new Error(`A saved view named "${name}" already exists.`);
  }

  if (existingIndex >= 0) {
    const prev = cleanViews[existingIndex];
    const updated: SavedInventoryView = {
      id: prev.id,
      name,
      ...snapshot,
      createdAt: prev.createdAt,
      updatedAt: Math.max(prev.updatedAt, safeNow),
    };
    const nextViews = cleanViews.slice();
    nextViews[existingIndex] = updated;
    return { views: nextViews, view: updated };
  }

  if (cleanViews.length >= MAX_SAVED_INVENTORY_VIEWS) {
    throw new Error(`You can save at most ${MAX_SAVED_INVENTORY_VIEWS} inventory views.`);
  }

  const existingIds = new Set(cleanViews.map((v) => v.id));
  const id = requestedId ?? generateSavedViewId(name, existingIds, safeNow);
  const created: SavedInventoryView = {
    id,
    name,
    ...snapshot,
    createdAt: safeNow,
    updatedAt: safeNow,
  };
  return { views: [...cleanViews, created], view: created };
}

/** Rename an existing saved view by ID without mutating `views`. */
export function renameSavedInventoryView(
  views: readonly SavedInventoryView[],
  id: string,
  newName: string,
  now: number = Date.now(),
): { views: SavedInventoryView[]; view: SavedInventoryView } {
  const cleanViews = sanitizeSavedInventoryViews(views);
  const name = normalizeViewName(newName);
  if (!name) {
    throw new Error("Saved view name is required.");
  }
  const targetIndex = cleanViews.findIndex((v) => v.id === id);
  if (targetIndex < 0) {
    throw new Error(`Saved view "${id}" was not found.`);
  }
  const nameLower = name.toLowerCase();
  const conflict = cleanViews.findIndex(
    (v, idx) => idx !== targetIndex && v.name.toLowerCase() === nameLower,
  );
  if (conflict >= 0) {
    throw new Error(`A saved view named "${name}" already exists.`);
  }
  const safeNow = Number.isFinite(now) ? now : Date.now();
  const prev = cleanViews[targetIndex];
  const updated: SavedInventoryView = {
    ...prev,
    name,
    updatedAt: Math.max(prev.updatedAt, safeNow),
  };
  const nextViews = cleanViews.slice();
  nextViews[targetIndex] = updated;
  return { views: nextViews, view: updated };
}

/** Delete a saved view by ID without mutating `views`. */
export function deleteSavedInventoryView(
  views: readonly SavedInventoryView[],
  id: string,
): { views: SavedInventoryView[]; deleted: boolean } {
  const cleanViews = sanitizeSavedInventoryViews(views);
  const nextViews = cleanViews.filter((v) => v.id !== id);
  return { views: nextViews, deleted: nextViews.length !== cleanViews.length };
}
