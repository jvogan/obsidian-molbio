/**
 * synth-consensus.ts — Canonical majority-call consensus template synthesis.
 *
 * One implementation shared by its callers, which adapt their own input
 * shapes (SangerRead, ParsedSequence, `{ name, seq }`) to it:
 *
 *   1. `src/view/sanger-msa/sanger-msa-document.ts → computeConsensusTemplate`
 *   2. `src/plasmid/msa-builder-parse.ts → synthesizeTemplate`
 *
 * Score whole overlaps in both orientations. Only eligible, uniquely
 * placed reads extend the scaffold. Reconsider deferred reads whenever
 * additional observations can break a tie or bridge a missing interval.
 *
 * Pure. No file I/O, no DOM, no Obsidian APIs. Safe for unit tests + workers.
 */

import { baseSetToIupac, distinctSangerSources } from "./sanger-consensus";
import type { SangerSourceIdentity } from "./sanger-msa";
import { reverseComplement } from "./bio";

/** Minimal input shape — only `sequence` is required. */
export interface SynthConsensusRead extends SangerSourceIdentity {
  sequence: string;
}

const BASES = ["A", "C", "G", "T"] as const;
type Base = (typeof BASES)[number];
const PILE_KEYS = new Set<string>(BASES);

const MIN_OVERLAP_BP = 20;
const MIN_IDENTITY_PERCENT = 70;

/**
 * Compute a majority-call consensus from a set of overlapping reads.
 *
 * Input sequences are normalized via `.toUpperCase()` + whitespace strip.
 * Empty array returns `""`. A single read is returned verbatim (normalized).
 *
 * For 2+ reads, the longest read is the anchor; the rest are aligned in both
 * orientations by sliding-window offset against the growing scaffold.
 * Accepted reads contribute their complete sequence, including overhangs.
 */
export interface SynthConsensusReport {
  sequence: string;
  /** Zero-based input indices. Equally supported placements abstain. */
  ambiguousReads: number[];
  unplacedReads: number[];
}

export function synthConsensus(reads: SynthConsensusRead[]): string {
  return synthConsensusReport(reads).sequence;
}

export function synthConsensusReport(reads: SynthConsensusRead[]): SynthConsensusReport {
  const steps = synthConsensusSteps(reads);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

/** Same placement/voting algorithm, yielding bounded work and honoring aborts. */
export async function synthConsensusAsync(reads: SynthConsensusRead[], signal?: AbortSignal): Promise<string> {
  const steps = synthConsensusSteps(reads);
  for (;;) {
    if (signal?.aborted) throw new DOMException("Consensus synthesis aborted", "AbortError");
    const step = steps.next();
    if (step.done) return step.value.sequence;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

function* synthConsensusSteps(reads: SynthConsensusRead[]): Generator<void, SynthConsensusReport> {
  if (!Array.isArray(reads)) {
    throw new TypeError("Consensus reads must be an array.");
  }
  const candidates = reads.flatMap((read, index) => {
    if (read?.untrusted || read?.trace?.untrusted || read?.sourceRevision?.untrusted) return [];
    if (!read || typeof read !== "object" || typeof read.sequence !== "string") {
      throw new TypeError(`Consensus read ${index + 1} must contain a string sequence.`);
    }
    const sequence = read.sequence.toUpperCase().replace(/\s/g, "");
    if (!/^[ACGTNRYSWKMBDHV]*$/.test(sequence)) {
      throw new RangeError(`Consensus read ${index + 1} contains non-IUPAC DNA symbols.`);
    }
    return [{ ...read, sequence, index }];
  });
  const normalizedReads = distinctSangerSources(candidates);
  if (normalizedReads.length < 2) return {
    sequence: normalizedReads[0]?.sequence ?? "", ambiguousReads: [], unplacedReads: [],
  };

  // Anchor = longest normalized read. Sorting the raw strings allowed
  // formatting whitespace to make a biologically shorter read win anchor
  // tie-breaks and therefore change the synthesized consensus.
  const sorted = normalizedReads.sort(
    (a, b) => b.sequence.length - a.sequence.length
  );
  const anchorSeq = sorted[0].sequence;

  const pile = new Map<number, Record<Base, number>>();
  let minPos = 0;
  let maxPos = anchorSeq.length - 1;

  const addToPile = (pos: number, base: string): void => {
    if (!PILE_KEYS.has(base)) return; // skip N + ambiguity codes
    let counts = pile.get(pos);
    if (!counts) {
      counts = { A: 0, C: 0, G: 0, T: 0 };
      pile.set(pos, counts);
    }
    counts[base as Base]++;
  };

  // Seed pile with the anchor at offset 0.
  for (let i = 0; i < anchorSeq.length; i++) addToPile(i, anchorSeq[i]);

  const callPosition = (pos: number): string => {
    const counts = pile.get(pos);
    if (!counts) return "N";
    const anchorBase = pos >= 0 && pos < anchorSeq.length
      ? anchorSeq[pos]
      : "N";
    const max = Math.max(counts.A, counts.C, counts.G, counts.T);
    if (PILE_KEYS.has(anchorBase) && counts[anchorBase as Base] === max) return anchorBase;
    return baseSetToIupac(new Set(BASES.filter(base => counts[base] === max)));
  };

  const scaffold = (): { sequence: string; start: number } => {
    let sequence = "";
    for (let pos = minPos; pos <= maxPos; pos++) sequence += callPosition(pos);
    return { sequence, start: minPos };
  };

  let pending = sorted.slice(1);
  const ambiguous = new Set<number>();
  while (pending.length) {
    const deferred: typeof pending = [];
    for (const read of pending) {
      const current = scaffold();
      const best = yield* findBestPlacement(current.sequence, read.sequence);
      if (!best || best.tied) {
        if (best?.tied) ambiguous.add(read.index);
        else ambiguous.delete(read.index);
        deferred.push(read);
        continue;
      }
      ambiguous.delete(read.index);
      const globalOffset = current.start + best.offset;
      for (let i = 0; i < best.sequence.length; i++) addToPile(globalOffset + i, best.sequence[i]);
      minPos = Math.min(minPos, globalOffset);
      maxPos = Math.max(maxPos, globalOffset + best.sequence.length - 1);
    }
    if (deferred.length === pending.length) break;
    pending = deferred;
  }
  return {
    sequence: scaffold().sequence,
    ambiguousReads: [...ambiguous].sort((a, b) => a - b),
    unplacedReads: pending.map(read => read.index).filter(index => !ambiguous.has(index)).sort((a, b) => a - b),
  };
}

interface Placement {
  offset: number;
  score: number;
  sequence: string;
  tied: boolean;
}

/** +2 per match and -1 per mismatch rewards the amount of evidence.
 * Partial scores can only gain two points per remaining column. */
function* findBestPlacement(reference: string, forward: string): Generator<void, Placement | null> {
  let best: Placement | null = null;
  let work = 0;
  for (const query of new Set([forward, reverseComplement(forward)])) {
    const minOffset = -query.length + MIN_OVERLAP_BP;
    const maxOffset = reference.length - MIN_OVERLAP_BP;
    for (let offset = minOffset; offset <= maxOffset; offset++) {
      const r = Math.max(0, offset);
      const q = Math.max(0, -offset);
      const overlap = Math.min(reference.length - r, query.length - q);
      let matches = 0, compared = 0;
      const threshold: number = best?.score ?? 0;
      let i = 0;
      for (; i < overlap; i++) {
        if (++work >= 65536) { work = 0; yield; }
        const remaining = overlap - i;
        if (3 * matches - compared + 2 * remaining < threshold
          || 100 * (matches + remaining) < MIN_IDENTITY_PERCENT * (compared + remaining)) break;
        const left = reference[r + i], right = query[q + i];
        if (!PILE_KEYS.has(left) || !PILE_KEYS.has(right)) continue;
        compared++;
        if (left === right) matches++;
      }
      if (i !== overlap || compared < MIN_OVERLAP_BP || 100 * matches < MIN_IDENTITY_PERCENT * compared) continue;
      const score = 3 * matches - compared;
      if (!best || score > best.score) best = { offset, score, sequence: query, tied: false };
      else if (score === best.score) best.tied = true;
    }
  }
  return best;
}
