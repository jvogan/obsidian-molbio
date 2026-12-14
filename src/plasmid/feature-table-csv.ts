/**
 * feature-table-csv.ts — Serialize a plasmid's feature list to CSV.
 *
 * Columns (header row + one row per feature):
 *   name, type, start, end, length, strand, color
 *
 * "length" accounts for origin-wrapping features on circular plasmids:
 *   forward/unstranded: length = end - start + 1
 *   wrapped (end < start, circular):  length = plasmid.length - start + end + 1
 *
 * "color" is the CSS variable name from colorVarForType, e.g.
 * "--molbio-color-CDS". If the feature has an explicit color override that
 * value is used instead.
 *
 * Name fields are RFC 4180 escaped: if the value contains a comma, double-
 * quote, or newline it is wrapped in double-quotes and internal double-quotes
 * are doubled.
 */

import type { Feature, Plasmid } from "./types";
import { colorVarForType } from "./colors";

export type FeatureTableDelimiter = "," | "\t";
export type FeatureTableLineEnding = "\n" | "\r\n";
export type FeatureTableStrandStyle = "symbols" | "signed" | "words";
export type FeatureTableColumnId =
  | "color"
  | "direction"
  | "end"
  | "id"
  | "length"
  | "location"
  | "name"
  | "notes"
  | "start"
  | "strand"
  | "type";

export interface FeatureTableSerializeOptions {
  delimiter?: FeatureTableDelimiter;
  includeHeader?: boolean;
  lineEnding?: FeatureTableLineEnding;
  strandStyle?: FeatureTableStrandStyle;
  columns?: readonly FeatureTableColumnId[];
  /**
   * Neutralize untrusted text cells that spreadsheet applications may treat
   * as formulas. Defaults to true for user-facing exports. Set false only for
   * a raw machine-to-machine RFC-style export.
   */
  spreadsheetSafe?: boolean;
}

const DEFAULT_COLUMNS: readonly FeatureTableColumnId[] = Object.freeze([
  "name",
  "type",
  "start",
  "end",
  "length",
  "strand",
  "color",
]);

const COLUMN_SET = new Set<FeatureTableColumnId>([
  "color",
  "direction",
  "end",
  "id",
  "length",
  "location",
  "name",
  "notes",
  "start",
  "strand",
  "type",
]);

// ── RFC 4180 field escaping ───────────────────────────────────────────────────

/**
 * Escape a single CSV field per RFC 4180.
 * Wraps the value in double-quotes if it contains a comma, double-quote, or
 * newline. Internal double-quotes are doubled ("").
 */
export function escapeDelimitedField(value: string, delimiter: FeatureTableDelimiter): string {
  if (value.includes(delimiter) || value.includes('"') || value.includes("\n") || value.includes("\r")) {
    return '"' + value.replace(/"/g, '""') + '"';
  }
  return value;
}

const UNTRUSTED_TEXT_COLUMNS = new Set<FeatureTableColumnId>([
  "id",
  "name",
  "notes",
  "type",
]);

/**
 * Prefix text that spreadsheet applications could evaluate as a formula.
 *
 * This is intentionally shared by every user-facing CSV export. Keep the
 * raw machine-readable feature-table mode available through
 * `spreadsheetSafe: false`, but do not reimplement this policy in individual
 * views: a notebook name, feature label, or enzyme name can be just as
 * untrusted as a feature-table cell.
 */
export function neutralizeSpreadsheetFormula(value: string): string {
  return /^[\u0000-\u0020]*[=+\-@]/.test(value) ? `'${value}` : value;
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Convert a Plasmid's feature list to a CSV string.
 *
 * Returns a string with CRLF line endings (RFC 4180) and a header row.
 * Empty feature list → returns header row only.
 */
export function serializeFeaturesToCsv(
  plasmid: Plasmid,
  options: FeatureTableSerializeOptions = {},
): string {
  const delimiter = options.delimiter === "\t" ? "\t" : ",";
  const lineEnding = options.lineEnding === "\n" ? "\n" : "\r\n";
  const strandStyle = isStrandStyle(options.strandStyle) ? options.strandStyle : "symbols";
  const columns = normalizeColumns(options.columns);
  const spreadsheetSafe = options.spreadsheetSafe !== false;
  if (columns.length === 0) return "";

  const rows: string[] = [];
  if (options.includeHeader !== false) {
    rows.push(columns.join(delimiter));
  }

  for (const feature of plasmid.features) {
    rows.push(columns
      .map((column) => {
        const raw = featureColumnValue(plasmid, feature, column, strandStyle);
        const isUserControlledText = UNTRUSTED_TEXT_COLUMNS.has(column)
          || (column === "color" && feature.color !== undefined);
        const safe = spreadsheetSafe && isUserControlledText
          ? neutralizeSpreadsheetFormula(raw)
          : raw;
        return escapeDelimitedField(safe, delimiter);
      })
      .join(delimiter));
  }

  return rows.length > 0 ? rows.join(lineEnding) + lineEnding : "";
}

function normalizeColumns(columns: readonly FeatureTableColumnId[] | undefined): FeatureTableColumnId[] {
  const source = columns ?? DEFAULT_COLUMNS;
  const result: FeatureTableColumnId[] = [];
  for (const column of source) {
    if (COLUMN_SET.has(column) && !result.includes(column)) result.push(column);
  }
  return result;
}

function featureColumnValue(
  plasmid: Plasmid,
  feature: Feature,
  column: FeatureTableColumnId,
  strandStyle: FeatureTableStrandStyle,
): string {
  switch (column) {
    case "color":
      return feature.color ?? colorVarForType(feature.type);
    case "direction":
      return strandWord(feature.strand);
    case "end":
      return String(feature.end);
    case "id":
      return feature.id ?? "";
    case "length":
      return String(featureLength(plasmid, feature));
    case "location":
      return formatLocation(plasmid, feature);
    case "name":
      return feature.name;
    case "notes":
      return feature.notes ?? "";
    case "start":
      return String(feature.start);
    case "strand":
      return formatStrand(feature.strand, strandStyle);
    case "type":
      return feature.type;
  }
}

function featureLength(plasmid: Plasmid, feature: Feature): number {
  if (feature.end < feature.start && plasmid.topology === "circular") {
    return plasmid.length - feature.start + feature.end + 1;
  }
  return feature.end - feature.start + 1;
}

function formatLocation(plasmid: Plasmid, feature: Feature): string {
  const wraps = feature.end < feature.start && plasmid.topology === "circular";
  const inner = wraps
    ? `join(${feature.start}..${plasmid.length},1..${feature.end})`
    : `${feature.start}..${feature.end}`;
  return feature.strand === -1 ? `complement(${inner})` : inner;
}

function formatStrand(strand: Feature["strand"], style: FeatureTableStrandStyle): string {
  if (style === "signed") return strand === 1 ? "+1" : strand === -1 ? "-1" : "0";
  if (style === "words") return strandWord(strand);
  return strand === 1 ? "+" : strand === -1 ? "-" : ".";
}

function strandWord(strand: Feature["strand"]): string {
  return strand === 1 ? "forward" : strand === -1 ? "reverse" : "none";
}

function isStrandStyle(value: unknown): value is FeatureTableStrandStyle {
  return value === "symbols" || value === "signed" || value === "words";
}
