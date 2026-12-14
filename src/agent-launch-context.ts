/**
 * agent-launch-context.ts - Shared live context for terminal and MCP agents.
 *
 * This module is intentionally UI-free: it gathers the current vault,
 * plasmid, Workbench selection, bridge, operation, module, and model-policy
 * context without opening terminals or rendering modals.
 */

import { stat } from "fs/promises";
import { join } from "path";
import type { App } from "obsidian";
import { TFile } from "obsidian";
import { focusedView } from "./util/focused-view";
import { bridgeVaultId, buildMcpConfigSnippet } from "./http-bridge-security";
import { getRegisteredOperations, NATIVE_WORKFLOW_OPERATION_MANIFEST } from "./operation-registry";
import { listModelHubEntries, type ModelHubId } from "./model-hub";
import { extractPlasmidBlockBody } from "./plasmid/feature-yaml";
import { buildModelSequenceCodingContext } from "./plasmid/model-sequence-context";
import { MODEL_SEQUENCE_RECOMMENDED_MODULE_IDS } from "./plasmid/model-sequence-generators";
import { parsePlasmidBlock } from "./plasmid/parse";
import type { Plasmid } from "./plasmid/types";
import {
  isLocalModuleAgentExposed,
  isLocalModuleLocallyApproved,
  normalizeLocalModuleConfig,
  type LocalModuleConfig,
  type LocalModuleValidationOptions,
} from "./modules/local-modules";
import { builtinModuleRecipeConfigs } from "./modules/module-recipes";
import { listProviderRegistryEntries, type ProviderRegistryId } from "./provider-registry";
import type { WorkbenchAgentSelectionContext } from "./view/molecular-workbench-view";
import {
  getScopedActivePlasmidContext,
  getScopedActivePlasmidFile,
} from "./view/active-plasmid-scope";
import { workbenchLeavesByRecency } from "./view/molecular-workbench-navigation";

// The same placeholder as README.md, mcp-server/README.md and the Operations list.
const MCP_PATH_PLACEHOLDER = "/absolute/path/to/mcp-server/molbio-mcp.js";
const VIEW_TYPE_MOLECULAR_WORKBENCH = "molbio-molecular-workbench";
const VIEW_TYPE_PLASMID = "molbio-plasmid-view";
const AGENT_CODING_DNA_PREVIEW_BP = 120;
const AGENT_CODING_AA_PREVIEW_AA = 80;

export interface AgentTerminalPlugin {
  /** Obsidian Component lifecycle; optional for lightweight non-plugin hosts. */
  register?: (cleanup: () => void) => void;
  settings?: {
    httpBridgeEnabled?: boolean;
    httpBridgePort?: number;
    httpBridgeAllowWrites?: boolean;
    httpBridgeAllowLocalModuleRuns?: boolean;
    httpBridgeAllowNetwork?: boolean;
    moduleConfigs?: LocalModuleConfig[];
  };
  manifest?: {
    dir?: string;
    id?: string;
  };
  httpBridge?: {
    isRunning?: () => boolean;
    getAuthTokenFilePath?: () => string | null;
  };
}

export interface AgentModelProposalRecipe {
  id: string;
  label: string;
  commandPath: string;
  installed: boolean;
  enabled: boolean;
  agentEnabled: boolean;
  capabilities: string[];
  acceptedArtifactTypes: string[];
  outputArtifactTypes: string[];
  permissions: string[];
  reportKind?: string;
}

export interface AgentModelProposalTarget {
  active: boolean;
  note: {
    path: string | null;
    name: string | null;
  };
  plasmidName: string | null;
  range: null | {
    startBp: number;
    endBp: number;
    bridgeRange: {
      start: number;
      end: number;
    };
    lengthBp: number;
    strand: string;
    kind: string;
    label: string | null;
    featureName: string | null;
    featureType: string | null;
  };
  codingContext: null | AgentModelProposalCodingContext;
  recommendedModuleIds: string[];
}

export interface AgentModelProposalCodingContext {
  feature: {
    id: string | null;
    name: string;
    type: string;
    start: number;
    end: number;
    strand: 1 | -1;
  };
  codingStrand: "+" | "-";
  geneticCode: string;
  geneticCodeTable: number;
  geneticCodeName: string;
  codonStart: 1 | 2 | 3;
  importedTranslationValidated: boolean;
  proteinLengthAa: number;
  proteinPreview: string;
  proteinPreviewTruncatedAa: number;
  selectedCodingSequence: string;
  selectedCodingSequenceTruncatedBp: number;
  codonWindow: {
    genomicStart: number;
    genomicEnd: number;
    sequence: string;
    sequenceTruncatedBp: number;
    aminoAcids: string;
    aminoAcidsTruncatedAa: number;
  };
  selection: {
    codingStartOffset: number;
    codingEndOffset: number;
    codonStartIndex: number;
    codonEndIndex: number;
    codonStartOffset: number;
    codonEndOffset: number;
  };
  codons: Array<{
    codonIndex: number;
    aminoAcidIndex: number;
    genomicStart: number;
    genomicEnd: number;
    codon: string;
    aminoAcid: string;
  }>;
}

export interface AgentModelConnectionPolicy {
  id: string;
  label: string;
  kind: "model" | "provider";
  adapterOrBaseUrl: string;
  local: boolean;
  moduleRecipeId?: string;
  moduleConfigured?: boolean;
  moduleEnabled?: boolean;
  moduleAgentEnabled?: boolean;
  connectionStatus: "recipe" | "configured" | "enabled" | "agent-ready" | "remote-policy";
  enabled?: boolean;
  agentEnabled?: boolean;
  acceptsSequenceData: boolean;
  requiresUserConfirmation: boolean;
  hostAllowlist: string[];
  supported: string[];
  privacyNotes: string;
  citationNotes: string;
  licenseNotes: string;
}

export interface AgentLaunchContext {
  vaultName: string;
  /** Obsidian's vault id; the bridge refuses a call that names another vault. */
  vaultId: string | null;
  vaultPath: string | null;
  activeNote: {
    path: string | null;
    basename: string | null;
  };
  plasmid: {
    name: string;
    length: number;
    topology: string;
    features: number;
    hasSequence: boolean;
  } | null;
  selection: WorkbenchAgentSelectionContext | null;
  modelProposalTarget: AgentModelProposalTarget;
  bridge: {
    url: string;
    /** Protected runtime credential path; the token itself is never serialized. */
    tokenFilePath: string | null;
    enabled: boolean;
    running: boolean;
    writesEnabled: boolean;
    localModuleRunsEnabled: boolean;
    networkFetchesEnabled: boolean;
  };
  mcp: {
    serverPath: string;
    source: "detected" | "placeholder";
    exists: boolean;
    needsUserPath: boolean;
    configSnippet: string;
  };
  operations: {
    registered: number;
    reads: number;
    writes: number;
    available: Array<{
      name: string;
      requiresWrites: boolean;
      description: string;
      httpMethod: "GET" | "POST";
      httpPath: string;
      mcpToolName: string;
      inputSchema: Record<string, unknown>;
    }>;
  };
  modules: {
    configured: number;
    enabled: number;
    agentEnabled: number;
    agentVisible: Array<{
      id: string;
      label: string;
      kind: string;
      toolClass: string;
      capabilities: string[];
      acceptedArtifactTypes: string[];
      outputArtifactTypes: string[];
      permissions: string[];
      reportKind?: string;
    }>;
    modelProposalRecipes: AgentModelProposalRecipe[];
  };
  modelConnections: AgentModelConnectionPolicy[];
  capabilities: string[];
}

export interface AgentLaunchTarget {
  file: TFile | null;
  selection: WorkbenchAgentSelectionContext | null;
}

export interface BuildAgentLaunchContextOptions {
  file?: TFile | null;
  selection?: WorkbenchAgentSelectionContext | null;
}

export function resolveAgentLaunchTarget(app: App): AgentLaunchTarget {
  const file = resolveActivePlasmidFile(app);
  const selection = resolveActiveWorkbenchSelectionContext(app, file);
  return { file, selection };
}

const AGENT_TERMINAL_MODEL_CONNECTION_IDS = new Set<ModelHubId>([
  "evo2",
  "carbon-500m",
  "carbon-3b",
  "carbon-8b",
  "esm-c",
  "esm3",
]);
const AGENT_TERMINAL_PROVIDER_CONNECTION_IDS = new Set<ProviderRegistryId>(["biohub-platform", "nvidia-nim"]);

export async function buildAgentLaunchContext(
  app: App,
  plugin?: AgentTerminalPlugin,
  options?: BuildAgentLaunchContextOptions,
): Promise<AgentLaunchContext> {
  const hasExplicitFile = options !== undefined && "file" in options;
  const hasExplicitSelection = options !== undefined && "selection" in options;
  const file = hasExplicitFile ? (options.file ?? null) : resolveActivePlasmidFile(app);
  const selection = hasExplicitSelection
    ? (options.selection && (!file || options.selection.filePath === file.path) ? options.selection : null)
    : resolveActiveWorkbenchSelectionContext(app, file);
  const vaultPath = resolveVaultPath(app);
  const plasmid = file ? await parsePlasmidFromFile(app, file) : null;
  const port = plugin?.settings?.httpBridgePort ?? 7474;
  const bridgeEnabled = plugin?.settings?.httpBridgeEnabled === true;
  const writesEnabled = plugin?.settings?.httpBridgeAllowWrites === true;
  const localModuleRunsEnabled = plugin?.settings?.httpBridgeAllowLocalModuleRuns === true;
  const networkFetchesEnabled = plugin?.settings?.httpBridgeAllowNetwork === true;
  const bridgeRunning = plugin?.httpBridge?.isRunning?.() === true;
  const operations = getRegisteredOperations();
  const nativeManifest = new Map(NATIVE_WORKFLOW_OPERATION_MANIFEST.map((entry) => [entry.operationName, entry]));
  const modules = (plugin?.settings?.moduleConfigs ?? []).map((config) => normalizeLocalModuleConfig(config));
  const moduleValidationOptions = { vaultRoot: vaultPath ?? undefined };
  const moduleById = new Map(modules.map((config) => [config.id, config]));
  const agentVisibleModules = modules
    .filter((config) => isLocalModuleAgentExposed(config, moduleValidationOptions))
    .map((config) => ({
      id: config.id,
      label: config.label,
      kind: config.kind,
      toolClass: config.toolClass ?? config.kind,
      capabilities: config.capabilities ?? [],
      acceptedArtifactTypes: config.acceptedArtifactTypes ?? [],
      outputArtifactTypes: config.outputArtifactTypes ?? [],
      permissions: config.permissions ?? [],
      reportKind: config.reportKind,
    }));
  const modelProposalRecipes = builtinModuleRecipeConfigs()
    .filter((recipe) => recipe.outputArtifactTypes?.includes("model-sequence-proposal"))
    .map((recipe) => {
      const installed = moduleById.get(recipe.id);
      return {
        id: recipe.id,
        label: recipe.label,
        commandPath: recipe.commandPath,
        installed: !!installed,
        enabled: installed ? isLocalModuleLocallyApproved(installed, moduleValidationOptions) : false,
        agentEnabled: installed ? isLocalModuleAgentExposed(installed, moduleValidationOptions) : false,
        capabilities: recipe.capabilities ?? [],
        acceptedArtifactTypes: recipe.acceptedArtifactTypes ?? [],
        outputArtifactTypes: recipe.outputArtifactTypes ?? [],
        permissions: recipe.permissions ?? [],
        reportKind: recipe.reportKind,
      };
    });
  const modelProposalTarget = buildModelProposalTarget(file, plasmid, selection, modelProposalRecipes);
  const modelConnections = buildAgentModelConnectionPolicies(moduleById, moduleValidationOptions);
  const mcp = await resolveMcpServerInfo(plugin, vaultPath);

  return {
    vaultName: app.vault.getName(),
    vaultId: bridgeVaultId(app) ?? null,
    vaultPath,
    activeNote: {
      path: file?.path ?? null,
      basename: file?.basename ?? null,
    },
    plasmid: plasmid
      ? {
        name: plasmid.name,
        length: plasmid.length,
        topology: plasmid.topology,
        features: plasmid.features.length,
        hasSequence: !!plasmid.sequence,
      }
      : null,
    selection,
    modelProposalTarget,
    bridge: {
      url: `http://127.0.0.1:${port}`,
      tokenFilePath: plugin?.httpBridge?.getAuthTokenFilePath?.() ?? null,
      enabled: bridgeEnabled,
      running: bridgeRunning,
      writesEnabled,
      localModuleRunsEnabled,
      networkFetchesEnabled,
    },
    mcp: {
      serverPath: mcp.serverPath,
      source: mcp.source,
      exists: mcp.exists,
      needsUserPath: mcp.needsUserPath,
      configSnippet: buildMcpConfigSnippet(mcp.serverPath, "molbio", port, plugin?.httpBridge?.getAuthTokenFilePath?.(),
        { id: bridgeVaultId(app), name: app.vault.getName() }),
    },
    operations: {
      registered: operations.length,
      reads: operations.filter((op) => op.requiresWrites !== true).length,
      writes: operations.filter((op) => op.requiresWrites === true).length,
      available: operations.map((op) => {
        const native = nativeManifest.get(op.name);
        return {
          name: op.name,
          requiresWrites: op.requiresWrites === true,
          description: op.description,
          httpMethod: op.httpMethod,
          httpPath: native?.httpPath ?? `/operations/${op.name}`,
          mcpToolName: native?.mcpToolName ?? `molbio_${op.name.replace(/-/g, "_")}`,
          inputSchema: op.inputSchema,
        };
      }),
    },
    modules: {
      configured: modules.length,
      enabled: modules.filter((config) => isLocalModuleLocallyApproved(config, moduleValidationOptions)).length,
      agentEnabled: modules.filter((config) => isLocalModuleAgentExposed(config, moduleValidationOptions)).length,
      agentVisible: agentVisibleModules,
      modelProposalRecipes,
    },
    modelConnections,
    capabilities: [
      "annotate",
      "auto-annotate",
      "restriction-digest",
      "saved-enzyme-sets",
      "sequence-edit-preview",
      "model-sequence-proposal-apply",
      "mcp-operations",
      "local-module-reports",
      "esm-carbon-evo-proposal-adapters",
      "agent-terminal-provenance",
    ],
  };
}

export function buildAgentLaunchPrompt(context: AgentLaunchContext): string {
  const active = context.activeNote.path ?? "none";
  const plasmid = context.plasmid
    ? `${context.plasmid.name} (${context.plasmid.length} bp, ${context.plasmid.features} features, sequence ${context.plasmid.hasSequence ? "present" : "missing"})`
    : "none";
  const selection = formatAgentSelectionForPrompt(context.selection);
  const modelTarget = formatModelProposalTargetForPrompt(context.modelProposalTarget);
  const codingTarget = formatModelProposalCodingContextForPrompt(context.modelProposalTarget.codingContext);
  const modelConnections = formatModelConnectionsForPrompt(context.modelConnections);
  return [
    "You are controlling Obsidian MolBio from a local terminal.",
    `Vault: ${context.vaultName}${context.vaultPath ? ` at ${context.vaultPath}` : ""}`,
    `Active note: ${active}`,
    `Active plasmid: ${plasmid}`,
    `Active Workbench selection: ${selection}`,
    `Model proposal target: ${modelTarget}`,
    `Model coding context: ${codingTarget}`,
    `HTTP bridge: ${context.bridge.url} (${context.bridge.enabled ? "enabled" : "disabled"}, ${context.bridge.running ? "running" : "stopped"})`,
    `Bridge authentication: bearer token file ${context.bridge.tokenFilePath ?? "unavailable; restart the bridge"}. Never print or persist the token.`,
    "Bridge discovery: GET /health, GET /agent-context, GET /operations, POST /operations/:name",
    `MCP server: ${context.mcp.serverPath}${context.mcp.needsUserPath ? " (path needs user confirmation)" : ""}`,
    "MCP setup: install dependencies before starting the server: cd mcp-server && npm ci (from the MolBio package root).",
    "MCP discovery: molbio_health, molbio_agent_context, molbio_list_operations, molbio_run_operation",
    `Writes: ${context.bridge.writesEnabled ? "enabled" : "disabled"}`,
    `Local module runs: ${context.bridge.localModuleRunsEnabled ? "enabled" : "disabled"}`,
    `Network fetches: ${context.bridge.networkFetchesEnabled ? "enabled" : "disabled"}`,
    `Operations: ${context.operations.registered} registered (${context.operations.reads} read, ${context.operations.writes} write)`,
    `Operation names: ${context.operations.available.map((op) => `${op.name}${op.requiresWrites ? " [write]" : ""}`).join(", ") || "none"}`,
    "Operation input schemas: read $MOLBIO_CONTEXT_FILE operations.available[].inputSchema before calling POST /operations/:name or molbio_run_operation.",
    `MolBio capabilities: ${formatAgentCapabilitiesForPrompt(context.capabilities)}`,
    `Agent-visible modules: ${context.modules.agentEnabled}`,
    `Module names: ${context.modules.agentVisible.map((module) => `${module.id}:${module.toolClass}`).join(", ") || "none"}`,
    `Model proposal adapter drafts: ${context.modules.modelProposalRecipes.map((recipe) => `${recipe.id}${recipe.installed ? recipe.agentEnabled ? " [agent]" : recipe.enabled ? " [enabled]" : " [installed]" : " [recipe]"}`).join(", ") || "none"}`,
    `Model/provider connection policies: ${modelConnections}`,
    "First call health/agent-context/list operations, then read the active plasmid by exact path. Do not mutate notes unless writes are enabled and the requested operation is explicit.",
    "If an active Workbench selection is present, coordinates are 1-based inclusive. Use that range/feature as the target for requested sequence modifications unless the user says otherwise.",
    "Local module discovery: GET /modules or molbio_list_modules; validate adapters with molbio_probe_module; run trusted adapters with molbio_run_module only when local module runs are enabled.",
    "Before running model sequence adapters, read context.modelProposalTarget or $MOLBIO_MODEL_PROPOSAL_TARGET_JSON. Pass modelProposalTarget.note.path as the path argument and modelProposalTarget.range.bridgeRange as the range payload so duplicate plasmid names and coordinate fields resolve safely.",
    "When modelProposalTarget.codingContext is present, use it to preserve codon frame, selected coding sequence, protein window, and strand-aware back-translation semantics.",
    "Model connection policy: only explicitly local runtimes keep sequence data on this machine. Carbon and ESM recipe adapters may send selected sequence/protein context to their configured endpoint (Carbon/OpenAI-compatible or Biohub); confirm endpoint trust and user consent before running them.",
    "For model sequence adapters, inspect outputArtifactTypes for model-sequence-proposal, then use molbio_run_model_sequence_proposal or POST /plasmids/:name/model-sequence-proposal/run-module-preview to run the adapter and preview candidates without writes.",
    "Apply accepted sequence changes only through molbio_apply_model_sequence_proposal or MolBio model-sequence-proposal preview/apply operations after review and with writes enabled.",
    "If a model proposal adapter is only listed as [recipe], ask the user to add/review/enable that Module Manager draft before running it; do not invent API keys or send unpublished sequence data to an unreviewed provider.",
  ].join("\n");
}

export function formatAgentCapabilitiesForPrompt(capabilities: string[]): string {
  return capabilities.join(", ") || "none";
}

function buildAgentModelConnectionPolicies(
  moduleById?: ReadonlyMap<string, LocalModuleConfig>,
  moduleValidationOptions: LocalModuleValidationOptions = {},
): AgentModelConnectionPolicy[] {
  const modelPolicies = listModelHubEntries()
    .filter((entry) => AGENT_TERMINAL_MODEL_CONNECTION_IDS.has(entry.id))
    .map((entry): AgentModelConnectionPolicy => {
      const moduleConfig = entry.moduleRecipeId ? moduleById?.get(entry.moduleRecipeId) : undefined;
      return {
        id: entry.id,
        label: entry.label,
        kind: "model",
        adapterOrBaseUrl: entry.adapter,
        local: entry.adapter === "local",
        moduleRecipeId: entry.moduleRecipeId,
        moduleConfigured: !!moduleConfig,
        moduleEnabled: moduleConfig ? isLocalModuleLocallyApproved(moduleConfig, moduleValidationOptions) : false,
        moduleAgentEnabled: moduleConfig ? isLocalModuleAgentExposed(moduleConfig, moduleValidationOptions) : false,
        connectionStatus: modelConnectionStatus(moduleConfig, moduleValidationOptions),
        enabled: moduleConfig ? isLocalModuleLocallyApproved(moduleConfig, moduleValidationOptions) : entry.enabled,
        agentEnabled: moduleConfig ? isLocalModuleAgentExposed(moduleConfig, moduleValidationOptions) : entry.agentEnabled,
        acceptsSequenceData: entry.acceptsSequenceData,
        requiresUserConfirmation: entry.requiresUserConfirmation,
        hostAllowlist: [...entry.hostAllowlist],
        supported: [...entry.supportedTasks],
        privacyNotes: entry.privacyNotes,
        citationNotes: entry.citationNotes,
        licenseNotes: entry.licenseNotes,
      };
    });
  const providerPolicies = listProviderRegistryEntries()
    .filter((entry) => AGENT_TERMINAL_PROVIDER_CONNECTION_IDS.has(entry.id))
    .map((entry): AgentModelConnectionPolicy => ({
      id: entry.id,
      label: entry.label,
      kind: "provider",
      adapterOrBaseUrl: entry.baseUrl,
      local: false,
      connectionStatus: "remote-policy",
      acceptsSequenceData: entry.acceptsSequenceData,
      requiresUserConfirmation: entry.requiresUserConfirmation,
      hostAllowlist: [...entry.hostAllowlist],
      supported: [...entry.supportedOperations],
      privacyNotes: entry.privacyNotes,
      citationNotes: entry.citationNotes,
      licenseNotes: entry.licenseNotes,
    }));
  return [...modelPolicies, ...providerPolicies];
}

function modelConnectionStatus(
  moduleConfig?: LocalModuleConfig,
  moduleValidationOptions: LocalModuleValidationOptions = {},
): AgentModelConnectionPolicy["connectionStatus"] {
  if (!moduleConfig) return "recipe";
  if (isLocalModuleAgentExposed(moduleConfig, moduleValidationOptions)) return "agent-ready";
  if (isLocalModuleLocallyApproved(moduleConfig, moduleValidationOptions)) return "enabled";
  return "configured";
}

export function formatModelConnectionsForPrompt(connections: AgentModelConnectionPolicy[]): string {
  if (connections.length === 0) return "none";
  return connections
    .map((connection) => {
      const locality = connection.local ? "local" : "remote";
      const confirmation = connection.requiresUserConfirmation ? "confirm-before-sequence-data" : "no-extra-confirmation";
      return `${connection.id}:${locality}:${connection.connectionStatus}:${confirmation}`;
    })
    .join(", ");
}

export function formatModelConnectionStatus(connection: AgentModelConnectionPolicy): string {
  if (connection.kind === "provider") {
    return connection.requiresUserConfirmation ? "remote policy, confirmation required" : "remote policy";
  }
  switch (connection.connectionStatus) {
    case "agent-ready":
      return `agent-ready module ${connection.moduleRecipeId ?? connection.id}`;
    case "enabled":
      return `enabled module ${connection.moduleRecipeId ?? connection.id}, agent use off`;
    case "configured":
      return `configured module ${connection.moduleRecipeId ?? connection.id}, disabled`;
    default:
      return `recipe draft ${connection.moduleRecipeId ?? connection.id}`;
  }
}

function formatAgentSelectionForPrompt(selection: WorkbenchAgentSelectionContext | null): string {
  if (!selection) return "none";
  const range = `${selection.range.startBp}..${selection.range.endBp} (${selection.range.lengthBp} bp)`;
  const target = selection.feature
    ? `feature ${selection.feature.name} [${selection.feature.type}]`
    : `${selection.range.kind} range`;
  const preview = selection.range.sequencePreview
    ? `; selected sequence preview ${selection.range.sequencePreview}${selection.range.sequencePreviewTruncatedBp > 0 ? `... (+${selection.range.sequencePreviewTruncatedBp} bp)` : ""}`
    : selection.range.sequenceAvailable ? "; selected sequence empty" : "; selected sequence unavailable";
  return `${target}, ${range}, source ${selection.source}${preview}`;
}

function buildModelProposalTarget(
  file: TFile | null,
  plasmid: Plasmid | null,
  selection: WorkbenchAgentSelectionContext | null,
  recipes: AgentModelProposalRecipe[],
): AgentModelProposalTarget {
  const preferred = new Set<string>(MODEL_SEQUENCE_RECOMMENDED_MODULE_IDS);
  const preferredIds = recipes.map((recipe) => recipe.id).filter((id) => preferred.has(id));
  const recommendedModuleIds = preferredIds.length > 0 ? preferredIds : recipes.map((recipe) => recipe.id);
  const range = selection
    ? {
      startBp: selection.range.startBp,
      endBp: selection.range.endBp,
      bridgeRange: {
        start: selection.range.startBp,
        end: selection.range.endBp,
      },
      lengthBp: selection.range.lengthBp,
      strand: selection.range.strand,
      kind: selection.range.kind,
      label: selection.range.label ?? null,
      featureName: selection.feature?.name ?? null,
      featureType: selection.feature?.type ?? null,
    }
    : null;
  const codingContext = plasmid && selection
    ? summarizeAgentModelCodingContext(plasmid, selection)
    : null;
  return {
    active: !!file && !!plasmid,
    note: {
      path: file?.path ?? null,
      name: file?.basename ?? null,
    },
    plasmidName: plasmid?.name ?? null,
    range,
    codingContext,
    recommendedModuleIds,
  };
}

function formatModelProposalTargetForPrompt(target: AgentModelProposalTarget): string {
  if (!target.active) return "none";
  const note = target.note.path ?? target.note.name ?? "active note";
  const plasmid = target.plasmidName ?? "parsed plasmid";
  if (!target.range) return `${plasmid} in ${note}; no selected range`;
  const label = target.range.featureName ?? target.range.label ?? `${target.range.kind} range`;
  return `${label}, ${target.range.startBp}..${target.range.endBp} (${target.range.lengthBp} bp, ${target.range.strand}), ${plasmid} in ${note}`;
}

function summarizeAgentModelCodingContext(
  plasmid: Plasmid,
  selection: WorkbenchAgentSelectionContext,
): AgentModelProposalCodingContext | null {
  const context = buildModelSequenceCodingContext(plasmid, {
    start: selection.range.startBp,
    end: selection.range.endBp,
  }, {
    featureId: selection.feature?.id ?? null,
  });
  if (!context) return null;

  const proteinPreview = truncateAgentSequence(context.proteinSequence, AGENT_CODING_AA_PREVIEW_AA);
  const selectedCodingSequence = truncateAgentSequence(context.selectedCodingSequence, AGENT_CODING_DNA_PREVIEW_BP);
  const codonWindowSequence = truncateAgentSequence(context.codonWindow.sequence, AGENT_CODING_DNA_PREVIEW_BP);
  const codonWindowAminoAcids = truncateAgentSequence(context.codonWindow.aminoAcids, AGENT_CODING_AA_PREVIEW_AA);
  return {
    feature: context.feature,
    codingStrand: context.codingStrand,
    geneticCode: context.geneticCode,
    geneticCodeTable: context.geneticCodeTable,
    geneticCodeName: context.geneticCodeName,
    codonStart: context.codonStart,
    importedTranslationValidated: context.importedTranslationValidated,
    proteinLengthAa: context.proteinSequence.length,
    proteinPreview: proteinPreview.value,
    proteinPreviewTruncatedAa: proteinPreview.truncated,
    selectedCodingSequence: selectedCodingSequence.value,
    selectedCodingSequenceTruncatedBp: selectedCodingSequence.truncated,
    codonWindow: {
      ...context.codonWindow,
      sequence: codonWindowSequence.value,
      sequenceTruncatedBp: codonWindowSequence.truncated,
      aminoAcids: codonWindowAminoAcids.value,
      aminoAcidsTruncatedAa: codonWindowAminoAcids.truncated,
    },
    selection: {
      codingStartOffset: context.selection.codingStartOffset,
      codingEndOffset: context.selection.codingEndOffset,
      codonStartIndex: context.selection.codonStartIndex,
      codonEndIndex: context.selection.codonEndIndex,
      codonStartOffset: context.selection.codonStartOffset,
      codonEndOffset: context.selection.codonEndOffset,
    },
    codons: context.codons.slice(0, 12).map((codon) => ({
      codonIndex: codon.codonIndex,
      aminoAcidIndex: codon.aminoAcidIndex,
      genomicStart: codon.genomicStart,
      genomicEnd: codon.genomicEnd,
      codon: codon.codon,
      aminoAcid: codon.aminoAcid,
    })),
  };
}

function formatModelProposalCodingContextForPrompt(
  context: AgentModelProposalCodingContext | null,
): string {
  if (!context) return "none";
  const codonRange = context.selection.codonStartIndex === context.selection.codonEndIndex
    ? `codon ${context.selection.codonStartIndex}`
    : `codons ${context.selection.codonStartIndex}-${context.selection.codonEndIndex}`;
  const aa = context.codonWindow.aminoAcids || "?";
  const aaPreview = formatTruncatedAgentSequence(aa, context.codonWindow.aminoAcidsTruncatedAa, "aa");
  const selectedPreview = formatTruncatedAgentSequence(
    context.selectedCodingSequence,
    context.selectedCodingSequenceTruncatedBp,
    "bp",
  );
  return `${context.feature.name} ${context.codingStrand} strand, NCBI table ${context.geneticCodeTable} (${context.geneticCodeName}), codon_start ${context.codonStart}, ${codonRange}, AA ${aaPreview}, selected coding ${selectedPreview}`;
}

function truncateAgentSequence(raw: string, maxLength: number): { value: string; truncated: number } {
  const value = raw.slice(0, maxLength);
  return {
    value,
    truncated: Math.max(0, raw.length - value.length),
  };
}

export function formatTruncatedAgentSequence(raw: string, truncated: number, unit: "bp" | "aa"): string {
  if (!raw) return "?";
  return truncated > 0 ? `${raw} (+${truncated} ${unit})` : raw;
}

export function formatAgentSelectionLabel(selection: WorkbenchAgentSelectionContext): string {
  if (selection.feature) return selection.feature.name;
  return selection.range.label ?? (selection.range.kind === "cursor" ? "Cursor" : "Range");
}

export function formatAgentSelectionDetail(selection: WorkbenchAgentSelectionContext): string {
  const range = `${selection.range.startBp.toLocaleString()}..${selection.range.endBp.toLocaleString()}`;
  return `${selection.kind} · ${range} · ${selection.range.lengthBp.toLocaleString()} bp`;
}

export function buildShellPreamble(context: AgentLaunchContext): string {
  const lines = [
    context.vaultPath ? `cd ${shellQuote(context.vaultPath)}` : "# cd /path/to/vault",
    `export MOLBIO_VAULT=${shellQuote(context.vaultName)}`,
    `export MOLBIO_VAULT_NAME=${shellQuote(context.vaultName)}`,
    `export MOLBIO_VAULT_ID=${shellQuote(context.vaultId ?? "")}`,
    `export MOLBIO_VAULT_PATH=${shellQuote(context.vaultPath ?? "")}`,
    `export MOLBIO_ACTIVE_NOTE=${shellQuote(context.activeNote.path ?? "")}`,
    `export MOLBIO_SELECTION_KIND=${shellQuote(context.selection?.kind ?? "")}`,
    `export MOLBIO_SELECTION_START_BP=${shellQuote(context.selection ? String(context.selection.range.startBp) : "")}`,
    `export MOLBIO_SELECTION_END_BP=${shellQuote(context.selection ? String(context.selection.range.endBp) : "")}`,
    `export MOLBIO_SELECTION_LENGTH_BP=${shellQuote(context.selection ? String(context.selection.range.lengthBp) : "")}`,
    `export MOLBIO_SELECTION_FEATURE=${shellQuote(context.selection?.feature?.name ?? "")}`,
    `export MOLBIO_SELECTION_SEQUENCE_PREVIEW=${shellQuote(context.selection?.range.sequencePreview ?? "")}`,
    `export MOLBIO_MODEL_PROPOSAL_TARGET_JSON=${shellQuote(JSON.stringify(context.modelProposalTarget))}`,
    `export MOLBIO_MODEL_PROPOSAL_TARGET_PATH=${shellQuote(context.modelProposalTarget.note.path ?? "")}`,
    `export MOLBIO_MODEL_PROPOSAL_TARGET_NOTE_NAME=${shellQuote(context.modelProposalTarget.note.name ?? "")}`,
    `export MOLBIO_MODEL_PROPOSAL_TARGET_START_BP=${shellQuote(context.modelProposalTarget.range ? String(context.modelProposalTarget.range.startBp) : "")}`,
    `export MOLBIO_MODEL_PROPOSAL_TARGET_END_BP=${shellQuote(context.modelProposalTarget.range ? String(context.modelProposalTarget.range.endBp) : "")}`,
    `export MOLBIO_MODEL_PROPOSAL_TARGET_RANGE_JSON=${shellQuote(JSON.stringify(context.modelProposalTarget.range?.bridgeRange ?? null))}`,
    `export MOLBIO_MODEL_PROPOSAL_CODING_CONTEXT_JSON=${shellQuote(JSON.stringify(context.modelProposalTarget.codingContext))}`,
    `export MOLBIO_MODEL_PROPOSAL_MODULE_IDS=${shellQuote(context.modelProposalTarget.recommendedModuleIds.join(","))}`,
    `export MOLBIO_MODEL_CONNECTIONS_JSON=${shellQuote(JSON.stringify(context.modelConnections))}`,
    `export MOLBIO_BRIDGE_URL=${shellQuote(context.bridge.url)}`,
    `export MOLBIO_BRIDGE_TOKEN_FILE=${shellQuote(context.bridge.tokenFilePath ?? "")}`,
    `export MOLBIO_MCP_SERVER=${shellQuote(context.mcp.serverPath)}`,
    `export MOLBIO_MCP_SERVER_NEEDS_USER_PATH=${shellQuote(context.mcp.needsUserPath ? "1" : "0")}`,
    `export MOLBIO_OPERATION_NAMES=${shellQuote(context.operations.available.map((op) => op.name).join(","))}`,
    `export MOLBIO_CAPABILITIES=${shellQuote(context.capabilities.join(","))}`,
    `export MOLBIO_CAPABILITIES_JSON=${shellQuote(JSON.stringify(context.capabilities))}`,
    `export MOLBIO_MODEL_PROPOSAL_RECIPES=${shellQuote(context.modules.modelProposalRecipes.map((recipe) => recipe.id).join(","))}`,
    `export MOLBIO_BRIDGE_WRITES=${shellQuote(context.bridge.writesEnabled ? "1" : "0")}`,
    `export MOLBIO_LOCAL_MODULE_RUNS=${shellQuote(context.bridge.localModuleRunsEnabled ? "1" : "0")}`,
    `export MOLBIO_BRIDGE_NETWORK_FETCHES=${shellQuote(context.bridge.networkFetchesEnabled ? "1" : "0")}`,
    "# MOLBIO_CONTEXT_FILE and MOLBIO_PROMPT_FILE are set by the generated launch script.",
  ];
  return lines.join("\n");
}

async function parsePlasmidFromFile(app: App, file: TFile): Promise<Plasmid | null> {
  try {
    const source = await app.vault.read(file);
    const body = extractPlasmidBlockBody(source);
    const parsed = parsePlasmidBlock(body);
    return parsed.ok ? parsed.plasmid : null;
  } catch {
    return null;
  }
}

function resolveActivePlasmidFile(app: App): TFile | null {
  const scoped = getScopedActivePlasmidContext(app);
  const scopedFile = scoped ? getScopedActivePlasmidFile(app) : null;
  if (scoped) {
    if (scopedFile) return scopedFile;
    if (scoped.file === null || scoped.workbench || scoped.plasmidView) return null;
  }

  const activeWorkbenchFile = resolveActiveMolecularWorkbench(app)?.getCurrentFile?.() ?? null;
  if (activeWorkbenchFile && activeWorkbenchFile.extension === "md") return activeWorkbenchFile;

  // A side-panel selection is a stronger context signal than whichever
  // Markdown leaf happens to remain active while Agent Terminal is opened.
  // Prefer that selected panel file, but only when the panel actually has a
  // live selection; an unselected panel must not shadow the active note.
  const selectedPanel = resolveRelevantMolecularWorkbench(app);
  const selectedPanelFile = selectedPanel?.getCurrentFile?.() ?? null;
  if (selectedPanel?.getAgentSelectionContext?.() && selectedPanelFile?.extension === "md") {
    return selectedPanelFile;
  }

  const active = app.workspace?.getActiveFile?.();
  if (active && active.extension === "md") return active;

  const file = selectedPanelFile;
  return file && file.extension === "md" ? file : null;
}

function resolveActiveWorkbenchSelectionContext(
  app: App,
  resolvedFile?: TFile | null,
): WorkbenchAgentSelectionContext | null {
  const file = resolvedFile === undefined ? resolveActivePlasmidFile(app) : resolvedFile;
  if (!file) return null;
  const workbench = resolveRelevantMolecularWorkbench(app, file?.path ?? null);
  const selection = workbench?.getAgentSelectionContext?.() ?? null;
  if (!selection) return null;
  return file?.path && selection.filePath !== file.path ? null : selection;
}

type AgentWorkbenchLikeView = {
  getViewType?: () => string;
  getCurrentFile?: () => TFile | null;
  getAgentSelectionContext?: () => WorkbenchAgentSelectionContext | null;
};

function resolveActiveMolecularWorkbench(app: App): AgentWorkbenchLikeView | null {
  return coerceWorkbenchLikeView(focusedView(app));
}

function resolveRelevantMolecularWorkbench(app: App, filePath?: string | null): AgentWorkbenchLikeView | null {
  const scoped = getScopedActivePlasmidContext(app);
  const scopedWorkbench = coerceWorkbenchLikeView(scoped?.workbench);
  if (workbenchMatchesFile(scopedWorkbench, filePath)) return scopedWorkbench;
  const scopedPlasmidView = coerceWorkbenchLikeView(scoped?.plasmidView);
  if (workbenchMatchesFile(scopedPlasmidView, filePath)) return scopedPlasmidView;
  if (scoped?.workbench !== undefined || scoped?.plasmidView !== undefined) return null;

  const workspace = app?.workspace as unknown as {
    getLeavesOfType?: (type: string) => Array<{ view?: unknown }>;
  } | undefined;
  const activeWorkbench = resolveActiveMolecularWorkbench(app);
  if (workbenchMatchesFile(activeWorkbench, filePath)) return activeWorkbench;
  if (!workspace) return filePath ? null : activeWorkbench ?? null;

  // Several Workbench tabs can be open: the active-or-most-recent one wins,
  // the same policy commands use (molecular-workbench-navigation.ts).
  const candidates: Array<{ view?: unknown }> = [
    ...workbenchLeavesByRecency(app),
    ...(workspace.getLeavesOfType?.(VIEW_TYPE_PLASMID) ?? []),
  ];
  for (const leaf of candidates) {
    const view = coerceWorkbenchLikeView(leaf.view);
    if (workbenchMatchesFile(view, filePath)) return view;
  }

  return filePath ? null : activeWorkbench ?? null;
}

function coerceWorkbenchLikeView(view: unknown): AgentWorkbenchLikeView | null {
  if (!view || typeof view !== "object") return null;
  const candidate = view as AgentWorkbenchLikeView;
  const viewType = typeof candidate.getViewType === "function" ? candidate.getViewType() : null;
  if (viewType === VIEW_TYPE_MOLECULAR_WORKBENCH || viewType === VIEW_TYPE_PLASMID) return candidate;
  if (typeof candidate.getCurrentFile === "function" && typeof candidate.getAgentSelectionContext === "function") {
    return candidate;
  }
  return null;
}

function workbenchMatchesFile(workbench: AgentWorkbenchLikeView | null | undefined, filePath?: string | null): workbench is AgentWorkbenchLikeView {
  if (!workbench) return false;
  if (!filePath) return true;
  return workbench.getCurrentFile?.()?.path === filePath;
}

function resolveVaultPath(app: App): string | null {
  const adapter = app.vault.adapter as { basePath?: string; getBasePath?: () => string };
  try {
    return adapter.getBasePath?.() ?? adapter.basePath ?? null;
  } catch {
    return adapter.basePath ?? null;
  }
}

interface ResolvedMcpServerInfo {
  serverPath: string;
  source: "detected" | "placeholder";
  exists: boolean;
  needsUserPath: boolean;
}

async function resolveMcpServerInfo(
  plugin: AgentTerminalPlugin | undefined,
  vaultPath: string | null,
): Promise<ResolvedMcpServerInfo> {
  const manifestDir = plugin?.manifest?.dir;
  const candidates: string[] = [];
  if (vaultPath && manifestDir) {
    const pluginDir = join(vaultPath, manifestDir);
    candidates.push(join(pluginDir, "mcp-server", "molbio-mcp.js"));
  }

  for (const candidate of candidates) {
    if (await fileExists(candidate)) {
      return {
        serverPath: candidate,
        source: "detected",
        exists: true,
        needsUserPath: false,
      };
    }
  }

  return {
    serverPath: MCP_PATH_PLACEHOLDER,
    source: "placeholder",
    exists: false,
    needsUserPath: true,
  };
}

async function fileExists(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isFile();
  } catch {
    return false;
  }
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}
