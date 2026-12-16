/** One configured authority process; this queue is not a distributed file lock. */
import { computeVaultRevision, normalizeVaultRevision, type VaultRevision } from "./vault-revision";
import { normalizeInventoryIdentity, parseInventoryItemMarkdown, type InventoryItem, type InventoryItemMutationPatch } from "./notebook-inventory";
import { teamInventoryCanonical, type TeamInventoryStore } from "./team-inventory-store";
import { canonicalInventoryStockList } from "./notebook-inventory-import";
import { inventoryReason } from "./inventory-reason";
import { asError } from "./util/safe-error";

export const INTERRUPTED_APPLY = "Applying this request was interrupted, so it was not recorded as applied. If the status box names its stock note, compare it on the Review tab.";
export const TEAM_INVENTORY_OTHER_HUB = "This team hub's record is missing an answer it signed. Another computer may be running as the hub, or this record came from an older copy.";
/** A transient file error from Node: the file cannot be read now, so the request waits.
 * The plugin's own errors carry other codes (REVISION_CONFLICT, INVENTORY_OUTPUT_CONFLICT) and are recorded as before. */
export const unreadableNow = (error: unknown): boolean => /^E(IO|TIMEDOUT|DEADLK|BUSY|AGAIN|CANCELED|PERM|STALE|NOTCONN)$/.test(String((error as { code?: unknown })?.code ?? ""));

export interface TeamInventoryPrincipal { id: string; displayName: string; role: "requester" | "operator" | "admin" }
export interface TeamInventorySecurity {
  /** Must verify machine-local credentials/device proof outside the synced vault. */
  assertAuthority(): Promise<{ authorityId: string; deviceId: string }>;
  /** Trusted transport/session context, never an actor field from request JSON. */
  authenticate(context: unknown): Promise<TeamInventoryPrincipal>;
}
/** Host wiring can reuse this at every canonical stock-write entry point. */
export async function assertTeamInventoryAuthority(security: TeamInventorySecurity): Promise<{ authorityId: string; deviceId: string }> {
  const authority = await security.assertAuthority();
  if (!authority.authorityId || !authority.deviceId) throw new Error("Machine-local inventory authority proof is required.");
  return authority;
}
export type TeamInventoryCommand =
  | { kind: "use"; path: string; amountDelta: string; reason: string }
  | { kind: "restock"; path: string; amountDelta: string; reason: string }
  | { kind: "edit"; path: string; patch: InventoryItemMutationPatch; reviewedRevision: VaultRevision; reason: string; correctsRequestId?: string }
  | { kind: "register"; item: InventoryItem; reason: string }
  | { kind: "adopt"; path: string; reviewedRevision: VaultRevision; reason: string; previousPath?: string }
  | { kind: "revert"; path: string; reviewedRevision: VaultRevision | null; backupRevision: VaultRevision; reason: string };
export type TeamInventoryStatus = "pending" | "accepted" | "conflict" | "failed" | "declined";
export interface TeamInventoryRequest {
  requestId: string; principal: TeamInventoryPrincipal; command: TeamInventoryCommand; submittedAt: string; fingerprint: VaultRevision;
  /**
   * The accepted stock bytes a shared-folder member saw when it signed a use/restock.
   * This remains separate from command.path so a later, reviewed move can follow the
   * same stock ID without allowing a replacement at the old path to inherit the request.
   */
  basedOn?: { path: string; revision: VaultRevision };
}
export interface TeamInventoryPlan {
  operationId: string; path: string; itemId: string; before: string | null; beforeRevision: VaultRevision | null;
  /** Persisted executor recipe; no live objects or credentials. */
  data: unknown; summary: string;
  beforeArtifacts?: Array<{ path: string; source: string | null; write?: boolean }>;
}
export interface TeamInventoryArtifact { path: string; source: string; revision: VaultRevision; beforeSource: string | null }
export interface TeamInventoryEffect { path: string; source: string; revision: VaultRevision; details?: unknown; artifacts?: TeamInventoryArtifact[] }
export interface TeamInventoryExecutor {
  read(path: string): Promise<string | null>;
  invalidate?(path:string):void;
  readArtifact?(path: string): Promise<string | null>;
  restoreArtifact?(path: string, reviewedRevision: VaultRevision | null, source: string): Promise<void>;
  reviewArtifact?(path: string, revision: VaultRevision | null): Promise<void>;
  /** Whether a construct note lists the same stocks as its recorded version. False for any other recorded file. */
  sameStockList?(path: string, current: string, recorded: string): boolean;
  findById?(itemId: string): Promise<Array<{ path: string; source: string }>>;
  listInventory?(): Promise<Array<{ path: string; itemId: string; source: string }>>;
  linkedPlasmids?(stocks: Array<{ path: string; itemId: string }>, cached?: boolean): Promise<Array<{path:string;source:string}>>;
  validateFork?(path: string, operationIds: string[], reviewedRevision: VaultRevision): Promise<void>;
  prepare(request: TeamInventoryRequest, before: string | null, restoreSource?: string): Promise<TeamInventoryPlan>;
  /** Must enforce CAS, current stock claims and journal contracts using production engines. */
  execute(plan: TeamInventoryPlan): Promise<TeamInventoryEffect>;
  /** Persist the ownership witness for an already accepted move. Safe to retry after interruption. */
  reconcileMovedOwner?(plan: TeamInventoryPlan): Promise<void>;
  /** Observation/reconciliation only. Never call execute again to guess at an uncertain result. */
  inspect(plan: TeamInventoryPlan): Promise<{ state: "accepted"; effect: TeamInventoryEffect } | { state: "not-applied" | "uncertain"; detail: string }>;
}
export interface TeamInventoryReceipt {
  requestId: string; operationId: string; authorityId: string; deviceId: string;
  principal: TeamInventoryPrincipal; appliedBy: TeamInventoryPrincipal; acceptedAt: string;
  path: string; beforeRevision: VaultRevision | null; afterRevision: VaultRevision;
  itemId: string; previousPath?: string;
  artifacts?: Array<{ path: string; beforeRevision: VaultRevision | null; afterRevision: VaultRevision }>;
  reason: string; correctsRequestId?: string; details?: unknown;
}
/** Why the team hub said no, and who said it when. */
export interface TeamInventoryDecline { reason: string; principal: TeamInventoryPrincipal; declinedAt: string }
export interface TeamInventoryRecord {
  request: TeamInventoryRequest; status: TeamInventoryStatus; plan?: TeamInventoryPlan; executing?: boolean;
  receipt?: TeamInventoryReceipt; error?: string; blocked?: string; declined?: TeamInventoryDecline;
}
export interface TeamInventoryAcceptedHead {
  path: string; itemId: string; revision: VaultRevision; operationId: string;
  source: string; receipt: TeamInventoryReceipt;
}
export interface TeamInventoryAcceptedSnapshot { ledgerRevision: VaultRevision; heads: TeamInventoryAcceptedHead[]; artifactHeads: Array<{ path: string; revision: VaultRevision; stockList?: string }> }
export interface TeamInventoryForkResolution {
  requestId: string; path: string; operationIds: string[]; reviewedRevision: VaultRevision;
  reason: string; correctionRequestId?: string; principal: TeamInventoryPrincipal;
  authorityId: string; deviceId: string; reviewedAt: string;
}
type Event = { type: "submitted"; request: TeamInventoryRequest }
  | { type: "bound"; requestId: string; basedOn: NonNullable<TeamInventoryRequest["basedOn"]> }
  | { type: "intent"; requestId: string; plan: TeamInventoryPlan; appliedBy: TeamInventoryPrincipal; authority: { authorityId: string; deviceId: string } }
  | { type: "accepted"; requestId: string; receipt: TeamInventoryReceipt; ownershipPending?: true }
  | { type: "ownership-reconciled"; requestId: string }
  | { type: "conflict" | "failed"; requestId: string; error: string; reviewArtifacts?: Array<{ path: string; revision: VaultRevision }> }
  | { type: "blocked"; requestId: string; error: string }
  | { type: "declined"; requestId: string; reason: string; principal: TeamInventoryPrincipal; authority: { authorityId: string; deviceId: string }; time: string }
  | { type: "team-closed"; reason: string; principal: TeamInventoryPrincipal; authority: { authorityId: string; deviceId: string }; time: string }
  | { type: "fork-reviewed"; resolution: TeamInventoryForkResolution }
  | { type: "artifact-adopted"; requestId: string; path: string; revision: VaultRevision | null; previousRevision: VaultRevision; principal: TeamInventoryPrincipal; reason: string; authority: { authorityId: string; deviceId: string }; time: string };
export type TeamInventoryRequestErrorKind = "bad-request" | "forbidden";
/** A refusal whose class is decided where it is thrown, so the bridge never reads message text to pick a status. */
export class TeamInventoryRequestError extends Error {
  constructor(readonly kind: TeamInventoryRequestErrorKind, message: string) {
    super(message);
  }
}
export const TEAM_INVENTORY_REQUEST_ID_MAX_LENGTH = 200;
export const TEAM_INVENTORY_DECLINE_REASON_MAX_LENGTH = 300;
/** A request ID is the ledger key: `777` and `"777"` must never name two requests. */
export function assertTeamInventoryRequestId(value: unknown): asserts value is string {
  if (typeof value !== "string" || !value || value.startsWith(PLASMID_ENROLL) || value.length > TEAM_INVENTORY_REQUEST_ID_MAX_LENGTH || /[\x00-\x1f]/.test(value)) {
    throw new TeamInventoryRequestError("bad-request",
      `A request ID must be a non-empty string of at most ${TEAM_INVENTORY_REQUEST_ID_MAX_LENGTH} characters without control characters.`);
  }
}
/** A closed team or a reused request ID permanently blocks this request. */
export class TeamInventoryFinalRefusal extends Error {}
export class TeamInventoryBlockedError extends Error {}
class TeamInventoryEffectConflict extends Error {}
const queues = new WeakMap<object, Promise<unknown>>();
function serialize<T>(identity: object, operation: () => Promise<T>): Promise<T> {
  const next = (queues.get(identity) ?? Promise.resolve()).catch(() => {}).then(operation);
  queues.set(identity, next);
  return next;
}
function pathOf(command: TeamInventoryCommand): string { return command.kind === "register" ? command.item.path : command.path; }
function reason(error: unknown): string { return error instanceof Error ? error.message : String(error); }
/** Legacy shared-folder requests used this trusted principal/request-ID pair but did not persist their signed basedOn field. */
function isVaultMemberRequest(request: TeamInventoryRequest): boolean {
  const prefix = "member-device:", id = request.principal.id;
  if (!id.startsWith(prefix)) return false;
  const deviceId = id.slice(prefix.length);
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(deviceId)
    && request.requestId.startsWith(`vreq-${deviceId.slice(0, 8)}-`);
}

interface LedgerState {
  events: unknown[];
  records: Map<string, TeamInventoryRecord>;
  heads: Map<string, VaultRevision>;
  artifactHeads: Map<string, VaultRevision>;
  unreviewed: Set<string>;
  appliedBy: Map<string, TeamInventoryPrincipal>;
  executionAuthority: Map<string, { authorityId: string; deviceId: string }>;
  forkResolutions: TeamInventoryForkResolution[];
  artifactReviews: Array<Extract<Event, { type: "artifact-adopted" }>>;
  closed: boolean;
}
const TEAM_CLOSED = "Team inventory was turned off on the team hub.";
const PLASMID_ENROLL = "plasmid-enroll:", NOT_HELD = "The team record does not hold this file.";

export class TeamInventoryCoordinator {
  constructor(private readonly options: { store: TeamInventoryStore; executor: TeamInventoryExecutor; security: TeamInventorySecurity; clock?: () => string; beforeRequest?:(record:TeamInventoryRecord)=>Promise<string|undefined>}) {}
  private async check(record:TeamInventoryRecord,fresh=false) {
    const error=await this.options.beforeRequest?.(record);
    if(fresh) await this.options.store.append({type:"submitted",request:record.request} satisfies Event);
    if(!error)return false;
    await this.options.store.append({type:"failed",requestId:record.request.requestId,error} satisfies Event);
    Object.assign(record,{status:"failed",error,executing:false});
    return true;
  }
  private now(): string { return this.options.clock?.() ?? new Date().toISOString(); }
  private async actor(context: unknown, permission: "submit" | "apply" | "resolve") {
    const authority = await assertTeamInventoryAuthority(this.options.security);
    let principal: TeamInventoryPrincipal;
    try {
      principal = await this.options.security.authenticate(context);
    } catch (error) {
      // An unknown, revoked or untrusted session is a credential refusal, whatever the message says.
      throw new TeamInventoryRequestError("forbidden", reason(error));
    }
    if (!principal.id || !principal.displayName || !["requester", "operator", "admin"].includes(principal.role)) {
      throw new TeamInventoryRequestError("forbidden", "This request has no valid sender name, ID or role.");
    }
    if (permission === "apply" && principal.role === "requester" || permission === "resolve" && principal.role !== "admin") {
      throw new TeamInventoryRequestError("forbidden", permission === "resolve" ? "Only a team admin can do this." : "Only an operator or admin can do this.");
    }
    return { authority, principal };
  }
  private async state(): Promise<LedgerState> {
    const records = new Map<string, TeamInventoryRecord>(), heads = new Map<string, VaultRevision>(), artifactHeads = new Map<string, VaultRevision>();
    const appliedBy = new Map<string, TeamInventoryPrincipal>(), forkResolutions: TeamInventoryForkResolution[] = [];
    const executionAuthority = new Map<string, { authorityId: string; deviceId: string }>();
    const artifactReviews: Array<Extract<Event, { type: "artifact-adopted" }>> = [], unreviewed = new Set<string>();
    const events = await this.options.store.readEvents();
    let closed = false;
    for (const raw of events) {
      const event = raw as Event;
      if (event.type === "team-closed") { closed = true; continue; }
      if (event.type === "fork-reviewed") { forkResolutions.push(event.resolution); continue; }
      if (event.type === "artifact-adopted") {
        unreviewed.delete(event.path);
        if (event.revision === null) artifactHeads.delete(event.path); else artifactHeads.set(event.path, event.revision);
        const enrollment = records.get(PLASMID_ENROLL + computeVaultRevision(event.path));
        if (enrollment) { enrollment.status = "accepted"; enrollment.error = undefined; }
        artifactReviews.push(event); continue;
      }
      if (event.type === "submitted") {
        const request = event.request, command = request.command, record: TeamInventoryRecord = {request,status:"pending"};
        records.set(request.requestId, record);
        if (request.requestId.startsWith(PLASMID_ENROLL) && command.kind === "adopt") {
          record.status = "conflict"; record.error = NOT_HELD;
          if (!unreviewed.has(command.path)) artifactHeads.set(command.path, command.reviewedRevision); unreviewed.add(command.path);
        }
      }
      else {
        const record = records.get(event.requestId);
        if (!record) throw new Error("Coordinator ledger references an unknown request.");
        if (event.type === "bound") {
          if (record.request.basedOn && teamInventoryCanonical(record.request.basedOn) !== teamInventoryCanonical(event.basedOn)) {
            throw new Error("Coordinator ledger changes a request's original stock version.");
          }
          record.request = { ...record.request, basedOn: event.basedOn };
        }
        else if (event.type === "intent") { record.plan = event.plan; record.executing = true; record.blocked = record.error = undefined; appliedBy.set(event.requestId, event.appliedBy); executionAuthority.set(event.requestId, event.authority); }
        else if (event.type === "accepted") {
          record.status = event.ownershipPending ? "pending" : "accepted";
          record.executing = !!event.ownershipPending;
          record.receipt = event.receipt;
          if (event.receipt.previousPath) heads.delete(event.receipt.previousPath);
          heads.set(event.receipt.path, event.receipt.afterRevision);
          for (const a of event.receipt.artifacts ?? []) { if (unreviewed.has(a.path) && a.beforeRevision === a.afterRevision) continue; unreviewed.delete(a.path); artifactHeads.set(a.path, a.afterRevision); }
        }
        else if (event.type === "ownership-reconciled") {
          if (!record.executing || !record.receipt?.previousPath) throw new Error("Unexpected stock move reconciliation.");
          record.status = "accepted"; record.executing = false;
        }
        else if (event.type === "blocked") { record.status = "pending"; record.error = event.error; record.blocked = event.error; record.executing = false; }
        else if (event.type === "declined") {
          record.status = "declined";
          record.executing = false;
          record.declined = { reason: event.reason, principal: event.principal, declinedAt: event.time };
        }
        else if (event.type === "conflict" || event.type === "failed") {
          record.status = event.type; record.error = event.error; record.executing = false;
          for (const a of event.reviewArtifacts ?? []) { if (!unreviewed.has(a.path)) artifactHeads.set(a.path, a.revision); if (event.requestId.startsWith(PLASMID_ENROLL)) unreviewed.add(a.path); }
        }
        else throw new Error("Coordinator ledger event is invalid.");
      }
    }
    return { events, records, heads, artifactHeads, unreviewed, appliedBy, executionAuthority, forkResolutions, artifactReviews, closed };
  }
  async checkRequest(context:unknown,id:string) {
    await this.actor(context,"apply");
    return serialize(this.options.store.identity,async()=>{
      const record=(await this.state()).records.get(id);
      if(record && !record.receipt)await this.check(record);
    });
  }
  async submit(context: unknown, input: { requestId: string; command: TeamInventoryCommand; basedOn?: { path: string; revision: VaultRevision } }): Promise<TeamInventoryRecord> {
    assertTeamInventoryRequestId(input?.requestId);
    const { principal } = await this.actor(context, ["adopt", "revert"].includes(input.command?.kind) ? "resolve" : "submit");
    const command = JSON.parse(teamInventoryCanonical(input.command)) as TeamInventoryCommand;
    const basedOn = input.basedOn === undefined ? undefined
      : JSON.parse(teamInventoryCanonical(input.basedOn)) as NonNullable<TeamInventoryRequest["basedOn"]>;
    const fingerprint = computeVaultRevision(teamInventoryCanonical({ principalId: principal.id, command }));
    if (typeof command.reason === "string") command.reason = inventoryReason(command.reason);
    if (!command.reason?.trim() || !pathOf(command) || !["use", "restock", "edit", "register", "adopt", "revert"].includes(command.kind)) throw new Error("A request needs a stock note and a reason.");
    if (["edit", "adopt", "revert"].includes(command.kind)
      && !(command.kind === "revert" && command.reviewedRevision === null)
      && !normalizeVaultRevision((command as { reviewedRevision?: unknown }).reviewedRevision)) throw new Error("This change needs the note's version as you reviewed it. Compare the note again, then send the change.");
    if (basedOn && ((command.kind !== "use" && command.kind !== "restock") || basedOn.path !== command.path
      || !normalizeVaultRevision(basedOn.revision))) {
      throw new Error("A request's original stock version must name the same use or restock note and a valid revision.");
    }
    return serialize(this.options.store.identity, async () => {
      const { records, forkResolutions, artifactReviews, closed } = await this.state(), previous = records.get(input.requestId);
      if (closed) throw new TeamInventoryFinalRefusal(TEAM_CLOSED);
      if (forkResolutions.some(record => record.requestId === input.requestId)) throw new TeamInventoryFinalRefusal("This request ID is already used by a review of conflicting changes. Use a new request ID.");
      if (artifactReviews.some(record => record.requestId === input.requestId)) throw new TeamInventoryFinalRefusal("This request ID is already used by a file review. Use a new request ID.");
      if (previous) {
        if (previous.request.fingerprint !== fingerprint) throw new TeamInventoryFinalRefusal("This request ID is already used for a different change or sender. Use a new request ID.");
        if (previous.request.basedOn && basedOn && teamInventoryCanonical(previous.request.basedOn) !== teamInventoryCanonical(basedOn)) {
          throw new TeamInventoryFinalRefusal("This request ID is already used for a different original stock version. Use a new request ID.");
        }
        // Upgrade a request recorded by an older build from the still-signed shared
        // request file. The immutable binding is appended once; duplicate delivery
        // of the same file then returns the same request as before.
        if (!previous.request.basedOn && basedOn) {
          await this.options.store.append({ type: "bound", requestId: input.requestId, basedOn } satisfies Event);
          previous.request = { ...previous.request, basedOn };
        }
        return previous;
      }
      const request = { requestId: input.requestId, principal, command, submittedAt: this.now(), fingerprint, ...(basedOn ? { basedOn } : {}) };
      const record: TeamInventoryRecord = { request, status: "pending" };
      await this.check(record,true);
      return record;
    });
  }
  async list(context: unknown): Promise<TeamInventoryRecord[]> {
    const { principal } = await this.actor(context, "submit");
    return serialize(this.options.store.identity, async () => [...(await this.state()).records.values()]
      .filter(record => principal.role !== "requester" || record.request.principal.id === principal.id));
  }
  async assertOperator(context: unknown): Promise<void> { await this.actor(context, "apply"); }
  /** Admin turn-off declines unsettled requests before closing; retries append nothing. */
  async closeTeam(context: unknown, closeReason: string): Promise<string[]> {
    const { principal, authority } = await this.actor(context, "resolve");
    return serialize(this.options.store.identity, async () => {
      const state = await this.state();
      if (state.closed) return [];
      if ([...state.records.values()].some(record => record.executing)) {
        throw new Error("A request is being applied or was interrupted. Recover interrupted requests, then turn team inventory off.");
      }
      const time = this.now(), declined: string[] = [];
      for (const record of state.records.values()) {
        if (record.status === "accepted" || record.status === "declined") continue;
        const requestId = record.request.requestId;
        await this.options.store.append({ type: "declined", requestId, reason: closeReason, principal, authority, time } satisfies Event);
        declined.push(requestId);
      }
      await this.options.store.append({ type: "team-closed", reason: closeReason, principal, authority, time } satisfies Event);
      return declined;
    });
  }
  /** The team hub says no to a waiting, failed or conflicting request. The request ID is spent: declining it
   * again, or submitting the same command under it, returns the declined record and changes nothing. */
  async decline(context: unknown, input: { requestId: string; reason: string }): Promise<TeamInventoryRecord> {
    assertTeamInventoryRequestId(input?.requestId);
    const declineReason = typeof input.reason === "string" ? inventoryReason(input.reason) : "";
    if (!declineReason || declineReason.length > TEAM_INVENTORY_DECLINE_REASON_MAX_LENGTH) {
      throw new TeamInventoryRequestError("bad-request",
        `A decline needs a reason of 1 to ${TEAM_INVENTORY_DECLINE_REASON_MAX_LENGTH} characters.`);
    }
    const { principal, authority } = await this.actor(context, "apply");
    return serialize(this.options.store.identity, async () => {
      const state = await this.state(), record = state.records.get(input.requestId);
      if (!record) throw new Error("Team inventory has no request with this ID.");
      if (record.status === "declined") return record;
      if (record.error === TEAM_INVENTORY_OTHER_HUB) throw new Error(record.error);
      if (state.closed) throw new Error(TEAM_CLOSED);
      if (record.status === "accepted") throw new Error("An accepted request cannot be declined. Submit a correction instead.");
      if (record.executing) throw new Error("This request is being applied or was interrupted. Recover interrupted requests, then decline it.");
      const time = this.now();
      await this.options.store.append({ type: "declined", requestId: input.requestId, reason: declineReason, principal, authority, time } satisfies Event);
      const declined = { reason: declineReason, principal, declinedAt: time };
      return { ...record, status: "declined", executing: false, declined };
    });
  }
  private async makePlan(record: TeamInventoryRecord, state: LedgerState): Promise<TeamInventoryPlan> {
    const changed = (path: string) => new TeamInventoryBlockedError(`${path} was changed outside Team inventory. Compare it and keep the change; this request waits until then.`);
    const heads = state.heads;
    const command = record.request.command;
    let path = pathOf(command), planningRequest = record.request;
    const basedOn = record.request.basedOn;
    if (!basedOn && (command.kind === "use" || command.kind === "restock") && isVaultMemberRequest(record.request)) {
      throw new TeamInventoryBlockedError("This older shared-folder request has no signed original stock version, so it cannot be applied safely. Ask the member computer to send it again, then decline this request.");
    }
    if (command.kind !== "adopt" && command.kind !== "revert") {
      // Check the whole accepted inventory before resolving a request's stable stock ID. In particular, a sync
      // service's unreviewed conflict copy can duplicate that ID; report the copy's path (and keep the established
      // review flow) instead of obscuring it as an ambiguous request target.
      for (const [knownPath, expected] of heads) {
        const source = await this.options.executor.read(knownPath);
        if (source === null || computeVaultRevision(source) !== expected) throw new TeamInventoryBlockedError(`${knownPath} was ${source === null ? "moved or deleted outside Team inventory. Compare it on the Review tab" : "changed outside Team inventory. Compare it, then keep the change or restore the recorded version"}; this request waits until then.`);
      }
      for (const stock of await this.options.executor.listInventory?.() ?? []) {
        if (!heads.has(stock.path)) throw new TeamInventoryBlockedError(`${stock.path} was added outside Team inventory. Compare it and keep it, or delete it if it is a sync service's copy; this request waits until then.`);
      }
      for (const [artifactPath, expected] of state.artifactHeads) {
        if (!state.unreviewed.has(artifactPath) && await this.artifactNow(artifactPath, expected) === null) throw changed(artifactPath);
      }
    }
    if (basedOn && (command.kind === "use" || command.kind === "restock")) {
      let source: string;
      try {
        source = await this.options.store.getEvidence(basedOn.revision);
      } catch {
        throw new Error("The stock version this request was based on is not recorded by this team hub. Review the request and send it again from the current stock.");
      }
      let itemId: string;
      try {
        itemId = parseInventoryItemMarkdown(source, basedOn.path).id;
      } catch {
        throw new Error("The stock version this request was based on is not a readable recorded stock note.");
      }
      const expectedId = normalizeInventoryIdentity(itemId);
      const recordedBasis = [...state.records.values()].some(({ receipt }) => {
        if (!receipt || normalizeInventoryIdentity(receipt.itemId) !== expectedId) return false;
        return receipt.path === basedOn.path && receipt.afterRevision === basedOn.revision
          || receipt.beforeRevision === basedOn.revision && (receipt.path === basedOn.path || receipt.previousPath === basedOn.path);
      });
      if (!recordedBasis) {
        throw new Error("The original stock version and path in this request do not belong to the same recorded team stock.");
      }
      const matches = await this.options.executor.findById?.(itemId);
      if (!matches || matches.length !== 1) {
        throw new TeamInventoryBlockedError(matches?.length
          ? "More than one note now has the stock ID this request named. Keep one reviewed copy before applying this request."
          : "The stock this request named is no longer present. Restore or review its move before applying this request.");
      }
      path = matches[0].path;
      const head = heads.get(path);
      const activeReceipt = [...state.records.values()].find(({ receipt }) => receipt?.path === path && receipt.afterRevision === head);
      if (!head || !activeReceipt?.receipt || normalizeInventoryIdentity(activeReceipt.receipt.itemId) !== expectedId) {
        throw new TeamInventoryBlockedError("The stock this request named is not the reviewed stock held at its current path. Compare that note before applying this request.");
      }
      planningRequest = { ...record.request, command: { ...command, path } };
    }
    const current = await this.options.executor.read(path);
    const revision = current === null ? null : computeVaultRevision(current);
    if (command.kind !== "adopt" && command.kind !== "revert") {
      if (current !== null && !heads.has(path)) throw new TeamInventoryBlockedError(`${path} is not in the team record yet. Compare it and keep it; this request waits until then.`);
      if (command.kind === "register" && current !== null) throw new Error(`${path} already exists.`);
    }
    if (command.kind === "edit" || command.kind === "adopt" || command.kind === "revert") {
      if (revision !== normalizeVaultRevision(command.reviewedRevision)) throw new Error(`${path} changed after review; compare again.`);
    }
    if (command.kind === "edit" && command.correctsRequestId) {
      const original = state.records.get(command.correctsRequestId);
      if (original?.status !== "accepted" || original.receipt?.path !== path) throw new Error("A correction must reference an accepted operation on this stock.");
    }
    const restored = command.kind === "revert" ? await this.options.store.getEvidence(command.backupRevision) : undefined;
    const plan = await this.options.executor.prepare(planningRequest, current, restored);
    for (const artifact of plan.beforeArtifacts ?? []) if (artifact.write !== false && state.unreviewed.has(artifact.path)) throw changed(artifact.path);
    if (plan.path !== path || plan.before !== current || plan.beforeRevision !== revision) throw new Error("Executor plan does not match the authoritative snapshot.");
    if (command.kind === "adopt" && command.previousPath) {
      const original = [...state.records.values()].find(entry => entry.receipt?.path === command.previousPath && entry.receipt?.itemId === plan.itemId);
      if (!heads.has(command.previousPath) || !original || await this.options.executor.read(command.previousPath) !== null) throw new Error("This note can take over the record only from a recorded note that is now gone and has the same stock ID.");
      const matches = await this.options.executor.findById?.(plan.itemId);
      if (!matches || matches.length !== 1 || matches[0].path !== path) throw new Error("More than one note has this stock ID. Check every copy so one remains, then try again.");
    }
    if (command.kind === "adopt" && !command.previousPath) for (const { receipt: r } of state.records.values()) {
      if (r && r.path !== path && heads.get(r.path) === r.afterRevision && normalizeInventoryIdentity(r.itemId) === normalizeInventoryIdentity(plan.itemId)
        && await this.options.executor.read(r.path) === null) throw new Error(`The team record holds this stock ID at ${r.path}, which is gone. Compare this note again to keep its move.`);
    }
    if (command.kind === "revert") {
      const head = heads.get(path);
      if (head !== command.backupRevision) throw new Error("Only the latest recorded version can be restored. To go back further, send a correction, which keeps the later recorded uses.");
      const known = [...state.records.values()].some(entry => entry.receipt?.itemId === plan.itemId
        && (entry.receipt.afterRevision === command.backupRevision || entry.receipt.beforeRevision === command.backupRevision));
      if (!known) throw new Error("That saved copy is not a recorded version of this stock.");
    }
    if (!record.request.requestId.startsWith("enroll:") && (command.kind === "register" || command.kind === "adopt")) for (const artifact of await this.options.executor.linkedPlasmids?.([{path,itemId:plan.itemId}]) ?? []) {
      if (!state.artifactHeads.has(artifact.path) && !plan.beforeArtifacts?.some(entry => entry.path === artifact.path)) (plan.beforeArtifacts ??= []).push(artifact);
    }
    return plan;
  }
  async preview(context: unknown, requestId: string): Promise<{ plan: TeamInventoryPlan; token: VaultRevision }> {
    assertTeamInventoryRequestId(requestId);
    await this.actor(context, "apply");
    return serialize(this.options.store.identity, async () => {
      const state = await this.state(), record = state.records.get(requestId);
      if (!record || record.status !== "pending" || record.executing || await this.check(record)) throw new Error("Only a waiting request that has not been applied can be previewed.");
      const plan = await this.makePlan(record, state);
      return { plan, token: this.previewToken(plan) };
    });
  }
  async apply(context: unknown, requestId: string, previewToken?: VaultRevision): Promise<TeamInventoryRecord> {
    assertTeamInventoryRequestId(requestId);
    const { principal, authority } = await this.actor(context, "apply");
    return serialize(this.options.store.identity, async () => {
      const state = await this.state(), record = state.records.get(requestId);
      if (state.closed) throw new Error(TEAM_CLOSED);
      if (!record) throw new Error("Team inventory has no request with this ID.");
      if (record.executing && record.receipt) return this.finishMovedOwner(record, context, principal.id);
      if (record.status !== "pending" || await this.check(record)) return record;
      if (record.executing) throw new Error("This request was interrupted while being applied. Recover interrupted requests before applying it again.");
      if ([...state.records.values()].some(other => other.executing)) throw new Error("Another request was interrupted while being applied. Recover interrupted requests first.");
      if (["adopt", "revert"].includes(record.request.command.kind) && principal.role !== "admin") {
        throw new TeamInventoryRequestError("forbidden", "Only a team admin can keep or restore a change made outside Team inventory.");
      }
      let plan: TeamInventoryPlan;
      try {
        plan = await this.makePlan(record, state);
        if (!["use", "restock"].includes(record.request.command.kind) && !previewToken) throw new Error("Preview this request before applying it.");
        // The request waits and is previewed again, as the sentence says. Ending it made the requester send it again.
        if (previewToken && previewToken !== this.previewToken(plan)) throw new TeamInventoryBlockedError("The stock changed since the preview. Preview the request again.");
      } catch (error) {
        if (unreadableNow(error)) throw error;
        if (error instanceof TeamInventoryBlockedError) {
          await this.options.store.append({ type: "blocked", requestId, error: reason(error) } satisfies Event);
          return { ...record, status: "pending", error: reason(error), blocked: reason(error) };
        }
        await this.options.store.append({ type: "conflict", requestId, error: reason(error) } satisfies Event);
        return { ...record, status: "conflict", error: reason(error) };
      }
      // The first check ran before the queue wait. The marker, the device policy or the grant may have changed
      // since, so prove the authority and the principal again immediately before the first write.
      const current = await this.actor(context, "apply");
      if (current.authority.authorityId !== authority.authorityId || current.authority.deviceId !== authority.deviceId
        || current.principal.id !== principal.id) {
        throw new Error("The team hub or your access changed while this request waited. Check this computer's team connection, then apply again.");
      }
      await this.check(record);
      if(record.status!=="pending")return record;
      if (plan.before !== null) await this.options.store.putEvidence(plan.before);
      for (const artifact of plan.beforeArtifacts ?? []) if (artifact.source !== null) await this.options.store.putEvidence(artifact.source);
      await this.options.store.append({ type: "intent", requestId, plan, appliedBy: principal, authority } satisfies Event);
      let effect: TeamInventoryEffect;
      try { effect = await this.options.executor.execute(plan); }
      catch (error) {
        const observation = await this.options.executor.inspect(plan).catch(failure => {
          if (unreadableNow(failure)) throw failure;
          return { state: "uncertain" as const, detail: INTERRUPTED_APPLY };
        });
        if (observation.state === "accepted") effect = observation.effect;
        else {
          const status = observation.state === "not-applied" ? "failed" : "conflict";
          await this.options.store.append({ type: status, requestId, error: `${reason(error)} ${observation.detail}` } satisfies Event);
          return { ...record, plan, status, error: `${reason(error)} ${observation.detail}`, executing: false };
        }
      }
      try { return await this.accept(record, plan, effect, principal, authority, context); }
      catch (error) {
        if (!(error instanceof TeamInventoryEffectConflict)) throw error;
        await this.options.store.append({ type: "conflict", requestId, error: reason(error), reviewArtifacts: effect.artifacts?.map(artifact => ({ path: artifact.path, revision: artifact.revision })) } satisfies Event);
        return { ...record, plan, status: "conflict", executing: false, error: reason(error) };
      }
    });
  }
  private async accept(record: TeamInventoryRecord, plan: TeamInventoryPlan, effect: TeamInventoryEffect,
    appliedBy: TeamInventoryPrincipal, authority: { authorityId: string; deviceId: string }, context: unknown, callerId = appliedBy.id): Promise<TeamInventoryRecord> {
    for (const artifact of plan.beforeArtifacts ?? []) if (artifact.source !== null && !effect.artifacts?.some(entry => entry.path === artifact.path)) {
      (effect.artifacts ??= []).push({...artifact,source:artifact.source,beforeSource:artifact.source,revision:computeVaultRevision(artifact.source)});
    }
    if (effect.path !== plan.path || computeVaultRevision(effect.source) !== effect.revision) throw new TeamInventoryEffectConflict("Executor returned inconsistent committed stock evidence.");
    await this.options.store.putEvidence(effect.source);
    for (const artifact of effect.artifacts ?? []) {
      if (computeVaultRevision(artifact.source) !== artifact.revision) throw new TeamInventoryEffectConflict("Executor returned inconsistent inventory artifact evidence.");
      if (artifact.beforeSource !== null) await this.options.store.putEvidence(artifact.beforeSource);
      await this.options.store.putEvidence(artifact.source);
    }
    if (await this.options.executor.read(plan.path) !== effect.source) throw new TeamInventoryEffectConflict(`${plan.path} changed again right after this request wrote it. Compare the note before applying more requests.`);
    for (const artifact of effect.artifacts ?? []) {
      if (await this.artifactNow(artifact.path, artifact.revision) === null) throw new TeamInventoryEffectConflict(`${artifact.path} changed right after this request wrote it. Compare it before applying more requests.`);
    }
    const command = record.request.command;
    const receipt: TeamInventoryReceipt = { requestId: record.request.requestId, operationId: plan.operationId,
      ...authority, principal: record.request.principal, appliedBy, acceptedAt: this.now(), path: plan.path,
      beforeRevision: plan.beforeRevision, afterRevision: effect.revision, reason: command.reason,
      itemId: plan.itemId,
      ...(effect.artifacts?.length ? { artifacts: effect.artifacts.map(artifact => ({ path: artifact.path,
        beforeRevision: artifact.beforeSource === null ? null : computeVaultRevision(artifact.beforeSource), afterRevision: artifact.revision })) } : {}),
      ...(command.kind === "adopt" && command.previousPath ? { previousPath: command.previousPath } : {}),
      ...(command.kind === "edit" && command.correctsRequestId ? { correctsRequestId: command.correctsRequestId } : {}),
      ...(effect.details === undefined ? {} : { details: effect.details }) };
    const ownershipPending = !!receipt.previousPath && !!this.options.executor.reconcileMovedOwner;
    await this.options.store.append({ type: "accepted", requestId: record.request.requestId, receipt,
      ...(ownershipPending ? { ownershipPending: true } : {}) } satisfies Event);
    const accepted: TeamInventoryRecord = { ...record, plan, status: "accepted", receipt, executing: false, blocked: undefined, error: undefined };
    return ownershipPending ? this.finishMovedOwner(accepted, context, callerId) : accepted;
  }
  private async finishMovedOwner(record: TeamInventoryRecord, context: unknown, callerId: string): Promise<TeamInventoryRecord> {
    const { receipt, plan } = record;
    if (!receipt?.previousPath || !plan || !this.options.executor.reconcileMovedOwner) throw new Error("Cannot finish the recorded stock move.");
    const { principal, authority } = await this.actor(context, "apply");
    if (principal.id !== callerId) throw new Error("Your access changed while the request waited. Check your team connection and retry.");
    if (receipt.authorityId !== authority.authorityId || receipt.deviceId !== authority.deviceId) {
      throw new Error("Recover this recorded stock move on the team hub that accepted it.");
    }
    try {
      await this.options.executor.reconcileMovedOwner(plan);
      await this.options.store.append({ type: "ownership-reconciled", requestId: record.request.requestId } satisfies Event);
    } catch (error) {
      throw new Error(`The team record accepted this move. Recover interrupted requests to finish its ownership update. ${reason(error)}`);
    }
    return { ...record, status: "accepted", executing: false };
  }
  async recover(context: unknown): Promise<TeamInventoryRecord[]> {
    const { authority, principal } = await this.actor(context, "apply");
    return serialize(this.options.store.identity, async () => {
      const state = await this.state(), results: TeamInventoryRecord[] = [];
      let failure: Error | undefined;
      for (const record of state.records.values()) {
        if (!record.executing || !record.plan) continue;
        if (record.receipt) {
          results.push(await this.finishMovedOwner(record, context, principal.id));
          continue;
        }
        const executingAuthority = state.executionAuthority.get(record.request.requestId);
        if (!executingAuthority || executingAuthority.authorityId !== authority.authorityId || executingAuthority.deviceId !== authority.deviceId) {
          const error = "The team hub that ran this operation is not this device; review the operation before adopting its outcome.";
          await this.options.store.append({ type: "conflict", requestId: record.request.requestId, error } satisfies Event);
          results.push({ ...record, status: "conflict", executing: false, error }); continue;
        }
        const observed = await this.options.executor.inspect(record.plan).catch((error: unknown) => {
          if (unreadableNow(error)) { failure ??= asError(error, "The file cannot be read right now."); return null; }
          return { state: "uncertain" as const, detail: INTERRUPTED_APPLY };
        });
        if (!observed) continue;
        if (observed.state === "accepted") {
          try { results.push(await this.accept(record, record.plan, observed.effect, state.appliedBy.get(record.request.requestId) ?? principal, authority, context, principal.id)); }
          catch (error) {
            if (!(error instanceof TeamInventoryEffectConflict)) throw error;
            await this.options.store.append({ type: "conflict", requestId: record.request.requestId, error: reason(error), reviewArtifacts: observed.effect.artifacts?.map(artifact => ({ path: artifact.path, revision: artifact.revision })) } satisfies Event);
            results.push({ ...record, status: "conflict", executing: false, error: reason(error) });
          }
        }
        else {
          const status = observed.state === "not-applied" ? "failed" : "conflict";
          await this.options.store.append({ type: status, requestId: record.request.requestId, error: observed.detail } satisfies Event);
          results.push({ ...record, status, executing: false, error: observed.detail });
        }
      }
      if (failure) throw failure;
      return results;
    });
  }
  async compare(context: unknown, selector: string) {
    await this.actor(context, "apply");
    return serialize(this.options.store.identity, async () => {
      const state = await this.state();
      if (state.artifactHeads.has(selector)) {
        const recorded = state.artifactHeads.get(selector)!;
        const source = await this.options.executor.readArtifact?.(selector) ?? null;
        const expectedRevision = state.unreviewed.has(selector) ? null : await this.artifactNow(selector, recorded, source) ?? recorded;
        return { path: selector, artifact: true, itemId: null, matches: [] as string[], expectedRevision,
          expectedSource: expectedRevision === null ? null : expectedRevision === recorded ? await this.options.store.getEvidence(recorded) : source, currentRevision: source === null ? null : computeVaultRevision(source), currentSource: source };
      }
      const receipts = [...state.records.values()].map(record => record.receipt).filter((value): value is TeamInventoryReceipt => !!value).reverse();
      let matches: Array<{ path: string; source: string }> = [];
      let receipt = receipts.find(value => value.path === selector || normalizeInventoryIdentity(value.itemId) === normalizeInventoryIdentity(selector));
      if (!receipt || !state.heads.has(receipt.path)) {
        const text = await this.options.executor.read(selector);
        let id: string | undefined;
        try { id = parseInventoryItemMarkdown(text ?? "", selector).id; } catch { /* Not a readable stock note. */ }
        const found = receipts.find(value => state.heads.has(value.path) && normalizeInventoryIdentity(value.itemId) === normalizeInventoryIdentity(id));
        matches = id ? await this.options.executor.findById?.(id) ?? [] : [];
        if (found && matches.length === 1 && matches[0].path === selector && await this.options.executor.read(found.path) === null) receipt = found;
      }
      const previousPath = receipt?.path ?? selector;
      let path = previousPath, source = await this.options.executor.read(path);
      if (receipt && this.options.executor.findById) {
        matches = await this.options.executor.findById(receipt.itemId);
        if (source === null && matches.length === 1) { path = matches[0].path; source = matches[0].source; }
      }
      // An old selector follows the current head after its move was kept.
      const expectedRevision = state.heads.get(previousPath) ?? state.heads.get(path) ?? null;
      return { path, artifact: false, ...(path !== previousPath && state.heads.has(previousPath) ? { previousPath } : {}), itemId: receipt?.itemId ?? null,
        matches: matches.map(match => match.path), expectedRevision, expectedSource: expectedRevision ? await this.options.store.getEvidence(expectedRevision) : null,
        currentRevision: source === null ? null : computeVaultRevision(source), currentSource: source };
    });
  }
  async resolve(context: unknown, input: { requestId: string; path: string; action: "adopt" | "revert"; reviewedRevision: VaultRevision | null; backupRevision?: VaultRevision; previousPath?: string; reason: string }): Promise<TeamInventoryRecord> {
    await this.actor(context, "resolve");
    if (await serialize(this.options.store.identity, async () => { const state = await this.state(); return state.artifactHeads.has(input.path) || state.artifactReviews.some(e => e.requestId === input.requestId); }) || canonicalInventoryStockList(input.path, await this.options.executor.readArtifact?.(input.path) ?? "")) {
      if (input.action === "revert") return this.adoptArtifact(context, { ...input, reviewedRevision: input.backupRevision!, restore: { reviewedRevision: input.reviewedRevision } });
      return this.adoptArtifact(context, { requestId: input.requestId, path: input.path, reviewedRevision: input.reviewedRevision, reason: input.reason });
    }
    const command: TeamInventoryCommand = input.action === "adopt"
      ? { kind: "adopt", path: input.path, reviewedRevision: input.reviewedRevision!, reason: input.reason, ...(input.previousPath ? { previousPath: input.previousPath } : {}) }
      : { kind: "revert", path: input.path, reviewedRevision: input.reviewedRevision, backupRevision: input.backupRevision!, reason: input.reason };
    await this.submit(context, { requestId: input.requestId, command });
    let token: VaultRevision | undefined;
    try { token = (await this.preview(context, input.requestId)).token; } catch { /* Apply records the concrete block or conflict without mutating stock. */ }
    return this.apply(context, input.requestId, token);
  }
  async adoptArtifact(context: unknown, input: { requestId: string; path: string; reviewedRevision: VaultRevision | null; reason: string; restore?: { reviewedRevision: VaultRevision | null } }): Promise<TeamInventoryRecord> {
    if (typeof input.reason === "string") input = { ...input, reason: inventoryReason(input.reason) };
    assertTeamInventoryRequestId(input?.requestId);
    const { principal, authority } = await this.actor(context, "resolve");
    if (!input.reason?.trim() || input.reviewedRevision !== null && !normalizeVaultRevision(input.reviewedRevision)) throw new Error("Keeping a change to this file needs a request ID, a reason and the version you reviewed.");
    return serialize(this.options.store.identity, async () => {
      const state = await this.state(), previous = state.artifactReviews.find(review => review.requestId === input.requestId);
      if (state.closed) throw new Error(TEAM_CLOSED);
      if (state.records.has(input.requestId) || state.forkResolutions.some(review => review.requestId === input.requestId)) throw new Error("This request ID is already used by another request. Use a new request ID.");
      let event: Extract<Event, { type: "artifact-adopted" }>;
      if (previous) {
        if (previous.path !== input.path || previous.revision !== input.reviewedRevision || previous.reason !== input.reason || previous.principal.id !== principal.id) throw new Error("This request ID is already used by a different file review. Use a new request ID.");
        event = previous;
      } else {
        const previousRevision = state.artifactHeads.get(input.path) ?? (canonicalInventoryStockList(input.path, await this.options.executor.readArtifact?.(input.path) ?? "") ? input.reviewedRevision : undefined);
        if (!previousRevision || !this.options.executor.readArtifact || !this.options.executor.reviewArtifact) throw new Error(NOT_HELD);
        if (input.restore) {
          if (previousRevision !== input.reviewedRevision || !this.options.executor.restoreArtifact) throw new Error("Only the latest recorded version can be restored. To go back further, send a correction, which keeps the later recorded uses.");
          await this.actor(context, "resolve");
          await this.options.executor.restoreArtifact(input.path, input.restore.reviewedRevision, await this.options.store.getEvidence(previousRevision));
        }
        const source = await this.options.executor.readArtifact(input.path);
        if (source === null ? input.reviewedRevision !== null || canonicalInventoryStockList(input.path, await this.options.store.getEvidence(previousRevision)) === null : computeVaultRevision(source) !== input.reviewedRevision) throw new Error("The file changed after your review. Compare it again.");
        await this.options.executor.reviewArtifact(input.path, input.reviewedRevision);
        if (source !== null) await this.options.store.putEvidence(source);
        event = { ...input, type: "artifact-adopted", revision: input.reviewedRevision, previousRevision, principal, authority, time: this.now() };
        await this.options.store.append(event);
      }
      const command: TeamInventoryCommand = { kind: "adopt", path: input.path, reviewedRevision: event.revision!, reason: input.reason };
      const operationId = `artifact-review-${computeVaultRevision(input.requestId).slice(7, 39)}`;
      const request: TeamInventoryRequest = { requestId: input.requestId, command, principal: event.principal, submittedAt: event.time,
        fingerprint: computeVaultRevision(teamInventoryCanonical({ command, principalId: event.principal.id })) };
      return { request, status: "accepted", receipt: { requestId: input.requestId, operationId, path: input.path,
        itemId: `artifact:${input.path}`, beforeRevision: event.previousRevision, afterRevision: event.revision ?? event.previousRevision,
        principal: event.principal, appliedBy: event.principal, ...event.authority, acceptedAt: event.time, reason: event.reason } };
    });
  }
  /** Compare a plasmid's stock list; other artifacts must match all bytes. */
  private async artifactNow(path: string, recorded: VaultRevision, source?: string | null): Promise<VaultRevision | null> {
    if (source === undefined) source = await this.options.executor.readArtifact?.(path);
    if (source == null) return null;
    const revision = computeVaultRevision(source);
    return revision === recorded || this.options.executor.sameStockList?.(path, source, await this.options.store.getEvidence(recorded).catch(() => "")) ? revision : null;
  }
  private previewToken(plan: TeamInventoryPlan): VaultRevision {
    return computeVaultRevision(teamInventoryCanonical({ ...plan, beforeArtifacts: plan.beforeArtifacts?.map(artifact => ({
      ...artifact, source: artifact.source === null ? null : canonicalInventoryStockList(artifact.path, artifact.source) ?? artifact.source,
    })) }));
  }
  invalidate(path:string){this.options.executor.invalidate?.(path);}
  async recordLinkedPlasmids(context: unknown, setup = false): Promise<void> {
    const {principal,authority} = await this.actor(context, "resolve"), before = await this.state();
    if (before.closed) return;
    const stocks = [...before.records.values()].flatMap(({status, receipt}) => status === "accepted" && receipt && before.heads.get(receipt.path) === receipt.afterRevision ? [receipt] : []);
    const linked = await this.options.executor.linkedPlasmids?.(stocks, true) ?? [];
    await serialize(this.options.store.identity, async () => {
      const state = await this.state(); if (state.closed) return;
      for (const {path,source} of linked) {
        if (state.artifactHeads.has(path)) continue;
        if (await this.options.executor.readArtifact?.(path).catch(() => null) !== source) { this.invalidate(path); continue; }
        const requestId = PLASMID_ENROLL + computeVaultRevision(path), reviewedRevision = await this.options.store.putEvidence(source), reason = setup ? "Added to team inventory at setup." : NOT_HELD;
        if (setup) await this.options.store.append({type:"artifact-adopted",requestId,path,revision:reviewedRevision,previousRevision:reviewedRevision,principal,authority,reason,time:this.now()} satisfies Event);
        else if (state.records.has(requestId)) await this.options.store.append({type:"conflict",requestId,error:reason,reviewArtifacts:[{path,revision:reviewedRevision}]} satisfies Event);
        else {
          const command: TeamInventoryCommand = {kind:"adopt",path,reviewedRevision,reason};
          await this.options.store.append({type:"submitted",request:{requestId,command,principal,submittedAt:this.now(),fingerprint:reviewedRevision}} satisfies Event);
        }
      }
    });
  }
  private async snapshot(holdPlasmids = false): Promise<TeamInventoryAcceptedSnapshot> {
    const state = await this.state();
    if ([...state.records.values()].some(record => record.executing)) throw new Error("A request was interrupted while being applied. Recover interrupted requests before publishing stock.");
    const heads: TeamInventoryAcceptedHead[] = [];
    for (const [path, revision] of state.heads) {
      const source = await this.options.executor.read(path);
      if (source === null || computeVaultRevision(source) !== revision) throw Object.assign(new Error(`${path} differs from its recorded version. Compare it before publishing.`), { changedPath: path });
      const receipt = [...state.records.values()].reverse().find(record => record.receipt?.path === path && record.receipt?.afterRevision === revision)?.receipt;
      if (!receipt) throw new Error("Accepted head has no matching immutable receipt.");
      heads.push({ path, itemId: receipt.itemId, revision, operationId: receipt.operationId, source, receipt });
    }
    const artifactHeads: TeamInventoryAcceptedSnapshot["artifactHeads"] = [];
    for (const [path, recorded] of state.artifactHeads) {
      const revision = state.unreviewed.has(path) ? null : await this.artifactNow(path, recorded);
      const stockList = holdPlasmids ? state.unreviewed.has(path) ? "" : canonicalInventoryStockList(path, await this.options.store.getEvidence(recorded)) : null;
      if (revision === null && stockList === null) throw Object.assign(new Error(`${path} differs from its recorded version. Compare it before publishing.`), { changedPath: path, waits: !state.unreviewed.has(path) });
      artifactHeads.push({ path, revision: revision ?? recorded, ...(stockList === null ? {} : { stockList }) });
    }
    for (const stock of await this.options.executor.listInventory?.() ?? []) {
      if (!state.heads.has(stock.path)) throw new Error(`${stock.path} was added outside Team inventory. Compare it and keep it, or delete it if it is a sync service's copy.`);
    }
    return { ledgerRevision: computeVaultRevision(teamInventoryCanonical(state.events)),
      heads, artifactHeads };
  }
  /** Team memory holds changed plasmids individually; other snapshots stay strict. */
  async acceptedSnapshot(context: unknown, holdPlasmids = false): Promise<TeamInventoryAcceptedSnapshot> {
    await this.actor(context, "apply");
    if (holdPlasmids) await this.recordLinkedPlasmids(context);
    return serialize(this.options.store.identity, () => this.snapshot(holdPlasmids));
  }
  async acceptedHeads(context: unknown): Promise<TeamInventoryAcceptedHead[]> { return (await this.acceptedSnapshot(context)).heads; }
  async withAcceptedSnapshot<T>(context: unknown, collect: (snapshot: TeamInventoryAcceptedSnapshot) => T): Promise<T> {
    await this.actor(context, "apply");
    return serialize(this.options.store.identity, async () => {
      const result = collect(await this.snapshot());
      if (result && typeof (result as { then?: unknown }).then === "function") throw new Error("Snapshot collection must be synchronous; perform remote network work after releasing the coordinator queue.");
      return result;
    });
  }
  async acknowledgeFork(context: unknown, input: { requestId: string; path: string; operationIds: string[]; reviewedRevision: VaultRevision; reason: string; correctionRequestId?: string }): Promise<TeamInventoryForkResolution> {
    if (typeof input.reason === "string") input = { ...input, reason: inventoryReason(input.reason) };
    assertTeamInventoryRequestId(input?.requestId);
    const { principal, authority } = await this.actor(context, "apply");
    const operationIds = [...new Set(input.operationIds)].sort();
    if (!input.requestId || !input.reason?.trim() || operationIds.length < 2 || operationIds.some(id => !id || typeof id !== "string") || !normalizeVaultRevision(input.reviewedRevision)) throw new Error("Acknowledging conflicting changes needs a review ID, two or more conflicting request IDs, the note's current version and a reason.");
    return serialize(this.options.store.identity, async () => {
      const state = await this.state(), prior = state.forkResolutions.find(record => record.requestId === input.requestId);
      if (state.records.has(input.requestId)) throw new Error("This review ID is already used by a request. Use a new ID.");
      if (prior) {
        const expected = { path: input.path, operationIds, reviewedRevision: input.reviewedRevision, reason: input.reason, correctionRequestId: input.correctionRequestId, principalId: principal.id };
        const actual = { path: prior.path, operationIds: prior.operationIds, reviewedRevision: prior.reviewedRevision, reason: prior.reason, correctionRequestId: prior.correctionRequestId, principalId: prior.principal.id };
        if (teamInventoryCanonical(expected) !== teamInventoryCanonical(actual)) throw new Error("This review ID is already used by a different review of conflicting changes. Use a new ID.");
        return prior;
      }
      const source = await this.options.executor.read(input.path);
      if (source === null || computeVaultRevision(source) !== input.reviewedRevision) throw new Error("The stock note changed after your review of the conflicting changes. Compare it again.");
      if (!this.options.executor.validateFork) throw new Error("Executor cannot validate the retained committed branch evidence.");
      await this.options.executor.validateFork(input.path, operationIds, input.reviewedRevision);
      if (input.correctionRequestId) {
        const correction = state.records.get(input.correctionRequestId);
        if (correction?.status !== "accepted" || correction.receipt?.path !== input.path) throw new Error("The correction for these conflicting changes must be an accepted request for this stock.");
      }
      await this.options.store.putEvidence(source);
      const resolution = { ...input, operationIds, principal, ...authority, reviewedAt: this.now() };
      await this.options.store.append({ type: "fork-reviewed", resolution } satisfies Event);
      return resolution;
    });
  }
  async listForkResolutions(context: unknown): Promise<TeamInventoryForkResolution[]> {
    await this.actor(context, "apply");
    return serialize(this.options.store.identity, async () => (await this.state()).forkResolutions);
  }
}
