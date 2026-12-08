import { findEnzyme, type Enzyme } from "./restrict";

export interface SavedRestrictionEnzymeSet {
  name: string;
  enzymes: string[];
}

export type SavedEnzymeSetMutationReason = "save-set" | "delete-set";

export type SavedEnzymeSetNameResult =
  | { ok: true; name: string }
  | { ok: false; message: string };

export type SavedEnzymeSetDeleteResult =
  | { ok: true; sets: SavedRestrictionEnzymeSet[]; deleted: SavedRestrictionEnzymeSet }
  | { ok: false; message: string };

export type SavedEnzymeNameResolver = (name: string) => Enzyme | null;

/**
 * A saved set that could not be resolved without changing its meaning.
 *
 * Persisted settings may outlive a custom-enzyme definition (or may have
 * been hand-edited).  Callers that perform scientific work should inspect
 * these records instead of treating a partially-resolved set as valid.
 */
export interface SavedEnzymeSetResolutionIssue {
  name: string;
  unknownEnzymes: string[];
  message: string;
}

export interface SavedEnzymeSetInspection {
  /** Sets whose every persisted enzyme name resolved successfully. */
  sets: SavedRestrictionEnzymeSet[];
  /** Invalid sets are kept as diagnostics rather than silently reduced. */
  issues: SavedEnzymeSetResolutionIssue[];
}

const RESERVED_SAVED_ENZYME_SET_NAMES = new Set(["common", "all"]);

export function normalizeSavedEnzymeSetName(rawName: string): SavedEnzymeSetNameResult {
  const name = rawName.trim();
  if (!name) {
    return { ok: false, message: '"name" must be a non-empty enzyme-set name.' };
  }
  if (RESERVED_SAVED_ENZYME_SET_NAMES.has(name.toLowerCase())) {
    return { ok: false, message: '"common" and "all" are reserved built-in enzyme-set names.' };
  }
  return { ok: true, name };
}

export function sanitizeSavedEnzymeSets(
  rawSets: readonly unknown[] | undefined | null,
  resolveEnzyme: SavedEnzymeNameResolver = findEnzyme,
): SavedRestrictionEnzymeSet[] {
  if (!Array.isArray(rawSets)) return [];
  const sanitized: SavedRestrictionEnzymeSet[] = [];
  for (const raw of rawSets) {
    if (!raw || typeof raw !== "object") continue;
    const record = raw as { name?: unknown; enzymes?: unknown };
    if (typeof record.name !== "string" || !Array.isArray(record.enzymes)) continue;
    const nameResult = normalizeSavedEnzymeSetName(record.name);
    if (!nameResult.ok) continue;
    const enzymes = canonicalSavedEnzymeNames(record.enzymes, resolveEnzyme);
    if (enzymes.length === 0) continue;
    sanitized.push({ name: nameResult.name, enzymes });
  }
  return dedupeSavedEnzymeSets(sanitized);
}

/**
 * Inspect persisted saved enzyme sets without silently dropping unknown
 * enzymes from an otherwise valid set.
 *
 * `sanitizeSavedEnzymeSets` preserves unresolved names so settings migration
 * cannot destroy the user's source data. Digest, map-overlay, and other
 * scientific callers should use this inspection result: an issue excludes the
 * whole set from `sets`, so no analysis can accidentally run against a
 * reduced enzyme selection, while the original unknown names remain visible
 * to the caller.
 */
export function inspectSavedEnzymeSets(
  rawSets: readonly unknown[] | undefined | null,
  resolveEnzyme: SavedEnzymeNameResolver = findEnzyme,
): SavedEnzymeSetInspection {
  if (!Array.isArray(rawSets)) return { sets: [], issues: [] };

  const sets: SavedRestrictionEnzymeSet[] = [];
  const issues: SavedEnzymeSetResolutionIssue[] = [];
  for (const raw of rawSets) {
    if (!raw || typeof raw !== "object") continue;
    const record = raw as { name?: unknown; enzymes?: unknown };
    if (typeof record.name !== "string" || !Array.isArray(record.enzymes)) continue;
    const nameResult = normalizeSavedEnzymeSetName(record.name);
    if (!nameResult.ok) continue;

    const unknownEnzymes: string[] = [];
    const seenUnknown = new Set<string>();
    const canonical: string[] = [];
    const seen = new Set<string>();
    for (const rawEnzyme of record.enzymes) {
      if (typeof rawEnzyme !== "string") continue;
      const trimmed = rawEnzyme.trim();
      if (!trimmed) continue;
      const enzyme = resolveEnzyme(trimmed);
      if (!enzyme) {
        const key = trimmed.toLowerCase();
        if (!seenUnknown.has(key)) {
          seenUnknown.add(key);
          unknownEnzymes.push(trimmed);
        }
        continue;
      }
      const key = enzyme.name.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        canonical.push(enzyme.name);
      }
    }

    if (unknownEnzymes.length > 0) {
      issues.push({
        name: nameResult.name,
        unknownEnzymes,
        message: `Saved enzyme set "${nameResult.name}" contains unknown enzyme(s): ${unknownEnzymes.join(", ")}. The set was not loaded.`,
      });
      continue;
    }
    if (canonical.length === 0) continue;
    sets.push({ name: nameResult.name, enzymes: canonical });
  }

  return {
    sets: dedupeSavedEnzymeSets(sets),
    issues,
  };
}

export function upsertSavedEnzymeSet(
  rawSets: readonly SavedRestrictionEnzymeSet[],
  entry: SavedRestrictionEnzymeSet,
  resolveEnzyme: SavedEnzymeNameResolver = findEnzyme,
): SavedRestrictionEnzymeSet[] {
  const nameResult = normalizeSavedEnzymeSetName(entry.name);
  if (!nameResult.ok) return sanitizeSavedEnzymeSets(rawSets, resolveEnzyme);
  const enzymes = canonicalSavedEnzymeNames(entry.enzymes, resolveEnzyme);
  if (enzymes.length === 0) return sanitizeSavedEnzymeSets(rawSets, resolveEnzyme);
  const lowerName = nameResult.name.toLowerCase();
  return [
    { name: nameResult.name, enzymes },
    ...sanitizeSavedEnzymeSets(rawSets, resolveEnzyme).filter((set) => set.name.toLowerCase() !== lowerName),
  ];
}

export function deleteSavedEnzymeSet(
  rawSets: readonly SavedRestrictionEnzymeSet[],
  rawName: string,
  resolveEnzyme: SavedEnzymeNameResolver = findEnzyme,
): SavedEnzymeSetDeleteResult {
  const name = rawName.trim();
  if (!name) return { ok: false, message: '"name" must be a non-empty enzyme-set name.' };
  const sets = sanitizeSavedEnzymeSets(rawSets, resolveEnzyme);
  const match = sets.find((set) => set.name.toLowerCase() === name.toLowerCase());
  if (!match) return { ok: false, message: `Unknown saved enzyme set: ${name}` };
  return {
    ok: true,
    deleted: match,
    sets: sets.filter((set) => set.name.toLowerCase() !== match.name.toLowerCase()),
  };
}

function dedupeSavedEnzymeSets(sets: readonly SavedRestrictionEnzymeSet[]): SavedRestrictionEnzymeSet[] {
  const byLower = new Map<string, SavedRestrictionEnzymeSet>();
  for (const set of sets) {
    byLower.set(set.name.toLowerCase(), {
      name: set.name,
      enzymes: [...set.enzymes],
    });
  }
  return [...byLower.values()];
}

function canonicalSavedEnzymeNames(
  rawEnzymes: readonly unknown[],
  resolveEnzyme: SavedEnzymeNameResolver,
): string[] {
  const enzymes: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawEnzymes) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const enzyme = resolveEnzyme(trimmed);
    const canonicalName = enzyme?.name ?? trimmed;
    const key = canonicalName.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    // Keep unresolved names in persisted settings. Scientific callers use
    // inspectSavedEnzymeSets() and reject the complete set with a diagnostic;
    // retaining the token here prevents settings load/save from erasing the
    // user's source data before it can be repaired.
    enzymes.push(canonicalName);
  }
  return enzymes;
}
