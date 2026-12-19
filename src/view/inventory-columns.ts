/**
 * inventory-columns.ts — Pure per-kind column configuration, frontmatter
 * discovery, cell formatting, and sorting for the Inventory table.
 *
 * Pure module: zero Obsidian or DOM imports. Shared by the Inventory table,
 * the Table Columns configuration dialog, CSV export, and unit tests.
 */

import {
  inventoryAmountSortKey,
  isReadableCustomInventoryPropertyKey,
  parseInventoryAmount,
  type InventoryItem,
  type InventoryItemKind,
  type InventoryLocation,
  type InventoryStatus,
} from "../notebook-inventory";
import { neutralizeSpreadsheetFormula } from "../plasmid/feature-table-csv";

// ────────────────────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────────────────────

export type InventoryColumnScopeKey = "all" | InventoryItemKind;

export type InventoryDefaultToggleableColumnKey =
  | "kind"
  | "location"
  | "status"
  | "amount"
  | "expiry";

export type InventoryOptionalBuiltInColumnKey =
  | "id"
  | "plasmidPath"
  | "sequence"
  | "barcode"
  | "vendor"
  | "catalog"
  | "lot"
  | "owner"
  | "concentration"
  | "storageTemp"
  | "biosafety"
  | "receivedAt"
  | "openedAt"
  | "freezeThawCount"
  | "derivativeOf"
  | "tags"
  | "notes";

export type InventoryBuiltInColumnKey =
  | InventoryDefaultToggleableColumnKey
  | InventoryOptionalBuiltInColumnKey;

export type InventoryTableSortKey =
  | "name"
  | InventoryBuiltInColumnKey
  | `prop:${string}`;

export type InventoryColumnId = "name" | Exclude<InventoryTableSortKey, "name">;

export interface InventoryKindColumnConfig {
  /** Default toggleable columns hidden in this scope. */
  hiddenBuiltIns?: InventoryDefaultToggleableColumnKey[];
  /** Optional built-in fields shown in this scope. */
  visibleOptionalBuiltIns?: InventoryOptionalBuiltInColumnKey[];
  /** Custom frontmatter property keys shown in this scope. */
  visibleCustomKeys?: string[];
  /** Optional display-header overrides keyed by `"name"`, built-in key, or `prop:<key>`. */
  customLabels?: Record<string, string>;
  /** Explicit order of visible configurable columns (`<builtInKey>` or `prop:<key>`). */
  columnOrder?: string[];
  /** Per-column width overrides in pixels, keyed by `"name"`, built-in key, or `prop:<key>`. */
  columnWidths?: Record<string, number>;
  /** Left-pinned columns (`"name"` or visible configurable column ids), max 4. */
  pinnedColumns?: InventoryColumnId[];
}

export type InventoryColumnsByKind = Partial<Record<InventoryColumnScopeKey, InventoryKindColumnConfig>>;

export interface ResolvedInventoryNameColumn {
  id: "name";
  key: "name";
  defaultLabel: "Name";
  label: string;
  colClass: "molbio-inventory-col-name";
  widthPx: number;
  defaultWidthPx: number;
  pinnedLeft: boolean;
  stickyLeftPx: number | null;
  isLastPinnedLeft: boolean;
}

export interface ResolvedInventoryColumn {
  /** Canonical column identifier used for sorting, ordering, and label overrides. */
  id: Exclude<InventoryTableSortKey, "name">;
  kind: "default-builtin" | "optional-builtin" | "custom";
  /** Built-in field key or raw frontmatter property name. */
  key: string;
  /** Default header text before any custom label override. */
  defaultLabel: string;
  /** Effective header text displayed in the table header. */
  label: string;
  /** Semantic CSS class attached to the column's `<th>` and `<td>` elements. */
  colClass: string;
  /** Effective width in pixels (applying any custom width override). */
  widthPx: number;
  /** Default width in pixels before any width override. */
  defaultWidthPx: number;
  /** Whether this column is pinned to the left edge during horizontal scrolling. */
  pinnedLeft: boolean;
  /** Cumulative sticky `left` offset in pixels when pinned, or `null` when unpinned. */
  stickyLeftPx: number | null;
  /** True on the rightmost left-pinned column so a visual divider can be drawn. */
  isLastPinnedLeft: boolean;
  /** Whether the column renders in a monospace font. */
  monospace?: boolean;
}

export interface DiscoveredInventoryProperty {
  key: string;
  defaultLabel: string;
  count: number;
  samplePreview: string;
}

export type CustomCellToken =
  | { type: "text"; text: string }
  | { type: "link"; target: string; display: string };

export interface FormattedCustomCell {
  tokens: CustomCellToken[];
  plainText: string;
  numericValue: number | null;
}

export interface InventoryTableSortContext {
  formatKind?: (kind: InventoryItemKind) => string;
  formatStatus?: (status: InventoryStatus) => string;
  formatLocation?: (location: InventoryLocation | undefined) => string;
}

export interface BuiltInColumnSpec<K extends InventoryBuiltInColumnKey = InventoryBuiltInColumnKey> {
  key: K;
  defaultLabel: string;
  colClass: string;
  widthPx: number;
  monospace?: boolean;
}

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

export const INVENTORY_COLUMN_SCOPES: ReadonlyArray<InventoryColumnScopeKey> = [
  "all",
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

export const DEFAULT_TOGGLEABLE_COLUMNS: ReadonlyArray<BuiltInColumnSpec<InventoryDefaultToggleableColumnKey>> = [
  { key: "kind", defaultLabel: "Kind", colClass: "molbio-inventory-col-kind", widthPx: 100 },
  { key: "location", defaultLabel: "Location", colClass: "molbio-inventory-col-location", widthPx: 150 },
  { key: "status", defaultLabel: "Status", colClass: "molbio-inventory-col-status", widthPx: 104 },
  { key: "amount", defaultLabel: "Amount", colClass: "molbio-inventory-col-amount", widthPx: 92 },
  { key: "expiry", defaultLabel: "Expiry", colClass: "molbio-inventory-col-expiry", widthPx: 100 },
];

export const OPTIONAL_BUILTIN_COLUMNS: ReadonlyArray<BuiltInColumnSpec<InventoryOptionalBuiltInColumnKey>> = [
  { key: "id", defaultLabel: "ID", colClass: "molbio-inventory-col-extra", widthPx: 120, monospace: true },
  { key: "plasmidPath", defaultLabel: "Plasmid", colClass: "molbio-inventory-col-extra", widthPx: 150 },
  { key: "sequence", defaultLabel: "Sequence", colClass: "molbio-inventory-col-extra", widthPx: 176, monospace: true },
  { key: "barcode", defaultLabel: "Barcode", colClass: "molbio-inventory-col-extra", widthPx: 120, monospace: true },
  { key: "vendor", defaultLabel: "Vendor", colClass: "molbio-inventory-col-extra", widthPx: 120 },
  { key: "catalog", defaultLabel: "Catalog #", colClass: "molbio-inventory-col-extra", widthPx: 112, monospace: true },
  { key: "lot", defaultLabel: "Lot", colClass: "molbio-inventory-col-extra", widthPx: 112, monospace: true },
  { key: "owner", defaultLabel: "Owner", colClass: "molbio-inventory-col-extra", widthPx: 112 },
  { key: "concentration", defaultLabel: "Concentration", colClass: "molbio-inventory-col-extra", widthPx: 120 },
  { key: "storageTemp", defaultLabel: "Storage temp", colClass: "molbio-inventory-col-extra", widthPx: 112 },
  { key: "biosafety", defaultLabel: "Biosafety", colClass: "molbio-inventory-col-extra", widthPx: 100 },
  { key: "receivedAt", defaultLabel: "Received", colClass: "molbio-inventory-col-extra", widthPx: 106 },
  { key: "openedAt", defaultLabel: "Opened", colClass: "molbio-inventory-col-extra", widthPx: 106 },
  { key: "freezeThawCount", defaultLabel: "Freeze–thaw", colClass: "molbio-inventory-col-extra", widthPx: 104 },
  { key: "derivativeOf", defaultLabel: "Derived from", colClass: "molbio-inventory-col-extra", widthPx: 132, monospace: true },
  { key: "tags", defaultLabel: "Tags", colClass: "molbio-inventory-col-extra", widthPx: 140 },
  { key: "notes", defaultLabel: "Notes", colClass: "molbio-inventory-col-extra", widthPx: 180 },
];

export const MIN_INVENTORY_COLUMN_WIDTH_PX = 64;
export const MAX_INVENTORY_COLUMN_WIDTH_PX = 640;
export const MAX_PINNED_INVENTORY_COLUMNS = 4;
export const DEFAULT_NAME_COLUMN_WIDTH_PX = 220;

const COLUMN_MIN_WIDTH_PX: Readonly<Record<string, number>> = {
  name: 120,
  location: 110,
  sequence: 110,
  status: 96,
  expiry: 96,
  amount: 84,
  kind: 84,
};
const DEFAULT_COLUMN_MIN_WIDTH_PX = 76;

/** Return the minimum readable width in pixels for an inventory column. */
export function getInventoryColumnMinWidthPx(colId: string): number {
  if (typeof colId === "string" && Object.hasOwn(COLUMN_MIN_WIDTH_PX, colId)) {
    return COLUMN_MIN_WIDTH_PX[colId];
  }
  return DEFAULT_COLUMN_MIN_WIDTH_PX;
}

const SCOPE_SET: ReadonlySet<string> = new Set(INVENTORY_COLUMN_SCOPES);
const DEFAULT_BUILTIN_MAP = new Map<InventoryDefaultToggleableColumnKey, BuiltInColumnSpec<InventoryDefaultToggleableColumnKey>>(
  DEFAULT_TOGGLEABLE_COLUMNS.map((spec) => [spec.key, spec]),
);
const OPTIONAL_BUILTIN_MAP = new Map<InventoryOptionalBuiltInColumnKey, BuiltInColumnSpec<InventoryOptionalBuiltInColumnKey>>(
  OPTIONAL_BUILTIN_COLUMNS.map((spec) => [spec.key, spec]),
);
const PROTOTYPE_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

const MAX_CUSTOM_LABEL_LENGTH = 60;
const MAX_ARRAY_DISPLAY_ITEMS = 8;
const MAX_OBJECT_PREVIEW_LENGTH = 120;
const MAX_SAMPLE_PREVIEW_LENGTH = 48;
const MAX_POPULATED_CHECK_DEPTH = 8;
const CUSTOM_COLUMN_WIDTH_PX = 140;
const FIXED_ICON_AND_ACTIONS_WIDTH_PX = 32 + 140; // icon + actions
const WIKILINK_RE = /\[\[([^\[\]\r\n]+)\]\]/g;
const UNSAFE_URI_SCHEME_RE = /^(?:javascript|data|vbscript)\s*:/i;
const NUMERIC_STRING_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;

// ────────────────────────────────────────────────────────────────────────────
// Pure guards & helpers
// ────────────────────────────────────────────────────────────────────────────

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSafeKey(key: string): boolean {
  return key.length > 0 && !PROTOTYPE_KEYS.has(key);
}

function isCustomColumnId(id: string): id is `prop:${string}` {
  return id.startsWith("prop:") && isSafeKey(id.slice(5));
}

function ownProp(obj: Readonly<Record<string, unknown>>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

function defaultColumnOrderFor(
  hiddenBuiltIns: readonly InventoryDefaultToggleableColumnKey[],
  visibleOptionalBuiltIns: readonly InventoryOptionalBuiltInColumnKey[],
  visibleCustomKeys: readonly string[],
): string[] {
  const hiddenSet = new Set(hiddenBuiltIns);
  const out: string[] = [];
  for (const spec of DEFAULT_TOGGLEABLE_COLUMNS) {
    if (!hiddenSet.has(spec.key)) out.push(spec.key);
  }
  for (const key of visibleOptionalBuiltIns) out.push(key);
  for (const key of visibleCustomKeys) out.push(`prop:${key}`);
  return out;
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function defaultLabelForId(id: string): string {
  if (id === "name") return "Name";
  const defaultSpec = DEFAULT_BUILTIN_MAP.get(id as InventoryDefaultToggleableColumnKey);
  if (defaultSpec) return defaultSpec.defaultLabel;
  const optionalSpec = OPTIONAL_BUILTIN_MAP.get(id as InventoryOptionalBuiltInColumnKey);
  if (optionalSpec) return optionalSpec.defaultLabel;
  if (isCustomColumnId(id)) return prettifyPropertyKey(id.slice(5));
  return id;
}

function defaultWidthForId(id: string): number | null {
  if (id === "name") return DEFAULT_NAME_COLUMN_WIDTH_PX;
  const defaultSpec = DEFAULT_BUILTIN_MAP.get(id as InventoryDefaultToggleableColumnKey);
  if (defaultSpec) return defaultSpec.widthPx;
  const optionalSpec = OPTIONAL_BUILTIN_MAP.get(id as InventoryOptionalBuiltInColumnKey);
  if (optionalSpec) return optionalSpec.widthPx;
  if (isCustomColumnId(id)) return CUSTOM_COLUMN_WIDTH_PX;
  return null;
}

function resolveAllowedColumnId(rawKey: string, visibleIdSet: ReadonlySet<string>): InventoryColumnId | null {
  if (!isSafeKey(rawKey)) return null;
  if (rawKey === "name") return "name";
  if (visibleIdSet.has(rawKey)) return rawKey as InventoryColumnId;
  if (!rawKey.startsWith("prop:") && visibleIdSet.has(`prop:${rawKey}`)) {
    return `prop:${rawKey}` as InventoryColumnId;
  }
  return null;
}

function resolveValidColumnId(rawKey: string, visibleIdSet: ReadonlySet<string>): InventoryColumnId | null {
  if (!isSafeKey(rawKey)) return null;
  if (rawKey === "name") return "name";
  if (DEFAULT_BUILTIN_MAP.has(rawKey as InventoryDefaultToggleableColumnKey)) {
    return rawKey as InventoryColumnId;
  }
  if (OPTIONAL_BUILTIN_MAP.has(rawKey as InventoryOptionalBuiltInColumnKey)) {
    return rawKey as InventoryColumnId;
  }
  if (rawKey.startsWith("prop:")) {
    const propKey = rawKey.slice(5);
    if (propKey.length > 0 && propKey === propKey.trim() && isReadableCustomInventoryPropertyKey(propKey)) {
      return rawKey as InventoryColumnId;
    }
    return null;
  }
  if (visibleIdSet.has(`prop:${rawKey}`)) {
    return `prop:${rawKey}` as InventoryColumnId;
  }
  return null;
}

function clampColumnWidthPx(raw: number, colId?: string): number {
  const minPx = Math.max(
    MIN_INVENTORY_COLUMN_WIDTH_PX,
    colId ? getInventoryColumnMinWidthPx(colId) : MIN_INVENTORY_COLUMN_WIDTH_PX,
  );
  return Math.round(
    Math.min(MAX_INVENTORY_COLUMN_WIDTH_PX, Math.max(minPx, raw)),
  );
}

// ────────────────────────────────────────────────────────────────────────────
// Sanitization & column resolution
// ────────────────────────────────────────────────────────────────────────────

/** Validate and normalize one scope's column configuration, or null if default. */
export function sanitizeInventoryKindColumnConfig(raw: unknown): InventoryKindColumnConfig | null {
  return sanitizeKindColumnConfig(raw);
}

function sanitizeKindColumnConfig(raw: unknown): InventoryKindColumnConfig | null {
  if (!isPlainRecord(raw)) return null;

  const hiddenBuiltIns: InventoryDefaultToggleableColumnKey[] = [];
  const hiddenSeen = new Set<string>();
  if (Array.isArray(raw.hiddenBuiltIns)) {
    for (const entry of raw.hiddenBuiltIns) {
      if (typeof entry !== "string" || hiddenSeen.has(entry)) continue;
      if (!DEFAULT_BUILTIN_MAP.has(entry as InventoryDefaultToggleableColumnKey)) continue;
      hiddenSeen.add(entry);
      hiddenBuiltIns.push(entry as InventoryDefaultToggleableColumnKey);
    }
  }
  // Keep hiddenBuiltIns in canonical order so default-equivalence checks are deterministic.
  const canonicalHidden = DEFAULT_TOGGLEABLE_COLUMNS
    .map((spec) => spec.key)
    .filter((key) => hiddenSeen.has(key));

  const visibleOptionalBuiltIns: InventoryOptionalBuiltInColumnKey[] = [];
  const optionalSeen = new Set<string>();
  if (Array.isArray(raw.visibleOptionalBuiltIns)) {
    for (const entry of raw.visibleOptionalBuiltIns) {
      if (typeof entry !== "string" || optionalSeen.has(entry)) continue;
      if (!OPTIONAL_BUILTIN_MAP.has(entry as InventoryOptionalBuiltInColumnKey)) continue;
      optionalSeen.add(entry);
      visibleOptionalBuiltIns.push(entry as InventoryOptionalBuiltInColumnKey);
    }
  }

  const visibleCustomKeys: string[] = [];
  const customSeen = new Set<string>();
  if (Array.isArray(raw.visibleCustomKeys)) {
    for (const entry of raw.visibleCustomKeys) {
      if (typeof entry !== "string") continue;
      const key = entry.trim();
      if (!isReadableCustomInventoryPropertyKey(key) || customSeen.has(key)) continue;
      customSeen.add(key);
      visibleCustomKeys.push(key);
    }
  }

  const naturalOrder = defaultColumnOrderFor(canonicalHidden, visibleOptionalBuiltIns, visibleCustomKeys);
  const visibleIdSet = new Set(naturalOrder);

  let columnOrder: string[] | undefined;
  if (Array.isArray(raw.columnOrder)) {
    const ordered: string[] = [];
    const orderSeen = new Set<string>();
    for (const entry of raw.columnOrder) {
      if (typeof entry !== "string") continue;
      const canonicalId = resolveValidColumnId(entry, visibleIdSet);
      if (!canonicalId || canonicalId === "name" || orderSeen.has(canonicalId)) continue;
      orderSeen.add(canonicalId);
      ordered.push(canonicalId);
    }
    for (const id of naturalOrder) {
      if (!orderSeen.has(id)) ordered.push(id);
    }
    if (ordered.length > 0 && !arraysEqual(ordered, naturalOrder)) {
      columnOrder = ordered;
    }
  }

  const customLabels: Record<string, string> = {};
  if (isPlainRecord(raw.customLabels)) {
    for (const [rawKey, rawVal] of Object.entries(raw.customLabels)) {
      if (typeof rawVal !== "string") continue;
      const trimmed = rawVal.trim().slice(0, MAX_CUSTOM_LABEL_LENGTH).trim();
      if (!trimmed) continue;
      const canonicalId = resolveValidColumnId(rawKey, visibleIdSet);
      if (!canonicalId) continue;
      if (trimmed === defaultLabelForId(canonicalId)) continue;
      Object.defineProperty(customLabels, canonicalId, {
        value: trimmed,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }

  const columnWidths: Record<string, number> = {};
  if (isPlainRecord(raw.columnWidths)) {
    for (const [rawKey, rawVal] of Object.entries(raw.columnWidths)) {
      if (typeof rawVal !== "number" || !Number.isFinite(rawVal)) continue;
      const canonicalId = resolveValidColumnId(rawKey, visibleIdSet);
      if (!canonicalId) continue;
      const clamped = clampColumnWidthPx(rawVal, canonicalId);
      if (clamped === defaultWidthForId(canonicalId)) continue;
      Object.defineProperty(columnWidths, canonicalId, {
        value: clamped,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }

  const pinnedColumns: InventoryColumnId[] = [];
  const pinnedSeen = new Set<string>();
  if (Array.isArray(raw.pinnedColumns)) {
    for (const entry of raw.pinnedColumns) {
      if (typeof entry !== "string") continue;
      const canonicalId = resolveAllowedColumnId(entry, visibleIdSet);
      if (!canonicalId || pinnedSeen.has(canonicalId)) continue;
      pinnedSeen.add(canonicalId);
      pinnedColumns.push(canonicalId);
      if (pinnedColumns.length >= MAX_PINNED_INVENTORY_COLUMNS) break;
    }
  }

  const hasHidden = canonicalHidden.length > 0;
  const hasOptional = visibleOptionalBuiltIns.length > 0;
  const hasCustom = visibleCustomKeys.length > 0;
  const hasLabels = Object.keys(customLabels).length > 0;
  const hasOrder = columnOrder !== undefined;
  const hasWidths = Object.keys(columnWidths).length > 0;
  const hasPinned = pinnedColumns.length > 0;

  if (!hasHidden && !hasOptional && !hasCustom && !hasLabels && !hasOrder && !hasWidths && !hasPinned) {
    return null;
  }

  const result: InventoryKindColumnConfig = {};
  if (hasHidden) result.hiddenBuiltIns = canonicalHidden;
  if (hasOptional) result.visibleOptionalBuiltIns = visibleOptionalBuiltIns;
  if (hasCustom) result.visibleCustomKeys = visibleCustomKeys;
  if (hasLabels) result.customLabels = customLabels;
  if (hasOrder) result.columnOrder = columnOrder;
  if (hasWidths) result.columnWidths = columnWidths;
  if (hasPinned) result.pinnedColumns = pinnedColumns;
  return result;
}

/**
 * Validate and normalize persisted per-kind column settings.
 * Rejects non-plain inputs, unknown scopes, privacy/managed keys, and
 * prototype-pollution keys, deduplicates lists, caps labels at 60 characters,
 * clamps column widths, caps pinned columns, and drops default scopes.
 */
export function sanitizeInventoryColumnsByKind(raw: unknown): InventoryColumnsByKind {
  if (!isPlainRecord(raw)) return {};
  const out: InventoryColumnsByKind = {};
  for (const [scope, value] of Object.entries(raw)) {
    if (!isSafeKey(scope) || !SCOPE_SET.has(scope)) continue;
    const sanitized = sanitizeKindColumnConfig(value);
    if (sanitized) {
      out[scope as InventoryColumnScopeKey] = sanitized;
    }
  }
  return out;
}

/** True when a scope config differs from the default five-column layout. */
export function isColumnConfigCustomized(config: InventoryKindColumnConfig | undefined): boolean {
  if (!config) return false;
  return sanitizeKindColumnConfig(config) !== null;
}

/**
 * True only when table layout requires explicit pixel column sizing (hidden
 * defaults, added optional/custom columns, explicit widths, or pinned columns).
 * Label-only or order-only overrides keep the fluid default layout.
 */
export function hasExplicitColumnLayoutSizing(
  config: InventoryKindColumnConfig | undefined,
): boolean {
  const sanitized = config ? sanitizeKindColumnConfig(config) : null;
  if (!sanitized) return false;
  const visibleIds = new Set<string>([
    "name",
    ...defaultColumnOrderFor(
      sanitized.hiddenBuiltIns ?? [],
      sanitized.visibleOptionalBuiltIns ?? [],
      sanitized.visibleCustomKeys ?? [],
    ),
  ]);
  const hasVisibleWidths = sanitized.columnWidths
    ? Object.keys(sanitized.columnWidths).some((id) => visibleIds.has(id))
    : false;
  return Boolean(
    (sanitized.hiddenBuiltIns && sanitized.hiddenBuiltIns.length > 0)
    || (sanitized.visibleOptionalBuiltIns && sanitized.visibleOptionalBuiltIns.length > 0)
    || (sanitized.visibleCustomKeys && sanitized.visibleCustomKeys.length > 0)
    || hasVisibleWidths
    || (sanitized.pinnedColumns && sanitized.pinnedColumns.length > 0),
  );
}

function buildResolvedColumnsLayout(config: InventoryKindColumnConfig | undefined): {
  nameColumn: ResolvedInventoryNameColumn;
  columns: ResolvedInventoryColumn[];
} {
  const sanitized = config ? sanitizeKindColumnConfig(config) : null;
  const hiddenSet = new Set<string>(sanitized?.hiddenBuiltIns ?? []);
  const labels = sanitized?.customLabels ?? {};
  const widths = sanitized?.columnWidths ?? {};
  const pinnedSet = new Set<string>(sanitized?.pinnedColumns ?? []);

  const nameOverride = ownProp(labels, "name");
  const nameLabel = typeof nameOverride === "string" && nameOverride.trim() ? nameOverride.trim() : "Name";
  const nameWidthOverride = ownProp(widths, "name");
  const nameWidthPx = typeof nameWidthOverride === "number" ? nameWidthOverride : DEFAULT_NAME_COLUMN_WIDTH_PX;
  const namePinned = pinnedSet.has("name");

  const byId = new Map<string, ResolvedInventoryColumn>();

  for (const spec of DEFAULT_TOGGLEABLE_COLUMNS) {
    if (hiddenSet.has(spec.key)) continue;
    const override = ownProp(labels, spec.key);
    const label = typeof override === "string" && override.trim() ? override.trim() : spec.defaultLabel;
    const widthOverride = ownProp(widths, spec.key);
    const widthPx = typeof widthOverride === "number" ? widthOverride : spec.widthPx;
    byId.set(spec.key, {
      id: spec.key,
      kind: "default-builtin",
      key: spec.key,
      defaultLabel: spec.defaultLabel,
      label,
      colClass: spec.colClass,
      widthPx,
      defaultWidthPx: spec.widthPx,
      pinnedLeft: pinnedSet.has(spec.key),
      stickyLeftPx: null,
      isLastPinnedLeft: false,
      ...(spec.monospace ? { monospace: true } : {}),
    });
  }

  for (const key of sanitized?.visibleOptionalBuiltIns ?? []) {
    const spec = OPTIONAL_BUILTIN_MAP.get(key);
    if (!spec) continue;
    const override = ownProp(labels, spec.key);
    const label = typeof override === "string" && override.trim() ? override.trim() : spec.defaultLabel;
    const widthOverride = ownProp(widths, spec.key);
    const widthPx = typeof widthOverride === "number" ? widthOverride : spec.widthPx;
    byId.set(spec.key, {
      id: spec.key,
      kind: "optional-builtin",
      key: spec.key,
      defaultLabel: spec.defaultLabel,
      label,
      colClass: spec.colClass,
      widthPx,
      defaultWidthPx: spec.widthPx,
      pinnedLeft: pinnedSet.has(spec.key),
      stickyLeftPx: null,
      isLastPinnedLeft: false,
      ...(spec.monospace ? { monospace: true } : {}),
    });
  }

  for (const rawKey of sanitized?.visibleCustomKeys ?? []) {
    const id = `prop:${rawKey}` as const;
    const defaultLabel = prettifyPropertyKey(rawKey);
    const override = ownProp(labels, id);
    const label = typeof override === "string" && override.trim() ? override.trim() : defaultLabel;
    const widthOverride = ownProp(widths, id);
    const widthPx = typeof widthOverride === "number" ? widthOverride : CUSTOM_COLUMN_WIDTH_PX;
    byId.set(id, {
      id,
      kind: "custom",
      key: rawKey,
      defaultLabel,
      label,
      colClass: "molbio-inventory-col-custom",
      widthPx,
      defaultWidthPx: CUSTOM_COLUMN_WIDTH_PX,
      pinnedLeft: pinnedSet.has(id),
      stickyLeftPx: null,
      isLastPinnedLeft: false,
    });
  }

  const order = sanitized?.columnOrder ?? Array.from(byId.keys());
  const ordered: ResolvedInventoryColumn[] = [];
  const emitted = new Set<string>();
  for (const id of order) {
    const col = byId.get(id);
    if (!col || emitted.has(id)) continue;
    emitted.add(id);
    ordered.push(col);
  }
  for (const [id, col] of byId) {
    if (!emitted.has(id)) ordered.push(col);
  }

  // Place pinned data columns contiguously right after Name in visual order.
  const pinnedDataCols: ResolvedInventoryColumn[] = [];
  const unpinnedDataCols: ResolvedInventoryColumn[] = [];
  for (const col of ordered) {
    if (col.pinnedLeft) pinnedDataCols.push(col);
    else unpinnedDataCols.push(col);
  }

  let stickyCursorPx = 0;
  const nameColumn: ResolvedInventoryNameColumn = {
    id: "name",
    key: "name",
    defaultLabel: "Name",
    label: nameLabel,
    colClass: "molbio-inventory-col-name",
    widthPx: nameWidthPx,
    defaultWidthPx: DEFAULT_NAME_COLUMN_WIDTH_PX,
    pinnedLeft: namePinned,
    stickyLeftPx: namePinned ? 0 : null,
    isLastPinnedLeft: namePinned && pinnedDataCols.length === 0,
  };
  if (namePinned) {
    stickyCursorPx += nameWidthPx;
  }

  for (let i = 0; i < pinnedDataCols.length; i++) {
    const col = pinnedDataCols[i];
    col.stickyLeftPx = stickyCursorPx;
    col.isLastPinnedLeft = i === pinnedDataCols.length - 1;
    stickyCursorPx += col.widthPx;
  }

  return {
    nameColumn,
    columns: pinnedDataCols.length > 0 ? [...pinnedDataCols, ...unpinnedDataCols] : ordered,
  };
}

/** Resolve the fixed Name column with effective label, width, and pin state. */
export function resolveInventoryNameColumn(
  config: InventoryKindColumnConfig | undefined,
): ResolvedInventoryNameColumn {
  return buildResolvedColumnsLayout(config).nameColumn;
}

/**
 * Resolve the ordered list of configurable columns rendered between fixed
 * Icon + Name and fixed Actions. Returns the exact 5 default columns when
 * `config` is absent or equivalent to default.
 */
export function resolveInventoryColumns(
  config: InventoryKindColumnConfig | undefined,
): ResolvedInventoryColumn[] {
  return buildResolvedColumnsLayout(config).columns;
}

/** True when any optional built-in or custom property column is visible. */
export function hasExtraInventoryColumns(columns: readonly ResolvedInventoryColumn[]): boolean {
  return columns.some((col) => col.kind !== "default-builtin");
}

/** Compute the minimum table width in pixels for explicit column layouts. */
export function computeCustomTableMinWidthPx(
  columns: readonly ResolvedInventoryColumn[],
  nameWidthOrConfig?: number | InventoryKindColumnConfig,
): number {
  const nameWidthPx = typeof nameWidthOrConfig === "number" && Number.isFinite(nameWidthOrConfig)
    ? clampColumnWidthPx(nameWidthOrConfig, "name")
    : nameWidthOrConfig && typeof nameWidthOrConfig === "object"
      ? resolveInventoryNameColumn(nameWidthOrConfig).widthPx
      : DEFAULT_NAME_COLUMN_WIDTH_PX;
  let width = FIXED_ICON_AND_ACTIONS_WIDTH_PX + nameWidthPx;
  for (const col of columns) {
    width += col.widthPx;
  }
  return width;
}

// ────────────────────────────────────────────────────────────────────────────
// Property naming & built-in field formatting
// ────────────────────────────────────────────────────────────────────────────

/** Convert a camelCase, snake_case, or kebab-case frontmatter key into a readable header. */
export function prettifyPropertyKey(key: string): string {
  const spaced = key
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!spaced) return "";
  const words = spaced.split(" ");
  return words
    .map((word, index) => {
      if (word.length >= 2 && /^[A-Z0-9]+$/.test(word) && /[A-Z]/.test(word)) {
        return word;
      }
      const lower = word.toLowerCase();
      return index === 0 ? lower.charAt(0).toUpperCase() + lower.slice(1) : lower;
    })
    .join(" ");
}

/** Read an item's sequence from the parsed item or frontmatter aliases. */
export function readInventoryItemSequence(
  item: InventoryItem,
  frontmatter?: Readonly<Record<string, unknown>> | null,
): string {
  if (typeof item.sequence === "string" && item.sequence.trim()) {
    return item.sequence.trim();
  }
  if (frontmatter) {
    for (const key of ["sequence", "oligo-sequence"] as const) {
      const raw = ownProp(frontmatter, key);
      if (typeof raw === "string" && raw.trim()) return raw.trim();
    }
  }
  return "";
}

/** Extract a concise display name from a stored plasmid vault path. */
export function formatPlasmidPathDisplay(plasmidPath: string | undefined): string {
  const trimmed = plasmidPath?.trim() ?? "";
  if (!trimmed) return "";
  const leaf = trimmed.split("/").pop() ?? trimmed;
  return leaf.replace(/\.md$/i, "") || trimmed;
}

/** Read the plain-text representation of an optional built-in field. */
export function formatOptionalBuiltInValue(
  item: InventoryItem,
  key: InventoryOptionalBuiltInColumnKey,
  frontmatter?: Readonly<Record<string, unknown>> | null,
): string {
  switch (key) {
    case "id":
      return item.id ?? "";
    case "plasmidPath":
      return formatPlasmidPathDisplay(item.plasmidPath);
    case "sequence":
      return readInventoryItemSequence(item, frontmatter);
    case "barcode":
      return item.barcode ?? "";
    case "vendor":
      return item.vendor ?? "";
    case "catalog":
      return item.catalog ?? "";
    case "lot":
      return item.lot ?? "";
    case "owner":
      return item.owner ?? "";
    case "concentration":
      return item.concentration ?? "";
    case "storageTemp":
      return item.storageTemp ?? "";
    case "biosafety":
      return item.biosafety ?? "";
    case "receivedAt":
      return item.receivedAt ?? "";
    case "openedAt":
      return item.openedAt ?? "";
    case "freezeThawCount":
      return typeof item.freezeThawCount === "number" && Number.isFinite(item.freezeThawCount)
        ? String(item.freezeThawCount)
        : "";
    case "derivativeOf":
      return item.derivativeOf ?? "";
    case "tags":
      return (item.tags ?? []).join(", ");
    case "notes":
      return item.notes ?? "";
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Discovery
// ────────────────────────────────────────────────────────────────────────────

function isExcludedCustomPropertyKey(
  key: string,
  fm: Readonly<Record<string, unknown>>,
): boolean {
  return !isReadableCustomInventoryPropertyKey(key, fm);
}

/**
 * Canonical emptiness predicate shared across discovery, coverage, and filters.
 * Treats `0` and `false` as populated while rejecting nullish values,
 * whitespace-only strings, non-finite numbers, invalid Dates, and empty or
 * recursively empty containers (with bounded depth and cycle detection).
 */
export function isInventoryValuePopulated(value: unknown): boolean {
  return isInventoryValuePopulatedInternal(value, 0, null);
}

function isInventoryValuePopulatedInternal(
  value: unknown,
  depth: number,
  seen: WeakSet<object> | null,
): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (value instanceof Date) return Number.isFinite(value.getTime());
  if (typeof value !== "object") return false;
  if (depth >= MAX_POPULATED_CHECK_DEPTH) return false;
  const visited = seen ?? new WeakSet<object>();
  if (visited.has(value)) return false;
  visited.add(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        if (isInventoryValuePopulatedInternal(value[i], depth + 1, visited)) return true;
      }
      return false;
    }
    const keys = Object.keys(value as Record<string, unknown>);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (isSafeKey(k) && isInventoryValuePopulatedInternal((value as Record<string, unknown>)[k], depth + 1, visited)) {
        return true;
      }
    }
    return false;
  } finally {
    visited.delete(value);
  }
}

function truncatePreview(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength - 1).trimEnd()}…`;
}

/**
 * Single O(N) pass discovering custom frontmatter properties in the active scope.
 * Returns keys sorted by populated frequency descending, then A–Z.
 */
export function discoverInventoryProperties(
  items: ReadonlyArray<InventoryItem>,
  getFrontmatter: (item: InventoryItem) => Readonly<Record<string, unknown>> | null | undefined,
  scopeKind: InventoryColumnScopeKey = "all",
): DiscoveredInventoryProperty[] {
  const stats = new Map<string, { count: number; sample: unknown }>();

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (scopeKind !== "all" && item.kind !== scopeKind) continue;
    const fm = getFrontmatter(item);
    if (!fm || typeof fm !== "object" || Array.isArray(fm)) continue;

    const keys = Object.keys(fm);
    for (let k = 0; k < keys.length; k++) {
      const key = keys[k];
      if (isExcludedCustomPropertyKey(key, fm)) continue;
      const val = fm[key];
      if (val === undefined) continue;
      let existing = stats.get(key);
      if (!existing) {
        existing = { count: 0, sample: undefined };
        stats.set(key, existing);
      }
      if (!isInventoryValuePopulated(val)) continue;
      existing.count += 1;
      if (existing.sample === undefined) existing.sample = val;
    }
  }

  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  const results: DiscoveredInventoryProperty[] = [];
  for (const [key, entry] of stats) {
    const formatted = formatCustomPropertyValue(entry.sample);
    results.push({
      key,
      defaultLabel: prettifyPropertyKey(key),
      count: entry.count,
      samplePreview: truncatePreview(formatted.plainText, MAX_SAMPLE_PREVIEW_LENGTH),
    });
  }
  results.sort((a, b) => (b.count - a.count) || collator.compare(a.key, b.key));
  return results;
}

/**
 * Single O(N) pass counting how many items in `scopeKind` populate each
 * optional built-in field.
 */
export function discoverOptionalBuiltInCounts(
  items: ReadonlyArray<InventoryItem>,
  getFrontmatter: (item: InventoryItem) => Readonly<Record<string, unknown>> | null | undefined,
  scopeKind: InventoryColumnScopeKey = "all",
): Record<InventoryOptionalBuiltInColumnKey, number> {
  const counts: Record<InventoryOptionalBuiltInColumnKey, number> = {
    id: 0,
    plasmidPath: 0,
    sequence: 0,
    barcode: 0,
    vendor: 0,
    catalog: 0,
    lot: 0,
    owner: 0,
    concentration: 0,
    storageTemp: 0,
    biosafety: 0,
    receivedAt: 0,
    openedAt: 0,
    freezeThawCount: 0,
    derivativeOf: 0,
    tags: 0,
    notes: 0,
  };

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (scopeKind !== "all" && item.kind !== scopeKind) continue;
    if (item.id) counts.id += 1;
    if (item.plasmidPath) counts.plasmidPath += 1;
    if (readInventoryItemSequence(item, getFrontmatter(item))) counts.sequence += 1;
    if (item.barcode) counts.barcode += 1;
    if (item.vendor) counts.vendor += 1;
    if (item.catalog) counts.catalog += 1;
    if (item.lot) counts.lot += 1;
    if (item.owner) counts.owner += 1;
    if (item.concentration) counts.concentration += 1;
    if (item.storageTemp) counts.storageTemp += 1;
    if (item.biosafety) counts.biosafety += 1;
    if (item.receivedAt) counts.receivedAt += 1;
    if (item.openedAt) counts.openedAt += 1;
    if (typeof item.freezeThawCount === "number" && Number.isFinite(item.freezeThawCount)) {
      counts.freezeThawCount += 1;
    }
    if (item.derivativeOf) counts.derivativeOf += 1;
    if (item.tags && item.tags.length > 0) counts.tags += 1;
    if (item.notes) counts.notes += 1;
  }

  return counts;
}

// ────────────────────────────────────────────────────────────────────────────
// Custom value formatting
// ────────────────────────────────────────────────────────────────────────────

function isUnsafeLinkTarget(target: string): boolean {
  const normalized = target.replace(/[\u0000-\u0020]+/g, "");
  return UNSAFE_URI_SCHEME_RE.test(normalized);
}

function pushTextToken(tokens: CustomCellToken[], text: string): void {
  if (!text) return;
  const last = tokens[tokens.length - 1];
  if (last && last.type === "text") {
    last.text += text;
  } else {
    tokens.push({ type: "text", text });
  }
}

function formatStringValue(raw: string): FormattedCustomCell {
  const trimmed = raw.trim();
  if (!trimmed) return { tokens: [], plainText: "", numericValue: null };

  WIKILINK_RE.lastIndex = 0;
  let match = WIKILINK_RE.exec(trimmed);
  if (!match) {
    const num = NUMERIC_STRING_RE.test(trimmed) ? Number(trimmed) : NaN;
    return {
      tokens: [{ type: "text", text: trimmed }],
      plainText: trimmed,
      numericValue: Number.isFinite(num) ? num : null,
    };
  }

  const tokens: CustomCellToken[] = [];
  const plainParts: string[] = [];
  let cursor = 0;

  while (match !== null) {
    if (match.index > cursor) {
      const before = trimmed.slice(cursor, match.index);
      pushTextToken(tokens, before);
      plainParts.push(before);
    }

    const inner = match[1];
    const pipeIndex = inner.indexOf("|");
    const rawTarget = (pipeIndex >= 0 ? inner.slice(0, pipeIndex) : inner).trim();
    const rawAlias = pipeIndex >= 0 ? inner.slice(pipeIndex + 1).trim() : "";

    if (!rawTarget || isUnsafeLinkTarget(rawTarget)) {
      pushTextToken(tokens, match[0]);
      plainParts.push(match[0]);
    } else {
      const fallbackDisplay = rawTarget.split("/").pop()?.replace(/\.md$/i, "") || rawTarget;
      const display = rawAlias || fallbackDisplay;
      tokens.push({ type: "link", target: rawTarget, display });
      plainParts.push(display);
    }

    cursor = match.index + match[0].length;
    match = WIKILINK_RE.exec(trimmed);
  }

  if (cursor < trimmed.length) {
    const trailing = trimmed.slice(cursor);
    pushTextToken(tokens, trailing);
    plainParts.push(trailing);
  }

  return {
    tokens,
    plainText: plainParts.join(""),
    numericValue: null,
  };
}

function formatCustomValueInternal(value: unknown, depth: number): FormattedCustomCell {
  if (value === null || value === undefined) {
    return { tokens: [], plainText: "", numericValue: null };
  }
  if (typeof value === "boolean") {
    const text = value ? "Yes" : "No";
    return { tokens: [{ type: "text", text }], plainText: text, numericValue: null };
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return { tokens: [], plainText: "", numericValue: null };
    const text = String(value);
    return { tokens: [{ type: "text", text }], plainText: text, numericValue: value };
  }
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) return { tokens: [], plainText: "", numericValue: null };
    const text = value.toISOString().slice(0, 10);
    return { tokens: [{ type: "text", text }], plainText: text, numericValue: null };
  }
  if (typeof value === "string") {
    return formatStringValue(value);
  }
  if (depth >= 3) {
    return { tokens: [], plainText: "", numericValue: null };
  }
  if (Array.isArray(value)) {
    const formattedItems: FormattedCustomCell[] = [];
    for (let i = 0; i < value.length; i++) {
      const formatted = formatCustomValueInternal(value[i], depth + 1);
      if (formatted.plainText) formattedItems.push(formatted);
    }
    if (formattedItems.length === 0) {
      return { tokens: [], plainText: "", numericValue: null };
    }
    const tokens: CustomCellToken[] = [];
    const shownCount = Math.min(formattedItems.length, MAX_ARRAY_DISPLAY_ITEMS);
    for (let i = 0; i < shownCount; i++) {
      if (i > 0) pushTextToken(tokens, ", ");
      for (const token of formattedItems[i].tokens) {
        if (token.type === "text") pushTextToken(tokens, token.text);
        else tokens.push(token);
      }
    }
    if (formattedItems.length > MAX_ARRAY_DISPLAY_ITEMS) {
      pushTextToken(tokens, `, +${formattedItems.length - MAX_ARRAY_DISPLAY_ITEMS} more`);
    }
    return {
      tokens,
      plainText: formattedItems.map((entry) => entry.plainText).join(", "),
      numericValue: null,
    };
  }
  if (typeof value === "object") {
    const parts: string[] = [];
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (!isSafeKey(k)) continue;
      const formatted = formatCustomValueInternal(v, depth + 1);
      if (formatted.plainText) parts.push(`${k}: ${formatted.plainText}`);
    }
    if (parts.length === 0) return { tokens: [], plainText: "", numericValue: null };
    const text = truncatePreview(parts.join(", "), MAX_OBJECT_PREVIEW_LENGTH);
    return {
      tokens: [{ type: "text", text }],
      plainText: text,
      numericValue: null,
    };
  }
  return { tokens: [], plainText: "", numericValue: null };
}

/**
 * Format an arbitrary YAML frontmatter value into safe render tokens,
 * plain text for sorting/searching/CSV, and an optional numeric sort key.
 */
export function formatCustomPropertyValue(value: unknown): FormattedCustomCell {
  return formatCustomValueInternal(value, 0);
}

// ────────────────────────────────────────────────────────────────────────────
// Sorting
// ────────────────────────────────────────────────────────────────────────────

function defaultFormatLocation(loc: InventoryLocation | undefined): string {
  if (!loc) return "";
  return [loc.freezer, loc.shelf, loc.box, loc.well].filter(Boolean).join(" / ");
}

/**
 * Sort inventory rows by any fixed, default, optional built-in, or custom
 * (`prop:<key>`) column using a Schwartzian transform. Blanks always sort last.
 */
export function sortInventoryTableRows(
  items: readonly InventoryItem[],
  sortKey: InventoryTableSortKey,
  sortDir: "asc" | "desc",
  getFrontmatter: (item: InventoryItem) => Readonly<Record<string, unknown>> | null | undefined,
  ctx?: InventoryTableSortContext,
): InventoryItem[] {
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  const sign = sortDir === "asc" ? 1 : -1;
  const formatLoc = ctx?.formatLocation ?? defaultFormatLocation;
  const formatKind = ctx?.formatKind ?? ((k: InventoryItemKind) => k);
  const formatStatus = ctx?.formatStatus ?? ((s: InventoryStatus) => s);

  if (sortKey === "amount") {
    const keyed = items.map((item, index) => {
      const text = (item.amount ?? "").trim();
      const amount = inventoryAmountSortKey(text);
      return { item, index, text, blank: text.length === 0, amount };
    });
    keyed.sort((a, b) => {
      if (a.blank !== b.blank) return a.blank ? 1 : -1;
      if (a.amount && b.amount) {
        return (
          a.amount.rank - b.amount.rank
          || collator.compare(a.amount.unit, b.amount.unit)
          || sign * (a.amount.size - b.amount.size)
          || a.index - b.index
        );
      }
      if (a.amount || b.amount) return a.amount ? -1 : 1;
      return sign * collator.compare(a.text, b.text) || a.index - b.index;
    });
    return keyed.map((entry) => entry.item);
  }

  const isCustom = sortKey.startsWith("prop:");
  const customKey = isCustom ? sortKey.slice(5) : "";

  const keyed = items.map((item, index) => {
    if (isCustom) {
      const fm = getFrontmatter(item);
      const raw = fm && isReadableCustomInventoryPropertyKey(customKey, fm) ? ownProp(fm, customKey) : undefined;
      const formatted = formatCustomPropertyValue(raw);
      return {
        item,
        index,
        blank: formatted.plainText.length === 0,
        text: formatted.plainText,
        num: formatted.numericValue,
      };
    }

    if (sortKey === "freezeThawCount") {
      const count = item.freezeThawCount;
      const valid = typeof count === "number" && Number.isFinite(count);
      return {
        item,
        index,
        blank: !valid,
        text: valid ? String(count) : "",
        num: valid ? count : null,
      };
    }

    let text = "";
    switch (sortKey) {
      case "name":
        text = (item.name ?? "").trim();
        break;
      case "kind":
        text = formatKind(item.kind);
        break;
      case "location":
        text = formatLoc(item.location);
        break;
      case "status":
        text = formatStatus(item.status);
        break;
      case "expiry":
        text = (item.expiry ?? "").trim();
        break;
      default:
        text = formatOptionalBuiltInValue(
          item,
          sortKey as InventoryOptionalBuiltInColumnKey,
          getFrontmatter(item),
        ).trim();
        break;
    }
    return {
      item,
      index,
      blank: text.length === 0,
      text,
      num: null as number | null,
    };
  });

  keyed.sort((a, b) => {
    if (a.blank !== b.blank) return a.blank ? 1 : -1;
    if (a.blank && b.blank) return a.index - b.index;
    const aIsNum = a.num !== null;
    const bIsNum = b.num !== null;
    if (aIsNum !== bIsNum) return aIsNum ? -1 : 1;
    if (aIsNum && bIsNum) {
      const diff = sign * (a.num! - b.num!);
      if (diff !== 0) return diff;
      return a.index - b.index;
    }
    return sign * collator.compare(a.text, b.text) || a.index - b.index;
  });

  return keyed.map((entry) => entry.item);
}

// ────────────────────────────────────────────────────────────────────────────
// Dual-mode CSV export
// ────────────────────────────────────────────────────────────────────────────

export type InventoryCsvExportMode = "round-trip" | "current-view";

export const INVENTORY_ROUND_TRIP_CSV_HEADERS: ReadonlyArray<string> = [
  "ID",
  "Name",
  "Kind",
  "Status",
  "Amount",
  "Unit",
  "Concentration",
  "Sequence",
  "Freezer",
  "Shelf",
  "Box",
  "Well",
  "Location notes",
  "Location",
  "Expiry",
  "Notes",
  "Tags",
  "Links",
  "Vendor",
  "Catalog",
  "Lot",
  "Barcode",
  "Received at",
  "Opened at",
  "Owner",
  "Biosafety",
  "Storage temperature",
  "Freeze-thaw count",
  "Plasmid path",
  "Derived from",
  "Initial amount",
  "Reorder threshold amount",
  "Reorder threshold percent",
  "Reorder target amount",
];

export interface InventoryCsvExportOptions {
  mode: InventoryCsvExportMode;
  items: readonly InventoryItem[];
  getFrontmatter: (item: InventoryItem) => Readonly<Record<string, unknown>> | null | undefined;
  columnConfig?: InventoryKindColumnConfig;
  /** Additional readable custom property raw keys included in round-trip exports. */
  extraCustomKeys?: readonly string[];
  /** Include all discovered readable custom property raw keys in round-trip exports. */
  includeDiscoveredCustomKeys?: boolean;
  /**
   * When provided (including `[]`), emit only these readable custom property
   * keys in round-trip exports without merging visible or discovered keys.
   */
  explicitCustomKeys?: readonly string[];
  /**
   * Neutralize spreadsheet formula prefixes (`=`, `+`, `-`, `@`) on untrusted
   * text cells and custom headers. Defaults to `true` in `"current-view"` mode
   * and `false` in `"round-trip"` mode.
   */
  spreadsheetSafe?: boolean;
  /** Include the ID column in current-view exports when not already visible (default: true). */
  includeId?: boolean;
  formatKind?: (kind: InventoryItemKind) => string;
  formatStatus?: (status: InventoryStatus) => string;
  formatLocation?: (location: InventoryLocation | undefined) => string;
}

export interface InventoryCsvExportResult {
  csv: string;
  headers: string[];
  rowCount: number;
  columnCount: number;
}

function escapeCsvCell(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function escapeCsvHeader(label: string): string {
  return /[",\r\n]/.test(label) ? escapeCsvCell(label) : label;
}

function normalizeCsvHeaderForCollision(raw: string): string {
  if (typeof raw !== "string") return "";
  return raw
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function readCustomPropertyPlainText(
  key: string,
  fm: Readonly<Record<string, unknown>> | null | undefined,
): string {
  if (!fm || !isReadableCustomInventoryPropertyKey(key, fm)) return "";
  const raw = ownProp(fm, key);
  return formatCustomPropertyValue(raw).plainText;
}

/**
 * Serialize a raw custom frontmatter property value for lossless CSV
 * round-trip: preserves raw strings verbatim (including `[[Target|Alias]]`
 * wikilinks), joins scalar arrays with `, `, formats numbers/booleans/Dates
 * cleanly, and JSON-encodes nested objects without display truncation.
 */
export function formatRawCustomPropertyForRoundTripCsv(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return String(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "";
    return Object.is(value, -0) ? "0" : String(value);
  }
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) return "";
    const iso = value.toISOString();
    return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso;
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (let i = 0; i < value.length; i++) {
      const entry = value[i];
      if (entry === null || entry === undefined) continue;
      if (typeof entry === "string") {
        if (entry.trim().length > 0) parts.push(entry);
      } else if (typeof entry === "number") {
        if (Number.isFinite(entry)) parts.push(Object.is(entry, -0) ? "0" : String(entry));
      } else if (typeof entry === "boolean") {
        parts.push(String(entry));
      } else if (entry instanceof Date) {
        if (Number.isFinite(entry.getTime())) {
          const iso = entry.toISOString();
          parts.push(iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso);
        }
      } else if (typeof entry === "object") {
        try {
          const json = JSON.stringify(entry);
          if (json) parts.push(json);
        } catch {
          // Skip unserializable cyclic entries.
        }
      }
    }
    return parts.join(", ");
  }
  if (typeof value === "object") {
    try {
      return JSON.stringify(value) ?? "";
    } catch {
      return "";
    }
  }
  return "";
}

function readCustomPropertyRoundTripText(
  key: string,
  fm: Readonly<Record<string, unknown>> | null | undefined,
): string {
  if (!fm || !isReadableCustomInventoryPropertyKey(key, fm)) return "";
  const raw = ownProp(fm, key);
  return formatRawCustomPropertyForRoundTripCsv(raw);
}

function disambiguateRoundTripCustomHeaders(customKeys: readonly string[]): string[] {
  const usedNormalized = new Set<string>(
    INVENTORY_ROUND_TRIP_CSV_HEADERS.map((header) => normalizeCsvHeaderForCollision(header)),
  );
  // Reserve canonical snake_case/import alias forms that collide with built-in columns.
  for (const reserved of [
    "unit",
    "links",
    "derived_from",
    "plasmid_path",
    "location_notes",
    "received_at",
    "opened_at",
    "storage_temperature",
    "freeze_thaw_count",
    "initial_amount",
    "reorder_threshold_amount",
    "reorder_threshold_percent",
    "reorder_target_amount",
  ]) {
    usedNormalized.add(normalizeCsvHeaderForCollision(reserved));
  }

  return customKeys.map((key) => {
    const baseNorm = normalizeCsvHeaderForCollision(key);
    if (baseNorm && !usedNormalized.has(baseNorm)) {
      usedNormalized.add(baseNorm);
      return key;
    }
    let candidate = `${key} (custom)`;
    let candidateNorm = normalizeCsvHeaderForCollision(candidate);
    let suffix = 2;
    while (!candidateNorm || usedNormalized.has(candidateNorm)) {
      candidate = `${key} (custom ${suffix})`;
      candidateNorm = normalizeCsvHeaderForCollision(candidate);
      suffix++;
    }
    usedNormalized.add(candidateNorm);
    return candidate;
  });
}

/**
 * Serialize inventory rows to CSV in either `"round-trip"` mode (the exact 34
 * canonical built-in columns plus raw custom property keys) or `"current-view"`
 * mode (optional ID, Name, and visible columns in view order with view labels).
 */
export function buildInventoryCsvExport(
  options: InventoryCsvExportOptions,
): InventoryCsvExportResult {
  const formatLoc = options.formatLocation ?? defaultFormatLocation;
  const formatKind = options.formatKind ?? ((k: InventoryItemKind) => k);
  const formatStatus = options.formatStatus ?? ((s: InventoryStatus) => s);
  const spreadsheetSafe = options.spreadsheetSafe ?? (options.mode === "current-view");
  const safeText = (value: string): string => (spreadsheetSafe ? neutralizeSpreadsheetFormula(value) : value);
  const { nameColumn, columns: visibleCols } = buildResolvedColumnsLayout(options.columnConfig);

  if (options.mode === "round-trip") {
    const customKeys: string[] = [];
    const seenCustom = new Set<string>();
    const addCustomKey = (rawKey: string): void => {
      const trimmed = rawKey.trim();
      if (!trimmed || seenCustom.has(trimmed) || !isReadableCustomInventoryPropertyKey(trimmed)) return;
      seenCustom.add(trimmed);
      customKeys.push(trimmed);
    };

    if (options.explicitCustomKeys !== undefined) {
      for (const explicit of options.explicitCustomKeys) {
        if (typeof explicit === "string") addCustomKey(explicit);
      }
    } else {
      for (const col of visibleCols) {
        if (col.kind === "custom") addCustomKey(col.key);
      }
      for (const extra of options.extraCustomKeys ?? []) {
        if (typeof extra === "string") addCustomKey(extra);
      }
      if (options.includeDiscoveredCustomKeys) {
        const discovered = discoverInventoryProperties(options.items, options.getFrontmatter, "all");
        for (const prop of discovered) addCustomKey(prop.key);
      }
    }

    const customHeaders = disambiguateRoundTripCustomHeaders(customKeys).map((header) => safeText(header));
    const headers = [...INVENTORY_ROUND_TRIP_CSV_HEADERS, ...customHeaders];
    const lines = [headers.map(escapeCsvHeader).join(",")];

    for (let i = 0; i < options.items.length; i++) {
      const item = options.items[i];
      const tags = (item.tags ?? []).filter((tag) => !tag.startsWith("link:"));
      const links = (item.tags ?? []).filter((tag) => tag.startsWith("link:")).map((tag) => tag.slice(5));
      const amountUnit = parseInventoryAmount(item.amount ?? "")?.unit ?? "";
      const fm = customKeys.length > 0 ? options.getFrontmatter(item) : null;
      const customValues = customKeys.map((key) => readCustomPropertyRoundTripText(key, fm));

      const cells = [
        item.id,
        item.name,
        item.kind,
        item.status,
        item.amount ?? "",
        amountUnit,
        item.concentration ?? "",
        item.sequence ?? "",
        item.location?.freezer ?? "",
        item.location?.shelf ?? "",
        item.location?.box ?? "",
        item.location?.well ?? "",
        item.location?.notes ?? "",
        formatLoc(item.location),
        item.expiry ?? "",
        item.notes ?? "",
        JSON.stringify(tags),
        JSON.stringify(links),
        item.vendor ?? "",
        item.catalog ?? "",
        item.lot ?? "",
        item.barcode ?? "",
        item.receivedAt ?? "",
        item.openedAt ?? "",
        item.owner ?? "",
        item.biosafety ?? "",
        item.storageTemp ?? "",
        item.freezeThawCount === undefined ? "" : String(item.freezeThawCount),
        item.plasmidPath ?? "",
        item.derivativeOf ?? "",
        item.initialAmount ?? "",
        item.reorderThresholdAmount ?? "",
        item.reorderThresholdPercent === undefined ? "" : String(item.reorderThresholdPercent * 100),
        item.reorderTargetAmount ?? "",
        ...customValues,
      ];
      lines.push(cells.map((value) => escapeCsvCell(safeText(String(value)))).join(","));
    }

    return {
      csv: `${lines.join("\r\n")}\r\n`,
      headers,
      rowCount: options.items.length,
      columnCount: headers.length,
    };
  }

  // Current-view mode: optional ID + Name + visible columns in exact view order.
  interface ViewExportColumn {
    rawKey: string;
    label: string;
    read: (item: InventoryItem, fm: Readonly<Record<string, unknown>> | null | undefined) => string;
  }

  const includeId = options.includeId !== false;
  const hasVisibleId = visibleCols.some((col) => col.id === "id");
  const viewCols: ViewExportColumn[] = [];

  if (includeId && !hasVisibleId) {
    viewCols.push({
      rawKey: "id",
      label: "ID",
      read: (item) => item.id ?? "",
    });
  }

  viewCols.push({
    rawKey: "name",
    label: nameColumn.label,
    read: (item) => item.name ?? "",
  });

  for (const col of visibleCols) {
    if (col.kind === "custom") {
      const rawKey = col.key;
      viewCols.push({
        rawKey,
        label: col.label,
        read: (_item, fm) => readCustomPropertyPlainText(rawKey, fm),
      });
    } else if (col.kind === "default-builtin") {
      const key = col.key as InventoryDefaultToggleableColumnKey;
      viewCols.push({
        rawKey: key,
        label: col.label,
        read: (item) => {
          switch (key) {
            case "kind": return formatKind(item.kind);
            case "location": return formatLoc(item.location);
            case "status": return formatStatus(item.status);
            case "amount": return item.amount ?? "";
            case "expiry": return item.expiry ?? "";
          }
        },
      });
    } else {
      const key = col.key as InventoryOptionalBuiltInColumnKey;
      viewCols.push({
        rawKey: key,
        label: col.label,
        read: (item, fm) => formatOptionalBuiltInValue(item, key, fm),
      });
    }
  }

  // Disambiguate any duplicate normalized header via `${label} (${rawKey})`.
  const normalizedCounts = new Map<string, number>();
  for (const col of viewCols) {
    const norm = col.label.trim().toLowerCase();
    normalizedCounts.set(norm, (normalizedCounts.get(norm) ?? 0) + 1);
  }
  const headers = viewCols.map((col) => {
    const norm = col.label.trim().toLowerCase();
    const rawHeader = (normalizedCounts.get(norm) ?? 0) > 1 ? `${col.label} (${col.rawKey})` : col.label;
    return safeText(rawHeader);
  });

  const needsFm = visibleCols.some((col) => col.kind === "custom" || col.id === "sequence");
  const lines = [headers.map(escapeCsvHeader).join(",")];
  for (let i = 0; i < options.items.length; i++) {
    const item = options.items[i];
    const fm = needsFm ? options.getFrontmatter(item) : null;
    const cells = viewCols.map((col) => escapeCsvCell(safeText(col.read(item, fm))));
    lines.push(cells.join(","));
  }

  return {
    csv: `${lines.join("\r\n")}\r\n`,
    headers,
    rowCount: options.items.length,
    columnCount: headers.length,
  };
}
