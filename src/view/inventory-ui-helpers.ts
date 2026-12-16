/**
 * inventory-ui-helpers.ts — pure helpers for the inventory modal.
 *
 * `inventory-modal.ts` imports Obsidian (App, TFile, DOM `createDiv`, …) so it
 * cannot be unit-tested in `node:test` without a full Obsidian shim. This
 * module holds the modal's *pure* logic — field serialization, the consume
 * transaction wiring, sticky-kind form blanking, and lot-history parsing /
 * aggregation — so the behavior is testable in isolation and the modal stays a
 * thin rendering + vault-IO layer on top.
 *
 * The pure inventory engine (src/notebook-inventory.ts) is the single source of
 * truth for transaction math and markdown serialization. This module only
 * *wires* the form ↔ engine and *reads back* the engine's transaction-note
 * output; it never re-implements `buildInventoryTransaction` /
 * `applyInventoryTransaction` / `buildInventoryItemMarkdown`.
 */
import {
  buildInventoryTransaction,
  buildInventoryTransactionMarkdown,
  inventoryAmountSortKey,
  normalizeInventoryIdentity,
  splitInventoryLocationPath,
  type InventoryItem,
  type InventoryItemKind,
  type InventoryLocation,
  type InventoryStatus,
  type InventoryTransactionKind,
  type InventoryTransactionResult,
  type InventoryTransaction,
} from "../notebook-inventory";

/** Audit the fields edited directly in the registration form, in edit order. */
export function buildInventoryFormHistory(
  before: InventoryItem,
  after: InventoryItem,
  idPrefix: string,
  timestamp: string,
  actor = "user",
): Array<{ transaction: InventoryTransaction; markdown: string }> {
  const records: Array<{ transaction: InventoryTransaction; markdown: string }> = [];
  let current = before;
  const add = (kind: InventoryTransactionKind, next: InventoryItem, fields: Partial<InventoryTransaction>) => {
    const transaction: InventoryTransaction = {
      id: `${idPrefix}-${records.length + 1}`,
      itemId: before.id,
      kind,
      timestamp,
      actor,
      ...fields,
    };
    records.push({ transaction, markdown: buildInventoryTransactionMarkdown(transaction, current, next) });
    current = next;
  };
  const locationFields: Array<keyof InventoryLocation> = ["freezer", "shelf", "box", "well", "notes"];
  // A path kept whole in Freezer and the same path split into fields is not a move.
  const [was, now] = [before, after].map((item) => splitInventoryLocationPath(item.location ?? {}));
  if (locationFields.some((field) => (was[field] ?? "") !== (now[field] ?? ""))) {
    add("moved", { ...current, location: after.location }, {
      fromLocation: before.location,
      toLocation: after.location,
    });
  }
  if (before.amount !== after.amount) {
    add("adjusted", { ...current, amount: after.amount }, {
      remainingAmount: after.amount,
      reason: "Quantity changed in inventory form",
    });
  }
  if (before.status !== after.status) {
    add("status-change", { ...current, status: after.status }, {
      status: after.status,
      reason: "Status changed in inventory form",
    });
  }
  return records;
}

export interface DisposeInput {
  reason: string;
  actor?: string;
  now?: string;
}

export function buildDisposeTransaction(item: InventoryItem, input: DisposeInput): InventoryTransactionResult {
  if (!input.reason.trim()) throw new Error("A disposal reason is required");
  return buildInventoryTransaction({
    item,
    transaction: {
      kind: "disposed",
      status: "archived",
      reason: input.reason.trim(),
      actor: input.actor?.trim() || "user",
    },
    now: input.now ?? new Date().toISOString(),
  });
}

// ────────────────────────────────────────────────────────────────────────────
// Form field model
// ────────────────────────────────────────────────────────────────────────────

/**
 * Raw inventory-form field state. Every value is a string (the shape an
 * `<input>` / `<select>` / `<textarea>` produces) except `location`, which
 * is the engine's structured sub-object. The 10 vendor/lot fields at the
 * bottom are surfaced in the collapsed "Vendor & lot"
 * form section.
 */
export interface InventoryFormFields {
  kind: InventoryItemKind;
  name: string;
  status: InventoryStatus;
  location: InventoryLocation;
  concentration: string;
  amount: string;
  expiry: string;
  derivativeOf: string;
  plasmidPath: string;
  notes: string;
  tags: string;
  // Vendor & lot provenance (default-collapsed section).
  vendor: string;
  catalog: string;
  lot: string;
  barcode: string;
  owner: string;
  storageTemp: string;
  biosafety: string;
  receivedAt: string;
  openedAt: string;
  freezeThawCount: string;
}

/** The 10 vendor/lot field keys, in display order. */
export const VENDOR_LOT_FIELD_KEYS = [
  "vendor",
  "catalog",
  "lot",
  "barcode",
  "owner",
  "storageTemp",
  "biosafety",
  "receivedAt",
  "openedAt",
  "freezeThawCount",
] as const satisfies ReadonlyArray<keyof InventoryFormFields>;

/**
 * Sticky-kind aware blank form. The optional `kind` lets the "Register
 * another" affordance preserve the last-registered kind instead of forcing
 * the user back to the "tube" default after every registration.
 */
export function blankInventoryFormFields(
  kind: InventoryItemKind = "tube",
): InventoryFormFields {
  return {
    kind,
    name: "",
    status: "in-stock",
    location: {},
    concentration: "",
    amount: "",
    expiry: "",
    derivativeOf: "",
    plasmidPath: "",
    notes: "",
    tags: "",
    vendor: "",
    catalog: "",
    lot: "",
    barcode: "",
    owner: "",
    storageTemp: "",
    biosafety: "",
    receivedAt: "",
    openedAt: "",
    freezeThawCount: "",
  };
}

/** Hydrate the form from an existing item (the Update flow). */
export function formFieldsFromItem(item: InventoryItem): InventoryFormFields {
  return {
    kind: item.kind,
    name: item.name,
    status: item.status,
    location: { ...splitInventoryLocationPath(item.location) },
    concentration: item.concentration ?? "",
    amount: item.amount ?? "",
    expiry: item.expiry ?? "",
    derivativeOf: item.derivativeOf ?? "",
    plasmidPath: item.plasmidPath ?? "",
    notes: item.notes ?? "",
    tags: (item.tags ?? []).join(", "),
    vendor: item.vendor ?? "",
    catalog: item.catalog ?? "",
    lot: item.lot ?? "",
    barcode: item.barcode ?? "",
    owner: item.owner ?? "",
    storageTemp: item.storageTemp ?? "",
    biosafety: item.biosafety ?? "",
    receivedAt: item.receivedAt ?? "",
    openedAt: item.openedAt ?? "",
    freezeThawCount:
      typeof item.freezeThawCount === "number"
        ? String(item.freezeThawCount)
        : "",
  };
}

/**
 * Pure form → InventoryItem mapping. Trims every text field, drops empties,
 * and parses `freezeThawCount` into a non-negative integer (silently dropped
 * when it isn't one — `validateInventoryItem` would otherwise error on it).
 *
 * Strain stocks can also carry a plasmid, so preserve their link.
 */
export function inventoryItemFromFields(
  fields: InventoryFormFields,
  opts: { id: string; createdAt: number; kind?: InventoryItemKind },
): InventoryItem {
  const kind = opts.kind ?? fields.kind;
  const tags = fields.tags
    .split(/[,;\n]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  const location: InventoryLocation = {};
  const freezer = (fields.location.freezer ?? "").trim();
  const shelf = (fields.location.shelf ?? "").trim();
  const box = (fields.location.box ?? "").trim();
  const well = (fields.location.well ?? "").trim();
  const locNotes = (fields.location.notes ?? "").trim();
  if (freezer) location.freezer = freezer;
  if (shelf) location.shelf = shelf;
  if (box) location.box = box;
  if (well) location.well = well;
  if (locNotes) location.notes = locNotes;

  const item: InventoryItem = {
    path: "",
    id: opts.id,
    kind,
    name: fields.name.trim(),
    status: fields.status,
    location: splitInventoryLocationPath(location),
    createdAt: opts.createdAt,
  };

  const setStr = (key: keyof InventoryItem, raw: string): void => {
    const v = raw.trim();
    if (v) (item as unknown as Record<string, unknown>)[key] = v;
  };
  setStr("amount", fields.amount);
  setStr("concentration", fields.concentration);
  setStr("expiry", fields.expiry);
  setStr("derivativeOf", fields.derivativeOf);
  setStr("notes", fields.notes);
  // Vendor & lot.
  setStr("vendor", fields.vendor);
  setStr("catalog", fields.catalog);
  setStr("lot", fields.lot);
  setStr("barcode", fields.barcode);
  setStr("owner", fields.owner);
  setStr("storageTemp", fields.storageTemp);
  setStr("biosafety", fields.biosafety);
  setStr("receivedAt", fields.receivedAt);
  setStr("openedAt", fields.openedAt);

  if (fields.plasmidPath.trim() && (kind === "plasmid-stock" || kind === "strain")) {
    item.plasmidPath = fields.plasmidPath.trim();
  }

  const ftcRaw = fields.freezeThawCount.trim();
  if (ftcRaw) {
    const ftc = Number(ftcRaw);
    if (Number.isInteger(ftc) && ftc >= 0) item.freezeThawCount = ftc;
  }

  if (tags.length > 0) item.tags = tags;
  return item;
}

/** Advance a row/column well label while preserving unfamiliar location text. */
export function nextInventoryWell(well: string): string {
  const match = well.trim().match(/^([A-Z]+)([1-9][0-9]*)$/i);
  if (!match) return well;
  return `${match[1].toUpperCase()}${Number(match[2]) + 1}`;
}

export type InventorySortKey = "id" | "name" | "kind" | "location" | "status" | "amount" | "expiry";

export function sortInventoryItems(
  items: readonly InventoryItem[], key: InventorySortKey, direction: "asc" | "desc",
): InventoryItem[] {
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  const sign = direction === "asc" ? 1 : -1;
  const value = (item: InventoryItem): string => key === "location"
    ? [item.location.freezer, item.location.shelf, item.location.box, item.location.well].filter(Boolean).join(" / ")
    : String(item[key] ?? "");
  // An amount sorts by its size in one unit per dimension, so 1 mL is above 50 µL. Dimensions stay grouped
  // in a fixed order, and a blank or unreadable amount comes last whichever way the column runs.
  const keyed = items.map((item, index) => ({ item, index, amount: key === "amount" ? inventoryAmountSortKey(value(item)) : null }));
  const compare = (a: typeof keyed[number], b: typeof keyed[number]): number => {
    if (key !== "amount") return sign * collator.compare(value(a.item), value(b.item));
    if (!a.amount || !b.amount) return a.amount ? -1 : b.amount ? 1 : sign * collator.compare(value(a.item), value(b.item));
    return a.amount.rank - b.amount.rank || collator.compare(a.amount.unit, b.amount.unit) || sign * (a.amount.size - b.amount.size);
  };
  return keyed.sort((a, b) => compare(a, b) || a.index - b.index).map(({ item }) => item);
}

// ────────────────────────────────────────────────────────────────────────────
// Consume / use transaction wiring
// ────────────────────────────────────────────────────────────────────────────

export interface ConsumeInput {
  /** Quantity removed, e.g. "10 uL" (sign optional — kind encodes direction). */
  amountDelta: string;
  /** Optional id of an item produced by this draw (an aliquot). */
  outputItemId?: string;
  /** Optional vault path of an item produced by this draw. */
  outputPath?: string;
  /** Optional reason recorded with the transaction for auditability. */
  reason?: string;
  /** Optional protocol-run reference for traceability. */
  protocolRun?: string;
  /** Optional actor (who performed the draw). */
  actor?: string;
  /** Optional free-form note. */
  note?: string;
  /** Injected clock for deterministic tests (ISO string). */
  now?: string;
}

/**
 * Wire a "Use / Consume" UI action through the engine's
 * `buildInventoryTransaction` (the function behind OP_INVENTORY_TRANSACTION_BUILD).
 *
 * Kind selection: a draw that names an `outputItemId` is an *aliquot* (stock
 * split into a new child item) → `aliquoted`; a plain draw is a `used`
 * transaction. Both kinds run the engine's delta-subtraction + auto-status
 * derivation (in-stock → low → depleted) so the caller never has to pre-compute
 * the remaining amount or the resulting status.
 */
export function buildConsumeTransaction(
  item: InventoryItem,
  input: ConsumeInput,
): InventoryTransactionResult {
  const amountDelta = (input.amountDelta ?? "").trim();
  if (!amountDelta) throw new Error("amountDelta is required to consume an item");
  const outputItemId = (input.outputItemId ?? "").trim();
  const outputPath = (input.outputPath ?? "").trim();
  const kind: InventoryTransactionKind = outputItemId || outputPath ? "aliquoted" : "used";
  return buildInventoryTransaction({
    item,
    transaction: {
      kind,
      amountDelta,
      ...(outputItemId ? { outputItemId } : {}),
      ...(outputPath ? { outputPath } : {}),
      ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
      ...(input.protocolRun?.trim() ? { protocolRun: input.protocolRun.trim() } : {}),
      actor: input.actor?.trim() || "user",
      ...(input.note?.trim() ? { note: input.note.trim() } : {}),
    },
    ...(input.now ? { now: input.now } : {}),
  });
}

// ────────────────────────────────────────────────────────────────────────────
// Lot history — parse the engine's transaction-note markdown back into records
// ────────────────────────────────────────────────────────────────────────────

export interface ParsedInventoryTransaction {
  path?: string;
  id?: string;
  itemId?: string;
  kind?: InventoryTransactionKind;
  timestamp?: string;
  actor?: string;
  protocolRun?: string;
  /** Stable ids of every source consumed by a merge transaction. */
  sourceItemIds?: string[];
  /** Canonical vault paths of merge sources, when recorded. */
  sourcePaths?: string[];
  outputItemId?: string;
  outputPath?: string;
  reason?: string;
  amountDelta?: string;
  remainingAmount?: string;
  /** Stock amount immediately before and after the transaction. */
  beforeAmount?: string;
  afterAmount?: string;
  beforeStatus?: string;
  afterStatus?: string;
  fromLocation?: string;
  toLocation?: string;
  beforeFreezeThaw?: string;
  afterFreezeThaw?: string;
}

export const TRANSACTION_KINDS: ReadonlySet<string> = new Set<InventoryTransactionKind>([
  "created",
  "restocked",
  "adjusted",
  "reconciled",
  "merged",
  "freeze-cycle",
  "transferred",
  "moved",
  "reserved",
  "released",
  "aliquoted",
  "used",
  "depleted",
  "disposed",
  "thawed",
  "status-change",
  "note",
]);

/** Strip the literal "(unset)" the engine emits for an absent before/after. */
function cleanCell(value: string): string | undefined {
  const v = value.trim();
  if (!v || v === "(unset)") return undefined;
  return v;
}

/** Parse one frontmatter scalar: JSON-quoted strings unwrap; bare values trim. */
function parseScalar(raw: string): string {
  const v = raw.trim();
  if (v.startsWith('"')) {
    try {
      const parsed = JSON.parse(v);
      if (typeof parsed === "string") return parsed;
    } catch {
      /* fall through to raw */
    }
  }
  return v.replace(/^["']|["']$/g, "");
}

/** Parse the JSON array emitted by the engine's YAML frontmatter serializer. */
function parseStringList(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const values = parsed
        .filter((value): value is string => typeof value === "string")
        .map((value) => value.trim())
        .filter(Boolean);
      return values.length > 0 ? values : undefined;
    }
  } catch {
    // Older notes may have a simple comma-separated scalar. Keep this parser
    // tolerant while preserving quoted values emitted by the current engine.
  }
  const fallback = raw.replace(/^\s*\[|\]\s*$/g, "")
    .split(",")
    .map((value) => value.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
  return fallback.length > 0 ? fallback : undefined;
}

/**
 * Parse a `molbio-kind: inventory-transaction` note (the output of the engine's
 * `buildInventoryTransactionMarkdown`) back into a structured record. Returns
 * `null` for notes that aren't inventory transactions so callers can filter a
 * mixed vault scan.
 *
 * Frontmatter carries both the transaction identity and its saved summary.
 * Older notes have a summary in the first list beneath the transaction heading.
 */
export function parseInventoryTransactionMarkdown(
  markdown: string,
  path?: string,
): ParsedInventoryTransaction | null {
  if (typeof markdown !== "string" || !markdown.trim()) return null;
  const fmMatch = markdown.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!fmMatch) return null;
  const fmBlock = fmMatch[1];
  const body = fmMatch[2] ?? "";

  // Frontmatter keys are untrusted note data. A null-prototype dictionary
  // keeps names such as `__proto__` and `constructor` as ordinary fields
  // instead of invoking Object.prototype setters during the scan.
  const fm: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const line of fmBlock.split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!m) continue;
    fm[m[1]] = parseScalar(m[2]);
  }

  const molbioKind = (fm["molbio-kind"] ?? "").trim().toLowerCase();
  if (molbioKind !== "inventory-transaction") return null;
  if (["rolled-back", "pending"].includes((fm["transaction-state"] ?? "").trim().toLowerCase())) return null;

  const record: ParsedInventoryTransaction = {};
  if (path) record.path = path;
  const id = fm["transaction-id"] ?? fm["transactionId"] ?? fm["transaction_id"];
  if (id) record.id = id;
  const itemId = fm["item-id"] ?? fm["itemId"] ?? fm["item_id"];
  if (itemId) record.itemId = itemId;
  const kind = (fm["kind"] ?? "").trim();
  if (TRANSACTION_KINDS.has(kind)) record.kind = kind as InventoryTransactionKind;
  const ts = fm["timestamp"];
  if (ts) record.timestamp = ts;
  const actor = fm["actor"];
  if (actor) record.actor = actor;
  const protocolRun = fm["protocol-run"] ?? fm["protocolRun"] ?? fm["protocol_run"];
  if (protocolRun) record.protocolRun = protocolRun;
  const sourceItemIds = parseStringList(fm["source-item-ids"] ?? fm["sourceItemIds"] ?? fm["source_item_ids"]);
  if (sourceItemIds) record.sourceItemIds = sourceItemIds;
  const sourcePaths = parseStringList(fm["source-paths"] ?? fm["sourcePaths"] ?? fm["source_paths"]);
  if (sourcePaths) record.sourcePaths = sourcePaths;
  const outputItemId = fm["output-item-id"] ?? fm["outputItemId"] ?? fm["output_item_id"];
  if (outputItemId) record.outputItemId = outputItemId;
  const outputPath = fm["output-path"] ?? fm["outputPath"] ?? fm["output_path"];
  if (outputPath) record.outputPath = outputPath;
  const reason = fm.reason;
  if (reason) record.reason = reason;

  if (fm["transaction-summary"] !== undefined) {
    try {
      const summary = JSON.parse(fm["transaction-summary"]);
      for (const key of ["amountDelta", "remainingAmount", "beforeAmount", "afterAmount", "beforeStatus", "afterStatus", "fromLocation", "toLocation", "beforeFreezeThaw", "afterFreezeThaw"] as const) {
        if (typeof summary?.[key] === "string") record[key] = cleanCell(summary[key]);
      }
    } catch { /* The saved summary is unreadable. Leave the detail fields empty. */ }
    return record;
  }

  const legacySummary = body.trimStart().replace(/^# Inventory transaction:[^\r\n]*\r?\n\s*/, "");
  for (const rawLine of legacySummary.split(/\r?\n\s*\r?\n/, 1)[0].split(/\r?\n/)) {
    const line = rawLine.trim();
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^-\s*Amount delta:\s*(.+)$/))) {
      record.amountDelta = m[1].trim();
    } else if ((m = line.match(/^-\s*Remaining amount:\s*(.+)$/))) {
      record.remainingAmount = m[1].trim();
    } else if ((m = line.match(/^-\s*Output item:\s*(.+)$/))) {
      if (!record.outputItemId) record.outputItemId = cleanCell(m[1]);
    } else if ((m = line.match(/^-\s*Output path:\s*(.+)$/))) {
      if (!record.outputPath) record.outputPath = cleanCell(m[1]);
    } else if ((m = line.match(/^-\s*Reason:\s*(.+)$/))) {
      if (!record.reason) record.reason = cleanCell(m[1]);
    } else if ((m = line.match(/^-\s*Amount:\s*(.+?)\s*->\s*(.+)$/))) {
      record.beforeAmount = cleanCell(m[1]);
      record.afterAmount = cleanCell(m[2]);
    } else if ((m = line.match(/^-\s*Status:\s*(.+?)\s*->\s*(.+)$/))) {
      record.beforeStatus = cleanCell(m[1]);
      record.afterStatus = cleanCell(m[2]);
    } else if ((m = line.match(/^-\s*From:\s*(.+)$/))) {
      record.fromLocation = cleanCell(m[1]);
    } else if ((m = line.match(/^-\s*To:\s*(.+)$/))) {
      record.toLocation = cleanCell(m[1]);
    } else if ((m = line.match(/^-\s*Freeze-thaw count:\s*(.+?)\s*->\s*(.+)$/))) {
      record.beforeFreezeThaw = cleanCell(m[1]);
      record.afterFreezeThaw = cleanCell(m[2]);
    }
  }

  return record;
}

/**
 * Filter a set of parsed transaction records to one item and sort them
 * newest-first (the natural lot-history reading order). Records without a
 * timestamp sort last but keep a stable relative order.
 */
export function buildLotHistory(
  records: ReadonlyArray<ParsedInventoryTransaction>,
  itemId: string,
): ParsedInventoryTransaction[] {
  const id = normalizeInventoryIdentity(itemId);
  if (!id) return [];
  const matched = records.filter(
    (r) => r && normalizeInventoryIdentity(r.itemId) === id,
  );
  return matched
    .map((r, i) => ({ r, i }))
    .sort((a, b) => {
      const ta = a.r.timestamp ? Date.parse(a.r.timestamp) : NaN;
      const tb = b.r.timestamp ? Date.parse(b.r.timestamp) : NaN;
      const aValid = Number.isFinite(ta);
      const bValid = Number.isFinite(tb);
      if (aValid && bValid && ta !== tb) return tb - ta; // newest first
      if (aValid !== bValid) return aValid ? -1 : 1; // dated before undated
      return a.i - b.i; // stable
    })
    .map((x) => x.r);
}
