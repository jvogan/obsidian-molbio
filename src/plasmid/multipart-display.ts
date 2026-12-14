import type { Feature, Plasmid } from "./types";
import { activeMultipartFeatures } from "./multipart";

/** Only map-local copies carry this marker. Never append these to a biological snapshot. */
interface PartProjection extends Feature { multipartRecordId: string }
export function multipartPartRecordId(feature: Feature): string | undefined {
  return (feature as Partial<PartProjection>).multipartRecordId;
}
export function projectMultipartMapParts(plasmid: Plasmid): Plasmid {
  const records = activeMultipartFeatures(plasmid);
  if (!records.length) return plasmid;
  const parts: PartProjection[] = records.flatMap(record => record.parts.map(([start, end], index) => ({
    id: `${record.id}__part_${index + 1}`, name: `${record.name} · part ${index + 1}/${record.parts.length}`,
    start, end, strand: (record.strand * (record.partStrands?.[index] ?? 1)) as 1 | -1, type: record.key, source: "imported", multipartRecordId: record.id,
    notes: "Read-only part of a spliced annotation; inspect the grouped annotation for DNA and translation.",
  })));
  return { ...plasmid, features: [...plasmid.features, ...parts] };
}
/** Strip all usable source indices from paint-only DOM, including labels and hit targets. */
export function markMultipartMapPartsReadOnly(host: Element, plasmid: Plasmid): void {
  const ids = new Map(plasmid.features.flatMap(f => multipartPartRecordId(f) ? [[f.id!, multipartPartRecordId(f)!] as const] : []));
  if (!ids.size) return;
  host.querySelectorAll<SVGElement>("[data-feature-id]").forEach(el => {
    const groupId = ids.get(el.getAttribute("data-feature-id") ?? "");
    if (!groupId) return;
    el.removeAttribute("data-feature-key"); el.removeAttribute("data-yaml-index");
    el.dataset.multipartId = groupId; el.dataset.readOnly = "true";
  });
}
