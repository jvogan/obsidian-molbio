/**
 * review-diff.ts - Human-reviewable diff cards for provenance and sync changes.
 */

export type ReviewDiffFacet = "metadata" | "feature" | "sequence-hash" | "operation-report" | "inventory" | "notion";
export type ReviewDiffOwner = "molbio" | "notion" | "shared";
export type ReviewDiffAction = "create" | "update" | "delete" | "conflict" | "unchanged";

export interface ReviewDiffChangeInput {
  facet: ReviewDiffFacet;
  field: string;
  before?: unknown;
  after?: unknown;
  owner?: ReviewDiffOwner;
  source?: string;
}

export interface ReviewDiffPlanInput {
  left?: Record<string, unknown>;
  right?: Record<string, unknown>;
  changes?: readonly ReviewDiffChangeInput[];
  ownership?: Record<string, ReviewDiffOwner>;
  title?: string;
}

export interface ReviewDiffCard {
  id: string;
  facet: ReviewDiffFacet;
  field: string;
  action: ReviewDiffAction;
  owner: ReviewDiffOwner;
  beforeHash?: string;
  afterHash?: string;
  beforePreview?: string;
  afterPreview?: string;
  requiresReview: boolean;
  source?: string;
}

export interface ReviewDiffPlan {
  title: string;
  cards: ReviewDiffCard[];
  summary: Record<ReviewDiffAction, number> & { reviewRequired: number; total: number };
  warnings: string[];
}

export function buildReviewDiffPlan(input: ReviewDiffPlanInput): ReviewDiffPlan {
  if (!input || typeof input !== "object") throw new Error("review diff input is required");
  const explicit = Array.isArray(input.changes) ? [...input.changes] : [];
  const changes = explicit.length > 0 ? explicit : shallowChanges(input.left ?? {}, input.right ?? {}, input.ownership ?? {});
  const cards = changes
    .map((change) => toCard(change, input.ownership ?? {}))
    .filter((card) => card.action !== "unchanged")
    .sort((a, b) => facetOrder(a.facet) - facetOrder(b.facet) || a.field.localeCompare(b.field));

  const summary = { create: 0, update: 0, delete: 0, conflict: 0, unchanged: 0, reviewRequired: 0, total: cards.length };
  for (const card of cards) {
    summary[card.action]++;
    if (card.requiresReview) summary.reviewRequired++;
  }
  return {
    title: clean(input.title) || "MolBio review diff",
    cards,
    summary,
    warnings: cards.some((card) => card.owner === "shared" && card.action === "update")
      ? ["Shared-field updates require explicit review before apply."]
      : [],
  };
}

function shallowChanges(left: Record<string, unknown>, right: Record<string, unknown>, ownership: Record<string, ReviewDiffOwner>): ReviewDiffChangeInput[] {
  const fields = new Set([...Object.keys(left), ...Object.keys(right)]);
  const out: ReviewDiffChangeInput[] = [];
  for (const field of fields) {
    const before = left[field];
    const after = right[field];
    if (stableJson(before) === stableJson(after)) continue;
    out.push({
      facet: inferFacet(field),
      field,
      before,
      after,
      owner: ownership[field],
    });
  }
  return out;
}

function toCard(change: ReviewDiffChangeInput, ownership: Record<string, ReviewDiffOwner>): ReviewDiffCard {
  const beforeMissing = change.before === undefined || change.before === null;
  const afterMissing = change.after === undefined || change.after === null;
  const action: ReviewDiffAction = beforeMissing && !afterMissing
    ? "create"
    : !beforeMissing && afterMissing
      ? "delete"
      : stableJson(change.before) === stableJson(change.after)
        ? "unchanged"
        : (change.owner === "shared" || ownership[change.field] === "shared")
          ? "conflict"
          : "update";
  const owner = change.owner ?? ownership[change.field] ?? inferOwner(change.field, change.facet);
  return {
    id: `${change.facet}:${change.field}`,
    facet: change.facet,
    field: change.field,
    action,
    owner,
    beforeHash: beforeMissing ? undefined : hashString(stableJson(change.before)),
    afterHash: afterMissing ? undefined : hashString(stableJson(change.after)),
    beforePreview: preview(change.before),
    afterPreview: preview(change.after),
    requiresReview: owner === "shared" || action === "conflict" || change.facet === "sequence-hash" || change.facet === "feature",
    source: clean(change.source) || undefined,
  };
}

function inferFacet(field: string): ReviewDiffFacet {
  const cleanField = field.toLowerCase();
  if (cleanField.includes("feature")) return "feature";
  if (cleanField.includes("sequence") || cleanField.includes("hash") || cleanField.includes("topology")) return "sequence-hash";
  if (cleanField.includes("operation") || cleanField.includes("report") || cleanField.includes("artifact")) return "operation-report";
  if (cleanField.includes("inventory") || cleanField.includes("stock") || cleanField.includes("freezer") || cleanField.includes("barcode")) return "inventory";
  if (cleanField.includes("notion") || cleanField.includes("assignee") || cleanField.includes("due") || cleanField.includes("review")) return "notion";
  return "metadata";
}

function inferOwner(field: string, facet: ReviewDiffFacet): ReviewDiffOwner {
  const cleanField = field.toLowerCase();
  if (facet === "feature" || facet === "sequence-hash" || facet === "operation-report") return "molbio";
  if (cleanField.includes("assignee") || cleanField.includes("due") || cleanField.includes("order") || cleanField.includes("reviewstatus")) return "notion";
  if (facet === "notion") return "notion";
  return "shared";
}

function facetOrder(facet: ReviewDiffFacet): number {
  return ["sequence-hash", "feature", "operation-report", "inventory", "notion", "metadata"].indexOf(facet);
}

function preview(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = typeof value === "string" ? value : stableJson(value);
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

function stableJson(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) Object.defineProperty(out, key, { value: sortJson(v), writable: true, enumerable: true, configurable: true });
    }
    return out;
  }
  return value;
}

function hashString(value: string): string {
  let h = 2166136261;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
