import { assertNoMultipartProjections } from "./multipart-guard";
import { persistedMultipart } from "./multipart";
/**
 * feature-yaml.ts — Pure string-level edits against the `features:` list
 * inside a ` ```plasmid ` markdown code block.
 *
 * These helpers have no imports from `obsidian`, so they can be unit-tested in
 * plain Node and reused by any tool that writes back to a plasmid note. YAML
 * feature mutations use the small `yaml` AST only for validation and source
 * ranges; the modal calls them via `app.vault.process()`.
 *
 * The public locator remains a lightweight line/range view for callers that
 * need feature indices. Mutations parse the block with `yaml` and splice only
 * the affected AST ranges, never stringifying the whole document.
 * Pair-local edits also work inside flow-style feature sequences; structural
 * insertion/removal of their items still fails closed rather than rewriting
 * the sequence separators.
 *
 * ### Edit semantics
 *
 * - **insert**: append a new feature line at the end of the list. If the
 *   `features:` key is absent, create one at the end of the block body.
 * - **replace(yamlIndex, line)**: overwrite the Nth feature's line content,
 *   keeping the trailing `\n` intact.
 * - **remove(yamlIndex)**: delete the Nth feature's line and its trailing
 *   `\n` so no blank line is left behind.
 *
 * Throws on malformed input (no `` ``` ``plasmid block, no closing fence,
 * index out of range). Callers should wrap in try/catch and surface an
 * Obsidian Notice.
 */

import type { CST, Document, ParsedNode, YAMLMap, YAMLSeq } from "yaml";
import { parseDocument, isAlias, isMap, isScalar, isSeq } from "./yaml-browser";
import {
  ensurePlasmidFeatureIds,
  repairDuplicateFeatureIdsWithReport,
  type FeatureIdRepair,
} from "./identity";
import { canonicalType, normalizeFeatureColor } from "./colors";
import { normalizeFeatureShape } from "./feature-shapes";
import { normalizeFeatureSource, parseStrand, type Feature, type Plasmid, type FeatureShape } from "./types";
import { genBankCodingPlacementUnchanged, genBankClaimRequiresRecheck, sanitizeRetainedGenBankTranslation, sanitizeRetainedGenBankTranslations } from "./genbank-qualifiers";
import { markdownBodyLines } from "../util/markdown-body-lines";

/** Stable error category for callers that need to fail closed on a mutation. */
export type FeatureYamlMutationErrorCode =
  | "NO_BLOCK"
  | "PARSE_ERROR"
  | "INVALID_FEATURE_LINE"
  | "INDEX_OUT_OF_BOUNDS"
  | "UNSUPPORTED_SHAPE";

/**
 * Raised when a feature mutation cannot be proven to preserve the surrounding
 * YAML source.  Mutations deliberately do not fall back to a whole-document
 * stringify: an unrecognised shape is safer to leave untouched than to
 * rewrite with a formatter.
 */
export class FeatureYamlMutationError extends Error {
  readonly code: FeatureYamlMutationErrorCode;

  constructor(message: string, code: FeatureYamlMutationErrorCode = "UNSUPPORTED_SHAPE") {
    super(message);
    this.name = "FeatureYamlMutationError";
    this.code = code;
  }
}

interface FeatureLineRange {
  /** Absolute offset in source: first char of the line (after the previous \n). */
  start: number;
  /** Absolute offset in source: position of the trailing \n of the line. */
  end: number;
  /** True only for a canonical one-line flow mapping safe to replace/remove. */
  safeToMutate: boolean;
}

interface PlasmidBlockLocation {
  /** Number of fence markers in the opening fence. */
  openingFenceLength: number;
  /** Number of fence markers in the closing fence. */
  closingFenceLength: number;
  /** Absolute offset of the first char after the opening ```plasmid fence. */
  bodyStart: number;
  /** Absolute offset of the first char of the closing ``` fence. */
  bodyEnd: number;
  /**
   * Absolute offset just after the "features:\n" key line, i.e. where the
   * first feature entry begins. `null` if no `features:` key exists yet.
   */
  featuresKeyEndAbs: number | null;
  /** Range of a single-line empty list (`features: []`), if present. */
  emptyInlineFeaturesRange?: FeatureLineRange | null;
  /** One entry per existing feature line, in source order (== YAML index). */
  featureLines: FeatureLineRange[];
}

/** Bound the Properties probe before the first opening Markdown fence. */
export function plasmidPropertiesBoundary(source: string): { start: number; end: number; closedEnd?: number } | null {
  const opening = /^\uFEFF?---[ \t]*\r?\n/.exec(source);
  if (!opening) return null;
  const start = opening[0].length;
  const rest = source.slice(start);
  const closing = /^---[ \t]*(?:\r?\n|$)/m.exec(rest);
  const fence = /^( {0,3})(?:`{3,}(?!`)[^`\r\n]*|~{3,}[^\r\n]*)\r?$/m.exec(rest);
  if (closing) {
    const end = start + closing.index;
    const closedEnd = end + closing[0].length;
    if (!fence || closing.index < fence.index) return { start, end, closedEnd };
    // An indented fence can also be literal text in a YAML scalar.
    if (fence[1]) {
      const document = parseDocument(rest.slice(0, closing.index), { logLevel: "silent" });
      if (isMap(document.contents) && !document.errors.length) return { start, end, closedEnd };
    }
  }
  return { start, end: fence ? start + fence.index : source.length };
}

export interface PlasmidBlockRange {
  openLine: number;
  closeLine: number;
  start: number;
  end: number;
  bodyStart: number;
  bodyEnd: number;
  openingFenceLength: number;
  closingFenceLength: number;
}

/** Locate complete, top-level maps without mistaking examples for live blocks. */
export function* plasmidBlockRanges(source: string): Generator<PlasmidBlockRange, void> {
  if (!/[`~]{3,}[ \t]*plasmid\b/.test(source)) return;
  const lines = markdownBodyLines(source, { frontmatterEnd: plasmidPropertiesBoundary(source)?.closedEnd ?? 0 });
  let opening: { marker: string; index: number } | undefined;
  let inComment = false;
  for (const [index, line] of lines.entries()) {
    if (line.contained || line.block === "frontmatter") continue;
    if (line.block === "markdown" && /^ {0,3}%%[ \t]*$/.test(line.content)) {
      inComment = !inComment;
      continue;
    }
    if (inComment || line.block !== "code") continue;
    if (line.fenceStart !== undefined) {
      const marker = /^(`{3,}|~{3,})/.exec(line.content)?.[1];
      opening = marker && /^plasmid(?:[ \t]|$)/.test(line.fenceStart) ? { marker, index } : undefined;
      continue;
    }
    if (!opening) continue;
    const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line.content)?.[1];
    if (!closing?.startsWith(opening.marker)) continue;
    const first = lines[opening.index];
    yield {
      openLine: opening.index, closeLine: index, start: first.start, end: line.end,
      bodyStart: first.end, bodyEnd: line.start,
      openingFenceLength: opening.marker.length, closingFenceLength: closing.length,
    };
    opening = undefined;
  }
}

/**
 * Walk a markdown source string and locate the first ` ```plasmid ` block's
 * features list. Throws if no plasmid block is found. Returns an empty
 * `featureLines` array if the block exists but has no `features:` key yet.
 *
 * Exported for tests; internal callers should use the insert/replace/remove
 * helpers below.
 */
export function locatePlasmidBlock(source: string): PlasmidBlockLocation {
  const range = plasmidBlockRanges(source).next().value;
  if (!range) {
    if (/^(?:`{3,}|~{3,})plasmid(?:[ \t]|\r?$)/m.test(source)) throw new Error("Plasmid block has no closing fence.");
    throw new Error("No ```plasmid block or ~~~plasmid block found in this note.");
  }
  const { bodyStart, bodyEnd, openingFenceLength, closingFenceLength } = range;
  const body = source.slice(bodyStart, bodyEnd);

  // Find the `features:` key line. Accept both a bare "features:" list header
  // and the single-line empty-list form "features: []". Note: we use `[ \t]*`
  // instead of `\s*` around the
  // colon because `\s` includes `\n`, and a greedy `\s*$` would eat the
  // trailing newline and shift the computed end position off by one.
  // `$` in multiline mode stops immediately before `\n`, which leaves the
  // `\r` of a CRLF line unmatched.  Keep the whitespace grammar narrow (do
  // not use `\s`, which can consume the next line) but explicitly accept the
  // optional carriage return.
  const featuresKeyMatch = body.match(/^features[ \t]*:[ \t]*(\[[ \t]*\])?[ \t]*\r?$/m);
  if (!featuresKeyMatch || featuresKeyMatch.index === undefined) {
    return {
      openingFenceLength,
      closingFenceLength,
      bodyStart,
      bodyEnd,
      featuresKeyEndAbs: null,
      emptyInlineFeaturesRange: null,
      featureLines: [],
    };
  }

  // Position just after "features:\n" — the \n terminating the key line.
  const featuresKeyEndAbs =
    bodyStart + featuresKeyMatch.index + featuresKeyMatch[0].length + 1;
  const featuresKeyLineEnd = featuresKeyMatch[0].endsWith("\r")
    ? featuresKeyMatch[0].length - 1
    : featuresKeyMatch[0].length;
  const emptyInlineFeaturesRange = featuresKeyMatch[1]
      ? {
        start: bodyStart + featuresKeyMatch.index,
        end: bodyStart + featuresKeyMatch.index + featuresKeyLineEnd,
        safeToMutate: false,
      }
    : null;

  if (emptyInlineFeaturesRange) {
    return {
      openingFenceLength,
      closingFenceLength,
      bodyStart,
      bodyEnd,
      featuresKeyEndAbs,
      emptyInlineFeaturesRange,
      featureLines: [],
    };
  }

  // Walk lines starting at featuresKeyEndAbs. Direct children of `features:`
  // all share one indentation depth. Dashes deeper than that belong to nested
  // qualifier lists and must never be mistaken for sibling features.
  const featureLines: FeatureLineRange[] = [];
  let cursor = featuresKeyEndAbs;

  let listIndent: number | null = null;
  let probe = cursor;
  while (probe < bodyEnd) {
    let nl = source.indexOf("\n", probe);
    if (nl === -1 || nl > bodyEnd) nl = bodyEnd;
    const line = source.slice(probe, nl);
    if (line.trim() === "" || /^\s*#/.test(line)) {
      probe = nl + 1;
      continue;
    }
    const item = /^([ \t]+)-(?=\s|$)/.exec(line);
    if (!item) break;
    listIndent = item[1].length;
    break;
  }

  if (listIndent == null) {
    return {
      openingFenceLength,
      closingFenceLength,
      bodyStart,
      bodyEnd,
      featuresKeyEndAbs,
      emptyInlineFeaturesRange,
      featureLines,
    };
  }

  while (cursor < bodyEnd) {
    let nl = source.indexOf("\n", cursor);
    if (nl === -1 || nl > bodyEnd) nl = bodyEnd;
    const line = source.slice(cursor, nl);

    // Comments and blank lines between list entries are preserved verbatim.
    if (line.trim() === "" || /^\s*#/.test(line)) {
      cursor = nl + 1;
      continue;
    }

    const item = /^([ \t]+)-(?=\s|$)/.exec(line);
    if (item && item[1].length === listIndent) {
      const entryStart = cursor;
      cursor = nl + 1;
      let entryEnd = nl;

      while (cursor < bodyEnd) {
        let nextNl = source.indexOf("\n", cursor);
        if (nextNl === -1 || nextNl > bodyEnd) nextNl = bodyEnd;
        const nextLine = source.slice(cursor, nextNl);
        const nextItem = /^([ \t]+)-(?=\s|$)/.exec(nextLine);
        if (nextItem && nextItem[1].length === listIndent) break;
        const nextIndent = /^([ \t]*)/.exec(nextLine)?.[1].length ?? 0;
        if (
          nextLine.trim() !== ""
          && !/^\s*#/.test(nextLine)
          && nextIndent <= listIndent
        ) break;
        entryEnd = nextNl;
        cursor = nextNl + 1;
      }

      const entryText = source.slice(entryStart, entryEnd);
      featureLines.push({
        start: entryStart,
        end: entryEnd,
        safeToMutate: !entryText.includes("\n") && /^\s+-\s+\{.*\}\s*$/.test(entryText),
      });
      continue;
    }
    break;
  }

  return {
    openingFenceLength,
    closingFenceLength,
    bodyStart,
    bodyEnd,
    featuresKeyEndAbs,
    emptyInlineFeaturesRange,
    featureLines,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Source-preserving feature mutations
// ────────────────────────────────────────────────────────────────────────────

/** Keys owned by FeatureLineFields. Unknown keys are never removed. */
const MANAGED_FEATURE_KEYS = new Set([
  "id",
  "name",
  "start",
  "end",
  "strand",
  "type",
  "color",
  "shape",
  "uniprot",
  "source",
  "provenance",
  "notes",
]);

interface SourcePatch {
  start: number;
  end: number;
  text: string;
}

interface IncomingFeatureField {
  value?: unknown;
  keyText: string;
  valueText: string;
}

interface IncomingFeature {
  fields: Map<string, IncomingFeatureField>;
}

type ParsedPair = YAMLMap.Parsed["items"][number];

interface MutationContext {
  loc: PlasmidBlockLocation;
  body: string;
  root: YAMLMap.Parsed;
  document: Document.Parsed;
  featuresPair: ParsedPair | null;
  features: YAMLSeq.Parsed | null;
}

interface MapPairInfo {
  pair: ParsedPair;
  key: string;
  keyText: string;
}

function mutationError(
  message: string,
  code: FeatureYamlMutationErrorCode = "UNSUPPORTED_SHAPE",
): FeatureYamlMutationError {
  return new FeatureYamlMutationError(message, code);
}

/**
 * A small compatibility shim for legacy notes that use a bare `strand: -` or
 * `strand: +`. YAML treats the former as a sequence indicator. Replacing the
 * glyph with a same-width scalar only for parsing keeps all source offsets
 * valid; source text is always sliced from the original input.
 */
export function yamlParseSource(source: string): string {
  return source.replace(
    /(\bstrand[ \t]*:[ \t]*)([+-])(?=[ \t]*(?:[,}\r\n]|$))/g,
    (_match, prefix: string, glyph: string) => `${prefix}${glyph === "-" ? "0" : "1"}`,
  );
}

function parseYamlOrThrow(source: string, context: string): { document: Document.Parsed; parsedSource: string } {
  let parsedSource = source;
  let document: Document.Parsed;
  try {
    document = parseDocument(parsedSource, {
      version: "1.2",
      keepSourceTokens: true,
      prettyErrors: true,
      stringKeys: true,
      logLevel: "silent",
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw mutationError(`YAML parse error while ${context}: ${detail}`, "PARSE_ERROR");
  }

  if (document.errors.length > 0) {
    const detail = document.errors.map((error: Error) => error.message).join("; ");
    const retrySource = yamlParseSource(source);
    if (retrySource !== source) {
      try {
        const retry = parseDocument(retrySource, {
          version: "1.2",
          keepSourceTokens: true,
          prettyErrors: true,
          stringKeys: true,
          logLevel: "silent",
        });
        if (retry.errors.length === 0) {
          return { document: retry, parsedSource: retrySource };
        }
      } catch {
        // Fall through to the original, more useful parser diagnostics.
      }
    }
    throw mutationError(`YAML parse error while ${context}: ${detail}`, "PARSE_ERROR");
  }

  return { document, parsedSource };
}

function nodeRange(node: { range?: [number, number, number] | null } | null | undefined, context: string): [number, number, number] {
  const range = node?.range;
  if (!Array.isArray(range) || range.length !== 3 || range.some((value: unknown) => typeof value !== "number")) {
    throw mutationError(`Cannot safely change ${context}: YAML source range is unavailable.`);
  }
  return range;
}

function scalarKey(node: unknown): string | null {
  return isScalar(node) && typeof node.value === "string" ? node.value : null;
}

function mapPairs(map: ParsedNode | null | undefined, context: string): MapPairInfo[] {
  if (!isMap(map) || !Array.isArray(map.items)) {
    throw mutationError(`Cannot safely change ${context}: expected a YAML mapping.`);
  }
  const result: MapPairInfo[] = [];
  const seen = new Set<string>();
  for (const pair of map.items) {
    const key = scalarKey(pair?.key);
    if (key === null || !pair?.key || !pair?.value) {
      throw mutationError(`Cannot safely change ${context}: field names and values must be plain single values.`);
    }
    if (seen.has(key)) {
      throw mutationError(`Cannot safely change ${context}: duplicate key ${JSON.stringify(key)}.`);
    }
    seen.add(key);
    result.push({ pair, key, keyText: "" });
  }
  return result;
}

function lineEnd(source: string, start: number): { end: number; newlineEnd: number } {
  const newline = source.indexOf("\n", start);
  if (newline < 0) return { end: source.length, newlineEnd: source.length };
  return {
    end: newline > start && source[newline - 1] === "\r" ? newline - 1 : newline,
    newlineEnd: newline + 1,
  };
}

function detectEol(source: string): "\n" | "\r\n" {
  return source.includes("\r\n") ? "\r\n" : "\n";
}

// The walker also visits pairs and scalar payloads. Only collections expose
// items, and only pairs expose a key. Scalar content remains untrusted.
type AnchorNode = {
  anchor?: unknown;
  items?: AnchorNode[];
  key?: unknown;
  value?: unknown;
};

/** Walk children without following aliases or source tokens. */
function yamlNodes(value: unknown): unknown[] {
  if (!value || typeof value !== "object") return [];
  const node: AnchorNode = value;
  return [node, ...(node.items ?? []).flatMap(yamlNodes),
    ...yamlNodes(node.key), ...yamlNodes(node.value)];
}

function assertUnanchored(value: unknown, context: string, root?: unknown): void {
  if (!value || typeof value !== "object") return;
  const node: AnchorNode = value;
  if (typeof node?.anchor === "string" && node.anchor.length > 0
    && (!root || yamlNodes(root).some(candidate => isAlias(candidate) && candidate.source === node.anchor))) {
    throw mutationError(
      `Cannot safely change ${context}: this YAML uses anchors or aliases (& or *) that other fields depend on, so edit the note directly.`,
    );
  }
}

/**
 * Check every node which a structural deletion would remove.  Checking only
 * the top-level map is insufficient for inputs such as
 * `- { name: &label old }`: an alias outside the feature can legally point at
 * the anchored child even though the feature map itself has no anchor.
 *
 * YAML AST nodes do not expose a common public child iterator, so walk the
 * small set of node shapes used by `yaml` (maps, pairs, sequences and scalar
 * values) defensively.  Alias nodes contain only a name and are deliberately
 * not followed; resolving them here would re-enter an anchored node that is
 * already represented elsewhere in the document.
 */
function assertNoAnchoredDescendant(value: unknown, context: string, root?: unknown, seen = new Set<object>()): void {
  if (!value || typeof value !== "object" || seen.has(value)) return;
  const node: AnchorNode = value;
  seen.add(node);
  assertUnanchored(node, context, root);
  if (Array.isArray(node.items)) {
    for (const item of node.items) {
      assertNoAnchoredDescendant(item, context, root, seen);
      if (item && typeof item === "object" && item.key) {
        assertNoAnchoredDescendant(item.key, `${context} key`, root, seen);
      }
      if (item && typeof item === "object" && item.value) {
        assertNoAnchoredDescendant(item.value, `${context} value`, root, seen);
      }
    }
  }
  // Pair nodes do not have `items`, but their key/value are still mutable
  // descendants when the pair itself is deleted.
  if (node.key) assertNoAnchoredDescendant(node.key, `${context} key`, root, seen);
  if (node.value) assertNoAnchoredDescendant(node.value, `${context} value`, root, seen);
}

/**
 * YAML 1.2 permits duplicate anchor declarations syntactically, but alias
 * resolution then depends on parser-specific shadowing rules.  A source
 * preserving edit must not make that ambiguity part of a new persisted note,
 * so reject it before applying any patch (and again on the candidate).
 */
function assertUniqueAnchors(value: unknown, context: string, seen = new Set<object>(), anchors = new Map<string, object>()): void {
  if (!value || typeof value !== "object" || seen.has(value)) return;
  const node: AnchorNode = value;
  seen.add(node);
  if (typeof node.anchor === "string" && node.anchor.length > 0) {
    const previous = anchors.get(node.anchor);
    if (previous && previous !== node) {
      throw mutationError(
        `Cannot safely change ${context}: duplicate YAML anchor ${JSON.stringify(node.anchor)} is ambiguous.`,
      );
    }
    anchors.set(node.anchor, node);
  }
  if (Array.isArray(node.items)) {
    for (const item of node.items) {
      assertUniqueAnchors(item, context, seen, anchors);
      if (item && typeof item === "object" && item.key) {
        assertUniqueAnchors(item.key, `${context} key`, seen, anchors);
      }
      if (item && typeof item === "object" && item.value) {
        assertUniqueAnchors(item.value, `${context} value`, seen, anchors);
      }
    }
  }
  if (node.key) assertUniqueAnchors(node.key, `${context} key`, seen, anchors);
  if (node.value) assertUniqueAnchors(node.value, `${context} value`, seen, anchors);
}

function assertFeatureSequenceMutationSafe(sequence: YAMLSeq.Parsed | null, operation: string, root?: unknown): void {
  if (!sequence) return;
  assertUnanchored(sequence, `features sequence during ${operation}`, root);
  if (isSeq(sequence) && sequence.srcToken?.type === "flow-collection" && sequence.items.length > 0) {
    throw mutationError(
      `Cannot ${operation} a non-empty inline (flow-style) features list without reformatting it; write the features as a multi-line YAML list or edit the note directly.`,
    );
  }
}

const MAX_MUTATION_ALIAS_COUNT = 1000;

function validateMutationResult(source: string): void {
  let loc: PlasmidBlockLocation;
  try {
    loc = locatePlasmidBlock(source);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw mutationError(`Mutation result no longer contains a valid plasmid block: ${detail}`, "PARSE_ERROR");
  }
  const body = source.slice(loc.bodyStart, loc.bodyEnd);
  const { document } = parseYamlOrThrow(body, "validating the mutation result");
  assertUniqueAnchors(document.contents, "the mutation result");
  try {
    document.toJS({ maxAliasCount: MAX_MUTATION_ALIAS_COUNT });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw mutationError(`Mutation result has unresolved or excessive YAML aliases: ${detail}`, "PARSE_ERROR");
  }
}

function coalesceDeletionPatches(patches: SourcePatch[]): SourcePatch[] {
  const ordered = [...patches]
    .filter((patch) => patch.text === "")
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: SourcePatch[] = [];
  for (const patch of ordered) {
    const previous = merged[merged.length - 1];
    if (previous && patch.start <= previous.end) {
      previous.end = Math.max(previous.end, patch.end);
    } else {
      merged.push({ ...patch });
    }
  }
  const nonDeletions = patches.filter((patch) => patch.text !== "");
  return [...merged, ...nonDeletions];
}

function applyPatches(source: string, patches: SourcePatch[]): string {
  if (patches.length === 0) return source;
  // Adjacent deletions may share a boundary. Value replacements and
  // insertions must still fail closed on overlap.
  const sorted = coalesceDeletionPatches(patches)
    .sort((a, b) => b.start - a.start || b.end - a.end);
  let previousStart = source.length + 1;
  for (const patch of sorted) {
    if (
      !Number.isInteger(patch.start)
      || !Number.isInteger(patch.end)
      || patch.start < 0
      || patch.end < patch.start
      || patch.end > source.length
      || patch.end > previousStart
    ) {
      throw mutationError("Cannot safely change YAML: overlapping or invalid source ranges.");
    }
    previousStart = patch.start;
  }
  let result = source;
  for (const patch of sorted) {
    result = result.slice(0, patch.start) + patch.text + result.slice(patch.end);
  }
  return result;
}

function applyBodyPatches(source: string, loc: PlasmidBlockLocation, patches: SourcePatch[]): string {
  const body = source.slice(loc.bodyStart, loc.bodyEnd);
  const updatedBody = applyPatches(body, patches);
  return source.slice(0, loc.bodyStart) + updatedBody + source.slice(loc.bodyEnd);
}

function applyMutation(source: string, loc: PlasmidBlockLocation, patches: SourcePatch[]): string {
  const candidate = applyBodyPatches(source, loc, patches);
  validateMutationResult(candidate);
  return candidate;
}

function getMutationContext(source: string): MutationContext {
  let loc: PlasmidBlockLocation;
  try {
    loc = locatePlasmidBlock(source);
  } catch (error) {
    if (error instanceof FeatureYamlMutationError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw mutationError(detail, "NO_BLOCK");
  }
  const body = source.slice(loc.bodyStart, loc.bodyEnd);
  const { document } = parseYamlOrThrow(body, "reading the plasmid block");
  const root = document.contents;
  if (!isMap(root)) {
    throw mutationError("Cannot safely change the plasmid block: its YAML root is not a mapping.");
  }
  assertUniqueAnchors(root, "the plasmid block");
  const featuresPair = root.items.find((pair) => scalarKey(pair?.key) === "features") ?? null;
  const rawFeatures = featuresPair?.value ?? null;
  // `yaml` represents a bare `features:` as a null Scalar node rather than
  // JavaScript null. Treat that as an empty list header for insertion.
  const features = isScalar(rawFeatures) && rawFeatures.value === null ? null : rawFeatures;
  if (features !== null && !isSeq(features)) {
    throw mutationError("Cannot safely change features: expected a YAML sequence.");
  }
  return { loc, body, root, document, featuresPair, features };
}

function parseIncomingFeatureLine(featureLine: string): IncomingFeature {
  const stripped = featureLine.replace(/(?:\r\n|\n|\r)+$/, "");
  if (stripped.trim() === "") {
    throw mutationError("Feature line must contain one YAML sequence item.", "INVALID_FEATURE_LINE");
  }
  const wrapper = `features:\n${stripped}\n`;
  let document: Document.Parsed;
  try {
    ({ document } = parseYamlOrThrow(wrapper, "reading the replacement feature"));
  } catch (error) {
    // The source note and the incoming replacement have different error
    // contracts.  A malformed replacement is caller input, not a corruption
    // report for the existing note, so keep all such failures in the stable
    // INVALID_FEATURE_LINE category.
    if (error instanceof FeatureYamlMutationError && error.code === "PARSE_ERROR") {
      throw mutationError(`Invalid replacement feature YAML: ${error.message}`, "INVALID_FEATURE_LINE");
    }
    throw error;
  }
  const root = document.contents;
  const pair = isMap(root)
    ? root.items.find((candidate) => scalarKey(candidate?.key) === "features")
    : undefined;
  const sequence = pair?.value;
  if (!isSeq(sequence) || sequence.items.length !== 1 || !isMap(sequence.items[0])) {
    throw mutationError(
      "Replacement feature must be exactly one YAML mapping sequence item.",
      "INVALID_FEATURE_LINE",
    );
  }
  const item = sequence.items[0];
  try {
    assertUniqueAnchors(item, "the replacement feature");
  } catch (error) {
    if (error instanceof FeatureYamlMutationError) {
      throw mutationError(`Invalid replacement feature YAML: ${error.message}`, "INVALID_FEATURE_LINE");
    }
    throw error;
  }
  const fields = new Map<string, IncomingFeatureField>();
  for (const candidate of item.items) {
    const key = scalarKey(candidate?.key);
    if (key === null || !candidate?.value || !isScalar(candidate.value)) {
      throw mutationError(
        `Replacement feature field ${JSON.stringify(key ?? "?")} must be a scalar.`,
        "INVALID_FEATURE_LINE",
      );
    }
    if (fields.has(key)) {
      throw mutationError(`Replacement feature repeats key ${JSON.stringify(key)}.`, "INVALID_FEATURE_LINE");
    }
    const keyRange = nodeRange(candidate.key, `replacement key ${JSON.stringify(key)}`);
    const valueRange = nodeRange(candidate.value, `replacement value ${JSON.stringify(key)}`);
    fields.set(key, {
      // Always slice the original line. `parseYamlOrThrow` may use a same-
      // width surrogate for legacy bare strand glyphs, but the caller's
      // lexical spelling should be retained in the splice.
      value: candidate.value.value,
      keyText: wrapper.slice(keyRange[0], keyRange[1]),
      valueText: wrapper.slice(valueRange[0], valueRange[1]),
    });
  }
  for (const required of ["name", "start", "end", "strand", "type"]) {
    if (!fields.has(required)) {
      throw mutationError(
        `Replacement feature is missing required key ${JSON.stringify(required)}.`,
        "INVALID_FEATURE_LINE",
      );
    }
  }
  return { fields };
}

function mapPairInfos(map: YAMLMap.Parsed, body: string, context: string): MapPairInfo[] {
  const pairs = mapPairs(map, context);
  return pairs.map((info) => {
    const keyRange = nodeRange(info.pair.key, `${context} key ${JSON.stringify(info.key)}`);
    return { ...info, keyText: body.slice(keyRange[0], keyRange[1]) };
  });
}

function mapPairByKey(map: YAMLMap.Parsed, body: string, context: string): Map<string, MapPairInfo> {
  return new Map(mapPairInfos(map, body, context).map((info) => [info.key, info]));
}

function featureLineParts(featureLine: string): { prefix: string; content: string; eol: string } {
  const eol = featureLine.includes("\r\n") ? "\r\n" : "\n";
  const lines = featureLine.split(/\r?\n/);
  const firstLine = lines[0];
  if (lines.slice(1).some((line) => line.trim() !== "")) {
    throw mutationError(
      "Inserted feature must fit on one YAML sequence-item line.",
      "INVALID_FEATURE_LINE",
    );
  }
  const marker = /^([ \t]*)-(?=\s|$)/.exec(firstLine);
  if (!marker) {
    throw mutationError(
      "Replacement feature must begin with one YAML sequence marker.",
      "INVALID_FEATURE_LINE",
    );
  }
  return { prefix: marker[1], content: firstLine.slice(marker[1].length), eol };
}

function sequenceItemPrefix(body: string, sequence: YAMLSeq.Parsed): string {
  const token = sequence?.srcToken?.items?.[0]?.start?.find((entry) => entry?.type === "seq-item-ind");
  if (token && typeof token.offset === "number") {
    const start = body.lastIndexOf("\n", token.offset - 1) + 1;
    return body.slice(start, token.offset);
  }
  const range = nodeRange(sequence, "features sequence");
  const start = body.lastIndexOf("\n", range[0] - 1) + 1;
  const linePrefix = /^[ \t]*/.exec(body.slice(start, range[0]))?.[0] ?? "";
  return linePrefix + "  ";
}

function featureLineForSequence(body: string, sequence: YAMLSeq.Parsed, featureLine: string, eol: string): string {
  const parts = featureLineParts(featureLine);
  const prefix = sequenceItemPrefix(body, sequence);
  const normalized = parts.content.replace(/\r?\n/g, eol);
  return prefix + normalized;
}

function featureKeyIndent(body: string, pair: ParsedPair): string {
  const range = nodeRange(pair.key, "features key");
  const start = body.lastIndexOf("\n", range[0] - 1) + 1;
  return /^[ \t]*/.exec(body.slice(start, range[0]))?.[0] ?? "";
}

function flowEndOffset(map: YAMLMap.Parsed, context: string): number {
  const end = map.srcToken?.type === "flow-collection"
    ? map.srcToken.end?.find(token => token.type === "flow-map-end")
    : undefined;
  if (!end || typeof end.offset !== "number") {
    throw mutationError(`Cannot safely change ${context}: the inline YAML mapping has no readable closing brace.`);
  }
  return end.offset;
}

function flowMapInsertPatches(
  map: YAMLMap.Parsed,
  body: string,
  incoming: IncomingFeature,
  existing: Map<string, MapPairInfo>,
  context: string,
  removed: Set<ParsedPair>,
): SourcePatch[] {
  flowEndOffset(map, context);
  const open = map.srcToken?.type === "flow-collection" ? map.srcToken.start?.offset : undefined;
  if (typeof open !== "number") throw mutationError(`Cannot safely change ${context}: flow-map opening token is unavailable.`);
  const missing = [...incoming.fields.entries()].filter(([key]) => !existing.has(key));
  if (missing.length === 0) return [];
  const rendered = missing.map(([, field]) => `${field.keyText}: ${field.valueText}`).join(", ");
  const last = map.items.filter((pair) => !removed.has(pair)).at(-1);
  // Insert next to an actual pair, before its trailing comma/comments. The
  // enclosing list and every existing separator/comment keep their bytes.
  const insertionAt = last ? nodeRange(last.value, `${context} last value`)[1] : open + 1;
  return [{ start: insertionAt, end: insertionAt, text: last ? `, ${rendered}` : ` ${rendered} ` }];
}

function flowMapDeletePatches(map: YAMLMap.Parsed, body: string, removed: Set<ParsedPair>, context: string): SourcePatch[] {
  if (!removed.size) return [];
  const patches: SourcePatch[] = [];
  let kept = false;
  for (const pair of map.items) {
    const deleting = removed.has(pair);
    const tokens = pair.srcToken?.start ?? [];
    const comma = tokens.find((token) => token.type === "comma");
    // Keep exactly one comma before each surviving pair after the first.
    // Whitespace/comments between pairs never belong to the deleted value.
    if (comma && (deleting || !kept)) {
      let end = comma.offset + 1;
      while (/[ \t]/.test(body[end] ?? "") && end < body.length) end++;
      // A following comment still needs separation from the previous scalar.
      if (body[end] === "#") end = comma.offset + 1;
      patches.push({ start: comma.offset, end, text: "" });
    }
    if (!deleting) { kept = true; continue; }
    const keyStart = nodeRange(pair.key, `${context} key`)[0];
    const start = Math.min(keyStart, ...tokens.filter((token) =>
      ["anchor", "tag", "explicit-key-ind"].includes(token.type)).map((token) => token.offset));
    const end = nodeRange(pair.value, `${context} value`)[1];
    const comments = commentTokens(pair.srcToken).filter(token => token.offset >= start && token.offset < end);
    const column = nodeRange(map.items[0].key, `${context} first key`)[0];
    const indent = " ".repeat(column - body.lastIndexOf("\n", column) - 1);
    // Commas may be removed separately. Retained comments need separation
    // from the preceding token and indentation before the next flow key.
    const text = comments.length ? " " + comments.map(token => token.source + detectEol(body) + indent).join("") : "";
    patches.push({ start, end, text });
  }
  // A trailing comma is harmless with surviving pairs, but not in an empty map.
  if (!kept) {
    const trailing = map.srcToken?.items?.at(-1);
    if (trailing && !trailing.key) for (const token of trailing.start ?? []) {
      if (token.type === "comma") patches.push({ start: token.offset, end: token.offset + 1, text: "" });
    }
  }
  return patches;
}

function blockMapInsertPatches(
  map: YAMLMap.Parsed,
  body: string,
  incoming: IncomingFeature,
  existing: Map<string, MapPairInfo>,
  context: string,
): SourcePatch[] {
  const missing = [...incoming.fields.entries()].filter(([key]) => !existing.has(key));
  if (missing.length === 0) return [];
  const range = nodeRange(map, context);
  const eol = detectEol(body);
  const indent = " ".repeat(Math.max(0, Number(map?.srcToken?.indent) || 0));
  // A trailing comment can extend the map range through the next sibling's
  // indentation. Insert at that line's start so those spaces stay with it.
  const lineStart = body.lastIndexOf("\n", range[2] - 1) + 1;
  const insertionAt = /^[ \t]*$/.test(body.slice(lineStart, range[2])) ? lineStart : range[2];
  const before = body.slice(0, insertionAt);
  const prefix = before.endsWith(eol) ? "" : eol;
  const text = missing
    .map(([, field]) => `${indent}${field.keyText}: ${field.valueText}${eol}`)
    .join("");
  return [{ start: insertionAt, end: insertionAt, text: prefix + text }];
}

/** Actual comment tokens only: '#' inside scalar content belongs to the value. */
function commentTokens(token: unknown): CST.SourceToken[] {
  if (!token || typeof token !== "object") return [];
  if ("type" in token && token.type === "comment") return [token as CST.SourceToken];
  return Object.entries<unknown>(token as Record<string, unknown>).flatMap(([key, value]) => key === "source" ? []
    : Array.isArray(value) ? value.flatMap(commentTokens) : commentTokens(value));
}

function blockMapDeletePatch(map: YAMLMap.Parsed, body: string, pairInfo: MapPairInfo, context: string, root?: unknown): SourcePatch {
  if (!map.items.includes(pairInfo.pair)) throw mutationError(`Cannot safely change ${context}: the YAML field could not be found in its mapping.`);
  const keyRange = nodeRange(pairInfo.pair.key, `${context} key`);
  const value = pairInfo.pair.value;
  if (!isScalar(value) && !isAlias(value)) {
    throw mutationError(`Cannot safely remove ${context} key ${JSON.stringify(pairInfo.key)}: nested values are ambiguous.`);
  }
  assertNoAnchoredDescendant(pairInfo.pair, `${context} key ${JSON.stringify(pairInfo.key)}`, root);
  const lineStart = body.lastIndexOf("\n", keyRange[0] - 1) + 1;
  const valueEnd = nodeRange(value, `${context} value`)[1];
  // Block scalar ranges can end at the next line's start. Do not call
  // lineEnd there: that would consume the following key as well.
  const end = body[valueEnd - 1] === "\n" ? valueEnd : lineEnd(body, valueEnd).newlineEnd;
  const eol = detectEol(body);
  const propertyStart = Math.min(keyRange[0], ...(pairInfo.pair.srcToken?.start ?? [])
    .filter((token) => ["anchor", "tag", "explicit-key-ind"].includes(token.type))
    .map((token) => token.offset));
  const prefix = body.slice(lineStart, propertyStart);
  const indent = " ".repeat(Math.max(0, Number(map.srcToken?.indent) || 0));
  const comments = commentTokens(pairInfo.pair.srcToken)
    .filter(token => token.offset >= keyRange[0] && token.offset < end)
    .map(token => token.source);
  // Keep the sequence marker (and a map anchor, if present) on its own line
  // when clearing the first key. The next pair remains at its original indent.
  const marker = /^[ \t]*-\s/.test(prefix) ? prefix.trimEnd() : "";
  const text = marker
    ? marker + (comments.length ? " " + comments[0] : "") + eol
      + comments.slice(1).map(comment => indent + comment + eol).join("")
    : comments.map(comment => indent + comment + eol).join("");
  return { start: lineStart, end, text };
}

function featureScalarValue(key: string, value: unknown, text: string): unknown {
  if ((key === "start" || key === "end") && typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value);
  if (key === "strand") return parseStrand(text === "+" || text === "-" ? text : value);
  if (key === "type") return canonicalType(String(value).trim());
  if (key === "shape") return normalizeFeatureShape(value) ?? value;
  if (key === "color") return normalizeFeatureColor(value);
  if (key === "source" || key === "provenance") return normalizeFeatureSource(value);
  return typeof value === "string" ? value.trim() : value;
}

function featureScalarPatch(body: string, node: ParsedNode, key: string, field: IncomingFeatureField, context: string, document: Document.Parsed): SourcePatch | undefined {
  const valueRange = nodeRange(node, `${context} value ${JSON.stringify(key)}`);
  const original = body.slice(valueRange[0], valueRange[1]);
  const scalar = isAlias(node) ? node.resolve(document) : node;
  if (!isScalar(scalar)) throw mutationError(`Cannot safely change ${context} key ${JSON.stringify(key)}: nested values are ambiguous.`);
  const resolvedRange = nodeRange(scalar, `${context} scalar`);
  const resolvedText = body.slice(resolvedRange[0], resolvedRange[1]);
  if (Object.is(featureScalarValue(key, scalar.value, resolvedText), featureScalarValue(key, field.value, field.valueText))) return;
  const suffix = isScalar(node) && /^BLOCK_/.test(node.type ?? "")
    ? (original.split(/\r?\n/, 1)[0].match(/[ \t]+#.*$/)?.[0] ?? "")
      + (original.match(/(?:\r?\n)+$/)?.[0] ?? "")
    // Empty scalars end at the comment marker, with no trailing separator.
    : body[valueRange[1]] === "#" ? " " : "";
  return { start: valueRange[0], end: valueRange[1], text: field.valueText + suffix };
}

function mapMutationPatches(
  map: YAMLMap.Parsed,
  body: string,
  incoming: IncomingFeature,
  context: string,
  managedKeys: ReadonlySet<string> = MANAGED_FEATURE_KEYS,
  document: Document.Parsed,
): SourcePatch[] {
  const target = mapPairInfos(map, body, context);
  const existing = new Map(target.map((info) => [info.key, info]));
  const patches: SourcePatch[] = [];
  if (!existing.has("source") && existing.has("provenance") && incoming.fields.has("source")) {
    incoming.fields.set("provenance", incoming.fields.get("source")!);
    incoming.fields.delete("source");
  }

  for (const [key, field] of incoming.fields) {
    const found = existing.get(key);
    if (!found) continue;
    if (!isScalar(found.pair.value) && !isAlias(found.pair.value)) {
      throw mutationError(`Cannot safely change ${context} key ${JSON.stringify(key)}: nested values are ambiguous.`);
    }
    const patch = featureScalarPatch(body, found.pair.value, key, field, context, document);
    if (patch) {
      assertUnanchored(found.pair.value, `${context} key ${JSON.stringify(key)}`, document?.contents);
      patches.push(patch);
    }
  }

  const removed = new Set<ParsedPair>();
  for (const info of target) {
    if (managedKeys.has(info.key) && !incoming.fields.has(info.key)) {
      assertNoAnchoredDescendant(info.pair, `${context} key ${JSON.stringify(info.key)}`, document?.contents);
      removed.add(info.pair);
      if (map?.srcToken?.type !== "flow-collection") patches.push(blockMapDeletePatch(map, body, info, context, document?.contents));
    }
  }
  if (map?.srcToken?.type === "flow-collection") patches.push(...flowMapDeletePatches(map, body, removed, context));

  const missing = map?.srcToken?.type === "flow-collection"
    ? flowMapInsertPatches(map, body, incoming, existing, context, removed)
    : blockMapInsertPatches(map, body, incoming, existing, context);
  patches.push(...missing);
  if (patches.length) assertUnanchored(map, context, document?.contents);
  return patches;
}

function featureItemStart(body: string, sequence: YAMLSeq.Parsed, index: number): number {
  const item = sequence?.srcToken?.items?.[index];
  const marker = item?.start?.find((token) => token?.type === "seq-item-ind");
  if (!marker || typeof marker.offset !== "number") {
    throw mutationError(`Cannot safely change feature index ${index}: sequence item range is unavailable.`);
  }
  return marker.offset;
}

function removeFeatureItemPatch(body: string, sequence: YAMLSeq.Parsed, index: number, item: ParsedNode): SourcePatch {
  const markerStart = featureItemStart(body, sequence, index);
  const start = body.lastIndexOf("\n", markerStart - 1) + 1;
  const range = nodeRange(item, `feature index ${index}`);
  // YAML sequence-item ranges for block mappings include the item's trailing
  // newline and stop at the next root-level key. Do not call lineEnd() from
  // that boundary: doing so would consume the following key's entire line.
  if (range[1] > start && body[range[1] - 1] === "\n") {
    const lastLineStart = body.lastIndexOf("\n", range[1] - 2) + 1;
    const lastLine = body.slice(lastLineStart, range[1]).replace(/\r?\n$/, "");
    const comment = /(?:^|[ \t])#/.exec(lastLine);
    if (comment) {
      const indent = body.slice(start, markerStart);
      const commentText = lastLine.slice(
        comment.index + (comment[0].startsWith(" ") || comment[0].startsWith("\t") ? 1 : 0),
      );
      const eol = body.includes("\r\n") ? "\r\n" : "\n";
      return {
        start,
        end: range[1],
        text: `${indent}${commentText}${eol}`,
      };
    }
    return { start, end: range[1], text: "" };
  }
  const { end: lineEndValue, newlineEnd } = lineEnd(body, range[1]);
  const suffix = body.slice(range[1], lineEndValue);
  if (suffix.includes("#")) {
    const indent = body.slice(start, markerStart);
    const comment = suffix.slice(suffix.indexOf("#"));
    return { start, end: lineEndValue, text: `${indent}${comment}` };
  }
  // Delete the item and its line terminator, leaving any following blank or
  // comment lines untouched.
  return { start, end: newlineEnd > lineEndValue ? newlineEnd : lineEndValue, text: "" };
}

/**
 * Append a new feature to the first plasmid block. Only the new sequence item
 * and the minimal `features: []` expansion are spliced; the document is never
 * re-serialized, so comments, unknown keys, formatting and EOLs survive.
 */
export function insertFeatureLine(source: string, featureLine: string): string {
  const { features } = getMutationContext(source);
  // The new row is appended, and appending cannot move or rewrite any other
  // feature: only the new row's coding claims are checked.
  const index = features && isSeq(features) ? features.items.length : 0;
  return sanitizeGenBankQualifiersInSource(insertFeatureLineUnchecked(source, featureLine), {
    previousSource: source, previousIndex: () => null, rows: [index],
  });
}

function insertFeatureLineUnchecked(source: string, featureLine: string): string {
  const incoming = parseIncomingFeatureLine(featureLine);
  const context = getMutationContext(source);
  const { loc, body, featuresPair, features } = context;
  const eol = detectEol(body);
  assertFeatureSequenceMutationSafe(features, "insert into");

  if (!featuresPair) {
    const parts = featureLineParts(featureLine);
    const line = parts.prefix + parts.content;
    const prefix = body.endsWith(eol) || body.length === 0 ? "" : eol;
    const text = `${prefix}features:${eol}${line}${eol}`;
    return applyMutation(source, loc, [{ start: body.length, end: body.length, text }]);
  }

  if (features && isSeq(features) && features.srcToken?.type === "flow-collection") {
    if (features.items.length > 0) {
      throw mutationError("Cannot safely insert into a non-empty flow-style features list.");
    }
    const valueRange = nodeRange(features, "empty flow-style features list");
    const keyRange = nodeRange(featuresPair.key, "features key");
    const keyLineStart = body.lastIndexOf("\n", keyRange[0] - 1) + 1;
    const { end: keyLineEnd } = lineEnd(body, valueRange[1]);
    const suffix = body.slice(valueRange[1], keyLineEnd);
    const keyText = body.slice(keyLineStart, valueRange[0]).replace(/[ \t]+$/, "");
    const indent = featureKeyIndent(body, featuresPair) + "  ";
    const normalizedLine = indent + featureLineParts(featureLine).content;
    return applyMutation(source, loc, [{
      start: keyLineStart,
      end: keyLineEnd,
      text: `${keyText}${suffix}${eol}${normalizedLine}`,
    }]);
  }

  if (features && !isSeq(features)) {
    throw mutationError("Cannot safely insert: features is not a YAML sequence.");
  }

  if (features && features.items.length > 0) {
    const line = featureLineForSequence(body, features, featureLine, eol);
    const range = nodeRange(features, "features sequence");
    const before = body.slice(0, range[2]);
    const prefix = before.endsWith(eol) ? "" : eol;
    return applyMutation(source, loc, [{
      start: range[2],
      end: range[2],
      text: prefix + line + eol,
    }]);
  }

  // A bare `features:` has a null value. Insert the item after its line and
  // retain any comment or blank lines that follow it.
  const keyRange = nodeRange(featuresPair.key, "features key");
  const keyLine = lineEnd(body, keyRange[0]);
  const indent = featureKeyIndent(body, featuresPair) + "  ";
  const normalizedLine = indent + featureLineParts(featureLine).content;
  const at = keyLine.newlineEnd;
  return applyMutation(source, loc, [{
    start: at,
    end: at,
    text: normalizedLine + eol,
  }]);
}

/**
 * Replace a feature's managed scalar fields in place. Existing unknown keys,
 * comments and map style remain untouched. Managed fields omitted by the
 * replacement are removed only when that structural deletion is unambiguous;
 * otherwise the operation throws without changing the source.
 */
export function replaceFeatureLine(
  source: string,
  yamlIndex: number,
  newLine: string,
): string {
  const context = getMutationContext(source);
  const { loc, body, features } = context;
  if (!features || !isSeq(features)) {
    throw mutationError(`Feature index ${yamlIndex} out of bounds [0..-1].`, "INDEX_OUT_OF_BOUNDS");
  }
  if (yamlIndex < 0 || yamlIndex >= features.items.length) {
    throw mutationError(
      `Feature index ${yamlIndex} out of bounds [0..${features.items.length - 1}].`,
      "INDEX_OUT_OF_BOUNDS",
    );
  }
  const incoming = parseIncomingFeatureLine(newLine);
  const item = features.items[yamlIndex];
  if (!isMap(item)) {
    throw mutationError(`Cannot safely replace feature index ${yamlIndex}: feature is not a mapping.`);
  }
  const patches = mapMutationPatches(item, body, incoming, `feature index ${yamlIndex}`, MANAGED_FEATURE_KEYS, context.document);
  if (patches.length) assertUnanchored(features, "features sequence during replace", context.root);
  // Only this row can change, and its claims need checking only if the
  // replacement moved it or changed its strand or type.
  return sanitizeGenBankQualifiersInSource(applyMutation(source, loc, patches), {
    previousSource: source, rows: [yamlIndex],
  });
}

/**
 * Patch only the explicitly supplied scalar fields of one feature map.
 * Unlike {@link replaceFeatureLine}, this helper does not regenerate the
 * required fields, so unchanged names, strands, types, quoting, spacing, and
 * comments remain byte-for-byte intact. It is used by sequence edits whose
 * source-level change is normally limited to `start`/`end` and an optional
 * derived `id`/`notes` marker, or a field edited in a feature form. An explicit
 * undefined removes an optional key. Pair-local edits inside flow sequences
 * leave their item separators untouched.
 */
export type FeatureScalarPatch = Partial<Pick<Feature,
  "id" | "name" | "start" | "end" | "strand" | "type" | "color" | "shape" | "notes" | "codingSourceLength"
>>;

export function patchFeatureScalarFields(
  source: string,
  yamlIndex: number,
  fields: FeatureScalarPatch,
): string {
  return patchFeaturesScalarFields(source, [{ yamlIndex, fields }]);
}

/** Patch source-order rows against one AST and validate the complete result once. */
export function patchFeaturesScalarFields(
  source: string,
  updates: readonly { yamlIndex: number; fields: FeatureScalarPatch }[],
): string {
  if (updates.length === 0) return source;
  const context = getMutationContext(source);
  const { loc, body, features } = context;
  const patches: SourcePatch[] = [];
  for (const { yamlIndex, fields } of updates) {
    if (!features || !isSeq(features)) {
      throw mutationError(`Feature index ${yamlIndex} out of bounds [0..-1].`, "INDEX_OUT_OF_BOUNDS");
    }
    if (yamlIndex < 0 || yamlIndex >= features.items.length) {
      throw mutationError(
        `Feature index ${yamlIndex} out of bounds [0..${features.items.length - 1}].`,
        "INDEX_OUT_OF_BOUNDS",
      );
    }
    const item = features.items[yamlIndex];
    if (!isMap(item)) {
      throw mutationError(`Cannot safely patch feature index ${yamlIndex}: feature is not a mapping.`);
    }
    const entries = Object.entries(fields);
    const incoming: IncomingFeature = { fields: new Map() };
    for (const [key, raw] of entries) {
      if (raw === undefined) {
        if (!["id", "color", "shape", "notes"].includes(key)) throw mutationError(`Cannot clear required feature field ${key}.`);
        continue;
      }
      const value = key === "strand" ? raw === 1 ? "+" : raw === -1 ? "-" : "0" : raw;
      incoming.fields.set(key, { value, keyText: key, valueText: JSON.stringify(value) });
    }
    patches.push(...mapMutationPatches(item, body, incoming, `feature index ${yamlIndex}`, new Set(entries.map(([key]) => key)), context.document));
  }
  if (patches.length) assertUnanchored(features, "features sequence during patch", context.root);
  return applyMutation(source, loc, patches);
}

/** Which rows a source-preserving write may have changed, and what the note
 * looked like before it. */
export interface GenBankReconcileScope {
  /** The note before this write. A written row without an import binding is
   * reconciled only when it is new, or when its coordinates, strand, type or
   * bases differ from the row it came from. */
  previousSource: string;
  /** Row in `previousSource` that written row `index` came from, or null for
   * a new row. Defaults to the same index. */
  previousIndex?: (index: number) => number | null;
  /** When set, only these written rows can have changed. */
  rows?: readonly number[];
}

/** Decode the plasmid context and individual feature rows of a note the way
 * the coding-claim checks need them, from the original lexical text. */
function codingSourceReader(source: string) {
  const { root, body, features, document } = getMutationContext(source);
  const values = (map: ParsedNode | undefined, context: string) => new Map(mapPairs(map, context).map(({ key, pair }) => [key, pair.value]));
  const scalar = (fields: Map<string, ParsedNode | null>, key: string): unknown => {
    const raw = fields.get(key);
    const node = isAlias(raw) ? raw.resolve(document) : raw;
    if (node === undefined) return undefined;
    if (!isScalar(node)) throw mutationError(`Cannot safely reconcile GenBank metadata: ${key} must be scalar.`);
    return node.value;
  };
  let plasmid: Plasmid | undefined;
  const context = (): Plasmid => {
    if (plasmid) return plasmid;
    const rootFields = values(root, "the plasmid block");
    const rawLength = scalar(rootFields, "length");
    const length = typeof rawLength === "number" ? rawLength
      : typeof rawLength === "string" && /^\d+$/.test(rawLength.trim()) ? Number(rawLength.trim()) : NaN;
    const topology = String(scalar(rootFields, "topology") ?? "circular").trim().toLowerCase();
    const rawSequence = scalar(rootFields, "sequence");
    if (!Number.isSafeInteger(length) || length < 1
      || !["linear", "circular"].includes(String(topology))
      || (rawSequence != null && typeof rawSequence !== "string")) {
      throw mutationError("Cannot safely reconcile GenBank metadata: invalid sequence context.");
    }
    plasmid = {
      name: "", length, topology: topology as Plasmid["topology"], features: [],
      sequence: typeof rawSequence === "string" ? rawSequence.replace(/[\s0-9]/g, "").toUpperCase() || undefined : undefined,
    };
    return plasmid;
  };
  const feature = (index: number, notes: string | undefined): Feature => {
    const fields = values(features?.items[index], `feature index ${index}`);
    const strandNode = fields.get("strand");
    const strandValue = scalar(fields, "strand");
    // Recover a legacy bare '-' from the original text, not its same-width
    // zero surrogate used by the source-range parser.
    const strandRange = strandNode && nodeRange(strandNode, "strand");
    const bareStrand = strandRange && body.slice(strandRange[0], strandRange[1]);
    const strand = parseStrand(bareStrand === "-" ? "-" : strandValue);
    if (strand === null) throw mutationError("Cannot safely reconcile GenBank metadata: invalid strand.");
    return {
      name: String(scalar(fields, "name") ?? ""),
      start: Number(scalar(fields, "start")), end: Number(scalar(fields, "end")),
      type: canonicalType(String(scalar(fields, "type") ?? "misc_feature").trim()), strand, notes,
    };
  };
  return { body, features, values, scalar, context, feature, document };
}

/** Read just the molecule bound to saved end chemistry. Annotation evidence
 * is separately checked against parsed features when the recipient loads it. */
export function readPlasmidSequenceContext(source: string): Plasmid {
  return codingSourceReader(source).context();
}

/** Reconcile imported coding claims against the actual persisted DNA/geometry.
 * This is the final boundary for source-preserving writes: a caller's feature
 * change list may omit unchanged coordinates while the underlying DNA changed.
 * Only notes that need reconciliation are patched; custom fields, comments,
 * quoting and unrelated YAML are left alone. Do not run halfway through a
 * multi-feature transform, when some coordinates still describe the old DNA.
 *
 * Writers pass a `scope`. Bound claims are always checked against their
 * import binding. A legacy claim with no binding has nothing to be checked
 * against, so it is checked only on rows the write moved or whose bases it
 * changed: an unrelated edit must not archive it. Without a scope every
 * annotated row is checked.
 */
export function sanitizeGenBankQualifiersInSource(source: string, scope?: GenBankReconcileScope): string {
  const current = codingSourceReader(source);
  const { body, features, values, scalar } = current;
  if (!features) return source;
  const candidates = scope?.rows ? new Set(scope.rows) : null;
  // Inspect decoded scalars, not raw marker substrings: YAML permits escaped
  // spellings such as "\u005bGenBank". The legacy strand fallback can replace
  // glyph-like text inside quoted prose, so decode each note from its ORIGINAL
  // lexical range, independently of that same-width fallback representation.
  const annotated: Array<{ index: number; notes: string }> = [];
  for (let index = 0; index < features.items.length; index++) {
    if (candidates && !candidates.has(index)) continue;
    const fields = values(features.items[index], `feature index ${index}`);
    const rawNote = fields.get("notes");
    const noteNode = isAlias(rawNote) ? rawNote.resolve(current.document) : rawNote;
    if (noteNode === undefined) continue;
    if (scalar(fields, "notes") == null) continue;
    const range = nodeRange(noteNode, "notes");
    const original = parseDocument(body.slice(range[0], range[1]), { logLevel: "silent" });
    if (original.errors.length || !isScalar(original.contents)) {
      throw mutationError("Cannot safely reconcile GenBank metadata: original notes cannot be decoded.");
    }
    const notes = original.contents.value;
    if (typeof notes === "string" && /\[GenBank (?:qualifier|coding context):/.test(notes)) annotated.push({ index, notes });
  }
  if (annotated.length === 0) return source;
  const plasmid = current.context();
  let previous: ReturnType<typeof codingSourceReader> | null | undefined;
  const untouched = (index: number, feature: Feature): boolean => {
    // A bound claim checks itself against its import binding.
    if (!scope || genBankClaimRequiresRecheck(feature)) return false;
    const previousIndex = scope.previousIndex ? scope.previousIndex(index) : index;
    if (previousIndex === null) return false;
    try {
      if (previous === undefined) previous = codingSourceReader(scope.previousSource);
      if (!previous?.features || previousIndex < 0 || previousIndex >= previous.features.items.length) return false;
      return genBankCodingPlacementUnchanged(previous.context(), previous.feature(previousIndex, undefined), plasmid, feature);
    } catch {
      // An earlier row that cannot be read cannot vouch for this one.
      previous ??= null;
      return false;
    }
  };
  let next = source;
  for (const { index, notes } of annotated) {
    const feature = current.feature(index, notes);
    if (untouched(index, feature)) continue;
    const clean = sanitizeRetainedGenBankTranslation(plasmid, feature);
    if (clean.notes !== notes) next = patchFeatureScalarFields(next, index, { notes: clean.notes });
  }
  return next;
}

/** Remove one sequence item while preserving comments and neighboring items. */
export function removeFeatureLine(source: string, yamlIndex: number): string {
  const context = getMutationContext(source);
  const { loc, body, features } = context;
  if (!features || !isSeq(features)) {
    throw mutationError(`Feature index ${yamlIndex} out of bounds [0..-1].`, "INDEX_OUT_OF_BOUNDS");
  }
  if (yamlIndex < 0 || yamlIndex >= features.items.length) {
    throw mutationError(
      `Feature index ${yamlIndex} out of bounds [0..${features.items.length - 1}].`,
      "INDEX_OUT_OF_BOUNDS",
    );
  }
  assertFeatureSequenceMutationSafe(features, "remove");
  const item = features.items[yamlIndex];
  if (!isMap(item)) {
    throw mutationError(`Cannot safely remove feature index ${yamlIndex}: feature is not a mapping.`);
  }
  // Removing the item also removes any anchored child values/keys.  Refuse
  // the edit if an alias could otherwise be left dangling or retargeted.
  assertNoAnchoredDescendant(item, `feature index ${yamlIndex}`);
  return applyMutation(source, loc, [removeFeatureItemPatch(body, features, yamlIndex, item)]);
}

// ────────────────────────────────────────────────────────────────────────────
// Feature line serialization
// ────────────────────────────────────────────────────────────────────────────

/**
 * Shape accepted by {@link serializeFeatureLine}. Uses the numeric strand
 * representation (1 / -1 / 0) that the rest of the codebase uses internally,
 * plus the canonical YAML glyph ("+", "-", ".", "0") for flexibility — both
 * forms round-trip to the same output. Callers that have a `Feature` object
 * can pass it directly.
 */
export interface FeatureLineFields {
  codingSourceLength?: number;
  id?: string;
  name: string;
  start: number;
  end: number;
  strand: 1 | -1 | 0 | "+" | "-" | "." | "0";
  type: string;
  color?: string;
  shape?: FeatureShape;
  uniprot?: string;
  source?: string;
  provenance?: string;
  notes?: string;
}

/**
 * Build the canonical `  - { ... }` YAML flow-mapping line for a feature,
 * including quoting rules that match what the Add/Edit Feature modal emits.
 *
 * Rules (matching add-feature-modal.ts for round-trip stability):
 * - Strand is always quoted ("+", "-") except for "0" / 0 which is bare,
 *   so js-yaml does not treat a bare "-" as a new list item.
 * - All string scalars are JSON-stringified. Quoting by default prevents
 *   YAML-looking names such as `true`, `null`, `00123`, and dates from
 *   changing type when the block is parsed again.
 * - Color is emitted only when present and is always double-quoted.
 *
 * Used by the Add/Edit modal, the drag-to-resize commit path, the inline
 * rename commit path, and any code that needs to emit a feature line
 * consistently. Keep ONE source of truth for this string — otherwise the
 * three paths will drift and round-trip tests will start to fail.
 */
export function serializeFeatureLine(f: FeatureLineFields): string {
  // Normalize strand to the YAML glyph form.
  let strandGlyph: "+" | "-" | "0";
  if (f.strand === 1 || f.strand === "+") {
    strandGlyph = "+";
  } else if (f.strand === -1 || f.strand === "-") {
    strandGlyph = "-";
  } else {
    // 0 | "0" | "."  → unstranded
    strandGlyph = "0";
  }
  const strandStr =
    strandGlyph === "+" ? '"+"' : strandGlyph === "-" ? '"-"' : "0";

  const safeName = JSON.stringify(f.name);

  const idPart = f.id ? `id: ${JSON.stringify(f.id)}, ` : "";
  const typeStr = JSON.stringify(f.type.trim() || "misc_feature");
  const safeColor = normalizeFeatureColor(f.color);
  const colorPart = safeColor ? `, color: ${JSON.stringify(safeColor)}` : "";
  const shapePart = f.shape ? `, shape: ${JSON.stringify(f.shape)}` : "";
  const uniprotPart = f.uniprot ? `, uniprot: ${JSON.stringify(f.uniprot)}` : "";
  const source = normalizeFeatureSource(f.source ?? f.provenance);
  const sourcePart = source ? `, source: ${JSON.stringify(source)}` : "";
  const codingPart = f.codingSourceLength === undefined ? "" : `, codingSourceLength: ${f.codingSourceLength}`;
  const notesPart = f.notes ? `, notes: ${JSON.stringify(f.notes)}` : "";
  return `  - { ${idPart}name: ${safeName}, start: ${f.start}, end: ${f.end}, strand: ${strandStr}, type: ${typeStr}${colorPart}${shapePart}${uniprotPart}${sourcePart}${notesPart}${codingPart} }`;
}

// ────────────────────────────────────────────────────────────────────────────
// Block body extraction (used by the undo stack to snapshot feature state)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Extract the full body text of the first ` ```plasmid ` block (between the
 * opening fence line and the closing `\`\`\`` line, exclusive). This is the
 * stable unit of state that the undo/redo stack snapshots — changing anything
 * in the features list changes this text, and nothing outside the block can
 * affect it.
 *
 * Throws if no plasmid block is present, matching the behavior of
 * {@link locatePlasmidBlock}.
 */
export function extractPlasmidBlockBody(source: string): string {
  const loc = locatePlasmidBlock(source);
  return source.slice(loc.bodyStart, loc.bodyEnd);
}

/** Read-only probe. A missing fence is normal on a vault walk, and unlike
 * locatePlasmidBlock, readers need no per-feature mutation offsets. */
export function extractFirstPlasmidBlock(content: string): string | null {
  try {
    const range = plasmidBlockRanges(content).next().value;
    return range ? content.slice(range.bodyStart, range.bodyEnd) : null;
  } catch {
    return null;
  }
}

/** Return whether the note contains a complete, validly fenced plasmid block. */
export function hasPlasmidBlock(source: string): boolean {
  return extractFirstPlasmidBlock(source) !== null;
}

/**
 * Replace the body of the first ` ```plasmid ` block with `newBody`.
 * Used by the undo/redo stack to restore a prior snapshot. The caller is
 * responsible for ensuring `newBody` is a valid body (typically obtained from
 * a prior {@link extractPlasmidBlockBody} call on the same file).
 */
export function replacePlasmidBlockBody(source: string, newBody: string): string {
  const loc = locatePlasmidBlock(source);
  return source.slice(0, loc.bodyStart) + newBody + source.slice(loc.bodyEnd);
}

// ────────────────────────────────────────────────────────────────────────────
// Plasmid → YAML body
// ────────────────────────────────────────────────────────────────────────────

/**
 * Serialize a whole Plasmid back to the YAML block body used inside
 * ` ```plasmid ` fences. Produces the canonical indented-flow format that
 * `parsePlasmidBlock` accepts, wrapping the sequence into 70-char lines under
 * a `sequence: |` literal block scalar for readability.
 *
 * Used by transform commands (reverse-complement whole, rotate origin, etc.)
 * that need to write a fully-new plasmid body back to disk.
 */
export function serializePlasmidBody(p: import("./types").Plasmid): string {
  assertNoMultipartProjections(p.features);
  // Whole-body serialization is an authorized persistence boundary. A
  // repeated feature id is ambiguous to every downstream selector, and
  // silently keeping the first/last row here would make a destructive edit
  // impossible to trace. Legacy id-less rows still receive ids as before;
  // explicit duplicates fail closed so the original YAML remains untouched.
  // A whole-body save cannot tell which features the caller changed. Bound
  // imported claims check themselves; unbound legacy claims are left as they
  // are, because the transforms that move or rewrite bases reconcile the
  // features they touch before handing the molecule over.
  const plasmid = sanitizeRetainedGenBankTranslations(
    ensurePlasmidFeatureIds(p, { rejectDuplicates: true }),
    { keepUnboundFeatures: true },
  );
  const lines: string[] = [];
  if (plasmid.id) lines.push(`id: ${JSON.stringify(plasmid.id)}`);
  lines.push(`name: ${JSON.stringify(plasmid.name)}`);
  lines.push(`length: ${plasmid.length}`);
  lines.push(`topology: ${JSON.stringify(plasmid.topology)}`);
  if (plasmid.sequence && plasmid.sequence.length > 0) {
    lines.push("sequence: |");
    for (let i = 0; i < plasmid.sequence.length; i += 70) {
      lines.push("  " + plasmid.sequence.slice(i, i + 70));
    }
  }
  if (plasmid.features.length > 0) {
    lines.push("features:");
    for (const f of plasmid.features) {
      lines.push(
        serializeFeatureLine({
          id: f.id,
          codingSourceLength: f.codingSourceLength,
          name: f.name,
          start: f.start,
          end: f.end,
          strand: f.strand,
          type: f.type,
          color: f.color,
          shape: f.shape,
          uniprot: f.uniprot,
          source: f.source,
          notes: f.notes,
        }),
      );
    }
  } else {
    lines.push("features: []");
  }
  if (plasmid.genbank) lines.push(`genbank: ${JSON.stringify(plasmid.genbank)}`);
  if (plasmid.multipart) lines.push(`multipart: ${JSON.stringify(persistedMultipart(plasmid.multipart))}`);
  return lines.join("\n") + "\n";
}

export interface DuplicateFeatureSourceRepairResult {
  source: string;
  plasmid: import("./types").Plasmid;
  repairs: FeatureIdRepair[];
}

/**
 * Apply the deterministic duplicate-id repair to an existing markdown note
 * without re-serializing its YAML.  Only the repeated `id:` scalar is
 * replaced; root-level unknown keys, feature qualifiers, comments, ordering,
 * and line endings remain byte-for-byte intact.  This is the opt-in repair
 * primitive for a caller that has explicit write authorization. Read/index
 * paths should use strict `ensurePlasmidFeatureIds` and fail closed instead.
 */
export function repairDuplicateFeatureIdsInSource(
  source: string,
  plasmid: import("./types").Plasmid,
): DuplicateFeatureSourceRepairResult {
  const repaired = repairDuplicateFeatureIdsWithReport(plasmid);
  if (repaired.repairs.length === 0) {
    return { source, plasmid, repairs: [] };
  }

  const context = getMutationContext(source);
  const { loc, body, features } = context;
  if (!features || !isSeq(features) || features.items.length !== plasmid.features.length) {
    throw new FeatureYamlMutationError(
      "Cannot repair duplicate feature ids: source feature list no longer matches the parsed plasmid.",
      "PARSE_ERROR",
    );
  }
  // A scalar rewrite inside an anchored sequence or feature map also changes
  // every external alias consumer. Identity repair is intentionally narrower:
  // it must touch only the repeated id scalar in this feature list.
  assertUnanchored(features, "features sequence during duplicate-id repair");

  const patches: SourcePatch[] = [];
  for (const repair of repaired.repairs) {
    const item = features.items[repair.index];
    if (!isMap(item)) {
      throw new FeatureYamlMutationError(
        `Cannot repair duplicate feature id at index ${repair.index}: feature is not a mapping.`,
        "UNSUPPORTED_SHAPE",
      );
    }
    assertUnanchored(item, `feature index ${repair.index} during duplicate-id repair`);
    const idPair = mapPairByKey(
      item,
      body,
      `feature index ${repair.index} during duplicate-id repair`,
    ).get("id");
    if (!idPair || !isScalar(idPair.pair.value)) {
      throw new FeatureYamlMutationError(
        `Cannot repair duplicate feature id at index ${repair.index}: id is not an explicit scalar.`,
        "UNSUPPORTED_SHAPE",
      );
    }
    assertUnanchored(
      idPair.pair.value,
      `feature index ${repair.index} id during duplicate-id repair`,
    );
    const valueRange = nodeRange(
      idPair.pair.value,
      `feature index ${repair.index} id during duplicate-id repair`,
    );
    patches.push({ start: valueRange[0], end: valueRange[1], text: JSON.stringify(repair.id) });
  }

  const nextSource = applyMutation(source, loc, patches);
  return { source: nextSource, plasmid: repaired.plasmid, repairs: repaired.repairs };
}
