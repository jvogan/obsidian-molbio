/**
 * restriction-heatmap.ts — Pure engine for restriction-enzyme × plasmid cut-count heatmap.
 *
 * For a set of plasmids and a set of restriction enzymes, computes a matrix
 * where each cell is the number of recognition sites of an enzyme on a
 * plasmid. The downstream UI renders this as a coloured table; this module
 * has zero DOM/Obsidian/fs dependencies so it can be unit-tested in plain
 * Node and reused by export tooling.
 *
 * ### Behaviour
 *
 * - Plasmids without a sequence are dropped from the output, with one
 *   warning per dropped name.
 * - Enzyme names are matched case-insensitively against `ALL_ENZYMES` from
 *   `restrict.ts`. Unknown names produce a warning but do not abort; their
 *   column is omitted from the result.
 * - Duplicate enzyme names (case-insensitive) are de-duplicated, preserving
 *   the first occurrence (and its casing).
 * - Cut counts are derived from `findRestrictionSites` so palindromic vs.
 *   non-palindromic semantics match the rest of the codebase exactly: a
 *   palindromic 4-cutter on a plasmid returns a count of 4 (one per top-
 *   strand site), and a non-palindromic enzyme on a plasmid where it
 *   matches twice on each strand returns 4. We pass each plasmid's enzyme
 *   list through a single bulk scan so the per-pair work is a tally pass.
 *
 * ### Summary
 *
 * - `maxCount`           — global maximum cut count across the whole matrix.
 * - `enzymeMaxCount[i]`  — max count for enzyme `i` across plasmids.
 * - `enzymeMinCount[i]`  — min count for enzyme `i` across plasmids.
 * - `enzymeUniqueCutters` — names of enzymes whose count is exactly 1 on at
 *   least one plasmid (these are the canonical "single cutters" you'd use
 *   to linearise a vector).
 */

import { resolveEnzymeSelectionDetailed, type Enzyme } from "./restrict";
import { getCachedRestrictionSites } from "./restriction-site-cache";

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export interface RestrictionHeatmapPlasmidInput {
  name: string;
  sequence: string;
  circular?: boolean;
}

export interface RestrictionHeatmapInput {
  plasmids: readonly RestrictionHeatmapPlasmidInput[];
  enzymes: readonly string[];
}

export interface RestrictionHeatmapPlasmid {
  name: string;
  length: number;
  circular: boolean;
}

export interface RestrictionHeatmapSummary {
  maxCount: number;
  enzymeMaxCount: number[];
  enzymeMinCount: number[];
  enzymeUniqueCutters: string[];
}

export interface RestrictionHeatmapResult {
  enzymes: string[];
  plasmids: RestrictionHeatmapPlasmid[];
  matrix: number[][];
  summary: RestrictionHeatmapSummary;
  warnings: string[];
}

// ────────────────────────────────────────────────────────────────────────────
// Core
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build a restriction-enzyme × plasmid heatmap from the given inputs.
 *
 * Pure: no DOM / Obsidian / fs / network calls. Stable order: rows follow
 * the input plasmid order; columns follow the input enzyme order (after
 * de-duplication and dropping unknown names).
 */
export function buildRestrictionHeatmap(
  input: RestrictionHeatmapInput,
): RestrictionHeatmapResult {
  const warnings: string[] = [];

  // ── Resolve enzymes ────────────────────────────────────────────────────
  const validEnzymeNames = input.enzymes.filter(
    (raw): raw is string => typeof raw === "string" && raw.trim().length > 0,
  );
  const resolved = resolveEnzymeSelectionDetailed(validEnzymeNames, []);
  const resolvedEnzymes: Enzyme[] = resolved.enzymes;
  const resolvedNames = resolvedEnzymes.map((enzyme) => enzyme.name);
  for (const unknown of resolved.unknownNames) {
    warnings.push(`Unknown enzyme "${unknown}" — skipped.`);
  }
  for (const enzyme of resolvedEnzymes) {
    if (enzyme.digestUnavailableReason) warnings.push(`${enzyme.name}: ${enzyme.digestUnavailableReason}`);
  }

  // ── Resolve plasmids ───────────────────────────────────────────────────
  const plasmids: RestrictionHeatmapPlasmid[] = [];
  const validPlasmidInputs: RestrictionHeatmapPlasmidInput[] = [];

  const seenPlasmidNames = new Set<string>();

  for (const p of input.plasmids) {
    if (!p || typeof p.name !== "string" || !p.name.trim()) {
      warnings.push("Plasmid without a name — skipped.");
      continue;
    }
    const name = p.name.trim();
    if (seenPlasmidNames.has(name)) {
      warnings.push(`Duplicate plasmid name "${name}" — only first kept.`);
      continue;
    }
    seenPlasmidNames.add(name);

    if (typeof p.sequence !== "string" || p.sequence.length === 0) {
      warnings.push(`Plasmid "${name}" has no sequence — skipped.`);
      continue;
    }
    const circular = p.circular !== false; // default circular when omitted
    plasmids.push({
      name,
      length: p.sequence.length,
      circular,
    });
    validPlasmidInputs.push({
      name,
      sequence: p.sequence,
      circular,
    });
  }

  // ── Build matrix ───────────────────────────────────────────────────────
  const enzymeCount = resolvedEnzymes.length;
  const matrix: number[][] = [];

  // Pre-compute per-enzyme name → column index lookup for tallying.
  const enzymeColumn = new Map<string, number>();
  for (let i = 0; i < resolvedEnzymes.length; i++) {
    enzymeColumn.set(resolvedEnzymes[i].name, i);
  }

  for (const plasmid of validPlasmidInputs) {
    const row = new Array<number>(enzymeCount).fill(0);

    if (enzymeCount > 0) {
      const topology: "circular" | "linear" = plasmid.circular ? "circular" : "linear";
      const sites = getCachedRestrictionSites(plasmid.sequence, resolvedEnzymes, topology);
      for (const site of sites) {
        if (site.enzyme.digestUnavailableReason) continue;
        const col = enzymeColumn.get(site.enzyme.name);
        if (col !== undefined) {
          row[col] += 1;
        }
      }
    }

    matrix.push(row);
  }

  // ── Summary ────────────────────────────────────────────────────────────
  const summary = computeSummary(matrix, resolvedNames);

  return {
    enzymes: resolvedNames,
    plasmids,
    matrix,
    summary,
    warnings,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Internals
// ────────────────────────────────────────────────────────────────────────────

function computeSummary(
  matrix: number[][],
  enzymeNames: readonly string[],
): RestrictionHeatmapSummary {
  const enzymeCount = enzymeNames.length;
  const enzymeMaxCount = new Array<number>(enzymeCount).fill(0);
  const enzymeMinCount = new Array<number>(enzymeCount).fill(0);
  let maxCount = 0;

  // No plasmids → all-zero summaries.
  if (matrix.length === 0 || enzymeCount === 0) {
    return {
      maxCount: 0,
      enzymeMaxCount,
      enzymeMinCount,
      enzymeUniqueCutters: [],
    };
  }

  // Initialise min to first row.
  for (let c = 0; c < enzymeCount; c++) {
    const v = matrix[0][c] ?? 0;
    enzymeMaxCount[c] = v;
    enzymeMinCount[c] = v;
    if (v > maxCount) maxCount = v;
  }

  // Aggregate remaining rows.
  for (let r = 1; r < matrix.length; r++) {
    for (let c = 0; c < enzymeCount; c++) {
      const v = matrix[r][c] ?? 0;
      if (v > enzymeMaxCount[c]) enzymeMaxCount[c] = v;
      if (v < enzymeMinCount[c]) enzymeMinCount[c] = v;
      if (v > maxCount) maxCount = v;
    }
  }

  // Unique-cutter enzymes: any enzyme that has exactly one site on at least
  // one plasmid in the input set. Preserve enzyme column order.
  const uniqueCutters: string[] = [];
  for (let c = 0; c < enzymeCount; c++) {
    let hasUnique = false;
    for (let r = 0; r < matrix.length; r++) {
      if (matrix[r][c] === 1) {
        hasUnique = true;
        break;
      }
    }
    if (hasUnique) uniqueCutters.push(enzymeNames[c]);
  }

  return {
    maxCount,
    enzymeMaxCount,
    enzymeMinCount,
    enzymeUniqueCutters: uniqueCutters,
  };
}
