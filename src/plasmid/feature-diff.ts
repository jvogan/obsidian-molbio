import type { Feature } from "./types";

/** Match one whole feature once; an insertion that splits a feature changes it. */
export function comparePlasmidFeatures(a: readonly Feature[], b: readonly Feature[]): {
  shared: Feature[]; onlyA: Feature[]; onlyB: Feature[];
} {
  const signature = (feature: Feature): string => JSON.stringify([
    feature.name, feature.type, feature.strand,
    feature.end - feature.start + 1,
  ]);
  const remaining = new Map<string, number>();
  for (const feature of b) remaining.set(signature(feature), (remaining.get(signature(feature)) ?? 0) + 1);
  const shared: Feature[] = [];
  const onlyA: Feature[] = [];
  for (const feature of a) {
    const key = signature(feature);
    const count = remaining.get(key) ?? 0;
    if (count > 0) {
      shared.push(feature);
      remaining.set(key, count - 1);
    } else onlyA.push(feature);
  }
  const onlyB = b.filter((feature) => {
    const key = signature(feature);
    const count = remaining.get(key) ?? 0;
    if (count === 0) return false;
    remaining.set(key, count - 1);
    return true;
  });
  return { shared, onlyA, onlyB };
}
