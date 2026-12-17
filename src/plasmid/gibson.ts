import { MULTIPART_TRANSFORM_REFUSAL } from "./multipart-guard";
/**
 * gibson.ts — Gibson / Golden Gate assembly simulator.
 *
 * Given 2+ linear DNA fragments with shared overlapping ends (Gibson) or
 * defined Type IIS restriction overhangs (Golden Gate), assembles them into
 * a circular construct by:
 *   1. Detecting overlapping sequences at fragment junctions.
 *   2. Joining fragments in order, removing the duplicated overlap region.
 *   3. Checking circularization (last fragment overlaps first).
 *   4. Remapping features from each source fragment.
 *
 * Zero imports from obsidian or DOM — pure logic, unit-testable in Node.
 *
 * ### Assembly order
 * Fragments are assumed to be provided in assembly order. Only adjacent
 * overlaps are checked (fragment[0]→fragment[1], …, fragment[N-1]→fragment[0]
 * for circularization).
 */

import { FEATURE_SOURCE_VALUES, type Plasmid, type Feature } from "./types";
import { gcContent, reverseComplement, translateFeatureForAction, translateCds } from "./bio";
import { sanitizeRetainedGenBankTranslations } from "./genbank-qualifiers";
import { reverseComplementPlasmid } from "./rc-whole";
import { tmNearestNeighbor } from "./primer";
import { bindFragmentFeatureSequences, coalesceFragmentFeatures, isClippedFeatureName } from "./fragment-features";

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export interface AssemblyFragment {
  multipart?: Plasmid["multipart"];
  name: string;
  /** Reverse this fragment (and its annotations) before checking overlaps. */
  reverseComplement?: boolean;
  /** Complete top-strand fragment, 5'→3', before any requested reversal. */
  sequence: string;
  features?: Feature[];
}

export interface AssemblyOptions {
  /** Minimum overlap length to search for (bp). Default: 15. */
  minOverlap?: number;
  /** Maximum overlap length to search for (bp). Default: 50. */
  maxOverlap?: number;
  /** Assembly mode. Default: "gibson". */
  mode?: "gibson" | "goldengate";
  /** For Golden Gate: the overhang length (typically 4). Default: 4. */
  overhangLength?: number;
  /**
   * Product base 1: this 1-based base of this fragment (after any requested
   * reversal). Default: the first base of fragment 0. Only the numbering
   * changes; the product is the same circle.
   */
  origin?: { fragment: number; base: number };
}

export interface AssemblyResult {
  ok: boolean;
  error?: string;
  plasmid?: Plasmid;
  /** Details of each junction (overlap found, length, position). */
  junctions: AssemblyJunction[];
  /** Assembly order (fragment indices). */
  order: number[];
  /** Expression checks are advisory and separate from overlap compatibility. */
  expressionWarnings?: AssemblyExpressionWarning[];
  /** Annotation carryover losses, separate from the unchanged product. */
  annotationWarnings?: string[];
  /** Gibson ends that also overlap a start other than their listed partner. */
  competingJoins?: AssemblyCompetingJoin[];
}

export interface AssemblyCompetingJoin {
  upstreamIdx: number;
  /** Equal to upstreamIdx when a fragment can close on itself. */
  downstreamIdx: number;
  overlapLength: number;
  message: string;
}

export interface AssemblyExpressionWarning {
  kind: "antisense" | "frame" | "stop" | "coding-metadata";
  fragmentIndex: number;
  cds: string;
  context: string;
  message: string;
}

/** Materialize a requested direction once; never mutate the captured input. */
export function orientAssemblyFragment(fragment: AssemblyFragment): AssemblyFragment {
  if (!fragment.reverseComplement) return fragment;
  const oriented = reverseComplementPlasmid({
    name: fragment.name, sequence: fragment.sequence, length: fragment.sequence.length,
    topology: "linear", features: bindFragmentFeatureSequences(fragment.features ?? [], fragment.sequence),
    ...(fragment.multipart ? { multipart: fragment.multipart } : {}),
  });
  const { reverseComplement: _direction, ...rest } = fragment;
  return { ...rest, sequence: oriented.sequence!, ...(fragment.features ? { features: oriented.features } : {}) };
}

/** Window read past the insert's first codon. */
const FUSION_CODONS = 30;

/** Check only expression paths that reach an adjacent fragment, in either
 * direction. A terminator between a promoter and the edge blocks that
 * path. These checks make no claim about promoter activity or expression yield. */
function expressionWarnings(
  fragments: readonly AssemblyFragment[], offsets: readonly number[], product: Plasmid,
): AssemblyExpressionWarning[] {
  const warnings: AssemblyExpressionWarning[] = [];
  const length = product.length;
  const wrap = (p: number) => ((p - 1) % length + length) % length + 1;
  const isCds = (f: Feature) => f.type.toLowerCase() === "cds";
  const codingRules = (fragment: AssemblyFragment, feature: Feature) => translateFeatureForAction({
    ...fragment, length: fragment.sequence.length, topology: "linear", features: fragment.features ?? [],
  }, feature);
  // PCR tails are excluded; raw fragments supply their complete sequence.
  const nativeLength = (fragment: AssemblyFragment, feature: Feature) => {
    const available = feature.strand === 1 ? fragment.sequence.length - feature.start + 1 : feature.end;
    const captured = feature.codingSourceLength;
    return Number.isSafeInteger(captured) && captured! >= 0 ? Math.min(captured!, available) : available;
  };
  for (let i = 0; i < fragments.length; i++) {
    const source = fragments[i];
    for (const strand of [1, -1] as const) {
      const nextIndex = (i + strand + fragments.length) % fragments.length;
      const next = fragments[nextIndex];
      const entryDistance = (f: Feature) => strand === 1 ? f.start - 1 : next.sequence.length - f.end;
      const candidates = (next.features ?? []).filter(isCds).sort((a, b) => entryDistance(a) - entryDistance(b));
      const cds = candidates[0];
      if (!cds) continue;
      const exitDistance = (f: Feature) => strand === 1 ? source.sequence.length - f.end : f.start - 1;
      const promoters = (source.features ?? []).filter(f => f.type.toLowerCase() === "promoter" && f.strand === strand);
      for (const promoter of promoters) {
        const blocked = (source.features ?? []).some(f => f !== promoter
          && f.type.toLowerCase() === "terminator" && (f.strand === strand || f.strand === 0)
          && exitDistance(f) < exitDistance(promoter));
        const terminated = (next.features ?? []).some(f => f.type.toLowerCase() === "terminator" && (f.strand === strand || f.strand === 0)
          && entryDistance(f) < entryDistance(cds));
        if (!blocked && !terminated && cds.strand !== 0 && cds.strand !== strand) {
          warnings.push({ kind: "antisense", fragmentIndex: nextIndex, cds: cds.name, context: promoter.name,
            message: `${cds.name} in fragment ${nextIndex + 1} is antisense to ${promoter.name} in fragment ${i + 1}.` });
        }
      }
      // Separate initiation at an RBS does not terminate an upstream ORF.
      if (cds.strand !== strand) continue;
      // ...but it can start the insert on its own: say so once per warning.
      const ownStart = (next.features ?? []).some(f => (f.type.toUpperCase() === "RBS" || /\b(RBS|ribosome binding site)\b/i.test(f.name)) && (f.strand === strand || f.strand === 0)
        && entryDistance(f) <= entryDistance(cds)) ? ` The annotated RBS may also allow ${cds.name} to initiate independently.` : "";
      const sequence = strand === 1 ? product.sequence! : reverseComplement(product.sequence!);
      const circle = sequence + sequence;
      for (const tag of (source.features ?? []).filter(f => isCds(f) && f.strand === strand)) {
        const tagRules = codingRules(source, tag);
        const cdsRules = codingRules(next, cds);
        const base = { fragmentIndex: nextIndex, cds: cds.name, context: tag.name };
        if (!tagRules.ok || !cdsRules.ok) {
          warnings.push({ ...base, kind: "coding-metadata", message: `Cannot check the reading frame of ${tag.name} into ${cds.name}; review their CDS metadata.` });
          continue;
        }
        // A CDS that already terminates is not an N-terminal fusion into
        // the neighboring CDS (for example EGFP followed by a C-terminal tag).
        if (tagRules.protein.includes("*")) continue;
        const { codonStart, translTable } = tagRules.appliedRules;
        const nextCodonStart = cdsRules.appliedRules.codonStart;
        const tagLocal = (strand === 1 ? tag.start : tag.end) + strand * (codonStart - 1);
        const tagStart = wrap(offsets[i] + tagLocal);
        const cdsStart = wrap(offsets[nextIndex] + (strand === 1 ? cds.start : cds.end) + strand * (nextCodonStart - 1));
        const intoInsert = ((cdsStart - tagStart) * strand + length) % length;
        const shift = intoInsert % 3;
        const firstCodon = intoInsert - shift;
        const readRange = (start: number, count: number) => {
          const at = wrap((strand === 1 ? tagStart : length - tagStart + 1) + start) - 1;
          return circle.slice(at, at + count);
        };
        const translate = (bases: string) => translateCds(bases, { translTable, partialStart: true, includeTerminalStop: true });
        const protein = translate(readRange(0, Math.min(firstCodon + FUSION_CODONS * 3, length - length % 3)));
        const stopCodon = protein.indexOf("*") + 1;
        // Native stops keep their original position and reading frame, even
        // inside an overlap or at the end of a short in-frame insert.
        if (stopCodon > 0 && (stopCodon * 3 + codonStart - 1 <= nativeLength(source, tag)
          || (!shift && stopCodon * 3 > intoInsert
            && stopCodon * 3 - intoInsert + nextCodonStart - 1 <= nativeLength(next, cds)))) continue;
        if (shift !== 0) {
          warnings.push({ ...base, kind: "frame", message: `${cds.name} is out of frame${cds.name === tag.name ? "" : ` with ${tag.name}`} by +${shift} across the fragment ${i + 1} / ${nextIndex + 1} junction.${ownStart}` });
        }
        if (stopCodon > 0) {
          // Locate an ATG upstream of the tag, without crossing a source stop.
          let atg = -1;
          const available = strand === 1 ? tagLocal - 1 : source.sequence.length - tagLocal;
          for (let back = 0; back <= available; back += 3) {
            const bases = readRange(-back, 3);
            if (bases === "ATG") { atg = back; break; }
            if (translate(bases) === "*") break;
          }
          const back = Math.max(0, atg), codon = stopCodon + back / 3;
          warnings.push({ ...base, kind: "stop", message: `The upstream ORF containing ${tag.name} stops at codon ${codon} from ${atg >= 0 ? "ATG" : "CDS start"} at bp ${wrap(tagStart - strand * back)}.${shift ? "" : ownStart}` });
        }
      }
    }
  }
  return warnings;
}

export interface AssemblyJunction {
  /** Index of the upstream fragment. */
  upstreamIdx: number;
  /** Index of the downstream fragment. */
  downstreamIdx: number;
  /** The overlapping sequence at this junction. */
  overlapSequence: string;
  /** Length of the overlap in bp. */
  overlapLength: number;
  /** Confirmed homology rejected only because it exceeds maxOverlap. */
  detectedOverlapLength?: number;
  /** Position in the final construct where this junction occurs. */
  position: number;
  /** Estimated duplex Tm for Gibson homology only; absent for ligation overhangs. */
  tm?: number;
  /** Golden Gate sequence screening; this does not predict quantitative ligation fidelity. */
  overhang?: { sequence: string; unique: boolean; palindromic: boolean };
  /** GC percentage for the overlap sequence. */
  gcPercent?: number;
  /** Human-readable junction quality notes. */
  warnings?: string[];
}

const ASSEMBLY_FEATURE_SHAPES = new Set([
  "auto",
  "block",
  "arrow",
  "promoter",
  "terminator",
  "primer",
  "origin",
]);

const ASSEMBLY_FEATURE_SOURCES = new Set<string>(FEATURE_SOURCE_VALUES);

/** Validate externally supplied annotations before remapping or object spread. */
function validateAssemblyFeature(
  value: unknown,
  fragmentLength: number,
  fragmentIndex: number,
  featureIndex: number,
): string | null {
  const label = `Fragment ${fragmentIndex + 1} feature ${featureIndex + 1}`;
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    return `${label} must be an object.`;
  }

  const feature = value as Record<string, unknown>;
  if (typeof feature.name !== "string" || feature.name.trim().length === 0) {
    return `${label} must have a non-empty name.`;
  }
  for (const coordinate of ["start", "end"] as const) {
    const position = feature[coordinate];
    if (
      !Number.isSafeInteger(position)
      || (position as number) < 1
      || (position as number) > fragmentLength
    ) {
      return `${label} ${coordinate} must be a safe integer within 1..${fragmentLength}.`;
    }
  }
  if ((feature.start as number) > (feature.end as number)) {
    return `${label} start must not exceed end on a linear assembly fragment.`;
  }
  if (feature.strand !== -1 && feature.strand !== 0 && feature.strand !== 1) {
    return `${label} strand must be -1, 0, or 1.`;
  }
  if (typeof feature.type !== "string" || feature.type.trim().length === 0) {
    return `${label} must have a non-empty feature type.`;
  }

  for (const field of ["id", "color", "uniprot", "notes"] as const) {
    if (feature[field] !== undefined && typeof feature[field] !== "string") {
      return `${label} ${field} must be a string when provided.`;
    }
  }
  if (
    feature.shape !== undefined
    && (typeof feature.shape !== "string" || !ASSEMBLY_FEATURE_SHAPES.has(feature.shape))
  ) {
    return `${label} shape is not a supported feature shape.`;
  }
  if (
    feature.source !== undefined
    && (typeof feature.source !== "string" || !ASSEMBLY_FEATURE_SOURCES.has(feature.source))
  ) {
    return `${label} source is not a supported feature source.`;
  }

  return null;
}

// ────────────────────────────────────────────────────────────────────────────
// Feature remapping helper
// ────────────────────────────────────────────────────────────────────────────

/**
 * Remap features from a source fragment to their positions in the final
 * construct. `fragmentOffset` is the 0-based position in the final construct
 * where this fragment's sequence starts. `assembledLength` is the length of
 * the circular product.
 *
 * Although the assembler removes each fragment's trailing homology arm from
 * that fragment's literal contribution, those bases are not absent from the
 * product: the identical prefix of the downstream fragment retains them.
 * Therefore every source base still maps by
 * `new_pos = feature_pos + fragmentOffset`, wrapping at the circular product
 * seam. Clipping at the contribution boundary loses valid annotation bases.
 */
function remapFragmentFeatures(
  features: Feature[],
  fragmentOffset: number,
  assembledLength: number,
): Feature[] {
  const result: Feature[] = [];
  for (const f of features) {
    // Only handle non-wrapping features (start <= end). Origin-spanning
    // fragment features aren't representable in single-fragment contribution
    // coords here (rare; would need a two-segment remap).
    if (f.start > f.end) continue;
    const start = ((fragmentOffset + f.start - 1) % assembledLength) + 1;
    const end = ((fragmentOffset + f.end - 1) % assembledLength) + 1;
    result.push({
      ...f,
      start,
      end,
    });
  }
  return result;
}

// ────────────────────────────────────────────────────────────────────────────
// Gibson overlap detection
// ────────────────────────────────────────────────────────────────────────────

/**
 * Find the longest overlap between the 3' end of `upstream` and the 5' end
 * of `downstream`, searching from `maxOverlap` down to `minOverlap`.
 *
 * Returns the overlap sequence and length if found, null otherwise.
 *
 * `maxOverlap` is a hard operator constraint, not a display hint. A longer
 * shared suffix/prefix may exist, but it must not be silently selected when
 * the requested search window excludes it. Callers that use 60–80 bp HiFi
 * homology arms should raise `maxOverlap` accordingly.
 *
 * Fragments must be provided in the correct orientation — in standard Gibson
 * assembly, all fragments are sense-strand 5'→3'. No RC check is performed
 * (it would produce false positives on palindromic junctions).
 */
function isUpperAcgtRange(seq: string, start: number, end: number): boolean {
  if (end <= start) return false;
  for (let i = start; i < end; i++) {
    const c = seq.charCodeAt(i);
    if (c !== 65 && c !== 67 && c !== 71 && c !== 84) return false;
  }
  return true;
}

function computeKmpPrefix(pattern: string, length: number): Uint32Array {
  const prefix = new Uint32Array(length);
  for (let i = 1, matched = 0; i < length; i++) {
    const ch = pattern.charCodeAt(i);
    while (matched > 0 && ch !== pattern.charCodeAt(matched)) {
      matched = prefix[matched - 1];
    }
    if (ch === pattern.charCodeAt(matched)) matched += 1;
    prefix[i] = matched;
  }
  return prefix;
}

/**
 * Longest suffix of `upstream[upStart..]` that is also a prefix of `downstream`,
 * reusing a precomputed KMP prefix table for `downstream`.
 */
function longestSuffixPrefixOverlapWithPrefix(
  upstream: string,
  upStart: number,
  downstream: string,
  prefix: Uint32Array,
): number {
  const upLen = upstream.length - upStart;
  const maxLength = Math.min(upLen, downstream.length);
  if (maxLength <= 0) return 0;

  let matched = 0;
  const textStart = upstream.length - maxLength;
  for (let t = textStart; t < upstream.length; t++) {
    const base = upstream.charCodeAt(t);
    while (matched > 0 && base !== downstream.charCodeAt(matched)) {
      matched = prefix[matched - 1];
    }
    if (base === downstream.charCodeAt(matched)) matched += 1;
  }
  return matched;
}

function findGibsonOverlapPrepared(
  upUpper: string,
  upStart: number,
  downUpper: string,
  downPrefix: Uint32Array,
  minOverlap: number,
  maxOverlap: number,
): { overlap: { sequence: string; length: number } | null; detectedLength: number } {
  const overlapLength = longestSuffixPrefixOverlapWithPrefix(upUpper, upStart, downUpper, downPrefix);

  // `maxOverlap` constrains the complete terminal homology arm. In repetitive
  // sequence a true, longer overlap can also contain a shorter suffix/prefix
  // match (for example A×60 also matches at 50 bp). Accepting that shorter
  // border would duplicate the unaccounted homology in the assembly.
  if (overlapLength > maxOverlap || overlapLength < minOverlap) {
    return { overlap: null, detectedLength: overlapLength };
  }

  const start = upUpper.length - overlapLength;
  // Matching ambiguity symbols describe two unknown bases, not confirmed
  // homology. Fail closed at the junction while still allowing ambiguity
  // codes elsewhere in a fragment.
  if (!isUpperAcgtRange(upUpper, start, upUpper.length)) {
    return { overlap: null, detectedLength: overlapLength };
  }

  return {
    overlap: {
      sequence: upUpper.slice(start),
      length: overlapLength,
    },
    detectedLength: overlapLength,
  };
}

function circularDnaEquivalent(seqA: string, seqB: string): boolean {
  if (seqA.length !== seqB.length) return false;
  if (seqA.length === 0) return true;
  const doubled = seqA + seqA;
  if (doubled.includes(seqB)) return true;
  return doubled.includes(reverseComplement(seqB));
}

function assembleCircularWithFlipped(
  upperSeqs: readonly string[],
  flipIdx: number,
  minOverlap: number,
  maxOverlap: number,
): string | null {
  const n = upperSeqs.length;
  const seqs = upperSeqs.map((seq, idx) => (idx === flipIdx ? reverseComplement(seq) : seq));
  const prefixes = seqs.map((seq) => computeKmpPrefix(seq, seq.length));
  const overlaps: number[] = [];
  let assembled = "";
  for (let i = 0; i < n; i++) {
    const next = (i + 1) % n;
    const { overlap } = findGibsonOverlapPrepared(seqs[i], 0, seqs[next], prefixes[next], minOverlap, maxOverlap);
    if (!overlap) return null;
    overlaps.push(overlap.length);
    assembled += seqs[i].slice(0, seqs[i].length - overlap.length);
  }
  if (assembled.length === 0) return null;
  for (let i = 0; i < n; i++) {
    const prevOverlap = overlaps[(i - 1 + n) % n];
    const nextOverlap = overlaps[i];
    if (seqs[i].length > assembled.length || prevOverlap + nextOverlap > seqs[i].length) return null;
  }
  return assembled;
}

/**
 * Ends that can also join outside the listed order, found with the junction
 * rule itself. Each one lets the same mix make a second product (for example
 * A–C–B beside A–B–C, or an inverted insert on dsDNA). A fragment's end is
 * tested against its own start without its first base, so the whole fragment
 * never matches itself. `maxOverlap` limits the listed junctions only: longer
 * homology anneals at least as well, so any homology of `minOverlap` or more
 * is reported.
 */
function competingJoins(
  fragments: readonly AssemblyFragment[],
  upperSeqs: readonly string[],
  kmpPrefixes: readonly Uint32Array[],
  minOverlap: number,
  maxOverlap: number,
  assembledSeq?: string,
): AssemblyCompetingJoin[] {
  const joins: AssemblyCompetingJoin[] = [];
  const n = fragments.length;
  for (let i = 0; i < n; i++) {
    const up = fragments[i];
    const upUpper = upperSeqs[i];
    for (let j = 0; j < n; j++) {
      if (j === (i + 1) % n) continue;
      const down = fragments[j];
      const { overlap: found } = findGibsonOverlapPrepared(
        upUpper,
        i === j ? 1 : 0,
        upperSeqs[j],
        kmpPrefixes[j],
        minOverlap,
        Infinity,
      );
      if (found) {
        joins.push({
          upstreamIdx: i,
          downstreamIdx: j,
          overlapLength: found.length,
          message: `The end of ${up.name} can also join ${i === j ? "its own start" : `the start of ${down.name}`} (${found.length} bp overlap${found.length > maxOverlap ? `, which exceeds the maximum of ${maxOverlap} bp` : ""}).`,
        });
      }
    }
  }

  // dsDNA exonuclease chewback exposes complementary single strands at both
  // ends of every fragment, so inverted junctions (tail-to-tail, head-to-head,
  // and inverted insert capture) also compete physically with the intended mix.
  const rcSeqs = upperSeqs.map(reverseComplement);
  const rcPrefixes = rcSeqs.map((seq) => computeKmpPrefix(seq, seq.length));

  // Check whether flipping any individual fragment yields a genuinely distinct
  // circular construct (not equivalent by circular rotation or whole-circle RC).
  const invertedProductReported = new Set<number>();
  const reportedAltProducts: string[] = [];
  if (assembledSeq) {
    for (let idx = 0; idx < n; idx++) {
      const altProduct = assembleCircularWithFlipped(upperSeqs, idx, minOverlap, Infinity);
      if (!altProduct || circularDnaEquivalent(assembledSeq, altProduct)) continue;
      const prevIdx = (idx - 1 + n) % n;
      const { overlap: leftFound } = findGibsonOverlapPrepared(
        upperSeqs[prevIdx], 0, rcSeqs[idx], rcPrefixes[idx], minOverlap, Infinity,
      );
      const { overlap: rightFound } = findGibsonOverlapPrepared(
        rcSeqs[idx], 0, upperSeqs[(idx + 1) % n], kmpPrefixes[(idx + 1) % n], minOverlap, Infinity,
      );
      if (leftFound && rightFound) {
        invertedProductReported.add(idx);
        if (reportedAltProducts.some((prev) => circularDnaEquivalent(prev, altProduct))) {
          continue;
        }
        reportedAltProducts.push(altProduct);
        const minArm = Math.min(leftFound.length, rightFound.length);
        joins.push({
          upstreamIdx: prevIdx,
          downstreamIdx: idx,
          overlapLength: minArm,
          message: `${fragments[idx].name} can also assemble in the reverse-complement orientation between ${fragments[prevIdx].name} and ${fragments[(idx + 1) % n].name} (${leftFound.length} bp / ${rightFound.length} bp overlaps), yielding a distinct product.`,
        });
      }
    }
  }

  for (let i = 0; i < n; i++) {
    for (let j = i; j < n; j++) {
      // Flipping fragment k explains tailTail on {(k-1+n)%n, k} and headHead on {k, (k+1)%n}.
      const tailTailExplained =
        (j === (i + 1) % n && invertedProductReported.has(j))
        || (i === (j + 1) % n && invertedProductReported.has(i));
      const headHeadExplained =
        (j === (i + 1) % n && invertedProductReported.has(i))
        || (i === (j + 1) % n && invertedProductReported.has(j));

      // Tail-to-tail: end(i) aligns to start(RC(j)) (i.e. rc(end(j))).
      // For i === j, skip offset 0 so an entirely self-complementary fragment
      // does not trivially match its own full length.
      if (!tailTailExplained) {
        const { overlap: tailTail } = findGibsonOverlapPrepared(
          upperSeqs[i],
          i === j ? 1 : 0,
          rcSeqs[j],
          rcPrefixes[j],
          minOverlap,
          Infinity,
        );
        if (tailTail) {
          const selfPalindromic = i === j;
          const flipTargets = !selfPalindromic && assembledSeq
            ? (j === (i + 1) % n && i === (j + 1) % n ? [j, i] : j === (i + 1) % n ? [j] : i === (j + 1) % n ? [i] : [])
            : [];
          const alreadySameCircle = flipTargets.some((target) => {
            const alt = assembleCircularWithFlipped(upperSeqs, target, minOverlap, Infinity);
            return alt !== null && circularDnaEquivalent(assembledSeq!, alt);
          });
          if (!alreadySameCircle) {
            joins.push({
              upstreamIdx: i,
              downstreamIdx: j,
              overlapLength: tailTail.length,
              message: selfPalindromic
                ? `The 3' end of ${fragments[i].name} is self-complementary and can dimerize tail-to-tail (${tailTail.length} bp overlap).`
                : `The 3' end of ${fragments[i].name} can join inverted to the 3' end of ${fragments[j].name} (${tailTail.length} bp overlap${tailTail.length > maxOverlap ? `, which exceeds the maximum of ${maxOverlap} bp` : ""}).`,
            });
          }
        }
      }

      // Head-to-head: end(RC(i)) (i.e. rc(start(i))) aligns to start(j).
      // For i === j, skip offset 0 to avoid trivial full-fragment self-matches.
      if (!headHeadExplained) {
        const { overlap: headHead } = findGibsonOverlapPrepared(
          rcSeqs[i],
          i === j ? 1 : 0,
          upperSeqs[j],
          kmpPrefixes[j],
          minOverlap,
          Infinity,
        );
        if (headHead) {
          const selfPalindromic = i === j;
          const flipTargets = !selfPalindromic && assembledSeq
            ? (j === (i + 1) % n && i === (j + 1) % n ? [i, j] : j === (i + 1) % n ? [i] : i === (j + 1) % n ? [j] : [])
            : [];
          const alreadySameCircle = flipTargets.some((target) => {
            const alt = assembleCircularWithFlipped(upperSeqs, target, minOverlap, Infinity);
            return alt !== null && circularDnaEquivalent(assembledSeq!, alt);
          });
          if (!alreadySameCircle) {
            joins.push({
              upstreamIdx: i,
              downstreamIdx: j,
              overlapLength: headHead.length,
              message: selfPalindromic
                ? `The 5' start of ${fragments[i].name} is self-complementary and can dimerize head-to-head (${headHead.length} bp overlap).`
                : `The 5' start of ${fragments[i].name} can join inverted to the 5' start of ${fragments[j].name} (${headHead.length} bp overlap${headHead.length > maxOverlap ? `, which exceeds the maximum of ${maxOverlap} bp` : ""}).`,
            });
          }
        }
      }
    }
  }
  return joins;
}

// ────────────────────────────────────────────────────────────────────────────
// Golden Gate overlap detection
// ────────────────────────────────────────────────────────────────────────────

/**
 * Check Golden Gate compatibility in the common top-strand orientation:
 * the terminal `overhangLen` bases of `upstream` must equal the initial
 * `overhangLen` bases of `downstream`. AssemblyFragment.sequence stores each
 * complete fragment 5'→3' in assembly order, not isolated protruding strands.
 * Reverse-complementing one terminal window would accept different top-strand
 * bases, then silently replace the upstream window when deduplicating it.
 *
 * Returns the overhang sequence and length if compatible, null otherwise.
 */
function findGoldenGateOverhang(
  upstream: string,
  downstream: string,
  overhangLen: number,
): { sequence: string; length: number } | null {
  if (upstream.length < overhangLen || downstream.length < overhangLen) {
    return null;
  }

  const upEnd = upstream.slice(upstream.length - overhangLen).toUpperCase();
  const downStart = downstream.slice(0, overhangLen).toUpperCase();

  if (!/^[ACGT]+$/.test(upEnd) || !/^[ACGT]+$/.test(downStart)) return null;

  if (upEnd === downStart) {
    return { sequence: upEnd, length: overhangLen };
  }

  return null;
}

function junctionQuality(
  overlapSequence: string,
  mode: "gibson" | "goldengate",
): Pick<AssemblyJunction, "tm" | "gcPercent" | "warnings"> {
  const clean = overlapSequence.toUpperCase().replace(/[^ACGT]/g, "");
  const warnings: string[] = [];
  const gcPercent = clean.length > 0 ? gcContent(clean) : undefined;
  let tm: number | undefined;

  if (mode === "gibson" && clean.length >= 2 && clean.length === overlapSequence.length) {
    try {
      tm = tmNearestNeighbor(clean);
    } catch {
      tm = undefined;
    }
  }

  if (mode === "gibson" && clean.length > 0) {
    if (clean.length < 20) warnings.push("Overlap is shorter than the common 20-40 bp Gibson range.");
    if (typeof gcPercent === "number" && gcPercent < 35) warnings.push("Overlap GC is low.");
    if (typeof gcPercent === "number" && gcPercent > 70) warnings.push("Overlap GC is high.");
    if (typeof tm === "number" && tm < 50) warnings.push("Overlap Tm is low.");
    if (typeof tm === "number" && tm > 80) warnings.push("Overlap Tm is high.");
  }

  return {
    ...(typeof tm === "number" ? { tm } : {}),
    ...(typeof gcPercent === "number" ? { gcPercent } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Main assembly function
// ────────────────────────────────────────────────────────────────────────────

/**
 * Assemble 2+ DNA fragments into a circular construct via Gibson assembly
 * or Golden Gate assembly.
 *
 * Fragments are supplied in assembly order; explicit reversals are applied
 * before checking adjacent overlaps. If all N fragments produce N valid junctions
 * (including the last→first circularization junction), the result is circular.
 *
 * @param fragments - DNA fragments in assembly order, each with a sequence.
 * @param options   - Assembly options (overlap range, mode, overhang length).
 * @returns AssemblyResult with the assembled plasmid or an error.
 */
export function assembleFragments(
  fragments: AssemblyFragment[],
  options?: AssemblyOptions,
): AssemblyResult {
  const minOverlap = options?.minOverlap ?? 15;
  const maxOverlap = options?.maxOverlap ?? 50;
  const mode = options?.mode ?? "gibson";
  const overhangLength = options?.overhangLength ?? 4;

  // ── Validation ─────────────────────────────────────────────────────────────

  if (!Array.isArray(fragments)) {
    return {
      ok: false,
      error: "Assembly fragments must be an array.",
      junctions: [],
      order: [],
    };
  }

  if (fragments.length < 2) {
    return {
      ok: false,
      error: "At least 2 fragments are required for assembly.",
      junctions: [],
      order: [],
    };
  }

  for (let i = 0; i < fragments.length; i++) {
    const fragment = fragments[i];
    if (fragment == null || typeof fragment !== "object") {
      return {
        ok: false,
        error: `Fragment ${i + 1} must be an object.`,
        junctions: [],
        order: [],
      };
    }
    if (fragment.multipart) return { ok: false, error: MULTIPART_TRANSFORM_REFUSAL, junctions: [], order: [] };
    if (typeof fragment.name !== "string" || fragment.name.trim().length === 0) {
      return {
        ok: false,
        error: `Fragment ${i + 1} must have a non-empty name.`,
        junctions: [],
        order: [],
      };
    }
    if (typeof fragment.sequence !== "string" || fragment.sequence.length === 0) {
      return {
        ok: false,
        error: `Fragment ${i + 1} ("${fragment.name}") has no sequence.`,
        junctions: [],
        order: [],
      };
    }
    if (!/^[ACGTNRYSWKMBDHV]+$/i.test(fragment.sequence)) {
      return {
        ok: false,
        error: `Fragment ${i + 1} ("${fragment.name}") contains invalid DNA characters.`,
        junctions: [],
        order: [],
      };
    }
    if (fragment.reverseComplement !== undefined && typeof fragment.reverseComplement !== "boolean") {
      return { ok: false, error: `Fragment ${i + 1} reverseComplement must be a boolean.`, junctions: [], order: [] };
    }
    const features = (fragment as { features?: unknown }).features;
    if (features !== undefined && !Array.isArray(features)) {
      return {
        ok: false,
        error: `Fragment ${i + 1} ("${fragment.name}") features must be an array when provided.`,
        junctions: [],
        order: [],
      };
    }
    if (Array.isArray(features)) {
      for (let featureIndex = 0; featureIndex < features.length; featureIndex++) {
        const error = validateAssemblyFeature(
          features[featureIndex],
          fragment.sequence.length,
          i,
          featureIndex,
        );
        if (error) {
          return { ok: false, error, junctions: [], order: [] };
        }
      }
    }
  }

  if (mode !== "gibson" && mode !== "goldengate") {
    return {
      ok: false,
      error: 'mode must be "gibson" or "goldengate".',
      junctions: [],
      order: [],
    };
  }

  if (mode === "gibson" && (!Number.isSafeInteger(minOverlap) || minOverlap < 1)) {
    return {
      ok: false,
      error: "minOverlap must be a positive safe integer.",
      junctions: [],
      order: [],
    };
  }

  if (mode === "gibson" && (!Number.isSafeInteger(maxOverlap) || maxOverlap < minOverlap)) {
    return {
      ok: false,
      error: "maxOverlap must be a safe integer >= minOverlap.",
      junctions: [],
      order: [],
    };
  }

  if (mode === "goldengate" && (!Number.isSafeInteger(overhangLength) || overhangLength < 1)) {
    return {
      ok: false,
      error: "overhangLength must be a positive safe integer.",
      junctions: [],
      order: [],
    };
  }

  const origin = options?.origin;
  if (origin !== undefined && !(Number.isSafeInteger(origin?.fragment) && origin.fragment >= 0
    && origin.fragment < fragments.length && Number.isSafeInteger(origin.base) && origin.base >= 1
    && origin.base <= fragments[origin.fragment].sequence.length)) {
    return { ok: false, error: "origin must name one base of one fragment.", junctions: [], order: [] };
  }

  fragments = fragments.map(orientAssemblyFragment);
  const n = fragments.length;
  const order = Array.from({ length: n }, (_, i) => i);
  const upperSeqs = fragments.map((f) => f.sequence.toUpperCase());
  const kmpPrefixes: Uint32Array[] = mode === "gibson"
    ? upperSeqs.map((seq) => computeKmpPrefix(seq, seq.length))
    : [];

  // ── Find junctions ─────────────────────────────────────────────────────────
  //
  // We check n junctions:
  //   0→1, 1→2, ..., (n-2)→(n-1), (n-1)→0 (circularization)

  const rawJunctions: Array<{ sequence: string; length: number } | null> = [];
  const detectedOverlapLengths = new Int32Array(n);

  for (let i = 0; i < n; i++) {
    const upIdx = i;
    const downIdx = (i + 1) % n;
    const upstream = upperSeqs[upIdx];
    const downstream = upperSeqs[downIdx];

    let found: { sequence: string; length: number } | null;

    if (mode === "goldengate") {
      found = findGoldenGateOverhang(upstream, downstream, overhangLength);
    } else {
      const probe = findGibsonOverlapPrepared(upstream, 0, downstream, kmpPrefixes[downIdx], minOverlap, maxOverlap);
      found = probe.overlap;
      detectedOverlapLengths[i] = probe.detectedLength;
    }

    rawJunctions.push(found);
  }

  const overhangReport = (sequence: string): Pick<AssemblyJunction, "overhang" | "warnings"> => {
    if (mode !== "goldengate") return {};
    const complement = reverseComplement(sequence);
    const unique = rawJunctions.filter((j) => j && (j.sequence === sequence || j.sequence === complement)).length === 1;
    const palindromic = sequence === complement;
    const warnings = [
      ...(!unique ? ["Overhang is reused (including reverse complements); misligation is possible."] : []),
      ...(palindromic ? ["Palindromic overhang can ligate in either orientation."] : []),
      "Ligation fidelity has not been quantified; uniqueness alone does not establish fidelity.",
    ];
    return { overhang: { sequence, unique, palindromic }, warnings };
  };

  // ── Check all junctions found ──────────────────────────────────────────────

  const missingJunctions: string[] = [];
  const oversizedJunctions = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    if (!rawJunctions[i]) {
      const upIdx = i;
      const downIdx = (i + 1) % n;
      const longest = mode === "gibson" ? detectedOverlapLengths[i] : 0;
      const label = `junction ${i + 1} (${fragments[upIdx].name} → ${fragments[downIdx].name})`;
      const confirmed = longest > maxOverlap && isUpperAcgtRange(upperSeqs[downIdx], 0, longest);
      if (confirmed) oversizedJunctions.set(i, longest);
      missingJunctions.push(confirmed
        ? `Overlap found at ${label}: ${longest} bp exceeds the maximum of ${maxOverlap} bp`
        : `No overlap found at ${label}`);
    }
  }

  if (missingJunctions.length > 0) {
    // Build partial junctions for reporting.
    const partialJunctions: AssemblyJunction[] = [];
    let pos = 0;
    for (let i = 0; i < n; i++) {
      const raw = rawJunctions[i];
      partialJunctions.push({
        upstreamIdx: i,
        downstreamIdx: (i + 1) % n,
        overlapSequence: raw?.sequence ?? "",
        overlapLength: raw?.length ?? 0,
        ...(oversizedJunctions.has(i) ? { detectedOverlapLength: oversizedJunctions.get(i) } : {}),
        position: pos,
        ...(raw ? junctionQuality(raw.sequence, mode) : {}),
        ...(raw ? overhangReport(raw.sequence) : {}),
      });
      if (i < n - 1) {
        // Advance position by what this fragment contributes before its junction.
        const fragContrib = raw
          ? fragments[i].sequence.length - raw.length
          : fragments[i].sequence.length;
        pos += fragContrib;
      }
    }

    return {
      ok: false,
      error: missingJunctions.join("; ") + (oversizedJunctions.size ? ". Raise Max overlap in Overlap settings." : ""),
      junctions: partialJunctions,
      order,
    };
  }

  // ── Assemble sequence ──────────────────────────────────────────────────────
  //
  // For fragment i, its contribution to the construct is:
  //   sequence.slice(0, sequence.length - overlap_with_next.length)
  //
  // The last fragment's overlap with fragment[0] deduplicates the circularization
  // point — so the last fragment also contributes only its non-overlap portion.

  let assembledSeq = "";
  const junctions: AssemblyJunction[] = [];
  let currentPos = 0; // running position in the construct (0-based, becomes 1-based junction pos)

  // Track per-fragment contributions for feature remapping.
  const fragOffsets: number[] = [];   // 0-based offset in the assembled construct

  for (let i = 0; i < n; i++) {
    const fragSeq = upperSeqs[i];
    const overlapWithNext = rawJunctions[i]!; // all present at this point

    const contribution = fragSeq.slice(0, fragSeq.length - overlapWithNext.length);

    fragOffsets.push(currentPos);

    assembledSeq += contribution;
    currentPos += contribution.length;

    // Record the junction at the END of this fragment's contribution.
    // Position = 1-based last base of this fragment's block in the construct
    // (i.e. the seam is between base `currentPos` and `currentPos+1`).
    // For the circularization junction (last one), position = total construct length
    // which we set after the loop.
    junctions.push({
      upstreamIdx: i,
      downstreamIdx: (i + 1) % n,
      overlapSequence: overlapWithNext.sequence,
      overlapLength: overlapWithNext.length,
      position: currentPos, // will be overwritten for the last junction after length is known
      ...junctionQuality(overlapWithNext.sequence, mode),
      ...overhangReport(overlapWithNext.sequence),
    });
  }

  // Guard: if all fragments were fully consumed by overlaps, reject.
  if (assembledSeq.length === 0) {
    return {
      ok: false,
      error: "All fragment sequences are consumed by overlaps — no assembled sequence produced.",
      junctions: [],
      order,
    };
  }

  // The last junction is the circularization seam — its position equals the
  // total construct length (the "seam" between last base and base 1).
  junctions[n - 1].position = assembledSeq.length;

  // Report unrepresentable annotations before generic fragment-length geometry
  // checks so feature-level diagnostics and passing junction metadata remain intact.
  for (let i = 0; i < n; i++) {
    const frag = fragments[i];
    if (frag.features && frag.features.length > 0) {
      const unrepresentable = frag.features.find(
        (feature) => feature.end - feature.start + 1 > assembledSeq.length,
      );
      if (unrepresentable) {
        return {
          ok: false,
          error:
            `Feature "${unrepresentable.name}" on fragment ${i + 1} is longer than the ` +
            `assembled circular construct (${assembledSeq.length} bp) and cannot be remapped without reusing bases.`,
          junctions,
          order,
        };
      }
    }
  }

  // Guard: validate complete circular overlap geometry so no fragment or
  // claimed homology junction can wrap around and reuse product coordinates.
  for (let i = 0; i < n; i++) {
    const fragLen = upperSeqs[i].length;
    const prevOverlap = rawJunctions[(i - 1 + n) % n]!.length;
    const nextOverlap = rawJunctions[i]!.length;
    if (nextOverlap > assembledSeq.length) {
      return {
        ok: false,
        error:
          `Junction ${i + 1} (${fragments[i].name} → ${fragments[(i + 1) % n].name}) claims a ${nextOverlap} bp overlap, ` +
          `which exceeds the assembled circular construct length (${assembledSeq.length} bp).`,
        junctions,
        order,
      };
    }
    if (fragLen > assembledSeq.length) {
      return {
        ok: false,
        error:
          `Fragment "${fragments[i].name}" (${fragLen} bp) is longer than the assembled circular construct ` +
          `(${assembledSeq.length} bp) and cannot fit without reusing product coordinates.`,
        junctions,
        order,
      };
    }
    if (prevOverlap + nextOverlap > fragLen) {
      return {
        ok: false,
        error:
          `Fragment "${fragments[i].name}" (${fragLen} bp) has overlapping 5' (${prevOverlap} bp) and 3' (${nextOverlap} bp) ` +
          `junction arms whose sum exceeds the fragment length.`,
        junctions,
        order,
      };
    }
  }

  // Renumber from the requested base before features and warnings read
  // product coordinates, so every coordinate follows the same rotation.
  if (origin) {
    const length = assembledSeq.length;
    const shift = (fragOffsets[origin.fragment] + origin.base - 1) % length;
    assembledSeq = assembledSeq.slice(shift) + assembledSeq.slice(0, shift);
    fragOffsets.forEach((offset, i) => { fragOffsets[i] = (offset - shift + length) % length; });
    for (const junction of junctions) junction.position = (junction.position - shift + length - 1) % length + 1;
  }

  // ── Collect and remap features ─────────────────────────────────────────────

  const allFeatures: Feature[] = [];

  for (let i = 0; i < n; i++) {
    const frag = fragments[i];
    if (frag.features && frag.features.length > 0) {
      // Features are 1-based relative to the fragment's own sequence.
      // Trailing homology-arm bases survive as the identical prefix of the
      // downstream fragment, so annotations map through the junction rather
      // than being clipped at the literal contribution boundary.
      const remapped = remapFragmentFeatures(
        bindFragmentFeatureSequences(frag.features, frag.sequence),
        fragOffsets[i],
        assembledSeq.length,
      );
      allFeatures.push(...remapped);
    }
  }

  // ── Build result plasmid ───────────────────────────────────────────────────

  const constructName = fragments.map((f) => f.name).join("+");
  const joinedFeatures = coalesceFragmentFeatures(allFeatures, assembledSeq, "circular");
  // Apply the carryover rule and disclose any annotation losses separately.
  const retainedFeatures = joinedFeatures.filter((f) =>
    mode !== "gibson" || !isClippedFeatureName(f.name) || (f.end - f.start + 1 + (f.start > f.end ? assembledSeq.length : 0)) >= 3);
  const dropped = joinedFeatures.length - retainedFeatures.length;
  const newPlasmid: Plasmid = {
    name: constructName,
    length: assembledSeq.length,
    topology: "circular",
    features: retainedFeatures,
    sequence: assembledSeq,
  };

  const competing = mode === "gibson" ? competingJoins(fragments, upperSeqs, kmpPrefixes, minOverlap, maxOverlap, assembledSeq) : [];
  return {
    ok: true,
    plasmid: sanitizeRetainedGenBankTranslations(newPlasmid),
    ...(mode === "gibson" ? { expressionWarnings: expressionWarnings(fragments, fragOffsets, newPlasmid) } : {}),
    ...(dropped ? { annotationWarnings: [`Dropped ${dropped} clipped annotation${dropped === 1 ? "" : "s"} shorter than 3 bp after joining fragments.`] } : {}),
    ...(competing.length > 0 ? { competingJoins: competing } : {}),
    junctions,
    order,
  };
}
