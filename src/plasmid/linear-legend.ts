/**
 * linear-legend.ts — Pure helpers for the feature legend strip.
 *
 * Kept as a separate module so the helpers can be tested without DOM or Obsidian.
 */

import type { Feature } from "./types";
import type { LinearLayout } from "./linear-layout";
import { colorVarForFeature } from "./colors";
import { graphemes } from "../util/graphemes";

// ────────────────────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────────────────────

/** One entry in the legend strip. */
export interface LegendEntry {
  name: string;
  displayName: string;
  color: string;
  strandIndicator: string;
  start: number;
  end: number;
  feature: Feature;
}

// ────────────────────────────────────────────────────────────────────────────
// Pure helpers
// ────────────────────────────────────────────────────────────────────────────

/** Return "→" for +1, "←" for -1, "" for 0 (or other). */
export function strandIndicator(strand: number): string {
  if (strand === 1) return "→";
  if (strand === -1) return "←";
  return "";
}

/**
 * Truncate `name` to at most `maxChars` characters.
 * If truncated, the last character is replaced with "…".
 */
export function truncateName(name: string, maxChars: number): string {
  const chars = graphemes(name);
  if (chars.length > maxChars) {
    return chars.slice(0, Math.max(0, maxChars - 1)).join("") + "…";
  }
  return name;
}

/**
 * Build legend entries from a feature array.
 * Returns an empty array when `features` is null/undefined/empty.
 */
export function buildLegendEntries(features: Feature[] | null | undefined): LegendEntry[] {
  if (!features || features.length === 0) return [];
  return features.map((f, i) => ({
    name: f.name,
    // Was `truncateName(f.name, 16)`; bumped to 24 to match the
    // companion `.molbio-seq-legend-name { max-width: 24ch }` cap.  At
    // 16 the JS would silently chop "Stacked CDS alpha" (17ch) and
    // "kanamycin-resistance" (20ch) BEFORE the CSS ever saw them, so
    // the CSS bump alone wouldn't have helped.  24 covers canonical
    // molbio names; the title attribute still surfaces the full name.
    displayName: truncateName(f.name, 24),
    color: f.color ?? `var(${colorVarForFeature(i)}, var(--text-muted))`,
    strandIndicator: strandIndicator(f.strand),
    start: f.start,
    end: f.end,
    feature: f,
  }));
}

/**
 * Collect unique enzyme names from all rows in a layout.
 * Case-preserving; order is first-occurrence order across rows.
 */
export function getUniqueEnzymesFromLayout(layout: LinearLayout): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const row of layout.rows) {
    for (const site of row.restrictionSites ?? []) {
      if (!seen.has(site.enzyme)) {
        seen.add(site.enzyme);
        result.push(site.enzyme);
      }
    }
  }
  return result;
}

/**
 * Return the first restriction site matching `enzymeName` (case-insensitive).
 * Returns `{ offset: number }` where offset is the 0-based range offset,
 * or null if not found.
 */
export function findFirstEnzymeSite(
  layout: LinearLayout,
  enzymeName: string,
): { offset: number } | null {
  const target = enzymeName.toLowerCase();
  for (const row of layout.rows) {
    for (const site of row.restrictionSites ?? []) {
      if (site.enzyme.toLowerCase() === target) {
        // site.position is 1-based absolute; convert to 0-based range offset.
        const offset = site.position - layout.rangeStart;
        return { offset };
      }
    }
  }
  return null;
}
