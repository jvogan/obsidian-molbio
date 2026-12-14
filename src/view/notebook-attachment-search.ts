import type { CachedMetadata } from "obsidian";
import { markdownPlainText } from "../../addons/gbrain/src/markdown-plain-text.mjs";
import { isResearchFrontmatterPrivate } from "../notebook-research";
import { parseSourceFrontmatter } from "../util/source-frontmatter";
import { entryAttachmentFormat } from "./notebook-entry-links";

const NOTEBOOK_ATTACHMENT_RECHECK_LIMIT = 256 * 1024;

function notebookAttachmentPath(link: string, wiki: boolean): string {
  let target = link.split("#", 1)[0];
  if (!wiki) {
    try { target = decodeURIComponent(target); } catch { /* Keep a literal percent sign. */ }
  }
  return /^(?:[a-z][\w+.-]*:|\/\/)/i.test(target) ? "" : target;
}

export function notebookAttachmentNames(
  cache: CachedMetadata | null,
  source?: string,
  inScope?: (path: string) => boolean,
): string[] | undefined {
  if (!cache?.links?.length && !cache?.embeds?.length) return;
  const names = new Set<string>();
  const shifted = new Map<string, string>();
  let boundedSource: string | undefined;
  for (const { link, original, position } of [...(cache.links ?? []), ...(cache.embeds ?? [])]) {
    const target = notebookAttachmentPath(link, /^!?\[\[/.test(original));
    const name = target.slice(target.lastIndexOf("/") + 1);
    if (!entryAttachmentFormat(name)) continue;
    // The vault can publish the note bytes before Obsidian updates its links.
    if (source !== undefined && position && source.slice(position.start.offset, position.end.offset) !== original) {
      boundedSource ??= source.slice(0, NOTEBOOK_ATTACHMENT_RECHECK_LIMIT);
      if (boundedSource.includes(original) && inScope?.(target)) shifted.set(target, name);
    } else {
      names.add(name);
    }
  }
  if (shifted.size && boundedSource && source !== undefined) {
    const wholeLines = source.length > boundedSource.length
      ? boundedSource.slice(0, Math.max(0, boundedSource.lastIndexOf("\n")))
      : boundedSource;
    const fm = parseSourceFrontmatter(wholeLines);
    if (!fm.present || (fm.frontmatter && !isResearchFrontmatterPrivate(fm.frontmatter))) {
      const body = wholeLines.replace(/^\uFEFF?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/, "");
      for (const { destination } of markdownPlainText(body, { mapped: false }).links) {
        const target = notebookAttachmentPath(destination.replace(/^\[\[|\]\]$/g, ""), destination.startsWith("[["));
        const name = shifted.get(target);
        if (name) names.add(name);
      }
    }
  }
  return names.size ? [...names] : undefined;
}
