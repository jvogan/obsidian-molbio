/** Vault-wide bridge history, independent of the notes it describes. */
import type { App } from "obsidian";
import { randomUUID } from "crypto";
// @ts-expect-error TS5097 -- direct Node ledger tests use the explicit TypeScript path.
import { computeVaultRevision, computeVaultBinaryRevision } from "./vault-revision.ts";
// @ts-expect-error TS5097 -- direct Node ledger tests use the explicit TypeScript path.
import { VAULT_PATH_LOCK_TARGET } from "./vault-write-lock.ts";

/** Legacy history and a small index of the monthly files. */
export const AGENT_LEDGER_PATH = "MolBio/Agent ledger.md";
export const AGENT_LEDGER_FOLDER = "MolBio/Agent ledger";
export function agentLedgerMonthPath(time = new Date().toISOString()): string {
  return `${AGENT_LEDGER_FOLDER}/${time.slice(0, 7)}.md`;
}
/**
 * Obsidian's normalizePath, which Vault.create, createFolder and rename apply
 * before they write: runs of "/" or "\\" become one "/", outer slashes go,
 * U+00A0 and U+202F become plain spaces, then NFC.
 */
function vaultNormalizedPath(path: string): string {
  return String(path ?? "").replace(/[\\/]+/g, "/").replace(/^\/+|\/+$/g, "").replace(/\u00A0|\u202F/g, " ").normalize("NFC");
}
/**
 * True when an agent write at `path` would replace, move, block or plant the
 * ledger, compared as the vault and a caseless file system compare: the
 * ledger, anything under it, the MolBio folder itself, and a MolBio folder in
 * another case, which hides the real one. Creating the folder spelled
 * "MolBio" passes with "create-folder"; "ledger" checks only the ledger and
 * anything under it.
 */
export function isAgentLedgerPath(path: string, scope: "write" | "create-folder" | "ledger" = "write"): boolean {
  const exact = vaultNormalizedPath(path).split("/").filter((part) => part !== ".")
    .map((part) => part.replace(/[. ]+$/, "")).join("/").trim();
  const key = exact.toLowerCase(), ledger = AGENT_LEDGER_PATH.toLowerCase(), folder = exact.split("/")[0];
  const monthly = AGENT_LEDGER_FOLDER.toLowerCase();
  if (key === ledger || key.startsWith(`${ledger}/`) || key === monthly || key.startsWith(`${monthly}/`)) return true;
  if (scope === "ledger" || folder.toLowerCase() !== "molbio") return false;
  return folder !== "MolBio" || (key === "molbio" && scope !== "create-folder");
}
const LEDGER_HEADER = "---\nprivate: true\n---\n# Agent writes\n\nRecords remain here when a source note is restored or deleted.\n";
/** The ledger quotes paths and edits of private notes, so it is private itself. */
function withPrivateFlag(source: string): string {
  const front = /^---\r?\n([\s\S]*?)\r?\n---(?=\r?\n|$)/.exec(source);
  if (!front) return "---\nprivate: true\n---\n" + source;
  if (/^private:[ \t]*true[ \t]*$/m.test(front[1])) return source;
  const yaml = /^private:.*$/m.test(front[1]) ? front[1].replace(/^private:.*$/m, "private: true") : `private: true\n${front[1]}`;
  return `---\n${yaml}\n---` + source.slice(front[0].length);
}
export interface AgentWriteRecord {
  id: string;
  time: string;
  actor: string;
  operation: string;
  summary: string;
  parents: Array<{ path: string; revision: string }>;
  targets: Array<{ path: string; revision?: string }>;
  changes?: unknown;
  status?: "pending";
  /** A confirmed write checkpoint survives failure of the final settlement append. */
  committed?: true;
}
type WriteInput = Omit<AgentWriteRecord, "id" | "time" | "status">;
const queues = new WeakMap<object, Promise<unknown>>();
const observed = new WeakMap<object, Set<string>>();
const prepared = new WeakMap<object, WeakMap<object, string | null>>();
const indexes = new WeakMap<object, { file: object; stamp: string | null; paths: string[] }>();
function fileStamp(file: object): string | null {
  const stat = (file as import("obsidian").TFile).stat;
  return stat ? `${stat.mtime}:${stat.size}` : null;
}
function markPrivate(app: App, file: object): void {
  let checked = prepared.get(app.vault);
  if (!checked) { checked = new WeakMap(); prepared.set(app.vault, checked); }
  checked.set(file, fileStamp(file));
}
async function readIndexPaths(app: App, file: import("obsidian").TFile): Promise<string[]> {
  const cached = indexes.get(app.vault), stamp = fileStamp(file);
  if (stamp !== null && cached?.file === file && cached.stamp === stamp) return cached.paths;
  const paths = indexPaths(await app.vault.read(file));
  indexes.set(app.vault, { file, stamp, paths });
  return paths;
}
const warnings = new WeakMap<object, string[]>();
export function agentLedgerWarnings(app: App): string[] { return warnings.get(app.vault) ?? []; }
function knownPaths(app: App): Set<string> {
  let paths = observed.get(app.vault);
  if (!paths) { paths = new Set(); observed.set(app.vault, paths); }
  return paths;
}
function ledgerFiles(app: App): string[] {
  const files = app.vault.getFiles?.() ?? [];
  return [...new Set([AGENT_LEDGER_PATH, agentLedgerMonthPath(), ...knownPaths(app),
    ...files.map((file) => file.path).filter((path) => path.startsWith(`${AGENT_LEDGER_FOLDER}/`) && path.endsWith(".md"))])];
}
function indexPaths(source: string): string[] {
  return [...source.matchAll(/^<!-- molbio-agent-ledger-file: (.+) -->\r?$/gm)].map((match) => match[1]);
}
async function assertHistoryPresent(app: App): Promise<void> {
  const paths = knownPaths(app);
  const index = app.vault.getAbstractFileByPath(AGENT_LEDGER_PATH);
  if (index) {
    const listed = await readIndexPaths(app, index as import("obsidian").TFile);
    if (listed.length || parseAgentWrites(await app.vault.read(index as import("obsidian").TFile)).length) paths.add(AGENT_LEDGER_PATH);
    for (const path of listed) paths.add(path);
  } else {
    // An empty, never-indexed month or an unrelated sync copy is not lost history.
    for (const file of app.vault.getFiles?.() ?? []) {
      if (file.path.startsWith(`${AGENT_LEDGER_FOLDER}/`) && /^\d{4}-\d{2}\.md$/.test(file.path.slice(AGENT_LEDGER_FOLDER.length + 1))
        && /```molbio-agent-write(?:[-\s]|$)/.test(await app.vault.read(file))) paths.add(AGENT_LEDGER_PATH);
    }
  }
  const missing = [...paths].filter((path) => !app.vault.getAbstractFileByPath(path));
  if (missing.length) {
    const message = `Agent ledger file disappeared: ${missing.join(", ")}. Restore it before another agent write.`;
    warnings.set(app.vault, [message]);
    throw new Error(message);
  }
}
async function ensurePrivate(app: App, path: string): Promise<import("obsidian").TFile> {
  const file = app.vault.getAbstractFileByPath(path) as import("obsidian").TFile;
  const stamp = fileStamp(file);
  if (stamp === null || prepared.get(app.vault)?.get(file) !== stamp) {
    const source = await app.vault.read(file);
    if (withPrivateFlag(source) !== source) await app.vault.process(file, withPrivateFlag);
    markPrivate(app, file);
  }
  return file;
}
/** Append at the host's append boundary; never rewrite an ever-growing history. */
async function appendEvent(app: App, kind: string, value: unknown): Promise<void> {
  const previous = queues.get(app.vault) ?? Promise.resolve();
  const write = previous.catch(() => {}).then(async () => {
    await assertHistoryPresent(app);
    const path = agentLedgerMonthPath();
    for (const folder of ["MolBio", AGENT_LEDGER_FOLDER]) {
      const parent = app.vault.getAbstractFileByPath(folder);
      if (parent && "stat" in parent) throw new Error(`"${folder}" is a file; restore the ledger folder before another agent write.`);
      if (!parent) await app.vault.createFolder(folder);
    }
    if (!app.vault.getAbstractFileByPath(AGENT_LEDGER_PATH)) await app.vault.create(AGENT_LEDGER_PATH, LEDGER_HEADER);
    const index = await ensurePrivate(app, AGENT_LEDGER_PATH);
    const paths = await readIndexPaths(app, index);
    const line = `\n\`\`\`${kind}\n${JSON.stringify(value)}\n\`\`\`\n`;
    if (app.vault.getAbstractFileByPath(path)) {
      const file = await ensurePrivate(app, path);
      await app.vault.append(file, line); markPrivate(app, file);
    } else {
      await app.vault.create(path, LEDGER_HEADER + line);
      markPrivate(app, app.vault.getAbstractFileByPath(path)!);
    }
    if (!paths.includes(path)) {
      // Only files that already contain an event belong in the required-history index.
      await app.vault.append(index, `\n<!-- molbio-agent-ledger-file: ${path} -->\n`);
      indexes.set(app.vault, { file: index, stamp: fileStamp(index), paths: [...paths, path] });
      markPrivate(app, index);
    }
    knownPaths(app).add(AGENT_LEDGER_PATH); knownPaths(app).add(path);
  });
  queues.set(app.vault, write);
  try { await write; }
  finally { if (queues.get(app.vault) === write) queues.delete(app.vault); }
}
type LedgerFeatureFields = { start?: unknown; end?: unknown; id?: unknown };
interface LedgerFeatureChange {
  originalFeature?: LedgerFeatureFields | null;
  nextFeature?: LedgerFeatureFields | null;
  originalIndex?: unknown;
  nextIndex?: unknown;
}

/** Store coordinate changes without repeating unchanged feature names and qualifiers. */
export function compactAgentChanges(changes: unknown): unknown {
  if (!changes || typeof changes !== "object" || Array.isArray(changes)) return changes;
  const result = { ...changes } as Record<string, unknown>;
  // replacement is the same bases as insertedBases, already retained for recovery.
  if ("insertedBases" in result) delete result.replacement;
  if (Array.isArray(result.featureChanges)) result.featureChanges = result.featureChanges.map((change: LedgerFeatureChange | null | undefined) => {
    if (!change?.originalFeature || !change?.nextFeature) return change;
    const { start: a, end: b, ...before } = change.originalFeature;
    const { start: c, end: d, ...after } = change.nextFeature;
    if (JSON.stringify(before) !== JSON.stringify(after)) return change;
    return { originalIndex: change.originalIndex, nextIndex: change.nextIndex,
      ...(before.id ? { featureId: before.id } : {}), before: { start: a, end: b }, after: { start: c, end: d } };
  });
  return result;
}
export async function appendAgentWrite(app: App, input: WriteInput): Promise<AgentWriteRecord> {
  const record = { ...input, ...(input.changes ? { changes: compactAgentChanges(input.changes) } : {}), id: randomUUID(), time: new Date().toISOString() };
  await appendEvent(app, "molbio-agent-write", record);
  return record;
}
/** Must finish before dispatching a write; a crash leaves this visible as uncertain. */
export async function beginAgentWrite(app: App, input: WriteInput): Promise<AgentWriteRecord> {
  const record: AgentWriteRecord = { ...input, ...(input.changes ? { changes: compactAgentChanges(input.changes) } : {}), id: randomUUID(), time: new Date().toISOString(), status: "pending" };
  await appendEvent(app, "molbio-agent-write-pending", record);
  return record;
}
export async function updatePendingAgentWrite(app: App, pending: AgentWriteRecord, input: WriteInput): Promise<void> {
  await appendEvent(app, "molbio-agent-write-pending", {
    ...input, ...(input.changes ? { changes: compactAgentChanges(input.changes) } : {}), id: pending.id, time: pending.time, status: "pending",
  });
}
export async function settleAgentWrite(app: App, pending: AgentWriteRecord, input: WriteInput | null): Promise<void> {
  // Append in the current month even when the request began before midnight.
  if (!input) { await appendEvent(app, "molbio-agent-write-cancelled", { id: pending.id }); return; }
  await appendEvent(app, "molbio-agent-write", { ...input, ...(input.changes ? { changes: compactAgentChanges(input.changes) } : {}), id: pending.id, time: pending.time });
}
export interface AgentLedgerParseResult { records: AgentWriteRecord[]; unreadableLines: number[]; }
type LedgerPathFields = { path?: unknown; revision?: unknown } | null;
export function parseAgentWriteLedger(source: string): AgentLedgerParseResult {
  const records = new Map<string, AgentWriteRecord>();
  const unreadableLines: number[] = [];
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const fence = /^\s*```(molbio-agent-write(?:-pending|-cancelled)?)[ \t]*$/.exec(lines[i]);
    if (!fence) {
      if (/```molbio-agent-write(?:[-\s]|$)/.test(lines[i])) unreadableLines.push(i + 2);
      continue;
    }
    const line = i + 2;
    try {
      const r = JSON.parse(lines[i + 1]);
      if (!/^\s*```[ \t]*$/.test(lines[i + 2] ?? "")) throw new Error("Unclosed record");
      if (fence[1] === "molbio-agent-write-cancelled") {
        if (typeof r.id !== "string") throw new Error("Missing id");
        records.delete(r.id);
      } else {
        if (typeof r.id !== "string" || typeof r.time !== "string" || typeof r.actor !== "string"
          || typeof r.operation !== "string" || typeof r.summary !== "string" || !Array.isArray(r.parents) || !Array.isArray(r.targets)
          || !r.parents.every((p: LedgerPathFields) => p && typeof p.path === "string" && typeof p.revision === "string")
          || !r.targets.every((t: LedgerPathFields) => t && typeof t.path === "string" && (t.revision === undefined || typeof t.revision === "string"))) throw new Error("Invalid record");
        const { status: _status, ...record } = r;
        records.set(r.id, { ...record, ...(fence[1].endsWith("-pending") && r.committed !== true ? { status: "pending" as const } : {}) });
      }
      i += 2;
    } catch { unreadableLines.push(line); }
  }
  return { records: [...records.values()], unreadableLines };
}
export function parseAgentWrites(source: string): AgentWriteRecord[] { return parseAgentWriteLedger(source).records; }
/** The one overwrite rule: a settled route record owns exactly the bytes it wrote. */
export function routeWroteUnchanged(records: readonly AgentWriteRecord[], operation: string, summary: string, path: string, revision: string): boolean {
  return records.some((record) => record.status !== "pending" && record.operation === operation && record.summary === summary
    && record.targets.some((target) => target.path === path && target.revision === revision));
}
/** Why the next agent write would be refused for missing ledger history, or undefined. */
export async function agentLedgerHistoryProblem(app: App): Promise<string | undefined> {
  app = (app as unknown as Record<symbol, App>)[VAULT_PATH_LOCK_TARGET] ?? app;
  try { await assertHistoryPresent(app); return undefined; } catch (error) { return (error as Error).message; }
}
export async function readAgentWrites(app: App): Promise<AgentWriteRecord[]> {
  // History recovery belongs to the ledger, outside the operation's scientific
  // write facade; that facade deliberately refuses all ledger mutations.
  app = (app as unknown as Record<symbol, App>)[VAULT_PATH_LOCK_TARGET] ?? app;
  const notices: string[] = [];
  try { await assertHistoryPresent(app); } catch (error) { notices.push((error as Error).message); }
  const sources: string[] = [];
  for (const path of ledgerFiles(app).sort()) {
    const file = app.vault.getAbstractFileByPath(path);
    if (!file) continue;
    const source = await app.vault.read(file as import("obsidian").TFile);
    sources.push(source);
    const parsed = parseAgentWriteLedger(source);
    if (parsed.unreadableLines.length) notices.push(`${path}: ${parsed.unreadableLines.length} unreadable record(s), line(s) ${parsed.unreadableLines.join(", ")}. The original text is preserved.`);
  }
  // Fold across month boundaries too: a January settlement resolves its December pending record.
  const records = parseAgentWrites(sources.join("\n"));
  // A crash or full disk can interrupt both confirmation appends. Recover only
  // exact planned output bytes, never mere existence, changed files or deletion.
  // Do not wait behind a still-running write (which may itself be awaiting this read).
  const closed = new Set<AgentWriteRecord>();
  if (!queues.has(app.vault) && !notices.length) for (const [index, record] of records.entries()) {
    if (record.status !== "pending" || !record.targets.some((target) => target.revision
      && !record.parents.some((parent) => parent.path === target.path && parent.revision === target.revision))) continue;
    // A matching file alone grants no ownership: its path must also be bound
    // by the saved change, so a copied pending record cannot adopt another note.
    const changes = record.changes as { textChanges?: Array<{ path?: string }>; renamed?: { to?: string };
      importTrace?: { notePath?: string; tracePath?: string }; intent?: string; removedPrimer?: unknown } | undefined;
    const bound = new Set([...(Array.isArray(changes?.textChanges) ? changes.textChanges.map((change) => change.path) : []),
      changes?.renamed?.to, changes?.importTrace?.notePath, changes?.importTrace?.tracePath,
      ...((record.operation === "sequence-edit" && changes?.intent || record.operation === "primer" && changes?.removedPrimer)
        ? record.parents.map((parent) => parent.path) : [])]);
    if (record.targets.some((target) => target.revision && !bound.has(target.path))) continue;
    // Only the newest record for a file can own its current bytes: a retry of a
    // stopped write plans the same bytes again. A later record that began from
    // the same bytes shows this attempt never wrote, so it is closed as not completed.
    const files = record.targets.filter((target) => target.revision).map((target) => target.path);
    const parentOf = (entry: AgentWriteRecord, path: string) => entry.parents.find((parent) => parent.path === path)?.revision;
    const later = records.slice(index + 1).filter((entry) => entry.targets.some((target) => files.includes(target.path)));
    if (later.length) {
      if (later.some((entry) => files.every((path) => entry.targets.some((target) => target.path === path) && parentOf(entry, path) === parentOf(record, path)))) {
        try { await settleAgentWrite(app, record, null); closed.add(record); }
        catch { notices.push(`Could not close the stopped agent record ${record.id}; check ledger permissions and disk space.`); }
      }
      continue;
    }
    try {
      let matches = record.targets.length > 0;
      for (const target of record.targets) {
        const file = app.vault.getAbstractFileByPath(target.path) as import("obsidian").TFile | null;
        if (!file || (!target.revision && "stat" in file)) { matches = false; break; }
        if (!target.revision) continue; // Existing output folders have no content revision.
        const current = /^(?:md|canvas|base|json)$/.test(file.extension)
          ? computeVaultRevision(await app.vault.read(file)) : computeVaultBinaryRevision(await app.vault.readBinary(file));
        if (current !== target.revision) { matches = false; break; }
      }
      if (matches) {
        const { status: _pending, ...completed } = record;
        await settleAgentWrite(app, record, completed);
        delete record.status;
      }
    } catch { notices.push(`Could not complete the recovered agent record ${record.id}; check ledger permissions and disk space.`); }
  }
  warnings.set(app.vault, notices);
  return records.filter((record) => !closed.has(record)).sort((a, b) => a.time.localeCompare(b.time));
}
