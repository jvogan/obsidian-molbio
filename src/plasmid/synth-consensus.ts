/**
 * synth-consensus.ts — Canonical majority-call consensus template synthesis.
 *
 * One implementation shared by its callers, which adapt their own input
 * shapes (SangerRead, ParsedSequence, `{ name, seq }`) to it:
 *
 *   1. `src/view/sanger-msa/sanger-msa-document.ts → computeConsensusTemplate`
 *   2. `src/plasmid/msa-builder-parse.ts → synthesizeTemplate`
 *
 * Two perf caps apply:
 *
 *   - 60 bp alignment-scoring sample (not full-overlap scoring)
 *   - 800 bp max-offset cap
 *
 * Algorithm:
 *   1. Sort reads by length, descending. Longest = anchor.
 *   2. For each non-anchor read, test forward and reverse-complement
 *      orientations against the growing scaffold. Reject placements with
 *      <20 informative bases or <70% identity.
 *   3. Build a positional pile in shared coordinate space. Each pile cell
 *      counts {A, C, G, T}; 'N' and ambiguity-codes are ignored.
 *      Whole reads are added, including 5′/3′ overhangs, so tiled reads may
 *      extend the consensus beyond the longest input read.
 *   4. Majority-call per position. Ties tie-break to the existing scaffold
 *      base where possible. Uncovered positions emit 'N'.
 *
 * Pure. No file I/O, no DOM, no Obsidian APIs. Safe for unit tests + workers.
 */

import { reverseComplement } from "./bio";

/** Minimal input shape — only `sequence` is required. */
export interface SynthConsensusRead {
  sequence: string;
}

const BASES = ["A", "C", "G", "T"] as const;
type Base = (typeof BASES)[number];
const PILE_KEYS = new Set<string>(BASES);

const MIN_OVERLAP_BP = 20;
const MIN_PLACEMENT_IDENTITY = 0.7;
const ALIGNMENT_SAMPLE_BP = 240;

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
export function synthConsensus(reads: SynthConsensusRead[]): string {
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
    if (step.done) return step.value;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

function* synthConsensusSteps(reads: SynthConsensusRead[]): Generator<void, string> {
  if (!Array.isArray(reads)) {
    throw new TypeError("Consensus reads must be an array.");
  }
  const normalizedReads = reads.map((read, index) => {
    if (!read || typeof read !== "object" || typeof read.sequence !== "string") {
      throw new TypeError(`Consensus read ${index + 1} must contain a string sequence.`);
    }
    const sequence = read.sequence.toUpperCase().replace(/\s/g, "");
    if (!/^[ACGTNRYSWKMBDHV]*$/.test(sequence)) {
      throw new RangeError(`Consensus read ${index + 1} contains non-IUPAC DNA symbols.`);
    }
    return { sequence };
  });
  if (normalizedReads.length === 0) return "";
  if (normalizedReads.length === 1) return normalizedReads[0].sequence;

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

  const callPosition = (pos: number): Base | "N" => {
    const counts = pile.get(pos);
    if (!counts) return "N";
    const anchorBase = pos >= 0 && pos < anchorSeq.length
      ? anchorSeq[pos]
      : "N";
    let best: Base = PILE_KEYS.has(anchorBase) ? anchorBase as Base : "A";
    let bestCount = -1;
    for (const base of BASES) {
      if (counts[base] > bestCount) {
        best = base;
        bestCount = counts[base];
      } else if (
        counts[base] === bestCount
        && base === anchorBase
      ) {
        best = base;
      }
    }
    return bestCount > 0 ? best : "N";
  };

  const scaffold = (): { sequence: string; start: number } => {
    let sequence = "";
    for (let pos = minPos; pos <= maxPos; pos++) sequence += callPosition(pos);
    return { sequence, start: minPos };
  };

  // For each non-anchor read, find a biologically credible placement in
  // either orientation and add the complete read (not merely its overlap).
  for (let ri = 1; ri < sorted.length; ri++) {
    const forward = sorted[ri].sequence;
    if (forward.length < MIN_OVERLAP_BP) continue;
    const current = scaffold();
    const candidates = [forward, reverseComplement(forward)];
    let best: Placement | null = null;
    for (const query of candidates) {
      const placement = yield* findBestPlacement(current.sequence, query);
      if (!placement) continue;
      if (
        best === null
        || placement.identity > best.identity
        || (
          placement.identity === best.identity
          && placement.informativeCompared > best.informativeCompared
        )
      ) {
        best = { ...placement, sequence: query };
      }
    }
    if (
      !best
      || best.informativeCompared < MIN_OVERLAP_BP
      || best.identity < MIN_PLACEMENT_IDENTITY
    ) {
      continue;
    }

    const globalOffset = current.start + best.offset;
    for (let i = 0; i < best.sequence.length; i++) {
      addToPile(globalOffset + i, best.sequence[i]);
    }
    minPos = Math.min(minPos, globalOffset);
    maxPos = Math.max(maxPos, globalOffset + best.sequence.length - 1);
  }

  // Majority-call. Ties prefer the anchor base for positions inside its span;
  // outside the anchor's span, ties prefer "A" (deterministic fallback so the
  // function stays pure — runs on the same inputs always return same output).
  let consensus = "";
  for (let pos = minPos; pos <= maxPos; pos++) consensus += callPosition(pos);
  return consensus;
}

interface Placement {
  offset: number;
  identity: number;
  informativeCompared: number;
  sequence: string;
}

function* findBestPlacement(reference: string, query: string): Generator<void, Placement | null> {
  let best: Placement | null = null;
  const minOffset = -query.length + MIN_OVERLAP_BP;
  const maxOffset = reference.length - MIN_OVERLAP_BP;
  for (let offset = minOffset; offset <= maxOffset; offset++) {
    if ((offset - minOffset) % 256 === 0) yield;
    const referenceStart = Math.max(0, offset);
    const queryStart = Math.max(0, -offset);
    const overlap = Math.min(
      reference.length - referenceStart,
      query.length - queryStart,
    );
    if (overlap < MIN_OVERLAP_BP) continue;

    const sampleCount = Math.min(overlap, ALIGNMENT_SAMPLE_BP);
    const stride = overlap / sampleCount;
    let matches = 0;
    let informativeCompared = 0;
    for (let sample = 0; sample < sampleCount; sample++) {
      const i = Math.min(overlap - 1, Math.floor(sample * stride));
      const referenceBase = reference[referenceStart + i];
      const queryBase = query[queryStart + i];
      if (!PILE_KEYS.has(referenceBase) || !PILE_KEYS.has(queryBase)) continue;
      informativeCompared++;
      if (referenceBase === queryBase) matches++;
    }
    const identity = informativeCompared > 0
      ? matches / informativeCompared
      : 0;
    if (
      best === null
      || identity > best.identity
      || (
        identity === best.identity
        && informativeCompared > best.informativeCompared
      )
    ) {
      best = {
        offset,
        identity,
        informativeCompared,
        sequence: query,
      };
    }
  }
  return best;
}
