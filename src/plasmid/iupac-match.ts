import { reverseComplement } from "./bio";

/**
 * iupac-match.ts — IUPAC ambiguity code pattern matching.
 *
 * Pure module (no Obsidian imports). Converts an IUPAC pattern string into a
 * JavaScript RegExp and finds all matching positions in a DNA sequence. Supports
 * circular-origin wrap-around and both-strand (reverse-complement) searching.
 */

// ────────────────────────────────────────────────────────────────────────────
// IUPAC code table
// ────────────────────────────────────────────────────────────────────────────

const DNA_IUPAC_MASKS: Readonly<Record<string, number>> = {
  A: 0b0001,
  C: 0b0010,
  G: 0b0100,
  T: 0b1000,
  M: 0b0011, // A | C
  R: 0b0101, // A | G
  S: 0b0110, // C | G
  V: 0b0111, // A | C | G
  W: 0b1001, // A | T
  Y: 0b1010, // C | T
  H: 0b1011, // A | C | T
  K: 0b1100, // G | T
  D: 0b1101, // A | G | T
  B: 0b1110, // C | G | T
  N: 0b1111, // A | C | G | T
};

const DNA_IUPAC_BY_MASK: Readonly<Record<number, string>> = Object.fromEntries(
  Object.entries(DNA_IUPAC_MASKS).map(([code, mask]) => [mask, code]),
);

const DNA_IUPAC_MASK_LUT = (() => {
  const lut = new Int8Array(128).fill(-1);
  for (const [code, mask] of Object.entries(DNA_IUPAC_MASKS)) {
    const upper = code.charCodeAt(0);
    lut[upper] = mask;
    lut[upper | 32] = mask;
  }
  return lut;
})();

/** Return the 4-bit canonical-base mask for an ASCII charCode, or 0 if invalid. */
export function dnaIupacCodeMask(charCode: number): number {
  if (charCode < 0 || charCode >= 128) return 0;
  const mask = DNA_IUPAC_MASK_LUT[charCode];
  return mask === -1 ? 0 : mask;
}

/** Return the canonical-base bit set represented by one DNA IUPAC symbol. */
export function dnaIupacBaseMask(base: string): number | null {
  if (base.length !== 1) return null;
  const code = base.charCodeAt(0);
  if (code >= 128) return null;
  const mask = DNA_IUPAC_MASK_LUT[code];
  return mask === -1 ? null : mask;
}

/**
 * True when two DNA IUPAC symbols share at least one possible canonical base.
 *
 * This is symmetric: ambiguity on the primer and ambiguity on the template
 * are interpreted with the same set-intersection rule.
 */
export function dnaIupacBasesCompatible(a: string, b: string): boolean {
  if (a.length !== 1 || b.length !== 1) return false;
  const aCode = a.charCodeAt(0);
  const bCode = b.charCodeAt(0);
  if (aCode >= 128 || bCode >= 128) return false;
  const aMask = DNA_IUPAC_MASK_LUT[aCode];
  const bMask = DNA_IUPAC_MASK_LUT[bCode];
  return aMask !== -1 && bMask !== -1 && (aMask & bMask) !== 0;
}

/** Return the IUPAC symbol for the shared possibilities, or null if disjoint. */
export function intersectDnaIupacBases(a: string, b: string): string | null {
  if (a.length !== 1 || b.length !== 1) return null;
  const aCode = a.charCodeAt(0);
  const bCode = b.charCodeAt(0);
  if (aCode >= 128 || bCode >= 128) return null;
  const aMask = DNA_IUPAC_MASK_LUT[aCode];
  const bMask = DNA_IUPAC_MASK_LUT[bCode];
  if (aMask === -1 || bMask === -1) return null;
  const intersection = aMask & bMask;
  return intersection === 0 ? null : (DNA_IUPAC_BY_MASK[intersection] ?? null);
}

/** True when every symbol belongs to the DNA IUPAC alphabet. */
export function isDnaIupacSequence(sequence: string): boolean {
  const len = sequence.length;
  if (len === 0) return false;
  for (let i = 0; i < len; i++) {
    const code = sequence.charCodeAt(i);
    if (code >= 128 || DNA_IUPAC_MASK_LUT[code] === -1) return false;
  }
  return true;
}

function regexClassBody(mask: number): string {
  const bases: string[] = [];
  for (const [base, bit] of [["A", 1], ["C", 2], ["G", 4], ["T", 8]] as const) {
    if ((mask & bit) !== 0) bases.push(base, base.toLowerCase());
  }
  return bases.join("");
}

/**
 * Mapping from uppercase IUPAC code to a regex character-class body (the
 * content inside the square brackets, lowercase included for case-insensitivity).
 * It is derived from the same bit sets used by pairwise compatibility.
 */
const IUPAC_MAP: Record<string, string> = Object.fromEntries(
  Object.entries(DNA_IUPAC_MASKS).map(([code, mask]) => [code, regexClassBody(mask)]),
);
IUPAC_MAP.U = "UuTt"; // RNA uracil: matches U or T (RNA/DNA equivalence)
IUPAC_MAP["-"] = "-"; // gap character: matches only gap (alignment use)

// ────────────────────────────────────────────────────────────────────────────
// iupacToRegex
// ────────────────────────────────────────────────────────────────────────────

/**
 * Expand an IUPAC ambiguity string into a RegExp.
 *
 * Each character maps to a character class:
 *   A -> [Aa]  C -> [Cc]  G -> [Gg]  T -> [Tt]  U -> [UuTt]
 *   N -> [ACGTacgt]
 *   R -> [AGag]  Y -> [CTct]  W -> [ATat]  S -> [CGcg]
 *   K -> [GTgt]  M -> [ACac]
 *   B -> [CGTcgt]  D -> [AGTagt]  H -> [ACTact]  V -> [ACGacg]
 *   - -> [-] (alignment gap)
 *
 * @param pattern  IUPAC string (any case; converted to uppercase internally).
 * @param flags    Optional RegExp flags. "g" is always added. Default: "g".
 * @throws {Error} If the pattern contains characters not in the IUPAC alphabet.
 */
export function iupacToRegex(pattern: string, flags?: string): RegExp {
  if (pattern.length === 0) {
    throw new Error("IUPAC pattern must not be empty.");
  }

  const upper = pattern.toUpperCase();
  const parts: string[] = [];

  for (let i = 0; i < upper.length; i++) {
    const ch = upper[i];
    const classBody = IUPAC_MAP[ch];
    if (classBody === undefined) {
      throw new Error(
        `Unknown IUPAC character '${ch}' at position ${i + 1} in pattern '${pattern}'.`,
      );
    }
    parts.push(`[${classBody}]`);
  }

  // Always include "g" so exec loops work correctly; allow the caller to add "i".
  const baseFlags = flags ?? "";
  const finalFlags = baseFlags.includes("g") ? baseFlags : "g" + baseFlags;

  return new RegExp(parts.join(""), finalFlags);
}

// ────────────────────────────────────────────────────────────────────────────
// findIupacMatches
// ────────────────────────────────────────────────────────────────────────────

export interface IupacMatch {
  /** 1-based inclusive start position. */
  start: number;
  /** 1-based inclusive end position. */
  end: number;
  /** +1 for forward strand, -1 for reverse strand. */
  strand: 1 | -1;
  /** The actual matched text (as it appears in the sequence). */
  matchText: string;
}

export interface IupacReplacement {
  match: IupacMatch;
  /** Ascending coordinates on the stored top strand; origin wraps are omitted. */
  start: number;
  end: number;
  replacement: string;
}

export interface IupacReplacementPlan {
  replacements: IupacReplacement[];
  skippedReverse: number;
  skippedOrigin: number;
  skippedOverlap: number;
  netLengthChange: number;
}

/**
 * Plan a deterministic left-to-right replacement pass. Origin-spanning hits
 * are excluded because they cross the linear storage seam. Reverse hits are
 * included only when both-strand search is enabled; their replacement is
 * reverse-complemented onto the stored top strand. Greedy non-overlap keeps
 * the earliest coordinate and prefers the forward hit on an equal span.
 */
export function buildIupacReplacementPlan(
  matches: readonly IupacMatch[],
  replacement: string,
  bothStrands: boolean,
): IupacReplacementPlan {
  let skippedReverse = 0;
  let skippedOrigin = 0;
  let skippedOverlap = 0;
  const candidates: IupacReplacement[] = [];
  for (const match of matches) {
    if (match.strand === -1 && !bothStrands) {
      skippedReverse++;
      continue;
    }
    const wrapsOrigin = match.strand === 1 ? match.start > match.end : match.start < match.end;
    if (wrapsOrigin) {
      skippedOrigin++;
      continue;
    }
    const start = match.strand === 1 ? match.start : match.end;
    const end = match.strand === 1 ? match.end : match.start;
    candidates.push({
      match,
      start,
      end,
      replacement: match.strand === -1 ? reverseComplement(replacement) : replacement,
    });
  }
  candidates.sort((a, b) => a.start - b.start || a.end - b.end || b.match.strand - a.match.strand);

  const replacements: IupacReplacement[] = [];
  let lastEnd = 0;
  for (const candidate of candidates) {
    if (candidate.start <= lastEnd) {
      skippedOverlap++;
      continue;
    }
    replacements.push(candidate);
    lastEnd = candidate.end;
  }
  const netLengthChange = replacements.reduce(
    (delta, item) => delta + item.replacement.length - (item.end - item.start + 1),
    0,
  );
  return { replacements, skippedReverse, skippedOrigin, skippedOverlap, netLengthChange };
}

/**
 * Find all occurrences of an IUPAC pattern in a DNA sequence.
 *
 * @param sequence     The DNA sequence to search (top strand, 5' to 3').
 * @param pattern      The IUPAC ambiguity pattern to search for.
 * @param opts.bothStrands   Also search the reverse-complement strand. Default false.
 * @param opts.circular      Wrap-around search across the origin. Default false.
 * @param opts.plasmidLength The plasmid length for origin-wrap (required for
 *                           wrap positions to be correct; defaults to sequence.length).
 *
 * @returns Array of IupacMatch objects, sorted by (strand, start).
 * @throws  {Error} If the pattern contains invalid IUPAC characters.
 */
export function findIupacMatches(
  sequence: string,
  pattern: string,
  opts?: {
    bothStrands?: boolean;
    circular?: boolean;
    plasmidLength?: number;
  },
): IupacMatch[] {
  const bothStrands = opts?.bothStrands ?? false;
  const circular = opts?.circular ?? false;
  const seqLen = opts?.plasmidLength ?? sequence.length;

  const pLen = pattern.toUpperCase().length;
  const regex = iupacToRegex(pattern);

  if (
    opts?.plasmidLength !== undefined
    && (!Number.isSafeInteger(opts.plasmidLength)
      || opts.plasmidLength < 0
      || opts.plasmidLength !== sequence.length)
  ) {
    throw new Error("plasmidLength must be a non-negative safe integer equal to sequence.length.");
  }

  // A circular match may cross the origin once, but it cannot consume the
  // same physical base more than once. Without this guard, a pattern longer
  // than a short molecule would match across a repeated prefix.
  if (circular && pLen > seqLen) return [];

  const results: IupacMatch[] = [];

  // ── Reverse-complement helpers ─────────────────────────────────────────────

  function complementBase(b: string): string {
    switch (b.toUpperCase()) {
      case "A": return b === b.toUpperCase() ? "T" : "t";
      case "C": return b === b.toUpperCase() ? "G" : "g";
      case "G": return b === b.toUpperCase() ? "C" : "c";
      case "T": return b === b.toUpperCase() ? "A" : "a";
      case "U": return b === b.toUpperCase() ? "A" : "a"; // RNA: U pairs with A
      case "N": return b === b.toUpperCase() ? "N" : "n";
      case "R": return b === b.toUpperCase() ? "Y" : "y";
      case "Y": return b === b.toUpperCase() ? "R" : "r";
      case "W": return b;
      case "S": return b;
      case "K": return b === b.toUpperCase() ? "M" : "m";
      case "M": return b === b.toUpperCase() ? "K" : "k";
      case "B": return b === b.toUpperCase() ? "V" : "v";
      case "V": return b === b.toUpperCase() ? "B" : "b";
      case "D": return b === b.toUpperCase() ? "H" : "h";
      case "H": return b === b.toUpperCase() ? "D" : "d";
      case "-": return "-"; // gap complement is gap
      default: return b;
    }
  }

  function reverseComplementStr(seq: string): string {
    return seq.split("").reverse().map(complementBase).join("");
  }

  // ── Forward strand search ─────────────────────────────────────────────────
  // Use m.index + 1 after each hit to find overlapping occurrences.

  {
    regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(sequence)) !== null) {
      const start1 = m.index + 1;
      const end1 = m.index + m[0].length;
      results.push({ start: start1, end: end1, strand: 1, matchText: m[0] });
      // Allow overlapping matches by advancing only one position.
      regex.lastIndex = m.index + 1;
    }
  }

  // ── Origin-wrap search (forward strand, circular only) ────────────────────
  // Extend the sequence by (pLen-1) chars from the start so that matches
  // straddling the origin can be found. Only collect hits whose end position
  // exceeds seqLen (i.e., they genuinely wrap around).
  if (circular && pLen > 1 && seqLen > 0 && seqLen === sequence.length) {
    const wrapSlice = sequence.slice(0, pLen - 1);
    const extended = sequence + wrapSlice;
    const extRegex = iupacToRegex(pattern);
    const wrapSearchStart = Math.max(0, seqLen - pLen + 1);
    extRegex.lastIndex = wrapSearchStart;
    let m: RegExpExecArray | null;
    while ((m = extRegex.exec(extended)) !== null) {
      if (m.index + m[0].length > seqLen) {
        // This match spans the origin.
        const start1 = m.index + 1;
        const end1 = ((m.index + m[0].length - 1) % seqLen) + 1;
        results.push({ start: start1, end: end1, strand: 1, matchText: m[0] });
      }
      // Allow overlapping matches.
      extRegex.lastIndex = m.index + 1;
    }
  }

  // ── Reverse-strand (both strands mode) ───────────────────────────────────
  if (bothStrands) {
    const rcPattern = reverseComplementStr(pattern.toUpperCase());
    const isPalindrome = rcPattern === pattern.toUpperCase();

    if (!isPalindrome) {
      const rcRegex = iupacToRegex(rcPattern);

      // Search rc pattern on top strand (equivalent to searching fwd pattern
      // on bottom strand) — positions are then reported as reverse-strand coords.
      rcRegex.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = rcRegex.exec(sequence)) !== null) {
        // For reverse strand: start is the high position (5' end on bottom strand),
        // end is the low position.
        const start1 = m.index + m[0].length; // rightmost, 1-based
        const end1 = m.index + 1;              // leftmost, 1-based
        results.push({
          start: start1,
          end: end1,
          strand: -1,
          matchText: m[0],
        });
        rcRegex.lastIndex = m.index + 1;
      }

      // Origin-wrap for reverse strand.
      if (circular && pLen > 1 && seqLen > 0 && seqLen === sequence.length) {
        const wrapSlice = sequence.slice(0, pLen - 1);
        const extended = sequence + wrapSlice;
        const extRcRegex = iupacToRegex(rcPattern);
        const wrapSearchStart = Math.max(0, seqLen - pLen + 1);
        extRcRegex.lastIndex = wrapSearchStart;
        let mw: RegExpExecArray | null;
        while ((mw = extRcRegex.exec(extended)) !== null) {
          if (mw.index + mw[0].length > seqLen) {
            const start1 = ((mw.index + mw[0].length - 1) % seqLen) + 1;
            const end1 = mw.index + 1;
            results.push({
              start: start1,
              end: end1,
              strand: -1,
              matchText: mw[0],
            });
          }
          extRcRegex.lastIndex = mw.index + 1;
        }
      }
    } else {
      // Palindrome: copy each top-strand hit as a reverse-strand hit at the
      // same coordinates (reverse-complemented match text, flipped coords).
      const topHits = results.filter((r) => r.strand === 1).slice();
      for (const hit of topHits) {
        results.push({
          start: hit.end,
          end: hit.start,
          strand: -1,
          matchText: reverseComplementStr(hit.matchText),
        });
      }
    }
  }

  // Sort by (strand ascending, start ascending).
  results.sort((a, b) => {
    if (a.strand !== b.strand) return a.strand - b.strand;
    return a.start - b.start;
  });

  return results;
}


/** Compatible DNA search on both strands; offsets are zero-based and inclusive.
 * An end below start denotes a single crossing of a circular origin.
 * The same physical span is reported once, including palindromic motifs.
 */
export function findCompatibleDnaRanges(
  sequence: string,
  pattern: string,
  circular = false,
): Array<{ start: number; end: number }> {
  return findCompatibleDnaHits(sequence, pattern, circular).map(({ start, end }) => ({ start, end }));
}

export interface CompatibleDnaHit {
  start: number;
  end: number;
  strand: "forward" | "reverse" | "both";
}

export function findCompatibleDnaHits(sequence: string, pattern: string, circular = false): CompatibleDnaHit[] {
  const patLen = pattern.length;
  const seqLen = sequence.length;
  if (patLen === 0 || patLen > seqLen) return [];
  const forward = new Uint8Array(patLen);
  for (let i = 0; i < patLen; i++) {
    const code = pattern.charCodeAt(i);
    const mask = code < 128 ? DNA_IUPAC_MASK_LUT[code] : -1;
    if (mask === -1) return [];
    forward[i] = mask;
  }
  const reverse = new Uint8Array(patLen);
  let palindrome = true;
  for (let i = 0; i < patLen; i++) {
    const m = forward[patLen - 1 - i];
    const rc = ((m & 1) << 3) | ((m & 2) << 1) | ((m & 4) >> 1) | ((m & 8) >> 3);
    reverse[i] = rc;
    if (rc !== forward[i]) palindrome = false;
  }
  const template = new Uint8Array(seqLen);
  for (let i = 0; i < seqLen; i++) {
    const code = sequence.charCodeAt(i);
    const mask = code < 128 ? DNA_IUPAC_MASK_LUT[code] : -1;
    template[i] = mask === -1 ? 0 : mask;
  }
  const limit = circular ? seqLen : seqLen - patLen + 1;
  const matches: CompatibleDnaHit[] = [];
  for (let start = 0; start < limit; start++) {
    let plus = true;
    for (let index = 0; index < patLen; index++) {
      const tIdx = start + index;
      const tMask = template[tIdx >= seqLen ? tIdx - seqLen : tIdx];
      if ((forward[index] & tMask) === 0) {
        plus = false;
        break;
      }
    }
    let minus = plus;
    if (!palindrome) {
      minus = true;
      for (let index = 0; index < patLen; index++) {
        const tIdx = start + index;
        const tMask = template[tIdx >= seqLen ? tIdx - seqLen : tIdx];
        if ((reverse[index] & tMask) === 0) {
          minus = false;
          break;
        }
      }
    }
    if (plus || minus) {
      matches.push({
        start,
        end: (start + patLen - 1) % seqLen,
        strand: plus && minus ? "both" : plus ? "forward" : "reverse",
      });
    }
  }
  return matches;
}
