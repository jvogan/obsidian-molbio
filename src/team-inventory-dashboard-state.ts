/** Pure validation and reconciliation for machine-local dashboard work. */
import type {
  TeamInventoryDashboardDraft,
  TeamInventoryDashboardForkReview,
  TeamInventoryDashboardSavedState,
} from "./team-inventory-dashboard";

const copy = <T>(value: T): T => structuredClone(value);

export function sameTeamInventoryDashboardValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object" || Array.isArray(left) !== Array.isArray(right)) return false;
  const a = Object.keys(left).filter(key => (left as Record<string, unknown>)[key] !== undefined).sort();
  const b = Object.keys(right).filter(key => (right as Record<string, unknown>)[key] !== undefined).sort();
  return a.length === b.length && a.every((key, i) => key === b[i]
    && sameTeamInventoryDashboardValue((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]));
}

function matchingRetirement(draft: TeamInventoryDashboardDraft): boolean {
  const record = draft.retirement?.record;
  return !!record?.request && record.request.requestId === draft.requestId
    && sameTeamInventoryDashboardValue(record.request.command, draft.command);
}

/** Validate untrusted local JSON and return detached, normalized state. */
export function normalizeTeamInventoryDashboardSavedState(value: unknown): TeamInventoryDashboardSavedState {
  const state = value as Partial<TeamInventoryDashboardSavedState> | null;
  if (!state || !Array.isArray(state.drafts) || !Array.isArray(state.reviews)) {
    throw new Error("Inventory draft storage is unreadable. Preserve it before starting another request.");
  }
  const seen = new Set<string>();
  const drafts: TeamInventoryDashboardDraft[] = [];
  for (const candidate of state.drafts) {
    const draft = candidate as TeamInventoryDashboardDraft, command = draft?.command;
    if (!draft || typeof draft.requestId !== "string" || !draft.requestId || typeof draft.sealed !== "boolean"
      || !command || !["use", "restock", "edit", "register", "adopt", "revert"].includes(command.kind)
      || typeof command.reason !== "string"
      || (command.kind === "register" ? !command.item || typeof command.item.path !== "string" : typeof command.path !== "string")
      || (command.kind === "use" || command.kind === "restock") && typeof command.amountDelta !== "string"
      || command.kind === "edit" && (!command.patch || typeof command.patch !== "object")
      || seen.has(draft.requestId) || !["editing", "submitted", "uncertain", "queued", "retired"].includes(draft.state)
      || draft.state !== "editing" && !draft.sealed
      || draft.state === "queued" && draft.queueConfirmation?.requestId !== draft.requestId
      || draft.state === "retired" && (!draft.retirement?.reason?.trim() || !matchingRetirement(draft)
        || !["failed", "conflict"].includes(draft.retirement.record.status) || draft.retirement.record.executing)) {
      throw new Error("Saved inventory drafts need unique request IDs and an unchanged submitted command.");
    }
    seen.add(draft.requestId);
    const normalized = copy(draft);
    // A crash can occur after the pre-dispatch save and before the response
    // save. That sealed ID must be reconciled even if its saved label was editing.
    if (normalized.sealed && normalized.state === "editing") normalized.state = "uncertain";
    drafts.push(normalized);
  }
  const reviews: TeamInventoryDashboardForkReview[] = [];
  for (const candidate of state.reviews) {
    const review = candidate as TeamInventoryDashboardForkReview;
    if (!review || typeof review.requestId !== "string" || !review.requestId || seen.has(review.requestId)
      || !review.input || typeof review.input.path !== "string" || typeof review.input.reason !== "string"
      || typeof review.input.reviewedRevision !== "string" || !Array.isArray(review.input.operationIds)
      || !review.input.operationIds.every(id => typeof id === "string")
      || !["pending", "uncertain", "acknowledged"].includes(review.state)
      || review.state === "acknowledged" && (!review.resolution || review.resolution.requestId !== review.requestId)) {
      throw new Error("Saved fork reviews need their original request ID and reviewed branch set.");
    }
    seen.add(review.requestId);
    reviews.push(copy(review));
  }
  return { drafts, reviews };
}

export function parseTeamInventoryDashboardStateFile(source: string): TeamInventoryDashboardSavedState {
  let saved: { version?: unknown; drafts?: unknown; reviews?: unknown } | null;
  try { saved = JSON.parse(source); }
  catch { throw new Error("Inventory draft storage is unreadable. Preserve it before starting another request."); }
  if (!saved || typeof saved !== "object" || (saved.version !== 1 && saved.version !== 2) || !Array.isArray(saved.drafts)
    || saved.version === 2 && !Array.isArray(saved.reviews)) {
    throw new Error("Inventory draft storage is unreadable. Preserve it before starting another request.");
  }
  return normalizeTeamInventoryDashboardSavedState({ drafts: saved.drafts, reviews: saved.version === 1 ? [] : saved.reviews });
}

/**
 * Combine two independently saved dashboard states. Identical duplicate IDs are
 * idempotent; a different body or lifecycle under the same ID is surfaced before
 * either file is replaced, because choosing one would silently discard work.
 */
export function mergeTeamInventoryDashboardSavedStates(
  first: TeamInventoryDashboardSavedState,
  second: TeamInventoryDashboardSavedState,
): TeamInventoryDashboardSavedState {
  const left = normalizeTeamInventoryDashboardSavedState(first);
  const right = normalizeTeamInventoryDashboardSavedState(second);
  const drafts = [...left.drafts], reviews = [...left.reviews];
  const entries = new Map<string, { kind: "draft" | "review"; value: unknown }>();
  for (const draft of drafts) entries.set(draft.requestId, { kind: "draft", value: draft });
  for (const review of reviews) entries.set(review.requestId, { kind: "review", value: review });
  const add = (kind: "draft" | "review", value: TeamInventoryDashboardDraft | TeamInventoryDashboardForkReview) => {
    const prior = entries.get(value.requestId);
    if (prior) {
      if (prior.kind === kind && sameTeamInventoryDashboardValue(prior.value, value)) return;
      throw new Error("The old and new vault locations contain different saved inventory work with the same request ID. Preserve both files and resolve that ID before reconnecting.");
    }
    entries.set(value.requestId, { kind, value });
    if (kind === "draft") drafts.push(copy(value as TeamInventoryDashboardDraft));
    else reviews.push(copy(value as TeamInventoryDashboardForkReview));
  };
  for (const draft of right.drafts) add("draft", draft);
  for (const review of right.reviews) add("review", review);
  return { drafts, reviews };
}
