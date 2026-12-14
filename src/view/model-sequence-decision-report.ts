import type { App, TFile } from "obsidian";
import { readCloningNoteMetadata } from "../cloning-note-metadata";
import {
  localModuleReportAttestation,
  type LocalModuleAttestation,
  type LocalModuleReportAttestation,
} from "../modules/local-modules";
import type { NormalizedModelSequenceProposal } from "../plasmid/model-sequence-proposal";
import type { ModelSequenceProposalPreviewEntry } from "../plasmid/model-sequence-review";
import { buildOperationReportNotebook, renderOperationReportMarkdown } from "../plasmid/operation-report";
import { normalizeSequenceEditInput } from "../plasmid/sequence-edit";
import { isResearchFrontmatterPrivate } from "../notebook-research";
import { buildMolBioTypedNotebookCell } from "../notebook-schema";
import { configuredReportFolder, ensureGeneratedOutputFolder, generatedOutputName, type GeneratedOutputNameOptions } from "../vault-names";
import { computeVaultRevision, type VaultRevision } from "../vault-revision";
import { safeErrorMessage } from "../util/safe-error";
import { parseSourceFrontmatter } from "../util/source-frontmatter";
import { logActivity, type ActivityMetadata } from "./activity-log";

const UNREADABLE_SOURCE_PRIVACY = "Cannot read the source frontmatter privacy classification. The sequence was applied, but no decision report was saved.";
const CREDENTIAL_FIELD = /^(?:authorization|proxyauthorization|xapikey|apikey|accesstoken|refreshtoken|authtoken|sessiontoken|idtoken|clientsecret|password|passwd|secret|privatekey|cookie|setcookie|credentials)$/i;

export type ModelSequenceDecisionSourcePrivacy =
  | { ok: true; isPrivate: boolean }
  | { ok: false; error: string };

export interface ModelSequenceModuleRunEvidence {
  moduleId: string;
  moduleLabel: string;
  proposalSha256: string;
  durationMs?: number;
  configSha256?: string;
  executionManifestSha256?: string;
  executableSha256?: string;
  closure: LocalModuleReportAttestation["closure"];
}

export interface ModelSequenceDecisionReportInput {
  sourcePath: string;
  sourceId?: string;
  plasmidName: string;
  featureName?: string;
  proposal: NormalizedModelSequenceProposal;
  selectedIndex: number;
  selected: ModelSequenceProposalPreviewEntry;
  sourceRevision: VaultRevision;
  sequenceCommitRevision: VaultRevision;
  /** Classification captured from the same source bytes as sourceRevision. */
  sourcePrivacy: ModelSequenceDecisionSourcePrivacy;
  moduleEvidence?: ModelSequenceModuleRunEvidence;
  completedAt: string;
  actor?: string;
}

export interface ModelSequenceDecisionReportBuildResult {
  markdown: string;
  proposalSha256: string;
}

export interface PersistModelSequenceDecisionResult {
  reportSaved: boolean;
  reportPath?: string;
  reportFile?: TFile;
  reportError?: string;
  activityPersisted: boolean;
  proposalSha256: string;
}

export function modelSequenceProposalSha256(proposal: NormalizedModelSequenceProposal): string {
  return computeVaultRevision(JSON.stringify(proposal));
}

/**
 * Classify the exact source snapshot reviewed by the atomic apply callback.
 * A present but unreadable frontmatter block must never fall through to
 * public: the report embeds the reviewed proposal and exact DNA.
 */
export function classifyModelSequenceDecisionSourcePrivacy(
  source: string,
): ModelSequenceDecisionSourcePrivacy {
  const metadata = parseSourceFrontmatter(source);
  if (metadata.present && !metadata.frontmatter) {
    return { ok: false, error: UNREADABLE_SOURCE_PRIVACY };
  }
  return {
    ok: true,
    isPrivate: isResearchFrontmatterPrivate(readCloningNoteMetadata(source, metadata.frontmatter)),
  };
}

export function bindModelSequenceModuleEvidence(
  proposal: NormalizedModelSequenceProposal,
  moduleId: string,
  moduleLabel: string,
  attestation?: LocalModuleAttestation,
  durationMs?: number,
): ModelSequenceModuleRunEvidence {
  const bounded = localModuleReportAttestation(attestation);
  return {
    moduleId,
    moduleLabel,
    proposalSha256: modelSequenceProposalSha256(proposal),
    ...(finiteNonnegative(durationMs) ? { durationMs } : {}),
    ...(bounded ?? { closure: [] }),
  };
}

export function matchingModelSequenceModuleEvidence(
  proposal: NormalizedModelSequenceProposal,
  evidence: ModelSequenceModuleRunEvidence | null | undefined,
): ModelSequenceModuleRunEvidence | undefined {
  return evidence?.proposalSha256 === modelSequenceProposalSha256(proposal)
    ? evidence
    : undefined;
}

export function buildModelSequenceDecisionReport(
  input: ModelSequenceDecisionReportInput,
): ModelSequenceDecisionReportBuildResult {
  if (!input.sourcePrivacy.ok) {
    throw new Error(input.sourcePrivacy.error);
  }
  const proposalSha256 = modelSequenceProposalSha256(input.proposal);
  const moduleEvidence = matchingModelSequenceModuleEvidence(input.proposal, input.moduleEvidence);
  const actor = input.actor ?? "user";
  const warnings = [...new Set([
    ...input.proposal.warnings,
    ...input.selected.warnings,
  ])].slice(0, 256).map(reportMessage);
  const notebook = buildOperationReportNotebook({
    operationName: "model-sequence-proposal",
    status: "succeeded",
    title: `Model sequence decision - ${input.plasmidName}`,
    summary: `Applied ${inlineCode(input.selected.label)} (candidate ${input.selectedIndex + 1}).`,
    source: moduleEvidence ? `local-module:${redactReportText(moduleEvidence.moduleId)}` : "Model proposal review",
    by: actor,
    createdAt: input.completedAt,
    isPrivate: input.sourcePrivacy.isPrivate,
    subject: {
      name: input.plasmidName,
      type: "plasmid",
      id: input.sourceId,
      path: input.sourcePath,
    },
    inputs: [
      { label: "Selected proposal index (0-based)", value: input.selectedIndex },
      { label: "Source revision", value: input.sourceRevision },
      { label: "Proposal SHA-256", value: proposalSha256 },
    ],
    outputs: [{ label: "Sequence commit revision", value: input.sequenceCommitRevision }],
    warnings,
    review: {
      outputLength: input.selected.newLength,
    },
  });
  const [summary, review, structured, ...details] = notebook.cells;
  notebook.cells = [
    summary,
    buildMolBioTypedNotebookCell("markdown", "Target and changes", targetAndChanges(input), { id: "target-and-changes" }),
    buildMolBioTypedNotebookCell("markdown", "Model and metrics", modelAndMetrics(input, moduleEvidence), { id: "model-and-metrics" }),
    review,
    ...details,
    structured,
    jsonCell("reviewed-proposal", "Reviewed proposal", input.proposal),
    ...(moduleEvidence ? [jsonCell("module-attestation", "Module attestation", moduleEvidence)] : []),
  ];
  return { markdown: renderOperationReportMarkdown(notebook), proposalSha256 };
}

type WriteDecisionReport = (
  name: string,
  options: GeneratedOutputNameOptions,
  revision: VaultRevision,
  create: (path: string) => Promise<TFile>,
) => Promise<TFile>;

export async function persistModelSequenceDecision(
  app: App,
  file: TFile,
  input: ModelSequenceDecisionReportInput,
  detail: string,
  log: typeof logActivity = logActivity,
  write?: WriteDecisionReport,
): Promise<PersistModelSequenceDecisionResult> {
  let reportFile: TFile | undefined;
  let reportError: string | undefined;
  const proposalSha256 = modelSequenceProposalSha256(input.proposal);
  try {
    const built = buildModelSequenceDecisionReport(input);
    const folder = configuredReportFolder(app);
    const stamp = input.completedAt.replace(/[:.]/g, "-");
    const name = `Model decision ${input.plasmidName} ${stamp}`;
    const options = {
      folder,
      fallback: "model-sequence-decision",
    };
    const create = async (path: string) => {
      await ensureGeneratedOutputFolder(app, folder);
      return app.vault.create(path, built.markdown);
    };
    reportFile = write
      ? await write(name, options, computeVaultRevision(built.markdown), create)
      : await create(generatedOutputName(app, name, options).filePath);
  } catch (err) {
    reportError = safeErrorMessage(err, 500);
  }

  const reportPath = reportFile?.path;
  const reportSaved = reportFile !== undefined;
  const metadata: ActivityMetadata = {
    operationId: "model-sequence-proposal",
    ...(reportPath ? { reportPath } : {}),
    resultStatus: reportSaved ? "succeeded" : "warning",
    resultDetail: `Reviewed proposal ${proposalSha256}; source ${input.sourceRevision}; sequence commit ${input.sequenceCommitRevision}${reportError ? `; decision report save failed: ${reportError}` : ""}.`,
  };
  let activityPersisted = false;
  try {
    activityPersisted = await log(app, file, "model-sequence-proposal", redactReportText(detail), input.actor ?? "user", metadata);
  } catch (err) {
    console.warn("[molbio] model decision activity could not be saved", safeErrorMessage(err, 500));
  }
  return {
    reportSaved,
    reportPath,
    reportFile,
    reportError,
    activityPersisted,
    proposalSha256,
  };
}

function jsonCell(id: string, title: string, value: unknown) {
  return buildMolBioTypedNotebookCell("operation", title, JSON.stringify(value, redactReportValue, 2), { id, language: "json" });
}

function reportMessage(value: string): string {
  return redactReportText(value).slice(0, 1_000).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function targetAndChanges(input: ModelSequenceDecisionReportInput): string {
  const { target } = input.proposal;
  const candidate = input.proposal.proposals[input.selectedIndex];
  const request = input.selected.request ?? candidate?.request;
  const before = input.selected.sourcePrecondition?.sequence ?? candidate?.sourcePrecondition?.sequence;
  const lines = [`- Note: ${inlineCode(input.sourcePath)}`];
  if (input.sourceId) lines.push(`- Construct ID: ${inlineCode(input.sourceId)}`);
  if (target.range?.featureId) {
    const feature = input.featureName ? `${inlineCode(input.featureName)} ` : "";
    lines.push(`- Feature: ${feature}${inlineCode(target.range.featureId)}`);
  }
  if (target.range && (!request || !("absStart" in request)
    || request.absStart !== target.range.start || request.absEnd !== target.range.end)) {
    lines.push(`- Requested range: ${bpRange(target.range.start, target.range.end)}`);
  }
  if (request && "absStart" in request) {
    const insert = request.intent === "insert-before" || request.intent === "insert-after";
    lines.push(`- Applied ${insert ? "anchor" : "range"}: ${bpRange(request.absStart, request.absEnd)} (${request.intent})`);
    if (insert) {
      if (before) lines.push(`- Anchor DNA: ${sequenceLabel(before, "bp")}`);
      if (request.replacement) lines.push(`- DNA: no bases → ${sequenceLabel(request.replacement, "bp")} inserted`);
    } else if (request.intent === "delete") {
      lines.push(`- DNA: ${sequenceLabel(before, "bp")} → deleted`);
    } else {
      lines.push(`- DNA: ${sequenceLabel(before, "bp")} → ${sequenceLabel(request.replacement, "bp")}`);
    }
  } else if (candidate?.setSequence != null) {
    const { sanitized } = normalizeSequenceEditInput(candidate.setSequence);
    lines.push(`- Applied range: entire note (${sanitized.length} bp)`);
    lines.push(`- DNA: no sequence → ${sequenceLabel(sanitized, "bp")}`);
  }

  const metadata = candidateMetadata(input);
  const beforeAa = aminoAcidSequence(metadata.inputAminoAcids ?? metadata.aminoAcids);
  const afterAa = aminoAcidSequence(metadata.candidateAminoAcids ?? metadata.generatedAminoAcids)
    ?? (metadata.mode === "score" ? beforeAa : undefined);
  if (beforeAa && afterAa) {
    const start = metadata.codonStartIndex;
    const end = metadata.codonEndIndex;
    const window = Number.isSafeInteger(start) && Number.isSafeInteger(end) ? ` (residues ${start}–${end})` : "";
    lines.push(`- Model-reported amino acids${window}: ${sequenceLabel(beforeAa, "aa")} → ${sequenceLabel(afterAa, "aa")}`);
  }
  const changes = metadata.aminoAcidChanges;
  if (Array.isArray(changes) && changes.length > 0) {
    const positions = changes.slice(0, 4).flatMap((change) => {
      const record = asRecord(change);
      const before = aminoAcidSequence(record?.before);
      const after = aminoAcidSequence(record?.after);
      const index = record?.aminoAcidIndex;
      return before?.length === 1 && after?.length === 1 && Number.isSafeInteger(index)
        ? [`${before}${index}→${after}`]
        : [];
    });
    if (positions.length) lines.push(`- Model-reported substitutions: ${positions.join(", ")}${changes.length > 4 ? ", …" : ""}`);
  }
  return lines.join("\n");
}

function modelAndMetrics(input: ModelSequenceDecisionReportInput, moduleEvidence?: ModelSequenceModuleRunEvidence): string {
  const candidate = input.proposal.proposals[input.selectedIndex];
  const metadata = candidateMetadata(input);
  const lines = [`- Model: ${input.proposal.model ? inlineCode(input.proposal.model) : "Unreported"}`];
  if (typeof metadata.checkpoint === "string" && metadata.checkpoint.trim()) {
    lines.push(`- Checkpoint: ${inlineCode(metadata.checkpoint)}`);
  }
  const endpoint = metadata.endpoint ?? metadata.endpointUrl ?? metadata.baseUrl;
  const safeEndpoint = redactEndpoint(endpoint);
  if (typeof safeEndpoint === "string") lines.push(`- Endpoint origin: ${inlineCode(safeEndpoint)}`);
  else if (safeEndpoint?.host) lines.push(`- Endpoint host: ${inlineCode(safeEndpoint.host)}`);
  else if (safeEndpoint?.kind) lines.push(`- Endpoint: ${inlineCode(safeEndpoint.kind)}`);
  if (moduleEvidence) lines.push(`- Adapter: ${inlineCode(moduleEvidence.moduleLabel)}`);
  const confidence = input.selected.confidence ?? candidate?.confidence;
  if (finiteNonnegative(confidence)) lines.push(`- Confidence: ${Number((confidence * 100).toPrecision(6))}%`);

  const shape = metadata.meanEmbeddingShape ?? metadata.embeddingShape;
  if (Array.isArray(shape) && shape.length > 0 && shape.length <= 8
    && shape.every((dimension) => Number.isSafeInteger(dimension) && dimension >= 0)) {
    lines.push(`- ${metadata.meanEmbeddingShape != null ? "Mean embedding shape" : "Embedding shape"}: ${shape.join(" × ")}`);
  }
  for (const [label, amount, unit] of [
    ["Requested tokens", metadata.requestedTokens, ""],
    ["Input token estimate", metadata.inputTokenEstimate, ""],
    ["Token count", metadata.tokenCount, ""],
    ["Model latency", metadata.elapsedMs ?? metadata.latencyMs, " ms"],
    ["Adapter duration", moduleEvidence?.durationMs, " ms"],
  ] as const) {
    if (finiteNonnegative(amount)) lines.push(`- ${label}: ${amount}${unit}`);
  }
  if (finiteNonnegative(metadata.tokensUsed)) lines.push(`- Tokens used: ${metadata.tokensUsed}`);
  for (const [stage, label] of [["encode", "Encode"], ["logits", "Logits"]] as const) {
    const tokens = asRecord(metadata.tokensUsed)?.[stage];
    const seconds = asRecord(metadata.timings)?.[`${stage}Seconds`];
    if (finiteNonnegative(tokens)) lines.push(`- ${label} tokens used: ${tokens}`);
    if (finiteNonnegative(seconds)) lines.push(`- ${label} latency: ${seconds} s`);
  }
  return lines.join("\n");
}

function candidateMetadata(input: ModelSequenceDecisionReportInput): Record<string, unknown> {
  const metadata = input.selected.metadata ?? input.proposal.proposals[input.selectedIndex]?.metadata ?? {};
  return { ...metadata, ...(asRecord(metadata.esm) ?? asRecord(metadata.carbon) ?? asRecord(metadata.evo2)) };
}

function bpRange(start: number, end: number): string {
  return `${start}–${end} bp (1-based, inclusive${start > end ? ", wraps origin" : ""})`;
}

function sequenceLabel(sequence: string | undefined, unit: "bp" | "aa"): string {
  if (sequence == null) return "unavailable";
  const display = sequence.length <= 72 ? sequence : `${sequence.slice(0, 40)}…${sequence.slice(-20)}`;
  return `${inlineCode(display)} (${sequence.length} ${unit})`;
}

function aminoAcidSequence(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Z*]+$/i.test(value) ? value : undefined;
}

function inlineCode(value: string): string {
  const text = redactReportText(value).replace(/[\r\n\t]/g, " ").slice(0, 512);
  const marker = "`".repeat(Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length)) + 1);
  const padding = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${marker}${padding}${text}${padding}${marker}`;
}

function finiteNonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value != null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function redactEndpoint(value: unknown): string | { kind?: string; host?: string } | undefined {
  if (typeof value === "string") return endpointOrigin(value);
  const record = asRecord(value);
  const kind = record?.kind;
  const host = record?.host;
  const safeKind = typeof kind === "string" && /^(?:mock-response|loopback|nvidia-hosted|custom)$/.test(kind) ? kind : undefined;
  const safeHost = typeof host === "string" && /^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::\d{1,5})?$/i.test(host) ? host : undefined;
  return safeKind || safeHost ? { kind: safeKind, host: safeHost } : undefined;
}

function endpointOrigin(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" || url.protocol === "http:") return url.origin;
  } catch { /* Keep opaque endpoint text out of the report. */ }
  return undefined;
}

function redactReportValue(key: string, value: unknown): unknown {
  const field = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
  if (CREDENTIAL_FIELD.test(field) || (field === "token" && !(typeof value === "string" && /^[ACGTUN]{1,6}$/i.test(value)))) {
    return "[redacted]";
  }
  if (field === "endpoint" || field === "endpointurl" || field === "baseurl") {
    return redactEndpoint(value) ?? "[redacted]";
  }
  return typeof value === "string" ? redactReportText(value) : value;
}

function redactReportText(value: string): string {
  return value
    .replace(/\bhttps?:\/\/[^\s<>"'`]+/gi, (url) => endpointOrigin(url) ?? "[redacted]")
    .replace(/\b(?:Bearer|Basic)\s+[\w.~+/=-]{8,}/gi, "[redacted]")
    .replace(/\b(api[_-]?key|token|password|secret)\s*[:=]\s*[^\s,;&]+/gi, "$1=[redacted]")
    .replace(/\b(?:gh[pousr]_\w+|hf_\w+|(?:sk|nvapi)-[\w-]{8,})\b/g, "[redacted]");
}
