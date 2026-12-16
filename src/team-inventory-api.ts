import type { App } from "obsidian";
import { getTeamInventoryRuntime, type TeamInventoryRuntime } from "./team-inventory-runtime";
import { assertTeamInventoryRequestId, TeamInventoryRequestError, type TeamInventoryPrincipal } from "./team-inventory";
import { TeamInventoryAccessError, isTeamInventoryTouched } from "./team-inventory-access";

const ACTIONS = new Set(["status", "list", "submit", "preview", "apply", "decline", "recover", "compare", "resolve", "acknowledge-fork",
  "fork-resolutions", "accepted-snapshot", "issue-principal", "revoke-principal", "enrollment-review", "enrollment-resolve",
  "set-notion-queue", "persistence", "memory", "notion-challenge", "notion", "list-join-requests", "approve-device", "refuse-device",
  "remove-device"]);
/** Actions whose `input` carries their arguments; the rest take none. */
const INPUT_ACTIONS = new Set(["submit", "preview", "apply", "decline", "compare", "resolve", "acknowledge-fork", "issue-principal",
  "revoke-principal", "enrollment-resolve", "set-notion-queue", "persistence", "memory", "notion", "approve-device", "refuse-device", "remove-device"]);
const REQUEST_ID_ACTIONS = new Set(["submit", "preview", "apply", "decline", "resolve", "acknowledge-fork"]);
/** The runtime refuses these for any role but admin; checking first lets the bridge answer 403 rather than 409. */
const ADMIN_ACTIONS = new Set(["issue-principal", "revoke-principal", "enrollment-review", "enrollment-resolve",
  "set-notion-queue", "persistence", "memory", "list-join-requests", "approve-device", "refuse-device", "remove-device"]);

/** The runtime's problem text can name a local path. A caller without an admin team token sees this instead. */
const PROBLEM_SUMMARY = "Team inventory on the team hub needs review on that computer.";
function withoutProblemDetail(runtime: TeamInventoryRuntime, error: unknown): unknown {
  const problem = runtime.status().problem;
  if (!problem || !(error instanceof Error) || !error.message.includes(problem)) return error;
  return new TeamInventoryAccessError(PROBLEM_SUMMARY);
}

/** Turning team inventory off, leaving it, ending a team whose hub is lost and repairing the team file or the hub's
 * settings run only from the Team inventory window on that computer. */
const LOCAL_ONLY_ACTIONS = new Set(["close-team", "leave-team", "closeTeam", "leaveTeam", "restore-marker", "restoreMarker",
  "remove-stale-marker", "removeStaleMarker", "rebind-as-hub", "rebindAsHub", "end-lost-team", "endLostTeam"]);
function localOnly(action: unknown): void {
  if (typeof action === "string" && LOCAL_ONLY_ACTIONS.has(action)) {
    throw new TeamInventoryRequestError("forbidden",
      "Turning team inventory off, leaving it, ending a lost team and repairing the team file are available only in the Team inventory window on that computer.");
  }
}

export type TeamInventoryHttpCode =
  | "TEAM_INVENTORY_BAD_REQUEST"
  | "TEAM_INVENTORY_FORBIDDEN"
  | "TEAM_INVENTORY_REVIEW_REQUIRED"
  | "TEAM_INVENTORY_INTERNAL";

function badRequest(message: string): TeamInventoryRequestError {
  return new TeamInventoryRequestError("bad-request", message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Checks the shape of a parsed `/team-inventory/action` body. Throws a bad-request error. */
export function parseTeamInventoryActionBody(body: unknown): { action: string; input: unknown } {
  if (!isPlainObject(body)) throw badRequest("Expected a JSON object with action and optional input.");
  if (Object.keys(body).some(key => key !== "action" && key !== "input")) throw badRequest("Expected only action and optional input.");
  localOnly(body.action);
  if (typeof body.action !== "string" || !ACTIONS.has(body.action)) throw badRequest("Unknown team inventory action.");
  return { action: body.action, input: body.input };
}

function principalFor(runtime: TeamInventoryRuntime, token: string): { context: object; principal: TeamInventoryPrincipal } {
  let context: object;
  let principal: TeamInventoryPrincipal;
  try {
    context = runtime.bridgeContext(token);
    principal = runtime.principalOf(context);
  } catch (error) {
    throw new TeamInventoryRequestError("forbidden", error instanceof Error ? error.message : "This team token is not recognized or was revoked. Ask a team admin for a new one.");
  }
  return { context, principal };
}

/** Status for a bridge caller. The bridge bearer alone sees no teammate: any valid team token adds the caller's
 * own ID and role, and only an admin token adds the principals list. The dashboard reads the runtime directly. */
async function statusFor(runtime: TeamInventoryRuntime, principal: TeamInventoryPrincipal | undefined) {
  const full = runtime.status();
  const requests = await runtime.requestCounts().catch(() => null);
  const view = {
    mode: full.mode,
    team: full.team ? { name: full.team.name, teamId: full.team.teamId } : null,
    canOperate: full.canOperate,
    problem: full.problem ? PROBLEM_SUMMARY : null,
    counts: { principals: full.principals.length, requests },
  };
  if (!principal) return view;
  const self = { id: principal.id, role: principal.role };
  if (principal.role !== "admin") return { ...view, self };
  return { ...full, ...view, team: full.team, problem: full.problem ?? null, self };
}

/** The bridge bearer grants access to the bridge. A separately issued team
 * credential determines the principal; body actor/role fields are never used. */
export async function teamInventoryApi(app: App, token: string | undefined, action: string, input: unknown = {}) {
  const execute = await prepareTeamInventoryAction(app, token, action, input);
  return execute();
}

/** Authorize before the bridge can replay an action, then retain the authorized runtime context for execution. */
export async function prepareTeamInventoryAction(app: App, token: string | undefined, action: string, input: any = {}) {
  localOnly(action);
  if (!ACTIONS.has(action)) throw badRequest("Unknown team inventory action.");
  if (INPUT_ACTIONS.has(action) && !isPlainObject(input)) throw badRequest(`The ${action} action needs an input object.`);
  if (REQUEST_ID_ACTIONS.has(action)) assertTeamInventoryRequestId(input.requestId);
  // A vault that never used team inventory answers without opening the runtime, which would create its state folder.
  if (action === "status" && !await isTeamInventoryTouched(app)) {
    if (token) throw new TeamInventoryRequestError("forbidden", "This team token is not recognized or was revoked. Ask a team admin for a new one.");
    return async () => ({ mode: "single", team: null, canOperate: false, problem: null, counts: { principals: 0, requests: null } });
  }
  const runtime = await getTeamInventoryRuntime(app);
  if (action === "status") {
    const principal = token ? principalFor(runtime, token).principal : undefined;
    return () => statusFor(runtime, principal);
  }
  if (!token) throw new TeamInventoryRequestError("forbidden", "A personal team token is required for this action.");
  const { context, principal } = principalFor(runtime, token);
  if (ADMIN_ACTIONS.has(action) && principal.role !== "admin") {
    throw new TeamInventoryRequestError("forbidden", "Only a team admin can do this.");
  }
  return async () => {
    try {
      return await runAction(runtime, context, action, input);
    } catch (error) {
      throw principal.role === "admin" ? error : withoutProblemDetail(runtime, error);
    }
  };
}

async function runAction(runtime: TeamInventoryRuntime, context: object, action: string, input: any) {
  switch (action) {
    case "list": return runtime.list(context);
    case "submit": return runtime.submit(context, input);
    case "preview": return runtime.preview(context, input.requestId);
    case "apply": return runtime.apply(context, input.requestId, input.token);
    case "decline": return runtime.decline(context, { requestId: input.requestId, reason: input.reason });
    case "recover": return runtime.recover(context);
    case "compare": return runtime.compare(context, input.path);
    case "resolve": return runtime.resolve(context, input);
    case "acknowledge-fork": return runtime.acknowledgeFork(context, input);
    case "fork-resolutions": return runtime.forkResolutions(context);
    case "accepted-snapshot": return runtime.acceptedSnapshot(context);
    case "issue-principal": return runtime.managePrincipal(context, "issue", input);
    case "revoke-principal": return runtime.managePrincipal(context, "revoke", input);
    case "enrollment-review": return runtime.reviewEnrollment(context);
    case "enrollment-resolve": return runtime.resolveEnrollment(context, input);
    case "set-notion-queue": return runtime.setNotionQueue(context, input.notionQueueUrl);
    case "persistence": return runtime.persistenceAction(context, input.action, input.input);
    case "memory": return runtime.memoryAction(context, input.action, input.input);
    case "notion-challenge": return runtime.hostChallenge(context);
    case "notion": return runtime.notionAction(context, input.action, input.input);
    // Member computers that send requests through the shared vault folder. Asking to join and sending stay local-only.
    case "list-join-requests": return runtime.listJoinRequests(context);
    case "approve-device": return runtime.approveDevice(context, { deviceId: input.deviceId, fingerprint: input.fingerprint });
    case "refuse-device": return runtime.refuseDevice(context, { deviceId: input.deviceId, fingerprint: input.fingerprint });
    case "remove-device": return runtime.removeDevice(context, { deviceId: input.deviceId });
    default: throw badRequest("Unknown team inventory action.");
  }
}

/** A refusal is thrown as a plain Error, or as a subclass that carries its own code (TeamInventoryAccessError).
 * Built-in error types and Node system errors are faults, never decisions a person reviews. */
function isReviewRefusal(error: unknown): error is Error {
  if (!(error instanceof Error)) return false;
  if (error instanceof TypeError || error instanceof RangeError || error instanceof SyntaxError
    || error instanceof ReferenceError || error instanceof EvalError || error instanceof URIError) return false;
  const system = error as { errno?: unknown; syscall?: unknown };
  return typeof system.errno !== "number" && typeof system.syscall !== "string";
}

/** Maps a failed team action to its HTTP answer. An unexpected error's detail goes to the console only. */
export function teamInventoryHttpError(error: unknown): { status: number; code: TeamInventoryHttpCode; message: string } {
  if (error instanceof TeamInventoryRequestError) {
    return error.kind === "bad-request"
      ? { status: 400, code: "TEAM_INVENTORY_BAD_REQUEST", message: error.message }
      : { status: 403, code: "TEAM_INVENTORY_FORBIDDEN", message: error.message };
  }
  if (isReviewRefusal(error)) return { status: 409, code: "TEAM_INVENTORY_REVIEW_REQUIRED", message: error.message };
  console.error("[MolBio] Team inventory action failed unexpectedly.", error);
  return { status: 500, code: "TEAM_INVENTORY_INTERNAL",
    message: "Team inventory hit an unexpected error. The developer console on the team hub has the detail." };
}
