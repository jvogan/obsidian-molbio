/**
 * agent-terminal-modal.ts - Context handoff for terminal-based MolBio agents.
 *
 * This is intentionally not a full PTY emulator. It gives a local agent the
 * active vault/plasmid/bridge context, can open the OS terminal at the vault
 * path, and also provides a bounded in-modal command runner that sources the
 * same launch bundle.
 */

import { execFile, type ChildProcess } from "child_process";
import { chmod, mkdtemp, readdir, rm, stat, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { App, setIcon, setTooltip, TFile } from "obsidian";
import { getAgentRunService } from "../agent-run-service";
import { getAgentCommandSession, type AgentCommandSession, type AgentCommandMetadata } from "../agent-command-session";
import {
  buildAgentLaunchContext,
  buildAgentLaunchPrompt,
  buildShellPreamble,
  formatAgentSelectionDetail,
  formatAgentSelectionLabel,
  formatModelConnectionsForPrompt,
  formatModelConnectionStatus,
  formatTruncatedAgentSequence,
  resolveAgentLaunchTarget,
  shellQuote,
  type AgentLaunchContext,
  type AgentLaunchTarget,
  type AgentTerminalPlugin,
} from "../agent-launch-context";
import { notify } from "../util/notify";
import { MolBioModal } from "./molbio-modal";
import { confirmDialog } from "./modal-utils";
import { logActivity } from "./activity-log";
import { clearObsidianTooltips, createActionButton } from "./ui-utils";
import { executeWorkbenchCommand } from "./workbench-actions";

type TerminalExecFile = (
  file: string,
  args: string[],
  callback: (error: NodeJS.ErrnoException | null) => void,
) => ChildProcess;

const AGENT_LAUNCH_BUNDLE_PREFIX = "molbio-agent-terminal-";
const AGENT_LAUNCH_BUNDLE_TTL_MS = 72 * 60 * 60 * 1000;
const AGENT_LAUNCH_BUNDLE_MARKERS = [
  "context.json",
  "prompt.txt",
  "setup.sh",
  "MolBio Agent Terminal.command",
] as const;

export {
  buildAgentLaunchContext,
  buildAgentLaunchPrompt,
  buildShellPreamble,
  type AgentLaunchContext,
  type AgentTerminalPlugin,
} from "../agent-launch-context";

export function buildAgentModelPreviewCommand(): string {
  const script = [
    "const fs=require('fs');",
    "const cp=require('child_process');",
    "if(process.env.MOLBIO_LOCAL_MODULE_RUNS!=='1') throw new Error('Local module runs are disabled. Enable them before running Model preview.');",
    "const c=JSON.parse(fs.readFileSync(process.env.MOLBIO_CONTEXT_FILE,'utf8'));",
    "const tokenFile=process.env.MOLBIO_BRIDGE_TOKEN_FILE||c.bridge?.tokenFilePath||'';",
    "if(!tokenFile) throw new Error('Bridge authentication token file is unavailable. Restart the HTTP bridge.');",
    "const bridgeToken=fs.readFileSync(tokenFile,'utf8').trim();",
    "if(!/^[A-Za-z0-9_-]{43}$/.test(bridgeToken)) throw new Error('Bridge authentication token file is invalid. Restart the HTTP bridge.');",
    "const target=JSON.parse(process.env.MOLBIO_MODEL_PROPOSAL_TARGET_JSON||'null');",
    "const range=JSON.parse(process.env.MOLBIO_MODEL_PROPOSAL_TARGET_RANGE_JSON||'null');",
    "const coding=JSON.parse(process.env.MOLBIO_MODEL_PROPOSAL_CODING_CONTEXT_JSON||'null');",
    "const recommended=(process.env.MOLBIO_MODEL_PROPOSAL_MODULE_IDS||'').split(',').map((id)=>id.trim()).filter(Boolean);",
    "const visible=(c.modules?.agentVisible||[]).filter((m)=>Array.isArray(m.outputArtifactTypes)&&m.outputArtifactTypes.includes('model-sequence-proposal')).map((m)=>m.id);",
    "const moduleId=recommended.find((id)=>visible.includes(id))||visible[0];",
    "if(!moduleId) throw new Error('No enabled agent-visible model proposal module is available.');",
    "if(!target?.plasmidName) throw new Error('No active model proposal plasmid target is available.');",
    "const path=process.env.MOLBIO_MODEL_PROPOSAL_TARGET_PATH||target.note?.path||c.activeNote?.path||'';",
    "const base=process.env.MOLBIO_BRIDGE_URL||c.bridge?.url||'http://127.0.0.1:7474';",
    "const url=new URL('/plasmids/'+encodeURIComponent(target.plasmidName)+'/model-sequence-proposal/run-module-preview',base);",
    "if(path) url.searchParams.set('path',path);",
    "const isProtein=/\\besm\\b|esm-|esm_/i.test(moduleId);",
    "const body={moduleId,task:c.plasmid?.hasSequence===false?'fill-sequence':isProtein&&coding?'modify-protein-coding-window':'modify-sequence'};",
    "if(range) body.range=range;",
    "body.instructions=coding?'Use codingContext to preserve reading frame, coding strand, selected coding sequence, and codon window. Return model-sequence-proposal JSON only; do not apply edits.':'Return model-sequence-proposal JSON only; do not apply edits.';",
    "const connections=JSON.parse(process.env.MOLBIO_MODEL_CONNECTIONS_JSON||'[]');",
    "const connection=connections.find((entry)=>entry.moduleRecipeId===moduleId||entry.id===moduleId);",
    "if(connection?.requiresUserConfirmation) console.error('Model preview uses endpoint-backed policy '+connection.id+'; run only after endpoint trust and sequence-data consent are confirmed.');",
    "console.error('POST '+url.toString());",
    "const vaultId=process.env.MOLBIO_VAULT_ID||c.vaultId||'';",
    "const result=cp.spawnSync('curl',['-sS','-X','POST',url.toString(),'--config','-',...(vaultId?['-H','X-MolBio-Vault-Id: '+vaultId]:[]),'-H','Content-Type: application/json','--data-binary',JSON.stringify(body)],{input:'header = \"Authorization: Bearer '+bridgeToken+'\"\\n',stdio:['pipe','inherit','inherit']});",
    "if(result.error) throw result.error;",
    "process.exit(result.status??1);",
  ].join("");
  return ["node -e", shellQuote(script)].join(" ");
}

export function buildAuthenticatedBridgeCurlCommand(path: string): string {
  if (!path.startsWith("/")) throw new Error("Bridge curl path must begin with '/'.");
  // An empty MOLBIO_VAULT_ID names no vault; the bridge then skips the check.
  return `printf 'header = "Authorization: Bearer %s"\\n' "$(tr -d '\\r\\n' < "$MOLBIO_BRIDGE_TOKEN_FILE")" | curl --config - -sS -H "X-MolBio-Vault-Id: $MOLBIO_VAULT_ID" "$MOLBIO_BRIDGE_URL${path}"`;
}

export class AgentTerminalModal extends MolBioModal {
  private readonly plugin?: AgentTerminalPlugin;
  private readonly initialTarget: AgentLaunchTarget;
  private context: AgentLaunchContext | null = null;
  private readonly commandSession: AgentCommandSession;
  private unsubscribeSession: (() => void) | null = null;
  /** The Details fold keeps its state across Refresh. */
  private detailsOpen = false;
  private contextGeneration = 0;
  private embeddedCommandHistory: string[] = [];
  private embeddedHistoryIndex: number | null = null;
  private embeddedDraftCommand = "";

  constructor(
    app: App,
    plugin?: AgentTerminalPlugin,
    options?: { target?: AgentLaunchTarget },
  ) {
    super(app, {
      title: "Agent Terminal",
      description: "Launch a local terminal with active MolBio context.",
    });
    this.plugin = plugin;
    this.initialTarget = options?.target ?? resolveAgentLaunchTarget(app);
    this.commandSession = getAgentRunService(app, plugin)?.session
      ?? getAgentCommandSession(plugin ?? app.vault, plugin?.register?.bind(plugin));
  }

  onOpen(): void {
    clearObsidianTooltips();
    super.onOpen();
    this.contentEl.empty();
    this.contentEl.addClass("molbio-agent-terminal-modal");
    void this.refreshAgentContext(this.initialTarget);
  }

  onClose(): void {
    clearObsidianTooltips();
    this.contextGeneration++;
    this.unsubscribeSession?.();
    this.unsubscribeSession = null;
    this.context = null;
    super.onClose();
    clearObsidianTooltips();
  }

  private renderLoading(): void {
    this.contentEl.createEl("p", {
      cls: "molbio-agent-terminal-status",
      attr: { role: "status", "aria-live": "polite" },
      text: "Building launch context…",
    });
  }

  private async refreshAgentContext(target?: AgentLaunchTarget): Promise<void> {
    clearObsidianTooltips();
    if (this.commandSession.snapshot.busy && this.context) {
      notify.warn("Stop the running in-app command before refreshing Agent Terminal context.");
      return;
    }
    this.contentEl.empty();
    this.contentEl.addClass("molbio-agent-terminal-modal");
    this.renderLoading();
    const generation = ++this.contextGeneration;
    try {
      await getAgentRunService(this.app, this.plugin)?.ready;
      const context = await buildAgentLaunchContext(this.app, this.plugin, target);
      if (generation !== this.contextGeneration) return;
      this.context = context;
      this.renderContext(context);
    } catch (err) {
      if (generation !== this.contextGeneration) return;
      this.contentEl.empty();
      this.contentEl.addClass("molbio-agent-terminal-modal");
      this.contentEl.createEl("p", {
        cls: "molbio-agent-terminal-status is-error",
        attr: { role: "alert", "aria-live": "assertive" },
        text: `Could not build launch context: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  private renderContext(context: AgentLaunchContext): void {
    clearObsidianTooltips();
    this.contentEl.empty();
    this.contentEl.addClass("molbio-agent-terminal-modal");

    const summary = this.contentEl.createDiv({ cls: "molbio-agent-terminal-summary" });
    for (const [label, value, detail] of agentTerminalSummaryTiles(context)) this.renderStatusTile(summary, label, value, detail);

    const prompt = buildAgentLaunchPrompt(context);
    const shell = buildShellPreamble(context);
    const json = JSON.stringify(context, null, 2);

    this.renderEmbeddedSession(this.contentEl, context, shell, prompt, json);

    const actions = this.contentEl.createDiv({ cls: "molbio-agent-terminal-actions" });
    // Shorter labels, so the seven actions fit one row at default size instead of leaving Modules alone on a second.
    this.actionButton(actions, "Refresh", "refresh-cw", () => void this.refreshAgentContext());
    this.actionButton(actions, "Open in Terminal", "square-terminal", () => void this.openTerminal(context, shell, prompt, json), false, !context.vaultPath);
    this.actionButton(actions, "Copy prompt", "copy", () => this.copyText(prompt, "agent launch prompt"));
    this.actionButton(actions, "Copy shell", "terminal", () => this.copyText(shell, "terminal preamble"));
    this.actionButton(actions, "Copy JSON", "braces", () => this.copyText(json, "launch context JSON"));
    this.actionButton(actions, "Operations", "list-tree", () => {
      executeWorkbenchCommand(this.app, "open-operations-list", "Could not open registered operations.");
    });
    this.actionButton(actions, "Modules", "blocks", () => {
      executeWorkbenchCommand(this.app, "open-module-manager", "Could not open Module Manager.");
    });

    // The reference sections (actions, plasmid, selection, model target, copy panes) fold under one
    // Details, closed at open, so the dialog opens without scrollers inside its own scroll.
    const detailsEl = this.contentEl.createEl("details", { cls: "molbio-agent-terminal-details" });
    detailsEl.open = this.detailsOpen;
    detailsEl.addEventListener("toggle", () => { this.detailsOpen = detailsEl.open; });
    detailsEl.createEl("summary", { text: "Details" });
    const details = detailsEl.createDiv({ cls: "molbio-agent-terminal-details-body" });

    const capabilitiesSection = details.createDiv({ cls: "molbio-agent-terminal-section" });
    this.renderSectionHeader(capabilitiesSection, "list-checks", "Available MolBio actions");
    this.renderCapabilityLedger(capabilitiesSection, context);

    // With no plasmid or selection these sections held one explainer each; the summary above already says "No active plasmid" and "None".
    if (context.plasmid) {
      const plasmidSection = details.createDiv({ cls: "molbio-agent-terminal-section" });
      this.renderSectionHeader(plasmidSection, "dna", "Current plasmid");
      const facts = plasmidSection.createDiv({ cls: "molbio-agent-terminal-facts" });
      this.renderFact(facts, "Name", context.plasmid.name);
      this.renderFact(facts, "Length", `${context.plasmid.length.toLocaleString()} bp`);
      this.renderFact(facts, "Topology", context.plasmid.topology);
      this.renderFact(facts, "Features", context.plasmid.features.toLocaleString());
      this.renderFact(facts, "Sequence", context.plasmid.hasSequence ? "stored" : "missing");
    }

    if (context.selection) {
      const selectionSection = details.createDiv({ cls: "molbio-agent-terminal-section" });
      this.renderSectionHeader(selectionSection, "scan-line", "Current Workbench selection");
      const facts = selectionSection.createDiv({ cls: "molbio-agent-terminal-facts" });
      this.renderFact(facts, "Kind", context.selection.kind);
      this.renderFact(facts, "Target", formatAgentSelectionLabel(context.selection));
      this.renderFact(facts, "Range", `${context.selection.range.startBp.toLocaleString()}..${context.selection.range.endBp.toLocaleString()}`);
      this.renderFact(facts, "Length", `${context.selection.range.lengthBp.toLocaleString()} bp`);
      this.renderFact(facts, "Source", context.selection.source);
      if (context.selection.feature) this.renderFact(facts, "Feature type", context.selection.feature.type);
      this.renderFact(
        facts,
        "Sequence preview",
        context.selection.range.sequencePreview
          ? `${context.selection.range.sequencePreview}${context.selection.range.sequencePreviewTruncatedBp > 0 ? ` … +${context.selection.range.sequencePreviewTruncatedBp.toLocaleString()} bp` : ""}`
          : context.selection.range.sequenceAvailable ? "empty selection" : "sequence unavailable",
      );
    }

    const modelSection = details.createDiv({ cls: "molbio-agent-terminal-section" });
    this.renderSectionHeader(modelSection, "brain-circuit", "Model proposal target");
    const targetFacts = modelSection.createDiv({ cls: "molbio-agent-terminal-facts" });
    this.renderFact(
      targetFacts,
      "Note",
      context.modelProposalTarget.note.path ?? context.modelProposalTarget.note.name ?? "none",
    );
    this.renderFact(
      targetFacts,
      "Plasmid",
      context.modelProposalTarget.plasmidName ?? "none",
    );
    this.renderFact(
      targetFacts,
      "Target",
      context.modelProposalTarget.range
        ? (context.modelProposalTarget.range.featureName ?? context.modelProposalTarget.range.label ?? context.modelProposalTarget.range.kind)
        : "No active selection",
    );
    if (context.modelProposalTarget.range) {
      this.renderFact(
        targetFacts,
        "Range",
        `${context.modelProposalTarget.range.startBp.toLocaleString()}..${context.modelProposalTarget.range.endBp.toLocaleString()} · ${context.modelProposalTarget.range.lengthBp.toLocaleString()} bp · ${context.modelProposalTarget.range.strand}`,
      );
    }
    if (context.modelProposalTarget.codingContext) {
      const coding = context.modelProposalTarget.codingContext;
      this.renderFact(
        targetFacts,
        "Coding feature",
        `${coding.feature.name} · ${coding.codingStrand} strand · ${coding.feature.type}`,
      );
      this.renderFact(
        targetFacts,
        "Protein window",
        `${formatTruncatedAgentSequence(coding.codonWindow.aminoAcids || "unknown", coding.codonWindow.aminoAcidsTruncatedAa, "aa")} · codons ${coding.selection.codonStartIndex}..${coding.selection.codonEndIndex}`,
      );
      this.renderFact(
        targetFacts,
        "Selected coding",
        formatTruncatedAgentSequence(coding.selectedCodingSequence, coding.selectedCodingSequenceTruncatedBp, "bp"),
      );
    }
    const recommendedCount = context.modelProposalTarget.recommendedModuleIds.length;
    this.renderFact(
      targetFacts,
      "Recommended",
      recommendedCount > 0
        ? `${recommendedCount} ${recommendedCount === 1 ? "adapter" : "adapters"}`
        : "none",
    );
    const connectionCount = context.modelConnections.length;
    this.renderFact(
      targetFacts,
      "Model connections",
      connectionCount > 0
        ? `${context.modelConnections.filter((connection) => connection.connectionStatus === "agent-ready").length} agent-ready / ${connectionCount} ${connectionCount === 1 ? "policy" : "policies"}`
        : "none",
    );
    this.renderModelAdapterLedger(modelSection, context);

    const columns = details.createDiv({ cls: "molbio-agent-terminal-copy-grid" });
    this.renderCopyPanel(columns, "Launch prompt", prompt);
    this.renderCopyPanel(columns, "Shell preamble", shell);
    this.renderCopyPanel(columns, "MCP config", context.mcp.configSnippet);
  }

  private renderStatusTile(parent: HTMLElement, label: string, value: string, detail: string): void {
    const tile = parent.createDiv({ cls: "molbio-agent-terminal-tile" });
    tile.createSpan({ cls: "molbio-agent-terminal-tile-label", text: label });
    tile.createEl("strong", { text: value });
    if (detail) tile.createSpan({ cls: "molbio-agent-terminal-tile-detail", text: detail });
  }

  private renderSectionHeader(parent: HTMLElement, iconName: string, label: string): void {
    const header = parent.createDiv({ cls: "molbio-agent-terminal-section-header" });
    const icon = header.createSpan({
      cls: "molbio-agent-terminal-section-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(icon, iconName);
    header.createEl("h4", { text: label });
  }

  private renderFact(parent: HTMLElement, label: string, value: string): void {
    const row = parent.createDiv({ cls: "molbio-agent-terminal-fact" });
    row.createSpan({ text: label });
    row.createEl("strong", { text: value });
  }

  private renderCapabilityLedger(parent: HTMLElement, context: AgentLaunchContext): void {
    const ledger = parent.createDiv({
      cls: "molbio-agent-terminal-capability-ledger",
      attr: { role: "table", "aria-label": "Agent Terminal MolBio capabilities" },
    });
    const header = ledger.createDiv({ cls: "molbio-agent-terminal-capability-row is-header", attr: { role: "row" } });
    header.createSpan({ text: "Action", attr: { role: "columnheader" } });
    header.createSpan({ text: "Agent route", attr: { role: "columnheader" } });
    if (context.capabilities.length === 0) {
      const empty = ledger.createDiv({ cls: "molbio-agent-terminal-capability-row is-empty", attr: { role: "row" } });
      empty.createSpan({ text: "No MolBio capabilities were advertised in this context." });
      return;
    }
    for (const capability of context.capabilities) {
      const row = ledger.createDiv({
        cls: "molbio-agent-terminal-capability-row",
        attr: {
          role: "row",
          "data-molbio-capability": capability,
        },
      });
      row.createSpan({
        cls: "molbio-agent-terminal-capability-name",
        text: this.formatCapabilityName(capability),
        attr: { role: "cell" },
      });
      row.createSpan({
        cls: "molbio-agent-terminal-capability-route",
        text: this.formatCapabilityRoute(capability),
        attr: { role: "cell" },
      });
    }
  }

  private formatCapabilityName(capability: string): string {
    return capability
      .split("-")
      .filter(Boolean)
      .map((part) => part === "mcp" ? "MCP" : part === "esm" ? "ESM" : part.charAt(0).toUpperCase() + part.slice(1))
      .join(" ");
  }

  private formatCapabilityRoute(capability: string): string {
    switch (capability) {
      case "annotate":
        return "Feature write helpers";
      case "auto-annotate":
        return "Built-in and custom feature libraries";
      case "restriction-digest":
        return "Digest operations, cut sites, fragments, gel";
      case "saved-enzyme-sets":
        return "Custom restriction digest lists";
      case "sequence-edit-preview":
        return "Preview sequence changes before writes";
      case "model-sequence-proposal-apply":
        return "Reviewed model proposal apply path";
      case "mcp-operations":
        return "HTTP/MCP operation schemas";
      case "local-module-reports":
        return "Trusted local module runner";
      case "esm-carbon-evo-proposal-adapters":
        return "Model sequence proposal adapters";
      case "agent-terminal-provenance":
        return "Activity log provenance";
      default:
        return "See context.json operations.available";
    }
  }

  private renderModelAdapterLedger(parent: HTMLElement, context: AgentLaunchContext): void {
    const ledger = parent.createDiv({
      cls: "molbio-agent-terminal-model-ledger",
      attr: { role: "table", "aria-label": "Model adapter readiness" },
    });
    const header = ledger.createDiv({ cls: "molbio-agent-terminal-model-row is-header", attr: { role: "row" } });
    header.createSpan({ text: "Adapter", attr: { role: "columnheader" } });
    header.createSpan({ text: "State", attr: { role: "columnheader" } });
    header.createSpan({ text: "Scope", attr: { role: "columnheader" } });

    if (context.modules.modelProposalRecipes.length === 0) {
      const empty = ledger.createDiv({ cls: "molbio-agent-terminal-model-row is-empty", attr: { role: "row" } });
      empty.createSpan({ text: "No model proposal adapter recipes are bundled." });
      return;
    }

    for (const recipe of context.modules.modelProposalRecipes) {
      const connection = context.modelConnections.find((entry) => entry.moduleRecipeId === recipe.id);
      const state = this.modelRecipeState(recipe);
      const row = ledger.createDiv({
        cls: `molbio-agent-terminal-model-row is-${state.key}`,
        attr: {
          role: "row",
          "data-module-id": recipe.id,
          "data-state": state.key,
          "data-molbio-connection-status": connection ? formatModelConnectionStatus(connection) : state.label,
        },
      });
      row.createSpan({ cls: "molbio-agent-terminal-model-name", text: recipe.label, attr: { role: "cell" } });
      row.createSpan({ cls: "molbio-agent-terminal-model-state", text: state.label, attr: { role: "cell" } });
      row.createSpan({
        cls: "molbio-agent-terminal-model-scope",
        text: this.compactArtifactList(recipe.outputArtifactTypes),
        attr: { role: "cell" },
      });
    }

    const providerConnections = context.modelConnections.filter((connection) => connection.kind === "provider");
    for (const connection of providerConnections) {
      const row = ledger.createDiv({
        cls: "molbio-agent-terminal-model-row is-provider",
        attr: {
          role: "row",
          "data-provider-id": connection.id,
          "data-state": connection.connectionStatus,
          "data-molbio-connection-status": formatModelConnectionStatus(connection),
        },
      });
      row.createSpan({ cls: "molbio-agent-terminal-model-name", text: connection.label, attr: { role: "cell" } });
      row.createSpan({
        cls: "molbio-agent-terminal-model-state",
        text: connection.requiresUserConfirmation ? "confirm" : "policy",
        attr: { role: "cell" },
      });
      row.createSpan({
        cls: "molbio-agent-terminal-model-scope",
        text: this.compactArtifactList(connection.supported),
        attr: { role: "cell" },
      });
    }
  }

  private modelRecipeState(recipe: AgentLaunchContext["modules"]["modelProposalRecipes"][number]): { key: string; label: string } {
    if (recipe.agentEnabled) return { key: "agent-ready", label: "agent-ready" };
    if (recipe.enabled) return { key: "enabled", label: "enabled" };
    if (recipe.installed) return { key: "installed", label: "installed" };
    return { key: "recipe", label: "draft" };
  }

  private compactArtifactList(items: string[]): string {
    const labels = items
      .map((item) => item
        .replace(/^model-sequence-proposal$/i, "sequence proposal")
        .replace(/^protein-model-proposal$/i, "protein proposal")
        .replace(/^sequence-edit-preview$/i, "edit preview")
        .replace(/-/g, " "))
      .filter(Boolean);
    if (labels.length <= 2) return labels.join(", ") || "none";
    return `${labels.slice(0, 2).join(", ")} +${labels.length - 2}`;
  }

  private renderCopyPanel(parent: HTMLElement, label: string, text: string): void {
    const panel = parent.createDiv({ cls: "molbio-agent-terminal-copy-panel" });
    const header = panel.createDiv({ cls: "molbio-agent-terminal-copy-panel-header" });
    header.createEl("h4", { text: label });
    const copy = header.createEl("button", {
      text: "Copy",
      cls: "molbio-agent-terminal-copy-btn",
      attr: { type: "button" },
    });
    copy.addEventListener("click", () => this.copyText(text, label.toLowerCase()));
    panel.createEl("pre", { text });
  }

  private renderEmbeddedSession(
    parent: HTMLElement,
    context: AgentLaunchContext,
    shell: string,
    prompt: string,
    json: string,
  ): void {
    const section = parent.createDiv({ cls: "molbio-agent-terminal-section molbio-agent-terminal-embedded" });
    this.renderSectionHeader(section, "panel-bottom-open", "In-app command runner");
    const warning = section.createEl("p", { cls: "molbio-agent-terminal-muted" });
    const service = getAgentRunService(this.app, this.plugin);
    const describeHistory = () => {
      const history = service?.archive.settings.saveRunHistory === false
        ? "New run history stays in memory. Launch files and note status still persist."
        : "MolBio saves commands and output, which can sync. Manage history in Agent runs.";
      warning.textContent = `Run or Enter starts your shell in the vault. Commands continue after closing, with no default time limit. Use Stop to end them. ${history} Keep secrets out.`;
    };
    describeHistory();
    if (service) void service.ready.then(describeHistory);
    const output = section.createEl("pre", {
      cls: "molbio-agent-terminal-embedded-output",
      attr: { "aria-live": "polite" },
      text: this.embeddedReadyText(context),
    });
    const form = section.createDiv({ cls: "molbio-agent-terminal-embedded-form" });
    const input = form.createEl("input", {
      type: "text",
      cls: "molbio-agent-terminal-embedded-input",
      value: 'cat "$MOLBIO_PROMPT_FILE"',
      attr: { "aria-label": "MolBio in-app terminal command" },
    });
    const presets = this.embeddedCommandPresets();
    const presetRow = section.createDiv({
      cls: "molbio-agent-terminal-presets",
      attr: { role: "group", "aria-label": "Agent Terminal command presets" },
    });
    section.insertBefore(presetRow, form);
    presetRow.createSpan({ cls: "molbio-agent-terminal-presets-label", text: "Load" });
    for (const preset of presets) {
      // A preset that needs the HTTP bridge is left out while the bridge is stopped, instead of
      // showing four greyed buttons; the Bridge tile says how to turn it on. The row is built per context, so
      // a Refresh after the bridge starts redraws the whole dialog and nothing shifts in place.
      if (preset.requiresBridge && !context.bridge.running) continue;
      const btn = presetRow.createEl("button", {
        text: preset.label,
        cls: "molbio-agent-terminal-preset",
        attr: {
          type: "button",
          "data-agent-terminal-preset": preset.id,
          "data-agent-terminal-command": preset.command,
          "aria-label": `Load ${preset.label} command`,
        },
      });
      btn.addEventListener("click", () => {
        input.value = preset.command;
        this.embeddedHistoryIndex = null;
        this.embeddedDraftCommand = "";
        this.appendEmbeddedOutput(output, `[preset] ${preset.label}\n`);
        try {
          input.focus({ preventScroll: true });
        } catch {
          input.focus();
        }
      });
    }
    const runBtn = this.actionButton(form, "Run", "play", () => {
      void this.submitEmbeddedCommand(context, shell, prompt, json, input.value);
    }, true);
    const stopBtn = this.actionButton(form, "Stop", "square", () => {
      this.stopEmbeddedCommand();
    });
    stopBtn.disabled = true;
    this.actionButton(form, "Agent runs", "history", () => {
      void import("../agent-run-navigation").then(({ openAgentRuns }) => openAgentRuns(this.app, this.commandSession.snapshot.runId || undefined));
      this.close();
    });
    const clear = this.actionButton(form, "Clear", "eraser", () => {
      this.commandSession.clearOutput();
    });
    setTooltip(clear, "Clear output. The command and run record remain.");
    input.addEventListener("keydown", (event) => {
      if ((event.key === "ArrowUp" || event.key === "ArrowDown") && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
        if (this.navigateEmbeddedHistory(input, event.key === "ArrowUp" ? -1 : 1)) {
          event.preventDefault();
        }
        return;
      }
      if (event.key !== "Enter" || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return;
      event.preventDefault();
      void this.submitEmbeddedCommand(context, shell, prompt, json, input.value);
    });

    const unavailable = !context.vaultPath || typeof process === "undefined" || process.platform === "win32";
    this.unsubscribeSession?.();
    this.unsubscribeSession = this.commandSession.subscribe((state) => {
      output.textContent = state.status === "idle" ? this.embeddedReadyText(context)
        : `[captured note] ${state.notePath ?? "none"}\n[cwd] ${state.cwd ?? "unavailable"}\n${state.truncatedBytes ? `[Earlier output omitted: ${state.truncatedBytes} bytes]\n` : ""}${state.output}\n[${state.status}]${state.activityWriteFailed ? " Activity could not be saved." : ""}\n`;
      output.scrollTop = output.scrollHeight;
      runBtn.disabled = unavailable || state.busy;
      stopBtn.disabled = !state.busy || state.status === "stopping";
    });

    if (!context.vaultPath || typeof process === "undefined" || process.platform === "win32") {
      input.disabled = true;
      runBtn.disabled = true;
      this.appendEmbeddedOutput(
        output,
        context.vaultPath
          ? "[in-app runner unavailable on this platform; use Open Terminal]\n"
          : "[vault path unavailable; use Copy shell]\n",
      );
    }
  }

  private embeddedReadyText(context: AgentLaunchContext): string {
    const lines = [
      "Ready. Context variables are loaded before each command.",
      `cwd: ${context.vaultPath ?? "unavailable"}`,
      `note: ${context.activeNote.path ?? "none"}`,
      context.selection
        ? `selection: ${formatAgentSelectionLabel(context.selection)} ${context.selection.range.startBp}..${context.selection.range.endBp}`
        : "selection: none",
      `capabilities: ${context.capabilities.length} advertised; run Context JSON for details.`,
      "history: Up/Down cycles prior commands.",
      "",
    ];
    return `${lines.join("\n")}\n`;
  }

  private embeddedCommandPresets(): Array<{ id: string; label: string; command: string; requiresBridge?: boolean }> {
    const modelTargetCommand = [
      "node -e",
      shellQuote(
        "const fs=require('fs');" +
        "const c=JSON.parse(fs.readFileSync(process.env.MOLBIO_CONTEXT_FILE,'utf8'));" +
        "console.log(JSON.stringify(c.modelProposalTarget,null,2));",
      ),
    ].join(" ");
    return [
      { id: "prompt", label: "Prompt", command: 'cat "$MOLBIO_PROMPT_FILE"' },
      { id: "context", label: "Context JSON", command: 'cat "$MOLBIO_CONTEXT_FILE"' },
      { id: "model-target", label: "Model target", command: modelTargetCommand },
      { id: "model-preview", label: "Model preview", command: buildAgentModelPreviewCommand(), requiresBridge: true },
      { id: "agent-context", label: "Live context", command: buildAuthenticatedBridgeCurlCommand("/agent-context"), requiresBridge: true },
      // "… JSON", like Context JSON, so these differ from the Operations and Modules buttons that open dialogs.
      { id: "operations", label: "Operations JSON", command: buildAuthenticatedBridgeCurlCommand("/operations"), requiresBridge: true },
      { id: "modules", label: "Modules JSON", command: buildAuthenticatedBridgeCurlCommand("/modules"), requiresBridge: true },
    ];
  }

  private actionButton(
    parent: HTMLElement,
    label: string,
    iconName: string,
    onClick: () => void,
    cta = false,
    disabled = false,
  ): HTMLButtonElement {
    const btn = createActionButton(parent, {
      text: label,
      cls: "molbio-agent-terminal-action",
      cta,
      disabled,
      onClick,
    });
    const icon = document.createElement("span");
    icon.addClass("molbio-agent-terminal-action-icon");
    icon.setAttribute("aria-hidden", "true");
    setIcon(icon, iconName);
    btn.prepend(icon);
    if (disabled) {
      btn.setAttribute("aria-label", `${label} unavailable: Vault path unavailable on this platform`);
      btn.dataset.disabledReason = "Vault path unavailable on this platform.";
    }
    return btn;
  }

  private copyText(text: string, label: string): void {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text)
        .then(() => notify.copied(label))
        .catch(() => notify.copyFailed("manual"));
      return;
    }
    notify.copyFailed("no-api");
  }

  private async submitEmbeddedCommand(
    context: AgentLaunchContext, shell: string, prompt: string, json: string, command: string,
  ): Promise<void> {
    // Confirm at submission, including Enter and history recall. Arbitrary
    // shell input is user-controlled and cannot be classified by its text.
    if (command.trim() === buildAgentModelPreviewCommand()) {
      const generation = this.contextGeneration;
      const accepted = await confirmDialog(this.app, {
        title: "Run model preview?",
        message: "The selected program can send the full sequence and note context to its configured service. Continue only if you trust the program and endpoint.",
        confirmText: "Run preview",
      });
      if (!accepted || generation !== this.contextGeneration || this.context !== context) return;
    }
    this.runEmbeddedCommand(context, shell, prompt, json, command);
  }

  private runEmbeddedCommand(
    context: AgentLaunchContext,
    shell: string,
    prompt: string,
    json: string,
    command: string,
  ): void {
    if (this.commandSession.snapshot.busy) {
      notify.warn("An in-app terminal command is already running.");
      return;
    }
    if (!context.vaultPath) {
      notify.warn("Vault path is unavailable on this platform.");
      return;
    }
    if (typeof process === "undefined" || process.platform === "win32") {
      notify.warn("The in-app command runner is available only in the desktop shell environment.");
      return;
    }
    const trimmed = command.trim();
    if (!trimmed) {
      notify.warn("Enter a command to run inside MolBio.");
      return;
    }
    const capturedFile = context.activeNote.path
      ? this.app.vault.getAbstractFileByPath(context.activeNote.path) : null;
    const app = this.app;
    const accepted = this.commandSession.start({
      command: trimmed,
      args: [], // The submitted command is shell source; do not parse/requote it.
      actor: "user",
      selection: context.selection ? {
        kind: context.selection.kind, filePath: context.selection.filePath,
        startBp: context.selection.range.startBp, endBp: context.selection.range.endBp,
        strand: context.selection.range.strand, label: context.selection.range.label,
      } : null,
      notePath: context.activeNote.path,
      cwd: context.vaultPath,
      prologue: `\n[cwd] ${context.vaultPath}\n[note] ${context.activeNote.path ?? "none"}\n$ ${trimmed}\n`,
      prepare: async () => {
        const bundle = await writeAgentLaunchBundle(context, shell, prompt, json);
        const shellPath = process.env.SHELL?.trim() || "/bin/zsh";
        const script = [`source ${shellQuote(bundle.setupPath)}`, trimmed].join("\n");
        return { file: shellPath, args: ["-lc", script], cwd: context.vaultPath! };
      },
      // The sink survives this modal, but captures only the submitted note (not
      // whichever note becomes active). Deleted/replaced notes are never used.
      onState: async (state: Readonly<AgentCommandMetadata>) => {
        if (!(capturedFile instanceof TFile)) return;
        if (app.vault.getAbstractFileByPath(capturedFile.path) !== capturedFile) {
          throw new Error("Captured command note is no longer available.");
        }
        const saved = await logActivity(app, capturedFile, "agent-terminal", `In-app command ${state.status}`, "user", {
          operationId: "agent-terminal-command", actorClient: "embedded-command",
          resultStatus: state.status,
          resultDetail: JSON.stringify(state),
        }, state.runId);
        if (saved === false) throw new Error("Command activity could not be saved.");
      },
    });
    if (accepted) this.rememberEmbeddedCommand(trimmed);
  }

  private stopEmbeddedCommand(): void {
    this.commandSession.stop();
  }

  private appendEmbeddedOutput(output: HTMLPreElement, text: string): void {
    if (this.commandSession.snapshot.status !== "idle") this.commandSession.appendOutput(text);
    else {
      output.textContent = `${output.textContent ?? ""}${text}`;
      output.scrollTop = output.scrollHeight;
    }
  }

  private rememberEmbeddedCommand(command: string): void {
    const trimmed = command.trim();
    if (!trimmed) return;
    const previous = this.embeddedCommandHistory[this.embeddedCommandHistory.length - 1];
    if (previous !== trimmed) {
      this.embeddedCommandHistory.push(trimmed);
      if (this.embeddedCommandHistory.length > 50) {
        this.embeddedCommandHistory.shift();
      }
    }
    this.embeddedHistoryIndex = null;
    this.embeddedDraftCommand = "";
  }

  private navigateEmbeddedHistory(input: HTMLInputElement, direction: -1 | 1): boolean {
    if (this.embeddedCommandHistory.length === 0) return false;
    if (this.embeddedHistoryIndex === null) {
      if (direction > 0) return false;
      this.embeddedDraftCommand = input.value;
      this.embeddedHistoryIndex = this.embeddedCommandHistory.length - 1;
    } else {
      const nextIndex = this.embeddedHistoryIndex + direction;
      if (nextIndex >= this.embeddedCommandHistory.length) {
        this.embeddedHistoryIndex = null;
        input.value = this.embeddedDraftCommand;
        return true;
      }
      this.embeddedHistoryIndex = Math.max(0, nextIndex);
    }
    input.value = this.embeddedCommandHistory[this.embeddedHistoryIndex] ?? input.value;
    const end = input.value.length;
    try {
      input.setSelectionRange(end, end);
    } catch {
      // Older WebViews may not expose text selection on synthetic inputs.
    }
    return true;
  }

  private async openTerminal(context: AgentLaunchContext, shell: string, prompt: string, json: string): Promise<void> {
    if (!context.vaultPath) {
      notify.warn("Vault path is unavailable on this platform.");
      return;
    }
    if (typeof process !== "undefined" && process.platform === "darwin") {
      try {
        await openAgentLaunchBundleInTerminal(context, shell, prompt, json);
        void this.logTerminalHandoff(context, "terminal-opened");
        notify.ok("Opened Terminal with MolBio context.");
      } catch (err) {
        this.copyText(shell, "terminal preamble");
        notify.error("Open Terminal", err);
      }
      return;
    }
    try {
      const bundle = await writeAgentLaunchBundle(context, shell, prompt, json);
      this.copyText(buildAgentLaunchBundleSourceCommand(bundle), "terminal launch command");
      void this.logTerminalHandoff(context, "bundle-copied");
      notify.warn("Copied MolBio launch command. Paste it in your terminal to load context.json and prompt.txt.");
    } catch (err) {
      this.copyText(shell, "terminal preamble");
      void this.logTerminalHandoff(context, "shell-copied");
      notify.error("Create Agent Terminal bundle", err);
    }
  }

  private async logTerminalHandoff(
    context: AgentLaunchContext,
    mode: "terminal-opened" | "bundle-copied" | "shell-copied",
  ): Promise<void> {
    if (!context.plasmid || !context.activeNote.path) return;
    const file = this.app.vault.getAbstractFileByPath(context.activeNote.path);
    if (!(file instanceof TFile)) return;
    const range = context.modelProposalTarget.range
      ? `; target ${context.modelProposalTarget.range.startBp}..${context.modelProposalTarget.range.endBp}`
      : "";
    const detail = mode === "terminal-opened"
      ? `Opened Terminal with MolBio context${range}`
      : mode === "bundle-copied"
        ? `Copied Agent Terminal launch bundle with MolBio context${range}`
        : `Copied terminal preamble with MolBio context${range}`;
    await logActivity(this.app, file, "agent-terminal", detail, "user", {
      operationId: "agent-terminal-launch",
      actorClient: mode,
      resultStatus: "succeeded",
      resultDetail: context.bridge.url,
    });
  }
}

/**
 * The context grid's tiles as [label, value, detail]; an empty detail draws no line. Each tile
 * says what someone can act on, in plain words, with no zero counts. The runner already prints the vault path
 * (cwd) and the note path, so the tiles do not repeat them; the full counts and policies stay under Details and
 * in Copy JSON.
 */
export function agentTerminalSummaryTiles(context: AgentLaunchContext): Array<[label: string, value: string, detail: string]> {
  const { bridge, modules } = context;
  const tiles: Array<[string, string, string]> = [
    ["Vault", context.vaultName, context.vaultPath ? "" : "Desktop path unavailable"],
    ["Active note", context.activeNote.basename ?? "No active plasmid", context.activeNote.path ? "" : "Open a plasmid first."],
    [
      "Bridge",
      bridge.running ? "Running" : bridge.enabled ? "Stopped" : "Off",
      bridge.running
        ? [
          bridge.url,
          bridge.writesEnabled ? "writes on" : bridge.localModuleRunsEnabled || bridge.networkFetchesEnabled ? "writes off" : "read only",
          bridge.localModuleRunsEnabled ? "programs on" : "",
          bridge.networkFetchesEnabled ? "fetches on" : "",
        ].filter(Boolean).join(", ")
        : bridge.enabled ? "" : "Turn it on in Settings.",
    ],
  ];
  if (modules.configured > 0) {
    tiles.push(["Agent modules", modules.agentEnabled > 0 ? `${modules.agentEnabled.toLocaleString()} on` : "Off", modules.agentEnabled > 0 ? "" : "Turn one on in Modules."]);
  }
  const readyModels = context.modelConnections.filter((connection) => connection.connectionStatus === "agent-ready").length;
  tiles.push([
    "Models",
    readyModels > 0 ? `${readyModels.toLocaleString()} ready` : "None ready",
    // The privacy fact, shortened from "Carbon / ESM endpoint-backed drafts require confirmation."
    context.modelConnections.some((connection) => connection.requiresUserConfirmation) ? "Remote models need your confirmation." : "",
  ]);
  tiles.push([
    "MCP",
    context.mcp.exists ? "Server found" : "Not set up",
    // The step, in the same words as the Operations list; the plugin finds the server there.
    context.mcp.needsUserPath ? "Take the mcp-server folder from the release zip, run npm ci inside it, then use the full path to its molbio-mcp.js." : context.mcp.serverPath,
  ]);
  // With no plasmid open there is nothing to select yet; Active note already says what to do first.
  if (context.selection || context.activeNote.path) {
    tiles.push([
      "Selection",
      context.selection ? formatAgentSelectionLabel(context.selection) : "None",
      context.selection ? formatAgentSelectionDetail(context.selection) : "Select a range in Workbench.",
    ]);
  }
  return tiles;
}

export interface AgentLaunchBundle {
  dir: string;
  contextPath: string;
  promptPath: string;
  setupPath: string;
  commandPath: string;
}

export interface AgentLaunchBundleCleanupResult {
  checked: number;
  removed: number;
  skipped: number;
}

export function buildAgentLaunchBundleSourceCommand(bundle: AgentLaunchBundle): string {
  return [
    `source ${shellQuote(bundle.setupPath)}`,
    "cat \"$MOLBIO_PROMPT_FILE\"",
  ].join("\n");
}

export async function openAgentLaunchBundleInTerminal(
  context: AgentLaunchContext,
  shell: string,
  prompt: string,
  json: string,
  execFileImpl: TerminalExecFile = execFile as TerminalExecFile,
): Promise<AgentLaunchBundle> {
  const bundle = await writeAgentLaunchBundle(context, shell, prompt, json);
  await new Promise<void>((resolve, reject) => {
    execFileImpl("/usr/bin/open", ["-a", "Terminal", bundle.commandPath], (err) => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
  });
  return bundle;
}

export async function writeAgentLaunchBundle(
  context: AgentLaunchContext,
  shell: string,
  prompt: string,
  json: string,
): Promise<AgentLaunchBundle> {
  await cleanupStaleAgentLaunchBundles();
  const dir = await mkdtemp(join(tmpdir(), AGENT_LAUNCH_BUNDLE_PREFIX));

  const contextPath = join(dir, "context.json");
  const promptPath = join(dir, "prompt.txt");
  const setupPath = join(dir, "setup.sh");
  const commandPath = join(dir, "MolBio Agent Terminal.command");

  await writeFile(contextPath, `${json}\n`, "utf8");
  await writeFile(promptPath, `${prompt}\n`, "utf8");

  const setup = [
    "#!/bin/zsh",
    "set -a",
    shell,
    `export MOLBIO_CONTEXT_FILE=${shellQuote(contextPath)}`,
    `export MOLBIO_PROMPT_FILE=${shellQuote(promptPath)}`,
    "set +a",
    "echo 'MolBio agent context loaded.'",
    "echo \"Context: $MOLBIO_CONTEXT_FILE\"",
    "echo \"Prompt:  $MOLBIO_PROMPT_FILE\"",
    "echo 'Run: cat \"$MOLBIO_PROMPT_FILE\"'",
    "",
  ].join("\n");

  await writeFile(setupPath, setup, "utf8");

  const command = [
    "#!/bin/zsh",
    `source ${shellQuote(setupPath)}`,
    "exec ${SHELL:-/bin/zsh} -l",
    "",
  ].join("\n");
  await writeFile(commandPath, command, "utf8");
  await chmod(setupPath, 0o700);
  await chmod(commandPath, 0o700);

  return { dir, contextPath, promptPath, setupPath, commandPath };
}

export async function cleanupStaleAgentLaunchBundles(
  nowMs = Date.now(),
  ttlMs = AGENT_LAUNCH_BUNDLE_TTL_MS,
  root = tmpdir(),
): Promise<AgentLaunchBundleCleanupResult> {
  const result: AgentLaunchBundleCleanupResult = { checked: 0, removed: 0, skipped: 0 };
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return result;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(AGENT_LAUNCH_BUNDLE_PREFIX)) continue;
    result.checked++;
    const dir = join(root, entry.name);
    let dirStat;
    try {
      dirStat = await stat(dir);
      for (const marker of AGENT_LAUNCH_BUNDLE_MARKERS) {
        await stat(join(dir, marker));
      }
    } catch {
      result.skipped++;
      continue;
    }
    if (nowMs - dirStat.mtimeMs < ttlMs) {
      result.skipped++;
      continue;
    }
    try {
      await rm(dir, { recursive: true, force: true });
      result.removed++;
    } catch {
      result.skipped++;
    }
  }
  return result;
}

export function openAgentTerminalModal(
  app: App,
  plugin?: AgentTerminalPlugin,
  target?: AgentLaunchTarget,
): void {
  new AgentTerminalModal(app, plugin, target ? { target } : undefined).open();
}
