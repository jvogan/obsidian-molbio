/**
 * plate-map.ts - Pure plate map model, CSV round-trip, and Notion projection.
 *
 * The UI, Notion sync add-on, protocol exporters, and agents should all call
 * this module rather than re-parsing well addresses independently.
 */

import { neutralizeSpreadsheetFormula } from "./plasmid/feature-table-csv";
import { parseDelimitedTable } from "./util/delimited-records";

export type PlateFormat = "96" | "384";
export type PlateWellStatus = "planned" | "loaded" | "running" | "complete" | "failed" | "empty";
const PLATE_WELL_STATUSES: readonly PlateWellStatus[] = ["planned", "loaded", "running", "complete", "failed", "empty"];

export interface PlateWellInput {
  well: string;
  sampleId?: string;
  inventoryId?: string;
  constructPath?: string;
  tracePath?: string;
  status?: PlateWellStatus | string;
  barcode?: string;
  notes?: string;
}

export interface PlateWell extends PlateWellInput {
  well: string;
  row: string;
  column: number;
  status: PlateWellStatus;
}

export interface PlateMapInput {
  id: string;
  title?: string;
  format?: PlateFormat | string;
  wells?: readonly PlateWellInput[];
  createdAt?: string;
}

export interface PlateMap {
  id: string;
  title: string;
  format: PlateFormat;
  rows: number;
  columns: number;
  createdAt: string;
  wells: PlateWell[];
  conflicts: PlateMapConflict[];
  warnings: string[];
  notionRows: PlateMapNotionRow[];
}

export interface PlateMapConflict {
  well: string;
  reason: string;
  first?: PlateWellInput;
  duplicate?: PlateWellInput;
}

export interface PlateMapNotionRow {
  molbioId: string;
  plateId: string;
  plateTitle: string;
  well: string;
  row: string;
  column: number;
  format: PlateFormat;
  status: PlateWellStatus;
  sampleId?: string;
  inventoryId?: string;
  constructPath?: string;
  tracePath?: string;
  barcode?: string;
  notes?: string;
}

export function plateDimensions(format: PlateFormat | string | undefined): { format: PlateFormat; rows: number; columns: number } {
  const clean = String(format ?? "96").trim();
  if (clean === "384") return { format: "384", rows: 16, columns: 24 };
  return { format: "96", rows: 8, columns: 12 };
}

export function positionToWell(rowIndex: number, column: number, format: PlateFormat | string = "96"): string {
  const dims = plateDimensions(format);
  if (!Number.isInteger(rowIndex) || rowIndex < 0 || rowIndex >= dims.rows) {
    throw new Error(`rowIndex must be 0..${dims.rows - 1}`);
  }
  if (!Number.isInteger(column) || column < 1 || column > dims.columns) {
    throw new Error(`column must be 1..${dims.columns}`);
  }
  return `${String.fromCharCode(65 + rowIndex)}${column}`;
}

export function wellToPosition(well: string, format: PlateFormat | string = "96"): { row: string; rowIndex: number; column: number; well: string } {
  const dims = plateDimensions(format);
  const match = String(well ?? "").trim().toUpperCase().match(/^([A-Z])0*([1-9][0-9]?)$/);
  if (!match) throw new Error(`Invalid well address "${String(well)}"`);
  const row = match[1];
  const rowIndex = row.charCodeAt(0) - 65;
  const column = Number(match[2]);
  if (rowIndex < 0 || rowIndex >= dims.rows || column < 1 || column > dims.columns) {
    throw new Error(`Well ${row}${column} is outside a ${dims.format}-well plate`);
  }
  return { row, rowIndex, column, well: `${row}${column}` };
}

export function buildPlateMap(input: PlateMapInput): PlateMap {
  if (!input || typeof input !== "object") throw new Error("plate map input is required");
  const id = cleanString(input.id);
  if (!id) throw new Error("plate map id is required");
  const dims = plateDimensions(input.format);
  const createdAt = normalizeIso(input.createdAt) ?? new Date().toISOString();
  const title = cleanString(input.title) || id;
  const warnings: string[] = [];
  const conflicts: PlateMapConflict[] = [];
  const byWell = new Map<string, PlateWell>();

  for (const raw of input.wells ?? []) {
    try {
      const pos = wellToPosition(raw.well, dims.format);
      if (byWell.has(pos.well)) {
        conflicts.push({
          well: pos.well,
          reason: "duplicate-well",
          first: byWell.get(pos.well),
          duplicate: raw,
        });
        continue;
      }
      byWell.set(pos.well, {
        ...raw,
        well: pos.well,
        row: pos.row,
        column: pos.column,
        status: normalizeWellStatus(raw.status),
        sampleId: cleanOptional(raw.sampleId),
        inventoryId: cleanOptional(raw.inventoryId),
        constructPath: cleanOptional(raw.constructPath),
        tracePath: cleanOptional(raw.tracePath),
        barcode: cleanOptional(raw.barcode),
        notes: cleanOptional(raw.notes),
      });
    } catch (err) {
      warnings.push(err instanceof Error ? err.message : String(err));
    }
  }

  const wells = [...byWell.values()].sort(compareWells);
  return {
    id,
    title,
    format: dims.format,
    rows: dims.rows,
    columns: dims.columns,
    createdAt,
    wells,
    conflicts,
    warnings,
    notionRows: wells.map((well) => plateWellToNotionRow(id, title, dims.format, well)),
  };
}

type PlateField = keyof PlateWellInput;

/** Header spellings (lowercase letters and digits only) that fill each plate-map field. */
const PLATE_FIELD_HEADERS: Record<PlateField, readonly string[]> = {
  well: ["well", "position"],
  sampleId: ["sampleid", "sample"],
  inventoryId: ["inventoryid", "inventory"],
  constructPath: ["constructpath", "construct", "plasmidpath", "plasmid"],
  tracePath: ["tracepath", "trace", "sanger"],
  status: ["status"],
  barcode: ["barcode"],
  notes: ["notes"],
};
const PLATE_FIELDS = Object.keys(PLATE_FIELD_HEADERS) as PlateField[];
/** Whether an imported worksheet header maps to a saved plate field. */
export function isPlateMapFieldHeader(header: string): boolean {
  const normalized = normalizeHeader(header);
  return PLATE_FIELDS.some(field => PLATE_FIELD_HEADERS[field].includes(normalized));
}
const MAX_ROW_ERRORS = 5;

export interface PlateMapTableOptions extends Omit<PlateMapInput, "wells"> {
  /** Names a table row in messages, e.g. "Worksheet row 12" for a row that came from a sheet. */
  rowLabel?: (rowNumber: number) => string;
}

export interface PlateMapTable {
  /** Wells read from every usable row. Do not save it while `errors` is not empty. */
  plate: PlateMap;
  /** Problems that make the table unsafe to save, each naming its row or column. */
  errors: string[];
  /** Named columns that carry values but fill no plate-map field, so they are not imported. */
  ignoredColumns: string[];
}

/**
 * Read a plate table from CSV, TSV, semicolon-separated text or an Excel paste.
 * The shared delimiter lexer picks the separator and keeps quoted cells, so
 * every value stays the text that was in the file (a barcode of 00123 is not 123).
 * Columns keep the meaning their header gives them; a value in a column with no
 * recognised name is reported instead of being guessed or dropped.
 */
export function readPlateMapTable(text: string, opts: PlateMapTableOptions): PlateMapTable {
  const { rowLabel = (rowNumber: number) => `Row ${rowNumber}`, ...plateOpts } = opts;
  const errors: string[] = [];
  const table = parseDelimitedTable(String(text ?? ""));
  const unclosed = table.rows.find((row) => row.endedInQuotes);
  if (unclosed) {
    errors.push(`Unterminated quoted CSV cell in ${rowLabel(unclosed.rowNumber)}: its opening quote is never closed.`);
  }
  for (const row of table.rows) {
    if (row.textAfterQuote) errors.push(`${rowLabel(row.rowNumber)}: unexpected text after a closing quote; correct the quoted cell before saving.`);
  }
  const rows = table.rows.filter((row) => !row.endedInQuotes && !row.textAfterQuote);
  const empty = (): PlateMapTable => ({ plate: buildPlateMap({ ...plateOpts, wells: [] }), errors, ignoredColumns: [] });
  if (rows.length === 0) return empty();

  const [headerRow, ...bodyRows] = rows;
  const headerCells = headerRow.cells;
  const header = headerCells.map((cell) => normalizeHeader(cell));
  // Spreadsheet exports pad rows with empty header cells; they carry nothing, so they are skipped.
  const seenHeaders = new Set<string>();
  for (let i = 0; i < header.length; i++) {
    if (!header[i]) continue;
    if (seenHeaders.has(header[i])) {
      errors.push(`Duplicate plate column "${headerCells[i]}" at column ${i + 1}; rename or remove it.`);
      return empty();
    }
    seenHeaders.add(header[i]);
  }
  const columnOf: Partial<Record<PlateField, number>> = {};
  for (const field of PLATE_FIELDS) {
    const matches = header.flatMap((name, i) => (name && PLATE_FIELD_HEADERS[field].includes(name) ? [i] : []));
    if (matches.length > 1) {
      const names = matches.map((i) => `"${headerCells[i]}" (column ${i + 1})`).join(" and ");
      errors.push(`Columns ${names} both fill ${field}; keep one.`);
      return empty();
    }
    if (matches.length === 1) columnOf[field] = matches[0];
  }

  const dataRows = bodyRows.filter((row) => row.cells.some((cell) => cell.trim()));
  // A header being typed (sampleId, barcode...) is not yet an error; rows under it, or a first row
  // that names no plate field at all (pasted data without its header), are.
  const namesAPlateField = header.some((name) => name && PLATE_FIELDS.some((field) => PLATE_FIELD_HEADERS[field].includes(name)));
  const looksLikeData = headerCells.filter(Boolean).length >= 2 && !namesAPlateField;
  if ((dataRows.length || looksLikeData) && columnOf.well === undefined) {
    const found = headerCells.filter(Boolean).join(" | ").slice(0, 120) || "(blank)";
    errors.push(
      `No "well" or "position" column. The first row must name the columns (${PLATE_FIELDS.join(", ")}). Found: ${found}.`,
    );
    return empty();
  }

  const mappedColumns = new Set(Object.values(columnOf));
  const carriesValues = new Set<number>();
  const rowErrors: string[] = [];
  const rowWarnings: string[] = [];
  const dims = plateDimensions(plateOpts.format);
  const wells: PlateWellInput[] = [];
  for (const row of dataRows) {
    const label = rowLabel(row.rowNumber);
    const cells = row.cells;
    if (cells.length === 1 && header.length > 1 && /[\t,;]/.test(cells[0])) {
      rowErrors.push(`${label}: one cell holds tabs, commas or semicolons but the header row has ${header.length} columns. Use one delimiter on every row.`);
      continue;
    }
    // The raw header decides whether a column is named: "#" or a non-Latin name is a name, though it normalises to nothing.
    const unnamed = cells.findIndex((cell, i) => !headerCells[i] && cell.trim());
    if (unnamed >= 0) {
      rowErrors.push(`${label}: column ${unnamed + 1} has a value but no column name. Name it in the header row, clear the value, or quote a cell that contains commas or tabs.`);
      continue;
    }
    cells.forEach((cell, i) => { if (cell.trim()) carriesValues.add(i); });
    const field = (name: PlateField): string | undefined => {
      const column = columnOf[name];
      return column === undefined ? undefined : cells[column] ?? "";
    };
    const well = field("well") ?? "";
    const status = cleanString(field("status")).toLowerCase();
    if (status && !PLATE_WELL_STATUSES.includes(status as PlateWellStatus)) {
      rowErrors.push(`${label}, well ${well || "(blank)"}: unknown status "${field("status")}". Use ${PLATE_WELL_STATUSES.join(", ")}, or leave it blank for planned.`);
      continue;
    }
    try {
      wellToPosition(well, dims.format);
    } catch (err) {
      rowWarnings.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    wells.push({
      well,
      sampleId: field("sampleId"),
      inventoryId: field("inventoryId"),
      constructPath: field("constructPath"),
      tracePath: field("tracePath"),
      status,
      barcode: field("barcode"),
      notes: field("notes"),
    });
  }
  errors.push(...rowErrors.slice(0, MAX_ROW_ERRORS));
  if (rowErrors.length > MAX_ROW_ERRORS) errors.push(`${rowErrors.length - MAX_ROW_ERRORS} more rows have the same kind of problem.`);

  const plate = buildPlateMap({ ...plateOpts, wells });
  plate.warnings.push(...rowWarnings);
  const ignoredColumns = headerCells.flatMap((name, i) => (name && !mappedColumns.has(i) && carriesValues.has(i) ? [name] : []));
  return { plate, errors, ignoredColumns };
}

/** Parse a plate table, throwing the first problem. The Plate map dialog uses readPlateMapTable to show all of them. */
export function parsePlateMapCsv(csv: string, opts: Omit<PlateMapInput, "wells">): PlateMap {
  const { plate, errors } = readPlateMapTable(csv, opts);
  if (errors.length) throw new Error(errors[0]);
  return plate;
}

export function exportPlateMapCsv(map: PlateMap): string {
  const header = ["well", "sampleId", "inventoryId", "constructPath", "tracePath", "status", "barcode", "notes"];
  const lines = [header.join(",")];
  for (const well of map.wells) {
    lines.push([
      well.well,
      well.sampleId ?? "",
      well.inventoryId ?? "",
      well.constructPath ?? "",
      well.tracePath ?? "",
      well.status,
      well.barcode ?? "",
      well.notes ?? "",
    ].map(csvCell).join(","));
  }
  return `${lines.join("\n")}\n`;
}

function plateWellToNotionRow(plateId: string, plateTitle: string, format: PlateFormat, well: PlateWell): PlateMapNotionRow {
  return {
    molbioId: `plate:${plateId}:${well.well}`,
    plateId,
    plateTitle,
    well: well.well,
    row: well.row,
    column: well.column,
    format,
    status: well.status,
    sampleId: well.sampleId,
    inventoryId: well.inventoryId,
    constructPath: well.constructPath,
    tracePath: well.tracePath,
    barcode: well.barcode,
    notes: well.notes,
  };
}

function compareWells(a: PlateWell, b: PlateWell): number {
  return a.row.localeCompare(b.row) || a.column - b.column;
}

function normalizeWellStatus(value: unknown): PlateWellStatus {
  const clean = cleanString(value).toLowerCase();
  if (PLATE_WELL_STATUSES.includes(clean as PlateWellStatus)) return clean as PlateWellStatus;
  return "planned";
}

function csvCell(value: string): string {
  const safe = neutralizeSpreadsheetFormula(value);
  if (!/[",\n\r]/.test(safe)) return safe;
  return `"${safe.replace(/"/g, "\"\"")}"`;
}

function normalizeHeader(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function cleanString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function cleanOptional(value: unknown): string | undefined {
  const clean = cleanString(value);
  return clean || undefined;
}

function normalizeIso(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}
