/**
 * model-run-ledger.ts - Reproducible model/AI job records.
 */

import { canonicalJson, sha256HexFromString } from "./molbio-audit-ledger";

export type ModelRunStatus = "planned" | "running" | "succeeded" | "failed" | "canceled" | "review";

export interface ModelRunRecordInput {
  id?: string;
  provider: string;
  model: string;
  modelVersion?: string;
  /** Adapter name, such as local, runpod, cloud or notion-worker. */
  adapter?: string;
  status?: string;
  createdAt?: string;
  completedAt?: string;
  actor?: string;
  inputIds?: readonly string[];
  outputArtifacts?: readonly string[];
  parameters?: Record<string, unknown>;
  inputs?: unknown;
  outputs?: unknown;
  costUsd?: number;
  durationMs?: number;
  warnings?: readonly string[];
}

export interface ModelRunRecord {
  kind: "model-run";
  id: string;
  provider: string;
  model: string;
  modelVersion?: string;
  adapter: string;
  status: ModelRunStatus;
  createdAt: string;
  completedAt?: string;
  actor?: string;
  inputIds: string[];
  outputArtifacts: string[];
  parametersHash?: string;
  inputsHash?: string;
  outputsHash?: string;
  reproducibilityHash: string;
  costUsd?: number;
  durationMs?: number;
  warnings: string[];
  frontmatter: Record<string, unknown>;
}

export function buildModelRunRecord(input: ModelRunRecordInput): ModelRunRecord {
  if (!input || typeof input !== "object") throw new Error("model run input is required");
  const provider = clean(input.provider);
  const model = clean(input.model);
  if (!provider) throw new Error("provider is required");
  if (!model) throw new Error("model is required");
  const createdAt = normalizeIso(input.createdAt) ?? new Date().toISOString();
  const completedAt = normalizeIso(input.completedAt);
  const parametersHash = input.parameters === undefined ? undefined : sha256HexFromString(canonicalJson(input.parameters));
  const inputsHash = input.inputs === undefined ? undefined : sha256HexFromString(canonicalJson(input.inputs));
  const outputsHash = input.outputs === undefined ? undefined : sha256HexFromString(canonicalJson(input.outputs));
  const inputIds = stringList(input.inputIds);
  const outputArtifacts = stringList(input.outputArtifacts);
  const stable = {
    provider,
    model,
    modelVersion: clean(input.modelVersion),
    adapter: clean(input.adapter) || "local",
    inputIds,
    outputArtifacts,
    parametersHash,
    inputsHash,
    outputsHash,
  };
  const id = clean(input.id) || `model-run-${sha256HexFromString(canonicalJson({ ...stable, createdAt })).slice(0, 16)}`;
  const status = normalizeStatus(input.status);
  const record: ModelRunRecord = {
    kind: "model-run",
    id,
    provider,
    model,
    modelVersion: clean(input.modelVersion) || undefined,
    adapter: clean(input.adapter) || "local",
    status,
    createdAt,
    completedAt,
    actor: clean(input.actor) || undefined,
    inputIds,
    outputArtifacts,
    parametersHash,
    inputsHash,
    outputsHash,
    reproducibilityHash: sha256HexFromString(canonicalJson(stable)),
    costUsd: finite(input.costUsd),
    durationMs: finite(input.durationMs),
    warnings: stringList(input.warnings),
    frontmatter: {},
  };
  record.frontmatter = {
    "molbio-kind": "model-run",
    "molbio-model-provider": record.provider,
    "molbio-model": record.model,
    "molbio-model-version": record.modelVersion,
    "molbio-model-adapter": record.adapter,
    "molbio-model-status": record.status,
    "molbio-model-run-id": record.id,
    "molbio-model-run-hash": record.reproducibilityHash,
    "molbio-model-output-artifacts": record.outputArtifacts,
    "molbio-review-badges": record.status === "review" || record.status === "failed" ? ["model-run-review"] : [],
  };
  return record;
}

function normalizeStatus(value: unknown): ModelRunStatus {
  if (value === "planned" || value === "running" || value === "succeeded" || value === "failed" || value === "canceled" || value === "review") return value;
  return "planned";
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

function normalizeIso(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}
