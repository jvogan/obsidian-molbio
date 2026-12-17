/**
 * sanger-confirmation-board.ts - Pure confirmation board aggregation.
 *
 * Existing AB1 parsing/alignment stays in `src/plasmid/*`. This module turns
 * trace facts into a review board that can be shown in Obsidian and mirrored
 * to Notion without depending on either runtime.
 */

import { escapeDelimitedField, neutralizeSpreadsheetFormula } from "./plasmid/feature-table-csv";
import type { SangerTraceParticipation } from "./plasmid/sanger-source-revision";

interface SangerBoardScope {
  reviewNote?: string;
  blockId?: string;
  reviewedSpan?: { start: number; end: number };
  reviewedSpanLabel?: string;
  participation?: SangerTraceParticipation;
}

export type SangerConfirmationStatus = "pass" | "warn" | "fail" | "unreviewed";

export interface SangerTraceFact extends SangerBoardScope {
  tracePath: string;
  sampleName?: string;
  referencePath?: string;
  referenceName?: string;
  constructPath?: string;
  meanQuality?: number;
  alignedIdentity?: number;
  coverage?: number;
  status?: string;
  warnings?: readonly string[];
  reviewedAt?: string;
  reviewer?: string;
}

export interface SangerConfirmationRow extends SangerBoardScope {
  key: string;
  tracePath: string;
  sampleName: string;
  reference: string;
  referencePath?: string;
  constructPath?: string;
  status: SangerConfirmationStatus;
  meanQuality?: number;
  alignedIdentity?: number;
  coverage?: number;
  warnings: string[];
  reviewedAt?: string;
  reviewer?: string;
  notionRow: SangerConfirmationNotionRow;
}

export interface SangerConfirmationGroup {
  reference: string;
  referencePath?: string;
  rows: SangerConfirmationRow[];
  summary: Record<SangerConfirmationStatus, number>;
}

export interface SangerConfirmationBoardInput {
  traces: readonly SangerTraceFact[];
  identityPassThreshold?: number;
  coveragePassThreshold?: number;
  meanQualityWarnThreshold?: number;
}

export interface SangerConfirmationBoard {
  rows: SangerConfirmationRow[];
  groups: SangerConfirmationGroup[];
  summary: Record<SangerConfirmationStatus, number> & { total: number };
  notionRows: SangerConfirmationNotionRow[];
  warnings: string[];
}

export interface SangerConfirmationNotionRow extends SangerBoardScope {
  molbioId: string;
  tracePath: string;
  sampleName: string;
  reference: string;
  referencePath?: string;
  constructPath?: string;
  status: SangerConfirmationStatus;
  meanQuality?: number;
  alignedIdentity?: number;
  coverage?: number;
  warningCount: number;
  reviewedAt?: string;
  reviewer?: string;
}

export function sangerFactKey(fact: SangerTraceFact): string {
  const reference = clean(fact.referencePath) || clean(fact.constructPath) || clean(fact.referenceName) || "Unlinked reference";
  const pair = clean(fact.tracePath) + "::" + reference;
  const span = fact.reviewedSpan;
  return span || fact.blockId ? JSON.stringify([pair, span?.start, span?.end, fact.reviewNote, fact.blockId]) : pair;
}

export function buildSangerConfirmationBoard(input: SangerConfirmationBoardInput): SangerConfirmationBoard {
  if (!input || typeof input !== "object") throw new Error("confirmation board input is required");
  if (!Array.isArray(input.traces)) throw new Error("traces must be an array");
  const warnings: string[] = [];
  const thresholds = {
    identity: finiteNumber(input.identityPassThreshold) ?? 99,
    coverage: finiteNumber(input.coveragePassThreshold) ?? 80,
    meanQuality: finiteNumber(input.meanQualityWarnThreshold) ?? 20,
  };
  const rows: SangerConfirmationRow[] = [];

  for (const trace of input.traces as readonly SangerTraceFact[]) {
    const tracePath = clean(trace.tracePath);
    if (!tracePath) {
      warnings.push("Skipped trace with no tracePath.");
      continue;
    }
    const status = inferStatus(trace, thresholds);
    const sampleName = clean(trace.sampleName) || basenameNoExt(tracePath);
    const referencePath = clean(trace.referencePath) || clean(trace.constructPath) || undefined;
    const reference = (referencePath ?? clean(trace.referenceName)) || "Unlinked reference";
    const row: SangerConfirmationRow = {
      key: sangerFactKey(trace),
      reviewNote: trace.reviewNote, blockId: trace.blockId,
      tracePath,
      reviewedSpan: trace.reviewedSpan,
      reviewedSpanLabel: clean(trace.reviewedSpanLabel) || (trace.reviewedSpan
        ? `${trace.reviewedSpan.start}..${trace.reviewedSpan.end}` : undefined),
      participation: trace.participation,
      sampleName,
      reference,
      referencePath,
      constructPath: clean(trace.constructPath) || referencePath,
      status,
      meanQuality: finiteNumber(trace.meanQuality),
      alignedIdentity: finiteNumber(trace.alignedIdentity),
      coverage: finiteNumber(trace.coverage),
      warnings: [...new Set([...(trace.warnings ?? []).map((w: string) => clean(w)).filter(Boolean),
        ...(trace.participation === "outside-span" ? ["No independent measured calls inside the reviewed span."] : [])])],
      reviewedAt: normalizeIso(trace.reviewedAt),
      reviewer: clean(trace.reviewer) || undefined,
      notionRow: undefined as unknown as SangerConfirmationNotionRow,
    };
    row.notionRow = toNotionRow(row);
    rows.push(row);
  }

  rows.sort((a, b) => a.reference.localeCompare(b.reference) || a.sampleName.localeCompare(b.sampleName) || a.tracePath.localeCompare(b.tracePath));
  const groupMap = new Map<string, SangerConfirmationGroup>();
  for (const row of rows) {
    const key = row.referencePath ?? row.reference;
    const existing = groupMap.get(key);
    const group = existing ?? {
      reference: row.reference,
      referencePath: row.referencePath,
      rows: [],
      summary: emptyStatusCounts(),
    };
    group.rows.push(row);
    group.summary[row.status]++;
    groupMap.set(key, group);
  }

  const summary = { ...emptyStatusCounts(), total: rows.length };
  for (const row of rows) summary[row.status]++;

  return {
    rows,
    groups: [...groupMap.values()],
    summary,
    notionRows: rows.map((row) => row.notionRow),
    warnings,
  };
}

function inferStatus(
  trace: SangerTraceFact,
  thresholds: { identity: number; coverage: number; meanQuality: number },
): SangerConfirmationStatus {
  const explicit = clean(trace.status);
  if (explicit === "warn" || explicit === "fail" || explicit === "unreviewed") return explicit;
  const identity = finiteNumber(trace.alignedIdentity);
  const coverage = finiteNumber(trace.coverage);
  const meanQuality = finiteNumber(trace.meanQuality);
  if (trace.warnings?.length || (trace.participation && trace.participation !== "evidence")) return "warn";
  if (identity == null || coverage == null) {
    return (meanQuality != null && meanQuality < thresholds.meanQuality) || (identity != null && identity < thresholds.identity)
      || (coverage != null && coverage < thresholds.coverage) ? "warn" : "unreviewed";
  }
  if (identity < 0 || identity > 100 || coverage < 0 || coverage > 100) return "warn";
  if (explicit === "pass") return "pass";
  if ((identity != null && identity < thresholds.identity - 2) || (coverage != null && coverage < thresholds.coverage - 20)) return "fail";
  if ((identity != null && identity < thresholds.identity) || (coverage != null && coverage < thresholds.coverage) || (meanQuality != null && meanQuality < thresholds.meanQuality)) return "warn";
  return "pass";
}

function toNotionRow(row: SangerConfirmationRow): SangerConfirmationNotionRow {
  return {
    molbioId: `sanger:${stableKey(row.key)}`,
    tracePath: row.tracePath,
    reviewNote: row.reviewNote, blockId: row.blockId,
    reviewedSpan: row.reviewedSpan,
    reviewedSpanLabel: row.reviewedSpanLabel,
    participation: row.participation,
    sampleName: row.sampleName,
    reference: row.reference,
    referencePath: row.referencePath,
    constructPath: row.constructPath,
    status: row.status,
    meanQuality: row.meanQuality,
    alignedIdentity: row.alignedIdentity,
    coverage: row.coverage,
    warningCount: row.warnings.length,
    reviewedAt: row.reviewedAt,
    reviewer: row.reviewer,
  };
}

export function sangerConfirmationBoardCsv(board: SangerConfirmationBoard): string {
  return [
    ["Sample", "Trace", "Reference", "Status", "Reviewed span", "Participation", "Identity", "Coverage", "Mean Q", "Warnings"],
    ...board.rows.map(row => [row.sampleName, row.tracePath, row.reference, row.status, row.reviewedSpanLabel,
      row.participation, row.alignedIdentity, row.coverage, row.meanQuality, row.warnings.join("; ")]),
  ].map(row => row.map(cell => escapeDelimitedField(neutralizeSpreadsheetFormula(String(cell ?? "")), ",")).join(",")).join("\r\n");
}

function emptyStatusCounts(): Record<SangerConfirmationStatus, number> {
  return { pass: 0, warn: 0, fail: 0, unreviewed: 0 };
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizeIso(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function basenameNoExt(path: string): string {
  const base = path.split(/[\\/]/).pop() ?? path;
  return base.replace(/\.[^.]+$/, "") || base;
}

function stableKey(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
