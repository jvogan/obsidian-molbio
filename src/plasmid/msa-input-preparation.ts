// @ts-expect-error TS5097 -- native source-option tests use explicit TypeScript paths.
import { reverseComplement } from "./bio.ts";

/** Shared, conservative origin preparation for the MSA dialog, Worker and bridge. */
export interface MsaSequenceInput {
  name: string;
  sequence: string;
  circular?: boolean;
  orientation?: MsaOrientation;
  /** Result metadata: zero-based shift after orientation; recomputed for new inputs. */
  rotation?: number;
}

/**
 * Reverse-complement a nucleotide row without silently changing an RNA-only
 * source into DNA. The shared biology primitive deliberately emits the DNA
 * convention (A -> T); MSA accepts both DNA and RNA and promises to retain
 * the input's U/T spelling in its aligned rows and consensus. Mixed T/U input
 * keeps the neutral DNA convention because there is no single source
 * alphabet to preserve.
 */
function reverseComplementMsaSequence(sequence: string): string {
  const clean = sequence.replace(/[\s.-]/g, "");
  const rnaOnly = /U/i.test(clean) && !/T/i.test(clean);
  const reversed = reverseComplement(clean);
  return rnaOnly ? reversed.replace(/T/g, "U") : reversed;
}

/** Bounded global alignment of the two origin flanks, allowing local indels. */
function flankScore(a: string, b: string): number {
  let previous = Int32Array.from({ length: b.length + 1 }, (_, i) => -4 * i);
  let current = new Int32Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    current[0] = -4 * i;
    for (let j = 1; j <= b.length; j++) {
      const match = a[i - 1] === b[j - 1] && /[ACGT]/.test(a[i - 1]);
      current[j] = Math.max(previous[j - 1] + (match ? 2 : -3), previous[j] - 4, current[j - 1] - 4);
    }
    [previous, current] = [current, previous];
  }
  return previous[b.length];
}

/** Find all best offsets within 10% substitutions on short, equal circles.
 * Stop evaluating an offset as soon as it cannot tie the best distance. */
function closeCircularMatch(reference: string, sequence: string) {
  const n = reference.length;
  if (n < 24 || n > 256 || n !== sequence.length || /[^ACGT]/.test(reference + sequence)) return;
  const doubled = sequence + sequence;
  let distance = Math.floor(n / 10), offset = -1, tied = false;
  let bestCanonical = "";
  for (let at = 0; at < n; at++) {
    let errors = 0;
    for (let i = 0; i < n && errors <= distance; i++) if (reference[i] !== doubled[at + i]) errors++;
    if (errors > distance) continue;
    const candidateSeq = doubled.slice(at, at + n);
    if (errors === distance && offset !== -1) {
      tied = true;
      // Choose the lexicographically smallest tied rotation so every input
      // origin of the circular molecule produces the same representative.
      if (candidateSeq < bestCanonical) {
        offset = at;
        bestCanonical = candidateSeq;
      }
    } else {
      distance = errors;
      offset = at;
      bestCanonical = candidateSeq;
      tied = false;
    }
  }
  return offset === -1 ? undefined : { distance, offset, tied };
}

/** Prefer verified whole-circle matches, then unique collinear words. */
function circularOriginPlacement<T extends { sequence: string; rotation?: number; rotationAmbiguous?: boolean }>(
  reference: string,
  row: T,
): { row: T; support: number; rotationAmbiguous?: true } {
  const k = Math.min(20, Math.floor(reference.length / 4));
  const sequence = row.sequence.toUpperCase().replace(/[\s.-]/g, ""), n = sequence.length;
  const scoringSequence = sequence.replace(/U/g, "T");
  if (n && n === reference.length && /^[ACGT]+$/.test(scoringSequence)) {
    const doubled = scoringSequence + scoringSequence;
    const exact = doubled.indexOf(reference);
    const exactTied = exact >= 0 && doubled.indexOf(reference, exact + 1) < n && doubled.indexOf(reference, exact + 1) >= 0;
    const close = exact < 0 ? closeCircularMatch(reference, scoringSequence) : undefined;
    const offset = close ? close.offset : exact;
    const ambiguous = Boolean(exactTied || close?.tied);
    if (offset >= 0) {
      const nextRow: T = offset === 0 && !ambiguous ? row : {
        ...(offset === 0 ? row : {
          ...row,
          sequence: sequence.slice(offset) + sequence.slice(0, offset),
          rotation: ((row.rotation ?? 0) + offset) % n,
        }),
        ...(ambiguous ? { rotationAmbiguous: true as const } : {}),
      };
      return { support: n - (close?.distance ?? 0), row: nextRow, ...(ambiguous ? { rotationAmbiguous: true as const } : {}) };
    }
  }
  if (k < 6 || n < k) return { row, support: 0 };
  // Each word's start in the reference, or -1 when it occurs twice.
  const words = new Map<string, number>();
  for (let at = 0; at <= reference.length - k; at++) {
    const word = reference.slice(at, at + k);
    if (/^[ACGT]+$/.test(word)) words.set(word, words.has(word) ? -1 : at);
  }
  const doubled = scoringSequence + scoringSequence.slice(0, k - 1);
  const own = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const word = doubled.slice(i, i + k);
    own.set(word, own.has(word) ? -1 : i);
  }
  // Exact runs of words unique to both: reference start p, row start q.
  let runs: { p: number; q: number; length: number }[] = [];
  for (const [word, p] of words) {
    const q = own.get(word);
    if (p < 0 || q === undefined || q < 0) continue;
    const last = runs[runs.length - 1];
    if (last && last.p + last.length - k + 1 === p && (last.q + last.length - k + 1) % n === q) last.length++;
    else runs.push({ p, q, length: k });
  }
  // The longest runs carry the evidence; bound the cubic search below.
  runs = runs.sort((a, b) => b.length - a.length || a.p - b.p).slice(0, 64).sort((a, b) => a.p - b.p);
  // Cutting the row at each run's start gives every order its blocks can
  // take. Chain the runs collinear with the reference for each cut.
  let chain: number[] = [], weight = 2 * k - 1;
  for (const cut of runs) {
    const at = (run: typeof cut) => (run.q - cut.q + n) % n;
    const score: number[] = [], from: number[] = [];
    runs.forEach((run, i) => {
      score[i] = at(run) + run.length <= n ? run.length : 0; from[i] = -1;
      for (let j = 0; j < i && score[i]; j++) {
        const before = runs[j], overlap = Math.max(0, before.p + before.length - run.p, at(before) + before.length - at(run));
        if (score[j] && at(before) < at(run) && overlap < run.length && score[j] + run.length - overlap > score[i]) {
          score[i] = score[j] + run.length - overlap; from[i] = j;
        }
      }
    });
    const end = score.indexOf(Math.max(...score));
    if (score[end] > weight) {
      weight = score[end]; chain = [];
      for (let i = end; i >= 0; i = from[i]) chain.push(i);
    }
  }
  if (!chain.length) return { row, support: 0 };
  const last = runs[chain[0]], first = runs[chain[chain.length - 1]];
  const gap = (first.q - (last.q + last.length) % n + n) % n;
  if (first.q <= gap) return { row, support: weight };
  const rotation = (first.q - Math.min(first.p, gap) + n) % n;
  return { row: { ...row, sequence: sequence.slice(rotation) + sequence.slice(0, rotation), rotation: ((row.rotation ?? 0) + rotation) % n }, support: weight };
}

/**
 * Each circular row takes the origin that puts the most sequence shared with
 * the reference into one collinear chain. Evidence is every word unique to
 * both sequences, wherever it lies, so a reference may start in sequence that
 * no other row has. The cut falls between the chain's last and first blocks
 * and never inside a block, so an internal indel cannot move it. A supplied
 * origin in that gap stays; otherwise the first block's offset from the
 * reference start places it. The first row is fixed.
 */
export function rotateCircularMsaInputs<T extends { sequence: string; circular?: boolean; rotation?: number }>(
  rows: readonly T[],
  onProgress?: (fraction: number) => void,
): T[] {
  onProgress?.(0);
  const reference = rows[0]?.sequence.toUpperCase().replace(/[\s.-]/g, "").replace(/U/g, "T");
  if (!reference) { onProgress?.(1); return [...rows]; }

  const placed = new Set<number>([0]);
  const rotated = rows.map((row, index) => {
    if (index === 0 || !row.circular) { placed.add(index); return row; }
    const candidate = circularOriginPlacement(reference, row);
    if (candidate.support) placed.add(index);
    onProgress?.(0.1 + 0.7 * (index + 1) / rows.length);
    return candidate.row;
  });
  // Reference words cannot place an unrelated family. Grow from prepared
  // partners by the strongest verified chain; disconnected families keep a
  // deterministic representative's supplied origin. Only unsupported rows
  // move, so indirect evidence never overrides a reference-supported origin.
  const pending = new Set(rows.map((_, i) => i).filter(i => !placed.has(i)));
  const compare = (a: number, b: number): number => rows[b].sequence.length - rows[a].sequence.length
    || (rows[a].sequence < rows[b].sequence ? -1 : rows[a].sequence > rows[b].sequence ? 1 : 0);
  const candidates = new Map<number, { row: T; support: number; partner: number }>();
  const offered = new Set<number>();
  while (pending.size) {
    for (const partner of placed) if (!offered.has(partner)) {
      offered.add(partner);
      const reference = rotated[partner].sequence.toUpperCase().replace(/[\s.-]/g, "").replace(/U/g, "T");
      for (const i of pending) {
        const candidate = circularOriginPlacement(reference, rotated[i]), previous = candidates.get(i);
        if (candidate.support && (!previous || candidate.support > previous.support
          || candidate.support === previous.support && compare(partner, previous.partner) < 0)) candidates.set(i, { ...candidate, partner });
      }
    }
    const next = [...pending].sort((a, b) => (candidates.get(b)?.support ?? 0) - (candidates.get(a)?.support ?? 0) || compare(a, b))[0];
    rotated[next] = candidates.get(next)?.row ?? rotated[next];
    pending.delete(next); placed.add(next);
  }
  // A reference that shares no block with an exact clone family cannot place
  // their origins. Full circular equality still proves their relative origins.
  // Select one already-prepared family member deterministically, then verify
  // every transferred rotation against its entire sequence. Never transfer
  // through a partial shared block, ambiguous bases, or a linear fragment.
  const clean = rotated.map(row => row.sequence.toUpperCase().replace(/[\s.-]/g, ""));
  const scoringSequences = clean.map(sequence => sequence.replace(/U/g, "T"));
  const visited = new Set<number>();
  for (let i = 0; i < rotated.length; i++) {
    if (!visited.has(i) && rotated[i].circular && /^[ACGT]+$/.test(scoringSequences[i])) {
      const family = [i];
      const doubled = scoringSequences[i] + scoringSequences[i];
      for (let j = i + 1; j < rotated.length; j++) {
        if (visited.has(j) || !rotated[j].circular || clean[j].length !== clean[i].length) continue;
        const offset = doubled.indexOf(scoringSequences[j]);
        if (offset >= 0 && offset < clean[i].length) family.push(j);
      }
      if (family.length > 1) {
        const width = Math.min(128, Math.floor(reference.length / 2), Math.floor(clean[i].length / 2));
        const scores = new Map(family.map(at => [at, flankScore(reference.slice(0, width), scoringSequences[at].slice(0, width))
          + flankScore(reference.slice(-width), scoringSequences[at].slice(-width))]));
        const representative = family.includes(0) ? 0 : [...family].sort((a, b) => scores.get(b)! - scores.get(a)!
          || (clean[a] < clean[b] ? -1 : clean[a] > clean[b] ? 1 : 0))[0];
        for (const at of family) {
          visited.add(at);
          if (at === representative) continue;
          const offset = (scoringSequences[at] + scoringSequences[at]).indexOf(scoringSequences[representative]);
          if (offset > 0 && offset < clean[at].length) rotated[at] = { ...rotated[at], sequence: clean[at].slice(offset) + clean[at].slice(0, offset),
            rotation: ((rotated[at].rotation ?? 0) + offset) % clean[at].length };
        }
      }
    }
    onProgress?.(0.8 + 0.2 * (i + 1) / rows.length);
  }
  onProgress?.(1);
  return rotated;
}

export type MsaOrientation = "auto" | "forward" | "reverse-complement";
export interface MsaInputAdjustment {
  name: string;
  orientation: Exclude<MsaOrientation, "auto">;
  /** Bases removed from the oriented sequence's start and appended to its end. */
  rotation: number;
  /** A circular input: its end gaps against the reference count. */
  circular?: true;
  /** Automatic strand selection lacked a decisive comparison. */
  orientationUndecided?: true;
  /** The same sequence occurs at more than one circular origin. */
  rotationAmbiguous?: true;
  /** The aligned template span occurs at multiple positions. */
  placementAmbiguous?: true;
}

/**
 * Require a substantial, decisive surplus of unique shared 20-mers for normal
 * sequences, with a conservative adaptive k-mer fallback for short sequences
 * where the sequence length or a single substitution limits 20-mer support.
 */
export function suggestMsaOrientation(reference: string, sequence: string, circular = false): {
  undecided?: true;
  orientation: Exclude<MsaOrientation, "auto">;
  forwardKmers: number;
  reverseKmers: number;
} {
  const cleanRef = reference.toUpperCase().replace(/[\s.-]/g, "").replace(/U/g, "T");
  const cleanSeq = sequence.toUpperCase().replace(/[\s.-]/g, "").replace(/U/g, "T");
  const words = (value: string, k: number): Set<string> => {
    const result = new Set<string>();
    for (let i = 0; i + k <= value.length; i++) {
      const word = value.slice(i, i + k);
      if (/^[ACGT]+$/.test(word)) result.add(word);
    }
    return result;
  };
  const shared = (refSet: Set<string>, value: string, k: number): number => {
    let count = 0;
    for (const word of words(value, k)) if (refSet.has(word)) count++;
    return count;
  };
  const rcSeq = reverseComplement(cleanSeq);
  const minLen = Math.min(cleanRef.length, cleanSeq.length);
  const comparableCircle = circular && minLen > 0 && cleanRef.length === cleanSeq.length;
  const wrap = (s: string, k: number) => circular && s.length >= k ? s + s.slice(0, k - 1) : s;
  const cyclicWords = (s: string, k: number) => words(comparableCircle ? wrap(s, k) : s, k);
  if (comparableCircle && /^[ACGT]+$/.test(cleanRef + cleanSeq)) {
    const exact = (cleanRef + cleanRef).slice(0, -1);
    const forward = exact.includes(cleanSeq), reverse = exact.includes(rcSeq);
    if (forward || reverse) {
      const ref = cyclicWords(cleanRef, 20);
      return { orientation: reverse && !forward ? "reverse-complement" : "forward",
        forwardKmers: shared(ref, wrap(cleanSeq, 20), 20), reverseKmers: shared(ref, wrap(rcSeq, 20), 20),
        ...(forward && reverse ? { undecided: true as const } : {}) };
    }
  }
  const referenceWords20 = cyclicWords(cleanRef, 20);
  const forwardKmers = shared(referenceWords20, wrap(cleanSeq, 20), 20);
  const reverseKmers = shared(referenceWords20, wrap(rcSeq, 20), 20);
  const vote = (f: number, r: number, minimum: number, margin: number) => {
    const decisive = Math.max(f, r) >= minimum && Math.max(f, r) >= 3 * Math.min(f, r) && Math.abs(f - r) >= margin;
    return { orientation: decisive && r > f ? "reverse-complement" as const : "forward" as const,
      forwardKmers: f, reverseKmers: r, ...(!decisive ? { undecided: true as const } : {}) };
  };
  const normal = vote(forwardKmers, reverseKmers, 20, 20);
  // Substitutions can disrupt every long word. A whole-circle comparison
  // also detects equally close strands despite unequal word counts.
  if (comparableCircle) {
    const f = closeCircularMatch(cleanRef, cleanSeq)?.distance ?? Infinity;
    const r = closeCircularMatch(cleanRef, rcSeq)?.distance ?? Infinity;
    if (f !== r) return { orientation: r < f ? "reverse-complement" : "forward", forwardKmers, reverseKmers };
    if (Number.isFinite(f)) return { orientation: "forward", undecided: true, forwardKmers, reverseKmers };
  }
  if (!normal.undecided || minLen < 15 || cleanSeq.length >= (circular ? 80 : 39)) return normal;
  const k = Math.max(10, Math.min(12, Math.floor(minLen * 0.55)));
  const refShort = cyclicWords(cleanRef, k);
  const maxPossible = comparableCircle ? minLen : minLen - k + 1;
  return vote(shared(refShort, wrap(cleanSeq, k), k), shared(refShort, wrap(rcSeq, k), k),
    Math.max(4, Math.ceil(maxPossible * 0.6)), 4);
}

/** Put the named reference first, where preparation anchors strand and origin. */
export function msaRowsWithReferenceFirst<T extends { name: string }>(rows: readonly T[], reference?: unknown): T[] {
  if (reference === undefined) return [...rows];
  const index = rows.findIndex((row) => row.name === reference);
  if (index < 0) throw new Error(`"reference" must name one of the sequences; found ${JSON.stringify(reference)}.`);
  return [rows[index], ...rows.filter((_, at) => at !== index)];
}

/** Orient before proposing origins; the reference is always the first input. */
export function prepareMsaInputs<T extends MsaSequenceInput>(
  rows: readonly T[], alphabet: "dna" | "protein",
  onProgress?: (fraction: number) => void,
): { sequences: T[]; adjustments: MsaInputAdjustment[] } {
  onProgress?.(0);
  for (const row of rows) {
    if (row.orientation !== undefined && !["auto", "forward", "reverse-complement"].includes(row.orientation)) {
      throw new Error('MSA orientation must be "auto", "forward", or "reverse-complement".');
    }
    if (row.circular !== undefined && typeof row.circular !== "boolean") throw new Error("MSA circular must be a boolean.");
    if (alphabet === "protein" && row.orientation === "reverse-complement") throw new Error("Reverse complement requires DNA mode.");
  }
  if (alphabet === "protein") { onProgress?.(1); return { sequences: [...rows], adjustments: [] }; }
  const reference = rows[0]?.orientation === "reverse-complement" ? reverseComplementMsaSequence(rows[0].sequence) : rows[0]?.sequence ?? "";
  const adjustments: MsaInputAdjustment[] = [];
  const placed = new Set<number>([0]), pending = new Set<number>();
  const oriented = rows.map((row, index) => {
    const evidence = suggestMsaOrientation(reference, row.sequence, row.circular);
    const explicit = row.orientation === "forward" || row.orientation === "reverse-complement";
    const orientation = row.orientation === "forward" || row.orientation === "reverse-complement"
      ? row.orientation : index === 0 ? "forward" : evidence.orientation;
    if (explicit || !evidence.undecided) placed.add(index);
    else if (index > 0 && !evidence.forwardKmers && !evidence.reverseKmers) pending.add(index);
    adjustments.push({ name: row.name, orientation, rotation: 0, ...(row.circular ? { circular: true as const } : {}) });
    onProgress?.(0.4 * ((index + 1) / rows.length));
    return { ...row, sequence: orientation === "reverse-complement" ? reverseComplementMsaSequence(row.sequence) : row.sequence, rotation: 0 };
  });
  // Only rows with no reference evidence inherit a strand. Every decisive
  // link to an oriented row must agree; an ambiguous or contradictory family
  // keeps the supplied strand, and explicit choices are never reconsidered.
  const links = new Map<number, { strands: Set<Exclude<MsaOrientation, "auto">>; support: number }>();
  const offered = new Set<number>();
  while (pending.size) {
    for (const partner of placed) if (!offered.has(partner)) {
      offered.add(partner);
      for (const i of pending) {
        const evidence = suggestMsaOrientation(oriented[partner].sequence, rows[i].sequence, rows[i].circular);
        if (evidence.undecided) continue;
        const link = links.get(i) ?? { strands: new Set<Exclude<MsaOrientation, "auto">>(), support: 0 };
        link.strands.add(evidence.orientation);
        link.support = Math.max(link.support, evidence.forwardKmers, evidence.reverseKmers);
        links.set(i, link);
      }
    }
    const next = [...pending].filter(i => links.get(i)?.strands.size === 1).sort((a, b) => links.get(b)!.support - links.get(a)!.support
      || (rows[a].sequence < rows[b].sequence ? -1 : rows[a].sequence > rows[b].sequence ? 1 : rows[a].name.localeCompare(rows[b].name)))[0];
    if (next === undefined) break;
    const orientation = [...links.get(next)!.strands][0];
    oriented[next] = { ...oriented[next], sequence: orientation === "reverse-complement"
      ? reverseComplementMsaSequence(rows[next].sequence) : rows[next].sequence };
    adjustments[next].orientation = orientation;
    pending.delete(next); placed.add(next);
  }
  const rotated = rotateCircularMsaInputs(oriented, fraction => onProgress?.(0.4 + 0.6 * fraction));
  const sequences: T[] = rotated.map((row, index) => {
    const adjustment = adjustments[index];
    const { rotationAmbiguous, ...cleanRow } = row as T & { rotationAmbiguous?: boolean };
    adjustment.rotation = cleanRow.rotation ?? 0;
    if (!placed.has(index)) adjustment.orientationUndecided = true;
    if (index && cleanRow.circular) {
      const sequence = cleanRow.sequence.toUpperCase().replace(/[\s.-]/g, "").replace(/U/g, "T");
      if (rotationAmbiguous
        || (sequence && (sequence + sequence).indexOf(sequence, 1) < sequence.length)) {
        adjustment.rotationAmbiguous = true;
      }
    }
    return cleanRow as T;
  });
  return { sequences, adjustments };
}

/** Human-readable strand/origin evidence used in results and portable reports. */
export function msaInputAdjustmentLabel(adjustment: MsaInputAdjustment): string {
  return `${adjustment.name}: ${adjustment.orientation === "reverse-complement" ? "reverse complement" : "as supplied"}`
    + (adjustment.orientationUndecided ? "; automatic orientation undecided" : "")
    + (adjustment.placementAmbiguous ? "; multiple equivalent fragment placements" : "")
    + (adjustment.rotationAmbiguous ? "; multiple equivalent circular origins" : "")
    + (adjustment.rotation ? `; rotated ${adjustment.rotation} bases after orientation` : "");
}


/** Preserve preparation evidence on the aligned rows and on the complete result. */
export function applyMsaInputAdjustments<T extends { aligned: MsaSequenceInput[] }>(
  result: T, adjustments: MsaInputAdjustment[],
): T & { inputAdjustments?: MsaInputAdjustment[] } {
  if (!adjustments.length) return result;
  const byName = new Map(adjustments.map((adjustment) => [adjustment.name, adjustment]));
  return { ...result, inputAdjustments: adjustments,
    aligned: result.aligned.map((row) => {
      // External aligners may reorder their FASTA rows. Strand provenance
      // belongs to the named input, never the output row's ordinal position.
      const adjustment = byName.get(row.name);
      if (!adjustment) throw new Error("Alignment output does not match input sequence names.");
      return { ...row,
        ...(adjustment.orientation === "reverse-complement" ? { orientation: "reverse-complement" as const } : {}),
        ...(adjustment.rotation ? { rotation: adjustment.rotation } : {}),
        ...(adjustment.circular ? { circular: true } : {}),
      };
    }),
  };
}
