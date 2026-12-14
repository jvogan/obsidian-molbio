import type { GuideScanHit, GuideScanResult } from "./guidescan2";

const LOCATION_PREVIEW_COUNT = 3;

function locationPreview(hits: readonly GuideScanHit[]): string {
  const examples = hits.slice(0, LOCATION_PREVIEW_COUNT)
    .map(({ chromosome, position, strand, mismatches, rnaBulges, dnaBulges, ambiguousPam }) => {
      const differences = [`${mismatches} mm`];
      if (rnaBulges) differences.push(`${rnaBulges} RNA bulge`);
      if (dnaBulges) differences.push(`${dnaBulges} DNA bulge`);
      if (ambiguousPam) differences.push("unresolved PAM");
      return `${chromosome}:${position} (${strand}, ${differences.join(", ")})`;
    });
  if (hits.length > LOCATION_PREVIEW_COUNT) examples.push(`+${hits.length - LOCATION_PREVIEW_COUNT} more`);
  return examples.join(", ") || "—";
}

/** A shared text review for the native modal and saved reports. */
export function formatGuideScanReview(result: GuideScanResult, omittedGuides = 0): string {
  const { assembly, accession, toolVersion, mismatches, rnaBulges, dnaBulges, indexSha256 } = result.provenance;
  const guides = [...result.guides].sort((a, b) => (b.specificity ?? -1) - (a.specificity ?? -1));
  const bulges = rnaBulges || dnaBulges;
  return [
    `GuideScan2 ${toolVersion} · SpCas9`,
    `Configured reference ${assembly} (${accession})`,
    `${guides.length} guide${guides.length === 1 ? "" : "s"} checked${omittedGuides ? ` · ${omittedGuides} skipped` : ""}`,
    bulges
      ? "GuideScan specificity · — for bulge-enabled v2.2.1 runs; inspect the reported alignments"
      : "GuideScan specificity (0–1, higher is more specific; — without an exact reference locus)",
    `Search limits · ${mismatches} spacer mismatches · ${rnaBulges} RNA bulges · ${dnaBulges} DNA bulges`,
    "Reference positions give the 1-based lower boundary of the spacer and PAM. Exact matches are genomic loci.",
    `Index SHA-256 (forward) ${indexSha256.forward}`,
    `Index SHA-256 (reverse) ${indexSha256.reverse}`,
    `Index SHA-256 (metadata) ${indexSha256.gs}`,
    "",
    "Guide\tSpacer\tSpecificity\tExact matches\tOff-target alignments\tExact match locations\tOff-target locations",
    ...guides.map((guide) => [
      guide.id,
      guide.spacer,
      guide.specificity ?? "—",
      guide.exactMatches.length,
      guide.offTargets.length,
      locationPreview(guide.exactMatches),
      locationPreview(guide.offTargets),
    ].join("\t")),
  ].join("\n");
}

function csvCell(value: string | number | null): string {
  const text = value === null ? "" : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Canonical gap-aware coordinates for copy, reports and agent responses. */
export function serializeGuideScanReview(result: GuideScanResult): string {
  const rows: Array<Array<string | number | null>> = [[
    "guide_id", "spacer", "specificity", "match_kind", "chromosome", "position_1based_left", "strand",
    "mismatches", "rna_bulges", "dna_bulges", "target_dna", "aligned_target_dna", "pam",
  ]];
  for (const guide of result.guides) {
    const hits = [
      ...guide.exactMatches.map((hit) => ["exact", hit] as const),
      ...guide.offTargets.map((hit) => [hit.ambiguousPam ? "ambiguous-pam-alignment" : "off-target-alignment", hit] as const),
    ];
    if (!hits.length) rows.push([guide.id, guide.spacer, guide.specificity, "no-match", "", "", "", "", "", "", "", "", ""]);
    for (const [kind, hit] of hits) rows.push([
      guide.id, guide.spacer, guide.specificity, kind, hit.chromosome, hit.position, hit.strand,
      hit.mismatches, hit.rnaBulges, hit.dnaBulges, hit.targetDna, hit.alignedTargetDna, hit.pam,
    ]);
  }
  return rows.map((row) => row.map(csvCell).join(",")).join("\n") + "\n";
}
