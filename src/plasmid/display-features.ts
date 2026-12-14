import type { Feature, Plasmid, Topology } from "./types";

/** Keep imported record metadata in the model while omitting its redundant display lane. */
export function isWholeRecordSourceFeature(
  feature: Feature,
  sequenceLength: number,
  topology: Topology,
): boolean {
  if ((feature.type ?? "").trim().toLowerCase() !== "source" || !Number.isFinite(sequenceLength) || sequenceLength < 1) return false;
  if (feature.start === 1 && feature.end === sequenceLength) return true;
  if (topology !== "circular" || feature.start <= feature.end) return false;
  if (feature.start < 1 || feature.start > sequenceLength || feature.end < 1 || feature.end > sequenceLength) return false;
  return (sequenceLength - feature.start + 1 + feature.end) / sequenceLength >= 0.99;
}

/** Count annotations visible in the Workbench. The whole-record GenBank source is metadata. */
export function displayFeatureCount(
  features: readonly Feature[], sequenceLength: number, topology: Topology,
  showSourceFeature = false,
): number {
  return showSourceFeature
    ? features.length
    : features.reduce((count, feature) => count + Number(!isWholeRecordSourceFeature(feature, sequenceLength, topology)), 0);
}

/** Annotations a summary lists: every feature except a whole-record GenBank source. */
export function plasmidDisplayFeatures(plasmid: Pick<Plasmid, "features" | "length" | "topology">): Feature[] {
  return (plasmid.features ?? []).filter((feature) =>
    !isWholeRecordSourceFeature(feature, plasmid.length, plasmid.topology));
}

/** Feature count for a record summary (library rows, previews, indexed metadata). */
export function plasmidFeatureCount(plasmid: Pick<Plasmid, "features" | "length" | "topology" | "multipart">): number {
  return displayFeatureCount(plasmid.features ?? [], plasmid.length, plasmid.topology);
}
