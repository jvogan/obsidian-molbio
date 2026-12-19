import { assertNoMultipartTransform } from "./multipart-guard";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDate } from "../util/local-date.ts";
/**
 * derived-notes.ts - Pure builders for durable derivative outputs.
 */

import type { Feature, Plasmid, Strand } from "./types";
import { reverseComplement } from "./bio";
import { reverseComplementPlasmid } from "./rc-whole";
import { buildWorkbenchPlasmidNote } from "./workbench-note";
import { createMolBioId } from "./identity";
import { sanitizeRetainedGenBankTranslations } from "./genbank-qualifiers";
import { migrateMachineNoteProperties } from "../cloning-note-metadata";

export interface DerivedNoteResult {
  plasmid: Plasmid;
  note: string;
  warnings: string[];
}

export interface ProteinNoteInput {
  proteinName: string;
  proteinSequence: string;
  dnaSequence: string;
  sourcePlasmidName: string;
  sourceNoteName?: string;
  /** `molbio_id` of the source plasmid note, recorded as the parent ID. */
  sourcePlasmidId?: string;
  sourceFeature?: Feature;
  sourceRange: { start: number; end: number; strand: Strand };
  directionLabel?: string;
  annotation?: string;
  createdDate?: string;
}

export function buildReverseComplementCopyNote(
  source: Plasmid,
  opts: {
    sourceNoteName?: string;
    name?: string;
    timestamp?: string;
    extraFrontmatter?: Record<string, unknown>;
  } = {},
): DerivedNoteResult {
  const rc = reverseComplementPlasmid(source);
  const plasmid: Plasmid = {
    ...rc,
    id: createMolBioId("mbp"),
    name: opts.name ?? `${source.name} reverse complement`,
  };
  const note = buildWorkbenchPlasmidNote(plasmid, {
    mode: "created",
    source: "MolBio reverse-complement copy",
    sourceNoteName: opts.sourceNoteName,
    timestamp: opts.timestamp,
    extraFrontmatter: opts.extraFrontmatter,
    aboutNotes: [
      `Reverse-complement copy of ${source.name}. Feature coordinates and strands were remapped; feature metadata was preserved.`,
    ],
  });
  return { plasmid, note, warnings: [] };
}

export function buildReverseComplementRangeNote(
  source: Plasmid,
  rangeStart: number,
  rangeEnd: number,
  opts: {
    sourceNoteName?: string;
    name?: string;
    timestamp?: string;
    extraFrontmatter?: Record<string, unknown>;
  } = {},
): DerivedNoteResult {
  assertNoMultipartTransform(source);
  if (!source.sequence) {
    throw new Error("Reverse-complement range notes require a source sequence.");
  }
  const positions = flattenRangePositions(rangeStart, rangeEnd, source.length, source.topology);
  if (positions.length === 0) throw new Error("Selected range is empty.");
  const offsetByPosition = new Map<number, number>();
  positions.forEach((pos, idx) => offsetByPosition.set(pos, idx + 1));
  const topSeq = positions.map((pos) => source.sequence![pos - 1] ?? "N").join("");
  const rcSeq = reverseComplement(topSeq);
  const warnings: string[] = [];

  const features: Feature[] = [];
  for (const feature of source.features) {
    const featurePositions = flattenRangePositions(feature.start, feature.end, source.length, source.topology);
    const selectedOffsets = featurePositions
      .map((pos) => offsetByPosition.get(pos))
      .filter((value): value is number => value != null)
      .sort((a, b) => a - b);
    if (selectedOffsets.length === 0) continue;
    const offsetGroups = groupContiguousOffsets(selectedOffsets);
    const contained = selectedOffsets.length === featurePositions.length;
    const length = positions.length;
    if (!contained) {
      warnings.push(`Clipped feature ${feature.name} to selected overlap before reverse-complementing.`);
    }
    if (offsetGroups.length > 1) {
      warnings.push(
        `Split feature ${feature.name} into ${offsetGroups.length} intervals because its overlap crosses the linear derivative boundary.`,
      );
    }
    for (let index = 0; index < offsetGroups.length; index++) {
      const group = offsetGroups[index];
      const nextStart = length - group.end + 1;
      const nextEnd = length - group.start + 1;
      const derived = !contained || offsetGroups.length > 1;
      const provenance = [
        feature.notes,
        ...(!contained
          ? [`Clipped during reverse-complement derivative from source range ${rangeStart}..${rangeEnd}.`]
          : []),
        ...(offsetGroups.length > 1
          ? [`Split interval ${index + 1} of ${offsetGroups.length} at the linear derivative boundary.`]
          : []),
      ].filter(Boolean).join("\n");
      features.push({
        ...feature,
        id: derived ? createMolBioId("mbf") : feature.id,
        start: nextStart,
        end: nextEnd,
        strand: flipStrand(feature.strand),
        notes: provenance || undefined,
      });
    }
  }

  const plasmid: Plasmid = sanitizeRetainedGenBankTranslations({
    id: createMolBioId("mbp"),
    name: opts.name ?? `${source.name} ${rangeStart}-${rangeEnd} RC`,
    length: rcSeq.length,
    topology: "linear",
    sequence: rcSeq,
    features,
  });
  const note = buildWorkbenchPlasmidNote(plasmid, {
    mode: "created",
    source: "MolBio reverse-complement range",
    sourceNoteName: opts.sourceNoteName,
    timestamp: opts.timestamp,
    extraFrontmatter: opts.extraFrontmatter,
    aboutNotes: [
      `Reverse-complement derivative of ${source.name} range ${rangeStart}..${rangeEnd}.`,
    ],
    sequenceWarnings: warnings,
  });
  return { plasmid, note, warnings };
}

/** The `import_source:` label a translated protein note carries; it names the operation, not a note. */
export const TRANSLATION_IMPORT_SOURCE = "MolBio translation";

export function buildProteinNote(input: ProteinNoteInput): string {
  const created = input.createdDate ?? localDate();
  const protein = input.proteinSequence.trim().toUpperCase();
  const stops = (protein.match(/\*/g) || []).length;
  const firstStop = protein.includes("*") ? protein.indexOf("*") + 1 : null;
  // A translation that ends at its stop codon keeps the `*` in the sequence,
  // but the stop is a codon, not a residue: EGFP is 239 aa, not 240.
  const terminalStopOnly = stops === 1 && protein.endsWith("*");
  const residueCount = terminalStopOnly ? protein.length - 1 : protein.length;
  const sourceFeature = input.sourceFeature;
  const sourceLink = input.sourceNoteName
    ? input.sourceNoteName.startsWith("[[") && input.sourceNoteName.endsWith("]]") ? input.sourceNoteName : `[[${input.sourceNoteName}]]`
    : input.sourcePlasmidName;
  const frontmatter = [
    "---",
    "type: protein",
    "molbio-kind: protein",
    // The notebook graph reads `source:` as a vault link, so the free-form
    // provenance label goes in `import_source:`; as `source:` it would
    // create phantom graph nodes like "MolBio translation".
    `import_source: ${TRANSLATION_IMPORT_SOURCE}`,
    "molbio-operation: translate",
    // `molbio-derived-from` is a relation readers resolve to a note, so it
    // names the source note only; the operation stays in `molbio-operation`.
    // Quoted wikilinks in Properties follow Obsidian file-manager renames.
    ...(input.sourceNoteName ? [`molbio-derived-from: ${yamlQuote(sourceLink)}`] : []),
    "molbio-verification-status: unverified",
    "molbio-review-status: open",
    `source_plasmid: ${yamlQuote(input.sourcePlasmidName)}`,
    // emit canonical `molbio-source-note` alongside legacy
    // `source_note` for back-compat. Graph readers prefer the canonical key.
    ...(input.sourceNoteName ? [
      `molbio-source-note: ${yamlQuote(sourceLink)}`,
      `source_note: ${yamlQuote(sourceLink)}`,
    ] : []),
    ...(input.sourceNoteName ? [
      "molbio-parent-notes:",
      `  - ${yamlQuote(sourceLink)}`,
    ] : []),
    // Parent IDs are note IDs (`molbio_id`). A feature ID is not a note, so
    // it stays in `source_feature_id` and never becomes a dangling parent.
    ...(input.sourcePlasmidId ? [
      "molbio-parent-ids:",
      `  - ${yamlQuote(input.sourcePlasmidId)}`,
    ] : []),
    `molbio-length: ${residueCount}`,
    ...(sourceFeature?.id ? [`source_feature_id: ${yamlQuote(sourceFeature.id)}`] : []),
    ...(sourceFeature?.name ? [`source_feature_name: ${yamlQuote(sourceFeature.name)}`] : []),
    `source_range: ${yamlQuote(`${input.sourceRange.start}..${input.sourceRange.end}`)}`,
    `source_strand: ${input.sourceRange.strand}`,
    ...(sourceFeature?.uniprot ? [`uniprot: ${yamlQuote(sourceFeature.uniprot)}`] : []),
    `created: ${created}`,
    `molbio_id: ${yamlQuote(createMolBioId("mbp"))}`,
    "tags:",
    "  - protein",
    "  - molbio",
    "---",
  ].join("\n");

  const warnings = stops === 0
    ? "No stop codons in translated output."
    : firstStop != null && terminalStopOnly
      ? `Ends at a stop codon (codon ${firstStop}); no internal stops.`
      : `${stops} stop codons; first stop at codon ${firstStop}. Review frame and feature bounds.`;

  const note = [
    frontmatter,
    "",
    `# ${input.proteinName}`,
    "",
    `Translated from ${sourceLink} ${input.sourceRange.start}..${input.sourceRange.end} (${input.directionLabel ?? `strand ${input.sourceRange.strand}`}).`,
    ...(sourceFeature ? [`Source feature: ${sourceFeature.name} (${sourceFeature.type}).`] : []),
    warnings,
    "",
    "## Next Actions",
    "",
    "- Review the source feature bounds and translation frame.",
    "- Add or confirm a UniProt accession before structure lookup.",
    "- Save independent verification evidence before treating this as confirmed.",
    "",
    "## Review",
    "",
    `- Source plasmid: ${input.sourcePlasmidName}`,
    `- Source range: ${input.sourceRange.start}..${input.sourceRange.end} (${input.directionLabel ?? `strand ${input.sourceRange.strand}`})`,
    `- Protein length: ${residueCount} aa${terminalStopOnly ? " (stop codon not counted)" : ""}`,
    `- Translation warning: ${warnings}`,
    ...(input.annotation?.trim() ? ["", "## Annotation", "", input.annotation.trim()] : []),
    "",
    "## Protein",
    "",
    "```protein",
    `name: ${yamlQuote(input.proteinName)}`,
    `length: ${residueCount}`,
    `source_plasmid: ${yamlQuote(input.sourcePlasmidName)}`,
    ...(sourceFeature?.name ? [`source_feature: ${yamlQuote(sourceFeature.name)}`] : []),
    "---",
    wrapSequence(protein, 60),
    "```",
    "",
    "## DNA Source",
    "",
    "```sequence",
    wrapSequence(input.dnaSequence.toUpperCase(), 60),
    "```",
    "",
  ].join("\n");
  return migrateMachineNoteProperties(note).source;
}

function flattenRangePositions(start: number, end: number, length: number, topology: Plasmid["topology"]): number[] {
  if (length <= 0) return [];
  const s = clampInt(start, 1, length);
  const e = clampInt(end, 1, length);
  if (s <= e) {
    const out: number[] = [];
    for (let pos = s; pos <= e; pos++) out.push(pos);
    return out;
  }
  if (topology !== "circular") return [];
  const out: number[] = [];
  for (let pos = s; pos <= length; pos++) out.push(pos);
  for (let pos = 1; pos <= e; pos++) out.push(pos);
  return out;
}

function groupContiguousOffsets(offsets: number[]): Array<{ start: number; end: number }> {
  const groups: Array<{ start: number; end: number }> = [];
  for (const offset of offsets) {
    const previous = groups[groups.length - 1];
    if (previous && offset === previous.end + 1) {
      previous.end = offset;
    } else {
      groups.push({ start: offset, end: offset });
    }
  }
  return groups;
}

function flipStrand(strand: Strand): Strand {
  return strand === 1 ? -1 : strand === -1 ? 1 : 0;
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function wrapSequence(seq: string, width: number): string {
  const lines: string[] = [];
  for (let i = 0; i < seq.length; i += width) lines.push(seq.slice(i, i + width));
  return lines.join("\n");
}

function yamlQuote(value: string): string {
  return JSON.stringify(value);
}
