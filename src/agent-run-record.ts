/** Local run archive. Never copied into source-note activity or launch bundles.
 * Atomic, owner-only JSON files under the vault's plugin data directory.
 */
import { randomUUID } from "crypto";
import { constants, lstatSync, renameSync, unlinkSync, type Stats } from "fs";
import { access, lstat, mkdir, open, readdir, realpath } from "fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "path";
import type { AgentCommandSettings, AgentCommandSnapshot, AgentRunSelection } from "./agent-command-session";

export type AgentRunStatus = "running" | "succeeded" | "failed" | "stopped" | "interrupted";
export interface AgentRunRecord {
  version: 1;
  id: string;
  /** Shell source exactly as submitted, not the generated environment preamble. */
  command: string;
  args: string[];
  cwd: string | null;
  source: { notePath: string | null; selection: AgentRunSelection | null };
  actor: string;
  startedAt: string;
  endedAt: string | null;
  status: AgentRunStatus;
  exitCode: number | null;
  terminationReason: string | null;
  transcript: { text: string; truncatedBytes: number };
  /** Observed vault events, not proof of process authorship. */
  results: Array<{ path: string; change: "created" | "modified"; observedAt: string }>;
}
export interface AgentRunSettings extends AgentCommandSettings {
  saveRunHistory: boolean;
}
export const DEFAULT_RUN_SETTINGS: AgentRunSettings = { timeoutMs: 0, transcriptBytes: 1024 * 1024, saveRunHistory: true };
export function validRunSettings(value: unknown, historyDefault = true): AgentRunSettings {
  const v = value as Partial<AgentRunSettings> | null;
  if (!v || !Number.isSafeInteger(v.timeoutMs) || v.timeoutMs! < 0
    || !Number.isSafeInteger(v.transcriptBytes) || v.transcriptBytes! < 1) {
    throw new Error("Use nonnegative integer timeout milliseconds and positive integer transcript bytes.");
  }
  if (v.saveRunHistory !== undefined && typeof v.saveRunHistory !== "boolean") throw new Error("Invalid run history preference");
  return { timeoutMs: v.timeoutMs!, transcriptBytes: v.transcriptBytes!, saveRunHistory: v.saveRunHistory ?? historyDefault };
}
export function recordFromSnapshot(s: Readonly<AgentCommandSnapshot>, previous?: AgentRunRecord): AgentRunRecord {
  return {
    version: 1, id: s.runId, command: s.command, args: [...s.args], cwd: s.cwd,
    source: { notePath: s.notePath, selection: s.selection ? { ...s.selection } : null }, actor: s.actor,
    startedAt: s.startedAt!, endedAt: s.endedAt, exitCode: s.exitCode,
    status: s.busy ? "running" : s.status === "succeeded" ? "succeeded"
      : s.status === "stopped" ? "stopped" : s.status === "interrupted" ? "interrupted" : "failed",
    terminationReason: s.status === "timed-out" ? "Configured timeout reached" : null,
    transcript: { text: s.output, truncatedBytes: s.truncatedBytes },
    results: previous?.results.map((r) => ({ ...r })) ?? [],
  };
}
export function observeRunFile(record: AgentRunRecord, path: string, change: "created" | "modified", at: string, configDir: string): boolean {
  if ((record.status !== "running" && !record.endedAt) || at < record.startedAt || (record.endedAt && at > record.endedAt)
    || !path || path.startsWith("/") || path.split("/").some((p) => p === ".." || p.startsWith("."))
    || path === configDir || path.startsWith(`${configDir}/`) || path.startsWith("MolBio/Provenance/")) return false;
  const found = record.results.find((r) => r.path === path);
  if (!found) record.results.push({ path, change, observedAt: at });
  else found.observedAt = at;
  return true;
}
function validRunTime(value: unknown): value is string {
  // Date.parse also accepts numbers and arrays by coercion, but history sorts the original strings.
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}
function validSelection(value: unknown): value is AgentRunSelection {
  if (!value || typeof value !== "object") return false;
  const s = value as Partial<AgentRunSelection>;
  return typeof s.kind === "string" && typeof s.filePath === "string"
    && Number.isSafeInteger(s.startBp) && Number.isSafeInteger(s.endBp)
    && (typeof s.strand === "string" || Number.isFinite(s.strand))
    && (s.label === null || typeof s.label === "string");
}
function validRecord(value: unknown): value is AgentRunRecord {
  const r = value as AgentRunRecord;
  return !!r && r.version === 1 && typeof r.id === "string" && /^[a-zA-Z0-9-]+$/.test(r.id) && r.id.toLowerCase() !== "settings"
    && typeof r.command === "string" && Array.isArray(r.args) && r.args.every((s) => typeof s === "string")
    && (r.cwd === null || typeof r.cwd === "string") && typeof r.actor === "string"
    && validRunTime(r.startedAt) && (r.endedAt === null || validRunTime(r.endedAt))
    && ["running", "succeeded", "failed", "stopped", "interrupted"].includes(r.status)
    && (r.exitCode === null || Number.isInteger(r.exitCode))
    && (r.terminationReason === null || typeof r.terminationReason === "string") && !!r.source
    && (r.source.notePath === null || typeof r.source.notePath === "string")
    && (r.source.selection === null || validSelection(r.source.selection))
    && !!r.transcript && typeof r.transcript.text === "string" && Number.isSafeInteger(r.transcript.truncatedBytes)
    && r.transcript.truncatedBytes >= 0
    && Array.isArray(r.results) && r.results.every((f) => !!f && typeof f.path === "string" && validRunTime(f.observedAt)
      && (f.change === "created" || f.change === "modified"));
}

function owned(stat: Stats): boolean {
  return typeof process.getuid !== "function" || stat.uid === process.getuid();
}
function privateFile(stat: Stats): boolean {
  return stat.isFile() && stat.nlink === 1 && owned(stat) && (process.platform === "win32" || (stat.mode & 0o077) === 0);
}
function sameFile(a: Stats | undefined, b: Stats): boolean {
  return !!a && a.dev === b.dev && a.ino === b.ino;
}
function sameRevision(a: Stats, b: Stats): boolean {
  return sameFile(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

export class AgentRunArchive {
  readonly records = new Map<string, AgentRunRecord>();
  settings = { ...DEFAULT_RUN_SETTINGS };
  settingsUnavailable = false;
  /** Generic warning; never surface raw file content or shell errors. */
  warning: string | null = null;
  private queue: Promise<void> = Promise.resolve();
  private resolvedRoot?: string;
  private folderIdentity?: Stats;
  private readonly revisions = new Map<string, Stats>();
  constructor(readonly directory: string, private readonly vaultRoot?: string) {}

  /** The host may open a linked vault. Below its root each component must be a real directory. */
  private async folder(create: boolean): Promise<string | null> {
    const root = this.vaultRoot ?? dirname(this.directory);
    const subpath = relative(root, this.directory);
    if (!subpath || isAbsolute(subpath) || subpath.split(sep).includes("..")) throw new Error("Invalid run archive path");
    if (!this.vaultRoot && !(await lstat(root)).isDirectory()) throw new Error("Invalid run archive parent");
    let current = await realpath(root);
    this.resolvedRoot ??= current;
    if (current !== this.resolvedRoot) throw new Error("Run archive root changed");
    const folder = join(current, subpath);
    for (const part of subpath.split(sep)) {
      current = join(current, part);
      let stat: Stats;
      try { stat = await lstat(current); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || this.folderIdentity) throw error;
        if (!create) return null;
        if (await realpath(dirname(current)) !== dirname(current)) throw new Error("Run archive parent changed");
        await mkdir(current, { mode: 0o700 });
        stat = await lstat(current);
      }
      if (!stat.isDirectory() || !owned(stat) || (process.platform !== "win32" && (stat.mode & 0o002) !== 0)) {
        throw new Error("Invalid run archive directory");
      }
      if (current === folder) {
        if ((process.platform !== "win32" && (stat.mode & 0o077) !== 0)
          || (this.folderIdentity && !sameFile(stat, this.folderIdentity))) throw new Error("Unsafe run archive directory");
        this.folderIdentity = stat;
      }
    }
    return folder;
  }

  private async read(folder: string, name: string): Promise<{ value: unknown; stat: Stats }> {
    const path = join(folder, name);
    const before = await lstat(path);
    if (!privateFile(before)) throw new Error("Unsafe run file");
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = await file.stat();
      if (!privateFile(stat) || !sameRevision(before, stat) || !sameFile(this.folderIdentity, await lstat(folder))) {
        throw new Error("Run file changed");
      }
      return { value: JSON.parse(await file.readFile("utf8")), stat };
    } finally { await file.close(); }
  }

  async load(): Promise<AgentRunRecord[]> {
    const folder = await this.folder(false);
    if (!folder) return [];
    try {
      const { value, stat } = await this.read(folder, "settings.json");
      this.settings = validRunSettings(value);
      this.revisions.set("settings.json", stat);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        this.settingsUnavailable = true;
        this.warning = "Run settings could not be read. Check the settings file and reload MolBio before starting a command.";
      }
    }
    const interrupted: AgentRunRecord[] = [];
    for (const name of await readdir(folder)) {
      if (!name.endsWith(".json") || name === "settings.json") continue;
      try {
        const { value: record, stat } = await this.read(folder, name);
        if (!validRecord(record) || name !== `${record.id}.json`) throw new Error("Invalid run record");
        this.revisions.set(name, stat);
        if (record.status === "running") {
          record.status = "interrupted";
          // Restart time is not a known process end time.
          record.endedAt = null;
          record.terminationReason = "Obsidian closed before a final outcome was saved; end time unknown";
          await this.save(record);
          interrupted.push(record);
        }
        this.records.set(record.id, record);
      } catch { this.warning = "Some run records could not be read; their files were preserved."; }
    }
    return interrupted;
  }
  list(): AgentRunRecord[] { return [...this.records.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)); }
  save(record: AgentRunRecord): Promise<void> {
    if (!validRecord(record)) return Promise.reject(new Error("Invalid run record"));
    this.records.set(record.id, record);
    return this.write(`${record.id}.json`, record);
  }
  /** A session-only command still requires a usable archive and its saved privacy preference. */
  async checkSessionAccess(): Promise<void> {
    const folder = await this.folder(false);
    const expected = this.revisions.get("settings.json");
    if (!folder || !expected) throw new Error("Run settings unavailable");
    const current = await lstat(join(folder, "settings.json"));
    if (!privateFile(current) || !sameRevision(current, expected)) throw new Error("Run settings changed");
    await access(folder, constants.W_OK | constants.X_OK);
  }
  async saveSettings(settings: AgentCommandSettings & { saveRunHistory?: boolean }): Promise<void> {
    const validated = validRunSettings(settings, this.settings.saveRunHistory);
    await this.write("settings.json", validated);
    this.settings = validated;
  }
  private write(name: string, value: unknown): Promise<void> {
    if (!/^[a-zA-Z0-9-]+\.json$/.test(name)) return Promise.reject(new Error("Invalid run filename"));
    const json = JSON.stringify(value, null, 2) + "\n";
    const task = this.queue.catch(() => undefined).then(async () => {
      const folder = await this.folder(true);
      if (!folder) throw new Error("Run archive unavailable");
      const target = join(folder, name);
      const temporary = join(folder, `.${randomUUID()}.tmp`);
      const file = await open(temporary, "wx", 0o600);
      let staged: Stats | undefined;
      try {
        try {
          staged = await file.stat();
          if (!privateFile(staged) || !sameFile(this.folderIdentity, await lstat(folder))) throw new Error("Unsafe run output");
          await file.writeFile(json);
          staged = await file.stat();
        } finally { await file.close(); }
        if (await this.folder(false) !== folder) throw new Error("Run archive moved");
        // Only replace a revision read or saved by this archive. Keep unreadable records intact.
        const previous = this.revisions.get(name);
        const current = lstatSync(target, { throwIfNoEntry: false });
        const expected = previous ? current && privateFile(current) && sameRevision(current, previous) : !current;
        const output = lstatSync(temporary);
        if (!expected || !privateFile(output) || !sameRevision(output, staged)) throw new Error("Run file changed");
        renameSync(temporary, target);
        const saved = lstatSync(target);
        if (!privateFile(saved) || !sameFile(saved, staged)) throw new Error("Run file changed");
        this.revisions.set(name, saved);
      } catch (error) {
        try {
          if (staged && sameFile(this.folderIdentity, lstatSync(folder)) && sameFile(staged, lstatSync(temporary))) unlinkSync(temporary);
        } catch { /* Leave uncertain files in place. */ }
        throw error;
      }
    });
    this.queue = task;
    return task;
  }
  async flush(): Promise<void> { await this.queue; }
}
