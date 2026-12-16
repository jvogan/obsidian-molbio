/**
 * A note that says it is a plasmid but has no map yet.
 *
 * A person can make a construct note by hand: front matter `type: plasmid`
 * (or `molbio-kind: plasmid`), a title and some prose. Such a note has no
 * `plasmid` block, so it has no map. These helpers say whether a note is in
 * that state and add the block that "Add sequence" builds, keeping every
 * other byte of the note.
 */
// @ts-expect-error TS5097 -- test-runtime-compatible explicit TypeScript path.
import { parseDocument } from "./plasmid/yaml-browser.ts";
// @ts-expect-error TS5097 -- test-runtime-compatible explicit TypeScript path.
import { classifyNotebookKind } from "./notebook-classify.ts";

const FRONTMATTER = /^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;
import { extractFirstPlasmidBlock } from "./vault-utils";

/**
 * Whether the body opens a fence whose language is `plasmid`, closed or not,
 * outside any other fence: a note with one is never given a second. A fence
 * line inside a property value or inside a Markdown example does not count.
 */
function bodyHasPlasmidFence(body: string): boolean {
  let open: { ch: string; len: number } | null = null;
  for (const raw of body.split("\n")) {
    const fence = /^[ \t]{0,3}(`{3,}|~{3,})(.*?)\r?$/.exec(raw);
    if (open) {
      if (fence && fence[1][0] === open.ch && fence[1].length >= open.len && !fence[2].trim()) open = null;
      continue;
    }
    if (!fence) continue;
    const info = fence[2].trim();
    if (fence[1][0] === "`" && info.includes("`")) continue;
    if (/^plasmid(?:\s|$)/.test(info)) return true;
    open = { ch: fence[1][0], len: fence[1].length };
  }
  return false;
}

function frontmatterOf(text: string): Record<string, unknown> | null {
  const match = FRONTMATTER.exec(text);
  if (!match?.[1]) return null;
  try {
    const doc = parseDocument(match[1], { logLevel: "silent" });
    if (doc.errors.length) return null;
    const value = doc.toJS({ maxAliasCount: 50 });
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/**
 * True when the note's properties say it is a plasmid and it has no
 * `plasmid` block. The Notebook's own classifier decides what "says it is a
 * plasmid" means, so every surface agrees with the Notebook.
 */
export function plasmidNoteNeedsSequence(text: string): boolean {
  const fm = FRONTMATTER.exec(text);
  if (bodyHasPlasmidFence(fm ? text.slice(fm[0].length) : text) || extractFirstPlasmidBlock(text) !== null) return false;
  const frontmatter = frontmatterOf(text);
  if (!frontmatter) return false;
  // The properties alone decide: a fence mentioned in prose makes no note a plasmid.
  return classifyNotebookKind({ frontmatter, content: "" }) === "plasmid";
}

/** The name a new map takes: the note's `name` property, else its file name. */
export function plasmidNoteSetupName(text: string, basename: string): string {
  const name = frontmatterOf(text)?.name;
  return typeof name === "string" && name.trim() ? name.trim() : basename;
}

/** The note's stated topology, when its properties give one. */
export function plasmidNoteSetupTopology(text: string): "circular" | "linear" | null {
  const fm = frontmatterOf(text);
  for (const key of ["molbio-topology", "topology"]) {
    const value = fm?.[key];
    if (typeof value === "string" && /^(circular|linear)$/i.test(value.trim())) {
      return value.trim().toLowerCase() as "circular" | "linear";
    }
  }
  return null;
}

/**
 * Where a new block goes: after the front matter, or after the note's
 * title heading when that is the first thing in the body, so the map leads
 * the note the way it does in a note MolBio made.
 */
export function plasmidBlockInsertOffset(text: string): number {
  const fm = FRONTMATTER.exec(text);
  const bodyStart = fm ? fm[0].length : 0;
  let at = bodyStart;
  while (at < text.length) {
    const end = text.indexOf("\n", at);
    const lineEnd = end === -1 ? text.length : end + 1;
    const line = text.slice(at, end === -1 ? text.length : end).replace(/\r$/, "");
    if (line.trim()) return /^#[ \t]+\S/.test(line) ? lineEnd : bodyStart;
    at = lineEnd;
  }
  return bodyStart;
}

/**
 * The note with `block` added at {@link plasmidBlockInsertOffset}, set off by
 * blank lines and written with the note's own line ending. Nothing outside
 * the insertion changes.
 */
export function insertPlasmidBlock(text: string, block: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const at = plasmidBlockInsertOffset(text);
  const before = text.slice(0, at);
  const after = text.slice(at);
  const body = block.replace(/\r?\n/g, eol);
  const lead = before.length === 0 ? "" : before.endsWith("\n") ? eol : eol + eol;
  const trail = after.length === 0 || after.startsWith(eol) ? eol : eol + eol;
  return before + lead + body + trail + after;
}
