import { MOLBIO_REPORT_SOURCES } from "../plasmid/operation-report";
import { TRANSLATION_IMPORT_SOURCE } from "../plasmid/derived-notes";
import { TRACE_IMPORT_SOURCE } from "../plasmid/trace-note";

/** Labels MolBio itself writes under a source key: a tool's name, or the
 * sample-plasmid marker `sample-plasmid-picker-utils.ts` reads. They name no
 * note, so Lineage draws no Source node for them and Knowledge does not warn. */
export const PRODUCT_PROVENANCE_LABELS: ReadonlySet<string> = new Set([
  ...Object.values(MOLBIO_REPORT_SOURCES),
  TRANSLATION_IMPORT_SOURCE,
  TRACE_IMPORT_SOURCE,
  "molbio-sample-plasmid",
]);

/** Whether a source label names no parent of its own: one of MolBio's labels,
 * or the plasmid display name a translation writes in `source_plasmid` beside
 * the source-note link that already names its parent. */
export function isLabelOnlySource(frontmatter: Record<string, unknown> | null | undefined, value: string): boolean {
  if (PRODUCT_PROVENANCE_LABELS.has(value)) return true;
  if (!frontmatter || frontmatter["molbio-operation"] !== "translate" || frontmatter.source_plasmid !== value) return false;
  return ["molbio-source-note", "molbio-derived-from"].some((key) => {
    const link = frontmatter[key];
    return typeof link === "string" ? link.includes("[[") : Array.isArray(link) && link.some((item) => typeof item === "string" && item.includes("[["));
  });
}
