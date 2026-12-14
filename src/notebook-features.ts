/**
 * notebook-features.ts — Pure feature inventory engine.
 *
 * Bases-first approach to validating demand for promoting features to
 * first-class graph nodes. Walks every plasmid note's already-structured
 * `features:` block and projects them into a flat queryable
 * `FeatureInventoryEntry[]` plus aggregate counts (`countsByPlasmid`,
 * `countsByType`, `countsByName`).
 *
 * The result is consumed by the MCP/HTTP layer (`feature_inventory_build`)
 * and by the "MolBio Bases/Features.base" starter so that users can browse
 * and filter their feature inventory through Obsidian Bases without any
 * graph-node materialization step.
 *
 * Pure module: no Obsidian, no DOM, no fs.
 */

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

/** +1 forward, -1 reverse, 0 unstranded. Mirrors `src/plasmid/types.ts` Strand. */
export type FeatureStrand = 1 | -1 | 0;

/** Group vault hits by feature name so a large plasmid cannot monopolize the first screen. */
export function groupVaultFeatureHits<T extends { feature: { name: string; start: number }; plasmidName: string; plasmidPath: string }>(
  results: readonly T[],
  query: string,
): Array<{ name: string; hits: T[]; plasmidCount: number }> {
  const groups = new Map<string, { name: string; hits: T[]; paths: Set<string> }>();
  for (const hit of results) {
    const name = hit.feature.name || "Unnamed feature";
    const key = name.toLocaleLowerCase();
    let group = groups.get(key);
    if (!group) {
      group = { name, hits: [], paths: new Set() };
      groups.set(key, group);
    }
    group.hits.push(hit);
    group.paths.add(hit.plasmidPath);
  }
  const rank = (name: string): number => {
    if (!query) return 0;
    const lower = name.toLocaleLowerCase();
    return lower === query ? 0 : lower.startsWith(query) ? 1 : lower.includes(query) ? 2 : 3;
  };
  return [...groups.values()]
    .map((group) => ({
      name: group.name,
      hits: group.hits.sort((a, b) => a.plasmidName.localeCompare(b.plasmidName) || a.feature.start - b.feature.start),
      plasmidCount: group.paths.size,
    }))
    .sort((a, b) => rank(a.name) - rank(b.name) || b.plasmidCount - a.plasmidCount || a.name.localeCompare(b.name));
}

/** Minimal feature shape accepted from caller-provided plasmid records. */
export interface FeatureInventoryFeatureLike {
  name?: string;
  type?: string;
  start: number;
  end: number;
  strand?: FeatureStrand;
  color?: string;
  label?: string;
}

/** Minimal plasmid shape accepted from caller-provided plasmid records. */
export interface FeatureInventoryPlasmidLike {
  name: string;
  length: number;
  features?: ReadonlyArray<FeatureInventoryFeatureLike>;
}

export interface FeatureInventoryInput {
  /** Plasmid notes to scan. Each entry: vault path + parsed plasmid block. */
  plasmids: readonly { path: string; plasmid: FeatureInventoryPlasmidLike }[];
}

export interface FeatureInventoryEntry {
  plasmidPath: string;
  plasmidName: string;
  /** 1-based feature index within its plasmid (stable across runs). */
  featureIndex: number;
  /** Feature name. Defaults to `feature_${featureIndex}` when unset. */
  name: string;
  /** Feature type (CDS, promoter, terminator, rep_origin, misc, etc.). */
  type: string;
  /** 1-based inclusive start. */
  start: number;
  /** 1-based inclusive end. */
  end: number;
  /** Strand. Defaults to +1 when unset. */
  strand: FeatureStrand;
  /** Computed length: `end - start + 1` (linear span; may be ≤ 0 on bad input). */
  length: number;
  color?: string;
  label?: string;
}

export interface FeatureInventoryResult {
  entries: FeatureInventoryEntry[];
  /** Per-plasmid feature counts (key: plasmidPath). */
  countsByPlasmid: Record<string, number>;
  /** Per-feature-type aggregate counts. */
  countsByType: Record<string, number>;
  /** Per-feature-name aggregate counts (e.g., "CMV" appearing across plasmids). */
  countsByName: Record<string, number>;
  /** Diagnostics (plasmids with no annotated features, malformed entries, etc.). */
  warnings: string[];
}

// ────────────────────────────────────────────────────────────────────────────
// Public builder
// ────────────────────────────────────────────────────────────────────────────

const DEFAULT_TYPE = "misc_feature";

export function buildFeatureInventory(input: FeatureInventoryInput): FeatureInventoryResult {
  const entries: FeatureInventoryEntry[] = [];
  const countsByPlasmid: Record<string, number> = {};
  const countsByType: Record<string, number> = {};
  const countsByName: Record<string, number> = {};
  const warnings: string[] = [];

  if (!input || !Array.isArray(input.plasmids)) {
    return { entries, countsByPlasmid, countsByType, countsByName, warnings };
  }

  const seenPaths = new Set<string>();

  for (const record of input.plasmids) {
    if (!record || typeof record !== "object") {
      warnings.push("Plasmid record is not an object; skipped");
      continue;
    }
    const path = typeof record.path === "string" ? record.path.trim() : "";
    if (!path) {
      warnings.push("Plasmid record is missing a path; skipped");
      continue;
    }
    if (seenPaths.has(path)) {
      warnings.push(`Plasmid path ${path} appears more than once; later entries are processed but counts may compound`);
    }
    seenPaths.add(path);

    const plasmid = record.plasmid;
    if (!plasmid || typeof plasmid !== "object") {
      warnings.push(`Plasmid ${path} is missing its parsed plasmid block; skipped`);
      continue;
    }

    const plasmidName = typeof plasmid.name === "string" && plasmid.name.trim()
      ? plasmid.name
      : path;
    const features = Array.isArray(plasmid.features) ? plasmid.features : [];

    if (features.length === 0) {
      warnings.push(`Plasmid ${plasmidName} (${path}) has no annotated features`);
      setRecordNumber(countsByPlasmid, path, 0);
      continue;
    }

    let count = 0;
    for (let i = 0; i < features.length; i++) {
      const feature = features[i];
      if (!feature || typeof feature !== "object") {
        warnings.push(`Plasmid ${plasmidName} (${path}) feature #${i + 1} is not an object; skipped`);
        continue;
      }
      const start = toFiniteNumber(feature.start);
      const end = toFiniteNumber(feature.end);
      if (start === null || end === null) {
        warnings.push(
          `Plasmid ${plasmidName} (${path}) feature #${i + 1} has invalid start/end; skipped`,
        );
        continue;
      }
      const featureIndex = i + 1;
      const name = typeof feature.name === "string" && feature.name.trim()
        ? feature.name
        : `feature_${featureIndex}`;
      const type = typeof feature.type === "string" && feature.type.trim()
        ? feature.type
        : DEFAULT_TYPE;
      const strand = normalizeStrand(feature.strand);
      const length = end - start + 1;
      const color = typeof feature.color === "string" && feature.color.trim()
        ? feature.color
        : undefined;
      const label = typeof feature.label === "string" && feature.label.trim()
        ? feature.label
        : undefined;

      const entry: FeatureInventoryEntry = {
        plasmidPath: path,
        plasmidName,
        featureIndex,
        name,
        type,
        start,
        end,
        strand,
        length,
      };
      if (color !== undefined) entry.color = color;
      if (label !== undefined) entry.label = label;
      entries.push(entry);
      count += 1;

      incrementRecordNumber(countsByType, type);
      incrementRecordNumber(countsByName, name);
    }

    incrementRecordNumber(countsByPlasmid, path, count);
  }

  // Sort: plasmidPath ascending, then start ascending, then featureIndex ascending.
  entries.sort((a, b) => {
    if (a.plasmidPath !== b.plasmidPath) {
      return a.plasmidPath < b.plasmidPath ? -1 : 1;
    }
    if (a.start !== b.start) return a.start - b.start;
    return a.featureIndex - b.featureIndex;
  });

  return {
    entries,
    countsByPlasmid: sortedRecord(countsByPlasmid),
    countsByType: sortedRecord(countsByType),
    countsByName: sortedRecord(countsByName),
    warnings,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function normalizeStrand(value: unknown): FeatureStrand {
  if (value === 1 || value === -1 || value === 0) return value;
  if (typeof value === "string") {
    if (value === "+" || value === "+1" || value === "1") return 1;
    if (value === "-" || value === "-1") return -1;
    if (value === "0") return 0;
  }
  return 1;
}

/**
 * Return a new record whose keys are in ascending lexicographic order.
 * Stable JSON-equality is useful for downstream callers (Bases queries,
 * snapshot tests) that compare counts by string equality.
 */
function sortedRecord(record: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  const keys = Object.keys(record).sort();
  for (const key of keys) {
    setRecordNumber(out, key, record[key]);
  }
  return out;
}

function incrementRecordNumber(record: Record<string, number>, key: string, amount = 1): void {
  const previous = Object.prototype.hasOwnProperty.call(record, key) ? record[key] : 0;
  setRecordNumber(record, key, previous + amount);
}

function setRecordNumber(record: Record<string, number>, key: string, value: number): void {
  Object.defineProperty(record, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}
