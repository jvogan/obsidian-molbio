/**
 * agent-patch.ts - Pure Agent Draft Mode proposal builders.
 */

import { buildReviewDiffPlan, type ReviewDiffChangeInput, type ReviewDiffPlan } from "./review-diff";
import type { MolBioAuditApprovalState } from "./molbio-audit-ledger";

export const AGENT_PATCH_SCHEMA_VERSION = "molbio.agent-patch.v1";

export type AgentPatchApprovalState = MolBioAuditApprovalState;
export type AgentPatchReceiptAction = "proposed" | "approved" | "rejected" | "applied" | "validation-blocked";

export interface AgentPatchPlanInput {
  proposalId?: string;
  targetPath: string;
  before: unknown;
  after: unknown;
  changes?: readonly ReviewDiffChangeInput[];
  title?: string;
  approvalState?: AgentPatchApprovalState;
  createdAt?: string;
  requestId?: string;
}

export interface AgentPatchValidation {
  ok: boolean;
  requiresReview: boolean;
  approved: boolean;
  canApply: boolean;
  blockers: string[];
  warnings: string[];
}

export interface AgentPatchReceipt {
  receiptId: string;
  proposalId: string;
  targetPath: string;
  action: AgentPatchReceiptAction;
  approvalState: AgentPatchApprovalState;
  createdAt: string;
  requestId?: string;
  beforeHash: string;
  afterHash: string;
  reviewRequired: number;
  validationOk: boolean;
  receiptHash: string;
}

export interface AgentPatchProposal {
  schemaVersion: typeof AGENT_PATCH_SCHEMA_VERSION;
  proposalId: string;
  targetPath: string;
  before: unknown;
  after: unknown;
  changes: ReviewDiffChangeInput[];
  reviewDiffPlan: ReviewDiffPlan;
  validation: AgentPatchValidation;
  approvalState: AgentPatchApprovalState;
  receipts: AgentPatchReceipt[];
  createdAt: string;
  requestId?: string;
  beforeHash: string;
  afterHash: string;
  proposalHash: string;
}

export interface AgentPatchReceiptInput {
  proposal?: AgentPatchProposal;
  proposalId?: string;
  targetPath?: string;
  before?: unknown;
  after?: unknown;
  reviewDiffPlan?: ReviewDiffPlan;
  validation?: AgentPatchValidation;
  approvalState?: AgentPatchApprovalState;
  action?: AgentPatchReceiptAction;
  createdAt?: string;
  requestId?: string;
}

const APPROVAL_STATES: readonly AgentPatchApprovalState[] = ["not-required", "proposed", "approved", "rejected", "applied"];

export function buildAgentPatchPlan(input: AgentPatchPlanInput): AgentPatchProposal {
  if (!input || typeof input !== "object") throw new Error("agent patch input is required");
  const targetPath = cleanRequired(input.targetPath, "targetPath");
  const createdAt = normalizeTimestamp(input.createdAt);
  const requestId = clean(input.requestId);
  const changes = normalizeChanges(input.changes);
  const reviewDiffPlan = buildReviewDiffPlan({
    left: recordOrEmpty(input.before),
    right: recordOrEmpty(input.after),
    changes: changes.length > 0 ? changes : undefined,
    title: clean(input.title) ?? `Agent patch for ${targetPath}`,
  });
  const inferredApprovalState = reviewDiffPlan.summary.reviewRequired > 0 ? "proposed" : "not-required";
  const approvalState = normalizeApprovalState(input.approvalState ?? inferredApprovalState);
  const beforeHash = hashValue(input.before);
  const afterHash = hashValue(input.after);
  const proposalSeed = {
    schemaVersion: AGENT_PATCH_SCHEMA_VERSION,
    targetPath,
    beforeHash,
    afterHash,
    changes,
    reviewDiffPlan,
    approvalState,
    createdAt,
    requestId,
  };
  const proposalId = clean(input.proposalId) ?? `agent-patch-${hashValue(proposalSeed).slice(0, 16)}`;
  const validation = validateAgentPatchProposal({
    proposalId,
    targetPath,
    before: input.before,
    after: input.after,
    changes,
    reviewDiffPlan,
    approvalState,
  });
  const base: Omit<AgentPatchProposal, "receipts" | "proposalHash"> = {
    schemaVersion: AGENT_PATCH_SCHEMA_VERSION,
    proposalId,
    targetPath,
    before: input.before,
    after: input.after,
    changes,
    reviewDiffPlan,
    validation,
    approvalState,
    createdAt,
    requestId,
    beforeHash,
    afterHash,
  };
  const receipt = buildAgentPatchReceipt({ ...base, action: validation.canApply ? receiptActionForApprovalState(approvalState) : "validation-blocked" });
  const withReceipts = { ...base, receipts: [receipt] };
  return { ...withReceipts, proposalHash: hashValue(withReceipts) };
}

export function validateAgentPatchProposal(input: AgentPatchProposal | (Partial<AgentPatchProposal> & Pick<AgentPatchPlanInput, "targetPath" | "before" | "after">)): AgentPatchValidation {
  if (!input || typeof input !== "object") throw new Error("agent patch proposal is required");
  const blockers: string[] = [];
  const warnings: string[] = [];
  const targetPath = clean(input.targetPath);
  if (!targetPath) blockers.push("targetPath is required");
  if (!Object.prototype.hasOwnProperty.call(input, "before")) blockers.push("before is required");
  if (!Object.prototype.hasOwnProperty.call(input, "after")) blockers.push("after is required");

  const reviewDiffPlan = input.reviewDiffPlan ?? buildReviewDiffPlan({
    left: recordOrEmpty(input.before),
    right: recordOrEmpty(input.after),
    changes: normalizeChanges(input.changes),
  });
  const approvalState = normalizeApprovalState(input.approvalState ?? (reviewDiffPlan.summary.reviewRequired > 0 ? "proposed" : "not-required"));
  const requiresReview = reviewDiffPlan.summary.reviewRequired > 0;
  const approved = approvalState === "approved" || approvalState === "applied" || (!requiresReview && approvalState === "not-required");
  if (requiresReview && !approved) blockers.push("review is required before this agent patch can be applied");
  if (reviewDiffPlan.summary.total === 0) warnings.push("agent patch has no material changes");
  return {
    ok: blockers.length === 0,
    requiresReview,
    approved,
    canApply: blockers.length === 0 && approved,
    blockers,
    warnings: [...reviewDiffPlan.warnings, ...warnings],
  };
}

export function buildAgentPatchReceipt(input: AgentPatchReceiptInput): AgentPatchReceipt {
  if (!input || typeof input !== "object") throw new Error("agent patch receipt input is required");
  const proposal = input.proposal;
  const proposalId = clean(input.proposalId) ?? proposal?.proposalId;
  if (!proposalId) throw new Error("proposalId is required");
  const targetPath = clean(input.targetPath) ?? proposal?.targetPath;
  if (!targetPath) throw new Error("targetPath is required");
  const before = Object.prototype.hasOwnProperty.call(input, "before") ? input.before : proposal?.before;
  const after = Object.prototype.hasOwnProperty.call(input, "after") ? input.after : proposal?.after;
  const reviewDiffPlan = input.reviewDiffPlan ?? proposal?.reviewDiffPlan;
  const approvalState = normalizeApprovalState(input.approvalState ?? proposal?.approvalState ?? "proposed");
  const validation = input.validation ?? proposal?.validation ?? validateAgentPatchProposal({
    proposalId,
    targetPath,
    before,
    after,
    reviewDiffPlan,
    approvalState,
  });
  const action = input.action ?? (validation.canApply ? receiptActionForApprovalState(approvalState) : "validation-blocked");
  const createdAt = normalizeTimestamp(input.createdAt ?? proposal?.createdAt);
  const requestId = clean(input.requestId) ?? proposal?.requestId;
  const beforeHash = hashValue(before);
  const afterHash = hashValue(after);
  const reviewRequired = reviewDiffPlan?.summary.reviewRequired ?? (validation.requiresReview ? 1 : 0);
  const seed = {
    proposalId,
    targetPath,
    action,
    approvalState,
    createdAt,
    requestId,
    beforeHash,
    afterHash,
    reviewRequired,
    validationOk: validation.ok,
  };
  const receiptId = `agent-patch-receipt-${hashValue(seed).slice(0, 16)}`;
  const withoutHash = { receiptId, ...seed };
  return { ...withoutHash, receiptHash: hashValue(withoutHash) };
}

function normalizeChanges(value: readonly ReviewDiffChangeInput[] | undefined): ReviewDiffChangeInput[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("changes must be an array");
  return value.map((change, index) => {
    if (!change || typeof change !== "object") throw new Error(`changes[${index}] must be an object`);
    return { ...change };
  });
}

function recordOrEmpty(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function receiptActionForApprovalState(value: AgentPatchApprovalState): AgentPatchReceiptAction {
  if (value === "approved") return "approved";
  if (value === "rejected") return "rejected";
  if (value === "applied") return "applied";
  return "proposed";
}

function normalizeApprovalState(value: unknown): AgentPatchApprovalState {
  if (typeof value === "string" && APPROVAL_STATES.includes(value as AgentPatchApprovalState)) return value as AgentPatchApprovalState;
  throw new Error(`agent patch approvalState "${String(value)}" is not one of ${APPROVAL_STATES.join(", ")}`);
}

function normalizeTimestamp(value: unknown): string {
  if (value === undefined) return "1970-01-01T00:00:00.000Z";
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) throw new Error(`agent patch createdAt "${String(value)}" is not a valid date/time`);
  return new Date(value).toISOString();
}

function hashValue(value: unknown): string {
  return fnv1a64(canonicalJson(value));
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) defineOwn(out, key, sortJson(v));
    }
    return out;
  }
  return value;
}

function defineOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

function fnv1a64(value: string): string {
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < value.length; i++) {
    h ^= BigInt(value.charCodeAt(i));
    h = BigInt.asUintN(64, h * 0x100000001b3n);
  }
  return h.toString(16).padStart(16, "0");
}

function clean(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function cleanRequired(value: unknown, label: string): string {
  const cleaned = clean(value);
  if (!cleaned) throw new Error(`agent patch ${label} is required`);
  return cleaned;
}
