/**
 * primer-binding-scan.ts — find where library primers bind a record.
 *
 * No DOM. No Obsidian imports. The sequence view's primer track and the
 * circular and linear maps all read their binding sites from here, so one
 * primer library gives the same sites on every surface.
 */

import { reverseComplement } from "./bio";
import type { LibraryPrimer } from "./primer-library";
import type { Topology } from "./types";

/**
 * A single primer binding site hit found by `scanPrimerBindings`.
 * Positions are 0-based offsets into the range sequence passed to `scanPrimerBindings`.
 */
export interface PrimerBindingSite {
  primerName: string;
  /** 0-based start offset in the range sequence (inclusive). */
  startCol: number;
  /** 0-based end offset in the range sequence (inclusive). */
  endCol: number;
  /** +1 = top-strand match, -1 = bottom-strand (reverse-complement) match. */
  strand: 1 | -1;
  /** 1-based first and last base of the whole site, when it was split at the origin. */
  siteStartBp?: number;
  siteEndBp?: number;
  /** A Primer Design candidate, drawn apart from saved primers. */
  preview?: true;
  /** A candidate's 5′ tail length in nt, drawn as an overhang. */
  tailLength?: number;
}

/** One binding site in record coordinates, ready for a map. */
export interface MapPrimerSite {
  /** Privacy of the library read that supplied this overlay. */
  sourcePrivate?: boolean;
  /** Stable id: primer name, strand and start. */
  id: string;
  primerName: string;
  /** 1-based first base on the top strand. */
  start: number;
  /** 1-based last base on the top strand; less than `start` when the site spans the origin. */
  end: number;
  /** +1 binds the bottom strand and extends rightward; -1 extends leftward. */
  strand: 1 | -1;
  /** Bases the primer covers. */
  length: number;
  /** The library's Tm for the primer, in °C. */
  tm?: number;
  /** A Primer Design candidate: a transient preview, never a saved primer. */
  preview?: true;
  /** A candidate's 5′ tail (5′→3'): drawn as an overhang at its 5′ end, never matched. */
  tail?: string;
}

/** One designed primer as a candidate site, named `name`. */
export function candidatePrimerSite(
  name: string,
  primer: { seq: string; start: number; end: number; strand: 1 | -1; tm?: number; tail?: string },
): MapPrimerSite {
  const { start, end, strand, tm, tail } = primer;
  return { id: `candidate-${name}`, primerName: name, start, end, strand, length: primer.seq.length, tm, preview: true, tail };
}

interface PreparedPrimer {
  readonly raw: string;
  readonly pSeq: string;
  readonly pRc: string;
  readonly isPalindrome: boolean;
  /** Non-negative 16-bit prefix code when the entire sequence is ACGT and length >= 8; -1 otherwise. */
  readonly fwdKey8: number;
  readonly revKey8: number;
}

const PRIMER_BASE_2BIT = new Int8Array(128);
PRIMER_BASE_2BIT.fill(-1);
PRIMER_BASE_2BIT[65] = 0; PRIMER_BASE_2BIT[97] = 0;  // A/a
PRIMER_BASE_2BIT[67] = 1; PRIMER_BASE_2BIT[99] = 1;  // C/c
PRIMER_BASE_2BIT[71] = 2; PRIMER_BASE_2BIT[103] = 2; // G/g
PRIMER_BASE_2BIT[84] = 3; PRIMER_BASE_2BIT[116] = 3; // T/t

const PRIMER_UPPER_ASCII = new Uint8Array(128);
for (let i = 0; i < 128; i++) {
  PRIMER_UPPER_ASCII[i] = (i >= 97 && i <= 122) ? i - 32 : i;
}

const PREPARED_PRIMER_CACHE = new WeakMap<LibraryPrimer, PreparedPrimer>();

// Reusable 8-mer bucket index tables (65,536 slots + 8 KB L1 presence bitset).
// Cleared after each scan via `indexTouched` in O(patterns) time.
const INDEX_HEADS = new Int32Array(65536);
INDEX_HEADS.fill(-1);
const INDEX_PRESENCE = new Uint32Array(2048);

function encodeAcgtPrefix8(seq: string): number {
  const len = seq.length;
  if (len < 8) return -1;
  let code = 0;
  for (let i = 0; i < len; i++) {
    const c = seq.charCodeAt(i);
    if (c >= 128) return -1;
    const b = PRIMER_BASE_2BIT[c];
    if (b < 0) return -1;
    if (i < 8) code = (code << 2) | b;
  }
  return code;
}

function preparePrimer(primer: LibraryPrimer): PreparedPrimer {
  const raw = primer.sequence;
  const cached = PREPARED_PRIMER_CACHE.get(primer);
  if (cached && cached.raw === raw) return cached;
  const pSeq = raw.toUpperCase();
  const pRc = reverseComplement(pSeq);
  const isPalindrome = pRc === pSeq;
  const fwdKey8 = encodeAcgtPrefix8(pSeq);
  const revKey8 = isPalindrome ? -1 : encodeAcgtPrefix8(pRc);
  const entry: PreparedPrimer = { raw, pSeq, pRc, isPalindrome, fwdKey8, revKey8 };
  PREPARED_PRIMER_CACHE.set(primer, entry);
  return entry;
}

/** Every start offset of `needle` in `haystack`, overlapping hits included. */
function matchOffsets(haystack: string, needle: string, limit: number): number[] {
  const offsets: number[] = [];
  for (let i = haystack.indexOf(needle); i >= 0 && i < limit; i = haystack.indexOf(needle, i + 1)) {
    offsets.push(i);
  }
  return offsets;
}

function matchesSuffixCaseInsensitive(read: string, start: number, pat: string): boolean {
  const len = pat.length;
  for (let k = 8; k < len; k++) {
    const rc = read.charCodeAt(start + k);
    if (rc >= 128 || PRIMER_UPPER_ASCII[rc] !== pat.charCodeAt(k)) return false;
  }
  return true;
}

interface IndexedPattern {
  readonly primerIdx: number;
  readonly strand: 1 | -1;
  readonly seq: string;
  readonly key8: number;
}

function scanIndexedPatterns(
  read: string,
  limit: number,
  patterns: readonly IndexedPattern[],
  onHit: (patternIdx: number, offset: number) => void,
): void {
  const patCount = patterns.length;
  if (patCount === 0 || read.length < 8) return;
  const next = new Int32Array(patCount);
  const touched: number[] = [];
  // Push in reverse order so bucket linked lists visit lower pattern indices first.
  for (let p = patCount - 1; p >= 0; p--) {
    const key = patterns[p].key8;
    const head = INDEX_HEADS[key];
    if (head === -1) {
      touched.push(key);
      INDEX_PRESENCE[key >>> 5] |= 1 << (key & 31);
    }
    next[p] = head;
    INDEX_HEADS[key] = p;
  }

  try {
    const readLen = read.length;
    const scanEnd = Math.min(readLen, limit + 7);
    let code = 0;
    let valid = 0;
    for (let i = 0; i < scanEnd; i++) {
      const c = read.charCodeAt(i);
      const b = c < 128 ? PRIMER_BASE_2BIT[c] : -1;
      if (b < 0) {
        code = 0;
        valid = 0;
        continue;
      }
      code = ((code << 2) | b) & 0xffff;
      if (valid < 8) {
        valid++;
        if (valid < 8) continue;
      }
      if ((INDEX_PRESENCE[code >>> 5] & (1 << (code & 31))) === 0) continue;
      const start = i - 7;
      for (let p = INDEX_HEADS[code]; p !== -1; p = next[p]) {
        const patSeq = patterns[p].seq;
        if (start + patSeq.length <= readLen && matchesSuffixCaseInsensitive(read, start, patSeq)) {
          onHit(p, start);
        }
      }
    }
  } finally {
    for (let t = 0; t < touched.length; t++) {
      const key = touched[t];
      INDEX_HEADS[key] = -1;
      INDEX_PRESENCE[key >>> 5] = 0;
    }
  }
}

const INDEX_MIN_PATTERNS = 8;

/**
 * Scan `sequence` (uppercase) for matches to each primer in `primers`.
 * Returns a flat list of `PrimerBindingSite` entries keyed by 0-based offsets
 * into `sequence`.
 *
 * - Forward match: primer sequence found literally in `sequence` (top strand).
 * - Reverse-complement match: reverse complement of primer sequence found in
 *   `sequence` (bottom strand).
 * - Matching is case-insensitive (both sides are uppercased).
 * - Primers shorter than 1 base are skipped.
 */
export function scanPrimerBindings(
  sequence: string,
  primers: readonly LibraryPrimer[],
): PrimerBindingSite[] {
  if (!sequence || primers.length === 0) return [];

  const seqLen = sequence.length;
  const prepared: (PreparedPrimer | null)[] = new Array(primers.length);
  let indexableCount = 0;
  for (let i = 0; i < primers.length; i++) {
    const primer = primers[i];
    if (!primer.sequence || primer.sequence.length < 1 || primer.sequence.length > seqLen) {
      prepared[i] = null;
      continue;
    }
    const entry = preparePrimer(primer);
    prepared[i] = entry;
    if (entry.fwdKey8 >= 0) indexableCount++;
    if (!entry.isPalindrome && entry.revKey8 >= 0) indexableCount++;
  }

  if (indexableCount >= INDEX_MIN_PATTERNS && seqLen >= 64) {
    const indexed: IndexedPattern[] = [];
    const fallback: Array<{ primerIdx: number; strand: 1 | -1; seq: string }> = [];
    for (let i = 0; i < primers.length; i++) {
      const entry = prepared[i];
      if (!entry) continue;
      if (entry.fwdKey8 >= 0) {
        indexed.push({ primerIdx: i, strand: 1, seq: entry.pSeq, key8: entry.fwdKey8 });
      } else {
        fallback.push({ primerIdx: i, strand: 1, seq: entry.pSeq });
      }
      if (!entry.isPalindrome) {
        if (entry.revKey8 >= 0) {
          indexed.push({ primerIdx: i, strand: -1, seq: entry.pRc, key8: entry.revKey8 });
        } else {
          fallback.push({ primerIdx: i, strand: -1, seq: entry.pRc });
        }
      }
    }

    const hitsByPattern: (number[] | null)[] = new Array(indexed.length).fill(null);
    scanIndexedPatterns(sequence, seqLen, indexed, (p, offset) => {
      let arr = hitsByPattern[p];
      if (!arr) {
        arr = [];
        hitsByPattern[p] = arr;
      }
      arr.push(offset);
    });

    const upperSeq = fallback.length > 0 ? sequence.toUpperCase() : "";
    const fallbackHits: Map<string, number[]> | null = fallback.length > 0 ? new Map() : null;
    if (fallbackHits) {
      for (let f = 0; f < fallback.length; f++) {
        const item = fallback[f];
        fallbackHits.set(`${item.primerIdx}:${item.strand}`, matchOffsets(upperSeq, item.seq, seqLen));
      }
    }

    // Emit results in exact primer index, strand (+1 then -1), and offset order.
    const results: PrimerBindingSite[] = [];
    let idxCursor = 0;
    for (let i = 0; i < primers.length; i++) {
      const entry = prepared[i];
      if (!entry) continue;
      const primerName = primers[i].name;
      const pLen = entry.pSeq.length;
      if (entry.fwdKey8 >= 0) {
        const hits = hitsByPattern[idxCursor++];
        if (hits) {
          for (let h = 0; h < hits.length; h++) {
            const pos = hits[h];
            results.push({ primerName, startCol: pos, endCol: pos + pLen - 1, strand: 1 });
          }
        }
      } else if (fallbackHits) {
        const hits = fallbackHits.get(`${i}:1`);
        if (hits) {
          for (let h = 0; h < hits.length; h++) {
            const pos = hits[h];
            results.push({ primerName, startCol: pos, endCol: pos + pLen - 1, strand: 1 });
          }
        }
      }
      if (!entry.isPalindrome) {
        if (entry.revKey8 >= 0) {
          const hits = hitsByPattern[idxCursor++];
          if (hits) {
            for (let h = 0; h < hits.length; h++) {
              const pos = hits[h];
              results.push({ primerName, startCol: pos, endCol: pos + pLen - 1, strand: -1 });
            }
          }
        } else if (fallbackHits) {
          const hits = fallbackHits.get(`${i}:-1`);
          if (hits) {
            for (let h = 0; h < hits.length; h++) {
              const pos = hits[h];
              results.push({ primerName, startCol: pos, endCol: pos + pLen - 1, strand: -1 });
            }
          }
        }
      }
    }
    return results;
  }

  const seq = sequence.toUpperCase();
  const results: PrimerBindingSite[] = [];
  for (let i = 0; i < primers.length; i++) {
    const entry = prepared[i];
    if (!entry) continue;
    const primerName = primers[i].name;
    const { pSeq, pRc, isPalindrome } = entry;
    for (const pos of matchOffsets(seq, pSeq, seqLen)) {
      results.push({ primerName, startCol: pos, endCol: pos + pSeq.length - 1, strand: 1 });
    }
    if (!isPalindrome) {
      for (const pos of matchOffsets(seq, pRc, seqLen)) {
        results.push({ primerName, startCol: pos, endCol: pos + pRc.length - 1, strand: -1 });
      }
    }
  }

  return results;
}

/**
 * Binding sites on a whole record, in 1-based record coordinates. A circular
 * record is read once around plus the primer's length past the origin, so a
 * site that spans the origin is found once, with `end` < `start`.
 */
export function scanRecordPrimerSites(
  sequence: string | undefined,
  topology: Topology,
  primers: readonly LibraryPrimer[],
): MapPrimerSite[] {
  if (!sequence || primers.length === 0) return [];
  const length = sequence.length;
  let longest = 0;
  let indexableCount = 0;
  const prepared: (PreparedPrimer | null)[] = new Array(primers.length);
  for (let i = 0; i < primers.length; i++) {
    const primer = primers[i];
    const primerLength = primer.sequence?.length ?? 0;
    if (primerLength < 1 || primerLength > length) {
      prepared[i] = null;
      continue;
    }
    if (primerLength > longest) longest = primerLength;
    const entry = preparePrimer(primer);
    prepared[i] = entry;
    if (entry.fwdKey8 >= 0) indexableCount++;
    if (!entry.isPalindrome && entry.revKey8 >= 0) indexableCount++;
  }
  if (longest === 0) return [];

  const circular = topology === "circular" && longest > 1;
  const sites: MapPrimerSite[] = [];
  const seen = new Set<string>();
  const addSite = (primer: LibraryPrimer, pLen: number, offset: number, strand: 1 | -1) => {
    const start = offset + 1;
    const end = ((offset + pLen - 1) % length) + 1;
    const id = `primer-${primer.name}-${strand > 0 ? "f" : "r"}-${start}`;
    if (seen.has(id)) return;
    seen.add(id);
    sites.push({
      id,
      primerName: primer.name,
      start,
      end,
      strand,
      length: pLen,
      tm: primer.tm,
      ...(primer.sourcePrivate ? { sourcePrivate: true } : {}),
    });
  };

  if (indexableCount >= INDEX_MIN_PATTERNS && length >= 64) {
    const read = circular ? sequence + sequence.slice(0, longest - 1) : sequence;
    const indexed: IndexedPattern[] = [];
    const fallback: Array<{ primerIdx: number; strand: 1 | -1; seq: string }> = [];
    for (let i = 0; i < primers.length; i++) {
      const entry = prepared[i];
      if (!entry) continue;
      if (entry.fwdKey8 >= 0) {
        indexed.push({ primerIdx: i, strand: 1, seq: entry.pSeq, key8: entry.fwdKey8 });
      } else {
        fallback.push({ primerIdx: i, strand: 1, seq: entry.pSeq });
      }
      if (!entry.isPalindrome) {
        if (entry.revKey8 >= 0) {
          indexed.push({ primerIdx: i, strand: -1, seq: entry.pRc, key8: entry.revKey8 });
        } else {
          fallback.push({ primerIdx: i, strand: -1, seq: entry.pRc });
        }
      }
    }

    scanIndexedPatterns(read, length, indexed, (p, offset) => {
      const pat = indexed[p];
      addSite(primers[pat.primerIdx], pat.seq.length, offset, pat.strand);
    });

    if (fallback.length > 0) {
      const readUpper = read.toUpperCase();
      for (let f = 0; f < fallback.length; f++) {
        const item = fallback[f];
        const primer = primers[item.primerIdx];
        for (const offset of matchOffsets(readUpper, item.seq, length)) {
          addSite(primer, item.seq.length, offset, item.strand);
        }
      }
    }

    return sites.sort((a, b) => a.start - b.start || a.primerName.localeCompare(b.primerName) || b.strand - a.strand);
  }

  const seq = sequence.toUpperCase();
  const read = circular ? seq + seq.slice(0, longest - 1) : seq;
  for (let i = 0; i < primers.length; i++) {
    const entry = prepared[i];
    if (!entry) continue;
    const primer = primers[i];
    const { pSeq, pRc, isPalindrome } = entry;
    for (const offset of matchOffsets(read, pSeq, length)) addSite(primer, pSeq.length, offset, 1);
    if (!isPalindrome) {
      for (const offset of matchOffsets(read, pRc, length)) addSite(primer, pRc.length, offset, -1);
    }
  }
  return sites.sort((a, b) => a.start - b.start || a.primerName.localeCompare(b.primerName) || b.strand - a.strand);
}
