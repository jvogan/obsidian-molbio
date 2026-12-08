import { assertNoMultipartTransform } from "./multipart-guard";
import {
  normalizeSequenceEditInput,
  previewSequenceEdit,
  type SequenceEditPreview,
} from "./sequence-edit";
import { extractRange } from "./bio";
import {
  evaluateMotifConstraints,
  motifConstraintFailures,
  summarizeMotifConstraint,
  type MotifConstraint,
  type MotifConstraintEvaluation,
} from "./motif-constraints";
import { splitCircularInclusive } from "./coordinates";
import type {
  ModelSequenceProposalSourcePrecondition,
  ModelSequenceProposalTarget,
  NormalizedModelSequenceEditProposal,
  NormalizedModelSequenceProposal,
} from "./model-sequence-proposal";
import type { Plasmid } from "./types";

export interface ModelSetSequencePreview {
  request: {
    intent: "set-sequence";
    sequenceLength: number;
  };
  nextPlasmid: Plasmid;
  delta: number;
  postSelection: { absStart: number; absEnd: number; anchor: number } | null;
}

export type ModelSequenceProposalPreviewRequest =
  | SequenceEditPreview["request"]
  | ModelSetSequencePreview["request"];

export interface ModelSequenceProposalPreviewEntry {
  ok: boolean;
  index: number;
  label: string;
  rationale?: string;
  confidence?: number;
  warnings: string[];
  metadata?: Record<string, unknown>;
  request?: ModelSequenceProposalPreviewRequest;
  intent?: ModelSequenceProposalPreviewRequest["intent"];
  sourcePrecondition?: ModelSequenceProposalSourcePrecondition;
  newLength?: number;
  delta?: number;
  featuresUpdated?: string[];
  featuresRemoved?: string[];
  featuresUpdatedIds?: string[];
  featuresRemovedIds?: string[];
  multipartChanges?: SequenceEditPreview["multipartChanges"];
  postSelection?: SequenceEditPreview["postSelection"];
  motifResults?: MotifConstraintEvaluation[];
  beforeSnippet?: string;
  afterSnippet?: string;
  error?: string;
}

export interface ModelSequenceProposalPreviewResult {
  target: { path?: string; name: string };
  model?: string;
  proposalWarnings: string[];
  proposalCount: number;
  validPreviewCount: number;
  sourceBoundProposal: NormalizedModelSequenceProposal;
  previews: ModelSequenceProposalPreviewEntry[];
}

export interface ModelSequenceProposalApplyResult {
  nextPlasmid: Plasmid;
  entry: NormalizedModelSequenceEditProposal;
  preview: ModelSequenceProposalPreviewEntry & { ok: true };
  logSummary: string;
}

export type ModelSequenceProposalTargetCheck =
  | { ok: true }
  | { ok: false; message: string };

export function checkModelSequenceProposalTarget(
  proposal: NormalizedModelSequenceProposal,
  plasmid: Plasmid,
  filePath?: string,
): ModelSequenceProposalTargetCheck {
  if (proposal.target.path && filePath && proposal.target.path !== filePath) {
    return {
      ok: false,
      message: `Proposal target path "${proposal.target.path}" does not match resolved file "${filePath}".`,
    };
  }
  if (
    proposal.target.plasmidName &&
    proposal.target.plasmidName.toLowerCase() !== plasmid.name.toLowerCase()
  ) {
    return {
      ok: false,
      message: `Proposal target plasmid "${proposal.target.plasmidName}" does not match "${plasmid.name}".`,
    };
  }
  const targetRange = proposal.target.range;
  const featureId = targetRange?.featureId;
  if (featureId) {
    const matchingFeatures = plasmid.features.filter((candidate) => candidate.id === featureId);
    if (matchingFeatures.length !== 1) {
      return {
        ok: false,
        message: `Proposal target feature ID "${featureId}" must resolve to exactly one live feature; found ${matchingFeatures.length}.`,
      };
    }
    const feature = matchingFeatures[0];
    if (!featureContainsTargetRange(plasmid, feature.start, feature.end, targetRange.start, targetRange.end)) {
      return {
        ok: false,
        message: `Proposal target feature ID "${featureId}" no longer contains ${targetRange.start}..${targetRange.end}.`,
      };
    }
  }
  return { ok: true };
}

function featureContainsTargetRange(
  plasmid: Plasmid,
  featureStart: number,
  featureEnd: number,
  targetStart: number,
  targetEnd: number,
): boolean {
  if (plasmid.topology === "linear" && (targetStart > targetEnd || featureStart > featureEnd)) return false;
  const target = splitCircularInclusive(targetStart, targetEnd, plasmid.length);
  const feature = splitCircularInclusive(featureStart, featureEnd, plasmid.length);
  if (!target || !feature) return false;
  return target.spans.every((targetSpan) => feature.spans.some((featureSpan) =>
    targetSpan.start >= featureSpan.start && targetSpan.end <= featureSpan.end
  ));
}

export function previewModelSetSequence(plasmid: Plasmid, rawSequence: string): ModelSetSequencePreview {
  assertNoMultipartTransform(plasmid);
  if (plasmid.sequence && plasmid.sequence.length > 0) {
    throw new Error("set-sequence proposals only apply to plasmids with no sequence attached.");
  }

  const { sanitized, invalidChars } = normalizeSequenceEditInput(rawSequence);
  if (invalidChars.length > 0) {
    throw new Error(`Filled sequence contains invalid bases: ${invalidChars.join(", ")}.`);
  }
  if (sanitized.length === 0) {
    throw new Error("Filled sequence cannot be empty.");
  }
  if (sanitized.length !== plasmid.length) {
    throw new Error(
      `Filled sequence length (${sanitized.length}) must match plasmid length (${plasmid.length}) so existing feature coordinates remain valid.`,
    );
  }

  return {
    request: {
      intent: "set-sequence",
      sequenceLength: sanitized.length,
    },
    nextPlasmid: {
      ...plasmid,
      sequence: sanitized,
      length: sanitized.length,
    },
    delta: sanitized.length - plasmid.length,
    postSelection: sanitized.length > 0
      ? { absStart: 1, absEnd: sanitized.length, anchor: 1 }
      : null,
  };
}

export function previewModelSequenceProposal(
  plasmid: Plasmid,
  proposal: NormalizedModelSequenceProposal,
  opts?: { filePath?: string },
): ModelSequenceProposalPreviewResult {
  const target = checkModelSequenceProposalTarget(proposal, plasmid, opts?.filePath);
  if (!target.ok) throw new Error(target.message);

  const sourceBoundProposal = bindModelSequenceProposalSourcePreconditions(plasmid, proposal);
  const previews = sourceBoundProposal.proposals.map((entry, index) =>
    previewModelSequenceEntry(plasmid, entry, index, sourceBoundProposal.motifConstraints, sourceBoundProposal.target)
  );
  return {
    target: { path: opts?.filePath, name: plasmid.name },
    model: proposal.model,
    proposalWarnings: proposal.warnings,
    proposalCount: sourceBoundProposal.proposals.length,
    validPreviewCount: previews.filter((preview) => preview.ok).length,
    sourceBoundProposal,
    previews,
  };
}

export function bindModelSequenceProposalSourcePreconditions(
  plasmid: Plasmid,
  proposal: NormalizedModelSequenceProposal,
): NormalizedModelSequenceProposal {
  return {
    ...proposal,
    target: { ...proposal.target },
    proposals: proposal.proposals.map((entry) => {
      if (entry.sourcePrecondition || !entry.request) return entry;
      const sourcePrecondition = sourcePreconditionForRequest(plasmid, entry.request);
      return sourcePrecondition ? { ...entry, sourcePrecondition } : entry;
    }),
  };
}

export function applyModelSequenceProposal(
  plasmid: Plasmid,
  proposal: NormalizedModelSequenceProposal,
  index: number,
  opts?: { filePath?: string },
): ModelSequenceProposalApplyResult {
  const target = checkModelSequenceProposalTarget(proposal, plasmid, opts?.filePath);
  if (!target.ok) throw new Error(target.message);
  if (!Number.isInteger(index) || index < 0 || index >= proposal.proposals.length) {
    throw new Error(`Proposal index ${index} is outside the range 0..${proposal.proposals.length - 1}.`);
  }

  const entry = proposal.proposals[index];
  const preview = previewModelSequenceEntry(plasmid, entry, index, proposal.motifConstraints, proposal.target);
  if (!preview.ok) {
    throw new Error(preview.error ?? "Selected model proposal is not valid.");
  }
  const validPreview = preview as ModelSequenceProposalPreviewEntry & { ok: true };

  if (entry.setSequence != null) {
    const result = previewModelSetSequence(plasmid, entry.setSequence);
    return {
      nextPlasmid: result.nextPlasmid,
      entry,
      preview: validPreview,
      logSummary: `set-sequence ${result.nextPlasmid.length} bp`,
    };
  }
  if (!entry.request) {
    throw new Error("Selected model proposal does not include an executable sequence edit request.");
  }
  const result = previewSequenceEdit(plasmid, entry.request);
  return {
    nextPlasmid: result.nextPlasmid,
    entry,
    preview: validPreview,
    logSummary: `${result.request.intent} ${result.request.absStart}..${result.request.absEnd}`,
  };
}

function previewModelSequenceEntry(
  plasmid: Plasmid,
  entry: NormalizedModelSequenceEditProposal,
  index: number,
  motifConstraints: MotifConstraint[] = [],
  target?: ModelSequenceProposalTarget,
): ModelSequenceProposalPreviewEntry {
  try {
    if (entry.setSequence != null) {
      const preview = previewModelSetSequence(plasmid, entry.setSequence);
      const motif = validateModelSequenceMotifs({
        sourcePlasmid: plasmid,
        candidatePlasmid: preview.nextPlasmid,
        constraints: motifConstraints,
        target,
        postSelection: preview.postSelection,
      });
      const warnings = [...entry.warnings, ...motif.warnings];
      return {
        ok: motif.failures.length === 0,
        index,
        label: entry.label,
        rationale: entry.rationale,
        confidence: entry.confidence,
        warnings,
        metadata: entry.metadata,
        request: preview.request,
        intent: preview.request.intent,
        newLength: preview.nextPlasmid.length,
        delta: preview.delta,
        featuresUpdated: [],
        featuresRemoved: [],
        featuresUpdatedIds: [],
        featuresRemovedIds: [],
        postSelection: preview.postSelection,
        motifResults: motif.results,
        beforeSnippet: "no sequence",
        afterSnippet: formatModelProposalSequenceSnippet(preview.nextPlasmid.sequence ?? ""),
        ...(motif.failures.length > 0 ? { error: motif.failures.join("; ") } : {}),
      };
    }
    if (!entry.request) {
      throw new Error("Model proposal did not include an executable sequence edit request.");
    }
    if (!plasmid.sequence) {
      throw new Error("Plasmid has no sequence attached. Range-edit proposals require a sequence; use set-sequence/fill-sequence to attach one.");
    }
    assertModelSequenceSourcePrecondition(plasmid, entry);
    const preview = previewSequenceEdit(plasmid, entry.request);
    const motif = validateModelSequenceMotifs({
      sourcePlasmid: plasmid,
      candidatePlasmid: preview.nextPlasmid,
      constraints: motifConstraints,
      request: preview.request,
      target,
      postSelection: preview.postSelection,
    });
    const warnings = [...entry.warnings, ...motif.warnings, ...(preview.multipartChanges?.notices ?? [])];
    return {
      ok: motif.failures.length === 0,
      index,
      label: entry.label,
      rationale: entry.rationale,
      confidence: entry.confidence,
      warnings,
      metadata: entry.metadata,
      request: preview.request,
      intent: preview.request.intent,
      sourcePrecondition: entry.sourcePrecondition ?? sourcePreconditionForRequest(plasmid, preview.request),
      newLength: preview.nextPlasmid.length,
      delta: preview.delta,
      featuresUpdated: preview.affectedFeatureNames,
      featuresRemoved: preview.deletedFeatureNames,
      featuresUpdatedIds: preview.affectedFeatureIds,
      featuresRemovedIds: preview.deletedFeatureIds,
      multipartChanges: preview.multipartChanges,
      postSelection: preview.postSelection,
      motifResults: motif.results,
      beforeSnippet: formatModelProposalBeforeSnippet(plasmid, preview.request),
      afterSnippet: formatModelProposalAfterSnippet(preview.request),
      ...(motif.failures.length > 0 ? { error: motif.failures.join("; ") } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      index,
      label: entry.label,
      rationale: entry.rationale,
      confidence: entry.confidence,
      warnings: entry.warnings,
      metadata: entry.metadata,
      request: entry.request ?? (
        entry.setSequence != null
          ? { intent: "set-sequence", sequenceLength: entry.setSequence.length }
          : undefined
      ),
      sourcePrecondition: entry.sourcePrecondition,
      beforeSnippet: entry.request ? formatModelProposalBeforeSnippet(plasmid, entry.request) : undefined,
      afterSnippet: entry.request ? formatModelProposalAfterSnippet(entry.request) : (
        entry.setSequence != null ? formatModelProposalSequenceSnippet(entry.setSequence) : undefined
      ),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function validateModelSequenceMotifs(input: {
  sourcePlasmid: Plasmid;
  candidatePlasmid: Plasmid;
  constraints: MotifConstraint[];
  request?: ModelSequenceProposalPreviewRequest;
  target?: ModelSequenceProposalTarget;
  postSelection?: SequenceEditPreview["postSelection"];
}): { results: MotifConstraintEvaluation[]; failures: string[]; warnings: string[] } {
  if (input.constraints.length === 0) return { results: [], failures: [], warnings: [] };
  const results = evaluateMotifConstraints({
    sourcePlasmid: input.sourcePlasmid,
    candidatePlasmid: input.candidatePlasmid,
    constraints: input.constraints,
    request: input.request && input.request.intent !== "set-sequence" ? input.request : null,
    targetRange: input.target?.range ? { start: input.target.range.start, end: input.target.range.end } : null,
    featureId: input.target?.range?.featureId,
    postSelection: input.postSelection ?? null,
  });
  return {
    results,
    failures: motifConstraintFailures(results).map(summarizeMotifConstraint),
    warnings: results
      .filter((result) => !result.ok && result.severity === "warning")
      .map(summarizeMotifConstraint),
  };
}

function sourcePreconditionForRequest(
  plasmid: Plasmid,
  request: SequenceEditPreview["request"],
): ModelSequenceProposalSourcePrecondition | undefined {
  const sequence = plasmid.sequence;
  if (!sequence) return undefined;
  const absStart = Math.trunc(request.absStart);
  const absEnd = Math.trunc(request.absEnd);
  if (
    !Number.isInteger(absStart) ||
    !Number.isInteger(absEnd) ||
    absStart < 1 ||
    absEnd < 1 ||
    absStart > sequence.length ||
    absEnd > sequence.length
  ) {
    return undefined;
  }
  const source = extractRange(plasmid, absStart, absEnd, 1);
  if (source == null) return undefined;
  return {
    absStart,
    absEnd,
    sequence: source.toUpperCase(),
  };
}

function assertModelSequenceSourcePrecondition(
  plasmid: Plasmid,
  entry: NormalizedModelSequenceEditProposal,
): void {
  const expected = entry.sourcePrecondition;
  const request = entry.request;
  if (!expected) return;
  if (
    request &&
    (expected.absStart !== request.absStart || expected.absEnd !== request.absEnd)
  ) {
    throw new Error(
      `Model proposal source precondition range ${expected.absStart}..${expected.absEnd} does not match executable edit range ${request.absStart}..${request.absEnd}. Re-run preview before applying.`,
    );
  }
  if (!plasmid.sequence) {
    throw new Error("Model proposal source drifted: expected source bases, but the current plasmid has no sequence.");
  }
  if (
    expected.absStart < 1 ||
    expected.absEnd < 1 ||
    expected.absStart > plasmid.sequence.length ||
    expected.absEnd > plasmid.sequence.length
  ) {
    throw new Error(
      `Model proposal source drifted: expected source range ${expected.absStart}..${expected.absEnd} is outside the current sequence.`,
    );
  }
  const current = extractRange(plasmid, expected.absStart, expected.absEnd, 1)?.toUpperCase();
  if (current == null) {
    throw new Error(
      `Model proposal source drifted: expected source range ${expected.absStart}..${expected.absEnd} is outside the current sequence.`,
    );
  }
  if (current !== expected.sequence.toUpperCase()) {
    throw new Error(
      `Model proposal source drifted at ${expected.absStart}..${expected.absEnd}: expected ${formatModelProposalSequenceSnippet(expected.sequence)}, found ${formatModelProposalSequenceSnippet(current)}. Re-run preview before applying.`,
    );
  }
}

function formatModelProposalBeforeSnippet(plasmid: Plasmid, request: SequenceEditPreview["request"]): string {
  const sequence = plasmid.sequence ?? "";
  if (!sequence) return "no sequence";
  const extracted = extractRange(plasmid, request.absStart, request.absEnd, 1);
  if (extracted != null) return formatModelProposalSequenceSnippet(extracted);
  const start = Math.max(0, request.absStart - 1);
  const end = Math.max(start, request.absEnd);
  if (request.intent === "insert-before" || request.intent === "insert-after") {
    return formatModelProposalSequenceSnippet(sequence.slice(start, Math.min(sequence.length, end)));
  }
  return formatModelProposalSequenceSnippet(sequence.slice(start, Math.min(sequence.length, end)));
}

function formatModelProposalAfterSnippet(request: SequenceEditPreview["request"]): string {
  if (request.intent === "delete") return "deleted";
  return formatModelProposalSequenceSnippet(request.replacement ?? "");
}

function formatModelProposalSequenceSnippet(raw: string): string {
  const compact = raw.replace(/\s+/g, "").toUpperCase();
  if (!compact) return "empty";
  if (compact.length <= 36) return compact;
  return `${compact.slice(0, 18)}...${compact.slice(-12)}`;
}
