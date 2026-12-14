import type { VaultPlasmid } from "../vault-utils";

export interface MsaSourceMatchGroups {
  /** Sources that can be aligned immediately. */
  ready: VaultPlasmid[];
  /** Matching records that need sequence recovery before they can be used. */
  needsSequence: VaultPlasmid[];
}

/**
 * A parsed plasmid is MSA-ready only when it carries non-whitespace bases.
 * `hasSequence` is an index hint, but the parsed sequence is the source of
 * truth so an incomplete/stale index entry never becomes a selectable source.
 */
export function hasUsableMsaSourceSequence(source: VaultPlasmid): boolean {
  return (source.plasmid.sequence?.trim().length ?? 0) > 0;
}

/**
 * Split vault search results into immediately usable and repairable sources.
 * Sequence-less notes are intentionally excluded from `ready`: the MSA modal
 * renders them as explicit Add-sequence actions rather than choices that fail
 * only after the user presses Align.
 */
export function searchMsaVaultSources(
  sources: VaultPlasmid[],
  query: string,
  limit = 8,
): MsaSourceMatchGroups {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const cappedLimit = Math.max(0, Math.floor(limit));
  const ready: VaultPlasmid[] = [];
  const needsSequence: VaultPlasmid[] = [];

  for (const source of sources) {
    const searchable = `${source.name}\n${source.path}\n${source.folder}`.toLocaleLowerCase();
    if (normalizedQuery && !searchable.includes(normalizedQuery)) continue;

    const destination = hasUsableMsaSourceSequence(source) ? ready : needsSequence;
    if (destination.length < cappedLimit) destination.push(source);
  }

  return { ready, needsSequence };
}

export type MsaSuggestionNavigationKey = "ArrowDown" | "ArrowUp" | "Home" | "End";

/** Return the next roving option index for a listbox navigation key. */
export function nextMsaSuggestionIndex(
  currentIndex: number,
  optionCount: number,
  key: MsaSuggestionNavigationKey,
): number | null {
  if (optionCount <= 0) return null;
  if (key === "Home") return 0;
  if (key === "End") return optionCount - 1;
  if (key === "ArrowDown") {
    return currentIndex < 0 ? 0 : Math.min(optionCount - 1, currentIndex + 1);
  }
  return currentIndex < 0 ? optionCount - 1 : Math.max(0, currentIndex - 1);
}

// @ts-expect-error TS5097 -- native source-option tests import the pure helper directly.
export { rotateCircularMsaInputs } from "../plasmid/msa-input-preparation.ts";
