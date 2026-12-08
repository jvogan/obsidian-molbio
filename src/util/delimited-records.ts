export type DelimitedFormat = "csv" | "tsv" | "semicolon";

export interface DelimitedTable {
  format: DelimitedFormat;
  rows: { rowNumber: number; cells: string[]; endedInQuotes: boolean; textAfterQuote?: boolean }[];
}

const BOM = "\uFEFF";

function stripBom(text: string): string {
  if (typeof text !== "string") return "";
  return text.startsWith(BOM) ? text.slice(BOM.length) : text;
}

function tokenizeLine(
  line: string,
  delimiter: string,
): { cells: string[]; endedInQuotes: boolean; textAfterQuote?: boolean } {
  const out: string[] = [];
  let current = "";
  let inQuotes = false;
  // Quote state is shared with splitDelimitedRecords: a quote opens a field
  // only at the beginning of that field. A literal quote in the middle of an
  // unquoted field must not swallow a later delimiter or record boundary.
  let fieldStart = true;
  let closedQuote = false;
  let textAfterQuote = false;
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        // Embedded `""` → literal quote, stay in quotes.
        if (line[i + 1] === '"') {
          current += '"';
          i += 2;
          continue;
        }
        // End of quoted field.
        inQuotes = false;
        closedQuote = true;
        i++;
        continue;
      }
      current += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      // A quote at field start opens a quoted field. Mid-field quotes are
      // literal (Excel-tolerant fallback), matching the logical-record scan.
      if (fieldStart) {
        inQuotes = true;
        current = "";
        fieldStart = false;
        i++;
        continue;
      }
      current += ch;
      if (closedQuote) textAfterQuote = true;
      fieldStart = false;
      i++;
      continue;
    }
    if (ch === delimiter) {
      out.push(current);
      current = "";
      fieldStart = true;
      closedQuote = false;
      i++;
      continue;
    }
    current += ch;
    if (closedQuote && ch !== " " && ch !== "\t") textAfterQuote = true;
    if (ch !== " " && ch !== "\t") fieldStart = false;
    i++;
  }
  out.push(current);
  // Trim outer whitespace per cell — Excel pastes often include surrounding
  // padding around values that is never user intent.
  return { cells: out.map((cell) => cell.trim()), endedInQuotes: inQuotes, ...(textAfterQuote && { textAfterQuote: true }) };
}

interface DelimitedRecord {
  text: string;
  /** 1-based physical line where the record begins. */
  startLine: number;
  endedInQuotes: boolean;
}

/**
 * Split a delimited document into logical records without splitting a quoted
 * field containing a newline. This is the small RFC-4180 state machine that
 * a plain physical-line split lacks; it also gives callers a useful
 * physical row number for diagnostics.
 */
function splitDelimitedRecords(
  text: string,
  delimiter: string,
  limit = Infinity,
): DelimitedRecord[] {
  const out: DelimitedRecord[] = [];
  let current = "";
  let inQuotes = false;
  let fieldStart = true;
  let startLine = 1;
  let line = 1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      current += ch;
      if (ch === '"') {
        if (text[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      }
      if (ch === "\n" || (ch === "\r" && text[i + 1] !== "\n")) line++;
      continue;
    }
    if (ch === '"' && fieldStart) {
      fieldStart = false;
      inQuotes = true;
      current += ch;
      continue;
    }
    if (ch === delimiter) {
      fieldStart = true;
      current += ch;
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      if (!current.trim()) {
        // Blank physical lines do not become data rows, but still count for
        // diagnostics. Treat CRLF as one line ending.
        if (ch === "\r" && text[i + 1] === "\n") i++;
        line++;
        current = "";
        startLine = line;
        fieldStart = true;
        continue;
      }
      if (ch === "\r" && text[i + 1] === "\n") i++;
      out.push({ text: current, startLine, endedInQuotes: false });
      if (out.length === limit) return out;
      current = "";
      line++;
      startLine = line;
      fieldStart = true;
      continue;
    }
    if (ch !== " " && ch !== "\t") fieldStart = false;
    current += ch;
  }
  if (current.trim()) {
    out.push({ text: current, startLine, endedInQuotes: inQuotes });
  }
  return out;
}

const SEPARATORS = [
  { char: "\t", label: "tsv" },
  { char: ",", label: "csv" },
  { char: ";", label: "semicolon" },
] as const;

/** Parse a spreadsheet paste or delimited text file before mapping headers. */
export function parseDelimitedTable(text: string, format?: DelimitedFormat, maxRecords = Infinity): DelimitedTable {
  let cleaned = stripBom(text);
  const excelDirective = /^sep=([,;\t]) *(?:\r\n|\n|\r|$)/i.exec(cleaned);
  const declared = excelDirective && SEPARATORS.find(entry => entry.char === excelDirective[1]);
  const hasDirective = Boolean(declared && (!format || declared.label === format));
  if (hasDirective) cleaned = cleaned.slice(excelDirective![0].length);
  const separator = format
    ? SEPARATORS.find(entry => entry.label === format)!
    : declared || chooseSeparator(cleaned);
  return {
    format: separator.label,
    rows: splitDelimitedRecords(cleaned, separator.char, maxRecords).map(record => ({
      ...tokenizeLine(record.text, separator.char),
      rowNumber: record.startLine + Number(hasDirective),
    })),
  };
}

/** Score each candidate with the same quote handling used for the import. */
function chooseSeparator(text: string): typeof SEPARATORS[number] {
  let preferred: typeof SEPARATORS[number] = SEPARATORS[1];
  let bestScore = -1;
  for (const separator of SEPARATORS) {
    const [header, ...sample] = splitDelimitedRecords(text, separator.char, 8);
    if (!header || header.endedInQuotes) continue;
    const width = tokenizeLine(header.text, separator.char).cells.length;
    if (width < 2) continue;
    const complete = sample.filter(record => !record.endedInQuotes);
    const consistency = complete.length
      ? complete.filter(record => tokenizeLine(record.text, separator.char).cells.length === width).length / complete.length
      : 1;
    const score = consistency + width / (width + 1000) / 10;
    if (score <= bestScore) continue;
    preferred = separator;
    bestScore = score;
  }
  return preferred;
}
