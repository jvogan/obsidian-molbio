/** Local run archive. Never copied into source-note activity or launch bundles.
 * Atomic, owner-only JSON files under the vault's plugin data directory.
 */
import { mkdir, readFile, readdir, rename, writeFile, chmod } from "fs/promises";
import { join } from "path";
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
export const DEFAULT_RUN_SETTINGS: AgentCommandSettings = { timeoutMs: 0, transcriptBytes: 1024 * 1024 };
export function validRunSettings(value: unknown): AgentCommandSettings {
  const v = value as Partial<AgentCommandSettings> | null;
  if (!v || !Number.isSafeInteger(v.timeoutMs) || v.timeoutMs! < 0
    || !Number.isSafeInteger(v.transcriptBytes) || v.transcriptBytes! < 1) {
    throw new Error("Use nonnegative integer timeout milliseconds and positive integer transcript bytes.");
  }
  return { timeoutMs: v.timeoutMs!, transcriptBytes: v.transcriptBytes! };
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
function validRecord(value: unknown): value is AgentRunRecord {
  const r = value as AgentRunRecord;
  return !!r && r.version === 1 && typeof r.id === "string" && /^[a-zA-Z0-9-]+$/.test(r.id)
    && typeof r.command === "string" && Array.isArray(r.args) && r.args.every((s) => typeof s === "string")
    && (r.cwd === null || typeof r.cwd === "string") && typeof r.actor === "string"
    && Number.isFinite(Date.parse(r.startedAt)) && (r.endedAt === null || Number.isFinite(Date.parse(r.endedAt)))
    && ["running", "succeeded", "failed", "stopped", "interrupted"].includes(r.status)
    && (r.exitCode === null || Number.isInteger(r.exitCode)) && !!r.source
    && (r.source.notePath === null || typeof r.source.notePath === "string")
    && !!r.transcript && typeof r.transcript.text === "string" && Number.isSafeInteger(r.transcript.truncatedBytes)
    && Array.isArray(r.results) && r.results.every((f) => typeof f.path === "string" && typeof f.observedAt === "string"
      && (f.change === "created" || f.change === "modified"));
}
export class AgentRunArchive {
  readonly records = new Map<string, AgentRunRecord>();
  settings = { ...DEFAULT_RUN_SETTINGS };
  /** Generic warning; never surface raw file content or shell errors. */
  warning: string | null = null;
  private queue: Promise<void> = Promise.resolve();
  constructor(readonly directory: string) {}
  async load(): Promise<AgentRunRecord[]> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await chmod(this.directory, 0o700);
    try { this.settings = validRunSettings(JSON.parse(await readFile(join(this.directory, "settings.json"), "utf8"))); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") this.warning = "Run settings could not be read; defaults are active."; }
    const interrupted: AgentRunRecord[] = [];
    for (const name of await readdir(this.directory)) {
      if (!name.endsWith(".json") || name === "settings.json") continue;
      try {
        const record: unknown = JSON.parse(await readFile(join(this.directory, name), "utf8"));
        if (!validRecord(record) || name !== `${record.id}.json`) throw new Error("Invalid run record");
        if (record.status === "running") {
          record.status = "interrupted";
          // Restart time is not a known process end time.
          record.endedAt = null;
          record.terminationReason = "Obsidian closed before a final outcome was saved; end time unknown";
          interrupted.push(record);
          await this.save(record);
        }
        this.records.set(record.id, record);
      } catch { this.warning = "Some run records could not be read; their files were preserved."; }
    }
    return interrupted;
  }
  list(): AgentRunRecord[] { return [...this.records.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)); }
  save(record: AgentRunRecord): Promise<void> {
    this.records.set(record.id, record);
    return this.write(`${record.id}.json`, record);
  }
  async saveSettings(settings: AgentCommandSettings): Promise<void> {
    const validated = validRunSettings(settings);
    await this.write("settings.json", validated);
    this.settings = validated;
  }
  private write(name: string, value: unknown): Promise<void> {
    if (!/^[a-zA-Z0-9-]+\.json$/.test(name)) return Promise.reject(new Error("Invalid run filename"));
    const json = JSON.stringify(value, null, 2) + "\n";
    const task = this.queue.catch(() => undefined).then(async () => {
      const target = join(this.directory, name);
      const temporary = `${target}.tmp`;
      await writeFile(temporary, json, { mode: 0o600 });
      await chmod(temporary, 0o600);
      await rename(temporary, target);
    });
    this.queue = task;
    return task;
  }
  async flush(): Promise<void> { await this.queue; }
}
