import { isAgentLedgerPath, agentLedgerWarnings, readAgentWrites, type AgentWriteRecord } from "./agent-write-ledger";
import { join } from "path";
import { TFile, type App, type TAbstractFile } from "obsidian";
import { getAgentCommandSession, type AgentCommandSession, type AgentCommandSnapshot } from "./agent-command-session";
import { AgentRunArchive, observeRunFile, recordFromSnapshot } from "./agent-run-record";
import { agentRunBookkeepingPaths, logActivity } from "./view/activity-log";
import type { AgentTerminalPlugin } from "./agent-launch-context";

/** Plugin lifetime, independent of modal/view lifetime. */
export class AgentRunService {
  readonly session: AgentCommandSession;
  readonly archive: AgentRunArchive;
  readonly ready: Promise<void>;
  error: string | null = null;
  writes: AgentWriteRecord[] = [];
  ledgerWarning = "";
  private ledgerTimer: ReturnType<typeof setTimeout> | null = null;
  private ledgerRead = 0;
  private listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private dirty = new Set<string>();
  private cleanup: Array<() => void> = [];
  private disposed = false;
  private archiveUnavailable = false;
  private observedRunIds = new Set<string>();
  constructor(readonly app: App, owner: object, directory: string) {
    this.archive = new AgentRunArchive(directory);
    this.ready = this.archive.load().then(async (interrupted) => {
      for (const record of interrupted) {
        const file = record.source.notePath ? app.vault.getAbstractFileByPath(record.source.notePath) : null;
        if (file instanceof TFile) await logActivity(app, file, "agent-terminal", "In-app command interrupted", record.actor, {
          operationId: "agent-terminal-command", actorClient: "embedded-command", resultStatus: "interrupted",
          resultDetail: JSON.stringify({ runId: record.id, status: record.status, startedAt: record.startedAt, endedAt: record.endedAt, exitCode: record.exitCode }),
        }, record.id);
      }
      await this.refreshWrites();
      this.emit();
    }).catch(() => { this.archiveUnavailable = true; this.error = "Run archive could not be opened. Check plugin-folder permissions, then reload MolBio."; this.emit(); });
    this.session = getAgentCommandSession(owner, (cleanup) => this.cleanup.push(cleanup), {
      settings: () => this.archive.settings,
      beforeLaunch: async (snapshot) => {
        await this.ready;
        if (this.archiveUnavailable) throw new Error("Run archive unavailable");
        const record = this.archive.records.get(snapshot.runId) ?? recordFromSnapshot(snapshot);
        await this.archive.save(record);
      },
    });
    this.cleanup.push(this.session.subscribe((snapshot) => this.capture(snapshot)));
    const observe = (file: TAbstractFile, change: "created" | "modified") => {
      if (isAgentLedgerPath(file.path, "ledger")) { this.scheduleLedgerRead(); return; }
      if (!(file instanceof TFile) || agentRunBookkeepingPaths(app).has(file.path)) return;
      // Filesystem watcher delivery can lag process exit. Use the file mtime to
      // match the run window, including completed runs from this plugin lifetime.
      const at = new Date(file.stat.mtime || Date.now()).toISOString();
      for (const id of this.observedRunIds) {
        const record = this.archive.records.get(id);
        if (record && observeRunFile(record, file.path, change, at, app.vault.configDir)) {
          this.dirty.add(record.id); this.schedule(); this.emit();
        }
      }
    };
    const created = app.vault.on("create", (file) => observe(file, "created"));
    const modified = app.vault.on("modify", (file) => observe(file, "modified"));
    const deleted = app.vault.on("delete", (file) => { if (isAgentLedgerPath(file.path, "ledger")) this.scheduleLedgerRead(); });
    const renamed = app.vault.on("rename", (file, oldPath) => {
      if (isAgentLedgerPath(file.path, "ledger") || isAgentLedgerPath(oldPath, "ledger")) this.scheduleLedgerRead();
    });
    this.cleanup.push(() => app.vault.offref(created), () => app.vault.offref(modified), () => app.vault.offref(deleted), () => app.vault.offref(renamed));
  }

  private scheduleLedgerRead(): void {
    if (!this.ledgerTimer && !this.disposed) this.ledgerTimer = setTimeout(() => {
      this.ledgerTimer = null; void this.refreshWrites();
    }, 100);
  }
  async refreshWrites(): Promise<void> {
    const read = ++this.ledgerRead;
    try {
      const writes = await readAgentWrites(this.app);
      if (read !== this.ledgerRead || this.disposed) return;
      this.writes = writes; this.ledgerWarning = agentLedgerWarnings(this.app).join(" "); this.emit();
    } catch {
      if (read !== this.ledgerRead || this.disposed) return;
      this.ledgerWarning = "The agent ledger could not be read. Check vault permissions."; this.emit();
    }
  }

  subscribe(listener: () => void): () => void { this.listeners.add(listener); listener(); return () => { this.listeners.delete(listener); }; }
  private emit(): void { for (const listener of this.listeners) { try { listener(); } catch { /* view may have detached */ } } }
  private capture(snapshot: Readonly<AgentCommandSnapshot>): void {
    if (!snapshot.runId) return;
    this.observedRunIds.add(snapshot.runId);
    const record = recordFromSnapshot(snapshot, this.archive.records.get(snapshot.runId));
    this.archive.records.set(record.id, record);
    this.dirty.add(record.id);
    if (snapshot.busy) this.schedule();
    else void this.flush();
    this.emit();
  }
  private schedule(): void {
    if (!this.timer && !this.disposed) this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, 250);
  }
  async flush(): Promise<void> {
    await this.ready;
    const ids = [...this.dirty]; this.dirty.clear();
    try {
      for (const id of ids) { const record = this.archive.records.get(id); if (record) await this.archive.save(record); }
      await this.archive.flush();
      if (!this.archiveUnavailable && this.error) { this.error = null; this.emit(); }
    } catch {
      for (const id of ids) this.dirty.add(id);
      this.error = "Run changes could not be saved. Live output remains available; check plugin-folder permissions and disk space.";
      this.emit();
    }
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    // Publish interrupted immediately while the process group is being terminated.
    this.session.dispose();
    const snapshot = this.session.snapshot;
    if (snapshot.busy) {
      this.capture({ ...snapshot, busy: false, status: "interrupted", endedAt: new Date().toISOString() });
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.ledgerTimer) clearTimeout(this.ledgerTimer);
    this.ledgerTimer = null;
    for (const cleanup of this.cleanup) cleanup();
    void this.flush();
    this.listeners.clear();
  }
}
const services = new WeakMap<object, AgentRunService>();
export function getAgentRunService(app: App, plugin?: AgentTerminalPlugin): AgentRunService | null {
  const existing = services.get(app);
  if (existing) return existing;
  const adapter = app.vault.adapter as { getBasePath?: () => string };
  const base = adapter?.getBasePath?.();
  // Lightweight preview/test hosts retain the session without touching disk.
  if (!base || !plugin?.manifest?.id || !plugin.register || typeof app.vault.on !== "function") return null;
  const service = new AgentRunService(app, plugin, join(base, app.vault.configDir, "plugins", plugin.manifest.id, "agent-runs"));
  services.set(app, service);
  plugin.register(() => { service.dispose(); services.delete(app); });
  return service;
}
