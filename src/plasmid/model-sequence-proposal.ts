import type { SequenceEditIntent, SequenceEditRequest } from "./sequence-edit";
import { parseMotifConstraints, type MotifConstraint } from "./motif-constraints";

export interface ModelSequenceProposalTarget {
  path?: string;
  plasmidName?: string;
  range?: {
    start: number;
    end: number;
    /** Stable coding-feature identity, retained for unambiguous review context. */
    featureId?: string;
  };
}

export interface NormalizedModelSequenceProposal {
  kind: "model-sequence-proposal";
  model?: string;
  target: ModelSequenceProposalTarget;
  motifConstraints: MotifConstraint[];
  proposals: NormalizedModelSequenceEditProposal[];
  warnings: string[];
}

export interface NormalizedModelSequenceEditProposal {
  label: string;
  intent: SequenceEditIntent | "set-sequence";
  request?: SequenceEditRequest;
  setSequence?: string;
  sourcePrecondition?: ModelSequenceProposalSourcePrecondition;
  rationale?: string;
  confidence?: number;
  warnings: string[];
  metadata?: Record<string, unknown>;
}

export interface ModelSequenceProposalSourcePrecondition {
  absStart: number;
  absEnd: number;
  sequence: string;
}

export type ModelSequenceProposalParseResult =
  | { ok: true; proposal: NormalizedModelSequenceProposal }
  | { ok: false; errors: string[] };

type ParsedModelSequenceIntent =
  | SequenceEditIntent
  | "set-sequence"
  | "fill-sequence"
  | "change-sequence"
  | "modify-sequence";

const EDIT_INTENTS = new Set<ParsedModelSequenceIntent>([
  "replace",
  "insert-before",
  "insert-after",
  "delete",
  "set-sequence",
  "fill-sequence",
  "change-sequence",
  "modify-sequence",
]);

export function parseModelSequenceProposal(raw: unknown): ModelSequenceProposalParseResult {
  const errors: string[] = [];
  if (!isRecord(raw)) {
    return { ok: false, errors: ["Proposal output must be a JSON object."] };
  }

  const kind = optionalString(raw.kind);
  if (kind != null && kind !== "model-sequence-proposal") {
    errors.push('"kind" must be "model-sequence-proposal" when provided.');
  }

  const target = parseTarget(raw.target, errors);
  const motifConstraints = parseMotifConstraints(raw.motifConstraints ?? raw.constraints);
  if (!motifConstraints.ok) errors.push(...motifConstraints.errors);
  const parsedMotifConstraints = motifConstraints.ok ? motifConstraints.constraints : [];
  const topIntent = parseIntent(raw.intent, "intent", errors);
  const proposalsRaw = proposalList(raw);
  if (proposalsRaw.length === 0) {
    errors.push('"proposals" must contain at least one model edit proposal.');
  }

  const proposals: NormalizedModelSequenceEditProposal[] = [];
  proposalsRaw.forEach((entry, index) => {
    const parsed = parseProposalEntry(entry, index, target, topIntent, errors);
    if (parsed) proposals.push(parsed);
  });

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    proposal: {
      kind: "model-sequence-proposal",
      model: optionalString(raw.model),
      target,
      motifConstraints: parsedMotifConstraints,
      proposals,
      warnings: stringArray(raw.warnings),
    },
  };
}

function parseProposalEntry(
  raw: unknown,
  index: number,
  target: ModelSequenceProposalTarget,
  topIntent: ParsedModelSequenceIntent | undefined,
  errors: string[],
): NormalizedModelSequenceEditProposal | null {
  const prefix = `proposals[${index}]`;
  if (!isRecord(raw)) {
    errors.push(`${prefix} must be a JSON object.`);
    return null;
  }

  const edit = isRecord(raw.edit) ? raw.edit : isRecord(raw.request) ? raw.request : raw;
  const parsedIntent = parseIntent(edit.intent ?? raw.intent, `${prefix}.intent`, errors) ?? topIntent ?? "replace";
  const replacementValue =
    edit.replacement
    ?? raw.replacement
    ?? edit.sequence
    ?? raw.sequence
    ?? edit.replacementSequence
    ?? raw.replacementSequence
    ?? edit.newSequence
    ?? raw.newSequence
    ?? edit.editedSequence
    ?? raw.editedSequence
    ?? edit.full_sequence
    ?? raw.full_sequence
    ?? edit.fullSequence
    ?? raw.fullSequence
    ?? edit.setSequence
    ?? raw.setSequence;

  const range = parseRange(edit.range ?? raw.range, `${prefix}.range`, errors) ?? target.range;
  const intent = normalizeProposalIntent(
    parsedIntent,
    !!range || hasCoordinateTarget(edit) || hasCoordinateTarget(raw),
  );

  if (intent === "set-sequence" && typeof replacementValue !== "string") {
    errors.push(`${prefix}.sequence, ${prefix}.fullSequence, or ${prefix}.replacement must be a string for ${parsedIntent}.`);
    return null;
  }

  const confidence = parseConfidence(raw.confidence, `${prefix}.confidence`, errors);
  const metadata = isRecord(raw.metadata) ? { ...raw.metadata } : undefined;
  if (intent === "set-sequence") {
    return {
      label: optionalString(raw.label) ?? `Proposal ${index + 1}`,
      intent: "set-sequence",
      setSequence: String(replacementValue),
      rationale: optionalString(raw.rationale),
      confidence,
      warnings: stringArray(raw.warnings),
      ...(metadata ? { metadata } : {}),
    };
  }

  const absStart = numberField(edit.absStart ?? edit.startBp ?? edit.start_bp ?? edit.start ?? raw.absStart ?? raw.startBp ?? raw.start_bp ?? raw.start ?? range?.start, `${prefix}.absStart`, errors);
  const absEnd = numberField(edit.absEnd ?? edit.endBp ?? edit.end_bp ?? edit.end ?? raw.absEnd ?? raw.endBp ?? raw.end_bp ?? raw.end ?? range?.end, `${prefix}.absEnd`, errors);

  if (intent !== "delete" && typeof replacementValue !== "string") {
    errors.push(`${prefix}.sequence or ${prefix}.replacement must be a string for ${intent}.`);
  }

  if (absStart == null || absEnd == null) return null;

  const request: SequenceEditRequest = intent === "delete"
    ? { intent, absStart, absEnd }
    : { intent, absStart, absEnd, replacement: String(replacementValue) };
  const sourcePrecondition = parseSourcePrecondition(
    edit.sourcePrecondition ?? raw.sourcePrecondition ?? edit.expectedSource ?? raw.expectedSource,
    edit.expectedSequence ?? raw.expectedSequence ?? edit.sourceSequence ?? raw.sourceSequence ?? edit.beforeSequence ?? raw.beforeSequence,
    absStart,
    absEnd,
    `${prefix}.sourcePrecondition`,
    errors,
  );

  return {
    label: optionalString(raw.label) ?? `Proposal ${index + 1}`,
    intent,
    request,
    ...(sourcePrecondition ? { sourcePrecondition } : {}),
    rationale: optionalString(raw.rationale),
    confidence,
    warnings: stringArray(raw.warnings),
    ...(metadata ? { metadata } : {}),
  };
}

function proposalList(raw: Record<string, unknown>): unknown[] {
  for (const key of ["proposals", "edits", "candidates", "suggestions"]) {
    const value = raw[key];
    if (Array.isArray(value)) return value;
  }
  return raw.proposal != null ? [raw.proposal] : [];
}

function parseTarget(raw: unknown, errors: string[]): ModelSequenceProposalTarget {
  if (raw == null) return {};
  if (!isRecord(raw)) {
    errors.push('"target" must be a JSON object when provided.');
    return {};
  }
  return {
    path: optionalString(raw.path),
    plasmidName: optionalString(raw.plasmidName),
    range: parseRange(raw.range ?? raw.bridgeRange, "target.range", errors),
  };
}

function parseRange(
  raw: unknown,
  label: string,
  errors: string[],
): { start: number; end: number; featureId?: string } | undefined {
  if (raw == null) return undefined;
  if (!isRecord(raw)) {
    errors.push(`${label} must be a JSON object when provided.`);
    return undefined;
  }
  const rangeRaw = isRecord(raw.bridgeRange) ? raw.bridgeRange : raw;
  const start = numberField(
    rangeRaw.start ?? rangeRaw.startBp ?? rangeRaw.start_bp ?? rangeRaw.absStart,
    `${label}.start`,
    errors,
  );
  const end = numberField(
    rangeRaw.end ?? rangeRaw.endBp ?? rangeRaw.end_bp ?? rangeRaw.absEnd,
    `${label}.end`,
    errors,
  );
  const featureIdRaw = rangeRaw.featureId ?? rangeRaw.feature_id;
  const featureId = optionalString(featureIdRaw);
  if (featureIdRaw != null && !featureId) {
    errors.push(`${label}.featureId must be a non-empty stable feature ID when provided.`);
  }
  return start != null && end != null
    ? { start, end, ...(featureId ? { featureId } : {}) }
    : undefined;
}

function parseSourcePrecondition(
  raw: unknown,
  sequenceField: unknown,
  fallbackStart: number,
  fallbackEnd: number,
  label: string,
  errors: string[],
): ModelSequenceProposalSourcePrecondition | undefined {
  if (raw == null && sequenceField == null) return undefined;

  if (typeof raw === "string") {
    return sourcePreconditionFromParts(fallbackStart, fallbackEnd, raw, label, errors);
  }
  if (raw == null) {
    return sourcePreconditionFromParts(fallbackStart, fallbackEnd, sequenceField, label, errors);
  }
  if (!isRecord(raw)) {
    errors.push(`${label} must be a JSON object or source sequence string when provided.`);
    return undefined;
  }

  const nestedRange = raw.range ?? raw.bridgeRange;
  if (nestedRange != null && !isRecord(nestedRange)) {
    errors.push(`${label}.range must be an object when provided.`);
  }
  const rangeRecord = isRecord(nestedRange) ? nestedRange : undefined;
  const suppliedStart = raw.absStart
    ?? raw.startBp
    ?? raw.start_bp
    ?? raw.start
    ?? rangeRecord?.start
    ?? rangeRecord?.startBp
    ?? rangeRecord?.start_bp
    ?? rangeRecord?.absStart;
  const suppliedEnd = raw.absEnd
    ?? raw.endBp
    ?? raw.end_bp
    ?? raw.end
    ?? rangeRecord?.end
    ?? rangeRecord?.endBp
    ?? rangeRecord?.end_bp
    ?? rangeRecord?.absEnd;
  const absStart = numberField(
    suppliedStart ?? fallbackStart,
    `${label}.absStart`,
    errors,
  );
  const absEnd = numberField(
    suppliedEnd ?? fallbackEnd,
    `${label}.absEnd`,
    errors,
  );
  // A source precondition is a CAS for the executable edit, not an
  // independently-selected range.  Accepting caller coordinates here would
  // let review validate one window while apply mutates another window.
  if (absStart != null && absStart !== fallbackStart) {
    errors.push(
      `${label}.absStart must match the executable edit start (${fallbackStart}).`,
    );
  }
  if (absEnd != null && absEnd !== fallbackEnd) {
    errors.push(
      `${label}.absEnd must match the executable edit end (${fallbackEnd}).`,
    );
  }
  return sourcePreconditionFromParts(
    absStart === fallbackStart ? absStart : fallbackStart,
    absEnd === fallbackEnd ? absEnd : fallbackEnd,
    raw.sequence ?? raw.expectedSequence ?? raw.sourceSequence ?? raw.beforeSequence ?? sequenceField,
    label,
    errors,
  );
}

function sourcePreconditionFromParts(
  absStart: number | undefined,
  absEnd: number | undefined,
  rawSequence: unknown,
  label: string,
  errors: string[],
): ModelSequenceProposalSourcePrecondition | undefined {
  if (absStart == null || absEnd == null) return undefined;
  if (typeof rawSequence !== "string") {
    errors.push(`${label}.sequence must be a string.`);
    return undefined;
  }
  const sequence = normalizeSourceSequence(rawSequence, `${label}.sequence`, errors);
  if (sequence == null) return undefined;
  if (absStart <= absEnd && sequence.length !== absEnd - absStart + 1) {
    errors.push(`${label}.sequence length must match ${absStart}..${absEnd}.`);
    return undefined;
  }
  return { absStart, absEnd, sequence };
}

function normalizeSourceSequence(raw: string, label: string, errors: string[]): string | undefined {
  const compact = raw.replace(/\s+/g, "").toUpperCase();
  if (!compact) {
    errors.push(`${label} cannot be empty.`);
    return undefined;
  }
  const invalidChars = [...new Set(compact.replace(/[ACGTN]/g, "").split(""))].filter(Boolean);
  if (invalidChars.length > 0) {
    errors.push(`${label} contains invalid bases: ${invalidChars.join(", ")}.`);
    return undefined;
  }
  return compact;
}

function parseIntent(raw: unknown, label: string, errors: string[]): ParsedModelSequenceIntent | undefined {
  if (raw == null) return undefined;
  if (typeof raw !== "string" || !EDIT_INTENTS.has(raw as ParsedModelSequenceIntent)) {
    errors.push(`${label} must be one of replace, insert-before, insert-after, delete, set-sequence, fill-sequence, change-sequence, modify-sequence.`);
    return undefined;
  }
  return raw as ParsedModelSequenceIntent;
}

function normalizeProposalIntent(
  intent: ParsedModelSequenceIntent,
  hasRangeOrCoordinateTarget: boolean,
): SequenceEditIntent | "set-sequence" {
  if (intent === "fill-sequence" || intent === "change-sequence" || intent === "modify-sequence") {
    return hasRangeOrCoordinateTarget ? "replace" : "set-sequence";
  }
  return intent;
}

function hasCoordinateTarget(raw: Record<string, unknown>): boolean {
  return raw.absStart != null
    || raw.startBp != null
    || raw.start_bp != null
    || raw.start != null
    || raw.absEnd != null
    || raw.endBp != null
    || raw.end_bp != null
    || raw.end != null;
}

function numberField(raw: unknown, label: string, errors: string[]): number | undefined {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    errors.push(`${label} must be a positive integer.`);
    return undefined;
  }
  return value;
}

function parseConfidence(raw: unknown, label: string, errors: string[]): number | undefined {
  if (raw == null) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    errors.push(`${label} must be a number from 0 to 1.`);
    return undefined;
  }
  return value;
}

function optionalString(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
}

function stringArray(raw: unknown): string[] {
  return Array.isArray(raw)
    ? raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}
