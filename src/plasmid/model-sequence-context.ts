import { genBankPartialEnds, unsupportedGenBankCdsQualifier } from "./genbank-qualifiers";
import { genBankQualifiersFromNotes, readCdsFrameQualifiers } from "./genbank-qualifier-notes";
import { extractRange, featureSequence, translateCds } from "./bio";
import { getGeneticCode, type GeneticCodeId } from "./genetic-code";
import type { Feature, Plasmid } from "./types";

export interface ModelSequenceRange {
  start: number;
  end: number;
}

export interface ModelSequenceCodingContextOptions {
  /** Stable feature identity supplied by the Workbench selection, when any. */
  featureId?: string | null;
}

export type ModelSequenceCodingContextFailureCode =
  | "sequence-unavailable"
  | "invalid-range"
  | "no-coding-feature"
  | "ambiguous-coding-feature"
  | "selected-feature-mismatch"
  | "unsupported-coding-metadata"
  | "partial-codon-selection"
  | "translation-mismatch";

export type ModelSequenceCodingContextResolution =
  | { ok: true; context: ModelSequenceCodingContext }
  | { ok: false; code: ModelSequenceCodingContextFailureCode; reason: string };

export interface ModelSequenceCodingContext {
  feature: {
    id: string | null;
    name: string;
    type: string;
    start: number;
    end: number;
    strand: 1 | -1;
  };
  codingStrand: "+" | "-";
  /** Stable adapter-facing identifier; e.g. `ncbi-11`. */
  geneticCode: string;
  geneticCodeTable: GeneticCodeId;
  geneticCodeName: string;
  codonStart: 1 | 2 | 3;
  importedTranslationValidated: boolean;
  featureSequence: string;
  proteinSequence: string;
  selectedCodingSequence: string;
  selection: {
    genomicStart: number;
    genomicEnd: number;
    codingStartOffset: number;
    codingEndOffset: number;
    codonStartIndex: number;
    codonEndIndex: number;
    codonStartOffset: number;
    codonEndOffset: number;
  };
  codonWindow: {
    genomicStart: number;
    genomicEnd: number;
    sequence: string;
    aminoAcids: string;
  };
  codons: ModelSequenceCodingCodonContext[];
}

export interface ModelSequenceCodingCodonContext {
  codonIndex: number;
  aminoAcidIndex: number;
  genomicStart: number;
  genomicEnd: number;
  codingStartOffset: number;
  codingEndOffset: number;
  codon: string;
  aminoAcid: string;
}

/**
 * Compatibility wrapper for callers that only need a nullable context.
 * Protein-model entry points use the same resolver and therefore fail closed
 * for ambiguous, multipart, frame-invalid, or translation-mismatched CDSs.
 */
export function buildModelSequenceCodingContext(
  plasmid: Plasmid,
  range: ModelSequenceRange,
  options: ModelSequenceCodingContextOptions = {},
): ModelSequenceCodingContext | null {
  const result = resolveModelSequenceCodingContext(plasmid, range, options);
  return result.ok ? result.context : null;
}

export function resolveModelSequenceCodingContext(
  plasmid: Plasmid,
  range: ModelSequenceRange,
  options: ModelSequenceCodingContextOptions = {},
): ModelSequenceCodingContextResolution {
  if (!plasmid.sequence) {
    return codingFailure("sequence-unavailable", "Protein edits require an attached plasmid sequence.");
  }
  const rangePositions = rangePositionsForModelSequenceContext(plasmid, range.start, range.end);
  if (!rangePositions) {
    return codingFailure("invalid-range", "The selected range is not valid for this plasmid topology.");
  }

  const containingCodingFeatures = plasmid.features.filter((candidate) =>
    isModelSequenceCodingFeature(candidate)
      && featureContainsRange(plasmid, candidate, rangePositions),
  );
  const requestedFeatureId = typeof options.featureId === "string" ? options.featureId.trim() : "";
  if (requestedFeatureId) {
    const exact = containingCodingFeatures.filter((candidate) => candidate.id === requestedFeatureId);
    if (exact.length !== 1) {
      return codingFailure(
        "selected-feature-mismatch",
        "The selected stable feature ID no longer resolves to one coding feature containing this range.",
      );
    }
    if (hasUnsupportedMultipartCodingMetadata(exact[0])) return multipartCodingFailure(exact[0]);
  }

  const candidates = containingCodingFeatures.filter((candidate) =>
    !hasUnsupportedMultipartCodingMetadata(candidate),
  );
  // Preserve the actionable scientific reason when multipart structure is the
  // sole explanation for rejection. Unsupported overlaps otherwise stay out
  // of ambiguity counting, so one valid exact CDS remains selectable.
  if (!requestedFeatureId && candidates.length === 0 && containingCodingFeatures.length === 1) {
    return multipartCodingFailure(containingCodingFeatures[0]);
  }
  const selected = selectCodingFeature(candidates, requestedFeatureId);
  if (!selected.ok) return selected;
  const feature = selected.feature;

  const strand: 1 | -1 = feature.strand === -1 ? -1 : 1;
  if (feature.strand !== 1 && feature.strand !== -1) {
    return codingFailure("unsupported-coding-metadata", "Protein edits require an explicitly stranded coding feature.");
  }
  const featureSeq = featureSequence(plasmid, feature);
  const selectedCodingSequence = extractRange(plasmid, range.start, range.end, strand);
  if (!featureSeq || !selectedCodingSequence) {
    return codingFailure("invalid-range", "The selected coding bases could not be extracted exactly.");
  }

  const unsupported = unsupportedGenBankCdsQualifier(feature.notes);
  if (unsupported) {
    const label = unsupported.archived ? "Archived" : "Unsupported";
    return codingFailure("unsupported-coding-metadata", `${label} GenBank /${unsupported.key} prevents ordinary CDS translation.`);
  }
  const partial = genBankPartialEnds(plasmid, feature);
  if (partial.unknown) return codingFailure("unsupported-coding-metadata", "The original CDS boundaries cannot be mapped.");
  let codonStart: 1 | 2 | 3;
  let code: ReturnType<typeof getGeneticCode>;
  try {
    const frame = readCdsFrameQualifiers(feature.notes);
    codonStart = Number(frame.get("codon_start") ?? 1) as 1 | 2 | 3;
    code = getGeneticCode(frame.get("transl_table"));
  } catch (error) {
    return codingFailure("unsupported-coding-metadata", error instanceof Error ? error.message : String(error));
  }
  const frameOffset = codonStart - 1;

  const offsets = codingOffsetsForFeatureRange(plasmid, feature, rangePositions, strand);
  if (!offsets) {
    return codingFailure("invalid-range", "The selected bases are not contiguous in coding orientation.");
  }
  const completeCodingLength = Math.floor((featureSeq.length - frameOffset) / 3) * 3;
  const completeCodingEnd = frameOffset + completeCodingLength - 1;
  if (completeCodingLength < 3 || offsets.start < frameOffset || offsets.end > completeCodingEnd) {
    return codingFailure(
      "partial-codon-selection",
      "The selected range touches an incomplete 5′ or 3′ codon and cannot be edited as protein safely.",
    );
  }

  const proteinSequence = translateCds(featureSeq, {
    codonStart, translTable: code.id, partialStart: partial.partial5, includeTerminalStop: true,
  });
  const translationResult = validateImportedTranslation(feature.notes, proteinSequence);
  if (!translationResult.ok) return translationResult;

  const codonStartIndex = Math.floor((offsets.start - frameOffset) / 3) + 1;
  const codonEndIndex = Math.floor((offsets.end - frameOffset) / 3) + 1;
  const codonWindow = codonGenomicWindowForFeature(
    plasmid,
    feature,
    codonStartIndex,
    codonEndIndex,
    strand,
    frameOffset,
  );
  if (!codonWindow) {
    return codingFailure("partial-codon-selection", "The selected range does not resolve to complete codons.");
  }
  const codonWindowSequence = extractRange(plasmid, codonWindow.start, codonWindow.end, strand) ?? "";
  const aminoAcidWindow = proteinSequence.slice(codonStartIndex - 1, codonEndIndex);
  const codons: ModelSequenceCodingCodonContext[] = [];
  for (let codonIndex = codonStartIndex; codonIndex <= codonEndIndex; codonIndex++) {
    const window = codonGenomicWindowForFeature(
      plasmid,
      feature,
      codonIndex,
      codonIndex,
      strand,
      frameOffset,
    );
    if (!window) {
      return codingFailure("partial-codon-selection", "A selected codon could not be mapped exactly to genomic bases.");
    }
    const codon = extractRange(plasmid, window.start, window.end, strand) ?? "";
    const codingStartOffset = frameOffset + (codonIndex - 1) * 3 + 1;
    codons.push({
      codonIndex,
      aminoAcidIndex: codonIndex,
      genomicStart: window.start,
      genomicEnd: window.end,
      codingStartOffset,
      codingEndOffset: codingStartOffset + 2,
      codon,
      aminoAcid: proteinSequence[codonIndex - 1],
    });
  }

  return {
    ok: true,
    context: {
      feature: {
        id: feature.id ?? null,
        name: feature.name,
        type: String(feature.type),
        start: feature.start,
        end: feature.end,
        strand,
      },
      codingStrand: strand === -1 ? "-" : "+",
      geneticCode: `ncbi-${code.id}`,
      geneticCodeTable: code.id,
      geneticCodeName: code.name,
      codonStart,
      importedTranslationValidated: translationResult.validated,
      featureSequence: featureSeq,
      proteinSequence,
      selectedCodingSequence,
      selection: {
        genomicStart: range.start,
        genomicEnd: range.end,
        codingStartOffset: offsets.start + 1,
        codingEndOffset: offsets.end + 1,
        codonStartIndex,
        codonEndIndex,
        codonStartOffset: (offsets.start - frameOffset) % 3,
        codonEndOffset: (offsets.end - frameOffset) % 3,
      },
      codonWindow: {
        genomicStart: codonWindow.start,
        genomicEnd: codonWindow.end,
        sequence: codonWindowSequence,
        aminoAcids: aminoAcidWindow,
      },
      codons,
    },
  };
}

function multipartCodingFailure(
  feature: Feature,
): Extract<ModelSequenceCodingContextResolution, { ok: false }> {
  return codingFailure(
    "unsupported-coding-metadata",
    `Coding feature ${JSON.stringify(feature.name)} is multipart and cannot be mapped safely to one contiguous model-edit window.`,
  );
}

function selectCodingFeature(
  candidates: Feature[],
  requestedFeatureId: string | null | undefined,
): { ok: true; feature: Feature } | Extract<ModelSequenceCodingContextResolution, { ok: false }> {
  const stableId = typeof requestedFeatureId === "string" ? requestedFeatureId.trim() : "";
  if (stableId) {
    const exact = candidates.filter((candidate) => candidate.id === stableId);
    return exact.length === 1
      ? { ok: true, feature: exact[0] }
      : codingFailure(
        "selected-feature-mismatch",
        "The selected stable feature ID no longer resolves to one coding feature containing this range.",
      );
  }

  const exactCds = candidates.filter((candidate) => normalizedFeatureType(candidate) === "cds");
  if (exactCds.length === 1) return { ok: true, feature: exactCds[0] };
  if (exactCds.length > 1) {
    return codingFailure(
      "ambiguous-coding-feature",
      "This range overlaps multiple CDS annotations. Select one feature with a stable ID before enabling protein edits.",
    );
  }
  if (candidates.length === 1) return { ok: true, feature: candidates[0] };
  if (candidates.length > 1) {
    return codingFailure(
      "ambiguous-coding-feature",
      "This range overlaps multiple coding annotations. Select one feature with a stable ID before enabling protein edits.",
    );
  }
  return codingFailure("no-coding-feature", "The selected range is not contained by a validated coding feature.");
}

function isModelSequenceCodingFeature(feature: Feature): boolean {
  const type = normalizedFeatureType(feature);
  if (type === "cds" || type === "coding_sequence" || type === "coding-sequence") return true;
  // A broad `gene` span is not necessarily translated. Treat it as coding
  // only when the source carries explicit coding qualifiers.
  return type === "gene" && hasExplicitCodingMetadata(feature);
}

function normalizedFeatureType(feature: Feature): string {
  return String(feature.type ?? "").trim().toLowerCase();
}

function hasExplicitCodingMetadata(feature: Feature): boolean {
  return genBankQualifiersFromNotes(feature.notes).some(([key]) => ["codon_start", "transl_table", "translation"].includes(key.toLowerCase()));
}

function hasUnsupportedMultipartCodingMetadata(feature: Feature): boolean {
  const record = feature as Feature & { segments?: unknown; multipart?: unknown; location?: unknown };
  if (record.multipart === true) return true;
  if (Array.isArray(record.segments) && record.segments.length > 1) return true;
  const location = typeof record.location === "string" ? record.location : "";
  if (/\b(?:join|order)\s*\(/i.test(location)) return true;
  return /\[GenBank (?:multipart )?location:\s*(?:join|order)\s*\(/i.test(feature.notes ?? "");
}

function validateImportedTranslation(
  notes: string | undefined,
  computed: string,
):
  | { ok: true; validated: boolean }
  | Extract<ModelSequenceCodingContextResolution, { ok: false }> {
  const translations = genBankQualifiersFromNotes(notes).filter(([key]) => key.toLowerCase() === "translation");
  if (translations.length > 1 || translations[0]?.[2] === "flag") {
    return codingFailure("unsupported-coding-metadata", "Ambiguous GenBank /translation metadata.");
  }
  const raw = translations[0]?.[1];
  if (raw == null) return { ok: true, validated: false };
  const imported = raw.replace(/\s+/g, "").toUpperCase();
  if (!/^[A-Z*]+$/.test(imported)) {
    return codingFailure("translation-mismatch", "Imported /translation contains unsupported residue symbols.");
  }
  const normalizedImported = imported.replace(/\*$/, "");
  const normalizedComputed = computed.replace(/\*$/, "");
  if (normalizedImported !== normalizedComputed) {
    return codingFailure(
      "translation-mismatch",
      "Imported /translation does not match the selected CDS, codon_start, and transl_table.",
    );
  }
  return { ok: true, validated: true };
}

function codingFailure(
  code: ModelSequenceCodingContextFailureCode,
  reason: string,
): Extract<ModelSequenceCodingContextResolution, { ok: false }> {
  return { ok: false, code, reason };
}

function rangePositionsForModelSequenceContext(
  plasmid: Plasmid,
  start: number,
  end: number,
): number[] | null {
  if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
  if (start < 1 || end < 1 || start > plasmid.length || end > plasmid.length) return null;
  if (plasmid.length <= 0) return [];
  const positions: number[] = [];
  if (start <= end) {
    for (let pos = start; pos <= end; pos++) positions.push(pos);
    return positions;
  }
  if (plasmid.topology !== "circular") return null;
  for (let pos = start; pos <= plasmid.length; pos++) positions.push(pos);
  for (let pos = 1; pos <= end; pos++) positions.push(pos);
  return positions;
}

function featureContainsRange(
  plasmid: Plasmid,
  feature: Feature,
  rangePositions: number[],
): boolean {
  const featurePositions = rangePositionsForModelSequenceContext(plasmid, feature.start, feature.end);
  if (!featurePositions) return false;
  const featureSet = new Set(featurePositions);
  return rangePositions.every((position) => featureSet.has(position));
}

function codingOffsetsForFeatureRange(
  plasmid: Plasmid,
  feature: Feature,
  rangePositions: number[],
  strand: 1 | -1,
): { start: number; end: number } | null {
  const featurePositions = codingOrderedFeaturePositions(plasmid, feature, strand);
  if (!featurePositions) return null;
  const selectedPositions = strand === -1 ? [...rangePositions].reverse() : rangePositions;
  const start = findContiguousPositions(featurePositions, selectedPositions);
  if (start < 0) return null;
  const end = start + selectedPositions.length - 1;
  return { start, end };
}

function codonGenomicWindowForFeature(
  plasmid: Plasmid,
  feature: Feature,
  codonStartIndex: number,
  codonEndIndex: number,
  strand: 1 | -1,
  frameOffset: number,
): ModelSequenceRange | null {
  const featurePositions = codingOrderedFeaturePositions(plasmid, feature, strand);
  if (!featurePositions) return null;
  const codingStart = frameOffset + (codonStartIndex - 1) * 3;
  const codingEnd = frameOffset + codonEndIndex * 3 - 1;
  if (codingStart < 0 || codingEnd >= featurePositions.length || codingStart > codingEnd) return null;
  const codingWindowPositions = featurePositions.slice(codingStart, codingEnd + 1);
  const topOrderPositions = strand === -1 ? [...codingWindowPositions].reverse() : codingWindowPositions;
  return genomicWindowFromTopOrderPositions(topOrderPositions);
}

function codingOrderedFeaturePositions(
  plasmid: Plasmid,
  feature: Feature,
  strand: 1 | -1,
): number[] | null {
  const positions = rangePositionsForModelSequenceContext(plasmid, feature.start, feature.end);
  if (!positions) return null;
  return strand === -1 ? positions.reverse() : positions;
}

function findContiguousPositions(haystack: number[], needle: number[]): number {
  if (needle.length === 0 || needle.length > haystack.length) return -1;
  outer:
  for (let start = 0; start <= haystack.length - needle.length; start++) {
    for (let index = 0; index < needle.length; index++) {
      if (haystack[start + index] !== needle[index]) continue outer;
    }
    return start;
  }
  return -1;
}

function genomicWindowFromTopOrderPositions(positions: number[]): ModelSequenceRange | null {
  if (positions.length === 0) return null;
  return {
    start: positions[0],
    end: positions[positions.length - 1],
  };
}
