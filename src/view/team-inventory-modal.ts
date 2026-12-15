import { canonicalInventoryStockList } from "../notebook-inventory-import";
/**
 * Team inventory dashboard.
 *
 * One modal for the shared-inventory workflow: connection and health, stock
 * requests with stable request IDs, operator preview and apply, history with
 * corrections, outside-change review, fork acknowledgement, interrupted
 * enrollment, persistence repair, credentials, the Notion queue and
 * publication lifecycle, and GBrain publication status.
 *
 * The modal never decides an inventory outcome. Authority actions go through
 * the TeamInventoryDashboard controller, which owns drafts, preview tokens and
 * request identity. Notion, credential and GBrain actions go through the
 * injected host, which wraps the runtime with this device's trusted session.
 * A follower sees only its own queue lifecycle; canonical apply is never
 * offered there. Tokens are never shown: credential issuance returns a
 * private file path, and a Notion token typed into the connect form is handed
 * to secure storage and cleared from the form.
 */
import type { App } from "obsidian";
import { inventoryReason } from "../inventory-reason";
import { normalizeInventoryIdentity } from "../notebook-inventory";
import { teamInventoryFormStocks, teamInventoryRestorableArtifact, TEAM_INVENTORY_REBIND_CONFIRM } from "../team-inventory-access";
import { isInventoryListingKnownPath } from "../inventory-stock-constraints";
import { buildTeamInventoryConnectTask, buildTeamInventorySubmitTask, buildTeamInventoryIntakeTask, buildTeamInventoryAcknowledgeTask, type TeamInventoryAgentTaskContext } from "../team-inventory-agent-tasks";
import { MolBioModal } from "./molbio-modal";
import { setButtonDisabledReason, setInlineStatus, setupAccessibleTablist, type AccessibleTab } from "./ui-utils";
import type {
  TeamInventoryDashboard,
  TeamInventoryDashboardDraft,
  TeamInventoryDashboardPreview,
  TeamInventoryDashboardState,
  TeamInventoryDashboardStock,
} from "../team-inventory-dashboard";
import { TEAM_INVENTORY_OTHER_HUB, type TeamInventoryCommand, type TeamInventoryRecord } from "../team-inventory";
import { buildTeamInventoryHostPublicationTask } from "../team-inventory-host-publication-task";
import type { VaultRevision } from "../vault-revision";

// ── Integration surface ──────────────────────────────────────────────────

/** The controller methods this modal drives. The host keeps one controller per vault across reopen. */
export type TeamInventoryDashboardController = Pick<TeamInventoryDashboard,
  | "snapshot" | "subscribe" | "refresh" | "createDraft" | "updateDraft" | "discardDraft" | "saveDrafts"
  | "sealDraft" | "confirmQueuedDraft" | "retireDraft" | "createForkReview" | "acknowledgeForkReview"
  | "submitDraft" | "previewRequest" | "applyRequest" | "compare" | "createResolutionDraft" | "resolveDraft"
  | "acknowledgeFork" | "recover" | "enable" | "reconnectAuthority" | "reviewEnrollment" | "resolveEnrollment"
  | "resumeEnrollment" | "reviewPersistence" | "repairPersistence" | "reviewEvidence" | "repairEvidence" | "decline">
  // The repairs exist only in this dashboard (no command, bridge route or MCP action); optional for older controllers.
  & Partial<Pick<TeamInventoryDashboard, "restoreMarker" | "removeStaleMarker" | "rebindAsHub">>;

/** Notion team actions the modal can request; the runtime enforces role and follower limits. */
export type TeamInventoryNotionAction =
  | "status" | "connect" | "setup" | "reconcile-setup" | "configure-queue" | "browse" | "submit"
  | "sync-requests" | "preview-publish" | "publish" | "pullback-preview" | "pullback"
  | "recover" | "confirm-publication-create" | "abandon-publication"
  | "recover-submissions" | "confirm-submission" | "abandon-submission"
  | "recover-acknowledgements" | "confirm-acknowledgement" | "abandon-acknowledgement"
  | "retire-published-reference" | "rewrite-acknowledgement";

export interface TeamInventoryCredentialRequest {
  /** Authority admins name the principal; a follower credential receives a generated requester ID. */
  id: string;
  displayName: string;
  role: "requester" | "operator" | "admin";
  /** Provider user IDs mapped to this principal for Notion creator identity. */
  notionCreatorIds: string[];
  notionHost: boolean;
}

/**
 * Host services wrapping the runtime with this device's trusted local session.
 * Every method may reject; the modal shows the message and keeps the user's input.
 */
export interface TeamInventoryModalHost {
  /** `runtime.notionAction(runtime.localContext(), action, input)`. */
  notion(action: TeamInventoryNotionAction, input?: Record<string, unknown>): Promise<unknown>;
  /** `runtime.setNotionQueue(runtime.localContext(), notionQueueUrl)`; admin only. */
  setNotionQueue(notionQueueUrl: string): Promise<unknown>;
  /**
   * Authority: `runtime.managePrincipal(runtime.localContext(), "issue", request)`.
   * Follower: `runtime.createLocalFollowerCredential(request.notionHost)`.
   * Returns only the private credential file path, never the token.
   */
  issueCredential(request: TeamInventoryCredentialRequest): Promise<{ path: string; principalId: string }>;
  /** `runtime.managePrincipal(runtime.localContext(), "revoke", { id })`. */
  revokeCredential(principalId: string): Promise<unknown>;
  /** `runtime.memoryAction(runtime.localContext(), action, input)`; admin only. */
  memory(action: "status" | "recover" | "revoke", input: { output: string; expectedGeneration?: string }): Promise<unknown>;
  /** Opens the existing Team memory preview, which carries the native-helper instructions. */
  openTeamMemory(): void;
  /** The configured GBrain output folder, or an empty string. */
  memoryOutputFolder(): string;
  copyText(text: string): Promise<void>;
  /** `runtime.closeTeam(teamName)` on the team hub; the host then reopens the dashboard on the first-time screen. */
  closeTeam(teamName: string): Promise<unknown>;
  /** `runtime.leaveTeam(teamName)`; the host then reopens the dashboard on the first-time screen. */
  leaveTeam(teamName?: string): Promise<unknown>;
  /** `runtime.endLostTeam(teamName)` on a member whose team hub's computer is gone for good; the host then reopens the
   * dashboard on the first-time screen. */
  endLostTeam?(teamName: string): Promise<unknown>;
  /**
   * `runtime.joinReplacedTeam(teamName)` on a member whose vault's team file names another team; the host
   * then reopens the dashboard.
   */
  joinReplacedTeam?(teamName: string): Promise<unknown>;
  /** Shared-folder requests. Member: `requestToJoin`, `askToJoinAgain`, `submitVaultRequest`, `myVaultRequests`. Hub admin, with the local
   * context: `listJoinRequests`, `listApprovedDevices`, `approveDevice`, `refuseDevice`, `removeDevice`. */
  vault?(action: TeamInventoryVaultAction, input?: Record<string, unknown>): Promise<unknown>;
}

export type TeamInventoryVaultAction = "join" | "again" | "cancel" | "send" | "mine" | "waiting" | "approved" | "approve" | "refuse" | "remove";

export type TeamInventoryTab = "requests" | "review" | "notion" | "access" | "memory";

export interface TeamInventoryModalOptions {
  controller: TeamInventoryDashboardController;
  host: TeamInventoryModalHost;
  initialTab?: TeamInventoryTab;
  /** Opens the Requests tab on this stock with the Use or Restock form showing and the amount focused. */
  initialStock?: { path: string; kind: "use" | "restock" };
  /** A control to focus once it renders, by its `data-ti-key` (the palette's setup command passes "enable-name"). */
  initialFocus?: string;
  onDispose?: () => void;
}

// ── Value checks for backend data ────────────────────────────────────────

type Tone = "ok" | "info" | "warn" | "error" | "muted";
type Mode = "authority" | "follower" | "single" | "unavailable" | "unknown";
type Role = "requester" | "operator" | "admin";
type Result<T> = { ok: true; value: T } | { ok: false; error: string };

const REVISION = /^sha256:[0-9a-f]{64}$/;
const CREDENTIAL_ID = /^[a-zA-Z0-9._@-]{1,128}$/;
const NOTION_USER_ID = /^[-a-zA-Z0-9]{1,128}$/;
const AMOUNT = /^(\d+(?:\.\d+)?|\.\d+)\s*[^\s\d+-][^\s]*$|^(\d+(?:\.\d+)?|\.\d+)$/;
const ROLES: readonly Role[] = ["requester", "operator", "admin"];
const ROLE_LABEL: Record<Role, string> = { requester: "Requester", operator: "Operator", admin: "Admin" };
const STOCK_LIST_LIMIT = 200;
const HISTORY_LIMIT = 100;
const ROW_LIMIT = 100;

const isRevision = (value: unknown): value is VaultRevision => typeof value === "string" && REVISION.test(value);
const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const asList = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const asText = (value: unknown): string | null => typeof value === "string" && value.trim() ? value : null;
const asCount = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);
/** A message the runtime worded as a sentence passes through; anything else (an engine message such as
 * "Cannot read properties of undefined") reads as one plain sentence, and the raw text stays under Details. */
const NOTION_STATUS_UNREAD = "Notion's status could not be read. Try Check status again.";
const notionStatusLine = (raw: string): string => /^[A-Z][^]*[.!?]$/.test(raw.trim()) ? raw : NOTION_STATUS_UNREAD;

function show(value: unknown, fallback = "—"): string {
  if (typeof value === "string") return value.trim() ? value : fallback;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return fallback;
}

function shortRevision(value: unknown): string {
  if (value === null) return "none";
  if (isRevision(value)) return `${value.slice(0, 15)}…`;
  return typeof value === "string" && value ? "unrecognized value" : "—";
}

function formatTime(value: unknown): string {
  if (typeof value !== "string") return "—";
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "—";
}

/** A name typed on another computer: plain text, cut at 60 characters for display. */
function typedName(value: unknown): string {
  const name = show(value, "Unnamed computer");
  return name.length > 60 ? `${name.slice(0, 59)}…` : name;
}
const TYPE_TEAM_NAME = "Type the team name exactly as shown.", TYPE_NEW_NAME = "Type the new team's name exactly as shown.", TYPE_REASON = "Type a reason first.";
/** A confirm field's label names what to type, so the field needs no example text that looks filled in. */
function typeLabel(name: string | null, ending: string): string {
  return `Type ${name ? typedName(name) : "the team name"} ${ending}`;
}

function roleOf(value: unknown): Role | null {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value) ? value as Role : null;
}

function queueIdFromUrl(value: unknown): string | null {
  const match = typeof value === "string" ? value.match(/^collection:\/\/([0-9a-f-]{36})$/i) : null;
  return match ? match[1].toLowerCase() : null;
}

/** Inspectable evidence for recovery disclosures; secrets never reach the modal, but keys named like one stay hidden. */
function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, (key, entry) => /secret|password|bearer/i.test(key) ? "[hidden]" : entry, 2) ?? "";
  } catch {
    return "This evidence could not be displayed.";
  }
}

/** SHA-256 revision of an exact note text, matching the authority's revision format. */
async function revisionOf(source: string): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(source));
  return `sha256:${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("")}`;
}

type DiffLine = { kind: "same" | "add" | "remove"; text: string };

/** Line diff for small stock notes; returns null when either side is too long to diff here. */
function diffLines(before: string, after: string, limit = 600): DiffLine[] | null {
  const a = before.split("\n"), b = after.split("\n");
  if (a.length > limit || b.length > limit) return null;
  const rows = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) rows[i][j] = a[i] === b[j] ? rows[i + 1][j + 1] + 1 : Math.max(rows[i + 1][j], rows[i][j + 1]);
  }
  const out: DiffLine[] = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { out.push({ kind: "same", text: a[i] }); i++; j++; }
    else if (rows[i + 1][j] >= rows[i][j + 1]) out.push({ kind: "remove", text: a[i++] });
    else out.push({ kind: "add", text: b[j++] });
  }
  while (i < a.length) out.push({ kind: "remove", text: a[i++] });
  while (j < b.length) out.push({ kind: "add", text: b[j++] });
  return out;
}

function pathOf(command: TeamInventoryCommand): string {
  return command.kind === "register" ? command.item.path : command.path;
}

/** An amount whose number and unit stay on one line: "5 uL" with a no-break space. */
function keepUnit(amount: string): string {
  return amount.replace(/(\d)\s+(?=\S)/g, "$1\u00a0");
}

/** Plain-language description of a command, never a raw JSON dump. */
function describeCommand(command: TeamInventoryCommand | undefined, requestId?: string): string {
  if (!command) return "Unknown change";
  switch (command.kind) {
    case "use": return `Use ${keepUnit(show(command.amountDelta))}`;
    case "restock": return `Restock ${keepUnit(show(command.amountDelta))}`;
    case "edit": {
      const patch = asRecord(command.patch);
      const fields = Object.keys(patch);
      const base = fields.length>1 ? "Edit stock details" : typeof patch.amount === "string" ? `Set amount to ${patch.amount}`
        : typeof patch.status === "string" ? `Set status to ${patch.status}`
          : fields.length ? `Edit ${fields.join(", ")}` : "Edit";
      return command.correctsRequestId ? `${base} (correction)` : base;
    }
    case "register": return `Add ${show(command.item?.name, show(command.item?.id, "stock"))}`;
    // Stock setup and plasmid enrollment share this label.
    case "adopt": return /^(?:plasmid-)?enroll(?:ment-review)?:/.test(requestId ?? "") ? "Added to team inventory" : "Kept a change made outside Team inventory";
    case "revert": return "Restored the recorded version";
    default: return "Unknown change";
  }
}

type FieldChange = [field: string, before: unknown, after: unknown];

function fieldText(input: unknown): string {
  if (input === undefined || input === null || input === "") return "—";
  if (Array.isArray(input)) return input.join(", ");
  return typeof input === "object" ? JSON.stringify(input) : String(input);
}

/** The stock as it was before a plan and as the plan leaves it, from the executor's recipe. */
function planItems(plan: { data?: unknown } | undefined): { before: Record<string, unknown>; after: Record<string, unknown> } {
  const data = asRecord(plan?.data);
  return { before: asRecord(data.beforeItem), after: asRecord(data.item) };
}

/** Field-level changes a plan makes to a stock; empty when the plan does not carry both versions. */
function itemChanges(plan: { data?: unknown } | undefined): FieldChange[] {
  const { before, after } = planItems(plan);
  if (!Object.keys(before).length || !Object.keys(after).length) return [];
  const isObject = (value: unknown) => !!value && typeof value === "object" && !Array.isArray(value);
  const changes: FieldChange[] = [];
  for (const field of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (["path", "createdAt", "updatedAt", "initialAmount"].includes(field)) continue;
    if (field === "location") {
      const left = asRecord(before.location);
      const right = asRecord(after.location);
      for (const part of new Set([...Object.keys(left), ...Object.keys(right)])) {
        if (JSON.stringify(left[part]) !== JSON.stringify(right[part])) changes.push([`Location: ${part}`, left[part], right[part]]);
      }
    } else if (!isObject(before[field]) && !isObject(after[field]) && JSON.stringify(before[field]) !== JSON.stringify(after[field])) {
      changes.push([field === "amount" ? "Amount" : field, before[field], after[field]]);
    }
  }
  return changes;
}

/** What a new stock note will hold, "—" before; each value is plan text cut at 120 characters. */
function newStockRows(plan: TeamInventoryDashboardPreview["review"]["plan"]): FieldChange[] {
  const { after } = planItems(plan);
  const where = asRecord(after.location);
  const rows: Array<[string, unknown]> = [["Name", after.name], ["Stock ID", after.id ?? plan.itemId], ["Amount", after.amount],
    ["Location", [where.freezer, where.shelf, where.box].filter(part => asText(part)).join(" / ")], ["Stock note", plan.path ?? after.path],
    ...(plan.beforeArtifacts ?? []).filter(entry => entry.write).map(entry => ["Stock list", entry.path] as [string, unknown])];
  return rows.flatMap(([field, value]) => { const text = asText(value); return text ? [[field, undefined, text.length > 120 ? `${text.slice(0, 119)}…` : text] as FieldChange] : []; });
}

/** "50 → 45 uL" when both amounts share a unit, otherwise "50 uL → 45 mL". */
function amountChange(before: unknown, after: unknown): string {
  const left = fieldText(before);
  const right = fieldText(after);
  const a = left.match(/^([\d.]+)\s*(\S+)$/);
  const b = right.match(/^([\d.]+)\s*(\S+)$/);
  return a && b && a[2] === b[2] ? `${a[1]} → ${b[1]}\u00a0${b[2]}` : `${keepUnit(left)} → ${keepUnit(right)}`;
}

/** What a recorded change did, in amounts: "50 → 45 uL", "location: Shelf S1 → S2". */
function changeSummary(record: TeamInventoryRecord): string {
  const changes = itemChanges(record.plan);
  if (changes.length) {
    return changes.map(([field, before, after]) => field === "Amount" ? amountChange(before, after)
      : field.startsWith("Location: ") ? `location: ${field.slice(10).replace(/^./, c => c.toUpperCase())} ${fieldText(before)} → ${fieldText(after)}`
        : `${field}: ${fieldText(before)} → ${fieldText(after)}`).join("; ");
  }
  const amount = asText(planItems(record.plan).after.amount);
  if (!amount) return "—";
  const kind = record.request.command.kind;
  return kind === "register" ? `Added with ${amount}` : kind === "revert" ? `Restored to ${amount}` : `${amount}`;
}

/** The amount a stock note's frontmatter records, for showing a note's text as an amount. */
function sourceAmount(source: string | null | undefined): string | null {
  const match = source?.match(/^amount:\s*["']?([^"'\n]+?)["']?\s*$/m);
  return match ? match[1] : null;
}

/** "Only 47 uL left." from the stock engine, said as the person asked it: "Can't use 100 uL: Taq buffer has 47 uL." */
function overdrawText(command: TeamInventoryCommand | undefined, stock: string, error: string): string | null {
  const left = error.match(/Only (.+?) left/i);
  return command?.kind === "use" && left ? `Can't use ${command.amountDelta}: ${stock} has ${left[1]}.` : null;
}

// ── Notion result views (validated from unknown runtime returns) ──────────

interface OutboxEntryView { requestId: string; phase: string; pageId: string | null; error: string | null }
interface NotionRunView { id: string; asOf: string | null; previewedAt: string | null; needsRefresh: boolean; phases: string[]; conflicts: number }
interface NotionStatusView {
  connectionId: string | null; workspaceId: string | null; workspaceName: string | null; parentPageId: string | null; setupPending: boolean;
  mode: string; providerOperationsReady: boolean;
  requestSource: string | null; mappings: Record<string, string>; published: number;
  runs: NotionRunView[]; submissions: OutboxEntryView[]; acknowledgements: OutboxEntryView[];
}

function parseOutbox(value: unknown): OutboxEntryView[] {
  return asList(value).flatMap(raw => {
    const entry = asRecord(raw), requestId = asText(entry.requestId);
    return requestId ? [{ requestId, phase: show(entry.phase, "unknown"), pageId: asText(entry.pageId), error: asText(entry.error) }] : [];
  });
}

function parseNotionStatus(raw: unknown): NotionStatusView {
  const value = asRecord(raw);
  const mappings: Record<string, string> = {};
  for (const [key, id] of Object.entries(asRecord(value.mappings))) if (typeof id === "string" && id) mappings[key] = id;
  return {
    connectionId: asText(value.connectionId), workspaceId: asText(value.workspaceId), workspaceName: asText(value.workspaceName), parentPageId: asText(value.parentPageId),
    mode: asText(value.mode) ?? "unconfigured", providerOperationsReady: value.providerOperationsReady === true,
    setupPending: value.setupPending === true, requestSource: mappings["inventory-requests"]?.toLowerCase() ?? null, mappings,
    published: asList(value.published).length,
    runs: asList(value.runs).flatMap(entry => {
      const run = asRecord(entry), id = asText(run.id);
      return id ? [{ id, asOf: asText(run.asOf), previewedAt: asText(run.previewedAt), needsRefresh: run.needsRefresh === true,
        phases: asList(run.phases).filter((phase): phase is string => typeof phase === "string"), conflicts: asCount(run.conflicts) }] : [];
    }),
    submissions: parseOutbox(value.submissions), acknowledgements: parseOutbox(value.acknowledgements),
  };
}

interface QueueRequestView { requestId: string; pageId: string; creatorId: string; status: string; itemId: string; intent: string; amount: string; reason: string }
interface QueueBatchView { requests: QueueRequestView[]; errors: Array<{ pageId: string; error: string }> }

function parseQueueBatch(raw: unknown): QueueBatchView {
  const value = asRecord(raw);
  return {
    requests: asList(value.requests).flatMap(entry => {
      const row = asRecord(entry), requestId = asText(row.requestId);
      return requestId ? [{ requestId, pageId: show(row.pageId, ""), creatorId: show(row.creatorId, ""), status: show(row.status, "Unknown"),
        itemId: show(row.itemId, ""), intent: show(row.intent, ""), amount: show(row.amount, ""), reason: show(row.reason, "") }] : [];
    }),
    errors: asList(value.errors).map(entry => { const row = asRecord(entry); return { pageId: show(row.pageId, ""), error: show(row.error, "Needs review.") }; }),
  };
}

function describeQueueChange(row: { intent: string; amount: string }): string {
  if (row.intent === "absolute") return `Set amount to ${row.amount}`;
  const amount = row.amount.trim();
  return amount.startsWith("-") ? `Use ${amount.slice(1).trim()}` : `Restock ${amount.replace(/^\+/, "").trim()}`;
}

const NOTION_WRITE_UNCONFIRMED="A write that is not confirmed stays here.";

interface IntakeRowView { requestId: string; idLabel: string; done: boolean; status: string; creatorId: string | null; change: string; path: string | null; itemId: string | null; error: string | null; receipt: string | null; acknowledgement: string | null; reason: string | null }

/** A row this Accept applied is always shown. */
function shownIntake(rows: IntakeRowView[]): IntakeRowView[] {
  return rows.filter(row => !row.done || row.status === "accepted");
}

function parseIntake(raw: unknown): IntakeRowView[] {
  // A sync also lists, per request, what writing back to Notion would do: acknowledgements[] {requestId, pageId, acknowledgement}.
  const acks = new Map(asList(asRecord(raw).acknowledgements).flatMap(entry => {
    // Joined by page when the result names its page; by request ID only for a result that does not.
    const ack = asRecord(entry), value = asText(ack.acknowledgement);
    return value ? [["p:" + asText(ack.pageId), value] as const, ["i:" + asText(ack.requestId), value] as const] : [];
  }));
  return asList(asRecord(raw).results ?? raw).map(entry => {
    const row = asRecord(entry), command = asRecord(row.command);
    const kind = command.kind;
    const change = kind === "use" || kind === "restock" || kind === "edit" ? describeCommand(command as unknown as TeamInventoryCommand) : "—";
    const requestId = show(row.requestId, show(row.pageId, "Unidentified row"));
    return { requestId, idLabel: asText(row.requestId) ? "Request ID" : "Notion page", done: row.done === true, status: show(row.status, "review"), creatorId: asText(row.creatorId),
      change, path: change === "—" ? null : show(command.path, ""), itemId: asText(row.itemId), error: asText(row.error), receipt: asText(asRecord(row.receipt).operationId),
      acknowledgement: asText(row.acknowledgement) ?? acks.get(asText(row.pageId) ? "p:" + asText(row.pageId) : "i:" + requestId) ?? null, reason: asText(row.reason) };
  });
}

interface PublishItemView { molbioId: string; action: string; reason: string; changedFields: string[]; sourcePath: string }
interface PublishPreviewView { runId: string; asOf: string | null; ledgerRevision: string | null; previewedAt: string | null; summary: Record<string, number>; items: PublishItemView[]; warnings: string[] }

function parsePublishPreview(raw: unknown): PublishPreviewView | null {
  const value = asRecord(raw), dry = asRecord(value.dryRun), runId = asText(value.runId);
  if (!runId) return null;
  const summary: Record<string, number> = {};
  for (const [key, count] of Object.entries(asRecord(dry.summary))) summary[key] = asCount(count);
  return {
    runId, asOf: asText(value.asOf), ledgerRevision: asText(value.ledgerRevision), previewedAt: asText(value.previewedAt), summary,
    items: asList(dry.items).map(entry => { const item = asRecord(entry); return { molbioId: show(item.molbioId), action: show(item.action, "unknown"), reason: show(item.reason, ""),
      changedFields: asList(item.changedFields).filter((field): field is string => typeof field === "string"), sourcePath: show(item.sourcePath, "") }; }),
    warnings: asList(dry.warnings).filter((warning): warning is string => typeof warning === "string"),
  };
}

interface PullbackProposalView { raw: Record<string, unknown>; itemId: string; path: string; status: string; pageId: string }
interface PullbackView { proposals: PullbackProposalView[]; conflicts: Array<{ molbioId: string; field: string; reason: string }>; warnings: string[] }

function parsePullback(raw: unknown): PullbackView {
  const value = asRecord(raw);
  return {
    // The exact proposal object is sent back unchanged so the service can compare it with a fresh review.
    proposals: asList(value.proposals).flatMap(entry => {
      const proposal = asRecord(entry), itemId = asText(proposal.itemId), pageId = asText(proposal.pageId);
      return itemId && pageId ? [{ raw: proposal, itemId, pageId, path: show(proposal.path), status: show(proposal.status) }] : [];
    }),
    conflicts: asList(value.conflicts).map(entry => { const row = asRecord(entry); return { molbioId: show(row.molbioId), field: show(row.field), reason: show(row.reason, "Needs review.") }; }),
    warnings: asList(value.warnings).filter((warning): warning is string => typeof warning === "string"),
  };
}

/** What writing back to the request's Notion row would do (preview) or did (apply), in the person's words. */
function notionRowText(row: IntakeRowView): string {
  switch (row.acknowledgement) {
    case "would-write": return row.status === "declined" ? `Would write Declined: ${row.reason ?? "no reason given"}` : "Would write Done";
    case "confirmed": case "would-confirm": return "Already written";
    case "needs-review": case "review": return "Needs review";
    case "pending": return "Not written yet";
    case "written": return row.status === "declined" ? `Wrote Declined: ${row.reason ?? "no reason given"}` : "Wrote Done";
    case "abandoned": return "Stopped trying";
    case null: return "—";
    default: return row.acknowledgement;
  }
}

interface SubmissionReviewView { requestId: string; pageId: string | null; itemId: string; amount: string; reason: string; intent: string }
interface AckReviewView { requestId: string; pageId: string | null; matches: boolean | null }
interface RunReviewView { runId: string; entries: Array<{ index: number; phase: string; reason: string; resultId: string | null }> }
interface OutboxReviewView { submissions: SubmissionReviewView[]; acks: AckReviewView[]; runs: RunReviewView[] }

function parseSubmissionReviews(raw: unknown): SubmissionReviewView[] {
  return asList(raw).flatMap(entry => {
    const row = asRecord(entry), request = asRecord(row.request), requestId = asText(request.requestId) ?? asText(row.requestId);
    return requestId ? [{ requestId, pageId: asText(row.pageId), itemId: show(request.itemId, ""), amount: show(request.amount, ""), reason: show(request.reason, ""), intent: show(request.intent, "") }] : [];
  });
}

function parseAckReviews(raw: unknown): AckReviewView[] {
  return asList(raw).flatMap(entry => {
    const row = asRecord(entry), requestId = asText(row.requestId);
    return requestId ? [{ requestId, pageId: asText(row.pageId), matches: typeof row.matches === "boolean" ? row.matches : null }] : [];
  });
}

function parseRunReview(raw: unknown): RunReviewView | null {
  const value = asRecord(raw), runId = asText(value.runId);
  if (!runId) return null;
  return { runId, entries: asList(value.entries).map((entry, index) => { const row = asRecord(entry); return { index, phase: show(row.phase, "unknown"), reason: show(row.reason, ""), resultId: asText(row.resultId) }; }) };
}

interface MemoryStatusView { output: string; publishReady: boolean; message: string; generation: string | null; state: string | null; generatedAt: string | null; entries: number; tombstones: number; remoteDeletion: string }

function parseMemoryStatus(raw: unknown, output: string): MemoryStatusView {
  const value = asRecord(raw), manifest = asRecord(value.manifest);
  return {
    output: show(value.output, output), publishReady: value.publishReady === true, message: show(value.message, ""),
    generation: asText(manifest.generation), state: asText(manifest.state), generatedAt: asText(manifest.generatedAt),
    entries: asList(manifest.entries).length, tombstones: asList(manifest.tombstones).length,
    remoteDeletion: show(manifest.remoteDeletion ?? value.remoteVerification, "unverified"),
  };
}

const OUTBOX_PHASE: Record<string, { label: string; tone: Tone }> = {
  done: { label: "Sent", tone: "ok" },
  inflight: { label: "Sending; outcome uncertain", tone: "warn" },
  "needs-review": { label: "Needs your review", tone: "warn" },
  abandoned: { label: "Retired after review", tone: "muted" },
};
const outboxPhase = (phase: string) => OUTBOX_PHASE[phase] ?? { label: phase, tone: "muted" as Tone };

const REQUEST_STATUS: Record<string, { label: string; tone: Tone }> = {
  pending: { label: "Pending", tone: "info" },
  accepted: { label: "Accepted", tone: "ok" },
  conflict: { label: "Conflict", tone: "warn" },
  failed: { label: "Failed", tone: "error" },
  declined: { label: "Declined", tone: "muted" },
};
const requestStatus = (status: string) => REQUEST_STATUS[status] ?? { label: "Unknown", tone: "muted" as Tone };
/** The word that starts each status in Requests from this computer, in History's tones. */
const VAULT_MARK: Record<string, [string, Tone]> = { sent: ["Sent", "muted"], waiting: ["Waiting", "info"], accepted: ["Accepted", "ok"],
  declined: ["Declined", "muted"], conflict: ["Not applied", "warn"], failed: ["Not applied", "warn"], refused: ["Refused", "error"], unreadable: ["Refused", "error"],
  missing: ["Missing", "warn"] };
/** The sentence after a request's badge. Waiting, Accepted and Declined say it all in the badge (the reason and the
 * amount have their own columns); Sent says when it arrives; Not applied, Refused and a status with no badge keep the runtime's sentence. */
function vaultStatusSentence(status: string | null, message: string): string {
  if (status === "waiting" || status === "accepted" || status === "declined") return "";
  return status === "sent" ? "The team hub picks it up when this folder syncs and its computer is on." : message;
}

const AWAY_SENTENCE = "The team hub's disk is not connected. Moved this vault here? Reconnect as the team hub. A copy? Connect the original's disk first.";
const TEAM_OFF = "This vault's team was turned off, so there is nothing to request.";
const HUB_ARCHIVE = "MolBio removes team token files. The local archive keeps the hub's signing secret, request history and full note copies outside the vault.";
const MEMBER_ARCHIVE = "MolBio removes local team token files, the request key and the list of sent requests. Settings and drafts stay on this computer.";
const PAUSED_POINTER = "Requests are paused. The status above says why.";
const REPAIRED = "Records repaired. Requests can be applied again.";
/** The team hub's turn-off record is in this vault (the status box offers Leave the team): every sentence says the team was turned off. */
function teamTurnedOff(view: { markerMissing: boolean; canRestoreMarker: boolean; canRebindAsHub: boolean; staleMarker: boolean; leaveNeedsTeamName: boolean; problem: string | null }): boolean {
  return view.markerMissing && !view.canRestoreMarker && !view.canRebindAsHub && !view.staleMarker && !!view.problem && !view.leaveNeedsTeamName;
}

/** A member computer's badge and second sentence for each join state but approved ("" while it is read). */
const JOIN_COPY: Record<string, [string, Tone, string?]> = {
  "": ["Checking", "muted"],
  "not-asked": ["Not joined yet", "info", "To send requests through the shared folder, ask to join on the Requests tab."],
  waiting: ["Waiting", "info", "This computer is waiting for the team hub to approve it."],
  refused: ["Refused", "error", "The team hub refused this computer."],
  removed: ["Removed", "error", "The team hub removed this computer."],
};
/** The line under the team name: what this computer is, written for the state it is in. */
function statusSummary(view: Parameters<typeof teamTurnedOff>[0] & { mode: Mode; team: string | null; role: Role | null; configured: boolean }, fallback: string, join: string): string {
  if (teamTurnedOff(view)) return TEAM_OFF;
  if (view.markerMissing && view.team) {
    return view.canRestoreMarker || view.role === "admin"
      ? `This computer is the team hub for ${view.team}. It can't accept requests while the team file is missing.`
      : `This computer is a member of ${view.team}. It can't send requests while the team file is missing.`;
  }
  if (view.mode === "follower" && view.team) return join === "approved" ? `This computer is a member of ${view.team}. It sends requests; only the team hub changes stock.`
    : `This vault belongs to ${view.team}.${JOIN_COPY[join]?.[2] ? ` ${JOIN_COPY[join][2]}` : ""}`;
  return fallback;
}
/** The badge keeps "Team hub" and says when it can't accept requests; a turned-off team reads so, not "Paused". */
function hubBadge(view: Parameters<typeof teamTurnedOff>[0] & { mode: Mode; hubStopped: boolean }, copy: { label: string; tone: Tone }): [string, Tone] {
  if (teamTurnedOff(view)) return ["Turned off", "muted"];
  if (view.hubStopped) return ["Team hub · Stopped", "error"];
  if (view.mode === "unavailable" && (view.canRebindAsHub || view.canRestoreMarker)) return ["Team hub · Paused", "error"];
  return [copy.label, copy.tone];
}
/** The store's sentence when this window still holds the hub from before a plugin reload. */
const HUB_RELOADED = /^The team hub stopped when the plugin reloaded\./;
/** The reason under "can't accept requests right now", written for the dashboard: the person is already in Team inventory
 * and the Reconnect button is beside it, so the runtime's "Open Team inventory and choose Reconnect…" stays for Notices. */
function hubStoppedReason(problem: string | null): string {
  if (!problem || /^The team hub is not running on this computer\./.test(problem)) {
    return "Its link to the team record closed, perhaps after Obsidian quit unexpectedly.";
  }
  return problem.replace(/,? then choose Reconnect the team hub\.$/, ", then reconnect.").replace(/\s*Open Team inventory and choose Reconnect the team hub\.$/, "");
}
/** "All 2 stock notes match the team record (checked 8:17 AM)": the count and the local time of the last check. */
function checkLine(count: number, checkedAt: string | undefined): string {
  const time = checkedAt ? new Date(checkedAt) : null;
  const when = time && !Number.isNaN(time.getTime()) ? ` (checked ${time.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })})` : "";
  if (count === 0) return `The team record has no stock notes yet${when}`;
  return `${count === 1 ? "The stock note matches" : count === 2 ? "Both stock notes match" : `All ${count} stock notes match`} the team record${when}`;
}

/** "today 2:32 PM", or the date and time on another day, as the dialog writes times elsewhere; null without a valid time. */
function newestUpdateTime(value: string | null | undefined): string | null {
  const time = new Date(Date.parse(value ?? ""));
  if (Number.isNaN(time.getTime())) return null;
  return time.toDateString() === new Date().toDateString() ? `today ${time.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : formatTime(value);
}

const MODE_COPY: Record<Mode, { label: string; tone: Tone; summary: string }> = {
  // The Team hub badge says what this computer is; the line says only how changes land.
  authority: { label: "Team hub", tone: "ok", summary: "Someone here previews each change, then applies it." },
  follower: { label: "Team member", tone: "info", summary: "This computer is a member of the team. It sends requests; only the team hub changes stock." },
  single: { label: "Single user", tone: "muted", summary: "Team inventory is off for this vault. Stock notes change directly on this computer." },
  unavailable: { label: "Paused", tone: "error", summary: "Stock changes are paused until this computer's team connection is checked." },
  unknown: { label: "Checking", tone: "muted", summary: "Reading this computer's team connection…" },
};

// ── DOM building blocks ──────────────────────────────────────────────────

/** The plugin closes the dashboard after this computer ends or leaves its team and opens a new one on the first-time
 * screen; this carries the one line saying so to that new dialog. */
let pendingFarewell: string | null = null;
/** What each shared-folder request sent from this window asked for, by request ID; the runtime's list holds no command. */
const VAULT_ASK_AGAIN = "To ask again, choose Ask again; this computer then gets a new join code.";

let idSequence = 0;
const uid = (prefix: string) => `molbio-ti-${prefix}-${++idSequence}`;

/** The result of Copy on a connected-agent task. It shows at the top of the task block it is about. */
const TASK_COPIED = "Task copied: paste it into your Notion agent. Nothing sent; stock unchanged.";
function section(parent: HTMLElement, title: string, desc?: string): HTMLElement {
  const el = parent.createEl("section", { cls: "molbio-ti-section" });
  const titleId = uid("section");
  el.setAttribute("aria-labelledby", titleId);
  el.createEl("h3", { cls: "molbio-ti-section-title", text: title, attr: { id: titleId } });
  if (desc) el.createEl("p", { cls: "molbio-ti-section-desc", text: desc });
  return el;
}

function pill(parent: HTMLElement, label: string, tone: Tone): HTMLElement {
  return parent.createSpan({ cls: `molbio-ti-pill is-${tone}`, text: label });
}

function banner(parent: HTMLElement, tone: Tone, title: string, body?: string): HTMLElement {
  const el = parent.createDiv({ cls: `molbio-ti-banner is-${tone}` });
  el.createEl("strong", { text: title });
  if (body) el.createEl("p", { text: body });
  return el;
}

/** A banner for one runtime sentence: its first sentence in bold, the rest beneath. */
function sentenceBanner(parent: HTMLElement, tone: Tone, text: string): HTMLElement {
  const split = text.search(/(?<=[.:])\s+(?=[A-Z])/);
  return split > 0 ? banner(parent, tone, text.slice(0, split), text.slice(split).trim()) : banner(parent, tone, text);
}

/** A problem in the status box: one sentence (the first part in bold) on one row, with room for its action at the right end.
 * It replaces the summary and the state line, so the box keeps the height those two lines take. */
function problemRow(parent: HTMLElement, tone: Tone, text: string): HTMLElement {
  parent.addClass("is-problem");
  const el = parent.createDiv({ cls: `molbio-ti-banner is-${tone} molbio-ti-problem-row` });
  const line = el.createSpan({ cls: "molbio-ti-problem-text" });
  const split = text.search(/(?<=[.:])\s+(?=[A-Z])/);
  line.createEl("strong", { text: split > 0 ? text.slice(0, split) : text });
  if (split > 0) line.append(` ${text.slice(split).trim()}`);
  return el;
}

function note(parent: HTMLElement, text: string, cls = "molbio-ti-note"): HTMLElement {
  return parent.createEl("p", { cls, text });
}

function facts(parent: HTMLElement, rows: Array<[string, string]>): HTMLElement {
  const list = parent.createEl("dl", { cls: "molbio-ti-facts" });
  for (const [label, value] of rows) {
    const row = list.createDiv({ cls: "molbio-ti-fact" });
    row.createEl("dt", { text: label });
    row.createEl("dd", { text: value });
  }
  return list;
}

function table(parent: HTMLElement, caption: string, headers: string[]): HTMLElement {
  const wrap = parent.createDiv({ cls: "molbio-ti-table-wrap" });
  const el = wrap.createEl("table", { cls: "molbio-ti-table" });
  el.createEl("caption", { cls: "molbio-ti-visually-hidden", text: caption });
  const head = el.createEl("thead").createEl("tr");
  for (const header of headers) head.createEl("th", { text: header, attr: { scope: "col" } });
  return el.createEl("tbody");
}

function cell(row: HTMLElement, text: string, cls?: string): HTMLElement {
  return row.createEl("td", { text, cls });
}

function evidence(parent: HTMLElement, summary: string, value: unknown): HTMLDetailsElement {
  const details = parent.createEl("details", { cls: "molbio-ti-evidence" });
  details.createEl("summary", { text: summary });
  details.createEl("pre", { text: typeof value === "string" ? value : safeJson(value) });
  return details;
}

/** IDs, revisions and tokens a scientist does not read, kept in a closed disclosure where they belong. */
function idDetails(parent: HTMLElement, rows: Array<[string, string]>, value?: unknown): HTMLDetailsElement {
  const box = parent.createEl("details", { cls: "molbio-ti-evidence" });
  box.createEl("summary", { text: "Details" });
  facts(box, rows).addClass("molbio-ti-mono");
  if (value !== undefined) box.createEl("pre", { text: safeJson(value) });
  return box;
}

function changeTable(parent: HTMLElement, changes: FieldChange[]): void {
  const rows = table(parent, "Reviewed field changes", ["Field", "Before", "After"]);
  for (const [field, before, after] of changes) {
    const row = rows.createEl("tr");
    cell(row, field);
    cell(row, fieldText(before));
    cell(row, fieldText(after));
  }
}

function renderDiff(parent: HTMLElement, before: string | null, after: string | null, labels: { before: string; after: string }): void {
  if (before === null || after === null) {
    note(parent, before === null && after === null ? "Neither version is available to compare."
      : before === null ? `${labels.before} is not available. Only ${labels.after.toLowerCase()} can be shown.` : `${labels.after} is missing.`);
    if (before !== null || after !== null) evidence(parent, before !== null ? labels.before : labels.after, before ?? after ?? "");
    return;
  }
  const lines = diffLines(before, after);
  if (!lines) {
    evidence(parent, labels.before, before);
    evidence(parent, labels.after, after);
    return;
  }
  if (lines.every(line => line.kind === "same")) { note(parent, "The two versions have the same text."); return; }
  note(parent, `Lines marked − appear only in ${labels.before.toLowerCase()}; lines marked + appear only in ${labels.after.toLowerCase()}.`);
  const box = parent.createEl("pre", { cls: "molbio-ti-diff", attr: { tabindex: "0", "aria-label": "Line differences" } });
  const near = (index: number) => lines.slice(Math.max(0, index - 2), index + 3).some(line => line.kind !== "same");
  let skipped = 0;
  const flush = () => { if (skipped) box.createSpan({ cls: "molbio-ti-diff-line is-gap", text: `… ${skipped} unchanged line${skipped === 1 ? "" : "s"}` }); skipped = 0; };
  lines.forEach((line, index) => {
    if (line.kind === "same" && !near(index)) { skipped++; return; }
    flush();
    const mark = line.kind === "add" ? "+ " : line.kind === "remove" ? "− " : "  ";
    box.createSpan({ cls: `molbio-ti-diff-line is-${line.kind}`, text: `${mark}${line.text}` });
  });
  flush();
}

// ── Modal state shapes ───────────────────────────────────────────────────

interface View {
  mode: Mode; role: Role | null; actor: string; team: string | null; queueId: string | null; problem: string | null;
  configured: boolean; enrollmentPending: boolean; busy: string | null;
  /** Authority is ready to accept submitted requests. */
  canSubmit: boolean;
  /** Operator or admin on a ready authority: preview and apply. */
  canOperate: boolean;
  /** Admin on the authority device, ready or not. */
  isAdmin: boolean;
  /** This computer is the team hub but cannot accept requests (stopped, crashed or closed), outside interrupted setup. */
  hubStopped: boolean;
  /** This computer holds team state but the vault no longer has the team marker. */
  markerMissing: boolean;
  /** The team hub, marker missing: it can put the marker back (`restoreMarker`). */
  canRestoreMarker: boolean;
  /** Leaving needs the team name typed: the vault holds no closed record from the team hub. */
  leaveNeedsTeamName: boolean;
  /** The vault's marker is for a team that was turned off (`removeStaleMarker`). */
  staleMarker: boolean;
  /** The hub's vault was last used on a disk that is not connected (`rebindAsHub`). */
  canRebindAsHub: boolean;
  /**
   * The vault's team file names another team than this computer's settings: the new name and the old one;
   * formerHub when this computer was the old team's hub.
   */
  replacedTeam: { name: string; previous: string; formerHub: boolean } | null;
  principals: Array<{ id: string; displayName: string; role: Role | null; notionCreatorIds: string[]; notionHost: boolean }>;
}

interface DraftForm { draftId: string | null; path: string | null; kind: "use" | "restock"; amount: string; reason: string }
interface CorrectionForm { requestId?:string; correctsRequestId: string; path: string; amount: string; reason: string; summary: string }
interface ForkForm { reviewId: string | null; path: string; operationIds: string; reason: string; correctionRequestId: string }
interface CredentialForm { displayName: string; id: string; role: Role; notionUsers: string; notionHost: boolean }
interface NotionPanel {
  status: NotionStatusView | null; statusError: string | null; intakeRefusal: string | null;
  parentPageId: string; connectionId: string; workspaceId: string; reconcile: string;
  browse: QueueBatchView | null;
  intake: IntakeRowView[] | null; intakeApplied: IntakeRowView[] | null; intakeReview: Record<string,unknown> | null;
  publish: PublishPreviewView | null; publishRefused: string | null; publishResult: string | null;
  pullback: PullbackView | null; pullbackResult: string | null;
  outbox: OutboxReviewView | null;
  acknowledged: Set<string>;
  /** "Write it again" or "Stop trying" asked in place on one held Done mark: the action, and whether the person confirmed. */
  ackAsk?: { requestId: string; action: "rewrite" | "abandon"; confirmed: boolean } | null;
  /** A published page Notion no longer returns, named by the failed publish run; it can be retired after review. */
  missingPage?: { molbioId: string; pageId: string; open: boolean; acknowledged: boolean; reason: string; done: string | null } | null;
}

type HistoryFilter = "all" | "accepted" | "conflict" | "failed" | "declined";

const emptyForm = (path: string | null = null, kind: "use" | "restock" = "use"): DraftForm => ({ draftId: null, path, kind, amount: "", reason: "" });
const emptyFork = (): ForkForm => ({ reviewId: null, path: "", operationIds: "", reason: "", correctionRequestId: "" });
const emptyCredential = (): CredentialForm => ({ displayName: "", id: "", role: "operator", notionUsers: "", notionHost: false });
const newReviewId = (prefix: string) => `${prefix}:${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;


// ── Modal ────────────────────────────────────────────────────────────────

export class TeamInventoryModal extends MolBioModal {
  private readonly controller: TeamInventoryDashboardController;
  private readonly host: TeamInventoryModalHost;
  private readonly onDispose?: () => void;
  private state: TeamInventoryDashboardState;
  private unsubscribe: (() => void) | null = null;
  private tab: TeamInventoryTab;
  private hostBusy: string | null = null;
  private hostError: { action: string; message: string; plain?: boolean } | null = null;
  private pendingFocusKey: string | null = null;
  /** Not named isOpen: Obsidian's Modal keeps its own isOpen (1.15), and its close() returns at once when that is false. */
  private showing = false;
  /** An explicit focus move requested by the last action, applied on the next render. */
  private focusTarget: string | null = null;
  private notice: string | null = null;
  /** Set when the person selected Refresh; a refresh the dialog runs itself clears it. */
  private refreshChosen = false;
  private shownTab: TeamInventoryTab | null = null;
  /** Buttons whose availability depends on typed text; re-checked on every input without re-rendering. */
  private gates: Array<{ button: HTMLButtonElement; reason: () => string | false; line?: HTMLElement }> = [];

  // Requests
  private enableName = "";
  private stockQuery = "";
  private form: DraftForm = emptyForm();
  private formProblem: string | null = null;
  private uncertainApply: string | null = null;
  private applyOutcome: { tone: Tone; title: string; body: string } | null = null;
  private correction: CorrectionForm | null = null;
  private correctionProblem: string | null = null;
  private historyFilter: HistoryFilter = "all";
  /** The request whose decline reason is being typed, in place under its row. */
  private declining: { requestId: string; reason: string; problem: string | null } | null = null;
  /** The team name typed to turn team inventory off, or to leave a team hub's state. */
  private stopName = "";
  private leaveNeedsName = false;
  /** "The team hub's computer is gone for good" is open on a member's Access tab. */
  private lostHubOpen = false;
  /** After this computer ended or left its team: one line on the first-time screen until the dialog closes. */
  private farewell: string | null = null;
  /** Whether "For agents: credentials and connection details" and the Review tab's operation IDs are open, while the dialog is. */
  private agentsOpen = false;
  /** The Review sections the person opened (or that opened by themselves) while this dialog is open. */
  private folds = new Set<string>();
  private forkOpsOpen = false;
  /** "Reconnect as the team hub" was chosen once; the status box asks for confirmation in place. */
  private rebindAsk = false;

  // Shared-folder requests
  private vaultName = "";
  private vaultForm: { kind: "use" | "restock"; amount: string; reason: string } = { kind: "use", amount: "", reason: "" };
  /** One action's result, shown beside that action until the next one. */
  private vaultResult: { key: string; text: string; error: boolean } | null = null;
  private vaultMine: Array<Record<string, unknown>> | null = null;
  private vaultWaiting: Array<Record<string, unknown>> | null = null;
  private vaultApproved: Array<Record<string, unknown>> | null = null;
  private vaultLoadError: string | null = null;
  private vaultSeen = 0;
  /**
   * The join code of each asking computer ID in this dialog's first successful load of the list, or
   * the one the admin compared after it changed or arrived. A row whose ID or code is not here can't be approved until compared.
   */
  private readonly vaultCodes = new Map<string, string>();
  private vaultCodesLoaded = false;
  /** The approved row whose Remove asks for confirmation in place. */
  private vaultRemoving: string | null = null;

  // Review
  private comparePath = "";
  private resolveReason = "";
  private resolveOutcome: { tone: Tone; title: string; body: string } | null = null;
  private fork: ForkForm = emptyFork();
  private forkOutcome: { tone: Tone; title: string; body: string } | null = null;
  private readonly enrollmentReasons = new Map<string, string>();
  private persistenceConfirmed = false;
  private repaired = false;
  private evidenceRevision = "";
  private evidenceSource = "";
  private evidenceSourceRevision: string | null = null;

  // Notion
  private readonly notion: NotionPanel = {
    status: null, statusError: null, intakeRefusal: null, parentPageId: "", connectionId: "", workspaceId: "", reconcile: "",
    browse: null, intake: null, intakeApplied: null, intakeReview:null, publish: null, publishRefused: null, publishResult: null,
    pullback: null, pullbackResult: null, outbox: null, acknowledged: new Set(),
  };
  private agentTask: {title:string;text:string} | null = null;
  private acknowledgementRequestId = "";
  private acknowledgementPageId = "";
  private tokenInput: HTMLInputElement | null = null;
  private notionStatusQueued = false;

  // Access
  private credential: CredentialForm = emptyCredential();
  private credentialProblem: string | null = null;
  private issued: { path: string; principalId: string } | null = null;
  private revoking: string | null = null;
  private followerNotionHost = false;

  // Team memory
  private memoryOutput: string | null = null;
  private memoryStatus: MemoryStatusView | null = null;
  /** The folder text the shown status was checked for; revoke needs the same folder. */
  private memoryStatusFor: string | null = null;
  private memoryRevokeConfirmed = false;
  private memoryResult: { tone: Tone; title: string; body: string } | null = null;
  private stockByPathCache: { stocks: readonly TeamInventoryDashboardStock[]; map: Map<string, TeamInventoryDashboardStock> } | null = null;
  private acceptedNameCache: { accepted: readonly TeamInventoryRecord[]; map: Map<string, string> } | null = null;
  private sharedStockPathsListId: string | null = null;
  private sharedStockPathsDatalistEl: HTMLDataListElement | null = null;
  private sharedStockPathsPopulatedFor: readonly TeamInventoryDashboardStock[] | null = null;

  constructor(app: App, options: TeamInventoryModalOptions) {
    super(app, { title: "Team inventory", size: "canvas" });
    this.controller = options.controller;
    this.host = options.host;
    this.onDispose = options.onDispose;
    this.tab = options.initialTab ?? "requests";
    this.state = options.controller.snapshot();
    if (options.initialStock) this.openOnStock(options.initialStock);
    else if (options.initialFocus) this.focusTarget = options.initialFocus;
    // Field handlers update modal state first; these bubble listeners re-evaluate button gates immediately.
    const sync = (): void => this.syncGates();
    this.contentEl.addEventListener("input", sync);
    this.contentEl.addEventListener("change", sync);
    // Escape closes an open in-place question first (the decline reason, a Done mark's question), not the dialog. Obsidian
    // handles Escape in its keymap before the field's own keydown listener runs, so the modal's scope must decide.
    const escape = this.scope?.register([], "Escape", (event: KeyboardEvent) => {
      if (this.declining) { event.preventDefault(); this.cancelDecline(); return false; }
      const ask = this.notion.ackAsk;
      if (ask) { event.preventDefault(); this.notion.ackAsk = null; this.focusTarget = `ack-${ask.action}:${ask.requestId}`; this.render(); return false; }
      this.close();
      return false;
    });
    // Obsidian's Modal registers its own Escape (close) first, and Scope.handleKey stops at the first handler for a named key,
    // so this one moves ahead of it and closes the dialog itself when no question is open.
    const keys = (this.scope as unknown as { keys?: unknown[] } | undefined)?.keys;
    if (escape && Array.isArray(keys) && keys.indexOf(escape) > 0) keys.unshift(...keys.splice(keys.indexOf(escape), 1));
  }

  /** Selects a stock in the Use or Restock form and focuses its amount; used when another window opens the dashboard. */
  openOnStock(target: { path: string; kind: "use" | "restock" }): void {
    this.tab = "requests";
    if (!this.formLocked()) {
      this.form = emptyForm(target.path, target.kind);
      this.formProblem = null;
    }
    this.vaultForm.kind = target.kind;
    this.focusTarget = "draft-amount";
    if (this.showing) this.render();
  }

  private syncGates(): void {
    for (const gate of this.gates) {
      if (!gate.button.isConnected) continue;
      const reason = gate.reason();
      setButtonDisabledReason(gate.button, !!reason, reason || "");
      gate.line?.toggleClass("is-met", !reason);
      if (!reason && this.busy()) gate.button.setAttribute("aria-disabled", "true");
    }
  }

  onOpen(): void {
    super.onOpen();
    this.showing = true;
    if (pendingFarewell) { this.farewell = pendingFarewell; pendingFarewell = null; }
    this.contentEl.addClass("molbio-team-inventory");
    this.unsubscribe?.();
    // Read before the first render, which clears it once the control takes focus.
    const target = this.focusTarget;
    // The controller calls the listener immediately and after each action.
    // A request file that arrived while no dialog was open: start from the count the lists were last read at, so the
    // listener's first call refreshes them.
    const seen = this.controller.snapshot();
    this.vaultSeen = seen.requestFilesSeen ?? seen.requestFiles ?? 0;
    this.unsubscribe = this.controller.subscribe(state => {
      const refreshed = this.state.busy === "Refresh inventory" && !state.busy;
      const files = (state.requestFiles ?? 0) !== this.vaultSeen && !state.busy;
      // A new outside change clears the last keep-or-restore result line.
      if (state.outsideChanges.some(path => !this.state.outsideChanges.includes(path))) this.resolveOutcome = null;
      if (refreshed && this.vaultResult?.key === "vault-join" && this.vaultResult.error && /^This computer cannot ask to join yet\./.test(this.vaultResult.text) && this.app.vault?.getAbstractFileByPath("_molbio/team-requests/hub.json")) this.vaultResult = null;
      this.state = state; this.render();
      // A shared-folder file changed: refresh (status first), and the end of that refresh reloads the lists below.
      if (files) { this.vaultSeen = state.requestFiles ?? 0; void this.controller.refresh().catch(() => {}); }
      else if (refreshed) void this.loadVault();
    });
    // On a member, reading the hub's ownership file changes which note the request form offers.
    const stop = this.unsubscribe, vault = this.app?.vault as unknown as { on?(name: string, callback: () => void): unknown; offref?(ref: unknown): void } | undefined;
    const owners = vault?.on?.("molbio:inventory-changed", () => { if (this.showing) this.render(); });
    this.unsubscribe = () => { stop(); if (owners) vault!.offref?.(owners); };
    void this.loadOnOpen(target);
  }

  /**
   * Obsidian runs onClose after its closing animation, so the dialog stops loading as soon as it starts to close:
   * a list loaded in that gap would mark a new answer heard and its Notice would never show.
   */
  close(): void {
    this.showing = false;
    super.close();
  }

  onClose(): void {
    this.showing = false;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.tokenInput = null;
    this.issued = null;
    this.farewell = null;
    this.vaultCodes.clear();
    this.vaultCodesLoaded = false;
    this.agentsOpen = this.forkOpsOpen = false;
    this.folds.clear();
    this.stockByPathCache = null;
    this.acceptedNameCache = null;
    this.sharedStockPathsDatalistEl = null;
    this.sharedStockPathsPopulatedFor = null;
    this.contentEl.empty();
    super.onClose();
    this.onDispose?.();
  }

  private async loadOnOpen(target: string | null): Promise<void> {
    // Opened on a stock ("Use" in the Inventory window): the amount keeps the cursor through the first refresh. The refresh's
    // own focus key would otherwise win whenever focus has left the dialog (the live app moves it while stacking dialogs).
    if ((this.state.stale || !this.state.status) && !this.state.busy) { this.refreshChosen = false; await this.run("Refresh inventory", target ?? "refresh", () => this.controller.refresh()); }
    // Obsidian's Modal.open focuses the dialog's first control (Refresh) after onOpen returns, and later renders keep that
    // focus. With status already loaded nothing above waits, so wait one turn and take the cursor back.
    else if (target) await Promise.resolve();
    if (target && this.showing) this.focusKeyNow(target);
    if (this.view().mode === "follower" && !this.notion.status) await this.loadNotionStatus(true);
    await this.loadVault();
  }


  // ── State derivation and action plumbing ──────────────────────────────

  private busy(): string | null { return this.state.busy ?? this.hostBusy; }

  private view(): View {
    const status = this.state.status;
    const rawMode = status?.mode;
    const mode: Mode = !status ? "unknown"
      : rawMode === "authority" || rawMode === "follower" || rawMode === "single" || rawMode === "unavailable" ? rawMode : "unavailable";
    const role = roleOf(status?.actor?.role);
    const ready = mode === "authority" && status?.canOperate === true;
    return {
      mode, role, actor: show(status?.actor?.displayName, "This device"), team: asText(status?.team?.name),
      queueId: queueIdFromUrl(status?.team?.notionQueueUrl), problem: asText(status?.problem),
      configured: status?.configured === true, enrollmentPending: status?.enrollmentPending === true, busy: this.busy(),
      canSubmit: ready, canOperate: ready && (role === "operator" || role === "admin"), isAdmin: mode === "authority" && role === "admin",
      hubStopped: mode === "authority" && !ready && status?.enrollmentPending !== true,
      markerMissing: status?.markerMissing === true,
      canRestoreMarker: status?.canRestoreMarker === true, leaveNeedsTeamName: status?.leaveNeedsTeamName === true,
      staleMarker: status?.staleMarker === true, canRebindAsHub: status?.canRebindAsHub === true,
      replacedTeam: asText(asRecord(status?.replacedTeam).name) && asText(asRecord(status?.replacedTeam).previous)
        ? { name: asText(asRecord(status?.replacedTeam).name)!, previous: asText(asRecord(status?.replacedTeam).previous)!, formerHub: asRecord(status?.replacedTeam).formerHub === true } : null,
      principals: asList(status?.principals).flatMap(entry => {
        const grant = asRecord(entry), id = asText(grant.id);
        return id ? [{ id, displayName: show(grant.displayName, id), role: roleOf(grant.role),
          notionCreatorIds: asList(grant.notionCreatorIds).filter((value): value is string => typeof value === "string"), notionHost: grant.notionHost === true }] : [];
      }),
    };
  }

  /** Runs a controller action. The controller records its own error; synchronous refusals are recorded here. */
  private async run<T>(label: string, focusKey: string, operation: () => Promise<T> | T): Promise<Result<T>> {
    if (this.busy()) return { ok: false, error: `Wait for ${this.busy()} to finish.` };
    this.pendingFocusKey = focusKey;
    this.hostError = null;
    this.notice = null;
    const session = this.captureModalSession();
    try {
      return { ok: true, value: await operation() };
    } catch (error) {
      const message = errorText(error);
      if (this.state.error?.message !== message) this.hostError = { action: label, message };
      return { ok: false, error: message };
    } finally {
      if (this.isModalSessionCurrent(session)) this.render();
    }
  }

  /** Runs a host action with its own busy state. Quiet loads record their error locally instead. */
  private async hostRun<T>(label: string, focusKey: string, operation: () => Promise<T>, options: { quiet?: boolean } = {}): Promise<Result<T>> {
    if (this.busy()) return { ok: false, error: `Wait for ${this.busy()} to finish.` };
    this.pendingFocusKey = focusKey;
    this.hostBusy = label;
    this.hostError = null;
    this.notice = null;
    const session = this.captureModalSession();
    this.render();
    try {
      return { ok: true, value: await operation() };
    } catch (error) {
      const message = errorText(error);
      if (!options.quiet) this.hostError = { action: label, message };
      return { ok: false, error: message };
    } finally {
      this.hostBusy = null;
      if (this.isModalSessionCurrent(session)) this.render();
    }
  }

  private async refreshQuietly(): Promise<void> {
    this.refreshChosen = false;
    const result = await this.run("Refresh inventory", "refresh", () => this.controller.refresh());
    if (!result.ok) this.render();
  }

  /** For a result already shown beside its action (apply, keep or restore, a fork review): announced, not repeated. */
  private sayBeside(message: string): void {
    this.notice = null;
    this.announce(message);
    this.render();
  }

  /** Records a success notice, announces it and shows the updated state. */
  private say(message: string): void {
    this.notice = message;
    this.announce(message);
    this.render();
  }

  /** The publication card shows the outcome, so the line beside the tabs stays empty; it is still read aloud. */
  private sayInCard(message: string): void {
    this.notice = null;
    this.announce(message);
    this.render();
  }

  /** Records missing a request, ID or command are not rendered; the runtime remains the record of truth. */
  private wellFormed(records: readonly TeamInventoryRecord[]): TeamInventoryRecord[] {
    return records.filter(record => !!record && typeof record.request?.requestId === "string" && !!record.request.command
      && typeof record.request.command.kind === "string" && typeof record.status === "string");
  }

  private stock(path: string | null): TeamInventoryDashboardStock | undefined {
    if (!path) return undefined;
    const stocks = this.state?.stocks;
    if (!stocks) return undefined;
    if (!this.stockByPathCache || this.stockByPathCache.stocks !== stocks) {
      const map = new Map<string, TeamInventoryDashboardStock>();
      for (const stock of stocks) {
        if (!map.has(stock.path)) map.set(stock.path, stock);
      }
      this.stockByPathCache = { stocks, map };
    }
    return this.stockByPathCache.map.get(path);
  }

  /** A person or agent named inside a sentence: the local one reads "you (this computer)", anyone else keeps their name. */
  private whoInSentence(principal: { id?: unknown; displayName?: unknown } | null | undefined): string {
    return this.isLocal(principal) ? "you (this computer)" : show(principal?.displayName);
  }
  /** The same person or agent in a table cell or on the identity line. */
  private whoInCell(principal: { id?: unknown; displayName?: unknown } | null | undefined): string {
    return this.isLocal(principal) ? "You, on this computer" : show(principal?.displayName);
  }
  /** Decided by ID, never by the name's text, so a reworded name cannot bring an internal label back. */
  private isLocal(principal: unknown): boolean {
    const id = asRecord(principal).id;
    return typeof id === "string" && id === asRecord(this.state.status?.actor).id;
  }

  /** A request for a stock the team hub does not know yet reads by the item's name or its last accepted change. */
  private stockName(target: string | TeamInventoryCommand): string {
    const path = typeof target === "string" ? target : pathOf(target), stock = this.stock(path);
    if (stock) return show(stock.name, stock.path);
    if (typeof target !== "string" && target.kind === "register") return show(target.item.name, path);
    const accepted = this.state?.accepted;
    if (!accepted || accepted.length === 0) return path;
    if (!this.acceptedNameCache || this.acceptedNameCache.accepted !== accepted) {
      const map = new Map<string, string>();
      for (const record of accepted) {
        const command = record?.request?.command;
        if (!command) continue;
        const name = asText(planItems(record.plan).after.name);
        if (name !== null) map.set(pathOf(command), name);
      }
      this.acceptedNameCache = { accepted, map };
    }
    return this.acceptedNameCache.map.get(path) ?? path;
  }

  private button(parent: HTMLElement, text: string, key: string, onClick: () => void,
    options: { cta?: boolean; danger?: boolean; disabled?: string | false; gate?: () => string | false; cls?: string; reason?: string } = {}): HTMLButtonElement {
    const btn = parent.createEl("button", {
      text,
      cls: `molbio-action-btn${options.cta ? " mod-cta" : ""}${options.danger ? " mod-danger" : ""}${options.cls ? ` ${options.cls}` : ""}`,
      attr: { type: "button", "data-ti-key": key },
    });
    const disabled = options.disabled || (options.gate ? options.gate() : false);
    // The gate's sentence as visible text beside the button; hidden, not removed, once met, so nothing moves.
    const line = options.reason && options.gate && !options.disabled
      ? parent.createSpan({ cls: `molbio-ti-field-desc molbio-ti-gate-reason${disabled ? "" : " is-met"}`, text: options.reason, attr: { "aria-hidden": "true" } }) : undefined;
    if (options.gate && !options.disabled) this.gates.push({ button: btn, reason: options.gate, line });
    if (disabled) {
      setButtonDisabledReason(btn, true, disabled);
    } else if (this.busy()) {
      // Busy controls stay focusable so focus is not dropped while an action runs.
      btn.setAttribute("aria-disabled", "true");
      btn.setAttribute("aria-description", `Wait for ${this.busy()} to finish.`);
    }
    btn.addEventListener("click", event => {
      if (btn.disabled || btn.getAttribute("aria-disabled") === "true") { event.preventDefault(); return; }
      onClick();
    });
    return btn;
  }

  private field<T extends HTMLElement>(parent: HTMLElement, label: string, control: (row: HTMLElement, id: string) => T, desc?: string): T {
    const row = parent.createDiv({ cls: "molbio-ti-field" });
    const id = uid("field");
    row.createEl("label", { text: label, attr: { for: id } });
    const el = control(row, id);
    el.id = id;
    if (desc) {
      const descId = uid("desc");
      row.createDiv({ cls: "molbio-ti-field-desc", text: desc, attr: { id: descId } });
      el.setAttribute("aria-describedby", descId);
    }
    return el;
  }

  private textInput(parent: HTMLElement, label: string, key: string, value: string, onInput: (value: string) => void,
    options: { desc?: string; placeholder?: string; type?: string; list?: string; mono?: boolean } = {}): HTMLInputElement {
    return this.field(parent, label, row => {
      const input = row.createEl("input", { cls: options.mono ? "molbio-ti-mono" : undefined,
        attr: { type: options.type ?? "text", "data-ti-key": key, spellcheck: "false", autocomplete: "off" } });
      if (options.placeholder) input.placeholder = options.placeholder;
      if (options.list) input.setAttribute("list", options.list);
      input.value = value;
      input.addEventListener("input", () => onInput(input.value));
      return input;
    }, options.desc);
  }

  private textArea(parent: HTMLElement, label: string, key: string, value: string, onInput: (value: string) => void,
    options: { desc?: string; placeholder?: string; mono?: boolean; rows?: number } = {}): HTMLTextAreaElement {
    return this.field(parent, label, row => {
      const area = row.createEl("textarea", { cls: options.mono ? "molbio-ti-mono" : undefined, attr: { "data-ti-key": key, rows: String(options.rows ?? 2) } });
      if (options.placeholder) area.placeholder = options.placeholder;
      area.value = value;
      area.addEventListener("input", () => onInput(area.value));
      return area;
    }, options.desc);
  }

  private choice(parent: HTMLElement, label: string, key: string, checked: boolean, onChange: (checked: boolean) => void): HTMLInputElement {
    const row = parent.createEl("label", { cls: "molbio-ti-check" });
    const input = row.createEl("input", { attr: { type: "checkbox", "data-ti-key": key } });
    input.checked = checked;
    row.createSpan({ text: label });
    input.addEventListener("change", () => onChange(input.checked));
    return input;
  }

  // ── Render ────────────────────────────────────────────────────────────

  /** Focuses the control with this key now, if it is there and enabled; otherwise the next render tries again. */
  private focusKeyNow(key: string): void {
    const el = Array.from(this.contentEl.querySelectorAll<HTMLElement>("[data-ti-key]")).find(candidate => candidate.getAttribute("data-ti-key") === key);
    if (!el || (el as HTMLButtonElement).disabled) { this.focusTarget = key; return; }
    el.focus({ preventScroll: true });
    if (this.focusTarget === key) this.focusTarget = null;
    if (this.pendingFocusKey === key && !this.busy()) this.pendingFocusKey = null;
  }

  private captureFocus(): { key: string; start: number | null; end: number | null } | null {
    const active = document.activeElement as HTMLElement | null;
    const key = active && this.contentEl.contains(active) ? active.getAttribute("data-ti-key") : null;
    if (!key) return this.pendingFocusKey ? { key: this.pendingFocusKey, start: null, end: null } : null;
    const text = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement ? active : null;
    let start: number | null = null, end: number | null = null;
    try { start = text?.selectionStart ?? null; end = text?.selectionEnd ?? null; } catch { /* Not a text control. */ }
    return { key, start, end };
  }

  private restoreFocus(saved: { key: string; start: number | null; end: number | null } | null): void {
    if (!saved) return;
    const target = Array.from(this.contentEl.querySelectorAll<HTMLElement>("[data-ti-key]")).find(el => el.getAttribute("data-ti-key") === saved.key);
    const fallback = this.contentEl.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    const el = target && !(target as HTMLButtonElement).disabled ? target : fallback;
    if (!el) return;
    // Rebuilding the panel must not move the page: focus without scrolling the dialog.
    el.focus({ preventScroll: true });
    if (el === target && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) && saved.start !== null) {
      try { el.setSelectionRange(saved.start, saved.end ?? saved.start); } catch { /* Not a text control. */ }
    }
    if (el === target && !this.busy()) this.pendingFocusKey = null;
    if (el === target && saved.key === this.focusTarget) this.focusTarget = null;
  }

  private render(): void {
    if (!this.showing) return;
    const root = this.contentEl;
    const focus = this.focusTarget ? { key: this.focusTarget, start: null, end: null } : this.captureFocus();
    // The dialog may scroll on the content element or on an ancestor; keep every scroll position across the rebuild.
    const scrolled: Array<[HTMLElement, number]> = [];
    for (let el: HTMLElement | null = root; el && el !== document.body; el = el.parentElement) if (el.scrollTop) scrolled.push([el, el.scrollTop]);
    this.tokenInput = null;
    this.gates = [];
    root.empty();
    const view = this.view();
    // Outside a team the dialog is as tall as its setup card; the canvas height returns once the team exists. Before status
    // loads, a vault with no team file opens on the first-time screen at once, so the dialog opens at its final height.
    const firstRun = view.mode === "single" || view.mode === "unknown" && !this.vaultHasTeamFile();
    this.modalEl?.classList?.toggle("molbio-ti-fit", firstRun);
    // An old marker (its team was turned off) shows the status box with its one action, and no team tabs.
    if (view.mode === "single" && view.staleMarker) {
      this.renderStatus(root, view, "all"); // no tabs here, so the progress line shows in the status box
      for (const [el, top] of scrolled) el.scrollTop = top;
      this.restoreFocus(focus);
      return;
    }
    if (firstRun) {
      this.renderFirstRun(root, view);
      for (const [el, top] of scrolled) el.scrollTop = top;
      this.restoreFocus(focus);
      return;
    }
    // A result line belongs to the tab whose action wrote it; selecting another tab clears it, as Refresh does.
    if (this.shownTab !== this.tab) { if (this.shownTab) this.clearResults(); this.shownTab = this.tab; }
    this.renderStatus(root, view);

    const tabs: Array<{ id: TeamInventoryTab; label: string; count?: number; off?: boolean }> = [
      // Every state keeps the count's place (hidden at zero), so the tabs keep one size when the team file goes or comes back.
      { id: "requests", label: "Requests", count: view.mode === "authority" ? this.state.pending.length : 0 },
      { id: "review", label: "Review", count: view.mode === "authority" ? this.state.conflicts.length : 0 },
      { id: "access", label: "Access" },
      // The add-on tabs follow a divider; one whose add-on is not set up shows its name muted (its own first screen decides).
      { id: "notion", label: "Notion", off: !this.notionConnected() },
      { id: "memory", label: "Team memory", off: !this.memoryConnected(view) },
    ];
    const tabRow = root.createDiv({ cls: "molbio-ti-tabrow" });
    const bar = tabRow.createDiv({ cls: "molbio-ti-tabs molbio-modal-segmented" });
    this.renderActivity(tabRow, view, "progress");
    const entries: AccessibleTab<TeamInventoryTab>[] = [];
    for (const tab of tabs) {
      if (tab.id === "notion") bar.createSpan({ cls: "molbio-ti-tab-divider", attr: { "aria-hidden": "true" } });
      const button = bar.createEl("button", { cls: `molbio-modal-segmented-btn${tab.off ? " is-addon-off" : ""}`, attr: { type: "button", "data-ti-key": `tab-${tab.id}` } });
      button.createSpan({ text: tab.label });
      // A zero count keeps its place, hidden, so the tabs do not shift when the first request arrives.
      if (tab.count !== undefined) {
        const count = button.createSpan({ cls: `molbio-ti-tab-count${tab.count ? "" : " is-zero"}`, text: String(tab.count) });
        if (tab.count) count.setAttribute("aria-label", `${tab.count} ${tab.count === 1 ? "needs" : "need"} attention`);
        else count.setAttribute("aria-hidden", "true");
      }
      const panel = root.createDiv({ cls: "molbio-ti-panel" });
      if (tab.id === this.tab) this.renderPanel(tab.id, panel, view);
      entries.push({ id: tab.id, button, panel });
    }
    setupAccessibleTablist(bar, entries, {
      activeId: this.tab, ariaLabel: "Team inventory sections", hiddenClass: "molbio-ti-hidden",
      onSelect: id => { if (id === this.tab) return; this.tab = id; this.render(); },
    });

    for (const [el, top] of scrolled) el.scrollTop = top;
    this.restoreFocus(focus);
  }

  /** The Notion tab's first screen shows "Notion for your team" unless this is true. Unknown until its status loads. */
  private notionConnected(): boolean {
    const status = this.notion.status;
    return !this.notion.statusError && !!status && (!!status.connectionId || status.mode === "agent-host");
  }

  /** The Team memory tab's first screen shows its introduction unless this is true. */
  private memoryConnected(view: View): boolean {
    return !!(this.memoryOutput ?? (view.isAdmin ? this.host.memoryOutputFolder() : "")) || !!this.memoryStatus;
  }

  private renderPanel(tab: TeamInventoryTab, panel: HTMLElement, view: View): void {
    if (tab === "requests") this.renderRequests(panel, view);
    else if (tab === "review") this.renderReview(panel, view);
    else if (tab === "notion") this.renderNotion(panel, view);
    else if (tab === "access") this.renderAccess(panel, view);
    else this.renderMemory(panel, view);
    if (this.agentTask) {
      const task=section(panel,this.agentTask.title,"Paste this into your connected Notion agent. It holds IDs and a credential file path, never a token.");
      // The result of Copy is the block's first line: one line of room is kept, and a longer result wraps.
      const copied=task.createDiv({cls:"molbio-ti-activity molbio-ti-task-result",attr:{"data-ti-key":"agent-task-result"}});
      task.insertBefore(copied,task.children[1]??null);
      if(this.notice===TASK_COPIED)setInlineStatus(copied,this.notice);
      const text=task.createEl("textarea",{attr:{readonly:"true",rows:"8","aria-label":"Connected agent task","data-ti-key":"agent-task"}});
      text.value=this.agentTask.text;
      this.button(task,"Copy task again","agent-task-copy",()=>void this.copyAgentTask(this.agentTask!.title,this.agentTask!.text));
    }
  }

  private agentContext(): TeamInventoryAgentTaskContext {
    const view=this.view();
    if(view.mode!=="authority" && view.mode!=="follower") throw new Error("This computer must be the team hub or a team member.");
    return {vaultName:this.app.vault?.getName?.() ?? view.team ?? "Current vault",mode:view.mode,selectedQueueId:view.queueId,
      ...(this.notion.parentPageId || this.notion.status?.parentPageId ? {parentPageId:this.notion.parentPageId || this.notion.status!.parentPageId!}:{}),
      ...(this.issued?{credentialFilePath:this.issued.path}:{})};
  }
  private providerReason(): string | false {
    return this.notion.status?.providerOperationsReady ? false : "Use the connected-agent task below, or connect a Notion integration for direct actions.";
  }
  private async copyAgentTask(title:string,text:string):Promise<void> {
    // A copy by keyboard is a click with no pointer (detail 0): focus follows to the task text. A mouse copy moves no focus.
    const click=(window as {event?:Event}).event as MouseEvent|undefined,byKeyboard=click?.type==="click"&&click.detail===0;
    // Focus follows only after a copy that worked, in this dialog and tab, while it is still on the button that started it.
    const focusKey=():string|null=>{const el=document.activeElement as HTMLElement|null;return el&&this.contentEl.contains(el)?el.getAttribute("data-ti-key"):null;};
    const session=this.captureModalSession(),startTab=this.tab,starter=byKeyboard?focusKey():null;
    this.agentTask={title,text};this.render();
    // The task block is built at the panel's foot; bring it into view, with no focus move and no animation.
    this.revealAgentTask();
    const result=await this.hostRun("Copy connected-agent task","agent-task-copy",()=>this.host.copyText(text));
    if(result.ok)this.say(TASK_COPIED);
    // The result line takes its room at the block's top: keep the whole block in view. After a failed copy the error line
    // in the status box above is what a person needs to see, so it comes into view and the block does not pull it away.
    if(result.ok)this.revealAgentTask();else this.revealCopyError();
    if(starter&&result.ok&&this.isModalSessionCurrent(session)&&this.tab===startTab&&focusKey()===starter)this.contentEl.querySelector<HTMLElement>('[data-ti-key="agent-task"]')?.focus({preventScroll:true});
  }
  private revealAgentTask():void {
    this.contentEl.querySelector<HTMLElement>('[data-ti-key="agent-task"]')?.closest("section")?.scrollIntoView?.({block:"nearest",behavior:"instant"});
  }
  private revealCopyError():void {
    this.contentEl.querySelector<HTMLElement>(".molbio-ti-activity.molbio-inline-error")?.scrollIntoView?.({block:"nearest",behavior:"instant"});
  }
  private async copyConnectionTask():Promise<void> {
    try{await this.copyAgentTask("Connect through your Notion agent",buildTeamInventoryConnectTask(this.agentContext()));}
    catch(error){this.hostError={action:"Prepare connection task",message:errorText(error)};this.render();}
  }
  private async copyIntakeTask():Promise<void> {
    try{await this.copyAgentTask("Stage Notion requests for review",buildTeamInventoryIntakeTask(this.agentContext()));}
    catch(error){this.hostError={action:"Prepare intake task",message:errorText(error)};this.render();}
  }
  private async copyDraftTask(requestId:string):Promise<void> {
    const saved=await this.run("Keep the exact request before copying","draft-send",()=>this.controller.sealDraft(requestId));
    if(!saved.ok)return;
    const command=saved.value.command;
    if(command.kind!=="use" && command.kind!=="restock")return;
    const stock=this.stock(command.path);
    if(!stock?.id){this.formProblem="This stock needs its original stock ID before a queue task can be prepared.";this.render();return;}
    try{await this.copyAgentTask("Submit this exact saved request",buildTeamInventorySubmitTask(this.agentContext(),{requestId,itemId:stock.id,intent:"delta",amount:command.kind==="use"?`-${command.amountDelta}`:command.amountDelta,reason:command.reason}));}
    catch(error){this.formProblem=errorText(error);this.render();}
  }
  private async copyAcknowledgementTask():Promise<void> {
    try{await this.copyAgentTask("Acknowledge an accepted Notion request",buildTeamInventoryAcknowledgeTask(this.agentContext(),{requestId:this.acknowledgementRequestId.trim(),pageId:this.acknowledgementPageId.trim()}));}
    catch(error){this.hostError={action:"Prepare acknowledgement task",message:errorText(error)};this.render();}
  }

  private renderStatus(root: HTMLElement, view: View, activity: "problems" | "all" = "problems"): void {
    const strip = root.createEl("section", { cls: "molbio-ti-status", attr: { "aria-label": "Team connection" } });
    const row = strip.createDiv({ cls: "molbio-ti-status-row" });
    const copy = MODE_COPY[view.mode];
    // A host without the shared-folder path has no join state, so its member reads as approved.
    const join = this.host.vault ? this.vaultMember()?.state ?? "" : "approved", badge = view.mode === "follower" && JOIN_COPY[join];
    const [label, tone] = badge ? [badge[0], badge[1]] : hubBadge(view, copy);
    pill(row, label, tone);
    if (view.team) row.createSpan({ cls: "molbio-ti-team", text: view.team });
    if (view.mode !== "unknown" && view.mode !== "single") {
      const who = this.isLocal(this.state.status?.actor) ? "You, on this computer" : view.actor;
      // A member computer that is not approved has no role yet: its badge says where it stands. The same holds for one whose
      // team was turned off and for one whose settings are for a team the vault no longer belongs to.
      row.createSpan({ cls: "molbio-ti-actor", text: `${who}${view.configured && view.role && !badge && !teamTurnedOff(view) && !view.replacedTeam ? ` · ${ROLE_LABEL[view.role]}` : ""}` });
    }
    this.button(row, "Refresh", "refresh", () => void this.refreshAll(), { cls: "molbio-ti-refresh" });
    const summary = note(strip, statusSummary(view, copy.summary, join), "molbio-ti-summary");

    const message = strip.createDiv({ cls: "molbio-ti-status-msg", attr: { "data-ti-key": "status-message" } });
    if (view.canRebindAsHub) {
      // Both halves, in the order a person decides: when Reconnect is right, then what to do for a copy. The runtime's sentence
      // also names the old path, which makes it three lines at 900 px; the status box holds two.
      const away = problemRow(message, "warn", view.problem === TEAM_INVENTORY_REBIND_CONFIRM ? TEAM_INVENTORY_REBIND_CONFIRM : AWAY_SENTENCE);
      away.addClass("has-action");
      if (this.rebindAsk) {
        // Choosing it on a copy would make the copy the team hub, so it asks once, in place, before acting.
        const ask = away.createDiv({ cls: "molbio-ti-ask", attr: { role: "group", "aria-label": "Reconnect as the team hub" } });
        ask.createSpan({ text: TEAM_INVENTORY_REBIND_CONFIRM });
        const buttons = ask.createDiv({ cls: "molbio-ti-ask-buttons" });
        this.button(buttons, "Reconnect", "rebind-confirm", () => void this.rebindAsHub(), { cta: true });
        this.button(buttons, "Cancel", "rebind-cancel", () => { this.rebindAsk = false; this.focusTarget = "rebind-hub"; this.render(); });
      } else {
        // Not the primary action: on a copy it is the risky choice, and it asks first.
        this.button(away, "Reconnect as the team hub", "rebind-hub", () => { this.rebindAsk = true; this.focusTarget = "rebind-cancel"; this.render(); });
      }
    } else if (view.replacedTeam && view.mode !== "authority" && this.host.joinReplacedTeam) {
      // The team was set up again; the Access tab asks for the new name before joining.
      const moved = problemRow(message, "warn", view.replacedTeam.formerHub
        ? `This vault now belongs to the team ${view.replacedTeam.name}, and this computer is still set up as the team hub for ${view.replacedTeam.previous}. If your team set up team inventory again on another computer, join the new team as a member.`
        : `This vault now belongs to ${view.replacedTeam.name === view.replacedTeam.previous ? `a new team that is also named ${view.replacedTeam.name}, and this computer still holds settings for the earlier one`
          : `the team ${view.replacedTeam.name}, and this computer still holds settings for ${view.replacedTeam.previous}`}. If your team set up team inventory again, join the new team.`);
      moved.addClass("has-action");
      this.button(moved, "Join the new team…", "open-access-join", () => { this.tab = "access"; this.focusTarget = "join-team-name"; this.render(); }, { cta: true });
    } else if (view.staleMarker) {
      const problem = view.problem
        ?? `This vault has an old team file for ${view.team ?? "a team"}, which was turned off. Remove the old team file to keep using this vault on its own.`;
      const old = problemRow(message, "warn", view.configured && !view.leaveNeedsTeamName ? `${problem} ${MEMBER_ARCHIVE}` : problem);
      old.addClass("has-action");
      // Settings still held for the old team are left first; a team hub types the team name in the Access tab.
      if (!view.configured) this.button(old, "Remove the old team file", "remove-stale-marker", () => void this.removeStaleMarker(), { cta: true });
      else this.button(old, "Leave the team", "leave-team-status", () => {
        if (!view.leaveNeedsTeamName) { void this.leaveTeam(false); return; }
        this.tab = "access"; this.focusTarget = "leave-name"; this.render();
      }, { cta: true });
    } else if (view.markerMissing && view.canRestoreMarker) {
      const gone = problemRow(message, "warn", view.problem ?? "The team file is missing from this vault. Put it back to keep the team running.");
      if (!/^Turning off team inventory did not finish on this computer\./.test(view.problem ?? "")) {
        gone.addClass("has-action");
        this.button(gone, "Put the team file back", "restore-marker", () => void this.restoreMarker(), { cta: true });
      }
    } else if (teamTurnedOff(view)) {
      // The team was turned off: say when, and leave from here (the runtime's "Leave the team in Team inventory" is the button).
      const closed = problemRow(message, "warn", `${(view.problem ?? "").replace(/\s*Leave the team in Team inventory to use this vault on its own\.$/, "")} Leaving keeps your stock notes as they are. ${MEMBER_ARCHIVE}`);
      closed.addClass("has-action");
      this.button(closed, "Leave the team", "leave-team-status", () => void this.leaveTeam(false), { cta: true });
    } else if (view.markerMissing) {
      // Leaving while the team may still run needs the team name typed, which the Access tab asks for.
      const gone = problemRow(message, "warn", /^The team file is missing from this vault, and no turn-off record has arrived\./.test(view.problem ?? "")
        ? "The team file is missing, and no turn-off record has arrived. If the team was turned off, wait for the folder to sync. If not, ask the person who runs the team hub to put the file back, or leave if its computer is gone for good."
        : view.problem ?? `The team file for ${view.team ?? "this team"} is no longer in this vault. If you did not expect this, ask the person who runs the team hub.`);
      gone.addClass("has-action");
      this.button(gone, "Open Access to leave", "open-access-leave", () => { this.tab = "access"; this.focusTarget = "leave-name"; this.render(); });
    } else if (view.hubStopped) {
      const stopped = problemRow(message, "error", `This computer can't accept requests right now. ${hubStoppedReason(view.problem)}`);
      // After a plugin reload only quitting Obsidian frees the hub, so the status box offers no Reconnect.
      if (!HUB_RELOADED.test(view.problem ?? "")) {
        stopped.addClass("has-action");
        this.button(stopped, "Reconnect the team hub", "reconnect", () => void this.reconnect(), {
          cta: true, disabled: view.isAdmin ? false : "Only an admin can reconnect the team hub.",
        });
      }
    } else if (view.enrollmentPending) {
      // While setup is unfinished, the runtime's problem holds the setup sentence: the amber banner says it, not a red one.
      const setup = problemRow(message, "warn", "Team setup was interrupted. Stock changes stay paused until every stock note from setup is recorded.");
      if (this.tab !== "review") { setup.addClass("has-action"); this.button(setup, "Open Review", "open-setup-review", () => { this.tab = "review"; this.render(); }); }
    } else if (view.problem) {
      problemRow(message, "error", view.problem);
    } else if (view.mode === "follower") {
      const synced = note(message, "Amounts here are synced copies and may be out of date. Only the team hub's record is current.", "molbio-ti-summary");
      // The newest update this copy holds, not a claim that it is in sync. It sits on this line while it has room.
      const newest = newestUpdateTime(this.state.newestStockUpdateAt);
      if (newest) { synced.append(" "); synced.createSpan({ cls: "molbio-ti-fresh", text: `Newest stock update: ${newest}`, attr: { "data-ti-key": "newest-stock-update" } }); }
    } else if (view.mode === "authority" && this.state.outsideChanges.length && !view.busy) {
      const first = this.state.outsideChanges[0];
      // A unique ID match in the held stock listing distinguishes a move from a missing note.
      const gone = this.state.outsideChanges.length === 1 && this.app?.vault?.getAbstractFileByPath?.(first) === null;
      const id = this.state.accepted.filter(record => record.receipt?.path === first).pop()?.receipt?.itemId;
      const moved = gone && id && this.state.stocks.filter(stock => stock.path !== first && normalizeInventoryIdentity(stock.id) === normalizeInventoryIdentity(id)).length === 1;
      const review = this.stock(first) || this.state.accepted.some(record => record.receipt?.path === first) || this.state.error?.message.endsWith(" Review it before applying requests.") ? " Review it before applying requests." : "";
      const hint = problemRow(message, "warn", gone ? `${this.stockName(first)} ${moved ? "was moved outside Team inventory" : "is missing from the vault"}.${review}`
        : this.state.error?.action === "Refresh inventory" ? this.state.error.message
        : `${this.stockName(first)} changed outside Team inventory.${review}`);
      // While that review is open on the Review tab, the button would only reopen it.
      if (this.tab !== "review" || this.comparePath !== first) {
        hint.addClass("has-action");
        this.button(hint, "Open outside-change review", "open-review", () => void this.openOutsideChange(first));
      }
    } else if (view.mode === "authority" && this.state.error?.action === "Refresh inventory" && !view.busy) {
      // When an interrupted request is why, say so and what to choose.
      problemRow(message, "warn", /interrupted while being applied/.test(this.state.error.message) ? "A request was interrupted while applying. Choose Recover interrupted requests before applying anything else."
        : "Stock could not be checked against the team record. If stock notes changed outside Team inventory, compare them on the Review tab before applying anything.");
    } else if (view.canSubmit && this.state.stale && this.state.checkedAt && !view.busy) { // Only after a refresh that worked
      note(message, "This view may be out of date: a stock note changed since the last refresh. Refresh, then preview again before applying.", "molbio-ti-summary");
    } else if (view.canSubmit && this.state.acceptedRevision) {
      note(message, checkLine(this.state.stocks.length, this.state.checkedAt), "molbio-ti-summary");
    }

    if(this.state.status?.otherHub)note(message,this.state.status.otherHub);
    if (message.classList.contains("is-problem")) summary.remove();
    this.renderActivity(strip, view, activity);
  }

  /** One screen for a vault that has never used team inventory: what it is, who it is for, and setup. No tabs. */
  /** True when the vault holds the team file, or when this host cannot tell (then the first-time screen waits for status). */
  private vaultHasTeamFile(): boolean {
    const vault = (this.app as { vault?: { getAbstractFileByPath?: (path: string) => unknown } } | undefined)?.vault;
    return typeof vault?.getAbstractFileByPath !== "function" || !!vault.getAbstractFileByPath("_molbio/team-inventory.json");
  }

  private renderFirstRun(root: HTMLElement, view: View): void {
    if (this.farewell) note(root, this.farewell, "molbio-ti-farewell").setAttribute("role", "status");
    const intro = section(root, "Share one inventory across your team's computers");
    note(intro, "One computer, the team hub, records every stock change. Other computers send requests for the hub to review.");
    note(intro, "Stock notes stay in this vault as plain text. Your sync service shares them with other computers.");
    this.renderEnable(root, view);
    const strip = root.createDiv({ cls: "molbio-ti-first-activity" });
    this.renderActivity(strip, view);
  }

  /** "problems": an action that did not finish, in the status box (it may grow while one shows). "progress": what is running
   * and what just finished, on one line beside the tabs. "all": both, on the first-time screen. */
  private renderActivity(strip: HTMLElement, view: View, part: "all" | "problems" | "progress" = "all"): void {
    const activity = strip.createDiv({ cls: "molbio-ti-activity" });
    const outside = !this.hostError && this.state.error?.action === "Refresh inventory" && this.state.outsideChanges.length > 0;
    // A preview refused for one request (an overdraw) is shown beside that request only.
    const besideRequest = !this.hostError && !!this.applyOutcome && this.state.error?.action === "Preview request";
    const error: { action: string; message: string; plain?: boolean } | undefined = this.hostError ?? (outside || besideRequest ? undefined : this.state.error);
    const problems = part !== "progress", progress = part !== "problems";
    if (progress && view.busy) setInlineStatus(activity, `${view.busy}…`);
    // A refresh the dialog ran by itself gives its reason alone.
    else if (problems && error && !(part === "all" && view.busy)) setInlineStatus(activity, error.plain || (!this.refreshChosen && error.action === "Refresh inventory") ? error.message : `${error.action} did not finish: ${error.message}`, { error: true });
    // The task block shows the result of Copy at its top, so this line stays empty (one live region speaks).
    else if (progress && this.notice && !(part === "progress" && (error || this.notice === TASK_COPIED && this.agentTask))) setInlineStatus(activity, this.notice);
    else activity.setAttribute("aria-live", "polite");
    if (part === "progress" && activity.textContent) activity.setAttribute("title", activity.textContent);
    if (part !== "progress") strip.setAttribute("aria-busy", view.busy ? "true" : "false");
  }

  /** Opens Review on the note that changed outside Team inventory and compares it with the team record. */
  private async openOutsideChange(path: string): Promise<void> {
    this.tab = "review";
    this.comparePath = path;
    this.focusTarget = "compare-path";
    this.render();
    await this.compare();
  }

  /** A Refresh the person selects clears the result lines earlier actions left; one the dialog runs itself does not. */
  private clearResults(): void { this.notice = this.vaultResult = this.applyOutcome = this.resolveOutcome = this.forkOutcome = null; }

  private async refreshAll(): Promise<void> {
    this.clearResults();
    this.refreshChosen = true;
    await this.run("Refresh inventory", "refresh", () => this.controller.refresh());
    if (this.tab === "notion" || this.view().mode === "follower") await this.loadNotionStatus(true);
  }

  // ── Requests tab ──────────────────────────────────────────────────────

  private renderRequests(panel: HTMLElement, view: View): void {
    if (view.mode === "unknown") { note(panel, "Reading this computer's team connection…"); return; }
    if (view.mode === "single") this.renderEnable(panel, view);
    // This computer's own requests show whenever it has asked to join, the paused states included.
    const asked = this.vaultMember()?.asked === true;
    const member = view.mode === "follower" && !view.markerMissing ? this.vaultMember() : null;
    if (member && member.state !== "approved") this.renderJoin(panel, member);
    if (view.mode === "authority") this.renderJoinLine(panel, view);
    if (view.mode === "follower" && !view.queueId && !view.markerMissing) {
      // No Notion queue: an approved member sends through the shared folder; any other member sees amounts only. A host
      // without the shared-folder path shows the warning banner.
      if (!member) banner(panel, "warn", "This computer can't send requests yet.",
        "The team hub has not set up a request queue. Ask the person who runs the team hub.");
      const approved = member?.state === "approved", split = approved ? panel.createDiv({ cls: "molbio-ti-split" }) : panel;
      // Until the team hub approves it, a member computer sees the join panel and no stock picker.
      if (approved || !member) this.renderStockPicker(split, view);
      if (approved) {
        // "Use" in the Inventory window opens on the amount; without a queue that is this form's amount.
        if (this.focusTarget === "draft-amount") this.focusTarget = "vault-amount";
        this.renderVaultForm(split);
      }
      if (member?.asked) this.renderMine(panel);
      return;
    }
    const paused = this.requestsPaused(view);
    if (paused) {
      // A computer that can't send or record a request shows why, and amounts; no form that looks usable.
      note(panel, paused).setAttribute("data-ti-key", "requests-paused");
      if (paused !== TEAM_OFF) this.renderStockPicker(panel, view); // A team that was turned off has nothing to pick.
      if (view.mode === "authority") { this.renderQueue(panel, view); this.renderHistory(panel, view); }
      if (asked) this.renderMine(panel);
      return;
    }
    const split = panel.createDiv({ cls: "molbio-ti-split" });
    this.renderStockPicker(split, view);
    // An approved member computer sees one form, the shared folder's; the Notion form is for the others.
    if (member?.state === "approved") {
      if (this.focusTarget === "draft-amount") this.focusTarget = "vault-amount";
      this.renderVaultForm(split);
    } else this.renderDraftForm(split, view);
    if (member?.asked) this.renderMine(panel);
    this.renderDrafts(panel, view);
    if (view.mode === "authority") {
      this.renderQueue(panel, view);
      this.renderHistory(panel, view);
    } else if (view.mode === "follower") {
      this.renderFollowerQueue(panel, view);
    }
  }

  /**
   * The Requests tab's line when this computer can't send or record a request; false when the form can work. The
   * status box above already says why, so a paused tab points to it rather than saying it again.
   */
  private requestsPaused(view: View): string | false {
    if (teamTurnedOff(view)) return TEAM_OFF;
    if (view.markerMissing || view.canRebindAsHub) return PAUSED_POINTER;
    if (view.staleMarker) return TEAM_OFF;
    return view.hubStopped || view.mode === "unavailable" ? PAUSED_POINTER : false;
  }

  // ── Shared-folder requests ────────────────────────────────────────────

  /** This member computer's join state; null on a hub, outside a team, or when the host has no shared-folder path. */
  private vaultMember(): { asked: boolean; state: string; fingerprint: string | null; lastName: string | null } | null {
    const status = asRecord(asRecord(this.state.status).vaultRequests);
    if (!this.host.vault || status.role !== "member") return null;
    return { asked: status.asked === true, state: asText(status.state) ?? "not-asked", fingerprint: asText(status.fingerprint), lastName: asText(status.lastName) };
  }

  /** One line that always holds its place: an action's result once there is one, its explanation before. */
  private vaultLine(parent: HTMLElement, key: string, before: string): void {
    const line = parent.createDiv({ cls: "molbio-ti-vault-line" });
    const result = this.vaultResult?.key === key ? this.vaultResult : null;
    if (result) setInlineStatus(line, result.text, { error: result.error });
    else line.setText(before);
  }

  private renderJoin(panel: HTMLElement, member: { state: string; fingerprint: string | null; lastName: string | null }): void {
    const box = section(panel, "Send requests from this computer");
    if (member.state === "waiting") {
      // The badge and the status line already say this computer waits for approval; the panel says what to do.
      note(box, "Give this join code to the person at the team hub. If their screen shows another code, cancel this request and ask again.");
      const code = box.createDiv({ cls: "molbio-ti-path" });
      code.createSpan({ text: "Join code" });
      code.createEl("code", { cls: "molbio-ti-join-code", text: member.fingerprint ?? "—" });
      this.button(code, "Copy", "vault-copy", () => void this.copyJoinCode(member.fingerprint ?? ""));
      // Copy's result sits beside it, and the sentence about approval comes before Cancel, not under it.
      this.vaultLine(code, "vault-copy", "");
      note(box, "After approval and a sync, the request form shows here.");
      this.button(box.createDiv({ cls: "molbio-ti-actions" }), "Cancel this request", "vault-cancel", () => void this.cancelJoin());
    } else {
      // A refused or removed computer asks again with a new join code.
      const again = member.state === "refused" || member.state === "removed";
      // An empty name field takes the name this computer last asked with, as a value.
      if (again && !this.vaultName && member.lastName) this.vaultName = member.lastName.slice(0, 60);
      // The status box already says refused or removed; the banner says only how to ask again.
      if (again) banner(box, "info", VAULT_ASK_AGAIN);
      else note(box, "After approval, this computer sends requests through the shared folder and keeps a local list. The hub keeps request history and full note copies even after you leave.");
      this.textInput(box, "Name for this computer", "vault-name", this.vaultName, value => { this.vaultName = value; },
        { placeholder: "Workstation Mac", desc: "Anyone with folder access can read this name and your requests. Use 1 to 60 characters." });
      const actions = box.createDiv({ cls: "molbio-ti-actions" });
      this.button(actions, again ? "Ask again" : "Ask to join", "vault-join", () => void this.askToJoin(again), { cta: true,
        gate: () => { const name = this.vaultName.trim(); return !name ? "Enter a name for this computer." : name.length > 60 ? "Use at most 60 characters." : false; } });
      this.vaultLine(box, "vault-join", "");
    }
  }

  private async copyJoinCode(code: string): Promise<void> {
    try { await this.host.copyText(code); this.vaultResult = { key: "vault-copy", text: "Join code copied.", error: false }; }
    catch (error) { this.vaultResult = { key: "vault-copy", text: `Not copied: ${errorText(error)}`, error: true }; }
    this.render();
  }

  private async askToJoin(again = false): Promise<void> {
    const vault = this.host.vault, name = this.vaultName.trim();
    if (!vault || !name || name.length > 60) return;
    const result = await this.hostRun(again ? "Ask again" : "Ask to join", "vault-join", () => vault(again ? "again" : "join", { name }), { quiet: true });
    this.vaultResult = result.ok ? null : { key: "vault-join", text: result.error, error: true };
    if (!result.ok) { this.render(); return; }
    this.focusTarget = "vault-copy";
    await this.refreshQuietly();
  }

  /**
   * The host's own vault action for Cancel this request. A refresh follows a failure too
   * (an approval that arrived just before the click), so the waiting box does not stay.
   */
  private async cancelJoin(): Promise<void> {
    const vault = this.host.vault;
    if (!vault) return;
    if ((await this.hostRun("Cancel this request", "vault-cancel", () => vault("cancel", {}))).ok) this.focusTarget = "vault-name";
    await this.refreshQuietly();
  }

  private vaultFormProblem(): string | false {
    if (!this.stock(this.form.path)) return "Choose a stock first.";
    const amount = this.vaultForm.amount.trim(), reason = this.vaultForm.reason.trim();
    if (!amount) return "Enter an amount, for example 5 uL.";
    if (/^[+-]/.test(amount)) return "Enter the amount without a sign. Choose Use or Restock instead.";
    if (!AMOUNT.test(amount) || !/[1-9]/.test(amount.replace(/[^\d.]/g, ""))) return "Enter a number greater than zero followed by its unit, for example 5 uL.";
    if (!reason) return "Add a reason, for example the run or experiment.";
    return reason.length > 300 ? "Use at most 300 characters for the reason." : false;
  }

  /** An approved member's Use or Restock, written to the shared folder for the team hub to review. */
  private renderVaultForm(parent: HTMLElement): void {
    const box = section(parent, "Send a request",
      "Choose a stock in the list, then a use or a restock. Edits, new stock, corrections and box moves happen on the team hub.");
    const kinds = box.createEl("fieldset", { cls: "molbio-ti-fieldset" });
    kinds.createEl("legend", { text: "Change" });
    const group = uid("vault-kind");
    for (const [kind, label] of [["use", "Use (subtract)"], ["restock", "Restock (add)"]] as const) {
      const option = kinds.createEl("label", { cls: "molbio-ti-choice" });
      const radio = option.createEl("input", { attr: { type: "radio", name: group, value: kind, "data-ti-key": `vault-kind-${kind}` } });
      radio.checked = this.vaultForm.kind === kind;
      radio.addEventListener("change", () => { if (radio.checked) this.vaultForm.kind = kind; });
      option.createSpan({ text: label });
    }
    this.textInput(box, "Amount", "vault-amount", this.vaultForm.amount, value => { this.vaultForm.amount = value; },
      { placeholder: "5 uL", desc: "A positive amount with its unit." });
    this.textArea(box, "Reason", "vault-reason", this.vaultForm.reason, value => { this.vaultForm.reason = value; },
      { placeholder: "Run 42, reaction mix", desc: "At most 300 characters. The team hub sees it with the request." });
    const actions = box.createDiv({ cls: "molbio-ti-actions" });
    this.button(actions, "Send request", "vault-send", () => void this.sendVault(), { cta: true, gate: () => this.vaultFormProblem() });
    this.vaultLine(box, "vault-send", "The team hub applies it after a person there reviews it.");
  }

  private async sendVault(): Promise<void> {
    const vault = this.host.vault, stock = this.stock(this.form.path);
    if (!vault || !stock || this.vaultFormProblem()) return;
    const command = { kind: this.vaultForm.kind, path: stock.path, amountDelta: this.vaultForm.amount.trim(), reason: inventoryReason(this.vaultForm.reason) };
    const result = await this.hostRun("Send request", "vault-send", () => vault("send", command), { quiet: true });
    if (!result.ok) { this.vaultResult = { key: "vault-send", text: result.error, error: true }; this.render(); return; }
    this.vaultForm = { kind: this.vaultForm.kind, amount: "", reason: "" };
    this.vaultResult = { key: "vault-send", text: "Sent. The team hub picks it up when this folder syncs and its computer is on.", error: false };
    await this.loadVault();
  }

  /** The member's own shared-folder requests, newest first, with each answer the team hub wrote back. */
  private renderMine(panel: HTMLElement): void {
    const box = section(panel, "Requests from this computer", "Newest first. An answer arrives when the shared folder syncs.");
    if (this.vaultLoadError) setInlineStatus(box.createDiv({ cls: "molbio-ti-problem" }), this.vaultLoadError, { error: true });
    const mine = this.vaultMine ?? [];
    if (!mine.length) { note(box, this.vaultMine ? "No request has been sent from this computer." : "Reading this computer's requests…", "molbio-ti-empty"); return; }
    const body = table(box, "Requests from this computer", ["Change", "Status", "Team hub's reason", "Amount", "Answered", ""]);
    for (const entry of mine.slice(0, ROW_LIMIT)) {
      const requestId = show(entry.requestId), row = body.createEl("tr");
      const left = entry.status === "conflict" ? asText(entry.amountLeft) : entry.status === "accepted" ? asText(entry.amountAfter) : null;
      cell(row, this.sentChange(entry));
      // One word in History's badge style, then the sentence; the sentence is the column that wraps.
      const status = row.createEl("td"), mark = VAULT_MARK[asText(entry.status) ?? ""];
      if (mark) pill(status, mark[0], mark[1]);
      const said = vaultStatusSentence(asText(entry.status), show(entry.message));
      if (said) status.append(mark ? ` ${said}` : said);
      cell(row, show(entry.reason));
      cell(row, left ? `${keepUnit(left)} left` : "—", "molbio-ti-nowrap");
      // Time, then the date beneath it, as History shows it.
      const at = new Date(Date.parse(asText(entry.decidedAt) ?? "")), when = row.createEl("td", { cls: "molbio-ti-nowrap" });
      if (Number.isNaN(at.getTime())) when.setText("—");
      else { when.createDiv({ text: at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) }); when.createDiv({ cls: "molbio-ti-field-desc", text: at.toLocaleDateString(undefined, { dateStyle: "medium" }) }); }
      idDetails(row.createEl("td", { cls: "molbio-ti-nowrap" }), [["Request ID", requestId]]);
    }
  }

  /** What one of this computer's requests asked for, from the record the runtime keeps when it sends one. */
  private sentChange(entry: Record<string, unknown>): string {
    const kind = asText(entry.kind), path = asText(entry.path), amountDelta = asText(entry.amount);
    if ((kind !== "use" && kind !== "restock") || !path || !amountDelta) return "A use or restock";
    return `${describeCommand({ kind, path, amountDelta } as TeamInventoryCommand)} of ${show(entry.name, this.stockName(path))}`;
  }

  /** The hub's Requests tab: one line when member computers wait to join, with the way to the Access tab. */
  private renderJoinLine(panel: HTMLElement, view: View): void {
    const waiting = asCount(asRecord(asRecord(this.state.status).vaultRequests).joinRequestsWaiting);
    if (!waiting || !view.isAdmin || !this.host.vault || this.memberListProblem(view)) return;
    const line = panel.createDiv({ cls: "molbio-ti-actions" });
    line.createSpan({ text: `${waiting} member ${waiting === 1 ? "computer is" : "computers are"} asking to join.` });
    this.button(line, "Review in Access", "vault-review", () => { this.tab = "access"; this.focusTarget = "tab-access"; this.render(); });
  }

  /** Why the team hub can't read its member computers now, in one sentence; null when it can. */
  private memberListProblem(view: View): string | null {
    if (view.enrollmentPending) return "Member computers show here once the interrupted setup is finished on the Review tab.";
    if (view.hubStopped) return "Member computers show here once this computer reconnects as the team hub.";
    return this.vaultLoadError;
  }

  /** The hub admin's Access tab: member computers asking to join, and the approved ones. */
  private renderMemberComputers(panel: HTMLElement): void {
    const box = section(panel, "Member computers", "A member computer sends use and restock requests through the shared folder once you approve it.");
    // A list that can't be read shows why, and no rows that could be acted on.
    const problem = this.memberListProblem(this.view());
    if (problem) { setInlineStatus(box.createDiv({ cls: "molbio-ti-problem" }), problem, { error: true }); return; }
    const waiting = this.vaultWaiting ?? [], approved = this.vaultApproved ?? [];
    // The result line holds its place only beside rows it can be about, or once it has a result.
    if (waiting.length || approved.length || this.vaultResult?.key === "vault-device") this.vaultLine(box, "vault-device", "");
    if (!waiting.length && !approved.length) { note(box, this.vaultWaiting ? "No member computer has asked to join." : "Reading member computers…", "molbio-ti-empty"); return; }
    if (waiting.length) {
      box.createEl("h4", { cls: "molbio-ti-subhead", text: "Asking to join" });
      note(box, "Approve only if the code below matches the one they read. They read it from their Team inventory window. Anyone who can write to the shared folder can use any name.");
      const body = table(box, "Member computers asking to join", ["Name", "Join code", "Asked", ""]);
      for (const entry of waiting.slice(0, ROW_LIMIT)) {
        const deviceId = show(entry.deviceId), row = body.createEl("tr"), code = show(entry.fingerprint, "");
        const name = cell(row, typedName(entry.displayName));
        if (entry.replacesApprovedKey === true) note(name, "A computer with this name's ID is already approved with another join code. Approve only if that person left and joined again.");
        const known = this.vaultCodes.get(deviceId), changed = known !== code, codeCell = row.createEl("td", { cls: changed ? undefined : "molbio-ti-nowrap" });
        codeCell.createEl("code", { cls: "molbio-ti-join-code", text: code || "—" });
        if (changed) {
          sentenceBanner(codeCell, "warn", known === undefined
            ? "This request arrived while this list was open. Compare its join code with the person at that computer before you approve."
            : "This computer's join code changed while this list was open. Compare the new code with the person at that computer before you approve.");
          this.button(codeCell, "I compared the new code", `vault-compared:${deviceId}`, () => {
            this.vaultCodes.set(deviceId, code); this.focusTarget = `vault-approve:${deviceId}`; this.render();
          });
        }
        cell(row, formatTime(entry.createdAt), "molbio-ti-nowrap");
        const td = row.createEl("td"), actions = td.createDiv({ cls: "molbio-ti-actions" });
        this.button(actions, "Codes match: approve", `vault-approve:${deviceId}`, () => void this.decideDevice("approve", entry), { cta: true,
          disabled: changed ? "Compare the new join code with the person at that computer first." : false });
        this.button(actions, "Refuse", `vault-refuse:${deviceId}`, () => void this.decideDevice("refuse", entry));
        note(td, "Refusing tells that computer it was refused. It can ask again with a new join code.");
        idDetails(td, [["Computer ID", deviceId]]);
      }
    }
    if (approved.length) {
      box.createEl("h4", { cls: "molbio-ti-subhead", text: "Approved" });
      const body = table(box, "Approved member computers", ["Name", "Join code", "Approved", ""]);
      for (const entry of approved.slice(0, ROW_LIMIT)) {
        const deviceId = show(entry.deviceId), row = body.createEl("tr");
        cell(row, typedName(entry.displayName), "molbio-ti-nowrap");
        // The admin compares this code, so it takes the member's large join-code style.
        row.createEl("td", { cls: "molbio-ti-nowrap" }).createEl("code", { cls: "molbio-ti-join-code", text: show(entry.fingerprint) });
        cell(row, formatTime(entry.approvedAt), "molbio-ti-nowrap");
        const td = row.createEl("td"), actions = td.createDiv({ cls: "molbio-ti-actions" });
        this.button(actions, "Remove", `vault-remove:${deviceId}`, () => void this.decideDevice("remove", entry), { danger: true });
        note(td, "Removing a computer declines its waiting requests.");
        idDetails(td, [["Computer ID", deviceId]]);
      }
    }
  }

  private async decideDevice(action: "approve" | "refuse" | "remove", entry: Record<string, unknown>): Promise<void> {
    const vault = this.host.vault, deviceId = asText(entry.deviceId), name = typedName(entry.displayName), fingerprint = show(entry.fingerprint, "");
    if (!vault || !deviceId) return;
    // Only the code the admin compared is approved. Refuse names the code the row showed, too.
    if (action === "approve" && this.vaultCodes.get(deviceId) !== fingerprint) return;
    const input = action === "remove" ? { deviceId } : { deviceId, fingerprint };
    const label = action === "approve" ? "Approve member computer" : action === "refuse" ? "Refuse member computer" : "Remove member computer";
    const result = await this.hostRun(label, `vault-${action}:${deviceId}`, () => vault(action, input), { quiet: true });
    const declined = result.ok ? asList(asRecord(result.value).declined).length : 0;
    this.vaultResult = { key: "vault-device", error: !result.ok, text: !result.ok ? result.error
      : action === "approve" ? `Approved ${name}. It can send requests once this folder syncs.`
        : action === "refuse" ? `Refused ${name}. That computer reads the answer when this folder syncs.`
          : `Removed ${name}.${declined ? ` ${declined} waiting request${declined === 1 ? " was" : "s were"} declined.` : ""}` };
    this.focusTarget = result.ok && action === "approve" ? `vault-remove:${deviceId}` : "tab-access";
    await this.refreshQuietly();
  }

  private async loadVault(): Promise<void> {
    const vault = this.host.vault, view = this.view(), member = this.vaultMember();
    if (!vault || !this.showing) return;
    try {
      if (member) {
        if (!member.asked) return;
        this.vaultMine = asList(await vault("mine")).map(asRecord);
      } else if (view.mode === "authority" && view.isAdmin && !view.enrollmentPending) {
        const [waiting, approved] = await Promise.all([vault("waiting"), vault("approved")]);
        this.vaultWaiting = asList(waiting).map(asRecord);
        this.vaultApproved = asList(approved).map(asRecord);
        // Only the first load's rows count as seen; a row that comes later, under any ID, is compared first.
        if (!this.vaultCodesLoaded) for (const entry of this.vaultWaiting) this.vaultCodes.set(show(entry.deviceId), show(entry.fingerprint, ""));
        this.vaultCodesLoaded = true;
      } else return;
      this.vaultLoadError = null;
    } catch (error) {
      this.vaultLoadError = errorText(error);
    }
    if (this.showing) this.render();
  }

  private renderEnable(panel: HTMLElement, view: View): void {
    const box = section(panel, "Turn on team inventory",
      "This computer becomes the team hub. It saves full Markdown copies of stock and linked plasmid notes. These stay in plain text outside the vault after the team closes.");
    banner(box, "warn", "Before you start", "Back up the vault and fix every Inventory Health issue. An unfinished inventory change stops setup.");
    note(box, "Joining someone else's team? Do not turn it on here. Wait for the shared folder to sync, then reopen Team inventory.");
    this.textInput(box, "Team inventory name", "enable-name", this.enableName, value => { this.enableName = value; },
      { placeholder: "Shared stock inventory", desc: "Teammates see this name. At most 160 characters." });
    const actions = box.createDiv({ cls: "molbio-ti-actions" });
    this.button(actions, "Make this computer the team hub", "enable", () => void this.enable(), {
      cta: true, disabled: view.mode === "unknown" ? "Reading this computer's team connection…" : view.configured ? "This vault already has team configuration." : false,
      gate: () => { const name = this.enableName.trim(); return !name ? "Enter a team inventory name." : name.length > 160 ? "Use at most 160 characters." : false; },
    });
  }

  private async enable(): Promise<void> {
    const name = this.enableName.trim();
    if (!name || name.length > 160) return;
    const result = await this.run("Enable team inventory", "enable", () => this.controller.enable(this.enableName.trim()));
    if (result.ok) { await this.refreshQuietly(); this.say("Team inventory is on. This computer is the team hub."); }
  }

  private filteredStocks(query = this.stockQuery.trim().toLowerCase()): TeamInventoryDashboardStock[] {
    // A sync service's copy repeats a stock's item ID; the form offers that stock once.
    // On a member the known note is the one the hub's ownership file names, as in Inventory; no note is "known" there otherwise.
    const stocks = teamInventoryFormStocks(this.state.stocks.filter(stock => typeof stock.path === "string" && stock.path), (path, id) => isInventoryListingKnownPath(this.app.vault, path, `${id ?? ""}`), this.state.status?.mode === "follower");
    return query ? stocks.filter(stock => [stock.name, stock.id, stock.path].some(value => typeof value === "string" && value.toLowerCase().includes(query))) : stocks;
  }

  private renderStockPicker(parent: HTMLElement, view: View): void {
    if(!this.form.path && !this.form.draftId && this.state.stocks.length===1)this.form.path=this.state.stocks[0].path;
    const box = section(parent, "Stock", "Amounts come from the stock notes on this computer. A waiting request does not reserve stock.");
    const listId = uid("stock-options");
    let select: HTMLSelectElement | null = null;
    let count: HTMLElement | null = null;
    const fill = () => {
      if (!select || !count) return;
      const matches = this.filteredStocks();
      const shown = matches.slice(0, STOCK_LIST_LIMIT);
      select.size=Math.min(8,Math.max(3,shown.length));
      select.replaceChildren();
      for (const stock of shown) {
        // The amount leads, so a narrow list cuts the long name and never the amount a scientist picks a tube by.
        const label = `${stock.amount ? keepUnit(stock.amount) : "No amount"} · ${show(stock.name, stock.path)} · ${show(stock.id)}`;
        // A list box cannot wrap an option, so a name longer than the column keeps its whole text on hover.
        const option = select.createEl("option", { text: label, attr: { title: label } });
        option.value = stock.path;
        option.selected = stock.path === this.form.path;
      }
      // The total counts what the list can offer: a sync service's copy of a stock is not a second stock.
      const total = this.filteredStocks("").length;
      // The line speaks only when the list holds fewer than all stocks; "7 of 7" says nothing.
      count.setText(!total ? "No stock notes on this computer." : shown.length < total
        ? `Showing ${shown.length} of ${total} stock${total===1?"":"s"}${matches.length > shown.length ? "; refine the search to see the rest" : ""}` : "");
    };
    this.textInput(box, "Find stock", "stock-search", this.stockQuery, value => { this.stockQuery = value; fill(); },
      { type: "search", placeholder: "Name, ID or path" });
    select = this.field(box, "Stock list", row => {
      const el = row.createEl("select", { attr: { size: "8", "data-ti-key": "stock-select", "aria-describedby": listId } });
      el.addEventListener("change", () => {
        if (this.formLocked()) { this.formProblem = "Retry or set aside the uncertain request before starting another."; this.render(); return; }
        this.form.path = el.value || null;
        this.formProblem = null;
        this.render();
      });
      return el;
    });
    count = box.createDiv({ cls: "molbio-ti-count", attr: { id: listId, "aria-live": "polite" } });
    fill();

    // The card is always there, so picking a stock fills it in place instead of pushing the form down.
    const selected = this.stock(this.form.path);
    const card = box.createDiv({ cls: "molbio-ti-card", attr: { "aria-label": "Selected stock" } });
    const missing = this.problemField() === "stock";
    card.createEl("h4", { cls: missing ? "molbio-ti-field-error" : undefined, text: selected ? show(selected.name, selected.path) : missing ? "Pick a stock first." : "No stock picked" });
    facts(card, [
      ["Stock ID", selected ? show(selected.id) : "—"],
      ["Note", selected ? selected.path : "—"],
      [view.mode === "follower" ? "Synced copy" : "Amount now", selected ? show(selected.amount, "No amount recorded") : "—"],
    ]);
    if (view.mode === "follower") note(card, "This copy may be out of date. The team hub's record may differ.");
  }

  /** The form field a validation message belongs to, so the message can sit under that field. */
  private problemField(): "stock" | "amount" | "reason" | null {
    const text = this.formProblem ?? "";
    return text === "Select a stock." ? "stock" : text.startsWith("Enter ") ? "amount" : text.startsWith("Add a reason") ? "reason" : null;
  }

  private draftById(requestId: string | null): TeamInventoryDashboardDraft | undefined {
    return requestId ? this.state.drafts.find(draft => draft.requestId === requestId) : undefined;
  }

  private outboxPhaseFor(requestId: string): string | null {
    return this.notion.status?.submissions.find(entry => entry.requestId === requestId)?.phase ?? null;
  }

  /** A sealed draft, or a follower draft already reserved in the Notion outbox, keeps its exact content. */
  private formLocked(): boolean {
    const draft = this.draftById(this.form.draftId);
    if (!draft) return false;
    return draft.sealed || (this.view().mode === "follower" && this.outboxPhaseFor(draft.requestId) !== null);
  }

  private sendDisabledReason(view: View): string | false {
    if (view.mode === "authority") {
      if (view.enrollmentPending) return "Finish the interrupted setup on the Review tab first.";
      if (!view.canSubmit) return "The team hub is not accepting requests right now. Reconnect it from the box at the top.";
      return false;
    }
    if (teamTurnedOff(view)) return TEAM_OFF;
    if (view.markerMissing) return "This computer can't send requests while the team file is missing.";
    if (view.mode === "follower") {
      if (!view.queueId) return "The team hub has not set up a request queue yet.";
      if (!this.notion.status?.providerOperationsReady) return false;
      if (this.notion.status.requestSource !== view.queueId) return "Connect this computer to the team's Notion queue on the Notion tab first.";
      return false;
    }
    return view.mode === "single" ? "Team inventory is off. Turn it on above, or edit the stock note directly." : "Stock changes are paused on this computer.";
  }

  private validateForm(view: View): string | null {
    const stock = this.stock(this.form.path);
    if (!stock) return "Select a stock.";
    const amount = this.form.amount.trim();
    if (!amount) return "Enter an amount, for example 5 uL.";
    if (/^[+-]/.test(amount)) return "Enter the amount without a sign. Choose Use or Restock instead.";
    if (!AMOUNT.test(amount)) return "Enter a number followed by its unit, for example 5 uL.";
    if (!/[1-9]/.test(amount.replace(/[^\d.]/g, ""))) return "Enter an amount greater than zero.";
    if (!this.form.reason.trim()) return "Add a reason, for example the run or experiment.";
    if (view.mode === "follower" && !asText(stock.id)) return "This stock note has no stock ID, so the team hub cannot match a request to it.";
    return null;
  }

  private formCommand(): TeamInventoryCommand {
    return { kind: this.form.kind, path: this.form.path!, amountDelta: this.form.amount.trim(), reason: inventoryReason(this.form.reason) };
  }

  /** Creates or updates the form's controller draft so its request ID is stable before anything is sent. */
  private ensureDraft(): string {
    const command = this.formCommand();
    const draft = this.draftById(this.form.draftId);
    if (draft && !draft.sealed && draft.state === "editing") { this.controller.updateDraft(draft.requestId, command); return draft.requestId; }
    const requestId = this.controller.createDraft(command);
    this.form.draftId = requestId;
    return requestId;
  }

  private renderDraftForm(parent: HTMLElement, view: View): void {
    const box = section(parent, "Request a change",
      view.mode === "follower" ? "Requests go to the team's Notion queue. The team hub previews and applies them." : undefined);
    const disabled = this.sendDisabledReason(view);
    if (this.form.draftId && this.wellFormed(this.state.records).some(record => record.request.requestId === this.form.draftId)) this.form = emptyForm(this.form.path, this.form.kind);
    const draft = this.draftById(this.form.draftId);

    if (draft && this.formLocked()) {
      const command = draft.command;
      const phase = this.outboxPhaseFor(draft.requestId);
      const uncertain = draft.state === "uncertain" || phase === "inflight" || phase === "needs-review";
      banner(box, uncertain ? "warn" : "info",
        uncertain ? "The outcome of this request is uncertain." : draft.state==="queued" ? "This request is waiting for the team hub." : "This request ID and content are saved.",
        uncertain
          ? view.mode === "follower"
            ? "Check uncertain sends on the Notion tab. Confirm the matching row or retire this ID after reviewing Notion; do not send a new copy."
            : "Retry sends exactly the same request, so the team hub records it once."
          : "Its content is fixed. Start a new request for a different change.");
      facts(box, [["Change", describeCommand(command)], ["Stock", this.stockName(pathOf(command))], ["Reason", show(command.reason)], ["Request ID", draft.requestId]]);
      const actions = box.createDiv({ cls: "molbio-ti-actions" });
      this.button(actions, "Start a new request", "draft-new", () => { this.form = emptyForm(this.form.path, this.form.kind); this.formProblem = null; this.render(); });
      if (view.mode === "authority" && draft.state === "uncertain") {
        this.button(actions, "Retry with the same ID", "draft-retry", () => void this.retryDraft(draft.requestId), { cta: true, disabled });
      } else if (view.mode === "follower" && !this.notion.status?.providerOperationsReady && draft.state!=="queued" && draft.state!=="retired") {
        this.button(actions,"Copy this same request task","draft-task",()=>void this.copyDraftTask(draft.requestId),{disabled});
      } else if (view.mode === "follower" && uncertain) {
        this.button(actions, "Review uncertain sends", "draft-outbox", () => { this.tab = "notion"; this.render(); });
      }
      return;
    }

    const kinds = box.createEl("fieldset", { cls: "molbio-ti-fieldset" });
    kinds.createEl("legend", { text: "Change" });
    const group = uid("kind");
    for (const [kind, label] of [["use", "Use (subtract)"], ["restock", "Restock (add)"]] as const) {
      const option = kinds.createEl("label", { cls: "molbio-ti-choice" });
      const radio = option.createEl("input", { attr: { type: "radio", name: group, value: kind, "data-ti-key": `draft-kind-${kind}` } });
      radio.checked = this.form.kind === kind;
      radio.addEventListener("change", () => { if (radio.checked) this.form.kind = kind; });
      option.createSpan({ text: label });
    }
    const field = this.problemField();
    const amount = this.textInput(box, "Amount", "draft-amount", this.form.amount, value => { this.form.amount = value; },
      { placeholder: "5 uL", desc: "A positive amount with its unit. Use subtracts it; Restock adds it." });
    const reason = this.textArea(box, "Reason", "draft-reason", this.form.reason, value => { this.form.reason = value; },
      { placeholder: "Run 42, reaction mix", desc: "Kept with the change in the team record and the stock's history." });
    // A validation message replaces its field's one-line hint, so the form does not grow when it appears.
    for (const [name, control] of [["amount", amount], ["reason", reason]] as const) {
      if (field !== name) continue;
      control.setAttribute("aria-invalid", "true");
      const hint = control.parentElement?.querySelector<HTMLElement>(".molbio-ti-field-desc");
      if (hint) { hint.setText(this.formProblem!); hint.addClass("molbio-ti-field-error"); hint.setAttribute("role", "alert"); }
    }
    if (draft) idDetails(box, [["Request ID", draft.requestId]]);
    const problem = box.createDiv({ cls: "molbio-ti-problem" });
    if (this.formProblem && !field) setInlineStatus(problem, this.formProblem, { error: true });

    const actions = box.createDiv({ cls: "molbio-ti-actions" });
    if (draft && !draft.sealed) this.button(actions, "Discard draft", "draft-discard", () => void this.discardDraft(draft.requestId));
    this.button(actions, "Save draft", "draft-save", () => void this.saveDraft(), { disabled: view.mode === "single" || view.mode === "unavailable" ? "Team requests are unavailable on this computer." : false });
    this.button(actions, view.mode === "follower" ? this.notion.status?.providerOperationsReady ? "Send to team queue" : "Copy request task" : "Send for review", "draft-send", () => void this.sendForm(), { cta: true, disabled, gate:()=>this.stock(this.form.path)?false:"Choose a stock first." });
    if (disabled) note(box, disabled, "molbio-disabled-reason");
  }

  private async saveDraft(): Promise<void> {
    const view = this.view();
    const problem = this.validateForm(view);
    this.formProblem = problem;
    if (problem) { this.render(); return; }
    const result = await this.run("Save inventory draft", "draft-save", async () => { const id = this.ensureDraft(); await this.controller.saveDrafts(); return id; });
    if (result.ok) this.say("Draft saved on this computer.");
  }

  private async discardDraft(requestId: string): Promise<void> {
    const result = await this.run("Discard draft", "draft-save", () => this.controller.discardDraft(requestId));
    if (!result.ok) return;
    if (this.form.draftId === requestId) this.form = emptyForm(this.form.path, this.form.kind);
    await this.run("Save inventory drafts", "draft-save", () => this.controller.saveDrafts());
  }

  private async sendForm(): Promise<void> {
    const view = this.view();
    if (this.sendDisabledReason(view)) return;
    const problem = this.validateForm(view);
    this.formProblem = problem;
    if (problem) { this.render(); return; }
    if (view.mode === "follower") { await this.sendToQueue(); return; }
    if (view.mode !== "authority") return;
    let requestId: string;
    try { requestId = this.ensureDraft(); }
    catch (error) { this.formProblem = errorText(error); this.render(); return; }
    const result = await this.run("Submit request", "draft-send", () => this.controller.submitDraft(requestId));
    if (!result.ok) { this.formProblem = null; this.render(); return; }
    this.form = emptyForm(this.form.path, this.form.kind);
    this.say(`Sent for review: ${describeCommand(this.draftById(requestId)?.command ?? this.state.records.find(record => record.request.requestId === requestId)?.request.command)}. Preview it below to apply it.`);
    await this.refreshQuietly();
  }

  private async retryDraft(requestId: string): Promise<void> {
    if (this.view().mode !== "authority") return;
    const draft = this.draftById(requestId);
    const resolution = draft?.command.kind === "adopt" || draft?.command.kind === "revert";
    const result = await this.run(resolution ? "Keep or restore a change" : "Submit request", resolution ? `resolve-retry:${requestId}` : "draft-retry",
      () => resolution ? this.controller.resolveDraft(requestId) : this.controller.submitDraft(requestId));
    if (!result.ok) return;
    if (this.form.draftId === requestId) this.form = emptyForm(this.form.path, this.form.kind);
    if(this.correction?.requestId===requestId)this.correction=null;
    this.say(`Recorded once: ${requestStatus(result.value.status).label.toLowerCase()}.`);
    await this.refreshQuietly();
  }

  /** Follower path: persist the draft's ID first, then send it to the authority-selected Notion queue. */
  private async sendToQueue(): Promise<void> {
    const stock = this.stock(this.form.path)!;
    let requestId: string;
    try { requestId = this.ensureDraft(); }
    catch (error) { this.formProblem = errorText(error); this.render(); return; }
    if(!this.notion.status?.providerOperationsReady){await this.copyDraftTask(requestId);return;}
    const saved = await this.run("Save request before sending", "draft-send", () => this.controller.sealDraft(requestId));
    if (!saved.ok) return;
    const amount = this.form.amount.trim();
    const sent = await this.hostRun("Send to team queue", "draft-send", () => this.host.notion("submit", {
      requestId, itemId: stock.id, intent: "delta", amount: this.form.kind === "use" ? `-${amount}` : amount, reason: inventoryReason(this.form.reason),
    }));
    await this.loadNotionStatus(true);
    if (!sent.ok) {
      this.formProblem = this.outboxPhaseFor(requestId) ? null : `Not sent: ${sent.error}`;
      this.render();
      return;
    }
    const phase = asText(asRecord(sent.value).phase);
    if (phase === "done") {
      const pageId=asText(asRecord(sent.value).pageId);
      await this.run("Confirm queued request", "draft-send", () => this.controller.confirmQueuedDraft(requestId,{requestId,...(pageId?{pageId}:{})}));
    }
    this.form = emptyForm(this.form.path, this.form.kind);
    this.say("Sent for review. The team hub checks it before any stock changes.");
    this.render();
  }

  private renderDrafts(panel: HTMLElement, view: View): void {
    // A draft the authority has recorded is represented by its record in the queue or history.
    const recorded = new Set(this.wellFormed(this.state.records).map(record => record.request.requestId));
    const drafts = this.state.drafts.filter(draft => !recorded.has(draft.requestId));
    if (!drafts.length) return;
    const box = section(panel, "Drafts and unconfirmed requests", "Drafts stay on this computer. An unconfirmed request is kept until its outcome is known.");
    const body = table(box, "Drafts", ["Change", "Stock", "Reason", "State", ""]);
    for (const draft of drafts) {
      const row = body.createEl("tr");
      if (draft.requestId === this.form.draftId) row.addClass("is-selected");
      cell(row, describeCommand(draft.command));
      cell(row, this.stockName(pathOf(draft.command)));
      const reason = cell(row, show(draft.command.reason));
      idDetails(reason, [["Request ID", draft.requestId]]);
      const phase = view.mode === "follower" ? this.outboxPhaseFor(draft.requestId) : null;
      const state = row.createEl("td");
      if (phase) { const copy = outboxPhase(phase); pill(state, copy.label, copy.tone); }
      else if (draft.state === "uncertain") pill(state, "Outcome uncertain", "warn");
      else if (draft.state === "submitted") pill(state, "Sent; not yet listed", "info");
      else if (draft.state === "queued") pill(state, "Waiting for the team hub", "info");
      else if (draft.state === "retired") pill(state, "Retired locally; history retained", "muted");
      else pill(state, "Draft", "muted");
      const actions = row.createEl("td").createDiv({ cls: "molbio-ti-actions" });
      if (view.mode === "authority" && draft.state === "uncertain") {
        this.button(actions, "Retry with the same ID", `retry:${draft.requestId}`, () => void this.retryDraft(draft.requestId), { disabled: this.sendDisabledReason(view) });
      } else if (phase === "done" && draft.state!=="queued") {
        this.button(actions, "Confirm queued", `clear:${draft.requestId}`, () => void this.run("Confirm queued request",`confirm-queue:${draft.requestId}`,()=>this.controller.confirmQueuedDraft(draft.requestId,{requestId:draft.requestId})));
      } else if (phase) {
        this.button(actions, "Review in Notion", `outbox:${draft.requestId}`, () => { this.tab = "notion"; this.render(); });
      } else if (view.mode==="follower" && draft.sealed && draft.state!=="queued" && draft.state!=="retired" && !this.notion.status?.providerOperationsReady) {
        this.button(actions,"Copy this same request task",`task:${draft.requestId}`,()=>void this.copyDraftTask(draft.requestId),{disabled:this.sendDisabledReason(view)});
      } else if (!draft.sealed && (draft.command.kind === "use" || draft.command.kind === "restock")) {
        this.button(actions, "Edit", `edit:${draft.requestId}`, () => {
          const command = draft.command as Extract<TeamInventoryCommand, { kind: "use" | "restock" }>;
          this.form = { draftId: draft.requestId, path: command.path, kind: command.kind, amount: command.amountDelta, reason: command.reason };
          this.focusTarget = "draft-amount";
          this.render();
        });
        this.button(actions, "Discard", `discard:${draft.requestId}`, () => void this.discardDraft(draft.requestId));
      } else if (!draft.sealed) {
        this.button(actions, "Discard", `discard:${draft.requestId}`, () => void this.discardDraft(draft.requestId));
      }
    }
  }

  private renderQueue(panel: HTMLElement, view: View): void {
    const box = section(panel, "Waiting for review", view.canOperate
      ? "Preview a request to see the exact change, then apply that reviewed preview. Nothing changes stock until it is applied."
      : view.role === "operator" || view.role === "admin" ? "You preview and apply each request here." : "An operator or admin on the team hub previews and applies requests.");
    if (this.applyOutcome) {
      const outcome = banner(box, this.applyOutcome.tone, this.applyOutcome.title, this.applyOutcome.body);
      outcome.setAttribute("tabindex", "-1");
      outcome.setAttribute("data-ti-key", "apply-outcome");
    }
    const pending = this.wellFormed(this.state.pending).sort((a, b) => String(a.request.submittedAt).localeCompare(String(b.request.submittedAt)));
    const interrupted = pending.some(record => record.executing) || this.uncertainApply !== null;
    if (interrupted) {
      const tools = box.createDiv({ cls: "molbio-ti-toolbar" });
      this.button(tools, "Recover interrupted requests", "recover", () => void this.recover(), {
        disabled: view.canOperate ? false : "Only an operator or admin can recover requests.",
      });
      if (interrupted) note(tools, "A request was interrupted while applying. Recover it before applying anything else.");
    }
    if (!pending.length) { note(box, "No requests are waiting.", "molbio-ti-empty"); return; }
    const previews = new Map(this.state.previews.map(preview => [preview.requestId, preview]));
    const body = table(box, "Requests waiting for review", ["Change", "Stock", "Requested by", "Submitted", "Reason", ""]);
    for (const record of pending) {
      const { request } = record;
      const row = body.createEl("tr");
      if (previews.has(request.requestId)) row.addClass("is-selected");
      const change = row.createEl("td", { text: describeCommand(request.command) });
      if (record.blocked) change.createDiv({ cls: "molbio-ti-field-desc", text: `Paused: ${record.blocked}` });
      cell(row, this.stockName(request.command));
      // A request from a member computer through the shared folder says so, not its role.
      const fromMember = String(asRecord(request.principal).id ?? "").startsWith("member-device:");
      cell(row, `${this.whoInCell(request.principal)} (${fromMember ? "member computer" : ROLE_LABEL[roleOf(request.principal?.role) ?? "requester"]})`);
      cell(row, formatTime(request.submittedAt));
      cell(row, show(request.command.reason));
      const actions = row.createEl("td").createDiv({ cls: "molbio-ti-actions" });
      if (record.executing) pill(actions, "Interrupted", "warn");
      else {
        this.button(actions, "Preview", `preview:${request.requestId}`,
          () => void this.preview(request.requestId), { disabled: view.canOperate ? false : "Only an operator or admin can preview." });
        this.declineButton(actions, record, view);
      }
      this.renderDeclineRow(body, record, 6);
    }
    for (const record of pending) {
      const preview = previews.get(record.request.requestId);
      if (preview) this.renderPreviewCard(box, record, preview, view);
    }
  }

  private async preview(requestId: string): Promise<void> {
    if (!this.view().canOperate) return;
    this.applyOutcome = null;
    if (this.uncertainApply === requestId) this.uncertainApply = null;
    const result = await this.run("Preview request", `preview:${requestId}`, () => this.controller.previewRequest(requestId));
    if (result.ok) {
      this.focusTarget = `apply:${requestId}`; this.render(); this.say("Preview ready. Check the change before applying it.");
      // A card not wholly shown comes into view in the dialog's own scroll area; scrolling the frame itself would hide the title.
      const area = this.contentEl, box = area.getBoundingClientRect(), at = Array.from(area.querySelectorAll(".molbio-ti-review"))
        .find(card => card.getAttribute("aria-label") === `Review of request ${requestId}`)?.getBoundingClientRect();
      if (at && (at.top < box.top || at.bottom > box.bottom)) area.scrollTop += Math.min(at.top - box.top, Math.max(0, at.bottom - box.bottom));
      return;
    }
    const command = this.state.pending.find(record => record.request.requestId === requestId)?.request.command;
    const plain = overdrawText(command, command ? this.stockName(pathOf(command)) : "this stock", result.error);
    if (plain) {
      // The refusal shows once, beside the request: the status box is for this computer and the team, not one request.
      this.hostError = null;
      this.applyOutcome = { tone: "error", title: plain, body: "Nothing changed. Ask for a smaller amount, or restock first." };
      this.render();
    }
  }

  private renderPreviewCard(parent: HTMLElement, record: TeamInventoryRecord, preview: TeamInventoryDashboardPreview, view: View): void {
    const { request } = record;
    const plan = preview.review.plan;
    const card = parent.createDiv({ cls: "molbio-ti-review", attr: { role: "group", "aria-label": `Review of request ${request.requestId}` } });
    const stock = this.stockName(request.command);
    card.createEl("h4", { text: `Review: ${describeCommand(request.command)}${request.command.kind === "register" ? "" : ` · ${stock}`}` });
    const changes = itemChanges(plan);
    const added = request.command.kind === "register" && !changes.length ? newStockRows(plan) : [];
    const amount = changes.find(([field]) => field === "Amount");
    if (amount) card.createEl("p", { cls: "molbio-ti-amount", text: `${stock}: ${keepUnit(fieldText(amount[1]))} → ${keepUnit(fieldText(amount[2]))}` });
    else if (!changes.length && !added.length) note(card, "This preview has no field changes to show. Open Details to read the exact plan before applying.", "molbio-ti-summary");
    if (changes.length || added.length) changeTable(card, changes.length ? changes : added);
    facts(card, [
      ["Requested by", this.whoInCell(request.principal)],
      ["Reason", show(request.command.reason)],
    ]);
    idDetails(card, [
      ["Summary", show(plan.summary)],
      ["Stock note", show(plan.path)],
      ["Stock ID", show(plan.itemId)],
      ["Request ID", request.requestId],
      ["Revision before", plan.beforeRevision ? shortRevision(plan.beforeRevision) : "New note"],
      ["Review token", isRevision(preview.review.token) ? shortRevision(preview.review.token) : "Invalid; preview again"],
    ], { operationId: plan.operationId, path: plan.path, itemId: plan.itemId, beforeRevision: plan.beforeRevision, summary: plan.summary, data: plan.data });
    const uncertain = this.uncertainApply === request.requestId;
    if (uncertain) {
      banner(card, "warn", "We could not confirm whether this change was applied.",
        "Retry applies this same reviewed preview; it cannot apply the change twice. If the team hub reports an interrupted request, recover it first.");
    }
    const actions = card.createDiv({ cls: "molbio-ti-actions" });
    this.button(actions, uncertain ? "Retry apply" : "Apply reviewed change", `apply:${request.requestId}`, () => void this.apply(request.requestId), {
      cta: true, disabled: !view.canOperate ? "Only an operator or admin can apply." : !isRevision(preview.review.token) ? "This preview is no longer valid; preview again." : false,
    });
  }

  private async apply(requestId: string): Promise<void> {
    // Followers and requesters never reach canonical apply.
    if (!this.view().canOperate) return;
    const planned = this.state.previews.find(preview => preview.requestId === requestId)?.review.plan;
    const result = await this.run("Apply reviewed request", `apply:${requestId}`, () => this.controller.applyRequest(requestId));
    if (!result.ok) {
      this.uncertainApply = this.state.previews.some(preview => preview.requestId === requestId) ? requestId : null;
      this.render();
      return;
    }
    this.uncertainApply = null;
    const record = result.value;
    const stock = this.stockName(pathOf(record.request.command));
    const plan = record.plan ?? planned;
    const after = asText(planItems(plan).after.amount);
    const changed = itemChanges(plan);
    this.applyOutcome = record.status === "accepted"
      ? { tone: "ok", title: after && changed.some(([field]) => field === "Amount") ? `${stock} is now ${keepUnit(after)}` : `${stock}: ${changed.length ? changeSummary({ ...record, plan }) : describeCommand(record.request.command)}`,
        body: "Applied and kept in the team record. It is listed in History." }
      : record.status === "pending"
        ? { tone: "info", title: "Still waiting", body: show(record.error, "The team hub did not apply this request. Preview it again.") }
        : { tone: record.status === "conflict" ? "warn" : "error", title: `Not applied: ${describeCommand(record.request.command)} · ${stock}`,
          body: `${overdrawText(record.request.command, stock, show(record.error, "")) ?? show(record.error, "No reason was given.")} Check the stock, then preview again.` };
    this.focusTarget = "apply-outcome";
    this.sayBeside(this.applyOutcome.title);
    await this.refreshQuietly();
  }

  private async recover(): Promise<void> {
    if (!this.view().canOperate) return;
    const result = await this.run("Recover interrupted requests", "recover", () => this.controller.recover());
    if (!result.ok) return;
    this.uncertainApply = null;
    const counts = result.value.reduce<Record<string, number>>((all, record) => { all[record.status] = (all[record.status] ?? 0) + 1; return all; }, {});
    await this.refreshQuietly();
    this.say(result.value.length ? `Recovered ${result.value.length} request${result.value.length === 1 ? "" : "s"}: ${Object.entries(counts).map(([status, count]) => `${count} ${requestStatus(status).label.toLowerCase()}`).join(", ")}.` : "Nothing needed recovery.");
  }

  private renderHistory(panel: HTMLElement, view: View): void {
    const box = section(panel, "History", "Accepted, conflicting, failed and declined requests. Corrections add a new request; history keeps both.");
    if (this.correction) this.renderCorrection(box, view);
    const tools = box.createDiv({ cls: "molbio-ti-toolbar" });
    this.field(tools, "Show", row => {
      const select = row.createEl("select", { attr: { "data-ti-key": "history-filter" } });
      for (const [value, label] of [["all", "All outcomes"], ["accepted", "Accepted"], ["conflict", "Conflicts"], ["failed", "Failed"], ["declined", "Declined"]] as const) {
        const option = select.createEl("option", { text: label });
        option.value = value;
      }
      select.value = this.historyFilter;
      select.addEventListener("change", () => { this.historyFilter = select.value as HistoryFilter; this.render(); });
      return select;
    });
    const time = (record: TeamInventoryRecord) => String(record.receipt?.acceptedAt ?? record.declined?.declinedAt ?? record.request.submittedAt ?? "");
    const all = this.wellFormed(this.state.history).filter(record => this.historyFilter === "all" || record.status === this.historyFilter)
      .sort((a, b) => time(b).localeCompare(time(a)));
    const rows = all.slice(0, HISTORY_LIMIT);
    // Only a cut list says how many it shows.
    if (rows.length < all.length) tools.createSpan({ cls: "molbio-ti-count", text: `${rows.length} of ${all.length}` });
    if (!rows.length) { note(box, "No requests match.", "molbio-ti-empty"); return; }
    // A correction counts only once the team hub accepted it; a waiting one is not yet a correction.
    const correctedBy = new Map<string, TeamInventoryRecord>();
    for (const record of this.wellFormed(this.state.accepted)) {
      const command = record.request.command;
      if (command.kind === "edit" && command.correctsRequestId) correctedBy.set(command.correctsRequestId, record);
    }
    const body = table(box, "Request history", ["Outcome", "Change", "Stock", "Requested by", "Applied by", "Time", "Notes", ""]);
    // Narrow dialogs: both forms are in the DOM and a container query picks one. The two name columns leave the
    // table and the same facts show under each row's Details; Stock and Notes stop at two lines and Details holds the note.
    const historyTable = body.parentElement!;
    historyTable.addClass("molbio-ti-history");
    historyTable.querySelectorAll("th").forEach((th, index) => { if (index === 3 || index === 4) th.addClass("molbio-ti-who-col"); });
    for (const record of rows) {
      const { request, receipt } = record;
      const row = body.createEl("tr");
      const status = requestStatus(record.status);
      const stock = this.stockName(pathOf(request.command));
      pill(row.createEl("td"), status.label, status.tone);
      // Time and Change hold their lines whole; Stock, the names and Notes take the wrap.
      const change = row.createEl("td", { cls: "molbio-ti-nowrap" });
      change.createDiv({ text: record.status === "accepted" ? changeSummary(record) : "—" });
      change.createDiv({ cls: "molbio-ti-field-desc", text: describeCommand(request.command, request.requestId) });
      row.createEl("td").createDiv({ cls: "molbio-ti-clamp", text: stock });
      const requestedBy = this.whoInCell(request.principal);
      const appliedBy = receipt ? this.whoInCell(receipt.appliedBy) : record.declined ? `Declined by ${this.whoInSentence(record.declined.principal)}` : "—";
      // "You, on this computer" and a cell holding only Details keep their line; names and notes wrap.
      for (const who of [requestedBy, appliedBy]) cell(row, who, `molbio-ti-who-col${who === "You, on this computer" ? " molbio-ti-nowrap" : ""}`);
      const at = new Date(Date.parse(time(record)));
      const when = row.createEl("td", { cls: "molbio-ti-nowrap", attr: { title: formatTime(time(record)) } });
      if (Number.isNaN(at.getTime())) when.setText("—");
      else { when.createDiv({ text: at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) }); when.createDiv({ cls: "molbio-ti-field-desc", text: at.toLocaleDateString(undefined, { dateStyle: "medium" }) }); }
      const notes: string[] = [];
      const corrects = request.command.kind === "edit" ? request.command.correctsRequestId : receipt?.correctsRequestId;
      if (corrects) notes.push("Corrects an earlier change");
      const fix = correctedBy.get(request.requestId);
      if (fix) notes.push(`Corrected by ${this.whoInSentence(fix.request.principal)}, ${formatTime(time(fix))}`);
      if (record.declined) notes.push(record.declined.reason); // The Declined badge beside it already says so
      else if (record.error) notes.push(overdrawText(request.command, stock, record.error) ?? record.error);
      const notesCell = row.createEl("td", { cls: notes.length ? undefined : "molbio-ti-nowrap" });
      if (notes.length) notesCell.createDiv({ cls: "molbio-ti-clamp", text: notes.join(" · ") });
      const details = idDetails(notesCell, [
        ["Request ID", request.requestId],
        ...(corrects ? [["Corrects", corrects] as [string, string]] : []),
        ...(fix ? [["Corrected by", fix.request.requestId] as [string, string]] : []),
        ...(receipt ? [["Revision", `${shortRevision(receipt.beforeRevision)} → ${shortRevision(receipt.afterRevision)}`] as [string, string]] : []),
      ]);
      const lines = details.createDiv({ cls: "molbio-ti-history-lines" });
      lines.createDiv({ cls: "molbio-ti-who-line", text: `Requested by ${requestedBy}` });
      if (appliedBy !== "—") lines.createDiv({ cls: "molbio-ti-who-line", text: appliedBy.startsWith("Declined by") ? appliedBy : `Applied by ${appliedBy}` });
      if (notes.length) lines.createDiv({ text: notes.join(" · ") });
      details.insertBefore(lines, details.querySelector("summary")!.nextSibling);
      const actions = row.createEl("td");
      const kind = request.command.kind;
      if (record.status === "accepted" && (kind === "use" || kind === "restock" || kind === "edit")) {
        const correct = this.button(actions, "Correct…", `correct:${request.requestId}`, () => {
          this.correction = { correctsRequestId: request.requestId, path: pathOf(request.command), amount: "", reason: "", summary: describeCommand(request.command) };
          this.correctionProblem = null;
          this.focusTarget = "correction-amount";
          this.render();
        }, { disabled: view.canSubmit ? false : "The team hub is not accepting requests right now." });
        correct.setAttribute("aria-label", `Correct ${describeCommand(request.command)} · ${stock} · ${formatTime(time(record))}`);
      } else if (!record.executing && (record.status === "failed" || record.status === "conflict")) {
        this.declineButton(actions, record, view);
      }
      this.renderDeclineRow(body, record, 8);
    }
  }

  private declineButton(parent: HTMLElement, record: TeamInventoryRecord, view: View): void {
    const { requestId } = record.request;
    if (record.error === TEAM_INVENTORY_OTHER_HUB || requestId.startsWith("plasmid-enroll:") || this.declining?.requestId === requestId) return;
    const button = this.button(parent, "Decline…", `decline:${requestId}`, () => {
      this.declining = { requestId, reason: "", problem: null };
      this.focusTarget = "decline-reason";
      this.render();
    }, { disabled: view.canOperate ? false : "Only an operator or admin can decline a request." });
    button.setAttribute("aria-label", `Decline ${describeCommand(record.request.command, requestId)} · ${this.stockName(pathOf(record.request.command))}`);
  }

  /** The reason field for a decline, in its own row under the request it belongs to. */
  private renderDeclineRow(body: HTMLElement, record: TeamInventoryRecord, columns: number): void {
    const declining = this.declining;
    if (declining?.requestId !== record.request.requestId) return;
    const td = body.createEl("tr", { cls: "molbio-ti-decline-row" }).createEl("td", { attr: { colspan: String(columns) } });
    const line = td.createDiv({ cls: "molbio-ti-decline" });
    const input = this.textInput(line, "Reason for declining", "decline-reason", declining.reason, value => { declining.reason = value; declining.problem = null; },
      { placeholder: "For example: Not enough stock; ask again next week", desc: declining.problem ?? "The person who asked sees this reason. At most 300 characters." });
    input.maxLength = 300;
    input.addEventListener("keydown", event => {
      if (event.key === "Enter") { event.preventDefault(); void this.decline(); }
      else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); this.cancelDecline(); }
    });
    if (declining.problem) input.setAttribute("aria-invalid", "true");
    const actions = line.createDiv({ cls: "molbio-ti-actions" });
    this.button(actions, "Decline request", "decline-confirm", () => void this.decline(), {
      cta: true, reason: TYPE_REASON, gate: () => { const reason = declining.reason.trim(); return !reason ? "Enter a reason." : reason.length > 300 ? "Use at most 300 characters." : false; },
    });
    this.button(actions, "Cancel", "decline-cancel", () => this.cancelDecline());
  }

  private cancelDecline(): void {
    const requestId = this.declining?.requestId;
    this.declining = null;
    if (requestId) this.focusTarget = `decline:${requestId}`;
    this.render();
  }

  private async decline(): Promise<void> {
    const declining = this.declining;
    if (!declining) return;
    const reason = declining.reason.trim();
    if (!reason || reason.length > 300) {
      declining.problem = !reason ? "Enter a reason." : "Use at most 300 characters.";
      this.render();
      return;
    }
    const result = await this.run("Decline request", "decline-confirm", () => this.controller.decline(declining.requestId, reason));
    if (!result.ok) return;
    this.declining = null;
    this.focusTarget = "tab-requests";
    this.render();
    this.say(`Declined: ${reason}`);
  }

  private renderCorrection(parent: HTMLElement, view: View): void {
    const correction = this.correction!;
    const stock = this.stock(correction.path);
    const card = parent.createDiv({ cls: "molbio-ti-card", attr: { role: "group", "aria-label": "Correction" } });
    if(correction.requestId){
      card.createEl("h4",{text:"Saved correction awaiting confirmation"});
      facts(card,[["Request ID",correction.requestId],["Stock",correction.path],["Amount",correction.amount],["Reason",correction.reason]]);
      note(card,"Retry keeps this exact correction ID and body. You can also find it in Drafts after reopening the dashboard.");
      this.button(card,"Retry this correction","correction-retry",()=>void this.retryDraft(correction.requestId!),{disabled:view.canSubmit?false:"The team hub is not accepting requests right now."});
      this.button(card,"Close correction details","correction-cancel",()=>{this.correction=null;this.render();});
      return;
    }
    card.createEl("h4", { text: `Correct ${correction.summary} · ${this.stockName(correction.path)}` });
    note(card, "A correction is a new request the team hub reviews. The original stays in History.");
    this.textInput(card, "Set the stock amount to", "correction-amount", correction.amount, value => { correction.amount = value; },
      { placeholder: "45 uL", desc: "The amount the stock should hold after the correction is applied." });
    this.textArea(card, "Reason", "correction-reason", correction.reason, value => { correction.reason = value; }, { placeholder: "Recorded 5 uL instead of 10 uL" });
    note(card, stock && isRevision(stock.revision) ? `Based on the stock as it is now${stock.amount ? ` (${stock.amount})` : ""}. If it changes first, the team hub refuses this correction.`
      : "The stock note was not found on this computer. Compare it on the Review tab first.");
    const problem = card.createDiv();
    if (this.correctionProblem) setInlineStatus(problem, this.correctionProblem, { error: true });
    const actions = card.createDiv({ cls: "molbio-ti-actions" });
    this.button(actions, "Cancel", "correction-cancel", () => { this.correction = null; this.render(); });
    this.button(actions, "Send correction for review", "correction-send", () => void this.sendCorrection(), {
      cta: true, disabled: !view.canSubmit ? "The team hub is not accepting requests right now." : !stock || !isRevision(stock.revision) ? "This stock note could not be read; refresh first." : false,
    });
  }

  private async sendCorrection(): Promise<void> {
    const correction = this.correction;
    const stock = this.stock(correction?.path ?? null);
    if (!correction || !stock || !isRevision(stock.revision) || !this.view().canSubmit) return;
    const amount = correction.amount.trim();
    this.correctionProblem = !amount ? "Enter the amount the stock should hold." : /^-/.test(amount) || !AMOUNT.test(amount.replace(/^\+/, "")) ? "Enter a number followed by its unit, for example 45 uL."
      : !correction.reason.trim() ? "Add a reason for the correction." : null;
    if (this.correctionProblem) { this.render(); return; }
    let requestId: string;
    try {
      requestId = this.controller.createDraft({ kind: "edit", path: correction.path, patch: { amount }, reviewedRevision: stock.revision,
        reason: correction.reason.trim(), correctsRequestId: correction.correctsRequestId });
    } catch (error) { this.correctionProblem = errorText(error); this.render(); return; }
    correction.requestId=requestId;
    const result = await this.run("Submit correction", "correction-send", () => this.controller.submitDraft(requestId));
    if (!result.ok) { this.correctionProblem = "The correction is kept in Drafts with its request ID. Retry it there; it will not be recorded twice."; this.render(); return; }
    this.correction = null;
    this.say("Correction sent for review. Preview it under Waiting for review to apply it.");
    await this.refreshQuietly();
  }

  private renderFollowerQueue(panel: HTMLElement, view: View): void {
    const box = section(panel, "Team request queue",
      "Only the team hub changes stock. It marks a row Done once the change is in the team record.");
    const tools = box.createDiv({ cls: "molbio-ti-toolbar" });
    this.button(tools, "Load team queue", "queue-browse", () => void this.browseQueue(), {
      disabled: this.providerReason() || (this.notion.status?.requestSource && this.notion.status.requestSource === view.queueId ? false : "Connect this computer to the team's Notion queue first."),
    });
    const sends = this.notion.status?.submissions ?? [];
    if (sends.length) {
      const body = table(box, "Requests sent from this computer", ["Request ID", "Sent", "Notion page"]);
      for (const entry of sends) {
        const row = body.createEl("tr");
        cell(row, entry.requestId, "molbio-ti-mono");
        const copy = outboxPhase(entry.phase);
        pill(row.createEl("td"), copy.label, copy.tone);
        cell(row, show(entry.pageId), "molbio-ti-mono");
      }
    } else {
      note(box, "No requests have been sent from this computer.", "molbio-ti-empty");
    }
    this.renderBrowse(box, new Set(sends.map(entry => entry.requestId)));
  }

  private renderBrowse(parent: HTMLElement, mine: Set<string>): void {
    const batch = this.notion.browse;
    if (!batch) return;
    if (!batch.requests.length) note(parent, "The queue has no requests.", "molbio-ti-empty");
    else {
      const body = table(parent, "Team request queue", ["Status", "Change", "Reason", "From", "Details"]);
      for (const request of batch.requests.slice(0, ROW_LIMIT)) {
        const row = body.createEl("tr");
        if (mine.has(request.requestId)) row.addClass("is-selected");
        pill(row.createEl("td"), request.status, request.status === "Done" ? "ok" : request.status === "Needs review" ? "warn" : "info");
        cell(row, describeQueueChange(request));
        cell(row, request.reason);
        cell(row, mine.has(request.requestId) ? "This computer" : "Teammate");
        idDetails(row.createEl("td"), [["Stock ID", request.itemId], ["Request ID", request.requestId]]);
      }
    }
    if (batch.errors.length) {
      banner(parent, "warn", `${batch.errors.length} row${batch.errors.length === 1 ? "" : "s"} need${batch.errors.length === 1 ? "s" : ""} review in Notion`, batch.errors.slice(0, 10).map(error => `${error.pageId || "Unknown page"}: ${error.error}`).join(" · "));
    }
  }

  private async browseQueue(): Promise<void> {
    const result = await this.hostRun("Load team queue", "queue-browse", () => this.host.notion("browse"));
    if (result.ok) { this.notion.browse = parseQueueBatch(result.value); this.say(`Loaded ${this.notion.browse.requests.length} queue rows.`); }
  }

  // ── Review tab ────────────────────────────────────────────────────────

  private renderReview(panel: HTMLElement, view: View): void {
    if (view.mode !== "authority") {
      note(panel, view.mode === "follower"
        ? "Reviewing outside changes, conflicting changes and recovery happen on the team hub. A member cannot change recorded stock."
        : view.mode === "single" ? "Turn on team inventory before reviewing team changes." : "Review becomes available when this computer's team hub connection works.");
      if (view.mode === "unavailable" && view.problem) banner(panel, "error", "Connection problem", view.problem);
      return;
    }
    if (view.enrollmentPending || this.state.enrollment) this.renderEnrollment(panel, view);
    this.renderCompare(panel, view);
    this.renderForks(panel, view);
    this.renderRecovery(panel, view);
  }

  private renderEnrollment(panel: HTMLElement, view: View): void {
    const box = section(panel, "Interrupted setup",
      "Each stock note from setup must be recorded as it was checked. A note that changed since needs an admin's review; nothing is guessed.");
    const tools = box.createDiv({ cls: "molbio-ti-actions" });
    const adminOnly = view.isAdmin ? false : "Only an admin can review setup.";
    this.button(tools, "Review interrupted setup", "enrollment-review", () => void this.run("Review interrupted setup", "enrollment-review", () => this.controller.reviewEnrollment()), { disabled: adminOnly });
    this.button(tools, "Resume setup", "enrollment-resume", () => void this.resumeEnrollment(), { cta: true, disabled: adminOnly });
    const review = this.state.enrollment;
    if (!review) return;
    if (!review.reviews.length) { note(box, "No notes are waiting for setup.", "molbio-ti-empty"); return; }
    for (const entry of review.reviews) {
      const changed = entry.currentRevision !== entry.revision;
      const card = box.createDiv({ cls: "molbio-ti-card" });
      const head = card.createDiv({ cls: "molbio-ti-path" });
      head.createEl("h4", { text: entry.path });
      pill(head, entry.currentRevision === null ? "Missing" : changed ? "Changed since review" : "Matches review", entry.currentRevision === null ? "error" : changed ? "warn" : "ok");
      idDetails(card, [["Checked revision", shortRevision(entry.revision)], ["Current revision", shortRevision(entry.currentRevision)], ["Request ID", entry.requestId]]);
      if (!changed) continue;
      renderDiff(card, entry.reviewedSource, entry.currentSource, { before: "The reviewed version", after: "The current note" });
      if (entry.currentRevision === null) { note(card, "The note is missing. Restore it from your backup, then review setup again."); continue; }
      const key = `enrollment-reason:${entry.path}`;
      this.textArea(card, "Review reason", key, this.enrollmentReasons.get(entry.path) ?? "", value => this.enrollmentReasons.set(entry.path, value),
        { placeholder: "Recounted the stock; the edit is correct" });
      const actions = card.createDiv({ cls: "molbio-ti-actions" });
      this.button(actions, "Record the current note for setup", `enrollment-adopt:${entry.path}`, () => void this.resolveEnrollment(entry.path), {
        cta: true, disabled: adminOnly, gate: () => (this.enrollmentReasons.get(entry.path) ?? "").trim() ? false : "Add a review reason.", reason: TYPE_REASON,
      });
    }
  }

  private async resolveEnrollment(path: string): Promise<void> {
    const reason = (this.enrollmentReasons.get(path) ?? "").trim();
    if (!reason || !this.view().isAdmin) return;
    const result = await this.run("Record a stock note from setup", `enrollment-adopt:${path}`, () => this.controller.resolveEnrollment(path, reason));
    if (result.ok) { this.enrollmentReasons.delete(path); this.say(`${this.stockName(path)} is recorded as checked. Review setup again, then resume it.`); }
  }

  private async resumeEnrollment(): Promise<void> {
    const result = await this.run("Resume setup", "enrollment-resume", () => this.controller.resumeEnrollment());
    if (result.ok) { this.say("Team setup is complete."); await this.refreshQuietly(); }
  }

  private ensureSharedStockPathsDatalist(host: HTMLElement): string {
    this.sharedStockPathsListId ??= uid("stock-paths");
    if (!this.sharedStockPathsDatalistEl) {
      this.sharedStockPathsDatalistEl = host.ownerDocument.createElement("datalist");
      this.sharedStockPathsDatalistEl.id = this.sharedStockPathsListId;
    }
    if (!this.sharedStockPathsDatalistEl.isConnected) {
      host.appendChild(this.sharedStockPathsDatalistEl);
    }
    return this.sharedStockPathsListId;
  }

  private populateSharedStockPathsDatalist(): void {
    const datalist = this.sharedStockPathsDatalistEl;
    const stocks = this.state?.stocks;
    if (!datalist || !stocks || this.sharedStockPathsPopulatedFor === stocks) return;
    const doc = datalist.ownerDocument;
    const frag = doc.createDocumentFragment();
    const limit = Math.min(stocks.length, 500);
    for (let i = 0; i < limit; i += 1) {
      const option = doc.createElement("option");
      option.value = stocks[i].path;
      frag.appendChild(option);
    }
    datalist.replaceChildren(frag);
    this.sharedStockPathsPopulatedFor = stocks;
  }

  private renderCompare(panel: HTMLElement, view: View): void {
    const box = section(panel, "Changed outside Team inventory",
      "Compare a stock note with the team record. An outside change pauses requests and publishing. Both resume when an admin keeps or restores the note.");
    const listId = this.ensureSharedStockPathsDatalist(box);
    const row = box.createDiv({ cls: "molbio-ti-toolbar" });
    if (!this.comparePath) this.comparePath = this.state.outsideChanges[0] ?? this.form.path ?? "";
    // The field takes its row's width, at least 320 px before the button wraps under it.
    const compareInput = this.textInput(row, "Stock note or ID", "compare-path", this.comparePath, value => { this.comparePath = value; }, { list: listId, placeholder: "Inventory/TUBE-001.md" });
    const populateStockPaths = () => this.populateSharedStockPathsDatalist();
    compareInput.addEventListener("focus", populateStockPaths);
    compareInput.addEventListener("pointerenter", populateStockPaths);
    compareInput.addEventListener("mousedown", populateStockPaths);
    compareInput.parentElement?.addClass("molbio-ti-grow");
    this.button(row, "Compare", "compare", () => void this.compare(), { disabled: view.canOperate || view.isAdmin ? false : "Only an operator or admin can compare." });

    const comparison = this.state.comparison;
    if (!comparison) {
      if (this.state.comparisonCleared) note(box, `${this.stockName(this.state.comparisonCleared)} changed, so its comparison was cleared. Compare again before resolving.`);
      if (this.resolveOutcome) banner(box, this.resolveOutcome.tone, this.resolveOutcome.title, this.resolveOutcome.body);
      this.renderResolutionDrafts(box, view);
      return;
    }
    const same = comparison.currentRevision !== null && comparison.currentRevision === comparison.expectedRevision;
    const previousPath = "previousPath" in comparison ? asText((comparison as { previousPath?: unknown }).previousPath) : null;
    const moved = same && !!previousPath;
    const card = box.createDiv({ cls: "molbio-ti-card", attr: { role: "group", "aria-label": "Comparison" } });
    const head = card.createDiv({ cls: "molbio-ti-path" });
    // A note the team record holds is titled by its stock's name; a new note or an evidence file keeps its path.
    head.createEl("h4", { text: comparison.expectedRevision !== null && !comparison.artifact ? this.stockName(comparison.path) : comparison.path });
    const stockList = comparison.artifact && [comparison.currentSource, comparison.expectedSource].some(source => canonicalInventoryStockList(comparison.path, source ?? "") !== null);
    if (comparison.artifact) pill(head, stockList ? "Stock list" : "Evidence file", "muted");
    pill(head, moved ? "Moved outside Team inventory" : same ? "Matches the team record" : comparison.currentRevision === null ? "Missing" : comparison.expectedRevision === null ? "Not in the team record yet" : "Changed outside Team inventory",
      moved ? "warn" : same ? "ok" : comparison.currentRevision === null ? "error" : "warn");
    const nowAmount = sourceAmount(comparison.currentSource);
    const recordedAmount = sourceAmount(comparison.expectedSource);
    const cols = card.createDiv({ cls: "molbio-ti-cols" });
    facts(cols.createDiv(), [["Note now", comparison.currentSource === null ? "Missing" : stockList ? "The current note" : show(nowAmount, "No amount")]]);
    facts(cols.createDiv(), [["Team record", comparison.expectedSource === null ? "None" : stockList ? "The last accepted version" : show(recordedAmount, "No amount")]]);
    idDetails(card, [["Note now", shortRevision(comparison.currentRevision)], ["Team record", shortRevision(comparison.expectedRevision)]]);
    if (previousPath) note(card, `Accepted at ${previousPath}; found at ${comparison.path}.`);
    if (comparison.matches.length > 1) {
      banner(card, "warn", "More than one note has this stock ID.", comparison.matches.join(" · "));
      // Not on the held note's own card, which reads "Nothing to resolve." when it matches the record.
      if (!same) note(card, "Delete the note that is the copy, then compare again.");
    }
    renderDiff(card, comparison.expectedSource, comparison.currentSource, { before: "The last accepted version", after: "The current note" });

    if (moved) note(card, "Keep the move to record this stock at its new path, or move the file back.");
    if (same && !moved) { note(card, "Nothing to resolve."); this.renderResolutionDrafts(box, view); return; }
    this.textArea(card, "Review reason", "resolve-reason", this.resolveReason, value => { this.resolveReason = value; },
      { placeholder: "Recount after a spill", desc: "Kept with the change in the team record." });
    const adminOnly = view.isAdmin ? false : "Only an admin can keep or restore a change made outside Team inventory.";
    const reason = () => this.resolveReason.trim() ? false : "Add a review reason.";
    const actions = card.createDiv({ cls: "molbio-ti-actions" });
    // One "Type a reason first." for the pair, after Restore; after Keep when Restore is off for its own reason.
    const restoreOff = adminOnly || (comparison.artifact && (!teamInventoryRestorableArtifact(comparison.path) || comparison.expectedSource === null) ? "Restore an evidence file through its own editor, then keep the result." : !comparison.expectedRevision ? "The team record has no version to restore." : false);
    if (!moved && (comparison.artifact || comparison.expectedRevision !== null)) this.button(actions, "Restore the recorded version", "resolve-revert", () => void this.resolve("revert"), {
      danger: true, gate: reason, reason: TYPE_REASON, disabled: restoreOff,
    });
    this.button(actions, moved ? "Keep the move" : !comparison.artifact && comparison.expectedRevision === null ? "Keep this stock" : nowAmount && nowAmount !== recordedAmount ? "Keep the new amount" : "Keep this change", "resolve-adopt", () => void this.resolve("adopt"), {
      cta: true, gate: reason, reason: moved || restoreOff ? TYPE_REASON : undefined, disabled: adminOnly || (comparison.matches.length > 1 ? "More than one note has this stock ID." : false) || (comparison.currentRevision === null && !canonicalInventoryStockList(comparison.path, comparison.expectedSource ?? "") ? "A missing note cannot be kept." : false),
    });
    if (!moved && !comparison.artifact && comparison.expectedRevision !== null) note(card, "Restoring never overwrites a newer recorded change. To go back to an older amount on purpose, send a correction instead.");
    if (this.resolveOutcome) banner(box, this.resolveOutcome.tone, this.resolveOutcome.title, this.resolveOutcome.body);
    this.renderResolutionDrafts(box, view);
  }

  private async compare(): Promise<void> {
    const target = this.comparePath.trim();
    if (!target) return;
    this.resolveOutcome = null;
    const result = await this.run("Compare stock", "compare", () => this.controller.compare(target));
    if (result.ok) {
      if (!this.fork.path) this.fork.path = result.value.path;
      this.render();
    }
  }

  private async resolve(action: "adopt" | "revert"): Promise<void> {
    const reason = this.resolveReason.trim();
    if (!reason || !this.view().isAdmin) return;
    const kept = this.state.comparison;
    let requestId: string;
    try { requestId = this.controller.createResolutionDraft(action, reason); }
    catch (error) { this.resolveOutcome = { tone: "error", title: "Not started", body: errorText(error) }; this.render(); return; }
    const result = await this.run("Keep or restore a change", `resolve-${action}`, () => this.controller.resolveDraft(requestId));
    if (!result.ok) {
      this.resolveOutcome = { tone: "warn", title: "This was refused, or we could not confirm it.", body: `${result.error} It is kept below; retry it, or compare again.` };
      this.render();
      return;
    }
    const record = result.value;
    const stock = this.stockName(pathOf(record.request.command));
    const amount = asText(planItems(record.plan).after.amount) ?? sourceAmount(action === "adopt" ? kept?.currentSource : kept?.expectedSource);
    this.resolveOutcome = record.status === "accepted"
      ? { tone: "ok", title: action === "adopt" ? `Kept ${amount ? `${keepUnit(amount)} for ` : "the change to "}${stock}.` : `Restored ${stock} to the recorded version${amount ? ` (${keepUnit(amount)})` : ""}.`,
        body: "Requests can be applied again." }
      : { tone: "warn", title: `${requestStatus(record.status).label}: nothing changed`, body: `${show(record.error, "No reason was given.").replace(/Existing inventory note .* has no YAML frontmatter; refusing lossy overwrite\./, "This stock note could not be read; refresh first.")} Compare again; your reason is kept.` };
    if (record.status === "accepted") this.resolveReason = "";
    this.sayBeside(this.resolveOutcome.title);
    await this.refreshQuietly();
  }

  private renderResolutionDrafts(parent: HTMLElement, view: View): void {
    const drafts = this.state.drafts.filter(draft => draft.state === "uncertain" && (draft.command.kind === "adopt" || draft.command.kind === "revert"));
    if (!drafts.length) return;
    const body = table(parent, "Unconfirmed resolutions", ["Change", "Stock", "Reason", "Request ID", ""]);
    for (const draft of drafts) {
      const row = body.createEl("tr");
      cell(row, describeCommand(draft.command));
      cell(row, pathOf(draft.command));
      cell(row, show(draft.command.reason));
      cell(row, draft.requestId, "molbio-ti-mono");
      this.button(row.createEl("td"), "Retry with the same ID", `resolve-retry:${draft.requestId}`, () => void this.retryDraft(draft.requestId), {
        disabled: view.isAdmin ? false : "Only an admin can resolve outside changes.",
      });
    }
  }

  /** A rare task's section in a closed disclosure whose summary is its title; open when it has something to act on. */
  private fold(panel: HTMLElement, title: string, desc: string, act: boolean): HTMLElement {
    const box = panel.createEl("details", { cls: "molbio-ti-evidence", attr: { "data-ti-key": `fold:${title}` } });
    box.open = act || this.folds.has(title);
    box.addEventListener("toggle", () => { if (box.open) this.folds.add(title); else this.folds.delete(title); });
    box.createEl("summary", { text: title });
    const body = box.createDiv({ cls: "molbio-ti-section" });
    note(body, desc, "molbio-ti-section-desc");
    return body;
  }

  private renderForks(panel: HTMLElement, view: View): void {
    const box = this.fold(panel, "Conflicting changes",
      "Inventory Health keeps conflicting changes that were both saved. Acknowledging records the changes, the current note and your reason. It neither adds their amounts nor erases them. A new conflicting change reopens review.",
      !!this.fork.reviewId || this.state.reviews.some(entry => entry.state !== "acknowledged"));
    const fork = this.fork;
    const listId = this.ensureSharedStockPathsDatalist(box);
    const forkInput = this.textInput(box, "Stock note", "fork-path", fork.path, value => { fork.path = value; }, { list: listId });
    const populateStockPaths = () => this.populateSharedStockPathsDatalist();
    forkInput.addEventListener("focus", populateStockPaths);
    forkInput.addEventListener("pointerenter", populateStockPaths);
    forkInput.addEventListener("mousedown", populateStockPaths);
    // Operation IDs are copied from Inventory Health; a person reaches them under Details.
    const ops = box.createEl("details", { cls: "molbio-ti-evidence", attr: { "data-ti-key": "fork-ops-details" } });
    ops.open = this.forkOpsOpen || !!fork.operationIds.trim();
    ops.addEventListener("toggle", () => { this.forkOpsOpen = ops.open; });
    ops.createEl("summary", { text: "Details" });
    this.textArea(ops, "Operation IDs", "fork-ops", fork.operationIds, value => { fork.operationIds = value; },
      { mono: true, rows: 3, desc: "Copy each conflicting change's operation ID exactly as Inventory Health shows it, one per line." });
    const forkRevision = () => {
      const comparison = this.state.comparison;
      return comparison && !comparison.artifact && comparison.path === fork.path.trim() ? comparison.currentRevision : null;
    };
    const revision = forkRevision();
    note(box, revision ? "Uses the note as compared above." : "Compare this stock note above first; the acknowledgement records the note as it is now.");
    this.textArea(box, "Acknowledgement reason", "fork-reason", fork.reason, value => { fork.reason = value; }, { placeholder: "Both uses happened; a recount matches the current note" });
    const corrections = this.wellFormed(this.state.accepted).filter(record => pathOf(record.request.command) === fork.path.trim());
    this.field(box, "Correction request (optional)", row => {
      const select = row.createEl("select", { attr: { "data-ti-key": "fork-correction" } });
      select.createEl("option", { text: "None" }).value = "";
      // The action and the time it was accepted (the list is for one stock); the ID stays the value only.
      for (const record of corrections) select.createEl("option", { text: `${describeCommand(record.request.command, record.request.requestId)} · ${formatTime(record.receipt?.acceptedAt)}` }).value = record.request.requestId;
      select.value = fork.correctionRequestId;
      select.addEventListener("change", () => { fork.correctionRequestId = select.value; });
      return select;
    }, "An accepted request for this stock that corrects the combined result.");
    if(fork.reviewId){
      for(const input of Array.from(box.querySelectorAll<HTMLInputElement|HTMLTextAreaElement|HTMLSelectElement>("input,textarea,select")))input.disabled=true;
      this.button(box,"Start another acknowledgement","fork-new",()=>{this.fork=emptyFork();this.render();});
    }
    if (fork.reviewId) { note(box, "Retrying sends the same acknowledgement, so it is recorded once."); idDetails(box, [["Review ID", fork.reviewId]]); }
    const actions = box.createDiv({ cls: "molbio-ti-actions" });
    this.button(actions, "Acknowledge these changes", "fork-submit", () => void this.acknowledgeFork(), {
      cta: true,
      disabled: !view.canOperate ? "Only an operator or admin on a working team hub can acknowledge conflicting changes." : false,
      gate: () => {
        const ids = new Set(fork.operationIds.split(/\s+/).map(id => id.trim()).filter(Boolean));
        return ids.size < 2 ? "Enter at least two distinct operation IDs." : !forkRevision() ? "Compare this stock note first." : !fork.reason.trim() ? "Add a reason." : false;
      },
    });
    if (this.forkOutcome) banner(box, this.forkOutcome.tone, this.forkOutcome.title, this.forkOutcome.body);

    for(const review of this.state.reviews.filter(entry=>entry.state!=="acknowledged")) {
      const card=box.createDiv({cls:"molbio-ti-card"});
      card.createEl("h4",{text:"Saved acknowledgement awaiting confirmation"});
      facts(card,[["Review ID",review.requestId],["Stock",review.input.path],["Operations",review.input.operationIds.join(", ")],["Reason",review.input.reason],["Revision",shortRevision(review.input.reviewedRevision)]]);
      this.button(card,"Retry this saved review",`fork-retry:${review.requestId}`,()=>void this.run("Retry saved acknowledgement",`fork-retry:${review.requestId}`,()=>this.controller.acknowledgeForkReview(review.requestId)),{disabled:view.canOperate?false:"Only an operator or admin can acknowledge operations."});
    }
    const reviews = this.state.forkResolutions;
    if (!reviews.length) return;
    const body = table(box, "Recorded acknowledgements", ["Stock", "Operations", "Revision", "Reviewed by", "When", "Reason", "Correction"]);
    for (const review of [...reviews].sort((a, b) => b.reviewedAt.localeCompare(a.reviewedAt))) {
      const row = body.createEl("tr");
      cell(row, review.path);
      cell(row, review.operationIds.join(", "), "molbio-ti-mono");
      cell(row, shortRevision(review.reviewedRevision), "molbio-ti-mono");
      cell(row, this.whoInCell(review.principal));
      cell(row, formatTime(review.reviewedAt));
      cell(row, show(review.reason));
      cell(row, show(review.correctionRequestId));
    }
  }

  private async acknowledgeFork(): Promise<void> {
    const fork = this.fork;
    const comparison = this.state.comparison;
    const path = fork.path.trim();
    const revision = comparison && !comparison.artifact && comparison.path === path ? comparison.currentRevision : null;
    const operationIds = [...new Set(fork.operationIds.split(/\s+/).map(id => id.trim()).filter(Boolean))];
    if (!revision || operationIds.length < 2 || !fork.reason.trim() || !this.view().canOperate) return;
    const input = { path, operationIds, reviewedRevision: revision, reason: fork.reason.trim(),
      ...(fork.correctionRequestId ? { correctionRequestId: fork.correctionRequestId } : {}) };
    fork.reviewId ??= this.state.reviews.find(review=>review.state!=="acknowledged" && JSON.stringify(review.input)===JSON.stringify(input))?.requestId ?? this.controller.createForkReview(input);
    const reviewId=fork.reviewId;
    const result = await this.run("Acknowledge reviewed operations", "fork-submit", () => this.controller.acknowledgeForkReview(reviewId));
    if (!result.ok) {
      this.forkOutcome = { tone: "warn", title: "Not recorded", body: `${result.error} Your entries and review ID are kept. Compare again if the note changed.` };
      this.render();
      return;
    }
    this.forkOutcome = { tone: "ok", title: "Acknowledgement recorded.", body: `${operationIds.length} conflicting changes acknowledged. Their history is kept.` };
    this.fork = emptyFork();
    this.sayBeside(this.forkOutcome.title);
  }

  private renderRecovery(panel: HTMLElement, view: View): void {
    const box = this.fold(panel, "Recovery", "Use these after a stopped process or damaged local records. They never apply a change twice.",
      view.hubStopped || !!view.problem || this.state.pending.some(record => record.executing));
    const actions = box.createDiv({ cls: "molbio-ti-actions" });
    if (view.hubStopped || view.problem) {
      // After a plugin reload only quitting Obsidian frees the hub: the button stays in its place, unavailable.
      this.button(actions, "Reconnect the team hub", "reconnect-review", () => void this.reconnect(), {
        disabled: HUB_RELOADED.test(view.problem ?? "") ? "Quit and reopen Obsidian to start the team hub again."
          : view.isAdmin ? false : "Only an admin can reconnect the team hub.",
      });
    }
    this.button(actions, "Recover interrupted requests", "recover-review", () => void this.recover(), { disabled: view.canOperate ? false : "Only an operator or admin on a working team hub can recover requests." });
    this.button(actions, "Review local records", "persistence-review", () => void this.run("Review local recovery", "persistence-review", () => this.controller.reviewPersistence()), {
      disabled: view.isAdmin ? false : "Only an admin can review local records.",
    });
    // After a plugin reload the note says what the banner says.
    if (view.hubStopped || view.problem) note(box, `${HUB_RELOADED.test(view.problem ?? "") ? "After a plugin reload, quit and reopen Obsidian to start the team hub again." : "Reconnecting takes over only when the team hub on this computer has stopped."} Recover interrupted requests afterwards.`);

    const review = this.state.persistence;
    if (!review && this.repaired) note(box, REPAIRED);
    if (review) {
      const card = box.createDiv({ cls: "molbio-ti-card", attr: { role: "group", "aria-label": "Local record review" } });
      // What is wrong, and the repair's own sentence when it would refuse.
      card.createEl("h4", { text: review.refusal ?? (review.incompleteTail ? "The team record ends with an incomplete entry." : review.past ? "The team record has one entry past this computer's last save." : "The team record is complete.") });
      facts(card, [["Entries", String(asCount(review.events))], ["Incomplete last entry", review.incompleteTail ? "Yes" : "No"], ["Entries not yet saved", review.past == null ? "Unknown" : String(review.past)]]);
      idDetails(card, [["Team record revision", shortRevision(review.ledgerRevision)], ["Head", show(review.head, "none")]]);
      evidence(card, "Review data", review);
      if (!review.refusal && (review.incompleteTail || review.past)) {
        this.choice(card, "I reviewed these exact records. Repair fixes only how they are saved and repeats no stock change.", "persistence-confirm",
          this.persistenceConfirmed, checked => { this.persistenceConfirmed = checked; this.render(); });
        const repair = card.createDiv({ cls: "molbio-ti-actions" });
        this.button(repair, "Repair reviewed records", "persistence-repair", () => void this.repairPersistence(), {
          danger: true, disabled: !view.isAdmin ? "Only an admin can repair local records." : !this.persistenceConfirmed ? "Confirm that you reviewed these records." : false,
        });
      }
    }
    this.renderEvidenceRepair(box, view);
  }

  private async restoreMarker(): Promise<void> {
    const restore = this.controller.restoreMarker;
    if (!restore) return;
    const result = await this.run("Put the team file back", "refresh", () => restore.call(this.controller));
    if (!result.ok) return;
    await this.refreshQuietly();
    this.say(result.value.message);
  }

  private async removeStaleMarker(): Promise<void> {
    const remove = this.controller.removeStaleMarker;
    if (!remove) return;
    const result = await this.run("Remove the old team file", "remove-stale-marker", () => remove.call(this.controller));
    if (result.ok) await this.refreshQuietly();
  }

  private async rebindAsHub(): Promise<void> {
    const rebind = this.controller.rebindAsHub;
    if (!rebind) return;
    this.rebindAsk = false;
    const result = await this.run("Reconnect as the team hub", "refresh", () => rebind.call(this.controller));
    if (!result.ok) return;
    await this.refreshQuietly();
    this.say(result.value.message);
  }

  private async reconnect(): Promise<void> {
    const result = await this.run("Reconnect the team hub", "refresh", () => this.controller.reconnectAuthority());
    if (!result.ok) return;
    await this.refreshQuietly();
    // A running hub is left alone: the runtime's own sentence ("Nothing to recover: …") is what the person needs.
    if (result.value && result.value.recovered === false && result.value.message) { this.say(result.value.message); return; }
    const view = this.view();
    const pending = this.wellFormed(this.state.pending);
    const interrupted = pending.filter(record => record.executing).length;
    const history = this.wellFormed(this.state.history).length;
    this.say(!view.canSubmit ? "Reconnected, but the team hub still can't accept requests. Check the message above."
      : `Reconnected. This computer is the team hub again: ${pending.length} request${pending.length === 1 ? "" : "s"} waiting, ${history} in History.`
        + (interrupted ? ` ${interrupted === 1 ? "One request was" : `${interrupted} requests were`} interrupted; recover before applying more.` : ""));
  }

  private async repairPersistence(): Promise<void> {
    if (!this.persistenceConfirmed || !this.view().isAdmin) return;
    const result = await this.run("Repair reviewed local recovery", "persistence-repair", () => this.controller.repairPersistence());
    // The line takes the card's place in Recovery, where the person is looking.
    if (result.ok) { this.persistenceConfirmed = false; this.repaired = true; this.sayBeside(REPAIRED); await this.refreshQuietly(); }
  }

  private renderEvidenceRepair(parent: HTMLElement, view: View): void {
    const details = parent.createEl("details", { cls: "molbio-ti-evidence" });
    if (this.state.evidence || this.evidenceRevision) details.open = true;
    details.createEl("summary", { text: "Backup evidence repair (advanced)" });
    const body = details.createDiv({ cls: "molbio-ti-section" });
    note(body, "Use this only when recovery reports damaged backup evidence for a specific revision. Paste the exact note text from your own backup; it is accepted only if its revision matches.");
    this.textInput(body, "Evidence revision", "evidence-revision", this.evidenceRevision, value => { this.evidenceRevision = value.trim(); }, { mono: true, placeholder: "sha256:…" });
    const actions = body.createDiv({ cls: "molbio-ti-actions" });
    this.button(actions, "Review evidence", "evidence-review", () => void this.reviewEvidence(), {
      disabled: !view.isAdmin ? "Only an admin can review evidence." : false, gate: () => isRevision(this.evidenceRevision) ? false : "Enter a full sha256 revision.",
    });
    const evidenceReview = this.state.evidence;
    if (!evidenceReview) return;
    facts(body, [["Requested", shortRevision(evidenceReview.revision)], ["Stored text hashes to", shortRevision(evidenceReview.actualRevision)], ["Valid", evidenceReview.valid ? "Yes" : "No"]]);
    if (evidenceReview.valid) { note(body, "The stored evidence is intact. No repair is needed."); return; }
    this.textArea(body, "Exact original note text", "evidence-source", this.evidenceSource, value => {
      this.evidenceSource = value;
      this.evidenceSourceRevision = null;
      void revisionOf(value).then(revision => { if (this.evidenceSource === value) { this.evidenceSourceRevision = revision; this.render(); } });
    }, { mono: true, rows: 6 });
    const matches = this.evidenceSourceRevision === evidenceReview.revision;
    note(body, !this.evidenceSource ? "Paste the text to check its revision."
      : this.evidenceSourceRevision === null ? "Checking the pasted text…"
        : matches ? "The pasted text matches the requested revision." : `The pasted text hashes to ${shortRevision(this.evidenceSourceRevision)}, not the requested revision.`);
    const repair = body.createDiv({ cls: "molbio-ti-actions" });
    this.button(repair, "Repair evidence from this text", "evidence-repair", () => void this.repairEvidence(), {
      danger: true, disabled: !view.isAdmin ? "Only an admin can repair evidence." : !matches ? "The pasted text must match the requested revision." : false,
    });
  }

  private async reviewEvidence(): Promise<void> {
    if (!isRevision(this.evidenceRevision)) return;
    const revision = this.evidenceRevision;
    this.evidenceSource = "";
    this.evidenceSourceRevision = null;
    await this.run("Review backup evidence", "evidence-review", () => this.controller.reviewEvidence(revision));
  }

  private async repairEvidence(): Promise<void> {
    const source = this.evidenceSource;
    if (this.evidenceSourceRevision !== this.state.evidence?.revision) return;
    const result = await this.run("Repair reviewed backup evidence", "evidence-repair", () => this.controller.repairEvidence(source));
    if (result.ok) { this.evidenceSource = ""; this.evidenceSourceRevision = null; this.evidenceRevision = ""; this.say("Backup evidence repaired."); }
  }

  // ── Notion tab ────────────────────────────────────────────────────────

  private async loadNotionStatus(quiet = false): Promise<void> {
    const result = await this.hostRun("Check Notion connection", "notion-status", () => this.host.notion("status"), { quiet });
    if (result.ok) { this.notion.status = parseNotionStatus(result.value); this.notion.statusError = null; }
    else if (!result.error.startsWith("Wait for")) {
      this.notion.status = null; this.notion.statusError = result.error;
      // An unexpected error shows as one plain sentence in the status box too; the raw text is under Details.
      const line = notionStatusLine(result.error);
      if (line !== result.error && this.hostError?.action === "Check Notion connection") this.hostError = { action: "Check Notion connection", message: line, plain: true };
    }
    this.render();
  }

  private renderNotion(panel: HTMLElement, view: View): void {
    if (view.mode === "single" || view.mode === "unknown") { note(panel, "Notion carries team requests once team inventory is on."); return; }
    if (!this.notion.status && !this.notion.statusError && !this.notionStatusQueued) {
      // Never start a host action from inside render; load after this frame is built.
      this.notionStatusQueued = true;
      window.setTimeout(() => {
        this.notionStatusQueued = false;
        if (this.showing && this.tab === "notion" && !this.busy()) void this.loadNotionStatus(true);
      }, 0);
    }
    // Nothing connected: say what Notion gives the team and who sets it up, then only the setup controls.
    const status = this.notion.status;
    if (!status && this.notion.statusError || status && !status.connectionId && status.mode !== "agent-host") {
      const intro = section(panel, "Notion for your team");
      note(intro, "Teammates send use and restock requests from a shared Notion page.");
      note(intro, view.mode === "follower" ? "The team hub sets up the page first. Then you connect here." : "An admin on the team hub sets it up once, here.");
      this.renderNotionConnection(panel, view);
      return;
    }
    this.renderNotionConnection(panel, view);
    if (view.mode === "follower") {
      this.renderNotionOutbox(panel, view);
      return;
    }
    if (view.mode !== "authority") return;
    this.renderIntake(panel, view);
    if(this.providerReason()){
      const publish=section(panel,"Publish accepted stock through your agent","Your agent shows what it would write to Notion. Review it before it writes. A write with an unknown result stays held for a check.");
      this.button(publish,"Copy accepted-stock publication task","publish-agent",()=>{try{void this.copyAgentTask("Publish accepted stock to Notion",buildTeamInventoryHostPublicationTask(this.agentContext()));}catch(error){this.hostError={action:"Prepare publication task",message:errorText(error)};this.render();}},{disabled:view.canOperate?false:"Only an operator or admin on a working team hub can publish."});
      note(publish,"Bringing status changes back from Notion needs a direct Notion integration. Amounts change only through reviewed team requests.");
      return;
    }
    this.renderPublish(panel, view);
    this.renderPullback(panel, view);
    this.renderNotionOutbox(panel, view);
  }

  /** The Notion set-up route for this computer, in order: each step's name and whether the status shows it done. */
  private notionSteps(view: View): Array<[string, boolean]> {
    const status = this.notion.status;
    const connected = this.notionConnected() && status?.mode !== "reconnect-needed";
    const bound = !!view.queueId && status?.requestSource === view.queueId;
    if (view.mode === "follower") return [["Connect through your Notion agent", connected], ["Send requests to the team's queue", bound]];
    if (view.mode !== "authority") return [["Connect through your Notion agent", connected]];
    const mapped = !!status && !status.setupPending && Object.keys(status.mappings).length > 0;
    return [["Connect through your Notion agent", connected], ["Create or check databases", mapped], ["Make it the team's request queue", bound]];
  }

  private renderNotionConnection(panel: HTMLElement, view: View): void {
    const box = section(panel, "Connection");
    const status = this.notion.status;
    const steps = this.notionSteps(view);
    // One line says whether Notion is connected and what to do next; Check status sits at its end.
    const renew = status?.mode === "reconnect-needed", connected = steps[0][1], next = steps.findIndex(([, done]) => !done);
    const tools = box.createDiv({ cls: "molbio-ti-toolbar molbio-no-state" });
    // While the team hub can't accept requests, Notion's "Connected" is a plain fact, not a green verdict under the red banner.
    const held = view.hubStopped && connected && !renew;
    pill(tools, !status && !this.notion.statusError ? "Checking" : renew ? "Needs renewing" : connected ? "Connected" : "Not connected", renew ? "warn" : connected && !held ? "ok" : "muted");
    // A member whose hub has not chosen a request queue cannot start step 1 yet: say what it waits for.
    const waiting = view.mode === "follower" && !view.queueId;
    const step = next < 0 ? "" : `step ${next + 1}, ${steps[next][0].replace(/^./, c => c.toLowerCase())}.`;
    tools.createSpan({ cls: "molbio-no-next", text: waiting ? "Waiting for the team hub to choose a request queue." : renew ? "Next: renew it with step 1."
      : held ? (next < 0 ? "Set-up is done. Requests wait for the team hub above." : `Next: ${step} Requests wait for the team hub above.`)
      : next < 0 ? "Set-up is done." : `Next: ${step}` });
    this.button(tools, "Check status", "notion-status", () => void this.loadNotionStatus());
    if (!status && this.notion.statusError) note(box, notionStatusLine(this.notion.statusError));
    note(box, "Connect only your team's workspace and page. Amounts stay in the team record.");
    // Set-up is a numbered route, one button per step; a finished step reads Done.
    const list = box.createEl("ol", { cls: "molbio-no-steps", attr: { "aria-label": "Set-up steps" } });
    const item = (index: number): HTMLElement => {
      const li = list.createEl("li", { cls: steps[index][1] ? "is-done" : "" });
      li.createSpan({ cls: "molbio-no-step-label", text: steps[index][0] });
      if (steps[index][1]) pill(li, "Done", "ok");
      return li;
    };
    const first = item(0);
    this.button(first,"Copy connection or setup task","notion-agent-connect",()=>void this.copyConnectionTask(),{disabled:view.mode==="follower"&&!view.queueId?"The team hub must choose a request queue first.":false});
    // The connection's, workspace's, parent page's and queues' IDs are for the agent; a person reaches them under Details.
    const parentIds = first.createEl("details", { cls: "molbio-ti-evidence", attr: { "data-ti-key": "agent-parent-details" } });
    parentIds.open = !!this.notion.parentPageId;
    parentIds.createEl("summary", { text: "Details" });
    note(parentIds, status?.mode==="agent-host"?"Reads and writes go through your Notion agent, not this app.":status?.mode==="reconnect-needed"?"Renew the connection before your agent's next action.":"Your agent uses your own Notion connection. No token needed.");
    if (this.notion.statusError && notionStatusLine(this.notion.statusError) !== this.notion.statusError) note(parentIds, `The status check said: ${this.notion.statusError}`);
    const ids: Array<[string, string]> = [["Connection ID", status?.connectionId ?? ""], ["Workspace ID", status?.workspaceId ?? ""], ["Parent page ID", status?.parentPageId ?? ""],
      ["Request queue ID on this computer", status?.requestSource ?? ""], ["Team request queue ID", view.queueId ?? ""]];
    if (ids.some(([, id]) => id)) facts(parentIds, ids.filter(([, id]) => id));
    this.textInput(parentIds,"Parent page ID for team hub setup","agent-parent",this.notion.parentPageId,value=>{this.notion.parentPageId=value.trim();},{mono:true,desc:"Optional when renewing. Your agent asks for it at first setup."});
    const second = steps.length > 1 ? item(1) : first;
    if (view.mode === "follower") {
      this.button(second, "Bind to the team's request queue", "notion-bind", () => void this.bindFollowerQueue(view), {
        cta: true, disabled: !view.queueId ? "The team hub has not set up a request queue yet." : !status?.connectionId ? "Connect Notion first." : status.requestSource === view.queueId ? "Already bound." : false,
      });
    }
    // The add-on refuses setup while its interrupted flag is set, so the setup button is gone then; the mappings form finishes it.
    const interrupted = status?.setupPending === true;
    const operator = view.canOperate ? false : "Only an operator or admin on a working team hub can set up Notion.";
    if (view.mode === "authority") {
      if (interrupted) note(second, "Setup was interrupted. Open the mappings form and check each database.");
      else this.button(second, "Create or check databases", "notion-setup", () => void this.notionSetup(), { disabled: operator || this.providerReason() || (!status?.connectionId ? "Connect Notion first." : false) });
      const source = status?.requestSource ?? null;
      this.button(item(2), "Use this request source as the team queue", "notion-queue", () => void this.setTeamQueue(source!), {
        disabled: !view.isAdmin ? "Only an admin chooses the team queue." : !source ? "Create or check databases first." : source === view.queueId ? "This is already the team queue." : false,
      });
    }
    if (status) {
      facts(box, [
        // Names and states here; the IDs are under step 1's Details. No Connection row, since the badge at
        // the top of the box says it, and no "Published rows 0".
        ["Workspace", status.workspaceName ?? (status.workspaceId ? "Recorded" : "Not recorded")],
        ["Parent page", status.parentPageId ? "Chosen" : "Not chosen yet"],
        ["Databases", status.setupPending ? "Setup interrupted" : Object.keys(status.mappings).length ? `${Object.keys(status.mappings).length} mapped` : "Not set up"],
        ["Request queue on this computer", !status.requestSource ? "None" : status.requestSource === view.queueId ? "The team queue" : "Set up"],
        ["Team request queue", view.queueId ? "Chosen" : "Not set up by the team hub"],
        ...(view.mode === "authority" && status.published > 0 ? [["Published rows", String(status.published)] as [string, string]] : []),
      ]);
    }
    // The two "(advanced)" folds read alike, small and muted, as the Details folds do.
    const direct=box.createEl("details",{cls:"molbio-ti-evidence"});
    direct.createEl("summary",{text:"Connect a Notion integration for direct actions (advanced)"});
    const form = direct.createDiv({ cls: "molbio-ti-card", attr: { role: "group", "aria-label": "Connect Notion" } });
    form.createEl("h4", { text: status?.connectionId ? "Reconnect" : "Connect" });
    this.tokenInput = this.field(form, "Notion integration token", row => {
      const input = row.createEl("input", { attr: { type: "password", autocomplete: "off", spellcheck: "false", "data-ti-key": "notion-token" } });
      input.placeholder = status?.connectionId ? "Leave empty to keep the stored token" : "secret_…";
      return input;
    }, "Stored in Obsidian secure storage for this vault, never in notes. The field clears after each attempt.");
    this.textInput(form, "Parent page ID", "notion-parent", this.notion.parentPageId, value => { this.notion.parentPageId = value.trim(); }, { mono: true });
    const advanced = form.createEl("details", { cls: "molbio-ti-evidence" });
    advanced.createEl("summary", { text: "Expected identity (optional)" });
    this.textInput(advanced, "Expected connection ID", "notion-connection", this.notion.connectionId, value => { this.notion.connectionId = value.trim(); }, { mono: true });
    this.textInput(advanced, "Expected workspace ID", "notion-workspace", this.notion.workspaceId, value => { this.notion.workspaceId = value.trim(); }, { mono: true });
    const connect = form.createDiv({ cls: "molbio-ti-actions" });
    this.button(connect, "Connect", "notion-connect", () => void this.connectNotion(), { cta: true, gate: () => this.notion.parentPageId || view.mode==="follower" ? false : "Enter the parent page ID." });

    if (view.mode === "follower") {
      note(box, "Members connect only to the team hub's queue. They cannot create, change or publish databases.");
      return;
    }
    if (view.mode !== "authority") return;
    const reconcile = box.createEl("details", { cls: "molbio-ti-evidence" });
    reconcile.createEl("summary", { text: "Map existing databases after an interrupted setup (advanced)" });
    this.textArea(reconcile, "Reviewed mappings", "notion-reconcile", this.notion.reconcile, value => { this.notion.reconcile = value; },
      { mono: true, rows: 3, desc: "One per line: schema name = data source ID, for example inventory-requests = 0000…" });
    const reconcileActions = reconcile.createDiv({ cls: "molbio-ti-actions" });
    this.button(reconcileActions, "Map reviewed databases", "notion-reconcile-apply", () => void this.reconcileSetup(), {
      disabled: operator || this.providerReason(), gate: () => this.parseMappings() ? false : "Enter each mapping as name = ID.",
    });
  }

  private parseMappings(): Record<string, string> | null {
    const lines = this.notion.reconcile.split("\n").map(line => line.trim()).filter(Boolean);
    if (!lines.length) return null;
    const mappings: Record<string, string> = {};
    for (const line of lines) {
      const match = line.match(/^([a-z0-9-]+)\s*=\s*([0-9a-f-]{32,36})$/i);
      if (!match) return null;
      mappings[match[1]] = match[2].toLowerCase();
    }
    return mappings;
  }

  private async connectNotion(): Promise<void> {
    if (!this.notion.parentPageId && this.view().mode!=="follower") return;
    const token = this.tokenInput?.value.trim() ?? "";
    if (this.tokenInput) this.tokenInput.value = "";
    const input: Record<string, unknown> = this.notion.parentPageId?{parentPageId:this.notion.parentPageId}:{};
    if (token) input.token = token;
    if (this.notion.connectionId) input.expectedConnectionId = this.notion.connectionId;
    if (this.notion.workspaceId) input.expectedWorkspaceId = this.notion.workspaceId;
    const result = await this.hostRun("Connect Notion", "notion-connect", () => this.host.notion("connect", input));
    if (result.ok) { this.say("Notion connected."); await this.loadNotionStatus(true); }
  }

  private async bindFollowerQueue(view: View): Promise<void> {
    if (!view.queueId) return;
    const result = await this.hostRun("Bind team queue", "notion-bind", () => this.host.notion("configure-queue", { dataSourceId: view.queueId }));
    if (result.ok) { this.say("This computer now sends requests to the team queue."); await this.loadNotionStatus(true); }
  }

  private async notionSetup(): Promise<void> {
    const result = await this.hostRun("Set up Notion databases", "notion-setup", () => this.host.notion("setup"));
    if (result.ok) { this.say("Notion databases checked."); await this.loadNotionStatus(true); }
  }

  private async setTeamQueue(source: string): Promise<void> {
    if (!this.view().isAdmin) return;
    const result = await this.hostRun("Choose team queue", "notion-queue", () => this.host.setNotionQueue(`collection://${source}`));
    if (result.ok) { this.say("Team request queue set up. Members can now connect to it."); await this.refreshQuietly(); }
  }

  private async reconcileSetup(): Promise<void> {
    const mappings = this.parseMappings();
    if (!mappings) return;
    const result = await this.hostRun("Map reviewed databases", "notion-reconcile-apply", () => this.host.notion("reconcile-setup", { mappings }));
    if (result.ok) { this.notion.reconcile = ""; this.say("Reviewed databases mapped."); await this.loadNotionStatus(true); }
  }

  private renderIntake(panel: HTMLElement, view: View): void {
    const box = section(panel, "Request intake",
      "Preview the Notion queue before taking requests in. Each sender is the row's Notion creator, never typed text.");
    if(this.notion.statusError)note(box,notionStatusLine(this.notion.statusError));
    if(this.notion.intakeRefusal)note(box,this.notion.intakeRefusal);
    const operator = view.canOperate ? false : "Only an operator or admin on a working team hub can take in requests.";
    const tools = box.createDiv({ cls: "molbio-ti-actions" });
    this.button(tools,"Copy task to stage requests for review","intake-agent",()=>void this.copyIntakeTask(),{disabled:operator || (!view.queueId?"Choose the team request queue first.":false)});
    if(this.providerReason()){
      note(box,"Your agent stages waiting Notion rows. Preview and apply them under Requests.");
      const ack=box.createEl("details");ack.createEl("summary",{text:"Acknowledge an accepted request in Notion"});
      this.textInput(ack,"Original Notion Request ID","ack-request-id",this.acknowledgementRequestId,value=>{this.acknowledgementRequestId=value;});
      this.textInput(ack,"Notion page ID","ack-page-id",this.acknowledgementPageId,value=>{this.acknowledgementPageId=value;});
      this.button(ack,"Copy acknowledgement task","ack-agent",()=>void this.copyAcknowledgementTask(),{disabled:operator});
      note(ack,"The agent marks this page Done only if the change is recorded. It does not repeat the stock change.");
      return;
    }
    this.button(tools, "Load queue", "queue-browse", () => void this.browseQueue(), { disabled: this.notion.status?.requestSource ? false : "Create or check databases first." });
    this.button(tools, "Preview intake", "intake-preview", () => void this.previewIntake(), { disabled: operator });
    this.button(tools, "Accept previewed requests", "intake-apply", () => void this.applyIntake(), {
      cta: true, disabled: operator || (!this.notion.intake || !this.notion.intakeReview ? "Preview intake first." : !this.notion.intake.some(row => row.status === "preview" || row.status === "accepted") ? "No previewed rows are ready." : false),
    });
    this.renderBrowse(box, new Set());
    if (this.notion.intake) this.renderIntakeRows(box, "Intake preview", this.notion.intake, null);
    const applied = this.notion.intakeApplied;
    if (applied) this.renderIntakeRows(box, "Intake results", applied, this.intakePreviewed);
  }
  /** The request IDs of the preview an Accept applied; the preview itself is cleared after the Accept. */
  private intakePreviewed: Set<string> | null = null;

  /** Rows already Done in Notion before this preview or Accept need nothing more: both tables leave them out and count them. */
  private renderIntakeRows(parent: HTMLElement, caption: string, all: IntakeRowView[], previewed: Set<string> | null): void {
    const rows = shownIntake(all), done = all.length - rows.length;
    if (!rows.length) note(parent, "No queue rows are waiting.", "molbio-ti-empty");
    else {
      parent.createEl("h4", { cls: "molbio-ti-section-title", text: caption });
      const body = table(parent, caption, ["Status", "Request ID", "Change", "Notion row", "Details"]);
      for (const row of rows.slice(0, ROW_LIMIT)) {
        const tr = body.createEl("tr");
        const tone: Tone = row.status === "accepted" ? "ok" : row.status === "preview" ? "info" : row.status === "skipped" ? "muted" : "warn";
        const label = row.status === "preview" ? "Ready" : row.status === "review" ? "Needs review" : row.status === "skipped" ? "Already handled" : requestStatus(row.status).label === "Unknown" ? row.status : requestStatus(row.status).label;
        pill(tr.createEl("td"), label, tone);
        cell(tr, row.idLabel === "Request ID" ? row.requestId : "—", "molbio-ti-mono");
        // What the row asks and for which stock: the Item ID when the hub does not know the stock. Set as text.
        cell(tr, row.path === null ? row.change : `${row.change} · ${row.itemId && !this.stock(row.path) ? row.itemId : this.stockName(row.path)}`);
        cell(tr, notionRowText(row), "molbio-ti-notion-row");
        const details = [row.error, previewed && !previewed.has(row.requestId) ? "Not in your preview" : null].filter((value): value is string => !!value);
        // IDs go under Details, as in the drafts table: the request, the Notion creator and the confirmation.
        const td = cell(tr, details.join(" · "));
        idDetails(td, [[row.idLabel, row.requestId], ["Notion creator", show(row.creatorId)], ...(row.receipt ? [["Confirmation", row.receipt] as [string, string]] : [])]);
      }
    }
    if (done) note(parent, `${done} row${done === 1 ? " already done is" : "s already done are"} not shown.`);
  }

  private async previewIntake(): Promise<void> {
    this.notion.intakeApplied = null; this.notion.intake=null; this.notion.intakeReview=null; this.notion.intakeRefusal = null;
    const result = await this.hostRun("Preview intake", "intake-preview", () => this.host.notion("sync-requests", { apply: false }));
    if (result.ok) {
      const review=asRecord(asRecord(result.value).review);
      if(review.version!==1 || !asText(review.token)){this.notion.statusError="The intake response has no review confirmation. Refresh the connection before applying requests.";this.render();return;}
      this.notion.intakeReview=review; this.notion.intake = parseIntake(result.value);
      const shown = Math.min(shownIntake(this.notion.intake).length, ROW_LIMIT); this.say(`Intake preview: ${shown} row${shown === 1 ? "" : "s"}.`);
    }
  }

  private async applyIntake(): Promise<void> {
    if (!this.view().canOperate || !this.notion.intake || !this.notion.intakeReview) return;
    const expectedReview=this.notion.intakeReview, previewed = new Set(this.notion.intake.map(row => row.requestId));
    const result = await this.hostRun("Accept previewed requests", "intake-apply", () => this.host.notion("sync-requests", { apply: true, expectedReview }));
    if (!result.ok) {this.notion.intake=null;this.notion.intakeReview=null;this.render();return;}
    this.intakePreviewed = previewed; this.notion.intakeApplied = parseIntake(result.value);
    this.notion.intakeRefusal = asText(asRecord(result.value).error) || null;
    const accepted = this.notion.intakeApplied.filter(row => row.status === "accepted").length;
    this.say(`${accepted} request${accepted === 1 ? "" : "s"} accepted. Rows needing review are listed.`);
    this.notion.intake = null;this.notion.intakeReview=null;
    await this.refreshQuietly();
  }

  private renderPublish(panel: HTMLElement, view: View): void {
    const box = section(panel, "Publish accepted stock",
      "Publishing writes recorded stock to Notion. Each publish updates the rows already in Notion instead of adding new copies.");
    const operator = view.canOperate ? false : "Only an operator or admin on a working team hub can publish.";
    const preview = this.notion.publish;
    const tools = box.createDiv({ cls: "molbio-ti-actions" });
    this.button(tools, "Preview publication", "publish-preview", () => void this.previewPublish(), { disabled: operator });
    this.button(tools, "Publish this preview", "publish-apply", () => void this.publish(), {
      cta: true, disabled: operator || (!preview ? "Preview publication first." : this.notion.publishRefused === preview.runId ? "The source changed; preview again." : false),
    });
    if (this.notion.publishResult) note(box, this.notion.publishResult);
    this.renderMissingPage(box, view);
    const refresh = this.notion.status?.runs.filter(run => run.needsRefresh) ?? [];
    if (refresh.length) banner(box, "warn", "A previous run needs a new preview.", `${refresh.length} run${refresh.length === 1 ? "" : "s"} saw the source change while writing.`);
    if (!preview) return;
    if (this.notion.publishRefused === preview.runId) banner(box, "warn", "Publishing stopped.", "Accepted stock changed after this preview. Preview again before publishing.");
    const card = box.createDiv({ cls: "molbio-ti-review", attr: { role: "group", "aria-label": "Publication preview" } });
    card.createEl("h4", { text: "Publication preview" });
    const summary = preview.summary;
    facts(card, [
      ["Snapshot time", formatTime(preview.asOf)],
      ["Team record revision", shortRevision(preview.ledgerRevision)],
      ["Changes", `${summary.create ?? 0} new · ${summary.update ?? 0} updated · ${summary.archive ?? 0} archived · ${summary.skip ?? 0} unchanged`],
      ["Conflicts", String(summary.conflict ?? 0)],
      ["Run ID", preview.runId],
    ]);
    if ((summary.conflict ?? 0) > 0) banner(card, "warn", "Some rows conflict with edits made in Notion.", "Conflicting rows are not overwritten. Review them in Notion, then preview again.");
    for (const warning of preview.warnings.slice(0, 10)) note(card, warning);
    const changes = preview.items.filter(item => item.action !== "skip");
    if (changes.length) {
      const body = table(card, "Publication changes", ["Action", "Stock ID", "Fields", "Why"]);
      for (const item of changes.slice(0, ROW_LIMIT)) {
        const row = body.createEl("tr");
        pill(row.createEl("td"), item.action, item.action === "conflict" ? "warn" : item.action === "archive" ? "muted" : "info");
        cell(row, item.molbioId, "molbio-ti-mono");
        cell(row, item.changedFields.join(", ") || "—");
        cell(row, item.reason || "—");
      }
    }
  }

  /** A publish run stopped because Notion no longer returns a page MolBio published; retiring stops tracking it. */
  private renderMissingPage(parent: HTMLElement, view: View): void {
    const missing = this.notion.missingPage;
    if (!missing) return;
    const card = parent.createDiv({ cls: "molbio-ti-review", attr: { role: "group", "aria-label": "Page missing from Notion" } });
    if (missing.done) {
      banner(card, "ok", missing.done, "Preview publication again to publish the rest.");
      return;
    }
    banner(card, "warn", `Notion no longer returns the page published for ${missing.molbioId}.`,
      "Find the page in Notion. Restore access if you want to keep using it, or retire the reference after review.");
    idDetails(card, [["Stock ID", missing.molbioId], ["Notion page", missing.pageId]]);
    const actions = card.createDiv({ cls: "molbio-ti-actions" });
    if (!missing.open) {
      this.button(actions, "Retire this reference…", "retire-reference", () => { missing.open = true; this.focusTarget = "retire-ack"; this.render(); }, {
        disabled: view.canOperate ? false : "Only an operator or admin on a working team hub can retire a reference.",
      });
      return;
    }
    this.choice(card, "I checked Notion and want MolBio to stop tracking this page.", "retire-ack", missing.acknowledged,
      value => { missing.acknowledged = value; this.render(); });
    this.textInput(card, "Reason (optional)", "retire-reason", missing.reason, value => { missing.reason = value; }, { placeholder: "Notion no longer returns the published page." });
    const confirm = card.createDiv({ cls: "molbio-ti-actions" });
    this.button(confirm, "Retire reference", "retire-confirm", () => void this.retireReference(), {
      danger: true, disabled: missing.acknowledged ? false : "Confirm that you checked Notion.",
    });
    this.button(confirm, "Cancel", "retire-cancel", () => { missing.open = false; missing.acknowledged = false; this.focusTarget = "retire-reference"; this.render(); });
  }

  private async retireReference(): Promise<void> {
    const missing = this.notion.missingPage;
    if (!missing?.acknowledged) return;
    const input: Record<string, unknown> = { molbioId: missing.molbioId, pageId: missing.pageId, acknowledgeUnknown: true };
    if (missing.reason.trim()) input.reason = missing.reason.trim();
    const result = await this.hostRun("Retire Notion reference", "retire-confirm", () => this.host.notion("retire-published-reference", input));
    if (!result.ok) return;
    missing.done = `Retired the reference for ${missing.molbioId}. MolBio no longer tracks that Notion page.`;
    this.notion.publish = null;
    this.say(missing.done);
    await this.loadNotionStatus(true);
  }

  private async previewPublish(): Promise<void> {
    this.notion.publishResult = null;
    this.notion.publish = null;
    const result = await this.hostRun("Preview publication", "publish-preview", () => this.host.notion("preview-publish"));
    if (!result.ok) { this.rememberMissingPublishedPage(result.error); this.render(); return; }
    const preview = parsePublishPreview(result.value);
    this.notion.publish = preview;
    this.notion.publishRefused = null;
    this.notion.missingPage = null;
    if (!preview) { this.hostError = { action: "Preview publication", message: "The preview did not include a run ID. Nothing can be published from it." }; this.render(); }
    else this.say("Publication preview ready.");
  }

  private async publish(): Promise<void> {
    const preview = this.notion.publish;
    if (!preview || !this.view().canOperate || this.notion.publishRefused === preview.runId) return;
    const result = await this.hostRun("Publish to Notion", "publish-apply", () => this.host.notion("publish", { runId: preview.runId }));
    if (!result.ok) {
      this.rememberMissingPublishedPage(result.error);
      this.notion.publishRefused = preview.runId;
      await this.loadNotionStatus(true);
      return;
    }
    this.notion.publishResult = `Published the snapshot from ${formatTime(preview.asOf)}.`;
    this.notion.publish = null;
    this.say(this.notion.publishResult);
    await this.loadNotionStatus(true);
  }

  private rememberMissingPublishedPage(error: string): void {
    const missing = /Notion no longer returns the published page (\S+) for (.+?) \((?:archived|purged)/.exec(error);
    if (!missing) return;
    this.notion.publish = null;
    this.notion.missingPage = { pageId: missing[1], molbioId: missing[2], open: false, acknowledged: false, reason: "", done: null };
  }

  private renderPullback(panel: HTMLElement, view: View): void {
    const box = section(panel, "Status from Notion",
      "Brings back Notion status changes, such as a stock marked depleted. It never changes amounts or a stock's details. Each change applies as a reviewed edit.");
    const operator = view.canOperate ? false : "Only an operator or admin on a working team hub can apply changes pulled from Notion.";
    const tools = box.createDiv({ cls: "molbio-ti-actions" });
    this.button(tools, "Review status changes", "pullback-preview", () => void this.previewPullback(), { disabled: operator });
    if (this.notion.pullbackResult) note(box, this.notion.pullbackResult);
    const pullback = this.notion.pullback;
    if (!pullback) return;
    if (!pullback.proposals.length) note(box, "No status changes are waiting.", "molbio-ti-empty");
    else {
      const body = table(box, "Status changes from Notion", ["Stock ID", "Note", "New status", ""]);
      for (const proposal of pullback.proposals) {
        const row = body.createEl("tr");
        cell(row, proposal.itemId, "molbio-ti-mono");
        cell(row, proposal.path);
        cell(row, proposal.status);
        this.button(row.createEl("td"), "Apply status", `pullback:${proposal.itemId}:${proposal.pageId}`, () => void this.applyPullback(proposal), { disabled: operator });
      }
    }
    if (pullback.conflicts.length) banner(box, "warn", `${pullback.conflicts.length} field${pullback.conflicts.length === 1 ? "" : "s"} conflict`, pullback.conflicts.slice(0, 10).map(conflict => `${conflict.molbioId} ${conflict.field}: ${conflict.reason}`).join(" · "));
    for (const warning of pullback.warnings.slice(0, 10)) note(box, warning);
  }

  private async previewPullback(): Promise<void> {
    this.notion.pullbackResult = null;
    const result = await this.hostRun("Review status changes", "pullback-preview", () => this.host.notion("pullback-preview"));
    if (result.ok) { this.notion.pullback = parsePullback(result.value); this.say(`${this.notion.pullback.proposals.length} status changes to review.`); }
  }

  private async applyPullback(proposal: PullbackProposalView): Promise<void> {
    if (!this.view().canOperate) return;
    const result = await this.hostRun("Apply status from Notion", `pullback:${proposal.itemId}:${proposal.pageId}`, () => this.host.notion("pullback", proposal.raw));
    if (!result.ok) { this.notion.pullbackResult = "Review status changes again; Notion or the stock changed since this review."; this.render(); return; }
    const status = asText(asRecord(result.value).status);
    this.notion.pullbackResult = status === "accepted" ? `${proposal.itemId} is now ${proposal.status}. Review again before applying others for the same stock.` : `${proposal.itemId}: ${status ?? "unknown"} — ${show(asRecord(result.value).error, "not applied")}`;
    if (this.notion.pullback) this.notion.pullback.proposals = this.notion.pullback.proposals.filter(entry => entry !== proposal);
    this.say(this.notion.pullbackResult);
    await this.refreshQuietly();
  }

  private renderNotionOutbox(panel: HTMLElement, view: View): void {
    const box = section(panel, view.mode === "follower" ? "Uncertain sends" : "Uncertain Notion writes",
      `${NOTION_WRITE_UNCONFIRMED} Check Notion, then confirm the matching row or retire the ID. Retiring never resends.`);
    const status = this.notion.status;
    const open = [...(status?.submissions ?? []), ...(view.mode === "authority" ? status?.acknowledgements ?? [] : [])].filter(entry => entry.phase === "inflight" || entry.phase === "needs-review");
    const runs = view.mode === "authority" ? status?.runs.filter(run => run.phases.some(phase => phase === "inflight" || phase === "needs-review")) ?? [] : [];
    const tools = box.createDiv({ cls: "molbio-ti-toolbar" });
    this.button(tools, "Check uncertain writes", "outbox-check", () => void this.checkOutbox(view), { disabled: this.providerReason() || (status?.connectionId ? false : "Connect Notion first.") });
    if (open.length + runs.length > 0) tools.createSpan({ cls: "molbio-ti-count", text: `${open.length + runs.length} waiting` });
    for (const entry of open.slice(0, ROW_LIMIT)) note(box, `${entry.requestId}: ${entry.error ?? NOTION_WRITE_UNCONFIRMED}`);
    const outbox = this.notion.outbox;
    if (!outbox) { if (!open.length && !runs.length) note(box, "No uncertain writes.", "molbio-ti-empty"); return; }
    if (!outbox.submissions.length && !outbox.acks.length && !outbox.runs.some(run => run.entries.some(entry => entry.phase === "needs-review"))) {
      note(box, "Nothing needs review.", "molbio-ti-empty");
      return;
    }
    for (const entry of outbox.submissions) {
      const card = box.createDiv({ cls: "molbio-ti-card" });
      card.createEl("h4", { text: `Request ${entry.requestId}` });
      facts(card, [["Change", describeQueueChange(entry)], ["Stock ID", entry.itemId], ["Reason", entry.reason], ["Matching Notion row", entry.pageId ?? "None found"]]);
      this.renderOutboxDecision(card, `submission:${entry.requestId}`,
        entry.pageId ? () => void this.outboxAction("Confirm sent request", `confirm:submission:${entry.requestId}`, "confirm-submission", { requestId: entry.requestId, pageId: entry.pageId }) : null,
        () => void this.outboxAction("Retire uncertain request", `abandon:submission:${entry.requestId}`, "abandon-submission", { requestId: entry.requestId, acknowledgeUncertain: true }),
        "I checked Notion. Retire this request ID; I will not resend it under the same ID.");
    }
    for (const entry of outbox.acks) {
      const card = box.createDiv({ cls: "molbio-ti-card" });
      card.createEl("h4", { text: `Done mark for ${entry.requestId}` });
      facts(card, [["Notion page", show(entry.pageId)], ["Matches the confirmation", entry.matches === null ? "Unknown" : entry.matches ? "Yes" : "No"]]);
      this.renderAckDecision(card, entry);
    }
    for (const run of outbox.runs) {
      const entries = run.entries.filter(entry => entry.phase === "needs-review");
      if (!entries.length) continue;
      const card = box.createDiv({ cls: "molbio-ti-card" });
      card.createEl("h4", { text: `Publication run ${run.runId}` });
      const body = table(card, "Rows needing review", ["Row", "Notion page", "Why", ""]);
      for (const entry of entries) {
        const row = body.createEl("tr");
        cell(row, String(entry.index + 1));
        cell(row, show(entry.resultId, "None found"), "molbio-ti-mono");
        cell(row, entry.reason);
        const actions = row.createEl("td");
        if (entry.resultId) this.button(actions, "Confirm this row", `confirm:run:${run.runId}:${entry.index}`, () => void this.outboxAction("Confirm published row", `confirm:run:${run.runId}:${entry.index}`, "confirm-publication-create", { runId: run.runId, index: entry.index, pageId: entry.resultId }));
      }
      this.renderOutboxDecision(card, `run:${run.runId}`, null,
        () => void this.outboxAction("Retire publication run", `abandon:run:${run.runId}`, "abandon-publication", { runId: run.runId, acknowledgeUncertain: true }),
        "I reviewed these rows in Notion. Retire the unfinished part of this run and publish from a new preview.");
    }
  }

  /** A Done mark held for review: write it again, or stop trying. Each asks in place for the acknowledgement its action needs
   * and says first what it does to the Notion row. Neither changes the team record. */
  private renderAckDecision(card: HTMLElement, entry: AckReviewView): void {
    const id = entry.requestId, ask = this.notion.ackAsk?.requestId === id ? this.notion.ackAsk : null;
    const operator = this.view().canOperate ? false : "Only an operator or admin on a working team hub can change a Done mark.";
    if (!ask) {
      const actions = card.createDiv({ cls: "molbio-ti-actions" });
      this.button(actions, "Write it again", `ack-rewrite:${id}`, () => { this.notion.ackAsk = { requestId: id, action: "rewrite", confirmed: false }; this.focusTarget = `ack-ask-check:${id}`; this.render(); },
        { disabled: operator || this.providerReason() });
      this.button(actions, "Stop trying", `ack-abandon:${id}`, () => { this.notion.ackAsk = { requestId: id, action: "abandon", confirmed: false }; this.focusTarget = `ack-ask-check:${id}`; this.render(); },
        { danger: true, disabled: operator });
      if (entry.matches) this.button(actions, "Confirm the matching row", `confirm:ack:${id}`,
        () => void this.outboxAction("Confirm Done mark", `confirm:ack:${id}`, "confirm-acknowledgement", { requestId: id }), { cta: true, disabled: operator });
      return;
    }
    const rewrite = ask.action === "rewrite";
    const confirm = card.createDiv({ cls: "molbio-ti-confirm", attr: { role: "group", "aria-label": rewrite ? "Write the Done mark again" : "Stop trying to write the Done mark" } });
    note(confirm, rewrite
      ? "MolBio writes Done and the result to this Notion row again, replacing what the row says now. The team record does not change."
      : "MolBio stops writing to this Notion row and leaves it as it is now, which may not say Done. The team record does not change.");
    this.choice(confirm, rewrite ? "I checked Notion: the row was changed and should say Done again." : "I checked Notion and accept that this row may not say Done.",
      `ack-ask-check:${id}`, ask.confirmed, value => { ask.confirmed = value; this.render(); });
    const actions = confirm.createDiv({ cls: "molbio-ti-actions" });
    const need = ask.confirmed ? false : "Confirm that you checked Notion.";
    if (rewrite) this.button(actions, "Write it again", `ack-rewrite-go:${id}`, () => void this.ackDecision(id, "rewrite"), { cta: true, disabled: operator || need });
    else this.button(actions, "Stop trying", `ack-abandon-go:${id}`, () => void this.ackDecision(id, "abandon"), { danger: true, disabled: operator || need });
    this.button(actions, "Cancel", `ack-ask-cancel:${id}`, () => { this.notion.ackAsk = null; this.focusTarget = `ack-${ask.action}:${id}`; this.render(); });
  }

  private async ackDecision(requestId: string, action: "rewrite" | "abandon"): Promise<void> {
    const rewrite = action === "rewrite";
    const result = await this.hostRun(rewrite ? "Write the Done mark again" : "Stop trying to write the Done mark", `ack-${action}-go:${requestId}`, () => rewrite
      ? this.host.notion("rewrite-acknowledgement", { requestId, acknowledgeChanged: true })
      : this.host.notion("abandon-acknowledgement", { requestId, acknowledgeUncertain: true }));
    if (!result.ok) return;
    this.notion.ackAsk = null;
    await this.checkOutbox(this.view());
    this.say(rewrite ? "Done written to the Notion row again." : "Stopped: MolBio no longer writes to this Notion row.");
  }

  private renderOutboxDecision(card: HTMLElement, key: string, confirm: (() => void) | null, abandon: () => void, acknowledgement: string): void {
    const checked = this.notion.acknowledged.has(key);
    this.choice(card, acknowledgement, `ack-check:${key}`, checked, value => { if (value) this.notion.acknowledged.add(key); else this.notion.acknowledged.delete(key); this.render(); });
    const actions = card.createDiv({ cls: "molbio-ti-actions" });
    this.button(actions, "Retire after review", `abandon:${key}`, abandon, { danger: true, disabled: checked ? false : "Confirm that you checked Notion." });
    if (confirm) this.button(actions, "Confirm the matching row", `confirm:${key}`, confirm, { cta: true });
  }

  private async checkOutbox(view: View): Promise<void> {
    const result = await this.hostRun("Check uncertain writes", "outbox-check", async () => {
      const submissions = parseSubmissionReviews(await this.host.notion("recover-submissions"));
      const acks = view.mode === "authority" ? parseAckReviews(await this.host.notion("recover-acknowledgements")) : [];
      const runs: RunReviewView[] = [];
      if (view.mode === "authority") {
        for (const run of this.notion.status?.runs ?? []) {
          if (!run.phases.some(phase => phase === "inflight" || phase === "needs-review")) continue;
          const review = parseRunReview(await this.host.notion("recover", { runId: run.id }));
          if (review) runs.push(review);
        }
      }
      return { submissions, acks, runs };
    });
    if (result.ok) { this.notion.outbox = result.value; this.notion.acknowledged.clear(); }
    await this.loadNotionStatus(true);
  }

  private async outboxAction(label: string, key: string, action: TeamInventoryNotionAction, input: Record<string, unknown>): Promise<void> {
    const result = await this.hostRun(label, key, () => this.host.notion(action, input));
    if (!result.ok) return;
    this.say(`${label}: done.`);
    const view = this.view();
    await this.checkOutbox(view);
  }

  // ── Access tab ────────────────────────────────────────────────────────

  private renderAccess(panel: HTMLElement, view: View): void {
    // What a person came for leads: member computers asking to join, who has access, then stopping. What only an agent
    // needs waits in one closed disclosure.
    if (view.mode === "authority" && view.isAdmin && this.host.vault) this.renderMemberComputers(panel);
    if (view.mode === "authority") this.renderPrincipals(panel, view);
    this.renderStopUsing(panel, view);
    const agents = panel.createEl("details", { cls: "molbio-ti-evidence molbio-ti-agents", attr: { "data-ti-key": "agents" } });
    agents.open = this.agentsOpen;
    agents.addEventListener("toggle", () => { this.agentsOpen = agents.open; });
    agents.createEl("summary", { text: "For agents: credentials and connection details" });
    panel = agents.createDiv({ cls: "molbio-ti-section" });
    const intro = section(panel, "Credentials", "MolBio writes each new credential to a private file on this computer and shows only that file's path. The credential itself is never displayed or saved in the vault.");
    note(intro, "Set MOLBIO_TEAM_TOKEN_FILE to the path in the agent's MolBio MCP configuration. Create only the credentials you need.");
    if (this.issued) {
      const card = intro.createDiv({ cls: "molbio-ti-review", attr: { role: "group", "aria-label": "New credential" } });
      card.createEl("h4", { text: `Credential created for ${this.issued.principalId}` });
      const path = card.createDiv({ cls: "molbio-ti-path" });
      path.createEl("code", { text: this.issued.path });
      this.button(path, "Copy path", "credential-copy", () => void this.copyIssuedPath());
      note(card, "This path is shown once and is not saved by this dialog. Keep the file on this computer; do not sync it.");
      const done = card.createDiv({ cls: "molbio-ti-actions" });
      this.button(done, "Done", "credential-done", () => { this.issued = null; this.render(); });
    }
    if (view.mode === "follower") this.renderFollowerCredential(panel, view);
    else if (view.mode !== "authority") note(panel, "Credentials are created on the team hub, or on a member for its own requests.");
    else {
      this.renderCredentialDetails(panel, view);
      if (view.isAdmin) this.renderIssueForm(panel, view);
    }
  }

  /** Each credential's ID and Notion mapping, for the person wiring an agent. */
  private renderCredentialDetails(panel: HTMLElement, view: View): void {
    if (!view.principals.length) return;
    const body = table(panel, "Credential details", ["Name", "Credential ID", "Notion user IDs", "Trusted Notion host"]);
    for (const principal of view.principals) {
      const row = body.createEl("tr");
      cell(row, principal.displayName);
      cell(row, principal.id, "molbio-ti-mono");
      cell(row, principal.notionCreatorIds.join(", ") || "—", "molbio-ti-mono");
      cell(row, principal.notionHost ? "Yes" : "No");
    }
  }

  /** Turning team inventory off on the team hub, or leaving it on a member once the team marker is gone. */
  private renderStopUsing(panel: HTMLElement, view: View): void {
    const team = view.team ?? "this team";
    // The team hub with its marker gone: turning off still works; leaving is refused while the team runs.
    if (view.markerMissing && view.canRestoreMarker) { this.renderTurnOff(panel, view, view.role === "admin" || view.role === "operator"); return; }
    // An old team file with settings still held for its team offers the same Leave as a missing one.
    const leaving = view.markerMissing || view.staleMarker && view.configured;
    if (leaving && (view.leaveNeedsTeamName || this.leaveNeedsName)) {
      const box = section(panel, "Stop using team inventory");
      const warning = view.staleMarker ? "" : " If the team is still running, those changes will appear on the team hub as changed outside Team inventory.";
      note(box, `Leaving now lets this computer change stock on its own.${warning} ${view.role === "admin" ? HUB_ARCHIVE : MEMBER_ARCHIVE}`);
      this.textInput(box, typeLabel(view.team, "to leave"), "leave-name", this.stopName, value => { this.stopName = value; });
      const actions = box.createDiv({ cls: "molbio-ti-actions" });
      this.button(actions, "Leave anyway", "leave-team", () => void this.leaveTeam(true), {
        danger: true, reason: TYPE_TEAM_NAME, gate: () => this.stopName !== (view.team ?? "") ? TYPE_TEAM_NAME : false,
      });
      return;
    }
    if (leaving) {
      const box = section(panel, "Stop using team inventory",
        `Leaving keeps stock notes unchanged and lets you edit them here again. ${MEMBER_ARCHIVE}`);
      const actions = box.createDiv({ cls: "molbio-ti-actions" });
      this.button(actions, "Leave team inventory on this computer", "leave-team", () => void this.leaveTeam(false), { danger: true });
      return;
    }
    if (view.replacedTeam && view.mode !== "authority" && this.host.joinReplacedTeam) { this.renderJoinReplaced(panel, view.replacedTeam); return; }
    if (view.mode === "follower") {
      const box = section(panel, "Stop using team inventory");
      note(box, `This vault still belongs to ${team}. Ask the person at the team hub to turn team inventory off. Or stop syncing this vault to this computer.`);
      if (this.host.endLostTeam) this.renderEndLostTeam(box, view);
      return;
    }
    if (view.mode !== "authority") return;
    this.renderTurnOff(panel, view, view.isAdmin || view.canOperate);
  }

  /** A member whose team hub's computer is gone for good ends the team from here: closed until opened, and it says what
   * it will do before the name field and the button. */
  private renderEndLostTeam(box: HTMLElement, view: View): void {
    const details = box.createEl("details", { cls: "molbio-ti-evidence molbio-ti-lost-hub", attr: { "data-ti-key": "lost-hub" } });
    details.open = this.lostHubOpen;
    details.addEventListener("toggle", () => { this.lostHubOpen = details.open; });
    details.createEl("summary", { text: "The team hub's computer is gone for good" });
    const body = details.createDiv({ cls: "molbio-ti-section" });
    note(body, "This removes the shared team file. You can edit stock here, and other computers can leave the team. "
      + `${MEMBER_ARCHIVE} This cannot erase the lost hub's credentials, history or full note copies. `
      + "If the hub is still running, it can put the team file back and this computer will rejoin.");
    this.textInput(body, typeLabel(view.team, "to end it"), "end-lost-name", this.stopName, value => { this.stopName = value; });
    const actions = body.createDiv({ cls: "molbio-ti-actions" });
    this.button(actions, "End this team from this computer", "end-lost-team", () => void this.endLostTeam(), {
      danger: true, reason: TYPE_TEAM_NAME, gate: () => this.stopName !== (view.team ?? "") ? TYPE_TEAM_NAME : false,
    });
  }

  /** A member whose team was set up again joins the new team, after typing its name. */
  private renderJoinReplaced(panel: HTMLElement, team: { name: string; previous: string; formerHub: boolean }): void {
    const box = section(panel, "Join the new team");
    if (team.formerHub) note(box, `Joining ends this computer's work as the team hub for ${team.previous}. ${HUB_ARCHIVE} Pending requests here go unanswered. Stock notes stay unchanged. Confirm that your team set up a new hub first. Anyone who can write to the shared folder can change the team file.`);
    else note(box, `Joining disconnects this computer from ${team.previous}. ${MEMBER_ARCHIVE} MolBio tries to remove your pending requests and answers from the shared folder. Stock notes stay unchanged. Check with the hub admin first. Anyone who can write to the shared folder can change the team file.`);
    this.textInput(box, typeLabel(team.name, "to join it"), "join-team-name", this.stopName, value => { this.stopName = value; });
    const actions = box.createDiv({ cls: "molbio-ti-actions" });
    this.button(actions, `Join ${team.name}`, "join-team", () => void this.joinReplaced(team.name), {
      cta: true, reason: TYPE_NEW_NAME, gate: () => this.stopName !== team.name ? TYPE_NEW_NAME : false,
    });
  }

  private async joinReplaced(name: string): Promise<void> {
    const join = this.host.joinReplacedTeam;
    if (!join || this.stopName !== name) return;
    const result = await this.hostRun(`Join ${name}`, "join-team", () => join.call(this.host, name));
    if (result.ok) { this.stopName = ""; this.render(); }
  }

  private async endLostTeam(): Promise<void> {
    const end = this.host.endLostTeam;
    if (!end) return;
    const name = this.stopName;
    const farewell = pendingFarewell = `You ended ${name} on this computer. Stock notes are unchanged.`;
    const result = await this.hostRun("End this team from this computer", "end-lost-team", () => end.call(this.host, name));
    pendingFarewell = null;
    if (result.ok) { this.stopName = ""; this.lostHubOpen = false; this.farewell = farewell; this.render(); }
  }

  private renderTurnOff(panel: HTMLElement, view: View, allowed: boolean): void {
    const team = view.team ?? "this team";
    const box = section(panel, "Stop using team inventory",
      `Turning it off declines every waiting request and leaves stock notes unchanged. ${HUB_ARCHIVE}`);
    note(box, "Afterwards, each member must open Team inventory and choose Leave before it can change stock again.");
    this.textInput(box, typeLabel(view.team, "to confirm"), "close-name", this.stopName, value => { this.stopName = value; });
    const actions = box.createDiv({ cls: "molbio-ti-actions" });
    this.button(actions, `Turn off team inventory for ${team}`, "close-team", () => void this.closeTeam(), {
      danger: true, disabled: allowed ? false : "Only an operator or admin on the team hub can turn team inventory off.",
      reason: TYPE_TEAM_NAME, gate: () => this.stopName !== (view.team ?? "") ? TYPE_TEAM_NAME : false,
    });
  }

  private async closeTeam(): Promise<void> {
    const name = this.stopName;
    const result = await this.hostRun("Turn off team inventory", "close-team", () => this.host.closeTeam(name));
    if (result.ok) this.stopName = "";
  }

  private async leaveTeam(withName: boolean): Promise<void> {
    const farewell = pendingFarewell = `You left ${this.view().team ?? "the team"} on this computer. Stock notes are unchanged.`;
    const result = await this.hostRun("Leave team inventory", "leave-team", () => this.host.leaveTeam(withName ? this.stopName : undefined));
    pendingFarewell = null;
    if (result.ok) { this.stopName = ""; this.farewell = farewell; this.render(); return; }
    // A runtime whose status lacks leaveNeedsTeamName refuses with this sentence; ask for the name then.
    if (/Type the team name/.test(result.error) && !this.leaveNeedsName) {
      this.leaveNeedsName = true;
      this.hostError = null;
      this.focusTarget = "leave-name";
      this.render();
    }
  }

  private async copyIssuedPath(): Promise<void> {
    const issued = this.issued;
    if (!issued) return;
    const result = await this.hostRun("Copy credential path", "credential-copy", () => this.host.copyText(issued.path));
    if (result.ok) this.say("Credential path copied.");
  }

  private renderPrincipals(panel: HTMLElement, view: View): void {
    const box = section(panel, "Teammates and agents", view.isAdmin ? "People and agents that can act on this team hub. Revoking one takes effect at its next request." : "Only an admin manages teammates and agents.");
    if (!view.principals.length) { note(box, "No teammate or agent has been added yet.", "molbio-ti-empty"); return; }
    const body = table(box, "Teammates and agents with access", ["Name", "Role", ""]);
    for (const principal of view.principals) {
      const row = body.createEl("tr");
      cell(row, principal.displayName);
      cell(row, principal.role ? ROLE_LABEL[principal.role] : "Unknown");
      const actions = row.createEl("td").createDiv({ cls: "molbio-ti-actions" });
      if (this.revoking === principal.id) {
        this.button(actions, "Cancel", `revoke-cancel:${principal.id}`, () => { this.revoking = null; this.render(); });
        this.button(actions, `Revoke ${principal.displayName}`, `revoke-confirm:${principal.id}`, () => void this.revoke(principal.id), { danger: true });
      } else {
        this.button(actions, "Revoke…", `revoke:${principal.id}`, () => { this.revoking = principal.id; this.focusTarget = `revoke-confirm:${principal.id}`; this.render(); },
          { disabled: view.isAdmin ? false : "Only an admin can revoke credentials." });
      }
    }
  }

  private async revoke(id: string): Promise<void> {
    if (!this.view().isAdmin) return;
    const result = await this.hostRun("Revoke credential", `revoke-confirm:${id}`, () => this.host.revokeCredential(id));
    if (!result.ok) return;
    this.revoking = null;
    this.say(`Credential ${id} revoked.`);
    await this.refreshQuietly();
  }

  private renderIssueForm(panel: HTMLElement, view: View): void {
    const box = section(panel, "Create a credential", "Operators review and apply requests. Admins also keep or restore changes made outside Team inventory, review setup and manage credentials. Requesters can only send requests.");
    const form = this.credential;
    const slug = (value: string) => value.trim().toLowerCase().replace(/[^a-z0-9._@-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 128);
    let idInput: HTMLInputElement | null = null;
    this.textInput(box, "Name", "credential-name", form.displayName, value => {
      // Keep suggesting an ID from the name until the person edits the ID themselves.
      if (!form.id || form.id === slug(form.displayName)) { form.id = slug(value); if (idInput) idInput.value = form.id; }
      form.displayName = value;
    }, { placeholder: "Review agent" });
    idInput = this.textInput(box, "Credential ID", "credential-id", form.id, value => { form.id = value.trim(); }, { mono: true, desc: "Letters, numbers, dot, dash, underscore or @. Must be unique." });
    this.field(box, "Role", row => {
      const select = row.createEl("select", { attr: { "data-ti-key": "credential-role" } });
      for (const role of ROLES) select.createEl("option", { text: ROLE_LABEL[role] }).value = role;
      select.value = form.role;
      select.addEventListener("change", () => { form.role = roleOf(select.value) ?? "requester"; });
      return select;
    });
    this.textArea(box, "Notion user IDs (optional)", "credential-notion", form.notionUsers, value => { form.notionUsers = value; },
      { mono: true, desc: "Map this person's Notion user IDs so rows they create are attributed to them. One per line; each ID maps to one teammate." });
    this.choice(box, "Trusted Notion host: may confirm results read through a connected Notion agent", "credential-host", form.notionHost, checked => { form.notionHost = checked; });
    const problem = box.createDiv();
    if (this.credentialProblem) setInlineStatus(problem, this.credentialProblem, { error: true });
    const actions = box.createDiv({ cls: "molbio-ti-actions" });
    this.button(actions, "Create credential file", "credential-issue", () => void this.issue(), { cta: true, disabled: view.isAdmin ? false : "Only an admin can create credentials." });
  }

  private async issue(): Promise<void> {
    const view = this.view();
    if (!view.isAdmin) return;
    const form = this.credential;
    const notionCreatorIds = [...new Set(form.notionUsers.split(/[\s,]+/).map(id => id.trim()).filter(Boolean))];
    this.credentialProblem = !form.displayName.trim() ? "Enter a name." : !CREDENTIAL_ID.test(form.id) || form.id === "." || form.id === ".." ? "Use a credential ID of letters, numbers, dot, dash, underscore or @."
      : view.principals.some(principal => principal.id === form.id) ? "This ID already exists. Revoke it before issuing a replacement."
        : notionCreatorIds.some(id => !NOTION_USER_ID.test(id)) ? "Each Notion user ID may contain only letters, numbers and dashes."
          : notionCreatorIds.find(id => view.principals.some(principal => principal.notionCreatorIds.includes(id))) ? "A Notion user ID is already mapped to another teammate." : null;
    if (this.credentialProblem) { this.render(); return; }
    const request: TeamInventoryCredentialRequest = { id: form.id, displayName: form.displayName.trim(), role: form.role, notionCreatorIds, notionHost: form.notionHost };
    const result = await this.hostRun("Create credential", "credential-issue", () => this.host.issueCredential(request));
    if (!result.ok) return;
    const path = asText(result.value?.path), principalId = asText(result.value?.principalId);
    if (!path || !principalId) { this.hostError = { action: "Create credential", message: "The credential file path was not returned. Check Teammates and agents before trying again." }; await this.refreshQuietly(); return; }
    this.issued = { path, principalId };
    this.credential = emptyCredential();
    this.focusTarget = "credential-copy";
    this.say(`Credential file created for ${principalId}.`);
    await this.refreshQuietly();
  }

  private renderFollowerCredential(panel: HTMLElement, view: View): void {
    const box = section(panel, "Agent credential for this computer",
      "Lets an agent on this computer send requests to the team queue. It is a requester credential and can never apply stock changes.");
    this.choice(box, "Trusted Notion host: may confirm results read through a connected Notion agent", "follower-host", this.followerNotionHost, checked => { this.followerNotionHost = checked; });
    const actions = box.createDiv({ cls: "molbio-ti-actions" });
    this.button(actions, "Create requester credential file", "credential-issue", () => void this.issueFollower(), {
      cta: true, disabled: view.queueId ? false : "The team hub has not set up a request queue yet.",
    });
  }

  private async issueFollower(): Promise<void> {
    if (this.view().mode !== "follower") return;
    const request: TeamInventoryCredentialRequest = { id: "", displayName: "Local member agent", role: "requester", notionCreatorIds: [], notionHost: this.followerNotionHost };
    const result = await this.hostRun("Create credential", "credential-issue", () => this.host.issueCredential(request));
    if (!result.ok) return;
    const path = asText(result.value?.path), principalId = asText(result.value?.principalId);
    if (!path || !principalId) { this.hostError = { action: "Create credential", message: "The credential file path was not returned." }; this.render(); return; }
    this.issued = { path, principalId };
    this.focusTarget = "credential-copy";
    this.say("Requester credential file created.");
    this.render();
  }

  // ── Team memory tab ───────────────────────────────────────────────────

  private renderMemory(panel: HTMLElement, view: View): void {
    if (view.isAdmin) this.memoryOutput ??= this.host.memoryOutputFolder();
    if (!this.memoryOutput && !this.memoryStatus) {
      // Nothing set up: what Team memory gives the team, who sets it up, and the one control that starts it.
      const intro = section(panel, "Team memory");
      // Say what goes and where. Every MolBio record goes, not only stock, and MolBio never sends it.
      note(intro, "Team memory writes your MolBio records, private details removed, to a folder.");
      note(intro, "GBrain, the team's search index, reads that folder. MolBio never connects to GBrain.");
      note(intro, "An admin on the team hub sets it up.");
      this.button(intro.createDiv({ cls: "molbio-ti-actions" }), "Open Team memory", "memory-open", () => this.host.openTeamMemory());
      return;
    }
    // The tab names what the button opens, so no title or explainer sits over it; the one caution shares
    // its row.
    const actions = panel.createDiv({ cls: "molbio-ti-actions" });
    this.button(actions, "Open Team memory", "memory-open", () => this.host.openTeamMemory());
    note(actions, "GBrain amounts are dated copies; check the hub before you act on one.");

    // No explainer under the title or the folder: the buttons name the actions, and Revoke says what
    // it needs where it waits. The status shows no zero count and remembers the folder it was checked for, since the field above can change.
    const box = section(panel, "Publication status");
    if (!view.isAdmin) { note(box, "Only an admin on the team hub can check, recover or revoke a publication."); return; }
    this.textInput(box, "Published copy folder", "memory-output", this.memoryOutput ?? "", value => { this.memoryOutput = value.trim(); },
      { mono: true });
    const tools = box.createDiv({ cls: "molbio-ti-actions" });
    const folder = () => this.memoryOutput ? false : "Enter the published copy folder.";
    this.button(tools, "Check publication", "memory-status", () => void this.memoryAction("status"), { gate: folder });
    this.button(tools, "Recover interrupted publication", "memory-recover", () => void this.memoryAction("recover"), { gate: folder });
    if (this.memoryResult) banner(box, this.memoryResult.tone, this.memoryResult.title, this.memoryResult.body);
    const status = this.memoryStatus;
    if (!status) return;
    const card = box.createDiv({ cls: "molbio-ti-card", attr: { role: "group", "aria-label": "Publication status" } });
    // A revoked copy is consistent, so it reads publishReady; its heading says revoked, not complete.
    card.createEl("h4", { text: status.state === "revoked" ? "Revoked on this computer"
      : status.publishReady ? "The published copy on this computer is complete" : "Not ready for GBrain to read" });
    if (status.message) note(card, status.message);
    // A folder with no publication has no version, state, time or pages: the heading and message say it,
    // without a column of dashes and "Pages 0".
    if (!status.generation && !status.entries) return;
    facts(card, [
      ["Folder", status.output],
      ["Version", show(status.generation)],
      ["State", show(status.state)],
      ["Written", formatTime(status.generatedAt)],
      ["Pages", String(status.entries)],
      ...(status.tombstones > 0 ? [["Page removals", String(status.tombstones)] as [string, string]] : []),
      ["Remote deletion", status.remoteDeletion === "unverified" ? "Not verified" : status.remoteDeletion],
    ]);
    if (!status.generation || status.state === "revoked") return;
    // The confirmation states the limit: revoking cannot prove remote copies, Git history or backups are gone.
    this.choice(card, `I reviewed version ${status.generation}. Revoke removes the local pages; it cannot confirm that remote copies, Git history or backups are gone.`,
      "memory-revoke-confirm", this.memoryRevokeConfirmed, checked => { this.memoryRevokeConfirmed = checked; this.render(); });
    const revoke = card.createDiv({ cls: "molbio-ti-actions" });
    this.button(revoke, "Revoke this publication", "memory-revoke", () => void this.memoryAction("revoke"), {
      danger: true, gate: () => this.memoryStatusFor !== this.memoryOutput ? "The folder changed; check publication again." : this.memoryRevokeConfirmed ? false : "Confirm the reviewed version first.",
    });
  }

  private async memoryAction(action: "status" | "recover" | "revoke"): Promise<void> {
    const output = this.memoryOutput?.trim();
    if (!output || !this.view().isAdmin) return;
    const generation = this.memoryStatus?.generation ?? undefined;
    if (action === "revoke" && (!generation || !this.memoryRevokeConfirmed || this.memoryStatusFor !== output)) return;
    const labels = { status: "Check publication", recover: "Recover publication", revoke: "Revoke publication" } as const;
    const result = await this.hostRun(labels[action], `memory-${action}`, () => this.host.memory(action, action === "revoke" ? { output, expectedGeneration: generation } : { output }));
    if (!result.ok) {
      this.memoryResult = { tone: "warn", title: `${labels[action]} did not finish`, body: `${result.error}${action === "revoke" ? " Check publication again before revoking." : ""}` };
      if (action === "revoke") { this.memoryRevokeConfirmed = false; this.memoryStatus = null; this.memoryStatusFor = null; }
      this.render();
      return;
    }
    this.memoryRevokeConfirmed = false;
    if (action === "status") { this.memoryStatus = parseMemoryStatus(result.value, output); this.memoryStatusFor = output; this.memoryResult = null; this.sayInCard("Publication status checked."); return; }
    const value = asRecord(result.value);
    this.memoryResult = action === "recover"
      ? { tone: "info", title: value.recovered === true ? "Interrupted publication recovered." : "Nothing needed recovery.", body: show(value.sourceFreshness, "Refresh the published copy before ingestion.") }
      : { tone: "ok", title: "Publication revoked locally.", body: "Remote deletion is not verified. Withdraw remote copies through their own retention rules." };
    this.memoryStatus = null;
    this.memoryStatusFor = null;
    this.sayInCard(this.memoryResult.title);
  }
}
