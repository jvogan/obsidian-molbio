/** Plugin-owned command lifetime. UI subscriptions never own the process.
 * Trusted shell commands only; output retention never limits process capacity.
 */
import { spawn, type ChildProcess, type SpawnOptions } from "child_process";
import { randomUUID } from "crypto";

export const AGENT_COMMAND_TIMEOUT_MS = 0;
export const AGENT_COMMAND_OUTPUT_BYTES = 1024 * 1024;
const TERMINATE_GRACE_MS = 1_000;
export type AgentCommandStatus = "idle" | "preparing" | "running" | "stopping"
  | "succeeded" | "failed" | "stopped" | "interrupted" | "timed-out";
export interface AgentCommandMetadata {
  runId: string;
  status: AgentCommandStatus;
  startedAt: string | null;
  endedAt: string | null;
  exitCode: number | null;
}
export interface AgentCommandSnapshot extends AgentCommandMetadata {
  notePath: string | null;
  cwd: string | null;
  output: string;
  busy: boolean;
  activityWriteFailed: boolean;
  command: string;
  args: string[];
  actor: string;
  selection: AgentRunSelection | null;
  truncatedBytes: number;
}
export interface AgentRunSelection {
  kind: string;
  filePath: string;
  startBp: number;
  endBp: number;
  strand: string | number;
  label: string | null;
}
export interface AgentCommandSettings {
  /** 0 disables the deadline. */
  timeoutMs: number;
  /** Retained UTF-8 tail, never a process output limit. */
  transcriptBytes: number;
}
interface PreparedCommand { file: string; args: string[]; cwd: string; }
export interface AgentCommandRequest {
  command?: string;
  args?: string[];
  actor?: string;
  selection?: AgentRunSelection | null;
  notePath?: string | null;
  cwd?: string | null;
  prologue: string;
  prepare: () => Promise<PreparedCommand>;
  /** Receives metadata only, once on acceptance and once on completion. */
  onState?: (metadata: Readonly<AgentCommandMetadata>) => void | Promise<void>;
}
type CommandExecutor = (file: string, args: string[], options: SpawnOptions) => ChildProcess;
export interface SessionDependencies {
  settings?: () => AgentCommandSettings;
  beforeLaunch?: (snapshot: Readonly<AgentCommandSnapshot>) => Promise<void>;
  execute?: CommandExecutor;
  terminate?: (child: ChildProcess, signal: NodeJS.Signals) => void;
}

// Same POSIX process-group containment as the local-module runner. Kept here
// instead of importing that entire module/adapter graph into a lifecycle helper.
function terminateGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid && process.platform !== "win32") {
    try { process.kill(-child.pid, signal); return; } catch { /* group already gone */ }
  }
  try { child.kill(signal); } catch { /* process already gone */ }
}

export class AgentCommandSession {
  private state: AgentCommandSnapshot = {
    runId: "", status: "idle", startedAt: null, endedAt: null, exitCode: null,
    notePath: null, cwd: null,
    output: "", busy: false, activityWriteFailed: false,
    command: "", args: [], actor: "user", selection: null, truncatedBytes: 0,
  };
  private listeners = new Set<(snapshot: Readonly<AgentCommandSnapshot>) => void>();
  private child: ChildProcess | null = null;
  private timeout: ReturnType<typeof setTimeout> | null = null;
  private cancellation: "stopped" | "interrupted" | "timed-out" | null = null;
  private disposed = false;
  private request: AgentCommandRequest | null = null;
  private activityQueue: Promise<void> = Promise.resolve();
  private readonly dependencies: SessionDependencies;
  private settings: AgentCommandSettings = { timeoutMs: AGENT_COMMAND_TIMEOUT_MS, transcriptBytes: AGENT_COMMAND_OUTPUT_BYTES };
  private readonly execute: CommandExecutor;
  private readonly terminate: (child: ChildProcess, signal: NodeJS.Signals) => void;

  constructor(dependencies: SessionDependencies = {}) {
    this.dependencies = dependencies;
    this.execute = dependencies.execute ?? spawn;
    this.terminate = dependencies.terminate ?? terminateGroup;
  }
  get snapshot(): Readonly<AgentCommandSnapshot> { return { ...this.state, args: [...this.state.args], selection: this.state.selection ? { ...this.state.selection } : null }; }
  subscribe(listener: (snapshot: Readonly<AgentCommandSnapshot>) => void): () => void {
    this.listeners.add(listener);
    listener(this.snapshot);
    return () => { this.listeners.delete(listener); };
  }
  /** Acquires the slot synchronously, including asynchronous bundle creation. */
  start(request: AgentCommandRequest): boolean {
    if (this.disposed || this.state.busy) return false;
    this.settings = this.dependencies.settings?.() ?? { timeoutMs: AGENT_COMMAND_TIMEOUT_MS, transcriptBytes: AGENT_COMMAND_OUTPUT_BYTES };
    this.request = request;
    this.cancellation = null;
    this.state = {
      runId: randomUUID(), status: "preparing", startedAt: new Date().toISOString(),
      notePath: request.notePath ?? null, cwd: request.cwd ?? null,
      endedAt: null, exitCode: null, output: "", busy: true, activityWriteFailed: false,
      command: request.command ?? "", args: [...(request.args ?? [])], actor: request.actor ?? "user",
      selection: request.selection ? { ...request.selection } : null, truncatedBytes: 0,
    };
    const runId = this.state.runId;
    this.recordState();
    this.appendOutput(request.prologue);
    void this.launch(runId, request);
    return true;
  }
  clearOutput(): void { this.state.truncatedBytes += Buffer.byteLength(this.state.output); this.state.output = ""; this.emit(); }
  appendOutput(text: string): void {
    // Retain a UTF-8 tail without interrupting the process.
    const bytes = Buffer.from(this.state.output + text, "utf8");
    let start = Math.max(0, bytes.byteLength - this.settings.transcriptBytes);
    while (start < bytes.byteLength && (bytes[start] & 0xc0) === 0x80) start++;
    this.state.truncatedBytes += start;
    this.state.output = bytes.subarray(start).toString("utf8");
    this.emit();
  }
  stop(): void { this.cancel("stopped"); }
  dispose(): void {
    this.disposed = true;
    this.cancel("interrupted");
    this.listeners.clear();
  }
  private emit(): void {
    for (const listener of this.listeners) {
      try { listener(this.snapshot); } catch { /* detached view must not break lifecycle */ }
    }
  }
  private recordState(): void {
    const sink = this.request?.onState;
    if (!sink) return;
    const { runId, status, startedAt, endedAt, exitCode } = this.state;
    const metadata: AgentCommandMetadata = { runId, status, startedAt, endedAt, exitCode };
    this.activityQueue = this.activityQueue.then(() => sink(Object.freeze(metadata))).catch(() => {
      if (this.state.runId === runId) {
        this.state.activityWriteFailed = true;
        this.emit();
      }
    });
  }
  private async launch(runId: string, request: AgentCommandRequest): Promise<void> {
    try {
      if (this.disposed || this.state.runId !== runId || !this.state.busy) return;
      await this.dependencies.beforeLaunch?.(this.snapshot);
      if (this.disposed || this.state.runId !== runId || !this.state.busy) return;
      const prepared = await request.prepare();
      if (this.disposed || this.state.runId !== runId || !this.state.busy) return;
      this.state.status = "running";
      // Schedule long configured deadlines in chunks (Node timers overflow at 2^31 ms).
      if (this.settings.timeoutMs > 0) this.scheduleDeadline(runId, Date.now() + this.settings.timeoutMs);
      const child = this.execute(prepared.file, prepared.args, {
        cwd: prepared.cwd, stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
      this.child = child;
      child.once("error", () => this.finish(runId, this.cancellation ?? "failed", null));
      child.once("close", (code, signal) => {
        this.finish(runId, this.cancellation ?? (code === 0 && !signal ? "succeeded" : "failed"), code);
      });
      for (const stream of [child.stdout, child.stderr]) {
        stream?.setEncoding("utf8");
        stream?.on("data", (chunk: string) => {
          if (this.state.runId !== runId || !this.state.busy || this.cancellation) return;
          this.appendOutput(chunk);
        });
      }
      this.emit();
    } catch {
      // Shell errors can include the entire command/environment. Never persist them.
      this.finish(runId, this.cancellation ?? "failed", null);
    }
  }
  private scheduleDeadline(runId: string, deadline: number): void {
    this.timeout = setTimeout(() => {
      if (this.state.runId !== runId || !this.state.busy) return;
      if (Date.now() >= deadline) this.cancel("timed-out");
      else this.scheduleDeadline(runId, deadline);
    }, Math.min(2_147_483_647, Math.max(1, deadline - Date.now())));
  }
  private cancel(reason: "stopped" | "interrupted" | "timed-out"): void {
    if (!this.state.busy || this.cancellation) return;
    this.cancellation = reason;
    if (!this.child) { this.finish(this.state.runId, reason, null); return; }
    this.state.status = "stopping";
    this.emit();
    const child = this.child;
    const runId = this.state.runId;
    this.terminate(child, "SIGTERM");
    // Always escalate the captured group, even if its shell exits first. A shell
    // can leave children holding pipes, or children that ignore SIGTERM.
    setTimeout(() => {
      this.terminate(child, "SIGKILL");
      this.finish(runId, reason, null);
    }, TERMINATE_GRACE_MS);
  }
  private finish(runId: string, status: AgentCommandStatus, exitCode: number | null): void {
    if (this.state.runId !== runId || !this.state.busy) return;
    if (this.timeout) clearTimeout(this.timeout);
    this.timeout = null;
    const child = this.child;
    this.child = null;
    if (child && !this.cancellation) {
      // Background processes are not an escape from the bounded runner.
      this.terminate(child, "SIGTERM");
      setTimeout(() => this.terminate(child, "SIGKILL"), TERMINATE_GRACE_MS);
    }
    this.state = { ...this.state, status, exitCode, busy: false, endedAt: new Date().toISOString() };
    this.recordState();
    this.request = null;
    this.emit();
  }
}

const sessions = new WeakMap<object, AgentCommandSession>();
/** A real Plugin registers unload cleanup once. Hosts without register must
 * dispose explicitly. Restarting Obsidian never resumes or replays a command.
 */
export function getAgentCommandSession(owner: object, register?: (cleanup: () => void) => void, dependencies: SessionDependencies = {}): AgentCommandSession {
  let session = sessions.get(owner);
  if (!session) {
    session = new AgentCommandSession(dependencies);
    sessions.set(owner, session);
    const captured = session;
    register?.(() => { captured.dispose(); sessions.delete(owner); });
  }
  return session;
}
