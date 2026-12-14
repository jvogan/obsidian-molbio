/** Reference-relative MSA statistics and direct-pair notices, shared by the engine and views. */
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { msaCompareResidues, msaIsDefiniteResidue, type MsaConservationAlphabet } from './msa-conservation.ts';

/**
 * The row every other row is compared with when there is no reference: the
 * consensus, circular when every row is. Its columns do not depend on row order.
 */
export function msaConsensusComparisonRow(rows: readonly { circular?: boolean }[], consensus: string): { name: string; sequence: string; circular?: boolean } {
  return { name: 'Consensus', sequence: consensus, ...(rows.length && rows.every((row) => row.circular === true) ? { circular: true } : {}) };
}

/** First and last residue column of a row, 0-based; [-1, -1] for a row of gaps. */
export function msaResidueSpan(sequence: string): [number, number] {
  let first = 0, last = sequence.length - 1;
  while (first <= last && (sequence[first] === '-' || sequence[first] === '.')) first++;
  while (last >= first && (sequence[last] === '-' || sequence[last] === '.')) last--;
  return first > last ? [-1, -1] : [first, last];
}

function msaResidueCount(sequence: string, from = 0, to = sequence.length - 1): number {
  let count = 0;
  for (let col = Math.max(0, from); col <= to && col < sequence.length; col++) if (sequence[col] !== '-' && sequence[col] !== '.') count++;
  return count;
}

/** Both rows must contain at least 90% as many residues as the other. */
function msaLengthsAreNearFull(length: number, referenceLength: number): boolean {
  return Math.min(length, referenceLength) >= 0.9 * Math.max(length, referenceLength);
}

/**
 * Whether a linear row overhangs one end of the reference with what the
 * reference holds beyond the row's other end, as a sequence stored from
 * another origin does. A read overhanging a region is not one.
 */
function msaOverhangIsWrap(row: string, reference: string): boolean {
  const [first, last] = msaResidueSpan(row);
  const [refFirst, refLast] = msaResidueSpan(reference);
  const residues = (sequence: string, from: number, to: number) => sequence.slice(from, to + 1).replace(/[-.]/g, '');
  const [overhang, wrap] = first < 0 || refFirst < 0 ? ['', '']
    : first > refFirst && last > refLast ? [residues(row, refLast + 1, last), residues(reference, refFirst, first - 1)]
      : first < refFirst && last < refLast ? [residues(row, first, refFirst - 1), residues(reference, last + 1, refLast)] : ['', ''];
  const window = Math.min(30, overhang.length, wrap.length);
  const matches = (a: string, b: string): boolean => {
    let same = 0;
    for (let i = 0; i < window; i++) if (msaCompareResidues(a[i], b[i], 'dna') === true) same++;
    return same >= 0.9 * window;
  };
  return window > 0 && matches(overhang.slice(0, window), wrap.slice(0, window))
    && matches(overhang.slice(-window), wrap.slice(-window));
}

/**
 * Columns, 0-based and inclusive, where a row is compared with the reference.
 * A protein row, or a circular row against a circular reference, is compared
 * over both spans, so residues beyond either one's ends are gaps; so is a
 * near-full linear DNA row that shares one end with the reference or covers
 * at least 90% of it (and vice versa) with at least 90% agreement.
 * Another linear DNA row shorter than the reference (a read or a fragment),
 * or past only one of its ends (a read past a region's end), covers part of
 * it by design, so only their overlap counts. Any other row (circular, as
 * long as the reference, or stored from another origin) is compared over the
 * whole reference, so the reference residues it lacks at its ends are gaps.
 */
export function msaComparedSpan(row: { sequence: string; circular?: boolean }, reference: { sequence: string; circular?: boolean }, alphabet: MsaConservationAlphabet = 'dna'): [number, number] {
  const [first, last] = msaResidueSpan(row.sequence);
  const [refFirst, refLast] = msaResidueSpan(reference.sequence);
  const compareWholeRows = alphabet === 'protein' || (row.circular && reference.circular);
  if (refFirst < 0) return compareWholeRows && first >= 0 ? [first, last] : [0, -1];
  if (first < 0) return alphabet === 'protein' || row.circular ? [refFirst, refLast] : [0, -1];
  const union: [number, number] = [Math.min(first, refFirst), Math.max(last, refLast)];
  const overlap: [number, number] = [Math.max(first, refFirst), Math.min(last, refLast)];
  if (compareWholeRows) return union;
  if (row.circular) return [refFirst, refLast];
  const length = msaResidueCount(row.sequence), refLength = msaResidueCount(reference.sequence);
  const nearFull = msaLengthsAreNearFull(length, refLength);
  if (first > refFirst ? last > refLast : first < refFirst && last < refLast) {
    if (nearFull && msaOverhangIsWrap(row.sequence, reference.sequence)) return [refFirst, refLast];
    // Near-full clones can lack opposite ends. Require a matching overlap
    // covering 90% of each row; region-overhanging reads still use overlap.
    if (nearFull && msaResidueCount(row.sequence, ...overlap) >= 0.9 * length
      && msaResidueCount(reference.sequence, ...overlap) >= 0.9 * refLength) {
      let matches = 0, compared = 0;
      for (let col = overlap[0]; col <= overlap[1]; col++) {
        const comparison = msaCompareResidues(row.sequence[col], reference.sequence[col], alphabet);
        if (comparison !== null) { compared++; if (comparison) matches++; }
      }
      if (compared > 0 && matches >= 0.9 * compared) return union;
    }
    return overlap;
  }
  if ((first === refFirst || last === refLast) && nearFull) return union;
  return length >= refLength ? [refFirst, refLast] : overlap;
}

/**
 * Linear rows that overhang the reference at opposite ends with each
 * other's residues, as a circular sequence stored from another origin does.
 */
export function msaOppositeOverhangs(rows: readonly { name: string; sequence: string; circular?: boolean }[]): string[] {
  const reference = rows[0]?.sequence ?? '';
  const referenceLength = msaResidueCount(reference);
  return rows.slice(1).filter((row) => !row.circular
    && msaLengthsAreNearFull(msaResidueCount(row.sequence), referenceLength)
    && msaOverhangIsWrap(row.sequence, reference)).map((row) => row.name);
}

/**
 * A display warning, not a homology verdict: global DNA alignment can make
 * unrelated bases agree by chance. In overlapping windows of 100 definite
 * residue pairs, flag <75% identity, including the final complete window.
 * Two circular rows also compare windows across their aligned origin.
 * Gaps and ambiguity provide no identity evidence; short
 * reads (<100 pairs) and proteins are left alone. 85%-identity homologues
 * remain readable, including ones without long exact k-mers.
 * Runs are alignment columns [start, end); no sequence or score is changed.
 */
export function msaLowIdentityRegions(sequence: string, reference: string, alphabet: MsaConservationAlphabet = 'dna', circular = false): [number, number][] {
  if (alphabet === 'protein') return [];
  const columns: number[] = [];
  const matches: number[] = [0];
  for (let col = 0; col < Math.min(sequence.length, reference.length); col++) {
    const a = sequence[col].toUpperCase(), b = reference[col].toUpperCase();
    if (!msaIsDefiniteResidue(a, alphabet) || !msaIsDefiniteResidue(b, alphabet)) continue;
    columns.push(col);
    matches.push(matches[matches.length - 1] + (msaCompareResidues(a, b, alphabet) === true ? 1 : 0));
  }
  const regions: [number, number][] = [];
  if (columns.length < 100) return regions;
  let wrappedEnd = 0;
  const limit = circular ? columns.length : columns.length - 99;
  for (let from = 0; from < limit; from++) {
    const end = from + 100;
    const same = end <= columns.length ? matches[end] - matches[from]
      : matches[columns.length] - matches[from] + matches[end - columns.length];
    if (same >= 75) continue;
    const startColumn = columns[from];
    const endColumn = end <= columns.length ? columns[end - 1] + 1 : Math.min(sequence.length, reference.length);
    if (end > columns.length) wrappedEnd = Math.max(wrappedEnd, columns[end - columns.length - 1] + 1);
    const previous = regions[regions.length - 1];
    if (previous && previous[1] >= startColumn) previous[1] = endColumn;
    else regions.push([startColumn, endColumn]);
  }
  if (wrappedEnd) {
    // The forward scan is already sorted; merge its wrapped prefix without
    // sorting or revisiting every alignment column for each complete window.
    while (regions.length && regions[0][0] <= wrappedEnd) wrappedEnd = Math.max(wrappedEnd, regions.shift()![1]);
    regions.unshift([0, wrappedEnd]);
  }
  return regions;
}

/** Keep raw global identity, but disclose which spans should not be read as a match. */
export function formatMsaLowIdentity(row: { name: string; lowIdentityRegions?: [number, number][] }): string {
  const regions = row.lowIdentityRegions;
  return regions?.length
    ? `${row.name}: low identity in alignment columns ${regions.map(([start, end]) => `${(start + 1).toLocaleString()}–${end.toLocaleString()}`).join(', ')} (<75% in 100 paired-base windows); global identity includes these spans.` : '';
}

/** One row's numbers against the reference, or against the consensus when there is none. */
export interface MsaReferenceRowStats {
  name: string; length: number; mismatches: number; substitutions: number; gaps: number; identity: number; coverage: number;
  /** Definite residue pairs or single gaps against definite residues within the compared span. */
  comparedPositions: number;
  lowIdentityRegions?: [number, number][]; ambiguousPositions?: number; uncomparedOverhang?: number;
}

/** A material disagreement between one direct pair and the shared MSA grid. */
export interface MsaDirectComparison {
  name: string;
  reference: string;
  substitutions: number;
  identity: number;
  /** Length of each insertion/deletion run in the direct pair. */
  insertions: number[];
  deletions: number[];
  /** Saved verbatim so reopening does not reinterpret the original result. */
  notice: string;
}

export const MSA_DIRECT_COMPARISON_THRESHOLD = { substitutions: 2, identity: 0.01 } as const;

/**
 * Each gap run of a pair over its compared span, in order, with its first and
 * last column. A run across the ends of two circular sequences is one run
 * whose first column comes after its last.
 */
export function msaPairGapRunColumns(rows: readonly { sequence: string; circular?: boolean }[], alphabet: MsaConservationAlphabet): Array<{ kind: 'insertions' | 'deletions'; length: number; first: number; last: number }> {
  const [reference, row] = rows;
  if (!reference || !row) return [];
  const [start, end] = msaComparedSpan(row, reference, alphabet);
  const runs: Array<{ kind: 'insertions' | 'deletions'; length: number; first: number; last: number }> = [];
  let previous = '';
  let first: 'insertions' | 'deletions' | '' | undefined;
  for (let col = start; col <= end; col++) {
    const ref = reference.sequence[col] ?? '-', base = row.sequence[col] ?? '-';
    const refGap = ref === '-' || ref === '.', gap = base === '-' || base === '.';
    if (refGap && gap) continue;
    const kind = refGap ? 'insertions' : gap ? 'deletions' : '';
    first ??= kind;
    if (kind) {
      const run = runs[runs.length - 1];
      if (kind === previous && run) { run.length++; run.last = col; }
      else runs.push({ kind, length: 1, first: col, last: col });
    }
    previous = kind;
  }
  // The two ends are adjacent only when both sequences are circular.
  if (reference.circular && row.circular && first && first === previous && runs.length > 1) {
    const tail = runs.pop()!;
    runs[0].length += tail.length;
    runs[0].first = tail.first;
  }
  return runs;
}

/** Each gap run of a pair over its compared span: `insertions` where the row has residues the reference lacks, `deletions` the reverse. */
export function msaPairGapRuns(rows: readonly { sequence: string; circular?: boolean }[], alphabet: MsaConservationAlphabet): { insertions: number[]; deletions: number[] } {
  const runs = { insertions: [] as number[], deletions: [] as number[] };
  for (const run of msaPairGapRunColumns(rows, alphabet)) runs[run.kind].push(run.length);
  return runs;
}

/** Compare answers without changing any grid, row-table or consensus number. */
export function msaDirectComparison(grid: readonly { name: string; sequence: string; circular?: boolean }[], pair: readonly { name: string; sequence: string; circular?: boolean }[], alphabet: MsaConservationAlphabet): MsaDirectComparison | undefined {
  const actual = msaReferenceRows(grid, alphabet)[1], direct = msaReferenceRows(pair, alphabet)[1];
  const runs = msaPairGapRuns(pair, alphabet);
  const threshold = MSA_DIRECT_COMPARISON_THRESHOLD;
  if (direct.substitutions > actual.substitutions || direct.identity < actual.identity
    || (actual.substitutions - direct.substitutions <= threshold.substitutions
      && direct.identity - actual.identity <= threshold.identity + Number.EPSILON * 4)) return undefined;
  const unit = alphabet === 'protein' ? 'aa' : 'bp';
  const parts = [`${direct.substitutions.toLocaleString()} substitution${direct.substitutions === 1 ? '' : 's'}`];
  for (const [kind, lengths] of [['insertion', runs.insertions], ['deletion', runs.deletions]] as const) {
    if (lengths.length) parts.push(lengths.length === 1 ? `one ${lengths[0].toLocaleString()}-${unit} ${kind}`
      : `${lengths.length} ${kind}s (${lengths.reduce((sum, length) => sum + length, 0).toLocaleString()} ${unit} total)`);
  }
  if (!runs.insertions.length && !runs.deletions.length) parts.push(`${formatMsaPercent(direct.identity)} identity`);
  const summary = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0];
  return { name: grid[1].name, reference: grid[0].name, substitutions: direct.substitutions, identity: direct.identity, ...runs,
    notice: `Aligned alone with ${grid[0].name}: ${summary}. The table's ${actual.substitutions.toLocaleString()} substitution${actual.substitutions === 1 ? ' comes' : 's come'} from where the multiple alignment places this row.` };
}

/** Optional saved notices belong to these exact row IDs and their reference. */
export function msaSavedDirectComparisons(value: unknown, rows: readonly { name: string }[]): MsaDirectComparison[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length >= rows.length) throw new Error('Saved direct comparisons do not match the alignment rows.');
  const seen = new Set<string>();
  for (const item of value) {
    if (!item || typeof item.name !== 'string' || seen.has(item.name) || !rows.slice(1).some(row => row.name === item.name)
      || item.reference !== rows[0]?.name || typeof item.notice !== 'string' || !item.notice.trim()
      || !Number.isSafeInteger(item.substitutions) || item.substitutions < 0
      || !Number.isFinite(item.identity) || item.identity < 0 || item.identity > 1
      || [item.insertions, item.deletions].some(runs => !Array.isArray(runs) || runs.some(length => !Number.isSafeInteger(length) || length < 1))) {
      throw new Error('Saved direct comparisons are invalid; align the source sequences again.');
    }
    seen.add(item.name);
  }
  return value as MsaDirectComparison[];
}

/**
 * Reference-relative display statistics over each row's compared span (see
 * `msaComparedSpan`); outside it a column is uncovered, not a gap.
 * `mismatches` counts every differing column; `substitutions` counts residue
 * against residue and `gaps` counts columns where only one of the two has a
 * gap. Shared gaps are outside the denominator. `coverage` is the share of
 * reference residues inside the row's first..last residue. Given the
 * consensus, every row is compared with it instead of with row 1.
 */
export function msaReferenceRows(rows: readonly { name: string; sequence: string; circular?: boolean }[], alphabet: MsaConservationAlphabet = 'dna', consensus?: string): MsaReferenceRowStats[] {
  // With no reference, every row is compared with the consensus.
  if (consensus !== undefined) return msaReferenceRows([msaConsensusComparisonRow(rows, consensus), ...rows], alphabet).slice(1);
  const reference = rows[0]?.sequence.toUpperCase() ?? '';
  const referenceResidues = msaResidueCount(reference);
  return rows.map((row, index) => {
    const sequence = row.sequence.toUpperCase();
    const [first, last] = msaResidueSpan(sequence);
    let mismatches = 0, substitutions = 0, gaps = 0, matches = 0, compared = 0, ambiguousPositions = 0;
    const length = msaResidueCount(sequence);
    const coverage = index === 0 ? 1 : first < 0 || !referenceResidues ? 0 : msaResidueCount(reference, first, last) / referenceResidues;
    const [start, end] = msaComparedSpan({ sequence, circular: row.circular }, { sequence: reference, circular: rows[0]?.circular }, alphabet);
    const lowIdentityRegions = index ? msaLowIdentityRegions(sequence, reference, alphabet, row.circular === true && rows[0]?.circular === true) : [];
    const uncomparedOverhang = alphabet === 'dna' && rows[0]?.circular && !row.circular
      ? msaResidueCount(sequence, 0, start - 1) + msaResidueCount(sequence, end + 1) : 0;
    for (let col = start; col <= end; col++) {
      const base = sequence[col] ?? '-';
      const ref = reference[col] ?? '-';
      const gap = base === '-' || base === '.';
      const refGap = ref === '-' || ref === '.';
      if (gap && refGap) continue;
      if (gap || refGap) gaps++;
      const comparison = msaCompareResidues(base, ref, alphabet);
      if (comparison === null) { ambiguousPositions++; continue; }
      compared++;
      if (comparison === true) matches++;
      else {
        mismatches++;
        if (!gap && !refGap) substitutions++;
      }
    }
    return { name: row.name, length, mismatches, substitutions, gaps, identity: index === 0 ? 1 : compared ? matches / compared : 0, coverage, comparedPositions: compared,
      ...(lowIdentityRegions.length ? { lowIdentityRegions } : {}), ...(ambiguousPositions ? { ambiguousPositions } : {}), ...(uncomparedOverhang ? { uncomparedOverhang } : {}) };
  });
}

/** A partial comparison must disclose read bases beyond the reference, including an origin-crossing overhang. */
export function formatMsaUncomparedOverhang(row: { name: string; uncomparedOverhang?: number }, unit: string): string {
  return row.uncomparedOverhang
    ? `${row.name}: ${row.uncomparedOverhang.toLocaleString()} ${unit} outside the reference were not compared; identity excludes those bases.` : '';
}

/** An em dash for unavailable data, and enough precision to preserve a difference from 100%. */
export function formatMsaPercent(fraction: number | null): string {
  if (fraction === null) return '—';
  const percent = fraction * 100;
  let digits = 1;
  while (digits < 15 && percent < 100 && Number(percent.toFixed(digits)) >= 100) digits++;
  return `${percent.toFixed(digits)}%`;
}

