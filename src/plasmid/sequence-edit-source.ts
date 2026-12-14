import { assertNoMultipartTransform, MULTIPART_TRANSFORM_REFUSAL } from "./multipart-guard";
/**
 * Source-preserving persistence for sequence edits and sequence-derived transforms.
 *
 * Sequence coordinates are computed from a parsed Plasmid, but the note is a
 * user-authored YAML document. This adapter changes only the length and
 * sequence values, verified multipart records and managed feature scalars that moved. Root metadata,
 * feature qualifiers, comments, ordering, and lexical spelling elsewhere are
 * retained from the original source.
 */

import { isMap, isScalar, isSeq, parseDocument } from "./yaml-browser";
import {
  locatePlasmidBlock,
  patchFeaturesScalarFields,
  type FeatureScalarPatch,
  removeFeatureLine,
  sanitizeGenBankQualifiersInSource,
} from "./feature-yaml";
import type { Feature, Plasmid } from "./types";
import { remapSequenceAnchor, assertMultipartSequenceEditSource, type SequenceEditFeatureChange, type SequenceEditPreview } from "./sequence-edit";
import { parseMultipart, persistedMultipart } from "./multipart";

interface SourcePatch {
  start: number;
  end: number;
  text: string;
}

interface PairInfo {
  key: string;
  value: any;
}

/**
 * Apply a preview to the live markdown source without whole-body YAML
 * serialization. The preview's source-order feature mapping makes deletion
 * and remapping deterministic even when legacy feature rows have no ids.
 */
export function applySequenceEditToSource(
  source: string,
  preview: SequenceEditPreview,
): string {
  return applySequenceEditPreviewsToSource(source, [preview]);
}

/**
 * Persist a left-to-right sequence-edit plan with one source parse and one
 * patch pass. Each preview still comes from `previewSequenceEdit`, so feature
 * trimming and carryover semantics remain identical to a single edit.
 */
export function applySequenceEditPreviewsToSource(
  source: string,
  previews: readonly SequenceEditPreview[],
): string {
  if (previews.length === 0) return source;
  const finalPreview = previews[previews.length - 1];
  const featureChanges = composeFeatureChanges(previews);
  const withLength = updateOutputLengthLineInSource(
    applyPlasmidTransformToSource(source, finalPreview.nextPlasmid, featureChanges, previews),
    finalPreview.nextPlasmid.length,
  );
  return remapFrontmatterBookmarks(withLength, previews);
}

function composeFeatureChanges(
  previews: readonly SequenceEditPreview[],
): SequenceEditFeatureChange[] {
  const first = previews[0];
  const byOriginalIndex = new Map<number, SequenceEditFeatureChange>();
  let currentToOriginal: number[] = [];
  for (const change of first.featureChanges) {
    byOriginalIndex.set(change.originalIndex, { ...change });
    if (change.nextIndex !== null) currentToOriginal[change.nextIndex] = change.originalIndex;
  }

  for (const preview of previews.slice(1)) {
    const nextToOriginal: number[] = [];
    for (const change of preview.featureChanges) {
      const originalIndex = currentToOriginal[change.originalIndex];
      const previous = originalIndex === undefined ? undefined : byOriginalIndex.get(originalIndex);
      if (!previous) {
        throw new Error("Cannot safely compose sequence edits: feature mapping changed between previews.");
      }
      byOriginalIndex.set(originalIndex, {
        ...previous,
        nextIndex: change.nextIndex,
        nextFeature: change.nextFeature,
        changed: previous.changed || change.changed,
      });
      if (change.nextIndex !== null) nextToOriginal[change.nextIndex] = originalIndex;
    }
    currentToOriginal = nextToOriginal;
  }
  return [...byOriginalIndex.values()].sort((a, b) => a.originalIndex - b.originalIndex);
}

/**
 * Update only MolBio's generated `Output length` row. Ownership is the single
 * `- Output length: N bp` bullet in an unfenced `## Review` section that also
 * has the generated `Source`, `Operation`, and `Feature carryover` bullets.
 * All other prose and every fenced block are outside this field's ownership.
 */
export function updateOutputLengthLineInSource(source: string, length: number): string {
  if (!Number.isInteger(length) || length < 0) return source;
  const lines = markdownLines(source);
  let inFence: { marker: string; width: number } | null = null;
  let inReview = false;
  let reviewStart = -1;
  let reviewRows: Array<{ start: number; end: number; numberStart: number; numberEnd: number }> = [];
  let reviewHasSource = false;
  let reviewHasOperation = false;
  let reviewHasFeatureCarryover = false;
  const reviewSections: Array<{
    start: number;
    rows: typeof reviewRows;
    hasSource: boolean;
    hasOperation: boolean;
    hasFeatureCarryover: boolean;
  }> = [];

  const finishReview = (): void => {
    if (!inReview) return;
    reviewSections.push({
      start: reviewStart,
      rows: reviewRows,
      hasSource: reviewHasSource,
      hasOperation: reviewHasOperation,
      hasFeatureCarryover: reviewHasFeatureCarryover,
    });
    inReview = false;
    reviewStart = -1;
    reviewRows = [];
    reviewHasSource = false;
    reviewHasOperation = false;
    reviewHasFeatureCarryover = false;
  };

  for (const line of lines) {
    const fence = line.text.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (inFence) {
      if (fence && fence[1][0] === inFence.marker && fence[1].length >= inFence.width && /^[ \t]*$/.test(fence[2])) {
        inFence = null;
      }
      continue;
    }
    if (fence) {
      inFence = { marker: fence[1][0], width: fence[1].length };
      continue;
    }

    const heading = line.text.match(/^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/);
    if (heading) {
      const level = heading[1].length;
      if (inReview && level <= 2) finishReview();
      if (level === 2 && heading[2].trim() === "Review") {
        inReview = true;
        reviewStart = line.start;
        reviewRows = [];
        reviewHasSource = false;
        reviewHasOperation = false;
        reviewHasFeatureCarryover = false;
      }
      continue;
    }
    if (!inReview) continue;
    if (/^[ \t]*-[ \t]+Source:[^\r\n]+$/.test(line.text)) reviewHasSource = true;
    if (/^[ \t]*-[ \t]+Operation:[^\r\n]+$/.test(line.text)) reviewHasOperation = true;
    if (/^[ \t]*-[ \t]+Feature carryover:[ \t]*\d+ feature(?:s)?[ \t]*$/.test(line.text)) {
      reviewHasFeatureCarryover = true;
    }
    const output = line.text.match(/^([ \t]*-[ \t]+Output length:[ \t]*)([\d,]+)([ \t]+bp[ \t]*)$/);
    if (output) {
      const numberStart = line.start + output[1].length;
      reviewRows.push({ start: line.start, end: line.end, numberStart, numberEnd: numberStart + output[2].length });
    }
  }
  finishReview();

  const ownedSections = reviewSections.filter(({ start, rows, hasSource, hasOperation, hasFeatureCarryover }) => {
    if (start < 0 || rows.length !== 1) return false;
    return hasSource && hasOperation && hasFeatureCarryover;
  });
  if (ownedSections.length !== 1) return source;
  const row = ownedSections[0].rows[0];
  const text = length.toLocaleString();
  return source.slice(0, row.numberStart) + text + source.slice(row.numberEnd);
}

function markdownLines(source: string): Array<{ text: string; start: number; end: number }> {
  const lines: Array<{ text: string; start: number; end: number }> = [];
  let start = 0;
  while (start < source.length) {
    const newline = source.indexOf("\n", start);
    const rawEnd = newline < 0 ? source.length : newline;
    const end = rawEnd > start && source[rawEnd - 1] === "\r" ? rawEnd - 1 : rawEnd;
    lines.push({ text: source.slice(start, end), start, end });
    start = newline < 0 ? source.length : newline + 1;
  }
  return lines;
}

function remapFrontmatterBookmarks(source: string, previews: readonly SequenceEditPreview[]): string {
  const parsed = frontmatterBookmarkNodes(source);
  if (!parsed) return source;
  const { body, bodyStart, bodyEnd, bookmarks, length } = parsed;
  const patches: SourcePatch[] = [];
  // Follow only an existing length that agreed with the reviewed sequence.
  // Anchored/aliased fields stay untouched so no foreign value changes.
  if (length && Number(length.value) === previews[0].nextPlasmid.length - previews[0].delta
    && Number(length.value) !== previews[previews.length - 1].nextPlasmid.length) {
    const [start, end] = nodeRange(length, "frontmatter length");
    patches.push({ start, end, text: renderScalarValue(body.slice(start, end), length, String(previews[previews.length - 1].nextPlasmid.length)) });
  }
  for (const [index, item] of (isSeq(bookmarks) ? bookmarks.items : []).entries()) {
    if (!isMap(item)) continue;
    let positionNode: any = null;
    for (const pair of item.items ?? []) {
      if (!isScalar(pair?.key) || pair.key.value !== "pos") continue;
      if (positionNode !== null) throw new Error(`Cannot safely remap bookmark ${index + 1}: duplicate "pos" key.`);
      positionNode = pair.value;
    }
    if (!isScalar(positionNode) || typeof positionNode.value !== "number") continue;
    let nextPosition = positionNode.value;
    for (const preview of previews) nextPosition = remapSequenceAnchor(preview, nextPosition);
    if (!Number.isSafeInteger(nextPosition) || nextPosition === positionNode.value) continue;
    const [start, end] = nodeRange(positionNode, `frontmatter bookmark ${index + 1} position`);
    patches.push({ start, end, text: String(nextPosition) });
  }
  return applyBodyPatches(source, bodyStart, bodyEnd, patches);
}

/** Fingerprint the sequence-owned length and bookmark coordinates used by undo. */
export function sequenceEditAnchorsFingerprint(source: string): string {
  const parsed = frontmatterBookmarkNodes(source);
  if (!parsed) return "none";
  const values = (isSeq(parsed.bookmarks) ? parsed.bookmarks.items : []).map((item: any) => {
    if (!isMap(item)) return null;
    let pos: any = null;
    let name: any = null;
    for (const pair of item.items ?? []) {
      if (!isScalar(pair?.key)) continue;
      if (pair.key.value === "pos") pos = pair.value;
      if (pair.key.value === "name") name = pair.value;
    }
    return [isScalar(name) ? name.value : null, isScalar(pos) ? pos.value : null];
  });
  return JSON.stringify([parsed.length?.value, values]);
}

/** Restore length and bookmark coordinates from the corresponding side of a sequence edit. */
export function restoreSequenceEditAnchors(source: string, snapshotSource: string): string {
  const current = frontmatterBookmarkNodes(source);
  const target = frontmatterBookmarkNodes(snapshotSource);
  const currentSeq = current && isSeq(current.bookmarks) ? current.bookmarks : null;
  const targetSeq = target && isSeq(target.bookmarks) ? target.bookmarks : null;
  const patches: SourcePatch[] = [];
  if (current?.length && target?.length && current.length.value !== target.length.value) {
    const [start, end] = nodeRange(current.length, "frontmatter length");
    const [from, to] = nodeRange(target.length, "saved frontmatter length");
    patches.push({ start, end, text: target.body.slice(from, to) });
  }
  if (!currentSeq && !targetSeq) return current
    ? applyBodyPatches(source, current.bodyStart, current.bodyEnd, patches) : source;
  if (!current || !target || !currentSeq || !targetSeq || currentSeq.items.length !== targetSeq.items.length) {
    throw new Error("Cannot restore sequence bookmarks because the saved bookmark list changed.");
  }

  for (const [index, currentItem] of currentSeq.items.entries()) {
    const targetItem = targetSeq.items[index];
    if (!isMap(currentItem) || !isMap(targetItem)) {
      throw new Error(`Cannot restore sequence bookmark ${index + 1}: saved bookmark shape changed.`);
    }
    const currentFields = frontmatterBookmarkFields(currentItem);
    const targetFields = frontmatterBookmarkFields(targetItem);
    if (!isScalar(currentFields.name) || !isScalar(targetFields.name)
      || currentFields.name.value !== targetFields.name.value
      || !isScalar(currentFields.pos) || !isScalar(targetFields.pos)
      || typeof currentFields.pos.value !== "number"
      || typeof targetFields.pos.value !== "number") {
      throw new Error(`Cannot restore sequence bookmark ${index + 1}: saved bookmark identity changed.`);
    }
    if (currentFields.pos.value === targetFields.pos.value) continue;
    const [start, end] = nodeRange(currentFields.pos, `frontmatter bookmark ${index + 1} position`);
    const [targetStart, targetEnd] = nodeRange(targetFields.pos, `saved frontmatter bookmark ${index + 1} position`);
    patches.push({ start, end, text: target.body.slice(targetStart, targetEnd) });
  }
  return applyBodyPatches(source, current.bodyStart, current.bodyEnd, patches);
}

function frontmatterBookmarkNodes(source: string): {
  body: string;
  bodyStart: number;
  bodyEnd: number;
  bookmarks: any;
  length: any;
} | null {
  const fence = source.match(/^(\uFEFF?---[ \t]*\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/);
  if (!fence) return null;
  const body = fence[2];
  const bodyStart = fence[1].length;
  const document = parseDocument(body, {
    version: "1.2",
    keepSourceTokens: true,
    uniqueKeys: true,
    stringKeys: true,
    prettyErrors: true,
    logLevel: "silent",
  });
  if (document.errors.length > 0) {
    throw new Error(`Cannot safely inspect sequence bookmarks: ${document.errors.map((error) => error.message).join("; ")}`);
  }
  if (!isMap(document.contents)) return null;
  let bookmarks: any = null;
  let length: any = null;
  for (const pair of document.contents.items ?? []) {
    if (!isScalar(pair?.key)) continue;
    if (pair.key.value === "bookmarks") bookmarks = pair.value;
    if (pair.key.value === "length" && isScalar(pair.value) && !pair.value.anchor
      && pair.value.type === "PLAIN" && typeof pair.value.value === "number"
      && /^(?:0|[1-9]\d*)$/.test(pair.value.source)) length = pair.value;
  }
  return { body, bodyStart, bodyEnd: bodyStart + body.length, bookmarks, length };
}

function frontmatterBookmarkFields(item: any): { name: any; pos: any } {
  let name: any = null;
  let pos: any = null;
  for (const pair of item.items ?? []) {
    if (!isScalar(pair?.key)) continue;
    if (pair.key.value === "name") name = pair.value;
    if (pair.key.value === "pos") pos = pair.value;
  }
  return { name, pos };
}

/** Restore the optional prose length from a previously stored plasmid block. */
export function updateOutputLengthLineFromPlasmidBlock(source: string, blockSource: string): string {
  try {
    const { document } = parseSourceDocument(blockSource);
    if (!isMap(document.contents)) return source;
    let lengthNode: any = null;
    let sequenceNode: any = null;
    for (const pair of document.contents.items ?? []) {
      if (isScalar(pair?.key) && pair.key.value === "sequence") sequenceNode = pair.value;
      if (!isScalar(pair?.key) || pair.key.value !== "length") continue;
      if (lengthNode !== null) return source;
      lengthNode = pair.value;
    }
    if (!isScalar(lengthNode)) return source;
    const sequence = isScalar(sequenceNode) && typeof sequenceNode.value === "string"
      ? sequenceNode.value.replace(/[\s0-9]/g, "") : "";
    const length = sequence.length || Number(lengthNode.value);
    return Number.isInteger(length) && length >= 0
      ? updateOutputLengthLineInSource(source, length)
      : source;
  } catch {
    return source;
  }
}

/**
 * Rename the managed plasmid `name` scalar without reserializing its YAML.
 * Comments, unknown root fields, feature qualifiers, fence style, and prose
 * remain byte-for-byte unchanged. The existing name must be a unique scalar;
 * ambiguous or structurally unsupported source fails closed.
 */
export function patchPlasmidNameInSource(source: string, name: string): string {
  const loc = locatePlasmidBlock(source);
  const body = source.slice(loc.bodyStart, loc.bodyEnd);
  const { document } = parseSourceDocument(body);
  const root = document.contents;
  if (!isMap(root)) {
    throw new Error("Cannot rename plasmid: plasmid YAML root is not a mapping.");
  }

  let nameNode: any = null;
  for (const pair of root.items ?? []) {
    const key = isScalar(pair?.key) && typeof pair.key.value === "string"
      ? pair.key.value
      : null;
    if (key !== "name") continue;
    if (nameNode !== null) {
      throw new Error('Cannot safely rename plasmid: duplicate YAML root key "name".');
    }
    nameNode = pair?.value;
  }
  if (!isScalar(nameNode)) {
    throw new Error("Cannot safely rename plasmid: name must be a scalar YAML field.");
  }
  if (String(nameNode.value) === name) return source;

  const range = nodeRange(nameNode, "name");
  return applyBodyPatches(source, loc.bodyStart, loc.bodyEnd, [{
    start: range[0],
    end: range[1],
    text: renderStringScalarValue(nameNode, name),
  }]);
}

/**
 * Persist a transformed plasmid without reserializing the whole YAML body.
 * Only the managed root `length`/`sequence` scalars, engine-verified multipart
 * collection and explicitly supplied feature coordinate fields are changed. Unknown root keys, feature
 * qualifiers, comments, ordering, quoting, and surrounding Markdown remain
 * untouched. Unsupported YAML shapes fail closed before a source is returned.
 */
export function applyPlasmidTransformToSource(
  source: string,
  nextPlasmid: Plasmid,
  featureChanges: readonly SequenceEditFeatureChange[] = [],
  editPreviews: readonly SequenceEditPreview[] = [],
): string {
  const loc = locatePlasmidBlock(source);
  const body = source.slice(loc.bodyStart, loc.bodyEnd);
  const { document } = parseSourceDocument(body);
  const root = document.contents;
  if (!isMap(root)) {
    throw new Error("Cannot apply sequence edit: plasmid YAML root is not a mapping.");
  }
  if (root.has("multipart")) {
    const raw = document.toJS();
    if (raw.topology != null && typeof raw.topology !== "string") throw new Error(MULTIPART_TRANSFORM_REFUSAL);
    const topology = typeof raw.topology === "string" ? raw.topology.toLowerCase().trim() : "circular";
    if (topology !== "circular" && topology !== "linear") throw new Error(MULTIPART_TRANSFORM_REFUSAL);
    const original: Plasmid = {
      name: "", features: Array.isArray(raw.features) ? raw.features : [], length: Number(raw.length), topology,
      // Match the block parser's normalization of formatted DNA scalars.
      sequence: typeof raw.sequence === "string" ? raw.sequence.replace(/[\s0-9]/g, "").toUpperCase() : undefined,
    };
    original.multipart = parseMultipart(raw.multipart, original);
    if (editPreviews.length) {
      if (editPreviews[editPreviews.length - 1].nextPlasmid !== nextPlasmid) throw new Error(MULTIPART_TRANSFORM_REFUSAL);
      let previous = original;
      for (const preview of editPreviews) {
        assertMultipartSequenceEditSource(previous, preview.nextPlasmid);
        previous = preview.nextPlasmid;
      }
    } else {
      assertMultipartSequenceEditSource(original, nextPlasmid);
    }
  } else {
    assertNoMultipartTransform(nextPlasmid);
  }

  const pairs = new Map<string, PairInfo>();
  for (const pair of root.items ?? []) {
    const key = isScalar(pair?.key) && typeof pair.key.value === "string"
      ? pair.key.value
      : null;
    if (!key || !pair?.value) continue;
    if (pairs.has(key)) {
      throw new Error(`Cannot safely transform plasmid: duplicate YAML root key ${JSON.stringify(key)}.`);
    }
    pairs.set(key, { key, value: pair.value });
  }

  const lengthNode = pairs.get("length")?.value;
  const sequenceNode = pairs.get("sequence")?.value;
  if (!isScalar(lengthNode)) {
    throw new Error("Cannot safely transform plasmid: length must be a scalar YAML field.");
  }
  if (!nextPlasmid.sequence) {
    throw new Error("Cannot safely transform plasmid: resulting sequence is empty.");
  }

  const patches: SourcePatch[] = [];
  if (root.has("multipart")) {
    const range = nodeRange(pairs.get("multipart")?.value, "multipart");
    if (!nextPlasmid.multipart) throw new Error(MULTIPART_TRANSFORM_REFUSAL);
    parseMultipart(persistedMultipart(nextPlasmid.multipart), nextPlasmid);
    const trailingNewline = body.slice(range[0], range[1]).match(/\r?\n$/)?.[0] ?? "";
    patches.push({ start: range[0], end: range[1], text: JSON.stringify(persistedMultipart(nextPlasmid.multipart)) + trailingNewline });
  }
  if (nextPlasmid.length !== nextPlasmid.sequence.length) {
    throw new Error("Cannot safely transform plasmid: resulting length does not match sequence.");
  }
  if (nextPlasmid.length !== Number(lengthNode.value)) {
    const lengthRange = nodeRange(lengthNode, "length");
    patches.push({
      start: lengthRange[0],
      end: lengthRange[1],
      text: renderScalarValue(body.slice(lengthRange[0], lengthRange[1]), lengthNode, String(nextPlasmid.length)),
    });
  }

  if (sequenceNode === undefined) {
    patches.push(insertSequenceFieldPatch(body, nextPlasmid.sequence));
  } else {
    if (!isScalar(sequenceNode)) {
      throw new Error("Cannot safely transform plasmid: sequence must be a scalar YAML field.");
    }
    const sequenceRange = nodeRange(sequenceNode, "sequence");
    patches.push({
      start: sequenceRange[0],
      end: sequenceRange[1],
      text: renderSequenceValue(body.slice(sequenceRange[0], sequenceRange[1]), sequenceNode, nextPlasmid.sequence),
    });
  }

  const nextSource = applyBodyPatches(source, loc.bodyStart, loc.bodyEnd, patches);
  // applyFeatureChanges only patches or removes rows, so written row i came
  // from the i-th original row that was not removed. Rows whose placement and
  // bases are unchanged keep their coding claims exactly.
  const removed = new Set(featureChanges
    .filter((change) => change.changed && (change.nextFeature === null || change.nextIndex === null))
    .map((change) => change.originalIndex));
  const previousIndex = (index: number): number => {
    let seen = -1;
    for (let original = 0; ; original++) {
      if (!removed.has(original) && ++seen === index) return original;
    }
  };
  return sanitizeGenBankQualifiersInSource(applyFeatureChanges(nextSource, featureChanges), {
    previousSource: source, previousIndex,
  });
}

/** Build source-order feature changes for a cardinality-preserving transform. */
export function featureChangesForPlasmidTransform(
  originalFeatures: readonly Feature[],
  nextFeatures: readonly Feature[],
): SequenceEditFeatureChange[] {
  if (originalFeatures.length !== nextFeatures.length) {
    throw new Error("Cannot safely transform plasmid: feature count changed without source-order mapping.");
  }
  return originalFeatures.map((originalFeature, originalIndex) => {
    const nextFeature = nextFeatures[originalIndex];
    if (!nextFeature) {
      throw new Error(`Cannot safely transform plasmid: feature ${originalIndex} is missing after transformation.`);
    }
    return {
      originalIndex,
      originalFeature,
      nextIndex: originalIndex,
      nextFeature,
      changed:
        originalFeature.id !== nextFeature.id
        || originalFeature.start !== nextFeature.start
        || originalFeature.end !== nextFeature.end
        || originalFeature.strand !== nextFeature.strand
        || originalFeature.notes !== nextFeature.notes,
    };
  });
}

function parseSourceDocument(source: string): { document: any; parsedSource: string } {
  const options = {
    version: "1.2" as const,
    keepSourceTokens: true,
    prettyErrors: true,
    stringKeys: true,
    logLevel: "silent" as const,
  };
  const document = parseDocument(source, options);
  if (document.errors.length === 0) return { document, parsedSource: source };

  // YAML 1.2 reads a legacy bare strand glyph (`strand: -`) as a list
  // marker. The replacement is same-width, so every source range remains
  // valid while the original source is still used for every emitted splice.
  const parsedSource = source.replace(
    /(\bstrand[ \t]*:[ \t]*)([+-])(?=[ \t]*(?:[,}\r\n]|$))/g,
    (_match: string, prefix: string, glyph: string) => `${prefix}${glyph === "-" ? "0" : "1"}`,
  );
  if (parsedSource === source) {
    throw new Error(`Cannot apply sequence edit: YAML parse failed: ${document.errors.map((error: Error) => error.message).join("; ")}`);
  }
  const retry = parseDocument(parsedSource, options);
  if (retry.errors.length > 0) {
    throw new Error(`Cannot apply sequence edit: YAML parse failed: ${retry.errors.map((error: Error) => error.message).join("; ")}`);
  }
  return { document: retry, parsedSource };
}

function nodeRange(node: any, context: string): [number, number, number] {
  const range = node?.range;
  if (!Array.isArray(range) || range.length !== 3 || range.some((value: unknown) => typeof value !== "number")) {
    throw new Error(`Cannot apply sequence edit: YAML source range is unavailable for ${context}.`);
  }
  return range as [number, number, number];
}

function applyBodyPatches(source: string, bodyStart: number, bodyEnd: number, patches: SourcePatch[]): string {
  if (patches.length === 0) return source;
  const body = source.slice(bodyStart, bodyEnd);
  const sorted = [...patches].sort((a, b) => b.start - a.start || b.end - a.end);
  let previousStart = body.length + 1;
  for (const patch of sorted) {
    if (
      !Number.isInteger(patch.start)
      || !Number.isInteger(patch.end)
      || patch.start < 0
      || patch.end < patch.start
      || patch.end > body.length
      || patch.end > previousStart
    ) {
      throw new Error("Cannot apply sequence edit: overlapping or invalid YAML source ranges.");
    }
    previousStart = patch.start;
  }
  let nextBody = body;
  for (const patch of sorted) {
    nextBody = nextBody.slice(0, patch.start) + patch.text + nextBody.slice(patch.end);
  }
  return source.slice(0, bodyStart) + nextBody + source.slice(bodyEnd);
}

function renderScalarValue(raw: string, node: any, value: string): string {
  if (node.type === "QUOTE_DOUBLE") return JSON.stringify(value);
  if (node.type === "QUOTE_SINGLE") return `'${value.replace(/'/g, "''")}'`;
  // Numeric length fields are normally plain scalars. Keeping the original
  // quote style above avoids changing a user's intentional string spelling.
  return value;
}

function renderStringScalarValue(node: any, value: string): string {
  if (node.type === "QUOTE_SINGLE") return `'${value.replace(/'/g, "''")}'`;
  // JSON's double-quoted scalar syntax is valid YAML and prevents names such
  // as `true`, `0012`, or `a: b` from changing type or structure.
  return JSON.stringify(value);
}

function renderSequenceValue(raw: string, node: any, sequence: string): string {
  if (node.type !== "BLOCK_LITERAL" && node.type !== "BLOCK_FOLDED") {
    return renderScalarValue(raw, node, sequence);
  }

  const newline = raw.indexOf("\n");
  const header = newline < 0 ? raw : raw.slice(0, newline).replace(/\r$/, "");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const contentLines = newline < 0 ? [] : raw.slice(newline + 1).split(/\r?\n/);
  const firstDataLine = contentLines.find((line) => line.trim().length > 0);
  const indent = firstDataLine?.match(/^[ \t]*/)?.[0] ?? "  ";
  const width = Math.max(1, firstDataLine?.trim().length ?? 70);
  const chunks: string[] = [];
  for (let offset = 0; offset < sequence.length; offset += width) {
    chunks.push(indent + sequence.slice(offset, offset + width));
  }
  return header + eol + chunks.join(eol) + eol;
}

function insertSequenceFieldPatch(body: string, sequence: string): SourcePatch {
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const prefix = body.length === 0 || body.endsWith(eol) ? "" : eol;
  const lines: string[] = ["sequence: |"];
  for (let offset = 0; offset < sequence.length; offset += 70) {
    lines.push(`  ${sequence.slice(offset, offset + 70)}`);
  }
  return {
    start: body.length,
    end: body.length,
    text: prefix + lines.join(eol) + eol,
  };
}

function applyFeatureChanges(source: string, changes: readonly SequenceEditFeatureChange[]): string {
  if (changes.length === 0 || changes.every((change) => !change.changed)) return source;

  // Patch original row indices together, then remove rows from the end so
  // deleting a feature cannot retarget another pending removal.
  const updates: Array<{ yamlIndex: number; fields: FeatureScalarPatch }> = [];
  const removals: number[] = [];
  for (const change of [...changes].sort((a, b) => b.originalIndex - a.originalIndex)) {
    if (!change.changed) continue;
    const currentIndex = change.originalIndex;
    if (change.nextFeature === null || change.nextIndex === null) {
      removals.push(currentIndex);
      continue;
    }
    const fields: FeatureScalarPatch = {};
    if (change.nextFeature.id !== change.originalFeature.id && change.nextFeature.id !== undefined) {
      fields.id = change.nextFeature.id;
    }
    if (change.nextFeature.start !== change.originalFeature.start) {
      fields.start = change.nextFeature.start;
    }
    if (change.nextFeature.end !== change.originalFeature.end) {
      fields.end = change.nextFeature.end;
    }
    if (change.nextFeature.strand !== change.originalFeature.strand) {
      fields.strand = change.nextFeature.strand;
    }
    if (change.nextFeature.notes !== change.originalFeature.notes && change.nextFeature.notes !== undefined) {
      fields.notes = change.nextFeature.notes;
    }
    if (change.nextFeature.codingSourceLength !== undefined && change.nextFeature.codingSourceLength !== change.originalFeature.codingSourceLength) {
      fields.codingSourceLength = change.nextFeature.codingSourceLength;
    }
    updates.push({ yamlIndex: currentIndex, fields });
  }
  let next = patchFeaturesScalarFields(source, updates);
  for (const index of removals) next = removeFeatureLine(next, index);
  return next;
}
