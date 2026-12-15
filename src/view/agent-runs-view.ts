import type { AgentWriteRecord } from "../agent-write-ledger";
import { activityActorLabel } from "./activity-log";
import { activityWhen, sequenceEditSentence } from "./molecular-workbench-results";
import { ItemView, TFile, type Plugin, type WorkspaceLeaf, type ViewStateResult } from "obsidian";
import { getAgentRunService, type AgentRunService } from "../agent-run-service";
import { notify } from "../util/notify";
import type { AgentTerminalPlugin } from "../agent-launch-context";

import { AGENT_RUNS_VIEW, openAgentRuns } from "../agent-run-navigation";
export class AgentRunsView extends ItemView {
  private selectedId: string | null = null;
  private unsubscribe: (() => void) | null = null;
  private list!: HTMLElement;
  private detail!: HTMLElement;
  private ledger!: HTMLElement;
  private output: HTMLPreElement | null = null;
  private status: HTMLElement | null = null;
  private results: HTMLElement | null = null;
  private stop: HTMLButtonElement | null = null;
  private warning!: HTMLElement;
  private renderedId: string | null = null;
  private closed = true;
  private ledgerPage = 0;
  private renderedWrites: AgentWriteRecord[] | null = null;
  private renderedPage = -1;
  private readonly pageSize = 50;
  private runPage = 0;
  constructor(leaf: WorkspaceLeaf, private service: AgentRunService) { super(leaf); }
  getViewType(): string { return AGENT_RUNS_VIEW; }
  getDisplayText(): string { return "Agent runs"; }
  getIcon(): string { return "terminal"; }
  getState(): Record<string, unknown> { return { runId: this.selectedId }; }
  async setState(state: unknown, result: ViewStateResult): Promise<void> {
    const runId = (state as { runId?: unknown } | null)?.runId;
    this.selectedId = typeof runId === "string" && runId ? runId : null;
    this.renderedId = null;
    await super.setState(state, result);
    if (this.list) this.render();
  }
  async onOpen(): Promise<void> {
    this.closed = false;
    this.contentEl.empty(); this.contentEl.addClass("molbio-agent-runs");
    this.renderedId = null; this.renderedWrites = null; this.renderedPage = -1;
    // The view header already names the view; no second title.
    this.warning = this.contentEl.createEl("p", { attr: { role: "status" } });
    this.list = this.contentEl.createDiv({ cls: "molbio-agent-runs-list", attr: { "aria-label": "Recent agent runs" } });
    this.detail = this.contentEl.createDiv({ cls: "molbio-agent-runs-detail" });
    this.ledger = this.contentEl.createDiv({ cls: "molbio-agent-write-ledger" });
    await this.service.ready;
    if (this.closed) return;
    const syncSettings = this.renderSettings();
    this.unsubscribe = this.service.subscribe(() => { syncSettings(); this.render(); });
  }
  async onClose(): Promise<void> { this.closed = true; this.unsubscribe?.(); this.unsubscribe = null; }
  private render(): void {
    this.warning.textContent = [this.service.error, this.service.archive.warning, this.service.ledgerWarning,
      this.service.session.snapshot.activityWriteFailed ? "The source note’s activity could not be updated." : ""].filter(Boolean).join(" ");
    const writes = this.service.writes;
    this.ledgerPage = Math.min(this.ledgerPage, Math.max(0, Math.ceil(writes.length / this.pageSize) - 1));
    if (this.renderedWrites !== writes || this.renderedPage !== this.ledgerPage) {
      this.renderedWrites = writes; this.renderedPage = this.ledgerPage; this.ledger.empty();
      if (writes.length) {
        this.ledger.createEl("h3", { text: "Agent writes" });
        // Like the run list, the pager shows only when there is a second page.
        if (writes.length > this.pageSize) this.renderPager(this.ledger, writes.length, this.ledgerPage, (page) => { this.ledgerPage = page; this.render(); });
      }
      const end = writes.length - this.ledgerPage * this.pageSize;
      for (const write of writes.slice(Math.max(0, end - this.pageSize), end).reverse()) {
        const item = this.ledger.createEl("details");
        // When, who, what and where read as one line; revisions and the raw change wait under Details.
        const what = (write.operation === "sequence-edit" && sequenceEditSentence(write.changes)) || write.summary;
        const notes = write.targets.map((target) => noteName(target.path)).join(", ");
        item.createEl("summary", { text: `${activityWhen(write.time)} · ${activityActorLabel(write.actor === "http-bridge:mcp-server" ? "mcp" : write.actor)} · ${what}${notes ? ` · ${notes}` : ""}${write.status === "pending" ? " · May not have completed" : ""}` });
        // Build the potentially large change details only when the scientist opens this record.
        item.addEventListener("toggle", () => {
          if (!item.open || item.dataset.loaded) return;
          item.dataset.loaded = "true";
          for (const target of write.targets) this.fileLink(item, target.path, "Changed: ");
          const audit = item.createEl("details");
          audit.createEl("summary", { text: "Details" });
          audit.createEl("pre", { text: JSON.stringify({ operation: write.operation, summary: write.summary, time: write.time, parents: write.parents, targets: write.targets, changes: write.changes }, null, 2) });
        });
      }
    }
    const records = this.service.archive.list();
    this.runPage = Math.min(this.runPage, Math.max(0, Math.ceil(records.length / this.pageSize) - 1));
    const listKey = records.map((r) => `${r.id}:${r.status}`).join("|") + `:${writes.length}:${this.runPage}`;
    if (this.list.dataset.key !== listKey) {
      this.list.dataset.key = listKey; this.list.empty();
      if (!records.length && !writes.length) {
        // The empty state opens Agent terminal (a dialog; it starts nothing).
        const empty = this.list.createEl("p", { text: "No agent runs yet. " });
        empty.createEl("a", { text: "Open Agent terminal", attr: { href: "#" } }).addEventListener("click", (event) => {
          event.preventDefault();
          (this.app as unknown as { commands?: { executeCommandById?: (id: string) => boolean } }).commands?.executeCommandById?.("molbio:open-agent-terminal");
        });
      }
      if (records.length > this.pageSize) this.renderPager(this.list, records.length, this.runPage, (page) => { this.runPage = page; this.render(); });
      for (const r of records.slice(this.runPage * this.pageSize, (this.runPage + 1) * this.pageSize)) {
        const button = this.list.createEl("button", { text: `${activityWhen(r.startedAt)} · ${runStatus(r.status)} · ${r.source.notePath ? noteName(r.source.notePath) : "No source note"}`, attr: { type: "button" } });
        button.dataset.runId = r.id;
        button.addEventListener("click", () => { this.selectedId = r.id; this.render(); this.app.workspace.requestSaveLayout(); });
      }
    }
    if (this.selectedId && !this.service.archive.records.has(this.selectedId)) {
      this.detail.empty(); this.renderedId = null;
      // With no saved runs the empty line says it all; "select another" had nothing to select.
      if (records.length) this.detail.createEl("p", { text: "This saved run is unavailable. Select another run from the list." });
      return;
    }
    const record = this.service.archive.records.get(this.selectedId ?? "") ?? records[0];
    if (!record) return;
    this.selectedId = record.id;
    for (const button of Array.from(this.list.querySelectorAll("button"))) button.setAttribute("aria-pressed", String(button.dataset.runId === record.id));
    if (this.renderedId !== record.id) {
      this.renderedId = record.id; this.detail.empty();
      this.detail.createEl("h3", { text: "Run details" });
      this.status = this.detail.createEl("p", { attr: { role: "status", "aria-live": "polite" } });
      this.stop = this.detail.createEl("button", { text: "Stop", attr: { type: "button" } });
      this.stop.addEventListener("click", () => {
        if (this.service.session.snapshot.runId === this.selectedId) this.service.session.stop();
      });
      this.detail.createEl("pre", { text: `${record.command}${record.args.length ? `\nArguments: ${JSON.stringify(record.args)}` : ""}` });
      this.detail.createEl("p", { text: `Working directory: ${record.cwd ?? "unavailable"} · Actor: ${record.actor}` });
      if (record.source.notePath) this.fileLink(this.detail, record.source.notePath, "Source: ");
      else this.detail.createEl("p", { text: "Source: no note" });
      const selection = record.source.selection;
      this.detail.createEl("p", { text: selection
        ? `Selection: ${selection.filePath} · ${selection.kind} ${selection.startBp}..${selection.endBp} (${selection.strand})${selection.label ? ` · ${selection.label}` : ""}` : "Selection: none" });
      this.output = this.detail.createEl("pre", { cls: "molbio-agent-runs-output", attr: { tabindex: "0", "aria-label": "Run transcript" } });
      this.results = this.detail.createDiv();
    }
    const retention = this.service.savesRunHistory(record.id) ? "" : " · This session only";
    this.status!.textContent = `${runStatus(record.status)}${retention} · Started ${activityWhen(record.startedAt)} · Ended ${record.endedAt ? activityWhen(record.endedAt) : record.status === "running" ? "—" : "unknown"} · Exit ${record.exitCode ?? "—"}${record.terminationReason ? ` · ${record.terminationReason}` : ""}`;
    const live = this.service.session.snapshot;
    this.stop!.disabled = record.id !== live.runId || !live.busy || live.status === "stopping";
    // A finished run shows no Stop; the button stays in the DOM, disabled.
    this.stop!.style.display = record.id === live.runId && live.busy ? "" : "none";
    const output = this.output!;
    const atBottom = output.scrollTop + output.clientHeight >= output.scrollHeight - 20;
    const transcript = (record.transcript.truncatedBytes ? `[Earlier output omitted: ${record.transcript.truncatedBytes} bytes]\n` : "") + record.transcript.text;
    if (output.textContent !== transcript) output.textContent = transcript;
    if (atBottom) output.scrollTop = output.scrollHeight;
    const resultsKey = JSON.stringify(record.results);
    if (this.results!.dataset.key !== resultsKey) {
      this.results!.dataset.key = resultsKey; this.results!.empty();
      // A short caption; who else may have changed the files is its description.
      this.results!.createEl("h4", { text: "Files changed during this run", attr: { "aria-description": "Other editors or agents may also have changed them." } });
      for (const result of record.results) this.fileLink(this.results!, result.path, `${result.change[0].toUpperCase()}${result.change.slice(1)}: `);
      if (!record.results.length) this.results!.createEl("p", { text: "No vault file changes observed." });
    }
  }
  private renderPager(parent: HTMLElement, count: number, page: number, select: (page: number) => void): void {
    const row = parent.createDiv({ cls: "molbio-agent-runs-pages" });
    const newer = row.createEl("button", { text: "Show newer", attr: { type: "button" } });
    newer.disabled = page === 0; newer.addEventListener("click", () => select(page - 1));
    row.createSpan({ text: ` ${page * this.pageSize + 1}–${Math.min(count, (page + 1) * this.pageSize)} of ${count} ` });
    const older = row.createEl("button", { text: "Show older", attr: { type: "button" } });
    older.disabled = (page + 1) * this.pageSize >= count; older.addEventListener("click", () => select(page + 1));
  }
  private fileLink(parent: HTMLElement, path: string, prefix: string): void {
    const row = parent.createEl("p"); row.createSpan({ text: prefix });
    const link = row.createEl("a", { text: path, attr: { href: "#" } });
    link.addEventListener("click", (event) => {
      event.preventDefault();
      if (!(this.app.vault.getAbstractFileByPath(path) instanceof TFile)) {
        notify.warn("This file is no longer at its recorded path."); return;
      }
      void this.app.workspace.openLinkText(path, "", true).catch(() => notify.warn("Could not open the recorded file."));
    });
  }
  private renderSettings(): () => void {
    const details = this.contentEl.createEl("details");
    details.createEl("summary", { text: "Run settings and storage" });
    const historyLabel = details.createEl("label");
    const history = historyLabel.createEl("input", { attr: { type: "checkbox" } });
    historyLabel.createSpan({ text: " Save run history" });
    details.createEl("p", { text: "Saved commands, paths, selections and output can sync with the plugin folder. Turn this off and select Save to keep new runs in memory for this session only." });
    details.createEl("p", { text: "Existing history and active runs stay unchanged. Source notes still record run status. Launch files and files created by commands are separate." });
    const timeoutLabel = details.createEl("label", { text: "Timeout in milliseconds (0 = none) " });
    const timeout = timeoutLabel.createEl("input", { attr: { type: "number", min: "0", step: "1" } });
    const bytesLabel = details.createEl("label", { text: "Retained transcript bytes per run " });
    const bytes = bytesLabel.createEl("input", { attr: { type: "number", min: "1", step: "1" } });
    const save = details.createEl("button", { text: "Save", attr: { type: "button" } });
    let displayed = this.service.archive.settings;
    const reset = () => {
      displayed = this.service.archive.settings;
      history.checked = displayed.saveRunHistory;
      timeout.value = String(displayed.timeoutMs);
      bytes.value = String(displayed.transcriptBytes);
    };
    reset();
    const savePreferences = async () => {
      save.disabled = history.disabled = true;
      try {
        await this.service.saveSettings({
          timeoutMs: Number(timeout.value), transcriptBytes: Number(bytes.value), saveRunHistory: history.checked,
        });
        notify.ok("Agent run settings saved.");
      } catch {
        reset();
        notify.warn("Run settings were not saved. Check the numbers and plugin folder permissions.");
      } finally { save.disabled = history.disabled = false; }
    };
    save.addEventListener("click", () => { void savePreferences(); });
    return () => { if (displayed !== this.service.archive.settings) reset(); };
  }
}
function noteName(path: string): string {
  return path.split("/").pop()!.replace(/\.md$/i, "");
}
function runStatus(status: string): string {
  return status === "running" ? "Running" : `Run ${status}`;
}
export function registerAgentRuns(plugin: Plugin & AgentTerminalPlugin): void {
  const service = getAgentRunService(plugin.app, plugin);
  if (!service) return;
  plugin.registerView(AGENT_RUNS_VIEW, (leaf) => new AgentRunsView(leaf, service));
  plugin.addCommand({ id: "open-agent-runs", name: "Agent: Show agent activity", callback: () => { void openAgentRuns(plugin.app); } });
}
