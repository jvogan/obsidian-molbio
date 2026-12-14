/**
 * eln-connector-plans.ts - Dry-run ELN/LIMS connector planning.
 *
 * These helpers do not perform network calls. They give agents and UI flows a
 * reviewable plan for handing MolBio objects to external systems such as
 * eLabFTW, openBIS, protocols.io, Notion, or RSpace.
 */

import type { NotebookExportProfilePlan } from "./notebook-export-profiles";
import type { ResearchObject } from "./notebook-research";

export type ElnConnectorProvider = "elabftw" | "openbis" | "protocols.io" | "notion" | "rspace";
export type ElnConnectorMode = "export" | "import" | "sync";
export type ElnConnectorActionKind =
  | "create-experiment"
  | "create-database-item"
  | "create-sample"
  | "create-dataset"
  | "attach-file"
  | "link-protocol-version"
  | "record-run"
  | "upsert-page"
  | "stage-import"
  | "write-audit-event";

export interface ElnConnectorDryRunInput {
  provider: ElnConnectorProvider;
  mode?: ElnConnectorMode;
  objects?: ResearchObject[];
  exportProfilePlan?: NotebookExportProfilePlan;
  remoteBaseUrl?: string;
  actor?: string;
  requestedAt?: string;
}

export interface ElnConnectorDryRunAction {
  kind: ElnConnectorActionKind;
  target: string;
  localId?: string;
  remoteHint?: string;
  payload: Record<string, unknown>;
  risk: "read-only" | "external-write" | "local-write";
}

export interface ElnConnectorDryRunPlan {
  provider: ElnConnectorProvider;
  mode: ElnConnectorMode;
  dryRun: true;
  actor: string;
  requestedAt: string;
  actionCount: number;
  actions: ElnConnectorDryRunAction[];
  warnings: string[];
}

export function buildElnConnectorDryRun(input: ElnConnectorDryRunInput): ElnConnectorDryRunPlan {
  if (!input || typeof input !== "object") throw new Error("connector dry-run input is required");
  const provider = normalizeProvider(input.provider);
  const mode = normalizeMode(input.mode);
  const actor = clean(input.actor) || "local-workshop";
  const requestedAt = normalizeDate(input.requestedAt) ?? new Date().toISOString();
  const objects = Array.isArray(input.objects) ? input.objects : [];
  const actions: ElnConnectorDryRunAction[] = [];
  const warnings: string[] = [];

  for (const object of objects) actions.push(...actionsForObject(provider, mode, object, input.remoteBaseUrl));
  if (input.exportProfilePlan) actions.push(...actionsForExportProfiles(provider, input.exportProfilePlan, input.remoteBaseUrl));
  actions.push({
    kind: "write-audit-event",
    target: ".molbio/audit.jsonl",
    payload: {
      action: `${provider}.${mode}`,
      actor,
      requestedAt,
      objects: objects.map((object) => object.id ?? object.title),
      profileEntries: input.exportProfilePlan?.entries.map((entry) => entry.path) ?? [],
    },
    risk: "local-write",
  });

  if (!input.remoteBaseUrl && provider !== "protocols.io") warnings.push(`${provider} plan has no remoteBaseUrl; actions include only remote hints.`);
  if (provider === "protocols.io" && mode !== "import" && objects.some((object) => object.kind !== "protocol")) {
    warnings.push("protocols.io plans only create protocol links/run-record hints; non-protocol objects remain local attachments.");
  }
  if (actions.length === 1) warnings.push("No objects or export profiles were supplied; only the audit action was planned.");

  return {
    provider,
    mode,
    dryRun: true,
    actor,
    requestedAt,
    actionCount: actions.length,
    actions,
    warnings: [...new Set(warnings)].sort(),
  };
}

function actionsForObject(provider: ElnConnectorProvider, mode: ElnConnectorMode, object: ResearchObject, remoteBaseUrl: string | undefined): ElnConnectorDryRunAction[] {
  const target = object.id ?? object.title;
  const remoteHint = remoteTarget(provider, remoteBaseUrl, object);
  if (mode === "import") {
    return [{
      kind: "stage-import",
      target,
      localId: object.id,
      remoteHint,
      payload: { kind: object.kind, title: object.title, source: object.source, doi: object.doi },
      risk: "local-write",
    }];
  }

  if (provider === "openbis") {
    const kind = object.kind === "dataset" || object.kind === "result" ? "create-dataset" : object.kind === "sample" || object.kind === "material" ? "create-sample" : "create-experiment";
    return [{
      kind,
      target,
      localId: object.id,
      remoteHint,
      payload: { type: openBisType(object.kind), title: object.title, identifiers: object.identifiers ?? [] },
      risk: "external-write",
    }];
  }

  if (provider === "protocols.io") {
    return [{
      kind: object.kind === "protocol" ? "link-protocol-version" : "record-run",
      target,
      localId: object.id,
      remoteHint: object.source || object.doi || remoteHint,
      payload: { title: object.title, doi: object.doi, versionUri: object.metadata?.["protocol-version-uri"] },
      risk: "external-write",
    }];
  }

  if (provider === "notion") {
    return [{
      kind: "upsert-page",
      target,
      localId: object.id,
      remoteHint,
      payload: { title: object.title, kind: object.kind, status: object.status, links: object.links ?? [] },
      risk: "external-write",
    }];
  }

  const kind = object.kind === "experiment" || object.kind === "result" ? "create-experiment" : "create-database-item";
  return [{
    kind,
    target,
    localId: object.id,
    remoteHint,
    payload: { category: object.kind, title: object.title, tags: object.tags ?? [], metadata: object.metadata ?? {} },
    risk: "external-write",
  }];
}

function actionsForExportProfiles(provider: ElnConnectorProvider, plan: NotebookExportProfilePlan, remoteBaseUrl: string | undefined): ElnConnectorDryRunAction[] {
  return plan.entries.map((entry) => ({
    kind: "attach-file" as const,
    target: entry.path,
    remoteHint: remoteBaseUrl ? `${remoteBaseUrl.replace(/\/+$/g, "")}/attachments` : provider,
    payload: {
      profile: entry.profile,
      mediaType: entry.mediaType,
      role: entry.role,
      description: entry.description,
    },
    risk: "external-write" as const,
  }));
}

function normalizeProvider(value: unknown): ElnConnectorProvider {
  const provider = clean(value);
  if (provider === "elabftw" || provider === "openbis" || provider === "protocols.io" || provider === "notion" || provider === "rspace") return provider;
  throw new Error(`provider must be one of elabftw, openbis, protocols.io, notion, rspace`);
}

function normalizeMode(value: unknown): ElnConnectorMode {
  if (value === undefined) return "export";
  if (value === "export" || value === "import" || value === "sync") return value;
  throw new Error(`mode must be one of export, import, sync`);
}

function remoteTarget(provider: ElnConnectorProvider, remoteBaseUrl: string | undefined, object: ResearchObject): string {
  const base = remoteBaseUrl ? remoteBaseUrl.replace(/\/+$/g, "") : provider;
  const slug = (object.id ?? object.title).replace(/[^A-Za-z0-9._-]+/g, "-");
  return `${base}/${slug}`;
}

function openBisType(kind: string): string {
  if (kind === "sample" || kind === "material") return "SAMPLE";
  if (kind === "dataset" || kind === "result") return "DATA_SET";
  if (kind === "protocol") return "GENERAL_PROTOCOL";
  return "DEFAULT_EXPERIMENT";
}

function normalizeDate(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  if (!Number.isFinite(Date.parse(value))) throw new Error(`requestedAt is not a valid date/time: ${value}`);
  return new Date(value).toISOString();
}

function clean(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
