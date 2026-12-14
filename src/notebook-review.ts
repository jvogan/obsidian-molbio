/**
 * notebook-review.ts - Pure MolBio notebook review helpers.
 *
 * These helpers intentionally do not import Obsidian. UI surfaces, live tests,
 * and future agent tools can feed lightweight note/index facts into the same
 * validator and get stable review badges, reasons, and suggested actions.
 */

// @ts-expect-error TS5097 -- direct Node test imports require the TypeScript extension.
import { directVerificationNeedsReview, effectiveDirectVerification } from "./notebook-bases-metadata.ts";
export type NotebookReviewSeverity = "info" | "warning" | "error";

export type NotebookReviewBadge =
  | "clean"
  | "needs-review"
  | "missing-sequence"
  | "stale-metadata"
  | "missing-source"
  | "missing-citation"
  | "missing-artifact"
  | "missing-inventory"
  | "eln-sync-needed"
  | "orphaned-output"
  | "verification-needed"
  | "failed-operation"
  | "external-change";

export type NotebookReviewReasonCode =
  | "outdated-library-annotation"
  | "malformed-biological-record"
  | "review-requested"
  | "missing-kind"
  | "missing-molbio-id"
  | "duplicate-molbio-id"
  | "missing-sequence"
  | "sequence-length-mismatch"
  | "stale-metadata"
  | "missing-source"
  | "unresolved-source-link"
  | "missing-citation"
  | "missing-artifact"
  | "missing-inventory"
  | "eln-sync-needed"
  | "orphaned-output"
  | "unresolved-parent-link"
  | "verification-needed"
  | "failed-operation"
  | "external-change"
  | "missing-operation"
  | "missing-operation-status"
  | "missing-protein-block"
  | "missing-trace-reference"
  | "unresolved-reference-link";

export const NOTEBOOK_REVIEW_REASON_CODES: readonly NotebookReviewReasonCode[] = [
  "outdated-library-annotation",
  "malformed-biological-record",
  "review-requested",
  "missing-kind",
  "missing-molbio-id",
  "duplicate-molbio-id",
  "missing-sequence",
  "sequence-length-mismatch",
  "stale-metadata",
  "missing-source",
  "unresolved-source-link",
  "missing-citation",
  "missing-artifact",
  "missing-inventory",
  "eln-sync-needed",
  "orphaned-output",
  "unresolved-parent-link",
  "verification-needed",
  "failed-operation",
  "external-change",
  "missing-operation",
  "missing-operation-status",
  "missing-protein-block",
  "missing-trace-reference",
  "unresolved-reference-link",
];

export type NotebookReviewRemediationMode = "direct" | "guided" | "blocked" | "inspect";

export type NotebookReviewRemediationKind =
  | "sync-metadata"
  | "assign-identity"
  | "dedupe-identity"
  | "import-sequence"
  | "repair-sequence-length"
  | "link-source"
  | "link-citation"
  | "register-artifact"
  | "complete-inventory"
  | "review-eln-sync"
  | "verify-evidence"
  | "repair-operation-report"
  | "repair-content-block"
  | "inspect-provenance"
  | "rerun-workflow";

export type NotebookReviewRemediationTarget =
  | "frontmatter"
  | "sequence"
  | "lineage"
  | "citation"
  | "artifact"
  | "inventory"
  | "eln-sync"
  | "verification"
  | "operation-report"
  | "content-block"
  | "provenance";

export interface NotebookReviewRemediationDescriptor {
  code: NotebookReviewReasonCode;
  kind: NotebookReviewRemediationKind;
  mode: NotebookReviewRemediationMode;
  target: NotebookReviewRemediationTarget;
  title: string;
  actionLabel: string;
  summary: string;
  steps: string[];
  requiresUserChoice: boolean;
  blockedReason?: string;
}

export interface NotebookReviewActionPreview {
  reasonCode: NotebookReviewReasonCode;
  badge: Exclude<NotebookReviewBadge, "clean">;
  severity: NotebookReviewSeverity;
  mode: NotebookReviewRemediationMode;
  target: NotebookReviewRemediationTarget;
  title: string;
  detail: string;
  actionLabel: string;
  steps: string[];
  canApplyDirectly: boolean;
  requiresUserChoice: boolean;
  blockedReason?: string;
}

export interface NotebookReviewActionModel {
  status: NotebookReviewResult["status"];
  primaryAction: NotebookReviewActionPreview | null;
  previews: NotebookReviewActionPreview[];
  directReasonCodes: NotebookReviewReasonCode[];
  guidedReasonCodes: NotebookReviewReasonCode[];
  blockedReasonCodes: NotebookReviewReasonCode[];
  inspectReasonCodes: NotebookReviewReasonCode[];
}

export type NotebookReviewWritePlanMode = "safe" | "guided" | "blocked" | "inspect";

export interface NotebookReviewWritePlan {
  reasonCode: NotebookReviewReasonCode;
  mode: NotebookReviewWritePlanMode;
  canWrite: boolean;
  title: string;
  applyLabel: string;
  previewRows: string[];
  afterSummary: string[];
  blockedReason?: string;
}

export interface NotebookReviewActivityLike {
  time?: string;
  action?: string;
  detail?: string;
  by?: string;
  metadata?: {
    operationId?: string;
    targetFeatureId?: string;
    parentNoteIds?: string[];
    outputNotePath?: string;
    actorClient?: string;
    resultStatus?: string;
  };
}

export interface NotebookReviewSubject {
  kind: string;
  name: string;
  path: string;
  frontmatter?: Record<string, unknown>;
  content?: string;
  molbioId?: string | null;
  length?: number | null;
  sequenceLength?: number | null;
  hasSequence?: boolean | null;
  malformedBiologicalRecord?: boolean;
  outdatedLibraryAnnotations?: string[];
  staleMetadata?: boolean;
  parents?: string[];
  operation?: string | null;
  operationStatus?: string | null;
  verification?: string | null;
  activity?: NotebookReviewActivityLike[];
}

export interface NotebookReviewContext {
  molbioIdCounts?: Record<string, number>;
  knownNotePaths?: string[];
  knownNoteNames?: string[];
  referencedTracePaths?: ReadonlySet<string>;
}

export interface NotebookReviewReason {
  code: NotebookReviewReasonCode;
  badge: Exclude<NotebookReviewBadge, "clean">;
  severity: NotebookReviewSeverity;
  label: string;
  detail: string;
  action: string;
  remediation?: NotebookReviewRemediationDescriptor;
}

export interface NotebookReviewResult {
  status: "clean" | "needs-review";
  badges: NotebookReviewBadge[];
  reasons: NotebookReviewReason[];
  summary: string;
  suggestedActions: string[];
  highestSeverity: NotebookReviewSeverity;
}

const REVIEW_BADGE_LABELS: Record<NotebookReviewBadge, string> = {
  clean: "Clean",
  "needs-review": "Needs review",
  "missing-sequence": "Missing sequence",
  "stale-metadata": "Metadata sync",
  "missing-source": "Missing source",
  "missing-citation": "Missing citation",
  "missing-artifact": "Missing artifact",
  "missing-inventory": "Missing inventory",
  "eln-sync-needed": "ELN sync needed",
  "orphaned-output": "Orphaned output",
  "verification-needed": "Verification needed",
  "failed-operation": "Failed operation",
  "external-change": "External change",
};

const DERIVED_OPERATION_RE = /reverse|complement|translate|protein|pcr|ligation|gibson|golden|gateway|codon|assembly|derive|clone/i;

const REMEDIATION_DESCRIPTORS: Record<NotebookReviewReasonCode, NotebookReviewRemediationDescriptor> = {
  "outdated-library-annotation": {
    code: "outdated-library-annotation", kind: "repair-content-block", mode: "guided", target: "content-block",
    title: "Review library annotation updates", actionLabel: "Re-annotate", summary: "Saved annotations differ from the current built-in library.",
    steps: ["Preview the corrected annotation.", "Check its type and coordinates.", "Apply the reviewed replacement."], requiresUserChoice: true,
  },
  "malformed-biological-record": {
    code: "malformed-biological-record", kind: "repair-content-block", mode: "guided", target: "content-block",
    title: "Repair plasmid record", actionLabel: "Open record", summary: "The plasmid block cannot be parsed.",
    steps: ["Open the note.", "Correct the plasmid block using the parser error.", "Reopen the map."], requiresUserChoice: true,
  },
  "review-requested": {
    code: "review-requested", kind: "inspect-provenance", mode: "guided", target: "frontmatter",
    title: "Review this note", actionLabel: "Open review", summary: "A review was explicitly requested for this note.",
    steps: ["Open the note and inspect the request.", "Record a review decision."], requiresUserChoice: true,
  },
  "missing-kind": {
    code: "missing-kind",
    kind: "sync-metadata",
    mode: "direct",
    target: "frontmatter",
    title: "Sync notebook kind",
    actionLabel: "Save queryable properties",
    summary: "Add a compatible `molbio-kind` value so notebook queries can classify the note.",
    steps: ["Infer the note kind from indexed content.", "Write the matching MolBio frontmatter field.", "Review the note in the notebook index."],
    requiresUserChoice: false,
  },
  "missing-molbio-id": {
    code: "missing-molbio-id",
    kind: "assign-identity",
    mode: "direct",
    target: "frontmatter",
    title: "Assign MolBio identity",
    actionLabel: "Assign id",
    summary: "Create a stable MolBio id for lineage, provenance, and generated outputs.",
    steps: ["Generate an id for this note type.", "Write `molbio_id` to frontmatter.", "Rebuild notebook review state."],
    requiresUserChoice: false,
  },
  "duplicate-molbio-id": {
    code: "duplicate-molbio-id",
    kind: "dedupe-identity",
    mode: "blocked",
    target: "frontmatter",
    title: "Resolve duplicate identity",
    actionLabel: "Choose duplicate to re-id",
    summary: "A duplicate id cannot be repaired safely until the canonical note is chosen.",
    steps: ["Open every note with this id.", "Choose the canonical note that should keep it.", "Assign a fresh id to each non-canonical duplicate."],
    requiresUserChoice: true,
    blockedReason: "Changing the wrong id can break lineage links, so the canonical note must be selected first.",
  },
  "missing-sequence": {
    code: "missing-sequence",
    kind: "import-sequence",
    mode: "guided",
    target: "sequence",
    title: "Import plasmid sequence",
    actionLabel: "Add sequence",
    summary: "A length-only plasmid needs bases before sequence-dependent workflows can run.",
    steps: ["Choose a trusted source such as FASTA, GenBank, or SnapGene.", "Import or paste the sequence.", "Confirm length and feature coordinates."],
    requiresUserChoice: true,
  },
  "sequence-length-mismatch": {
    code: "sequence-length-mismatch",
    kind: "repair-sequence-length",
    mode: "blocked",
    target: "sequence",
    title: "Repair length mismatch",
    actionLabel: "Choose length or sequence fix",
    summary: "MolBio cannot tell whether the declared plasmid length or the stored sequence is correct.",
    steps: ["Compare the sequence against the trusted source.", "Either update the declared length or replace the sequence.", "Re-run review before using PCR, digest, or primer design."],
    requiresUserChoice: true,
    blockedReason: "Both the length field and sequence could be wrong; a trusted source is required.",
  },
  "stale-metadata": {
    code: "stale-metadata",
    kind: "sync-metadata",
    mode: "direct",
    target: "frontmatter",
    title: "Refresh notebook metadata",
    actionLabel: "Run Dataview sync",
    summary: "Refresh derived frontmatter used by Dataview and notebook index views.",
    steps: ["Recompute notebook metadata from the current note body.", "Write updated Dataview-facing fields.", "Re-run review."],
    requiresUserChoice: false,
  },
  "missing-source": {
    code: "missing-source",
    kind: "link-source",
    mode: "guided",
    target: "lineage",
    title: "Link source note",
    actionLabel: "Add source metadata",
    summary: "The output needs a parent plasmid, feature, or range before lineage can be trusted.",
    steps: ["Identify the source note or feature.", "Add parent/source metadata.", "Confirm the generated output still matches the source."],
    requiresUserChoice: true,
  },
  "unresolved-source-link": {
    code: "unresolved-source-link",
    kind: "link-source",
    mode: "guided",
    target: "lineage",
    title: "Repair source link",
    actionLabel: "Repair source link",
    summary: "The note records a source, but none of the saved source links resolve to a known notebook note.",
    steps: ["Open the intended source note.", "Update `source_note`, `source_plasmid`, or `molbio-parent-notes` to the current note name/path.", "Confirm the translated or derived output still matches the repaired source."],
    requiresUserChoice: true,
  },
  "missing-citation": {
    code: "missing-citation",
    kind: "link-citation",
    mode: "guided",
    target: "citation",
    title: "Link citation metadata",
    actionLabel: "Add citation",
    summary: "A literature or protocol record needs DOI, citekey, PubMed, Zotero, or source metadata before it can support claims.",
    steps: ["Add DOI/citekey/PubMed/Zotero metadata or a trusted source URL.", "Link any local PDF or article note.", "Confirm usage links point to the methods, constructs, or claims this source supports."],
    requiresUserChoice: true,
  },
  "missing-artifact": {
    code: "missing-artifact",
    kind: "register-artifact",
    mode: "guided",
    target: "artifact",
    title: "Register supporting artifacts",
    actionLabel: "Add artifact",
    summary: "A file/data/result record needs at least one raw file, processed file, figure, checksum, or output link.",
    steps: ["Attach or link the raw file, processed file, figure, dataset, or output report.", "Capture a path and checksum where practical.", "Separate raw evidence from derived interpretation."],
    requiresUserChoice: true,
  },
  "missing-inventory": {
    code: "missing-inventory",
    kind: "complete-inventory",
    mode: "guided",
    target: "inventory",
    title: "Complete inventory metadata",
    actionLabel: "Add inventory",
    summary: "A physical sample/material record needs location, lot/catalog, barcode, storage, or inventory metadata before inventory recovery is reliable.",
    steps: ["Record storage location or inventory system link.", "Capture lot/catalog/barcode fields when available.", "Link parent samples/materials and evidence artifacts."],
    requiresUserChoice: true,
  },
  "eln-sync-needed": {
    code: "eln-sync-needed",
    kind: "review-eln-sync",
    mode: "guided",
    target: "eln-sync",
    title: "Complete ELN sync metadata",
    actionLabel: "Add sync target",
    summary: "An ELN sync/export record needs remote IDs, provider URL, manifest/checksum, or export package metadata.",
    steps: ["Choose the external target or export format.", "Record remote URL/id or RO-Crate/.eln manifest path.", "Review redactions and included artifacts before overwriting remote state."],
    requiresUserChoice: true,
  },
  "orphaned-output": {
    code: "orphaned-output",
    kind: "link-source",
    mode: "guided",
    target: "lineage",
    title: "Reconnect derived output",
    actionLabel: "Link parent note",
    summary: "A generated-looking note needs a structured parent link for provenance.",
    steps: ["Find the parent input note.", "Add `molbio-parent-notes` or source metadata.", "Regenerate the output if the parent cannot be proven."],
    requiresUserChoice: true,
  },
  "unresolved-parent-link": {
    code: "unresolved-parent-link",
    kind: "link-source",
    mode: "guided",
    target: "lineage",
    title: "Repair parent link",
    actionLabel: "Repair parent link",
    summary: "This derived note records parent metadata, but none of the referenced notes resolve in the current notebook inventory.",
    steps: ["Find the parent note in the vault.", "Update `molbio-parent-notes`, `source_note`, or `source_plasmid` to the current note name/path.", "Regenerate the output if the intended parent cannot be confirmed."],
    requiresUserChoice: true,
  },
  "verification-needed": {
    code: "verification-needed",
    kind: "verify-evidence",
    mode: "guided",
    target: "verification",
    title: "Review verification evidence",
    actionLabel: "Import verification trace",
    summary: "Verification confidence requires comparing the note against a trace or trusted source.",
    steps: ["Choose a trace or trusted source.", "Run or review verification.", "Mark the verification status only after discrepancies are resolved."],
    requiresUserChoice: true,
  },
  "failed-operation": {
    code: "failed-operation",
    kind: "rerun-workflow",
    mode: "guided",
    target: "operation-report",
    title: "Recover failed workflow",
    actionLabel: "Review and rerun",
    summary: "Failed workflow records should be inspected before re-running with corrected inputs.",
    steps: ["Open the failed report or provenance entry.", "Review preserved inputs and error details.", "Correct the cause and rerun the workflow."],
    requiresUserChoice: true,
  },
  "external-change": {
    code: "external-change",
    kind: "inspect-provenance",
    mode: "inspect",
    target: "provenance",
    title: "Inspect external provenance",
    actionLabel: "Inspect provenance",
    summary: "External agent, HTTP, or MCP changes are informational but auditable.",
    steps: ["Open activity/provenance details.", "Confirm the actor and operation match expectations.", "Escalate only if the change is unexpected."],
    requiresUserChoice: false,
  },
  "missing-operation": {
    code: "missing-operation",
    kind: "repair-operation-report",
    mode: "guided",
    target: "operation-report",
    title: "Set operation type",
    actionLabel: "Add operation slug",
    summary: "The report needs an operation slug before workflow grouping is reliable.",
    steps: ["Identify which workflow produced the report.", "Add `molbio-operation`.", "Regenerate the report if the operation is unclear."],
    requiresUserChoice: true,
  },
  "missing-operation-status": {
    code: "missing-operation-status",
    kind: "repair-operation-report",
    mode: "guided",
    target: "operation-report",
    title: "Set operation status",
    actionLabel: "Add operation status",
    summary: "The report needs a success, warning, or failed status for review triage.",
    steps: ["Inspect the report output.", "Choose the status that matches the recorded result.", "Regenerate the report if status cannot be determined."],
    requiresUserChoice: true,
  },
  "missing-protein-block": {
    code: "missing-protein-block",
    kind: "repair-content-block",
    mode: "guided",
    target: "content-block",
    title: "Add protein block",
    actionLabel: "Add protein block",
    summary: "Protein notes need a fenced block before downstream review and structure workflows can read them.",
    steps: ["Find the protein sequence from the source feature or trusted source.", "Add a fenced `protein` block.", "Verify the translated sequence length and start/stop positions."],
    requiresUserChoice: true,
  },
  "missing-trace-reference": {
    code: "missing-trace-reference",
    kind: "verify-evidence",
    mode: "guided",
    target: "verification",
    title: "Link trace reference",
    actionLabel: "Link trace to source",
    summary: "Trace notes need a plasmid or source reference before they can support verification.",
    steps: ["Identify the plasmid or note verified by this trace.", "Add reference or parent metadata.", "Run verification from the trace view when available."],
    requiresUserChoice: true,
  },
  "unresolved-reference-link": {
    code: "unresolved-reference-link",
    kind: "verify-evidence",
    mode: "guided",
    target: "verification",
    title: "Repair trace reference",
    actionLabel: "Repair trace reference",
    summary: "This trace records a reference, but none of the saved reference links resolve to a known notebook note.",
    steps: ["Open the intended plasmid or notebook note.", "Update `molbio-verification-reference`, `reference`, `source_plasmid`, or `molbio-parent-notes` to the current note name/path.", "Re-run verification after the reference is repaired."],
    requiresUserChoice: true,
  },
};

export function reviewBadgeLabel(badge: NotebookReviewBadge): string {
  return REVIEW_BADGE_LABELS[badge] ?? badge;
}

export function analyzeNotebookSubject(
  subject: NotebookReviewSubject,
  context: NotebookReviewContext = {},
): NotebookReviewResult {
  const reasons: NotebookReviewReason[] = [];
  const fm = subject.frontmatter ?? {};
  const kind = subject.kind;
  const researchKind = researchKindForFrontmatter(fm);
  const declaredKind = asString(fm["molbio-kind"])?.toLowerCase();
  const isInventory = kind === "inventory" || declaredKind === "inventory";
  const molbioId = subject.molbioId
    ?? asString(fm["molbio_id"])
    ?? asString(fm["molbio-id"])
    ?? (isInventory
      ? asString(fm.id) ?? asString(fm.inventoryId) ?? asString(fm.uid)
      : declaredKind === "inventory-operation"
        ? asString(fm["operation-id"])
        : declaredKind === "inventory-transaction"
          ? asString(fm["transaction-id"])
          : null);
  const parents = normalizeStringList(subject.parents ?? fm["molbio-parent-notes"]);
  const operation = subject.operation ?? asString(fm["molbio-operation"]) ?? asString(fm.operation);
  const operationStatus = subject.operationStatus ?? asString(fm.operation_status);
  const verification = directVerificationNeedsReview(fm) ? "warning" : subject.verification ?? effectiveDirectVerification(fm);
  const content = subject.content ?? "";
  const activity = subject.activity ?? [];
  const derivedLike = DERIVED_OPERATION_RE.test(String(operation ?? fm["molbio-derivation"] ?? fm.source ?? ""));
  const knownNoteLookup = kind === "protein" || kind === "trace" || derivedLike
    ? buildKnownNoteLookup(context)
    : null;

  const canHoldFrontmatter = !/\.(canvas|ab1|abi|scf)$/i.test(subject.path ?? "");
  if (subject.malformedBiologicalRecord) {
    reasons.push(reason("malformed-biological-record", "needs-review", "error", "Plasmid record malformed", "The plasmid block could not be parsed, so sequence and feature data are unavailable.", "Open the note and repair the plasmid block."));
  }
  // A saved MolBio report is found by its path and parent notes; its writer gives it
  // no id. A note that only carries operation provenance, a review packet and an
  // Operation report entry from the Notebook template (their writers give one) are
  // still asked for an id.
  const idlessReport = kind === "operation-report" && declaredKind === kind && fm.type === "molbio-operation-report"
    && !!operation && operation !== "notebook-review";
  if (canHoldFrontmatter && !molbioId && !idlessReport && requiresMolBioId(kind)) {
    reasons.push(reason(
      "missing-molbio-id",
      "needs-review",
      "info",
      isInventory ? "Missing inventory id" : "Missing MolBio id",
      isInventory
        ? "This inventory note has no stable `id`, so transactions and lineage cannot identify it reliably."
        : "This note has no `molbio_id`, so lineage and provenance cannot identify it reliably.",
      isInventory
        ? "Open Inventory Health and review the quarantined identity repair."
        : "Run metadata sync or recreate the generated note through MolBio.",
    ));
  } else if (molbioId && (context.molbioIdCounts?.[molbioId] ?? 0) > 1) {
    reasons.push(reason(
      "duplicate-molbio-id",
      "needs-review",
      "error",
      "Duplicate MolBio id",
      `The id ${molbioId} appears on more than one note.`,
      "Assign a fresh MolBio id to one duplicate before relying on lineage.",
    ));
  }

  if (kind === "plasmid" && subject.outdatedLibraryAnnotations?.length) {
    reasons.push(reason("outdated-library-annotation", "needs-review", "warning", "Outdated library annotations",
      subject.outdatedLibraryAnnotations.join("\n"), "Preview a replacement from the current library."));
  }

  if (kind === "plasmid") {
    if (
      typeof subject.length === "number"
      && typeof subject.sequenceLength === "number"
      && subject.sequenceLength !== subject.length
    ) {
      reasons.push(reason(
        "sequence-length-mismatch",
        "needs-review",
        "error",
        "Sequence length mismatch",
        `The plasmid length is ${subject.length.toLocaleString()} bp but the sequence contains ${subject.sequenceLength.toLocaleString()} bases.`,
        "Correct the plasmid length or replace the sequence before running operations.",
      ));
    }
    if (verification === "warning") {
      reasons.push(reason(
        "verification-needed",
        "verification-needed",
        "warning",
        "Verification discrepancy",
        "A verification record reports warnings or discrepancies.",
        "Import or review a Sanger trace when verification confidence matters.",
      ));
    }
  }

  if (subject.staleMetadata) {
    reasons.push(reason(
      "stale-metadata",
      "stale-metadata",
      "info",
      "Metadata needs sync",
      "Dataview-facing fields are missing or stale for this note.",
      "Run Dataview sync for this note or visible notebook rows.",
    ));
  }

  if ((researchKind === "article" || researchKind === "protocol") && fm["molbio-source-required"] === true) {
    if (!hasCitationEvidence(fm, content)) {
      reasons.push(reason(
        "missing-citation",
        "missing-citation",
        "warning",
        researchKind === "article" ? "Citation metadata missing" : "Protocol source missing",
        researchKind === "article"
          ? "This article record has no DOI, citekey, PubMed/PMC id, Zotero key, source URL, or citation payload."
          : "This protocol record has no citation, source URL, DOI/citekey, or linked article evidence.",
        "Add DOI/citekey/PubMed/Zotero metadata or link a trusted source note.",
      ));
    }
  }

  if ((researchKind === "artifact" || researchKind === "dataset" || researchKind === "experiment" || researchKind === "result") && fm["molbio-artifact-required"] === true) {
    if (!hasArtifactEvidence(fm, content)) {
      reasons.push(reason(
        "missing-artifact",
        "missing-artifact",
        "warning",
        "Supporting artifact missing",
        "This research record does not identify a raw file, processed file, figure, dataset, output, path, checksum, or artifact payload.",
        "Register the supporting file/data artifact and link it to the note.",
      ));
    }
  }

  if ((researchKind === "sample" || researchKind === "material") && fm["molbio-inventory-required"] === true) {
    if (!hasInventoryEvidence(fm, content)) {
      reasons.push(reason(
        "missing-inventory",
        "missing-inventory",
        "warning",
        "Inventory metadata missing",
        "This physical sample/material record does not capture location, storage, lot/catalog, barcode, or inventory link metadata.",
        "Add inventory/location metadata and link parent material or evidence records.",
      ));
    }
  }

  if (researchKind === "eln-sync" && asString(fm.status)?.toLowerCase() === "synced") {
    if (!hasElnSyncEvidence(fm, content)) {
      reasons.push(reason(
        "eln-sync-needed",
        "eln-sync-needed",
        "warning",
        "ELN sync target missing",
        "This sync record does not identify a remote URL/id, provider, manifest/checksum, export path, RO-Crate, or .eln package.",
        "Record the external ELN target or export package before treating the sync as complete.",
      ));
    }
  }

  if (kind === "protein") {
    const proteinSourceLinks = uniqueStrings([
      ...parents,
      asString(fm.source_plasmid) ?? "",
      asString(fm.source_note) ?? "",
    ]);
    const hasProteinSource = proteinSourceLinks.length > 0
      || asString(fm["source feature id"]) != null
      || asString(fm.source_feature_id) != null;
    if (!hasProteinSource) {
      reasons.push(reason(
        "missing-source",
        "missing-source",
        "warning",
        "Protein source missing",
        "This protein note does not clearly link back to the plasmid, feature, or source range it came from.",
        "Add source parent metadata or recreate the protein note from the translation result.",
      ));
    } else if (proteinSourceLinks.length > 0 && knownNoteLookup && !matchesKnownNote(proteinSourceLinks, knownNoteLookup)) {
      reasons.push(reason(
        "unresolved-source-link",
        "missing-source",
        "warning",
        "Protein source link unresolved",
        `This protein note records source metadata, but none of the referenced notes resolve in the current notebook inventory: ${joinReferenceList(proteinSourceLinks)}.`,
        "Repair the source note/path metadata or recreate the protein note from the current translation source.",
      ));
    }
    if (!/```protein\b/.test(content)) {
      reasons.push(reason(
        "missing-protein-block",
        "needs-review",
        "warning",
        "Protein block missing",
        "This protein note is indexed as a protein but has no fenced `protein` block.",
        "Add a protein block so downstream review and structure workflows can read it.",
      ));
    }
  }

  if (kind === "operation-report") {
    if (!operation) {
      reasons.push(reason(
        "missing-operation",
        "needs-review",
        "warning",
        "Operation missing",
        "This report does not declare `molbio-operation`, so it cannot be grouped by workflow.",
        "Regenerate the report or add a compatible operation slug.",
      ));
    }
    if (!operationStatus) {
      reasons.push(reason(
        "missing-operation-status",
        "needs-review",
        "warning",
        "Operation status missing",
        "This report does not declare whether the operation succeeded, warned, or failed.",
        "Regenerate the report or add `operation_status`.",
      ));
    } else if (operationStatus === "failed") {
      reasons.push(reason(
        "failed-operation",
        "failed-operation",
        "error",
        "Operation failed",
        "This operation report records a failed workflow.",
        "Open the report, review preserved inputs, and rerun after correcting the issue.",
      ));
    }
  }

  if (kind === "trace") {
    const traceReferences = uniqueStrings([
      asString(fm["molbio-verification-reference"]) ?? "",
      asString(fm.reference) ?? "",
      asString(fm.source_plasmid) ?? "",
      ...parents,
    ]);
    const hasTraceReference = traceReferences.length > 0;
    if (!hasTraceReference && !context.referencedTracePaths?.has(subject.path)) {
      reasons.push(reason(
        "missing-trace-reference",
        "verification-needed",
        "warning",
        "Trace reference missing",
        "This trace is indexed but does not identify the plasmid or note it verifies.",
        "Link the trace to a source plasmid or run verification from the trace view.",
      ));
    } else if (hasTraceReference && knownNoteLookup && !matchesKnownNote(traceReferences, knownNoteLookup)) {
      reasons.push(reason(
        "unresolved-reference-link",
        "verification-needed",
        "warning",
        "Trace reference unresolved",
        `This trace records a reference, but none of the referenced notes resolve in the current notebook inventory: ${joinReferenceList(traceReferences)}.`,
        "Repair the trace reference metadata before relying on it for verification review.",
      ));
    }
  }

  if (derivedLike) {
    const parentLinks = uniqueStrings([
      ...parents,
      asString(fm.source_note) ?? "",
      asString(fm.source_plasmid) ?? "",
    ]);
    if (parentLinks.length === 0) {
      reasons.push(reason(
        "orphaned-output",
        "orphaned-output",
        "warning",
        "Output source missing",
        "This derived output looks generated but has no structured or prose parent link.",
        "Add `molbio-parent-notes` or recreate the output through the workbench.",
      ));
    } else if (knownNoteLookup && !matchesKnownNote(parentLinks, knownNoteLookup)) {
      reasons.push(reason(
        "unresolved-parent-link",
        "orphaned-output",
        "warning",
        "Parent link unresolved",
        `This derived output records parent metadata, but none of the referenced notes resolve in the current notebook inventory: ${joinReferenceList(parentLinks)}.`,
        "Repair the parent note metadata or recreate the output from a current notebook note.",
      ));
    }
  }

  const externalActivities = activity.filter((entry) => {
    const by = entry.by ?? "user";
    return by !== "user" || !!entry.metadata?.actorClient;
  });
  if (externalActivities.length > 0) {
    reasons.push(reason(
      "external-change",
      "external-change",
      "info",
      "External activity",
      `${externalActivities.length.toLocaleString()} activity entr${externalActivities.length === 1 ? "y" : "ies"} came from an external client or bridge.`,
      "Inspect provenance if you need to audit agent or HTTP/MCP changes.",
    ));
  }

  if (activity.some((entry) => entry.metadata?.resultStatus === "failed")) {
    reasons.push(reason(
      "failed-operation",
      "failed-operation",
      "error",
      "Failed activity",
      "At least one recent activity entry records a failed operation.",
      "Open provenance details and rerun or recover the failed workflow.",
    ));
  }

  if (["requested", "needs-review"].includes(asString(fm["molbio-review-status"])?.toLowerCase() ?? "")
    || fm["molbio-review-requested"] === true) {
    reasons.push(reason("review-requested", "needs-review", "warning", "Review requested", "This note explicitly requests a review decision.", "Open the note and record the review decision."));
  }

  return summarizeReviewReasons(reasons);
}

/** Apply a settled evidence check without rebuilding unrelated notebook and lineage facts. */
export function withDirectReviewStanding(result: NotebookReviewResult, standing: "earlier" | "unreadable" | "checking" | undefined,
  effective: ReturnType<typeof import("./notebook-home").notebookRowVerification>): NotebookReviewResult {
  const reasons = result.reasons.filter(item => item.code !== "verification-needed");
  if (effective === "warning") reasons.push(reason("verification-needed", "verification-needed", "warning", "Verification discrepancy",
    "A verification record reports warnings or discrepancies.", "Review the saved evidence."));
  else if (effective !== "verified" && standing && standing !== "checking") reasons.push(reason("verification-needed", "verification-needed", "warning",
    "Verification needed", standing === "unreadable" ? "The reviewed evidence could not be read." : "The saved review is historical.", "Review the trace against this construct."));
  return summarizeReviewReasons(reasons);
}

function summarizeReviewReasons(reasons: NotebookReviewReason[]): NotebookReviewResult {
  const badges = uniqueBadges(reasons);
  const issueCount = notebookReviewIssueReasons(reasons).length;
  const status: NotebookReviewResult["status"] = issueCount > 0 ? "needs-review" : "clean";
  if (status === "clean") badges.unshift("clean");
  else if (!badges.includes("needs-review")) badges.unshift("needs-review");

  return {
    status,
    badges,
    reasons,
    summary: issueCount === 0
      ? "No review issues."
      : `${issueCount} issue${issueCount === 1 ? "" : "s"} need${issueCount === 1 ? "s" : ""} review.`,
    suggestedActions: uniqueStrings(reasons.map((item) => item.action)),
    highestSeverity: highestSeverity(reasons),
  };
}

export function notebookReviewIssueReasons(reasons: readonly NotebookReviewReason[]): NotebookReviewReason[] {
  return reasons.filter((item) => item.severity === "warning" || item.severity === "error");
}

export function buildMolBioIdCounts(subjects: Array<{ molbioId?: string | null }>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const subject of subjects) {
    const id = subject.molbioId?.trim();
    if (!id) continue;
    const previous = Object.prototype.hasOwnProperty.call(counts, id) ? counts[id] : 0;
    Object.defineProperty(counts, id, {
      value: previous + 1,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return counts;
}

export function reviewMatchesBadge(result: NotebookReviewResult, badge: NotebookReviewBadge | "all"): boolean {
  return badge === "all" || result.badges.includes(badge);
}

export function getNotebookReviewRemediationDescriptor(
  code: NotebookReviewReasonCode,
): NotebookReviewRemediationDescriptor {
  return REMEDIATION_DESCRIPTORS[code];
}

export function buildNotebookReviewActionPreview(reason: NotebookReviewReason): NotebookReviewActionPreview {
  const remediation = reason.remediation ?? REMEDIATION_DESCRIPTORS[reason.code];
  return {
    reasonCode: reason.code,
    badge: reason.badge,
    severity: reason.severity,
    mode: remediation.mode,
    target: remediation.target,
    title: remediation.title,
    detail: reason.detail,
    actionLabel: remediation.actionLabel || reason.action,
    steps: remediation.steps.slice(),
    canApplyDirectly: remediation.mode === "direct" && !remediation.requiresUserChoice,
    requiresUserChoice: remediation.requiresUserChoice,
    blockedReason: remediation.blockedReason,
  };
}

export function buildNotebookReviewActionModel(result: NotebookReviewResult): NotebookReviewActionModel {
  const previews = result.reasons.map(buildNotebookReviewActionPreview);
  const primaryAction = previews.find((item) => item.severity === "error")
    ?? previews.find((item) => item.severity === "warning")
    ?? previews[0]
    ?? null;
  return {
    status: result.status,
    primaryAction,
    previews,
    directReasonCodes: previews.filter((item) => item.mode === "direct").map((item) => item.reasonCode),
    guidedReasonCodes: previews.filter((item) => item.mode === "guided").map((item) => item.reasonCode),
    blockedReasonCodes: previews.filter((item) => item.mode === "blocked").map((item) => item.reasonCode),
    inspectReasonCodes: previews.filter((item) => item.mode === "inspect").map((item) => item.reasonCode),
  };
}

export function buildNotebookReviewWritePlan(
  preview: NotebookReviewActionPreview,
  subject?: Pick<NotebookReviewSubject, "name" | "path" | "kind">,
): NotebookReviewWritePlan {
  const note = subject?.path ?? subject?.name ?? "selected note";
  const mode: NotebookReviewWritePlanMode = preview.mode === "direct"
    ? "safe"
    : preview.mode;
  const canWrite = mode === "safe" && preview.canApplyDirectly;
  const target = preview.target.replace(/-/g, " ");
  const previewRows = [
    `Note: ${note}`,
    `Reason: ${preview.reasonCode}`,
    `Mode: ${mode}`,
    `Target: ${target}`,
    preview.requiresUserChoice ? "Requires user choice before writing" : "No biological content will be changed by this action",
    ...preview.steps.slice(0, 3),
  ];
  const afterSummary = canWrite
    ? [
        `${preview.actionLabel} completed for ${subject?.name ?? note}.`,
        "Notebook will refresh this row and log notebook-review provenance.",
      ]
    : [
        `${preview.actionLabel} was not auto-applied.`,
        preview.blockedReason ?? "Open the guided recovery path or create a review report before making changes.",
      ];
  return {
    reasonCode: preview.reasonCode,
    mode,
    canWrite,
    title: preview.title,
    applyLabel: preview.actionLabel,
    previewRows,
    afterSummary,
    blockedReason: preview.blockedReason,
  };
}

function reason(
  code: NotebookReviewReasonCode,
  badge: Exclude<NotebookReviewBadge, "clean">,
  severity: NotebookReviewSeverity,
  label: string,
  detail: string,
  action: string,
): NotebookReviewReason {
  return { code, badge, severity, label, detail, action, remediation: REMEDIATION_DESCRIPTORS[code] };
}

function uniqueBadges(reasons: NotebookReviewReason[]): NotebookReviewBadge[] {
  const out: NotebookReviewBadge[] = [];
  for (const item of reasons) {
    if (!out.includes(item.badge)) out.push(item.badge);
  }
  return out;
}

function uniqueStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const clean = value.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function highestSeverity(reasons: NotebookReviewReason[]): NotebookReviewSeverity {
  if (reasons.some((item) => item.severity === "error")) return "error";
  if (reasons.some((item) => item.severity === "warning")) return "warning";
  return "info";
}

function researchKindForFrontmatter(fm: Record<string, unknown>): string | null {
  const explicit = asString(fm["molbio-research-kind"]);
  if (explicit) return explicit.toLowerCase();
  const type = asString(fm.type)?.toLowerCase() ?? "";
  const match = type.match(/^molbio-(article|artifact|material|sample|protocol|experiment|project|dataset|result|eln-sync|research-object)$/);
  if (!match) return null;
  return match[1] === "research-object" ? null : match[1];
}

function hasCitationEvidence(fm: Record<string, unknown>, content: string): boolean {
  return Boolean(
    asString(fm.doi)
    || asString(fm.citekey)
    || asString(fm.pmid)
    || asString(fm.pmcid)
    || asString(fm.zotero)
    || asString(fm.zotero_key)
    || asString(fm.source_url)
    || hasCollectionValue(fm.citation)
    || hasIdentifierScheme(fm.identifiers, ["doi", "pmid", "pmcid", "url"])
    || hasContentFieldValue(content, ["doi", "citekey", "pmid", "pmcid", "zotero key", "article/protocol source", "source url"]),
  );
}

function hasArtifactEvidence(fm: Record<string, unknown>, content: string): boolean {
  return Boolean(
    hasCollectionValue(fm.artifacts)
    || asString(fm.artifact)
    || asString(fm.artifact_path)
    || asString(fm.file)
    || asString(fm.file_path)
    || asString(fm.path)
    || asString(fm.checksum)
    || asString(fm.sha256)
    || asString(fm["sha-256"])
    || hasContentFieldValue(content, ["path", "sha-256", "checksum", "raw files", "processed files", "figures/images", "trace file(s)", "dataset/artifacts", "module outputs", "repository/export targets"]),
  );
}

function hasInventoryEvidence(fm: Record<string, unknown>, content: string): boolean {
  return Boolean(
    asString(fm.location)
    || asString(fm.storage)
    || asString(fm.freezer)
    || asString(fm.box)
    || asString(fm.position)
    || asString(fm.barcode)
    || asString(fm.lot)
    || asString(fm.batch)
    || asString(fm.catalog)
    || asString(fm.inventory)
    || asString(fm.inventory_url)
    || hasContentFieldValue(content, ["location", "storage", "freezer/room", "box/rack", "position", "barcode/qr", "lot/batch", "catalog/accession", "external eln/inventory link"]),
  );
}

function hasElnSyncEvidence(fm: Record<string, unknown>, content: string): boolean {
  return Boolean(
    asString(fm.provider)
    || asString(fm.remote_url)
    || asString(fm.remote_id)
    || asString(fm["molbio-eln-provider"])
    || asString(fm["molbio-eln-remote-url"])
    || asString(fm["molbio-eln-remote-id"])
    || asString(fm["molbio-export-path"])
    || asString(fm["molbio-export-manifest"])
    || asString(fm.manifest)
    || asString(fm.checksum)
    || hasContentFieldValue(content, ["provider", "remote url", "remote id", "manifest/checksum", "export package", "format"]),
  );
}

function hasCollectionValue(value: unknown): boolean {
  if (Array.isArray(value)) return value.some((item) => hasCollectionValue(item));
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "number" || typeof value === "boolean") return true;
  if (value && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((item) => hasCollectionValue(item));
  }
  return false;
}

function hasIdentifierScheme(value: unknown, schemes: string[]): boolean {
  if (!Array.isArray(value)) return false;
  const wanted = new Set(schemes.map((scheme) => scheme.toLowerCase()));
  return value.some((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const record = entry as Record<string, unknown>;
    const scheme = asString(record.scheme)?.toLowerCase();
    return !!scheme && wanted.has(scheme) && asString(record.value) != null;
  });
}

function hasContentFieldValue(content: string, labels: string[]): boolean {
  if (!content.trim()) return false;
  const escaped = labels.map((label) => label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const re = new RegExp("(?:^|[-*][ \\t]*)\\b(?:" + escaped + ")\\b[ \\t]*:[ \\t]*([^\\r\\n]+)$", "gim");
  const visibleContent = content.replace(/%%[\s\S]*?%%/g, (comment) => comment.replace(/[^\n]/g, " "));
  let match: RegExpExecArray | null;
  while ((match = re.exec(visibleContent)) != null) {
    const label = match[0].match(new RegExp("\\b(" + escaped + ")\\b", "i"))?.[1] ?? "";
    if (hasMeaningfulContentFieldValue(match[1], label)) return true;
  }
  return hasMarkdownTableFieldValue(visibleContent, new Set(labels.map(normalizeContentFieldLabel)));
}

function hasMarkdownTableFieldValue(content: string, labels: ReadonlySet<string>): boolean {
  const rows = content.split(/\r?\n/).map((line) => markdownTableCells(line));
  for (let index = 0; index < rows.length; index++) {
    const cells = rows[index];
    if (!cells || isMarkdownTableSeparator(cells)) continue;
    const nextRow = rows[index + 1];
    if (nextRow && isMarkdownTableSeparator(nextRow)) {
      const matchingColumns = cells.flatMap((cell, column) => labels.has(normalizeContentFieldLabel(cell)) ? [column] : []);
      if (matchingColumns.length === 0) continue;
      for (let dataIndex = index + 2; dataIndex < rows.length && rows[dataIndex]; dataIndex++) {
        const dataRow = rows[dataIndex]!;
        if (isMarkdownTableSeparator(dataRow)) continue;
        if (matchingColumns.some((column) => hasMeaningfulContentFieldValue(dataRow[column] ?? "", cells[column] ?? ""))) return true;
      }
      continue;
    }
    if (cells.length >= 2 && labels.has(normalizeContentFieldLabel(cells[0]))
      && hasMeaningfulContentFieldValue(cells[1], cells[0])) return true;
  }
  return false;
}

function markdownTableCells(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) return null;
  return trimmed.slice(1, -1).split("|").map((cell) => cell.trim());
}

function isMarkdownTableSeparator(cells: string[]): boolean {
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function normalizeContentFieldLabel(label: string): string {
  // Underscores inside a label separate words (Source_url); only the outer ones are emphasis.
  return label.replace(/[*\x60]/g, "").trim().replace(/^_+|_+$/g, "").replace(/[_\s]+/g, " ").trim().toLowerCase();
}

function hasMeaningfulContentFieldValue(value: string, label = ""): boolean {
  const withoutPlaceholders = value
    .replace(/%%[\s\S]*?%%/g, " ")
    .replace(/\[\[\s*\]\]/g, " ")
    .replace(/\[\s*\]/g, " ")
    .replace(/@citekey\b/gi, " ")
    .trim();
  // The ELN template lists selectable providers; the list itself is not a selected sync target.
  if (normalizeContentFieldLabel(label) === "provider"
    && withoutPlaceholders.toLowerCase() === "elabftw / openbis / rspace / ro-crate / .eln") return false;
  const cleaned = withoutPlaceholders.replace(/(?:^|\s)\/(?:\s|$)/g, " ").trim();
  if (!cleaned) return false;
  return true;
}

function requiresMolBioId(kind: string): boolean {
  return kind === "plasmid"
    || kind === "protein"
    || kind === "operation-report"
    || kind === "cloning-canvas"
    || kind === "inventory"
    || kind === "other";
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function normalizeStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((item) => typeof item === "string" ? item.trim() : "")
      .filter((item) => item.length > 0);
  }
  if (typeof value === "string") {
    return value
      .split(/[,;\n]+/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  }
  return [];
}

function buildKnownNoteLookup(context: NotebookReviewContext): Set<string> | null {
  const lookup = new Set<string>();
  for (const value of context.knownNotePaths ?? []) addReferenceKeys(lookup, value);
  for (const value of context.knownNoteNames ?? []) addReferenceKeys(lookup, value);
  return lookup.size > 0 ? lookup : null;
}

function matchesKnownNote(references: string[], lookup: Set<string>): boolean {
  for (const reference of references) {
    for (const key of referenceKeys(reference)) {
      if (lookup.has(key)) return true;
    }
  }
  return false;
}

function addReferenceKeys(lookup: Set<string>, value: string): void {
  for (const key of referenceKeys(value)) lookup.add(key);
}

function referenceKeys(value: string): string[] {
  const raw = stripWikiMarkup(value);
  if (!raw) return [];
  const normalized = raw.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized) return [];
  const withoutMd = normalized.replace(/\.md$/i, "");
  const basename = withoutMd.split("/").pop() ?? withoutMd;
  const out = new Set<string>();
  out.add(normalized.toLowerCase());
  out.add(withoutMd.toLowerCase());
  out.add(basename.toLowerCase());
  return [...out];
}

function stripWikiMarkup(value: string): string {
  const trimmed = value.trim().replace(/^\[\[/, "").replace(/\]\]$/, "");
  const pipeIndex = trimmed.indexOf("|");
  return (pipeIndex >= 0 ? trimmed.slice(0, pipeIndex) : trimmed).trim();
}

function joinReferenceList(references: string[]): string {
  return references.map((value) => `"${value}"`).join(", ");
}
