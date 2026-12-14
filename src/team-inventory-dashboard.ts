import { canonicalInventoryStockList } from "./notebook-inventory-import";
/** Dashboard state and review actions. The runtime remains the only writer. */
import type { TeamInventoryRuntime } from "./team-inventory-runtime";
import type { TeamInventoryCommand, TeamInventoryRecord, TeamInventoryForkResolution } from "./team-inventory";
import type { TeamInventoryPersistenceReview, TeamInventoryEvidenceReview } from "./team-inventory-store";
import type { VaultRevision } from "./vault-revision";
import { teamInventoryRestorableArtifact } from "./team-inventory-access";
import { normalizeTeamInventoryDashboardSavedState, sameTeamInventoryDashboardValue } from "./team-inventory-dashboard-state";

export type TeamInventoryDashboardRuntime = Pick<TeamInventoryRuntime,
  "status" | "stockPaths" | "list" | "submit" | "preview" | "apply" | "recover" | "compare" | "resolve"
  | "acknowledgeFork" | "forkResolutions" | "acceptedSnapshot" | "reviewEnrollment" | "resolveEnrollment" | "resumeSetup"
  | "enable" | "reconnectAuthority" | "persistenceAction" | "decline">
  // The repair calls are optional so a runtime without them (an older fake) still drives the dashboard.
  & Partial<Pick<TeamInventoryRuntime, "refreshTeamFiles" | "restoreMarker" | "removeStaleMarker" | "rebindAsHub">>;
export type TeamInventoryDashboardStatus = ReturnType<TeamInventoryRuntime["status"]>;
export type TeamInventoryDashboardStock = Awaited<ReturnType<TeamInventoryRuntime["stockPaths"]>>[number];
export type TeamInventoryDashboardComparison = Awaited<ReturnType<TeamInventoryRuntime["compare"]>>;
export type TeamInventoryDashboardEnrollment = Awaited<ReturnType<TeamInventoryRuntime["reviewEnrollment"]>>;
export interface TeamInventoryDashboardDraft {
  requestId: string;
  command: TeamInventoryCommand;
  /** A sealed draft retains exactly the same ID and command on every retry. */
  sealed: boolean;
  state: "editing" | "submitted" | "uncertain" | "queued" | "retired";
  queueConfirmation?: { requestId: string; pageId?: string };
  retirement?: { reason: string; reviewedAt: string; record: TeamInventoryRecord };
}
export interface TeamInventoryDashboardForkReview {
  requestId: string;
  input: Omit<ForkInput, "requestId">;
  state: "pending" | "uncertain" | "acknowledged";
  resolution?: TeamInventoryForkResolution;
}
export interface TeamInventoryDashboardSavedState {
  drafts: TeamInventoryDashboardDraft[];
  reviews: TeamInventoryDashboardForkReview[];
}
export interface TeamInventoryDashboardPreview {
  requestId: string;
  review: Awaited<ReturnType<TeamInventoryRuntime["preview"]>>;
}
export interface TeamInventoryDashboardState {
  status?: TeamInventoryDashboardStatus;
  stocks: TeamInventoryDashboardStock[];
  readonly newestStockUpdateAt: string | null;
  records: TeamInventoryRecord[];
  pending: TeamInventoryRecord[];
  accepted: TeamInventoryRecord[];
  conflicts: TeamInventoryRecord[];
  failed: TeamInventoryRecord[];
  /** Every terminal request, including failed and conflicting requests. */
  history: TeamInventoryRecord[];
  drafts: TeamInventoryDashboardDraft[];
  reviews: TeamInventoryDashboardForkReview[];
  previews: TeamInventoryDashboardPreview[];
  comparison?: TeamInventoryDashboardComparison;
  /** The note whose open comparison a change outside the dashboard cleared; unset by the next comparison or resolution. */
  comparisonCleared?: string;
  enrollment?: TeamInventoryDashboardEnrollment;
  persistence?: TeamInventoryPersistenceReview;
  evidence?: TeamInventoryEvidenceReview;
  acceptedRevision?: VaultRevision;
  /** When a refresh last found every stock note matching the team record (ISO time); kept with acceptedRevision. */
  checkedAt?: string;
  forkResolutions: TeamInventoryForkResolution[];
  /** Stock notes that differ from the team record at the last refresh: changed outside Team inventory. */
  outsideChanges: string[];
  busy: string | null;
  stale: boolean;
  error?: { action: string; message: string };
  /** Counts changes to files under _molbio/team-requests/ (shared-folder requests); the dialog refreshes when it moves. */
  requestFiles?: number;
  /** requestFiles as it was when the lists were last read: a dialog opened later refreshes when files changed while it was closed. */
  requestFilesSeen?: number;
}
const copy = <T>(value: T): T => structuredClone(value);
const message = (error: unknown): string => error instanceof Error ? error.message : String(error);
const sameValue = sameTeamInventoryDashboardValue;
type ResolveInput = Parameters<TeamInventoryRuntime["resolve"]>[1];
const commandPath = (command: TeamInventoryCommand): string => command.kind === "register" ? command.item.path : command.path;
/** Actions during which the team hub itself writes stock notes or the team marker. */
const HUB_WRITES = new Set([
  "Apply reviewed request", "Keep or restore a change", "Recover interrupted requests", "Enable team inventory",
  "Record a stock note from setup", "Resume setup", "Repair reviewed local recovery", "Repair reviewed backup evidence",
]);
type ForkInput = Parameters<TeamInventoryRuntime["acknowledgeFork"]>[1];

export class TeamInventoryDashboard {
  private changes = 0;
  private stateMigrationFailed = false;
  private linkedPaths = new Set<string>();
  /** The note a keep or restore just wrote; its own vault event arrives after the action finishes and is not an outside change. */
  private ownWrite: { path: string; until: number } | null = null;
  private readonly listeners = new Set<(state: TeamInventoryDashboardState) => void>();
  private current: Omit<TeamInventoryDashboardState, "newestStockUpdateAt"> = {
    stocks: [], records: [], pending: [], accepted: [], conflicts: [], failed: [], history: [],
    drafts: [], reviews: [], previews: [], forkResolutions: [], outsideChanges: [], busy: null, stale: true,
  };
  constructor(private readonly options: {
    runtime: TeamInventoryDashboardRuntime;
    /** Trusted session supplied by the host; never taken from form actor fields. */
    context: unknown;
    newRequestId?: () => string;
    savedDrafts?: TeamInventoryDashboardDraft[];
    savedReviews?: TeamInventoryDashboardForkReview[];
    /** Host saves outside the synced vault. Must complete before first dispatch. */
    saveDrafts?: (drafts: TeamInventoryDashboardDraft[]) => Promise<void>;
    saveState?: (state: TeamInventoryDashboardSavedState) => Promise<void>;
    /** Pause automatic saves while the runtime atomically moves its local state folder. */
    beginStateMigration?: () => Promise<void>;
    /** Reload the reconciled state at the new location while saves remain paused. */
    finishStateMigration?: () => Promise<TeamInventoryDashboardSavedState>;
    /** Resume automatic saves only after the controller installed the reloaded state. */
    completeStateMigration?: () => void;
    /** Resume automatic saves when the runtime rejected the move before completing it. */
    cancelStateMigration?: () => void;
  }) {
    this.installSavedState({ drafts: options.savedDrafts ?? [], reviews: options.savedReviews ?? [] });
  }
  private installSavedState(value: TeamInventoryDashboardSavedState): void {
    const state = normalizeTeamInventoryDashboardSavedState(value);
    this.current.drafts = state.drafts;
    this.current.reviews = state.reviews;
  }
  snapshot(): TeamInventoryDashboardState {
    let newest: number | null = null;
    if (this.current.status?.mode === "follower") {
      for (const { updatedAt } of this.current.stocks) {
        if (updatedAt === undefined) continue;
        const time = new Date(updatedAt).getTime();
        if (Number.isFinite(time) && (newest === null || time > newest)) newest = time;
      }
    }
    return copy({ ...this.current, newestStockUpdateAt: newest === null ? null : new Date(newest).toISOString() });
  }
  exportDrafts(): TeamInventoryDashboardDraft[] { return copy(this.current.drafts); }
  exportState(): TeamInventoryDashboardSavedState { return {drafts:this.exportDrafts(),reviews:copy(this.current.reviews)}; }
  subscribe(listener: (state: TeamInventoryDashboardState) => void): () => void {
    this.listeners.add(listener); listener(this.snapshot()); return () => this.listeners.delete(listener);
  }
  private emit(): void { for (const listener of this.listeners) { try { listener(this.snapshot()); } catch { /* Rendering cannot change a recorded operation's outcome. */ } } }
  private persist(): Promise<void> {
    if (this.options.saveState) return this.options.saveState(this.exportState());
    if (this.current.reviews.length && this.options.saveDrafts) return Promise.reject(new Error("Fork reviews need dashboard review persistence before dispatch."));
    return this.options.saveDrafts?.(this.exportDrafts()) ?? Promise.resolve();
  }
  private newId(): string {
    const id = this.options.newRequestId?.() ?? `dashboard:${globalThis.crypto.randomUUID()}`;
    if (!id || this.current.drafts.some(draft => draft.requestId === id) || this.current.reviews.some(review=>review.requestId===id) || this.current.records.some(record => record.request.requestId === id)) throw new Error("A new unique inventory request ID is required.");
    return id;
  }
  private draft(requestId: string): TeamInventoryDashboardDraft {
    const draft = this.current.drafts.find(entry => entry.requestId === requestId);
    if (!draft) throw new Error("Inventory draft not found.");
    return draft;
  }
  private record(record: TeamInventoryRecord): void {
    this.current.records = [...this.current.records.filter(entry => entry.request.requestId !== record.request.requestId), copy(record)];
    this.groupRecords();
  }
  private matchesRecord(draft: TeamInventoryDashboardDraft, record: TeamInventoryRecord | undefined): boolean {
    return !!record?.request && record.request.requestId === draft.requestId && sameValue(record.request.command, draft.command);
  }
  private activeDraft(requestId: string): TeamInventoryDashboardDraft {
    const draft = this.draft(requestId);
    if (draft.state === "retired") throw new Error("This request was retired after review. Its original ID and intent remain in history.");
    return draft;
  }
  private groupRecords(): void {
    this.current.pending = this.current.records.filter(record => record.status === "pending");
    this.current.accepted = this.current.records.filter(record => record.status === "accepted");
    this.current.conflicts = this.current.records.filter(record => record.status === "conflict");
    this.current.failed = this.current.records.filter(record => record.status === "failed");
    this.current.history = this.current.records.filter(record => record.status !== "pending");
  }
  private async run<T>(action: string, operation: () => Promise<T>): Promise<T> {
    if (this.stateMigrationFailed) throw new Error("Reconnect completed, but the reconciled inventory drafts could not be reloaded. Restart Obsidian before using this dashboard again.");
    if (this.current.busy) throw new Error(`Wait for ${this.current.busy} to finish before starting another dashboard action.`);
    this.current.busy = action; this.current.error = undefined; this.emit();
    try { return await operation(); }
    catch (error) {
      if (action === "Preview request" && /(?:changed|moved or deleted) outside Team inventory/.test(message(error))) this.current.acceptedRevision = undefined;
      // Preview and comparison failures do not mark the view stale.
      if (action !== "Preview request" && action !== "Compare stock") this.current.stale = true;
      this.current.error = { action, message: message(error) };
      throw error;
    }
    finally { this.current.busy = null; this.emit(); }
  }
  /** A vault/sync event invalidates review tokens without creating any request. */
  markStale(): void { this.changes++; this.current.stale = true; this.current.acceptedRevision = undefined; this.current.previews = []; this.current.comparison = undefined; this.current.enrollment = undefined; this.emit(); }
  /** True for a path this dashboard shows or reviews: a listed stock note, a previewed, compared or requested note. */
  watches(path: string): boolean {
    const state = this.current;
    return this.linkedPaths.has(path) || state.stocks.some(stock => stock.path === path)
      || state.previews.some(preview => preview.review.plan.path === path)
      || state.comparison?.path === path
      || !!state.enrollment?.reviews.some(entry => entry.path === path)
      || state.records.some(record => record.status === "pending" && commandPath(record.request.command) === path);
  }
  /**
   * A stock note or the team marker changed. Only the preview, comparison or setup review of that note is cleared.
   * A write the team hub makes while it applies, restores or recovers a request is its own, not an outside change;
   * the refresh that follows still checks every note against the team record.
   */
  noteChanged(paths: string[]): void {
    if (this.current.busy && HUB_WRITES.has(this.current.busy)) return;
    const own = this.ownWrite;
    if (own && Date.now() < own.until && paths.every(path => path === own.path)) { this.ownWrite = null; return; }
    const touched = (path: string | null | undefined): boolean => !!path && paths.includes(path);
    this.changes++;
    this.current.stale = true;
    this.current.acceptedRevision = undefined;
    this.current.previews = this.current.previews.filter(preview => !touched(preview.review.plan.path));
    if (touched(this.current.comparison?.path)) { this.current.comparisonCleared = this.current.comparison?.path; this.current.comparison = undefined; }
    if (this.current.enrollment?.reviews.some(entry => touched(entry.path))) this.current.enrollment = undefined;
    if (paths.some(path => this.linkedPaths.has(path))) this.requestFilesChanged();
    this.emit();
  }
  /** A shared-folder request file arrived, changed or went: the dialog refreshes its member computers and requests. */
  requestFilesChanged(): void { this.current.requestFiles = (this.current.requestFiles ?? 0) + 1; this.emit(); }
  async refresh(): Promise<void> {
    return this.run("Refresh inventory", async () => {
      const changes = this.changes, files = this.current.requestFiles ?? 0;
      this.current.previews = []; this.current.comparison = undefined;
      this.current.acceptedRevision = undefined;
      // status() caches the marker and the closed record; reread both so a deleted or returned marker shows now.
      await this.options.runtime.refreshTeamFiles?.();
      this.current.status = copy(this.options.runtime.status());
      // Inventory notes may be listed on a follower, but their file copies do
      // not establish accepted authority state. Keep that distinction visible.
      const status = this.current.status;
      const results = await Promise.allSettled([
        this.options.runtime.stockPaths(),
        status.canOperate ? this.options.runtime.list(this.options.context) : Promise.resolve([] as TeamInventoryRecord[]),
        status.canOperate ? this.options.runtime.forkResolutions(this.options.context) : Promise.resolve([] as TeamInventoryForkResolution[]),
        status.canOperate ? this.options.runtime.acceptedSnapshot(this.options.context) : Promise.resolve(null),
      ]);
      if (results[0].status === "fulfilled") this.current.stocks = copy(results[0].value);
      if (results[1].status === "fulfilled") { this.current.records = copy(results[1].value); this.groupRecords(); this.current.requestFilesSeen = files; }
      if (results[2].status === "fulfilled") this.current.forkResolutions = copy(results[2].value);
      this.current.outsideChanges = [];
      // The runtime refuses a snapshot when a recorded note changed, and names the note in the error's changedPath field.
      // The dashboard never reads a path out of the message.
      const changedPath = results[3].status === "rejected" ? (results[3].reason as { changedPath?: unknown } | null)?.changedPath : undefined;
      if (typeof changedPath === "string" && changedPath) {
        this.current.outsideChanges = [changedPath];
        const name = this.current.stocks.find(stock => stock.path === changedPath)?.name || changedPath;
        throw new Error(`${name} changed outside Team inventory.${results[3].status === "rejected" && (results[3].reason as { waits?: unknown } | null)?.waits === false ? "" : " Review it before applying requests."}`);
      }
      const failure = results.find(result => result.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
      const accepted = results[3].status === "fulfilled" ? results[3].value : null;
      this.linkedPaths = new Set(accepted?.artifactHeads.map(head => head.path) ?? []);
      if (accepted) {
        const stocks = this.current.stocks;
        const changed = new Set([
          ...stocks.filter(stock => !accepted.heads.some(head => head.path === stock.path && head.revision === stock.revision)).map(stock => stock.path),
          ...accepted.heads.filter(head => !stocks.some(stock => stock.path === head.path)).map(head => head.path),
        ]);
        if (changed.size) {
          this.current.outsideChanges = [...changed];
          const names = [...changed].slice(0, 3).map(path => stocks.find(stock => stock.path === path)?.name || path);
          const more = changed.size > 3 ? ` and ${changed.size - 3} more` : "";
          throw new Error(`${names.join(", ")}${more} changed outside Team inventory. Review ${changed.size === 1 ? "it" : "them"} before applying requests.`);
        }
      }
      this.current.stale = !status.canOperate || changes !== this.changes;
      if (!this.current.stale && accepted) { this.current.acceptedRevision = accepted.ledgerRevision; this.current.checkedAt = new Date().toISOString(); }
      // The authority ledger now owns this exact intent. A missing, changed or
      // merely queued remote request is never enough to remove a local draft.
      this.current.drafts = this.current.drafts.filter(draft => !draft.sealed || draft.state === "retired" || !this.current.records.some(record => this.matchesRecord(draft, record)));
      // A refreshed list is an observation, never a new preview approval.
      this.current.previews = []; await this.persist();
    });
  }
  createDraft(command: TeamInventoryCommand, suppliedRequestId?: string): string {
    if (this.stateMigrationFailed) throw new Error("Restart Obsidian before editing inventory drafts after the reconnect reload failed.");
    if (this.current.busy) throw new Error("Wait for the current dashboard action to finish.");
    const requestId = suppliedRequestId ?? this.newId();
    if (!requestId || requestId.length>128 || /[\x00-\x1f]/.test(requestId)) throw new Error("A stable request ID of at most 128 characters is required.");
    const existing = this.current.drafts.find(draft=>draft.requestId===requestId);
    if (existing) {
      if (!sameValue(existing.command,command)) throw new Error("Request ID already belongs to a different draft body.");
      if (existing.state==="retired") throw new Error("This request was retired after review; its ID cannot be reused.");
      return requestId;
    }
    if (this.current.reviews.some(review=>review.requestId===requestId) || this.current.forkResolutions.some(review=>review.requestId===requestId)) throw new Error("Request ID already belongs to a review of conflicting changes.");
    const recorded = this.current.records.find(record=>record.request.requestId===requestId);
    if (recorded && !sameValue(recorded.request.command,command)) throw new Error("Request ID already belongs to a different canonical body.");
    this.current.drafts.push({ requestId, command: copy(command), sealed: !!recorded, state: recorded ? "submitted" : "editing" }); this.emit(); return requestId;
  }
  updateDraft(requestId: string, command: TeamInventoryCommand): void {
    if (this.stateMigrationFailed) throw new Error("Restart Obsidian before editing inventory drafts after the reconnect reload failed.");
    if (this.current.busy) throw new Error("Wait for the current dashboard action to finish.");
    const draft = this.draft(requestId);
    if (draft.sealed) throw new Error("This request has been prepared or sent. Retry its unchanged request ID; create a new draft for a different action.");
    draft.command = copy(command); this.emit();
  }
  discardDraft(requestId: string): void {
    if (this.stateMigrationFailed) throw new Error("Restart Obsidian before editing inventory drafts after the reconnect reload failed.");
    if (this.current.busy) throw new Error("Wait for the current dashboard action to finish.");
    if (this.draft(requestId).sealed) throw new Error("Keep submitted or uncertain requests until their recorded outcome is reviewed.");
    this.current.drafts = this.current.drafts.filter(draft => draft.requestId !== requestId); this.emit();
  }
  async saveDrafts(): Promise<void> { return this.run("Save inventory drafts", () => this.persist()); }
  async sealDraft(requestId: string): Promise<TeamInventoryDashboardDraft> {
    return this.run("Save request before queue submission", async () => {
      const draft = this.activeDraft(requestId); draft.sealed = true;
      if (draft.state === "editing") draft.state = "uncertain";
      await this.persist(); return copy(draft);
    });
  }
  async confirmQueuedDraft(requestId: string, confirmation: {requestId:string;pageId?:string}): Promise<void> {
    return this.run("Confirm queued request", async () => {
      const draft = this.activeDraft(requestId);
      if (!draft.sealed || confirmation.requestId !== requestId) throw new Error("Queue confirmation must match the saved sealed request ID.");
      draft.state = "queued"; draft.queueConfirmation = copy(confirmation); await this.persist();
    });
  }
  async retireDraft(requestId: string, reason: string): Promise<void> {
    return this.run("Retire refused request after review", async () => {
      const draft = this.activeDraft(requestId), record = this.current.records.find(record => this.matchesRecord(draft,record));
      if (!draft.sealed || !reason.trim() || !record || record.executing || !["conflict","failed"].includes(record.status)) throw new Error("Retirement needs an explicit reason and the matching final team hub record. Absence or an uncertain queue response is not a refusal.");
      draft.state = "retired"; draft.retirement = {reason:reason.trim(),reviewedAt:new Date().toISOString(),record:copy(record)};
      await this.persist();
    });
  }
  async submitDraft(requestId: string): Promise<TeamInventoryRecord> {
    return this.run("Submit request", async () => {
      const draft = this.activeDraft(requestId); draft.sealed = true;
      await this.persist(); // Failure here sends nothing; the ID remains available for retry.
      let record: TeamInventoryRecord;
      try { record = await this.options.runtime.submit(this.options.context, { requestId, command: copy(draft.command) }); }
      catch (error) { draft.state = "uncertain"; await this.persist().catch(() => {}); throw error; }
      draft.state = "submitted"; this.record(record); this.current.stale = true; await this.persist(); return copy(record);
    });
  }
  async previewRequest(requestId: string): Promise<TeamInventoryDashboardPreview> {
    return this.run("Preview request", async () => {
      const changes = this.changes;
      this.current.previews = []; // FIX19 L1: one request is under review at a time.
      const review = await this.options.runtime.preview(this.options.context, requestId), preview = { requestId, review: copy(review) };
      if (changes !== this.changes) throw new Error("Inventory changed during preview; preview the request again.");
      this.current.previews.push(preview); return copy(preview);
    });
  }
  async applyRequest(requestId: string): Promise<TeamInventoryRecord> {
    return this.run("Apply reviewed request", async () => {
      if (this.current.drafts.some(draft=>draft.requestId===requestId && draft.state==="retired")) throw new Error("This reviewed request was retired; its ID cannot be reused.");
      const preview = this.current.previews.find(entry => entry.requestId === requestId);
      if (!preview) throw new Error("Preview this request before applying it.");
      // Keep this exact token on uncertain transport failure. Retrying the
      // same ID asks the runtime for its existing result, never a new use.
      let record: TeamInventoryRecord;
      const draft = this.current.drafts.find(draft => draft.requestId === requestId);
      try { record = await this.options.runtime.apply(this.options.context, requestId, preview.review.token); }
      catch (error) { if (draft) { draft.state = "uncertain"; await this.persist().catch(() => {}); } throw error; }
      if (draft) draft.state = "submitted";
      this.record(record); this.current.previews = []; this.current.stale = true; await this.persist(); return copy(record);
    });
  }
  async compare(pathOrItemId: string): Promise<TeamInventoryDashboardComparison> {
    return this.run("Compare stock", async () => {
      const changes = this.changes;
      this.current.comparison = undefined; this.current.comparisonCleared = undefined;
      const comparison = await this.options.runtime.compare(this.options.context, pathOrItemId);
      if (changes !== this.changes) throw new Error("Inventory changed during comparison; compare it again.");
      this.current.comparison = copy(comparison); return copy(comparison);
    });
  }
  /** Capture the comparison, including absence; the runtime checks admin access and CAS. */
  createResolutionDraft(action: "adopt" | "revert", reason: string): string {
    const review = this.current.comparison;
    if (!review) throw new Error("Compare the current stock before resolving it.");
    if (action === "adopt") {
      if (!review.currentRevision && !canonicalInventoryStockList(review.path, review.expectedSource ?? "")) throw new Error("A missing note cannot be kept.");
      return this.createDraft({ kind: "adopt", path: review.path, reviewedRevision: review.currentRevision!, reason,
        ...("previousPath" in review && review.previousPath ? { previousPath: review.previousPath } : {}) });
    }
    if (review.artifact && (!teamInventoryRestorableArtifact(review.path) || review.expectedSource === null) || !review.expectedRevision) throw new Error("A stock revert needs its latest accepted backup. Review artifacts through their own editor.");
    return this.createDraft({ kind: "revert", path: review.path, reviewedRevision: review.currentRevision, backupRevision: review.expectedRevision, reason });
  }
  async resolveDraft(requestId: string): Promise<TeamInventoryRecord> {
    return this.run("Keep or restore a change", async () => {
      const draft = this.activeDraft(requestId), command = draft.command;
      if (command.kind !== "adopt" && command.kind !== "revert") throw new Error("Select an adoption or revert draft.");
      draft.sealed = true; await this.persist();
      const input: ResolveInput = { requestId, path: command.path, action: command.kind, reviewedRevision: command.reviewedRevision, reason: command.reason,
        ...(command.kind === "revert" ? { backupRevision: command.backupRevision } : command.previousPath ? { previousPath: command.previousPath } : {}) };
      let record: TeamInventoryRecord;
      try { record = await this.options.runtime.resolve(this.options.context, input); }
      catch (error) { draft.state = "uncertain"; await this.persist().catch(() => {}); throw error; }
      draft.state = "submitted"; this.record(record); this.current.stale = true; this.current.comparison = undefined; this.current.comparisonCleared = undefined;
      this.ownWrite = { path: command.path, until: Date.now() + 3000 };
      await this.persist(); return copy(record);
    });
  }
  private registerForkReview(input: ForkInput): string {
    if (this.stateMigrationFailed) throw new Error("Restart Obsidian before editing inventory drafts after the reconnect reload failed.");
    if (this.current.busy) throw new Error("Wait for the current dashboard action to finish.");
    const {requestId,...body} = copy(input), prior = this.current.reviews.find(review=>review.requestId===requestId);
    if (prior) { if (!sameValue(prior.input,body)) throw new Error("Fork review ID belongs to a different reviewed branch set."); return requestId; }
    if (!requestId || this.current.drafts.some(draft=>draft.requestId===requestId) || this.current.records.some(record=>record.request.requestId===requestId)) throw new Error("A new unique review request ID is required.");
    this.current.reviews.push({requestId,input:body,state:"pending"}); this.emit(); return requestId;
  }
  createForkReview(input: Omit<ForkInput,"requestId">): string { return this.registerForkReview({...copy(input),requestId:this.newId()}); }
  /** Compatibility entry point; the supplied stable ID is now persisted too. */
  async acknowledgeFork(input: ForkInput): Promise<TeamInventoryForkResolution> {
    return this.acknowledgeForkReview(this.registerForkReview(input));
  }
  async acknowledgeForkReview(requestId: string): Promise<TeamInventoryForkResolution> {
    return this.run("Acknowledge conflicting changes", async () => {
      const review = this.current.reviews.find(review=>review.requestId===requestId);
      if (!review) throw new Error("Saved review of conflicting changes not found.");
      await this.persist();
      let result: TeamInventoryForkResolution;
      try { result = await this.options.runtime.acknowledgeFork(this.options.context,{...copy(review.input),requestId}); }
      catch (error) { review.state="uncertain"; await this.persist().catch(()=>{}); throw error; }
      review.state="acknowledged"; review.resolution=copy(result);
      this.current.forkResolutions = [...this.current.forkResolutions.filter(resolution=>resolution.requestId!==requestId),copy(result)];
      this.current.stale = true; await this.persist(); return copy(result);
    });
  }
  async recover(): Promise<TeamInventoryRecord[]> {
    return this.run("Recover interrupted requests", async () => {
      const records = await this.options.runtime.recover(this.options.context);
      for (const record of records) {
        this.record(record);
        const draft = this.current.drafts.find(draft => draft.requestId === record.request.requestId);
        if (draft) draft.state = "submitted";
      }
      this.current.previews = []; this.current.stale = true; await this.persist(); return copy(records);
    });
  }
  /** Declines a waiting, failed or conflicting request on the team hub; it leaves the queue and stays in History. */
  async decline(requestId: string, reason: string): Promise<TeamInventoryRecord> {
    return this.run("Decline request", async () => {
      const record = await this.options.runtime.decline(this.options.context, { requestId, reason });
      this.record(record);
      this.current.previews = this.current.previews.filter(preview => preview.requestId !== requestId);
      return copy(record);
    });
  }
  async enable(name: string): Promise<void> { return this.run("Enable team inventory", async () => { await this.options.runtime.enable(name); this.current.status = copy(this.options.runtime.status()); this.current.stale = true; }); }
  /** Local dashboard only: the team hub puts a deleted team marker back. */
  async restoreMarker(): Promise<{ running: boolean; message: string }> { return this.repair("Put the team file back", runtime => runtime.restoreMarker?.()); }
  /** Local dashboard only: deletes a marker whose team was turned off. */
  async removeStaleMarker(): Promise<void> { await this.repair("Remove the old team file", async runtime => { await runtime.removeStaleMarker?.(); return { running: false, message: "" }; }); }
  /** Local dashboard only: the hub's vault moved to this disk; reconnect its settings here. */
  async rebindAsHub(): Promise<{ running: boolean; message: string }> {
    return this.run("Reconnect as the team hub", async () => {
      // Persist this location first, then stop subscription saves until the
      // runtime has reconciled and moved both local state files.
      await this.persist();
      await this.options.beginStateMigration?.();
      let runtimeFinished = false;
      try {
        const result = await this.options.runtime.rebindAsHub?.();
        if (!result) throw new Error("Reconnect as the team hub is not available in this version of the team runtime.");
        runtimeFinished = true;
        const saved = await this.options.finishStateMigration?.();
        if (saved) this.installSavedState(saved);
        this.options.completeStateMigration?.();
        await this.options.runtime.refreshTeamFiles?.();
        this.current.status = copy(this.options.runtime.status());
        this.current.stale = true;
        await this.persist();
        return result;
      } catch (error) {
        // Once the folder move succeeded, a failed reload must stay suspended:
        // saving the old in-memory view would recreate the original data loss.
        const stateMayHaveMoved = runtimeFinished || (error as { teamInventoryStateMoved?: unknown } | null)?.teamInventoryStateMoved === true;
        if (!stateMayHaveMoved) this.options.cancelStateMigration?.();
        else this.stateMigrationFailed = true;
        throw error;
      }
    });
  }
  private repair(action: string, call: (runtime: TeamInventoryDashboardRuntime) => Promise<{ running: boolean; message: string } | undefined> | undefined): Promise<{ running: boolean; message: string }> {
    return this.run(action, async () => {
      const result = await call(this.options.runtime);
      if (!result) throw new Error(`${action} is not available in this version of the team runtime.`);
      await this.options.runtime.refreshTeamFiles?.();
      this.current.status = copy(this.options.runtime.status());
      this.current.stale = true;
      return result;
    });
  }
  async reconnectAuthority(): Promise<{ recovered: boolean; message: string }> { return this.run("Reconnect the team hub", async () => { const result = await this.options.runtime.reconnectAuthority(); this.current.status = copy(this.options.runtime.status()); this.current.stale = true; return result; }); }
  async reviewEnrollment(): Promise<TeamInventoryDashboardEnrollment> {
    return this.run("Review interrupted setup", async () => { const result = await this.options.runtime.reviewEnrollment(this.options.context); this.current.enrollment = copy(result); return copy(result); });
  }
  async resolveEnrollment(path: string, reason: string): Promise<TeamInventoryRecord> {
    return this.run("Record a stock note from setup", async () => {
      const entry = this.current.enrollment?.reviews.find(entry => entry.path === path);
      if (!entry?.currentRevision) throw new Error("Review the note from setup before recording it.");
      const result = await this.options.runtime.resolveEnrollment(this.options.context, { path, reason, reviewedRevision: entry.currentRevision });
      this.record(result); this.current.enrollment = undefined; this.current.stale = true; return copy(result);
    });
  }
  async resumeEnrollment(): Promise<void> { return this.run("Resume setup", async () => { await this.options.runtime.resumeSetup(); this.current.status = copy(this.options.runtime.status()); this.current.enrollment = undefined; this.current.stale = true; }); }
  async reviewPersistence(): Promise<TeamInventoryPersistenceReview> {
    return this.run("Review local recovery", async () => { const result = await this.options.runtime.persistenceAction(this.options.context, "review") as TeamInventoryPersistenceReview; this.current.persistence = copy(result); return copy(result); });
  }
  async repairPersistence(): Promise<void> {
    return this.run("Repair reviewed local recovery", async () => {
      if (!this.current.persistence) throw new Error("Review the local team records before repairing them.");
      await this.options.runtime.persistenceAction(this.options.context, "repair", { review: copy(this.current.persistence) });
      this.current.persistence = undefined; this.current.previews = []; this.current.stale = true;
    });
  }
  async reviewEvidence(revision: VaultRevision): Promise<TeamInventoryEvidenceReview> {
    return this.run("Review backup evidence", async () => { const result = await this.options.runtime.persistenceAction(this.options.context, "review-evidence", { revision }) as TeamInventoryEvidenceReview; this.current.evidence = copy(result); return copy(result); });
  }
  async repairEvidence(source: string): Promise<void> {
    return this.run("Repair reviewed backup evidence", async () => {
      if (!this.current.evidence) throw new Error("Review the backup evidence before repairing it.");
      await this.options.runtime.persistenceAction(this.options.context, "repair-evidence", { review: copy(this.current.evidence), source });
      this.current.evidence = undefined; this.current.previews = []; this.current.stale = true;
    });
  }
}

/** The palette state a team inventory command depends on; every field is already in memory. */
export interface TeamInventoryPaletteState {
  mode: "single" | "authority" | "follower" | "unavailable";
  status: { canOperate?: boolean; enrollmentPending?: boolean } | null;
}

/**
 * Whether a team inventory command applies to this vault's state, so the palette lists only those.
 * Command IDs never change (hotkeys bind to them); only their names and availability do.
 */
export function teamInventoryCommandApplies(id: string, state: TeamInventoryPaletteState): boolean {
  const hub = state.mode === "authority";
  switch (id) {
    case "team-inventory-dashboard": return true;
    case "team-inventory-enable-authority": return state.mode === "single";
    case "team-inventory-resume-setup": return state.status?.enrollmentPending === true;
    case "team-inventory-operator-credential":
    case "team-inventory-admin-credential":
    case "team-inventory-notion-host-credential": return hub;
    case "team-inventory-reconnect": return hub && !!state.status && state.status.canOperate !== true && state.status.enrollmentPending !== true;
    case "team-inventory-follower-credential":
    case "team-inventory-follower-host-credential": return state.mode === "follower";
    default: return false;
  }
}
