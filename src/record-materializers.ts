/**
 * record-materializers.ts - Vault-ready record builders for plate maps,
 * freezer maps, Sanger boards, review packets, model runs, exports and Notion
 * sync plans.
 *
 * These helpers are intentionally pure. UI commands, HTTP write operations,
 * and MCP callers can all build the same markdown/artifact payloads before
 * deciding whether to persist them through Obsidian vault APIs.
 */

import type { FreezerMap } from "./barcode-freezer";
import type { AgentPatchProposal } from "./agent-patch";
import type { DesignReviewPacket } from "./design-review-packet";
import type { ModelRunRecord } from "./model-run-ledger";
import type { NotionSyncApplyPlan, NotionSyncDryRun } from "./notion-sync";
import type { OrderabilityReport } from "./orderability-report";
import type { PlateMap } from "./plate-map";
import type { ProtocolExportResult } from "./protocol-export";
import type { ReviewDiffPlan } from "./review-diff";
import { sangerConfirmationBoardCsv, type SangerConfirmationBoard } from "./sanger-confirmation-board";
import type { SbolExportResult } from "./sbol-export";
import { generatedFolder, type VaultHost } from "./molbio-folders";

export interface VaultRecordPayload {
  path: string;
  content: string;
  mediaType: string;
  kind: string;
  title: string;
  checksum: string;
  warnings: string[];
}

export interface RecordMaterializeOptions {
  folder?: string;
  path?: string;
  createdAt?: string;
}

export function buildPlateMapRecordPayload(
  input: { plate: PlateMap } & RecordMaterializeOptions,
): VaultRecordPayload {
  const createdAt = normalizeIso(input.createdAt) ?? input.plate.createdAt;
  const title = input.plate.title || input.plate.id;
  const body = [
    frontmatter({
      "molbio-kind": "plate-map",
      id: input.plate.id,
      title,
      "plate-format": input.plate.format,
      "well-count": input.plate.wells.length,
      "conflict-count": input.plate.conflicts.length,
      created: createdAt,
    }),
    `# ${title}`,
    "",
    `Format: ${input.plate.format}-well`,
    `Wells: ${input.plate.wells.length}`,
    "",
    "## Wells",
    table(
      ["Well", "Sample", "Inventory", "Construct", "Trace", "Status", "Barcode"],
      input.plate.wells.map((well) => [
        well.well,
        well.sampleId ?? "",
        well.inventoryId ?? "",
        well.constructPath ?? "",
        well.tracePath ?? "",
        well.status,
        well.barcode ?? "",
      ]),
    ),
    "## Notion Mirror Rows",
    codeBlock("json", JSON.stringify(input.plate.notionRows, null, 2)),
    warningSection([...input.plate.warnings, ...input.plate.conflicts.map((c) => `${c.well}: ${c.reason}`)]),
  ].join("\n");
  return payload(input.path ?? joinPath(input.folder, `${safeSegment(input.plate.id)}.md`, "MolBio/Plate Maps"), body, "text/markdown", "plate-map", title, input.plate.warnings);
}

export function buildSangerBoardRecordPayload(
  input: { board: SangerConfirmationBoard; title?: string } & RecordMaterializeOptions,
): VaultRecordPayload {
  const title = clean(input.title) || "Sanger Confirmation Board";
  const createdAt = normalizeIso(input.createdAt) ?? new Date().toISOString();
  const body = [
    frontmatter({
      "molbio-kind": "verification",
      title,
      created: createdAt,
      "trace-count": input.board.rows.length,
      pass: input.board.summary.pass,
      warn: input.board.summary.warn,
      fail: input.board.summary.fail,
      unreviewed: input.board.summary.unreviewed,
    }),
    `# ${title}`,
    "",
    "## Summary",
    table(
      ["Pass", "Warn", "Fail", "Unreviewed", "Total"],
      [[input.board.summary.pass, input.board.summary.warn, input.board.summary.fail, input.board.summary.unreviewed, input.board.summary.total]],
    ),
    "## Traces",
    table(
      ["Sample", "Trace", "Reference", "Status", "Reviewed span", "Participation", "Identity", "Coverage", "Mean Q", "Warnings"],
      input.board.rows.map((row) => [
        row.sampleName,
        row.tracePath,
        row.reference,
        row.status,
        row.reviewedSpanLabel ?? "",
        row.participation ?? "",
        row.alignedIdentity ?? "",
        row.coverage ?? "",
        row.meanQuality ?? "",
        row.warnings.join("; "),
      ]),
    ),
    "## CSV",
    codeBlock("csv", sangerConfirmationBoardCsv(input.board)),
    "## Notion Mirror Rows",
    codeBlock("json", JSON.stringify(input.board.notionRows, null, 2)),
    warningSection(input.board.warnings),
  ].join("\n");
  return payload(input.path ?? joinPath(input.folder, `${safeSegment(title)}.md`, "MolBio/Sanger Verification"), body, "text/markdown", "verification", title, input.board.warnings);
}

export function buildFreezerMapRecordPayload(
  input: { map: FreezerMap; title?: string } & RecordMaterializeOptions,
): VaultRecordPayload {
  const title = clean(input.title) || [input.map.freezer, input.map.shelf, input.map.box].filter(Boolean).join(" / ") || "Freezer Map";
  const body = [
    frontmatter({
      "molbio-kind": "freezer-map",
      title,
      freezer: input.map.freezer,
      shelf: input.map.shelf,
      box: input.map.box,
      rows: input.map.rows,
      columns: input.map.columns,
      "duplicate-wells": input.map.duplicateWells.length,
      "duplicate-barcodes": input.map.duplicateBarcodes.length,
      created: normalizeIso(input.createdAt) ?? new Date().toISOString(),
    }),
    `# ${title}`,
    "",
    "## Box Grid",
    table(
      ["Well", "Item", "Barcode", "Status", "Conflicts"],
      input.map.cells
        .filter((cell) => cell.item || cell.conflicts.length > 0)
        .map((cell) => [
          cell.well,
          cell.item?.name ?? cell.item?.id ?? "",
          cell.item?.barcode ?? "",
          cell.item?.status ?? "",
          cell.conflicts.map((item) => item.id).join(", "),
        ]),
    ),
    warningSection([
      ...input.map.warnings,
      ...input.map.duplicateWells.map((well) => `Duplicate well: ${well}`),
      ...input.map.duplicateBarcodes.map((barcode) => `Duplicate barcode: ${barcode}`),
    ]),
  ].join("\n");
  return payload(input.path ?? joinPath(input.folder, `${safeSegment(title)}.md`, "MolBio/Freezer Maps"), body, "text/markdown", "freezer-map", title, input.map.warnings);
}

export function buildSyncRunRecordPayload(
  input: { dryRun?: NotionSyncDryRun; applyPlan?: NotionSyncApplyPlan; title?: string } & RecordMaterializeOptions,
): VaultRecordPayload {
  const title = clean(input.title) || "Notion Sync Run";
  const generatedAt = input.dryRun?.generatedAt ?? input.applyPlan?.generatedAt ?? normalizeIso(input.createdAt) ?? new Date().toISOString();
  const summary = input.dryRun?.summary;
  const warnings = [...(input.dryRun?.warnings ?? []), ...(input.applyPlan?.warnings ?? [])];
  const body = [
    frontmatter({
      "molbio-kind": "sync-run",
      title,
      created: generatedAt,
      "api-version": input.dryRun?.apiVersion ?? input.applyPlan?.apiVersion,
      "request-count": input.applyPlan?.requestCount ?? 0,
      created_rows: summary?.create ?? 0,
      updated_rows: summary?.update ?? 0,
      conflicts: summary?.conflict ?? 0,
      warnings: warnings.length,
    }),
    `# ${title}`,
    "",
    "## Dry Run",
    codeBlock("json", JSON.stringify(input.dryRun ?? null, null, 2)),
    "## Apply Plan",
    codeBlock("json", JSON.stringify(input.applyPlan ?? null, null, 2)),
    warningSection(warnings),
  ].join("\n");
  return payload(input.path ?? joinPath(input.folder, `${safeSegment(title)}-${stamp(generatedAt)}.md`, "MolBio/Sync Runs"), body, "text/markdown", "sync-run", title, warnings);
}

export function buildObjectRevisionRecordPayload(
  input: { molbioId: string; sourcePath?: string; sourceHash?: string; conflictState?: string; diffPlan?: ReviewDiffPlan; title?: string } & RecordMaterializeOptions,
): VaultRecordPayload {
  const title = clean(input.title) || `Revision ${input.molbioId}`;
  const warnings = input.diffPlan?.warnings ?? [];
  const body = [
    frontmatter({
      "molbio-kind": "object-revision",
      title,
      "molbio-id": input.molbioId,
      "source-path": input.sourcePath,
      "source-hash": input.sourceHash,
      "conflict-state": input.conflictState ?? "open",
      created: normalizeIso(input.createdAt) ?? new Date().toISOString(),
    }),
    `# ${title}`,
    "",
    "## Diff Plan",
    codeBlock("json", JSON.stringify(input.diffPlan ?? null, null, 2)),
    warningSection(warnings),
  ].join("\n");
  return payload(input.path ?? joinPath(input.folder, `${safeSegment(input.molbioId)}.md`, "MolBio/Object Revisions"), body, "text/markdown", "object-revision", title, warnings);
}

export function buildModelRunRecordPayload(
  input: { record: ModelRunRecord; title?: string } & RecordMaterializeOptions,
): VaultRecordPayload {
  const title = clean(input.title) || `${input.record.model} model run`;
  const body = [
    frontmatter({ ...input.record.frontmatter, title }),
    `# ${title}`,
    "",
    `Provider: ${input.record.provider}`,
    `Model: ${input.record.model}`,
    `Status: ${input.record.status}`,
    "",
    "## Record",
    codeBlock("json", JSON.stringify(input.record, null, 2)),
  ].join("\n");
  return payload(input.path ?? joinPath(input.folder, `${safeSegment(input.record.id)}.md`, "MolBio/Model Runs"), body, "text/markdown", "model-run", title, []);
}

/** An SBOL or protocol export, saved by default under the exports folder `host`'s vault keeps. */
export function buildExportArtifactPayload(
  input: { exportResult: SbolExportResult | ProtocolExportResult; kind: "sbol3" | "opentrons" | "labop" } & RecordMaterializeOptions,
  host?: VaultHost,
): VaultRecordPayload {
  const result = input.exportResult;
  const pathHint = "pathHint" in result ? result.pathHint : `${safeSegment(result.id)}.sbol3.jsonld`;
  const path = input.path ?? joinPath(input.folder, pathHint, `${generatedFolder(host, "Exports")}/${input.kind === "sbol3" ? "SBOL" : "Protocols"}`);
  return payload(path, result.content, result.mediaType, input.kind, pathHint, result.warnings ?? []);
}

/** A barcode label, saved by default under the exports folder `host`'s vault keeps. */
export function buildBarcodeLabelPayload(
  input: { value: string; svg: string; label?: string } & RecordMaterializeOptions,
  host?: VaultHost,
): VaultRecordPayload {
  const title = clean(input.label) || input.value;
  return payload(
    input.path ?? joinPath(input.folder, `${safeSegment(title)}.svg`, `${generatedFolder(host, "Exports")}/Barcode Labels`),
    input.svg,
    "image/svg+xml",
    "barcode-label",
    title,
    [],
  );
}

export function buildDesignReviewPacketRecordPayload(
  input: { packet: DesignReviewPacket; title?: string } & RecordMaterializeOptions,
): VaultRecordPayload {
  const title = clean(input.title) || input.packet.inputs.title || input.packet.packetId;
  const warnings = [...input.packet.warnings, ...input.packet.gates.flatMap((gate) => gate.warnings.map((warning) => `${gate.title}: ${warning}`))];
  const body = [
    frontmatter({
      "molbio-kind": "design-review-packet",
      title,
      "packet-id": input.packet.packetId,
      created: normalizeIso(input.createdAt) ?? input.packet.createdAt,
      "artifact-count": input.packet.artifacts.length,
      "gate-pass": input.packet.summaries.gateSummary.pass,
      "gate-warn": input.packet.summaries.gateSummary.warn,
      "gate-fail": input.packet.summaries.gateSummary.fail,
      "warning-count": warnings.length,
    }),
    `# ${title}`,
    "",
    "## Gate Summary",
    table(
      ["Gate", "Status", "Summary"],
      input.packet.gates.map((gate) => [gate.title, gate.status, gate.summary]),
    ),
    "## Artifacts",
    table(
      ["Kind", "Title", "Suggested Path", "Checksum", "Warnings"],
      input.packet.artifacts.map((artifact) => [
        artifact.kind,
        artifact.title,
        artifact.suggestedPath,
        artifact.checksum,
        artifact.warnings.join("; "),
      ]),
    ),
    "## Next Actions",
    input.packet.nextActions.map((action) => `- ${action}`).join("\n"),
    "",
    "## Packet JSON",
    codeBlock("json", JSON.stringify(input.packet, null, 2)),
    warningSection(warnings),
  ].join("\n");
  return payload(input.path ?? joinPath(input.folder, `${safeSegment(input.packet.packetId)}.md`, "MolBio/Design Review Packets"), body, "text/markdown", "design-review-packet", title, warnings);
}

export function buildOrderabilityReportRecordPayload(
  input: { report: OrderabilityReport; title?: string } & RecordMaterializeOptions,
): VaultRecordPayload {
  const title = clean(input.title) || "Orderability Report";
  const body = [
    frontmatter({
      "molbio-kind": "orderability-report",
      title,
      created: normalizeIso(input.createdAt) ?? new Date().toISOString(),
      total: input.report.summary.total,
      orderable: input.report.summary.orderable,
      "needs-fix": input.report.summary.needsFix,
      blocked: input.report.summary.blocked,
      "review-required": input.report.reviewRequired,
    }),
    `# ${title}`,
    "",
    "## Summary",
    table(
      ["Total", "Orderable", "Needs Fix", "Blocked", "Warnings"],
      [[input.report.summary.total, input.report.summary.orderable, input.report.summary.needsFix, input.report.summary.blocked, input.report.summary.warnings]],
    ),
    "## Items",
    table(
      ["ID", "Type", "Name", "Well", "Status", "Length", "GC", "Reasons", "Warnings"],
      input.report.items.map((item) => [
        item.id,
        item.type,
        item.name,
        item.well ?? "",
        item.status,
        item.length,
        item.gcPercent ?? "",
        item.reasons.filter((reason) => reason.severity !== "warning").map((reason) => reason.message).join("; "),
        item.warnings.join("; "),
      ]),
    ),
    "## Vendor CSV",
    codeBlock("csv", input.report.csv),
    "## FASTA",
    codeBlock("fasta", input.report.fasta),
    "## Report JSON",
    codeBlock("json", JSON.stringify(input.report, null, 2)),
    warningSection(input.report.warnings),
  ].join("\n");
  return payload(input.path ?? joinPath(input.folder, `${safeSegment(title)}.md`, "MolBio/Orderability Reports"), body, "text/markdown", "orderability-report", title, input.report.warnings);
}

export function buildAgentPatchRecordPayload(
  input: { proposal: AgentPatchProposal; title?: string } & RecordMaterializeOptions,
): VaultRecordPayload {
  const title = clean(input.title) || `Agent Patch ${input.proposal.proposalId}`;
  const warnings = [...input.proposal.validation.warnings, ...input.proposal.validation.blockers];
  const body = [
    frontmatter({
      "molbio-kind": "agent-patch-proposal",
      title,
      "proposal-id": input.proposal.proposalId,
      "target-path": input.proposal.targetPath,
      "approval-state": input.proposal.approvalState,
      "can-apply": input.proposal.validation.canApply,
      created: normalizeIso(input.createdAt) ?? input.proposal.createdAt,
      "before-hash": input.proposal.beforeHash,
      "after-hash": input.proposal.afterHash,
      "proposal-hash": input.proposal.proposalHash,
    }),
    `# ${title}`,
    "",
    `Target: ${input.proposal.targetPath}`,
    `Approval: ${input.proposal.approvalState}`,
    `Can apply: ${input.proposal.validation.canApply ? "yes" : "no"}`,
    "",
    "## Review Cards",
    table(
      ["Facet", "Field", "Action", "Owner", "Requires Review"],
      input.proposal.reviewDiffPlan.cards.map((card) => [
        card.facet,
        card.field,
        card.action,
        card.owner,
        card.requiresReview ? "yes" : "no",
      ]),
    ),
    "## Receipts",
    codeBlock("json", JSON.stringify(input.proposal.receipts, null, 2)),
    "## Proposal JSON",
    codeBlock("json", JSON.stringify(input.proposal, null, 2)),
    warningSection(warnings),
  ].join("\n");
  return payload(input.path ?? joinPath(input.folder, `${safeSegment(input.proposal.proposalId)}.md`, "MolBio/Agent Patch Proposals"), body, "text/markdown", "agent-patch-proposal", title, warnings);
}

function payload(path: string, content: string, mediaType: string, kind: string, title: string, warnings: string[]): VaultRecordPayload {
  return {
    path,
    content,
    mediaType,
    kind,
    title,
    checksum: sha256ish(content),
    warnings,
  };
}

function frontmatter(values: Record<string, unknown>): string {
  const lines = ["---"];
  for (const [key, value] of Object.entries(values)) {
    if (value == null || value === "") continue;
    lines.push(`${key}: ${yamlScalar(value)}`);
  }
  lines.push("---", "");
  return lines.join("\n");
}

function table(headers: readonly string[], rows: readonly (readonly unknown[])[]): string {
  const head = `| ${headers.map(escapeCell).join(" | ")} |`;
  const sep = `| ${headers.map(() => "---").join(" | ")} |`;
  const body = rows.map((row) => `| ${row.map(escapeCell).join(" | ")} |`);
  return [head, sep, ...body, ""].join("\n");
}

function warningSection(warnings: readonly string[]): string {
  if (warnings.length === 0) return "";
  return ["## Warnings", "", ...warnings.map((warning) => `- ${warning}`), ""].join("\n");
}

function codeBlock(lang: string, content: string): string {
  const longestBacktickRun = Math.max(
    2,
    ...[...content.matchAll(/`+/g)].map((match) => match[0].length),
  );
  const fence = "`".repeat(longestBacktickRun + 1);
  return [fence + lang, content, fence, ""].join("\n");
}

function yamlScalar(value: unknown): string {
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[${value.map((item) => JSON.stringify(String(item))).join(", ")}]`;
  return JSON.stringify(String(value));
}

function escapeCell(value: unknown): string {
  return String(value ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function joinPath(folder: string | undefined, filename: string, fallbackFolder: string): string {
  return `${(clean(folder) || fallbackFolder).replace(/^\/+|\/+$/g, "")}/${filename}`;
}

function safeSegment(value: string): string {
  return clean(value).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "molbio-record";
}

function stamp(value: string): string {
  return value.replace(/[^0-9A-Za-z]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "run";
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeIso(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function sha256ish(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    h1 ^= text.charCodeAt(i);
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= h1 >>> 16;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}
