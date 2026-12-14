import { assertNoMultipartTransform, MULTIPART_TRANSFORM_REFUSAL } from "./multipart-guard";
import { bindMultipart, multipartBindingMatches } from "./multipart";
import type { Feature, Plasmid } from "./types";
import { createMolBioId } from "./identity";
import { reverseComplement } from "./bio";
import { genBankClaimRequiresRecheck, sanitizeRetainedGenBankTranslation } from "./genbank-qualifiers";

export type SequenceEditIntent =
  | "replace"
  | "insert-before"
  | "insert-after"
  | "delete"
  | "reverse-complement-range";

export interface SequenceEditRequest {
  intent: SequenceEditIntent;
  absStart: number;
  absEnd: number;
  replacement?: string;
  /** Renderer-only hint that keeps the caret at the same biological boundary after a keystroke. */
  cursorEdit?: boolean;
  /** Caret boundary after a keyboard edit; length + 1 stays after the final base. */
  cursorAfter?: number;
}

export interface SequenceEditPreview {
  request: SequenceEditRequest;
  nextPlasmid: Plasmid;
  /**
   * Source-order mapping used by persistence layers that must update only the
   * changed feature scalars.  `nextIndex` is null when the source feature was
   * consumed by a deletion; `changed` distinguishes a coordinate/qualifier
   * patch from an untouched feature that can remain byte-for-byte intact.
   */
  featureChanges: SequenceEditFeatureChange[];
  delta: number;
  affectedFeatureIds: string[];
  deletedFeatureIds: string[];
  affectedFeatureNames: string[];
  deletedFeatureNames: string[];
  /** Numbering changes the scientist must see before and after applying. */
  notices?: string[];
  multipartChanges?: { shiftedIds: string[]; droppedIds: string[]; notices: string[] };
  postSelection: { absStart: number; absEnd: number; anchor: number } | null;
}

export interface SequenceEditFeatureChange {
  originalIndex: number;
  originalFeature: Feature;
  nextIndex: number | null;
  nextFeature: Feature | null;
  changed: boolean;
}

interface NormalizedSequenceEdit {
  normalized: SequenceEditRequest;
  editStart: number;
  editEnd: number;
  delta: number;
  oldLength: number;
  newLength: number;
  /** Old zero-based boundary that becomes the origin for a wrapped removal. */
  originOffset: number;
}

type Segment = [number, number];

/**
 * One base typed over absStart..absEnd, as a text editor replaces a selection:
 * the caret stays after the typed base, including the boundary after the last
 * base of a circle. A wrapped replacement follows the surviving arc.
 */
export function typedReplaceRequest(
  plasmid: Pick<Plasmid, "length" | "topology">,
  absStart: number,
  absEnd: number,
  base: string,
): SequenceEditRequest & { cursorAfter: number } {
  const nextLength = plasmid.length - (absEnd - absStart + plasmid.length) % plasmid.length;
  return {
    intent: "replace",
    absStart,
    absEnd,
    replacement: base,
    cursorEdit: true,
    cursorAfter: absStart <= absEnd ? absStart + 1 : nextLength + 1,
  };
}

export function normalizeSequenceEditInput(raw: string): {
  sanitized: string;
  invalidChars: string[];
} {
  const compact = raw.replace(/\s+/g, "").toUpperCase();
  const invalidChars = [...new Set(compact.replace(/[ACGTNRYSWKMBDHV]/g, "").split(""))].filter(Boolean);
  return {
    sanitized: compact,
    invalidChars,
  };
}

const sequenceValidityCache = new WeakMap<Plasmid, { seq: string; valid: boolean }>();
const sequenceStringValidityMap = new Map<string, boolean>();
const MAX_STRING_CACHE_ENTRIES = 16;

function validatePlasmidSequenceDnaIupac(plasmid: Plasmid, seq: string): boolean {
  const cachedPlasmid = sequenceValidityCache.get(plasmid);
  if (cachedPlasmid && cachedPlasmid.seq === seq) {
    return cachedPlasmid.valid;
  }
  let valid = sequenceStringValidityMap.get(seq);
  if (valid === undefined) {
    valid = /^[ACGTNRYSWKMBDHV]+$/i.test(seq);
    if (sequenceStringValidityMap.size >= MAX_STRING_CACHE_ENTRIES) {
      const firstKey = sequenceStringValidityMap.keys().next().value;
      if (firstKey !== undefined) sequenceStringValidityMap.delete(firstKey);
    }
    sequenceStringValidityMap.set(seq, valid);
  }
  sequenceValidityCache.set(plasmid, { seq, valid });
  return valid;
}

export function previewSequenceEdit(
  plasmid: Plasmid,
  request: SequenceEditRequest,
): SequenceEditPreview {
  if (request.intent === "reverse-complement-range") assertNoMultipartTransform(plasmid);
  if (plasmid.multipart && (plasmid.multipart.status !== "active" || !multipartBindingMatches(plasmid))) {
    throw new Error(plasmid.multipart.explanation ?? MULTIPART_TRANSFORM_REFUSAL);
  }
  if (!plasmid.sequence) {
    throw new Error("This plasmid has no sequence attached.");
  }
  if (!Number.isSafeInteger(plasmid.length) || plasmid.length < 1) {
    throw new Error("Plasmid length must be a positive safe integer.");
  }
  if (plasmid.topology !== "linear" && plasmid.topology !== "circular") {
    throw new Error('Plasmid topology must be "linear" or "circular".');
  }
  if (plasmid.sequence.length !== plasmid.length) {
    throw new Error("Plasmid sequence length must match the declared plasmid length.");
  }
  if (!validatePlasmidSequenceDnaIupac(plasmid, plasmid.sequence)) {
    throw new Error("Plasmid sequence must contain only DNA IUPAC characters.");
  }

  const normalized = normalizeRequest(plasmid, request);
  const editSequence = plasmid.sequence.slice(normalized.originOffset)
    + plasmid.sequence.slice(0, normalized.originOffset);
  let nextSequence =
    editSequence.slice(0, normalized.editStart)
    + (normalized.normalized.replacement ?? "")
    + editSequence.slice(normalized.editEnd);
  // A reverse complement keeps its length, so a wrapped one keeps base 1:
  // edit in the rotated frame, then rotate the result back.
  const restoreOffset = normalized.normalized.intent === "reverse-complement-range" ? normalized.originOffset : 0;
  if (restoreOffset) nextSequence = nextSequence.slice(-restoreOffset) + nextSequence.slice(0, -restoreOffset);

  const affectedIds = new Set<string>();
  const deletedIds = new Set<string>();
  const affectedNames = new Set<string>();
  const deletedNames = new Set<string>();
  const featureChanges: SequenceEditFeatureChange[] = [];
  let nextFeatureIndex = 0;

  const nextFeatures = plasmid.features.flatMap((feature, originalIndex) => {
    // Put the selected arc at the end of a linear coordinate frame. Reuse
    // ordinary edit geometry, including replacement provenance and join arms.
    const editFeature = normalized.originOffset ? {
      ...feature,
      start: rotatePosition(feature.start, normalized.originOffset, plasmid.length),
      end: rotatePosition(feature.end, normalized.originOffset, plasmid.length),
    } : feature;
    const remapped = remapFeature(editFeature, plasmid.length, normalized);
    if (restoreOffset && remapped.feature) remapped.feature = {
      ...remapped.feature,
      start: rotatePosition(remapped.feature.start, -restoreOffset, plasmid.length),
      end: rotatePosition(remapped.feature.end, -restoreOffset, plasmid.length),
    };
    if (remapped.feature && (remapped.feature.start !== feature.start || remapped.feature.end !== feature.end)) {
      remapped.changed = true;
    }
    // Bound claims check themselves against their import binding. A legacy
    // claim without one is rechecked only where the edit moved the feature or
    // touched its bases; an untouched feature keeps its notes exactly.
    if (remapped.feature && (remapped.changed || genBankClaimRequiresRecheck(remapped.feature))) {
      const verified = sanitizeRetainedGenBankTranslation(
        { ...plasmid, sequence: nextSequence, length: normalized.newLength },
        remapped.feature,
      );
      if (verified !== remapped.feature) {
        remapped.feature = verified;
        remapped.changed = true;
      }
    }
    if (remapped.feature?.codingSourceLength !== undefined
      && remapped.feature.codingSourceLength > normalized.newLength) {
      remapped.feature = { ...remapped.feature, codingSourceLength: normalized.newLength };
      remapped.changed = true;
    }
    if (!remapped.changed) {
      featureChanges.push({
        originalIndex,
        originalFeature: feature,
        nextIndex: nextFeatureIndex++,
        nextFeature: feature,
        changed: false,
      });
      return [feature];
    }

    if (feature.id) affectedIds.add(feature.id);
    affectedNames.add(feature.name);

    if (!remapped.feature) {
      if (feature.id) deletedIds.add(feature.id);
      deletedNames.add(feature.name);
      featureChanges.push({
        originalIndex,
        originalFeature: feature,
        nextIndex: null,
        nextFeature: null,
        changed: true,
      });
      return [];
    }

    featureChanges.push({
      originalIndex,
      originalFeature: feature,
      nextIndex: nextFeatureIndex++,
      nextFeature: remapped.feature,
      changed: true,
    });
    return [remapped.feature];
  });

  const nextPlasmid: Plasmid = {
    ...plasmid,
    length: normalized.newLength,
    sequence: nextSequence,
    features: nextFeatures,
  };
  const multipartChanges = remapMultipart(plasmid, nextPlasmid, normalized);
  if (plasmid.multipart) {
    multipartEditProofs.set(nextPlasmid, {
      source: multipartEditFingerprint(plasmid),
      target: multipartEditFingerprint(nextPlasmid),
    });
  }
  const notices: string[] = [];
  if (normalized.originOffset && !restoreOffset) notices.push(normalized.editStart > 0
    ? `The edit removes the original base 1; new base 1 is former base ${request.absEnd + 1}.${normalized.normalized.replacement ? " Replacement bases follow the surviving sequence." : ""}`
    : "The edit replaces the entire sequence; new base 1 is the first replacement base.");
  const span = (feature: Feature, length: number) => feature.end >= feature.start
    ? feature.end - feature.start + 1 : length - feature.start + feature.end + 1;
  for (const change of featureChanges) {
    if (change.originalFeature.type?.toLowerCase() !== "cds" || !change.nextFeature) continue;
    const codingDelta = span(change.nextFeature, normalized.newLength) - span(change.originalFeature, plasmid.length);
    if (codingDelta % 3 !== 0) notices.push(`Frameshift warning: ${change.originalFeature.name} changes by ${codingDelta} bp; its coding length is no longer in the same frame.`);
  }
  return {
    request: normalized.normalized,
    nextPlasmid,
    ...(multipartChanges ? { multipartChanges } : {}),
    featureChanges,
    delta: normalized.delta,
    affectedFeatureIds: [...affectedIds],
    deletedFeatureIds: [...deletedIds],
    affectedFeatureNames: [...affectedNames],
    deletedFeatureNames: [...deletedNames],
    ...(notices.length ? { notices } : {}),
    postSelection: computePostSelection(normalized),
  };
}

// Only this edit engine may rebind imported joins. Persistence checks both the
// live source and the unchanged output, including for a composed edit plan.
interface MultipartEditProof { source: string; target: string }
const multipartEditProofs = new WeakMap<Plasmid, MultipartEditProof>();
function multipartEditFingerprint(p: Plasmid): string {
  return JSON.stringify([p.length, p.topology, p.multipart?.binding]);
}
export function assertMultipartSequenceEditSource(source: Plasmid, next: Plasmid): void {
  const proof = multipartEditProofs.get(next);
  if (!proof || !multipartBindingMatches(source) || !multipartBindingMatches(next)
    || proof.target !== multipartEditFingerprint(next)) throw new Error(MULTIPART_TRANSFORM_REFUSAL);
  if (proof.source !== multipartEditFingerprint(source)) {
    throw new Error("Multipart sequence edit preview no longer matches the source; preview again.");
  }
}

function remapMultipart(
  source: Plasmid, next: Plasmid, edit: NormalizedSequenceEdit,
): SequenceEditPreview["multipartChanges"] {
  if (!source.multipart) return undefined;
  const changes = { shiftedIds: [] as string[], droppedIds: [] as string[], notices: [] as string[] };
  const features = source.multipart.features.flatMap(feature => {
    const first = feature.parts[0][0] - 1;
    const last = feature.parts[feature.parts.length - 1][1];
    const crossings = feature.parts.filter(([a], i) => i > 0 && a <= feature.parts[i - 1][1]).length;
    const circularOrder = source.topology === "circular" && !feature.partStrands
      && !feature.qualifiers.some(([key]) => key === "trans_splicing") && crossings === 1 && first >= last;
    const start = circularOrder ? first : Math.min(...feature.parts.map(([a]) => a)) - 1;
    const end = circularOrder ? last : Math.max(...feature.parts.map(([, b]) => b));
    const insertion = edit.editStart === edit.editEnd;
    // The entire interval between parts belongs to this record. Never splice,
    // clip or extend an exon, even when only an intron was edited.
    const wraps = start >= end;
    const spans = wraps ? [[start, source.length], [0, end]] : [[start, end]];
    const editSpans = edit.originOffset
      ? [[edit.normalized.absStart - 1, source.length], [0, edit.normalized.absEnd]]
      : [[edit.editStart, edit.editEnd]];
    const touches = spans.some(([a, b]) => editSpans.some(([c, d]) => insertion ? a < c && c < b
      : a < d && c < b));
    const originInsertion = insertion && wraps && (edit.editStart === 0 || edit.editStart === source.length);
    if (touches || originInsertion) {
      changes.droppedIds.push(feature.id);
      changes.notices.push(`Your edit changed bases in ${feature.name}'s joined annotation, so the map no longer shows it. The original import still has it.`);
      return [];
    }
    const parts = feature.parts.map(([a, b]): [number, number] =>
      edit.originOffset ? [a - edit.originOffset, b - edit.originOffset]
        : edit.editEnd <= a - 1 ? [a + edit.delta, b + edit.delta] : [a, b]);
    if (parts.some(([a, b], i) => a !== feature.parts[i][0] || b !== feature.parts[i][1])) changes.shiftedIds.push(feature.id);
    return [{ ...feature, parts }];
  });
  next.multipart = bindMultipart(next, features);
  if (source.multipart.features.length) {
    const count = changes.shiftedIds.length;
    changes.notices.unshift(`${count} multipart annotation${count === 1 ? "" : "s"} shifted.`);
  }
  return changes;
}

function normalizeRequest(
  plasmid: Plasmid,
  request: SequenceEditRequest,
): NormalizedSequenceEdit {
  const sequence = plasmid.sequence;
  if (!sequence) throw new Error("This plasmid has no sequence attached.");
  if (
    request.intent !== "replace"
    && request.intent !== "insert-before"
    && request.intent !== "insert-after"
    && request.intent !== "delete"
    && request.intent !== "reverse-complement-range"
  ) {
    throw new Error(`Unknown sequence edit intent: ${String(request.intent)}.`);
  }
  if (!Number.isFinite(request.absStart) || !Number.isFinite(request.absEnd)) {
    throw new Error("Selection coordinates must be finite numbers.");
  }
  if (!Number.isInteger(request.absStart) || !Number.isInteger(request.absEnd)) {
    throw new Error("Selection coordinates must be integers.");
  }
  const absStart = request.absStart;
  const absEnd = request.absEnd;
  if (absStart < 1 || absEnd < 1 || absStart > plasmid.length || absEnd > plasmid.length) {
    throw new Error(`Selection must stay within 1..${plasmid.length}.`);
  }
  if (plasmid.topology === "linear" && absStart > absEnd) {
    throw new Error("A linear sequence has no circular origin to cross; select a range with start <= end.");
  }
  const { sanitized, invalidChars } = normalizeSequenceEditInput(request.replacement ?? "");
  if (invalidChars.length > 0) {
    throw new Error(`Edit sequence contains invalid bases: ${invalidChars.join(", ")}.`);
  }

  const normalized: SequenceEditRequest = {
    intent: request.intent,
    absStart,
    absEnd,
    replacement: sanitized,
    cursorEdit: request.cursorEdit,
    cursorAfter: request.cursorAfter,
  };

  const selectionStart = absStart - 1;
  const selectionEnd = absEnd;

  let editStart = selectionStart;
  let editEnd = selectionEnd;
  if (request.intent === "insert-before") {
    editEnd = selectionStart;
  } else if (request.intent === "insert-after") {
    editStart = selectionEnd;
    editEnd = selectionEnd;
  } else if (request.intent === "delete") {
    normalized.replacement = "";
  } else if (request.intent === "reverse-complement-range") {
    normalized.replacement = reverseComplement(absStart > absEnd
      ? sequence.slice(selectionStart) + sequence.slice(0, selectionEnd)
      : sequence.slice(selectionStart, selectionEnd));
  }

  // Inserts use their original boundary and preserve the surviving base 1.
  // Delete/replace remove base 1: number from the first surviving base after
  // the selection, with the replacement following the surviving arc. A
  // reverse complement uses the same frame and is rotated back afterwards.
  const originOffset = absStart > absEnd && (request.intent === "delete" || request.intent === "replace"
    || request.intent === "reverse-complement-range") ? absEnd : 0;
  if (originOffset) {
    editStart = absStart - 1 - originOffset;
    editEnd = plasmid.length;
  }

  if (
    (request.intent === "insert-before" || request.intent === "insert-after")
    && sanitized.length === 0
  ) {
    throw new Error("Insert sequence cannot be empty.");
  }

  const replacementLength = normalized.replacement?.length ?? 0;
  const delta = replacementLength - (editEnd - editStart);
  const newLength = plasmid.length + delta;
  if (newLength < 1) {
    throw new Error("This edit would remove the entire sequence.");
  }

  return {
    normalized,
    editStart,
    editEnd,
    delta,
    oldLength: plasmid.length,
    newLength,
    originOffset,
  };
}

function computePostSelection(
  edit: NormalizedSequenceEdit,
): { absStart: number; absEnd: number; anchor: number } | null {
  const replacementLength = edit.normalized.replacement?.length ?? 0;
  if (edit.normalized.intent === "delete" || replacementLength === 0) {
    if (edit.newLength <= 0) return null;
    const boundary = edit.originOffset ? 1 : Math.min(edit.normalized.absStart, edit.newLength + 1);
    if (boundary < 1) return null;
    return { absStart: boundary, absEnd: boundary, anchor: boundary };
  }

  if (edit.normalized.intent === "reverse-complement-range") {
    const { absStart, absEnd } = edit.normalized;
    return { absStart, absEnd, anchor: absStart };
  }

  if (edit.normalized.intent === "insert-after") {
    const start = edit.normalized.absEnd + 1;
    return {
      absStart: start,
      absEnd: start + replacementLength - 1,
      anchor: start,
    };
  }

  const start = edit.editStart + 1;
  return {
    absStart: start,
    absEnd: start + replacementLength - 1,
    anchor: start,
  };
}

function remapFeature(
  feature: Feature,
  oldLength: number,
  edit: NormalizedSequenceEdit,
): { feature: Feature | null; changed: boolean } {
  const originalSegments = featureToSegments(feature, oldLength);

  if (edit.normalized.intent === "reverse-complement-range") {
    // Geometry uses the edit frame; a wrapped selection is one arc there.
    const start = edit.editStart + 1;
    const end = edit.editEnd;
    const { absStart, absEnd } = edit.normalized;
    const intersects = originalSegments.some(([segmentStart, segmentEnd]) =>
      segmentStart < edit.editEnd && edit.editStart < segmentEnd,
    );
    if (!intersects) return { feature, changed: false };

    if (featureIsFullyCovered(originalSegments, edit)) {
      const strand = (feature.strand === 0 ? 0 : -feature.strand) as Feature["strand"];
      return {
        feature: appendSequenceEditNote({
          ...feature,
          start: start + (end - feature.end),
          end: start + (end - feature.start),
          strand,
        }, `Feature orientation reversed with selected range ${absStart}..${absEnd}.`),
        changed: true,
      };
    }

    return {
      feature: appendSequenceEditNote(
        feature,
        `Sequence modified by reverse-complementing selected range ${absStart}..${absEnd}.`,
      ),
      changed: true,
    };
  }

  // A non-empty replacement is not a deletion.  If every source segment of
  // an annotation is covered by the replaced span, there is no surviving
  // coordinate from which to infer the old annotation's geometry.  Keep the
  // annotation visible by projecting it onto the inserted span and record
  // that it is derived. Give it a new id immediately: retaining the old id
  // would falsely claim identity continuity, while persisting an id-less
  // annotation would make later references unstable.
  if (
    edit.normalized.intent === "replace"
    && edit.delta !== 0
    && (edit.normalized.replacement?.length ?? 0) > 0
    && featureIsFullyCovered(originalSegments, edit)
  ) {
    return {
      feature: deriveFullyReplacedFeature(feature, edit),
      changed: true,
    };
  }

  // Replacing a span with the same number of bases changes its sequence, not
  // its geometry. Preserve every intersecting annotation exactly—including a
  // feature fully enclosed by the replacement—and record the modification in
  // notes. The previous generic deletion geometry treated the replaced bases
  // as absent and silently removed enclosed CDS/promoter annotations.
  if (
    edit.normalized.intent === "replace" &&
    edit.delta === 0 &&
    (edit.normalized.replacement?.length ?? 0) > 0 &&
    originalSegments.some(([start, end]) => start < edit.editEnd && edit.editStart < end)
  ) {
    return {
      feature: markEqualLengthReplacement(feature, edit),
      changed: true,
    };
  }

  const nextSegments: Segment[] = [];
  let changed = false;

  for (const segment of originalSegments) {
    const remapped = remapSegment(segment, edit);
    if (remapped.changed) changed = true;
    if (remapped.segment) nextSegments.push(remapped.segment);
  }

  // In a wrapped edit's rotated frame the removal ends at the origin.
  // If both arms survive, that boundary is internal to the joined feature:
  // keep the replacement in its high arm, just as an internal linear edit.
  if (edit.originOffset && feature.start > feature.end && nextSegments.length === 2) {
    nextSegments[1] = [nextSegments[1][0], edit.newLength];
  }

  // An insertion after the final base lands inside a feature that crosses
  // the circular origin. Include those new bases in its high-coordinate arm.
  if (
    feature.start > feature.end
    && edit.normalized.intent === "insert-after"
    && edit.editStart === oldLength
    && nextSegments.length === 2
  ) {
    nextSegments[1] = [nextSegments[1][0], edit.newLength];
    changed = true;
  }

  const merged = mergeSegments(nextSegments);
  if (merged.length === 0) {
    return { feature: null, changed: true };
  }

  let reconstructed = segmentsToFeature(feature, merged, edit.newLength, feature.start > feature.end);
  const intersectsReplacement =
    edit.normalized.intent === "replace"
    && (edit.normalized.replacement?.length ?? 0) > 0
    && segmentsIntersectEdit(originalSegments, edit);
  if (intersectsReplacement && edit.delta !== 0) {
    reconstructed = markUnequalLengthReplacement(reconstructed, edit);
  }
  if (
    reconstructed.start !== feature.start
    || reconstructed.end !== feature.end
    || edit.delta !== 0
  ) {
    changed = changed
      || reconstructed.start !== feature.start
      || reconstructed.end !== feature.end;
  }

  return {
    feature: reconstructed,
    changed,
  };
}

function featureIsFullyCovered(
  segments: Segment[],
  edit: NormalizedSequenceEdit,
): boolean {
  if (!segmentsIntersectEdit(segments, edit)) return false;
  return segments.every(([start, end]) => edit.editStart <= start && end <= edit.editEnd);
}

function segmentsIntersectEdit(
  segments: Segment[],
  edit: NormalizedSequenceEdit,
): boolean {
  return segments.some(([start, end]) => start < edit.editEnd && edit.editStart < end);
}

function deriveFullyReplacedFeature(
  feature: Feature,
  edit: NormalizedSequenceEdit,
): Feature {
  const replacementLength = edit.normalized.replacement?.length ?? 0;
  const derived: Feature = {
    ...feature,
    id: createMolBioId("mbf"),
    start: edit.editStart + 1,
    end: edit.editStart + replacementLength,
  };
  const sourceIdentity = feature.id ? ` feature ${feature.id}` : " annotation";
  const sourceStart = rotatePosition(feature.start, -edit.originOffset, edit.oldLength);
  const sourceEnd = rotatePosition(feature.end, -edit.originOffset, edit.oldLength);
  return appendSequenceEditNote(
    derived,
    `Derived from fully replaced${sourceIdentity} at ${sourceStart}..${sourceEnd} `
      + `by non-empty sequence replacement at ${edit.normalized.absStart}..${edit.normalized.absEnd} `
      + `(${edit.editEnd - edit.editStart} bp -> ${replacementLength} bp).`,
  );
}

function markUnequalLengthReplacement(
  feature: Feature,
  edit: NormalizedSequenceEdit,
): Feature {
  const replacementLength = edit.normalized.replacement?.length ?? 0;
  return appendSequenceEditNote(
    feature,
    `Sequence modified by unequal-length replacement at `
      + `${edit.normalized.absStart}..${edit.normalized.absEnd} `
      + `(${edit.editEnd - edit.editStart} bp -> ${replacementLength} bp).`,
  );
}

function appendSequenceEditNote(feature: Feature, note: string): Feature {
  if (feature.notes?.includes(note)) return feature;
  return {
    ...feature,
    notes: feature.notes ? `${feature.notes}\n${note}` : note,
  };
}

function markEqualLengthReplacement(
  feature: Feature,
  edit: NormalizedSequenceEdit,
): Feature {
  const marker =
    `Sequence modified by equal-length replacement at ` +
    `${edit.normalized.absStart}..${edit.normalized.absEnd}.`;
  return appendSequenceEditNote(feature, marker);
}

function featureToSegments(feature: Feature, length: number): Segment[] {
  if (feature.start <= feature.end) {
    return [[feature.start - 1, feature.end]];
  }
  return [
    [0, feature.end],
    [feature.start - 1, length],
  ];
}

function segmentsToFeature(
  feature: Feature,
  segments: Segment[],
  newLength: number,
  wasWrapping: boolean,
): Feature {
  if (
    segments.length === 2
    && segments[0][0] === 0
    && segments[1][1] === newLength
  ) {
    return {
      ...feature,
      start: segments[1][0] + 1,
      end: segments[0][1],
    };
  }

  const first = segments[0];
  const last = segments[segments.length - 1];
  if (segments.length > 1 && wasWrapping) {
    return {
      ...feature,
      start: last[0] + 1,
      end: first[1],
    };
  }

  return {
    ...feature,
    start: first[0] + 1,
    end: last[1],
  };
}

function mergeSegments(segments: Segment[]): Segment[] {
  if (segments.length === 0) return [];
  const sorted = [...segments].sort((a, b) => a[0] - b[0]);
  const merged: Segment[] = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const current = sorted[i];
    const last = merged[merged.length - 1];
    if (current[0] <= last[1]) {
      last[1] = Math.max(last[1], current[1]);
    } else {
      merged.push([...current] as Segment);
    }
  }
  return merged;
}

function remapSegment(
  segment: Segment,
  edit: NormalizedSequenceEdit,
): { segment: Segment | null; changed: boolean } {
  const [start, end] = segment;
  const { editStart, editEnd, delta } = edit;
  const replacementLength = edit.normalized.replacement?.length ?? 0;

  if (editStart === editEnd) {
    if (editStart <= start) {
      return { segment: [start + replacementLength, end + replacementLength], changed: replacementLength > 0 };
    }
    if (editStart >= end) {
      return { segment: [start, end], changed: false };
    }
    return { segment: [start, end + replacementLength], changed: replacementLength > 0 };
  }

  if (editEnd <= start) {
    return { segment: [start + delta, end + delta], changed: delta !== 0 };
  }
  if (editStart >= end) {
    return { segment: [start, end], changed: false };
  }
  if (editStart <= start && end <= editEnd) {
    return { segment: null, changed: true };
  }
  if (start < editStart && editEnd < end) {
    return { segment: [start, end + delta], changed: true };
  }
  if (editStart <= start && editEnd < end) {
    return { segment: [editStart + replacementLength, end + delta], changed: true };
  }
  return { segment: [start, editStart], changed: true };
}

/** Map a one-based base anchor through the coordinate change in a preview. */
export function remapSequenceAnchor(preview: SequenceEditPreview, position: number): number {
  if (!Number.isSafeInteger(position) || position < 1) return position;
  const request = preview.request;
  const oldLength = preview.nextPlasmid.length - preview.delta;
  if (position > oldLength) return Math.min(position + preview.delta, preview.nextPlasmid.length);

  if (request.absStart > request.absEnd && (request.intent === "delete" || request.intent === "replace")) {
    if (request.absEnd < position && position < request.absStart) return position - request.absEnd;
    const replacementLength = request.replacement?.length ?? 0;
    if (!replacementLength) return 1;
    const survivingLength = request.absStart - request.absEnd - 1;
    const selectedOffset = (position - request.absStart + oldLength) % oldLength;
    return survivingLength + Math.min(selectedOffset, replacementLength - 1) + 1;
  }

  if (request.intent === "reverse-complement-range") {
    // Offsets run along the selected arc, which may cross the origin.
    const span = (request.absEnd - request.absStart + oldLength) % oldLength + 1;
    const offset = (position - request.absStart + oldLength) % oldLength;
    return offset < span ? (request.absStart + span - 2 - offset) % oldLength + 1 : position;
  }

  const editStart = request.intent === "insert-after"
    ? request.absEnd
    : request.absStart - 1;
  const editEnd = request.intent === "insert-before" || request.intent === "insert-after"
    ? editStart
    : request.absEnd;
  const replacementLength = request.intent === "delete" ? 0 : request.replacement?.length ?? 0;
  const offset = position - 1;
  if (editStart === editEnd) {
    return offset >= editStart ? position + replacementLength : position;
  }
  if (offset < editStart) return position;
  if (offset >= editEnd) {
    return Math.max(1, Math.min(preview.nextPlasmid.length, position + preview.delta));
  }

  const replacedLength = editEnd - editStart;
  if (replacementLength === replacedLength) return position;
  if (replacementLength > 0) {
    return editStart + Math.min(offset - editStart, replacementLength - 1) + 1;
  }
  return Math.max(1, Math.min(preview.nextPlasmid.length, editStart + 1));
}

function rotatePosition(position: number, offset: number, length: number): number {
  return (position - 1 - offset + length) % length + 1;
}
