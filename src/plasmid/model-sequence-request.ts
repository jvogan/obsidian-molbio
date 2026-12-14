import type { ModelSequenceCodingContext } from "./model-sequence-context";
import type { ModelSequenceProposalTarget, NormalizedModelSequenceProposal } from "./model-sequence-proposal";
import type { MotifConstraint } from "./motif-constraints";
import { extractRange } from "./bio";
import { normalizeSequenceEditInput } from "./sequence-edit";
import {
  buildDeterministicModelSequenceProposal,
  isProteinModelSequenceModule,
  modelSequenceModelMetadata,
  modelSequenceProposalLabel,
  type ModelSequenceProposalModelId,
} from "./model-sequence-generators";
import type { Plasmid } from "./types";

export type { ModelSequenceProposalModelId } from "./model-sequence-generators";

export interface ModelSequenceRequestSelection {
  startBp: number;
  endBp: number;
  /** Stable Workbench feature identity used to disambiguate overlapping CDSs. */
  featureId?: string | null;
  sequenceAvailable?: boolean;
  sequencePreview?: string;
  sequencePreviewTruncatedBp?: number;
}

export interface BuildModelSequenceProposalDraftInput {
  model: ModelSequenceProposalModelId;
  filePath?: string | null;
  plasmid: (Pick<Plasmid, "name" | "sequence"> & Partial<Pick<Plasmid, "length">>) | null;
  selection?: ModelSequenceRequestSelection | null;
  codingContext?: ModelSequenceCodingContext | null;
  motifConstraints?: MotifConstraint[];
}

export type ModelSequenceProposalDraftResult =
  | { ok: true; proposal: Record<string, unknown> }
  | { ok: false; reason: string };

interface ModelSequenceModuleContract {
  capabilities?: readonly string[];
  outputArtifactTypes?: readonly string[];
}

export function modelSequenceModuleRequiresCodingContext(moduleId: string, contract?: ModelSequenceModuleContract): boolean {
  return isProteinModelSequenceModule(moduleId)
    || contract?.outputArtifactTypes?.includes("protein-model-proposal") === true
    || contract?.capabilities?.some((capability) =>
      ["protein-design", "modify-protein", "change-protein", "fill-protein"].includes(capability)) === true;
}

export interface BuildModelSequenceModulePreviewBodyInput extends ModelSequenceModuleContract {
  moduleId: string;
  task?: "infill-sequence";
  plasmid: Pick<Plasmid, "sequence"> | null;
  selection?: ModelSequenceRequestSelection | null;
  codingContext?: ModelSequenceCodingContext | null;
  motifConstraints?: MotifConstraint[];
}

export type ModelSequenceModulePreviewBodyResult =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; reason: string };

export interface BuildModelSequenceModuleRunRequestInput extends BuildModelSequenceModulePreviewBodyInput {
  filePath: string;
  plasmid: Plasmid;
}

export type ModelSequenceModuleRunRequestResult =
  | { ok: true; request: Record<string, unknown>; target: ModelSequenceModuleRunTarget }
  | { ok: false; reason: string };

export interface ModelSequenceModuleRunTarget {
  path: string;
  plasmidName: string;
  range?: { start: number; end: number; featureId?: string };
}

const MODEL_SEQUENCE_RANGE_REQUIRED_REASON =
  "Select a sequence range before drafting or running a model edit for an existing sequence.";

export function buildModelSequenceProposalDraft(
  input: BuildModelSequenceProposalDraftInput,
): ModelSequenceProposalDraftResult {
  const targetCheck = validateModelSequenceTarget(input.plasmid, input.selection);
  if (!targetCheck.ok) return targetCheck;

  if (isProteinModelSequenceModule(input.model) && !input.codingContext) {
    return {
      ok: false,
      reason: "Protein model edits require one unambiguous, validated CDS. Select a CDS with a stable feature ID when annotations overlap.",
    };
  }

  if (input.model === "deterministic-sequence-generator") {
    return buildDeterministicModelSequenceProposal({
      filePath: input.filePath,
      plasmid: input.plasmid,
      selection: input.selection,
      codingContext: input.codingContext ?? null,
      motifConstraints: input.motifConstraints ?? [],
    });
  }

  const plasmid = input.plasmid;
  if (!plasmid) return { ok: false, reason: "Open a plasmid note before building a model request." };
  const hasSequence = !!plasmid.sequence;
  const target = buildModelSequenceTarget(input.filePath, plasmid.name, input.selection);
  const task = modelSequenceModuleTask(input.model, plasmid, input.codingContext ?? null);
  const instructions = modelSequenceModuleInstructions(input.model, input.codingContext ?? null, input.motifConstraints ?? []);
  const label = modelSequenceProposalLabel(input.model);
  const proposal = hasSequence
    ? {
      label,
      sequence: selectedSequenceForDraft(input.selection),
      rationale: "Replace this draft with reviewed adapter output before applying.",
      confidence: 0,
    }
    : {
      label,
      fullSequence: "",
      rationale: "Fill this draft with reviewed adapter output before applying.",
      confidence: 0,
    };

  return {
    ok: true,
    proposal: {
      kind: "model-sequence-proposal",
      model: input.model,
      target,
      ...(input.motifConstraints?.length ? { motifConstraints: input.motifConstraints } : {}),
      task,
      intent: hasSequence ? "modify-sequence" : "fill-sequence",
      instructions,
      proposals: [proposal],
      warnings: [
        "Draft generated by MolBio; run/inspect a reviewed adapter before applying.",
      ],
    },
  };
}

export function buildModelSequenceModulePreviewBody(
  input: BuildModelSequenceModulePreviewBodyInput,
): ModelSequenceModulePreviewBodyResult {
  const targetCheck = validateModelSequenceTarget(input.plasmid, input.selection);
  if (!targetCheck.ok) return targetCheck;

  if (input.task === "infill-sequence") {
    if (!input.capabilities?.includes("infill-sequence")) {
      return { ok: false, reason: "This module cannot fill in a selected region; choose an adapter that supports infill." };
    }
    const start = input.selection?.startBp ?? 0;
    const end = input.selection?.endBp ?? 0;
    if (!input.plasmid?.sequence || !Number.isInteger(start) || !Number.isInteger(end)
      || start <= 1 || start > end || end >= input.plasmid.sequence.length) {
      return { ok: false, reason: "Select a non-wrapping range with bases on both sides before filling it with a model." };
    }
  }

  if (modelSequenceModuleRequiresCodingContext(input.moduleId, input) && !input.codingContext) {
    return {
      ok: false,
      reason: "Protein model edits remain disabled until the selection resolves to one frame- and translation-validated CDS.",
    };
  }

  const body: Record<string, unknown> = {
    moduleId: input.moduleId,
    task: input.task ?? modelSequenceModuleTask(input.moduleId, input.plasmid, input.codingContext ?? null, input),
    instructions: modelSequenceModuleInstructions(input.moduleId, input.codingContext ?? null, input.motifConstraints ?? [], input),
  };
  if (input.selection) {
    body.range = {
      startBp: input.selection.startBp,
      endBp: input.selection.endBp,
      ...(input.selection.featureId ? { featureId: input.selection.featureId } : {}),
    };
  }
  if (input.motifConstraints?.length) body.motifConstraints = input.motifConstraints;
  return { ok: true, body };
}

/** Complete, source-bound input shared by foreground review and agent infill. */
export function buildModelSequenceModuleRunRequest(
  input: BuildModelSequenceModuleRunRequestInput,
): ModelSequenceModuleRunRequestResult {
  const previewBody = buildModelSequenceModulePreviewBody(input);
  if (!previewBody.ok) return previewBody;
  const range = input.selection
    ? {
      start: input.selection.startBp,
      end: input.selection.endBp,
      ...(input.selection.featureId ? { featureId: input.selection.featureId } : {}),
    }
    : null;
  const selectedSequence = range && input.plasmid.sequence
    ? extractRange(input.plasmid, range.start, range.end, 1)
    : null;
  const selection = range
    ? {
      ...range,
      ...(selectedSequence != null ? { sequence: selectedSequence } : {}),
      ...(input.codingContext ? { codingContext: input.codingContext } : {}),
    }
    : null;
  const target: ModelSequenceModuleRunTarget = {
    path: input.filePath,
    plasmidName: input.plasmid.name,
    ...(range ? { range } : {}),
  };
  return {
    ok: true,
    target,
    request: {
      kind: "model-sequence-proposal-request",
      task: previewBody.body.task,
      target,
      plasmid: {
        name: input.plasmid.name,
        length: input.plasmid.length,
        topology: input.plasmid.topology,
        sequence: input.plasmid.sequence ?? null,
        features: input.plasmid.features,
      },
      selection,
      ...(input.codingContext ? { codingContext: input.codingContext } : {}),
      ...(previewBody.body.motifConstraints ? { motifConstraints: previewBody.body.motifConstraints } : {}),
      ...(previewBody.body.instructions ? { instructions: previewBody.body.instructions } : {}),
    },
  };
}

/** Require the exact request target. Protein adapters may edit bases within its verified codon window. */
export function validateModelSequenceModuleProposalScope(
  proposal: NormalizedModelSequenceProposal,
  expected: ModelSequenceModuleRunTarget,
  plasmid: Pick<Plasmid, "length" | "topology">,
  task?: "infill-sequence",
  authorizedEditRange?: { start: number; end: number },
): { ok: true } | { ok: false; reason: string } {
  const targetError = modelSequenceModuleTargetError(proposal.target, expected);
  if (targetError) return { ok: false, reason: targetError };
  for (let index = 0; index < proposal.proposals.length; index += 1) {
    const request = proposal.proposals[index].request;
    if (!expected.range) {
      if (request) return { ok: false, reason: `Adapter proposal ${index + 1} contains an edit range that was not requested.` };
      continue;
    }
    if (!request) {
      return { ok: false, reason: `Adapter proposal ${index + 1} is not bound to the requested selection.` };
    }
    // The edit strips whitespace before it writes, so count the bases that will land.
    if (task === "infill-sequence" && (request.intent !== "replace"
      || request.absStart !== expected.range.start || request.absEnd !== expected.range.end
      || normalizeSequenceEditInput(request.replacement ?? "").sanitized.length !== expected.range.end - expected.range.start + 1)) {
      return { ok: false, reason: `Adapter proposal ${index + 1} must replace the entire requested selection with the same number of bases.` };
    }
    const editRange = authorizedEditRange ?? expected.range;
    if (!rangeContainsRange(editRange, request, plasmid)) {
      return {
        ok: false,
        reason: `Adapter proposal ${index + 1} edits ${request.absStart}..${request.absEnd}, outside the authorized edit range ${editRange.start}..${editRange.end}.`,
      };
    }
  }
  return { ok: true };
}

function modelSequenceModuleTargetError(
  actual: ModelSequenceProposalTarget,
  expected: ModelSequenceModuleRunTarget,
): string | null {
  if (actual.path !== expected.path) return `Adapter proposal must target the exact note path "${expected.path}".`;
  if (actual.plasmidName !== expected.plasmidName) {
    return `Adapter proposal must target the exact plasmid name "${expected.plasmidName}".`;
  }
  if (!expected.range) return actual.range ? "Adapter proposal returned an unexpected target range." : null;
  if (
    !actual.range
    || actual.range.start !== expected.range.start
    || actual.range.end !== expected.range.end
    || actual.range.featureId !== expected.range.featureId
  ) {
    return `Adapter proposal must target the exact requested range ${expected.range.start}..${expected.range.end}${expected.range.featureId ? ` (${expected.range.featureId})` : ""}.`;
  }
  return null;
}

function rangeContainsRange(
  outer: { start: number; end: number },
  inner: { absStart: number; absEnd: number },
  plasmid: Pick<Plasmid, "length" | "topology">,
): boolean {
  if (inner.absStart < 1 || inner.absStart > plasmid.length || inner.absEnd < 1 || inner.absEnd > plasmid.length) return false;
  const segments = (start: number, end: number): Array<[number, number]> =>
    start <= end
      ? [[start, end]]
      : plasmid.topology === "circular"
        ? [[start, plasmid.length], [1, end]]
        : [];
  const outerSegments = segments(outer.start, outer.end);
  const innerSegments = segments(inner.absStart, inner.absEnd);
  return innerSegments.length > 0
    && innerSegments.every(([start, end]) => outerSegments.some(([outerStart, outerEnd]) =>
      start >= outerStart && end <= outerEnd
    ));
}

export function modelSequenceModuleTask(
  moduleId: string,
  plasmid: Pick<Plasmid, "sequence"> | null,
  codingContext: ModelSequenceCodingContext | null,
  contract?: ModelSequenceModuleContract,
): string {
  if (!plasmid?.sequence) return "fill-sequence";
  if (codingContext && modelSequenceModuleRequiresCodingContext(moduleId, contract)) return "modify-protein-coding-window";
  return "modify-sequence";
}

export function modelSequenceModuleInstructions(
  moduleId: string,
  codingContext: ModelSequenceCodingContext | null,
  motifConstraints: MotifConstraint[] = [],
  contract?: ModelSequenceModuleContract,
): string {
  const motifText = motifConstraintInstructionText(motifConstraints);
  if (codingContext && modelSequenceModuleRequiresCodingContext(moduleId, contract)) {
    return [
      "Use the codingContext proteinSequence, selectedCodingSequence, and codonWindow fields.",
      "Return back-translated model-sequence-proposal JSON for review.",
      motifText,
      "Do not apply edits.",
    ].filter(Boolean).join(" ");
  }
  if (modelSequenceModelMetadata(moduleId).family === "carbon") {
    return [
      "Use the target plasmid, selection, and optional codingContext fields.",
      "Return DNA/RNA model-sequence-proposal JSON for review.",
      "Preserve target length unless the requested task explicitly requires an insertion or deletion.",
      motifText,
      "Do not apply edits.",
    ].filter(Boolean).join(" ");
  }
  if (codingContext) {
    return [
      "Use the codingContext feature, codingStrand, selectedCodingSequence, and codonWindow fields.",
      "Preserve reading frame, coding strand, codon-window semantics, and feature coordinates in the returned model-sequence-proposal JSON.",
      motifText,
      "Do not apply edits.",
    ].filter(Boolean).join(" ");
  }
  return [
    "Return model-sequence-proposal JSON for review.",
    motifText,
    "Do not apply edits.",
  ].filter(Boolean).join(" ");
}

function motifConstraintInstructionText(constraints: MotifConstraint[]): string {
  if (constraints.length === 0) return "";
  const summary = constraints
    .slice(0, 4)
    .map((constraint) => {
      const scope = constraint.scope ? ` in ${constraint.scope}` : "";
      const strand = constraint.strand ? ` on ${constraint.strand}` : "";
      return `${constraint.mode} ${constraint.kind} ${constraint.pattern}${scope}${strand}`;
    })
    .join("; ");
  const suffix = constraints.length > 4 ? `; plus ${constraints.length - 4} more` : "";
  return `Honor motifConstraints and echo them unchanged in the returned proposal so MolBio can validate them: ${summary}${suffix}.`;
}

function validateModelSequenceTarget(
  plasmid: Pick<Plasmid, "sequence"> | null,
  selection: ModelSequenceRequestSelection | null | undefined,
): { ok: true } | { ok: false; reason: string } {
  if (!plasmid) return { ok: false, reason: "Open a plasmid note before building a model request." };
  if (plasmid.sequence && !selection) {
    return { ok: false, reason: MODEL_SEQUENCE_RANGE_REQUIRED_REASON };
  }
  return { ok: true };
}

function buildModelSequenceTarget(
  path: string | null | undefined,
  plasmidName: string,
  selection: ModelSequenceRequestSelection | null | undefined,
): Record<string, unknown> {
  const target: Record<string, unknown> = {
    path: path ?? undefined,
    plasmidName,
  };
  if (selection) {
    target.range = {
      start: selection.startBp,
      end: selection.endBp,
      ...(selection.featureId ? { featureId: selection.featureId } : {}),
    };
  }
  return target;
}

function selectedSequenceForDraft(selection: ModelSequenceRequestSelection | null | undefined): string {
  return selection?.sequenceAvailable === true && selection.sequencePreviewTruncatedBp === 0
    ? selection.sequencePreview ?? ""
    : "";
}
