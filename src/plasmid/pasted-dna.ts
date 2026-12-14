/**
 * Skip ORIGIN and SQ headers and strip whitespace from pasted DNA.
 * A FASTA header or ";" comment is kept as text, digits included, so Codon
 * Optimize refuses it as not DNA; its digits are not stray.
 * A FASTA header or LOCUS line after other lines signals another record.
 * A // line ends the sequence. Later content signals another record.
 * Whitespace-separated leading GenBank and trailing EMBL coordinates are layout.
 * Every other digit is removed and counted.
 */
export function cleanPastedDna(raw: string): { sequence: string; strayDigits: number; extraRecord: boolean } {
  let strayDigits = 0;
  let ended = false;
  const sequence: string[] = [];
  for (const line of raw.split(/\r\n?|\n/)) {
    const text = line.trim();
    if (!text) continue;
    if (text === "//") {
      ended = true;
      continue;
    }
    if (ended) return { sequence: sequence.join(""), strayDigits, extraRecord: true };
    if (sequence.length > 0 && (text.startsWith(">") || /^LOCUS(?:\s|$)/i.test(text))) {
      return { sequence: sequence.join(""), strayDigits, extraRecord: true };
    }
    if (text.startsWith(">") || text.startsWith(";")) {
      sequence.push(text.replace(/\s/g, ""));
      continue;
    }
    if (/^(?:ORIGIN|SQ(?:\s|$))/i.test(text)) continue;
    const bases = line.replace(/^\s*\d+(?=\s|$)|\s+\d+\s*$/g, "");
    const cleaned = bases.replace(/\d+/g, (digits) => {
      strayDigits += digits.length;
      return "";
    }).replace(/\s/g, "");
    if (cleaned) sequence.push(cleaned);
  }
  return { sequence: sequence.join(""), strayDigits, extraRecord: false };
}
