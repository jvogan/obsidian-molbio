export type GenBankQualifier = readonly [key: string, value: string, kind?: "flag"];
export type GenBankQualifiers = GenBankQualifier[];

export function genBankQualifiersFromNotes(notes: string | undefined): GenBankQualifiers {
  if (!notes) return [];
  return notes.split(/\r?\n/).flatMap((line) => {
    const qualifier = qualifierFromLine(line);
    return qualifier ? [qualifier] : [];
  });
}

export function qualifierFromLine(line: string): GenBankQualifier | null {
  const match = line.match(/^\[GenBank qualifier: (.+)\]$/);
  if (!match) return null;
  try {
    const parsed: unknown = JSON.parse(match[1]);
    if (Array.isArray(parsed) && (parsed.length === 2 || parsed.length === 3)
      && typeof parsed[0] === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(parsed[0])
      && (typeof parsed[1] === "string" || (typeof parsed[1] === "number" && /^(codon_start|transl_table)$/i.test(parsed[0])))
      && (parsed.length === 2 || parsed[2] === "flag")) {
      // Repair imports made before translation continuation whitespace was
      // handled separately from prose. Do not rewrite unrelated note text.
      const value = parsed[0].toLowerCase() === "translation" ? String(parsed[1]).replace(/\s+/g, "") : String(parsed[1]);
      return parsed.length === 3 ? [parsed[0], value, "flag"] : [parsed[0], value];
    }
  } catch { /* User-authored prose is not coding metadata. */ }
  return null;
}

/** Recognize coding metadata even when its qualifier tuple cannot be parsed. */
export function hasCdsCodingQualifierPrefix(line: string): boolean {
  return /^\[GenBank qualifier:\s*\[\s*"(codon_start|transl_table|translation|transl_except|exception|ribosomal_slippage|codon|pseudo|pseudogene)"/i.test(line);
}

/** Frame and table are single-valued GenBank qualifiers. Preserve source spelling
 * for round trips, but compare keys case-insensitively for interpretation.
 * Older vault notes stored these two numeric values as JSON numbers. */
export function readCdsFrameQualifiers(source: string | GenBankQualifiers | undefined): Map<string, string> {
  const values = new Map<string, string>();
  for (const entry of typeof source === "string" ? source.split(/\r?\n/) : source ?? []) {
    if (typeof entry === "string" && !entry.startsWith("[GenBank qualifier:")) continue;
    const qualifier = typeof entry === "string" ? qualifierFromLine(entry) : entry;
    if (!qualifier) {
      if (typeof entry === "string" && hasCdsCodingQualifierPrefix(entry)) {
        throw new RangeError("Malformed CDS coding metadata is not supported.");
      }
      continue;
    }
    const [rawKey, value, kind] = qualifier;
    const key = rawKey.toLowerCase();
    if (key !== "codon_start" && key !== "transl_table") continue;
    if (values.has(key)) {
      const reason = values.get(key) === value ? "duplicate" : "conflicting";
      throw new RangeError(`CDS has ${reason} /${key} qualifiers.`);
    }
    if (kind === "flag" || !(key === "codon_start" ? /^[123]$/ : /^\d+$/).test(value)) {
      throw new RangeError(`Invalid /${key} qualifier: ${key} value ${value || "(empty)"} is unsupported.`);
    }
    values.set(key, value);
  }
  return values;
}
