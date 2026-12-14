import { VERIFIED_PUBLIC_REFERENCES } from "./public-sequence-corpus.mjs";
import { biologicalSequenceRuns, biologicalSequenceKmers, PRIVATE_DNA_WIDTH, withholdGenBankArchives, privateBiologicalSequenceMatches } from "./genbank-archive-privacy.mjs";
import { publicBiologicalSequenceKmers, publicBiologicalSequenceWindows } from "./private-sequence-evidence.mjs";
import { decodedPrivacyText } from "./markdown-plain-text.mjs";

/** One captured note per case-insensitive path; the last capture wins, as in
 * Share. Repeated copies of one file never count as independent provenance.
 * @template {{path: string, content: string}} T
 * @param {readonly T[]} notes
 * @returns {Map<string, T>}
 */
export function publicSequenceSourcesByPath(notes) {
  const unique = new Map();
  for (const note of notes) unique.set(note.path.toLocaleLowerCase("en-US"), note);
  return unique;
}

/** Share and GBrain build and consume the same explicit public provenance.
 * A bare private-evidence matcher never trusts the curated corpus on its own.
 * @param {readonly string[]} builtInSequences
 * @param {Iterable<{kind: "dna" | "protein", value: string, sourceIndex?: number}>} privateRuns
 * @param {readonly string[]} [privateSources]
 */
export function createPublicSequenceIndex(builtInSequences, privateRuns, privateSources = []) {
  privateRuns = [...privateRuns].map(run => run.kind === "dna"
    ? { ...run, value: run.value.toUpperCase().replace(/U/g, "T") } : run);
  const references = VERIFIED_PUBLIC_REFERENCES.filter(reference => builtInSequences.includes(reference.sequence));
  const referenceStrands = references.flatMap(reference => referenceDnaStrands(reference));
  const index = {
    targetDna: new Set(), shortDnaWidths: new Set(), targetProtein: new Set(),
    trustedDna: new Set(), trustedProtein: new Set(),
    dnaSourceCounts: new Map(), proteinSourceCounts: new Map(),
    privateRuns, privateSources, references, publicDna: [], wholeDnaSourceCounts: new Map(),
  };
  for (const run of privateRuns) {
    const target = run.kind === "dna" ? index.targetDna : index.targetProtein;
    for (const kmer of biologicalSequenceKmers(run.value, run.kind)) target.add(kmer);
    if (run.kind === "dna" && run.value.length < PRIVATE_DNA_WIDTH) index.shortDnaWidths.add(run.value.length);
  }
  if (index.targetDna.size === 0 && index.targetProtein.size === 0) return index;
  const publicDna = [];
  for (const sequence of [...builtInSequences, ...referenceStrands]) {
    for (const run of biologicalSequenceRuns(withholdGenBankArchives(sequence), undefined, PRIVATE_DNA_WIDTH, index.targetProtein.size > 0, false)) {
      if (run.kind === "dna") publicDna.push(run.value.toUpperCase().replace(/U/g, "T"));
      addMatchingSequenceKmers(run.value, run.kind === "dna" ? index.targetDna : index.targetProtein,
        run.kind === "dna" ? index.trustedDna : index.trustedProtein, run.kind, index.shortDnaWidths);
    }
  }
  index.publicDna = [...new Set(publicDna.flatMap(sequence => [sequence, reverseComplement(sequence)]))];
  return index;
}

/** @param {ReturnType<typeof createPublicSequenceIndex>} index
 * @param {{path: string, content: string}} note */
export function addPublicSequenceNote(index, note) {
  if (index.targetDna.size === 0 && index.targetProtein.size === 0) return;
  const dnaInNote = new Set(), proteinInNote = new Set(), wholeDnaInNote = new Set();
  for (const run of biologicalSequenceRuns(withholdGenBankArchives(note.content), undefined, PRIVATE_DNA_WIDTH, index.targetProtein.size > 0, false)) {
    const target = run.kind === "dna" ? index.targetDna : index.targetProtein;
    if (run.kind === "dna") {
      const value = run.value.toUpperCase().replace(/U/g, "T"), reverse = reverseComplement(value);
      for (const candidate of index.privateRuns) if (candidate.kind === "dna"
        && (value.includes(candidate.value) || reverse.includes(candidate.value))) wholeDnaInNote.add(candidate.value);
    }
    const noteKmers = run.kind === "dna" ? dnaInNote : proteinInNote;
    for (const window of publicBiologicalSequenceWindows(run.value, run.kind, target, index.shortDnaWidths)) noteKmers.add(window);
  }
  for (const kmer of dnaInNote) index.dnaSourceCounts.set(kmer, Math.min(2, (index.dnaSourceCounts.get(kmer) ?? 0) + 1));
  for (const kmer of proteinInNote) index.proteinSourceCounts.set(kmer, Math.min(2, (index.proteinSourceCounts.get(kmer) ?? 0) + 1));
  for (const sequence of wholeDnaInNote) index.wholeDnaSourceCounts.set(sequence, Math.min(2, (index.wholeDnaSourceCounts.get(sequence) ?? 0) + 1));
}

/** @param {string} value @param {ReadonlySet<string>} candidates @param {Set<string>} output
 * @param {"dna" | "protein"} kind @param {ReadonlySet<number>} shortDnaWidths */
function addMatchingSequenceKmers(value, candidates, output, kind, shortDnaWidths) {
  for (const kmer of publicBiologicalSequenceKmers(value, kind, shortDnaWidths)) if (candidates.has(kmer)) output.add(kmer);
}

/** @param {ReturnType<typeof createPublicSequenceIndex>} index
 */
export function finishPublicSequenceIndex(index) {
  const dnaKmers = new Set(index.trustedDna), proteinKmers = new Set(index.trustedProtein);
  // Only the same long window in two independent notes establishes provenance.
  // A pair of short quotes, or unrelated flanks around a short quote, does not.
  for (const [kmer, count] of index.dnaSourceCounts) if (count >= 2) {
    addMatchingSequenceKmers(kmer, index.targetDna, dnaKmers, "dna", index.shortDnaWidths);
  }
  for (const [kmer, count] of index.proteinSourceCounts) if (count >= 2) proteinKmers.add(kmer);
  const publicDna = [...index.publicDna];
  for (const [sequence, count] of index.wholeDnaSourceCounts) if (count >= 2) publicDna.push(sequence, reverseComplement(sequence));
  return { dnaKmers, proteinKmers,
    referenceEvidence: referenceEvidence(index.privateRuns, index.privateSources, publicDna, index.references) };
}

/** Expand caller-supplied long windows only to private widths actually present.
 * Returns fresh sets: callers retain ownership and mutation is checked next time.
 * @param {ReadonlySet<string>} dna @param {ReadonlySet<string>} protein
 * @param {{dnaKmers: ReadonlySet<string>, proteinKmers: ReadonlySet<string>} | undefined} whitelist
 */
export function privateSequenceKmersOutsideWhitelist(dna, protein, whitelist) {
  let publicDna = whitelist?.dnaKmers;
  if (publicDna) {
    const widths = new Set([...dna].map(kmer => kmer.length).filter(width => width < PRIVATE_DNA_WIDTH));
    if (widths.size) {
      publicDna = new Set(publicDna);
      for (const kmer of whitelist.dnaKmers) for (const token of publicBiologicalSequenceKmers(kmer, "dna", widths)) publicDna.add(token);
    }
  }
  return {
    dnaKmers: new Set([...dna].filter(kmer => !publicDna?.has(kmer) && !whitelist?.referenceEvidence?.clippedDna?.has(kmer)).concat([...(whitelist?.referenceEvidence?.retainedDna ?? [])])),
    proteinKmers: new Set([...protein].filter(kmer => !whitelist?.proteinKmers.has(kmer))),
  };
}
// A public reference authorizes contiguous bases, never a union of windows.
const reverseComplement = value => [...value].reverse().map(base => "TGCAYRSWMKVHDBN"["ACGTRYSWKMBDHVN".indexOf(base)] ?? base).join("");
// A crowded anchor is evidence to withhold, never a reason to abandon a scan.
export const PRIVATE_ENDS_PER_ANCHOR = 8;
export const PRIVATE_END_EDIT_LIMIT = 2;
// Each side of a circular closure must fit an entire edited window: the
// unchanged anchor + outer span + maximum inserted bases + one-base margin.
export const PRIVATE_END_CIRCULAR_SIDE_WIDTH = PRIVATE_DNA_WIDTH + PRIVATE_DNA_WIDTH + PRIVATE_END_EDIT_LIMIT + 1;
const referenceStrandsCache = new WeakMap();
const referenceDnaStrands = reference => {
  const cached = referenceStrandsCache.get(reference);
  if (cached) return cached;
  const sequence = reference.sequence;
  const reverse = reverseComplement(sequence);
  const strands = [sequence + (reference.topology === "circular" ? sequence : ""),
    reverse + (reference.topology === "circular" ? reverse : "")];
  referenceStrandsCache.set(reference, strands);
  return strands;
};

/** Complete molecules keep their topology and declared length. A fragment
 * reader alone cannot see a changed circular junction.
 * @param {string} source */
export function sequenceMolecules(source) {
  return readSequenceMolecules(source, false);
}

// The extra grouped reading supplies withholding only. Public provenance and
// existing molecule checks keep the strict reader and all of its decisions.
function readSequenceMolecules(source, grouped) {
  const molecules = [];
  for (const fence of source.matchAll(/^([ \t]*)(`{3,}|~{3,})plasmid[^\r\n]*\r?\n([\s\S]*?)^\1\2[ \t]*$/gim)) {
    const body = fence[3];
    const metadata = grouped ? body.replace(/^[ \t]+(?=(?:length|topology):)/gim, "") : body;
    const sequenceField = (grouped
      ? /^[ \t]*sequence:[ \t]*[|>](?:[1-9][+-]?|[+-][1-9]?)?[ \t]*\r?\n((?:[ \t]+[ACGTURYSWKMBDHVN\d \t\u200b\u00ad\u2010-\u2015-]+[ \t]*(?:\r?\n|$))+)/im
      : /^sequence:[ \t]*\|[+-]?[ \t]*\r?\n((?:[ \t]+[ACGTURYSWKMBDHVN]+[ \t]*(?:\r?\n|$))+)/im).exec(body);
    const scalar = (grouped
      ? /^[ \t]*sequence:[ \t]*["']?([ACGTURYSWKMBDHVN\d \t\u200b\u00ad\u2010-\u2015-]+)["']?[ \t]*(?:#.*)?$/im
      : /^sequence:[ \t]*["']?([ACGTURYSWKMBDHVN \t]+)["']?[ \t]*(?:#.*)?$/im).exec(body);
    if (!sequenceField && !scalar) continue;
    const sequence = (sequenceField?.[1] ?? scalar[1]).replace(grouped ? /[^ACGTURYSWKMBDHVN]/gi : /\s/g, "").toUpperCase().replace(/U/g, "T");
    const length = Number(/^length:[ \t]*(\d+)[ \t]*$/im.exec(metadata)?.[1]);
    const topology = /^topology:[ \t]*["']?(circular|linear)["']?[ \t]*(?:#.*)?$/im.exec(metadata)?.[1]?.toLowerCase()
      ?? (/^topology:/im.test(metadata) ? undefined : "circular");
    const field = sequenceField ?? scalar;
    const start = fence.index + fence[0].indexOf("\n") + 1 + field.index + field[0].indexOf(field[1]);
    molecules.push({ sequence, length, topology, start, end: start + field[1].length });
  }
  for (const record of source.matchAll(/^LOCUS[ \t]+[^\r\n]+\r?\n[\s\S]*?^ORIGIN[^\r\n]*\r?\n([\s\S]*?)^\/\/[ \t]*$/gm)) {
    const header = record[0].slice(0, record[0].indexOf("\n"));
    const sequence = record[1].replace(/[^a-z]/gi, "").toUpperCase().replace(/U/g, "T");
    const length = Number(/\s(\d+)\s+bp\b/i.exec(header)?.[1]);
    const topology = /\b(circular|linear)\b/i.exec(header)?.[1]?.toLowerCase();
    const start = record.index + record[0].indexOf(record[1], record[0].indexOf("\nORIGIN") + 1);
    if (sequence) molecules.push({ sequence, length, topology, start, end: start + record[1].length });
  }
  return molecules;
}

/** @param {{sequence:string, length:number, topology?:string}} molecule */
export function isVerifiedPublicMolecule(molecule, references = VERIFIED_PUBLIC_REFERENCES) {
  return references.some(reference => molecule.length === reference.length
    && molecule.sequence.length === reference.length && molecule.topology === reference.topology
    && referenceDnaStrands(reference).some(strand => strand.includes(molecule.sequence)));
}

/** Sequence-only copies of a verified reference are public spans. Mask only
 * those residue bytes when collecting prose; annotations and metadata remain.
 * @param {string} source */
export function publicReferenceProseSource(source, whitelist) {
  if (!/[ACGTU]{15}/i.test(source)) return source;
  const publicStrands = whitelist?.referenceEvidence?.references.flatMap(referenceDnaStrands) ?? [];
  if (!publicStrands.length) return source;
  const publicSeeds = publicDnaSeedIndex(publicStrands);
  const spans = [];
  for (const run of biologicalSequenceRuns(source, undefined, PRIVATE_DNA_WIDTH, false)) {
    for (const { start, end } of indexedPublicDnaSpans(run.value.toUpperCase().replace(/U/g, "T"), publicStrands, publicSeeds)) {
      for (let at = start; at < end; at++) spans.push(run.offsets[at]);
    }
  }
  if (!spans.length) return source;
  const chars = source.split("");
  for (const offset of spans) chars[offset] = " ";
  return chars.join("");
}

/** Greedy maximal exact spans keep their junction windows private, even if
 * another record happens to contain those short windows. Molecules retain
 * the evidence that a window union cannot represent.
 * @param {readonly {kind:string,value:string,sourceIndex?:number}[]} runs
 * @param {readonly string[]} sources
 * @param {readonly string[]} publicDna */
function referenceEvidence(runs, sources, publicDna, references) {
  const publicSeeds = publicDnaSeedIndex(publicDna);
  const retainedDna = new Set();
  const alignedDna = new Set();
  const alignmentRows = new Set();
  const rowsBySource = new Map();
  for (const [sourceIndex, source] of sources.entries()) {
    const rows = [];
    for (const fence of source.matchAll(/^(`{3,}|~{3,})molbio-msa[^\r\n]*\r?\n([\s\S]*?)^\1[ \t]*$/gim)) {
      if (!/^alphabet:[ \t]*["']?(?:dna|rna)["']?[ \t]*$/im.test(fence[2])) continue;
      const fasta = /^alignedFasta:[ \t]*\|[+-]?[ \t]*\r?\n((?:[ \t]+[^\r\n]*(?:\r?\n|$))*)/m.exec(fence[2])?.[1];
      if (!fasta) continue;
      for (const row of fasta.split(/^[ \t]+>[^\r\n]*(?:\r?\n|$)/m).slice(1)) {
        if (!/^[ACGTURYSWKMBDHVN\s-]+$/i.test(row)) continue;
        const value = row.replace(/[\s-]/g, "").toUpperCase().replace(/U/g, "T");
        if (value.length < PRIVATE_DNA_WIDTH) continue;
        alignmentRows.add(value); alignmentRows.add(reverseComplement(value)); rows.push(value, reverseComplement(value));
      }
    }
    if (rows.length) rowsBySource.set(sourceIndex, { rows, seeds: publicDnaSeedIndex(rows) });
  }
  // An alignment is derived evidence, never permission to release an
  // independently private copy of the same DNA.
  const independentDna = new Set();
  const independentRuns = new Set();
  if (alignmentRows.size) for (const run of runs) if (run.kind === "dna") {
    // Saved reports repeat row fragments in parsed scalars, FASTA, Clustal
    // and JSON. Keep the source witness, including a label's short base tail.
    const sourceRows = rowsBySource.get(run.sourceIndex);
    const span = sourceRows && indexedPublicDnaSpans(run.value, sourceRows.rows, sourceRows.seeds).next().value;
    if (span && span.start < PRIVATE_DNA_WIDTH && run.value.length - span.end < PRIVATE_DNA_WIDTH) {
      alignedDna.add(run.value); alignedDna.add(reverseComplement(run.value));
    } else {
      independentRuns.add(run.value); independentRuns.add(reverseComplement(run.value));
      for (const kmer of biologicalSequenceKmers(run.value, "dna")) independentDna.add(kmer);
    }
  }
  for (const value of alignmentRows) if (!independentRuns.has(value)) alignedDna.add(value);
  for (const value of independentRuns) alignedDna.delete(value);
  const clippedDna = new Map();
  const endDna = new Map();
  const addEnd = strand => {
    if (strand.length < 2 * PRIVATE_DNA_WIDTH) return;
    const end = strand.slice(0, 2 * PRIVATE_DNA_WIDTH);
    if (publicDna.some(publicStrand => publicStrand.includes(end.slice(0, PRIVATE_DNA_WIDTH)))) return;
    const anchor = end.slice(PRIVATE_DNA_WIDTH);
    const bucket = endDna.get(anchor) ?? { ends: new Set(), overflow: false };
    if (!bucket.ends.has(end)) {
      if (bucket.ends.size < PRIVATE_ENDS_PER_ANCHOR) bucket.ends.add(end);
      else bucket.overflow = true;
    }
    endDna.set(anchor, bucket);
  };
  const seenDna = new Set();
  for (const { kind, value } of [...runs, ...[...alignmentRows].map(value => ({ kind: "dna", value }))]) {
    if (kind !== "dna" || value.length < PRIVATE_DNA_WIDTH) continue;
    if (seenDna.has(value)) continue;
    seenDna.add(value);
    if (publicDna.some(strand => strand.includes(value))) continue;
    // A repeated fragment cannot invent new private boundaries by losing its
    // row's public flanks. Its ordinary k-mers still supply private evidence.
    if (alignedDna.has(value) && !alignmentRows.has(value)) continue;
    const reverse = reverseComplement(value);
    if (!alignedDna.has(value)) { retainedDna.add(value); retainedDna.add(reverse); }
    // Two changed end bases must not strand the remaining original
    // private bases outside the exact-match floor. Keep an inner 15-base
    // anchor and compare only the bounded outer 15 bases, on both strands.
    for (const strand of [value, reverse]) addEnd(strand);
    const spans = [...indexedPublicDnaSpans(value, publicDna, publicSeeds)];
    // Every non-public interval has two ends, including short inserts inside
    // a saved alignment. The inward anchor may extend into its public flank;
    // that flank alone is never evidence for a changed private end.
    let privateStart = 0;
    for (const { start, end } of [...spans, { start: value.length, end: value.length }]) {
      if (privateStart < start) {
        addEnd(value.slice(privateStart));
        addEnd(reverse.slice(value.length - start));
      }
      privateStart = end;
    }
    const publicAt = at => spans.some(span => span.start <= at && at < span.end);
    if (alignedDna.has(value)) for (let at = 0; at + PRIVATE_DNA_WIDTH <= value.length; at++) {
      const window = value.slice(at, at + PRIVATE_DNA_WIDTH);
      if (publicSeeds.has(window)) continue;
      // Only a window crossing public spans needs per-residue clipping.
      const privateAt = spans.some(span => span.start < at + PRIVATE_DNA_WIDTH && at < span.end)
        ? Array.from({ length: PRIVATE_DNA_WIDTH }, (_, index) => index).filter(index => !publicAt(at + index)) : undefined;
      // Entirely private windows and novel public/public junctions keep the
      // ordinary whole-token rule. Only a mixed public/private boundary clips.
      if (!privateAt || !privateAt.length || privateAt.length === PRIVATE_DNA_WIDTH) {
        independentDna.add(window); independentDna.add(reverseComplement(window)); continue;
      }
      for (const [key, positions] of [[window, privateAt], [reverseComplement(window), privateAt.map(index => PRIVATE_DNA_WIDTH - 1 - index)]]) {
        const prior = clippedDna.get(key) ?? new Set();
        for (const index of positions) prior.add(index);
        clippedDna.set(key, prior);
      }
    }
    for (const { start, end } of spans) {
      // A maximal public span's endpoints do not authorize its neighbours.
      for (const boundary of [start, end]) {
        if (boundary === 0 || boundary === value.length) continue;
        if (alignedDna.has(value) && !(publicAt(boundary - 1) && publicAt(boundary))) continue;
        const junction = value.slice(Math.max(0, boundary - PRIVATE_DNA_WIDTH + 1), Math.min(value.length, boundary + PRIVATE_DNA_WIDTH - 1));
        if (junction.length >= PRIVATE_DNA_WIDTH && !publicDna.some(strand => strand.includes(junction))) {
          retainedDna.add(junction); retainedDna.add(reverseComplement(junction));
        }
      }
    }
  }
  for (const window of independentDna) clippedDna.delete(window);
  const molecules = sources.flatMap(sequenceMolecules).filter(molecule => !isVerifiedPublicMolecule(molecule, references))
    .map(molecule => ({ ...molecule, strands: [molecule.sequence, reverseComplement(molecule.sequence)]
      .map(strand => molecule.topology === "circular" ? strand + strand : strand) }));
  for (const molecule of molecules) if (molecule.topology === "circular") {
    const junction = molecule.sequence.slice(-PRIVATE_DNA_WIDTH + 1) + molecule.sequence.slice(0, PRIVATE_DNA_WIDTH - 1);
    if (!publicDna.some(strand => strand.includes(junction))) {
      retainedDna.add(junction); retainedDna.add(reverseComplement(junction));
    }
  }
  return { retainedDna, molecules, references, publicDna, endDna, clippedDna };
}

/** An operation-local index of literal seeds, rebuilt from the captured DNA.
 * Never cache privacy results or retain a vault snapshot between actions. */
function publicDnaSeedIndex(publicDna) {
  const seeds = new Set();
  for (const strand of publicDna) for (let at = 0; at + PRIVATE_DNA_WIDTH <= strand.length; at++) {
    seeds.add(strand.slice(at, at + PRIVATE_DNA_WIDTH));
  }
  return seeds;
}

export function* exactPublicDnaSpans(value, publicDna) {
  if (value.length < PRIVATE_DNA_WIDTH || !publicDna.length) return;
  yield* indexedPublicDnaSpans(value, publicDna, publicDnaSeedIndex(publicDna));
}

function* indexedPublicDnaSpans(value, publicDna, publicSeeds) {
  let start = 0;
  while (start + PRIVATE_DNA_WIDTH <= value.length) {
    const seed = value.slice(start, start + PRIVATE_DNA_WIDTH);
    if (!publicSeeds.has(seed)) { start++; continue; }
    // Prefix membership is monotone, so native substring search can find the
    // same maximal exact span without expanding every repeated seed.
    let low = PRIVATE_DNA_WIDTH, high = value.length - start;
    while (low < high) {
      const size = Math.ceil((low + high) / 2);
      if (publicDna.some(strand => strand.includes(value.slice(start, start + size)))) low = size;
      else high = size - 1;
    }
    const end = start + low;
    yield { start, end };
    start = end;
  }
}

// Only the bounded end check treats an outgoing ambiguity code as a possible
// original base. Exact evidence and public provenance still compare literally.
const baseMasks = { A: 1, C: 2, G: 4, T: 8, R: 5, Y: 10, S: 6, W: 9,
  K: 12, M: 3, B: 14, D: 13, H: 11, V: 7, N: 15 };
function withinTwoEndEdits(original, copy) {
  // A few ambiguity replacements can stand in for original bases (including
  // NRY). A masked end full of Ns must not invent ownership of public flanks.
  const ambiguities = copy.match(/[RYSWKMBDHVN]/g)?.length ?? 0;
  const compatible = ambiguities > 0 && ambiguities <= 3;
  let previous = Array.from({ length: copy.length + 1 }, (_, at) => Math.min(at, 3));
  let current = new Array(copy.length + 1);
  for (let left = 1; left <= PRIVATE_DNA_WIDTH; left++) {
    current.fill(3); current[0] = Math.min(left, 3);
    let minimum = 3;
    for (let right = Math.max(1, left - PRIVATE_END_EDIT_LIMIT); right <= Math.min(copy.length, left + PRIVATE_END_EDIT_LIMIT); right++) {
      const cost = original[left - 1] === copy[right - 1]
        || (compatible && (baseMasks[original[left - 1]] & baseMasks[copy[right - 1]])) ? 0 : 1;
      current[right] = Math.min(previous[right] + 1, current[right - 1] + 1, previous[right - 1] + cost);
      minimum = Math.min(minimum, current[right]);
    }
    if (minimum > PRIVATE_END_EDIT_LIMIT) return false;
    [previous, current] = [current, previous];
  }
  return previous[copy.length] <= PRIVATE_END_EDIT_LIMIT;
}

function* changedEndWindows(value, endDna, publicDna) {
  // Five constant widths and at most eight ends per hash lookup: scanning is
  // O(output length + verified ends), independent of total signature count.
  for (let at = PRIVATE_DNA_WIDTH - PRIVATE_END_EDIT_LIMIT; at + PRIVATE_DNA_WIDTH <= value.length; at++) {
    const bucket = endDna.get(value.slice(at, at + PRIVATE_DNA_WIDTH));
    if (!bucket) continue;
    if (bucket.overflow) {
      const start = Math.max(0, at - PRIVATE_DNA_WIDTH - PRIVATE_END_EDIT_LIMIT);
      // One width per run avoids a separate emitted-byte scan for each short
      // prefix at its beginning. This only widens the withheld interval.
      const end = Math.min(value.length, start + 2 * PRIVATE_DNA_WIDTH + PRIVATE_END_EDIT_LIMIT), window = value.slice(start, end);
      if (!publicDna.some(strand => strand.includes(window))) {
        yield { start, end, window, sequence: bucket.ends.values().next().value };
      }
      continue;
    }
    for (const width of [PRIVATE_DNA_WIDTH, PRIVATE_DNA_WIDTH - 1, PRIVATE_DNA_WIDTH + 1, PRIVATE_DNA_WIDTH - PRIVATE_END_EDIT_LIMIT, PRIVATE_DNA_WIDTH + PRIVATE_END_EDIT_LIMIT]) {
      if (at < width) continue;
      const window = value.slice(at - width, at + PRIVATE_DNA_WIDTH);
      for (const end of bucket.ends) {
        // Do not reinterpret an intact end as deletion of its first base or
        // insertion of the preceding public base. Exact windows already have
        // their ordinary ownership (including alignment clipping).
        if (value.slice(at - PRIVATE_DNA_WIDTH, at) === end.slice(0, PRIVATE_DNA_WIDTH)) continue;
        if (withinTwoEndEdits(end, window.slice(0, width)) && !publicDna.some(strand => strand.includes(window))) {
          yield { start: at - width, end: at + PRIVATE_DNA_WIDTH, window, sequence: end };
        }
      }
    }
  }
}

/** Add whole-molecule evidence at the final emitted-byte boundary. It cannot
 * be expressed by subtracting public windows: a deletion at the origin has
 * public linear bases but a private circular junction.
 * @param {string} source
 * @param {ReadonlySet<string>} dna
 * @param {ReadonlySet<string>} protein
 * @param {{referenceEvidence?: ReturnType<typeof referenceEvidence>}} [whitelist] */
export function* privateSequenceMatches(source, dna, protein, whitelist) {
  const references = whitelist?.referenceEvidence?.references ?? [];
  const publicDna = whitelist?.referenceEvidence?.publicDna ?? [];
  const publicRanges = [];
  if (dna.size === 0 && protein.size === 0 && !whitelist?.referenceEvidence?.molecules.length
    && !whitelist?.referenceEvidence?.endDna?.size && !whitelist?.referenceEvidence?.clippedDna?.size) return;
  if (whitelist) for (const molecule of sequenceMolecules(source)) {
    if (molecule.start !== undefined && isVerifiedPublicMolecule(molecule, references)) publicRanges.push(molecule);
  }
  if (whitelist) for (const run of biologicalSequenceRuns(source, undefined, PRIVATE_DNA_WIDTH, false)) {
    const value = run.value.toUpperCase().replace(/U/g, "T");
    if (publicDna.some(strand => strand.includes(value))) {
      publicRanges.push({ start: run.offsets[0], end: run.offsets.at(-1) + 1 });
    }
  }
  for (const match of privateBiologicalSequenceMatches(source, dna, protein)) {
    if (!publicRanges.some(range => range.start <= match.start && match.end <= range.end)) yield match;
  }
  const evidence = whitelist?.referenceEvidence;
  // Mixed alignment windows own only their non-public residues. Preserve
  // source offsets through wrapping and decoding; never trim independent
  // private evidence or public/public junctions to these clipped intervals.
  const decoded = /[&%]/.test(source) ? decodedPrivacyText(source) : undefined;
  const readings = [{ text: source, originalOffset: (offset, _end = false) => offset },
    ...(decoded && decoded.text !== source ? [decoded] : [])];
  if (evidence?.clippedDna?.size) for (const reading of readings) {
    for (const run of biologicalSequenceRuns(reading.text, undefined, PRIVATE_DNA_WIDTH, false)) {
      const value = run.value.toUpperCase().replace(/U/g, "T");
      for (let at = 0; at + PRIVATE_DNA_WIDTH <= value.length; at++) {
        const window = value.slice(at, at + PRIVATE_DNA_WIDTH), positions = evidence.clippedDna.get(window);
        if (!positions) continue;
        // Adjacent offsets coalesce later with ordinary matches. One residue
        // per interval also handles line breaks and encoded bytes exactly.
        for (const index of positions) {
          const start = reading.originalOffset(run.offsets[at + index]);
          const end = reading.originalOffset(run.offsets[at + index] + 1, true);
          yield { start, end, text: source.slice(start, end), sequence: window };
        }
      }
    }
  }
  if (evidence?.endDna?.size) {
    const changedEnds = new Map();
    for (const reading of readings) for (const run of biologicalSequenceRuns(reading.text, undefined, PRIVATE_DNA_WIDTH, false, false)) {
      const value = run.value.toUpperCase().replace(/U/g, "T");
      for (const strand of [value, reverseComplement(value)]) for (const hit of changedEndWindows(strand, evidence.endDna, publicDna)) {
        if (changedEnds.get(hit.window) === hit.sequence) continue;
        changedEnds.set(hit.window, hit.sequence); changedEnds.set(reverseComplement(hit.window), reverseComplement(hit.sequence));
      }
    }
    if (changedEnds.size) for (const match of privateBiologicalSequenceMatches(source, new Set(changedEnds.keys()), new Set())) {
      yield { ...match, sequence: changedEnds.get(match.sequence) ?? match.sequence };
    }
    // A circular product can put the short private end across bp 1. Check
    // only that closure, retaining original offsets on either strand.
    for (const reading of readings) {
      const molecules = sequenceMolecules(reading.text);
      if (/^[ \t]*sequence:/im.test(reading.text)) for (const molecule of readSequenceMolecules(reading.text, true)) {
        if (!molecules.some(prior => prior.start === molecule.start && prior.end === molecule.end)) molecules.push(molecule);
      }
      for (const molecule of molecules) if (molecule.topology === "circular") {
        const width = Math.min(PRIVATE_END_CIRCULAR_SIDE_WIDTH, molecule.sequence.length);
        const closure = molecule.sequence.slice(-width) + molecule.sequence.slice(0, width);
        let offsets;
        // An insertion immediately before an intact end leaves an exact private
        // prefix. Across bp 1 the ordinary linear reader cannot see that prefix;
        // retain its exact ownership, especially clipped alignment residues.
        const exactClosureWindows = function* () {
          for (let at = Math.max(0, width - PRIVATE_DNA_WIDTH + 1); at < width && at + PRIVATE_DNA_WIDTH <= closure.length; at++) {
            const window = closure.slice(at, at + PRIVATE_DNA_WIDTH);
            const positions = evidence.clippedDna?.get(window);
            if (dna.has(window) || positions) yield { start: at, end: at + PRIVATE_DNA_WIDTH, sequence: window,
              positions: dna.has(window) ? undefined : positions };
          }
        };
        for (const reversed of [false, true]) for (const hit of [
          ...(!reversed && !isVerifiedPublicMolecule(molecule, references) ? exactClosureWindows() : []),
          ...changedEndWindows(reversed ? reverseComplement(closure) : closure, evidence.endDna, publicDna),
        ]) {
          if (hit.start >= width || hit.end <= width) continue;
          offsets ??= [...reading.text.slice(molecule.start, molecule.end).matchAll(/[ACGTURYSWKMBDHVN]/gi)].map(match => molecule.start + match.index);
          if (offsets.length !== molecule.sequence.length) {
            const start = reading.originalOffset(molecule.start), end = reading.originalOffset(molecule.end, true);
            yield { start, end, text: source.slice(start, end), sequence: hit.sequence }; continue;
          }
          const edge = [...offsets.slice(-width), ...offsets.slice(0, width)];
          if (reversed) edge.reverse();
          for (let at = hit.start; at < hit.end; at++) {
            if (hit.positions && !hit.positions.has(at - hit.start)) continue;
            const start = reading.originalOffset(edge[at]), end = reading.originalOffset(edge[at] + 1, true);
            yield { start, end, text: source.slice(start, end), sequence: hit.sequence };
          }
        }
      }
    }
  }
  if (!evidence?.molecules.length) return;
  const whole = new Set();
  const candidates = sequenceMolecules(source);
  // A complete private molecule is still private when pasted as FASTA or
  // plain DNA. Keep exact whole reference spans public in those containers.
  for (const run of biologicalSequenceRuns(source, undefined, PRIVATE_DNA_WIDTH, false)) {
    // A larger annotated molecule owns its sequence and junction. A contained
    // linear backbone span does not copy the smaller molecule's closure.
    if (candidates.some(candidate => candidate.start <= run.offsets[0]
      && run.offsets.at(-1) < candidate.end)) continue;
    const sequence = run.value.toUpperCase().replace(/U/g, "T");
    if (references.some(reference => reference.length === sequence.length
      && referenceDnaStrands(reference).some(strand => strand.includes(sequence)))) continue;
    for (const molecule of evidence.molecules) {
      const length = molecule.sequence.length;
      if (sequence.length < length || references.some(reference => reference.length === length
        && referenceDnaStrands(reference).some(strand => strand.includes(molecule.sequence)))) continue;
      // Native whole-string search avoids expanding every repeated seed in
      // low-complexity demo backbones. This still compares every full base.
      for (let start = 0; start + length <= sequence.length; start++) {
        const window = sequence.slice(start, start + length);
        if (molecule.strands.some(strand => strand.includes(window))) whole.add(window);
      }
    }
  }
  for (const candidate of candidates) {
    if (isVerifiedPublicMolecule(candidate, references)) continue;
    for (const privateMolecule of evidence.molecules) {
      if (candidate.sequence.length !== privateMolecule.sequence.length) continue;
      if (privateMolecule.strands.some(strand => strand.includes(candidate.sequence))) {
        whole.add(candidate.sequence);
      }
    }
  }
  if (whole.size) yield* privateBiologicalSequenceMatches(source, whole, new Set());
}

/** Preserve YAML structure and scalar boundaries while removing public
 * residues from prose evidence. The original values still supply identifiers.
 * @param {unknown} value @param {Map<object, unknown>} [seen]
 * @returns {any} */
export function publicReferenceProseValue(value, whitelist, seen = new Map()) {
  if (!whitelist?.referenceEvidence?.references.length) return value;
  if (typeof value === "string") return publicReferenceProseSource(value, whitelist);
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return seen.get(value);
  const result = Array.isArray(value) ? [] : Object.create(null);
  seen.set(value, result);
  if (value instanceof Map) {
    const map = new Map(); seen.set(value, map);
    for (const [key, entry] of value) map.set(key, publicReferenceProseValue(entry, whitelist, seen));
    return map;
  }
  if (value instanceof Set) {
    const set = new Set(); seen.set(value, set);
    for (const entry of value) set.add(publicReferenceProseValue(entry, whitelist, seen));
    return set;
  }
  // Keys remain identifiers. Keeping their exact identity also prevents two
  // DNA keys from collapsing, or __proto__ from discarding an annotation.
  for (const [key, entry] of Object.entries(value)) result[key] = publicReferenceProseValue(entry, whitelist, seen);
  return result;
}
