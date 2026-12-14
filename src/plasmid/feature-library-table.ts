import { autoDetectAndParse } from "../notebook-inventory-import";
import type { LibraryFeature } from "./feature-library";

const columns = ["name", "type", "sequence", "description", "color", "uuid", "partial", "variantSearch"] as const;
export function isFeatureLibraryColumn(header: string): boolean {
  return columns.some(column => column.toLowerCase() === header.trim().toLowerCase());
}

/** Parse a complete table before the caller validates and commits any entries. */
export function parseFeatureLibraryTable(text: string, format: "csv" | "tsv" | "auto"): unknown[] {
  const parsed = inspectFeatureLibraryTable(text, format);
  if (parsed.ignoredColumns.length) throw new Error(`Unsupported column(s): ${parsed.ignoredColumns.join(", ")}. Review ignored columns before importing.`);
  return parsed.entries;
}

export function inspectFeatureLibraryTable(text: string, format: "csv" | "tsv" | "auto"): { entries: unknown[]; ignoredColumns: string[] } {
  void format; // The suffix is only a hint; Excel uses locale-dependent delimiters.
  // Excel may write semicolon-separated data (or an explicit sep= line) to
  // a .csv file. Detect the actual delimiter instead of trusting its suffix.
  const parsed = autoDetectAndParse(text);
  if (parsed.warnings.length) throw new Error(parsed.warnings.join("; "));
  const names = parsed.headers.map((header) => header.trim().toLowerCase());
  const known = new Map(columns.map((column) => [column.toLowerCase(), column]));
  const unknown = parsed.headers.flatMap((header, i) => known.has(names[i]) ? [] : [header.trim() || `(blank column ${i + 1})`]);
  for (const required of ["name", "type", "sequence"]) {
    if (!names.includes(required)) throw new Error(`Missing required column: ${required}`);
  }
  const entries = parsed.rows.map(({ raw, rowNumber }) => {
    const entry: Record<string, unknown> = {};
    parsed.headers.forEach((header, i) => {
      const key = known.get(names[i]);
      if (!key) return;
      const value = raw[header];
      if (key === "partial" || key === "variantSearch") {
        if (!value.trim()) return;
        const normalized = value.trim().toLowerCase();
        if (normalized !== "true" && normalized !== "false") throw new Error(`Row ${rowNumber}: ${key} must be true or false`);
        entry[key] = normalized === "true";
      } else {
        entry[key] = value;
      }
    });
    return entry;
  });
  return { entries, ignoredColumns: unknown };
}

/** CSV carries every field in the JSON format; quote multiline and delimiter cells. */
export function serializeFeatureLibraryCsv(features: readonly LibraryFeature[]): string {
  const cell = (value: unknown, field: string, name: string): string => {
    const text = value == null ? "" : String(value);
    // Avoid emitting executable spreadsheet formulas while preserving values exactly.
    if (/^[\s\u0000-\u001f]*[=+@-]/.test(text)) throw new Error(`Annotation ${JSON.stringify(name)}: ${field} starts with a spreadsheet formula character. Edit that field or export JSON to preserve it safely.`);
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return [columns.join(","), ...features.map((feature) => columns.map((column) => cell(feature[column], column, feature.name)).join(","))].join("\r\n") + "\r\n";
}
