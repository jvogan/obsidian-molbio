/** Optional desktop integration: Notion is a request/projection surface, never the stock authority. */
import type { App } from "obsidian";
import { collectInventoryIndexAsync } from "./inventory-index-collector";
import { buildInventoryTransaction, inventoryAmountSign, mutateInventoryItemMarkdown, normalizeInventoryIdentity, parseInventoryFrontmatterMarkdown, parseInventoryItemMarkdown } from "./notebook-inventory";
import { isResearchFrontmatterPrivate } from "./notebook-research";
import { exportRootsFromPaths, isDefaultScopePath } from "./vault-scope";
import { computeVaultRevision, normalizeVaultRevision } from "./vault-revision";
import type { TeamInventoryCommand, TeamInventoryCoordinator, TeamInventoryDecline, TeamInventoryRecord } from "./team-inventory";
import { teamInventoryCanonical } from "./team-inventory-store";
import { buildNotionSyncApplyPlan, NOTION_DATA_SOURCE_SPECS, type NotionSyncRecord } from "./notion-sync";
import type { TeamSyncTransport } from "../addons/notion-sync/src/transport";
import type { InventoryRequest, InventoryRequestDraft, HostPublicationLookup, HostArchiveEvidence } from "../addons/notion-sync/src/durable";
import { randomUUID } from "crypto";
import { inventoryReason } from "./inventory-reason";

type Secrets = {get(key:string):Promise<string | null | undefined> | string | null | undefined;set?(key:string,value:string):Promise<void> | void};
type HostVerifier = (context:unknown,pages:unknown[])=>Promise<boolean> | boolean;
export interface TeamInventoryNotionOptions {
  app:App; stateDir:string; coordinator?:TeamInventoryCoordinator;
  operatorContext:()=>unknown; contextForCreator:(creatorId:string)=>unknown | undefined | Promise<unknown | undefined>;
  findStockPath:(itemId:string)=>Promise<string>; secretProvider:Secrets;
  /** Inject a trusted provider adapter; omit for the environment/keychain-backed REST client. */
  transport?:TeamSyncTransport;
  fetchImpl?:typeof fetch;
  /** Verify provider-originated pages and the connected host session, not a caller-supplied boolean. */
  verifyHostBatch?:HostVerifier;
}
const SECRET_ID="molbio-notion-token";
type Backend = InstanceType<typeof import("../addons/notion-sync/src/durable").DurableNotionSync>;
type Pullback = {itemId:string;path:string;sourceRevision:string;pageId:string;status:string};

export class TeamInventoryNotionService {
  private backendPromise?:Promise<Backend>;
  private transport?:TeamSyncTransport;
  private readonly queueReviews = new Map<string,{connectionId:string;sourceId:string;requests:InventoryRequest[];errors:Array<{pageId:string;error:string}>;fingerprints:Array<{pageId:string;full:string;ackIndependent:string}>}>();
  constructor(private readonly options:TeamInventoryNotionOptions) { this.transport=options.transport; }
  /** Keep each action's caller when Electron loses async context; shared backend state stays on this service. */
  withOperator(context:unknown) {
    const options={...this.options,operatorContext:()=>this.options.operatorContext()??context};
    return new Proxy(this,{get:(target,key,receiver)=>key==="options"?options:Reflect.get(target,key,receiver)});
  }
  private authority():TeamInventoryCoordinator { if(!this.options.coordinator) throw new Error("Only the team hub can do this. This computer is a member of the team."); return this.options.coordinator; }
  private async authorityReady():Promise<TeamInventoryCoordinator> {const coordinator=this.authority();await coordinator.assertOperator(this.options.operatorContext());return coordinator;}
  private async createBackend(token?:string):Promise<Backend> {
    const mod=await import("../addons/notion-sync/src/durable");
    if (!this.transport) {
      const secret=token ?? await this.options.secretProvider.get(SECRET_ID);
      if (!secret) throw new Error("No Notion connection token is available in secure storage.");
      const {NotionRestClient}=await import("../addons/notion-sync/src/client");
      this.transport=mod.restTeamSyncTransport(new NotionRestClient({token:secret,fetchImpl:this.options.fetchImpl}));
    }
    return new mod.DurableNotionSync(this.options.stateDir,this.transport);
  }
  private backend():Promise<Backend> { return this.backendPromise ??= this.createBackend(); }
  async connect(input:{token?:string;parentPageId?:string;queueOnlySourceId?:string;expectedConnectionId?:string;expectedWorkspaceId?:string}) {
    if(this.options.coordinator && input.queueOnlySourceId)throw new Error("Only a member computer can connect to a queue without a parent page.");
    if(input.token && this.options.transport) throw new Error("A token cannot be combined with an injected provider transport.");
    if(input.token && !this.options.secretProvider.set) throw new Error("Secure token storage is unavailable on this host.");
    if(input.token && !this.options.transport) { this.transport=undefined; this.backendPromise=this.createBackend(input.token); }
    const backend=await this.backend(); const identity=await this.transport!.identity();
    const result=await backend.connect({expectedConnectionId:input.expectedConnectionId ?? identity.connectionId,parentPageId:input.parentPageId,queueOnlySourceId:input.queueOnlySourceId,expectedWorkspaceId:input.expectedWorkspaceId});
    if(input.token) await this.options.secretProvider.set!(SECRET_ID,input.token);
    return result;
  }
  async configureHostConnection(input:{identity:{connectionId:string;workspaceId?:string;workspaceName?:string};parentPageId?:string;queueOnlySourceId?:string;mappings:Record<string,string>;schemas:Record<string,Record<string,string>>;nonce:string},hostContext:unknown) {
    if(!input.nonce || (!input.parentPageId && !input.queueOnlySourceId) || !input.identity?.connectionId || (this.options.coordinator && input.queueOnlySourceId)) throw new Error("This Notion check needs the Notion account, the chosen parent page or request queue, and a new check code.");
    await this.attest(hostContext,[{type:"notion-connection-metadata",...input}]);
    const {createHostMetadataTransport}=await import("../addons/notion-sync/src/transport");
    this.transport=createHostMetadataTransport({identity:input.identity,schemas:input.schemas});this.backendPromise=this.createBackend();
    const backend=await this.backend();const identity=await backend.connect({expectedConnectionId:input.identity.connectionId,parentPageId:input.parentPageId,queueOnlySourceId:input.queueOnlySourceId,expectedWorkspaceId:input.identity.workspaceId});
    await backend.setup({mappings:input.mappings});return {...identity,attestation:"trusted-host" as const,independentProviderVerification:false};
  }
  async setup() { await this.authorityReady(); return (await this.backend()).setupFromParent(); }
  /** Explicitly map remotely reviewed data sources after an interrupted setup. */
  async reconcileSetup(mappings:Record<string,string>) {await this.authorityReady();return (await this.backend()).setup({mappings});}
  /** Followers may bind an already-created queue, without creating or changing it. */
  async configureQueue(dataSourceId:string) { if(this.options.coordinator) throw new Error("The team hub connects to Notion through setup. Queue-only connection is for member computers."); return (await this.backend()).setup({mappings:{"inventory-requests":dataSourceId}}); }
  async status() {
    if(!this.backendPromise && !this.transport && !await this.options.secretProvider.get(SECRET_ID)) {
      const {DurableNotionSync}=await import("../addons/notion-sync/src/durable");
      const unavailable=async():Promise<never>=>{throw new Error("Configure a Notion connection first.");};
      const offline:TeamSyncTransport={identity:unavailable,schema:unavailable,find:unavailable,create:unavailable,update:unavailable,archive:unavailable};
      const state=await new DurableNotionSync(this.options.stateDir,offline).status();return this.statusCapabilities(state,undefined);
    }
    const state=await (await this.backend()).status();return this.statusCapabilities(state,this.transport);
  }
  private statusCapabilities<T extends {connectionId?:string}>(state:T,transport:TeamSyncTransport|undefined) {
    const connected=!!state.connectionId;
    const mode: "rest"|"agent-host"|"provider"|"reconnect-needed"|"unconfigured"= !connected?"unconfigured":!transport?"reconnect-needed":transport.mode ?? "provider";
    const direct=connected && !!transport && mode!=="agent-host";
    return {...state,connected,mode,providerOperationsReady:direct,providerConnectivityVerified:false,providerCapabilities:{readRequests:direct && !!transport?.listRequests,submitRequests:direct && !!transport?.createRequest,publish:direct,acknowledgeRequests:direct && !!transport?.acknowledgeRequest,hostAttestation:connected && mode==="agent-host"}};
  }
  async recover(runId:string) { await this.authorityReady(); return (await this.backend()).recover(runId); }
  async confirmPublicationCreate(runId:string,index:number,pageId:string) {await this.authorityReady();return (await this.backend()).confirmReconciledCreate(runId,index,pageId);}
  async abandonPublication(runId:string,acknowledgeUncertain:boolean) {await this.authorityReady();return (await this.backend()).abandon(runId,acknowledgeUncertain);}
  /**
   * Operator action "retire-published-reference", input {molbioId, pageId, acknowledgeUnknown: true, reason?}.
   * Use it only after a publish run reports that Notion no longer returns the page.
   */
  async retirePublishedReference(input:{molbioId:string;pageId:string;acknowledgeUnknown?:boolean;reason?:string}, by?:string) {
    await this.authorityReady();
    const backend = await this.backend();
    const retiredBy = by || this.operatorId();
    return backend.retirePublishedReference({molbioId: input?.molbioId, pageId: input?.pageId, acknowledgeUnknown: input?.acknowledgeUnknown === true, reason: input?.reason, retiredBy});
  }
  async recoverSubmissions() { return (await this.backend()).recoverInventorySubmissions(); }
  async confirmSubmission(requestId:string,pageId:string) { return (await this.backend()).confirmInventorySubmission(requestId,pageId); }
  async abandonSubmission(requestId:string,acknowledgeUncertain:boolean) {return (await this.backend()).abandonInventorySubmission(requestId,acknowledgeUncertain);}
  async recoverAcknowledgements() { await this.authorityReady(); return (await this.backend()).recoverInventoryAcknowledgements(); }
  async confirmAcknowledgement(requestId:string) { await this.authorityReady(); return (await this.backend()).confirmInventoryAcknowledgement(requestId); }
  /** Operator action "abandon-acknowledgement", input {requestId, acknowledgeUncertain: true}: terminal; no sync writes it again. */
  async abandonAcknowledgement(requestId:string, acknowledgeUncertain:boolean, by?:string) {
    await this.authorityReady();
    const backend = await this.backend();
    return backend.abandonInventoryAcknowledgement(requestId, acknowledgeUncertain, by || this.operatorId());
  }
  /**
   * Operator action "rewrite-acknowledgement", input {requestId, acknowledgeChanged: true}: writes "Done" with the receipt
   * to a row held for review or abandoned, whatever the row now holds.
   */
  async rewriteAcknowledgement(requestId:string, acknowledgeChanged:boolean, by?:string) {
    await this.authorityReady();
    const backend = await this.backend();
    return backend.rewriteInventoryAcknowledgement(requestId, acknowledgeChanged, by || this.operatorId());
  }
  private operatorId():string {
    const context = this.options.operatorContext() as {id?:unknown;principal?:{id?:unknown}} | undefined;
    const id = typeof context?.id === "string" ? context.id : typeof context?.principal?.id === "string" ? context.principal.id : "";
    return id || "team hub operator";
  }

  private async snapshot(includeStatus=false):Promise<{records:NotionSyncRecord[];ledgerRevision:string;asOf:string}> {
    const snapshot=await this.authority().acceptedSnapshot(this.options.operatorContext()); const asOf=new Date().toISOString();
    const app=this.options.app, files=app.vault.getMarkdownFiles();
    const roots=exportRootsFromPaths(files.map(file=>file.path));
    const sources=new Map(snapshot.heads.map(head=>[head.path,head.source]));
    const index=await collectInventoryIndexAsync(app,sources,{strict:true});
    const heads=new Map(snapshot.heads.map(head=>[head.path,head]));
    const records:NotionSyncRecord[]=[];
    for(const indexed of [...index.items].sort((a,b)=>a.path.localeCompare(b.path))) {
      if(!isDefaultScopePath(indexed.path,{exportRoots:roots})) continue;
      const head=heads.get(indexed.path); if(!head) throw new Error(`${indexed.path} is not in the team record yet. Compare it and keep it before publishing.`);
      const source=head.source; const fm=parseInventoryFrontmatterMarkdown(source,indexed.path);
      if(isResearchFrontmatterPrivate(fm)) continue;
      const item=parseInventoryItemMarkdown(source,indexed.path);
      if(normalizeInventoryIdentity(item.id)!==normalizeInventoryIdentity(indexed.id)) throw new Error(`${indexed.path} changed identity during collection.`);
      if(normalizeInventoryIdentity(item.id)!==normalizeInventoryIdentity(head.itemId) || computeVaultRevision(source)!==head.revision) throw Object.assign(new Error(`${indexed.path} differs from its recorded version.`),{changedPath:indexed.path});
      records.push({molbioId:item.id,kind:"inventory",sourcePath:item.path,sourceHash:computeVaultRevision(source),fields:{displayName:item.name,amount:item.amount,freezer:item.location.freezer,shelf:item.location.shelf,box:item.location.box,well:item.location.well,barcode:item.barcode,...(includeStatus?{inventoryStatus:item.status}:{})}});
    }
    return {records,ledgerRevision:snapshot.ledgerRevision,asOf};
  }
  private withTombstones(records:NotionSyncRecord[],published:Array<{molbioId:string;kind:string;sourcePath?:string;sourceHash:string}>):NotionSyncRecord[] {
    const present=new Set(records.map(record=>record.molbioId));return [...records,...published.filter(record=>record.kind==="inventory" && !present.has(record.molbioId)).map(record=>({...record,fields:{},archived:true}))].sort((a,b)=>a.molbioId.localeCompare(b.molbioId));
  }
  async previewPublish() {this.authority();const backend=await this.backend();const published=(await backend.status()).published;const snap=await this.snapshot();return backend.preview(this.withTombstones(snap.records,published),{asOf:snap.asOf,ledgerRevision:snap.ledgerRevision});}
  async applyPublish(runId: string) {
    this.authority();
    const backend = await this.backend();
    const { published } = await backend.status();
    const readCurrentSnapshot = async () => {
      const { records, ledgerRevision } = await this.snapshot();
      return { records: this.withTombstones(records, published), ledgerRevision };
    };
    const snapshot = await readCurrentSnapshot();
    return backend.apply(runId, snapshot.records, { ledgerRevision: snapshot.ledgerRevision, readCurrentSnapshot });
  }
  private async hostPublicationSnapshot(runId?:string) {const backend=await this.backend();if(this.transport?.mode!=="agent-host")throw new Error("A verified connected host is required for host publication.");const published=runId?await backend.hostRunPublished(runId):(await backend.status()).published;const snap=await this.snapshot();return {backend,snap,published,records:this.withTombstones(snap.records,published)};}
  async hostPublicationSources() {await this.authorityReady();const {backend,snap,records}=await this.hostPublicationSnapshot();const state=await backend.status();return {asOf:snap.asOf,ledgerRevision:snap.ledgerRevision,dataSourceId:state.mappings.inventory,records:records.map(({molbioId,sourceHash,archived})=>({molbioId,sourceHash,archived:archived===true}))};}
  async previewHostPublication(lookups:HostPublicationLookup[],hostContext:unknown) {await this.authorityReady();await this.attest(hostContext,[lookups]);const {backend,snap,records,published}=await this.hostPublicationSnapshot();const preview=await backend.preview(records,{asOf:snap.asOf,ledgerRevision:snap.ledgerRevision,hostLookups:lookups,publishedAtPreview:published});const plan=buildNotionSyncApplyPlan(preview.dryRun);return {...preview,entries:plan.requests.map((request,index)=>({index,molbioId:request.molbioId,action:request.action}))};}
  async prepareHostPublication(runId:string,index:number,lookup:HostPublicationLookup,schema:Record<string,string>,hostContext:unknown) {await this.authorityReady();await this.attest(hostContext,[{lookup,schema}]);const spec=NOTION_DATA_SOURCE_SPECS.find(x=>x.id==="inventory")!;if(!schema || spec.propertySchema.some(property=>schema[property.name]!==property.type))throw new Error("A fresh complete inventory schema is required before publication.");const {backend,snap,records}=await this.hostPublicationSnapshot(runId);return backend.reserveHostPublication(runId,index,lookup,records,snap.ledgerRevision);}
  async observeHostPublication(runId:string,index:number,lookup:HostPublicationLookup,observedPageId:string,hostContext:unknown,archiveEvidence?:HostArchiveEvidence) {await this.authorityReady();await this.attest(hostContext,[{lookup,observedPageId,archiveEvidence}]);const backend=await this.backend();if(this.transport?.mode!=="agent-host")throw new Error("A verified connected host is required for host publication.");let records:NotionSyncRecord[]=[],revision="";try {const state=await this.hostPublicationSnapshot(runId);records=state.records;revision=state.snap.ledgerRevision;}catch{/* Observation must remain recoverable; unavailable source becomes stale. */}const result=await backend.observeHostPublication(runId,index,lookup,observedPageId,records,revision,archiveEvidence);let freshRecords:NotionSyncRecord[]|undefined,freshRevision:string|undefined;try{const fresh=await this.hostPublicationSnapshot(runId);freshRecords=fresh.records;freshRevision=fresh.snap.ledgerRevision;}catch{/* Mark stale if a fresh authority snapshot cannot be obtained. */}const freshness=await backend.checkHostRunFreshness(runId,freshRecords,freshRevision);return {...result,needsRefresh:freshness.needsRefresh};}
  async recoverHostPublication(runId:string,index:number,lookup:HostPublicationLookup,hostContext:unknown) {await this.authorityReady();await this.attest(hostContext,[lookup]);const backend=await this.backend();if(this.transport?.mode!=="agent-host")throw new Error("A verified connected host is required for host publication.");return backend.recoverHostPublication(runId,index,lookup);}
  async finalizeHostPublication(runId:string,lookups:HostPublicationLookup[],hostContext:unknown,archiveEvidence:HostArchiveEvidence[]=[]) {await this.authorityReady();await this.attest(hostContext,[{lookups,archiveEvidence}]);const {backend,snap,records}=await this.hostPublicationSnapshot(runId);return backend.finalizeHostPublication(runId,lookups,records,snap.ledgerRevision,archiveEvidence);}
  async pullbackPreview():Promise<{proposals:Pullback[];conflicts:Array<{molbioId:string;field:string;localValue:unknown;remoteValue:unknown;reason:string}>;warnings:string[]}> {
    this.authority(); const records=(await this.snapshot(true)).records; const result=await (await this.backend()).pullback(records); const byId=new Map(records.map(r=>[r.molbioId,r]));
    const proposals:Pullback[]=[], warnings=[...result.warnings];
    for(const patch of result.patches.filter(p=>p.field==="inventoryStatus")) {try {const record=byId.get(patch.molbioId)!;const status=normalizeStatus(patch.value);if(status!==normalizeStatus(record.fields.inventoryStatus))proposals.push({itemId:patch.molbioId,path:record.sourcePath!,sourceRevision:record.sourceHash!,pageId:patch.notionPageId,status});}catch {warnings.push(`${patch.molbioId}: Notion status is not a supported inventory status.`);}}
    return {proposals,conflicts:result.conflicts,warnings};
  }
  async applyPullback(proposal:Pullback) {
    const coordinator=this.authority(); const current=(await this.pullbackPreview()).proposals.find(p=>p.itemId===proposal.itemId && p.pageId===proposal.pageId);
    if(!current || JSON.stringify(current)!==JSON.stringify(proposal)) throw new Error("Notion or stock changed since pullback review; preview again.");
    const revision=normalizeVaultRevision(current.sourceRevision); if(!revision) throw new Error("This pullback has no recorded version of the stock note. Preview pullback again.");
    const requestId=`notion-pullback-${computeVaultRevision(JSON.stringify(current)).slice(7,55)}`;
    const context=this.options.operatorContext(); await coordinator.submit(context,{requestId,command:{kind:"edit",path:current.path,patch:{status:current.status as any},reviewedRevision:revision,reason:"Reviewed Notion status pullback"}});
    const preview=await coordinator.preview(context,requestId); return coordinator.apply(context,requestId,preview.token);
  }
  async submitRemoteRequest(input:InventoryRequestDraft) { input={...input,reason:typeof input.reason==="string"?inventoryReason(input.reason):input.reason};validateDraft(input); return (await this.backend()).submitInventoryRequest(input); }
  async browseRequests() {const backend=await this.backend();const status=await backend.status();const id=status.mappings["inventory-requests"];if(!id)throw new Error("Inventory request source is not configured.");return backend.listInventoryRequestBatch(id,await this.acceptedNotionRequests());}
  async syncRequests(input:{apply?:boolean;expectedReview?:{version:1;token:string}}={}) {
    await this.authorityReady();
    const backend = await this.backend();
    // Before any new request is read, each earlier acknowledgement that is not done is confirmed, written again or held.
    // A preview only reads the rows and reports what apply would do; it writes nothing.
    const apply = input.apply === true;
    const expected=input.expectedReview?.version===1 && this.queueReviews.get(input.expectedReview.token);
    if(apply && !expected)throw new Error("This queue preview is out of date. Preview the requests again.");
    const acknowledgements = await backend.reconcileInventoryAcknowledgements(apply);
    const attempted = new Map<string, "pending" | "review">();
    for (const entry of acknowledgements) {
      if (["pending","review","needs-review"].includes(entry.acknowledgement)) attempted.set(entry.pageId, entry.acknowledgement === "pending" ? "pending" : "review");
    }
    try {
      const state = await backend.status();
      const batch = await this.browseRequests();
      if(!input.apply) {
        const token=randomUUID();this.queueReviews.set(token,{connectionId:state.connectionId!,sourceId:state.mappings["inventory-requests"],requests:structuredClone(batch.requests),errors:structuredClone(batch.errors),fingerprints:structuredClone(batch.fingerprints)});
        if(this.queueReviews.size>100)this.queueReviews.delete(this.queueReviews.keys().next().value!);
        return {review:{version:1 as const,token},acknowledgements,results:[...batch.errors.map(error=>({...error,status:"review"})),...await this.processRequests(batch.requests,false,false,undefined,false,attempted)]};
      }
      const {inventoryQueueReviewError}=await import("../addons/notion-sync/src/durable");
      const error=inventoryQueueReviewError(expected as Exclude<typeof expected,false|undefined>,{...batch,connectionId:state.connectionId,sourceId:state.mappings["inventory-requests"]});
      if(error)throw new Error(error);
      const reviewedPages = new Map(batch.fingerprints.map(page => [page.pageId, page.full]));
      const results = await this.processRequests(batch.requests, true, false, reviewedPages, false, attempted);
      return {review:input.expectedReview,acknowledgements,results:[...batch.errors.map(error=>({...error,status:"review"})),...results]};
    } catch(error) {
      if(!(error instanceof Error) || !acknowledgements.some(ack=>ack.acknowledgement==="written"))throw error;
      return {acknowledgements,error:error.message,results:acknowledgements.filter(ack=>ack.acknowledgement==="written").map(ack=>({requestId:ack.requestId,pageId:ack.pageId,status:"skipped",acknowledgement:"written"}))};
    }
  }

  private async command(request:InventoryRequest):Promise<TeamInventoryCommand> {
    const path=await this.options.findStockPath(request.itemId); const file=this.options.app.vault.getAbstractFileByPath(path);
    if(!file || !("extension" in file)) throw new Error("Requested stock no longer exists.");
    const item=parseInventoryItemMarkdown(await this.options.app.vault.read(file as never),path);
    if(normalizeInventoryIdentity(item.id)!==normalizeInventoryIdentity(request.itemId)) throw new Error("Resolved stock ID does not match the request.");
    return this.ask(request,path);
  }
  /** What a request asks, checked as `command` checks it; the path is empty when its stock is not known. */
  private ask(request:InventoryRequest,path=""):TeamInventoryCommand {
    const sign=inventoryAmountSign(request.amount); if(sign===null || (request.intent==="delta" && sign===0) || (request.intent==="absolute" && sign<0)) throw new Error("Invalid request amount.");
    if(request.intent==="delta") return {kind:sign<0?"use":"restock",path,amountDelta:request.amount.trim().replace(/^[+-]/,""),reason:request.reason};
    const revision=normalizeVaultRevision(request.expectedRevision); if(!revision) throw new Error("A request that sets an exact amount needs the version of the note it was based on. Send it again from Team inventory.");
    return {kind:"edit",path,patch:{amount:request.amount},reviewedRevision:revision,reason:request.reason};
  }
  /**
   * A request whose stock change was applied is always reported as accepted with its receipt, and
   * `acknowledgement` says whether "Done" was written, is pending a later sync, or needs review.
   * `attempted` holds pages whose acknowledgement this sync already tried, so it is not written twice.
   */
  private async processRequests(requests:InventoryRequest[], apply:boolean, host:boolean, reviewedPages?:Map<string,string>, stage=false, attempted=new Map<string,"pending"|"review">()) {
    const coordinator = this.authority();
    const all: Array<Record<string,unknown>> = [];
    const backend = await this.backend();
    const state = await backend.status();
    const {notionAuthorityRequestId, decodeInventoryRequests, inventoryRequestPageFingerprint, CHANGE_ALREADY_APPLIED, APPLIED_ROW_EDITED} = await import("../addons/notion-sync/src/durable");
    const sourceId = state.mappings["inventory-requests"];
    let known: Map<string, TeamInventoryRecord> | undefined;
    const carried = new Map<string, ReturnType<typeof parseInventoryItemMarkdown>>();
    for(const request of requests) {
      let authorityRequestId: string | undefined, command: TeamInventoryCommand | undefined;
      // `results.push` adds to each row that decoded what it asks and its Item ID, so the table can name the stock.
      const results = {push: (result: Record<string,unknown>) => {
        let asked = command;
        try { asked ??= this.ask(request); } catch { /* a bad amount keeps its reason only */ }
        all.push({pageId:request.pageId, ...(asked ? {itemId: request.itemId, command: asked} : {}), ...result});
      }};
      try {
        if(!["Not started","Pending","Needs review"].includes(request.status)) {
          // A Done row is left out only when the hub's record shows it applied or declined that row.
          // One it has no record of is described from the request alone (results.push), with no search of the stock notes.
          const record = (known ??= await this.authorityRecords(coordinator)).get(notionAuthorityRequestId(state.connectionId!, sourceId, request.pageId));
          const handled = request.status === "Done" && ["accepted", "declined"].includes(record?.status ?? "");
          results.push({requestId: request.requestId, status: "skipped", done: handled, receipt:record?.receipt});
          continue;
        }
        authorityRequestId = notionAuthorityRequestId(state.connectionId!, sourceId, request.pageId);
        const creator = await this.options.contextForCreator(request.creatorId);
        if(creator === undefined || creator === null) throw new Error("This Notion user is not linked to a teammate. Ask a team admin to link them in the Access tab.");
        command = await this.command(request);
        if(!apply && !stage) {
          known ??= await this.authorityRecords(coordinator);
          const record = known.get(authorityRequestId), declined = record?.declined;
          if(declined) {
            results.push({requestId: request.requestId, status: "declined", reason: declined.reason, acknowledgement: host ? "pending" : "would-write"});
            continue;
          }
          if(record?.receipt && teamInventoryCanonical(command) !== teamInventoryCanonical(record.request.command)) throw new Error(CHANGE_ALREADY_APPLIED);
          // A request the hub has not accepted is checked against the stock as the apply checks it, writing nothing.
          // In Accept's order, against the stock as this preview's earlier Ready rows leave it (`carried`, by path).
          // A row that sets an exact amount reads with Accept's reason (team-inventory.ts, the `reviewedRevision`
          // check) when its note's version is not the row's, or an earlier Ready row of this preview changes that note.
          if(record?.status !== "accepted" && command.kind === "edit") {
            const text = await this.options.app.vault.read(this.options.app.vault.getAbstractFileByPath(command.path) as never);
            if(carried.has(command.path) || computeVaultRevision(text) !== command.reviewedRevision) throw new Error(`${command.path} changed after review; compare again.`);
            // The item is built as Accept builds it (team-inventory-vault.ts), so an amount Accept refuses is refused here and not carried.
            carried.set(command.path, mutateInventoryItemMarkdown(text, parseInventoryItemMarkdown(text, command.path), command.patch).item);
          }
          if(record?.status !== "accepted" && (command.kind === "use" || command.kind === "restock")) carried.set(command.path, buildInventoryTransaction({now: new Date().toISOString(), item: carried.get(command.path) ?? parseInventoryItemMarkdown(await this.options.app.vault.read(this.options.app.vault.getAbstractFileByPath(command.path) as never), command.path), transaction: {kind: command.kind === "use" ? "used" : "restocked", amountDelta: command.amountDelta}}).item);
          results.push({requestId: request.requestId, creatorId: request.creatorId, command, status: record?.receipt ? "accepted" : "preview", receipt: record?.receipt});
          continue;
        }
        if(!host) {
          if(!this.transport?.getRequest) throw new Error("A fresh individual provider read is required before applying a request.");
          const raw: any = await this.transport.getRequest(request.pageId);
          const changed = raw?.parent?.data_source_id !== sourceId
            || inventoryRequestPageFingerprint(raw) !== reviewedPages?.get(request.pageId)
            || JSON.stringify(decodeInventoryRequests([raw])[0]) !== JSON.stringify(request);
          if(changed) throw new Error("Request changed after queue review; preview again.");
        }
        const submitted = await coordinator.submit(creator, {requestId: authorityRequestId, command});
        if(stage) {
          results.push({requestId: request.requestId, authorityRequestId, status: submitted.status, ...(submitted.receipt ? {receipt: submitted.receipt} : {}), ...(submitted.error ? {error: submitted.error} : {})});
          continue;
        }
        let result: TeamInventoryRecord = submitted;
        if(submitted.status === "pending") {
          const operator = this.options.operatorContext();
          const preview = await coordinator.preview(operator, authorityRequestId);
          result = await coordinator.apply(operator, authorityRequestId, preview.token);
        }
        if(result.status === "declined" && result.declined) {
          const declined = {requestId: request.requestId, status: "declined", reason: result.declined.reason};
          // The host path cannot write the row; a REST sync writes "Declined: <reason>" and never applies the request.
          results.push(host ? {...declined, acknowledgement: "pending"} : {...declined, ...await this.acknowledgeDeclined(request, authorityRequestId, result.declined, attempted)});
          continue;
        }
        if(result.status !== "accepted" || !result.receipt) {
          results.push({requestId: request.requestId, status: result.status, error: result.error});
          continue;
        }
        if(host) {
          results.push({requestId: request.requestId, status: "accepted", receipt: result.receipt, acknowledgement: "pending"});
          continue;
        }
        let acknowledgement: "written" | "pending" | "review" | "abandoned" = attempted.get(request.pageId) ?? "pending";
        let ackError: string | undefined;
        if(!attempted.has(request.pageId)) {
          try {
            const ack = await backend.acknowledgeInventoryRequest(request, result.receipt);
            acknowledgement = ack.phase === "done" ? "written" : ack.phase;
          } catch(error) {
            acknowledgement = "review";
            ackError = error instanceof Error ? error.message : "Acknowledgement failed.";
          }
        }
        results.push({requestId: request.requestId, status: "accepted", receipt: result.receipt, acknowledgement, ...(ackError ? {error: ackError} : {})});
      } catch(error) {
        const message = error instanceof Error ? error.message : "Request failed.";
        const record = authorityRequestId ? (await this.authorityRecords(coordinator)).get(authorityRequestId) : undefined;
        const receipt = record?.status === "accepted" ? record.receipt : undefined;
        if(receipt) results.push({requestId: request.requestId, creatorId:request.creatorId, command:record!.request.command, status: "accepted", receipt, acknowledgement: "review", error: attempted.get(request.pageId) === "review" || state.acknowledgements.some(ack=>ack.pageId===request.pageId && ack.phase==="needs-review") ? APPLIED_ROW_EDITED : CHANGE_ALREADY_APPLIED});
        else results.push({requestId: request.requestId, status: "review", error: message});
      }
    }
    for(const ack of (await backend.status()).acknowledgements) for(const row of all) if(row.pageId === ack.pageId && ack.phase !== "done") {
      row.error ??= ack.error;
      if(ack.phase === "abandoned") row.acknowledgement = "abandoned";
    }
    return all;
  }
  /** Write the declined acknowledgement once, by the same rule as an accepted one. */
  private async acknowledgeDeclined(request:InventoryRequest, authorityRequestId:string, declined:TeamInventoryDecline, attempted:Map<string,"pending"|"review">) {
    const prior = attempted.get(request.pageId);
    if(prior) return {acknowledgement: prior};
    try {
      const backend = await this.backend();
      const by = declined.principal.displayName || declined.principal.id;
      const ack = await backend.acknowledgeDeclinedRequest(request, {requestId: authorityRequestId, reason: declined.reason, by, at: declined.declinedAt});
      return {acknowledgement: ack.phase === "done" ? "written" : ack.phase};
    } catch(error) {
      return {acknowledgement: "review", error: error instanceof Error ? error.message : "Acknowledgement failed."};
    }
  }
  /** The authority's records by request ID, for a preview; empty when they cannot be read. */
  private async authorityRecords(coordinator:TeamInventoryCoordinator):Promise<Map<string, TeamInventoryRecord>> {
    try {
      const records = await coordinator.list(this.options.operatorContext());
      return new Map(records.map(record => [record.request.requestId, record]));
    } catch {
      return new Map();
    }
  }
  private async acceptedNotionRequests() {
    return new Set([...(this.options.coordinator ? await this.authorityRecords(this.options.coordinator) : new Map<string,TeamInventoryRecord>())].filter(([,r])=>r.status==="accepted" && r.receipt).map(([id])=>id));
  }
  private async decodeRequests(pages:unknown[],ids?:string[]) {return (await this.backend()).decodeInventoryRequestBatch(pages,await this.acceptedNotionRequests(),ids);}
  private async attest(context:unknown,pages:unknown[]) {if(!this.options.verifyHostBatch || !await this.options.verifyHostBatch(context,pages)) throw new Error("Trusted provider host attestation is required.");}
  async stageHostRequests(pages:unknown[],hostContext:unknown,input:{apply?:boolean;stage?:boolean}={}) {
    if(input.apply && input.stage)throw new Error("Choose staging for review or direct application, not both.");
    await this.authorityReady();await this.attest(hostContext,pages);const backend=await this.backend();const status=await backend.status();
    if(pages.some((p:any)=>p?.parent?.data_source_id!==status.mappings["inventory-requests"])) throw new Error("Host pages are outside the configured request source.");
    const batch=await this.decodeRequests(pages);return [...batch.errors.map(error=>({...error,status:"review"})),...await this.processRequests(batch.requests,input.apply===true,true,undefined,input.stage===true)];
  }
  private async connectorPages(batch:{dataSourceId:string;rows:Record<string,unknown>[]},hostContext:unknown):Promise<{pages:unknown[];errors:Array<{pageId:string;error:string}>;ids:string[]}> {
    await this.attest(hostContext,[batch]);const backend=await this.backend();const status=await backend.status();
    if(batch.dataSourceId!==status.mappings["inventory-requests"] || !Array.isArray(batch.rows)) throw new Error("Connector batch is outside the configured request source.");
    const schema=await this.transport!.schema(batch.dataSourceId);
    if(schema["Created by"]!=="created_by" || schema["Last edited by"]!=="last_edited_by") throw new Error("Provider system-created and last-editor property types are required.");
    const pages:unknown[]=[],errors:Array<{pageId:string;error:string}>=[];
    for(const row of batch.rows) {const pageId=typeof row.url==="string"?row.url:"";try{pages.push(normalizeConnectorRow(row,batch.dataSourceId));}catch(error){errors.push({pageId,error:error instanceof Error?error.message:"Invalid connector row."});}}
    return {pages,errors,ids:batch.rows.map(row=>typeof row["Request ID"]==="string"?row["Request ID"]:"")};
  }
  async stageHostConnectorRows(batch:{dataSourceId:string;rows:Record<string,unknown>[]},hostContext:unknown,input:{apply?:boolean;stage?:boolean}={}) {
    if(input.apply && input.stage)throw new Error("Choose staging for review or direct application, not both.");
    await this.authorityReady();const batchResult=await this.connectorPages(batch,hostContext);const decoded=await this.decodeRequests(batchResult.pages,batchResult.ids);
    return [...[...batchResult.errors,...decoded.errors].map(error=>({...error,status:"review"})),...await this.processRequests(decoded.requests,input.apply===true,true,undefined,input.stage===true)];
  }
  /** Read-only follower path; it never maps creators or submits authority operations. */
  async browseHostConnectorRows(batch:{dataSourceId:string;rows:Record<string,unknown>[]},hostContext:unknown) {
    const result=await this.connectorPages(batch,hostContext);const decoded=await this.decodeRequests(result.pages,result.ids);return {requests:decoded.requests,errors:[...result.errors,...decoded.errors]};
  }
  async prepareHostSubmission(input:InventoryRequestDraft, lookup:{requestId:string;dataSourceId:string;results:unknown[];hasMore:boolean}, hostContext:unknown) {
    validateDraft(input); await this.attest(hostContext,[lookup]); const backend=await this.backend(); const status=await backend.status();
    if(lookup.requestId!==input.requestId || lookup.dataSourceId!==status.mappings["inventory-requests"] || lookup.hasMore!==false || !Array.isArray(lookup.results) || lookup.results.length!==0) throw new Error("A fresh complete provider lookup with no matching request is required.");
    return backend.reserveHostSubmission(input);
  }
  async observeHostSubmission(page:unknown,hostContext:unknown) {await this.attest(hostContext,[page]);return (await this.backend()).observeHostSubmission(page);}
  async prepareHostAcknowledgement(page:unknown,hostContext:unknown) {
    await this.attest(hostContext,[page]);return this.prepareAcknowledgement(page);
  }
  private async prepareAcknowledgement(page:unknown) {
    const coordinator=await this.authorityReady();const {decodeInventoryRequests,notionAuthorityRequestId}=await import("../addons/notion-sync/src/durable");const request=decodeInventoryRequests([page])[0];
    const status=await (await this.backend()).status();if((page as any)?.parent?.data_source_id!==status.mappings["inventory-requests"]) throw new Error("Host page is outside the configured request source.");
    const authorityRequestId=notionAuthorityRequestId(status.connectionId!,status.mappings["inventory-requests"],request.pageId);const record=(await coordinator.list(this.options.operatorContext())).find(r=>r.request.requestId===authorityRequestId);
    if(!record?.receipt || record.status!=="accepted") throw new Error("The team hub has not confirmed this request yet.");
    const context=await this.options.contextForCreator(request.creatorId);if(context===undefined || context===null) throw new Error("This Notion user is not linked to a teammate. Ask a team admin to link them in the Access tab.");
    // Re-submitting verifies the creator principal and immutable command against the authority fingerprint.
    await coordinator.submit(context,{requestId:authorityRequestId,command:await this.command(request)});
    return (await this.backend()).reserveHostAcknowledgement(request,record.receipt);
  }
  async observeHostAcknowledgement(page:unknown,hostContext:unknown) {await this.authorityReady();await this.attest(hostContext,[page]);return (await this.backend()).observeHostAcknowledgement(page);}
  async prepareHostConnectorAcknowledgement(batch:{dataSourceId:string;rows:Record<string,unknown>[]},hostContext:unknown) {const {pages,errors}=await this.connectorPages(batch,hostContext);if(pages.length!==1 || errors.length)throw new Error("Exactly one valid fresh request row is required.");return this.prepareAcknowledgement(pages[0]);}
  async observeHostConnectorAcknowledgement(batch:{dataSourceId:string;rows:Record<string,unknown>[]},hostContext:unknown) {await this.authorityReady();const {pages,errors}=await this.connectorPages(batch,hostContext);if(pages.length!==1 || errors.length)throw new Error("Exactly one valid fresh acknowledgement row is required.");return (await this.backend()).observeHostAcknowledgement(pages[0]);}
}
function normalizeStatus(value:unknown):string {const status=typeof value==="string"?value.trim().toLowerCase().replace(/\s+/g,"-"):"";if(!["in-stock","low","depleted","archived","lost","needs-review"].includes(status)) throw new Error("Notion status is not a supported inventory status.");return status;}
function validateDraft(input:InventoryRequestDraft) {const sign=inventoryAmountSign(input.amount);if(sign===null || (input.intent==="delta" && sign===0) || (input.intent==="absolute" && sign<0)) throw new Error("Invalid request amount.");}
function normalizeConnectorRow(row:Record<string,unknown>,dataSourceId:string):unknown {
  const creator=connectorUser(row["Created by"]),editor=connectorUser(row["Last edited by"]);const url=typeof row.url==="string"?row.url:"";
  const match=url.match(/^https:\/\/(?:app\.)?notion\.com\/p\/([0-9a-f]{32})(?:\?.*)?$/i);if(!match)throw new Error("Connector row lacks a canonical Notion page URL.");
  const compact=match[1].toLowerCase(),id=`${compact.slice(0,8)}-${compact.slice(8,12)}-${compact.slice(12,16)}-${compact.slice(16,20)}-${compact.slice(20)}`;
  const rich=(value:unknown)=>({rich_text:[{text:{content:typeof value==="string"?value:""}}]});
  const properties:Record<string,unknown>={};for(const key of ["Request ID","Item ID","Amount","Reason","Expected Revision","Result","Applied Revision"])properties[key]=rich(row[key]);
  properties.Name={title:[{text:{content:typeof row.Name==="string"?row.Name:""}}]};properties.Status={status:{name:row.Status}};properties.Intent={select:{name:row.Intent}};
  if("Actor" in row || "Assignee" in row)throw new Error("Editable actor fields are not trusted.");
  return {object:"page",id,parent:{data_source_id:dataSourceId},created_by:{id:creator},last_edited_by:{id:editor},properties};
}
function connectorUser(value:unknown):string {const match=typeof value==="string"?value.match(/^user:\/\/([0-9a-f-]{36})$/i):null;if(!match)throw new Error("Connector row lacks a provider system user identifier.");return match[1].toLowerCase();}
