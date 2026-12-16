import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { buildNotionSyncDryRun, buildNotionSyncApplyPlan, buildNotionSyncPullback, NOTION_DATA_SOURCE_SPECS, notionPropertyNameToFieldKey, type NotionRemoteRow, type NotionSyncApplyRequest, type NotionSyncRecord } from "../../../src/notion-sync";
import { NotionRestClient, readNotionPropertyValue } from "./client";
import { ensureLocalNotionWorkspace } from "./sync";
import type { TeamSyncTransport } from "./transport";
export type { TeamSyncTransport } from "./transport";

export type InventoryRequest = { requestId: string; pageId: string; creatorId: string; lastEditorId:string; status: string; itemId: string; intent: "delta" | "absolute"; amount: string; reason: string; expectedRevision?: string };
export const CHANGE_ALREADY_APPLIED="Change already applied. Add a new row with a new Request ID.";
export const APPLIED_ROW_EDITED="Change already applied; row edited afterwards: Write it again or Stop trying.";
export type InventoryRequestDraft = Omit<InventoryRequest,"pageId"|"creatorId"|"lastEditorId"|"status">;
type PublicationRequest = NotionSyncApplyRequest & { dataSourceId: string } & (
  | { action: "create_page"; body: { properties: Record<string, unknown> } }
  | { action: "update_page"; notionPageId: string; body: { properties: Record<string, unknown> } }
  | { action: "archive_page"; notionPageId: string; body: { archived: true } }
);
type Entry = { request: PublicationRequest; before?: NotionRemoteRow; phase: "pending" | "inflight" | "done" | "needs-review" | "abandoned"; resultId?: string; reason?: string; ambiguous?: boolean };
type PublishedRef={molbioId:string;kind:string;sourcePath?:string;sourceHash:string};
type ApplyOptions = {
  ledgerRevision?: string;
  readCurrentSnapshot?: () => Promise<{records: NotionSyncRecord[]; ledgerRevision: string}>;
  readCurrentRecords?: () => Promise<NotionSyncRecord[]>;
  readCurrentLedgerRevision?: () => Promise<string>;
};
type Run = { id: string; createdAt: string; snapshotAt?:string; ledgerRevision?:string; recordsHash: string; sourceRevisions?:Record<string,string>; sources?:PublishedRef[]; publishedAtPreview?:PublishedRef[]; skippedPresent?:string[]; skippedArchived?:string[]; skippedBefore?:NotionRemoteRow[]; skippedArchiveBefore?:Record<string,{pageId:string;dataSourceId:string}>; needsRefresh?:boolean; entries: Entry[]; warnings: string[]; conflicts: unknown[] };
/**
 * `row` is the digest of the request as read when its stock change was accepted. An entry with no `row` (saved by an earlier
 * version) is held for review. `abandoned` and `rewritten` record the operator and the time of those explicit actions.
 */
type Ack = {
  requestId:string; pageId:string; fingerprint:string; result:string; afterRevision:string;
  phase:"inflight"|"done"|"needs-review"|"abandoned"; row?:string; matches?:boolean;
  abandoned?:{by:string; at:string}; rewritten?:{by:string; at:string}; error?:string;
};
export type AcknowledgementOutcome = "done" | "pending" | "review" | "abandoned";
type AcknowledgementPlan = "confirm" | "write" | "review" | "unreadable";
/** Apply distinguishes a write from confirming an existing receipt; a preview reports what apply would do. */
export type AcknowledgementReport = "written" | "confirmed" | "pending" | "review" | "abandoned" | "would-confirm" | "would-write" | "needs-review";
const PREVIEW_REPORT: Record<AcknowledgementPlan, AcknowledgementReport> = {
  confirm: "would-confirm",
  write: "would-write",
  review: "needs-review",
  unreadable: "pending",
};
type Submission = { request:InventoryRequestDraft; fingerprint:string; phase:"inflight"|"done"|"needs-review"|"abandoned"; pageId?:string };
export type HostPublicationLookup={dataSourceId:string;molbioId:string;hasMore:false;rows:NotionRemoteRow[]};
export type HostArchiveEvidence={pageId:string;dataSourceId:string;archived:true};
type Retirement = { molbioId:string; kind:string; pageId:string; retiredAt:string; retiredBy:string; reason:string };
type State = { version: 1; connectionId?: string; parentPageId?: string; queueOnlySourceId?:string; workspaceId?: string; setupPending?: boolean; mappings: Record<string,string>; baselines: Record<string,NotionRemoteRow>; published?:PublishedRef[]; retired?:Retirement[]; propertyIds?:Record<string,Record<string,string>>; runs: Run[]; acks?:Ack[]; submissions?:Submission[] };
const emptyState = (): State => ({ version: 1, mappings: {}, baselines: {}, runs: [] });
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function field(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

function stringField(value: unknown, key: string): string {
  const item = field(value, key);
  return typeof item === "string" ? item : "";
}

function isPublicationRequest(request: unknown): request is PublicationRequest {
  if (!isRecord(request) || !isRecord(request.body) || !stringField(request, "dataSourceId")
    || !stringField(request, "dataSourceSpecId") || !stringField(request, "molbioId") || !stringField(request, "path")) return false;
  if (request.action === "create_page") return request.method === "POST" && isRecord(request.body.properties);
  if (request.method !== "PATCH" || !stringField(request, "notionPageId")) return false;
  return request.action === "archive_page" ? request.body.archived === true
    : request.action === "update_page" && isRecord(request.body.properties);
}

function isSyncState(value: unknown): value is State {
  return isRecord(value) && value.version === 1 && isRecord(value.mappings)
    && Object.values(value.mappings).every(id => typeof id === "string")
    && isRecord(value.baselines) && Array.isArray(value.runs)
    && value.runs.every((run: unknown) => isRecord(run) && Array.isArray(run.entries)
      && run.entries.every((entry: unknown) => isPublicationRequest(field(entry, "request"))))
    && (value.acks === undefined || (Array.isArray(value.acks) && value.acks.every((ack: unknown) =>
      isRecord(ack) && !!stringField(ack, "requestId") && !!stringField(ack, "pageId")
      && typeof ack.result === "string" && typeof ack.afterRevision === "string"
      && ["inflight", "done", "needs-review", "abandoned"].includes(stringField(ack, "phase")))));
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([,v])=>v!==undefined).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,canonical(v)]));
  return value;
}
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
const same = (a: unknown,b: unknown) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

/** A private, local state directory. A held lock is never automatically stolen. */
export class DurableNotionSync {
  private readonly directory: string;
  constructor(directory: string, private readonly transport: TeamSyncTransport) {
    if (!directory || !directory.startsWith("/")) throw new Error("An absolute private state directory is required.");
    this.directory = resolve(directory);
  }
  private async locked<T>(fn: (state: State, save: () => Promise<void>) => Promise<T>): Promise<T> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const lock = join(this.directory, ".lock");
    let handle;
    try { handle = await open(lock, "wx", 0o600); }
    catch (error) { if (field(error, "code") === "EEXIST") throw new Error("Notion sync state is locked. Stop the other process; investigate an interrupted owner before removing the lock."); throw error; }
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
      await handle.sync();
      let parsed: unknown;
      try { parsed = JSON.parse(await readFile(join(this.directory,"state.json"),"utf8")); }
      catch (error) { if (field(error, "code") === "ENOENT") parsed = emptyState(); else throw new Error("Notion sync state is unreadable; restore from backup before continuing."); }
      if (!isSyncState(parsed)) throw new Error("Notion sync state has an unsupported format.");
      const state = parsed;
      const save = async () => {
        for(const ack of state.acks ?? []) if(ack.phase === "done") delete ack.error;
        const temp = join(this.directory, `.state-${randomUUID()}.tmp`);
        const file = await open(temp,"wx",0o600);
        try { await file.writeFile(JSON.stringify(state,null,2)+"\n"); await file.sync(); } finally { await file.close(); }
        await rename(temp,join(this.directory,"state.json"));
        const dir = await open(this.directory,"r"); try { await dir.sync(); } finally { await dir.close(); }
      };
      return await fn(state,save);
    } finally { await handle.close(); await rm(lock, { force: true }); }
  }
  private async verifyIdentity(state: State) {
    if (!state.connectionId || (!state.parentPageId && !state.queueOnlySourceId)) throw new Error("Connect an explicitly selected parent or request source and connection first.");
    const identity = await this.transport.identity();
    if (!identity.connectionId || identity.connectionId !== state.connectionId || (state.workspaceId && identity.workspaceId !== state.workspaceId)) throw new Error("Notion connection identity does not match the connected state.");
  }
  async connect(input: { expectedConnectionId: string; parentPageId?: string; queueOnlySourceId?:string; expectedWorkspaceId?: string }) {
    return this.locked(async (state,save) => {
      if (!input.expectedConnectionId?.trim() || (!input.parentPageId?.trim() && !input.queueOnlySourceId?.trim()) || (input.parentPageId && input.queueOnlySourceId)) throw new Error("An expected connection ID and one selected parent or request source are required.");
      const identity = await this.transport.identity();
      if (identity.connectionId !== input.expectedConnectionId || (input.expectedWorkspaceId && identity.workspaceId !== input.expectedWorkspaceId)) throw new Error("Connection identity mismatch or workspace mismatch.");
      if ((state.connectionId && state.connectionId !== identity.connectionId) || (state.parentPageId && state.parentPageId !== input.parentPageId) || (state.queueOnlySourceId && state.queueOnlySourceId!==input.queueOnlySourceId)) throw new Error("This state directory already belongs to another connection or selected source.");
      state.connectionId = identity.connectionId; state.parentPageId = input.parentPageId;state.queueOnlySourceId=input.queueOnlySourceId; state.workspaceId = identity.workspaceId; await save(); return { ...identity, parentPageId:state.parentPageId,queueOnlySourceId:state.queueOnlySourceId, identityStrength:identity.workspaceId ? "connection-and-provider-workspace" : state.parentPageId?"connection-and-selected-parent":"connection-and-selected-source" };
    });
  }
  async setup(input: { mappings: Record<string,string> }) {
    return this.locked(async (state,save) => {
      await this.verifyIdentity(state);
      if(state.queueOnlySourceId && (Object.keys(input.mappings).length!==1 || input.mappings["inventory-requests"]!==state.queueOnlySourceId))throw new Error("The request source differs from the selected queue-only connection.");
      if (same(state.mappings,input.mappings)) {
        const propertyIds = await this.preflight(input.mappings, state.propertyIds);
        if (!state.propertyIds && Object.keys(propertyIds).length) {
          state.propertyIds = propertyIds;
          await save();
        }
        return {mappings:state.mappings};
      }
      if (state.runs.some(run=>run.entries.some(entry=>entry.phase!=="done" && entry.phase!=="abandoned"))) throw new Error("Resolve outstanding runs before changing data-source mappings.");
      const ids = Object.values(input.mappings);
      if (!ids.length || ids.some(id => !id?.trim()) || new Set(ids).size !== ids.length) throw new Error("Mappings must name distinct data sources.");
      const propertyIds = await this.preflight(input.mappings);
      state.mappings = { ...input.mappings }; state.propertyIds = propertyIds; state.setupPending=false; await save(); return { mappings: state.mappings };
    });
  }
  async setupFromParent(input: { databaseId?: string } = {}) {
    return this.locked(async (state,save) => {
      await this.verifyIdentity(state);
      if(!state.parentPageId)throw new Error("Workspace creation requires an explicitly selected parent page.");
      if (!this.transport.setup) throw new Error("Transport does not support workspace creation.");
      if (Object.keys(state.mappings).length) throw new Error("This state already has mappings; use explicit setup mappings to change them.");
      if (state.setupPending) throw new Error("A setup attempt was interrupted or failed. Inspect the remote workspace and explicitly map reviewed sources; automatic setup cannot safely replay uncertain creates.");
      state.setupPending=true; await save();
      const mappings=await this.transport.setup(state.parentPageId,input.databaseId);
      const ids=await this.preflight(mappings); state.mappings=mappings; state.propertyIds=ids; state.setupPending=false; await save(); return {mappings};
    });
  }
  /**
   * Compare each mapped source with its spec: property types, the property IDs recorded at setup, and the
   * options of each status or select property the sync writes. A mismatch refuses the plan as stale.
   * Returns the current property IDs when the transport reports them.
   */
  private async preflight(mappings: Record<string,string>, recorded?: Record<string,Record<string,string>>): Promise<Record<string,Record<string,string>>> {
    const ids: Record<string,Record<string,string>> = {};
    for (const [specId,id] of Object.entries(mappings)) {
      const spec = NOTION_DATA_SOURCE_SPECS.find(spec => spec.id === specId);
      if (!spec) throw new Error(`Unknown data source spec ${specId}.`);
      const details = this.transport.schemaDetails ? await this.transport.schemaDetails(id) : undefined;
      const schema = details ? Object.fromEntries(Object.entries(details).map(([name, detail]) => [name, detail.type])) : await this.transport.schema(id);
      for (const property of spec.propertySchema) if (schema[property.name] !== property.type) throw new Error(`${specId}.${property.name} requires ${property.type}; found ${schema[property.name] ?? "missing"}.`);
      if (!details) continue;
      ids[id] = {};
      for (const property of spec.propertySchema) {
        const current = details[property.name];
        const setupId = recorded?.[id]?.[property.name];
        if (setupId && current.id !== setupId) {
          throw new Error(`The plan is stale: ${specId}.${property.name} is a different property than at setup (its property ID changed). Review the schema and map it again.`);
        }
        if (current.id) ids[id][property.name] = current.id;
        for (const option of WRITTEN_OPTIONS[specId]?.[property.name] ?? []) {
          if (!current.options?.includes(option)) throw new Error(`The plan is stale: ${specId}.${property.name} has no "${option}" option, which the sync writes.`);
        }
      }
    }
    return ids;
  }
  private async requestSchema(state: State, dataSourceId: string) {
    await this.preflight({"inventory-requests": dataSourceId}, state.propertyIds);
  }
  async preview(records: NotionSyncRecord[], options: {asOf?:string;ledgerRevision?:string;hostLookups?:HostPublicationLookup[];publishedAtPreview?:PublishedRef[]} = {}) {
    return this.locked(async (state,save) => {
      await this.verifyIdentity(state); await this.preflight(state.mappings, state.propertyIds);
      if (state.runs.some(run=>run.entries.some(entry=>entry.phase==="inflight" || (entry.phase==="needs-review" && entry.ambiguous)))) throw new Error("Reconcile uncertain prior writes before preparing a new run.");
      const rows: NotionRemoteRow[] = [];
      for (const record of records) {
        if (record.kind === "inventory-request" || record.kind === "inventory-requests") throw new Error("Inventory requests are provider-created queue entries, not publish records.");
        if (!record.sourceHash?.trim()) throw new Error(`A source hash is required for ${record.molbioId}.`);
        const spec = NOTION_DATA_SOURCE_SPECS.find(s => s.kind === record.kind || s.id === record.kind);
        if (!spec || !state.mappings[spec.id]) throw new Error(`No mapped schema for ${record.kind}.`);
        const row = options.hostLookups ? hostLookup(options.hostLookups,state.mappings[spec.id],record.molbioId) : await this.transport.find(state.mappings[spec.id],record.molbioId);
        if (row || !record.archived) assertPublishedPage(state, record.molbioId, row);
        if (row) rows.push(row);
      }
      if(options.hostLookups && options.hostLookups.length!==records.length)throw new Error("A complete unique provider lookup is required for every source record.");
      const dry = buildNotionSyncDryRun({ records, remoteRows: rows, dataSourceMappings: state.mappings });
      // Operators explicitly accepted the missing page, so its retired reference needs no archive proof.
      const retiredOnly = new Set((state.retired ?? []).map(entry => entry.molbioId).filter(id => !(state.published ?? []).some(entry => entry.molbioId === id)));
      const plan = buildNotionSyncApplyPlan(dry);
      const entries = plan.requests.map((request): Entry => {
        if (!isPublicationRequest(request)) throw new Error("No valid mapped publication target. Review the data source and preview again.");
        return { request, before: rows.find(row => row.molbioId === request.molbioId), phase: "pending" };
      });
      const snapshotAt=options.asOf && Number.isFinite(Date.parse(options.asOf)) ? new Date(options.asOf).toISOString() : undefined;
      const run: Run = { id: randomUUID(), createdAt: new Date().toISOString(), snapshotAt, ledgerRevision:options.ledgerRevision, recordsHash: digest(records), sourceRevisions:Object.fromEntries(records.map(record=>[record.molbioId,record.sourceHash!])), sources:records.map(({molbioId,kind,sourcePath,sourceHash})=>({molbioId,kind,sourcePath,sourceHash:sourceHash!})), skippedPresent:dry.items.filter(item=>item.action==="skip" && item.notionPageId).map(item=>item.molbioId), skippedArchived:dry.items.filter(item=>item.action==="skip" && records.find(record=>record.molbioId===item.molbioId)?.archived && !retiredOnly.has(item.molbioId)).map(item=>item.molbioId), skippedBefore:dry.items.filter(item=>item.action==="skip" && item.notionPageId).map(item=>rows.find(row=>row.molbioId===item.molbioId)!), entries, warnings: plan.warnings, conflicts: dry.items.filter(item=>item.action === "conflict") };
      if(options.hostLookups)run.publishedAtPreview=structuredClone(options.publishedAtPreview??[]);const skippedArchiveTargets=(run.skippedArchived??[]).map(molbioId=>{const source=run.sources?.find(record=>record.molbioId===molbioId),spec=NOTION_DATA_SOURCE_SPECS.find(item=>item.kind===source?.kind || item.id===source?.kind),dataSourceId=spec && state.mappings[spec.id],before=state.baselines[molbioId];return before?.notionPageId && before.molbioId===molbioId && before.dataSourceId===dataSourceId ? {molbioId,pageId:before.notionPageId,dataSourceId,unresolved:false} : {molbioId,unresolved:true};});run.skippedArchiveBefore=Object.fromEntries(skippedArchiveTargets.filter(target=>!target.unresolved).map(target=>[target.molbioId,{pageId:target.pageId!,dataSourceId:target.dataSourceId!}]));state.runs.push(run); await save();return { runId: run.id, asOf:run.snapshotAt, ledgerRevision:run.ledgerRevision, previewedAt:run.createdAt, sourceRevisions:run.sourceRevisions, dryRun: dry, ...(options.hostLookups?{skippedArchiveTargets}:{}) };
    });
  }
  /** Reserve a single externally performed write before the host touches Notion. */
  async reserveHostPublication(runId:string,index:number,lookup:HostPublicationLookup,currentRecords:NotionSyncRecord[],ledgerRevision:string) {
    return this.locked(async(state,save)=>{
      await this.verifyIdentity(state);await this.preflight(state.mappings, state.propertyIds);const run=state.runs.find(x=>x.id===runId),entry=run?.entries[index];
      if(!run || !entry || entry.phase!=="pending")throw new Error("Publication entry is not pending; reconcile before retry.");
      if(state.runs.some(other=>other.entries.some(item=>item.phase==="inflight" || (item.phase==="needs-review" && item.ambiguous))))throw new Error("Reconcile uncertain publication writes before preparing another.");
      if(digest(currentRecords)!==run.recordsHash || !run.ledgerRevision || ledgerRevision!==run.ledgerRevision){run.needsRefresh=true;await save();throw new Error("Authority snapshot changed; preview again.");}
      const req=entry.request;if(state.mappings[req.dataSourceSpecId]!==req.dataSourceId)throw new Error("Mapped source changed; preview again.");const row=hostLookup([lookup],req.dataSourceId,req.molbioId),before=entry.before;
      assertPublishedPage(state, req.molbioId, row);
      if(req.action==="create_page"?!!row:!row || !before || row.notionPageId!==before.notionPageId || (req.action==="archive_page"?!same(row,before):!same(row.sourceHash,before.sourceHash)||!sameWrittenFields(row,before,req.body.properties)))throw new Error("Remote row changed since preview; preview again.");
      entry.phase="inflight";entry.ambiguous=true;await save();return {runId,index,request:req,asOf:run.snapshotAt,ledgerRevision:run.ledgerRevision};
    });
  }
  /** A trusted host must show the complete current provider lookup after its write. */
  async observeHostPublication(runId:string,index:number,lookup:HostPublicationLookup,observedPageId:string,currentRecords:NotionSyncRecord[],ledgerRevision:string,archiveEvidence?:HostArchiveEvidence) {
    return this.locked(async(state,save)=>{
      await this.verifyIdentity(state);await this.preflight(state.mappings, state.propertyIds);const run=state.runs.find(x=>x.id===runId),entry=run?.entries[index];if(!run || !entry || entry.phase!=="inflight")throw new Error("No inflight publication awaits observation.");
      const req=entry.request,row=hostLookup([lookup],req.dataSourceId,req.molbioId);
      if(!observedPageId || (req.action==="archive_page"?!!row || observedPageId!==req.notionPageId || !archiveEvidence || archiveEvidence.pageId!==req.notionPageId || archiveEvidence.dataSourceId!==req.dataSourceId || archiveEvidence.archived!==true:!!archiveEvidence || !row || row.notionPageId!==observedPageId || (req.action!=="create_page" && row.notionPageId!==req.notionPageId) || !matchesProperties(row,req.body.properties))){entry.phase="needs-review";entry.reason="Observed provider state does not establish the reserved write; reconcile manually.";await save();throw new Error(entry.reason);}
      if(digest(currentRecords)!==run.recordsHash || ledgerRevision!==run.ledgerRevision)run.needsRefresh=true;
      entry.resultId=row?.notionPageId ?? req.notionPageId;entry.phase="done";entry.ambiguous=false;if(row)state.baselines[req.molbioId]=row;updatePublished(state,run,req.molbioId,req.action==="archive_page");await save();return {runId,index,pageId:entry.resultId,phase:"done",needsRefresh:run.needsRefresh===true};
    });
  }
  async recoverHostPublication(runId:string,index:number,lookup:HostPublicationLookup) {
    return this.locked(async(state,save)=>{await this.verifyIdentity(state);const entry=state.runs.find(x=>x.id===runId)?.entries[index];if(!entry || (entry.phase!=="inflight" && !(entry.phase==="needs-review" && entry.ambiguous)))throw new Error("No uncertain publication is awaiting recovery.");const row=hostLookup([lookup],entry.request.dataSourceId,entry.request.molbioId);entry.phase="needs-review";entry.resultId=row?.notionPageId;entry.reason="Provider outcome is uncertain; inspect evidence and explicitly reconcile or abandon.";await save();return {runId,index,phase:entry.phase,pageId:entry.resultId,reason:entry.reason};});
  }
  async hostRunPublished(runId:string) {return this.locked(async state=>{await this.verifyIdentity(state);const run=state.runs.find(item=>item.id===runId);if(!run?.publishedAtPreview)throw new Error("This host run has no pinned publication baseline; preview again.");return structuredClone(run.publishedAtPreview);});}
  async checkHostRunFreshness(runId:string,records:NotionSyncRecord[]|undefined,ledgerRevision:string|undefined) {return this.locked(async(state,save)=>{const run=state.runs.find(item=>item.id===runId);if(!run)throw new Error("Sync run not found.");if(!records || !ledgerRevision || digest(records)!==run.recordsHash || ledgerRevision!==run.ledgerRevision)run.needsRefresh=true;if(run.needsRefresh)await save();return {needsRefresh:run.needsRefresh===true};});}
  async finalizeHostPublication(runId:string,lookups:HostPublicationLookup[],currentRecords:NotionSyncRecord[],ledgerRevision:string,archiveEvidence:HostArchiveEvidence[] = []) {
    return this.locked(async(state,save)=>{await this.verifyIdentity(state);await this.preflight(state.mappings, state.propertyIds);const run=state.runs.find(x=>x.id===runId);if(!run || run.entries.some(entry=>entry.phase!=="done") || run.conflicts.length || run.needsRefresh)throw new Error("Finish all reviewed publication entries and resolve conflicts before finalizing.");
      if(!run.ledgerRevision || run.ledgerRevision!==ledgerRevision || digest(currentRecords)!==run.recordsHash)throw new Error("Authority snapshot changed; preview again before finalizing.");const present=run.skippedPresent??[],archived=run.skippedArchived??[];if(!run.skippedBefore || lookups.length!==present.length+archived.length)throw new Error("Fresh complete skipped-row evidence is required; preview again.");
      for(const id of present){const before=run.skippedBefore.find(row=>row.molbioId===id);if(!before || !same(hostLookup(lookups,before.dataSourceId,id),before))throw new Error("Skipped provider row changed; preview again.");}
      if(!Array.isArray(archiveEvidence) || archiveEvidence.length!==archived.length)throw new Error("Direct archived-page evidence is required for every skipped archive; retain its published reference and review. If Notion no longer returns the page, review it and use the retire-published-reference action.");
      for(const id of archived){const source=run.sources?.find(record=>record.molbioId===id);const spec=NOTION_DATA_SOURCE_SPECS.find(item=>item.kind===source?.kind || item.id===source?.kind),before=state.baselines[id],target=run.skippedArchiveBefore?.[id],dataSourceId=spec && state.mappings[spec.id];if(!dataSourceId || hostLookup(lookups,dataSourceId,id))throw new Error("Skipped archived provider row changed; preview again.");if(!target || !before?.notionPageId || before.molbioId!==id || before.dataSourceId!==dataSourceId || target.pageId!==before.notionPageId || target.dataSourceId!==dataSourceId)throw new Error("Previously published page identity is unavailable or changed; retain its published reference and review.");const matches=archiveEvidence.filter(evidence=>evidence?.pageId===target.pageId && evidence.dataSourceId===target.dataSourceId && evidence.archived===true);if(matches.length!==1)throw new Error("Direct archived-page evidence does not match the previously published page and source; retain its reference and review.");}
      for(const id of present){state.baselines[id]=run.skippedBefore.find(row=>row.molbioId===id)!;updatePublished(state,run,id,false);}for(const id of archived)updatePublished(state,run,id,true);await save();return {runId,finalized:true,tracked:present.length,removed:archived.length};});
  }
  async apply(runId: string, currentRecords: NotionSyncRecord[], options: ApplyOptions = {}) {
    return this.locked(async (state,save) => {
      await this.verifyIdentity(state); await this.preflight(state.mappings, state.propertyIds);
      const run = state.runs.find(run=>run.id===runId); if (!run) throw new Error("Sync run not found.");
      if (state.runs.some(other=>other.id!==runId && other.entries.some(entry=>entry.phase==="inflight" || (entry.phase==="needs-review" && entry.ambiguous)))) throw new Error("Reconcile uncertain prior writes before applying another run.");
      if (digest(currentRecords) !== run.recordsHash || (run.ledgerRevision && options.ledgerRevision!==run.ledgerRevision)) {run.needsRefresh=true;await save();throw new Error("Source records changed after preview; preview again.");}
      const sourceChange = async () => {
        try {
          const snapshot = options.readCurrentSnapshot ? await options.readCurrentSnapshot() : {
            records: await options.readCurrentRecords?.(),
            ledgerRevision: run.ledgerRevision && options.readCurrentLedgerRevision ? await options.readCurrentLedgerRevision() : options.ledgerRevision,
          };
          if ((options.readCurrentSnapshot || options.readCurrentRecords) && digest(snapshot.records) !== run.recordsHash) {
            return "Source records changed during apply; preview again.";
          }
          if (run.ledgerRevision && snapshot.ledgerRevision !== run.ledgerRevision) return "Authority ledger changed during apply; preview again.";
        } catch {
          return "Source could not be rechecked during apply; preview again.";
        }
      };
      for (const entry of run.entries) {
        if (entry.phase === "done") continue;
        if (entry.phase !== "pending") throw new Error("Run has an unresolved write; recover before applying.");
        const req = entry.request;
        if (state.mappings[req.dataSourceSpecId] !== req.dataSourceId) throw new Error("The mapped data source changed after preview; preview again.");
        const current = await this.transport.find(req.dataSourceId,req.molbioId);
        assertPublishedPage(state, req.molbioId, current);
        const before = entry.before;
        if (req.action === "create_page" ? Boolean(current) : !current || !before || current.notionPageId !== before.notionPageId || (req.action === "archive_page" ? !same(current,before) : !same(current.sourceHash,before.sourceHash) || !sameWrittenFields(current,before,req.body.properties))) {
          entry.phase = "needs-review"; entry.reason = "Remote row changed after preview; preview again."; await save(); throw new Error(entry.reason);
        }
        const changed = await sourceChange();
        if (changed) { run.needsRefresh = true; await save(); throw new Error(changed); }
        entry.phase = "inflight"; entry.ambiguous = true; await save();
        try {
          const result = req.action === "create_page" ? await this.transport.create(req.dataSourceId,req.body.properties)
            : req.action === "archive_page" ? await this.transport.archive(req.notionPageId)
            : await this.transport.update(req.notionPageId,req.body.properties);
          if (!result.id || (req.action !== "create_page" && result.id !== req.notionPageId)) throw new Error("Unexpected remote page ID.");
          entry.resultId = result.id; await save();
          const fresh = await this.transport.find(req.dataSourceId,req.molbioId);
          if (req.action === "archive_page" ? Boolean(fresh) : !fresh || fresh.notionPageId !== result.id
            || fresh.dataSourceId !== req.dataSourceId || fresh.molbioId !== req.molbioId || !matchesProperties(fresh, req.body.properties)) {
            throw new Error("Provider readback does not confirm the write.");
          }
          if (fresh) state.baselines[req.molbioId] = fresh;
          entry.phase = "done";
          entry.ambiguous = false;
          updatePublished(state,run,req.molbioId,req.action==="archive_page");
          await save();
        } catch {
          // Do not persist provider error messages, which may contain credentials or private data.
          entry.phase = "inflight"; entry.ambiguous = true; entry.reason = "Write outcome unknown; reconcile before retry."; await save();
          throw new Error(entry.reason);
        }
      }
      const verifiedPresent:NotionRemoteRow[]=[];
      for(const id of run.skippedPresent ?? []) {const before=run.skippedBefore?.find(row=>row.molbioId===id);if(!before)throw new Error("Previously reviewed provider identity is unavailable; preview again.");const fresh=await this.transport.find(before.dataSourceId,id);if(!fresh || !same(fresh,before))throw new Error("Skipped provider row changed; preview again.");verifiedPresent.push(fresh);}
      for(const id of run.skippedArchived ?? []) {const before=state.baselines[id],target=run.skippedArchiveBefore?.[id],source=run.sources?.find(record=>record.molbioId===id),spec=NOTION_DATA_SOURCE_SPECS.find(item=>item.kind===source?.kind || item.id===source?.kind);if(!before?.notionPageId || !target || before.molbioId!==id || before.notionPageId!==target.pageId || before.dataSourceId!==target.dataSourceId || !spec || state.mappings[spec.id]!==before.dataSourceId || !this.transport.getPageArchiveEvidence)throw new Error("Previously published page identity or direct archive verification is unavailable; retain its reference and review.");const fresh=await this.transport.find(before.dataSourceId,id);if(fresh)throw new Error("Skipped archived provider row changed; preview again.");const evidence=await this.transport.getPageArchiveEvidence(target.pageId);if(evidence.missing)throw new Error(missingPageMessage(id,target.pageId));if(evidence.pageId!==target.pageId || evidence.dataSourceId!==target.dataSourceId || evidence.archived!==true)throw new Error("The previously published page is not proven archived in its original source; retain its reference and review.");}
      for(const row of verifiedPresent){state.baselines[row.molbioId]=row;updatePublished(state,run,row.molbioId,false);}
      for(const id of run.skippedArchived ?? [])updatePublished(state,run,id,true);
      if (await sourceChange()) run.needsRefresh = true;
      await save();
      return { runId, asOf:run.snapshotAt, ledgerRevision:run.ledgerRevision, previewedAt:run.createdAt, sourceRevisions:run.sourceRevisions, completed: run.entries.filter(e=>e.phase==="done").length, conflicts: run.conflicts.length, needsRefresh:run.needsRefresh===true };
    });
  }
  async recover(runId: string) {
    return this.locked(async (state,save) => {
      await this.verifyIdentity(state);
      const run=state.runs.find(run=>run.id===runId); if (!run) throw new Error("Sync run not found.");
      for (const entry of run.entries.filter(entry=>entry.phase==="inflight" || (entry.phase==="needs-review" && entry.ambiguous))) {
        const req=entry.request; const row=await this.transport.find(req.dataSourceId,req.molbioId);
        // Even a matching row might have been created by another writer.
        // Surface evidence for an operator; never infer attribution or replay.
        entry.phase="needs-review";
        entry.resultId ??= row?.notionPageId;
        entry.reason = req.action === "create_page" && row && row.notionPageId === entry.resultId && row.dataSourceId === req.dataSourceId && matchesProperties(row,req.body.properties)
          ? "A matching row exists; operator must confirm it is the intended write."
          : "Ambiguous write requires manual reconciliation and a new preview.";
        await save();
      }
      return { runId, entries: run.entries.map(({phase,reason,resultId})=>({phase,reason,resultId})) };
    });
  }
  /** Explicit operator reconciliation; only a still-matching create can be acknowledged. */
  async confirmReconciledCreate(runId: string, index: number, expectedPageId: string) {
    return this.locked(async (state,save) => {
      await this.verifyIdentity(state);
      const entry=state.runs.find(run=>run.id===runId)?.entries[index];
      if (!entry || entry.phase!=="needs-review" || !entry.ambiguous || entry.request.action!=="create_page" || !expectedPageId || entry.resultId!==expectedPageId) throw new Error("No matching create is awaiting this confirmation.");
      const row=await this.transport.find(entry.request.dataSourceId,entry.request.molbioId);
      if (!row || row.notionPageId!==expectedPageId || row.dataSourceId!==entry.request.dataSourceId || !matchesProperties(row,entry.request.body.properties)) throw new Error("Remote row changed; reconcile again.");
      entry.phase="done"; entry.reason=undefined; state.baselines[entry.request.molbioId]=row; updatePublished(state,state.runs.find(run=>run.id===runId)!,entry.request.molbioId,false); await save(); return {runId,index,pageId:expectedPageId};
    });
  }
  /** Explicitly retire a reviewed run. Ambiguous writes require a separate acknowledgement. */
  async abandon(runId: string, acknowledgeUncertain = false) {
    return this.locked(async (state,save) => {
      const run=state.runs.find(run=>run.id===runId); if (!run) throw new Error("Sync run not found.");
      if (run.entries.some(entry=>entry.phase==="inflight")) throw new Error("Recover inflight entries before abandoning the run.");
      if (!acknowledgeUncertain && run.entries.some(entry=>entry.phase==="needs-review" && entry.ambiguous)) throw new Error("Review the uncertain remote outcome and explicitly acknowledge it before abandoning.");
      for (const entry of run.entries) if (entry.phase!=="done") {entry.phase="abandoned"; entry.reason="Operator retired this run after review.";}
      await save(); return {runId,abandoned:run.entries.filter(entry=>entry.phase==="abandoned").length};
    });
  }
  /**
   * Operator action "retire published reference": drop the reference to a page Notion no longer returns
   * (purged from trash or no longer shared). The page's state in Notion is unknown, so the operator must say so.
   * The retirement is recorded, and with the reference gone no later preview plans its removal again.
   */
  async retirePublishedReference(input: {molbioId:string; pageId:string; acknowledgeUnknown:boolean; reason?:string; retiredBy:string}) {
    return this.locked(async (state, save) => {
      if (input?.acknowledgeUnknown !== true) throw new Error("Acknowledge that the page's state in Notion is unknown before retiring its reference.");
      const molbioId = input.molbioId?.trim();
      const pageId = input.pageId?.trim();
      const retiredBy = input.retiredBy?.trim();
      if (!molbioId || !pageId || !retiredBy) throw new Error("A MolBio ID, the published page ID and the operator are required.");
      const published = (state.published ?? []).find(entry => entry.molbioId === molbioId);
      if (!published) throw new Error(`${molbioId} has no published reference to retire.`);
      const baseline = state.baselines[molbioId];
      if (baseline && baseline.notionPageId !== pageId) throw new Error(`The page ID is not the page published for ${molbioId}.`);
      const uncertain = state.runs.some(run => run.entries.some(entry => entry.request.molbioId === molbioId && (entry.phase === "inflight" || (entry.phase === "needs-review" && entry.ambiguous))));
      if (uncertain) throw new Error(`Reconcile the uncertain write for ${molbioId} before retiring its reference.`);
      const record: Retirement = {molbioId, kind: published.kind, pageId, retiredAt: new Date().toISOString(), retiredBy, reason: input.reason?.trim() || "Notion no longer returns the published page."};
      state.published = (state.published ?? []).filter(entry => entry.molbioId !== molbioId);
      delete state.baselines[molbioId];
      state.retired = [...(state.retired ?? []), record];
      await save();
      return {retired: record, published: state.published.length};
    });
  }
  async pullback(records: NotionSyncRecord[]) {
    return this.locked(async state => {
      await this.verifyIdentity(state); await this.preflight(state.mappings, state.propertyIds); const rows: NotionRemoteRow[]=[];
      for (const record of records) { if (record.kind === "inventory-request" || record.kind === "inventory-requests") throw new Error("Use the trusted inventory request reader for queue entries."); const spec=NOTION_DATA_SOURCE_SPECS.find(s=>s.kind===record.kind || s.id===record.kind); if (!spec || !state.mappings[spec.id]) throw new Error(`No mapped schema for ${record.kind}.`); const row=await this.transport.find(state.mappings[spec.id],record.molbioId); if (row) rows.push(row); }
      return buildNotionSyncPullback({localRecords:records,remoteRows:rows});
    });
  }
  async status() { return this.locked(async state => ({ connectionId:state.connectionId, parentPageId:state.parentPageId, workspaceId:state.workspaceId, setupPending:state.setupPending === true, mappings:state.mappings, published:state.published ?? [], retired:state.retired ?? [], runs:state.runs.map(({id,createdAt,snapshotAt,ledgerRevision,sourceRevisions,needsRefresh,entries,conflicts})=>({id,asOf:snapshotAt,ledgerRevision,previewedAt:createdAt,sourceRevisions,needsRefresh:needsRefresh===true,phases:entries.map(e=>e.phase),entries:entries.map((entry,index)=>({index,molbioId:entry.request.molbioId,dataSourceId:entry.request.dataSourceId,action:entry.request.action,phase:entry.phase,reason:entry.reason})),conflicts:conflicts.length})), submissions:(state.submissions ?? []).map(({request,phase,pageId})=>({requestId:request.requestId,phase,pageId})), acknowledgements:(state.acks ?? []).map(({requestId,phase,pageId,error})=>({requestId,phase,pageId,...(error?{error}:{})})) })); }
  async listInventoryRequests(dataSourceId: string) {
    return this.locked(async state => { await this.verifyIdentity(state); if (dataSourceId !== state.mappings["inventory-requests"]) throw new Error("Inventory request data source is not mapped in this connection."); if (!this.transport.listRequests) throw new Error("Transport cannot retrieve trusted request creators."); await this.requestSchema(state, dataSourceId); return decodeInventoryRequests(await this.transport.listRequests(dataSourceId)); });
  }
  async listInventoryRequestBatch(dataSourceId:string,accepted=new Set<string>()) {
    return this.locked(async state => {
      await this.verifyIdentity(state);
      if (!dataSourceId || dataSourceId !== state.mappings["inventory-requests"]) throw new Error("Inventory request data source is not mapped in this connection.");
      if (!this.transport.listRequests) throw new Error("Transport cannot retrieve trusted request creators.");
      await this.requestSchema(state, dataSourceId);
      const pages = await this.transport.listRequests(dataSourceId);
      const invalid = pages.filter(page => sourceIdOf(page) !== dataSourceId);
      const batch = receiptRequestBatch(state, pages.filter(page => sourceIdOf(page) === dataSourceId), accepted);
      const fingerprints = pages.map(raw => {
        const page: Record<string, unknown> = isRecord(raw) ? { ...raw } : {};
        delete page.last_edited_by;
        delete page.last_edited_time;
        if (isRecord(page.properties)) {
          const properties = { ...page.properties };
          delete properties.Status;
          delete properties.Result;
          delete properties["Applied Revision"];
          delete properties["Last edited by"];
          page.properties = properties;
        }
        return {
          pageId: stringField(raw, "id"),
          full: inventoryRequestPageFingerprint(raw),
          confirmed: (state.acks ?? []).some(ack => ack.phase === "done" && matchesAcknowledgement(raw, ack, dataSourceId) === true),
          ackIndependent: inventoryRequestPageFingerprint(page),
        };
      });
      const outside = invalid.map(page => ({pageId: stringField(page, "id"), error: "Request page is outside the configured source."}));
      return {requests: batch.requests, errors: [...outside, ...batch.errors], fingerprints};
    });
  }
  async decodeInventoryRequestBatch(pages:unknown[],accepted=new Set<string>(),ids?:string[]) {
    return this.locked(async state=>receiptRequestBatch(state,pages,accepted,ids));
  }
  async submitInventoryRequest(request:InventoryRequestDraft) {
    return this.locked(async(state,save)=>{
      await this.verifyIdentity(state); const ds=state.mappings["inventory-requests"];
      if (!ds || !this.transport.findRequest || !this.transport.createRequest) throw new Error("Transport cannot submit inventory requests.");
      await this.requestSchema(state, ds);
      const properties=inventoryRequestProperties(request); const fingerprint=digest(request); state.submissions ??= [];
      const prior=state.submissions.find(entry=>entry.request.requestId===request.requestId);
      if (prior) { if(prior.fingerprint!==fingerprint) throw new Error("Request ID already belongs to different request content."); if(prior.phase==="done") return {phase:"done" as const,pageId:prior.pageId}; throw new Error("Request submission is uncertain; recover before retrying."); }
      if (state.submissions.some(entry=>entry.phase==="inflight" || entry.phase==="needs-review")) throw new Error("Reconcile uncertain request submissions before creating another.");
      if (await this.transport.findRequest(ds,request.requestId)) throw new Error("Request ID already exists remotely; review it before continuing.");
      const entry:Submission={request,fingerprint,phase:"inflight"}; state.submissions.push(entry); await save();
      try {const created=await this.transport.createRequest(ds,properties); if(!created.id) throw new Error("Missing created page ID."); entry.pageId=created.id; entry.phase="done"; await save(); return {phase:"done" as const,pageId:created.id};}
      catch {throw new Error("Request create outcome is unknown; recover and reconcile before retry.");}
    });
  }
  async reserveHostSubmission(request:InventoryRequestDraft) {
    return this.locked(async(state,save)=>{
      await this.verifyIdentity(state);
      const ds=state.mappings["inventory-requests"]; if (!ds) throw new Error("Inventory request source is not mapped.");
      await this.requestSchema(state, ds);
      const properties=inventoryRequestProperties(request); state.submissions ??=[]; const prior=state.submissions.find(entry=>entry.request.requestId===request.requestId);
      if(prior) throw new Error("Request ID already has a local submission; reconcile it before preparing another.");
      if(state.submissions.some(entry=>entry.phase==="inflight" || entry.phase==="needs-review")) throw new Error("Reconcile uncertain request submissions first.");
      state.submissions.push({request,fingerprint:digest(request),phase:"inflight"}); await save(); return {dataSourceId:ds,properties};
    });
  }
  async observeHostSubmission(raw:unknown) {
    return this.locked(async(state,save)=>{
      const row=decodeInventoryRequests([raw])[0]; const entry=(state.submissions ?? []).find(e=>e.request.requestId===row.requestId);
      if(!entry || (entry.phase!=="inflight" && entry.phase!=="needs-review") || sourceIdOf(raw)!==state.mappings["inventory-requests"] || !same(requestDraft(row),entry.request)) throw new Error("Observed request does not match the reserved request and data source.");
      entry.phase="done"; entry.pageId=row.pageId; await save(); return row;
    });
  }
  async recoverInventorySubmissions() {
    return this.locked(async(state,save)=>{
      await this.verifyIdentity(state); const ds=state.mappings["inventory-requests"]; if (!ds || !this.transport.findRequest) throw new Error("Transport cannot reconcile request submissions.");
      for (const entry of (state.submissions ?? []).filter(e=>e.phase==="inflight" || e.phase==="needs-review")) {const raw=await this.transport.findRequest(ds,entry.request.requestId); const row=raw ? decodeInventoryRequests([raw])[0] : undefined; entry.pageId=row && same(requestDraft(row),entry.request) ? row.pageId : undefined; entry.phase="needs-review";}
      await save(); return (state.submissions ?? []).filter(e=>e.phase==="needs-review");
    });
  }
  async confirmInventorySubmission(requestId:string,pageId:string) {
    return this.locked(async(state,save)=>{
      await this.verifyIdentity(state); const ds=state.mappings["inventory-requests"]; const entry=(state.submissions ?? []).find(e=>e.request.requestId===requestId);
      if(!ds || !this.transport.findRequest || !entry || entry.phase!=="needs-review" || !pageId || entry.pageId!==pageId) throw new Error("No matching request is awaiting confirmation.");
      const raw=await this.transport.findRequest(ds,requestId); const row=raw ? decodeInventoryRequests([raw])[0] : undefined;
      if(!row || row.pageId!==pageId || !same(requestDraft(row),entry.request)) throw new Error("Request changed; reconcile again.");
      entry.phase="done"; await save(); return {requestId,pageId,phase:"done" as const};
    });
  }
  async abandonInventorySubmission(requestId:string,acknowledgeUncertain:boolean) {return this.locked(async(state,save)=>{if(!acknowledgeUncertain)throw new Error("Review remote state and explicitly acknowledge uncertainty first.");const entry=(state.submissions ?? []).find(e=>e.request.requestId===requestId);if(!entry || entry.phase==="done" || entry.phase==="abandoned")throw new Error("No uncertain submission to retire.");entry.phase="abandoned";await save();return {requestId,phase:"abandoned" as const};});}
  /**
   * Write "Done" with the receipt. Writing it again is idempotent: the same row gets the same text.
   * A failed write never throws: the acknowledgement stays uncertain and the next sync reads the row first.
   */
  async acknowledgeInventoryRequest(expected: InventoryRequest, receipt: {requestId:string;operationId:string;afterRevision:string}): Promise<{phase:AcknowledgementOutcome}> {
    return this.locked(async (state, save) => {
      const ds = await this.acknowledgementSource(state);
      const authorityId = notionAuthorityRequestId(state.connectionId!, ds, expected.pageId);
      if (receipt.requestId !== authorityId || !receipt.operationId || !/^sha256:[0-9a-f]{64}$/i.test(receipt.afterRevision)) {
        throw new Error("An accepted authority receipt is required.");
      }
      return this.recordAcknowledgement(state, save, ds, expected, digest({expected, receipt}), receipt.operationId, receipt.afterRevision);
    });
  }
  /**
   * The team hub declined the request: write "Done" and the receipt text "Declined: <reason> (by <who>, <when>)" by the
   * same rule as an accepted acknowledgement (read first, write when the row is unchanged, hold for review otherwise).
   */
  async acknowledgeDeclinedRequest(expected: InventoryRequest, declined: {requestId:string; reason:string; by:string; at:string}): Promise<{phase:AcknowledgementOutcome}> {
    return this.locked(async (state, save) => {
      const ds = await this.acknowledgementSource(state);
      if (declined.requestId !== notionAuthorityRequestId(state.connectionId!, ds, expected.pageId) || !declined.reason?.trim()) {
        throw new Error("A declined authority record is required.");
      }
      const text = `Declined: ${declined.reason.trim()} (by ${declined.by}, ${declined.at})`;
      return this.recordAcknowledgement(state, save, ds, expected, digest({expected, declined}), text, "");
    });
  }
  private async acknowledgementSource(state: State): Promise<string> {
    await this.verifyIdentity(state);
    const ds = state.mappings["inventory-requests"];
    if (!ds || !this.transport.getRequest || !this.transport.acknowledgeRequest) throw new Error("Transport cannot acknowledge inventory requests.");
    return ds;
  }
  private async recordAcknowledgement(state: State, save: () => Promise<void>, ds: string, expected: InventoryRequest, fingerprint: string,
    result: string, afterRevision: string): Promise<{phase:AcknowledgementOutcome}> {
    state.acks ??= [];
    const prior = state.acks.find(ack => ack.requestId === expected.requestId);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new Error("Request acknowledgement conflicts with its existing receipt.");
      if (prior.phase === "done" || prior.phase === "abandoned") return {phase: prior.phase};
      return {phase: await this.reconcileAcknowledgement(prior, ds, save)};
    }
    const raw = await this.transport.getRequest!(expected.pageId);
    if (sourceIdOf(raw) !== ds || !same(decodeInventoryRequests([raw])[0], expected)) {
      throw new Error("Request changed or moved after it was read; review it again.");
    }
    const ack: Ack = {requestId: expected.requestId, pageId: expected.pageId, fingerprint, result, afterRevision, phase: "inflight", row: digest(expected)};
    state.acks.push(ack);
    return {phase: await this.writeAcknowledgement(ack, save)};
  }
  /**
   * At the start of a sync, confirm, write again or hold for review every earlier acknowledgement that is waiting.
   * An abandoned entry is skipped, and an entry held for review is only confirmed when its row already shows the
   * receipt: it is never written automatically (rewrite-acknowledgement writes it on purpose).
   * With `apply` false this is a preview: it reads the rows and reports what apply would do
   * (`would-confirm`, `would-write`, `needs-review`, or `pending` when a row cannot be read),
   * and writes nothing to Notion or to the state.
   */
  async reconcileInventoryAcknowledgements(apply = true): Promise<Array<{requestId:string; pageId:string; acknowledgement:AcknowledgementReport}>> {
    return this.locked(async (state, save) => {
      const open = (state.acks ?? []).filter(ack => ack.phase === "inflight" || ack.phase === "needs-review");
      const ds = state.mappings["inventory-requests"];
      if (!open.length || !ds || !this.transport.getRequest || !this.transport.acknowledgeRequest) return [];
      await this.verifyIdentity(state);
      const results: Array<{requestId:string; pageId:string; acknowledgement:AcknowledgementReport}> = [];
      for (const ack of open) {
        const plan = await this.planAcknowledgement(ack, ds);
        let acknowledgement: AcknowledgementReport;
        if (apply) {
          const outcome = await this.settleAcknowledgement(ack, plan, save);
          acknowledgement = outcome === "done" ? plan === "write" ? "written" : "confirmed" : outcome;
        } else {
          acknowledgement = PREVIEW_REPORT[plan];
        }
        results.push({requestId: ack.requestId, pageId: ack.pageId, acknowledgement});
      }
      return results;
    });
  }
  /** Read the row: it already shows the receipt, it is unchanged since acceptance and may be written, or it needs review. */
  private async planAcknowledgement(ack: Ack, ds: string): Promise<AcknowledgementPlan> {
    let raw: unknown;
    try {
      raw = await this.transport.getRequest!(ack.pageId);
    } catch {
      return "unreadable";
    }
    const match = matchesAcknowledgement(raw, ack, ds);
    if (match === undefined) return "unreadable";
    if (match) return "confirm";
    if (ack.phase === "needs-review" || sourceIdOf(raw) !== ds || stringField(raw, "id") !== ack.pageId) return "review";
    let current: InventoryRequest | undefined;
    try {
      current = decodeInventoryRequests([raw])[0];
    } catch {
      current = undefined;
    }
    return current && ack.row && digest(current) === ack.row ? "write" : "review";
  }
  /** Act on a plan. Only a sync that applies calls this. */
  private async settleAcknowledgement(ack: Ack, plan: AcknowledgementPlan, save: () => Promise<void>): Promise<AcknowledgementOutcome> {
    if (plan === "unreadable") return "pending";
    if (plan === "write") return this.writeAcknowledgement(ack, save);
    if (plan === "review" && ack.phase === "needs-review") { if (!ack.rewritten && ack.error && ack.error !== APPLIED_ROW_EDITED) { ack.error = APPLIED_ROW_EDITED; await save(); } return "review"; }
    ack.phase = plan === "confirm" ? "done" : "needs-review";
    ack.error = plan === "review" ? APPLIED_ROW_EDITED : undefined;
    ack.matches = plan === "confirm";
    await save();
    return plan === "confirm" ? "done" : "review";
  }
  private async reconcileAcknowledgement(ack: Ack, ds: string, save: () => Promise<void>): Promise<AcknowledgementOutcome> {
    return this.settleAcknowledgement(ack, await this.planAcknowledgement(ack, ds), save);
  }
  private async writeAcknowledgement(ack: Ack, save: () => Promise<void>): Promise<AcknowledgementOutcome> {
    ack.phase = "inflight";
    delete ack.error;
    await save();
    try {
      await this.transport.acknowledgeRequest!(ack.pageId, acknowledgementProperties(ack));
    } catch (error) {
      // A provider refusal is known; a transport failure remains unknown. Both retry only after reading the row.
      ack.error = (error as {refusal?:string})?.refusal;
      await save();
      return "pending";
    }
    ack.phase = "done";
    await save();
    return "done";
  }
  async reserveHostAcknowledgement(expected:InventoryRequest, receipt:{requestId:string;operationId:string;afterRevision:string}) {
    return this.locked(async (state, save) => {
      await this.verifyIdentity(state);
      const ds = state.mappings["inventory-requests"];
      if (!ds || receipt.requestId !== notionAuthorityRequestId(state.connectionId!, ds, expected.pageId) || !receipt.operationId || !/^sha256:[0-9a-f]{64}$/i.test(receipt.afterRevision)) {
        throw new Error("A mapped source and accepted authority receipt are required.");
      }
      state.acks ??= [];
      const fingerprint = digest({expected, receipt});
      const prior = state.acks.find(ack => ack.requestId === expected.requestId);
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new Error("Request acknowledgement conflicts with its existing receipt.");
        if (prior.phase === "done") throw new Error("Acknowledgement is already complete.");
        if (prior.phase === "abandoned") throw new Error("This acknowledgement was abandoned. Use rewrite-acknowledgement to write it on purpose.");
        // The host has just read this row and it is unchanged since acceptance, so the same write is reserved again.
        prior.phase = "inflight";
        prior.row ??= digest(expected);
      } else {
        state.acks.push({requestId: expected.requestId, pageId: expected.pageId, fingerprint, result: receipt.operationId, afterRevision: receipt.afterRevision, phase: "inflight", row: digest(expected)});
      }
      await save();
      return {pageId: expected.pageId, properties: acknowledgementProperties({result: receipt.operationId, afterRevision: receipt.afterRevision})};
    });
  }
  async observeHostAcknowledgement(raw: unknown) {
    return this.locked(async (state, save) => {
      const row = decodeInventoryRequests([raw])[0];
      const ack = state.acks?.find(a => a.requestId === row.requestId);
      if (!ack || ack.phase === "done" || !matchesAcknowledgement(raw, ack, state.mappings["inventory-requests"])) {
        throw new Error("Observed acknowledgement does not match the reserved authority receipt.");
      }
      ack.phase = "done";
      await save();
      return {requestId: row.requestId, phase: "done" as const};
    });
  }
  /**
   * Operator action "recover-acknowledgements". Reuses the plan a sync makes: a row that already shows the receipt is
   * done; an unchanged row stays inflight, so the next applied sync writes it; a changed or moved row needs review; a
   * row that cannot be read is left as it is, and recovery goes on to the next entry. Writes nothing to Notion.
   */
  async recoverInventoryAcknowledgements() {
    return this.locked(async (state, save) => {
      await this.verifyIdentity(state);
      if (!this.transport.getRequest) throw new Error("Transport cannot retrieve inventory requests.");
      const ds = state.mappings["inventory-requests"];
      for (const ack of (state.acks ?? []).filter(entry => entry.phase === "inflight" || entry.phase === "needs-review")) {
        const plan = ds ? await this.planAcknowledgement(ack, ds) : "unreadable";
        if (plan === "unreadable" || plan === "write") continue;
        ack.phase = plan === "confirm" ? "done" : "needs-review";
        ack.error = plan === "review" ? APPLIED_ROW_EDITED : undefined;
        ack.matches = plan === "confirm";
      }
      await save();
      return (state.acks ?? []).filter(ack => ack.phase === "needs-review");
    });
  }
  async confirmInventoryAcknowledgement(requestId:string) {
    return this.locked(async(state,save)=>{
      await this.verifyIdentity(state); if (!this.transport.getRequest) throw new Error("Transport cannot retrieve inventory requests.");
      const ack=(state.acks ?? []).find(ack=>ack.requestId===requestId); if (!ack || ack.phase!=="needs-review") throw new Error("No acknowledgement is awaiting review.");
      const ds = state.mappings["inventory-requests"];
      if (!ds || !matchesAcknowledgement(await this.transport.getRequest(ack.pageId), ack, ds)) {
        throw new Error("Remote acknowledgement does not match the authority receipt.");
      }
      ack.phase="done"; await save(); return {requestId,phase:"done" as const};
    });
  }
  /**
   * Operator action "abandon-acknowledgement": terminal. Reconciliation skips the entry from then on, and the stock
   * change it belongs to stays accepted. rewrite-acknowledgement is the only way to write it afterwards.
   */
  async abandonInventoryAcknowledgement(requestId: string, acknowledgeUncertain: boolean, by = "authority operator") {
    return this.locked(async (state, save) => {
      if (!acknowledgeUncertain) throw new Error("Review remote state and explicitly acknowledge uncertainty first.");
      const entry = (state.acks ?? []).find(e => e.requestId === requestId);
      if (!entry || entry.phase === "done" || entry.phase === "abandoned") throw new Error("No uncertain acknowledgement to retire.");
      entry.phase = "abandoned";
      delete entry.error;
      entry.abandoned = {by, at: new Date().toISOString()};
      await save();
      return {requestId, phase: "abandoned" as const, abandoned: entry.abandoned};
    });
  }
  /**
   * Operator action "rewrite-acknowledgement": for an entry held for review or abandoned, read the row and write "Done"
   * with the receipt whatever the row now holds. The caller acknowledges that the row was changed or the entry abandoned.
   * If the write's outcome is unknown, the entry is held for review and the next sync confirms it if the write landed.
   */
  async rewriteInventoryAcknowledgement(requestId: string, acknowledgeChanged: boolean, by = "authority operator") {
    return this.locked(async (state, save) => {
      if (!acknowledgeChanged) throw new Error("Acknowledge that the row was changed or the acknowledgement abandoned before writing it again.");
      await this.verifyIdentity(state);
      const ds = state.mappings["inventory-requests"];
      if (!ds || !this.transport.getRequest || !this.transport.acknowledgeRequest) throw new Error("Transport cannot acknowledge inventory requests.");
      const ack = (state.acks ?? []).find(entry => entry.requestId === requestId);
      if (!ack || (ack.phase !== "needs-review" && ack.phase !== "abandoned")) {
        throw new Error("Only an acknowledgement held for review or abandoned can be written again.");
      }
      const raw = await this.transport.getRequest(ack.pageId);
      if (stringField(raw, "id") !== ack.pageId || sourceIdOf(raw) !== ds) throw new Error("The request row is no longer in the configured request source.");
      ack.phase = "needs-review";
      ack.rewritten = {by, at: new Date().toISOString()};
      delete ack.error;
      await save();
      try {
        await this.transport.acknowledgeRequest(ack.pageId, acknowledgementProperties(ack));
      } catch (error) {
        ack.error = (error as {refusal?:string})?.refusal;
        await save();
        throw new Error(ack.error ?? "The write's outcome is unknown. The entry stays held for review: the next sync confirms it if the write landed; otherwise run rewrite-acknowledgement again.");
      }
      ack.phase = "done";
      ack.matches = true;
      await save();
      return {requestId, phase: "done" as const, rewritten: ack.rewritten};
    });
  }
}

function sameWrittenFields(current: NotionRemoteRow, before: NotionRemoteRow, properties: Record<string,unknown>): boolean {
  return Object.keys(properties).every(name => { const key=notionPropertyNameToFieldKey(name); if (key==="sourceHash") return same(current.sourceHash,before.sourceHash); if (key==="molbioId") return same(current.molbioId,before.molbioId); return same(current.fields[key],before.fields[key]); });
}

/** A declined request has no applied revision, so that property is cleared. */
function acknowledgementProperties(ack: {result:string; afterRevision:string}): Record<string,unknown> {
  const text = (content: string) => ({rich_text: content ? [{type: "text", text: {content}}] : []});
  return {
    Status: {status: {name: "Done"}},
    Result: text(ack.result),
    "Applied Revision": text(ack.afterRevision),
  };
}

function sourceIdOf(page: unknown): string {
  return stringField(field(page, "parent"), "data_source_id");
}

function readRichText(parts: unknown): string | undefined {
  if (!Array.isArray(parts)) return undefined;
  let text = "";
  for (const part of parts) {
    const value = field(part, "plain_text") ?? field(field(part, "text"), "content");
    if (typeof value !== "string") return undefined;
    text += value;
  }
  return text;
}

/** Distinguish an unreadable receipt from a changed row so recovery can continue without rewriting either. */
function matchesAcknowledgement(raw: unknown, ack: Ack, sourceId: string): boolean | undefined {
  if (!sourceId || stringField(raw, "id") !== ack.pageId || sourceIdOf(raw) !== sourceId) return false;
  const properties = field(raw, "properties");
  const status = stringField(field(field(properties, "Status"), "status"), "name");
  if (!status) return undefined;
  if (status !== "Done") return false;
  const result = readRichText(field(field(properties, "Result"), "rich_text"));
  const revision = readRichText(field(field(properties, "Applied Revision"), "rich_text"));
  if (result === undefined || revision === undefined) return undefined;
  return result === ack.result && revision === ack.afterRevision;
}

function missingPageMessage(molbioId: string, pageId: string): string {
  return `Notion no longer returns the published page ${pageId} for ${molbioId} (archived, deleted, or no longer shared). `
    + `After review, retire the reference with the retire-published-reference action `
    + `(CLI: retire --molbio-id ${molbioId} --page-id ${pageId} --acknowledge yes).`;
}

function assertPublishedPage(state: State, molbioId: string, row?: NotionRemoteRow): void {
  if (row && state.retired?.some(entry => entry.molbioId === molbioId && entry.pageId === row.notionPageId)) {
    throw new Error(`Notion still returns the retired page ${row.notionPageId} for ${molbioId}. Review the page in Notion before publishing.`);
  }
  if (!state.published?.some(entry => entry.molbioId === molbioId)) return;
  const previous = state.baselines[molbioId];
  if (!previous?.notionPageId) throw new Error(`The previously published page for ${molbioId} has no saved page ID. Review it before publishing.`);
  if (!row) throw new Error(missingPageMessage(molbioId, previous.notionPageId));
  if (row.notionPageId !== previous.notionPageId || row.dataSourceId !== previous.dataSourceId) {
    throw new Error(`Notion returned a different page for ${molbioId}. Check the previously reviewed page ${previous.notionPageId} before publishing.`);
  }
}

function updatePublished(state:State,run:Run,molbioId:string,remove:boolean) {
  state.published ??=[]; state.published=state.published.filter(entry=>entry.molbioId!==molbioId);
  if(!remove) {const source=run.sources?.find(entry=>entry.molbioId===molbioId);if(source)state.published.push(source);}
}

function matchesProperties(row: NotionRemoteRow, properties: Record<string,unknown>): boolean {
  return Object.entries(properties).every(([name,value]) => {
    const field=notionPropertyNameToFieldKey(name);
    const expected=readNotionPropertyValue(value);
    const actual=field==="molbioId" ? row.molbioId : field==="sourceHash" ? row.sourceHash : row.fields[field];
    return expected !== undefined && same(expected,actual);
  });
}

function hostLookup(lookups:HostPublicationLookup[],dataSourceId:string,molbioId:string):NotionRemoteRow|undefined {
  const found=lookups.filter(x=>x?.dataSourceId===dataSourceId && x?.molbioId===molbioId);
  if(found.length!==1 || found[0].hasMore!==false || !Array.isArray(found[0].rows) || found[0].rows.length>1)throw new Error("A complete, unique provider lookup is required; duplicate or incomplete results need review.");
  const row=found[0].rows[0];if(row && (!row.notionPageId || row.molbioId!==molbioId || row.dataSourceId!==dataSourceId || !row.fields || typeof row.fields!=="object"))throw new Error("Provider lookup returned a mismatched row.");return row;
}

/** Status and select options the sync itself writes: a request is created "Not started" and acknowledged "Done". */
const WRITTEN_OPTIONS: Readonly<Record<string,Record<string,readonly string[]>>> = {
  "inventory-requests": {Status: ["Not started", "Done"], Intent: ["delta", "absolute"]},
};
/** Only raw provider-supplied `created_by.id` is attribution; user properties cannot choose actor. */
export const INVENTORY_REQUEST_SCHEMA: Readonly<Record<string,string>> = Object.freeze({ "Name":"title", "Request ID":"rich_text", "Item ID":"rich_text", "Status":"status", "Intent":"select", "Amount":"rich_text", "Reason":"rich_text", "Expected Revision":"rich_text", "Result":"rich_text", "Applied Revision":"rich_text", "Created by":"created_by", "Last edited by":"last_edited_by" });
/** The fields a page read alone and the same page from the queue query both carry; a page read alone adds a `request_id` that changes on every call. */
const REQUEST_PAGE_FIELDS=["id","parent","created_by","last_edited_by","last_edited_time","in_trash","archived","properties"];
export function inventoryRequestPageFingerprint(page:unknown):string {return digest(REQUEST_PAGE_FIELDS.map(key=>field(page, key)));}
export function notionAuthorityRequestId(connectionId:string,dataSourceId:string,pageId:string):string {if(!connectionId || !dataSourceId || !pageId) throw new Error("Notion connection, source and page identity are required.");return `notion-${digest([connectionId,dataSourceId,pageId]).slice(0,48)}`;}
export function inventoryRequestProperties(input:InventoryRequestDraft):Record<string,unknown> {
  if (Object.keys(input).some(key=>!["requestId","itemId","intent","amount","reason","expectedRevision"].includes(key)) || !input.requestId?.trim() || input.requestId.length>128 || !input.itemId?.trim() || !input.reason?.trim() || !input.amount?.trim() || [input.itemId,input.reason,input.amount].some(value=>value.length>2000) || !["delta","absolute"].includes(input.intent) || (input.intent==="absolute" && !/^sha256:[0-9a-f]{64}$/i.test(input.expectedRevision ?? ""))) throw new Error("Invalid inventory request draft.");
  const rich=(s:string)=>({rich_text:[{type:"text",text:{content:s}}]});
  return {Name:{title:[{type:"text",text:{content:`Inventory request ${input.requestId}`}}]},"Request ID":rich(input.requestId),"Item ID":rich(input.itemId),Status:{status:{name:"Not started"}},Intent:{select:{name:input.intent}},Amount:rich(input.amount),Reason:rich(input.reason),"Expected Revision":rich(input.expectedRevision ?? "")};
}
function requestDraft(request:InventoryRequest):InventoryRequestDraft { const {requestId,itemId,intent,amount,reason,expectedRevision}=request; return {requestId,itemId,intent,amount,reason,...(expectedRevision ? {expectedRevision}: {})}; }
export function decodeInventoryRequests(pages: unknown[]): InventoryRequest[] {
  const seen=new Set<string>();
  return pages.map((raw): InventoryRequest => {
    const properties = field(raw, "properties");
    const text = (name: string) => {
      const property = field(properties, name);
      if (property === undefined) return "";
      const value = readRichText(field(property, "rich_text") ?? field(property, "title"));
      if (value === undefined) throw new Error(`Invalid ${name} text. Review the data source.`);
      return value;
    };
    const requestId = text("Request ID"), pageId = stringField(raw, "id");
    const creatorId = stringField(field(raw, "created_by"), "id"), lastEditorId = stringField(field(raw, "last_edited_by"), "id");
    const status = stringField(field(field(properties, "Status"), "status"), "name");
    const intent = stringField(field(field(properties, "Intent"), "select"), "name");
    const itemId = text("Item ID"), amount = text("Amount"), reason = text("Reason"), expectedRevision = text("Expected Revision") || undefined;
    if (!itemId.trim()) throw new Error("This row has no Item ID.");
    if (!requestId.trim() || !pageId || !creatorId || !lastEditorId || !status || !amount.trim() || !reason.trim()
      || (intent !== "delta" && intent !== "absolute") || (intent === "absolute" && !/^sha256:[0-9a-f]{64}$/i.test(expectedRevision ?? ""))
      || seen.has(requestId)) throw new Error("Invalid or duplicate inventory request; review the data source.");
    if (status !== "Done" && lastEditorId !== creatorId) throw new Error("Request was edited by someone other than its creator; review attribution.");
    if (field(properties, "Actor") || field(properties, "Assignee")) throw new Error("Request actor fields are not trusted; use Notion created_by.");
    seen.add(requestId);
    return {requestId, pageId, creatorId, lastEditorId, status, itemId, intent, amount, reason, expectedRevision};
  });
}

function pageRequestId(page: unknown): string {
  return readRichText(field(field(field(page, "properties"), "Request ID"), "rich_text")) ?? "";
}

/** Receipt bindings survive a page being archived. A previously bound page cannot claim a second ID. */
function receiptRequestBatch(state:State,pages:unknown[],accepted:Set<string>,ids?:string[]) {
  const receipts=(state.acks ?? []).map(ack=>({pageId:ack.pageId,requestId:ack.requestId,applied:!!ack.afterRevision}));
  for (const page of pages) {
    const pageId = stringField(page, "id");
    if (pageId && accepted.size && !receipts.some(receipt => receipt.pageId === pageId) && accepted.has(notionAuthorityRequestId(state.connectionId!, state.mappings["inventory-requests"], pageId))) {
      receipts.push({pageId, requestId:pageRequestId(page), applied:true});
    }
  }
  return decodeInventoryRequestBatch(pages,receipts,ids);
}

type QueueFingerprint={pageId:string;full:string;ackIndependent:string;confirmed?:boolean};
type QueueReview={connectionId?:string;sourceId:string;requests:InventoryRequest[];errors:Array<{pageId:string;error:string}>;fingerprints:QueueFingerprint[]};
/** Compare every reviewed page, including refused duplicates. Exact accepted Done receipts are safe to retry. */
export function inventoryQueueReviewError(expected:QueueReview,current:QueueReview):string|undefined {
  const refused="The Notion queue changed since review; preview again before applying any requests.";
  const sorted=(items:unknown[])=>JSON.stringify(items.map(item=>JSON.stringify(item)).sort());
  if(expected.connectionId!==current.connectionId || expected.sourceId!==current.sourceId || sorted(expected.errors)!==sorted(current.errors) || expected.requests.length!==current.requests.length || expected.fingerprints.length!==current.fingerprints.length)return refused;
  const pages=new Map(current.fingerprints.map(page=>[page.pageId,page]));
  const completed=(pageId:string)=>pages.get(pageId)?.confirmed;
  for(const prior of expected.fingerprints) {
    const row=pages.get(prior.pageId);
    if(!row || (row.full!==prior.full && !(completed(prior.pageId) && row.ackIndependent===prior.ackIndependent)))return refused;
  }
  const requests=new Map(current.requests.map(request=>[request.pageId,request]));
  const fingerprint=({status,lastEditorId,...rest}:InventoryRequest)=>JSON.stringify(rest);
  for(const prior of expected.requests) {
    const row=requests.get(prior.pageId);
    if(!row || fingerprint(prior)!==fingerprint(row) || (!completed(prior.pageId) && (prior.status!==row.status || prior.lastEditorId!==row.lastEditorId)))return refused;
  }
}

export function decodeInventoryRequestBatch(pages:unknown[],receipts:Array<{requestId:string;pageId:string;applied:boolean}>=[],ids?:string[]): {requests:InventoryRequest[];errors:Array<{pageId:string;requestId?:string;error:string}>} {
  const requests:InventoryRequest[]=[], errors:Array<{pageId:string;requestId?:string;error:string}>=[];
  const counts=new Map<string,number>();
  for(const id of ids ?? pages.map(pageRequestId))if(id)counts.set(id,(counts.get(id)??0)+1);
  for(const page of pages) {
    const pageId = stringField(page, "id"), id = pageRequestId(page);
    const holders=[...new Map(receipts.filter(receipt=>receipt.requestId===id).map(receipt=>[receipt.pageId,receipt])).values()];
    if(id && ((counts.get(id)??0)>1 || holders.length) && (holders.length!==1 || holders[0].pageId!==pageId)) {
      errors.push({pageId,requestId:id,error:holders.length===1?(holders[0].applied?CHANGE_ALREADY_APPLIED:"Request ID already used by a declined request. Give this row a new Request ID."):"Duplicate request ID requires review."});
      continue;
    }
    try {requests.push(decodeInventoryRequests([page])[0]);}
    catch(error) {errors.push({pageId,error:error instanceof Error?error.message:"Invalid request."});}
  }
  return {requests,errors};
}

export function restTeamSyncTransport(client: NotionRestClient): TeamSyncTransport {
  const schemaProperties = async (id: string) => {
    const properties = field(await client.retrieveDataSource(id), "properties");
    if (!isRecord(properties)) throw new Error("The provider returned an unreadable data source schema.");
    return Object.entries(properties);
  };
  return {
    mode:"rest",
    async getPageArchiveEvidence(pageId) {
      let raw: unknown;
      try {
        raw = await client.retrievePage(pageId);
      } catch (error) {
        // 404: purged from trash or no longer shared with the integration. Never counted as archived.
        if (field(error, "status") === 404) return {pageId, dataSourceId: "", archived: false, missing: true};
        throw error;
      }
      return {pageId: stringField(raw, "id"), dataSourceId: sourceIdOf(raw), archived: field(raw, "archived") === true || field(raw, "in_trash") === true};
    },
    async identity() {
      const raw = await client.getIdentity();
      const bot = field(raw, "bot");
      return {connectionId: stringField(raw, "id"), workspaceId: stringField(bot, "workspace_id") || undefined, workspaceName: stringField(bot, "workspace_name") || undefined};
    },
    async schema(id) {
      return Object.fromEntries((await schemaProperties(id)).map(([name, value]) => [name, stringField(value, "type")]));
    },
    async schemaDetails(id) {
      return Object.fromEntries((await schemaProperties(id)).map(([name, value]) => {
        const type = stringField(value, "type");
        const items = field(field(value, type), "options");
        const options = type === "status" || type === "select"
          ? (Array.isArray(items) ? items.map((item: unknown) => stringField(item, "name")) : []) : undefined;
        return [name, {type, id: stringField(value, "id") || undefined, ...(options ? {options} : {})}];
      }));
    },
    find: (id,molbioId)=>client.findPageByMolBioId(id,molbioId), create:(id,properties)=>client.createPage(id,properties), update:(id,properties)=>client.updatePage(id,properties), archive:id=>client.archivePage(id), listRequests:id=>client.queryAllDataSourcePages(id,{resultType:"page"}), getRequest:id=>client.retrievePage(id), acknowledgeRequest:(id,properties)=>client.updatePage(id,properties),
    async setup(parentPageId,databaseId) { const result=await ensureLocalNotionWorkspace(client,parentPageId,{databaseId}); return Object.fromEntries(result.dataSources.map(source=>[source.specId,source.notionDataSourceId])); },
    async findRequest(id,requestId) { const page=await client.queryDataSource(id,{pageSize:2,resultType:"page",filter:{property:"Request ID",rich_text:{equals:requestId}}}); if(page.hasMore || page.results.length>1) throw new Error("Duplicate or incomplete inventory request lookup."); return page.results[0]; },
    createRequest:(id,properties)=>client.createPage(id,properties),
  };
}
