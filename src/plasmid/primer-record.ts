/** Existing YAML records may contain degenerate bases, modifications or short oligos. */
export function isPrimerRecord(raw: unknown): raw is Record<string, unknown> & { name: string; sequence: string } {
  if (!raw || typeof raw !== "object") return false;
  const record = raw as Record<string, unknown>;
  return typeof record.name === "string" && record.name.trim().length > 0
    && typeof record.sequence === "string" && record.sequence.length > 0;
}

/** Shared discovery and collection rule: named Sequence columns use the stored
 * record contract, including short, degenerate and modified oligos. Headerless
 * rows retain the conservative DNA heuristic; arbitrary prose is not a record. */
export function primerTableRecords(
  lines: readonly { content: string; active: boolean }[],
  fallbackName = "",
): Array<{ name: string; sequence: string; tm?: number; gc?: number }> {
  const isBases = (cell: string) => /^[ACGT]{8,}$/i.test(cell.replace(/\s+/g, ""));
  const cellsOf = (line: string) => (line.includes("|")
    ? line.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/) : line.split("\t")).map(cell => cell.trim());
  const isSeparator = (cells: string[]) => cells.some(cell => /^:?-{3,}:?$/.test(cell)) && cells.every(cell => /^:?-{3,}:?$/.test(cell) || cell === "");
  const out: Array<{ name: string; sequence: string; tm?: number; gc?: number }> = [];
  let header: { name: number; sequence: number; tm: number; gc: number } | null = null;
  for (const [index, { content: line, active }] of lines.entries()) {
    if (!active || (!line.includes("|") && !line.includes("\t"))) { header = null; continue; }
    const cells = cellsOf(line);
    if (isSeparator(cells)) continue;
    const column = (pattern: RegExp) => cells.findIndex(cell => pattern.test(cell));
    const sequenceColumn = column(/^seq(?:uence)?\b/i);
    const nameColumn = column(/^(?:name|primer|oligo|id)\b/i);
    const next = lines[index + 1];
    if ((next?.active && isSeparator(cellsOf(next.content)))
      || (sequenceColumn >= 0 && (nameColumn >= 0 || cells.length === 1))) {
      header = sequenceColumn < 0 ? null : { name: nameColumn, sequence: sequenceColumn, tm: column(/^tm\b/i), gc: column(/^gc\b/i) };
      continue;
    }
    const at = header ? header.sequence : cells.findIndex(isBases);
    if (at < 0) continue;
    const name = (header && header.name >= 0 ? cells[header.name] : cells.find((cell, i) => i !== at && cell !== "")) || fallbackName;
    if (!isPrimerRecord({ name, sequence: cells[at] })) continue;
    const number = (index: number | undefined) => {
      const value = index === undefined || index < 0 ? NaN : parseFloat(cells[index] ?? "");
      return Number.isFinite(value) ? value : undefined;
    };
    out.push({ name, sequence: cells[at], tm: number(header?.tm), gc: number(header?.gc) });
  }
  return out;
}
