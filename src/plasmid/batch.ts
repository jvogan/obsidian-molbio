/**
 * batch.ts — Cross-plasmid batch analysis functions.
 *
 * Zero Obsidian imports. Three pure functions for comparing restriction maps,
 * running digests in bulk, and finding which plasmids contain a given site.
 *
 * All functions operate on pre-parsed Plasmid objects. The caller is
 * responsible for resolving note names → Plasmid instances (e.g. via the
 * HTTP bridge or the batch-ops modal in Obsidian).
 */

import type { Plasmid } from "./types";
import type { DnaMethylationContext, Enzyme } from "./restrict";
import { findRestrictionSites } from "./restrict";
import { simulateDigest, type DigestFragment, type SimulateDigestOptions } from "./digest";

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export interface NamedPlasmid {
  name: string;
  plasmid: Plasmid;
}

export interface RestrictionMapComparison {
  /** Enzyme names that cut ALL plasmids at least once. */
  common: string[];
  /** For each plasmid, enzyme names that cut ONLY that plasmid (not others). */
  uniquePerPlasmid: Record<string, string[]>;
  /** All enzyme names that cut at least one plasmid. */
  allFound: string[];
}

export interface BatchDigestResult {
  name: string;
  fragments: DigestFragment[];
  cutCount: number;
  /** Conservative simulation warnings requiring operator review. */
  warnings: string[];
  /** Enzymes omitted because they cannot be simulated in this substrate context. */
  excludedEnzymes: string[];
  methylationContext: DnaMethylationContext;
  /** Enzymes with a site that ambiguous template bases leave uncertain; not counted as cuts. */
  uncertainEnzymes?: string[];
}

export interface BatchDigestOptions extends Pick<SimulateDigestOptions, "hostMethylation"> {
  /**
   * dam methylation state of every DNA substrate in this batch. Defaults to
   * "unknown", which conservatively excludes methylation-dependent cutters.
   */
  methylationContext?: DnaMethylationContext;
}

// ────────────────────────────────────────────────────────────────────────────
// Pure functions
// ────────────────────────────────────────────────────────────────────────────

/**
 * Compare restriction maps across multiple plasmids.
 *
 * For each plasmid, scans for all sites using the given enzyme set.
 * Returns:
 *   - `common`          — enzymes that cut every plasmid at least once.
 *   - `uniquePerPlasmid`— for each plasmid, enzymes that cut ONLY that plasmid
 *                          (i.e. not present in any other plasmid).
 *   - `allFound`        — enzymes that cut at least one plasmid.
 *
 * Plasmids without a `sequence` field are treated as having zero sites for
 * every enzyme. An empty `plasmids` array returns empty collections.
 */
export function compareRestrictionMaps(
  plasmids: NamedPlasmid[],
  enzymes: Enzyme[],
): RestrictionMapComparison {
  if (plasmids.length === 0 || enzymes.length === 0) {
    return { common: [], uniquePerPlasmid: {}, allFound: [] };
  }

  // For each plasmid build a Set of enzyme names that cut it.
  // Key by index to avoid collisions when two plasmids share the same name.
  const cutsByIndex: Map<number, Set<string>> = new Map();
  for (let pi = 0; pi < plasmids.length; pi++) {
    const { plasmid } = plasmids[pi];
    const cutting = new Set<string>();
    if (plasmid.sequence) {
      const sites = findRestrictionSites(plasmid.sequence, enzymes, plasmid.topology);
      for (const site of sites) {
        if (site.enzyme.digestUnavailableReason) continue;
        cutting.add(site.enzyme.name);
      }
    }
    cutsByIndex.set(pi, cutting);
  }

  // allFound: union of all cutting sets.
  const allFound = new Set<string>();
  for (const cuts of cutsByIndex.values()) {
    for (const e of cuts) allFound.add(e);
  }

  // common: enzymes that appear in every plasmid's cutting set.
  const common: string[] = [];
  for (const e of allFound) {
    if (plasmids.every((_, pi) => cutsByIndex.get(pi)!.has(e))) {
      common.push(e);
    }
  }
  common.sort();

  // uniquePerPlasmid: enzymes present in exactly one plasmid (keyed by name for API compat).
  const uniquePerPlasmid: Record<string, string[]> = {};
  for (let pi = 0; pi < plasmids.length; pi++) {
    const { name } = plasmids[pi];
    const cuts = cutsByIndex.get(pi)!;
    const unique: string[] = [];
    for (const e of cuts) {
      const inOthers = plasmids.some(
        (_, otherIdx) => otherIdx !== pi && cutsByIndex.get(otherIdx)!.has(e),
      );
      if (!inOthers) unique.push(e);
    }
    unique.sort();
    // For duplicate names, suffix with index to prevent key collision.
    const key = uniquePerPlasmid[name] !== undefined ? `${name} (${pi + 1})` : name;
    uniquePerPlasmid[key] = unique;
  }

  return {
    common,
    uniquePerPlasmid,
    allFound: [...allFound].sort(),
  };
}

/**
 * Run a restriction digest across multiple plasmids using the same enzyme set.
 *
 * Plasmids without a `sequence` field will have zero cuts and a single
 * circular/linear uncut fragment returned by `simulateDigest`.
 *
 * @throws If `enzymes` is empty (propagated from `simulateDigest`).
 */
export function batchDigest(
  plasmids: NamedPlasmid[],
  enzymes: Enzyme[],
  options?: BatchDigestOptions,
): BatchDigestResult[] {
  const methylationContext = options?.methylationContext ?? "unknown";
  return plasmids.map(({ name, plasmid }) => {
    const result = simulateDigest(plasmid, { enzymes, ...options, methylationContext });
    return {
      name,
      fragments: result.fragments,
      cutCount: result.cutCount,
      warnings: result.warnings,
      excludedEnzymes: result.excludedEnzymes,
      methylationContext: result.methylationContext,
      ...(result.uncertainEnzymes ? { uncertainEnzymes: result.uncertainEnzymes } : {}),
    };
  });
}

/**
 * Find which plasmids contain at least one recognition site for a given enzyme.
 *
 * Returns the list of plasmid names (in the same order as `plasmids`) that
 * have one or more sites. Plasmids without a sequence are excluded.
 */
export function findPlasmidsWithSite(
  plasmids: NamedPlasmid[],
  enzyme: Enzyme,
): string[] {
  return filterPlasmidsWithSite(plasmids, enzyme).map(({ name }) => name);
}

/** Return the original entries so callers can preserve paths and other identity. */
export function filterPlasmidsWithSite<T extends NamedPlasmid>(
  plasmids: T[],
  enzyme: Enzyme,
): T[] {
  const result: T[] = [];
  for (const entry of plasmids) {
    const { plasmid } = entry;
    if (!plasmid.sequence) continue;
    const sites = findRestrictionSites(plasmid.sequence, [enzyme], plasmid.topology);
    if (sites.length > 0) {
      result.push(entry);
    }
  }
  return result;
}
