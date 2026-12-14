import type { App, TFile, CachedMetadata } from "obsidian";
import { classifyNotebookKind } from "../notebook-classify";
import { isRepairStubFrontmatter } from "../notebook-repair-policy";

/**
 * A saved alignment result: a pairwise "Save as note" or MSA "Save report"
 * (`kind: alignment`), or a hand-made alignment note (`type: molbio-alignment`).
 */
export function isAlignmentResult(fm: Record<string, unknown> | null | undefined): boolean {
  if (!fm) return false;
  const is = (value: unknown, expected: string) => typeof value === "string" && value.trim().toLowerCase() === expected;
  return is(fm["molbio-kind"], "alignment") || is(fm.kind, "alignment") || is(fm.type, "molbio-alignment");
}

/** Kinds of MolBio note that hold a molecule, a record of stock or a result rather than an entry. */
const NOT_ENTRY_KINDS = new Set(["plasmid", "protein", "primer-library", "operation-report", "msa", "cloning-canvas", "provenance", "trace", "inventory"]);

/**
 * Whether a note's properties make it a notebook entry or project that items
 * can be added to: a MolBio note (identity, kind or research kind) that is not
 * a construct, protein, primer list, stock, trace or saved result.
 */
export function isNotebookEntryFrontmatter(fm: Record<string, unknown> | null | undefined): boolean {
  if (!fm) return false;
  const has = (key: string) => Object.prototype.hasOwnProperty.call(fm, key);
  const molbio = has("molbio_id") || has("molbio-id") || has("molbio-kind") || has("molbio-research-kind")
    || (typeof fm.type === "string" && /^molbio-/i.test(fm.type.trim()));
  if (!molbio || isAlignmentResult(fm)) return false;
  const kind = classifyNotebookKind({ frontmatter: fm });
  // A "Primer / oligo record" entry declares `primer`; a primer list holds `primers:` rows.
  if (kind === "primer-library" && fm["molbio-kind"] === "primer" && !Array.isArray(fm.primers)) return true;
  return !NOT_ENTRY_KINDS.has(kind);
}

/** Whether a note's properties say it is a project. */
export function isProjectFrontmatter(fm: Record<string, unknown> | null | undefined): boolean {
  return !!fm && classifyNotebookKind({ frontmatter: fm }) === "project";
}

/** Whether a note of this kind can appear in a project's Entries list. */
export function isProjectEntryFrontmatter(fm: Record<string, unknown> | null | undefined): boolean {
  if (!fm || fm["molbio-template-label"] || isRepairStubFrontmatter(fm)) return false;
  const kind = classifyNotebookKind({ frontmatter: fm });
  return kind === "experiment" || kind === "protocol" || (kind !== "project" && isNotebookEntryFrontmatter(fm));
}

/** Resolve the links in one property, relative to the note that contains it. */
export function entryPropertyTargets(app: App, file: TFile, cache: CachedMetadata | null, key: string): TFile[] {
  const property: unknown = cache?.frontmatter?.[key];
  if (property == null) return [];
  const values: unknown[] = Array.isArray(property) ? property : [property];
  const links = values.flatMap((value, i) => {
    if (typeof value !== "string") return [];
    const wiki = /^\s*\[\[([^\]|]+)(?:\|[^\]]*)?\]\]\s*$/.exec(value);
    if (wiki) return [wiki[1]];
    const cacheKey = Array.isArray(property) ? `${key}.${i}` : key;
    return (cache?.frontmatterLinks ?? []).filter((link) => link.key === cacheKey && link.original === value.trim())
      .map((link) => link.link);
  });
  const targets = new Map<string, TFile>();
  for (const link of links) {
    const path = link.split("#", 1)[0].trim();
    if (!path) continue;
    const target = app.metadataCache.getFirstLinkpathDest(path, file.path);
    if (target?.extension === "md") targets.set(target.path, target);
  }
  return [...targets.values()];
}

/** Shared membership rule for the Entries card and a source-checked Share preview. */
export function entryProjectPaths(app: App, inScope: (path: string) => boolean, file: TFile, cache: CachedMetadata | null): string[] {
  const fm = cache?.frontmatter;
  if (file.extension !== "md" || !inScope(file.path) || !fm?.project || !isProjectEntryFrontmatter(fm)) return [];
  return entryPropertyTargets(app, file, cache, "project").map(target => target.path).filter(inScope);
}

/** Cache assists with link syntax only. Membership and privacy use the caller's captured source properties. */
export function sourceEntryProjectPaths(app: App, inScope: (path: string) => boolean, file: TFile, frontmatter: Record<string, unknown>): string[] {
  return entryProjectPaths(app, inScope, file, { frontmatter, frontmatterLinks: app.metadataCache.getFileCache(file)?.frontmatterLinks });
}
