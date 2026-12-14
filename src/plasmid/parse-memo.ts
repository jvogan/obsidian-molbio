/**
 * Shared-parse memo for the three "open a plasmid note" readers.
 *
 * Opening a plasmid note runs `parsePlasmidBlock` up to three times on the
 * same block text: the inline `plasmid` code-block processor (main.ts), the
 * classic PlasmidView side panel (`refreshFromActiveLeaf`), and the
 * Molecular Workbench (`refreshFromFile`). Each parse is a full YAML parse
 * plus feature normalisation — cheap once, wasteful three times over on
 * every note switch.
 *
 * This module is a narrow memo for exactly those three call sites. It is
 * NOT wired into `parsePlasmidBlock` itself: the ~40 other call sites
 * (modals, http-bridge race paths that deliberately re-parse live source
 * inside `vault.process` callbacks) must keep getting a fresh parse of
 * whatever exact string they hand in, with no chance of a stale/shared
 * result leaking into a compare-and-swap path.
 *
 * Safety: `parsePlasmidBlock` builds a fresh `Plasmid` (and fresh nested
 * arrays/objects) on every call and never mutates a previously returned
 * result, and none of the three shared call sites mutate the `ParseResult`
 * they receive — they only read it (spread copies for anything that needs
 * reordering). Sharing one `ParseResult` object between them for the same
 * source string is therefore safe.
 */

import { parsePlasmidBlock } from "./parse";
import type { ParseResult } from "./types";

const PARSE_MEMO_MAX_ENTRIES = 64;

const memo = new Map<string, ParseResult>();

/**
 * Cache key for a block string.
 *
 * The inline code-block processor hands `parsePlasmidBlockShared` the exact
 * fence body Obsidian gives its `registerMarkdownCodeBlockProcessor`
 * callback. The two views instead extract the block via
 * `extractPlasmidBlockBody`, which — because it slices up to the start of
 * the closing-fence *line* — always retains the newline that terminates the
 * block's last content line. Obsidian's inline-processor contract does not
 * guarantee that same trailing newline is retained. When the only
 * difference between two callers' strings for an otherwise-unchanged block
 * is that one boundary newline, they are the same block and should share a
 * cache slot — so the key (never the string handed to `parsePlasmidBlock`)
 * strips at most one trailing `\r?\n`. This cannot change what gets parsed:
 * a cache miss always calls `parsePlasmidBlock` with the caller's original,
 * un-normalised string.
 */
function memoKey(source: string): string {
  return source.replace(/\r?\n$/, "");
}

function touch(key: string, result: ParseResult): ParseResult {
  memo.delete(key);
  memo.set(key, result);
  while (memo.size > PARSE_MEMO_MAX_ENTRIES) {
    const oldest = memo.keys().next().value;
    if (oldest === undefined) break;
    memo.delete(oldest);
  }
  return result;
}

/**
 * Parse a plasmid block, reusing a recent result for the same block text.
 *
 * Call this ONLY from the three open-path readers described above. Every
 * other `parsePlasmidBlock` call site must keep calling the parser directly
 * so it always gets a fresh parse of exactly the string it passed in.
 */
export function parsePlasmidBlockShared(source: string): ParseResult {
  const key = memoKey(source);
  const cached = memo.get(key);
  if (cached !== undefined) return touch(key, cached);
  return touch(key, parsePlasmidBlock(source));
}

/** Shallow-clone a ParseResult when a caller needs an isolated mutable copy. */
export function cloneParseResultShallow(result: ParseResult): ParseResult {
  if (!result.ok) return { ok: false, errors: result.errors.slice() };
  return {
    ok: true,
    plasmid: {
      ...result.plasmid,
      features: result.plasmid.features.slice(),
    },
  };
}

/** Test-only: reset the memo so cases don't leak state across each other. */
export function clearPlasmidBlockSharedMemoForTests(): void {
  memo.clear();
}

/** Test-only: current memo occupancy. */
export function plasmidBlockSharedMemoSizeForTests(): number {
  return memo.size;
}
