import type { Feature } from "./types";

const displayIdsByFeatures = new WeakMap<readonly Feature[], string[]>();

/** Preserve stored IDs where unique and give every other rendered row its own key. */
export function featureDisplayKey(feature: Feature, index: number, features?: readonly Feature[]): string {
  if (!features || index < 0 || index >= features.length) return feature.id ?? legacyFeatureKey(feature, index);
  let keys = displayIdsByFeatures.get(features);
  if (!keys) {
    const counts = new Map<string, number>();
    for (const item of features) {
      if (item.id) counts.set(item.id, (counts.get(item.id) ?? 0) + 1);
    }
    const occupied = new Set(counts.keys());
    keys = features.map((item, slot) => {
      if (item.id && counts.get(item.id) === 1) return item.id;
      let key = item.id ? `workbench-feature-duplicate-${slot}-${item.id}` : legacyFeatureKey(item, slot);
      while (occupied.has(key)) key += "-";
      occupied.add(key);
      return key;
    });
    displayIdsByFeatures.set(features, keys);
  }
  return keys[index];
}

function legacyFeatureKey(feature: Feature, index: number): string {
  const name = feature.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "feature";
  return `workbench-feature-${index}-${feature.start}-${feature.end}-${name}`;
}

export function featureMatchesForMutation(candidate: Feature, expected: Feature): boolean {
  return candidate.name === expected.name
    && candidate.start === expected.start
    && candidate.end === expected.end
    && candidate.strand === expected.strand
    && candidate.type === expected.type
    && (candidate.color ?? "") === (expected.color ?? "")
    && (candidate.shape ?? "") === (expected.shape ?? "")
    && (candidate.uniprot ?? "") === (expected.uniprot ?? "")
    && stableFeatureSource(candidate.source) === stableFeatureSource(expected.source)
    && (candidate.notes ?? "") === (expected.notes ?? "");
}

function stableFeatureSource(value: Feature["source"]): string {
  return value == null ? "" : JSON.stringify(value);
}

/** A slot from this rendering can identify a row even when legacy annotations are twins. */
export function resolveDisplayedFeatureIndex(
  features: readonly Feature[],
  target: Feature,
  preferredIndex?: number,
): number | null {
  const matches = (feature: Feature) => feature.id === target.id && featureMatchesForMutation(feature, target);
  const candidate = preferredIndex === undefined ? undefined : features[preferredIndex];
  if (candidate === target && preferredIndex !== undefined) return preferredIndex;
  const objectIndex = features.indexOf(target);
  if (objectIndex >= 0) return objectIndex;
  if (candidate && preferredIndex !== undefined && matches(candidate)) return preferredIndex;
  let found: number | null = null;
  for (let index = 0; index < features.length; index++) {
    if (!matches(features[index])) continue;
    if (found !== null) return null;
    found = index;
  }
  return found;
}
