/** Local, values-only intake for delimited text and Excel workbooks. */
export const TABULAR_FILE_ACCEPT = ".csv,.tsv,.txt,.xlsx,text/csv,text/tab-separated-values,text/plain,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const MAX_TABULAR_FILE_BYTES = 8 * 1024 * 1024;

const MAX_XML_BYTES = 8 * 1024 * 1024;
const MAX_SHEET_CELLS = 150_000;
const MAX_SHEET_COLUMNS = 256;
const MAX_SHEET_ROWS = 10_000;

/** Optional explicit size and cell budgets for high-volume tabular imports. */
export interface TabularImportBudget {
  readonly maxBytes?: number;
  readonly maxXmlBytes?: number;
  readonly maxRows?: number;
  readonly maxCells?: number;
}

interface ResolvedTabularBudget {
  readonly maxBytes: number;
  readonly maxXmlBytes: number;
  readonly maxRows: number;
  readonly maxCells: number;
}

function positiveBudget(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

function resolveTabularBudget(options?: TabularImportBudget): ResolvedTabularBudget {
  const maxBytes = positiveBudget(options?.maxBytes, MAX_TABULAR_FILE_BYTES);
  const maxRows = positiveBudget(options?.maxRows, MAX_SHEET_ROWS);
  const maxCells = positiveBudget(options?.maxCells, MAX_SHEET_CELLS);
  const expanded = options?.maxBytes !== undefined || options?.maxRows !== undefined || options?.maxCells !== undefined;
  const defaultXmlBytes = expanded
    ? Math.max(MAX_XML_BYTES, maxBytes * 2, Math.min(64 * 1024 * 1024, maxCells * 64))
    : MAX_XML_BYTES;
  const maxXmlBytes = positiveBudget(options?.maxXmlBytes, defaultXmlBytes);
  return { maxBytes, maxXmlBytes, maxRows, maxCells };
}

function formatByteLimitMb(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return Number.isInteger(mb) ? `${mb} MB` : `${mb.toFixed(1)} MB`;
}

export interface WorksheetCellError {
  /** Zero-based column in this view. The address always identifies the original Excel cell. */
  column: number;
  address: string;
  value: string;
}

export interface TabularWorksheet {
  /** Populated zero-based columns that the workbook marks hidden. */
  readonly hiddenColumns?: readonly number[];
  /** Original Excel column indexes for the columns in a filtered view. */
  readonly sourceColumns?: readonly number[];
  readonly rows: readonly { rowNumber: number; cells: readonly string[]; hidden?: boolean; errors?: readonly WorksheetCellError[] }[];
  readonly warnings: readonly string[];
}

const visibleColumnViews = new WeakMap<TabularWorksheet, TabularWorksheet>();

/** Project an immutable sheet once per import, retaining its physical error addresses and row numbers. */
export function worksheetColumnView(sheet: TabularWorksheet, includeHiddenColumns: boolean): TabularWorksheet {
  if (includeHiddenColumns || !sheet.hiddenColumns?.length) return sheet;
  const existing = visibleColumnViews.get(sheet);
  if (existing) return existing;
  const hidden = new Set(sheet.hiddenColumns);
  const width = sheet.rows.reduce((max, row) => Math.max(max, row.cells.length), 0);
  const sourceColumns = Array.from({ length: width }, (_, column) => column).filter(column => !hidden.has(column));
  const projectedIndex = new Map(sourceColumns.map((column, index) => [column, index]));
  let errorCount = 0;
  const rows = sheet.rows.map(({ cells, errors, ...row }) => {
    const visibleErrors: WorksheetCellError[] = [];
    for (const error of errors ?? []) {
      const column = projectedIndex.get(error.column);
      if (column !== undefined) visibleErrors.push({ ...error, column });
    }
    errorCount += visibleErrors.length;
    const visibleCells = cells.filter((_, index) => !hidden.has(index));
    // A hidden value far to the right can leave a long run of empty padding.
    // Keep a sparse data row from appearing wider than its visible headers.
    if (hidden.has(cells.length - 1)) {
      while (visibleCells.length && visibleCells[visibleCells.length - 1] === "") visibleCells.pop();
    }
    return { ...row, cells: visibleCells, ...(visibleErrors.length && { errors: visibleErrors }) };
  });
  const warnings = sheet.warnings.filter(warning => !/cells contain Excel error values/.test(warning));
  if (errorCount) warnings.push(`${errorCount} cells contain Excel error values. Review them before importing.`);
  const view = { rows, warnings, sourceColumns };
  visibleColumnViews.set(sheet, view);
  return view;
}

export interface TabularWorkbook {
  readonly sheets: readonly { name: string; hidden: boolean }[];
  readSheet(index: number): Promise<TabularWorksheet>;
}

export type TabularFile =
  | { kind: "text"; text: string; encodingNotice?: string }
  | { kind: "workbook"; workbook: TabularWorkbook };

export async function readTabularFile(file: File, options?: TabularImportBudget): Promise<TabularFile> {
  const budget = resolveTabularBudget(options);
  if (file.size > budget.maxBytes) throw new Error(`Table file exceeds ${formatByteLimitMb(budget.maxBytes)}. Split it into smaller files.`);
  const extension = /\.([^.]+)$/.exec(file.name)?.[1].toLowerCase();
  if (extension && !["csv", "tsv", "txt", "xlsx"].includes(extension)) {
    throw new Error("Choose a CSV, TSV, TXT or XLSX file. Save other spreadsheet formats as XLSX or CSV first.");
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!bytes.length) throw new Error("The file is empty.");
  if (bytes.length > budget.maxBytes) throw new Error(`Table file exceeds ${formatByteLimitMb(budget.maxBytes)}. Split it into smaller files.`);
  const signature = bytes.length >= 4 ? new DataView(bytes.buffer).getUint32(0, true) : 0;
  if (signature === 0xe011cfd0) throw new Error("Save legacy or encrypted Excel files as an unencrypted XLSX or CSV first.");
  if (signature === 0x04034b50 || signature === 0x06054b50 || extension === "xlsx") {
    return { kind: "workbook", workbook: await openXlsxWorkbook(bytes, options) };
  }
  const table = decodeTableText(bytes);
  if (!table.text.trim()) throw new Error("The file has no table data.");
  return { kind: "text", ...table };
}

function decodeTableText(bytes: Uint8Array): { text: string; encodingNotice?: string } {
  const utf16LE = bytes[0] === 0xff && bytes[1] === 0xfe;
  const utf16BE = bytes[0] === 0xfe && bytes[1] === 0xff;
  let text: string;
  let encodingNotice: string | undefined;
  if (utf16LE || utf16BE) {
    text = new TextDecoder(utf16LE ? "utf-16le" : "utf-16be", { fatal: true }).decode(bytes);
  } else {
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      // Older Windows Excel exports use the system ANSI code page.
      if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
        throw new Error("Invalid UTF-8 text. Save the table as UTF-8 CSV.");
      }
      text = new TextDecoder("windows-1252").decode(bytes);
      encodingNotice = "Opened as Windows-1252. If any characters look wrong, save a UTF-8 CSV and reload.";
    }
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(text)) {
    throw new Error("This is not a supported text table. Choose CSV, TSV, TXT or XLSX.");
  }
  return encodingNotice ? { text, encodingNotice } : { text };
}

/** Use quoted CSV so separators, tabs and embedded line breaks survive preview and commit. */
export function worksheetToCsv(
  sheet: TabularWorksheet,
  headerRow = sheet.rows[0]?.rowNumber,
  includeHiddenRows = true,
  options?: Pick<TabularImportBudget, "maxBytes">,
): string {
  return worksheetToCsvWithRows(sheet, headerRow, includeHiddenRows, options).text;
}

export function worksheetToCsvWithRows(
  sheet: TabularWorksheet,
  headerRow = sheet.rows[0]?.rowNumber,
  includeHiddenRows = true,
  options?: Pick<TabularImportBudget, "maxBytes">,
): {
  text: string;
  worksheetRows: ReadonlyMap<number, number>;
  cellErrors: Record<number, readonly WorksheetCellError[]>;
} {
  const maxBytes = positiveBudget(options?.maxBytes, MAX_TABULAR_FILE_BYTES);
  const worksheetRows = new Map<number, number>();
  const cellErrors: Record<number, readonly WorksheetCellError[]> = {};
  if (headerRow === undefined) return { text: "", worksheetRows, cellErrors };
  const start = sheet.rows.findIndex(row => row.rowNumber === headerRow);
  if (start < 0) throw new Error("Choose a worksheet row containing column names.");
  let length = 0;
  let csvRow = 1;
  const width = sheet.rows[start].cells.length;
  const rows = sheet.rows.slice(start).filter((row, index) => index === 0 || includeHiddenRows || !row.hidden);
  const text = rows.map(({ rowNumber, cells, errors }) => {
    if (errors?.length) cellErrors[csvRow] = errors;
    worksheetRows.set(csvRow, rowNumber);
    const columns: string[] = [];
    for (let index = 0; index < Math.max(width, cells.length); index++) {
      const cell = cells[index] ?? "";
      length += cell.length + 3;
      if (length > maxBytes) throw new Error(`Worksheet values exceed ${formatByteLimitMb(maxBytes)}. Split the sheet before importing.`);
      const escaped = cell.replace(/"/g, '""');
      length += escaped.length - cell.length;
      if (length > maxBytes) throw new Error(`Worksheet values exceed ${formatByteLimitMb(maxBytes)}. Split the sheet before importing.`);
      columns.push(`"${escaped}"`);
      if (cell.includes("\n") || cell.includes("\r")) {
        for (const _ of cell.matchAll(/\r\n|[\r\n]/g)) csvRow++;
      }
    }
    csvRow++;
    return columns.join(",");
  }).join("\n");
  return { text, worksheetRows, cellErrors };
}

interface ZipPart {
  offset: number;
  compressedSize: number;
  size: number;
  method: number;
  flags: number;
  checksum: number;
}

const zipChecksumTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});

function zipChecksum(bytes: Uint8Array): number {
  let value = 0xffffffff;
  for (const byte of bytes) value = (value >>> 8) ^ zipChecksumTable[(value ^ byte) & 255];
  return (value ^ 0xffffffff) >>> 0;
}

function openXlsxPackage(bytes: Uint8Array, maxXmlBytes = MAX_XML_BYTES): (path: string) => Promise<Document> {
  const malformed = () => new Error("Cannot read this XLSX file. Check that it opens in Excel and save a fresh copy.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (at: number) => view.getUint16(at, true);
  const u32 = (at: number) => view.getUint32(at, true);
  let end = bytes.length - 22;
  const firstEnd = Math.max(0, end - 65_535);
  while (end >= firstEnd && (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== bytes.length)) end--;
  if (end < firstEnd || u16(end + 4) || u16(end + 6)) throw malformed();
  const count = u16(end + 10);
  const directory = u32(end + 16);
  if (!count || count > 4096 || count !== u16(end + 8) || directory + u32(end + 12) !== end) throw malformed();
  const parts = new Map<string, ZipPart>();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let position = directory;
  for (let index = 0; index < count; index++) {
    if (position + 46 > end || u32(position) !== 0x02014b50) throw malformed();
    const nameEnd = position + 46 + u16(position + 28);
    const next = nameEnd + u16(position + 30) + u16(position + 32);
    if (next > end || u16(position + 34)) throw malformed();
    const name = decoder.decode(bytes.subarray(position + 46, nameEnd));
    if (parts.has(name)) throw malformed();
    parts.set(name, {
      offset: u32(position + 42),
      compressedSize: u32(position + 20),
      size: u32(position + 24),
      method: u16(position + 10),
      flags: u16(position + 8),
      checksum: u32(position + 16),
    });
    position = next;
  }
  if (position !== end) throw malformed();
  return async (name: string) => {
    const part = parts.get(name);
    if (!part) throw malformed();
    const { offset, compressedSize, size, method, flags, checksum } = part;
    if (flags & 0x2041) throw new Error("Save an unencrypted XLSX or CSV before importing.");
    if (size > maxXmlBytes) throw new Error(`A workbook part exceeds ${formatByteLimitMb(maxXmlBytes)} unpacked. Split the workbook into smaller sheets or files.`);
    if (offset + 30 > directory || u32(offset) !== 0x04034b50 || u16(offset + 6) !== flags || u16(offset + 8) !== method) throw malformed();
    if (!(flags & 8) && (u32(offset + 14) !== checksum || u32(offset + 18) !== compressedSize || u32(offset + 22) !== size)) throw malformed();
    const nameEnd = offset + 30 + u16(offset + 26);
    const data = nameEnd + u16(offset + 28);
    if (data + compressedSize > directory || decoder.decode(bytes.subarray(offset + 30, nameEnd)) !== name) throw malformed();
    const compressed = bytes.subarray(data, data + compressedSize);
    if ((method !== 0 && method !== 8) || (method === 0 && size !== compressedSize)) throw malformed();
    const unpacked = method === 8 ? await inflatePart(compressed, size) : compressed;
    if (zipChecksum(unpacked) !== checksum) throw malformed();
    const xml = unpacked[0] === 0xff && unpacked[1] === 0xfe
      ? new TextDecoder("utf-16le", { fatal: true }).decode(unpacked)
      : unpacked[0] === 0xfe && unpacked[1] === 0xff
        ? new TextDecoder("utf-16be", { fatal: true }).decode(unpacked)
        : decoder.decode(unpacked);
    if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw malformed();
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    if (doc.querySelector("parsererror")) throw malformed();
    return doc;
  };
}

async function inflatePart(compressed: Uint8Array, size: number): Promise<Uint8Array> {
  let decompressor: DecompressionStream;
  try {
    decompressor = new DecompressionStream("deflate-raw");
  } catch {
    throw new Error("This version of Obsidian cannot unpack XLSX. Save the sheet as CSV to import it.");
  }
  const reader = new Blob([new Uint8Array(compressed)]).stream()
    .pipeThrough(decompressor).getReader();
  const bytes = new Uint8Array(size);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > size) {
        await reader.cancel().catch(() => undefined);
        throw new Error("XLSX data exceeds its declared unpacked size.");
      }
      bytes.set(value, offset);
      offset += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  if (offset !== size) throw new Error("XLSX data does not match its declared unpacked size.");
  return bytes;
}

function children(node: Element | null, name: string): Element[] {
  return node ? Array.from(node.children).filter(child => child.localName === name) : [];
}

function child(node: Element | null, name: string): Element | null {
  for (let index = 0; node && index < node.children.length; index++) {
    const element = node.children[index];
    if (element.localName === name) return element;
  }
  return null;
}

function resolvePart(source: string, target: string): string {
  const path = decodeURIComponent(target);
  const parts = path.startsWith("/") ? [] : source.split("/").slice(0, -1);
  if (/[\\:#?]/.test(path)) throw new Error("XLSX relationship has an invalid part path.");
  for (const segment of path.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (!parts.length) throw new Error("XLSX relationship has an invalid part path.");
      parts.pop();
    } else parts.push(segment);
  }
  return parts.join("/");
}

function relationships(doc: Document, source: string) {
  const root = doc.documentElement;
  if (root.localName !== "Relationships") throw new Error("XLSX relationships are malformed.");
  const ids = new Set<string>();
  return children(root, "Relationship").flatMap(node => {
    const id = node.getAttribute("Id");
    const type = node.getAttribute("Type")?.split("/").pop();
    const target = node.getAttribute("Target");
    if (!id || !type || !target || node.getAttribute("TargetMode") === "External") return [];
    if (ids.has(id)) throw new Error("XLSX contains duplicate relationships.");
    ids.add(id);
    return [{ id, type, target, source }];
  });
}

export async function openXlsxWorkbook(bytes: Uint8Array, options?: TabularImportBudget): Promise<TabularWorkbook> {
  const budget = resolveTabularBudget(options);
  if (bytes.length > budget.maxBytes) throw new Error(`XLSX file exceeds ${formatByteLimitMb(budget.maxBytes)}. Split it into smaller files.`);
  const load = openXlsxPackage(bytes, budget.maxXmlBytes);
  const workbookLink = relationships(await load("_rels/.rels"), "").find(link => link.type === "officeDocument");
  if (!workbookLink) throw new Error("This archive does not contain an Excel workbook.");
  const workbookPath = resolvePart("", workbookLink.target);
  const types = await load("[Content_Types].xml");
  const workbookType = children(types.documentElement, "Override")
    .find(node => node.getAttribute("PartName") === `/${workbookPath}`)?.getAttribute("ContentType");
  if (workbookType !== "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml") {
    throw new Error("Save this workbook as a standard XLSX or CSV before importing.");
  }
  const fileNameStart = workbookPath.lastIndexOf("/") + 1;
  const relsPath = `${workbookPath.slice(0, fileNameStart)}_rels/${workbookPath.slice(fileNameStart)}.rels`;
  const [workbook, rels] = await Promise.all([load(workbookPath), load(relsPath)]);
  const root = workbook.documentElement;
  if (root.localName !== "workbook") throw new Error("XLSX workbook data is malformed.");
  const links = relationships(rels, workbookPath);
  const sheetParts = children(child(root, "sheets") ?? null, "sheet").flatMap(sheet => {
    const id = Array.from(sheet.attributes).find(attr => attr.localName === "id" && attr.namespaceURI?.endsWith("/relationships"))?.value;
    const link = links.find(entry => entry.type === "worksheet" && entry.id === id);
    const name = sheet.getAttribute("name");
    return name && link ? [{
      name,
      hidden: ["hidden", "veryHidden"].includes(sheet.getAttribute("state") ?? ""),
      path: resolvePart(workbookPath, link.target),
    }] : [];
  });
  if (!sheetParts.length) throw new Error("This workbook has no worksheets.");
  const date1904 = ["1", "true"].includes(child(root, "workbookPr")?.getAttribute("date1904") ?? "");
  const relatedPart = async (type: string) => {
    const link = links.find(entry => entry.type === type);
    return link ? (await load(resolvePart(link.source, link.target))).documentElement : null;
  };
  let common: Promise<WorksheetFormats> | undefined;
  return {
    sheets: sheetParts.map(({ name, hidden }) => ({ name, hidden })),
    async readSheet(index) {
      const part = sheetParts[index];
      if (!part) throw new Error("Choose a worksheet from this workbook.");
      common ??= Promise.all([relatedPart("sharedStrings"), relatedPart("styles")])
        .then(([shared, styles]) => parseWorksheetFormats(shared, styles));
      const [doc, formats] = await Promise.all([load(part.path), common]);
      return readWorksheet(doc.documentElement, formats, date1904, budget);
    },
  };
}

function xlsxString(node: Element): string {
  const text = [...children(node, "t"), ...children(node, "r").flatMap(run => children(run, "t"))]
    .map(text => text.textContent ?? "").join("");
  return decodeXlsxString(text);
}

function decodeXlsxString(text: string): string {
  return text.replace(/_x([a-f\d]{4})_/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

interface WorksheetFormats {
  strings: string[];
  numberFormats: Map<number, string>;
  styleFormats: number[];
}

function parseWorksheetFormats(shared: Element | null, styles: Element | null): WorksheetFormats {
  if ((shared && shared.localName !== "sst") || (styles && styles.localName !== "styleSheet")) {
    throw new Error("XLSX contains malformed shared strings or cell formats.");
  }
  return {
    strings: children(shared, "si").map(xlsxString),
    numberFormats: new Map(children(child(styles, "numFmts"), "numFmt").map(entry =>
      [Number(entry.getAttribute("numFmtId")), entry.getAttribute("formatCode") ?? ""],
    )),
    styleFormats: children(child(styles, "cellXfs"), "xf").map(style => Number(style.getAttribute("numFmtId"))),
  };
}

function readWorksheet(root: Element, formats: WorksheetFormats, date1904: boolean, budget: ResolvedTabularBudget): TabularWorksheet {
  if (root.localName !== "worksheet") throw new Error("XLSX worksheet data is malformed.");
  const rows: TabularWorksheet["rows"][number][] = [];
  const hiddenFlags = new Uint8Array(MAX_SHEET_COLUMNS);
  for (const cols of children(root, "cols")) {
    for (const col of children(cols, "col")) {
      const min = Number(col.getAttribute("min"));
      const max = Number(col.getAttribute("max"));
      if (Number.isInteger(min) && Number.isInteger(max) && min > 0 && max >= min) {
        const hidden = ["1", "true"].includes(col.getAttribute("hidden") ?? "");
        hiddenFlags.fill(hidden ? 1 : 0, min - 1, max);
      }
    }
  }
  const hiddenColumns = new Set<number>();
  let lastRow = 0;
  let cellCount = 0;
  let formulaCount = 0;
  let errorCount = 0;
  let customFormatCount = 0;
  let unsupportedDateCount = 0;
  for (const row of children(child(root, "sheetData") ?? null, "row")) {
    const rowNumber = Number(row.getAttribute("r") ?? lastRow + 1);
    if (!Number.isInteger(rowNumber) || rowNumber <= lastRow || rowNumber > 1_048_576) throw new Error("Worksheet has invalid row addresses.");
    lastRow = rowNumber;
    const cells: string[] = [];
    const errors: WorksheetCellError[] = [];
    let lastColumn = -1;
    for (const cell of children(row, "c")) {
      const type = cell.getAttribute("t") ?? "n";
      const rawValue = child(cell, "v");
      const value = rawValue?.textContent ?? "";
      const inline = child(cell, "is");
      const formula = child(cell, "f");
      const address = cell.getAttribute("r");
      const match = address?.match(/^([A-Z]{1,3})([1-9]\d*)$/);
      const column = match ? [...match[1]].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0) - 1 : lastColumn + 1;
      if ((address && (!match || Number(match[2]) !== rowNumber)) || column <= lastColumn) throw new Error("Worksheet has invalid cell addresses.");
      lastColumn = column;
      if (formula) {
        if (!value && !inline && !(type === "str" && rawValue)) {
          throw new Error(`Excel formula ${address ?? `on row ${rowNumber}`} has no saved result. Recalculate the workbook or paste its values.`);
        }
        formulaCount++;
      }
      if (!value && !inline) continue; // Formatting-only cells need no import slots.
      if (column >= MAX_SHEET_COLUMNS || ++cellCount > budget.maxCells) {
        throw new Error(`Worksheet exceeds ${MAX_SHEET_COLUMNS} columns or ${budget.maxCells.toLocaleString("en-US")} populated cells. Split the sheet before importing.`);
      }
      if (type === "s") {
        const shared = /^\d+$/.test(value) ? formats.strings[Number(value)] : undefined;
        if (shared === undefined) throw new Error("Worksheet has an invalid shared text reference.");
        cells[column] = shared;
      } else if (inline) {
        cells[column] = xlsxString(inline);
      } else if (type === "b") {
        if (value !== "1" && value !== "0") throw new Error("Worksheet has an invalid Boolean value.");
        cells[column] = value === "1" ? "TRUE" : "FALSE";
      } else if (type === "n") {
        const format = formats.styleFormats[Number(cell.getAttribute("s") ?? 0)] ?? 0;
        const code = formats.numberFormats.get(format) ?? "";
        const formatted = formatNumber(value, format, code, date1904);
        cells[column] = formatted ?? value;
        if (formatted === undefined) {
          if (code && code !== "General") customFormatCount++;
          else if ((format >= 14 && format <= 22) || (format >= 45 && format <= 47)) unsupportedDateCount++;
        }
      } else {
        if (type === "e") {
          errorCount++;
          // The worksheet cap is 256 columns, so at most two letters are needed.
          const prefix = column < 26 ? "" : String.fromCharCode(64 + Math.floor(column / 26));
          const letter = String.fromCharCode(65 + column % 26);
          errors.push({ column, address: address ?? `${prefix}${letter}${rowNumber}`, value });
        }
        cells[column] = type === "str" ? decodeXlsxString(value) : value;
      }
      if (hiddenFlags[column] && cells[column].trim()) hiddenColumns.add(column);
    }
    if (!cells.some(value => value.trim())) continue;
    const hidden = ["1", "true"].includes(row.getAttribute("hidden") ?? "");
    rows.push({ rowNumber, cells: Array.from(cells, value => value ?? ""), ...(hidden && { hidden }), ...(errors.length && { errors }) });
    if (rows.length > budget.maxRows) {
      throw new Error(`Worksheet exceeds ${budget.maxRows.toLocaleString("en-US")} populated rows. Split the sheet before importing.`);
    }
  }
  const warnings: string[] = [];
  if (formulaCount) warnings.push(`Using saved values for ${formulaCount} formula cells.`);
  if (errorCount) warnings.push(`${errorCount} cells contain Excel error values. Review them before importing.`);
  if (customFormatCount) warnings.push(`${customFormatCount} cells use stored numbers because their custom display format is unsupported.`);
  if (unsupportedDateCount) warnings.push(`${unsupportedDateCount} cells use stored Excel date or time values. Review them before importing.`);
  return { rows, warnings, ...(hiddenColumns.size && { hiddenColumns: [...hiddenColumns].sort((a, b) => a - b) }) };
}

/** Select the numeric section before interpreting clock or elapsed-time tokens.
 * Quoted, escaped, padding and repeat characters are display literals. */
function numericFormatSection(code: string, value: number): string | undefined {
  if (!code) return "";
  const sections: { format: string; matches?: boolean }[] = [{ format: "" }];
  let section = sections[0];
  for (const [token] of code.matchAll(/"[^"]*"|[\\_*][\s\S]|\[[^[\]]*\]|[^";\\_*[\]]+|[\s\S]/g)) {
    if (token === ";") {
      if (sections.length === 4) return undefined;
      section = { format: "" };
      sections.push(section);
    } else if (/^["\\_*]/.test(token)) {
      if (token.length === 1) return undefined;
    } else if (/^\[[<>=]/.test(token)) {
      const comparison = /^\[(<=|>=|<>|<|>|=)([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\]$/i.exec(token);
      if (!comparison || sections.length > 2 || section.matches !== undefined) return undefined;
      const limit = Number(comparison[2]);
      if (!Number.isFinite(limit)) return undefined;
      switch (comparison[1]) {
        case "<": section.matches = value < limit; break;
        case ">": section.matches = value > limit; break;
        case "<=": section.matches = value <= limit; break;
        case ">=": section.matches = value >= limit; break;
        case "<>": section.matches = value !== limit; break;
        case "=": section.matches = value === limit; break;
      }
    } else {
      if (token === "[" || token === "]") return undefined;
      section.format += token;
    }
  }
  if (sections.length === 4 || sections.at(-1)?.format.includes("@")) sections.pop();
  if (sections[0]?.matches !== undefined || sections[1]?.matches !== undefined) {
    // Support ordered numeric conditions followed by an optional default.
    // Ambiguous or unsupported layouts fall back to the stored number.
    if (sections[0]?.matches === undefined || (sections[1]?.matches === undefined && sections.length > 2)) return undefined;
    return sections.find(part => part.matches !== false)?.format;
  }
  const index = value < 0 && sections.length > 1 ? 1 : value === 0 && sections.length > 2 ? 2 : 0;
  return sections[index]?.format;
}

function formatNumber(value: string, id: number, code: string, date1904: boolean): string | undefined {
  const number = Number(value);
  if (!Number.isFinite(number)) return undefined;
  const section = numericFormatSection(code, number);
  if (section === undefined) return undefined;
  const elapsed = id === 46 || /\[(?:h+|m+|s+)\]/i.test(section);
  const format = section.replace(/\[[^\]]*\]/g, "");
  if (format.trim().toLowerCase() === "general") return value;
  const hasDate = (id >= 14 && id <= 17) || id === 22 || /[dy]/i.test(format);
  const hasTime = (id >= 18 && id <= 22) || (id >= 45 && id <= 47)
    || /[hs]|am\/pm/i.test(format) || elapsed;
  if (hasDate || hasTime) {
    const millisPerDay = 86_400_000;
    const day = Math.floor(number);
    if (!hasDate) {
      const millis = Math.round(Math.abs(number) * millisPerDay);
      if (!Number.isSafeInteger(millis)) return undefined;
      const time = new Date(millis % millisPerDay).toISOString().slice(13, 23).replace(/\.000$/, "");
      if (number < 0 && !elapsed) return undefined;
      const hours = Math.floor((elapsed ? millis : millis % millisPerDay) / 3_600_000);
      return `${number < 0 ? "-" : ""}${String(hours).padStart(2, "0")}${time}`;
    }
    const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, day < 60 ? 31 : 30);
    const date = new Date(epoch + Math.round(number * millisPerDay));
    if ((!date1904 && day === 60) || !Number.isFinite(date.getTime())) return undefined;
    const iso = date.toISOString();
    return hasTime || number !== day
      ? iso.replace(/(?:\.000)?Z$/, "")
      : iso.split("T")[0];
  }
  if (id === 9 || id === 10 || format.includes("%")) {
    const percent = number * 100;
    return Number.isFinite(percent) ? `${Number(percent.toPrecision(15))}%` : undefined;
  }
  const padded = /^(?:"([^"]*)")?(0{2,64})(?:"([^"]*)")?$/.exec(code);
  if (padded && Number.isSafeInteger(number)) {
    const digits = String(Math.abs(number)).padStart(padded[2].length, "0");
    return `${number < 0 ? "-" : ""}${padded[1] ?? ""}${digits}${padded[3] ?? ""}`;
  }
  return undefined;
}
