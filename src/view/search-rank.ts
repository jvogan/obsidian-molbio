/**
 * search-rank.ts — how closely a name matches a search query.
 *
 * The Plasmid library and Notebook both filter by substring over a wide
 * haystack (name, folder, tags, features). This ranks the survivors so the
 * note named exactly "pUC19" comes before "Project_pUC19_edited". Pure and free
 * of `obsidian`, so both views share it and node:test can load it.
 */

/** Rank of a name that does not contain the query (it matched on another field). */
export const NAME_RANK_ELSEWHERE = 4;

/**
 * 0 exact name, 1 name starts with the query, 2 a word in the name starts
 * with it, 3 the name contains it, 4 the match came from another field.
 * Case-insensitive. An empty query ranks everything 0.
 */
export function nameMatchRank(name: string, query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const lower = name.toLowerCase();
  if (lower === q) return 0;
  if (lower.startsWith(q)) return 1;
  let at = lower.indexOf(q, 1);
  if (at < 0) return NAME_RANK_ELSEWHERE;
  while (at > 0) {
    if (isWordStart(name, at)) return 2;
    at = lower.indexOf(q, at + 1);
  }
  return 3;
}

/**
 * A word starts after a separator ("Project_pUC19", "pET 28a") or at a
 * lowercase-to-uppercase step ("myPlasmid").
 */
function isWordStart(name: string, index: number): boolean {
  const prev = name.charAt(index - 1);
  const next = name.charAt(index);
  if (!/[\p{L}\p{N}]/u.test(prev)) return true;
  return /\p{Ll}/u.test(prev) && /\p{Lu}/u.test(next);
}

/**
 * Stable-sort `items` in place by name rank, so rows keep their current
 * (column) order within each rank. Returns `items`. No-op without a query.
 */
export function sortByNameRank<T>(items: T[], query: string, nameOf: (item: T) => string): T[] {
  if (!query.trim()) return items;
  const ranks = new Map<T, number>();
  for (const item of items) ranks.set(item, nameMatchRank(nameOf(item), query));
  return items.sort((a, b) => (ranks.get(a) ?? NAME_RANK_ELSEWHERE) - (ranks.get(b) ?? NAME_RANK_ELSEWHERE));
}

export interface NotebookSearchFields {
  name: string;
  aliases: string[];
  attachments?: string[];
  headings: string[];
  projectFolder?: string;
  /** The note body range inside the normalized search text shared with filtering. */
  body?: Readonly<{ text: string; start: number; end: number }>;
}

function notebookSearchWhitespace(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

export function normalizeNotebookSearchText(value: string): string {
  return notebookSearchWhitespace(value).toLowerCase();
}

export function normalizeNotebookSearchQuery(value: string): string {
  return normalizeNotebookSearchText(value.trim().replace(/^"([\s\S]*)"$/, "$1"));
}

/** Title, aliases/headings, then body; folder matches remain searchable. */
export function notebookMatchRank(fields: NotebookSearchFields, query: string): number {
  const q = normalizeNotebookSearchText(query);
  const title = nameMatchRank(notebookSearchWhitespace(fields.name), q);
  if (title < NAME_RANK_ELSEWHERE) return title;
  if (fields.projectFolder && nameMatchRank(notebookSearchWhitespace(fields.projectFolder), q) === 0) return 0;
  if (fields.aliases.some((value) => nameMatchRank(notebookSearchWhitespace(value), q) < NAME_RANK_ELSEWHERE)
    || fields.headings.some((value) => nameMatchRank(notebookSearchWhitespace(value), q) < NAME_RANK_ELSEWHERE)) return 4;
  const body = fields.body;
  if (body && q.length <= body.end - body.start) {
    const match = body.text.indexOf(q, body.start);
    if (match >= 0 && match + q.length <= body.end) return 5;
  }
  return 6;
}

export function sortByNotebookRank<T>(items: T[], query: string, fieldsOf: (item: T) => NotebookSearchFields): T[] {
  if (!query.trim()) return items;
  const ranks = new Map(items.map((item) => [item, notebookMatchRank(fieldsOf(item), query)]));
  return items.sort((a, b) => ranks.get(a)! - ranks.get(b)!);
}
