/**
 * inventory-property-store.ts — WeakMap-backed lazy columnar store, coverage
 * computation, and single-pass schema discovery for Inventory records.
 *
 * Pure module: zero Obsidian or DOM imports. Shared by table filters,
 * saved views, schema/coverage views, and agent query endpoints.
 */

import {
  getInventoryIndexFrontmatter,
  inventoryAmountSortKey,
  isReadableCustomInventoryPropertyKey,
  parseInventoryAmount,
  type InventoryIndexResult,
  type InventoryItem,
  type InventoryLocation,
} from "./notebook-inventory";
import {
  DEFAULT_TOGGLEABLE_COLUMNS,
  OPTIONAL_BUILTIN_COLUMNS,
  formatCustomPropertyValue,
  formatOptionalBuiltInValue,
  formatPlasmidPathDisplay,
  isInventoryValuePopulated,
  prettifyPropertyKey,
  readInventoryItemSequence,
  type InventoryBuiltInColumnKey,
  type InventoryColumnScopeKey,
  type InventoryOptionalBuiltInColumnKey,
} from "./view/inventory-columns";

// ────────────────────────────────────────────────────────────────────────────
// Types & constants
// ────────────────────────────────────────────────────────────────────────────

export type InventoryLocationSubfieldKey = "freezer" | "shelf" | "box" | "well" | "locationNotes";
export type InventoryTimestampFieldKey = "createdAt" | "updatedAt";
export type InventoryPolicyFieldKey =
  | "initialAmount"
  | "reorderThresholdAmount"
  | "reorderThresholdPercent"
  | "reorderTargetAmount";

export type InventoryBuiltInFilterFieldId =
  | "name"
  | InventoryBuiltInColumnKey
  | InventoryLocationSubfieldKey
  | InventoryTimestampFieldKey
  | InventoryPolicyFieldKey;

export type InventoryFilterFieldId =
  | InventoryBuiltInFilterFieldId
  | `prop:${string}`;

export type InventoryPropertyValueType =
  | "text"
  | "number"
  | "quantity"
  | "date"
  | "boolean"
  | "list";

export interface InventoryPropertyCoverage {
  populated: number;
  missing: number;
  total: number;
  ratio: number;
  /** CSS-safe percentage width string (e.g. `"0%"`, `"0.5%"`, `"50%"`, `"99%"`, `"100%"`). */
  percentDisplay: string;
  /** Human-readable percentage label (e.g. `"0%"`, `"<1%"`, `"50%"`, `"99%"`, `"100%"`). */
  percentLabel?: string;
}

export interface InventoryPropertyColumn {
  readonly fieldId: InventoryFilterFieldId;
  readonly length: number;
  /** True for zero-allocation virtual columns with no populated cells. */
  readonly empty?: boolean;
  readonly populated: Uint8Array;
  readonly plainTexts: string[];
  readonly lowerTexts: string[];
  readonly rawListLower: (readonly string[] | null)[];
  readonly numbers: Float64Array;
  /** 1 when the cell is a YAML number or carries a recognized unit/temperature; 0 for plain text strings. */
  readonly rawIsNumeric: Uint8Array;
  readonly booleans: Int8Array;
  readonly dateEpochs: Float64Array;
  readonly amountDims: Int8Array;
  readonly amountBaseValues: Float64Array;
  readonly amountCountUnits: string[];
}

export interface InventorySchemaFieldSummary {
  fieldId: InventoryFilterFieldId;
  key: string;
  label: string;
  group: "default-builtin" | "optional-builtin" | "location" | "timestamp" | "custom";
  coverage: InventoryPropertyCoverage;
  valueType: InventoryPropertyValueType;
  /** Distinct display values when distinct count <= 30; undefined when > 30. */
  distinctValues?: string[];
  distinctCount: number;
  samplePreview: string;
}

export interface InventorySchemaAndCoverageResult {
  scopeKind: InventoryColumnScopeKey;
  totalRows: number;
  builtInFields: InventorySchemaFieldSummary[];
  customFields: InventorySchemaFieldSummary[];
  byFieldId: ReadonlyMap<InventoryFilterFieldId, InventorySchemaFieldSummary>;
}

export type ParsedFilterQuantityTarget =
  | { kind: "number"; value: number }
  | { kind: "temperature"; value: number }
  | { kind: "quantity"; dim: number; baseValue: number; countUnit: string };

export const COUNT_AMOUNT_DIM = 7;
export const TEMPERATURE_AMOUNT_DIM = 8;

const MAX_DISTINCT_VALUES = 30;
const MAX_SAMPLE_PREVIEW_LENGTH = 48;

const LOCATION_SUBFIELD_SPECS: ReadonlyArray<{ key: InventoryLocationSubfieldKey; label: string }> = [
  { key: "freezer", label: "Freezer" },
  { key: "shelf", label: "Shelf" },
  { key: "box", label: "Box" },
  { key: "well", label: "Well" },
  { key: "locationNotes", label: "Location notes" },
];

const TIMESTAMP_FIELD_SPECS: ReadonlyArray<{ key: InventoryTimestampFieldKey; label: string }> = [
  { key: "createdAt", label: "Created" },
  { key: "updatedAt", label: "Updated" },
];

const POLICY_FIELD_KEYS: ReadonlyArray<InventoryPolicyFieldKey> = [
  "initialAmount",
  "reorderThresholdAmount",
  "reorderThresholdPercent",
  "reorderTargetAmount",
];

export const INVENTORY_BUILTIN_FILTER_FIELDS: ReadonlySet<string> = new Set<string>([
  "name",
  ...DEFAULT_TOGGLEABLE_COLUMNS.map((c) => c.key),
  ...OPTIONAL_BUILTIN_COLUMNS.map((c) => c.key),
  ...LOCATION_SUBFIELD_SPECS.map((c) => c.key),
  ...TIMESTAMP_FIELD_SPECS.map((c) => c.key),
  ...POLICY_FIELD_KEYS,
]);

const OPTIONAL_BUILTIN_KEY_SET: ReadonlySet<string> = new Set<string>(
  OPTIONAL_BUILTIN_COLUMNS.map((c) => c.key),
);

const PLAIN_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const CELSIUS_STRICT_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))\s*(?:°\s*C|deg\s*C|°)$/i;
const CELSIUS_STORAGE_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))\s*(?:°\s*C|deg\s*C|°|C)$/i;
const STRICT_ISO_DATE_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?)?$/;

// ────────────────────────────────────────────────────────────────────────────
// Field & scalar parsing helpers
// ────────────────────────────────────────────────────────────────────────────

/** Return true when `field` names an allowed built-in or readable custom column. */
export function isValidInventoryFilterFieldId(field: unknown): field is InventoryFilterFieldId {
  if (typeof field !== "string" || field.length === 0) return false;
  if (INVENTORY_BUILTIN_FILTER_FIELDS.has(field)) return true;
  if (field.startsWith("prop:")) {
    const key = field.slice(5);
    return key.length > 0 && key === key.trim() && isReadableCustomInventoryPropertyKey(key);
  }
  return false;
}

/**
 * Parse a strict `YYYY-MM-DD` date or ISO-8601 timestamp into UTC epoch ms,
 * rejecting calendar rollovers such as `2026-02-31`. Returns `NaN` when invalid.
 */
export function parseStrictInventoryDateEpoch(value: unknown): number {
  if (value instanceof Date) {
    const epoch = value.getTime();
    return Number.isFinite(epoch) ? epoch : NaN;
  }
  if (typeof value !== "string") return NaN;
  const trimmed = value.trim();
  if (trimmed.length < 10 || trimmed.charCodeAt(4) !== 45 || trimmed.charCodeAt(7) !== 45) {
    return NaN;
  }
  const match = STRICT_ISO_DATE_RE.exec(trimmed);
  if (!match) return NaN;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return NaN;

  const dayCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    dayCheck.getUTCFullYear() !== year
    || dayCheck.getUTCMonth() !== month - 1
    || dayCheck.getUTCDate() !== day
  ) {
    return NaN;
  }

  if (match[4] === undefined) {
    return dayCheck.getTime();
  }

  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] !== undefined ? Number(match[6]) : 0;
  const msRaw = match[7] !== undefined ? match[7].padEnd(3, "0") : "0";
  const ms = Number(msRaw);
  if (hour > 23 || minute > 59 || second > 59) return NaN;

  let epoch = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const tz = match[8];
  if (tz && tz !== "Z") {
    const sign = tz[0] === "-" ? -1 : 1;
    const offHour = Number(tz.slice(1, 3));
    const offMin = Number(tz.slice(4, 6));
    if (offHour > 23 || offMin > 59) return NaN;
    epoch -= sign * (offHour * 60 + offMin) * 60_000;
  }
  return Number.isFinite(epoch) ? epoch : NaN;
}

/** Parse a Celsius temperature string (e.g. `-80°C`, `-20 °C`, `4°C`) into °C. */
export function parseCelsiusTemperature(raw: string, allowBareC = false): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = (allowBareC ? CELSIUS_STORAGE_RE : CELSIUS_STRICT_RE).exec(trimmed);
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isFinite(num) ? num : null;
}

function startsWithNumericChar(text: string): boolean {
  if (text.length === 0) return false;
  const code = text.charCodeAt(0);
  // '0'-'9', '+', '-', '.'
  return (code >= 48 && code <= 57) || code === 43 || code === 45 || code === 46;
}

/**
 * Parse a filter target or cell string into a numeric value, Celsius
 * temperature, or unit-normalized physical/count quantity.
 */
export function parseFilterQuantityTarget(
  raw: string,
  options: { allowBareCelsius?: boolean } = {},
): ParsedFilterQuantityTarget | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !startsWithNumericChar(trimmed)) return null;

  if (PLAIN_NUMBER_RE.test(trimmed)) {
    const value = Number(trimmed);
    return Number.isFinite(value) ? { kind: "number", value } : null;
  }

  const temp = parseCelsiusTemperature(trimmed, options.allowBareCelsius === true);
  if (temp !== null) {
    return { kind: "temperature", value: temp };
  }

  const parsed = parseInventoryAmount(trimmed);
  if (!parsed || !parsed.unit) return null;
  const sortKey = inventoryAmountSortKey(trimmed);
  if (!sortKey) return null;
  if (sortKey.rank < COUNT_AMOUNT_DIM) {
    return { kind: "quantity", dim: sortKey.rank, baseValue: sortKey.size, countUnit: "" };
  }
  if (sortKey.rank === COUNT_AMOUNT_DIM && sortKey.unit) {
    return { kind: "quantity", dim: COUNT_AMOUNT_DIM, baseValue: sortKey.size, countUnit: sortKey.unit };
  }
  return null;
}

function formatLocationPlain(loc: InventoryLocation | undefined): string {
  if (!loc) return "";
  const parts = [loc.freezer, loc.shelf, loc.box, loc.well].filter(
    (v): v is string => typeof v === "string" && v.trim().length > 0,
  );
  if (parts.length > 0) return parts.join(" / ");
  return typeof loc.notes === "string" ? loc.notes.trim() : "";
}

function formatLocationSearch(loc: InventoryLocation | undefined): string {
  if (!loc) return "";
  return [loc.freezer, loc.shelf, loc.box, loc.well, loc.notes]
    .filter((v): v is string => typeof v === "string" && v.length > 0)
    .join(" · ")
    .toLowerCase();
}

const EMPTY_UINT8 = new Uint8Array(0);
const EMPTY_INT8 = new Int8Array(0);
const EMPTY_FLOAT64 = new Float64Array(0);
const EMPTY_STRINGS: string[] = [];
const EMPTY_LISTS: (readonly string[] | null)[] = [];

function createEmptyColumn(fieldId: InventoryFilterFieldId, length: number): InventoryPropertyColumn {
  return {
    fieldId,
    length,
    empty: true,
    populated: EMPTY_UINT8,
    plainTexts: EMPTY_STRINGS,
    lowerTexts: EMPTY_STRINGS,
    rawListLower: EMPTY_LISTS,
    numbers: EMPTY_FLOAT64,
    rawIsNumeric: EMPTY_UINT8,
    booleans: EMPTY_INT8,
    dateEpochs: EMPTY_FLOAT64,
    amountDims: EMPTY_INT8,
    amountBaseValues: EMPTY_FLOAT64,
    amountCountUnits: EMPTY_STRINGS,
  };
}

function formatCoverage(populated: number, total: number): InventoryPropertyCoverage {
  const safeTotal = Math.max(0, total);
  const safePop = Math.min(safeTotal, Math.max(0, populated));
  const missing = safeTotal - safePop;
  const ratio = safeTotal === 0 ? 0 : safePop / safeTotal;
  let percentDisplay: string;
  let percentLabel: string;
  if (safeTotal === 0 || safePop === 0) {
    percentDisplay = "0%";
    percentLabel = "0%";
  } else if (missing === 0) {
    percentDisplay = "100%";
    percentLabel = "100%";
  } else {
    // Floor percentage so 99.96% never displays 100% while missing rows remain.
    const floored = Math.min(99, Math.floor((safePop * 100) / safeTotal));
    if (floored === 0) {
      const subPercent = Math.min(0.99, Math.max(0.01, Math.floor(ratio * 10_000) / 100));
      percentDisplay = `${subPercent}%`;
      percentLabel = "<1%";
    } else {
      percentDisplay = `${floored}%`;
      percentLabel = `${floored}%`;
    }
  }
  return { populated: safePop, missing, total: safeTotal, ratio, percentDisplay, percentLabel };
}

function truncatePreview(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength - 1).trimEnd()}…`;
}

// ────────────────────────────────────────────────────────────────────────────
// Lazy columnar store
// ────────────────────────────────────────────────────────────────────────────

export class InventoryPropertyStore {
  readonly index: InventoryIndexResult;
  readonly length: number;
  private readonly getFrontmatter: (item: InventoryItem) => Readonly<Record<string, unknown>> | null | undefined;
  private readonly columns = new Map<InventoryFilterFieldId, InventoryPropertyColumn>();
  private presentCustomKeys: Set<string> | null = null;
  private baseSearchHaystack: string[] | null = null;
  private locationSearchHaystack: string[] | null = null;
  private allCustomSearchHaystack: string[] | null = null;

  constructor(
    index: InventoryIndexResult,
    getFrontmatter?: (item: InventoryItem) => Readonly<Record<string, unknown>> | null | undefined,
  ) {
    this.index = index;
    this.length = index.items.length;
    this.getFrontmatter = getFrontmatter ?? ((item) => getInventoryIndexFrontmatter(index, item.path));
  }

  /** Lazily discover the set of readable custom keys populated on at least one row. */
  getPresentCustomKeys(): ReadonlySet<string> {
    if (this.presentCustomKeys) return this.presentCustomKeys;
    const keysPresent = new Set<string>();
    const allowedCache = new Map<string, boolean>();
    const items = this.index.items;
    for (let i = 0; i < items.length; i++) {
      const fm = this.getFrontmatter(items[i]);
      if (!fm || typeof fm !== "object" || Array.isArray(fm)) continue;
      const ownKeys = Object.keys(fm);
      for (let k = 0; k < ownKeys.length; k++) {
        const key = ownKeys[k];
        if (keysPresent.has(key)) continue;
        let allowed: boolean;
        if (key === "type" || key.toLowerCase() === "type") {
          allowed = isReadableCustomInventoryPropertyKey(key, fm);
        } else {
          const cached = allowedCache.get(key);
          if (cached !== undefined) {
            allowed = cached;
          } else {
            allowed = isReadableCustomInventoryPropertyKey(key);
            allowedCache.set(key, allowed);
          }
        }
        if (!allowed) continue;
        if (isInventoryValuePopulated(fm[key])) {
          keysPresent.add(key);
        }
      }
    }
    this.presentCustomKeys = keysPresent;
    return keysPresent;
  }

  /** Lazily materialize and cache the columnar representation of `fieldId`. */
  getColumn(fieldId: InventoryFilterFieldId): InventoryPropertyColumn {
    const cached = this.columns.get(fieldId);
    if (cached) return cached;
    if (fieldId.startsWith("prop:")) {
      const customKey = fieldId.slice(5);
      if (!isReadableCustomInventoryPropertyKey(customKey) || !this.getPresentCustomKeys().has(customKey)) {
        return createEmptyColumn(fieldId, this.length);
      }
    }
    const built = this.materializeColumn(fieldId);
    this.columns.set(fieldId, built);
    return built;
  }

  /** Compute population coverage for `fieldId` across the full index or a row subset. */
  computePropertyCoverage(
    fieldId: InventoryFilterFieldId,
    rowIndices?: readonly number[],
  ): InventoryPropertyCoverage {
    const col = this.getColumn(fieldId);
    if (col.empty) {
      return formatCoverage(0, rowIndices ? rowIndices.length : this.length);
    }
    if (!rowIndices) {
      let populated = 0;
      const arr = col.populated;
      for (let i = 0; i < arr.length; i++) {
        populated += arr[i];
      }
      return formatCoverage(populated, arr.length);
    }
    let populated = 0;
    const arr = col.populated;
    for (let i = 0; i < rowIndices.length; i++) {
      const idx = rowIndices[i];
      if (idx >= 0 && idx < arr.length) populated += arr[idx];
    }
    return formatCoverage(populated, rowIndices.length);
  }

  /** Cached lowercased base search haystack aligned with `index.items`. */
  getBaseSearchHaystack(): readonly string[] {
    if (this.baseSearchHaystack) return this.baseSearchHaystack;
    const items = this.index.items;
    const out = new Array<string>(items.length);
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const parts: string[] = [item.id, item.name, item.kind, item.status];
      if (item.location) {
        const locPlain = formatLocationPlain(item.location);
        if (locPlain) parts.push(locPlain);
        if (item.location.freezer) parts.push(item.location.freezer);
        if (item.location.shelf) parts.push(item.location.shelf);
        if (item.location.box) parts.push(item.location.box);
        if (item.location.well) parts.push(item.location.well);
        if (item.location.notes) parts.push(item.location.notes);
      }
      if (item.notes) parts.push(item.notes);
      if (item.plasmidPath) {
        parts.push(item.plasmidPath);
        const leaf = formatPlasmidPathDisplay(item.plasmidPath);
        if (leaf) parts.push(leaf);
      }
      if (item.tags && item.tags.length > 0) {
        for (let t = 0; t < item.tags.length; t++) parts.push(item.tags[t]);
      }
      if (item.barcode) parts.push(item.barcode);
      if (item.catalog) parts.push(item.catalog);
      if (item.lot) parts.push(item.lot);
      if (item.vendor) parts.push(item.vendor);
      if (item.owner) parts.push(item.owner);
      out[i] = parts.join(" · ").toLowerCase();
    }
    this.baseSearchHaystack = out;
    return out;
  }

  /** Cached lowercased location haystack (freezer/shelf/box/well/notes). */
  getLocationSearchHaystack(): readonly string[] {
    if (this.locationSearchHaystack) return this.locationSearchHaystack;
    const items = this.index.items;
    const out = new Array<string>(items.length);
    for (let i = 0; i < items.length; i++) {
      out[i] = formatLocationSearch(items[i].location);
    }
    this.locationSearchHaystack = out;
    return out;
  }

  /** Cached lowercased haystack of all readable populated custom properties per row. */
  getAllCustomSearchHaystack(): readonly string[] {
    if (this.allCustomSearchHaystack) return this.allCustomSearchHaystack;
    const items = this.index.items;
    const out = new Array<string>(items.length);
    const allowedCache = new Map<string, boolean>();
    for (let i = 0; i < items.length; i++) {
      const fm = this.getFrontmatter(items[i]);
      if (!fm || typeof fm !== "object" || Array.isArray(fm)) {
        out[i] = "";
        continue;
      }
      const ownKeys = Object.keys(fm);
      let parts: string[] | null = null;
      for (let k = 0; k < ownKeys.length; k++) {
        const key = ownKeys[k];
        let allowed: boolean;
        if (key === "type" || key.toLowerCase() === "type") {
          allowed = isReadableCustomInventoryPropertyKey(key, fm);
        } else {
          const cached = allowedCache.get(key);
          if (cached !== undefined) {
            allowed = cached;
          } else {
            allowed = isReadableCustomInventoryPropertyKey(key);
            allowedCache.set(key, allowed);
          }
        }
        if (!allowed) continue;
        const val = fm[key];
        if (!isInventoryValuePopulated(val)) continue;
        const plain = typeof val === "string"
          ? (val.includes("[[") ? formatCustomPropertyValue(val).plainText : val.trim())
          : formatCustomPropertyValue(val).plainText;
        if (!plain) continue;
        if (!parts) parts = [];
        parts.push(plain);
      }
      out[i] = parts ? parts.join(" · ").toLowerCase() : "";
    }
    this.allCustomSearchHaystack = out;
    return out;
  }

  private materializeColumn(fieldId: InventoryFilterFieldId): InventoryPropertyColumn {
    const items = this.index.items;
    const n = items.length;
    const populated = new Uint8Array(n);
    const plainTexts = new Array<string>(n);
    const lowerTexts = new Array<string>(n);
    const rawListLower = new Array<readonly string[] | null>(n);
    const numbers = new Float64Array(n);
    const rawIsNumeric = new Uint8Array(n);
    const booleans = new Int8Array(n);
    const dateEpochs = new Float64Array(n);
    const amountDims = new Int8Array(n);
    const amountBaseValues = new Float64Array(n);
    const amountCountUnits = new Array<string>(n);

    numbers.fill(NaN);
    booleans.fill(-1);
    dateEpochs.fill(NaN);
    amountDims.fill(-1);
    amountBaseValues.fill(NaN);

    const isCustom = fieldId.startsWith("prop:");
    const customKey = isCustom ? fieldId.slice(5) : "";
    const staticCustomAllowed = isCustom && isReadableCustomInventoryPropertyKey(customKey);

    for (let i = 0; i < n; i++) {
      plainTexts[i] = "";
      lowerTexts[i] = "";
      rawListLower[i] = null;
      amountCountUnits[i] = "";

      const item = items[i];
      if (isCustom) {
        if (!staticCustomAllowed) continue;
        const fm = this.getFrontmatter(item);
        if (!fm || !Object.prototype.hasOwnProperty.call(fm, customKey)) continue;
        if (customKey.toLowerCase() === "type" && !isReadableCustomInventoryPropertyKey(customKey, fm)) continue;
        const raw = fm[customKey];
        if (!isInventoryValuePopulated(raw)) continue;
        populated[i] = 1;
        this.populateCustomCell(
          i,
          raw,
          plainTexts,
          lowerTexts,
          rawListLower,
          numbers,
          rawIsNumeric,
          booleans,
          dateEpochs,
          amountDims,
          amountBaseValues,
          amountCountUnits,
        );
        continue;
      }

      this.populateBuiltInCell(
        i,
        item,
        fieldId as InventoryBuiltInFilterFieldId,
        populated,
        plainTexts,
        lowerTexts,
        rawListLower,
        numbers,
        rawIsNumeric,
        dateEpochs,
        amountDims,
        amountBaseValues,
        amountCountUnits,
      );
    }

    return {
      fieldId,
      length: n,
      populated,
      plainTexts,
      lowerTexts,
      rawListLower,
      numbers,
      rawIsNumeric,
      booleans,
      dateEpochs,
      amountDims,
      amountBaseValues,
      amountCountUnits,
    };
  }

  private populateCustomCell(
    i: number,
    raw: unknown,
    plainTexts: string[],
    lowerTexts: string[],
    rawListLower: (readonly string[] | null)[],
    numbers: Float64Array,
    rawIsNumeric: Uint8Array,
    booleans: Int8Array,
    dateEpochs: Float64Array,
    amountDims: Int8Array,
    amountBaseValues: Float64Array,
    amountCountUnits: string[],
  ): void {
    if (typeof raw === "boolean") {
      booleans[i] = raw ? 1 : 0;
      plainTexts[i] = raw ? "Yes" : "No";
      lowerTexts[i] = raw ? "yes" : "no";
      return;
    }
    if (typeof raw === "number") {
      numbers[i] = raw;
      rawIsNumeric[i] = 1;
      const text = String(raw);
      plainTexts[i] = text;
      lowerTexts[i] = text;
      return;
    }
    if (raw instanceof Date) {
      dateEpochs[i] = raw.getTime();
      const text = raw.toISOString().slice(0, 10);
      plainTexts[i] = text;
      lowerTexts[i] = text;
      return;
    }
    if (Array.isArray(raw)) {
      const listLower: string[] = [];
      for (let k = 0; k < raw.length; k++) {
        const entry = raw[k];
        if (!isInventoryValuePopulated(entry)) continue;
        const entryText = typeof entry === "string"
          ? (entry.includes("[[") ? formatCustomPropertyValue(entry).plainText : entry.trim())
          : formatCustomPropertyValue(entry).plainText;
        if (entryText) listLower.push(entryText.toLowerCase());
      }
      rawListLower[i] = listLower.length > 0 ? listLower : null;
      const plain = formatCustomPropertyValue(raw).plainText;
      plainTexts[i] = plain;
      lowerTexts[i] = plain.toLowerCase();
      return;
    }
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      const plain = trimmed.includes("[[") ? formatCustomPropertyValue(trimmed).plainText : trimmed;
      plainTexts[i] = plain;
      lowerTexts[i] = plain.toLowerCase();
      if (trimmed.length >= 10 && trimmed.charCodeAt(4) === 45 && trimmed.charCodeAt(7) === 45) {
        const epoch = parseStrictInventoryDateEpoch(trimmed);
        if (!Number.isNaN(epoch)) {
          dateEpochs[i] = epoch;
          return;
        }
      }
      if (startsWithNumericChar(trimmed)) {
        const parsed = parseFilterQuantityTarget(trimmed);
        if (parsed) {
          if (parsed.kind === "number") {
            // Keep numeric value for explicit range operators while preserving
            // plain-string text semantics for equality matching.
            numbers[i] = parsed.value;
          } else if (parsed.kind === "temperature") {
            numbers[i] = parsed.value;
            rawIsNumeric[i] = 1;
            amountDims[i] = TEMPERATURE_AMOUNT_DIM;
            amountBaseValues[i] = parsed.value;
          } else {
            rawIsNumeric[i] = 1;
            amountDims[i] = parsed.dim;
            amountBaseValues[i] = parsed.baseValue;
            amountCountUnits[i] = parsed.countUnit;
          }
        }
      }
      return;
    }
    const plain = formatCustomPropertyValue(raw).plainText;
    plainTexts[i] = plain;
    lowerTexts[i] = plain.toLowerCase();
  }

  private populateBuiltInCell(
    i: number,
    item: InventoryItem,
    field: InventoryBuiltInFilterFieldId,
    populated: Uint8Array,
    plainTexts: string[],
    lowerTexts: string[],
    rawListLower: (readonly string[] | null)[],
    numbers: Float64Array,
    rawIsNumeric: Uint8Array,
    dateEpochs: Float64Array,
    amountDims: Int8Array,
    amountBaseValues: Float64Array,
    amountCountUnits: string[],
  ): void {
    switch (field) {
      case "name":
      case "id":
      case "kind":
      case "status": {
        const raw = item[field];
        if (!isInventoryValuePopulated(raw)) return;
        populated[i] = 1;
        plainTexts[i] = raw;
        lowerTexts[i] = raw.toLowerCase();
        return;
      }
      case "plasmidPath": {
        const raw = item.plasmidPath;
        if (!isInventoryValuePopulated(raw)) return;
        populated[i] = 1;
        const fullPath = raw!.trim();
        const display = formatPlasmidPathDisplay(fullPath);
        plainTexts[i] = display || fullPath;
        const fullLower = fullPath.toLowerCase();
        lowerTexts[i] = fullLower;
        const forms = [fullLower];
        const displayLower = display.toLowerCase();
        if (displayLower && !forms.includes(displayLower)) forms.push(displayLower);
        const noExtLower = fullPath.replace(/\.md$/i, "").toLowerCase();
        if (noExtLower && !forms.includes(noExtLower)) forms.push(noExtLower);
        rawListLower[i] = forms;
        return;
      }
      case "location": {
        if (!isInventoryValuePopulated(item.location)) return;
        populated[i] = 1;
        const plain = formatLocationPlain(item.location);
        plainTexts[i] = plain;
        lowerTexts[i] = plain.toLowerCase();
        return;
      }
      case "freezer":
      case "shelf":
      case "box":
      case "well": {
        const raw = item.location?.[field];
        if (!isInventoryValuePopulated(raw)) return;
        populated[i] = 1;
        plainTexts[i] = raw!;
        lowerTexts[i] = raw!.toLowerCase();
        return;
      }
      case "locationNotes": {
        const raw = item.location?.notes;
        if (!isInventoryValuePopulated(raw)) return;
        populated[i] = 1;
        plainTexts[i] = raw!;
        lowerTexts[i] = raw!.toLowerCase();
        return;
      }
      case "createdAt":
      case "updatedAt": {
        const epoch = item[field];
        if (!isInventoryValuePopulated(epoch)) return;
        populated[i] = 1;
        dateEpochs[i] = epoch!;
        numbers[i] = epoch!;
        rawIsNumeric[i] = 1;
        const iso = new Date(epoch!).toISOString().slice(0, 10);
        plainTexts[i] = iso;
        lowerTexts[i] = iso;
        return;
      }
      case "freezeThawCount":
      case "reorderThresholdPercent": {
        const num = item[field];
        if (!isInventoryValuePopulated(num)) return;
        populated[i] = 1;
        numbers[i] = num!;
        rawIsNumeric[i] = 1;
        const text = String(num!);
        plainTexts[i] = text;
        lowerTexts[i] = text;
        return;
      }
      case "tags": {
        const tags = item.tags;
        if (!isInventoryValuePopulated(tags)) return;
        populated[i] = 1;
        const list = tags!.map((t) => t.trim().toLowerCase()).filter(Boolean);
        rawListLower[i] = list.length > 0 ? list : null;
        const plain = tags!.join(", ");
        plainTexts[i] = plain;
        lowerTexts[i] = plain.toLowerCase();
        return;
      }
      case "sequence": {
        const seq = readInventoryItemSequence(item, this.getFrontmatter(item));
        if (!isInventoryValuePopulated(seq)) return;
        populated[i] = 1;
        plainTexts[i] = seq;
        lowerTexts[i] = seq.toLowerCase();
        return;
      }
      case "storageTemp": {
        const raw = item.storageTemp;
        if (!isInventoryValuePopulated(raw)) return;
        populated[i] = 1;
        const trimmed = raw!.trim();
        plainTexts[i] = trimmed;
        lowerTexts[i] = trimmed.toLowerCase();
        const parsed = parseFilterQuantityTarget(trimmed, { allowBareCelsius: true });
        if (parsed?.kind === "temperature" || parsed?.kind === "number") {
          numbers[i] = parsed.value;
          rawIsNumeric[i] = 1;
          amountDims[i] = TEMPERATURE_AMOUNT_DIM;
          amountBaseValues[i] = parsed.value;
        }
        return;
      }
      case "amount":
      case "concentration":
      case "initialAmount":
      case "reorderThresholdAmount":
      case "reorderTargetAmount": {
        const raw = item[field];
        if (!isInventoryValuePopulated(raw)) return;
        populated[i] = 1;
        const trimmed = raw!.trim();
        plainTexts[i] = trimmed;
        lowerTexts[i] = trimmed.toLowerCase();
        const parsed = parseFilterQuantityTarget(trimmed);
        if (parsed?.kind === "quantity") {
          rawIsNumeric[i] = 1;
          amountDims[i] = parsed.dim;
          amountBaseValues[i] = parsed.baseValue;
          amountCountUnits[i] = parsed.countUnit;
        } else if (parsed?.kind === "number") {
          numbers[i] = parsed.value;
          rawIsNumeric[i] = 1;
        } else if (parsed?.kind === "temperature") {
          numbers[i] = parsed.value;
          rawIsNumeric[i] = 1;
          amountDims[i] = TEMPERATURE_AMOUNT_DIM;
          amountBaseValues[i] = parsed.value;
        }
        return;
      }
      case "expiry":
      case "receivedAt":
      case "openedAt": {
        const raw = item[field];
        if (!isInventoryValuePopulated(raw)) return;
        populated[i] = 1;
        const trimmed = raw!.trim();
        plainTexts[i] = trimmed;
        lowerTexts[i] = trimmed.toLowerCase();
        dateEpochs[i] = parseStrictInventoryDateEpoch(trimmed);
        return;
      }
      default: {
        const text = OPTIONAL_BUILTIN_KEY_SET.has(field)
          ? formatOptionalBuiltInValue(item, field as InventoryOptionalBuiltInColumnKey, null)
          : "";
        if (!isInventoryValuePopulated(text)) return;
        populated[i] = 1;
        const trimmed = text.trim();
        plainTexts[i] = trimmed;
        lowerTexts[i] = trimmed.toLowerCase();
      }
    }
  }
}

const defaultStoreCache = new WeakMap<InventoryIndexResult, InventoryPropertyStore>();
const customGetterStoreCache = new WeakMap<
  InventoryIndexResult,
  WeakMap<Function, InventoryPropertyStore>
>();

/** Obtain the WeakMap-cached lazy columnar store for an `InventoryIndexResult`. */
export function getInventoryPropertyStore(
  index: InventoryIndexResult,
  getFrontmatter?: (item: InventoryItem) => Readonly<Record<string, unknown>> | null | undefined,
): InventoryPropertyStore {
  if (!getFrontmatter) {
    let store = defaultStoreCache.get(index);
    if (!store) {
      store = new InventoryPropertyStore(index);
      defaultStoreCache.set(index, store);
    }
    return store;
  }
  let byGetter = customGetterStoreCache.get(index);
  if (!byGetter) {
    byGetter = new WeakMap();
    customGetterStoreCache.set(index, byGetter);
  }
  let store = byGetter.get(getFrontmatter);
  if (!store) {
    store = new InventoryPropertyStore(index, getFrontmatter);
    byGetter.set(getFrontmatter, store);
  }
  return store;
}

/** Standalone coverage helper delegating to a store's `computePropertyCoverage`. */
export function computePropertyCoverage(
  store: InventoryPropertyStore,
  field: InventoryFilterFieldId,
  rowIndices?: readonly number[],
): InventoryPropertyCoverage {
  return store.computePropertyCoverage(field, rowIndices);
}

// ────────────────────────────────────────────────────────────────────────────
// Single-pass schema + coverage discovery
// ────────────────────────────────────────────────────────────────────────────

interface FieldAccumulator {
  fieldId: InventoryFilterFieldId;
  key: string;
  label: string;
  group: InventorySchemaFieldSummary["group"];
  defaultType: InventoryPropertyValueType;
  populated: number;
  textCount: number;
  numberCount: number;
  quantityCount: number;
  dateCount: number;
  booleanCount: number;
  listCount: number;
  distinct: Map<string, number> | null;
  distinctOverflow: boolean;
  samplePreview: string;
}

function createAccumulator(
  fieldId: InventoryFilterFieldId,
  key: string,
  label: string,
  group: InventorySchemaFieldSummary["group"],
  defaultType: InventoryPropertyValueType = "text",
): FieldAccumulator {
  return {
    fieldId,
    key,
    label,
    group,
    defaultType,
    populated: 0,
    textCount: 0,
    numberCount: 0,
    quantityCount: 0,
    dateCount: 0,
    booleanCount: 0,
    listCount: 0,
    distinct: new Map<string, number>(),
    distinctOverflow: false,
    samplePreview: "",
  };
}

function recordDistinctValue(acc: FieldAccumulator, value: string): void {
  if (acc.distinctOverflow || !acc.distinct || !value) return;
  const existing = acc.distinct.get(value);
  if (existing !== undefined) {
    acc.distinct.set(value, existing + 1);
    return;
  }
  if (acc.distinct.size >= MAX_DISTINCT_VALUES) {
    acc.distinctOverflow = true;
    acc.distinct = null;
    return;
  }
  acc.distinct.set(value, 1);
}

function recordTypedString(
  acc: FieldAccumulator,
  raw: string,
  options: { allowBareCelsius?: boolean; forcedType?: InventoryPropertyValueType } = {},
): void {
  const trimmed = raw.trim();
  if (!trimmed) return;
  acc.populated++;

  let plain: string | undefined;
  const getPlain = (): string => {
    if (plain === undefined) {
      plain = trimmed.includes("[[") ? formatCustomPropertyValue(trimmed).plainText : trimmed;
    }
    return plain;
  };

  if (!acc.samplePreview) {
    acc.samplePreview = truncatePreview(getPlain(), MAX_SAMPLE_PREVIEW_LENGTH);
  }
  if (!acc.distinctOverflow && acc.distinct) {
    recordDistinctValue(acc, getPlain());
  }

  if (options.forcedType) {
    incrementTypeCount(acc, options.forcedType);
    return;
  }

  if (trimmed.length >= 10 && trimmed.charCodeAt(4) === 45 && trimmed.charCodeAt(7) === 45) {
    if (!Number.isNaN(parseStrictInventoryDateEpoch(trimmed))) {
      acc.dateCount++;
      return;
    }
  }
  if (startsWithNumericChar(trimmed)) {
    const parsed = parseFilterQuantityTarget(trimmed, { allowBareCelsius: options.allowBareCelsius });
    if (parsed) {
      if (parsed.kind === "number") {
        // Leading-zero codes ("00123") and scientific identifiers ("1E4") stay text.
        if (/^[+-]?0\d/.test(trimmed) || /[eE]/.test(trimmed)) {
          acc.textCount++;
        } else {
          acc.numberCount++;
        }
      } else {
        acc.quantityCount++;
      }
      return;
    }
  }
  acc.textCount++;
}

function recordUnknownValue(acc: FieldAccumulator, raw: unknown): void {
  if (!isInventoryValuePopulated(raw)) return;
  if (typeof raw === "string") {
    recordTypedString(acc, raw);
    return;
  }
  acc.populated++;
  if (typeof raw === "boolean") {
    acc.booleanCount++;
    const label = raw ? "Yes" : "No";
    if (!acc.samplePreview) acc.samplePreview = label;
    recordDistinctValue(acc, label);
    return;
  }
  if (typeof raw === "number") {
    acc.numberCount++;
    const text = String(raw);
    if (!acc.samplePreview) acc.samplePreview = truncatePreview(text, MAX_SAMPLE_PREVIEW_LENGTH);
    recordDistinctValue(acc, text);
    return;
  }
  if (raw instanceof Date) {
    acc.dateCount++;
    const text = raw.toISOString().slice(0, 10);
    if (!acc.samplePreview) acc.samplePreview = text;
    recordDistinctValue(acc, text);
    return;
  }
  if (Array.isArray(raw)) {
    acc.listCount++;
    if (!acc.samplePreview) {
      acc.samplePreview = truncatePreview(formatCustomPropertyValue(raw).plainText, MAX_SAMPLE_PREVIEW_LENGTH);
    }
    if (!acc.distinctOverflow && acc.distinct) {
      for (let i = 0; i < raw.length; i++) {
        const entry = raw[i];
        if (!isInventoryValuePopulated(entry)) continue;
        const entryText = typeof entry === "string"
          ? (entry.includes("[[") ? formatCustomPropertyValue(entry).plainText : entry.trim())
          : formatCustomPropertyValue(entry).plainText;
        recordDistinctValue(acc, entryText);
        if (acc.distinctOverflow) break;
      }
    }
    return;
  }
  acc.textCount++;
  if (!acc.samplePreview || (!acc.distinctOverflow && acc.distinct)) {
    const text = formatCustomPropertyValue(raw).plainText;
    if (!acc.samplePreview) acc.samplePreview = truncatePreview(text, MAX_SAMPLE_PREVIEW_LENGTH);
    recordDistinctValue(acc, text);
  }
}

function incrementTypeCount(acc: FieldAccumulator, valueType: InventoryPropertyValueType): void {
  switch (valueType) {
    case "date": acc.dateCount++; break;
    case "quantity": acc.quantityCount++; break;
    case "number": acc.numberCount++; break;
    case "boolean": acc.booleanCount++; break;
    case "list": acc.listCount++; break;
    case "text": acc.textCount++; break;
  }
}

function resolvePredominantType(acc: FieldAccumulator): InventoryPropertyValueType {
  if (acc.populated === 0) return acc.defaultType;
  const ranked: ReadonlyArray<[InventoryPropertyValueType, number]> = [
    ["date", acc.dateCount],
    ["quantity", acc.quantityCount],
    ["number", acc.numberCount],
    ["boolean", acc.booleanCount],
    ["list", acc.listCount],
    ["text", acc.textCount],
  ];
  let bestType: InventoryPropertyValueType = acc.defaultType;
  let bestCount = 0;
  for (let i = 0; i < ranked.length; i++) {
    if (ranked[i][1] > bestCount) {
      bestCount = ranked[i][1];
      bestType = ranked[i][0];
    }
  }
  return bestType;
}

function finalizeAccumulator(
  acc: FieldAccumulator,
  totalRows: number,
  collator: Intl.Collator,
): InventorySchemaFieldSummary {
  let distinctValues: string[] | undefined;
  let distinctCount = 0;
  if (!acc.distinctOverflow && acc.distinct) {
    distinctCount = acc.distinct.size;
    if (distinctCount > 0 && distinctCount <= MAX_DISTINCT_VALUES) {
      distinctValues = Array.from(acc.distinct.entries())
        .sort((a, b) => (b[1] - a[1]) || collator.compare(a[0], b[0]))
        .map(([val]) => val);
    }
  } else if (acc.distinctOverflow) {
    distinctCount = MAX_DISTINCT_VALUES + 1;
  }
  return {
    fieldId: acc.fieldId,
    key: acc.key,
    label: acc.label,
    group: acc.group,
    coverage: formatCoverage(acc.populated, totalRows),
    valueType: resolvePredominantType(acc),
    ...(distinctValues ? { distinctValues } : {}),
    distinctCount,
    samplePreview: acc.samplePreview,
  };
}

/**
 * Single fast pass computing coverage, predominant type, distinct values
 * (when <= 30), and sample previews for all built-in and readable custom
 * frontmatter properties in the requested scope.
 */
export function discoverInventorySchemaAndCoverage(
  index: InventoryIndexResult,
  getFrontmatter: (item: InventoryItem) => Readonly<Record<string, unknown>> | null | undefined = (item) =>
    getInventoryIndexFrontmatter(index, item.path),
  scopeKind: InventoryColumnScopeKey = "all",
  rowIndices?: readonly number[],
): InventorySchemaAndCoverageResult {
  const items = index.items;
  const builtInAccs: Record<string, FieldAccumulator> = {
    name: createAccumulator("name", "name", "Name", "default-builtin", "text"),
    kind: createAccumulator("kind", "kind", "Kind", "default-builtin", "text"),
    location: createAccumulator("location", "location", "Location", "default-builtin", "text"),
    status: createAccumulator("status", "status", "Status", "default-builtin", "text"),
    amount: createAccumulator("amount", "amount", "Amount", "default-builtin", "quantity"),
    expiry: createAccumulator("expiry", "expiry", "Expiry", "default-builtin", "date"),
    freezer: createAccumulator("freezer", "freezer", "Freezer", "location", "text"),
    shelf: createAccumulator("shelf", "shelf", "Shelf", "location", "text"),
    box: createAccumulator("box", "box", "Box", "location", "text"),
    well: createAccumulator("well", "well", "Well", "location", "text"),
    locationNotes: createAccumulator("locationNotes", "locationNotes", "Location notes", "location", "text"),
    id: createAccumulator("id", "id", "ID", "optional-builtin", "text"),
    plasmidPath: createAccumulator("plasmidPath", "plasmidPath", "Plasmid", "optional-builtin", "text"),
    sequence: createAccumulator("sequence", "sequence", "Sequence", "optional-builtin", "text"),
    barcode: createAccumulator("barcode", "barcode", "Barcode", "optional-builtin", "text"),
    vendor: createAccumulator("vendor", "vendor", "Vendor", "optional-builtin", "text"),
    catalog: createAccumulator("catalog", "catalog", "Catalog #", "optional-builtin", "text"),
    lot: createAccumulator("lot", "lot", "Lot", "optional-builtin", "text"),
    owner: createAccumulator("owner", "owner", "Owner", "optional-builtin", "text"),
    concentration: createAccumulator("concentration", "concentration", "Concentration", "optional-builtin", "quantity"),
    storageTemp: createAccumulator("storageTemp", "storageTemp", "Storage temp", "optional-builtin", "quantity"),
    biosafety: createAccumulator("biosafety", "biosafety", "Biosafety", "optional-builtin", "text"),
    receivedAt: createAccumulator("receivedAt", "receivedAt", "Received", "optional-builtin", "date"),
    openedAt: createAccumulator("openedAt", "openedAt", "Opened", "optional-builtin", "date"),
    freezeThawCount: createAccumulator("freezeThawCount", "freezeThawCount", "Freeze–thaw", "optional-builtin", "number"),
    derivativeOf: createAccumulator("derivativeOf", "derivativeOf", "Derived from", "optional-builtin", "text"),
    tags: createAccumulator("tags", "tags", "Tags", "optional-builtin", "list"),
    notes: createAccumulator("notes", "notes", "Notes", "optional-builtin", "text"),
    createdAt: createAccumulator("createdAt", "createdAt", "Created", "timestamp", "date"),
    updatedAt: createAccumulator("updatedAt", "updatedAt", "Updated", "timestamp", "date"),
  };

  const customAccs = new Map<string, FieldAccumulator>();
  const keyAllowedCache = new Map<string, boolean>();
  let totalRows = 0;

  const visitItem = (item: InventoryItem): void => {
    if (scopeKind !== "all" && item.kind !== scopeKind) return;
    totalRows++;

    const fm = getFrontmatter(item);

    if (item.name) recordTypedString(builtInAccs.name, item.name, { forcedType: "text" });
    if (item.kind) recordTypedString(builtInAccs.kind, item.kind, { forcedType: "text" });
    if (isInventoryValuePopulated(item.location)) {
      recordTypedString(builtInAccs.location, formatLocationPlain(item.location), { forcedType: "text" });
    }
    if (item.status) recordTypedString(builtInAccs.status, item.status, { forcedType: "text" });
    if (item.amount) recordTypedString(builtInAccs.amount, item.amount);
    if (item.expiry) recordTypedString(builtInAccs.expiry, item.expiry);

    const loc = item.location;
    if (loc) {
      if (loc.freezer) recordTypedString(builtInAccs.freezer, loc.freezer, { forcedType: "text" });
      if (loc.shelf) recordTypedString(builtInAccs.shelf, loc.shelf, { forcedType: "text" });
      if (loc.box) recordTypedString(builtInAccs.box, loc.box, { forcedType: "text" });
      if (loc.well) recordTypedString(builtInAccs.well, loc.well, { forcedType: "text" });
      if (loc.notes) recordTypedString(builtInAccs.locationNotes, loc.notes, { forcedType: "text" });
    }

    if (item.id) recordTypedString(builtInAccs.id, item.id, { forcedType: "text" });
    if (item.plasmidPath) recordTypedString(builtInAccs.plasmidPath, item.plasmidPath, { forcedType: "text" });
    const seq = readInventoryItemSequence(item, fm);
    if (seq) recordTypedString(builtInAccs.sequence, seq, { forcedType: "text" });
    if (item.barcode) recordTypedString(builtInAccs.barcode, item.barcode, { forcedType: "text" });
    if (item.vendor) recordTypedString(builtInAccs.vendor, item.vendor, { forcedType: "text" });
    if (item.catalog) recordTypedString(builtInAccs.catalog, item.catalog, { forcedType: "text" });
    if (item.lot) recordTypedString(builtInAccs.lot, item.lot, { forcedType: "text" });
    if (item.owner) recordTypedString(builtInAccs.owner, item.owner, { forcedType: "text" });
    if (item.concentration) recordTypedString(builtInAccs.concentration, item.concentration);
    if (item.storageTemp) recordTypedString(builtInAccs.storageTemp, item.storageTemp, { allowBareCelsius: true });
    if (item.biosafety) recordTypedString(builtInAccs.biosafety, item.biosafety, { forcedType: "text" });
    if (item.receivedAt) recordTypedString(builtInAccs.receivedAt, item.receivedAt);
    if (item.openedAt) recordTypedString(builtInAccs.openedAt, item.openedAt);
    if (typeof item.freezeThawCount === "number" && Number.isFinite(item.freezeThawCount)) {
      recordUnknownValue(builtInAccs.freezeThawCount, item.freezeThawCount);
    }
    if (item.derivativeOf) recordTypedString(builtInAccs.derivativeOf, item.derivativeOf, { forcedType: "text" });
    if (item.tags && item.tags.length > 0) recordUnknownValue(builtInAccs.tags, item.tags);
    if (item.notes) recordTypedString(builtInAccs.notes, item.notes, { forcedType: "text" });

    if (typeof item.createdAt === "number" && Number.isFinite(item.createdAt)) {
      recordTypedString(builtInAccs.createdAt, new Date(item.createdAt).toISOString().slice(0, 10), { forcedType: "date" });
    }
    if (typeof item.updatedAt === "number" && Number.isFinite(item.updatedAt)) {
      recordTypedString(builtInAccs.updatedAt, new Date(item.updatedAt).toISOString().slice(0, 10), { forcedType: "date" });
    }

    if (!fm || typeof fm !== "object" || Array.isArray(fm)) return;
    const keys = Object.keys(fm);
    for (let k = 0; k < keys.length; k++) {
      const key = keys[k];
      let allowed: boolean;
      if (key === "type" || key.toLowerCase() === "type") {
        allowed = isReadableCustomInventoryPropertyKey(key, fm);
      } else {
        const cached = keyAllowedCache.get(key);
        if (cached !== undefined) {
          allowed = cached;
        } else {
          allowed = isReadableCustomInventoryPropertyKey(key);
          keyAllowedCache.set(key, allowed);
        }
      }
      if (!allowed) continue;
      const val = fm[key];
      if (val === undefined) continue;
      let acc = customAccs.get(key);
      if (!acc) {
        acc = createAccumulator(`prop:${key}`, key, prettifyPropertyKey(key), "custom", "text");
        customAccs.set(key, acc);
      }
      if (!isInventoryValuePopulated(val)) continue;
      recordUnknownValue(acc, val);
    }
  };

  if (rowIndices) {
    for (let i = 0; i < rowIndices.length; i++) {
      const idx = rowIndices[i];
      if (idx >= 0 && idx < items.length) visitItem(items[idx]);
    }
  } else {
    for (let i = 0; i < items.length; i++) {
      visitItem(items[i]);
    }
  }

  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  const builtInFields = Object.values(builtInAccs).map((acc) => finalizeAccumulator(acc, totalRows, collator));
  const customFields = Array.from(customAccs.values())
    .map((acc) => finalizeAccumulator(acc, totalRows, collator))
    .sort((a, b) => (b.coverage.populated - a.coverage.populated) || collator.compare(a.key, b.key));

  const byFieldId = new Map<InventoryFilterFieldId, InventorySchemaFieldSummary>();
  for (const summary of builtInFields) byFieldId.set(summary.fieldId, summary);
  for (const summary of customFields) byFieldId.set(summary.fieldId, summary);

  return {
    scopeKind,
    totalRows,
    builtInFields,
    customFields,
    byFieldId,
  };
}
