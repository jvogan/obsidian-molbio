/**
 * model-hub.ts - Pure local/external model adapter registry.
 *
 * This module does not execute commands, import model runtimes, or contact
 * remote providers. It only normalizes metadata and builds auditable run plans.
 */

export const MODEL_HUB_IDS = ["boltz-2", "chai-1", "openfold3", "alphafold3-external", "evo2", "carbon-500m", "carbon-3b", "carbon-8b", "esm-c", "esm3", "local-llm-generic"] as const;

export type ModelHubId = typeof MODEL_HUB_IDS[number];
export type ModelHubAdapterKind = "local" | "external" | "cloud" | "generic";
export type ModelHubTaskKind = "structure-prediction" | "sequence-generation" | "embedding" | "chat" | "analysis" | "generic";
export type ModelHubProbeStatus = "ready" | "disabled" | "not-agent-enabled" | "needs-confirmation" | "unknown";

export interface ModelHubPolicy {
  acceptsSequenceData: boolean;
  requiresUserConfirmation: boolean;
  cacheTtlMs: number;
  licenseNotes: string;
  citationNotes: string;
  privacyNotes: string;
  hostAllowlist: string[];
}

export interface ModelHubEntry extends ModelHubPolicy {
  id: ModelHubId;
  label: string;
  description: string;
  adapter: ModelHubAdapterKind;
  /** Optional local Module Manager recipe that can execute this model policy. */
  moduleRecipeId?: string;
  model: string;
  defaultTask: ModelHubTaskKind;
  supportedTasks: ModelHubTaskKind[];
  enabled: boolean;
  agentEnabled: boolean;
  version?: string;
}

export interface ModelHubEntryOverride {
  id: ModelHubId | string;
  enabled?: boolean;
  agentEnabled?: boolean;
  version?: string;
  cacheTtlMs?: number;
  hostAllowlist?: string[];
}

export interface ProbeModelHubEntryInput {
  id: ModelHubId | string;
  enabled?: boolean;
  agentEnabled?: boolean;
  userConfirmed?: boolean;
}

export interface ProbeModelHubEntryResult {
  ok: boolean;
  status: ModelHubProbeStatus;
  entry?: ModelHubEntry;
  warnings: string[];
}

export interface PlanModelRunInput {
  modelId: ModelHubId | string;
  task?: ModelHubTaskKind | string;
  inputIds?: readonly string[];
  outputArtifacts?: readonly string[];
  parameters?: Record<string, unknown>;
  includesSequenceData?: boolean;
  userConfirmed?: boolean;
  actor?: string;
  overrides?: readonly ModelHubEntryOverride[];
}

export interface ModelRunPlan {
  ok: boolean;
  canRun: boolean;
  reason?: "unknown-model" | "disabled" | "not-agent-enabled" | "needs-confirmation";
  entry?: ModelHubEntry;
  provider: string;
  model: string;
  adapter: ModelHubAdapterKind;
  task: string;
  status: "planned" | "disabled" | "review";
  inputIds: string[];
  outputArtifacts: string[];
  parameters: Record<string, unknown>;
  acceptsSequenceData: boolean;
  requiresUserConfirmation: boolean;
  userConfirmed: boolean;
  cacheTtlMs: number;
  hostAllowlist: string[];
  warnings: string[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

const MODEL_HUB: ModelHubEntry[] = [
  {
    id: "boltz-2",
    label: "Boltz-2",
    description: "Local Boltz-family biomolecular structure prediction adapter.",
    adapter: "local",
    model: "boltz-2",
    defaultTask: "structure-prediction",
    supportedTasks: ["structure-prediction", "analysis"],
    enabled: false,
    agentEnabled: false,
    acceptsSequenceData: true,
    requiresUserConfirmation: false,
    cacheTtlMs: 30 * DAY_MS,
    licenseNotes: "Use only with locally installed weights and license terms accepted by the user.",
    citationNotes: "Cite the Boltz model release and any local checkpoint used for the run.",
    privacyNotes: "Local adapter plans keep sequence inputs on this machine unless the configured runner does otherwise.",
    hostAllowlist: [],
  },
  {
    id: "chai-1",
    label: "Chai-1",
    description: "Local Chai-1 biomolecular structure prediction adapter.",
    adapter: "local",
    model: "chai-1",
    defaultTask: "structure-prediction",
    supportedTasks: ["structure-prediction", "analysis"],
    enabled: false,
    agentEnabled: false,
    acceptsSequenceData: true,
    requiresUserConfirmation: false,
    cacheTtlMs: 30 * DAY_MS,
    licenseNotes: "Use only with locally installed weights and license terms accepted by the user.",
    citationNotes: "Cite the Chai-1 model release and checkpoint details.",
    privacyNotes: "Local adapter plans do not transmit sequence data by themselves.",
    hostAllowlist: [],
  },
  {
    id: "openfold3",
    label: "OpenFold3",
    description: "Local OpenFold-style structure prediction adapter.",
    adapter: "local",
    model: "openfold3",
    defaultTask: "structure-prediction",
    supportedTasks: ["structure-prediction", "analysis"],
    enabled: false,
    agentEnabled: false,
    acceptsSequenceData: true,
    requiresUserConfirmation: false,
    cacheTtlMs: 30 * DAY_MS,
    licenseNotes: "Use only with locally installed code, weights, and compatible licenses.",
    citationNotes: "Cite OpenFold and the specific model/checkpoint used.",
    privacyNotes: "Local adapter plans keep sequence inputs local unless an external runner is configured.",
    hostAllowlist: [],
  },
  {
    id: "alphafold3-external",
    label: "AlphaFold 3 External",
    description: "External AlphaFold 3 provider adapter for user-approved sequence submissions.",
    adapter: "external",
    model: "alphafold3-external",
    defaultTask: "structure-prediction",
    supportedTasks: ["structure-prediction"],
    enabled: false,
    agentEnabled: false,
    acceptsSequenceData: true,
    requiresUserConfirmation: true,
    cacheTtlMs: 30 * DAY_MS,
    licenseNotes: "External AlphaFold 3 providers have separate terms, quotas, and output-use restrictions.",
    citationNotes: "Cite AlphaFold 3 and the specific external service or run report.",
    privacyNotes: "Sequence and ligand inputs may leave the local machine; explicit confirmation is required.",
    hostAllowlist: ["alphafoldserver.com", "www.alphafoldserver.com"],
  },
  {
    id: "evo2",
    label: "Evo 2",
    description: "Genome-scale biological sequence foundation-model adapter.",
    adapter: "local",
    moduleRecipeId: "evo2-sequence-model",
    model: "evo2",
    defaultTask: "sequence-generation",
    supportedTasks: ["sequence-generation", "embedding", "analysis"],
    enabled: false,
    agentEnabled: false,
    acceptsSequenceData: true,
    requiresUserConfirmation: false,
    cacheTtlMs: 7 * DAY_MS,
    licenseNotes: "Use only with locally installed Evo 2 weights and accepted model terms.",
    citationNotes: "Cite Evo 2 and the checkpoint/version used.",
    privacyNotes: "Local adapter plans do not transmit sequence data by themselves.",
    hostAllowlist: [],
  },
  {
    id: "carbon-500m",
    label: "Carbon 500M",
    description: "Endpoint-backed Carbon-family genomic foundation-model adapter for DNA/RNA sequence generation and scoring.",
    adapter: "external",
    moduleRecipeId: "carbon-500m-sequence-model",
    model: "HuggingFaceBio/Carbon-500M",
    defaultTask: "sequence-generation",
    supportedTasks: ["sequence-generation", "embedding", "analysis"],
    enabled: false,
    agentEnabled: false,
    acceptsSequenceData: true,
    requiresUserConfirmation: true,
    cacheTtlMs: 7 * DAY_MS,
    licenseNotes: "Use only with a reviewed Carbon endpoint or locally installed Carbon weights and accepted Hugging Face/model terms.",
    citationNotes: "Cite Carbon, the HuggingFaceBio/Carbon-500M checkpoint, and the adapter wrapper version used.",
    privacyNotes: "The bundled Carbon wrapper calls a configured OpenAI-compatible endpoint; confirm endpoint trust before sending sequence data.",
    hostAllowlist: ["huggingface.co", "hf.space", "endpoints.huggingface.cloud", "router.huggingface.co", "api-inference.huggingface.co", "127.0.0.1", "localhost"],
  },
  {
    id: "carbon-3b",
    label: "Carbon 3B",
    description: "Endpoint-backed Carbon-family genomic foundation-model adapter for DNA/RNA sequence generation and scoring.",
    adapter: "external",
    moduleRecipeId: "carbon-3b-sequence-model",
    model: "HuggingFaceBio/Carbon-3B",
    defaultTask: "sequence-generation",
    supportedTasks: ["sequence-generation", "embedding", "analysis"],
    enabled: false,
    agentEnabled: false,
    acceptsSequenceData: true,
    requiresUserConfirmation: true,
    cacheTtlMs: 7 * DAY_MS,
    licenseNotes: "Use only with a reviewed Carbon endpoint or locally installed Carbon weights and accepted Hugging Face/model terms.",
    citationNotes: "Cite Carbon, the HuggingFaceBio/Carbon-3B checkpoint, and the adapter wrapper version used.",
    privacyNotes: "The bundled Carbon wrapper calls a configured OpenAI-compatible endpoint; confirm endpoint trust before sending sequence data.",
    hostAllowlist: ["huggingface.co", "hf.space", "endpoints.huggingface.cloud", "router.huggingface.co", "api-inference.huggingface.co", "127.0.0.1", "localhost"],
  },
  {
    id: "carbon-8b",
    label: "Carbon 8B",
    description: "Endpoint-backed Carbon-family genomic foundation-model adapter for DNA/RNA sequence generation and scoring.",
    adapter: "external",
    moduleRecipeId: "carbon-8b-sequence-model",
    model: "HuggingFaceBio/Carbon-8B",
    defaultTask: "sequence-generation",
    supportedTasks: ["sequence-generation", "embedding", "analysis"],
    enabled: false,
    agentEnabled: false,
    acceptsSequenceData: true,
    requiresUserConfirmation: true,
    cacheTtlMs: 7 * DAY_MS,
    licenseNotes: "Use only with a reviewed Carbon endpoint or locally installed Carbon weights and accepted Hugging Face/model terms.",
    citationNotes: "Cite Carbon, the HuggingFaceBio/Carbon-8B checkpoint, and the adapter wrapper version used.",
    privacyNotes: "The bundled Carbon wrapper calls a configured OpenAI-compatible endpoint; confirm endpoint trust before sending sequence data.",
    hostAllowlist: ["huggingface.co", "hf.space", "endpoints.huggingface.cloud", "router.huggingface.co", "api-inference.huggingface.co", "127.0.0.1", "localhost"],
  },
  {
    id: "esm-c",
    label: "ESM-C",
    description: "Endpoint-backed ESM Cambrian protein language-model adapter for embeddings, completion, masked-token repair, and sequence analysis.",
    adapter: "external",
    moduleRecipeId: "esm-c-protein-model",
    model: "esmc",
    defaultTask: "embedding",
    supportedTasks: ["embedding", "sequence-generation", "analysis"],
    enabled: false,
    agentEnabled: false,
    acceptsSequenceData: true,
    requiresUserConfirmation: true,
    cacheTtlMs: 7 * DAY_MS,
    licenseNotes: "Use only with locally installed ESM-C weights, Hugging Face access, or an explicitly reviewed provider wrapper.",
    citationNotes: "Cite ESM-C / ESM Cambrian, the checkpoint or provider model id, and the wrapper version used for the run.",
    privacyNotes: "The bundled ESM-C wrapper calls Biohub by default; confirm endpoint trust before sending protein or coding-context sequence data.",
    hostAllowlist: ["biohub.ai"],
  },
  {
    id: "esm3",
    label: "ESM3",
    description: "Endpoint-backed protein language-model adapter for embeddings, generation, and analysis.",
    adapter: "external",
    moduleRecipeId: "esm3-protein-model",
    model: "esm3",
    defaultTask: "embedding",
    supportedTasks: ["embedding", "sequence-generation", "analysis"],
    enabled: false,
    agentEnabled: false,
    acceptsSequenceData: true,
    requiresUserConfirmation: true,
    cacheTtlMs: 7 * DAY_MS,
    licenseNotes: "Use only with locally installed ESM3 weights or an explicitly configured provider license.",
    citationNotes: "Cite ESM3 and the checkpoint/version used.",
    privacyNotes: "The bundled ESM3 wrapper calls Biohub by default; confirm endpoint trust before sending protein or coding-context sequence data.",
    hostAllowlist: ["biohub.ai"],
  },
  {
    id: "local-llm-generic",
    label: "Local LLM Generic",
    description: "Generic local language-model adapter for text-only MolBio assistance.",
    adapter: "generic",
    model: "local-llm-generic",
    defaultTask: "chat",
    supportedTasks: ["chat", "analysis", "generic"],
    enabled: false,
    agentEnabled: false,
    acceptsSequenceData: false,
    requiresUserConfirmation: false,
    cacheTtlMs: DAY_MS,
    licenseNotes: "Model and output terms depend on the local runtime configured by the user.",
    citationNotes: "Record the local model name, version, and prompt template for reproducibility.",
    privacyNotes: "This generic adapter is marked text-only; do not route unpublished sequence data through it by default.",
    hostAllowlist: ["127.0.0.1", "localhost"],
  },
];

export function listModelHubEntries(overrides?: readonly ModelHubEntryOverride[]): ModelHubEntry[] {
  return MODEL_HUB.map((entry) => applyOverride(entry, overrides));
}

export function probeModelHubEntry(input: ProbeModelHubEntryInput | ModelHubId | string): ProbeModelHubEntryResult {
  const id = typeof input === "string" ? input : input.id;
  const entry = getModelHubEntry(id, typeof input === "string" ? undefined : [input]);
  if (!entry) return { ok: false, status: "unknown", warnings: [`Unknown model hub entry: ${String(id)}`] };
  if (!entry.enabled) return { ok: false, status: "disabled", entry, warnings: [`${entry.id} is disabled.`] };
  if (!entry.agentEnabled) return { ok: false, status: "not-agent-enabled", entry, warnings: [`${entry.id} is not enabled for agent use.`] };
  if (entry.requiresUserConfirmation && (typeof input === "string" || input.userConfirmed !== true)) {
    return { ok: false, status: "needs-confirmation", entry, warnings: [`${entry.id} requires user confirmation.`] };
  }
  return { ok: true, status: "ready", entry, warnings: [] };
}

export function planModelRun(input: PlanModelRunInput): ModelRunPlan {
  if (!input || typeof input !== "object") throw new Error("model run plan input is required");
  const entry = getModelHubEntry(input.modelId, input.overrides);
  const task = clean(input.task) || entry?.defaultTask || "generic";
  const userConfirmed = input.userConfirmed === true;
  const inputIds = stringList(input.inputIds);
  const outputArtifacts = stringList(input.outputArtifacts);
  const parameters = input.parameters && typeof input.parameters === "object" ? { ...input.parameters } : {};
  const includesSequenceData = input.includesSequenceData === true;
  const warnings: string[] = [];

  if (!entry) {
    return {
      ok: false,
      canRun: false,
      reason: "unknown-model",
      provider: "model-hub",
      model: clean(input.modelId),
      adapter: "generic",
      task,
      status: "disabled",
      inputIds,
      outputArtifacts,
      parameters,
      acceptsSequenceData: false,
      requiresUserConfirmation: false,
      userConfirmed,
      cacheTtlMs: 0,
      hostAllowlist: [],
      warnings: [`Unknown model hub entry: ${String(input.modelId)}`],
    };
  }

  if (!entry.supportedTasks.includes(task as ModelHubTaskKind)) {
    warnings.push(`Task "${task}" is not declared for ${entry.id}.`);
  }
  if (includesSequenceData && !entry.acceptsSequenceData) {
    warnings.push(`${entry.id} is not marked as accepting sequence data.`);
  }

  const requiresUserConfirmation = entry.requiresUserConfirmation || (includesSequenceData && entry.adapter !== "local" && entry.adapter !== "generic");
  const reason = !entry.enabled
    ? "disabled"
    : !entry.agentEnabled
      ? "not-agent-enabled"
      : requiresUserConfirmation && !userConfirmed
        ? "needs-confirmation"
        : undefined;
  if (reason === "disabled") warnings.push(`${entry.id} is disabled.`);
  if (reason === "not-agent-enabled") warnings.push(`${entry.id} is not enabled for agent use.`);
  if (reason === "needs-confirmation") warnings.push(`${entry.id} requires user confirmation.`);

  return {
    ok: reason == null && warnings.every((warning) => warning.includes("not declared")),
    canRun: reason == null,
    reason,
    entry,
    provider: "model-hub",
    model: entry.model,
    adapter: entry.adapter,
    task,
    status: reason == null ? "planned" : reason === "needs-confirmation" ? "review" : "disabled",
    inputIds,
    outputArtifacts,
    parameters,
    acceptsSequenceData: entry.acceptsSequenceData,
    requiresUserConfirmation,
    userConfirmed,
    cacheTtlMs: entry.cacheTtlMs,
    hostAllowlist: [...entry.hostAllowlist],
    warnings,
  };
}

function getModelHubEntry(id: ModelHubId | string, overrides?: readonly ModelHubEntryOverride[]): ModelHubEntry | undefined {
  const cleanId = clean(id).toLowerCase();
  const entry = MODEL_HUB.find((candidate) => candidate.id === cleanId);
  return entry ? applyOverride(entry, overrides) : undefined;
}

function applyOverride(entry: ModelHubEntry, overrides?: readonly ModelHubEntryOverride[]): ModelHubEntry {
  const override = overrides?.find((candidate) => clean(candidate.id).toLowerCase() === entry.id);
  return {
    ...entry,
    enabled: override?.enabled ?? entry.enabled,
    agentEnabled: override?.agentEnabled ?? entry.agentEnabled,
    version: clean(override?.version) || entry.version,
    cacheTtlMs: finite(override?.cacheTtlMs) ?? entry.cacheTtlMs,
    hostAllowlist: override?.hostAllowlist ? stringList(override.hostAllowlist) : [...entry.hostAllowlist],
    supportedTasks: [...entry.supportedTasks],
  };
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.map((item) => clean(item)).filter(Boolean))] : [];
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}
