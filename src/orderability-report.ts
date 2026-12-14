/**
 * Pure orderability and safety-gate report builder.
 *
 * This module is heuristic and non-authoritative. It performs local sequence
 * checks only; it does not call vendors, network services, or Obsidian APIs.
 */

import { emitMultiFasta } from "./plasmid/fasta-export";
import { neutralizeSpreadsheetFormula } from "./plasmid/feature-table-csv";

export type OrderabilityStatus = "Orderable" | "Needs Fix" | "Blocked";
export type OrderabilityKind = "primer" | "guide" | "fragment" | "construct" | "plate-row";
export type OrderabilityReasonSeverity = "warning" | "fix" | "block";
export type OffTargetSeverity = "low" | "medium" | "high" | "critical";

export interface OrderabilitySequenceInput {
  id?: string;
  name?: string;
  sequence?: string;
  well?: string;
  vendor?: string;
  vendorFields?: Record<string, unknown>;
  modifications?: string[];
  offTargetWarnings?: OffTargetWarningInput[];
}

export interface PlateRowInput extends OrderabilitySequenceInput {
  type?: OrderabilityKind;
  itemType?: OrderabilityKind;
}

export interface OffTargetWarningInput {
  severity?: OffTargetSeverity;
  message?: string;
  count?: number;
}

export interface VendorConstraints {
  minLength?: Partial<Record<OrderabilityKind, number>>;
  maxLength?: Partial<Record<OrderabilityKind, number>>;
  gcMin?: Partial<Record<OrderabilityKind, number>>;
  gcMax?: Partial<Record<OrderabilityKind, number>>;
  homopolymerMax?: Partial<Record<OrderabilityKind, number>>;
  requiredFields?: Partial<Record<OrderabilityKind, string[]>>;
  allowedModificationMarkers?: string[];
}

export interface OrderabilityReportInput {
  primers?: OrderabilitySequenceInput[];
  guides?: OrderabilitySequenceInput[];
  fragments?: OrderabilitySequenceInput[];
  constructs?: OrderabilitySequenceInput[];
  plateRows?: PlateRowInput[];
  vendorConstraints?: VendorConstraints;
}

export interface OrderabilityReason {
  code: string;
  severity: OrderabilityReasonSeverity;
  message: string;
}

export interface OrderabilityVendorRow {
  itemId: string;
  type: OrderabilityKind;
  name: string;
  well: string;
  status: OrderabilityStatus;
  sequence: string;
  length: number;
  gcPercent: number | null;
  reasons: string;
  warnings: string;
  vendor: string;
}

export interface OrderabilityReportItem {
  id: string;
  type: OrderabilityKind;
  name: string;
  well?: string;
  sequence: string;
  normalizedSequence: string;
  length: number;
  gcPercent: number | null;
  status: OrderabilityStatus;
  reasons: OrderabilityReason[];
  warnings: string[];
  vendorRow: OrderabilityVendorRow;
}

export interface OrderabilitySummary {
  total: number;
  orderable: number;
  needsFix: number;
  blocked: number;
  warnings: number;
}

export interface OrderabilityReport {
  items: OrderabilityReportItem[];
  summary: OrderabilitySummary;
  vendorRows: OrderabilityVendorRow[];
  fasta: string;
  csv: string;
  reviewRequired: boolean;
  warnings: string[];
}

interface QueuedItem {
  type: OrderabilityKind;
  input: OrderabilitySequenceInput;
  index: number;
}

const DEFAULT_MIN_LENGTH: Record<OrderabilityKind, number> = {
  primer: 15,
  guide: 17,
  fragment: 20,
  construct: 20,
  "plate-row": 1,
};

const DEFAULT_MAX_LENGTH: Record<OrderabilityKind, number> = {
  primer: 80,
  guide: 30,
  fragment: 20000,
  construct: 1000000,
  "plate-row": 1000000,
};

const DEFAULT_GC_MIN: Record<OrderabilityKind, number> = {
  primer: 20,
  guide: 20,
  fragment: 15,
  construct: 15,
  "plate-row": 0,
};

const DEFAULT_GC_MAX: Record<OrderabilityKind, number> = {
  primer: 80,
  guide: 80,
  fragment: 85,
  construct: 85,
  "plate-row": 100,
};

const DEFAULT_HOMOPOLYMER_MAX: Record<OrderabilityKind, number> = {
  primer: 5,
  guide: 5,
  fragment: 8,
  construct: 10,
  "plate-row": 10,
};

const DEFAULT_REQUIRED_FIELDS: Partial<Record<OrderabilityKind, string[]>> = {
  "plate-row": ["sku", "scale"],
};

const DEFAULT_ALLOWED_MODIFICATION_MARKERS = new Set([
  "/5Phos/",
  "/3Phos/",
  "/5Bio/",
  "/3Bio/",
  "/5Cy3/",
  "/3Cy3/",
  "/5Cy5/",
  "/3Cy5/",
  "/iSp18/",
  "/ideoxyI/",
]);

const DNA_BASES = new Set(["A", "C", "G", "T", "U"]);
const AMBIGUOUS_BASES = new Set(["N", "R", "Y", "S", "W", "K", "M", "B", "D", "H", "V"]);
const VALID_BASES = new Set(Array.from(DNA_BASES).concat(Array.from(AMBIGUOUS_BASES)));

export function buildOrderabilityReport(input: OrderabilityReportInput): OrderabilityReport {
  const queued = collectItems(input);
  const wellCounts = countWells(queued);
  const items = queued.map((item) => evaluateItem(item, input.vendorConstraints, wellCounts));
  const vendorRows = items.map((item) => item.vendorRow);
  const warnings = items.flatMap((item) => item.warnings.map((warning) => `${item.id}: ${warning}`));
  const summary = summarizeItems(items);

  return {
    items,
    summary,
    vendorRows,
    fasta: serializeOrderabilityFasta(items),
    csv: serializeOrderabilityCsv(vendorRows),
    reviewRequired: summary.needsFix > 0 || summary.blocked > 0 || warnings.length > 0,
    warnings,
  };
}

function collectItems(input: OrderabilityReportInput): QueuedItem[] {
  const items: QueuedItem[] = [];
  pushItems(items, "primer", input.primers);
  pushItems(items, "guide", input.guides);
  pushItems(items, "fragment", input.fragments);
  pushItems(items, "construct", input.constructs);
  const plateRows = input.plateRows ?? [];
  for (let index = 0; index < plateRows.length; index++) {
    const row = plateRows[index];
    const rowType = normalizePlateRowType(row.type ?? row.itemType);
    items.push({ type: rowType, input: row, index });
  }
  return items;
}

function pushItems(items: QueuedItem[], type: OrderabilityKind, values: OrderabilitySequenceInput[] | undefined) {
  const list = values ?? [];
  for (let index = 0; index < list.length; index++) {
    const value = list[index];
    items.push({ type, input: value, index });
  }
}

function normalizePlateRowType(type: OrderabilityKind | undefined): OrderabilityKind {
  if (type === "primer" || type === "guide" || type === "fragment" || type === "construct") {
    return type;
  }
  return "plate-row";
}

function countWells(items: QueuedItem[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) {
    const well = normalizeWell(item.input.well);
    if (!well) continue;
    counts.set(well, (counts.get(well) ?? 0) + 1);
  }
  return counts;
}

function evaluateItem(
  queued: QueuedItem,
  constraints: VendorConstraints | undefined,
  wellCounts: Map<string, number>,
): OrderabilityReportItem {
  const input = queued.input;
  const type = queued.type;
  const id = String(input.id || input.name || `${type}-${queued.index + 1}`);
  const name = String(input.name || input.id || `${type} ${queued.index + 1}`);
  const sequence = String(input.sequence ?? "");
  const well = normalizeWell(input.well);
  const reasons: OrderabilityReason[] = [];
  const warnings: string[] = [];
  const allowedMods = new Set([
    ...Array.from(DEFAULT_ALLOWED_MODIFICATION_MARKERS),
    ...(constraints?.allowedModificationMarkers ?? []),
  ]);
  const markerResult = stripModificationMarkers(sequence, input.modifications ?? [], allowedMods);
  const normalizedSequence = normalizeSequence(markerResult.sequenceWithoutMarkers);
  const length = normalizedSequence.length;
  const gcPercent = length > 0 ? roundOne(100 * countGc(normalizedSequence) / length) : null;

  for (const marker of markerResult.unsupportedMarkers) {
    addReason(reasons, "unsupported_modification_marker", "block", `Unsupported modification marker: ${marker}`);
  }
  if (sequence.trim().length === 0) {
    addReason(reasons, "missing_sequence", "block", "Missing sequence.");
  }

  const invalidBases = collectInvalidBases(normalizedSequence);
  if (invalidBases.length > 0) {
    addReason(reasons, "invalid_bases", "block", `Invalid bases: ${formatBasePositions(invalidBases)}.`);
  }

  const ambiguousBases = collectAmbiguousBases(normalizedSequence);
  if (ambiguousBases.length > 0) {
    addReason(reasons, "ambiguous_bases", "fix", `Ambiguous bases require review: ${formatBasePositions(ambiguousBases)}.`);
  }

  const minLength = constraints?.minLength?.[type] ?? DEFAULT_MIN_LENGTH[type];
  const maxLength = constraints?.maxLength?.[type] ?? DEFAULT_MAX_LENGTH[type];
  if (length > 0 && length < minLength) {
    addReason(reasons, "too_short", "fix", `Length ${length} bp is below minimum ${minLength} bp for ${type}.`);
  }
  if (length > maxLength) {
    addReason(reasons, "too_long", "fix", `Length ${length} bp exceeds maximum ${maxLength} bp for ${type}.`);
  }

  const gcMin = constraints?.gcMin?.[type] ?? DEFAULT_GC_MIN[type];
  const gcMax = constraints?.gcMax?.[type] ?? DEFAULT_GC_MAX[type];
  if (gcPercent !== null && gcPercent < gcMin) {
    addReason(reasons, "gc_too_low", "fix", `GC ${gcPercent}% is below minimum ${gcMin}% for ${type}.`);
  }
  if (gcPercent !== null && gcPercent > gcMax) {
    addReason(reasons, "gc_too_high", "fix", `GC ${gcPercent}% exceeds maximum ${gcMax}% for ${type}.`);
  }

  const homopolymerMax = constraints?.homopolymerMax?.[type] ?? DEFAULT_HOMOPOLYMER_MAX[type];
  const homopolymer = longestHomopolymer(normalizedSequence);
  if (homopolymer.length > homopolymerMax) {
    addReason(
      reasons,
      "homopolymer",
      "fix",
      `Homopolymer ${homopolymer.base.repeat(homopolymer.length)} at position ${homopolymer.start} exceeds maximum ${homopolymerMax}.`,
    );
  }

  if (well && (wellCounts.get(well) ?? 0) > 1) {
    addReason(reasons, "duplicate_well", "block", `Duplicate well assignment: ${well}.`);
  }

  for (const field of requiredFieldsFor(type, constraints)) {
    if (!hasVendorField(input.vendorFields, field)) {
      addReason(reasons, "missing_vendor_field", "fix", `Missing vendor field: ${field}.`);
    }
  }

  for (const offTarget of input.offTargetWarnings ?? []) {
    const severity = offTarget.severity ?? "low";
    const message = offTarget.message || defaultOffTargetMessage(severity, offTarget.count);
    if (severity === "critical" || severity === "high") {
      addReason(reasons, "off_target_high", "block", `High-severity off-target warning: ${message}`);
    } else if (severity === "medium") {
      addReason(reasons, "off_target_medium", "fix", `Medium-severity off-target warning: ${message}`);
    } else {
      const warning = `Low-severity off-target warning: ${message}`;
      warnings.push(warning);
      addReason(reasons, "off_target_low", "warning", warning);
    }
  }

  const status = statusFromReasons(reasons);
  const vendorRow: OrderabilityVendorRow = {
    itemId: id,
    type,
    name,
    well: well ?? "",
    status,
    sequence: normalizedSequence,
    length,
    gcPercent,
    reasons: reasons.filter((reason) => reason.severity !== "warning").map((reason) => reason.message).join("; "),
    warnings: warnings.join("; "),
    vendor: String(input.vendor ?? ""),
  };

  return {
    id,
    type,
    name,
    well,
    sequence,
    normalizedSequence,
    length,
    gcPercent,
    status,
    reasons,
    warnings,
    vendorRow,
  };
}

function stripModificationMarkers(sequence: string, explicitMarkers: string[], allowedMods: Set<string>) {
  const unsupportedMarkers: string[] = [];
  let sequenceWithoutMarkers = sequence;
  const slashMarkers = sequence.match(/\/[^/\s]+\/|\/[^/\s]+/g) ?? [];
  const bracketMarkers = sequence.match(/\[[^\]]+\]/g) ?? [];
  const markers = [...explicitMarkers, ...slashMarkers, ...bracketMarkers];

  for (const marker of markers) {
    if (!allowedMods.has(marker)) unsupportedMarkers.push(marker);
  }
  for (const marker of slashMarkers) {
    sequenceWithoutMarkers = sequenceWithoutMarkers.split(marker).join("");
  }
  for (const marker of bracketMarkers) {
    sequenceWithoutMarkers = sequenceWithoutMarkers.split(marker).join("");
  }

  return {
    sequenceWithoutMarkers,
    unsupportedMarkers: unique(unsupportedMarkers),
  };
}

function normalizeSequence(sequence: string): string {
  return sequence.replace(/\s+/g, "").replace(/-/g, "").toUpperCase();
}

function collectInvalidBases(sequence: string): Array<{ base: string; position: number }> {
  const invalid: Array<{ base: string; position: number }> = [];
  for (let i = 0; i < sequence.length; i++) {
    const base = sequence[i];
    if (!VALID_BASES.has(base)) invalid.push({ base, position: i + 1 });
  }
  return invalid;
}

function collectAmbiguousBases(sequence: string): Array<{ base: string; position: number }> {
  const ambiguous: Array<{ base: string; position: number }> = [];
  for (let i = 0; i < sequence.length; i++) {
    const base = sequence[i];
    if (AMBIGUOUS_BASES.has(base)) ambiguous.push({ base, position: i + 1 });
  }
  return ambiguous;
}

function formatBasePositions(values: Array<{ base: string; position: number }>): string {
  return values.slice(0, 12).map((value) => `${value.base}@${value.position}`).join(", ")
    + (values.length > 12 ? `, +${values.length - 12} more` : "");
}

function countGc(sequence: string): number {
  let count = 0;
  for (const base of sequence) {
    if (base === "G" || base === "C") count++;
  }
  return count;
}

function longestHomopolymer(sequence: string): { base: string; length: number; start: number } {
  let best = { base: "", length: 0, start: 0 };
  let currentBase = "";
  let currentLength = 0;
  let currentStart = 0;
  for (let i = 0; i < sequence.length; i++) {
    const base = sequence[i];
    if (base === currentBase) {
      currentLength++;
    } else {
      currentBase = base;
      currentLength = 1;
      currentStart = i + 1;
    }
    if (currentLength > best.length) {
      best = { base, length: currentLength, start: currentStart };
    }
  }
  return best;
}

function requiredFieldsFor(type: OrderabilityKind, constraints: VendorConstraints | undefined): string[] {
  return constraints?.requiredFields?.[type] ?? DEFAULT_REQUIRED_FIELDS[type] ?? [];
}

function hasVendorField(fields: Record<string, unknown> | undefined, field: string): boolean {
  if (!fields || !(field in fields)) return false;
  const value = fields[field];
  if (value === null || value === undefined) return false;
  if (typeof value === "string" && value.trim() === "") return false;
  return true;
}

function defaultOffTargetMessage(severity: OffTargetSeverity, count: number | undefined): string {
  if (typeof count === "number") return `${count} ${severity}-severity potential off-target hit${count === 1 ? "" : "s"}`;
  return `${severity}-severity potential off-target hit`;
}

function addReason(
  reasons: OrderabilityReason[],
  code: string,
  severity: OrderabilityReasonSeverity,
  message: string,
) {
  reasons.push({ code, severity, message });
}

function statusFromReasons(reasons: OrderabilityReason[]): OrderabilityStatus {
  if (reasons.some((reason) => reason.severity === "block")) return "Blocked";
  if (reasons.some((reason) => reason.severity === "fix")) return "Needs Fix";
  return "Orderable";
}

function summarizeItems(items: OrderabilityReportItem[]): OrderabilitySummary {
  return {
    total: items.length,
    orderable: items.filter((item) => item.status === "Orderable").length,
    needsFix: items.filter((item) => item.status === "Needs Fix").length,
    blocked: items.filter((item) => item.status === "Blocked").length,
    warnings: items.reduce((sum, item) => sum + item.warnings.length, 0),
  };
}

export function serializeOrderabilityFasta(items: OrderabilityReportItem[]): string {
  const records = items
    .filter((item) => item.status !== "Blocked" && item.normalizedSequence.length > 0)
    .map((item) => ({
      name: fastaHeader(item),
      sequence: item.normalizedSequence,
    }));
  // Default wrap = 70 (NCBI standard). Previous implementation used 80 with no
  // documented reason; unified to 70 for consistency with the rest of the
  // plugin's FASTA emitters.
  return emitMultiFasta(records);
}

function fastaHeader(item: OrderabilityReportItem): string {
  return [item.id, item.type, item.status].map((part) => sanitizeFastaHeader(part)).join("|");
}

function sanitizeFastaHeader(value: string): string {
  return value.replace(/[\r\n>]/g, " ").trim();
}

export function serializeOrderabilityCsv(rows: OrderabilityVendorRow[]): string {
  const header = [
    "itemId",
    "type",
    "name",
    "well",
    "status",
    "sequence",
    "length",
    "gcPercent",
    "reasons",
    "warnings",
    "vendor",
  ];
  const body = rows.map((row) => [
    row.itemId,
    row.type,
    row.name,
    row.well,
    row.status,
    row.sequence,
    String(row.length),
    row.gcPercent === null ? "" : String(row.gcPercent),
    row.reasons,
    row.warnings,
    row.vendor,
  ]);
  return [header, ...body].map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

function csvCell(value: string): string {
  const safe = neutralizeSpreadsheetFormula(value);
  if (/[",\r\n]/.test(safe)) return `"${safe.replace(/"/g, '""')}"`;
  return safe;
}

function normalizeWell(well: string | undefined): string | undefined {
  const normalized = String(well ?? "").trim().toUpperCase();
  return normalized || undefined;
}

function roundOne(value: number): number {
  return Math.round(value * 10) / 10;
}

function unique(values: string[]): string[] {
  return Array.from(new Set(values));
}
