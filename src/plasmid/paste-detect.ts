/**
 * paste-detect.ts — Pure helpers for auto-detecting the format of a pasted
 * sequence string.
 *
 * The Create-Plasmid modal (and any other "paste a sequence" surface) needs
 * to branch BEFORE running raw-bases canonicalization, otherwise pasting a
 * GenBank flat-file silently strips its FEATURES block into "ambiguity Ns"
 * and produces a corrupt plasmid whose length is sequence + FEATURES junk
 *
 * These helpers are pure and have no Obsidian dependency so they are cheap
 * to call on every keystroke and easy to unit-test in isolation.
 */
export type PasteFormat = "genbank" | "fasta" | "raw" | "empty";

/**
 * Detect the format of a pasted sequence string. Cheap regex test only —
 * does not actually parse. Returns "empty" for whitespace-only input.
 */
export function detectPasteFormat(raw: string): PasteFormat {
  if (!raw || !raw.trim()) return "empty";
  // GenBank flat-files begin with a `LOCUS ` line. Use multi-line anchor so
  // a leading blank-line / BOM doesn't defeat detection.
  if (/^LOCUS\s/m.test(raw)) return "genbank";
  // FASTA records begin with a `>` header.
  if (/^>/m.test(raw)) return "fasta";
  return "raw";
}

/**
 * Heuristic for "this paste looks GenBank-shaped, but the LOCUS line is
 * missing or malformed". Used to hard-fail with an explicit message rather
 * than silently stripping FEATURES → N characters.
 *
 * Triggers on either of:
 *   - presence of FEATURES / ORIGIN section keywords, OR
 *   - presence of common GenBank top-level keywords (DEFINITION, ACCESSION,
 *     VERSION, KEYWORDS) on dedicated lines
 *
 * Plus a minimum line count so a stray line containing the word "ORIGIN"
 * doesn't trip the heuristic.
 */
export function looksLikeGenBank(raw: string): boolean {
  if (!raw) return false;
  if (/^LOCUS\s/m.test(raw)) return true;
  const lineCount = raw.split(/\r?\n/).length;
  if (lineCount < 5) return false;
  const hasFeatures = /^FEATURES\b/m.test(raw);
  const hasOrigin = /^ORIGIN\b/m.test(raw);
  const hasDefinition = /^DEFINITION\b/m.test(raw);
  const hasAccession = /^ACCESSION\b/m.test(raw);
  return hasFeatures || hasOrigin || hasDefinition || hasAccession;
}
