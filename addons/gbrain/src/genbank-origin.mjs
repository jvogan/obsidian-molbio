/** Parse an ORIGIN sequence block (numbered rows with space-separated bases).
 * Strip only the leading coordinate and whitespace, then uppercase the bases;
 * embedded digits or other invalid characters remain explicit errors.
 * @param {string[]} lines */
export function parseGenBankOrigin(lines) {
  const parts = [];
  const invalid = new Set();
  for (const line of lines) {
    // A standard ORIGIN row begins with whitespace, a 1-based coordinate, and
    // at least one separating space. Remove only that field. Removing every
    // digit would turn an embedded typo such as `atg1cat` into apparently
    // valid `ATGCAT`, silently changing the evidence being imported.
    const withoutCoordinate = line.replace(/^\s*\d+\s+/, "");
    const cleaned = withoutCoordinate.replace(/\s/g, "").toUpperCase();
    if (cleaned.length === 0) continue;
    const bad = cleaned.match(/[^ACGTNRYSWKMBDHV]/g);
    if (bad) {
      for (const ch of bad) invalid.add(ch);
    }
    parts.push(cleaned);
  }
  return {
    sequence: parts.join(""),
    invalidCharacters: [...invalid].sort(),
  };
}
