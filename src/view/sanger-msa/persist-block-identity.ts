/**
 * Stable identity helpers for surgical writes to `molbio-sanger-msa` blocks.
 *
 * Section coordinates can be stale by the time `vault.process()` acquires the
 * latest note contents. Every writer must therefore prove that the fence at
 * those coordinates is the same biological Sanger block that was rendered.
 * The two subtrees owned by the viewer (`layout` and custom translations) are
 * excluded so those writers can safely run in either order.
 */

import { computeSangerReferenceFingerprint, resolveCustomTranslationId, type SangerTemplate } from "../../plasmid/sanger-msa";
import { parseYaml } from "obsidian";
import type { CST, Node as YamlNode } from "yaml";
import { isAlias, isMap, isScalar, isSeq, parseDocument } from "../../plasmid/yaml-browser";

export interface SangerMsaSectionInfo {
  lineStart: number;
  lineEnd: number;
}

export interface SangerMsaFenceLocation {
  bodyStart: number;
  bodyEnd: number;
}

/**
 * Resolve the exact Sanger fence represented by the captured section.
 *
 * The first fence in the section is authoritative. Never skip an unrelated
 * or malformed fence to find a later Sanger block: stale coordinates could
 * otherwise mutate a sibling block.
 */
export function locateSangerMsaFence(
  lines: string[],
  sectionInfo: SangerMsaSectionInfo,
): SangerMsaFenceLocation | null {
  if (
    sectionInfo.lineStart < 0 ||
    sectionInfo.lineEnd < sectionInfo.lineStart ||
    sectionInfo.lineEnd >= lines.length
  ) {
    return null;
  }

  for (let i = sectionInfo.lineStart; i <= sectionInfo.lineEnd; i++) {
    const opening = lines[i].match(/^\s*(`{3,})(\S.*)?\s*$/);
    if (!opening) continue;

    const language = (opening[2] ?? "").trim();
    if (!/^molbio-sanger-msa(?:\s|$)/.test(language)) return null;

    const minimumFenceLength = opening[1].length;
    for (let j = i + 1; j <= sectionInfo.lineEnd; j++) {
      const closing = lines[j].match(/^\s*(`{3,})\s*$/);
      if (!closing || closing[1].length < minimumFenceLength) continue;
      return {
        bodyStart: i + 1,
        bodyEnd: j - 1,
      };
    }
    return null;
  }

  return null;
}

/** Clone values independently so editing an alias never edits its scientist-owned source. */
function copyValue(value: unknown, parents = new Set<object>()): any {
  if (!value || typeof value !== "object") return value;
  if (parents.has(value)) throw new Error("The alignment contains a reference to itself. Replace it with the intended value and try again.");
  if (value instanceof Date) return new Date(value.getTime());
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype) {
    throw new Error("The alignment contains an unsupported value. Use a plain field or list and try again.");
  }
  parents.add(value);
  const copy = Array.isArray(value)
    ? value.map((item): unknown => copyValue(item, parents))
    : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copyValue(item, parents)]));
  parents.delete(value);
  return copy;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (a instanceof Date || b instanceof Date) return a instanceof Date && b instanceof Date && +a === +b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && a.length !== (b as unknown[]).length) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((key) => Object.hasOwn(b, key) && sameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

/**
 * Identity material for a rendered Sanger block.
 *
 * The mutable layout and custom-translation subtrees are deliberately
 * removed. Everything else (template, read inventory/order, options, etc.)
 * must still match the originally rendered block before a write is allowed.
 */
export function stableSangerMsaBlockIdentity(body: string): string {
  validateSangerMsaBlock(body);
  const value = copyValue(parseYaml(body));
  delete value.layout;
  delete value.referenceFingerprint;
  if (value.options && typeof value.options === "object") delete value.options.customTranslations;
  return JSON.stringify(value);
}

/** Reject unresolved aliases as well as syntax errors before an atomic save. */
export function validateSangerMsaBlock(body: string) {
  // Fence slicing can leave a final CR without its LF. Always parse complete
  // normalized lines, otherwise YAML interprets that CR as scalar content.
  const normalized = body.replace(/\r\n?/g, "\n");
  // Match the host reader even when a legacy file declares YAML 1.1.
  const yaml = parseDocument(normalized.endsWith("\n") ? normalized : normalized + "\n", { uniqueKeys: true, schema: "core", keepSourceTokens: true });
  try {
    if (yaml.errors.length || !isMap(yaml.contents)) throw new Error(yaml.errors[0]?.message ?? "The alignment must be a mapping");
    // Use the reader's scalar resolver and alias policy, including explicit
    // numeric tags. The editor AST's core schema resolves !!float 25 as text.
    copyValue(parseYaml(normalized));
  } catch (error) {
    throw new Error(`Check the alignment note: ${error instanceof Error ? error.message : String(error)}. Fix it and retry.`);
  }
  return yaml;
}

/** A stale view must never replace a concurrently reviewed owned subtree. */
export function assertSangerMsaReviewUnchanged(live: string, expected: string, field: "layout" | "translations"): void {
  const select = (body: string) => {
    const value = parseYaml(body);
    return field === "layout" ? value?.layout : value?.options?.customTranslations;
  };
  if (!sameValue(select(live), select(expected))) {
    throw new Error(`The saved ${field === "layout" ? "read layout" : "translations"} changed in another view; reload the alignment before saving.`);
  }
}

/** Only these root fields are edited. Their contents still require validation. */
interface EditableBlock {
  referenceFingerprint?: unknown;
  reads?: unknown;
  layout?: unknown;
  options?: null | boolean | number | string | { customTranslations?: unknown };
}

type YamlComments = Pick<YamlNode, "comment" | "commentBefore">;

/**
 * Edit parsed root values, then prove that serialization made exactly those
 * changes. Alias copies retain their previous values even if an anchor is
 * changed or removed. Outside Markdown and existing line endings are retained.
 */
export function rewriteSangerMsaYaml(
  source: string,
  sectionInfo: SangerMsaSectionInfo,
  edit: (value: EditableBlock) => void,
): string {
  const lines = source.split("\n");
  const target = locateSangerMsaFence(lines, sectionInfo);
  if (!target) throw new Error("The alignment moved; reopen the note before saving.");
  const body = lines.slice(target.bodyStart, target.bodyEnd + 1).join("\n") + "\n";
  const normalizedBody = body.replace(/\r\n?/g, "\n");
  const yaml = validateSangerMsaBlock(body);
  const before = copyValue(parseYaml(body));
  const expected = copyValue(before);
  const assertUniqueTranslations = (value: any): void => {
    const ids = new Set<string>();
    for (const lane of Array.isArray(value.options?.customTranslations) ? value.options.customTranslations : []) {
      const id = resolveCustomTranslationId(lane);
      if (id === undefined) continue;
      if (ids.has(id)) throw new Error("Two translations have the same ID; give each lane a unique ID and retry.");
      ids.add(id);
    }
  };
  assertUniqueTranslations(before);
  edit(expected);
  assertUniqueTranslations(expected);
  if (sameValue(before, expected)) return source;

  // Resolve against the untouched document before changing any anchors.
  // Cloning preserves comments and scalar styles on all ordinary nodes.
  const detached = yaml.clone();
  function createReplacement(node: any, value: unknown): any {
    const created: any = detached.createNode(copyValue(value));
    if (node) for (const key of ["comment", "commentBefore", "spaceBefore"]) created[key] = node[key];
    return created;
  }
  function detach(node: any, value: any): any {
    if (isAlias(node) || (isScalar(node) && !sameValue(node.value, value))) return createReplacement(node, value);
    const copy = node?.clone ? node.clone() : node;
    if (isMap(copy)) for (let i = 0; i < copy.items.length; i++) {
      const key = String(node.items[i].key?.value);
      copy.items[i].value = detach(node.items[i].value, value?.[key]);
    }
    else if (isSeq(copy)) copy.items = node.items.map((item: any, i: number) => detach(item, value?.[i]));
    return copy;
  }
  detached.contents = detach(yaml.contents, before);

  function patch(node: unknown, old: any, next: any, path = ""): unknown {
    if (sameValue(old, next)) return node;
    if (isMap(node) && old && next && !Array.isArray(next) && typeof next === "object") {
      for (const key of Object.keys(old)) if (!Object.hasOwn(next, key)) node.delete(key);
      for (const key of Object.keys(next)) {
        if (sameValue(old[key], next[key])) continue;
        node.set(key, patch(node.get(key, true), old[key], next[key], path ? `${path}.${key}` : key));
      }
      node.flow = false;
      return node;
    }
    if (isSeq(node) && Array.isArray(old) && Array.isArray(next)) {
      if (path === "options.customTranslations" && node.items.length) {
        // YAML attaches a first-entry comment to the collection, and can
        // attach a later entry's leading comment to the preceding map's tail.
        // Use source indentation to put those comments on their own lanes.
        const indent = node.srcToken?.type === "block-seq" ? node.srcToken.indent : undefined;
        const moveComments = (from: YamlComments, key: keyof YamlComments, to: any, tokens: readonly CST.SourceToken[]) => {
          const comment = tokens.filter((token) => token.type === "comment" && token.indent === indent
            && /^\s*$/.test(normalizedBody.slice(normalizedBody.lastIndexOf("\n", token.offset) + 1, token.offset)))
            .map((token) => token.source.slice(1)).join("\n");
          if (!comment || !from[key]?.endsWith(comment)) return;
          from[key] = from[key].slice(0, -comment.length).replace(/\n$/, "") || undefined;
          to.commentBefore = [comment, to.commentBefore].filter(Boolean).join("\n");
        };
        const options: any = yaml.get("options", true);
        const pair = options?.items?.find((pair: any) => pair.key?.value === "customTranslations");
        moveComments(node, "commentBefore", node.items[0], pair?.srcToken?.sep ?? []);
        for (let i = 1; i < node.items.length; i++) {
          const previous: any = node.items[i - 1];
          const tail = previous.srcToken?.items?.filter((pair: CST.CollectionItem) => !pair.key).flatMap((pair: CST.CollectionItem) => pair.start) ?? [];
          moveComments(previous, "comment", node.items[i], tail);
        }
      }
      // A removed/reordered lane must take its own review comments with it.
      // Never reuse the node (and comments) of the lane formerly at this index.
      node.items = next.map((item, i) => {
        const previous = path === "options.customTranslations"
          ? old.findIndex((lane) => resolveCustomTranslationId(lane) === resolveCustomTranslationId(item)) : i;
        return patch(node.items[previous], old[previous], item);
      });
      return node;
    }
    const created = createReplacement(node, next);
    function quote(node: unknown): void {
      if (isScalar(node) && typeof node.value === "string") node.type = "QUOTE_DOUBLE";
      if (isMap(node)) for (const pair of node.items) quote(pair.value);
      if (isSeq(node)) node.items.forEach(quote);
    }
    quote(created);
    return created;
  }
  // Patch only the selected root fields, retaining the other review values
  // and archived sources.
  for (const key of Object.keys(before)) if (!Object.hasOwn(expected, key)) detached.delete(key);
  for (const key of Object.keys(expected)) {
    if (!sameValue(before[key], expected[key])) {
      detached.set(key, patch(detached.get(key, true), before[key], expected[key], key));
    }
  }
  const ending = body.includes("\r") || lines[target.bodyStart - 1].endsWith("\r") ? "\r\n" : "\n";
  const replacement = detached.toString({ lineWidth: 0 }).replace(/\n/g, ending);
  validateSangerMsaBlock(replacement);
  if (!sameValue(parseYaml(replacement), expected)) {
    throw new Error("Saving would change other fields in the note. Review the alignment settings and try again.");
  }
  const start = lines.slice(0, target.bodyStart).join("\n").length + 1;
  const end = lines.slice(0, target.bodyEnd + 1).join("\n").length + 1;
  return source.slice(0, start) + replacement + source.slice(end);
}

/** Save new coordinates against the displayed reference without rebinding stale siblings. */
export function bindSangerMsaReference(
  source: string, sectionInfo: SangerMsaSectionInfo, template?: SangerTemplate,
): string {
  if (!template) return source;
  return rewriteSangerMsaYaml(source, sectionInfo, (value) => {
    const fingerprint = computeSangerReferenceFingerprint(template);
    if (value.referenceFingerprint !== undefined && value.referenceFingerprint !== fingerprint) {
      if (value.options && typeof value.options === "object") delete value.options.customTranslations;
      if (Array.isArray(value.layout)) for (const item of value.layout) {
        if (item && typeof item === "object") delete item.manualOffset;
      }
    }
    value.referenceFingerprint = fingerprint;
  });
}
