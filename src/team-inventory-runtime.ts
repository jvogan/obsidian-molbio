/** Desktop authority host. Device proof and credentials never enter synced settings. */
import { watchInventoryOwners,stockRetry } from "./inventory-stock-constraints";
import type { App, TAbstractFile, TFile } from "obsidian";
import {requestUrl} from "obsidian";
import { AsyncLocalStorage } from "async_hooks";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "crypto";
import { constants as fsConstants, promises as fs, realpathSync, openSync, writeFile, fsync, close, renameSync, unlinkSync } from "fs";
import { promisify } from "util";
import { homedir } from "os";
import { dirname, join, resolve, sep } from "path";
import { TEAM_INVENTORY_MARKER, TEAM_INVENTORY_REBIND_CONFIRM, TeamInventoryAccessError, teamInventoryWriteRefusal, pinTeamInventoryVault, unpinTeamInventoryVault, teamInventoryClosed, teamInventoryHost, registerTeamInventoryAccess, refreshTeamInventoryKnownStockPaths, teamInventoryDevicePinKey, isTeamInventoryKnownStockPath, teamInventoryKnownPath, type TeamInventoryAccessMode } from "./team-inventory-access";
import {isCanonicalInventoryStockPath} from "./inventory-canonical-scope";
import {vaultExportRoots} from "./vault-scope";
import type { TeamInventoryNotionService } from "./team-inventory-notion";
import type { HostArchiveEvidence, HostPublicationLookup, InventoryRequestDraft } from "../addons/notion-sync/src/durable";
import { FileTeamInventoryStore, staleLockFile, syncTeamInventoryDirectory, type TeamInventoryEvidenceReview, type TeamInventoryPersistenceReview } from "./team-inventory-store";
import { TEAM_INVENTORY_OTHER_HUB as OTHER_HUB, TeamInventoryCoordinator, TeamInventoryFinalRefusal, TeamInventoryRequestError, type TeamInventoryCommand, type TeamInventoryPrincipal, type TeamInventoryRecord, type TeamInventoryStatus } from "./team-inventory";
import { createTeamInventoryVaultExecutor, INTERRUPTED_APPLY } from "./team-inventory-vault";
import { parseInventoryItemMarkdown } from "./notebook-inventory";
import { computeVaultRevision, type VaultRevision } from "./vault-revision";
import { inventoryReason } from "./inventory-reason";
import { mergeTeamInventoryDashboardSavedStates, parseTeamInventoryDashboardStateFile } from "./team-inventory-dashboard-state";
import { listInventoryOperationJournalFiles, parseInventoryOperationJournalMarkdown } from "./inventory-operation-journal";
import { VAULT_DEVICE_OUTCOME, VAULT_HUB_FILE, VAULT_OUTCOME_KEEP_MS, VAULT_REQUEST_MAX_BYTES, VAULT_REQUEST_UNREADABLE_MS, VAULT_REQUESTS_ROOT, newVaultKeyFile,
  newVaultRequestId, parseVaultDeviceFile, parseVaultDeviceOutcome, parseVaultHubFile, parseVaultOutcome, parseVaultRequestFile, validVaultDeviceId, validVaultDisplayName,
  validVaultRequestId, validVaultRevision, vaultOutcomeText, vaultPrivateKey, vaultRequestCommandProblem, vaultSign, vaultSignAnswer, vaultVerify, vaultHubKey, vaultJoinCode,
  type VaultDeviceFile, type VaultDeviceStatus, type VaultOutcome, type VaultOutcomeStatus, type VaultPrivateKeyFile, type VaultRequestCommand,
  type VaultRequestFile } from "./team-inventory-requests";

interface Marker { version: 1; teamId: string; name: string; authorityId: string; createdAt: string; notionQueueUrl?: string }
interface Grant { id: string; displayName: string; role: TeamInventoryPrincipal["role"]; tokenHash?: string; notionCreatorIds: string[]; notionHost?: boolean }
/** A member computer the team hub's admin decided on, bound to the public key it showed. */
interface VaultDevice { deviceId: string; publicKey: string; displayName: string; state: VaultDeviceStatus; decidedAt: string }
interface DevicePolicy { version: 1; deviceId: string; vaultDirectory: string; marker: Marker; role: "authority" | "follower"; authorityKey?: string; grants: Grant[]; protectedPaths: string[]; enrollment?: Array<{path:string;revision:`sha256:${string}`;requestId:string;reason?:string}>; setupComplete?:boolean; vaultDevices?: VaultDevice[];
  /** On a member: the team hub's public key, saved from hub.json when this computer first asks to join, and the
   * strongest answer verified with it for this computer's join code. */
  hubKey?: string; hubAnswer?: { fingerprint: string; status: VaultDeviceStatus } }
const instances = new WeakMap<object, Promise<TeamInventoryRuntime>>();
const OTHER_HUB_ERRORS = [OTHER_HUB, "Another computer is running as this team's hub. Quit Obsidian on one of them."];
const HUB_STOPPED = "The team hub is not running on this computer. Open Team inventory and choose Reconnect the team hub.";
const SETUP_UNFINISHED = "Finish team inventory setup on this computer first: open Team inventory and choose Resume setup.";
const LEASE_HELD = "Another Obsidian window on this computer may have the team hub open. Close it, then choose Reconnect the team hub.";
const RECONNECT_NOTHING = "Nothing to recover: this computer is connected.";
/** Left in the vault by a real turn off, so every computer can tell it from a marker deleted by accident. */
const CLOSED_RECORD = "_molbio/team-inventory-closed.json";
interface ClosedRecord { teamId: string; authorityId: string; teamName: string; closedAt: string; signature?: string }
const MARKER_MISSING_HUB = "The team file is missing from this vault. It may have been deleted by accident. Put it back to keep the team running.";
const MARKER_MISSING_MEMBER = "The team file is missing from this vault, and no turn-off record has arrived. If the team was turned off, wait for the folder to sync. If the team hub is still running, ask the person who runs it to put the file back. If its computer is gone for good, leave the team here and set up a new team hub.";
const HUB_STILL_RUNNING = "This computer is the team hub and the team is still running. Put the team file back, or turn team inventory off for the team.";
/** "Nov 12, 2026", as the rest of Team inventory writes a date. */
const day = (time: string) => { const at = new Date(time); return Number.isNaN(at.getTime()) ? time.slice(0, 10) : at.toLocaleDateString(undefined, { dateStyle: "medium" }); };
function isTeamFile(file: TAbstractFile | null): file is TFile {
  return !!file && "stat" in file && "extension" in file;
}
// The bridge and dashboard both pass action payloads here. Check their shape before handing
// them to a service, keeping the original objects intact for signed host observations.
type TeamInput = Record<string, unknown>;
function isTeamInput(value: unknown): value is TeamInput {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function requireInput<T>(value: unknown, valid: (entry: unknown) => entry is T, field: string): T {
  if (!valid(value)) throw new TeamInventoryRequestError("bad-request", `Invalid team inventory ${field}.`);
  return value;
}
function isText(value: unknown): value is string { return typeof value === "string"; }
function optionalText(value: unknown): value is string | undefined { return value === undefined || isText(value); }
function isTextMap(value: unknown): value is Record<string, string> {
  return isTeamInput(value) && Object.values(value).every(isText);
}
function isListOf<T>(valid: (entry: unknown) => entry is T) {
  return (value: unknown): value is T[] => Array.isArray(value) && value.every(valid);
}
function isRevision(value: unknown): value is VaultRevision { return validVaultRevision(value); }
function isPersistenceReview(value: unknown): value is TeamInventoryPersistenceReview {
  return isTeamInput(value) && isRevision(value.ledgerRevision) && (value.head === null || isText(value.head))
    && typeof value.incompleteTail === "boolean" && typeof value.events === "number"
    && (value.past == null || typeof value.past === "number") && optionalText(value.refusal);
}
function isEvidenceReview(value: unknown): value is TeamInventoryEvidenceReview {
  return isTeamInput(value) && isRevision(value.revision) && isRevision(value.actualRevision)
    && isText(value.source) && typeof value.valid === "boolean";
}
function isCredentialRequest(value: unknown): value is Parameters<TeamInventoryRuntime["issuePrincipal"]>[0] {
  return isTeamInput(value) && isText(value.id) && isText(value.displayName)
    && (value.role === "requester" || value.role === "operator" || value.role === "admin")
    && (value.notionCreatorIds === undefined || isListOf(isText)(value.notionCreatorIds))
    && (value.notionHost === undefined || typeof value.notionHost === "boolean");
}
function isConnection(value: unknown): value is Parameters<TeamInventoryNotionService["connect"]>[0] {
  return isTeamInput(value) && optionalText(value.token) && optionalText(value.parentPageId)
    && optionalText(value.queueOnlySourceId) && optionalText(value.expectedConnectionId) && optionalText(value.expectedWorkspaceId);
}
function isHostConnection(value: unknown): value is Parameters<TeamInventoryNotionService["configureHostConnection"]>[0] {
  return isTeamInput(value) && isTeamInput(value.identity) && isText(value.identity.connectionId)
    && optionalText(value.identity.workspaceId) && optionalText(value.identity.workspaceName)
    && optionalText(value.parentPageId) && optionalText(value.queueOnlySourceId) && isText(value.nonce)
    && isTextMap(value.mappings) && isTeamInput(value.schemas) && Object.values(value.schemas).every(isTextMap);
}
function isPublicationLookup(value: unknown): value is HostPublicationLookup {
  return isTeamInput(value) && isText(value.dataSourceId) && isText(value.molbioId) && value.hasMore === false
    && Array.isArray(value.rows) && value.rows.every((row: unknown) => isTeamInput(row)
      && isText(row.notionPageId) && isText(row.molbioId) && isText(row.dataSourceId) && isTeamInput(row.fields)
      && optionalText(row.sourceHash) && optionalText(row.lastEditedAt));
}
function isArchiveEvidence(value: unknown): value is HostArchiveEvidence {
  return isTeamInput(value) && isText(value.pageId) && isText(value.dataSourceId) && value.archived === true;
}
function isConnectorBatch(value: unknown): value is Parameters<TeamInventoryNotionService["stageHostConnectorRows"]>[0] {
  return isTeamInput(value) && isText(value.dataSourceId) && isListOf(isTeamInput)(value.rows);
}
function isRequestDraft(value: unknown): value is InventoryRequestDraft {
  return isTeamInput(value) && isText(value.requestId) && isText(value.itemId) && isText(value.amount)
    && (value.intent === "delta" || value.intent === "absolute") && isText(value.reason) && optionalText(value.expectedRevision);
}
function isSubmissionLookup(value: unknown): value is Parameters<TeamInventoryNotionService["prepareHostSubmission"]>[1] {
  return isTeamInput(value) && isText(value.dataSourceId) && isText(value.requestId)
    && Array.isArray(value.results) && typeof value.hasMore === "boolean";
}
function isPullback(value: unknown): value is Parameters<TeamInventoryNotionService["applyPullback"]>[0] {
  return isTeamInput(value) && isText(value.itemId) && isText(value.path)
    && isText(value.sourceRevision) && isText(value.pageId) && isText(value.status);
}

function validClosedRecord(value: unknown): value is ClosedRecord {
  const record = value as ClosedRecord;
  return typeof record?.teamId === "string" && typeof record.authorityId === "string" && typeof record.teamName === "string"
    && typeof record.closedAt === "string" && /^\d{4}-\d{2}-\d{2}/.test(record.closedAt);
}
/** The mount point a recorded vault folder depends on: /Volumes/<name> on macOS; /media/<user>/<name>,
 * /run/media/<user>/<name> or /mnt/<name> on Linux; a Windows drive root or a UNC share. */
function mountRoot(path: string): string | null {
  const match = path.match(/^\/Volumes\/[^/]+/)
    ?? path.match(/^\/(?:run\/)?media\/[^/]+\/[^/]+/)
    ?? path.match(/^\/mnt\/[^/]+/)
    ?? path.match(/^[A-Za-z]:[\\/]/)
    ?? path.match(/^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/);
  return match ? match[0] : null;
}
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
function sameSecret(left: string, right: string): boolean {
  const a = Buffer.from(hash(left)), b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
/** Mode bits and uids mean nothing on Windows, as in loadTeamToken (mcp-server/molbio-mcp.js); no ACL check is made there. */
function privateOwned(stat: { mode: number; uid: number }): boolean {
  if (process.platform === "win32") return true;
  return (stat.mode & 0o077) === 0 && (typeof process.getuid !== "function" || stat.uid === process.getuid());
}
/** Opens with O_NOFOLLOW and checks the open handle, so a symlink swapped in after a check is never read. */
async function privateBytes(path: string): Promise<Buffer | null> {
  let file: import("fs/promises").FileHandle;
  try {
    file = await fs.open(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "ELOOP") throw new Error("This computer's team settings file must be a private file that you own.");
    throw error;
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !privateOwned(stat) || stat.size > 2_000_000) {
      throw new Error("This computer's team settings file must be a private file that you own.");
    }
    return await file.readFile();
  } finally {
    await file.close();
  }
}
async function privateJson<T>(path: string): Promise<T | null> {
  const bytes = await privateBytes(path);
  return bytes === null ? null : JSON.parse(bytes.toString("utf8")) as T;
}
async function pathExists(path: string): Promise<boolean> {
  try {
    await fs.lstat(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}
async function writePrivateJson(path: string, data: unknown): Promise<void> {
  const temporary = `${path}.${randomUUID()}.next`, file = await fs.open(temporary, "wx", 0o600);
  try { await file.writeFile(JSON.stringify(data, null, 2)); await file.sync(); } finally { await file.close(); }
  await fs.rename(temporary, path);
  await syncTeamInventoryDirectory(resolve(path,".."));
}
function validMarker(value: unknown): value is Marker {
  const marker = value as Marker;
  return marker?.version === 1 && typeof marker.teamId === "string" && /^[a-zA-Z0-9-]{8,80}$/.test(marker.teamId)
    && typeof marker.name === "string" && marker.name.length > 0 && marker.name.length < 200
    && typeof marker.createdAt === "string" && marker.createdAt.length < 80
    && typeof marker.authorityId === "string" && /^[0-9a-f]{64}$/.test(marker.authorityId)
    && (marker.notionQueueUrl === undefined || typeof marker.notionQueueUrl === "string" && /^collection:\/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(marker.notionQueueUrl));
}
function cleanMarker({ version, teamId, name, authorityId, createdAt, notionQueueUrl }: Marker): Marker {
  return { version, teamId, name, authorityId, createdAt, ...(notionQueueUrl === undefined ? {} : { notionQueueUrl }) };
}
function queueSource(marker:Marker|null):string {
  const match=marker?.notionQueueUrl?.match(/^collection:\/\/([0-9a-f-]{36})$/i);if(!match)throw new Error("The team hub has not chosen a Notion request queue yet. Ask the person who runs it to choose one.");return match[1].toLowerCase();
}

/** The shared-folder request path. Files live only under _molbio/team-requests/ in devices/, inbox/<device>/ and
 * outbox/<device>/; every name is checked before a path is built, and no link is followed. */
const VAULT_KEY_FILE = "vault-request-key.json";
/** A member computer's own record of what it sent, private, beside its key; it never enters the vault. */
const VAULT_SENT_FILE = "vault-sent-requests.json";
/** A private copy of this computer's signed join file, so a waiting member can put it back when it disappears. */
const VAULT_JOIN_COPY = "vault-join-copy.json";
const VAULT_SENT_LIMIT = 500;
interface VaultSentEntry { requestId: string; kind: string; path: string; amount: string; reason: string; sentAt: string }
/** noticed: the join codes whose approval Notice this computer showed, so a forged file can't raise it again. */
interface VaultSentFile { version: 1; sent: VaultSentEntry[]; answered: string[]; noticed?: string[] }
const MEMBER_DEVICE = "member-device:";
const NOT_APPROVED = "This computer is waiting for the team hub to approve it. Ask the person who runs the team hub to open Team inventory, Access.";
const VAULT_LINK = "The shared team requests folder in this vault holds a link or a file where a folder should be, so it was not used. "
  + "Remove it, then try again.";
/** alreadyAnswered: files whose request the hub already answered at the door, removed unread. blocked: files left alone
 * because a folder on their path is a link or leads outside the vault. */
export interface VaultScanResult {
  submitted: number; refused: number; arriving: number; unreadable: number; ignored: number; otherHub: number; copies: number;
  retry: number; answered: number; pruned: number; alreadyAnswered: number; blocked: number;
}
/** A folder under _molbio/team-requests/ that is a link, or whose real path is not the one built from the vault's real path. */
class VaultFolderMoved extends Error {
  constructor() { super(VAULT_LINK); }
}
/** Checked right before each write, removal or folder removal. Every folder path here is built from the vault's
 * real path (open() resolves it) and checked names, so its real path must be itself; a folder swapped for a link after the
 * lstat walk resolves elsewhere. False when the folder is gone. */
async function vaultFolderIsReal(folder: string): Promise<boolean> {
  let real: string;
  try {
    real = await fs.realpath(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (real !== folder) throw new VaultFolderMoved();
  return true;
}
/** Walks down from the vault folder; each step must be a real folder. Returns null when one is missing and create is false. */
async function vaultRequestFolder(vaultDirectory: string, parts: string[], create: boolean): Promise<string | null> {
  let current = vaultDirectory;
  for (const part of ["_molbio", "team-requests", ...parts]) {
    current = join(current, part);
    let stat: import("fs").Stats;
    try {
      stat = await fs.lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (!create) return null;
      if (!await vaultFolderIsReal(dirname(current))) throw new VaultFolderMoved();
      await fs.mkdir(current).catch(failure => { if ((failure as NodeJS.ErrnoException).code !== "EEXIST") throw failure; });
      stat = await fs.lstat(current);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new VaultFolderMoved();
  }
  return current;
}
/** Reads a regular file of at most max bytes. lstat first, then O_NOFOLLOW and O_NONBLOCK, so a link or a pipe is never opened. */
type VaultFileRead = { text: string } | { problem: "absent" | "not-file" | "too-large" | "later" };
/** A file a sync service lists before it has downloaded it. A read that fails reads as not here yet ("later":
 * no answer, no ten minutes, the next scan tries again). A caller that writes a file it finds absent does not write over one
 * it could not read, except a request's answer (answerVaultRequests remembers what it wrote). */
const unreadYet = (read: VaultFileRead | null) => !!read && "problem" in read && read.problem === "later";
/** So does a read that has not returned after five seconds. While it is still pending, a read of
 * the same path reads "later" at once; other paths read normally until two such reads are pending, so two of Node's four
 * file threads stay free. A read is tracked by its path from its start until the file read settles, and a
 * second read of that path gets the same promise; only reads given up count toward the two. */
const vaultReadsPending = new Map<string, Promise<VaultFileRead>>(), vaultReadsGivenUp = new Set<string>();
let vaultReadSlowSaid = false;
export function readVaultRequestFile(path: string, max = VAULT_REQUEST_MAX_BYTES): Promise<VaultFileRead> {
  const pending = vaultReadsPending.get(path);
  if (pending || vaultReadsGivenUp.size > 1) return pending ?? Promise.resolve({ problem: "later" });
  const work = readVaultFileNow(path, max).catch((): VaultFileRead => ({ problem: "later" }));
  void work.then(() => { vaultReadsPending.delete(path); vaultReadsGivenUp.delete(path); });
  const timers = teamInventoryHost();
  let timer: number | ReturnType<typeof setTimeout> | undefined;
  return vaultReadsPending.set(path, Promise.race([work, new Promise<VaultFileRead>(done => {
    timer = timers.setTimeout(() => {
      vaultReadsGivenUp.add(path);
      if (!vaultReadSlowSaid) console.warn("[molbio] a shared-folder file is taking too long to read; the team hub will try again.");
      vaultReadSlowSaid = true;
      done({ problem: "later" });
    }, 5000);
  })]).finally(() => timers.clearTimeout(timer))).get(path)!;
}
async function readVaultFileNow(path: string, max: number): Promise<VaultFileRead> {
  let stat: import("fs").Stats;
  try { stat = await fs.lstat(path); } catch (error) { return { problem: (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "later" }; }
  if (!stat.isFile()) return { problem: "not-file" };
  if (stat.size > max) return { problem: "too-large" };
  let file: import("fs/promises").FileHandle;
  try {
    file = await fs.open(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { problem: code === "ENOENT" ? "absent" : code === "ELOOP" ? "not-file" : "later" };
  }
  try {
    const opened = await file.stat();
    if (!opened.isFile()) return { problem: "not-file" };
    const buffer = Buffer.alloc(max + 1), { bytesRead } = await file.read(buffer, 0, max + 1, 0);
    return bytesRead > max ? { problem: "too-large" } : { text: buffer.subarray(0, bytesRead).toString("utf8") };
  } finally {
    await file.close().catch(() => {});
  }
}
/** Whole-file write: a hidden temporary name in the same folder, then a rename, so a reader never sees half a file. */
async function writeVaultRequestFile(folder: string, name: string, data: unknown): Promise<void> {
  if (!await vaultFolderIsReal(folder)) throw new VaultFolderMoved();
  const temporary = join(folder, `.${name}.${randomBytes(6).toString("hex")}.tmp`), text = JSON.stringify(data, null, 2) + "\n";
  // No event-loop or worker-pool wait between the native path check and either pathname operation.
  const check = () => { if (realpathSync.native(folder) !== folder) throw new VaultFolderMoved(); };
  check();
  const fd = openSync(temporary, "wx", 0o644);
  try {
    try {
      await promisify(writeFile)(fd, text);
      await promisify(fsync)(fd);
    } finally {
      await promisify(close)(fd);
    }
    check();
    renameSync(temporary, join(folder, name));
  } catch (error) {
    // Failed writes leave no temporary file when the parent is unchanged.
    try { check(); unlinkSync(temporary); } catch { /* A moved parent is never used for cleanup either. */ }
    throw error;
  }
}
async function removeVaultRequestFile(path: string): Promise<void> {
  if (!await vaultFolderIsReal(dirname(path))) return;
  await unlinkIfPresent(path);
}
async function unlinkIfPresent(path: string): Promise<void> {
  try { await fs.unlink(path); }
  catch (error) { if (!isTeamInput(error) || error.code !== "ENOENT") throw error; }
}
/** Removes an empty folder; a folder that still holds anything stays. */
async function removeVaultRequestFolder(folder: string): Promise<void> {
  if (!await vaultFolderIsReal(dirname(folder))) return;
  await fs.rmdir(folder).catch(() => {});
}
/** The team hub's private list of shared-folder requests it answered without recording them, one JSON line each,
 * appended and synced. Each line starts with a newline, so a line cut short by a crash never joins the next one. */
const VAULT_DOOR_FILE = "vault-door-answers.jsonl";
interface VaultDoorEntry { deviceId: string; requestId: string; status: "refused" | "unreadable"; at: string }
const vaultDoorKey = (deviceId: string, requestId: string) => `${deviceId}/${requestId}`;
async function appendPrivateLine(path: string, data: unknown): Promise<void> {
  const flags = fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | (fsConstants.O_NOFOLLOW ?? 0);
  const file = await fs.open(path, flags, 0o600);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !privateOwned(stat)) throw new Error("This computer's team settings file must be a private file that you own.");
    await file.writeFile(`\n${JSON.stringify(data)}\n`);
    await file.sync();
  } finally {
    await file.close();
  }
  await syncTeamInventoryDirectory(dirname(path));
}
async function readVaultDoor(path: string): Promise<Map<string, VaultDoorEntry>> {
  const door = new Map<string, VaultDoorEntry>();
  let file: import("fs/promises").FileHandle;
  try {
    file = await fs.open(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return door;
    throw new Error("This computer's team settings file must be a private file that you own.");
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !privateOwned(stat)) throw new Error("This computer's team settings file must be a private file that you own.");
    for (const line of (await file.readFile("utf8")).split("\n")) {
      if (!line.trim()) continue;
      let entry: VaultDoorEntry;
      try { entry = JSON.parse(line) as VaultDoorEntry; } catch { continue; } // A line cut short by a crash.
      if (typeof entry?.deviceId !== "string" || typeof entry.requestId !== "string") continue;
      door.set(vaultDoorKey(entry.deviceId, entry.requestId), entry);
    }
    return door;
  } finally {
    await file.close();
  }
}
/** One step of the team hub's work in the shared folder. One that fails (a folder where a file
 * goes, a file where a folder goes, a folder swapped for a link) logs one line with the error code only, and the work goes
 * on. False when it failed. */
const VAULT_ANSWER = "a member computer's answer";
const vaultStep = (what: string, run: () => Promise<unknown>): Promise<boolean> => run().then(() => true, error => {
  if (!(error instanceof VaultFolderMoved)) console.warn(`[molbio] The team hub could not write ${what} in the shared folder; it will try again.`, (error as NodeJS.ErrnoException)?.code ?? "");
  return false;
});
/** A 60-second tick, for a file a sync service wrote that Obsidian's watcher missed. Node does not wait for it. */
const everyMinute = (run: () => unknown): (() => void) => {
  const timers = teamInventoryHost();
  const tick = timers.setInterval(run, 60_000);
  if (typeof tick !== "number") tick.unref?.();
  return () => timers.clearInterval(tick);
};
/** A file or a link where the folder should be reads as nothing there. */
const vaultFolderOrNone = (vaultDirectory: string, parts: string[]) =>
  vaultRequestFolder(vaultDirectory, parts, false).catch(error => { if (error instanceof VaultFolderMoved) return null; throw error; });
async function vaultRequestNames(folder: string | null): Promise<string[]> {
  if (!folder) return [];
  return fs.readdir(folder).catch(error => { if ((error as NodeJS.ErrnoException).code === "ENOENT") return [] as string[]; throw error; });
}
const vaultAnswerKey = (outcome: VaultOutcome) =>
  [outcome.status, outcome.reason ?? "", outcome.amountAfter ?? "", outcome.amountLeft ?? ""].join("\n");
const emptyVaultScan = (): VaultScanResult => ({ submitted: 0, refused: 0, arriving: 0, unreadable: 0, ignored: 0, otherHub: 0, copies: 0,
  retry: 0, answered: 0, pruned: 0, alreadyAnswered: 0, blocked: 0 });
/** A refused or removed key is never listed again: only a new key, made by askToJoinAgain, is. */
const ASK_AGAIN = "To ask again, choose Ask again; this computer then gets a new join code.";
const REFUSED_DEVICE = `The team hub refused this computer. ${ASK_AGAIN}`;
const REMOVED_DEVICE = `The team hub removed this computer from the team's member computers. ${ASK_AGAIN}`;
const REFUSED_AGAIN = REFUSED_DEVICE;
const ASK_AGAIN_ONLY = "This computer can ask again only after the team hub refused or removed it.";
const NO_HUB_FILE = "This computer cannot ask to join yet. The shared folder has not brought the team hub's details here. Wait for the folder to sync while the team hub's computer is on, then try again.";
/** Fixed sentences for answers: no text from the team record's errors reaches the shared folder. */
const VAULT_NOT_STOCK = "This request does not name a stock note the team hub knows.";
const VAULT_SUBMIT_REFUSED = "The team hub could not record this request and will not try again. Send a new request if you still need it.";
const VAULT_CONFLICT_AMOUNT = "There is not enough stock left for this request.";
const VAULT_CONFLICT = "The stock note changed before the team hub could apply this request.";
const VAULT_FAILED = "The team hub could not apply this request.";
const VAULT_STOPPED = "The team hub stopped while applying this request and did not record it as applied. Check the stock's amount, and send it again if you still need it.";
const VAULT_DEVICE_REMOVED = "The team hub removed this computer.";
const ONLY_MEMBER = "Only a member computer can ask to join or send requests through the shared folder.";
const VAULT_MESSAGES: Record<VaultOutcomeStatus | "sent" | "missing", string> = {
  sent: "Sent. The team hub picks it up when this folder syncs and its computer is on.",
  missing: "Neither this request's file nor the team hub's answer is in the shared folder. The team hub may have applied it: check the stock note before you send it again.",
  waiting: "The team hub received this request. It is waiting for review.",
  accepted: "The team hub accepted this request.",
  declined: "The team hub declined this request.",
  conflict: "The team hub could not apply this request. Send a new request if you still need it.",
  failed: "The team hub could not apply this request. Send a new request if you still need it.",
  refused: "The team hub refused this request.",
  unreadable: "The team hub could not read this request file. Send the request again.",
};

/** The 30 days and the 500 cap drop only entries whose final answer this computer has heard. Over 500, the
 * oldest heard entries go first, then the oldest of the rest. */
function keptSent(sent: VaultSentEntry[], answered: string[], since = -Infinity): VaultSentEntry[] {
  const heard = new Set(answered), kept = sent.filter(entry => !heard.has(entry.requestId) || Date.parse(entry.sentAt) >= since);
  let over = kept.length - VAULT_SENT_LIMIT;
  return kept.filter(entry => over <= 0 || !heard.has(entry.requestId) || over-- <= 0).slice(-VAULT_SENT_LIMIT);
}
/** One sentence for one final answer to this computer's request. The hub's reason is text, cut at 300 characters.
 * `stockName` is the stock note's own name when this computer could read it; otherwise the file name. */
function vaultAnswerSentence(sent: VaultSentEntry, answer: { status: string; reason?: string; amountAfter?: string; amountLeft?: string }, stockName?: string): string {
  const name = stockName || sent.path.split("/").pop()!.replace(/\.md$/i, ""), use = sent.kind === "use";
  const asked = `${use ? "use" : "restock"} ${sent.amount} of ${name}`;
  const reason = typeof answer.reason === "string" ? answer.reason.trim().slice(0, 300).replace(/\.+$/, "") : "";
  if (answer.status === "accepted") {
    const left = typeof answer.amountAfter === "string" ? ` (${answer.amountAfter} left)` : "";
    return `The team hub applied your request: ${sent.amount} ${use ? "used from" : "added to"} ${name}${left}.`;
  }
  if (answer.status === "declined") return `The team hub declined your request to ${asked}${reason ? `: ${reason}` : ""}.`;
  const why = answer.status === "conflict" && typeof answer.amountLeft === "string" ? `only ${answer.amountLeft} left` : reason;
  return `The team hub could not apply your request to ${asked}${why ? `: ${why}` : ""}.`;
}
/** The stock note an accepted change left in the team record (a reviewed file is not a stock note). */
const acceptedPath = (record?: TeamInventoryRecord) => record?.receipt && !record.receipt.itemId.startsWith("artifact:") ? [record.receipt.path] : [];

export class TeamInventoryRuntime {
  private policy: DevicePolicy | null = null;
  private marker: Marker | null = null;
  private store?: FileTeamInventoryStore;
  private coordinator?: TeamInventoryCoordinator;
  private readonly writes = new AsyncLocalStorage<object>();
  private writeRuns = 0;
  private writesLost = false;
  private readonly execution = {};
  private readonly localSession = {};
  private readonly trustedContexts = new WeakMap<object, { principal: TeamInventoryPrincipal; tokenHash?: string; creatorId?: string;
    vaultDevice?: { deviceId: string; publicKey: string } }>();
  /** The one shared-folder scan in flight, and whether another was asked for while it ran. */
  private vaultScan?: Promise<VaultScanResult>;
  private vaultScanAgain = false;
  private readonly vaultWatch: Array<() => void> = [];
  /** A member's watch on its answers, and the Notice it shows for each new final answer (tests replace it). */
  private memberWatch?: { stop(): void; timer?: number | ReturnType<typeof setTimeout>; run: Promise<void> };
  readonly teamFilesChecked = new Set<() => void>();
  answerNotice: (message: string) => void = message => {
    // Some hosts provide a document before Obsidian's fragment helper is available.
    void import("./util/notify").then(({ notify }) => {
      const text = typeof createFragment === "function" ? createFragment() : teamInventoryHost().document?.createDocumentFragment();
      if (!text) return;
      text.append(message);
      notify.actionable(text);
    }).catch(() => {});
  };
  /** When each inbox file that did not parse was first seen; it is answered unreadable after ten minutes. */
  private readonly vaultUnparsed = new Map<string, number>();
  /** The record state this process last answered for each recorded request, so a scan rewrites only what changed. */
  private readonly vaultAnswered = new Map<string, string>();
  /** Requests answered at the door, keyed device/request; loaded from the private state folder by the first scan. */
  private vaultDoor?: Map<string, VaultDoorEntry>;
  /** Set while the hub turns team inventory off: a scan then runs no further pass. */
  private vaultClosing = false;
  private hubKeyCache?: { secret: string; publicKey: string; key: import("crypto").KeyObject };
  private otherHub=false;
  private vaultJoinWaiting = 0;
  private vaultMember: { asked: boolean; state: VaultDeviceStatus | "waiting" | "not-asked"; fingerprint: string | null; lastName?: string } =
    { asked: false, state: "not-asked", fingerprint: null };
  /** Tests move this clock to reach the unreadable and pruning limits. */
  vaultClock = () => Date.now();
  private unregister?: () => void;
  private stopped = false;
  private problem?: string;
  private notionService?: TeamInventoryNotionService;
  private readonly actions = new AsyncLocalStorage<unknown>();
  private readonly hostProofs = new WeakMap<object, {digest:string;expires:number}>();
  private readonly hostChallenges = new Map<string, {principalId:string;expires:number}>();
  private readonly notices: string[] = [];
  private configurationWork:Promise<void>=Promise.resolve();
  private configuring=false;
  /** The vault's closed record, read with the marker. */
  private closed: ClosedRecord | null = null;
  /** Set when the marker names a team that was turned off; see findStale. */
  private stale: { teamId: string; authorityId: string; closedAt: string } | null = null;
  /** The team hub's recorded vault folder while its reconnect still needs confirmation. */
  private hubAway?: string;
  private rebindWork?: Promise<{ running: boolean; message: string }>;
  /** closeTeam on a hub whose marker went missing checks this computer's own copy of the marker. */
  private closingWithoutMarker = false;
  /** Set only around endLostTeam's own delete of the team file: the one vault write a member makes to it. */
  private endingLostTeam = false;
  /** Passed by restoreMarker to resumeSetup, the one place this runtime creates the marker. */
  private readonly restoring = {};
  private constructor(readonly app: App, readonly vaultDirectory: string, readonly directory: string, private readonly root: string) {}

  static async open(app: App, options: { stateRoot?: string; vaultDirectory?: string } = {}): Promise<TeamInventoryRuntime> {
    const raw = options.vaultDirectory ?? (app.vault.adapter as { getBasePath?: () => string }).getBasePath?.();
    if (!raw) throw new Error("Team inventory runs only in a vault on a desktop computer. On other devices, send requests through the team's Notion queue.");
    const vaultDirectory = await fs.realpath(raw), root = options.stateRoot ?? join(homedir(), ".local", "state", "obsidian-molbio", "team-inventory");
    const directory = resolve(root, hash(vaultDirectory));
    if (directory === vaultDirectory || directory.startsWith(vaultDirectory + sep)) throw new Error("This computer's team settings folder must be outside the synced vault.");
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const stat = await fs.lstat(directory);
    const actualDirectory=await fs.realpath(directory);
    if (stat.isSymbolicLink() || !privateOwned(stat)) throw new Error("This computer's team settings folder must be private to you and cannot be a symbolic link.");
    if(actualDirectory===vaultDirectory || actualDirectory.startsWith(vaultDirectory+sep)) throw new Error("This computer's team settings folder leads inside the synced vault; it must be outside it.");
    const runtime = new TeamInventoryRuntime(app, vaultDirectory, directory, root);
    runtime.policy = await privateJson<DevicePolicy>(join(directory, "device.json"));
    if (runtime.policy && (runtime.policy.version !== 1 || runtime.policy.vaultDirectory !== vaultDirectory || !validMarker(runtime.policy.marker))) throw new Error("This computer's team settings belong to another vault folder or are damaged, so Team inventory did not open.");
    await runtime.refreshMarker();
    await runtime.findStale();
    const enrol = runtime.unenrolled() && !!runtime.marker && !runtime.isStale();
    if (runtime.isStale() && !runtime.policy) runtime.forgetPin();
    else if (runtime.marker || runtime.policy) runtime.pin();
    const rebound = enrol && await runtime.rebindMovedVault();
    if (enrol && !runtime.policy && !runtime.hubAway) {
      runtime.policy = { version: 1, deviceId: randomUUID(), vaultDirectory, marker: runtime.marker!, role: "follower", grants: [], protectedPaths: [] };
      await runtime.savePolicy();
    }
    runtime.unregister = registerTeamInventoryAccess(app.vault, { mode: () => runtime.mode(), protectedPaths: () => new Set(runtime.policy?.protectedPaths ?? []), acceptedSnapshot:()=>runtime.acceptedSnapshot(runtime.localContext(),true),forkResolutions:()=>runtime.forkResolutions(runtime.localContext()),
      staleMarker: () => runtime.isStale() && !runtime.policy,
      recordKnown: () => !runtime.applying && !!runtime.coordinator && runtime.knownFor === runtime.coordinator,
      problem: () => runtime.stateProblem(),
      assertWrite: () => {
        if (runtime.mode() === "single") return;
        if (!runtime.stopped && (runtime.writesLost ? runtime.writeRuns > 0 : runtime.writes.getStore() === runtime.execution)
          && (runtime.policy?.role === "authority" || runtime.endingLostTeam)) return;
        throw teamInventoryWriteRefusal(runtime.stateProblem());
      } });
    await runtime.refreshVaultMember().catch(() => {});
    const stop = runtime.unregister, unwatch = watchInventoryOwners(app.vault, () => runtime.mode() === "follower" && runtime.vaultMember.state === "approved");
    runtime.unregister = () => { unwatch(); stop(); };
    runtime.trustedContexts.set(runtime.localSession, { principal: { id: `device:${runtime.policy?.deviceId ?? "unconfigured"}`, displayName: "This device", role: runtime.policy?.role === "follower" ? "requester" : "admin" } });
    if (rebound) {
      await runtime.verifyRebound();
      return runtime;
    }
    if (runtime.mode() === "authority") await runtime.startAuthority();
    else if (runtime.policy?.role === "follower") await runtime.startMemberAnswers();
    return runtime;
  }
  private async startAuthority(): Promise<void> {
    try {
      await this.openAuthority("start");
      this.problem = undefined;
      this.startVaultRequests();
    } catch (error) {
      // A lease taken without recovery fails with EEXIST and names a private path; say who holds it instead.
      this.problem = (error as NodeJS.ErrnoException)?.code === "EEXIST" ? LEASE_HELD : error instanceof Error ? error.message : String(error);
      // The reload sentence already says the team hub stopped: it stands alone.
      this.notices.push(this.problem.startsWith("The team hub stopped") ? this.problem : `The team hub did not start on this computer. ${this.problem}`);
    }
  }
  /** Reconnect one matching device folder only after its old vault folder is gone. */
  private async rebindMovedVault(confirmHub = false): Promise<boolean> {
    if (!this.unenrolled()) return false;
    const marker = this.marker!, root = this.root;
    const matches: Array<{ directory: string; policy: DevicePolicy; diskAway: boolean }> = [];
    let names: string[];
    try { names = await fs.readdir(root); } catch { return false; }
    for (const name of names) {
      const directory = resolve(root, name);
      if (directory === this.directory || !/^[0-9a-f]{64}$/.test(name)) continue;
      let policy: DevicePolicy | null;
      try {
        const stat = await fs.lstat(directory);
        if (!stat.isDirectory() || stat.isSymbolicLink() || !privateOwned(stat)) continue;
        policy = await privateJson<DevicePolicy>(join(directory, "device.json"));
      } catch { continue; }
      if (!policy || policy.version !== 1 || !validMarker(policy.marker) || typeof policy.vaultDirectory !== "string") continue;
      if (policy.marker.teamId !== marker.teamId || policy.marker.authorityId !== marker.authorityId) continue;
      const oldPresent = await pathExists(policy.vaultDirectory);
      if (oldPresent) continue;
      const mount = mountRoot(policy.vaultDirectory);
      matches.push({ directory, policy, diskAway: policy.role === "authority" && (oldPresent || !!this.policy || !!mount && !await pathExists(mount)) });
    }
    if (matches.length > 1) {
      this.problem = `${matches.length} team settings folders for this team belong to vault folders that no longer exist, so Team inventory `
        + `reconnected none of them. Check the folders in ${root}.`;
      return false;
    }
    if (!matches.length) return false;
    const [{ directory, policy, diskAway }] = matches;
    if (diskAway && !confirmHub) {
      this.hubAway = policy.vaultDirectory;
      this.problem = this.policy || await pathExists(policy.vaultDirectory) ? TEAM_INVENTORY_REBIND_CONFIRM : `This vault looks like the team hub's vault, last used at ${policy.vaultDirectory}, but that disk is not connected. `
        + "If this is the same vault moved here, choose Reconnect as the team hub. If it is a copy, connect the original's disk first.";
      return false;
    }
    // The folder was checked at open; a link made since would send these removals and the catch's save elsewhere.
    const here = await fs.lstat(this.directory);
    if (!here.isDirectory() || here.isSymbolicLink() || !privateOwned(here)) throw new Error("This computer's team settings folder must be private to you and cannot be a symbolic link.");
    // Only an empty or unjoined destination is eligible; leave any unexpected files in place.
    // Reconcile both private draft files before removing either directory. Writing the merged
    // copy into the source folder first means a failed rename still leaves every distinct draft
    // at one or both original locations, never only in memory.
    const draftsPath = join(this.directory, "dashboard-drafts.json");
    const sourceDraftsPath = join(directory, "dashboard-drafts.json");
    const destinationDrafts = await privateBytes(draftsPath);
    const sourceDrafts = await privateBytes(sourceDraftsPath);
    if (sourceDrafts || destinationDrafts) {
      const empty = { drafts: [], reviews: [] };
      const merged = mergeTeamInventoryDashboardSavedStates(
        sourceDrafts ? parseTeamInventoryDashboardStateFile(sourceDrafts.toString("utf8")) : empty,
        destinationDrafts ? parseTeamInventoryDashboardStateFile(destinationDrafts.toString("utf8")) : empty,
      );
      await writePrivateJson(sourceDraftsPath, { version: 2, ...merged });
    }
    const destinationPolicy = this.policy;
    const reboundPolicy = { ...policy, vaultDirectory: this.vaultDirectory };
    // Stage, but do not activate, the rebound policy in the folder that will move.
    // A refused move therefore leaves the source folder's original path binding intact.
    const stagedPolicyName = "device-rebind.next.json";
    await writePrivateJson(join(directory, stagedPolicyName), reboundPolicy);
    const notion = join(this.directory, "notion");
    let removedNotion = false, movedDirectory = false, policyInstalled = false;
    try {
      await fs.rm(draftsPath, { force: true });
      if (destinationPolicy) await fs.rm(join(this.directory, "device.json"), { force: true });
      if (await pathExists(notion)) { await fs.rmdir(notion); removedNotion = true; }
      await fs.rmdir(this.directory);
      await fs.rename(directory, this.directory);
      movedDirectory = true;
      const moved = await fs.lstat(this.directory);
      if (!moved.isDirectory() || moved.isSymbolicLink() || !privateOwned(moved)) {
        throw new Error("This computer's team settings folder must be private to you and cannot be a symbolic link.");
      }
      await fs.rename(join(this.directory, stagedPolicyName), join(this.directory, "device.json"));
      policyInstalled = true;
      await syncTeamInventoryDirectory(this.directory);
    } catch (error) {
      // The merged drafts may remain in the source safely; they contain a
      // superset of both files. Restore its original path binding before return.
      let rollbackFailure: unknown;
      if (movedDirectory) {
        try {
          if (policyInstalled) await writePrivateJson(join(this.directory, "device.json"), policy);
          await fs.rename(this.directory, directory);
          movedDirectory = false;
        } catch (failure) {
          rollbackFailure = failure;
          // If the folder cannot go back, keep the destination coherent as the
          // moved authority rather than leaving an old-path policy at its new path.
          await writePrivateJson(join(this.directory, "device.json"), reboundPolicy).catch(() => {});
        }
      }
      await fs.rm(join(movedDirectory ? this.directory : directory, stagedPolicyName), { force: true }).catch(() => {});
      if (movedDirectory || rollbackFailure) {
        // Do not write the destination's old state over the merged source folder
        // when the directory itself could not be rolled back.
        this.policy = destinationPolicy;
        throw Object.assign(new Error("Reconnect failed after moving the private settings folder, and its automatic rollback also failed. The merged draft file was left intact; restart Obsidian before retrying.", { cause: rollbackFailure ?? error }),
          { teamInventoryStateMoved: true });
      }
      await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
      if (removedNotion) await fs.mkdir(notion, { recursive: true, mode: 0o700 });
      if (destinationDrafts) await fs.writeFile(draftsPath, destinationDrafts, { mode: 0o600 }).catch(() => {});
      if (destinationPolicy) await writePrivateJson(join(this.directory, "device.json"), destinationPolicy).catch(() => {});
      this.policy = destinationPolicy;
      throw error;
    }
    this.policy = reboundPolicy;
    refreshTeamInventoryKnownStockPaths(this.app.vault);
    this.notices.push(`This vault moved from ${policy.vaultDirectory} to ${this.vaultDirectory}. `
      + "Team inventory on this computer was reconnected.");
    return true;
  }
  /** After a rebind, run every check an open runs and fail the open, rather than record a problem, if one fails. */
  private async verifyRebound(): Promise<void> {
    try {
      const mode = this.mode();
      if (mode === "authority") {
        await this.openAuthority("start");
        await this.store!.readEvents();
      } else if (mode === "follower") {
        await this.configuration(() => this.verifyFollowerUnlocked());
      } else {
        throw new TeamInventoryAccessError(
          "The team settings found for this moved vault do not say whether this computer is the team hub or a member, so Team inventory did not open.");
      }
    } catch (error) {
      this.unregister?.();
      await this.store?.close().catch(() => {});
      throw error;
    }
  }
  /** Messages for the user, shown once by the plugin after open. */
  takeNotices(): string[] { return this.notices.splice(0); }
  localContext(): object { return this.localSession; }
  private unenrolled(): boolean {
    return !this.policy || this.policy.role === "follower" && !this.policy.hubKey
      && this.policy.marker.teamId === this.marker?.teamId && this.policy.marker.authorityId === this.marker?.authorityId;
  }
  /** Runs on the marker's vault "create" event. A late marker gets the checks open() makes: a stale marker is not
   * joined, and a moved vault is reconnected to its device folder before this computer is enrolled as a member. */
  async observeSharedMarker(): Promise<void> {
    await this.refreshMarker();
    if (!this.marker) return;
    await this.findStale();
    if (this.isStale() && !this.policy) {
      this.forgetPin();
      return;
    }
    this.pin();
    if (this.unenrolled()) {
      let rebound = false;
      try {
        rebound = await this.rebindMovedVault();
        if (rebound) await this.verifyRebound();
      } catch (error) {
        this.stopped = true;
        if (instances.has(this.app.vault)) instances.delete(this.app.vault);
        throw error;
      }
      if (!this.policy && !this.hubAway) {
        this.policy = { version: 1, deviceId: randomUUID(), vaultDirectory: this.vaultDirectory, marker: this.marker, role: "follower", grants: [], protectedPaths: [] };
        await this.savePolicy();
      }
      if (this.policy) this.trustLocalSession();
      if (rebound) return;
    }
    // A marker indexed after start makes this device the authority only now.
    if (this.mode() === "authority" && !this.coordinator && !this.store) await this.startAuthority();
    // One that became a member here also watches for its answers at once, as one that starts as a member does.
    else if (this.policy?.role === "follower") await this.startMemberAnswers();
  }
  /** Rereads the vault's marker and closed record so status() reflects them; the dashboard calls it before it renders. */
  async refreshTeamFiles(): Promise<void> {
    await this.refreshMarker();
    await this.findStale();
    if (!this.stopped && this.marker && !this.isStale() && this.unenrolled()) await this.observeSharedMarker();
    await this.refreshVaultState().catch(() => {});
    // A running team hub whose record is not known learns it again, so an unknown copy can be deleted.
    if (this.coordinator && this.knownFor !== this.coordinator && !this.stopped) await this.knowHeads();
    // The team hub also looks at the shared folder when the dashboard loads or Refresh is pressed.
    if (this.coordinator) this.kickVaultScan();
  }
  private trustLocalSession(): void {
    const role = this.policy?.role === "follower" ? "requester" : "admin";
    this.trustedContexts.set(this.localSession, { principal: { id: `device:${this.policy?.deviceId ?? "unconfigured"}`, displayName: "This device", role } });
  }
  private isStale(): boolean {
    return !!this.stale && !!this.marker && this.stale.teamId === this.marker.teamId && this.stale.authorityId === this.marker.authorityId;
  }
  private closedRecordFor(marker: Marker | undefined): ClosedRecord | null {
    const record = this.closed;
    return record && marker && record.teamId === marker.teamId && record.authorityId === marker.authorityId ? record : null;
  }
  /** A marker is stale when its team was turned off: the vault's closed record names it, or, on a computer that holds no
   * team settings for this vault, a <hash>.closed-* folder here holds that team. */
  private async findStale(): Promise<void> {
    this.stale = null;
    const marker = this.marker;
    // Between its turn-off record and the team file's delete, this computer's own turn-off is not an old
    // team file. A look taken in that moment (an open dialog follows the files) would pause the hub, and the
    // guard would then refuse the delete, leaving the turn-off half-way done.
    if (!marker || this.vaultClosing) return;
    const record = this.closedRecordFor(marker);
    if (record) {
      this.stale = { teamId: marker.teamId, authorityId: marker.authorityId, closedAt: record.closedAt };
      return;
    }
    if (this.policy) return;
    let names: string[];
    try { names = await fs.readdir(this.root); } catch { return; }
    for (const name of names) {
      const stamp = name.match(/^[0-9a-f]{64}\.closed-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
      if (!stamp) continue;
      let policy: DevicePolicy | null;
      try {
        const directory = resolve(this.root, name), stat = await fs.lstat(directory);
        if (!stat.isDirectory() || stat.isSymbolicLink() || !privateOwned(stat)) continue;
        policy = await privateJson<DevicePolicy>(join(directory, "device.json"));
      } catch { continue; }
      if (!policy || !validMarker(policy.marker) || policy.marker.teamId !== marker.teamId || policy.marker.authorityId !== marker.authorityId) continue;
      this.stale = { teamId: marker.teamId, authorityId: marker.authorityId, closedAt: `${stamp[1]}-${stamp[2]}-${stamp[3]}T${stamp[4]}:${stamp[5]}:${stamp[6]}Z` };
      return;
    }
  }
  /** Whether this hub's own team record ends with team-closed. Read without the lease when the hub is not running. */
  private async ledgerClosed(): Promise<boolean> {
    const closedEvent = (event: unknown) => (event as { type?: unknown } | null)?.type === "team-closed";
    if (this.store) return (await this.store.readEvents()).some(closedEvent);
    let raw = "";
    try { raw = await fs.readFile(join(this.directory, "coordinator", "receipts.jsonl"), "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    return raw.split("\n").some(line => {
      try {
        const entry: unknown = JSON.parse(line);
        return isTeamInput(entry) && closedEvent(entry.event);
      } catch { return false; }
    });
  }
  /** Local dashboard only. On the team hub, after its marker went missing without a turn off, writes the marker back
   * from this computer's own team settings and starts the hub as a normal start does. */
  async restoreMarker(): Promise<{ running: boolean; message: string }> {
    await this.refreshMarker();
    if (this.marker) throw new TeamInventoryRequestError("bad-request", "The team file is already in this vault, so nothing was put back.");
    const policy = this.policy;
    const fresh = await privateJson<DevicePolicy>(join(this.directory, "device.json"));
    if (this.stopped || !policy || policy.role !== "authority" || !policy.authorityKey || hash(policy.authorityKey) !== policy.marker.authorityId
      || !fresh || fresh.deviceId !== policy.deviceId || fresh.role !== "authority" || fresh.authorityKey !== policy.authorityKey
      || fresh.vaultDirectory !== this.vaultDirectory || fresh.marker.teamId !== policy.marker.teamId) {
      throw new TeamInventoryAccessError("Only the team hub can put the team file back. Ask the person who runs it.");
    }
    if (policy.setupComplete === false) throw new TeamInventoryAccessError(SETUP_UNFINISHED);
    if (await this.ledgerClosed()) {
      throw new TeamInventoryAccessError("Team inventory was turned off for this team, so its team file cannot be put back. Leave the team on this computer instead.");
    }
    await this.resumeSetup(this.restoring);
    if (this.coordinator) this.problem = undefined;
    else await this.startAuthority();
    return this.coordinator
      ? { running: true, message: "The team file is back and this computer is running the team hub." }
      : { running: false, message: `The team file is back, but the team hub did not start. ${this.stateProblem() ?? HUB_STOPPED}` };
  }
  /** Local dashboard only. Deletes a marker whose team was turned off (see findStale); refuses any other marker. */
  async removeStaleMarker(): Promise<void> {
    await this.refreshMarker();
    await this.findStale();
    if (!this.marker || !this.isStale()) throw new TeamInventoryRequestError("bad-request", "This vault's team file belongs to a running team, so it was not removed.");
    if (this.policy) throw new TeamInventoryAccessError("This computer still holds settings for the old team. Leave the team in Team inventory first, then remove the old team file.");
    const file = this.app.vault.getAbstractFileByPath(TEAM_INVENTORY_MARKER);
    if (file) await this.app.vault.delete(file);
    this.marker = null;
    this.stale = null;
    this.forgetPin();
  }
  /** Local dashboard only. Reconnects the hub's settings after the existing moved-vault confirmation. */
  rebindAsHub(): Promise<{ running: boolean; message: string }> {
    return this.rebindWork ??= this.rebindAsHubOnce().finally(() => { this.rebindWork = undefined; });
  }
  private async rebindAsHubOnce(): Promise<{ running: boolean; message: string }> {
    await this.refreshMarker();
    if (this.stopped || !this.unenrolled() || !this.marker || !this.hubAway) {
      throw new TeamInventoryRequestError("bad-request", "There is no team hub waiting to be reconnected in this vault.");
    }
    this.problem = undefined;
    const found = await this.rebindMovedVault(true); // A file error thrown here leaves the button for another try.
    this.hubAway = undefined;
    if (!found || !this.policy) {
      throw new Error(this.problem ?? "The team hub's settings for this vault were not found, so nothing was reconnected.");
    }
    this.trustLocalSession();
    // A helper first opened while this runtime was the temporary follower has no
    // authority coordinator. Recreate it against the rebound hub state instead of
    // retaining follower-only behavior until Obsidian restarts.
    this.notionService = undefined;
    await this.startAuthority();
    return this.coordinator
      ? { running: true, message: "Reconnected: this computer is the team hub again." }
      : { running: false, message: `Reconnected, but the team hub did not start. ${this.stateProblem() ?? HUB_STOPPED}` };
  }
  private pin(): void {
    pinTeamInventoryVault(this.app.vault);
    try { teamInventoryHost().localStorage?.setItem(teamInventoryDevicePinKey(this.app), "1"); } catch { /* Private device policy remains the authorization record. */ }
  }
  private savePolicy(): Promise<void> { refreshTeamInventoryKnownStockPaths(this.app.vault); return writePrivateJson(join(this.directory, "device.json"), this.policy && { ...this.policy, marker: cleanMarker(this.policy.marker) }); }
  private async readTeamFile(file: TFile): Promise<string> {
    if (file.stat.size > VAULT_REQUEST_MAX_BYTES) return "";
    const path = (this.app.vault.adapter as { getFullPath?: (path: string) => string }).getFullPath?.(file.path);
    if (path) {
      const read = await readVaultRequestFile(path);
      if ("text" in read) return read.text;
      if (unreadYet(read)) throw new Error();
      return "";
    }
    const text = await this.app.vault.read(file);
    return Buffer.byteLength(text, "utf8") > VAULT_REQUEST_MAX_BYTES ? "" : text;
  }
  private async refreshMarker(retry = true): Promise<void> {
    this.closed = await this.readClosedRecord();
    const file = this.app.vault.getAbstractFileByPath(TEAM_INVENTORY_MARKER);
    if (!file) { this.marker = null; return; }
    // Wait once for an in-place sync write; callers still await this check before changing stock.
    // One that is listed and cannot be read (not downloaded, read offline) reads as not here yet.
    // A computer with saved settings keeps the team file it already trusts, so a team hub goes on answering.
    let text: string, value: unknown = null, parsed = false;
    if (!isTeamFile(file)) throw new Error(`The team file ${TEAM_INVENTORY_MARKER} in this vault is damaged, so stock changes are paused. Ask the person who runs the team hub to replace it.`);
    try { text = await this.readTeamFile(file); } catch { this.marker ??= this.policy?.marker ?? null; return; }
    try { value = JSON.parse(text); parsed = true; } catch { /* damaged, as below */ }
    if (!parsed && retry) { await new Promise<void>(resolve => teamInventoryHost().setTimeout(resolve, 500)); return this.refreshMarker(false); }
    if (!validMarker(value)) throw new Error(`The team file ${TEAM_INVENTORY_MARKER} in this vault is damaged, so stock changes are paused. Ask the person who runs the team hub to replace it.`);
    this.marker = cleanMarker(value);
  }
  /** A damaged or unreadable closed record counts as none: a member then needs the team name to leave. */
  private async readClosedRecord(): Promise<ClosedRecord | null> {
    const file = this.app.vault.getAbstractFileByPath(CLOSED_RECORD);
    if (!file || !isTeamFile(file)) return null;
    try {
      const value: unknown = JSON.parse(await this.readTeamFile(file));
      if (!validClosedRecord(value)) return null;
      const policy = this.policy;
      if (!this.stopped && policy?.role === "authority" && value.teamId === policy.marker.teamId && value.authorityId === policy.marker.authorityId && !await this.ledgerClosed()) {
        await this.writing(() => this.app.vault.delete(file));
        console.warn("[molbio] removed a false team turn-off record");
        return null;
      }
      if (!this.stopped && !this.vaultClosing && policy?.role === "authority" && value.teamId === policy.marker.teamId && value.authorityId === policy.marker.authorityId
        && !vaultVerify("closed", { ...value }, this.hubSigner().publicKey)) return await this.writeClosedRecord();
      if (policy?.role === "follower" && policy.hubKey && !vaultVerify("closed", { ...value }, policy.hubKey)) return null;
      return { teamId: value.teamId, authorityId: value.authorityId, teamName: value.teamName, closedAt: value.closedAt };
    } catch { return null; }
  }
  mode(): TeamInventoryAccessMode {
    if (this.stopped) return "unavailable";
    // A stale marker does not make this a team vault; settings still held for the old team keep it paused.
    if (this.isStale()) return this.policy ? "unavailable" : "single";
    if (!this.marker && !this.policy) return "single";
    if (!this.marker || !this.policy || this.marker.teamId !== this.policy.marker.teamId || this.marker.authorityId !== this.policy.marker.authorityId) return "unavailable";
    if (this.policy.role === "follower") return "follower";
    return this.policy.authorityKey && hash(this.policy.authorityKey) === this.marker.authorityId ? "authority" : "unavailable";
  }
  private configuration<T>(run:()=>Promise<T>):Promise<T> {
    const result=this.configurationWork.then(run,run);this.configurationWork=result.then(()=>undefined,()=>undefined);return result;
  }
  private verifyAuthority() {return this.configuration(()=>this.verifyAuthorityUnlocked());}
  private async verifyAuthorityUnlocked() {
    if (this.stopped) throw new TeamInventoryAccessError("Team inventory is closing.");
    await this.refreshMarker();
    const marker = this.marker ?? (this.closingWithoutMarker ? this.policy?.marker : undefined);
    const fresh = await privateJson<DevicePolicy>(join(this.directory, "device.json"));
    if (!fresh || !marker || fresh.role !== "authority" || fresh.deviceId !== this.policy?.deviceId || !fresh.authorityKey
      || hash(fresh.authorityKey) !== marker.authorityId || fresh.marker.teamId !== marker.teamId || fresh.vaultDirectory !== this.vaultDirectory
      || (this.marker ? this.mode() !== "authority" : this.stopped)) throw new TeamInventoryAccessError();
    this.policy = fresh;
    return { authorityId: marker.authorityId, deviceId: fresh.deviceId };
  }
  private async verifyFollowerUnlocked() {
    if(this.stopped)throw new TeamInventoryAccessError("Team inventory is closing.");
    await this.refreshMarker();const fresh=await privateJson<DevicePolicy>(join(this.directory,"device.json"));
    if(!fresh || fresh.role!=="follower" || fresh.deviceId!==this.policy?.deviceId || fresh.vaultDirectory!==this.vaultDirectory || !this.marker || fresh.marker.teamId!==this.marker.teamId || fresh.marker.authorityId!==this.marker.authorityId) throw new TeamInventoryAccessError("This computer's member settings or the vault's team file changed. Open Team inventory and check this computer's team connection.");
    this.policy=fresh;return fresh;
  }
  private authenticate(context: unknown): TeamInventoryPrincipal {
    const trusted = context && typeof context === "object" ? this.trustedContexts.get(context) : undefined;
    if (!trusted) throw new Error("Team inventory could not tell who sent this request. Send it from Team inventory or with a personal team token.");
    if (trusted.vaultDevice) {
      const { deviceId, publicKey } = trusted.vaultDevice, device = this.approvedVaultDevice(deviceId);
      if (!device || device.publicKey !== publicKey) throw new Error("This member computer is no longer approved for shared-folder requests.");
      return { id: `${MEMBER_DEVICE}${deviceId}`, displayName: device.displayName, role: "requester" };
    }
    if (trusted.tokenHash || trusted.creatorId) {
      const grant = this.policy?.grants.find(candidate => candidate.id === trusted.principal.id
        && (!trusted.tokenHash || candidate.tokenHash === trusted.tokenHash)
        && (!trusted.creatorId || candidate.notionCreatorIds.includes(trusted.creatorId)));
      if (!grant) throw new Error("This team token was revoked. Ask a team admin for a new one.");
      return { id: grant.id, displayName: grant.displayName, role: grant.role };
    }
    return trusted.principal;
  }
  /** The principal behind a trusted context: a bridge context, a Notion creator context or the local session.
   * Throws when the context is unknown or its credential was revoked. */
  principalOf(context: unknown): TeamInventoryPrincipal { return this.authenticate(context); }
  bridgeContext(token: string | undefined): object {
    if (!token || token.length > 512) throw new Error("A personal team token is required for this action.");
    const grant = this.policy?.grants.find(candidate => candidate.tokenHash && sameSecret(token, candidate.tokenHash));
    if (!grant) throw new Error("This team token is not recognized or was revoked. Ask a team admin for a new one.");
    const context = {};
    this.trustedContexts.set(context, { principal: { id: grant.id, displayName: grant.displayName, role: grant.role }, tokenHash: grant.tokenHash });
    return context;
  }
  /** "start" takes over a lease whose owner is provably dead; "confirmed" is the Recover command. */
  /** One open at a time. Setup creates the team marker, and the marker's create event asks for a start while setup's
   * own open is still running; a second open would meet the first one's lease and report another window that does
   * not exist. A caller that arrives during an open waits for that open, and a hub that is already open opens nothing. */
  private opening?: Promise<void>;
  private openAuthority(recover: "none" | "start" | "confirmed" = "none"): Promise<void> {
    if (this.opening) return this.opening;
    if (this.store && this.coordinator) return Promise.resolve();
    const opening: Promise<void> = (async () => {
      const { deviceId } = await this.verifyAuthority();
      this.store = await FileTeamInventoryStore.open(join(this.directory, "coordinator"),
        { recoverStaleOwner: recover !== "none", ownerConfirmed: recover === "confirmed", deviceId });
      // A crash between an entry and its saved head leaves one complete entry, chained to that head, past it. Save it.
      await this.store.inspectPersistence().then(async review => { if (!review.incompleteTail && review.past === 1) { await this.store!.repairPersistence(review);
        console.debug("[molbio] The team hub finished saving the last entry of its team record, which Obsidian wrote before it stopped."); } }).catch(() => {});
      this.coordinator = this.newCoordinator(this.store);
      await this.knowHeads();
    })().finally(() => {
      if (this.opening === opening) this.opening = undefined;
    });
    this.opening = opening;
    return opening;
  }
  private newCoordinator(store: FileTeamInventoryStore): TeamInventoryCoordinator {
    return new TeamInventoryCoordinator({store,beforeRequest:record=>this.answerElsewhere(record),
      executor: createTeamInventoryVaultExecutor(this.app, { withExecutionContext: run => this.writing(run) }),
      security: { assertAuthority: () => this.verifyAuthority(), authenticate: async context => this.authenticate(context) } });
  }
  async enable(name: string): Promise<void> {
    if(this.configuring)throw new Error("Team inventory setup is already running.");this.configuring=true;
    try {await this.enableOnce(name);}finally{this.configuring=false;}
  }
  private async enableOnce(name:string):Promise<void> {
    if (this.marker || this.policy) throw new Error("This vault already belongs to a team, so it cannot get a second team hub. Open Team inventory to check this computer's connection.");
    if (!name.trim() || name.trim().length > 160) throw new Error("Enter a team inventory name of at most 160 characters.");
    const { collectInventoryIndexAsync } = await import("./inventory-index-collector");
    const index = await collectInventoryIndexAsync(this.app, new Map(), { strict: true, canonical: true });
    if (index.quarantined.length) throw new Error("Fix the unreadable or duplicate inventory notes listed in Health, then turn on team inventory.");
    for (const file of listInventoryOperationJournalFiles(this.app.vault)) {
      const record = parseInventoryOperationJournalMarkdown(await this.app.vault.read(file as never), file.path);
      if (!record || !["committed", "rolled-back"].includes(record.phase)) throw new Error("Finish or review the unfinished inventory changes, then turn on team inventory.");
    }
    const authorityKey = randomBytes(32).toString("base64url");
    const marker: Marker = { version: 1, teamId: randomUUID(), name: name.trim(), authorityId: hash(authorityKey), createdAt: new Date().toISOString() };
    const enrollment = [];
    for (const item of index.items) {
      const file = this.app.vault.getAbstractFileByPath(item.path)!;
      enrollment.push({path:item.path,revision:computeVaultRevision(await this.app.vault.read(file as never)),requestId:`enroll:${randomUUID()}`});
    }
    this.policy = { version: 1, deviceId: randomUUID(), vaultDirectory: this.vaultDirectory, marker, role: "authority", authorityKey, grants: [], protectedPaths: index.items.map(item => item.path), enrollment, setupComplete:false };
    await this.savePolicy(); this.marker = marker; this.pin();
    this.trustedContexts.set(this.localSession, { principal: { id: `device:${this.policy.deviceId}`, displayName: "This device", role: "admin" } });
    await this.resumeSetup();
  }
  /** Also the one place the marker is created: restoreMarker passes its private token, after its own checks, to write
   * the marker back from this computer's settings and stop there. */
  async resumeSetup(restoring?: object): Promise<void> {
    const restore = restoring !== undefined && restoring === this.restoring;
    if (!this.policy || this.policy.role !== "authority" || (!restore && this.policy.setupComplete !== false)) throw new Error("There is no interrupted setup to resume on this computer.");
    await this.refreshMarker();
    if (this.marker && (this.marker.teamId !== this.policy.marker.teamId || this.marker.authorityId !== this.policy.marker.authorityId)) throw new Error("The vault's team file now names another team or team hub, so setup cannot continue.");
    this.marker = this.policy.marker;
    await this.writing(async () => {
      if (!this.app.vault.getAbstractFileByPath("_molbio")) await this.app.vault.createFolder("_molbio");
      if (!this.app.vault.getAbstractFileByPath(TEAM_INVENTORY_MARKER)) await this.app.vault.create(TEAM_INVENTORY_MARKER, JSON.stringify(this.marker, null, 2));
    });
    if (restore) return;
    if (!this.coordinator) await this.openAuthority();
    const existing=await this.coordinator!.list(this.localSession);
    for (const item of this.policy.enrollment ?? []) {
      const accepted=existing.find(record=>record.request.requestId===item.requestId && record.status==="accepted");
      if(accepted) {
        const command=accepted.request.command,file=this.app.vault.getAbstractFileByPath(item.path);
        const source=file?await this.app.vault.read(file as never):null;
        if(command.kind!=="adopt" || command.path!==item.path || command.reviewedRevision!==item.revision || accepted.receipt?.afterRevision!==item.revision || source===null || computeVaultRevision(source)!==item.revision)throw new Error(`${item.path} changed during setup. Choose Review interrupted setup to check it, then Resume setup.`);
        continue;
      }
      const result=await this.coordinator!.resolve(this.localSession, { requestId: item.requestId, path: item.path, action: "adopt", reviewedRevision: item.revision, reason: item.reason??"Added to team inventory at setup." });
      if(result.status!=="accepted")throw new Error(`Setup could not record ${item.path}: ${(result.error??result.status).replace(/\.$/,"")}. Choose Review interrupted setup to check it.`);
    }
    await this.coordinator!.recordLinkedPlasmids(this.localSession, true);
    this.policy.setupComplete=true;await this.savePolicy();
    this.startVaultRequests();
  }
  /** markerMissing: this computer holds team state but the vault has no shared marker; stock changes stay blocked
   * until someone here runs leaveTeam. */
  status() {
    const markerMissing = !this.stopped && !!this.policy && !this.app.vault.getAbstractFileByPath(TEAM_INVENTORY_MARKER);
    // With the marker gone, the name from the marker this computer last saw (and only the name) lets the status box name the team.
    const lastSeen: { name: string; teamId?: string; notionQueueUrl?: string } | null = markerMissing && this.policy ? { name: this.policy.marker.name } : null;
    return { mode: this.mode(), team: this.marker ? { name: this.marker.name, teamId: this.marker.teamId, notionQueueUrl: this.marker.notionQueueUrl } : lastSeen,
    markerMissing,
    actor: this.trustedContexts.get(this.localSession)?.principal, problem: this.stateProblem(), otherHub:this.otherHub?OTHER_HUB:undefined, configured: !!this.policy, enrollmentPending:this.policy?.setupComplete===false, canOperate: this.mode() === "authority" && !!this.coordinator && this.policy?.setupComplete!==false,
    ...this.repairState(),
    principals: this.policy?.grants.map(({ tokenHash: _tokenHash, ...grant }) => grant) ?? [],
    vaultRequests: this.vaultRequestStatus() }; }
  /** canRestoreMarker: restoreMarker applies (the hub, marker missing). leaveNeedsTeamName: leaveTeam needs the team
   * name. staleMarker: the marker's team was turned off (removeStaleMarker). canRebindAsHub: rebindAsHub applies. */
  private repairState() {
    const markerMissing = !this.stopped && !!this.policy && !this.app.vault.getAbstractFileByPath(TEAM_INVENTORY_MARKER);
    return {
      canRestoreMarker: markerMissing && this.policy?.role === "authority" && this.policy.setupComplete !== false,
      leaveNeedsTeamName: !!this.policy && (this.policy.role === "authority" || !this.closedRecordFor(this.policy.marker)),
      staleMarker: !this.stopped && this.isStale(),
      canRebindAsHub: !this.stopped && !!this.hubAway && this.unenrolled(),
      // The vault's team file names another team or team hub than this computer's settings. `formerHub` is set
      // when this computer was that team's hub.
      replacedTeam: this.policy && this.replacedTeam() ? { name: this.marker!.name, previous: this.policy.marker.name, ...(this.policy.role === "authority" ? { formerHub: true } : {}) } : null,
    };
  }
  private replacedTeam(): boolean {
    const policy = this.policy, marker = this.marker;
    return !this.stopped && !!policy && !!marker && !this.isStale() && !!this.app.vault.getAbstractFileByPath(TEAM_INVENTORY_MARKER)
      && (marker.teamId !== policy.marker.teamId || marker.authorityId !== policy.marker.authorityId);
  }
  /** Why this computer cannot change stock now, as one sentence with what to do; undefined when it can. */
  private stateProblem(): string | undefined {
    if (!this.stopped && this.isStale()) {
      return `This vault has an old team file for ${this.marker!.name}, which was turned off on ${day(this.stale!.closedAt)}. `
        + (this.policy ? "Leave the team on this computer, then remove the old team file." : "Remove the old team file to keep using this vault on its own.");
    }
    if (this.problem) return this.problem;
    if (this.stopped) return "Team inventory stopped on this computer. Restart Obsidian to start it again.";
    if (this.policy && !this.app.vault.getAbstractFileByPath(TEAM_INVENTORY_MARKER)) {
      if (this.policy.role === "authority") return this.closedRecordFor(this.policy.marker)
        ? "Turning off team inventory did not finish on this computer. On the Access tab, type the team name and turn it off again."
        : this.policy.setupComplete === false ? SETUP_UNFINISHED : MARKER_MISSING_HUB;
      const closed = this.closedRecordFor(this.policy.marker);
      if (!closed) return MARKER_MISSING_MEMBER;
      return `The team hub turned team inventory off for ${closed.teamName} on ${day(closed.closedAt)}. `
        + "Leave the team in Team inventory to use this vault on its own.";
    }
    const mode = this.mode();
    if (mode === "unavailable") {
      if (!this.marker) return `The team file ${TEAM_INVENTORY_MARKER} is missing from this vault, so stock changes are paused. `
        + "If sync is still bringing the vault in, wait; if the team was turned off, leave the team in Team inventory.";
      if (!this.policy) return "This computer has not joined the team in this vault yet. Reopen Team inventory to join it.";
      return "This vault's team file no longer matches this computer's team settings, so stock changes are paused. "
        + "Ask the person who runs the team hub whether the team was set up again.";
    }
    if (mode === "authority" && this.policy?.setupComplete === false) return SETUP_UNFINISHED;
    if (mode === "authority" && !this.coordinator) return HUB_STOPPED;
  }
  private authority(): TeamInventoryCoordinator {
    if (this.coordinator && this.policy?.setupComplete !== false) return this.coordinator;
    const mode = this.mode();
    if (mode === "follower") throw new TeamInventoryAccessError(`Only the team hub can do this. This computer is a member of ${this.marker?.name ?? "the team"}.`);
    if (mode === "single") throw new TeamInventoryAccessError("Team inventory is off in this vault. Turn it on in Team inventory first.");
    throw new TeamInventoryAccessError(this.stateProblem() ?? HUB_STOPPED);
  }
  async list(context: unknown) { return this.authority().list(context); }
  /** A use, a restock or an edit may name only a note that is stock on the team hub. Recording a request protects its
   * note from direct edits, so a request that named any other note would lock that note on this computer. */
  private async assertStockNote(path: string): Promise<void> {
    // A note already in the team record stays a valid target while its file is missing or damaged: the request
    // then waits until that change is reviewed.
    if (isTeamInventoryKnownStockPath(this.app.vault, path)) return;
    const file = this.app.vault.getAbstractFileByPath(path);
    let stock = false;
    if (file && !("children" in (file as object))) {
      try {
        parseInventoryItemMarkdown(await this.app.vault.read(file as never), path);
        stock = isCanonicalInventoryStockPath(path, vaultExportRoots(this.app));
      } catch {
        stock = false;
      }
    }
    if (!stock) {
      throw new TeamInventoryRequestError("bad-request", "This request does not name a stock note in this vault. Choose a stock note, then send the request.");
    }
  }
  async submit(context: unknown, input: { requestId: string; command: TeamInventoryCommand; basedOn?: { path: string; revision: VaultRevision } }) {
    const authority = this.authority();
    const command = input?.command;
    if (command?.kind === "use" || command?.kind === "restock" || command?.kind === "edit") {
      this.principalOf(context); // Only a known caller learns whether a path is a stock note.
      const path = teamInventoryKnownPath(this.app.vault, String(command.path ?? ""));
      input = { ...input, command: { ...command, path },
        ...(input.basedOn ? { basedOn: { ...input.basedOn, path: teamInventoryKnownPath(this.app.vault, input.basedOn.path) } } : {}) };
      await this.assertStockNote(String((input.command as { path?: unknown }).path ?? ""));
    }
    // A request never makes a path known. The team record's paths are in protectedPaths already (knowHeads),
    // and a path it comes to know is remembered when that change is applied.
    return authority.submit(context, input);
  }
  async preview(context: unknown, requestId: string) { return this.authority().preview(context, requestId); }
  async apply(context: unknown, requestId: string, token?: string) {
    const revision = token === undefined ? undefined : /^sha256:[0-9a-f]{64}$/.test(token) ? token as `sha256:${string}` : (() => { throw new Error("This preview is no longer valid. Preview the request again."); })();
    return this.keeping(async () => [await this.answeringVault(this.authority().apply(context, requestId, revision))]).then(([result]) => result);
  }
  async recover(context: unknown) { return this.keeping(() => this.answeringVault(this.authority().recover(context))); }
  /** Operator or admin, on the team hub only. See TeamInventoryCoordinator.decline. */
  async decline(context: unknown, input: { requestId: string; reason: string }) { return this.answeringVault(this.authority().decline(context, input)); }
  /** A decision may answer a shared-folder request: look at the folder again once it is recorded. */
  private async answeringVault<T>(work: Promise<T>): Promise<T> {
    const result = await work;
    this.kickVaultScan();
    return result;
  }
  /** Requests by state on a running team hub; null on a member or before the hub runs. */
  async requestCounts(): Promise<Record<TeamInventoryStatus, number> | null> {
    if (this.mode() !== "authority" || !this.coordinator) return null;
    const counts: Record<TeamInventoryStatus, number> = { pending: 0, accepted: 0, conflict: 0, failed: 0, declined: 0 };
    for (const record of await this.coordinator.list(this.localSession)) counts[record.status]++;
    return counts;
  }
  async compare(context: unknown, path: string) { return this.authority().compare(context, path); }
  async resolve(context: unknown, input: Parameters<TeamInventoryCoordinator["resolve"]>[1]) { return this.keeping(async () => [await this.authority().resolve(context, input)]).then(([result]) => result); }
  async acknowledgeFork(context:unknown,input:Parameters<TeamInventoryCoordinator["acknowledgeFork"]>[1]) {return this.authority().acknowledgeFork(context,input);}
  async forkResolutions(context:unknown) {return this.authority().listForkResolutions(context);}
  async acceptedSnapshot(context:unknown,holdPlasmids=false) {return this.authority().acceptedSnapshot(context,holdPlasmids);}
  private async rememberPath(...paths: string[]): Promise<void> {
    if (paths.every(path => this.policy?.protectedPaths.includes(path))) return;
    return this.configuration(async()=>{await this.verifyAuthorityUnlocked();const fresh=[...new Set(paths)].filter(path=>!this.policy?.protectedPaths.includes(path));if (this.policy && fresh.length) { this.policy.protectedPaths.push(...fresh); await this.savePolicy(); }});
  }
  /** The team record decides which stock notes are known. Every path it accepted joins protectedPaths: at each open,
   * and after each accepted change. Until the open's pass succeeds, and while a change is applied, the hub's guard knows no
   * unknown note, so it refuses every delete in stock scope. So does a hub whose save of an accepted path failed. */
  private knownFor?: TeamInventoryCoordinator;
  private applying = 0;
  private async knowHeads(): Promise<void> {
    const coordinator = this.coordinator;
    try { await this.rememberPath(...(await coordinator!.list(this.localSession)).flatMap(acceptedPath)); this.knownFor = coordinator; } catch { /* Fail closed. */ }
  }
  private async keeping(work: () => Promise<TeamInventoryRecord[]>): Promise<TeamInventoryRecord[]> {
    this.applying++;
    try {
      const results = await work().catch(async error => {
        // A receipt may already be durable when finishing its ownership write fails.
        this.knownFor = undefined;
        if (this.coordinator) await this.knowHeads();
        throw error;
      });
      await this.rememberPath(...results.flatMap(acceptedPath)).catch(error => { this.knownFor = undefined; throw error; });
      return results;
    } finally { this.applying--; }
  }
  async issuePrincipal(input: { id: string; displayName: string; role: Grant["role"]; notionCreatorIds?: string[]; notionHost?:boolean }): Promise<{ token: string; principal: Omit<Grant, "tokenHash"> }> {
    return this.configuration(async()=>{
    await this.verifyAuthorityUnlocked();
    if(this.policy?.setupComplete===false && input.role!=="admin")throw new Error("Finish team inventory setup before adding requesters or operators.");
    if (!/^[a-zA-Z0-9._:@-]{1,128}$/.test(input.id) || !input.displayName.trim() || !["requester", "operator", "admin"].includes(input.role)) throw new Error("A teammate ID, name and supported role are required.");
    if (this.policy!.grants.some(grant => grant.id === input.id)) throw new Error("This teammate ID already exists; revoke it before issuing a replacement.");
    const creatorIds=[...new Set(input.notionCreatorIds ?? [])];
    if (creatorIds.some(id=>!/^[-a-zA-Z0-9]{1,128}$/.test(id) || this.policy!.grants.some(grant=>grant.notionCreatorIds.includes(id)))) throw new Error("A Notion user ID is invalid or already linked to another teammate.");
    const token = randomBytes(32).toString("base64url");
    const principal = { id: input.id, displayName: input.displayName.trim(), role: input.role, notionCreatorIds: creatorIds, notionHost:input.notionHost===true };
    this.policy!.grants.push({ ...principal, tokenHash: hash(token) }); await this.savePolicy();
    return { token, principal };
    });
  }
  /** Removes the grant and its token file, so the same ID can be issued again. */
  async revokePrincipal(id: string): Promise<void> {
    return this.configuration(async () => {
      await this.verifyAuthorityUnlocked();
      const existed = this.policy!.grants.some(grant => grant.id === id);
      this.policy!.grants = this.policy!.grants.filter(grant => grant.id !== id);
      await this.savePolicy();
      if (!existed || typeof id !== "string" || !/^[a-zA-Z0-9._@-]{1,128}$/.test(id) || id === "." || id === "..") return;
      // A token is a secret: unlink it rather than keep a copy in the system trash.
      await unlinkIfPresent(join(this.directory, "credentials", `${id}.token`));
    });
  }
  /** Invoked only by a local app command, never by the bridge credential. */
  async createLocalAgentCredential(role:"operator"|"admin",notionHost=false):Promise<{path:string;principalId:string}> {
    return this.persistCredential({id:`local-agent-${randomUUID()}`,displayName:notionHost?"Trusted local Notion host":"Local agent",role,notionHost});
  }
  /** Local-app action only: grants this follower's agent queue access, never authority. */
  async createLocalFollowerCredential(notionHost=false):Promise<{path:string;principalId:string}> {
    return this.configuration(async()=>{
      await this.verifyFollowerUnlocked();queueSource(this.marker);
      const directory=join(this.directory,"credentials");await fs.mkdir(directory,{recursive:true,mode:0o700});
      const stat = await fs.lstat(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink() || !privateOwned(stat)) {
        throw new Error("This computer's token folder must be private to you and cannot be a symbolic link.");
      }
      const id=`follower-agent-${randomUUID()}`,token=randomBytes(32).toString("base64url"),path=join(directory,`${id}.token`);
      const file=await fs.open(path,"wx",0o600);
      try {await file.writeFile(token+"\n");await file.sync();}finally{await file.close();}
      try {this.policy!.grants.push({id,displayName:notionHost?"Local member Notion host":"Local member agent",role:"requester",notionCreatorIds:[],notionHost,tokenHash:hash(token)});await this.savePolicy();}
      catch(error){await fs.unlink(path).catch(()=>{});throw error;}
      return {path,principalId:id};
    });
  }
  /** Revocation is local-only; previously returned context objects are revalidated. */
  async revokeLocalFollowerCredential(principalId:string):Promise<void> {
    return this.configuration(async()=>{
      await this.verifyFollowerUnlocked();
      if(!/^follower-agent-[0-9a-f-]{36}$/i.test(principalId))throw new Error("Name one of this computer's agent tokens to revoke.");
      const grant=this.policy!.grants.find(entry=>entry.id===principalId && entry.role==="requester");if(!grant)throw new Error("That agent token is not on this computer.");
      this.policy!.grants=this.policy!.grants.filter(entry=>entry!==grant);await this.savePolicy();
      await unlinkIfPresent(join(this.directory,"credentials",`${principalId}.token`));
    });
  }
  /** Admin-only selection. The marker shares a queue identifier, never credentials. */
  async setNotionQueue(context:unknown,notionQueueUrl:string) {
    return this.configuration(async()=>{
      await this.verifyAuthorityUnlocked();if(this.authenticate(context).role!=="admin")throw new Error("Only a team admin can choose the team's Notion queue.");
      const match=typeof notionQueueUrl==="string"?notionQueueUrl.match(/^collection:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i):null;
      if(!match)throw new Error("Select a canonical Notion data source URL (collection://UUID).");
      const path=TEAM_INVENTORY_MARKER,file=this.app.vault.getAbstractFileByPath(path);if(!isTeamFile(file))throw new Error("The vault's team file is missing. Open Team inventory to check this computer's connection.");
      const before=await this.app.vault.read(file),revision=computeVaultRevision(before),next={...this.marker!,notionQueueUrl:`collection://${match[1].toLowerCase()}`};
      const stored: unknown = Buffer.byteLength(before, "utf8") <= VAULT_REQUEST_MAX_BYTES ? JSON.parse(before) : null;
      const shared = isTeamInput(stored) ? { ...stored, ...next } : next;
      const text = JSON.stringify(shared, null, 2) + "\n";
      await this.writing(()=>this.app.vault.process(file,latest=>{if(computeVaultRevision(latest)!==revision)throw new Error("The vault's team file changed while the queue was being saved. Choose the queue again.");return Buffer.byteLength(text,"utf8")<=VAULT_REQUEST_MAX_BYTES?text:JSON.stringify(next,null,2)+"\n";}));
      this.marker=next;this.policy!.marker=next;await this.savePolicy();return {notionQueueUrl:next.notionQueueUrl};
    });
  }
  private async persistCredential(input:Parameters<TeamInventoryRuntime["issuePrincipal"]>[0]):Promise<{path:string;principalId:string}> {
    const id=input.id,directory=join(this.directory,"credentials");
    await fs.mkdir(directory,{recursive:true,mode:0o700});
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || !privateOwned(stat)) {
      throw new Error("This computer's token folder must be private to you and cannot be a symbolic link.");
    }
    if(!/^[a-zA-Z0-9._@-]{1,128}$/.test(id) || id==="." || id==="..")throw new Error("An agent ID can use only letters, digits, dots, underscores, @ and hyphens.");
    const path=join(directory,`${id}.token`),issued=await this.issuePrincipal(input);
    try {const file=await fs.open(path,"wx",0o600);try{await file.writeFile(issued.token+"\n");await file.sync();}finally{await file.close();}}
    catch(error){await this.revokePrincipal(id);throw error;}
    return {path,principalId:id};
  }
  async managePrincipal(context:unknown,action:"issue"|"revoke",input:unknown) {
    await this.verifyAuthority();if(this.authenticate(context).role!=="admin")throw new Error("Only a team admin can add or revoke team tokens.");
    if (action === "issue") return this.persistCredential(requireInput(input, isCredentialRequest, "credential request"));
    const id = requireInput(requireInput(input, isTeamInput, "request").id, isText, "id");
    await this.revokePrincipal(id);
    return { revoked: id };
  }
  async reviewEnrollment(context:unknown) {
    await this.verifyAuthority();if(this.authenticate(context).role!=="admin")throw new Error("Only a team admin can review setup.");
    const reviews=[];
    for(const entry of this.policy?.enrollment??[]) {
      const file=this.app.vault.getAbstractFileByPath(entry.path),currentSource=file?await this.app.vault.read(file as never):null;
      let reviewedSource:string|null=null;try{reviewedSource=await this.store?.getEvidence(entry.revision)??null;}catch{/* Absence is disclosed; never invent a backup. */}
      reviews.push({...entry,currentSource,currentRevision:currentSource===null?null:computeVaultRevision(currentSource),reviewedSource});
    }
    return {pending:this.policy?.setupComplete===false,reviews};
  }
  async resolveEnrollment(context:unknown,input:{path:string;reviewedRevision:`sha256:${string}`;reason:string}) {
    await this.verifyAuthority();if(this.authenticate(context).role!=="admin")throw new Error("Only a team admin can review setup.");
    if(!this.coordinator)throw new Error(HUB_STOPPED);
    if(this.policy?.setupComplete!==false)throw new Error("There is no interrupted setup to review on this computer.");
    const entry=this.policy.enrollment?.find(entry=>entry.path===input.path);if(!entry || !input.reason?.trim())throw new Error("Choose a note from the interrupted setup and give a reason.");
    const requestId=`enrollment-review:${randomUUID()}`;
    const result=await this.coordinator.resolve(context,{requestId,path:input.path,action:"adopt",reviewedRevision:input.reviewedRevision,reason:input.reason});
    if(result.status!=="accepted")throw new Error(`Setup could not record this note: ${result.error??result.status}`);
    await this.configuration(async()=>{await this.verifyAuthorityUnlocked();const current=this.policy?.enrollment?.find(entry=>entry.path===input.path);if(!current)throw new Error("Setup changed while you were reviewing it. Review it again.");current.revision=input.reviewedRevision;current.requestId=requestId;current.reason=input.reason;await this.savePolicy();});return result;
  }
  private contextForCreator(id:string): object|undefined {
    const grant=this.policy?.grants.find(grant=>grant.notionCreatorIds.includes(id));if(!grant)return;
    const context={};this.trustedContexts.set(context,{principal:{id:grant.id,displayName:grant.displayName,role:grant.role},creatorId:id});return context;
  }
  hostChallenge(context: unknown) {
    const principal = this.authenticate(context);
    const grant = this.policy?.grants.find(candidate => candidate.id === principal.id);
    if (context !== this.localSession && !grant?.notionHost) {
      throw new TeamInventoryRequestError("forbidden", "This token cannot report Notion results for the team.");
    }
    const nonce = randomBytes(24).toString("hex");
    const expires = Date.now() + 120_000;
    for (const [key, value] of this.hostChallenges) {
      if (value.expires < Date.now()) this.hostChallenges.delete(key);
    }
    this.hostChallenges.set(nonce, { principalId: principal.id, expires });
    return { nonce, expiresAt: new Date(expires).toISOString(), attestation: "trusted-host", independentProviderVerification: false };
  }
  private hostContext(context: unknown, nonce: string, pages: unknown): object {
    const principal=this.authenticate(context),challenge=this.hostChallenges.get(nonce);this.hostChallenges.delete(nonce);
    if(!challenge || challenge.expires<Date.now() || challenge.principalId!==principal.id)throw new Error("This Notion check expired, was already used or belongs to another person or agent. Start the check again.");
    const observation = JSON.stringify(pages);
    if (observation === undefined) throw new TeamInventoryRequestError("bad-request", "Invalid team inventory pages.");
    const proof = {};
    this.hostProofs.set(proof, { digest: hash(observation), expires: challenge.expires });
    return proof;
  }
  private async notion() {
    if(this.notionService)return this.notionService;
    const {TeamInventoryNotionService}=await import("./team-inventory-notion");
    const secretId=`molbio-notion-${hash(this.vaultDirectory).slice(0,32)}`;
    const secrets=this.app.secretStorage;
    this.notionService=new TeamInventoryNotionService({app:this.app,stateDir:join(this.directory,"notion"),coordinator:this.mode()==="authority"?this.authority():undefined,
      fetchImpl:async(url,init)=>{
        const target=new URL(String(url));if(target.origin!=="https://api.notion.com")throw new Error("Notion transport refuses another origin.");
        if(init?.signal?.aborted)throw new Error("Notion request was cancelled before sending.");
        const headers:Record<string,string>={};new Headers(init?.headers).forEach((value,key)=>{headers[key]=value;});
        const result=await requestUrl({url:target.href,method:init?.method??"GET",headers,...(typeof init?.body==="string"?{body:init.body}:{}),throw:false});
        return {status:result.status,ok:result.status>=200&&result.status<300,headers:new Headers(result.headers),text:async()=>result.text,json:async(): Promise<unknown> => JSON.parse(result.text)} as Response;
      },
      operatorContext:()=>this.actions.getStore(),contextForCreator:id=>this.contextForCreator(id),
      findStockPath:async id=>{const matches=(await this.stockPaths()).filter(stock=>stock.id.trim().toLowerCase()===id.trim().toLowerCase());if(matches.length!==1)throw new Error("No single stock note has this ID: it is missing or used twice.");return matches[0].path;},
      secretProvider:{get:()=>secrets?.getSecret(secretId),...(secrets?{set:(_key:string,value:string)=>secrets.setSecret(secretId,value)}:{})},
      verifyHostBatch:(context,pages)=>{if(!context || typeof context!=="object")return false;const proof=this.hostProofs.get(context);this.hostProofs.delete(context);return !!proof && proof.expires>=Date.now() && proof.digest===hash(JSON.stringify(pages));}});
    return this.notionService;
  }
  async notionAction(context:unknown,action:string,payload:unknown={}) {
    if(this.policy?.role==="follower")await this.configuration(()=>this.verifyFollowerUnlocked());
    else if(this.policy?.role==="authority")await this.verifyAuthority();
    else throw new TeamInventoryAccessError();
    const principal=this.authenticate(context);
    const requesterActions=new Set(["status","browse","submit","prepare-submission","observe-submission"]);
    const followerActions=new Set(["status","connect","configure-queue","configure-host","browse","browse-host-connector","submit","prepare-submission","observe-submission","recover-submissions","confirm-submission","abandon-submission"]);
    const follower=this.mode()==="follower";
    if(follower && !followerActions.has(action))throw new Error(`Only the team hub can do this. This computer is a member of ${this.marker?.name ?? "the team"}; it sends requests to the team hub.`);
    if (!follower && !requesterActions.has(action) && principal.role === "requester") {
      throw new TeamInventoryRequestError("forbidden", "An operator is required for this Notion action.");
    }
    const input = requireInput(payload, isTeamInput, "Notion action input");
    if(follower && action==="connect" && input.token && context!==this.localSession)throw new Error("Set the Notion credential in Obsidian on this computer.");
    if (action === "rewrite-acknowledgement" && input.acknowledgeChanged !== true) {
      throw new TeamInventoryRequestError("bad-request", "Acknowledge that the row was changed or the acknowledgement abandoned (acknowledgeChanged: true).");
    }
    if (action === "retire-published-reference" && input.acknowledgeUnknown !== true) {
      throw new TeamInventoryRequestError("bad-request", "Acknowledge that the page's state in Notion is unknown (acknowledgeUnknown: true) before retiring its reference.");
    }
    if (action === "abandon-acknowledgement" && input.acknowledgeUncertain !== true) {
      throw new TeamInventoryRequestError("bad-request", "Review the row and acknowledge the uncertain outcome (acknowledgeUncertain: true) before abandoning.");
    }
    return this.actions.run(context,async()=>{
      await this.clearStaleNotionLock();
      const service=(await this.notion()).withOperator(context);
      const nonce = isText(input.nonce) ? input.nonce : "";
      const proof = (pages: unknown) => this.hostContext(context, nonce, pages);
      if(follower && action!=="status") {
        const expected=queueSource(this.marker);
        if(action==="configure-queue" && input.dataSourceId!==expected)throw new Error("This Notion database is not the queue the team hub chose. Use the team's queue.");
        if(action==="configure-host" && (!isTeamInput(input.mappings) || Object.keys(input.mappings).length!==1 || input.mappings["inventory-requests"]!==expected))throw new Error("These Notion settings do not match the queue the team hub chose.");
        if(!["status","connect","configure-queue","configure-host"].includes(action)) {const state=await service.status();if(state.mappings?.["inventory-requests"]!==expected)throw new Error("This computer's Notion queue is no longer the one the team hub chose. Choose the team's queue again.");}
      }
      const text = (key: string) => requireInput(input[key], isText, key);
      const index = () => requireInput(input.index, (value): value is number => Number.isInteger(value), "index");
      const lookup = () => requireInput(input.lookup, isPublicationLookup, "lookup");
      const lookups = () => requireInput(input.lookups, isListOf(isPublicationLookup), "lookups");
      const batch = () => requireInput(input.batch, isConnectorBatch, "batch");
      const staging = { apply: input.apply === true, stage: input.stage === true };
      switch (action) {
        case "connect": {
          const selected = follower && !input.parentPageId ? { ...input, queueOnlySourceId: queueSource(this.marker) } : input;
          return service.connect(requireInput(selected, isConnection, "connection"));
        }
        case "configure-host": {
          const selected = follower && !input.parentPageId ? { ...input, queueOnlySourceId: queueSource(this.marker) } : input;
          const host = proof([{ type: "notion-connection-metadata", ...selected }]);
          return service.configureHostConnection(requireInput(selected, isHostConnection, "host connection"), host);
        }
        case "configure-queue": return service.configureQueue(text("dataSourceId"));
        case "setup": return service.setup();
        case "reconcile-setup": return service.reconcileSetup(requireInput(input.mappings, isTextMap, "mappings"));
        case "status": return service.status();
        case "browse": return service.browseRequests();
        case "submit": return service.submitRemoteRequest(requireInput(input, isRequestDraft, "request"));
        case "preview-publish": return service.previewPublish();
        case "publish": return service.applyPublish(text("runId"));
        case "host-publication-sources": return service.hostPublicationSources();
        case "host-publication-preview": {
          const host = proof([input.lookups]);
          return service.previewHostPublication(lookups(), host);
        }
        case "host-publication-prepare": {
          const host = proof([{ lookup: input.lookup, schema: input.schema }]);
          return service.prepareHostPublication(text("runId"), index(), lookup(), requireInput(input.schema, isTextMap, "schema"), host);
        }
        case "host-publication-observe": {
          const host = proof([{ lookup: input.lookup, observedPageId: input.observedPageId, archiveEvidence: input.archiveEvidence }]);
          const evidence = input.archiveEvidence === undefined ? undefined : requireInput(input.archiveEvidence, isArchiveEvidence, "archiveEvidence");
          return service.observeHostPublication(text("runId"), index(), lookup(), text("observedPageId"), host, evidence);
        }
        case "host-publication-recover": {
          const host = proof([input.lookup]);
          return service.recoverHostPublication(text("runId"), index(), lookup(), host);
        }
        case "host-publication-finalize": {
          const archiveEvidence = input.archiveEvidence ?? [];
          const host = proof([{ lookups: input.lookups, archiveEvidence }]);
          return service.finalizeHostPublication(text("runId"), lookups(), host, requireInput(archiveEvidence, isListOf(isArchiveEvidence), "archiveEvidence"));
        }
        case "pullback-preview": return service.pullbackPreview();
        case "pullback": return service.applyPullback(requireInput(input, isPullback, "proposal"));
        case "sync-requests": {
          const review = input.expectedReview;
          const expectedReview = isTeamInput(review) && review.version === 1 && isText(review.token)
            ? { version: 1 as const, token: review.token } : undefined;
          return service.syncRequests({ apply: input.apply === true, expectedReview });
        }
        case "stage-host": {
          const host = proof(input.pages);
          if (!Array.isArray(input.pages)) throw new TeamInventoryRequestError("bad-request", "Invalid team inventory pages.");
          return service.stageHostRequests(input.pages, host, staging);
        }
        case "stage-connector":
        case "browse-host-connector":
        case "prepare-connector-ack":
        case "observe-connector-ack": {
          const host = proof([input.batch]);
          if (action === "stage-connector") return service.stageHostConnectorRows(batch(), host, staging);
          if (action === "browse-host-connector") return service.browseHostConnectorRows(batch(), host);
          if (action === "prepare-connector-ack") return service.prepareHostConnectorAcknowledgement(batch(), host);
          return service.observeHostConnectorAcknowledgement(batch(), host);
        }
        case "prepare-submission": {
          const host = proof([input.lookup]);
          return service.prepareHostSubmission(requireInput(input.request, isRequestDraft, "request"),
            requireInput(input.lookup, isSubmissionLookup, "lookup"), host);
        }
        case "observe-submission": return service.observeHostSubmission(input.page, proof([input.page]));
        case "prepare-acknowledgement": return service.prepareHostAcknowledgement(input.page, proof([input.page]));
        case "observe-acknowledgement": return service.observeHostAcknowledgement(input.page, proof([input.page]));
        case "recover": return service.recover(text("runId"));
        case "recover-submissions": return service.recoverSubmissions();
        case "confirm-submission": return service.confirmSubmission(text("requestId"), text("pageId"));
        case "recover-acknowledgements": return service.recoverAcknowledgements();
        case "confirm-acknowledgement": return service.confirmAcknowledgement(text("requestId"));
        case "abandon-submission": return service.abandonSubmission(text("requestId"), input.acknowledgeUncertain === true);
        case "abandon-acknowledgement": return service.abandonAcknowledgement(text("requestId"), true, principal.id);
        case "rewrite-acknowledgement": return service.rewriteAcknowledgement(text("requestId"), true, principal.id);
        case "confirm-publication-create": return service.confirmPublicationCreate(text("runId"), index(), text("pageId"));
        case "abandon-publication": return service.abandonPublication(text("runId"), input.acknowledgeUncertain === true);
        case "retire-published-reference": {
          const retirement = { molbioId: text("molbioId"), pageId: text("pageId"), acknowledgeUnknown: true,
            reason: requireInput(input.reason, optionalText, "reason") };
          return service.retirePublishedReference(retirement, principal.id);
        }
        default: throw new Error("Unknown Notion team action.");
      }
    });
  }
  /** Local dashboard only; the bridge and the MCP tool cannot reach it. On the team hub: declines every waiting
   * request, records team-closed, removes the shared marker, releases the lease and renames this vault's state
   * folder to <hash>.closed-<UTC time>. The vault is then an ordinary single-user vault. When the marker is already
   * missing, the hub checks its own copy of the marker, opens its team record if it has to, and skips the delete. */
  async closeTeam(teamName: string): Promise<{ declined: string[]; folder: string }> {
    const policy = this.policy;
    const markerGone = !this.app.vault.getAbstractFileByPath(TEAM_INVENTORY_MARKER);
    const hub = markerGone
      ? !this.stopped && policy?.role === "authority" && policy.setupComplete !== false
      : this.mode() === "authority" && !!this.coordinator;
    if (!hub || !policy) {
      throw new TeamInventoryAccessError("Turn team inventory off on the team hub, while its team connection is running.");
    }
    if (teamName !== policy.marker.name) {
      throw new TeamInventoryRequestError("bad-request", "Type the team name exactly as shown to turn team inventory off.");
    }
    this.closingWithoutMarker = markerGone;
    try {
      if (!this.coordinator) await this.openAuthority("start");
      // Requests already in the shared folder are recorded first, so the turn off declines them and their members see why.
      // One more pass at most; a file that arrives later is answered by closeVaultRequests.
      this.vaultClosing = true;
      await this.vaultScan?.catch(() => {});
      await this.scanVaultRequests().catch(() => {});
      const declined = await this.coordinator!.closeTeam(this.localSession, "Team inventory was turned off");
      await this.closeVaultRequests();
      // The closed record stays in the vault and tells every computer that the marker went away on purpose: a member
      // may then leave without typing the team name, and a marker that syncs back later is recognised as old.
      await this.writeClosedRecord();
      const marker = this.app.vault.getAbstractFileByPath(TEAM_INVENTORY_MARKER);
      if (marker) await this.writing(() => this.app.vault.delete(marker));
      return { declined, folder: await this.retire("closed") };
    } finally {
      this.closingWithoutMarker = false;
      this.vaultClosing = false;
    }
  }
  /** Also reissues a legacy record after an interrupted turn-off, using only this hub's private team details. */
  private async writeClosedRecord(): Promise<ClosedRecord> {
    const marker = this.policy!.marker;
    const closed: ClosedRecord = {
      teamId: marker.teamId,
      authorityId: marker.authorityId,
      teamName: marker.name,
      closedAt: new Date().toISOString(),
    };
    closed.signature = vaultSign("closed", { ...closed }, this.hubSigner().key);
    await this.writing(async () => {
      if (!this.app.vault.getAbstractFileByPath("_molbio")) await this.app.vault.createFolder("_molbio");
      const earlier = this.app.vault.getAbstractFileByPath(CLOSED_RECORD);
      const text = JSON.stringify(closed, null, 2);
      let saved: TFile;
      if (earlier) {
        if (!isTeamFile(earlier)) throw new Error("A folder is in the way of the team turn-off record.");
        const prior = await this.readTeamFile(earlier);
        await this.app.vault.process(earlier, current => {
          if (current !== prior || this.app.vault.getAbstractFileByPath(CLOSED_RECORD) !== earlier) {
            throw new Error("The team turn-off record changed. Wait for sync to finish and try again.");
          }
          return text;
        });
        saved = earlier;
      } else {
        saved = await this.app.vault.create(CLOSED_RECORD, text);
      }
      // Keep the team marker until the signed replacement can be read back.
      if (await this.readTeamFile(saved) !== text || this.app.vault.getAbstractFileByPath(CLOSED_RECORD) !== saved) {
        throw new Error("Could not verify the team turn-off record. Check the shared folder and try again.");
      }
    });
    return closed;
  }
  /** Local dashboard only. Forgets this computer's team state once the shared marker is gone from the vault or is
   * stale. A team hub leaves only a team whose record is closed, with the team name; a member needs the team name
   * unless the vault holds the closed record for its team. Renames the state folder to <hash>.left-<UTC time>. */
  async leaveTeam(teamName?: string): Promise<{ folder: string | null }> {
    await this.refreshMarker();
    await this.findStale();
    if (this.marker && !this.isStale()) {
      throw new TeamInventoryAccessError(`This vault still belongs to ${this.marker.name}. Ask the person who runs the team hub `
        + "to turn team inventory off, or stop syncing this vault to this computer.");
    }
    const policy = this.policy;
    if (policy?.role === "authority") {
      if (policy.setupComplete !== false && !this.isStale() && !await this.ledgerClosed()) throw new TeamInventoryAccessError(HUB_STILL_RUNNING);
      if (teamName !== policy.marker.name) {
        throw new TeamInventoryRequestError("bad-request", "This computer ran the team hub. Type the team name exactly as shown to leave.");
      }
    } else if (policy && !this.closedRecordFor(policy.marker) && teamName !== policy.marker.name) {
      throw new TeamInventoryRequestError("bad-request",
        "The team hub has not turned team inventory off. Type the team name exactly as shown to leave anyway.");
    }
    if (!this.policy) {
      this.forgetPin();
      return { folder: null };
    }
    if (this.policy.role === "follower") await this.leaveVaultRequests(this.policy);
    return { folder: await this.retire("left") };
  }
  /** Local dashboard only; the bridge and the MCP tool cannot reach it. On a member whose team hub's computer is gone
   * for good: checks the team name, removes the team file through the guarded delete turn off uses, then leaves exactly
   * as leaveTeam does. It writes no closed record: only the team hub can declare a real turn off, so a hub that is in
   * fact still running shows its team file missing and can put it back. */
  async endLostTeam(teamName: string): Promise<{ folder: string | null }> {
    await this.refreshMarker();
    await this.findStale();
    const policy = this.policy;
    if (policy?.role === "authority") throw new TeamInventoryAccessError("This computer is the team hub. To end the team, turn team inventory off.");
    if (this.stopped || !policy || !this.marker || this.isStale()
      || this.marker.teamId !== policy.marker.teamId || this.marker.authorityId !== policy.marker.authorityId) {
      throw new TeamInventoryAccessError("Only a team member whose team file is in this vault can end the team from this computer.");
    }
    if (teamName !== this.marker.name) {
      throw new TeamInventoryRequestError("bad-request", "Type the team name exactly as shown to end this team from this computer.");
    }
    const file = this.app.vault.getAbstractFileByPath(TEAM_INVENTORY_MARKER);
    this.endingLostTeam = true;
    try {
      if (file) await this.writing(() => this.app.vault.delete(file));
    } finally {
      this.endingLostTeam = false;
    }
    this.marker = null;
    // The typed name was checked against the team file, which is gone now. Leave with this computer's saved name, so a
    // team file whose name was edited by hand cannot leave this computer in the team with no team file.
    return this.leaveTeam(policy.marker.name);
  }
  /** Local dashboard only; the bridge and the MCP tool cannot reach it. On a member or a former team hub
   * whose vault's team file names another team or team hub than its saved settings: checks the typed name
   * against the team file, retires the old team's state as leaveTeam does, then joins the team in the vault as a first
   * open of the vault would. */
  async joinReplacedTeam(teamName: string): Promise<{ folder: string; team: string }> {
    await this.refreshMarker();
    await this.findStale();
    const policy = this.policy, marker = this.marker;
    if (!policy || !this.replacedTeam()) {
      throw new TeamInventoryAccessError("This computer can join a new team only when this vault's team file names another team than this computer's settings.");
    }
    if (teamName !== marker!.name) throw new TeamInventoryRequestError("bad-request", "Type the new team's name exactly as shown to join it.");
    // A former hub writes nothing to the shared folder and removes nothing from it: those files may be the new team's.
    // Its team record stays in the renamed folder.
    if (policy.role === "follower") await this.leaveVaultRequests(policy);
    const folder = await this.retire("left");
    const next = TeamInventoryRuntime.open(this.app, { stateRoot: this.root, vaultDirectory: this.vaultDirectory });
    instances.set(this.app.vault, next);
    next.catch(() => { if (instances.get(this.app.vault) === next) instances.delete(this.app.vault); });
    const joined = await next;
    return { folder, team: joined.status().team?.name ?? marker!.name };
  }
  private forgetPin(): void {
    unpinTeamInventoryVault(this.app.vault);
    try { teamInventoryHost().localStorage?.removeItem(teamInventoryDevicePinKey(this.app)); } catch { /* Nothing else holds the pin. */ }
  }
  private async retire(kind: "closed" | "left"): Promise<string> {
    this.stopped = true;
    this.unregister?.();
    this.stopVaultRequests();
    await this.vaultScan?.catch(() => {});
    await this.store?.close();
    this.store = undefined;
    this.coordinator = undefined;
    this.forgetPin();
    // A token is a secret: unlink each one, as revoke does, rather than keep it in the renamed folder.
    const credentials = join(this.directory, "credentials");
    for (const name of await fs.readdir(credentials).catch(() => [] as string[])) {
      if (name.endsWith(".token")) await unlinkIfPresent(join(credentials, name));
    }
    // The shared-folder request key is a secret too, and the record of sent requests is private.
    for (const name of [VAULT_KEY_FILE, VAULT_SENT_FILE, VAULT_JOIN_COPY]) {
      await unlinkIfPresent(join(this.directory, name));
    }
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    const folder = `${this.directory}.${kind}-${stamp}`;
    await fs.rename(this.directory, folder);
    instances.delete(this.app.vault);
    return folder;
  }
  /** The Notion sync state lock records its owner's pid. A process killed while holding it leaves it behind;
   * remove such a stale lock so Notion actions do not stay blocked. A live owner keeps it. */
  private async clearStaleNotionLock(): Promise<void> {
    const path = join(this.directory, "notion", ".lock");
    if (!await staleLockFile(path)) return;
    await fs.unlink(path).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
  }
  /** The Recover command and the dashboard's Reconnect button. A running hub is left alone; a store left open without
   * a coordinator gets one; otherwise the store is opened again, taking over a lease whose owner is gone. */
  async reconnectAuthority(): Promise<{ recovered: boolean; message: string }> {
    if (this.store && this.coordinator) {
      // A running hub holds its own lease, so a "lease is held" problem left by an earlier start is out of date.
      if (this.problem === LEASE_HELD) this.problem = undefined;
      return { recovered: false, message: RECONNECT_NOTHING };
    }
    if (this.store) { await this.verifyAuthority(); this.coordinator = this.newCoordinator(this.store); await this.knowHeads(); }
    else await this.openAuthority("confirmed");
    this.problem = undefined;
    this.startVaultRequests();
    return { recovered: true, message: "Reconnected: this computer is the team hub again." };
  }
  // ---- requests through the shared vault folder ----

  private vaultRequestStatus() {
    if (this.policy?.role === "follower") return { role: "member" as const, ...this.vaultMember };
    if (this.policy?.role === "authority") {
      const approved = (this.policy.vaultDevices ?? []).filter(device => device.state === "approved").length;
      return { role: "hub" as const, joinRequestsWaiting: this.vaultJoinWaiting, membersApproved: approved };
    }
    return null;
  }
  private async refreshVaultState(): Promise<void> {
    if (this.policy?.role === "follower") await this.refreshVaultMember();
    else if (this.mode() === "authority" && await vaultRequestFolder(this.vaultDirectory, [], false)) {
      this.vaultJoinWaiting = this.pendingJoin(await this.readJoinFiles()).length;
    }
  }
  /** A member's join state, learned from outbox/<device>/_device.json, which the team hub writes when it decides. */
  private async refreshVaultMember(locked = false): Promise<void> {
    const policy = this.policy;
    const key = policy?.role === "follower" ? await privateJson<VaultPrivateKeyFile>(join(this.directory, VAULT_KEY_FILE)) : null;
    // A member with no saved team hub key has not asked, whatever key or answer file it has.
    const hubKey = policy?.hubKey;
    if (!policy || !key || typeof key.publicKey !== "string" || !validVaultDeviceId(policy.deviceId) || typeof hubKey !== "string") {
      this.vaultMember = { asked: false, state: "not-asked", fingerprint: null };
      return;
    }
    const outbox = await vaultRequestFolder(this.vaultDirectory, ["outbox", policy.deviceId], false).catch(() => null);
    const read = outbox ? await readVaultRequestFile(join(outbox, VAULT_DEVICE_OUTCOME), 1024) : null;
    const answer = read && "text" in read ? parseVaultDeviceOutcome(read.text, policy.deviceId, hubKey) : null;
    // An answer for another key (one put under this device's ID by someone else) is not this computer's answer.
    // Only an answer the team hub signed counts, and the strongest one verified for this join code is kept in
    // private: approved ranks below refused and removed, so a deleted, forged or replayed file cannot change the state.
    const fingerprint = vaultJoinCode(key.publicKey, hubKey), rank = (status?: VaultDeviceStatus) => status === "approved" ? 1 : status ? 2 : 0;
    const saved = policy.hubAnswer?.fingerprint === fingerprint ? policy.hubAnswer.status : undefined;
    const heard = answer?.fingerprint === fingerprint ? answer.status : undefined;
    if (heard && rank(heard) > rank(saved)) {
      const keep = async () => {
        const fresh = await privateJson<DevicePolicy>(join(this.directory, "device.json"));
        if (fresh?.role !== "follower" || fresh.deviceId !== policy.deviceId || fresh.hubKey !== hubKey) return;
        // An overlapping refresh may have saved an answer of equal or higher rank since this one read.
        // And this computer's settings take that saved answer, for the state below.
        if (fresh.hubAnswer?.fingerprint === fingerprint && rank(fresh.hubAnswer.status) >= rank(heard)) return void (this.policy = fresh);
        this.policy = { ...fresh, hubAnswer: { fingerprint, status: heard } };
        await this.savePolicy();
      };
      await (locked ? keep() : this.configuration(keep)).catch(() => {});
    }
    const now = this.policy?.hubAnswer?.fingerprint === fingerprint ? this.policy.hubAnswer.status : undefined;
    const state = (rank(heard) > rank(now) ? heard : now) ?? "waiting";
    // One Notice when this computer's approval arrives while Obsidian runs, through the answer-Notice path.
    const before = this.vaultMember;
    // Once per join code, remembered in the private record of sent requests, under the configuration lock.
    if (state === "approved" && before.asked && before.state === "waiting" && before.fingerprint === fingerprint) {
      const say = async () => {
        const record = await this.readSentRecord();
        if (record.noticed?.includes(fingerprint)) return;
        record.noticed = [...(record.noticed ?? []), fingerprint].slice(-20);
        await this.writeSentRecord(record);
        this.answerNotice("The team hub approved this computer. To send a request, open Team inventory, Requests.");
      };
      await (locked ? say() : this.configuration(say)).catch(() => {});
    }
    // A refused or removed member's dialog offers the name it last asked with, from its private join copy.
    let lastName: string | undefined;
    if (state === "refused" || state === "removed") {
      const copy = await privateJson<Record<string, unknown>>(join(this.directory, VAULT_JOIN_COPY)).catch(() => null);
      if (copy?.deviceId === policy.deviceId && copy.publicKey === key.publicKey && typeof copy.displayName === "string") lastName = copy.displayName.slice(0, 60);
    }
    this.vaultMember = { asked: true, state, fingerprint, ...(lastName ? { lastName } : {}) };
    // Under the configuration lock, so a refresh still running when Cancel this request runs cannot write the
    // join file back afterwards (restoreJoinFile reads the private join copy, which Cancel removes).
    const restore = () => this.restoreJoinFile(policy, key.publicKey);
    // Only while the team is on; after turn-off a waiting member does not write its join file back.
    // The team file is read again first, for the 60-second pass; a damaged one writes nothing.
    if (state === "waiting" && await this.refreshMarker().then(() => this.mode() === "follower", () => false)) await (locked ? restore() : this.configuration(restore)).catch(() => {});
  }
  /** A waiting member whose join file is gone from the shared folder writes the same signed file again.
   * So does one whose file does not hold this computer's present key, such as an old copy put back after Ask again. */
  private async restoreJoinFile(policy: { deviceId: string; marker: Marker }, publicKey: string): Promise<void> {
    const copy = await privateJson<Record<string, unknown>>(join(this.directory, VAULT_JOIN_COPY)).catch(() => null);
    if (!copy || copy.deviceId !== policy.deviceId || copy.publicKey !== publicKey || copy.teamId !== policy.marker.teamId
      || copy.hubId !== policy.marker.authorityId) return;
    const devices = await vaultRequestFolder(this.vaultDirectory, ["devices"], false);
    const read = devices ? await readVaultRequestFile(join(devices, `${policy.deviceId}.json`)) : null;
    // The whole file, its signature included, must match the private copy; a file that keeps the key and changes
    // anything else would fail the team hub's check, so it is written again too.
    let held = "";
    try { held = read && "text" in read ? JSON.stringify(JSON.parse(read.text)) : ""; } catch { /* damaged: written again */ }
    if (held !== JSON.stringify(copy) && !unreadYet(read)) await writeVaultRequestFile((await vaultRequestFolder(this.vaultDirectory, ["devices"], true))!, `${policy.deviceId}.json`, copy);
  }
  private async verifyVaultMember(): Promise<{ deviceId: string; teamId: string; hubId: string }> {
    if (this.policy?.role !== "follower") throw new TeamInventoryAccessError(ONLY_MEMBER);
    const policy = await this.verifyFollowerUnlocked();
    if (!validVaultDeviceId(policy.deviceId)) throw new Error("This computer's team ID cannot name a file. Leave the team and join it again.");
    return { deviceId: policy.deviceId, teamId: policy.marker.teamId, hubId: policy.marker.authorityId };
  }
  /** The private key file is made once, mode 0600, in this computer's state folder; it is read with privateJson's no-follow handle. */
  private async vaultKey(deviceId: string, create: boolean): Promise<{ publicKey: string; key: import("crypto").KeyObject } | null> {
    const path = join(this.directory, VAULT_KEY_FILE);
    let file = await privateJson<VaultPrivateKeyFile>(path);
    if (!file) {
      if (!create) return null;
      file = newVaultKeyFile(deviceId);
      await writePrivateJson(path, file);
    }
    return { publicKey: file.publicKey, key: vaultPrivateKey(file, deviceId) };
  }
  /** Local dashboard only: writes devices/<device>.json, signed with this computer's key. Asking again rewrites it. */
  async requestToJoin(displayName: string): Promise<{ deviceId: string; fingerprint: string }> {
    return this.configuration(() => this.joinVault(displayName, false));
  }
  /** Local dashboard only; the bridge and the MCP tool cannot reach it. On a member the team hub refused or
   * removed: removes this computer's private key file and its join file, then asks to join as requestToJoin does, with a
   * new key and so a new join code. This computer's old answers stay, so its request list keeps its history. */
  async askToJoinAgain(displayName: string): Promise<{ deviceId: string; fingerprint: string }> {
    return this.configuration(() => this.joinVault(displayName, true));
  }
  /** Local dashboard only: the dialog's Cancel this request, on a member waiting for the team hub.
   * Removes the join file and this computer's key, as Ask again does, and forgets the team hub's details and answer and the
   * private join copy, so the next ask reads hub.json again and gets a new join code. */
  async cancelJoinRequest(): Promise<void> {
    return this.configuration(async () => {
      const { deviceId } = await this.verifyVaultMember();
      await this.refreshVaultMember(true);
      if (this.vaultMember.state !== "waiting") throw new TeamInventoryAccessError("This computer is not waiting to join.");
      this.policy = { ...this.policy!, hubKey: undefined, hubAnswer: undefined };
      await this.savePolicy();
      for (const file of [VAULT_KEY_FILE, VAULT_JOIN_COPY]) {
        await unlinkIfPresent(join(this.directory, file));
      }
      const devices = await vaultRequestFolder(this.vaultDirectory, ["devices"], false);
      if (devices) await removeVaultRequestFile(join(devices, `${deviceId}.json`));
      await this.refreshVaultMember(true);
    });
  }
  private async joinVault(displayName: string, again: boolean): Promise<{ deviceId: string; fingerprint: string }> {
    const { deviceId, teamId, hubId } = await this.verifyVaultMember();
    const name = typeof displayName === "string" ? displayName.trim() : "";
    if (!validVaultDisplayName(name)) throw new TeamInventoryRequestError("bad-request", "Enter a name for this computer of 1 to 60 characters.");
    await this.refreshVaultMember(true);
    const decided = this.vaultMember.state === "refused" || this.vaultMember.state === "removed";
    if (decided && !again) throw new TeamInventoryAccessError(REFUSED_AGAIN);
    if (!decided && again) throw new TeamInventoryAccessError(ASK_AGAIN_ONLY);
    // The first ask saves the team hub's key from hub.json, with a new key for this computer. Asking again keeps it.
    const first = !this.policy!.hubKey;
    if (first) {
      const root = await vaultRequestFolder(this.vaultDirectory, [], false);
      const read = root ? await readVaultRequestFile(join(root, VAULT_HUB_FILE), 1024) : null;
      const hub = read && "text" in read ? parseVaultHubFile(read.text) : null;
      if (!hub || hub.teamId !== teamId || hub.hubId !== hubId) throw new TeamInventoryAccessError(NO_HUB_FILE);
      await unlinkIfPresent(join(this.directory, VAULT_KEY_FILE));
      this.policy = { ...this.policy!, hubKey: hub.hubKey, hubAnswer: undefined };
      await this.savePolicy();
    }
    if (again) {
      await unlinkIfPresent(join(this.directory, VAULT_KEY_FILE));
      const devices = await vaultRequestFolder(this.vaultDirectory, ["devices"], false);
      if (devices) await removeVaultRequestFile(join(devices, `${deviceId}.json`));
    }
    const held = (await this.vaultKey(deviceId, true))!;
    const device: Record<string, unknown> = { version: 1, teamId, hubId, deviceId, displayName: name, publicKey: held.publicKey,
      createdAt: new Date().toISOString() };
    device.signature = vaultSign("join", device, held.key);
    await writePrivateJson(join(this.directory, VAULT_JOIN_COPY), device);
    await writeVaultRequestFile((await vaultRequestFolder(this.vaultDirectory, ["devices"], true))!, `${deviceId}.json`, device);
    await this.refreshVaultMember(true);
    return { deviceId, fingerprint: vaultJoinCode(held.publicKey, this.policy!.hubKey!) };
  }
  /** Local dashboard only: writes inbox/<device>/<request>.json, signed, whole. Returns the request ID. */
  async submitVaultRequest(command: VaultRequestCommand): Promise<{ requestId: string }> {
    return this.configuration(async () => {
      const { deviceId, teamId, hubId } = await this.verifyVaultMember();
      const problem = vaultRequestCommandProblem(command);
      if (problem) throw new TeamInventoryRequestError("bad-request", problem);
      command = { ...command, reason: inventoryReason(command.reason) };
      const held = await this.vaultKey(deviceId, false);
      await this.refreshVaultMember(true);
      const state = this.vaultMember.state;
      if (!held || state !== "approved") {
        throw new TeamInventoryAccessError(state === "refused" ? REFUSED_DEVICE : state === "removed" ? REMOVED_DEVICE : NOT_APPROVED);
      }
      const note = this.app.vault.getAbstractFileByPath(command.path);
      if (!note || !("extension" in note)) {
        throw new TeamInventoryRequestError("bad-request", "This stock note is not in this vault. Choose a stock note, then send the request.");
      }
      const revision = computeVaultRevision(await this.app.vault.read(note as never));
      const requestId = newVaultRequestId(deviceId);
      const request: Record<string, unknown> = { version: 1, teamId, hubId, deviceId, requestId,
        command: { kind: command.kind, path: command.path, amountDelta: command.amountDelta.trim(), reason: command.reason.trim() },
        basedOn: { path: command.path, revision }, createdAt: new Date().toISOString() };
      request.signature = vaultSign("request", request, held.key);
      const record = await this.readSentRecord();
      record.sent.push({ requestId, kind: command.kind, path: command.path, amount: command.amountDelta.trim(), reason: command.reason.trim(),
        sentAt: request.createdAt as string });
      await this.writeSentRecord(record);
      await writeVaultRequestFile((await vaultRequestFolder(this.vaultDirectory, ["inbox", deviceId], true))!, `${requestId}.json`, request);
      return { requestId };
    });
  }
  /** On a member, answers already there at start make one summary line; each later final answer makes one Notice,
   * two seconds after its file arrives, unless the open dashboard listed it first. */
  private async startMemberAnswers(): Promise<void> {
    const vault = this.app.vault as unknown as { on?: (name: string, callback: (file: { path?: unknown }) => void) => unknown; offref?: (ref: unknown) => void };
    const deviceId = this.policy?.deviceId;
    if (this.memberWatch || typeof vault.on !== "function" || !validVaultDeviceId(deviceId)) return;
    const pass = () => { watch.run = watch.run.then(() => this.refreshVaultMember().catch(() => {})).then(() => this.memberAnswers("notice")).then(() => this.noticeTurnedOff()).then(() => { for (const checked of this.teamFilesChecked) checked(); }); };
    const timers = teamInventoryHost();
    const refs = ["create", "modify", "rename"].map(name => vault.on!(name, file => {
      if (typeof file?.path !== "string" || !file.path.startsWith(`${VAULT_REQUESTS_ROOT}/outbox/${deviceId}/`)) return;
      timers.clearTimeout(watch.timer);
      watch.timer = timers.setTimeout(pass, 2000);
    }));
    // The same check every 60 seconds.
    const tick = everyMinute(pass);
    const watch: NonNullable<TeamInventoryRuntime["memberWatch"]> = { run: Promise.resolve(),
      stop: () => { timers.clearTimeout(watch.timer); tick(); for (const ref of refs) vault.offref?.(ref); } };
    this.memberWatch = watch;
    this.vaultWatch.push(() => { watch.stop(); this.memberWatch = undefined; });
    await (watch.run = this.memberAnswers("summary").then(() => this.noticeTurnedOff()));
  }
  /** The first pass or start in a session that reads the team as turned off shows the dialog's sentence once. */
  private offNoticed = false;
  private async noticeTurnedOff(): Promise<void> {
    await this.refreshMarker().catch(() => {});
    const policy = this.policy;
    if (this.offNoticed || this.stopped || policy?.role !== "follower" || this.app.vault.getAbstractFileByPath(TEAM_INVENTORY_MARKER) || !this.closedRecordFor(policy.marker)) return;
    this.offNoticed = true;
    this.answerNotice(this.stateProblem()!);
  }
  /** Marks this computer's new final answers as heard, in the private record, and says so as the caller asks.
   * It runs under the configuration lock, as submitVaultRequest is, so an answer that arrives during a send keeps the new entry. */
  private memberAnswers(say: "summary" | "notice" | "quiet", listed?: Awaited<ReturnType<TeamInventoryRuntime["myVaultRequests"]>>): Promise<void> {
    return this.configuration(() => this.recordMemberAnswers(say, listed));
  }
  private async recordMemberAnswers(say: "summary" | "notice" | "quiet", listed?: Awaited<ReturnType<TeamInventoryRuntime["myVaultRequests"]>>): Promise<void> {
    try {
      if (this.stopped || this.policy?.role !== "follower") return;
      const record = await this.readSentRecord(), heard = new Set(record.answered);
      const sent = new Map(record.sent.map(entry => [entry.requestId, entry]));
      const fresh = (listed ?? await this.myVaultRequests()).filter(entry => entry.status !== "sent" && entry.status !== "waiting"
        && entry.status !== "missing" && sent.has(entry.requestId) && !heard.has(entry.requestId));
      if (!fresh.length || this.stopped) return;
      record.answered.push(...fresh.map(entry => entry.requestId));
      await this.writeSentRecord(record);
      if (say === "summary") {
        this.notices.push(`${fresh.length} of your requests ${fresh.length === 1 ? "was" : "were"} answered while Obsidian was closed. Open Team inventory, Requests.`);
      } else if (say === "notice") {
        for (const entry of fresh) {
          const mine = sent.get(entry.requestId)!;
          this.answerNotice(vaultAnswerSentence(mine, entry, await this.stockNameAt(mine.path)));
        }
      }
    } catch (error) {
      console.warn("[molbio] This computer could not read the team hub's answers.", error instanceof Error ? error.message : "");
    }
  }
  /** The name in the stock note at path, cut at 120 characters, for an answer Notice. Reads that one note
   * only; undefined when this computer cannot read or parse it. */
  private async stockNameAt(path: string): Promise<string | undefined> {
    try {
      const file = this.app.vault.getAbstractFileByPath(path);
      const name = file ? parseInventoryItemMarkdown(await this.app.vault.read(file as never), path).name.trim() : "";
      return name ? name.slice(0, 120) : undefined;
    } catch { return undefined; }
  }
  /** The newest 500 entries sent in the last 30 days (keptSent); an unreadable record reads as empty. */
  private async readSentRecord(): Promise<VaultSentFile> {
    const file = await privateJson<VaultSentFile>(join(this.directory, VAULT_SENT_FILE)).catch(() => null);
    const text = (value: unknown) => typeof value === "string", answered = (Array.isArray(file?.answered) ? file.answered : []).filter(text);
    const sent = (Array.isArray(file?.sent) ? file.sent : []).filter(entry => entry && text(entry.requestId) && text(entry.kind)
      && text(entry.path) && text(entry.amount) && text(entry.sentAt));
    return { version: 1, sent: keptSent(sent, answered, Date.now() - VAULT_OUTCOME_KEEP_MS), answered,
      noticed: (Array.isArray(file?.noticed) ? file.noticed : []).filter(text) };
  }
  private async writeSentRecord(record: VaultSentFile): Promise<void> {
    const sent = keptSent(record.sent, record.answered), kept = new Set(sent.map(entry => entry.requestId));
    await writePrivateJson(join(this.directory, VAULT_SENT_FILE), { version: 1, sent, answered: record.answered.filter(id => kept.has(id)),
      noticed: record.noticed ?? [] });
  }
  /** Local dashboard only: this computer's requests with the latest answer for each, newest first. An
   * entry this computer recorded when it sent it also carries its kind, stock path, amount and time sent. The
   * dashboard passes heard, so an answer it lists gets no Notice later. */
  async myVaultRequests(heard = false): Promise<Array<{ requestId: string; status: VaultOutcomeStatus | "sent" | "missing"; message: string; reason?: string;
    amountAfter?: string; decidedAt?: string; by?: string; kind?: string; path?: string; amount?: string; sentAt?: string; name?: string }>> {
    // Read without the marker check, so a member still sees the answers written when the team was turned off.
    const deviceId = this.policy?.role === "follower" && validVaultDeviceId(this.policy.deviceId) ? this.policy.deviceId : null;
    if (!deviceId || this.stopped) throw new TeamInventoryAccessError(ONLY_MEMBER);
    const found = new Map<string, Awaited<ReturnType<TeamInventoryRuntime["myVaultRequests"]>>[number]>();
    // The private record of sent requests is the list, and the folder supplies each row's state. A request
    // whose file the sync service dropped keeps its row (missing); a file the record does not know, such as a conflict copy,
    // has none.
    const inbox = await vaultRequestFolder(this.vaultDirectory, ["inbox", deviceId], false);
    const outbox = await vaultRequestFolder(this.vaultDirectory, ["outbox", deviceId], false);
    const hubKey = this.policy?.hubKey;
    const names = new Map<string, Promise<string | undefined>>();
    for (const entry of (await this.readSentRecord()).sent) {
      if (!validVaultRequestId(entry.requestId, deviceId)) continue;
      const details = { kind: entry.kind, path: entry.path, amount: entry.amount, sentAt: entry.sentAt, name: heard ? await (names.get(entry.path) ?? names.set(entry.path, this.stockNameAt(entry.path)).get(entry.path)) : undefined }, name = `${entry.requestId}.json`;
      const read = outbox ? await readVaultRequestFile(join(outbox, name)) : null;
      const outcome = read && "text" in read && hubKey ? parseVaultOutcome(read.text, entry.requestId, deviceId, hubKey) : null;
      if (outcome) {
        const { version: _version, ...answer } = outcome;
        found.set(entry.requestId, { ...answer, message: VAULT_MESSAGES[outcome.status], ...details });
        continue;
      }
      // The team hub removes a request file once it has answered it, so an answer that is there and could not
      // be read leaves the row Sent.
      const status = read && ("text" in read || read.problem !== "absent")
        || inbox && await fs.lstat(join(inbox, name)).then(stat => stat.isFile(), () => false) ? "sent" : "missing";
      found.set(entry.requestId, { requestId: entry.requestId, status, message: VAULT_MESSAGES[status], ...details });
    }
    const list = [...found.values()].sort((a, b) => a.requestId < b.requestId ? 1 : a.requestId > b.requestId ? -1 : 0);
    // The quiet pass marks as heard exactly the final answers this call returns.
    if (heard) await this.memberAnswers("quiet", list);
    return list;
  }
  /** A member that leaves removes its own join file, the request files the hub has not taken yet, and its answers. */
  private async leaveVaultRequests(policy: DevicePolicy): Promise<void> {
    if (!validVaultDeviceId(policy.deviceId)) return;
    try {
      const devices = await vaultRequestFolder(this.vaultDirectory, ["devices"], false);
      if (devices) await removeVaultRequestFile(join(devices, `${policy.deviceId}.json`));
      const inbox = await vaultRequestFolder(this.vaultDirectory, ["inbox", policy.deviceId], false);
      for (const name of await vaultRequestNames(inbox)) {
        if (name.endsWith(".json") && validVaultRequestId(name.slice(0, -5), policy.deviceId)) await removeVaultRequestFile(join(inbox!, name));
      }
      if (inbox) await removeVaultRequestFolder(inbox);
      // The answers to this computer go too; pruning runs only on a running hub.
      const outbox = await vaultRequestFolder(this.vaultDirectory, ["outbox", policy.deviceId], false);
      for (const name of await vaultRequestNames(outbox)) {
        const mine = name === VAULT_DEVICE_OUTCOME || name.endsWith(".json") && validVaultRequestId(name.slice(0, -5), policy.deviceId);
        if (mine) await removeVaultRequestFile(join(outbox!, name));
      }
      if (outbox) await removeVaultRequestFolder(outbox);
    } catch (error) {
      // Leaving never waits on the shared folder; the team hub ignores this computer's files once it has left.
      console.warn("[molbio] Some of this computer's shared-folder request files were not removed.", error instanceof Error ? error.message : "");
    }
  }

  private approvedVaultDevice(deviceId: string): VaultDevice | undefined {
    return (this.policy?.vaultDevices ?? []).find(device => device.deviceId === deviceId && device.state === "approved");
  }
  private vaultAdmin<T>(context: unknown, run: (policy: DevicePolicy) => Promise<T>): Promise<T> {
    return this.configuration(async () => {
      await this.verifyAuthorityUnlocked();
      if (this.authenticate(context).role !== "admin") {
        throw new TeamInventoryRequestError("forbidden", "Only a team admin can review member computers.");
      }
      if (this.policy!.setupComplete === false) throw new TeamInventoryAccessError(SETUP_UNFINISHED);
      return run(this.policy!);
    });
  }
  /** Device files that parse, verify with their own key and name this team and hub. */
  private async readJoinFiles(): Promise<VaultDeviceFile[]> {
    const marker = this.policy!.marker, folder = await vaultFolderOrNone(this.vaultDirectory, ["devices"]), out: VaultDeviceFile[] = [];
    for (const name of await vaultRequestNames(folder)) {
      const deviceId = name.endsWith(".json") ? name.slice(0, -5) : "";
      if (!validVaultDeviceId(deviceId)) continue;
      const read = await readVaultRequestFile(join(folder!, name));
      const device = "text" in read ? parseVaultDeviceFile(read.text) : null;
      if (device && device.deviceId === deviceId && device.teamId === marker.teamId && device.hubId === marker.authorityId) out.push(device);
    }
    return out;
  }
  /** A key the admin has not decided on. A new key for an approved device is listed; the approved key stays until an admin acts. */
  private pendingJoin(devices: VaultDeviceFile[]): VaultDeviceFile[] {
    const decided = this.policy?.vaultDevices ?? [];
    return devices.filter(device => !decided.some(entry => entry.deviceId === device.deviceId && entry.publicKey === device.publicKey));
  }
  private async joinFile(deviceId: unknown): Promise<VaultDeviceFile> {
    if (!validVaultDeviceId(deviceId)) throw new TeamInventoryRequestError("bad-request", "Choose a member computer from the join requests.");
    const device = (await this.readJoinFiles()).find(candidate => candidate.deviceId === deviceId);
    // A join file that is there and cannot be read yet gets its own sentence.
    const folder = device ? null : await vaultFolderOrNone(this.vaultDirectory, ["devices"]);
    if (!device) throw new Error(folder && unreadYet(await readVaultRequestFile(join(folder, `${deviceId}.json`)))
      ? "This member computer's join request cannot be read yet. Wait for the shared folder to sync, then try again."
      : "This member computer's join request is not in the shared folder. Ask the member to ask to join again.");
    return device;
  }
  /** The team hub's signing key, made once per process from the team hub secret and never stored. */
  private hubSigner(): { publicKey: string; key: import("crypto").KeyObject } {
    const secret = this.policy?.role === "authority" ? this.policy.authorityKey : undefined;
    if (!secret) throw new TeamInventoryAccessError();
    if (this.hubKeyCache?.secret !== secret) this.hubKeyCache = { secret, ...vaultHubKey(secret) };
    return this.hubKeyCache;
  }
  /** The join code of a member key with this team hub's key, as the member shows it. */
  private joinCode(publicKey: string): string { return vaultJoinCode(publicKey, this.hubSigner().publicKey); }
  /** The answer names the key it decides, by join code, so a member ignores a decision on another key. Signed. */
  private async writeDeviceAnswer(deviceId: string, status: VaultDeviceStatus, publicKey: string): Promise<void> {
    const folder = (await vaultRequestFolder(this.vaultDirectory, ["outbox", deviceId], true))!, hub = this.hubSigner();
    await writeVaultRequestFile(folder, VAULT_DEVICE_OUTCOME,
      vaultSignAnswer("device-answer", { version: 2, status, fingerprint: vaultJoinCode(publicKey, hub.publicKey) }, deviceId, hub.key));
  }
  /** At each scan: hub.json, and each decided member computer's _device.json, written again wherever the file is
   * missing or is not the team hub's own. For each computer the approved key wins; a refusal or removal counts for 30 days. */
  private async restoreHubAnswers(): Promise<void> {
    const hub = this.hubSigner(), policy = this.policy!;
    // hub.json and each computer's answer are separate steps (vaultStep).
    await vaultStep("hub.json", async () => {
      const root = (await vaultRequestFolder(this.vaultDirectory, [], true))!;
      const read = await readVaultRequestFile(join(root, VAULT_HUB_FILE), 1024), there = "text" in read ? parseVaultHubFile(read.text) : null;
      if (!this.vaultClosing && !unreadYet(read) && (there?.teamId !== policy.marker.teamId || there.hubId !== policy.marker.authorityId || there.hubKey !== hub.publicKey)) {
        await writeVaultRequestFile(root, VAULT_HUB_FILE, { version: 1, teamId: policy.marker.teamId, hubId: policy.marker.authorityId, hubKey: hub.publicKey });
      }
    });
    const newest = new Map<string, VaultDevice>(), now = this.vaultClock();
    for (const device of policy.vaultDevices ?? []) {
      if (device.state !== "approved" && now - Date.parse(device.decidedAt) > VAULT_OUTCOME_KEEP_MS) continue;
      const held = newest.get(device.deviceId);
      if (!held || held.state !== "approved" && (device.state === "approved" || device.decidedAt > held.decidedAt)) newest.set(device.deviceId, device);
    }
    for (const device of newest.values()) {
      if (!validVaultDeviceId(device.deviceId)) continue;
      await vaultStep(VAULT_ANSWER, async () => {
        const folder = await vaultRequestFolder(this.vaultDirectory, ["outbox", device.deviceId], false);
        const file = folder ? await readVaultRequestFile(join(folder, VAULT_DEVICE_OUTCOME), 1024) : null;
        const answer = file && "text" in file ? parseVaultDeviceOutcome(file.text, device.deviceId, hub.publicKey) : null;
        if (!unreadYet(file) && (answer?.status !== device.state || answer.fingerprint !== this.joinCode(device.publicKey))) {
          await this.writeDeviceAnswer(device.deviceId, device.state, device.publicKey);
        }
      });
    }
  }
  /** Admin. Each waiting join request with its key's fingerprint, for two people to compare. */
  async listJoinRequests(context: unknown) {
    return this.vaultAdmin(context, async () => {
      const pending = this.pendingJoin(await this.readJoinFiles());
      this.vaultJoinWaiting = pending.length;
      return pending.map(device => ({ deviceId: device.deviceId, displayName: device.displayName, fingerprint: this.joinCode(device.publicKey),
        createdAt: device.createdAt, replacesApprovedKey: !!this.approvedVaultDevice(device.deviceId) }));
    });
  }
  /** Admin, local dashboard only: each approved member computer with its join code, for the Access tab. The
   * bridge route and the MCP tool have no action for it. */
  async listApprovedDevices(context: unknown): Promise<Array<{ deviceId: string; displayName: string; fingerprint: string; approvedAt: string }>> {
    return this.vaultAdmin(context, async policy => (policy.vaultDevices ?? []).filter(device => device.state === "approved")
      .map(device => ({ deviceId: device.deviceId, displayName: device.displayName, fingerprint: this.joinCode(device.publicKey), approvedAt: device.decidedAt })));
  }
  /** Admin. Binds the device to the key whose fingerprint the admin compared; a file changed since then is refused. */
  async approveDevice(context: unknown, input: { deviceId: string; fingerprint: string }) {
    return this.vaultAdmin(context, async policy => {
      const device = await this.joinFile(input?.deviceId), fingerprint = this.comparedCode(device.publicKey, input?.fingerprint, "approve");
      // A key refused or removed stays so; the member computer asks again with a new join code.
      if ((policy.vaultDevices ?? []).some(entry => entry.publicKey === device.publicKey && entry.state !== "approved")) {
        throw new Error("This join code was already refused or removed. Ask the person at that computer to ask again, then compare the new code.");
      }
      const decidedAt = new Date().toISOString(), deviceId = device.deviceId;
      // A replaced key is kept as removed, so it is never listed or approved again by accident.
      const others = (policy.vaultDevices ?? []).filter(entry => !(entry.deviceId === deviceId && entry.publicKey === device.publicKey))
        .map(entry => entry.deviceId === deviceId && entry.state === "approved" ? { ...entry, state: "removed" as const, decidedAt } : entry);
      policy.vaultDevices = [...others, { deviceId, publicKey: device.publicKey, displayName: device.displayName, state: "approved", decidedAt }];
      await this.savePolicy();
      // The saved decision stands; an answer not written is logged, and restoreHubAnswers writes it at each scan.
      await vaultStep(VAULT_ANSWER, () => this.writeDeviceAnswer(deviceId, "approved", device.publicKey));
      this.vaultJoinWaiting = this.pendingJoin(await this.readJoinFiles()).length;
      this.kickVaultScan();
      return { deviceId, displayName: device.displayName, fingerprint, state: "approved" as const };
    });
  }
  /** The join file's code, when it is the one the admin compared; a file changed since then is refused. */
  private comparedCode(publicKey: string, compared: unknown, verb: "approve" | "refuse"): string {
    const fingerprint = this.joinCode(publicKey);
    if (typeof compared !== "string" || compared.trim().toUpperCase() !== fingerprint) {
      throw new Error(`This computer's join code is not the one you compared. Compare the join code with the person at that computer again, then ${verb}.`);
    }
    return fingerprint;
  }
  /** Admin. Refuses the key in the device's join file, when its code is the one the admin saw. Refusing a new
   * key for an approved device leaves the approved key alone. */
  async refuseDevice(context: unknown, input: { deviceId: string; fingerprint: string }) {
    return this.vaultAdmin(context, async policy => {
      const device = await this.joinFile(input?.deviceId), deviceId = device.deviceId, approved = this.approvedVaultDevice(deviceId);
      this.comparedCode(device.publicKey, input?.fingerprint, "refuse");
      if (approved?.publicKey === device.publicKey) throw new Error("This member computer is approved. Remove it instead.");
      const decidedAt = new Date().toISOString();
      const others = (policy.vaultDevices ?? []).filter(entry => !(entry.deviceId === deviceId && entry.publicKey === device.publicKey));
      policy.vaultDevices = [...others, { deviceId, publicKey: device.publicKey, displayName: device.displayName, state: "refused", decidedAt }];
      await this.savePolicy();
      if (!approved) await vaultStep(VAULT_ANSWER, () => this.writeDeviceAnswer(deviceId, "refused", device.publicKey));
      this.vaultJoinWaiting = this.pendingJoin(await this.readJoinFiles()).length;
      return { deviceId, state: "refused" as const };
    });
  }
  /** Admin. Revokes an approved device, then declines its waiting requests in the admin's name: apply checks the
   * person who applies, not the device that sent the request, so they could otherwise still be applied. */
  async removeDevice(context: unknown, input: { deviceId: string }) {
    const deviceId = await this.vaultAdmin(context, async policy => {
      const id = input?.deviceId;
      if (!validVaultDeviceId(id)) throw new TeamInventoryRequestError("bad-request", "Choose an approved member computer.");
      const approved = this.approvedVaultDevice(id);
      if (!approved) throw new Error("This member computer is not approved, so there is nothing to remove.");
      const decidedAt = new Date().toISOString();
      policy.vaultDevices = (policy.vaultDevices ?? [])
        .map(entry => entry.deviceId === id && entry.state === "approved" ? { ...entry, state: "removed" as const, decidedAt } : entry);
      await this.savePolicy();
      await vaultStep(VAULT_ANSWER, () => this.writeDeviceAnswer(id, "removed", approved.publicKey));
      return id;
    });
    // After the settings lock: the coordinator's decline checks the hub through it. The device is already removed, so
    // no new request of its can be recorded meanwhile.
    const declined: string[] = [];
    for (const record of await this.authority().list(this.localSession)) {
      if (record.request.principal.id !== `${MEMBER_DEVICE}${deviceId}` || record.status !== "pending") continue;
      try {
        await this.authority().decline(context, { requestId: record.request.requestId, reason: VAULT_DEVICE_REMOVED });
        declined.push(record.request.requestId);
      } catch {
        // A request being applied stays; a person declines it once it is recovered.
      }
    }
    this.kickVaultScan();
    return { deviceId, state: "removed" as const, declined };
  }

  private startVaultRequests(): void {
    const vault = this.app.vault as unknown as { on?: (name: string, callback: (file: { path?: unknown }, oldPath?:string) => void) => unknown; offref?: (ref: unknown) => void };
    if (!this.vaultWatch.length && typeof vault.on === "function") {
      for (const name of ["create", "modify", "rename", "delete"]) {
        const ref = vault.on(name, (file,oldPath) => {
          const path = typeof file?.path === "string" ? file.path : "";
          for (const p of [path,oldPath]) if(p) this.coordinator?.invalidate(p);
          if (path.startsWith(`${VAULT_REQUESTS_ROOT}/inbox/`) || path.startsWith(`${VAULT_REQUESTS_ROOT}/devices/`)) this.kickVaultScan();
        });
        this.vaultWatch.push(() => vault.offref?.(ref));
      }
      // And every 60 seconds, except during the turn off, which makes its own last pass.
      this.vaultWatch.push(everyMinute(() => this.vaultClosing || this.kickVaultScan()));
    }
    this.kickVaultScan();
  }
  private stopVaultRequests(): void {
    for (const stop of this.vaultWatch.splice(0)) stop();
  }
  private kickVaultScan(): void {
    const closing = this.vaultClosing;
    this.scanVaultRequests().catch(error => {
      if (!closing && !this.vaultClosing) console.warn("[molbio] The team hub could not read the shared team requests folder; it will try again.", error instanceof Error ? error.message : "");
    });
  }
  /** One scan at a time: a call during a scan gets that scan's promise, and the scan runs once more before it settles. */
  scanVaultRequests(): Promise<VaultScanResult> {
    if (this.vaultScan) {
      this.vaultScanAgain = true;
      return this.vaultScan;
    }
    // The counts add up over every pass, so a caller that joined a running scan sees what its own pass did.
    const run = async () => {
      const total = emptyVaultScan();
      do {
        this.vaultScanAgain = false;
        const pass = await this.scanVaultRequestsOnce();
        for (const key of Object.keys(total) as Array<keyof VaultScanResult>) total[key] += pass[key];
      } while (this.vaultScanAgain && !this.stopped && !this.vaultClosing);
      return total;
    };
    this.vaultScan = run().finally(() => { this.vaultScan = undefined; });
    return this.vaultScan;
  }
  private async scanVaultRequestsOnce(): Promise<VaultScanResult> {
    const result = emptyVaultScan();
    if (this.stopped || this.mode() !== "authority" || !this.coordinator || this.policy?.setupComplete === false) return result;
    if (!this.vaultClosing) { await stockRetry.get(this.app.vault)?.(); await vaultStep(VAULT_ANSWER, () => this.coordinator!.recordLinkedPlasmids(this.localSession)); }
    // The team hub's details go to the shared folder first, so a member computer can ask to join.
    await this.restoreHubAnswers();
    this.vaultDoor ??= await readVaultDoor(join(this.directory, VAULT_DOOR_FILE));
    // The count, each inbox file, each answer and the prune are steps of their own (vaultStep).
    await vaultStep(VAULT_ANSWER, async () => { this.vaultJoinWaiting = this.pendingJoin(await this.readJoinFiles()).length; });
    // Who holds each request ID in the team record.
    const known = new Map((await this.coordinator.list(this.localSession))
      .map(record => [record.request.requestId, record.request.principal.id] as [string, string]));
    const inbox = await vaultFolderOrNone(this.vaultDirectory, ["inbox"]), seen = new Set<string>();
    // An inbox folder that cannot be read reads as nothing there.
    for (const deviceId of await vaultRequestNames(inbox).catch(() => [] as string[])) {
      const folder = join(inbox!, deviceId), stat = validVaultDeviceId(deviceId) ? await fs.lstat(folder).catch(() => null) : null;
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
        result.ignored++;
        continue;
      }
      for (const name of await vaultRequestNames(folder).catch(() => [] as string[])) {
        seen.add(join(folder, name));
        if (!await vaultStep(VAULT_ANSWER, () => this.scanVaultRequestFile(deviceId, folder, name, known, result))) result.blocked++;
      }
    }
    // A file that went away while it was arriving is forgotten.
    for (const path of [...this.vaultUnparsed.keys()]) if (!seen.has(path)) this.vaultUnparsed.delete(path);
    await this.answerVaultRequests(result);
    await vaultStep(VAULT_ANSWER, () => this.pruneVaultOutcomes(result));
    return result;
  }
  /** The checks and recording steps for one inbox file, stopping at the first failure; then the coordinator's own submit. */
  private async scanVaultRequestFile(deviceId: string, folder: string, name: string, known: Map<string, string>,
    result: VaultScanResult): Promise<void> {
    const requestId = name.endsWith(".json") ? name.slice(0, -5) : "", path = join(folder, name);
    if (!validVaultRequestId(requestId, deviceId)) {
      result.ignored++;
      return;
    }
    if (!await vaultFolderIsReal(folder)) return;
    // A request answered at the door stays answered, whatever its file now holds.
    if (this.vaultDoor!.has(vaultDoorKey(deviceId, requestId))) {
      this.vaultUnparsed.delete(path);
      await removeVaultRequestFile(path);
      result.alreadyAnswered++;
      return;
    }
    const read = await readVaultRequestFile(path);
    if (!("text" in read)) {
      if (read.problem !== "too-large") {
        result.ignored++;
        return;
      }
      await this.refuseVaultFile(deviceId, requestId, path, known, "refused",
        "This request file is larger than 16 KB, so the team hub did not read it. Send the request again from Team inventory.");
      result.refused++;
      return;
    }
    const request = parseVaultRequestFile(read.text);
    if (!request) {
      // A sync service can deliver a file in pieces: wait, and answer only after ten minutes.
      const first = this.vaultUnparsed.get(path) ?? this.vaultClock();
      this.vaultUnparsed.set(path, first);
      if (this.vaultClock() - first < VAULT_REQUEST_UNREADABLE_MS) {
        result.arriving++;
        return;
      }
      this.vaultUnparsed.delete(path);
      await this.refuseVaultFile(deviceId, requestId, path, known, "unreadable",
        "The team hub could not read this request file for ten minutes. Send the request again from Team inventory.");
      result.unreadable++;
      return;
    }
    this.vaultUnparsed.delete(path);
    if (request.requestId !== requestId) {
      // A copy under another name (a sync conflict copy): the request inside answers only under its own name.
      await removeVaultRequestFile(path);
      result.copies++;
      return;
    }
    const marker = this.policy!.marker;
    if (request.teamId !== marker.teamId || request.hubId !== marker.authorityId) {
      result.otherHub++;
      return;
    }
    const refusal = await this.vaultRefusal(request, deviceId);
    if (refusal) {
      await this.refuseVaultFile(deviceId, requestId, path, known, "refused", refusal);
      result.refused++;
      return;
    }
    // An ID another sender already holds in the team record can never be recorded for this device.
    const holder = known.get(requestId);
    if (holder !== undefined && holder !== `${MEMBER_DEVICE}${deviceId}`) {
      await this.refuseVaultFile(deviceId, requestId, path, known, "refused", VAULT_SUBMIT_REFUSED);
      result.refused++;
      return;
    }
    const device = this.approvedVaultDevice(deviceId)!, context = {};
    this.trustedContexts.set(context, { principal: { id: `${MEMBER_DEVICE}${deviceId}`, displayName: device.displayName, role: "requester" },
      vaultDevice: { deviceId, publicKey: device.publicKey } });
    let record: TeamInventoryRecord;
    try {
      record = await this.submit(context, { requestId, command: request.command,
        basedOn: { path: request.basedOn.path, revision: request.basedOn.revision as VaultRevision } });
    } catch (error) {
      // Only the coordinator's lasting refusals (the team is closed, the ID is already used)
      // are answered once and for all. Any other error (a disk fault, a record to review, a lock) leaves the file for the next scan.
      if (error instanceof TeamInventoryFinalRefusal && !this.stopped && this.coordinator) {
        await this.refuseVaultFile(deviceId, requestId, path, known, "refused", VAULT_SUBMIT_REFUSED);
        result.refused++;
        return;
      }
      // Left in place and tried at the next scan; nothing from the file or the error is logged.
      console.warn("[molbio] A shared-folder team request could not be recorded; the team hub will try again.");
      result.retry++;
      return;
    }
    if (!known.has(requestId)) result.submitted++;
    known.set(requestId, record.request.principal.id);
    if (record.status !== "pending") await removeVaultRequestFile(path);
  }
  /** Steps 3 to 6 (team and hub are checked before). A reason a member can act on, or null. */
  private async vaultRefusal(request: VaultRequestFile, deviceId: string): Promise<string | null> {
    if (request.deviceId !== deviceId || !validVaultRequestId(request.requestId, deviceId)) {
      return "This request file is in another computer's folder. Send the request again from Team inventory.";
    }
    const device = this.approvedVaultDevice(deviceId);
    if (!device) return "This computer has not been approved by the team hub. Ask the person who runs the team hub to open Team inventory, Access.";
    if (!vaultVerify("request", request as unknown as Record<string, unknown>, device.publicKey)) {
      return "This request was not signed by this computer's approved key. Ask the person who runs the team hub to check this computer in Team inventory, Access.";
    }
    const problem = vaultRequestCommandProblem(request.command);
    if (problem) return problem;
    // The runtime's own stock-note check, before anything is recorded. A recorded request protects its note.
    try {
      await this.assertStockNote(request.command.path);
    } catch {
      return VAULT_NOT_STOCK;
    }
    if (request.basedOn.path !== request.command.path || !validVaultRevision(request.basedOn.revision)) {
      return "This request does not say which version of the stock note it was based on. Send the request again from Team inventory.";
    }
    return null;
  }
  /** Answers a file refused at the door, lists its ID in the private door list, then removes it, in that order: a crash
   * between the steps leaves the file to be refused again or the ID listed. A request this device already has in the
   * team record keeps its own answer. */
  private async refuseVaultFile(deviceId: string, requestId: string, path: string, known: Map<string, string>,
    status: "refused" | "unreadable", reason: string): Promise<void> {
    if (known.get(requestId) !== `${MEMBER_DEVICE}${deviceId}`) {
      const at = new Date(this.vaultClock()).toISOString();
      // Nothing goes under outbox/ for a computer the team hub has never approved or decided.
      if (await this.readOutcome(deviceId, requestId, true)) this.otherHub = true;
      else if ((this.policy?.vaultDevices ?? []).some(device => device.deviceId === deviceId)) await this.writeVaultOutcome(deviceId, { version: 2, requestId, status, reason, decidedAt: at });
      const entry: VaultDoorEntry = { deviceId, requestId, status, at };
      await appendPrivateLine(join(this.directory, VAULT_DOOR_FILE), entry);
      this.vaultDoor!.set(vaultDoorKey(deviceId, requestId), entry);
    }
    await removeVaultRequestFile(path);
  }
  private async readOutcome(deviceId:string,requestId:string,final=false) {
    const folder=await vaultFolderOrNone(this.vaultDirectory,["outbox",deviceId]).catch(()=>null);
    const read=folder?await readVaultRequestFile(join(folder,`${requestId}.json`)):null;
    const answer=read&&"text" in read?parseVaultOutcome(read.text,requestId,deviceId,this.hubSigner().publicKey):null;
    return !final||answer&&["accepted","declined"].includes(answer.status)?answer:null;
  }
  private async answerElsewhere(record:TeamInventoryRecord) {
    if(record.receipt||record.declined||record.executing||OTHER_HUB_ERRORS.includes(record.error??""))return;
    const {requestId,principal}=record.request,deviceId=principal.id.slice(MEMBER_DEVICE.length);
    if(!principal.id.startsWith(MEMBER_DEVICE)||!validVaultDeviceId(deviceId)||!validVaultRequestId(requestId,deviceId))return;
    const answer=await this.readOutcome(deviceId,requestId,true);
    if(!answer)return;
    this.otherHub=true;
    return OTHER_HUB;
  }
  private async writeVaultOutcome(deviceId: string, outcome: VaultOutcome): Promise<void> {
    const folder = (await vaultRequestFolder(this.vaultDirectory, ["outbox", deviceId], true))!;
    await writeVaultRequestFile(folder, `${outcome.requestId}.json`, vaultSignAnswer("answer", { ...outcome }, deviceId, this.hubSigner().key));
  }
  /** When an answer was decided, for its 30 days; read from the record alone, so an old answer costs nothing. */
  private vaultOutcomeSince(record: TeamInventoryRecord): string {
    if (record.status === "accepted" && record.receipt) return record.receipt.acceptedAt;
    if (record.status === "declined" && record.declined) return record.declined.declinedAt;
    return record.request.submittedAt;
  }
  private async vaultOutcomeFor(record: TeamInventoryRecord): Promise<VaultOutcome> {
    const requestId = record.request.requestId, submittedAt = record.request.submittedAt;
    const name = (principal: TeamInventoryPrincipal) => vaultOutcomeText(principal.displayName, 120);
    if (record.status === "pending") return { version: 2, requestId, status: "waiting", decidedAt: submittedAt };
    if (record.status === "accepted" && record.receipt) {
      const receipt = record.receipt;
      let amountAfter: string | undefined;
      try { amountAfter = parseInventoryItemMarkdown(await this.store!.getEvidence(receipt.afterRevision), receipt.path).amount; } catch { amountAfter = undefined; }
      return { version: 2, requestId, status: "accepted", decidedAt: receipt.acceptedAt, by: name(receipt.appliedBy),
        ...(amountAfter ? { amountAfter: vaultOutcomeText(amountAfter, 60) } : {}) };
    }
    if (record.status === "declined" && record.declined) {
      const declined = record.declined;
      return { version: 2, requestId, status: "declined", reason: vaultOutcomeText(declined.reason), decidedAt: declined.declinedAt,
        by: name(declined.principal) };
    }
    // Fixed sentences only. A conflict over an amount ("Only 50 uL left.") carries the amount left as a field.
    // The team record keeps no time for a conflict or a failure: it is answered now, and ages from when it was sent.
    const decidedAt = new Date(this.vaultClock()).toISOString();
    // Ended by Recover interrupted requests (the stock note may already hold the new amount).
    if (record.error?.endsWith(INTERRUPTED_APPLY)) return { version: 2, requestId, status: record.status === "conflict" ? "conflict" : "failed", reason: VAULT_STOPPED, decidedAt };
    if (record.status !== "conflict") return { version: 2, requestId, status: "failed", reason: VAULT_FAILED, decidedAt };
    const left = /^Only (.{1,60}) left\.$/.exec(record.error ?? "")?.[1];
    if (!left) return { version: 2, requestId, status: "conflict", reason: VAULT_CONFLICT, decidedAt };
    return { version: 2, requestId, status: "conflict", reason: VAULT_CONFLICT_AMOUNT, amountLeft: vaultOutcomeText(left, 60), decidedAt };
  }
  /** Writes the answer for every shared-folder request whose state changed, and removes an inbox file once it is final.
   * The age comes first, and a record whose state this process already answered is passed over unread. */
  private async answerVaultRequests(result: VaultScanResult): Promise<void> {
    const now = this.vaultClock();
    for (const record of await this.coordinator!.list(this.localSession)) {
      if (OTHER_HUB_ERRORS.includes(record.error??"")) continue;
      const principalId = record.request.principal.id, requestId = record.request.requestId;
      const deviceId = principalId.startsWith(MEMBER_DEVICE) ? principalId.slice(MEMBER_DEVICE.length) : "";
      if (!validVaultDeviceId(deviceId) || !validVaultRequestId(requestId, deviceId)) continue;
      if (record.status !== "pending" && now - Date.parse(this.vaultOutcomeSince(record)) > VAULT_OUTCOME_KEEP_MS) continue;
      const state = [record.status, record.receipt?.afterRevision ?? "", record.declined?.declinedAt ?? "", record.error ?? ""].join("\n");
      // The answer this process wrote is checked with one lstat; one that is gone or differs in size or time
      // is read below, and written again unless it verifies as the same answer. The inode number and change time
      // too, so a same-size file put back with its modified time is read.
      const file = join(this.vaultDirectory, VAULT_REQUESTS_ROOT, "outbox", deviceId, `${requestId}.json`);
      const seen = async () => { const stat = await fs.lstat(file).catch(() => null); return stat ? `${state}\n${stat.size}\n${stat.mtimeMs}\n${stat.ino}\n${stat.ctimeMs}` : ""; };
      const there = await seen();
      if (there && this.vaultAnswered.get(requestId) === there) continue;
      if (!await vaultStep(VAULT_ANSWER, async () => {
        const outcome = await this.vaultOutcomeFor(record), key = vaultAnswerKey(outcome);
        const current = await this.readOutcome(deviceId, requestId);
        // The turn off's decline answers only a request still waiting; a final answer the member has stays.
        const keep = !!current && (["accepted", "declined"].includes(current.status) && !record.receipt && !record.declined
          || this.vaultClosing && current.status !== "waiting" && outcome.status === "declined" && outcome.reason === "Team inventory was turned off");
        if(keep&&!record.receipt&&!record.declined){await this.coordinator!.checkRequest(this.localSession,requestId);this.vaultAnswered.delete(requestId);return;}
        if (!keep && (!current || vaultAnswerKey(current) !== key)) {
          await this.writeVaultOutcome(deviceId, outcome);
          result.answered++;
        }
        if (outcome.status !== "waiting") {
          const inbox = await vaultRequestFolder(this.vaultDirectory, ["inbox", deviceId], false);
          if (inbox) await removeVaultRequestFile(join(inbox, `${requestId}.json`));
        }
        this.vaultAnswered.set(requestId, await seen());
      })) result.blocked++;
    }
  }
  /** Answers older than 30 days go; a waiting answer stays while its request waits. An answer that does not parse ages by its file time. */
  private async pruneVaultOutcomes(result: VaultScanResult): Promise<void> {
    const outbox = await vaultRequestFolder(this.vaultDirectory, ["outbox"], false), now = this.vaultClock();
    for (const deviceId of await vaultRequestNames(outbox)) {
      const folder = join(outbox!, deviceId), stat = validVaultDeviceId(deviceId) ? await fs.lstat(folder).catch(() => null) : null;
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
      for (const name of await vaultRequestNames(folder)) {
        const requestId = name.endsWith(".json") ? name.slice(0, -5) : "", path = join(folder, name);
        if (!validVaultRequestId(requestId, deviceId)) continue;
        if(this.vaultAnswered.get(requestId)?.startsWith("pending\n"))continue;
        const read = await readVaultRequestFile(path);
        if (!("text" in read)) continue;
        const outcome = parseVaultOutcome(read.text, requestId, deviceId, this.hubSigner().publicKey);
        const time = !outcome ? (await fs.lstat(path)).mtimeMs : outcome.status === "waiting" ? now : Date.parse(outcome.decidedAt);
        if (now - time <= VAULT_OUTCOME_KEEP_MS) continue;
        try {
          await removeVaultRequestFile(path);
        } catch (error) {
          if (!(error instanceof VaultFolderMoved)) throw error;
          result.blocked++;
          continue;
        }
        this.vaultAnswered.delete(requestId);
        result.pruned++;
      }
    }
  }
  /** On turn off, after every waiting request was declined: answers each request, then removes this team's join
   * and request files. The answers stay in outbox/ so members can read why; they hold no credential. */
  private async closeVaultRequests(): Promise<void> {
    try {
      if (!await vaultRequestFolder(this.vaultDirectory, [], false)) return;
      const door = this.vaultDoor ??= await readVaultDoor(join(this.directory, VAULT_DOOR_FILE));
      await this.answerVaultRequests(emptyVaultScan());
      const marker = this.policy!.marker, closedAt = new Date(this.vaultClock()).toISOString();
      const devices = await vaultRequestFolder(this.vaultDirectory, ["devices"], false);
      for (const device of await this.readJoinFiles()) await removeVaultRequestFile(join(devices!, `${device.deviceId}.json`));
      // And hub.json, which a scan during the turn off does not write again (restoreHubAnswers).
      await removeVaultRequestFile(join(this.vaultDirectory, VAULT_REQUESTS_ROOT, VAULT_HUB_FILE));
      const inbox = await vaultRequestFolder(this.vaultDirectory, ["inbox"], false);
      for (const deviceId of await vaultRequestNames(inbox)) {
        const folder = join(inbox!, deviceId), stat = validVaultDeviceId(deviceId) ? await fs.lstat(folder).catch(() => null) : null;
        if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
        for (const name of await vaultRequestNames(folder)) {
          const requestId = name.endsWith(".json") ? name.slice(0, -5) : "", path = join(folder, name);
          if (!validVaultRequestId(requestId, deviceId)) continue;
          const read = await readVaultRequestFile(path);
          const request = "text" in read ? parseVaultRequestFile(read.text) : null;
          if (!request || request.teamId !== marker.teamId || request.hubId !== marker.authorityId) continue;
          // A request the hub never recorded or answered is answered here, so its member sees why it went.
          const answered = this.vaultAnswered.has(requestId) || door.has(vaultDoorKey(deviceId, requestId));
          if (!answered && request.requestId === requestId && !await this.readOutcome(deviceId, requestId, true)) {
            await this.writeVaultOutcome(deviceId, { version: 2, requestId, status: "declined", reason: "Team inventory was turned off", decidedAt: closedAt });
          }
          await removeVaultRequestFile(path);
        }
        await removeVaultRequestFolder(folder);
      }
    } catch (error) {
      console.warn("[molbio] Some shared-folder request files were not removed at turn off.", error instanceof Error ? error.message : "");
    }
  }
  async stockPaths(): Promise<Array<{ path: string; id: string; name: string; amount?: string; updatedAt?: number; revision: string }>> {
    const out = [];
    const roots = vaultExportRoots(this.app);
    for (const file of this.app.vault.getMarkdownFiles()) {
      if (!isCanonicalInventoryStockPath(file.path, roots) && !isTeamInventoryKnownStockPath(this.app.vault, file.path)) continue;
      try {
        const source = await this.app.vault.read(file), item = parseInventoryItemMarkdown(source, file.path);
        out.push({ path: file.path, id: item.id, name: item.name, amount: item.amount, updatedAt: item.updatedAt, revision: computeVaultRevision(source) });
      } catch { /* Health reports malformed stocks; never accept one as a writable target here. */ }
    }
    return out;
  }
  async persistenceReview() { if (!this.store) throw new TeamInventoryAccessError(this.stateProblem() ?? HUB_STOPPED); return this.store.inspectPersistence(); }
  async repairPersistence(review: Parameters<FileTeamInventoryStore["repairPersistence"]>[0]) { await this.verifyAuthority(); if (!this.store) throw new Error(HUB_STOPPED); await this.store.repairPersistence(review); this.problem = undefined; }
  async persistenceAction(context:unknown,action:string,payload:unknown={}) {
    await this.verifyAuthority();if(this.authenticate(context).role!=="admin")throw new Error("Only a team admin can review or repair the team record.");
    if(!this.store)throw new Error(HUB_STOPPED);
    const input = requireInput(payload, isTeamInput, "persistence action input");
    switch(action){
      case "review":return this.store.inspectPersistence();
      case "repair":
        await this.store.repairPersistence(requireInput(input.review, isPersistenceReview, "persistence review"));
        return {repaired:true};
      case "review-evidence": return this.store.inspectEvidence(requireInput(input.revision, isRevision, "revision"));
      case "repair-evidence":
        await this.store.repairEvidence(requireInput(input.review, isEvidenceReview, "evidence review"), requireInput(input.source, isText, "source"));
        return {repaired:true};
      default:throw new Error("Unknown persistence review action.");
    }
  }
  async memoryAction(context:unknown,action:string,input:{output:string;expectedGeneration?:string}) {
    await this.verifyAuthority();if(this.authenticate(context).role!=="admin")throw new Error("Only a team admin can recover or revoke a publication.");
    const {validateTeamMemoryOutputFolder}=await import("./team-memory-projection");
    const output=validateTeamMemoryOutputFolder(input.output,this.vaultDirectory);if(!output.ok)throw new Error(output.message);
    const writer=await import("../addons/gbrain/src/projection-writer.mjs");
    switch(action){
      case "status":return writer.inspectProjection(output.path);
      case "recover":return {...requireInput(await writer.recoverProjection(output.path), isTeamInput, "recovery result"),sourceFreshness:"unverified; refresh the team hub's projection before ingestion"};
      case "revoke":if(!input.expectedGeneration)throw new Error("Revoke needs the generation from the reviewed publication status.");return writer.revokeProjection(output.path,{expectedGeneration:input.expectedGeneration});
      default:throw new Error("Unknown team memory action.");
    }
  }
  /** Electron can lose promise context. Prove that inside our run before admitting overlapping writes.
   *  The store can come back; a run that enters alone and finds it closes the fallback again. */
  private writing<T>(run: () => Promise<T>): Promise<T> {
    return this.writes.run(this.execution, async () => {
      this.writeRuns++;
      try { await Promise.resolve(); const lost = this.writes.getStore() !== this.execution; this.writesLost = lost || (this.writesLost && this.writeRuns > 1); return await run(); }
      finally { this.writeRuns--; }
    });
  }
  async runMaintenance<T>(operation: () => Promise<T>): Promise<T> { await this.verifyAuthority(); return this.writing(operation); }
  async close(): Promise<void> {
    this.stopped = true;
    this.unregister?.();
    this.stopVaultRequests();
    await this.vaultScan?.catch(() => {});
    await this.store?.close();
    instances.delete(this.app.vault);
  }
}

export function getTeamInventoryRuntime(app: App): Promise<TeamInventoryRuntime> {
  let current = instances.get(app.vault);
  if (!current) {
    // A plugin reload in this process waits for the previous instance to release its lease (bounded).
    current = teamInventoryClosed(app.vault).then(() => TeamInventoryRuntime.open(app));
    instances.set(app.vault, current);
    current.catch(() => { if (instances.get(app.vault) === current) instances.delete(app.vault); });
  }
  return current;
}
export async function closeTeamInventoryRuntime(app:App):Promise<void> {const current=instances.get(app.vault);if(current)await (await current).close();}
