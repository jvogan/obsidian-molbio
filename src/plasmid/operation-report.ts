/**
 * operation-report.ts - Pure operation report note builder.
 *
 * This module has no Obsidian dependency. UI, HTTP bridge, MCP, or agent
 * flows can feed it a completed operation record and receive a durable
 * markdown note with compatible frontmatter plus a structured JSON cell.
 */

import {
  MOLBIO_NOTEBOOK_SCHEMA_VERSION,
  createMolBioNotebookDocument,
  frontmatterEntryValue,
  frontmatterEntriesFromObject,
  mergeFrontmatterEntries,
  serializeFrontmatterEntries,
  type MolBioFrontmatterInputValue,
  type MolBioNotebookDocument,
  type MolBioNotebookFrontmatterEntry,
} from "../notebook-schema";
import { migrateMachineNoteProperties } from "../cloning-note-metadata";
import { formatFrontmatterNoteReferences, formatNoteReference } from "../note-references";
import { portableSourcePathReason } from "../portable-path";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDate } from "../util/local-date.ts";
import {
  normalizeResearchFrontmatterKey,
  RESEARCH_PRIVACY_FRONTMATTER_KEYS,
} from "../notebook-research";
import { alignmentPlacement, sangerPlacementLabel, type SangerPlacementAssessment } from "./sanger-alignment-policy";
import type { AlignmentResult } from "./align";
import { normalizeResultSourceRevision, type ResultSourceRevision } from "../result-source-revision";
import {
  normalizeProteinConsequenceStatus,
  summarizeVerification,
  sangerVerificationScopeSummary,
  verificationIdentityPercent,
  type MolBioVerificationRecord,
  type SangerDifferenceDecision,
  type SangerReviewedSpan, type SangerReviewedFeature,
} from "./identity";
import type {
  ProteinCdsResult,
  ProteinCodonCall,
  ProteinConsequenceReport,
  ProteinIndelEvent,
  ProteinConsequenceStatus,
} from "./protein-consequence";

export type OperationReportStatus = "succeeded" | "warning" | "failed";

const REPORT_NOTE_REFERENCE_KEYS = new Set([
  "molbio-derived-from", "molbio-source-note", "source_note", "molbio-parent-notes", "molbio-operation-inputs",
]);

export interface OperationReportSubject {
  name: string;
  type?: "plasmid" | "protein" | "sequence" | "note" | "other";
  id?: string;
  path?: string;
}

export interface OperationReportArtifact {
  label: string;
  kind?: string;
  path?: string;
  href?: string;
  mime?: string;
  mimeType?: string;
  sha256?: string;
  checksum?: string;
  source?: string;
  role?: string;
  description?: string;
  private?: boolean;
  sensitivity?: string;
  tags?: string | string[];
}

export interface OperationReportMetric {
  label: string;
  value: string | number | boolean | null;
  unit?: string;
}

export interface OperationReportSection {
  title: string;
  body: string;
}

export interface OperationReportInput {
  sourceRevision?: ResultSourceRevision;
  operationName: string;
  status: OperationReportStatus;
  summary: string;
  title?: string;
  source?: string;
  by?: string;
  createdAt?: string;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  subject?: OperationReportSubject;
  /** Vault notes whose contents were used to produce this result. */
  sourceNotePaths?: readonly string[];
  /** True when any source note is private; persisted as canonical `private`. */
  isPrivate?: boolean;
  inputs?: OperationReportMetric[];
  outputs?: OperationReportMetric[];
  artifacts?: OperationReportArtifact[];
  warnings?: string[];
  errors?: string[];
  review?: OperationReportReview;
  sections?: OperationReportSection[];
  /**
   * Optional bounded CDS-aware consequence report. This is written only to
   * the report's structured JSON cell; frontmatter receives status/counts.
   */
  proteinConsequence?: ProteinConsequenceReport | null;
  frontmatter?: Record<string, MolBioFrontmatterInputValue> | MolBioNotebookFrontmatterEntry[];
}

export interface OperationReportReview {
  changedFiles?: string[];
  featureCarryover?: string;
  outputLength?: number;
  provenance?: string;
  nextActions?: string[];
}

export interface OperationReportBuildResult {
  notebook: MolBioNotebookDocument;
  markdown: string;
}

export interface SangerVerificationReportInput {
  alignment: AlignmentResult;
  quality?: readonly number[];
  measuredTrace?: boolean;
  untrusted?: boolean;
  placement?: SangerPlacementAssessment;
  rawReadLength?: number;
  trimmedReadLength?: number;
  readLength?: number;
  referenceLength?: number;
  readOffset?: number;
  referenceTopology?: "linear" | "circular";
  readReversed?: boolean;
  searchedReadLength?: number;
  searchedReferenceLength?: number;
  traceFile?: string;
  traceSample?: string;
  referenceName?: string;
  referenceId?: string;
  referencePath?: string;
  sourceNotePaths?: readonly string[];
  isPrivate?: boolean;
  by?: string;
  createdAt?: string;
  truncated?: boolean;
  region?: string;
  /** Optional bounded CDS-aware report produced by the caller. */
  proteinConsequence?: ProteinConsequenceReport | null;
  reviewedSpan?: SangerReviewedSpan | null;
  reviewedSpanLabel?: string;
  reviewedFeature?: SangerReviewedFeature;
  differenceDecisions?: readonly SangerDifferenceDecision[];
}

export interface SangerVerificationReportBuildResult extends OperationReportBuildResult {
  verification: MolBioVerificationRecord;
}

interface StructuredOperationReport {
  source_revision?: ResultSourceRevision;
  operation_name: string;
  status: OperationReportStatus;
  summary: string;
  by: string;
  started_at: string | null;
  completed_at: string | null;
  duration_ms: number | null;
  subject: OperationReportSubject | null;
  inputs: OperationReportMetric[];
  outputs: OperationReportMetric[];
  artifacts: StructuredOperationReportArtifact[];
  warnings: string[];
  errors: string[];
  /** Present only for reports that include CDS-aware analysis. */
  protein_consequence?: ProteinConsequenceReport;
  /** Caller properties too structured for Obsidian Properties. */
  metadata?: Record<string, unknown>;
}

export interface StructuredOperationReportArtifact {
  path: string;
  kind: string;
  mime: string;
  sha256: string;
  source: string;
  role: string;
  label: string;
  href?: string;
  description?: string;
}

export function buildOperationReport(input: OperationReportInput): OperationReportBuildResult {
  const notebook = buildOperationReportNotebook(input);
  return {
    notebook,
    markdown: renderOperationReportMarkdown(notebook),
  };
}

export function buildSangerVerificationReport(
  input: SangerVerificationReportInput,
): SangerVerificationReportBuildResult {
  const proteinConsequence = normalizeProteinConsequenceReport(input.proteinConsequence);
  const placement = alignmentPlacement(input.alignment, input.placement);
  const verification = summarizeVerification(input.alignment, {
    quality: input.quality,
    measuredTrace: input.measuredTrace && !input.untrusted,
    placement,
    rawReadLength: input.rawReadLength,
    trimmedReadLength: input.trimmedReadLength,
    readReversed: input.readReversed,
    traceFile: input.traceFile,
    traceSample: input.traceSample,
    referenceName: input.referenceName,
    referenceId: input.referenceId,
    readLength: input.readLength,
    referenceLength: input.referenceLength,
    referenceTopology: input.referenceTopology,
    readOffset: input.readOffset,
    searchedReadLength: input.searchedReadLength,
    searchedReferenceLength: input.searchedReferenceLength,
    searchTruncated: input.truncated,
    proteinConsequence,
    reviewedSpan: input.reviewedSpan,
    reviewedSpanLabel: input.reviewedSpanLabel,
    reviewedFeature: input.reviewedFeature,
    differenceDecisions: input.differenceDecisions,
  });
  if (input.readReversed && verification.reviewedScope) {
    const scope = verification.reviewedScope;
    verification.reviewedScope = {
      ...scope,
      readStart: scope.readEnd > 0 ? scope.readLength - scope.readEnd + 1 : 0,
      readEnd: scope.readStart > 0 ? scope.readLength - scope.readStart + 1 : 0,
    };
    verification.summary = `${verification.summary ?? ""} | Read aligned as its reverse complement`;
  }
  const placementText = sangerPlacementLabel(placement, input.referenceTopology === "circular" ? input.referenceLength : undefined);
  const identityPercent = verificationIdentityPercent(verification);
  const mutationCount = (verification.mismatches ?? 0)
    + (verification.insertions ?? 0)
    + (verification.deletions ?? 0);
  // A sequence-perfect verification can still have incomplete CDS context.
  // Keep the factual verification record intact, but put the operation report
  // into review when the biological interpretation is indeterminate.
  const status: OperationReportStatus = verification.status === "verified"
    && !input.truncated
    && verification.proteinConsequence !== "indeterminate"
    ? "succeeded"
    : "warning";
  const verificationFrontmatter: Record<string, MolBioFrontmatterInputValue> = {
    "molbio-verification-status": verification.status,
    "molbio-verification-report": "self",
  };
  addReportFrontmatterValue(verificationFrontmatter, "molbio-verification-identity", identityPercent ?? undefined);
  addReportFrontmatterValue(verificationFrontmatter, "molbio-verification-evidence-version", verification.evidenceVersion);
  addReportFrontmatterValue(verificationFrontmatter, "molbio-verification-summary", verification.summary);
  addReportFrontmatterValue(verificationFrontmatter, "molbio-verification-reference", verification.referenceName);
  addReportFrontmatterValue(verificationFrontmatter, "molbio-verification-reference-id", verification.referenceId);
  addReportFrontmatterValue(verificationFrontmatter, "molbio-verification-trace", verification.traceFile);
  addReportFrontmatterValue(verificationFrontmatter, "molbio-verification-sample", verification.traceSample);
  addReportFrontmatterValue(verificationFrontmatter, "molbio-verification-length", verification.alignedLength);
  addReportFrontmatterValue(verificationFrontmatter, "molbio-verification-mismatches", verification.mismatches);
  addReportFrontmatterValue(verificationFrontmatter, "molbio-verification-ambiguous-calls", verification.ambiguousCalls);
  addReportFrontmatterValue(verificationFrontmatter, "molbio-verification-insertions", verification.insertions);
  addReportFrontmatterValue(verificationFrontmatter, "molbio-verification-deletions", verification.deletions);
  addReportFrontmatterValue(
    verificationFrontmatter,
    "molbio-verification-net-length-change",
    verification.netLengthChange,
  );
  addReportFrontmatterValue(
    verificationFrontmatter,
    "molbio-verification-protein-consequence",
    verification.proteinConsequence,
  );
  const result = buildOperationReport({
    operationName: "sanger-verification",
    status,
    title: input.referenceName
      ? `Sanger verification report - ${input.referenceName}`
      : "Sanger verification report",
    summary: verification.reviewedScope
      ? sangerVerificationScopeSummary(verification.reviewedScope)
      : verification.summary ?? "No aligned columns.",
    source: "Sanger trace",
    by: input.by ?? "http-bridge",
    createdAt: input.createdAt ?? verification.verifiedAt,
    subject: input.referenceName || input.referencePath || input.referenceId
      ? {
          name: input.referenceName ?? input.referencePath ?? input.referenceId ?? "reference",
          type: "plasmid",
          id: input.referenceId,
          path: input.referencePath,
        }
      : undefined,
    sourceNotePaths: uniqueReportSourcePaths([
      ...(input.referencePath ? [input.referencePath] : []),
      ...(input.sourceNotePaths ?? []),
    ]),
    isPrivate: input.isPrivate,
    inputs: [
      ...(input.traceFile ? [{ label: "Trace file", value: input.traceFile }] : []),
      ...(input.traceSample ? [{ label: "Trace sample", value: input.traceSample }] : []),
      ...(input.referenceName ? [{ label: "Reference", value: input.referenceName }] : []),
      ...(input.region ? [{ label: "Trace region", value: input.region }] : []),
    ],
    outputs: [
      { label: "Verification status", value: verification.status },
      ...(placement ? [{ label: "Placement", value: placementText }] : []),
      ...(verification.reviewedSpan || verification.differenceDecisions
        ? [{ label: "Verdict", value: verification.verdict ?? verification.status }] : []),
      ...(verification.reviewedSpan
        ? [{ label: "Reviewed span", value: `${verification.reviewedSpan.start}–${verification.reviewedSpan.end}` }] : []),
      ...(verification.outsideReviewedSpan?.length
        ? [{ label: "Differences outside the span", value: verification.outsideReviewedSpan.join(", ") }] : []),
      { label: "Identity", value: identityPercent, ...(identityPercent === null ? {} : { unit: "%" }) },
      { label: "Aligned length", value: verification.alignedLength ?? 0, unit: "bp" },
      ...(verification.differenceDecisions ?? []).map((d) => ({
        label: `${d.decision === "accepted" ? "Accepted" : d.decision === "rejected" ? "Rejected" : "Read error"} ${d.key}`,
        value: `${d.by}; ${d.at}${d.reason ? `; ${d.reason}` : ""}`,
      })),
      ...(verification.readErrors ? [{ label: "Read errors (not clone differences)", value: verification.readErrors }] : []),
      { label: "Substitutions", value: verification.mismatches ?? 0 },
      ...(verification.ambiguousCalls ? [{ label: "N calls", value: verification.ambiguousCalls }] : []),
      { label: "Inserted bases", value: verification.insertions ?? 0 },
      { label: "Deleted bases", value: verification.deletions ?? 0 },
      { label: "Net length change", value: verification.netLengthChange ?? 0, unit: "bp" },
      {
        label: "Protein consequence",
        value: proteinConsequenceLabel(verification.proteinConsequence ?? "not-evaluated"),
      },
    ],
    warnings: [
      ...(input.untrusted ? ["Damaged trace excluded from verification."] : []),
      ...(placement?.status === "ambiguous" || placement?.status === "unknown" ? [placementText] : []),
      ...(mutationCount > 0
        ? [`Detected ${mutationCount} sequence difference${mutationCount === 1 ? "" : "s"}.`]
        : []),
      ...(verification.proteinConsequence === "indeterminate"
        ? ["Protein consequence analysis is indeterminate; review CDS context and alignment coverage."]
        : []),
    ],
    review: {
      outputLength: verification.alignedLength,
      provenance: input.by ?? "http-bridge",
      nextActions: status === "succeeded"
        ? ["Save verification after reviewing this alignment."]
        : verification.reviewedScope?.confidence === "accepted"
          ? ["Review the covered interval and any sequence differences before saving the review."]
          : ["Choose a trace with an accepted alignment before saving verification."],
    },
    proteinConsequence,
    frontmatter: verificationFrontmatter,
    ...(verification.reviewedScope ? {
      sections: [{ title: "Reviewed scope", body: `\`\`\`json\n${JSON.stringify(verification.reviewedScope, null, 2)}\n\`\`\`` }],
    } : {}),
  });
  return {
    ...result,
    verification,
  };
}

function addReportFrontmatterValue(
  frontmatter: Record<string, MolBioFrontmatterInputValue>,
  key: string,
  value: MolBioFrontmatterInputValue | undefined,
): void {
  if (value !== undefined) frontmatter[key] = value;
}

/**
 * The `source:` labels MolBio writes on its own operation reports. Each names
 * the tool that wrote the report, not a note, so Knowledge does not report it
 * as an unresolved source.
 */
export const MOLBIO_REPORT_SOURCES = {
  operation: "MolBio operation",
  samples: "MolBio bundled samples",
  msa: "MolBio MSA",
  msaTreeCompare: "MolBio MSA tree compare",
  moduleManager: "MolBio Module Manager",
  httpBridge: "MolBio HTTP bridge",
  export: "MolBio export",
} as const;

export function buildOperationReportNote(input: OperationReportInput): string {
  return buildOperationReport(input).markdown;
}

/** The digest report builder lives in `./digest-report` (scientist-first layout). */

export function buildOperationReportNotebook(input: OperationReportInput): MolBioNotebookDocument {
  const createdAt = input.createdAt ?? input.completedAt ?? new Date().toISOString();
  const source = input.source ?? MOLBIO_REPORT_SOURCES.operation;
  const title = input.title ?? `${operationDisplayName(input.operationName)} report`;
  const proteinConsequence = normalizeProteinConsequenceReport(input.proteinConsequence);
  const inputs = normalizeOperationMetrics(input.inputs ?? []);
  const outputs = normalizeOperationMetrics(input.outputs ?? []);
  const reviewBadges = [
    input.status === "warning" ? "warnings" : null,
    input.status === "failed" ? "failed" : null,
    input.errors && input.errors.length > 0 ? "has-errors" : null,
  ].filter((badge): badge is string => badge != null);
  const suppliedFrontmatter = Array.isArray(input.frontmatter)
    ? input.frontmatter
    : frontmatterEntriesFromObject(input.frontmatter ?? {});
  const structuredMetadata = excludedFrontmatterMetadata(suppliedFrontmatter);
  const normalizedArtifacts = mergeArtifactPrivacyMetadata(
    normalizeOperationArtifacts(input.artifacts ?? [], source),
    [structuredMetadata.artifacts, structuredMetadata["molbio-artifacts"]],
  );
  const artifactRefs = normalizedArtifacts
    .map((artifact) => artifact.path)
    .filter((value) => value.trim().length > 0);
  const artifactKinds = [...new Set(normalizedArtifacts
    .map((artifact) => artifact.kind.trim())
    .filter((value) => value.length > 0))];
  // Structured values belong in the report's JSON cell, not Obsidian Properties.
  const baseFrontmatter = suppliedFrontmatter.filter((entry) => {
    const value = frontmatterEntryValue(entry);
    return !isStructuredFrontmatterValue(value);
  }).flatMap((entry) => REPORT_NOTE_REFERENCE_KEYS.has(entry.key)
    ? frontmatterEntriesFromObject(formatFrontmatterNoteReferences({
      [entry.key]: frontmatterEntryValue(entry) as MolBioFrontmatterInputValue,
    }, { noteFields: REPORT_NOTE_REFERENCE_KEYS }))
    : [entry]);
  const sourceNotePaths = uniqueReportSourcePaths([
    ...(input.subject?.path ? [input.subject.path] : []),
    ...(input.sourceNotePaths ?? []),
  ]);
  const sourceNoteLinks = sourceNotePaths.map(formatNoteReference);
  const safeBaseFrontmatter = input.isPrivate
    ? mergeFrontmatterEntries(baseFrontmatter, frontmatterEntriesFromObject({ private: true }), { replace: true })
    : baseFrontmatter;
  const reportFrontmatter = frontmatterEntriesFromObject({
    type: "molbio-operation-report",
    "molbio-kind": "operation-report",
    // Drop redundant `molbio-node-role: report` — `molbio-kind`
    // is the canonical KIND and `report` is conveyed there.
    "molbio-node-state": input.status === "succeeded" ? "ready" : input.status === "failed" ? "failed" : "review",
    "molbio-review-badges": reviewBadges,
    "molbio-evidence-count": (input.inputs?.length ?? 0) + (input.outputs?.length ?? 0) + (input.artifacts?.length ?? 0),
    source,
    operation: input.operationName,
    "molbio-operation": input.operationName,
    // `molbio-derived-from` is a relation: graph, Relations and export
    // readers resolve it to a note. It names the source construct(s); the
    // operation name stays in `operation` / `molbio-operation`. A report with
    // no source note carries no derivation edge rather than a dangling one.
    ...(sourceNotePaths.length > 0
      ? { "molbio-derived-from": sourceNoteLinks.length === 1 ? sourceNoteLinks[0] : sourceNoteLinks }
      : {}),
    "molbio-operation-status": input.status,
    ...(artifactRefs.length > 0 ? { artifacts: artifactRefs } : {}),
    ...(artifactKinds.length > 0 ? { "molbio-artifact-kinds": artifactKinds } : {}),
    created: localDate(createdAt),
    "molbio-notebook-schema": MOLBIO_NOTEBOOK_SCHEMA_VERSION,
    ...(input.by ? { by: input.by } : {}),
    ...(input.subject?.name ? { source_plasmid: input.subject.name } : {}),
    ...(input.subject?.id ? { source_plasmid_id: input.subject.id } : {}),
    // Emit canonical `molbio-source-note` alongside the legacy
    // `source_note` so graph readers pick up the link without depending on
    // the legacy key.
    ...(input.subject?.path ? { "molbio-source-note": formatNoteReference(input.subject.path), source_note: formatNoteReference(input.subject.path) } : {}),
    ...(input.subject?.path || input.subject?.name
      ? { "molbio-parent-notes": sourceNotePaths.length > 0 ? sourceNoteLinks : [formatNoteReference(input.subject.name)] }
      : {}),
    ...(sourceNotePaths.length > 0 ? {
      "molbio-parent-notes": sourceNoteLinks,
      "molbio-operation-inputs": sourceNoteLinks,
    } : {}),
    ...(input.isPrivate ? { private: true } : {}),
    ...(input.subject?.id ? { "molbio-parent-ids": [input.subject.id] } : {}),
    ...(proteinConsequence ? compactProteinConsequenceFrontmatter(proteinConsequence) : {}),
    tags: ["molbio", "operation-report"],
  });
  const frontmatter = mergeFrontmatterEntries(safeBaseFrontmatter, reportFrontmatter, { replace: false });

  const notebook = createMolBioNotebookDocument({
    title,
    summary: input.summary,
    source,
    createdAt,
    frontmatter,
    cells: [
      {
        kind: "markdown",
        title: "Summary",
        body: input.summary,
      },
      {
        kind: "markdown",
        title: "Review",
        body: reviewBody(input, createdAt),
      },
      {
        kind: "operation",
        title: "Structured report",
        language: "json",
        body: JSON.stringify(structuredReport(input, { inputs, outputs }, normalizedArtifacts, structuredMetadata), null, 2),
      },
      ...metricCells("Inputs", inputs),
      ...metricCells("Outputs", outputs),
      ...proteinConsequenceMetricCells(proteinConsequence),
      ...artifactCells(normalizedArtifacts),
      ...messageCells("Warnings", "warning", input.warnings ?? []),
      ...messageCells("Errors", "warning", input.errors ?? []),
      ...(input.sections ?? []).map((section) => ({
        kind: "markdown" as const,
        title: section.title,
        body: section.body,
      })),
    ],
  });

  return {
    ...notebook,
    frontmatter,
  };
}

function uniqueReportSourcePaths(paths: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const path of paths) {
    const clean = typeof path === "string" ? path.trim().replace(/^\[\[|\]\]$/g, "") : "";
    if (clean) unique.add(clean);
  }
  return [...unique];
}

export function renderOperationReportMarkdown(notebook: MolBioNotebookDocument): string {
  const lines: string[] = [];
  lines.push("---");
  lines.push(...serializeReportFrontmatter(notebook.frontmatter).trimEnd().split("\n"));
  lines.push("---");
  lines.push("");
  lines.push(`# ${notebook.title}`);
  lines.push("");
  if (notebook.summary.trim().length > 0
    && !notebook.cells.some((cell) => cell.title === "Summary" && cell.body.trim() === notebook.summary.trim())) {
    lines.push(notebook.summary.trim());
    lines.push("");
  }
  for (const cell of notebook.cells) {
    if (cell.title.trim().length > 0) {
      lines.push(`## ${cell.title.trim()}`);
      lines.push("");
    }
    if (cell.kind === "markdown") {
      lines.push(...cell.body.trimEnd().split("\n"));
      lines.push("");
    } else if (cell.kind === "warning") {
      const callout = cell.title.trim().length > 0 ? cell.title.trim() : "Warning";
      lines.push(`> [!warning] ${callout}`);
      for (const line of cell.body.trimEnd().split("\n")) lines.push(`> ${line}`);
      lines.push("");
    } else {
      lines.push(...renderFencedCodeBlock(cell.language.trim() || "text", cell.body));
      lines.push("");
    }
  }
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  lines.push("");
  return migrateMachineNoteProperties(lines.join("\n")).source;
}

function renderFencedCodeBlock(language: string, body: string): string[] {
  const maxBacktickRun = Math.max(
    2,
    ...[...body.matchAll(/`+/g)].map((match) => match[0].length),
  );
  const fence = "`".repeat(maxBacktickRun + 1);
  return [
    `${fence}${language}`,
    body.replace(/[\r\n]+$/, ""),
    fence,
  ];
}

export function operationDisplayName(operationName: string): string {
  return operationName
    .trim()
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.slice(0, 1).toUpperCase() + part.slice(1))
    .join(" ") || "Operation";
}

const MAX_PROTEIN_REPORT_CDS = 256;
const MAX_PROTEIN_REPORT_CALLS_PER_CDS = 4_096;
const MAX_PROTEIN_REPORT_EVENTS_PER_CDS = 4_096;
const MAX_PROTEIN_REPORT_CALLS_TOTAL = 4_096;
const MAX_PROTEIN_REPORT_EVENTS_TOTAL = 4_096;
const MAX_PROTEIN_REPORT_WARNINGS = 256;
const MAX_PROTEIN_REPORT_WARNING_LENGTH = 1_000;

/**
 * Validate and defensively clone a consequence report before putting it in a
 * durable operation note. Core analysis already applies budgets, but report
 * builders are also callable from bridge/module code and must not trust a
 * hand-authored object or retain mutable references from a caller.
 */
function normalizeProteinConsequenceReport(
  value: ProteinConsequenceReport | null | undefined,
): ProteinConsequenceReport | undefined {
  if (value == null || typeof value !== "object") return undefined;
  const candidate = value as unknown as Record<string, unknown>;
  const status = normalizeProteinConsequenceStatus(candidate.status);
  const totals = candidate.totals;
  if (!status || !isRecord(totals)) return undefined;
  if (!Array.isArray(candidate.cds) || !Array.isArray(candidate.warnings)) return undefined;

  // Read only the bounded, known-shape fields. In particular, do not
  // JSON-clone the caller's graph before applying caps: bridge callers may
  // hand us malformed or unexpectedly large nested arrays.
  const clonedTotals = sanitizeProteinTotals(totals);
  if (!clonedTotals) return undefined;
  if (!isSafeCount(clonedTotals.overlappingCds)
    || !isSafeCount(clonedTotals.evaluatedCds)
    || !isSafeCount(clonedTotals.indeterminateCds)
    || !isSafeCount(clonedTotals.unchangedCds)) return undefined;
  const cds: ProteinCdsResult[] = [];
  let totalCalls = 0;
  let totalEvents = 0;
  let detailsTruncated = candidate.cds.length > MAX_PROTEIN_REPORT_CDS;
  for (const rawCds of candidate.cds.slice(0, MAX_PROTEIN_REPORT_CDS)) {
    if (isRecord(rawCds)
      && ((Array.isArray(rawCds.calls) && rawCds.calls.length > MAX_PROTEIN_REPORT_CALLS_PER_CDS)
        || (Array.isArray(rawCds.events) && rawCds.events.length > MAX_PROTEIN_REPORT_EVENTS_PER_CDS))) {
      detailsTruncated = true;
    }
    const safeCds = sanitizeProteinCds(rawCds);
    if (!safeCds) return undefined;
    const remainingCalls = Math.max(0, MAX_PROTEIN_REPORT_CALLS_TOTAL - totalCalls);
    const remainingEvents = Math.max(0, MAX_PROTEIN_REPORT_EVENTS_TOTAL - totalEvents);
    if (safeCds.calls.length > remainingCalls) {
      safeCds.calls = safeCds.calls.slice(0, remainingCalls);
      detailsTruncated = true;
    }
    if (safeCds.events.length > remainingEvents) {
      safeCds.events = safeCds.events.slice(0, remainingEvents);
      detailsTruncated = true;
    }
    totalCalls += safeCds.calls.length;
    totalEvents += safeCds.events.length;
    cds.push(safeCds);
  }
  const warnings = sanitizeProteinWarnings(candidate.warnings);
  if (detailsTruncated) {
    warnings.push("Detailed consequence calls/events were truncated for report safety.");
  }
  return {
    status,
    cds,
    totals: clonedTotals,
    warnings: warnings.slice(0, MAX_PROTEIN_REPORT_WARNINGS),
  };
}

function sanitizeProteinTotals(
  value: Record<string, unknown>,
): ProteinConsequenceReport["totals"] | undefined {
  if (!isRecord(value.calls) || !isRecord(value.events)) return undefined;
  const calls = sanitizeProteinCountMap(value.calls, PROTEIN_KINDS);
  const events = sanitizeProteinCountMap(value.events, PROTEIN_EVENT_KINDS);
  if (!calls || !events) return undefined;
  const overlappingCds = safeCount(value.overlappingCds);
  const evaluatedCds = safeCount(value.evaluatedCds);
  const indeterminateCds = safeCount(value.indeterminateCds);
  const unchangedCds = safeCount(value.unchangedCds);
  if ([overlappingCds, evaluatedCds, indeterminateCds, unchangedCds].some((count) => count == null)) {
    return undefined;
  }
  return {
    overlappingCds: overlappingCds!,
    evaluatedCds: evaluatedCds!,
    indeterminateCds: indeterminateCds!,
    unchangedCds: unchangedCds!,
    calls,
    events,
  };
}

function sanitizeProteinCountMap(
  value: Record<string, unknown>,
  allowedKeys: Set<string>,
): Record<string, number> | undefined {
  const entries = Object.entries(value);
  if (entries.length > 32) return undefined;
  const out: Record<string, number> = {};
  for (const [key, count] of entries) {
    if (!allowedKeys.has(key)) return undefined;
    const safe = safeCount(count);
    if (safe == null) return undefined;
    out[key] = safe;
  }
  return out;
}

function sanitizeProteinCds(value: unknown): ProteinCdsResult | undefined {
  if (!isRecord(value)) return undefined;
  const status = normalizeProteinConsequenceStatus(value.status);
  const featureName = boundedString(value.featureName, 1_000);
  const start = safeCount(value.start);
  const end = safeCount(value.end);
  const strand = value.strand === 1 || value.strand === -1 ? value.strand : undefined;
  const codonStart = value.codonStart === 1 || value.codonStart === 2 || value.codonStart === 3
    ? value.codonStart
    : undefined;
  const frameLabel = isFrameLabel(value.frameLabel) ? value.frameLabel : undefined;
  const geneticCodeId = value.geneticCodeId === 1 || value.geneticCodeId === 2
    || value.geneticCodeId === 4 || value.geneticCodeId === 11
    ? value.geneticCodeId
    : undefined;
  const geneticCodeName = boundedString(value.geneticCodeName, 200);
  const contextSource = value.contextSource === "explicit"
    || value.contextSource === "genbank-qualifier"
    || value.contextSource === "default"
    ? value.contextSource
    : undefined;
  const overall = isProteinOverall(value.overall) ? value.overall : undefined;
  const coverage = sanitizeProteinCoverage(value.coverage);
  if (!status || !featureName || start == null || end == null || strand == null
    || codonStart == null || !frameLabel || geneticCodeId == null || !geneticCodeName
    || !contextSource || !overall || !coverage
    || !Array.isArray(value.calls) || !Array.isArray(value.events)
    || !Array.isArray(value.warnings)) return undefined;
  const calls: ProteinCodonCall[] = [];
  for (const rawCall of value.calls.slice(0, MAX_PROTEIN_REPORT_CALLS_PER_CDS)) {
    const call = sanitizeProteinCall(rawCall);
    if (!call) return undefined;
    calls.push(call);
  }
  const events: ProteinIndelEvent[] = [];
  for (const rawEvent of value.events.slice(0, MAX_PROTEIN_REPORT_EVENTS_PER_CDS)) {
    const event = sanitizeProteinEvent(rawEvent);
    if (!event) return undefined;
    events.push(event);
  }
  return {
    ...(boundedString(value.featureId, 200) ? { featureId: boundedString(value.featureId, 200) } : {}),
    featureName,
    start,
    end,
    strand,
    codonStart,
    frameLabel,
    geneticCodeId,
    geneticCodeName,
    contextSource,
    status,
    overall,
    coverage,
    calls,
    events,
    warnings: sanitizeProteinWarnings(value.warnings),
  };
}

function sanitizeProteinCoverage(value: unknown): ProteinCdsResult["coverage"] | undefined {
  if (!isRecord(value)) return undefined;
  const referenceBases = safeCount(value.referenceBases);
  const coveredBases = safeCount(value.coveredBases);
  const completeReferenceCodons = safeCount(value.completeReferenceCodons);
  const evaluatedCodons = safeCount(value.evaluatedCodons);
  const coveredFraction = typeof value.coveredFraction === "number"
    && Number.isFinite(value.coveredFraction)
    && value.coveredFraction >= 0
    && value.coveredFraction <= 1
    ? value.coveredFraction
    : undefined;
  if (referenceBases == null || coveredBases == null || completeReferenceCodons == null
    || evaluatedCodons == null || coveredFraction == null
    || typeof value.spansCdsStart !== "boolean"
    || typeof value.spansCdsEnd !== "boolean"
    || typeof value.partial5p !== "boolean"
    || typeof value.partial3p !== "boolean") return undefined;
  return {
    referenceBases,
    coveredBases,
    coveredFraction,
    completeReferenceCodons,
    evaluatedCodons,
    spansCdsStart: value.spansCdsStart,
    spansCdsEnd: value.spansCdsEnd,
    partial5p: value.partial5p,
    partial3p: value.partial3p,
  };
}

function sanitizeProteinCall(value: unknown): ProteinCodonCall | undefined {
  if (!isRecord(value) || !isProteinKind(value.kind) || !isFrameLabel(value.frameLabel)) return undefined;
  const aaIndex = safeCount(value.aaIndex);
  const referencePositions = safeCountArray(value.referencePositions, 3);
  const alignmentColumns = safeCountArray(value.alignmentColumns, MAX_PROTEIN_REPORT_CALLS_PER_CDS);
  if (aaIndex == null || !referencePositions || !alignmentColumns) return undefined;
  return {
    kind: value.kind,
    aaIndex,
    frameLabel: value.frameLabel,
    ...(boundedString(value.referenceCodon, 3) ? { referenceCodon: boundedString(value.referenceCodon, 3) } : {}),
    ...(boundedString(value.observedCodon, 3) ? { observedCodon: boundedString(value.observedCodon, 3) } : {}),
    ...(boundedString(value.referenceAa, 2) ? { referenceAa: boundedString(value.referenceAa, 2) } : {}),
    ...(boundedString(value.observedAa, 2) ? { observedAa: boundedString(value.observedAa, 2) } : {}),
    referencePositions,
    alignmentColumns,
    ...(boundedString(value.reason, MAX_PROTEIN_REPORT_WARNING_LENGTH)
      ? { reason: boundedString(value.reason, MAX_PROTEIN_REPORT_WARNING_LENGTH) }
      : {}),
  };
}

function sanitizeProteinEvent(value: unknown): ProteinIndelEvent | undefined {
  if (!isRecord(value)
    || (value.type !== "insertion" && value.type !== "deletion")
    || !isProteinEventKind(value.kind)) return undefined;
  const codingOffset = safeCount(value.codingOffset);
  const length = safeCount(value.length);
  const frameDeltaBefore = value.frameDeltaBefore === 0 || value.frameDeltaBefore === 1 || value.frameDeltaBefore === 2
    ? value.frameDeltaBefore
    : undefined;
  const frameDeltaAfter = value.frameDeltaAfter === 0 || value.frameDeltaAfter === 1 || value.frameDeltaAfter === 2
    ? value.frameDeltaAfter
    : undefined;
  const alignmentColumns = safeCountArray(value.alignmentColumns, MAX_PROTEIN_REPORT_EVENTS_PER_CDS);
  const codingIndices = safeCountArray(value.codingIndices, MAX_PROTEIN_REPORT_EVENTS_PER_CDS);
  const referenceSequence = boundedStringAllowEmpty(value.referenceSequence, MAX_PROTEIN_REPORT_WARNING_LENGTH);
  const observedSequence = boundedStringAllowEmpty(value.observedSequence, MAX_PROTEIN_REPORT_WARNING_LENGTH);
  if (codingOffset == null || length == null || frameDeltaBefore == null || frameDeltaAfter == null
    || !alignmentColumns || !codingIndices || referenceSequence == null || observedSequence == null) return undefined;
  return {
    type: value.type,
    ...(safeCount(value.referenceStart) != null ? { referenceStart: safeCount(value.referenceStart) } : {}),
    ...(safeCount(value.referenceEnd) != null ? { referenceEnd: safeCount(value.referenceEnd) } : {}),
    codingOffset,
    length,
    referenceSequence,
    observedSequence,
    kind: value.kind,
    frameDeltaBefore,
    frameDeltaAfter,
    alignmentColumns,
    codingIndices,
    ...(boundedString(value.reason, MAX_PROTEIN_REPORT_WARNING_LENGTH)
      ? { reason: boundedString(value.reason, MAX_PROTEIN_REPORT_WARNING_LENGTH) }
      : {}),
  };
}

function sanitizeProteinWarnings(value: unknown[]): string[] {
  return value
    .filter((warning): warning is string => typeof warning === "string")
    .slice(0, MAX_PROTEIN_REPORT_WARNINGS)
    .map((warning) => warning.slice(0, MAX_PROTEIN_REPORT_WARNING_LENGTH));
}

function boundedString(value: unknown, maxLength: number): string | undefined {
  return typeof value === "string" && value.length > 0 ? value.slice(0, maxLength) : undefined;
}

function boundedStringAllowEmpty(value: unknown, maxLength: number): string | undefined {
  return typeof value === "string" ? value.slice(0, maxLength) : undefined;
}

function safeCount(value: unknown): number | undefined {
  return isSafeCount(value) ? value : undefined;
}

function safeCountArray(value: unknown, maxLength: number): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: number[] = [];
  for (const item of value.slice(0, maxLength)) {
    const safe = safeCount(item);
    if (safe == null) return undefined;
    out.push(safe);
  }
  return out;
}

const PROTEIN_KINDS = new Set([
  "synonymous", "missense", "nonsense", "start-loss", "stop-loss",
  "in-frame-indel", "frameshift", "indeterminate",
]);
const PROTEIN_EVENT_KINDS = new Set(["in-frame-indel", "frameshift", "indeterminate"]);
const PROTEIN_FRAME_LABELS = new Set(["+1", "+2", "+3", "-1", "-2", "-3"]);
const PROTEIN_OVERALLS = new Set([...PROTEIN_KINDS, "unchanged", "mixed"]);

function isProteinKind(value: unknown): value is ProteinCodonCall["kind"] {
  return typeof value === "string" && PROTEIN_KINDS.has(value);
}

function isProteinEventKind(value: unknown): value is ProteinIndelEvent["kind"] {
  return typeof value === "string" && PROTEIN_EVENT_KINDS.has(value);
}

function isFrameLabel(value: unknown): value is ProteinCodonCall["frameLabel"] {
  return typeof value === "string" && PROTEIN_FRAME_LABELS.has(value);
}

function isProteinOverall(value: unknown): value is ProteinCdsResult["overall"] {
  return typeof value === "string" && PROTEIN_OVERALLS.has(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeCount(value: unknown): value is number {
  return typeof value === "number"
    && Number.isSafeInteger(value)
    && value >= 0;
}

function proteinConsequenceLabel(status: ProteinConsequenceStatus): string {
  return status === "not-evaluated" ? "not evaluated" : status;
}

function compactProteinConsequenceFrontmatter(
  report: ProteinConsequenceReport,
): Record<string, MolBioFrontmatterInputValue> {
  return {
    "molbio-protein-consequence": report.status,
    "molbio-protein-overlapping-cds": report.totals.overlappingCds,
    "molbio-protein-evaluated-cds": report.totals.evaluatedCds,
    "molbio-protein-indeterminate-cds": report.totals.indeterminateCds,
    "molbio-protein-unchanged-cds": report.totals.unchangedCds,
    "molbio-protein-warning-count": report.warnings.length,
  };
}

function proteinConsequenceMetricCells(
  report: ProteinConsequenceReport | undefined,
): Array<{ kind: "table"; title: string; language: string; body: string }> {
  if (!report) return [];
  const callCount = Object.values(report.totals.calls).reduce(
    (total, count) => total + (typeof count === "number" && Number.isFinite(count) ? count : 0),
    0,
  );
  const eventCount = Object.values(report.totals.events).reduce(
    (total, count) => total + (typeof count === "number" && Number.isFinite(count) ? count : 0),
    0,
  );
  return metricCells("Protein consequence", [
    { label: "Status", value: proteinConsequenceLabel(report.status) },
    { label: "Overlapping CDS", value: report.totals.overlappingCds },
    { label: "Evaluated CDS", value: report.totals.evaluatedCds },
    { label: "Indeterminate CDS", value: report.totals.indeterminateCds },
    { label: "Unchanged CDS", value: report.totals.unchangedCds },
    { label: "Codon calls", value: callCount },
    { label: "Indel events", value: eventCount },
    { label: "Warnings", value: report.warnings.length },
  ]);
}

function structuredReport(
  input: OperationReportInput,
  metrics: Pick<StructuredOperationReport, "inputs" | "outputs">,
  artifacts: StructuredOperationReportArtifact[],
  metadata: Record<string, unknown>,
): StructuredOperationReport {
  const sourceRevision = normalizeResultSourceRevision(input.sourceRevision);
  const source = input.source ?? MOLBIO_REPORT_SOURCES.operation;
  const proteinConsequence = normalizeProteinConsequenceReport(input.proteinConsequence);
  return {
    operation_name: input.operationName,
    ...(sourceRevision ? { source_revision: sourceRevision } : {}),
    status: input.status,
    summary: input.summary,
    by: input.by ?? "user",
    started_at: input.startedAt ?? null,
    completed_at: input.completedAt ?? input.createdAt ?? null,
    duration_ms: typeof input.durationMs === "number" && Number.isFinite(input.durationMs)
      ? Math.max(0, Math.round(input.durationMs))
      : null,
    subject: input.subject ?? null,
    ...metrics,
    artifacts,
    warnings: input.warnings ?? [],
    errors: input.errors ?? [],
    ...(proteinConsequence ? { protein_consequence: proteinConsequence } : {}),
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
  };
}

function excludedFrontmatterMetadata(
  entries: readonly MolBioNotebookFrontmatterEntry[],
): Record<string, unknown> {
  const metadata: Record<string, unknown> = Object.create(null);
  for (const entry of entries) {
    const value = frontmatterEntryValue(entry);
    if (!isStructuredFrontmatterValue(value)) continue;
    Object.defineProperty(metadata, entry.key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return metadata;
}

function isStructuredFrontmatterValue(value: unknown): boolean {
  return value !== null && typeof value === "object"
    && !(Array.isArray(value) && value.every((item) => item === null || typeof item !== "object"));
}

function mergeArtifactPrivacyMetadata(
  artifacts: StructuredOperationReportArtifact[],
  metadataValues: unknown[],
): StructuredOperationReportArtifact[] {
  const restrictions = metadataValues.flatMap((value) => Array.isArray(value)
    ? value.filter(isRecord)
    : isRecord(value) ? [value] : []);
  if (restrictions.length === 0) return artifacts;
  return artifacts.map((artifact) => {
    const identities = artifactIdentityKeys(artifact);
    const matches = restrictions.filter((restriction) =>
      [...artifactIdentityKeys(restriction)].some((identity) => identities.has(identity)));
    if (matches.length === 0) return artifact;
    const merged: Record<string, unknown> = { ...artifact };
    for (const restriction of matches) {
      for (const [key, value] of Object.entries(restriction)) {
        const normalizedKey = normalizeResearchFrontmatterKey(key);
        if (normalizedKey !== "tags" && !RESEARCH_PRIVACY_FRONTMATTER_KEYS.has(normalizedKey)) continue;
        const current = merged[key];
        if (isPrivateMetadataValue(key, current) && !isPrivateMetadataValue(key, value)) continue;
        if (isPrivateMetadataValue(key, current) && isPrivateMetadataValue(key, value)) continue;
        merged[key] = value;
      }
    }
    return merged as unknown as StructuredOperationReportArtifact;
  });
}

function artifactIdentityKeys(value: object): Set<string> {
  const record = value as Record<string, unknown>;
  const keys = new Set<string>();
  for (const key of ["path", "href", "filename", "name", "label", "id"]) {
    const raw = record[key];
    if (typeof raw !== "string" || !raw.trim()) continue;
    keys.add(raw.trim().replace(/\\/g, "/").normalize("NFC").toLocaleLowerCase("en-US"));
  }
  return keys;
}

function isPrivateMetadataValue(key: string, value: unknown): boolean {
  const normalizedKey = normalizeResearchFrontmatterKey(key);
  if (normalizedKey === "tags") {
    const tags = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[ ,]+/) : [];
    return tags.some((tag) => typeof tag === "string" && ["private", "confidential", "nda", "hold"].includes(tag.trim().replace(/^#/, "").toLowerCase()));
  }
  if (!RESEARCH_PRIVACY_FRONTMATTER_KEYS.has(normalizedKey)) return false;
  if (value === true) return true;
  if (value === false || value == null || value === 0) return false;
  if (typeof value === "string") {
    const clean = value.trim().toLowerCase();
    return Boolean(clean) && !["false", "0", "no", "none", "off", "public", "open", "unrestricted"].includes(clean);
  }
  return true;
}

export function normalizeOperationArtifacts(
  artifacts: OperationReportArtifact[],
  fallbackSource = "MolBio operation",
): StructuredOperationReportArtifact[] {
  return artifacts
    .map((artifact) => normalizeOperationArtifact(artifact, fallbackSource))
    .filter((artifact): artifact is StructuredOperationReportArtifact => artifact !== null);
}

function normalizeOperationArtifact(
  artifact: OperationReportArtifact,
  fallbackSource: string,
): StructuredOperationReportArtifact | null {
  const path = cleanArtifactPath(artifact.path ?? artifact.href ?? artifact.label);
  if (!path) return null;
  const kind = cleanArtifactToken(artifact.kind) || inferArtifactKind(path);
  const mime = cleanArtifactToken(artifact.mime ?? artifact.mimeType) || inferArtifactMime(path);
  const sha256 = normalizeArtifactSha256(artifact.sha256 ?? artifact.checksum);
  const source = cleanArtifactToken(artifact.source) || fallbackSource;
  const role = cleanArtifactToken(artifact.role) || kind;
  const label = artifact.label?.trim() || path.split("/").pop() || path;
  const privacyMetadata = Object.fromEntries(Object.entries(artifact).filter(([key]) => {
    const normalizedKey = normalizeResearchFrontmatterKey(key);
    return normalizedKey === "tags" || RESEARCH_PRIVACY_FRONTMATTER_KEYS.has(normalizedKey);
  }));
  return {
    path,
    kind,
    mime,
    sha256,
    source,
    role,
    label,
    ...privacyMetadata,
    ...(artifact.href ? { href: artifact.href } : {}),
    ...(artifact.description ? { description: artifact.description } : {}),
  };
}

function reviewBody(input: OperationReportInput, createdAt: string): string {
  const review = input.review ?? {};
  const artifacts = input.artifacts?.filter((artifact) => artifact.path || artifact.href || artifact.label) ?? [];
  const warnings = input.warnings?.filter((warning) => warning.trim().length > 0) ?? [];
  const errors = input.errors?.filter((error) => error.trim().length > 0) ?? [];
  const runDate = formatDailyNoteDate(createdAt);
  const lines = [
    `- Operation: ${operationDisplayName(input.operationName)} (${input.operationName})`,
    `- Status: ${input.status}`,
    `- Report source: ${input.source ?? MOLBIO_REPORT_SOURCES.operation}`,
    `- Run on: ${runDate}`,
    input.subject?.path || input.subject?.name
      ? `- Source: ${formatReportReference(input.subject.path ?? input.subject.name)}`
      : "- Source: none recorded",
    input.subject?.id
      ? `- Source id: ${input.subject.id}`
      : null,
    review.outputLength != null && Number.isFinite(review.outputLength)
      ? `- Output length: ${review.outputLength.toLocaleString()}`
      : null,
    review.featureCarryover
      ? `- Feature carryover: ${review.featureCarryover}`
      : null,
    review.provenance
      ? `- Provenance: ${review.provenance}`
      : `- Provenance: ${input.by ?? "user"}`,
    review.changedFiles?.length
      ? `- Created or modified: ${review.changedFiles.map((path) => formatReportReference(path)).join(", ")}`
      : null,
    artifacts.length
      ? `- Artifacts: ${artifacts.map((artifact) => formatArtifactReference(artifact)).join(", ")}`
      : null,
    warnings.length
      ? `- Warnings: ${warnings.length}`
      : null,
    errors.length
      ? `- Errors: ${errors.length}`
      : null,
  ].filter((line): line is string => line != null);

  const nextActions = review.nextActions?.filter((action) => action.trim().length > 0) ?? [];
  const baseDate = parseIsoDate(createdAt);
  if (nextActions.length > 0) {
    lines.push("", "Next actions:");
    for (const action of nextActions) {
      lines.push(formatTaskAction(action, baseDate, input.operationName));
    }
  } else {
    lines.push(
      "",
      "Next actions:",
      formatTaskAction(
      "Open the source note, review results, then save/export or continue the workflow.",
        baseDate,
        input.operationName,
      ),
    );
  }
  return lines.join("\n");
}

/**
 * Format an action as a Tasks-plugin compatible checkbox, with a deadline
 * emoji when the action implies a follow-up date.
 */
function formatTaskAction(
  action: string,
  baseDate: Date | null,
  operationName: string,
): string {
  const text = action.trim().replace(/^[-*]\s+/, "").replace(/^\[\s\]\s*/, "");
  if (text.length === 0) return "- [ ] ";
  const deadlineDays = inferDeadlineDays(text, operationName);
  const segments: string[] = [text];
  if (deadlineDays != null && baseDate) {
    const due = addDays(baseDate, deadlineDays);
    segments.push(`📅 ${formatDateOnly(due)}`);
  }
  return `- [ ] ${segments.join(" ")}`;
}

/**
 * Heuristic deadline mapping. Returns the number of days after the report
 * createdAt the action is expected to be completed by, or null when no
 * deadline can be inferred.
 */
function inferDeadlineDays(actionText: string, operationName: string): number | null {
  const text = actionText.toLowerCase();
  const op = operationName.toLowerCase();
  if (/\bovernight\b/.test(text)) return 1;
  if (/\bcolony\s*pick\b|\bpick\s+colon/.test(text)) return 1;
  if (/\bsequenc(?:e|ing)\b/.test(text)) return 3;
  if (/\bsanger\b/.test(text)) return 3;
  if (/\bverify\b|\bverification\b/.test(text)) return 2;
  if (/\bdigest\b/.test(text)) return 1;
  if (/\bligation\b|\btransform(?:ation)?\b/.test(text)) return 1;
  if (/\bminiprep\b|\bmidiprep\b|\bmaxiprep\b/.test(text)) return 2;
  if (/\bpcr\b/.test(text)) return 1;
  if (/\bculture\b|\binoculate\b/.test(text)) return 1;
  if (/\breview\b|\bopen the source note\b/.test(text)) return null;
  if (op === "sanger-verification") return 2;
  return null;
}

function formatDailyNoteDate(value: string): string {
  const date = parseIsoDate(value);
  if (date) return formatDateOnly(date);
  // Fallback: trust the leading 10 chars of an ISO-like string when parse fails.
  const head = value.trim().slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(head)) return head;
  return formatDateOnly(new Date());
}

function parseIsoDate(value: string): Date | null {
  if (!value) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [year, month, day] = value.split("-").map(Number);
    const local = new Date(year, month - 1, day);
    return local.getFullYear() === year && local.getMonth() === month - 1 && local.getDate() === day ? local : null;
  }
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

function addDays(base: Date, days: number): Date {
  const next = new Date(base.getTime());
  next.setDate(next.getDate() + days);
  return next;
}

function formatDateOnly(date: Date): string {
  return localDate(date);
}

function formatArtifactReference(artifact: OperationReportArtifact): string {
  if (artifact.path) return formatReportReference(artifact.path, artifact.label);
  if (artifact.href) return formatReportReference(artifact.href, artifact.label);
  return artifact.label;
}

function formatReportReference(raw: string, label?: string): string {
  const clean = raw.trim();
  if (!clean) return label?.trim() || raw;
  const display = label?.trim() || clean;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(clean)) {
    return `[${escapeMarkdownLinkLabel(display)}](${clean})`;
  }
  const basename = clean.split("/").pop() ?? clean;
  if (!/\.[^./\\]+$/.test(basename) || /\.md$/i.test(basename)) {
    return label?.trim()
      ? `[[${escapeWikilinkTarget(clean)}|${escapeWikilinkTarget(display)}]]`
      : `[[${escapeWikilinkTarget(clean)}]]`;
  }
  return `[${escapeMarkdownLinkLabel(display)}](<${clean.replace(/>/g, "%3E")}>)`;
}

function escapeWikilinkTarget(value: string): string {
  return value.replace(/\]/g, "\\]");
}

function escapeMarkdownLinkLabel(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\]/g, "\\]");
}

function normalizeOperationMetrics(metrics: OperationReportMetric[]): OperationReportMetric[] {
  return metrics.map((metric) => {
    const value = metric.value;
    return value == null || (typeof value === "number" && !Number.isFinite(value))
      ? { ...metric, value: null }
      : metric;
  });
}

function metricCells(title: string, metrics: OperationReportMetric[]): Array<{ kind: "table"; title: string; language: string; body: string }> {
  if (metrics.length === 0) return [];
  return [{
    kind: "table",
    title,
    language: "tsv",
    body: [
      "Metric\tValue\tUnit",
      ...metrics.map((metric) => [
        tsvCell(metric.label),
        tsvCell(metric.value == null ? "—" : String(metric.value)),
        tsvCell(metric.unit ?? ""),
      ].join("\t")),
    ].join("\n"),
  }];
}

function artifactCells(artifacts: StructuredOperationReportArtifact[]): Array<{ kind: "table"; title: string; language: string; body: string }> {
  if (artifacts.length === 0) return [];
  return [{
    kind: "table",
    title: "Artifacts",
    language: "tsv",
    body: [
      "Label\tKind\tMIME\tPath\tSHA-256\tSource\tRole\tURL\tDescription",
      ...artifacts.map((artifact) => [
        tsvCell(artifact.label),
        tsvCell(artifact.kind),
        tsvCell(artifact.mime),
        tsvCell(artifact.path),
        tsvCell(artifact.sha256),
        tsvCell(artifact.source),
        tsvCell(artifact.role),
        tsvCell(artifact.href ?? ""),
        tsvCell(artifact.description ?? ""),
      ].join("\t")),
    ].join("\n"),
  }];
}

function messageCells(
  title: string,
  kind: "warning",
  messages: string[],
): Array<{ kind: "warning"; title: string; language: string; body: string }> {
  const clean = messages.map((msg) => msg.trim()).filter((msg) => msg.length > 0);
  if (clean.length === 0) return [];
  return [{
    kind,
    title,
    language: "",
    body: clean.map((msg) => `- ${msg}`).join("\n"),
  }];
}

function serializeReportFrontmatter(entries: MolBioNotebookFrontmatterEntry[]): string {
  return serializeFrontmatterEntries(entries);
}

function cleanArtifactPath(value: string | undefined): string {
  const path = (value ?? "").trim();
  // Preserve a non-vault reference so export validation sees its true source.
  return portableSourcePathReason(path) ? path : path.replace(/\\/g, "/");
}

function cleanArtifactToken(value: string | undefined): string {
  return (value ?? "").trim();
}

function normalizeArtifactSha256(value: string | undefined): string {
  const clean = cleanArtifactToken(value);
  return clean.replace(/^sha-?256[:=]\s*/i, "");
}

function inferArtifactKind(path: string): string {
  const ext = artifactExtension(path);
  switch (ext) {
    case ".ab1":
    case ".abi":
      return "sequencing-trace";
    case ".gb":
    case ".gbk":
    case ".gbff":
      return "genbank";
    case ".fa":
    case ".fas":
    case ".fasta":
    case ".fna":
      return "fasta";
    case ".aln":
    case ".sto":
    case ".stockholm":
      return "alignment";
    case ".nwk":
    case ".newick":
    case ".tree":
      return "tree";
    case ".csv":
    case ".tsv":
      return "table";
    case ".png":
    case ".jpg":
    case ".jpeg":
    case ".svg":
      return "image";
    case ".canvas":
      return "canvas";
    case ".md":
      return "note";
    default:
      return "artifact";
  }
}

function inferArtifactMime(path: string): string {
  const ext = artifactExtension(path);
  switch (ext) {
    case ".ab1":
    case ".abi":
      return "application/vnd.appliedbiosystems.abif";
    case ".gb":
    case ".gbk":
    case ".gbff":
      return "chemical/seq-na-genbank";
    case ".fa":
    case ".fas":
    case ".fasta":
    case ".fna":
      return "chemical/seq-na-fasta";
    case ".aln":
      return "text/x-clustal";
    case ".sto":
    case ".stockholm":
      return "text/x-stockholm";
    case ".nwk":
    case ".newick":
    case ".tree":
      return "text/x-newick";
    case ".csv":
      return "text/csv";
    case ".tsv":
      return "text/tab-separated-values";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".svg":
      return "image/svg+xml";
    case ".canvas":
      return "application/json";
    case ".md":
      return "text/markdown";
    default:
      return "application/octet-stream";
  }
}

function artifactExtension(path: string): string {
  const clean = path.split(/[?#]/)[0].trim().toLowerCase();
  const index = clean.lastIndexOf(".");
  return index >= 0 ? clean.slice(index) : "";
}

function tsvCell(value: string): string {
  return value.replace(/\t/g, " ").replace(/\r?\n/g, " ");
}
