/** Shared gap-aware conservation for MSA display and Clustal exports. */
export type MsaConservationAlphabet = "dna" | "protein";

export function msaIsDefiniteResidue(char: string, alphabet: MsaConservationAlphabet): boolean {
  const symbol = char.toUpperCase();
  return alphabet === "dna"
    ? "ACGTU".includes(symbol) && symbol.length === 1
    : "ACDEFGHIKLMNPQRSTVWYOU".includes(symbol) && symbol.length === 1;
}

/** A column containing an unknown residue is outside identity/conservation evidence. */
export function msaColumnHasAmbiguity(chars: readonly string[], alphabet: MsaConservationAlphabet): boolean {
  return chars.some(char => char !== "-" && char !== "." && !msaIsDefiniteResidue(char, alphabet));
}

/** Full-column agreement, with ambiguity excluded and gaps retaining their penalty. */
export function msaIdentityStats(rows: readonly string[], alphabet: MsaConservationAlphabet = "dna") {
  const length = Math.max(0, ...rows.map(row => row.length));
  let ambiguousPositions = 0, informativePositions = 0, matches = 0;
  for (let col = 0; col < length; col++) {
    const chars = rows.map(row => row[col] ?? "-");
    if (msaColumnHasAmbiguity(chars, alphabet)) { ambiguousPositions++; continue; }
    if (chars.some(char => char !== '-' && char !== '.')) informativePositions++;
    if (msaIsDefiniteResidue(chars[0] ?? "-", alphabet)
      && chars.every(char => msaCompareResidues(char, chars[0], alphabet) === true)) matches++;
  }
  const comparedPositions = length - ambiguousPositions;
  return { identity: comparedPositions ? matches / comparedPositions : 0, ambiguousPositions, comparedPositions, informativePositions };
}

/** Shared wording beside displayed/exported percentages. */
export function formatAmbiguousPositions(count = 0): string {
  return count > 0 ? ` (${count.toLocaleString()} ambiguous position${count === 1 ? "" : "s"} not counted)` : "";
}

/** Definite residue/gap comparisons; ambiguity and shared gaps have no verdict. */
export function msaCompareResidues(left: string, right: string, alphabet: MsaConservationAlphabet): boolean | null {
  const normalize = (char: string): string => alphabet === "dna" && char.toUpperCase() === "U" ? "T" : char.toUpperCase();
  const a = normalize(left), b = normalize(right);
  const aGap = a === "-" || a === ".", bGap = b === "-" || b === ".";
  if (aGap && bGap) return null;
  if ((!aGap && !msaIsDefiniteResidue(a, alphabet)) || (!bGap && !msaIsDefiniteResidue(b, alphabet))) return null;
  return a === b;
}

export function msaConservationFraction(matchingResidues: number, rowCount: number): number {
  return rowCount > 0 ? matchingResidues / rowCount : 0;
}

export function msaColumnConservationSymbol(
  chars: readonly string[], score?: number, alphabet: MsaConservationAlphabet = "dna",
): string {
  if (chars.length === 0 || chars.some((char) => !char || char === "-" || char === ".")) return " ";
  const normalized = chars.map((char) => alphabet === "dna" && char.toUpperCase() === "U" ? "T" : char.toUpperCase());
  const allDefinite = normalized.every((char) => msaIsDefiniteResidue(char, alphabet));
  if (!allDefinite) return " ";
  if (allDefinite && normalized.every((char) => char === normalized[0])) return "*";
  if (score === undefined || !allDefinite) {
    const counts = new Map<string, number>();
    for (const char of normalized) {
      if (msaIsDefiniteResidue(char, alphabet)) counts.set(char, (counts.get(char) ?? 0) + 1);
    }
    score = msaConservationFraction(Math.max(0, ...counts.values()), chars.length);
  }
  return score >= 0.6 ? ":" : score >= 0.3 ? "." : " ";
}
