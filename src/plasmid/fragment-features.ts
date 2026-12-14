import { parseFragmentSourceRecord, stripFragmentFeatureEvidence } from "../../addons/gbrain/src/fragment-evidence-privacy.mjs";
export { stripFragmentFeatureEvidence } from "../../addons/gbrain/src/fragment-evidence-privacy.mjs";
// @ts-expect-error TS5097 -- direct Node consumers use the explicit TypeScript path.
import { assertNoMultipartTransform } from "./multipart-guard.ts";
// @ts-expect-error TS5097 -- direct Node consumers use the explicit TypeScript path.
import { clipCdsReadingFrame, reverseComplement } from "./bio.ts";
// @ts-expect-error TS5097 -- direct Node consumers use the explicit TypeScript path.
import { sha256HexFromString } from "../util/sha256.ts";
import type { DigestFragment } from "./digest";
import type { Feature, Plasmid } from "./types";

/** Extraction evidence travels on features in memory, in PCR notes, or in a
 * bound digest record. Clipped labels alone never prove reconstruction. */
export interface FragmentFeatureEvidence {
  key: string;
  original: Feature;
  parentLength: number;
  offset: number;
  bases: string | null;
  name: string;
  notes?: string;
}
type ExtractedFeature = Feature & { fragmentSource?: FragmentFeatureEvidence };
export interface SavedFragmentFeatureEvidence {
  featureRevision: string;
  evidence: FragmentFeatureEvidence;
}

const SOURCE_PREFIX = "[MolBio fragment source: ";
/** UTF-8 bytes, including prefix/closing bracket; oversized notes stay partial. */
export const MAX_FRAGMENT_SOURCE_MARKER_LENGTH = 4096;
type PersistedEvidence = Omit<FragmentFeatureEvidence, "bases" | "notes"> & {
  length: number;
  basesSha256: string;
};
interface PersistedSourceRecord {
  version?: number;
  featureRevision: string;
  evidence: PersistedEvidence & { bases?: string };
  evidenceRevision?: string;
}

function sourceRecordRevision(record: PersistedSourceRecord): string {
  return sha256HexFromString(JSON.stringify([record.version, record.featureRevision, record.evidence]));
}

/** Recognize complete current or historical records for privacy cleanup.
 * Unversioned records lack full integrity and are never trusted. */
function parseSourceRecord(json: string): PersistedSourceRecord | null {
  return parseFragmentSourceRecord(json) as PersistedSourceRecord | null;
}

/** Copy only annotation fields, never transient extraction objects. */
function sourceAnnotation(feature: Feature): Feature {
  const { id, name, start, end, strand, type, color, shape, uniprot, source } = feature;
  return { id, name, start, end, strand, type, color, shape, uniprot, source,
    notes: stripFragmentFeatureEvidence(feature.notes) };
}

/** PCR notes carry hash-bound evidence; bases stay transient for slicing.
 * Older notes without it remain partial, never inferred by name. */
export function persistFragmentFeatureEvidence(features: readonly Feature[]): Feature[] {
  return features.map(feature => {
    const evidence = (feature as ExtractedFeature).fragmentSource;
    if (!evidence) return feature;
    const plain = { ...feature, notes: stripFragmentFeatureEvidence(feature.notes) };
    const original = sourceAnnotation(evidence.original);
    const cleanEvidence = { ...evidence, original, name: feature.name, notes: plain.notes };
    if (typeof evidence.bases !== "string" || !/^[ACGT]+$/.test(evidence.bases)) return plain;
    const stored: PersistedEvidence = { key: evidence.key, original, parentLength: evidence.parentLength,
      offset: evidence.offset, name: feature.name, length: evidence.bases.length,
      basesSha256: sha256HexFromString(evidence.bases) };
    const record: PersistedSourceRecord = { version: 1, featureRevision: annotationRevision(plain), evidence: stored };
    record.evidenceRevision = sourceRecordRevision(record);
    // Escape brackets inside strings so other note-metadata readers cannot
    // mistake a copied original note for a live marker. There are no arrays.
    const json = JSON.stringify(record)
      .replace(/[\[\]\u007f-\u009f\u2028\u2029]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
    const marker = `${SOURCE_PREFIX}${json}]`;
    const notes = new TextEncoder().encode(marker).length <= MAX_FRAGMENT_SOURCE_MARKER_LENGTH
      ? [plain.notes, marker].filter(Boolean).join("\n") : plain.notes;
    return { ...plain, notes, fragmentSource: { ...cleanEvidence, notes } };
  });
}

export function readFragmentFeatureEvidence(feature: Feature, sequence: string): FragmentFeatureEvidence | null {
  const lines = (feature.notes ?? "").split(/\r?\n/);
  const stored = lines.filter(line => line.startsWith(SOURCE_PREFIX));
  if (stored.length !== 1 || !stored[0].endsWith("]")) return null;
  try {
    if (stored[0].length > MAX_FRAGMENT_SOURCE_MARKER_LENGTH
      || new TextEncoder().encode(stored[0]).length > MAX_FRAGMENT_SOURCE_MARKER_LENGTH) return null;
    const record = parseSourceRecord(stored[0].slice(SOURCE_PREFIX.length, -1));
    if (!record || record.version !== 1 || record.evidenceRevision !== sourceRecordRevision(record)) return null;
    const plain = { ...feature, notes: lines.filter(line => !line.startsWith(SOURCE_PREFIX)).join("\n") || undefined };
    const e = record.evidence;
    if (record.featureRevision !== annotationRevision(plain) || !e || typeof e.key !== "string"
      || !Number.isSafeInteger(e.offset) || e.offset < 0 || !Number.isSafeInteger(e.length) || e.length < 1
      || typeof e.basesSha256 !== "string" || !/^[0-9a-f]{64}$/.test(e.basesSha256)
      || !featureSegments(e.original, e.parentLength).length
      || !unchangedFragmentAnnotation(plain, { ...e, bases: null, notes: plain.notes })
      || feature.start > feature.end) return null;
    const sourceLength = featureSegments(e.original, e.parentLength).reduce((sum, segment) => sum + segmentLength(segment), 0);
    if (e.offset + e.length > sourceLength) return null;
    const reversed = feature.strand !== 0 && feature.strand === -e.original.strand;
    const observed = sequence.slice(feature.start - 1, feature.end).toUpperCase();
    const bases = reversed ? reverseComplement(observed) : observed;
    if (observed.length !== e.length || !/^[ACGT]+$/.test(bases)
      || (!reversed && feature.strand !== e.original.strand)
      || sha256HexFromString(bases) !== e.basesSha256) return null;
    return { key: e.key, original: sourceAnnotation(e.original), parentLength: e.parentLength,
      offset: e.offset, bases, name: e.name, notes: feature.notes };
  } catch { return null; }
}

function annotationRevision(feature: Feature): string {
  // Parser/serializer round trips omit undefined optional fields.
  return sha256HexFromString(JSON.stringify([feature.id, feature.name, feature.start, feature.end,
    feature.strand, feature.type, feature.color, feature.shape, feature.uniprot, feature.source, feature.notes]));
}

export function saveFragmentFeatureEvidence(features: readonly Feature[]): SavedFragmentFeatureEvidence[] {
  return features.flatMap(feature => {
    const evidence = (feature as ExtractedFeature).fragmentSource;
    return evidence ? [{ featureRevision: annotationRevision(feature),
      evidence: { ...evidence, name: feature.name, notes: feature.notes } }] : [];
  });
}

export function restoreFragmentFeatureEvidence(features: readonly Feature[], records: readonly SavedFragmentFeatureEvidence[]): Feature[] {
  const byRevision = new Map(records.map(record => [record.featureRevision, record.evidence]));
  return features.map(feature => {
    const evidence = byRevision.get(annotationRevision(feature));
    return evidence ? { ...feature, fragmentSource: evidence } : feature;
  });
}
const sourceFeatureKeys = new WeakMap<Feature, string>();
let nextSourceFeatureKey = 0;

function unchangedFragmentAnnotation(feature: Feature, evidence: FragmentFeatureEvidence): boolean {
  return feature.name === evidence.name && feature.notes === evidence.notes
    && ["type", "color", "shape", "uniprot", "source"].every((key) =>
      feature[key as keyof Feature] === evidence.original[key as keyof Feature]);
}

interface Segment {
  start: number;
  end: number;
}

interface FragmentSegment extends Segment {
  relStart: number;
}

interface RelativeInterval {
  start: number;
  end: number;
}

// Keep this helper dependency-free because fragment remapping is consumed by
// direct Node test/tool entry points as well as the bundled plugin. Its format
// deliberately matches createMolBioId("mbf").
function freshFragmentFeatureId(): string {
  const suffix = typeof globalThis.crypto?.randomUUID === "function"
    ? globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 12)
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`.slice(0, 12);
  return `mbf_${suffix}`;
}

function segmentLength(segment: Segment): number {
  return segment.end - segment.start + 1;
}

function featureSegments(feature: Feature, parentLength: number): Segment[] {
  if (!Number.isSafeInteger(parentLength) || parentLength <= 0) return [];
  if (
    !feature
    || typeof feature !== "object"
    || !Number.isSafeInteger(feature.start)
    || !Number.isSafeInteger(feature.end)
    || feature.start < 1
    || feature.end < 1
    || feature.start > parentLength
    || feature.end > parentLength
  ) {
    return [];
  }
  if (feature.start <= feature.end) return [{ start: feature.start, end: feature.end }];
  return [
    { start: feature.start, end: parentLength },
    { start: 1, end: feature.end },
  ];
}

function fragmentSegments(fragment: DigestFragment, parentLength: number): FragmentSegment[] {
  if (!Number.isSafeInteger(parentLength) || parentLength <= 0) return [];
  if (
    !fragment
    || typeof fragment !== "object"
    || !Number.isSafeInteger(fragment.start)
    || !Number.isSafeInteger(fragment.end)
    || fragment.start < 1
    || fragment.end < 1
    || fragment.start > parentLength
    || fragment.end > parentLength
  ) {
    return [];
  }
  if (fragment.start <= fragment.end) {
    return [{ start: fragment.start, end: fragment.end, relStart: 1 }];
  }
  const firstLength = parentLength - fragment.start + 1;
  return [
    { start: fragment.start, end: parentLength, relStart: 1 },
    { start: 1, end: fragment.end, relStart: firstLength + 1 },
  ];
}

function mergeRelativeIntervals(intervals: RelativeInterval[]): RelativeInterval[] {
  const sorted = intervals
    .filter((interval) => interval.start <= interval.end)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: RelativeInterval[] = [];
  for (const interval of sorted) {
    const last = merged[merged.length - 1];
    if (last && interval.start <= last.end + 1) {
      last.end = Math.max(last.end, interval.end);
    } else {
      merged.push({ ...interval });
    }
  }
  return merged;
}

export function clippedName(name: string): string {
  return /\(clipped\)$/.test(name) ? name : `${name} (clipped)`;
}

export function isClippedFeatureName(name: string): boolean {
  return /\(clipped\)$/.test(name ?? "");
}

function clippedNotes(feature: Feature, index: number, count: number): string {
  const source = feature.id ? `feature ${feature.id}` : `feature "${feature.name}"`;
  const segment = count > 1 ? `; segment ${index + 1} of ${count}` : "";
  const marker = `Partial digest-fragment annotation from ${source}${segment}.`;
  return [feature.notes?.trim(), marker].filter(Boolean).join("\n");
}

/**
 * Convert parent-plasmid annotations into fragment-relative coordinates for
 * digest fragment handoffs. Features that cross a fragment boundary are clipped
 * and marked; origin-wrapping parent features are split only when needed so the
 * downstream assembly engines receive non-wrapping fragment-relative spans.
 */
export function clipFeaturesToDigestFragment(
  features: readonly Feature[],
  fragment: DigestFragment,
  parentLength: number,
  /** A revision-bound source identity for callers that parse separate snapshots. */
  sourceKey?: string,
  source?: Plasmid,
): Feature[] {
  if (
    !Array.isArray(features)
    || features.length === 0
    || !fragment
    || typeof fragment !== "object"
    || !Number.isSafeInteger(fragment.length)
    || fragment.length <= 0
  ) return [];

  const fragSegments = fragmentSegments(fragment, parentLength);
  if (fragSegments.length === 0) return [];
  const coordinateLength = fragSegments.reduce((sum, segment) => sum + segmentLength(segment), 0);
  if (coordinateLength !== fragment.length) return [];

  const out: Feature[] = [];
  for (const [featureIndex, feature] of features.entries()) {
    const sourceSegments = featureSegments(feature, parentLength);
    if (sourceSegments.length === 0) continue;

    const intervals: RelativeInterval[] = [];
    for (const fragSegment of fragSegments) {
      for (const sourceSegment of sourceSegments) {
        const start = Math.max(fragSegment.start, sourceSegment.start);
        const end = Math.min(fragSegment.end, sourceSegment.end);
        if (start > end) continue;
        intervals.push({
          start: fragSegment.relStart + start - fragSegment.start,
          end: fragSegment.relStart + end - fragSegment.start,
        });
      }
    }

    if (intervals.length === 0) continue;

    const featureLength = sourceSegments.reduce((sum, segment) => sum + segmentLength(segment), 0);
    const keptLength = intervals.reduce((sum, interval) => sum + interval.end - interval.start + 1, 0);
    const clipped = keptLength < featureLength;
    const merged = mergeRelativeIntervals(intervals);

    for (let index = 0; index < merged.length; index++) {
      const interval = merged[index];
      if (interval.start < 1 || interval.end > fragment.length) continue;
      let projected: ExtractedFeature = {
        ...feature,
        ...((clipped || merged.length > 1)
          ? {
              // Independently parsed preview/commit snapshots share the same
              // revision-bound source key. Keep their clipped identities equal,
              // while distinguishing each source feature and extracted interval.
              id: sourceKey
                ? `mbf_${sha256HexFromString(JSON.stringify([sourceKey, featureIndex, parentLength, fragment.start, fragment.end, interval.start, interval.end])).slice(0, 24)}`
                : freshFragmentFeatureId(),
              notes: clippedNotes(feature, index, merged.length),
            }
          : {}),
        start: interval.start,
        end: interval.end,
        name: clipped ? clippedName(feature.name) : feature.name,
      };
      // Compose a second extraction (for example releasing Type IIS flanks)
      // in the original feature's coordinates, without rebinding captured DNA.
      const previous = (feature as ExtractedFeature).fragmentSource;
      delete projected.fragmentSource;
      const bases = fragment.sequence?.slice(interval.start - 1, interval.end).toUpperCase();
      const sourceStart = (fragment.start + interval.start - 2) % parentLength + 1;
      const pieceLength = interval.end - interval.start + 1;
      projected = clipCdsReadingFrame(feature, projected,
        (sourceStart - feature.start + parentLength) % parentLength, featureLength, pieceLength, bases, source);
      if (previous && typeof previous.key === "string" && Number.isSafeInteger(previous.offset) && previous.offset >= 0
        && (previous.bases === null || typeof previous.bases === "string")
        && featureSegments(previous.original, previous.parentLength).length && unchangedFragmentAnnotation(feature, previous)) {
        const previousLength = sourceSegments.reduce((sum, segment) => sum + segmentLength(segment), 0);
        const delta = (sourceStart - feature.start + parentLength) % parentLength;
        if (delta + pieceLength <= previousLength && (previous.bases === null || previous.bases.length === previousLength)) {
          const reversed = previous.original.strand !== 0 && feature.strand === -previous.original.strand;
          const offset = reversed ? previousLength - delta - pieceLength : delta;
          projected.fragmentSource = { ...previous, offset: previous.offset + offset,
            bases: previous.bases === null ? null : previous.bases.slice(offset, offset + pieceLength),
            name: projected.name, notes: projected.notes };
        }
      } else if (!previous
        && fragment.length < parentLength
        && (bases === undefined
          || (bases.length === pieceLength && /^[ACGT]+$/.test(bases)))) {
        let key = sourceKey ? `${sourceKey}:feature-${featureIndex}` : sourceFeatureKeys.get(feature);
        if (!key) {
          key = `${freshFragmentFeatureId()}:${++nextSourceFeatureKey}`;
          sourceFeatureKeys.set(feature, key);
        }
        projected.fragmentSource = {
          key, original: { ...feature }, parentLength,
          offset: (sourceStart - feature.start + parentLength) % parentLength,
          bases: bases ?? null, name: projected.name, notes: projected.notes,
        };
      }
      out.push(projected);
    }
  }

  return out;
}

/** Older digest handoffs supply coordinates first and DNA on the assembly
 * fragment. Bind that DNA before mapping; never replace bases already captured
 * by extraction, since a later edit must invalidate that evidence. */
export function bindFragmentFeatureSequences(features: readonly Feature[], sequence: string): Feature[] {
  return features.map((feature) => {
    const evidence = (feature as ExtractedFeature).fragmentSource ?? readFragmentFeatureEvidence(feature, sequence);
    if (evidence && !(feature as ExtractedFeature).fragmentSource) feature = { ...feature, fragmentSource: evidence } as ExtractedFeature;
    if (!evidence || evidence.bases !== null || !featureSegments(evidence.original, evidence.parentLength).length
      || feature.start > feature.end) return feature;
    const bases = sequence.slice(feature.start - 1, feature.end).toUpperCase();
    if (bases.length !== feature.end - feature.start + 1 || !/^[ACGT]+$/.test(bases)) return feature;
    const reversed = evidence.original.strand !== 0 && feature.strand === -evidence.original.strand;
    return { ...feature, fragmentSource: { ...evidence, bases: reversed ? reverseComplement(bases) : bases } };
  });
}

/** PCR can receive a digest handoff in memory as well as a reopened note.
 * Validate that context before slicing it; never rebind edited annotations or DNA. */
export function validatedFragmentFeatureEvidence(feature: Feature, sequence: string): FragmentFeatureEvidence | null {
  const bound = bindFragmentFeatureSequences([feature], sequence)[0] as ExtractedFeature;
  const e = bound.fragmentSource;
  if (!e || typeof e.bases !== "string" || !Number.isSafeInteger(e.offset) || e.offset < 0
    || feature.start > feature.end || !unchangedFragmentAnnotation(feature, e)) return null;
  const length = featureSegments(e.original, e.parentLength).reduce((n, segment) => n + segmentLength(segment), 0);
  const pieceLength = feature.end - feature.start + 1;
  const observed = sequence.slice(feature.start - 1, feature.end).toUpperCase();
  const reversed = e.original.strand !== 0 && feature.strand === -e.original.strand;
  return pieceLength === e.bases.length && observed.length === pieceLength && e.offset + pieceLength <= length
    && (reversed || feature.strand === e.original.strand)
    && observed === (reversed ? reverseComplement(e.bases) : e.bases) ? e : null;
}

/** Restore only complete, consistently placed pieces of one extracted source
 * feature. Coordinates and every captured base must agree with the assembled
 * product, including overlaps and the circular seam. Matching names/IDs alone
 * never join annotations from different source records or product copies. */
export function coalesceFragmentFeatures(
  features: readonly Feature[],
  sequence: string,
  topology: Plasmid["topology"],
): Feature[] {
  const productLength = sequence.length;
  const groups = new Map<string, { original: Feature; start: number; strand: Feature["strand"];
    length: number; pieces: { index: number; start: number; end: number }[] }>();
  const wrap = (position: number) => ((position - 1) % productLength + productLength) % productLength + 1;
  const withoutContext = (feature: Feature) => {
    const { fragmentSource: _evidence, codingSourceLength: _coding, ...retained } = feature as ExtractedFeature;
    return retained;
  };
  const clean = features.map(withoutContext);
  if (!productLength) return clean;
  for (const [index, feature] of features.entries()) {
    const evidence = (feature as ExtractedFeature).fragmentSource;
    if (!evidence || typeof evidence.key !== "string" || typeof evidence.bases !== "string"
      || !Number.isSafeInteger(evidence.offset) || evidence.offset < 0) continue;
    const original = evidence.original;
    const segments = featureSegments(original, evidence.parentLength);
    const length = segments.reduce((sum, segment) => sum + segmentLength(segment), 0);
    const pieceLength = feature.start <= feature.end
      ? feature.end - feature.start + 1 : productLength - feature.start + 1 + feature.end;
    if (!length || length > productLength || pieceLength !== evidence.bases.length
      || evidence.offset + pieceLength > length
      || !unchangedFragmentAnnotation(feature, evidence)) continue;
    const observed = feature.start <= feature.end ? sequence.slice(feature.start - 1, feature.end)
      : sequence.slice(feature.start - 1) + sequence.slice(0, feature.end);
    const reversed = original.strand !== 0 && feature.strand === -original.strand;
    if ((!reversed && feature.strand !== original.strand)
      || observed.toUpperCase() !== (reversed ? reverseComplement(evidence.bases) : evidence.bases)) continue;
    const offset = reversed ? length - evidence.offset - pieceLength : evidence.offset;
    const rawStart = feature.start - offset;
    if (topology === "linear" && (rawStart < 1 || rawStart + length - 1 > productLength)) continue;
    const start = topology === "circular" ? wrap(rawStart) : rawStart;
    const key = JSON.stringify([evidence.key, original, evidence.parentLength, start, feature.strand, reversed]);
    let group = groups.get(key);
    if (!group) {
      group = { original, start, strand: feature.strand, length, pieces: [] };
      groups.set(key, group);
    }
    group.pieces.push({ index, start: evidence.offset + 1, end: evidence.offset + pieceLength });
  }
  const omitted = new Set<number>();
  for (const group of groups.values()) {
    const coverage = mergeRelativeIntervals(group.pieces);
    if (coverage.length !== 1 || coverage[0].start !== 1 || coverage[0].end !== group.length) continue;
    const first = group.pieces[0].index;
    clean[first] = { ...withoutContext(group.original), ...(features[first].id ? { id: features[first].id } : {}), start: group.start,
      end: topology === "circular" ? wrap(group.start + group.length - 1) : group.start + group.length - 1,
      strand: group.strand };
    for (const piece of group.pieces.slice(1)) omitted.add(piece.index);
  }
  return clean.filter((_, index) => !omitted.has(index));
}

/** Refuse before discarding a source's multipart collection. Digest analysis stays available. */
export function clipPlasmidFeaturesToDigestFragment(plasmid: Plasmid, fragment: DigestFragment, sourceKey?: string): Feature[] {
  assertNoMultipartTransform(plasmid);
  return clipFeaturesToDigestFragment(plasmid.features, fragment, plasmid.length, sourceKey, plasmid);
}
