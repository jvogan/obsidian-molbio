/**
 * inventory-filters.ts — Pure structured filter compiler, evaluator, and
 * unified vault query pipeline shared by the Inventory UI and agent tools.
 *
 * Pure module: zero Obsidian or DOM imports.
 */

import {
  getInventoryIndexFrontmatter,
  type InventoryIndexResult,
  type InventoryItem,
  type InventoryStatus,
} from "./notebook-inventory";
import {
  sortInventoryTableRows,
  type InventoryColumnScopeKey,
  type InventoryTableSortContext,
  type InventoryTableSortKey,
} from "./view/inventory-columns";
import {
  DEFAULT_INVENTORY_PAGE_SIZE,
  paginateInventoryRows,
} from "./view/inventory-pagination";
import {
  COUNT_AMOUNT_DIM,
  TEMPERATURE_AMOUNT_DIM,
  getInventoryPropertyStore,
  isValidInventoryFilterFieldId,
  parseFilterQuantityTarget,
  parseStrictInventoryDateEpoch,
  type InventoryFilterFieldId,
  type InventoryPropertyColumn,
  type InventoryPropertyStore,
} from "./inventory-property-store";

export type { InventoryFilterFieldId } from "./inventory-property-store";

// ────────────────────────────────────────────────────────────────────────────
// Types & constants
// ────────────────────────────────────────────────────────────────────────────

export type InventoryFilterOperator =
  | "contains"
  | "equals"
  | "is-empty"
  | "is-populated"
  | "gt"
  | "lt"
  | "before"
  | "after";

export interface InventoryFilterPill {
  id: string;
  field: InventoryFilterFieldId;
  operator: InventoryFilterOperator;
  value?: string;
}

export interface InventoryQueryInput {
  kind?: InventoryColumnScopeKey;
  status?: "all" | InventoryStatus;
  location?: string;
  restockOnly?: boolean;
  search?: string;
  filters?: readonly InventoryFilterPill[];
  sortKey?: InventoryTableSortKey;
  sortDirection?: "asc" | "desc";
  page?: number;
  pageSize?: number;
  /** Optional offset/limit pagination alternative (used when `page` is omitted). */
  offset?: number;
  limit?: number;
  /** Custom property keys included in full-text search matching. */
  searchCustomKeys?: readonly string[];
  /** Alias for `searchCustomKeys`. When both are omitted, all readable custom properties are searched. */
  searchableCustomKeys?: readonly string[];
  /** Optional additional row predicate (for example plasmid scope or sequence picker). */
  predicate?: (item: InventoryItem, index: number) => boolean;
}

export interface InventoryQueryOptions {
  getFrontmatter?: (item: InventoryItem) => Readonly<Record<string, unknown>> | null | undefined;
  sortContext?: InventoryTableSortContext;
  now?: Date;
}

export interface InventoryQueryResult {
  matchedItems: InventoryItem[];
  matchedIndices: number[];
  rows: InventoryItem[];
  totalItems: number;
  totalMatches: number;
  page: number;
  pageSize: number;
  totalPages: number;
  startIndex: number;
  endIndex: number;
  hasPrevious: boolean;
  hasNext: boolean;
  appliedFilters: InventoryFilterPill[];
}

export const INVENTORY_FILTER_OPERATORS: ReadonlyArray<InventoryFilterOperator> = [
  "contains",
  "equals",
  "is-empty",
  "is-populated",
  "gt",
  "lt",
  "before",
  "after",
];

export const MAX_INVENTORY_FILTER_PILLS = 32;

const OPERATOR_SET: ReadonlySet<string> = new Set(INVENTORY_FILTER_OPERATORS);
const MAX_INVENTORY_FILTERS = MAX_INVENTORY_FILTER_PILLS;
const MAX_FILTER_VALUE_LENGTH = 200;
const MAX_FILTER_ID_LENGTH = 64;
const MS_PER_DAY = 86_400_000;
const RELATIVE_DATE_RE = /^([+-])(\d+)([dwm])$/i;
const DATE_ONLY_ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function approxEps(a: number, b: number): number {
  return Math.max(Math.abs(a), Math.abs(b)) * 1e-9;
}

function isApproxEqual(a: number, b: number): boolean {
  return Math.abs(a - b) <= approxEps(a, b);
}

function isCalendarDayTarget(raw: string): boolean {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  return lower === "today"
    || lower === "yesterday"
    || lower === "tomorrow"
    || RELATIVE_DATE_RE.test(trimmed)
    || DATE_ONLY_ISO_RE.test(trimmed);
}

// ────────────────────────────────────────────────────────────────────────────
// Date parsing & value validation
// ────────────────────────────────────────────────────────────────────────────

/**
 * Parse a strict ISO date/timestamp or relative date token (`today`,
 * `yesterday`, `tomorrow`, `+Nd`, `-Nd`, `+Nw`, `-Nw`, `+Nm`, `-Nm`) into a
 * UTC epoch timestamp in milliseconds, or `null` when invalid.
 */
export function parseRelativeOrIsoDate(raw: string, now: Date = new Date()): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const refDate = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
  const baseYear = refDate.getUTCFullYear();
  const baseMonth = refDate.getUTCMonth();
  const baseDay = refDate.getUTCDate();
  const todayUtc = Date.UTC(baseYear, baseMonth, baseDay);

  const lower = trimmed.toLowerCase();
  if (lower === "today") return todayUtc;
  if (lower === "yesterday") return todayUtc - MS_PER_DAY;
  if (lower === "tomorrow") return todayUtc + MS_PER_DAY;

  const relMatch = RELATIVE_DATE_RE.exec(trimmed);
  if (relMatch) {
    const sign = relMatch[1] === "-" ? -1 : 1;
    const amount = Number(relMatch[2]);
    const unit = relMatch[3].toLowerCase();
    if (!Number.isSafeInteger(amount) || amount > 100_000) return null;
    if (unit === "d") return Date.UTC(baseYear, baseMonth, baseDay + sign * amount);
    if (unit === "w") return Date.UTC(baseYear, baseMonth, baseDay + sign * amount * 7);
    // Calendar month shift with day clamping prevents rollover (e.g. Jan 31 + 1m -> Feb 28).
    const totalMonths = baseYear * 12 + baseMonth + sign * amount;
    const targetYear = Math.floor(totalMonths / 12);
    const targetMonth = ((totalMonths % 12) + 12) % 12;
    const maxDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
    const targetDay = Math.min(baseDay, maxDay);
    return Date.UTC(targetYear, targetMonth, targetDay);
  }

  const strict = parseStrictInventoryDateEpoch(trimmed);
  return Number.isNaN(strict) ? null : strict;
}

/** Validate a filter target value for the given operator and return an actionable hint on error. */
export function validateInventoryFilterValue(
  operator: InventoryFilterOperator,
  value: unknown,
  now?: Date,
  field?: InventoryFilterFieldId,
): { ok: true } | { ok: false; reason: string } {
  if (operator === "is-empty" || operator === "is-populated") {
    return { ok: true };
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    return { ok: false, reason: "Enter a value for this filter." };
  }
  const trimmed = value.trim();
  if (operator === "gt" || operator === "lt") {
    const parsed = parseFilterQuantityTarget(trimmed, { allowBareCelsius: field === "storageTemp" });
    if (!parsed) {
      return {
        ok: false,
        reason: "Enter a number, temperature (e.g. -80°C), or quantity with unit (e.g. 500 uL, 2 mL).",
      };
    }
    return { ok: true };
  }
  if (operator === "before" || operator === "after") {
    const epoch = parseRelativeOrIsoDate(trimmed, now);
    if (epoch === null) {
      return {
        ok: false,
        reason: "Enter a valid date (YYYY-MM-DD) or relative offset (today, +30d, -2w, +3m).",
      };
    }
    return { ok: true };
  }
  return { ok: true };
}

// ────────────────────────────────────────────────────────────────────────────
// Sanitization
// ────────────────────────────────────────────────────────────────────────────

/**
 * Sanitize untrusted filter pills from persisted settings, saved views, or
 * agent queries. Drops invalid fields, privacy/managed/prototype keys, unknown
 * operators, and empty values for value-requiring operators.
 */
export function sanitizeInventoryFilters(raw: unknown): InventoryFilterPill[] {
  if (!Array.isArray(raw)) return [];
  const out: InventoryFilterPill[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < raw.length && out.length < MAX_INVENTORY_FILTERS; i++) {
    const entry = raw[i];
    if (!isPlainRecord(entry)) continue;
    if (!isValidInventoryFilterFieldId(entry.field)) continue;
    if (typeof entry.operator !== "string" || !OPERATOR_SET.has(entry.operator)) continue;
    const operator = entry.operator as InventoryFilterOperator;

    let value: string | undefined;
    if (operator !== "is-empty" && operator !== "is-populated") {
      if (typeof entry.value !== "string") continue;
      const trimmed = entry.value.trim().slice(0, MAX_FILTER_VALUE_LENGTH).trim();
      if (!trimmed) continue;
      value = trimmed;
    }

    let id = typeof entry.id === "string" ? entry.id.trim().slice(0, MAX_FILTER_ID_LENGTH) : "";
    if (!id || seenIds.has(id)) {
      let seq = out.length + 1;
      while (seenIds.has(`filter-${seq}`)) seq++;
      id = `filter-${seq}`;
    }
    seenIds.add(id);

    const pill: InventoryFilterPill = { id, field: entry.field, operator };
    if (value !== undefined) pill.value = value;
    out.push(pill);
  }

  return out;
}

/** Alias for `sanitizeInventoryFilters`. */
export const sanitizeInventoryFilterPills = sanitizeInventoryFilters;

// ────────────────────────────────────────────────────────────────────────────
// Compiled filter evaluation
// ────────────────────────────────────────────────────────────────────────────

interface CompiledPredicate {
  cost: number;
  order: number;
  match: (rowIdx: number) => boolean;
}

function compileFilterPredicate(
  store: InventoryPropertyStore,
  pill: InventoryFilterPill,
  order: number,
  now?: Date,
): CompiledPredicate {
  const col: InventoryPropertyColumn = store.getColumn(pill.field);
  const { operator } = pill;

  if (col.empty) {
    return {
      cost: 0,
      order,
      match: operator === "is-empty" ? () => true : () => false,
    };
  }

  if (operator === "is-empty") {
    const pop = col.populated;
    return { cost: 1, order, match: (row) => pop[row] === 0 };
  }
  if (operator === "is-populated") {
    const pop = col.populated;
    return { cost: 1, order, match: (row) => pop[row] === 1 };
  }

  const trimmed = (pill.value ?? "").trim();
  if (!trimmed) {
    return { cost: 0, order, match: () => false };
  }

  if (operator === "before" || operator === "after") {
    const targetEpoch = parseRelativeOrIsoDate(trimmed, now);
    if (targetEpoch === null) {
      return { cost: 0, order, match: () => false };
    }
    const epochs = col.dateEpochs;
    if (operator === "before") {
      return {
        cost: 2,
        order,
        match: (row) => {
          const v = epochs[row];
          return !Number.isNaN(v) && v < targetEpoch;
        },
      };
    }
    const isDayTarget = isCalendarDayTarget(trimmed);
    const afterBound = isDayTarget ? targetEpoch + MS_PER_DAY : targetEpoch;
    return {
      cost: 2,
      order,
      match: isDayTarget
        ? (row) => {
            const v = epochs[row];
            return !Number.isNaN(v) && v >= afterBound;
          }
        : (row) => {
            const v = epochs[row];
            return !Number.isNaN(v) && v > afterBound;
          },
    };
  }

  if (operator === "gt" || operator === "lt") {
    const allowBareCelsius = pill.field === "storageTemp";
    const target = parseFilterQuantityTarget(trimmed, { allowBareCelsius });
    if (!target) {
      return { cost: 0, order, match: () => false };
    }
    const isGt = operator === "gt";

    if (target.kind === "quantity") {
      const dims = col.amountDims;
      const baseVals = col.amountBaseValues;
      const countUnits = col.amountCountUnits;
      const targetDim = target.dim;
      const targetBase = target.baseValue;
      const targetUnit = target.countUnit;
      const checkCountUnit = targetDim === COUNT_AMOUNT_DIM;
      return {
        cost: 2,
        order,
        match: (row) => {
          if (dims[row] !== targetDim) return false;
          if (checkCountUnit && countUnits[row] !== targetUnit) return false;
          const v = baseVals[row];
          if (Number.isNaN(v)) return false;
          const eps = approxEps(v, targetBase);
          return isGt ? v > targetBase + eps : v < targetBase - eps;
        },
      };
    }

    if (target.kind === "temperature") {
      const dims = col.amountDims;
      const nums = col.numbers;
      const targetVal = target.value;
      return {
        cost: 2,
        order,
        match: (row) => {
          const dim = dims[row];
          if (dim !== TEMPERATURE_AMOUNT_DIM && dim !== -1) return false;
          const v = nums[row];
          if (Number.isNaN(v)) return false;
          const eps = approxEps(v, targetVal);
          return isGt ? v > targetVal + eps : v < targetVal - eps;
        },
      };
    }

    // Plain numeric target (also compares homogeneous °C temperatures stored in `numbers`).
    const nums = col.numbers;
    const targetVal = target.value;
    return {
      cost: 2,
      order,
      match: (row) => {
        const v = nums[row];
        if (Number.isNaN(v)) return false;
        return isGt ? v > targetVal : v < targetVal;
      },
    };
  }

  const targetLower = trimmed.toLowerCase();

  if (operator === "equals") {
    const allowBareCelsius = pill.field === "storageTemp";
    const targetQty = parseFilterQuantityTarget(trimmed, { allowBareCelsius });
    const targetBool = targetLower === "true" || targetLower === "yes"
      ? 1
      : targetLower === "false" || targetLower === "no"
        ? 0
        : -1;
    const targetDate = parseRelativeOrIsoDate(trimmed, now);
    const hasTargetDate = targetDate !== null;
    const isDayTarget = hasTargetDate && isCalendarDayTarget(trimmed);
    const targetDayEnd = isDayTarget ? targetDate! + MS_PER_DAY : (targetDate ?? NaN);

    const pop = col.populated;
    const lowerTexts = col.lowerTexts;
    const listLower = col.rawListLower;
    const bools = col.booleans;
    const nums = col.numbers;
    const rawIsNum = col.rawIsNumeric;
    const dims = col.amountDims;
    const baseVals = col.amountBaseValues;
    const countUnits = col.amountCountUnits;
    const epochs = col.dateEpochs;

    return {
      cost: 3,
      order,
      match: (row) => {
        if (pop[row] === 0) return false;
        const list = listLower[row];
        if (list !== null) {
          for (let i = 0; i < list.length; i++) {
            if (list[i] === targetLower) return true;
          }
          return false;
        }
        if (bools[row] !== -1 && targetBool !== -1) {
          return bools[row] === targetBool;
        }
        if (targetQty) {
          if (targetQty.kind === "quantity") {
            if (dims[row] === targetQty.dim) {
              if (targetQty.dim !== COUNT_AMOUNT_DIM || countUnits[row] === targetQty.countUnit) {
                const v = baseVals[row];
                if (!Number.isNaN(v) && isApproxEqual(v, targetQty.baseValue)) return true;
              }
            }
          } else if (targetQty.kind === "temperature") {
            if ((dims[row] === TEMPERATURE_AMOUNT_DIM || (dims[row] === -1 && rawIsNum[row] === 1)) && !Number.isNaN(nums[row])) {
              if (isApproxEqual(nums[row], targetQty.value)) return true;
            }
          } else if (rawIsNum[row] === 1 && !Number.isNaN(nums[row])) {
            if (dims[row] === -1 && nums[row] === targetQty.value) return true;
            if (dims[row] === TEMPERATURE_AMOUNT_DIM && isApproxEqual(nums[row], targetQty.value)) return true;
          }
        }
        if (hasTargetDate && !Number.isNaN(epochs[row])) {
          const v = epochs[row];
          if (isDayTarget ? (v >= targetDate! && v < targetDayEnd) : v === targetDate!) {
            return true;
          }
        }
        return lowerTexts[row] === targetLower;
      },
    };
  }

  // `contains`
  const pop = col.populated;
  const lowerTexts = col.lowerTexts;
  const listLower = col.rawListLower;
  const bools = col.booleans;
  return {
    cost: 4,
    order,
    match: (row) => {
      if (pop[row] === 0) return false;
      const list = listLower[row];
      if (list !== null) {
        for (let i = 0; i < list.length; i++) {
          if (list[i].includes(targetLower)) return true;
        }
        return false;
      }
      if (bools[row] !== -1) {
        const word = bools[row] === 1 ? "true" : "false";
        return lowerTexts[row].includes(targetLower) || word.includes(targetLower);
      }
      return lowerTexts[row].includes(targetLower);
    },
  };
}

/**
 * Evaluate all `filters` (logical AND) against `candidateIndices` using
 * compiled predicates ordered cheapest-first. Returns matching row indices.
 */
export function evaluateInventoryFilters(
  store: InventoryPropertyStore,
  filters: readonly InventoryFilterPill[],
  candidateIndices?: readonly number[],
  now?: Date,
): number[] {
  const indices: readonly number[] = candidateIndices
    ?? Array.from({ length: store.length }, (_, idx) => idx);

  if (filters.length === 0 || indices.length === 0) {
    return Array.from(indices);
  }

  const boundedFilters = filters.length > MAX_INVENTORY_FILTER_PILLS
    ? filters.slice(0, MAX_INVENTORY_FILTER_PILLS)
    : filters;

  const predicates = boundedFilters
    .map((pill, order) => compileFilterPredicate(store, pill, order, now))
    .sort((a, b) => (a.cost - b.cost) || (a.order - b.order));

  const out: number[] = [];
  const predCount = predicates.length;
  outer: for (let i = 0; i < indices.length; i++) {
    const rowIdx = indices[i];
    if (rowIdx < 0 || rowIdx >= store.length) continue;
    for (let p = 0; p < predCount; p++) {
      if (!predicates[p].match(rowIdx)) continue outer;
    }
    out.push(rowIdx);
  }
  return out;
}

// ────────────────────────────────────────────────────────────────────────────
// Unified pure query pipeline
// ────────────────────────────────────────────────────────────────────────────

/**
 * Execute a full inventory query: scope filters (kind, status, location,
 * restockOnly, search, optional predicate) -> structured filter pills ->
 * sort -> paginate/slice. Shared by the Inventory UI and agent query tools.
 */
export function executeInventoryQuery(
  index: InventoryIndexResult,
  query: InventoryQueryInput = {},
  opts: InventoryQueryOptions = {},
): InventoryQueryResult {
  const items = index.items;
  const getFm = opts.getFrontmatter ?? ((item: InventoryItem) => getInventoryIndexFrontmatter(index, item.path));
  const store = getInventoryPropertyStore(index, opts.getFrontmatter);

  const kind = query.kind && query.kind !== "all" ? query.kind : null;
  const status = query.status && query.status !== "all" ? query.status : null;
  const restockOnly = query.restockOnly === true;
  const locationQuery = typeof query.location === "string" ? query.location.trim().toLowerCase() : "";
  const searchQuery = typeof query.search === "string" ? query.search.trim().toLowerCase() : "";
  const predicate = query.predicate;

  const baseSearch = searchQuery ? store.getBaseSearchHaystack() : null;
  const locSearch = locationQuery ? store.getLocationSearchHaystack() : null;
  const explicitSearchCustomKeys = query.searchCustomKeys ?? query.searchableCustomKeys;
  const searchCustomCols: InventoryPropertyColumn[] = [];
  let allCustomSearch: readonly string[] | null = null;
  if (searchQuery) {
    if (explicitSearchCustomKeys !== undefined) {
      const seen = new Set<string>();
      for (const rawKey of explicitSearchCustomKeys) {
        const fieldId = rawKey.startsWith("prop:") ? rawKey : `prop:${rawKey}`;
        if (seen.has(fieldId) || !isValidInventoryFilterFieldId(fieldId)) continue;
        seen.add(fieldId);
        const col = store.getColumn(fieldId);
        if (!col.empty) searchCustomCols.push(col);
      }
    } else {
      allCustomSearch = store.getAllCustomSearchHaystack();
    }
  }

  const candidateIndices: number[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (kind !== null && item.kind !== kind) continue;
    if (status !== null && item.status !== status) continue;
    if (restockOnly && item.status !== "low" && item.status !== "depleted" && item.status !== "lost") continue;
    if (predicate && !predicate(item, i)) continue;
    if (locSearch && !locSearch[i].includes(locationQuery)) continue;
    if (baseSearch) {
      let matched = baseSearch[i].includes(searchQuery);
      if (!matched && allCustomSearch !== null) {
        matched = allCustomSearch[i].includes(searchQuery);
      } else if (!matched && searchCustomCols.length > 0) {
        for (let c = 0; c < searchCustomCols.length; c++) {
          if (searchCustomCols[c].lowerTexts[i].includes(searchQuery)) {
            matched = true;
            break;
          }
        }
      }
      if (!matched) continue;
    }
    candidateIndices.push(i);
  }

  const appliedFilters = sanitizeInventoryFilters(query.filters ?? []);
  const matchedIndices = appliedFilters.length > 0
    ? evaluateInventoryFilters(store, appliedFilters, candidateIndices, opts.now)
    : candidateIndices;

  const filteredItems = new Array<InventoryItem>(matchedIndices.length);
  for (let i = 0; i < matchedIndices.length; i++) {
    filteredItems[i] = items[matchedIndices[i]];
  }

  const sortKey: InventoryTableSortKey = query.sortKey ?? "name";
  const sortDirection: "asc" | "desc" = query.sortDirection === "desc" ? "desc" : "asc";
  const matchedItems = sortInventoryTableRows(
    filteredItems,
    sortKey,
    sortDirection,
    getFm,
    opts.sortContext,
  );

  // Use offset/limit slicing when explicitly requested without a page number.
  if (query.page === undefined && (query.limit !== undefined || query.offset !== undefined)) {
    const totalMatches = matchedItems.length;
    const safeOffset = Number.isFinite(query.offset) ? Math.max(0, Math.floor(query.offset!)) : 0;
    const safeLimit = Number.isFinite(query.limit)
      ? Math.max(1, Math.min(1_000, Math.floor(query.limit!)))
      : DEFAULT_INVENTORY_PAGE_SIZE;
    const rows = matchedItems.slice(safeOffset, safeOffset + safeLimit);
    const startIndex = totalMatches === 0 || safeOffset >= totalMatches ? 0 : safeOffset;
    const endIndex = startIndex + rows.length;
    const totalPages = Math.max(1, Math.ceil(totalMatches / safeLimit));
    const page = Math.min(totalPages, Math.floor(safeOffset / safeLimit) + 1);
    return {
      matchedItems,
      matchedIndices,
      rows,
      totalItems: items.length,
      totalMatches,
      page,
      pageSize: safeLimit,
      totalPages,
      startIndex,
      endIndex,
      hasPrevious: safeOffset > 0,
      hasNext: safeOffset + rows.length < totalMatches,
      appliedFilters,
    };
  }

  const pageResult = paginateInventoryRows(
    matchedItems,
    query.page ?? 1,
    query.pageSize ?? DEFAULT_INVENTORY_PAGE_SIZE,
  );
  return {
    matchedItems,
    matchedIndices,
    rows: pageResult.rows,
    totalItems: items.length,
    totalMatches: pageResult.totalRows,
    page: pageResult.page,
    pageSize: pageResult.pageSize,
    totalPages: pageResult.totalPages,
    startIndex: pageResult.startIndex,
    endIndex: pageResult.endIndex,
    hasPrevious: pageResult.hasPrevious,
    hasNext: pageResult.hasNext,
    appliedFilters,
  };
}
