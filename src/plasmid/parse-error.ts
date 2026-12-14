/**
 * parse-error.ts — Shared helpers for producing developer-friendly parse-error
 * messages with a line/column pointer underneath the offending source.
 *
 * Extracted from `fasta.ts` so both FASTA and GenBank parsers (and any future
 * format parser) can emit consistent, navigable error messages. The format is
 * deliberately gcc-style — `Line N, column M:` plus the source line and a
 * caret — so it's easy to scan in a textarea or terminal.
 */

/**
 * Format a one-based line/column pointer for a parse error.
 *
 * @example
 *   formatLinePointer(["LOCUS bad", "ORIGIN"], 1, 7)
 *   //=> "Line 1, column 7:\nLOCUS bad\n      ^"
 *
 * The line/column values are clamped into the available source so we never
 * emit a nonsensical caret far past the end of the line.
 */
export function formatLinePointer(lines: string[], line: number, column: number): string {
  const safeLine = Math.max(1, Math.min(line, Math.max(lines.length, 1)));
  const text = lines[safeLine - 1] ?? "";
  const safeColumn = Math.max(1, Math.min(column, Math.max(text.length, 1)));
  return `Line ${safeLine}, column ${safeColumn}:\n${text}\n${" ".repeat(safeColumn - 1)}^`;
}
