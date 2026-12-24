/**
 * operation-registry.ts — Lightweight registry for pluggable bio operations.
 *
 * Operations registered here are automatically exposed via:
 *   - GET /operations — lists all registered operations
 *   - POST /operations/:name — executes a registered operation
 *   - MCP tools: molbio_list_operations, molbio_run_operation
 *
 * Existing hand-wired endpoints and MCP tools are unaffected. New operations can use this registry to avoid
 * touching http-bridge.ts and molbio-mcp.js manually.
 */

// Keep the extension explicit because this dependency is also loaded by the
// Node strip-types integrity suite without an esbuild resolution layer.
// @ts-expect-error TS5097 -- test-runtime-compatible explicit TypeScript path.
import { VAULT_PATH_LOCK_TARGET } from "./vault-write-lock.ts";
// @ts-expect-error TS5097 -- test-runtime-compatible explicit TypeScript path.
import { assertNotAgentLedgerPath, OperationRefusalError } from "./operation-refusal.ts";
// @ts-expect-error TS5097 -- test-runtime-compatible explicit TypeScript path.
import { computeVaultBinaryRevision, computeVaultRevision } from "./vault-revision.ts";
// @ts-expect-error TS5097 -- test-runtime-compatible explicit TypeScript path.
import { safeErrorMessage } from "./util/safe-error.ts";
// @ts-expect-error TS5097 -- test-runtime-compatible explicit TypeScript path.
import { CreatedOutputPartialCommitError } from "./vault-created-output.ts";

import type { ResultSourceRevision } from "./result-source-revision";

export interface BioOperation<TInput = unknown, TResult = unknown> {
  /** Unique operation name (kebab-case, e.g. "count-features"). */
  name: string;
  /** Human-readable description shown in /operations and MCP tool listing. */
  description: string;
  /** HTTP method for the auto-generated endpoint. */
  httpMethod: "GET" | "POST";
  /** Whether this operation mutates vault data (triggers write-gate). */
  requiresWrites: boolean;
  /**
   * Whether this write operation explicitly implements a preview branch.
   * `previewable` means `write:false`; `dry-run-previewable` means
   * `dryRun:true`. Omitted / "always" means arbitrary preview-looking fields
   * do not alter the bridge gate. This is intentionally opt-in so an operation
   * that merely accepts unknown JSON cannot bypass write policy.
   */
  writeIntentPolicy?: OperationWriteIntentPolicy;
  /**
   * Compare-and-swap contract for the operation's input state.
   *
   * Operations are deliberately not assumed to share one source note.  A
   * `source` policy names the input field(s) that identify the one note whose
   * full-note revision is guarded by the transport If-Match value.  An
   * omitted policy means that If-Match is unsupported and must be rejected by
   * the bridge rather than silently ignored.
   */
  revisionPolicy?: OperationRevisionPolicy;
  /** Whether If-Match may guard an existing generated output. */
  outputRevisionPolicy?: OperationOutputRevisionPolicy;
  /**
   * JSON Schema for the input payload. Used for validation and for
   * generating MCP tool inputSchema.
   */
  inputSchema: Record<string, unknown>;
  /**
   * Optional node cap for `validateOperationInput` when an operation accepts
   * large batch payloads (defaults to `OPERATION_VALIDATION_MAX_NODES`).
   */
  validationMaxNodes?: number;
  /**
   * Execute the operation. Receives the parsed request body (for POST)
   * or query params (for GET). The `app` parameter provides vault access.
   * `context` is supplied by structured callers such as the HTTP bridge so
   * provenance can attribute the run without changing native operation
   * payloads. Existing two-argument operation implementations remain valid.
   */
  execute: (
    input: TInput,
    app: unknown,
    context?: OperationExecutionContext,
  ) => TResult | Promise<TResult>;
}

export type OperationRevisionPolicy =
  | { mode: "none" }
  | { mode: "source"; sourcePathKeys: readonly string[] };

/** Metadata for operations whose primary CAS target is a generated output. */
export interface OperationOutputRevisionPolicy {
  mode: "output";
  outputPathKeys?: readonly string[];
}

export interface OperationRevisionTarget {
  path: string;
  name?: string;
  id?: string;
}

/** Raised when an explicit overwrite has no strong target CAS token. */
export class OperationRevisionRequiredError extends Error {
  readonly code = "REVISION_REQUIRED" as const;
  readonly target: OperationRevisionTarget;

  constructor(target: OperationRevisionTarget) {
    super(
      `An expected sha256 revision is required before overwriting ${target.path}. ` +
      "Read the target first, then retry with its revision.",
    );
    this.name = "OperationRevisionRequiredError";
    this.target = target;
  }
}

/** Raised when the target changed after the caller read its revision. */
export class OperationRevisionConflictError extends Error {
  readonly code = "REVISION_CONFLICT" as const;
  readonly target: OperationRevisionTarget;
  readonly expectedRevision: string;
  readonly currentRevision: string | null;
  /** Outputs committed earlier in a non-transactional multi-file batch. */
  readonly completedOutputs: OperationRevisionTarget[];

  constructor(
    target: OperationRevisionTarget,
    expectedRevision: string,
    currentRevision: string | null,
    completedOutputs: OperationRevisionTarget[] = [],
  ) {
    super(
      `The output ${target.path} changed since the supplied revision; ` +
      "re-read it and retry the overwrite.",
    );
    this.name = "OperationRevisionConflictError";
    this.target = target;
    this.expectedRevision = expectedRevision;
    this.currentRevision = currentRevision;
    this.completedOutputs = completedOutputs;
  }
}

export function isOperationRevisionError(
  value: unknown,
): value is OperationRevisionRequiredError | OperationRevisionConflictError {
  return value instanceof OperationRevisionRequiredError
    || value instanceof OperationRevisionConflictError;
}

/** "preview-default" writes only on an explicit `write: true`; bridge callers preview otherwise. */
export type OperationWriteIntentPolicy = "always" | "previewable" | "preview-default" | "dry-run-previewable";
export type OperationWriteIntent = "write" | "preview";

export class OperationPreviewWriteError extends Error {
  readonly code = "OP_PREVIEW_WRITE_BLOCKED";
  readonly mutation: string;

  constructor(mutation: string) {
    super(`Preview operation attempted the forbidden mutation ${mutation}.`);
    this.name = "OperationPreviewWriteError";
    this.mutation = mutation;
  }
}

export interface OperationExecutionContext {
  actor?: string;
  contextPath?: string;
  requestId?: string;
  /** Aborted when the HTTP/MCP client disconnects before the operation settles. */
  signal?: AbortSignal;
  /** Internal vault for compensating a journaled inventory write after disconnect. */
  inventoryRollbackVault?: () => unknown;
  /** Strong full-note CAS value supplied by the HTTP transport. */
  expectedRevision?: string;
  /** Effective intent after interpreting the operation's declared branch. */
  writeIntent?: OperationWriteIntent;
  /**
   * Called immediately before a registered operation writes through the
   * guarded app context.  The bridge uses this to re-read a source note and
   * enforce the operation's CAS policy without coupling operations to HTTP.
   */
  beforeWrite?: () => void | Promise<void>;
  /** Validated destination and bytes, persisted by the transport before mutation. */
  prepareMutation?: (plan: { method: string; path: string; source?: string; next?: string; revision?: string; parents?: Array<{ path: string; revision: string }> }) => Promise<void>;
  /** Transport Activity hook; Golden Gate calls this inside its output lease. */
  afterCloningProductWrite?: (saved: {
    file: unknown; product: unknown; parentTargets: Record<string, unknown>[];
    sourceRevisions: readonly ResultSourceRevision[];
    expectedOutput?: { path: string; source: string };
  }) => Promise<void>;
  /**
   * Transport callback carrying the only authoritative evidence that a
   * guarded write actually resolved.  Request classification alone is not
   * proof of mutation: validation and preview branches can complete without
   * touching the vault.
   */
  reportMutationState?: (state: OperationMutationReport) => void;
  /**
   * Internal transactional hook: call only after every guarded write has been
   * durably compensated and no operation-owned output remains. This restores
   * retry-safe failure semantics instead of misreporting a rolled-back batch
   * as committed merely because an intermediate write resolved.
   */
  confirmRollbackComplete?: () => void;
}

export interface OperationMutationReport {
  didMutate: boolean;
  clientDisconnectedAfterCommit: boolean;
  targets?: OperationMutationTarget[];
  /** Revisions of existing text files just before the operation first wrote them. */
  parents?: Array<{ path: string; revision: string }>;
}

export interface OperationMutationTarget {
  path: string;
  revision?: string;
}

/**
 * A guarded write crossed its durable boundary, then result construction or
 * other post-processing failed. Transports must return a non-retryable commit
 * receipt instead of a generic 500 that invites a duplicate mutation.
 */
export class OperationCommittedWithPostprocessingError extends Error {
  readonly code = "OPERATION_COMMITTED_WITH_POSTPROCESSING_ERROR" as const;
  readonly targets: OperationMutationTarget[];
  readonly postprocessingError: string;

  constructor(operationName: string, error: unknown, targets: OperationMutationTarget[]) {
    const postprocessingError = safeErrorMessage(error);
    super(`Operation ${operationName} committed, but post-processing failed: ${postprocessingError}`);
    this.name = "OperationCommittedWithPostprocessingError";
    this.targets = targets;
    this.postprocessingError = postprocessingError;
  }
}

export interface NativeWorkflowOperationManifestEntry {
  operationName: string;
  mcpToolName: string;
  httpPath: string;
}

export const NATIVE_WORKFLOW_OPERATION_NAMES = [
  "notebook_relationship_canvas",
  "lineage_canvas",
  "bases_create_or_update",
  "artifact_register",
  "operation_report_create",
  "export_package_materialize",
  "ppi_network",
  "go_dag_slice",
  "taxonomy_tree",
  "construct_deps_graph",
  "similarity_graph",
  "codon_cluster_build",
  "restriction_heatmap_build",
  "provenance_timeline_build",
  "feature_inventory_build",
  "notebook_connections_build",
  "connections_center_build",
  "graph_neighbors",
  "shortest_path",
  "context_pack",
  "find_conflicts",
  "inventory_index_build",
  "inventory_item_register",
  "inventory_item_update",
  "inventory_item_lookup",
  "inventory_plasmid_links_build",
  "inventory_drift_report_build",
  "inventory_bulk_import",
  "inventory_bulk_import_dry_run",
  "schema_registry_list",
  "schema_projection_build",
  "schema_repair_report",
  "audit_event_build",
  "audit_ledger_append_plan",
  "inventory_transaction_build",
  "protocol_run_record_build",
  "notebook_cell_build",
  "notebook_export_profile_plan",
  "eln_connector_dry_run",
  "graph_repair_plan",
  "excalidraw_emit_plasmid",
  "excalidraw_emit_graph",
  "excalidraw_emit_connections",
  "excalidraw_emit_inventory",
  "sankey_operations_build",
  "canvas_strategy_emit",
  "graph_rag_lite",
  "golden_gate_catalog",
  "golden_gate_validate",
  "golden_gate_assemble",
  "golden_gate_plan_overview",
  "golden_gate_create_construct",
  "golden_gate_design",
  "golden_gate_domesticate",
  "golden_gate_splitset",
  "inventory_query",
  "inventory_properties_discover",
  "inventory_views_list",
  "inventory_view_save",
  "inventory_view_delete",
] as const;

export type NativeWorkflowOperationName = typeof NATIVE_WORKFLOW_OPERATION_NAMES[number];

export const NATIVE_WORKFLOW_OPERATION_MANIFEST: readonly NativeWorkflowOperationManifestEntry[] =
  NATIVE_WORKFLOW_OPERATION_NAMES.map((operationName) => ({
    operationName,
    mcpToolName: `molbio_${operationName}`,
    httpPath: `/operations/${operationName}`,
  }));

// ────────────────────────────────────────────────────────────────────────────
// Operation success hook
// ────────────────────────────────────────────────────────────────────────────

/**
 * Structured event emitted whenever a registered operation's `execute()`
 * settles. Plugins (and tests) consume these via the legacy
 * {@link setOperationSuccessHook} or independent listeners; the timeline engine accepts the same
 * shape directly via `BuildProvenanceTimelineInput.operationFeed`.
 */
export interface OperationSuccessEvent {
  operationName: string;
  /** Milliseconds since epoch. */
  timestamp: number;
  /** Omitted on legacy entries; new entries explicitly record success/failure. */
  status?: "success" | "failure";
  /** Optional caller-provided context (which note triggered, who the actor was). */
  contextPath?: string;
  actor?: string;
  requestId?: string;
  /** Brief description for the timeline ("Computed similarity graph", "Built construct deps", etc.). */
  summary?: string;
  /** Optional artifacts produced (output paths). */
  artifacts?: string[];
  /** Sanitized failure message. Present only when status is "failure". */
  error?: string;
  /** Structured domain failure when an operation exposes one (for example,
   * an export planner root/privacy failure). */
  failure?: Record<string, unknown>;
  /** Static operation capability (legacy field; equivalent to `canWrite`). */
  requiresWrites?: boolean;
  /** Whether the registered operation is capable of writing at all. */
  canWrite?: boolean;
  /** Effective intent for this invocation after interpreting its payload. */
  writeIntent?: OperationWriteIntent;
  /** True only after a guarded vault/adapter/file-manager write resolves. */
  didMutate?: boolean;
  /** A committed write remains a success even if its client disconnected. */
  clientDisconnectedAfterCommit?: boolean;
}

export type OperationSuccessHook = (event: OperationSuccessEvent) => void;

let successHook: OperationSuccessHook | null = null;
const successListeners = new Set<OperationSuccessHook>();

/**
 * Install (or remove with `null`) the provenance hook that fires after every
 * registered-operation execute. Hot-reload safe — main.ts wires
 * the hook in `onload()` and resets it on `onunload()`. Test rigs that omit
 * a hook silently exercise operations as before.
 */
export function setOperationSuccessHook(hook: OperationSuccessHook | null): void {
  successHook = hook;
}

export function getOperationSuccessHook(): OperationSuccessHook | null {
  return successHook;
}

/** Subscribe independently of the legacy provenance hook. */
export function addOperationSuccessListener(listener: OperationSuccessHook): () => void {
  successListeners.add(listener);
  return () => { successListeners.delete(listener); };
}

/**
 * Hook-aware wrapper used internally by the registration step so that every
 * registered operation auto-emits an `OperationSuccessEvent` after execution.
 * Errors in listeners are caught and ignored —
 * we never want a misbehaving consumer to break the operation pipeline.
 *
 * Each native operation supplies a `summarize()` callback that converts the
 * (input, result) pair into a short human-readable string. The summarizer
 * runs inside its own try/catch for the same reason.
 */
export interface SummarizeContext<TInput, TResult> {
  input: TInput;
  result: TResult;
}

export interface RegisterableOperation<TInput, TResult> extends BioOperation<TInput, TResult> {
  /** Optional human-readable summary builder used to populate the success event. */
  summarize?: (ctx: SummarizeContext<TInput, TResult>) => string | undefined;
}

const registry = new Map<string, BioOperation>();
const builtInOperationNames = new Set<string>();
let builtInsSealed = false;
let inventoryRecoveryGate: (() => Promise<void>) | null = null;

/** Keep bridge and public API inventory writes behind startup replay. */
export function setInventoryOperationRecoveryGate(gate: (() => Promise<void>) | null): void {
  inventoryRecoveryGate = gate;
}

/** Seal operations loaded by the native registration module before onload. */
export function markBuiltInOperationsLoaded(): void {
  if (builtInsSealed) return;
  for (const name of registry.keys()) builtInOperationNames.add(name);
  builtInsSealed = true;
}

export function getOperationRevisionPolicy(
  operation: Pick<BioOperation, "name" | "revisionPolicy">,
): OperationRevisionPolicy {
  return operation.revisionPolicy ?? { mode: "none" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Registered write operations may also expose a preview branch.  The bridge
 * must gate the effective intent, not the static `requiresWrites` declaration
 * (otherwise dry-run/write:false previews are blocked when writes are off).
 */
export function operationWriteIntent(
  operation: Pick<BioOperation, "writeIntentPolicy">,
  input: unknown,
): OperationWriteIntent {
  if (!isRecord(input)) return "write";
  // The current previewable operation contract is deliberately exact:
  // implementations opt out of materialization with `write: false`.
  // Treating an arbitrary `dryRun: true` property as equivalent is unsafe;
  // an operation that does not implement dry-run semantics would pass the
  // bridge gate and then perform its normal write path.
  if (operation.writeIntentPolicy === "previewable" && input.write === false) return "preview";
  if (operation.writeIntentPolicy === "preview-default") return input.write === true ? "write" : "preview";
  if (operation.writeIntentPolicy === "dry-run-previewable" && input.dryRun === true) return "preview";
  return "write";
}

export function operationRequiresWrites(
  operation: Pick<BioOperation, "requiresWrites" | "writeIntentPolicy">,
  input: unknown,
): boolean {
  if (!operation.requiresWrites) return false;
  if (
    operation.writeIntentPolicy !== "previewable"
    && operation.writeIntentPolicy !== "preview-default"
    && operation.writeIntentPolicy !== "dry-run-previewable"
  ) return true;
  return operationWriteIntent(operation, input) === "write";
}

const GUARDED_VAULT_WRITE_METHODS = new Set([
  "append",
  "copy",
  "create",
  "createBinary",
  "createFolder",
  "delete",
  "modify",
  "modifyBinary",
  "modifyBinaryIfRevision",
  "process",
  "rename",
  "renameIfRevision",
  "trash",
]);

const GUARDED_ADAPTER_WRITE_METHODS = new Set([
  "append",
  "copy",
  "mkdir",
  "process",
  "remove",
  "rename",
  "rmdir",
  "trashLocal",
  "trashSystem",
  "write",
  "writeBinary",
]);

const GUARDED_FILE_MANAGER_WRITE_METHODS = new Set([
  "processFrontMatter",
  "renameFile",
  "trashFile",
]);

interface OperationMutationGuard {
  beforeWrite?: () => void | Promise<void>;
  /** Runs before each write: refuses protected paths and records parent revisions. */
  inspect?: (method: string, args: unknown[]) => Promise<void>;
  prepare?: (method: string, args: unknown[]) => Promise<void>;
  blockWrites: boolean;
  /** Runs just before a forward write is handed to the vault. */
  attempt?: (method: string, args: unknown[]) => void;
  markMutation?: (label: string, method: string, args: unknown[], result: unknown) => void | Promise<void>;
}

interface OperationMutationState {
  didMutate: boolean;
  targets: OperationMutationTarget[];
  parents: Array<{ path: string; revision: string }>;
  targetByPath: Map<string, OperationMutationTarget>;
  parentPaths: Set<string>;
  reportedParentCount: number;
  /** Every path a forward write was handed to the vault for, even one that then
   *  failed: the write may have reached the disk, and a rollback must undo it. */
  forwardPaths: Set<string>;
  /** True once the operation returned or threw. */
  settled: boolean;
}

/** Where an inventory rollback sets aside a note its import created. */
const ROLLBACK_SET_ASIDE_FOLDER = "Inventory/.recovery";

/**
 * Hold a write through the rollback vault to what a rollback does, while its
 * operation runs: restore or set aside a note this run wrote, make the folder
 * set-aside notes go to, and remove an empty folder this run made. A rollback
 * also calls `process` on notes its import never reached and leaves them as
 * they are, so an unchanged result passes there.
 */
function limitToRollback(method: string, args: unknown[], state: OperationMutationState): void {
  const refuse = (what: string): never => {
    throw new Error(`The rollback vault only undoes its import's own writes; it refused ${what}.`);
  };
  if (state.settled) refuse(`${method} after the import finished`);
  const path = typeof args[0] === "string" ? args[0] : (args[0] as { path?: string } | null)?.path ?? "";
  const wrote = state.forwardPaths.has(path);
  if (method === "process" && typeof args[1] === "function") {
    if (wrote) return;
    const transform = args[1] as (current: string) => string;
    args[1] = (current: string) => {
      const next = transform(current);
      if (next !== current) refuse(`a change to ${path}`);
      return next;
    };
    return;
  }
  const destination = typeof args[1] === "string" ? args[1] : "";
  if (method === "renameIfRevision" && wrote && destination.startsWith(`${ROLLBACK_SET_ASIDE_FOLDER}/`)
    && !destination.split("/").includes("..")) return;
  if (method === "createFolder" && `${ROLLBACK_SET_ASIDE_FOLDER}/`.startsWith(`${path}/`)) return;
  if (method === "delete" && wrote && (args[0] as { children?: unknown[] }).children?.length === 0) return;
  refuse(`${method} of ${path}`);
}

function mutationPathFromCall(method: string, args: unknown[], result: unknown): string | undefined {
  const recordPath = (value: unknown): string | undefined => {
    if (!value || typeof value !== "object") return undefined;
    const path = (value as { path?: unknown }).path;
    return typeof path === "string" && path.trim() ? path.trim() : undefined;
  };
  const resultPath = recordPath(result);
  if (resultPath) return resultPath;
  if (method === "rename" || method === "renameIfRevision" || method === "renameFile" || method === "copy") {
    const destination = args[1];
    if (typeof destination === "string" && destination.trim()) return destination.trim();
  }
  for (const argument of args) {
    const path = recordPath(argument);
    if (path) return path;
    if (typeof argument === "string" && argument.trim() && !argument.includes("\n")) return argument.trim();
  }
  return undefined;
}

function assertOperationNotAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  const error = new Error("Operation cancelled because the requesting client disconnected.");
  error.name = "AbortError";
  throw error;
}

function guardedObject(
  target: object,
  label: string,
  mutationMethods: ReadonlySet<string>,
  guard: OperationMutationGuard,
  nested: ReadonlyMap<string, unknown> = new Map(),
): object {
  const wrappers = new Map<PropertyKey, unknown>();
  return new Proxy(target, {
    get(rawTarget, property) {
      if (property === VAULT_PATH_LOCK_TARGET) return rawTarget;
      if (nested.has(String(property))) return nested.get(String(property));
      const value = Reflect.get(rawTarget, property, rawTarget);
      if (typeof value !== "function") return value;
      const cached = wrappers.get(property);
      if (cached) return cached;
      const method = String(property);
      const wrapped = mutationMethods.has(method)
        ? async (...args: unknown[]) => {
          if (guard.blockWrites) {
            throw new OperationPreviewWriteError(`${label}.${method}`);
          }
          // Inspect first so the source check stays adjacent to the write.
          await guard.inspect?.(method, args);
          await guard.beforeWrite?.();
          if (guard.prepare) {
            await guard.prepare(method, args);
            // Persistence awaits storage; source-CAS and disconnect checks run again.
            await guard.beforeWrite?.();
          }
          // The ledger may have created its shared MolBio ancestor while the
          // operation was preparing that same folder. Keep folder creation idempotent.
          if (method === "createFolder" && args[0] === "MolBio" && guard.prepare
            && (rawTarget as { getAbstractFileByPath?: (path: string) => unknown }).getAbstractFileByPath?.("MolBio")) return;
          guard.attempt?.(method, args);
          const result = await Reflect.apply(value, rawTarget, args);
          // A successful guarded mutation is the transport-level
          // confirmation that this invocation actually changed (or asked
          // Obsidian to persist) vault state. Failed calls are deliberately
          // not marked, so a validation error before the first write cannot
          // create a durable failure-feed entry.
          // Conditional CAS capabilities report `false` when they observed
          // drift and deliberately performed no write. Treating that resolved
          // call as a commit would suppress the caller's retry-safe 409 behind
          // a false committed receipt.
          if ((method !== "modifyBinaryIfRevision" && method !== "renameIfRevision") || result === true) {
            await guard.markMutation?.(label, method, args, result);
          }
          return result;
        }
        : value.bind(rawTarget);
      wrappers.set(property, wrapped);
      return wrapped;
    },
  });
}

/**
 * Give an operation a shallow app/vault facade whose mutating vault methods
 * invoke the transport's source-CAS callback immediately before delegating.
 * This keeps the operation implementations HTTP-agnostic and, importantly,
 * makes a stale canvas fail before its output file is created.
 */
function appWithWriteGuard(
  app: unknown,
  context: OperationExecutionContext | undefined,
  mutationState: OperationMutationState,
  phase: "forward" | "inventory-rollback" = "forward",
): unknown {
  let readVault: { getAbstractFileByPath?: (path: string) => unknown; read?: (file: unknown) => Promise<string>; readBinary?: (file: unknown) => Promise<ArrayBuffer> } | undefined;
  // Revisions let the ledger name what each write replaced and produced, so a route can later replace its own output.
  const textRevision = async (path: string): Promise<string | undefined> => {
    const file = readVault?.getAbstractFileByPath?.(path) as { extension?: unknown } | null | undefined;
    if (!file || typeof file.extension !== "string" || !file.extension) return undefined;
    try {
      if (/^(?:md|canvas|base|json)$/.test(file.extension)) return readVault?.read ? computeVaultRevision(await readVault.read(file)) : undefined;
      return readVault?.readBinary ? computeVaultBinaryRevision(await readVault.readBinary(file)) : undefined;
    } catch { return undefined; }
  };
  const signal = phase === "inventory-rollback" ? undefined : context?.signal;
  const guard: OperationMutationGuard = {
    beforeWrite: context?.signal || context?.beforeWrite
      ? async () => {
        assertOperationNotAborted(signal);
        await context?.beforeWrite?.();
        assertOperationNotAborted(signal);
      }
      : undefined,
    blockWrites: context?.writeIntent === "preview",
    inspect: async (method, args) => {
      const paths = [args[0], ...(/^(?:rename|renameIfRevision|renameFile|copy)$/.test(method) ? [args[1]] : [])]
        .map((arg) => typeof arg === "string" ? arg : (arg as { path?: unknown } | null)?.path)
        .filter((path): path is string => typeof path === "string");
      for (const [index, path] of paths.entries()) {
        assertNotAgentLedgerPath(path, "Path", index === 0 && /^(?:createFolder|mkdir)$/.test(method) ? "create-folder" : "write");
      }
      if (phase === "inventory-rollback") limitToRollback(method, args, mutationState);
      // A file this operation already wrote is its own output, not a parent.
      const path = paths[0];
      if (path && !mutationState.parentPaths.has(path) && !mutationState.targetByPath.has(path)) {
        const revision = await textRevision(path);
        if (revision) {
          mutationState.parentPaths.add(path);
          mutationState.parents.push({ path, revision });
        }
      }
    },
    prepare: context?.prepareMutation ? async (method, args) => {
      const path = mutationPathFromCall(method, args, undefined);
      if (!path) return;
      const file = readVault?.getAbstractFileByPath?.(path);
      const source = file && readVault?.read && /^(?:process|modify|append)$/.test(method) ? await readVault.read(file) : undefined;
      let next: string | undefined;
      if (method === "process" && source !== undefined && typeof args[1] === "function") {
        next = args[1](source);
        args[1] = (current: string) => {
          if (current !== source) throw new OperationRefusalError(409, "REVISION_CONFLICT", "The note changed while its write was being recorded; read it and retry.");
          return next;
        };
      } else if (/^(?:create|modify|write)$/.test(method) && typeof args[1] === "string") next = args[1];
      else if (method === "append" && source !== undefined && typeof args[1] === "string") next = source + args[1];
      const bytes = /^(?:createBinary|modifyBinary|modifyBinaryIfRevision|writeBinary)$/.test(method) ? args[1] : undefined;
      const revision = bytes instanceof ArrayBuffer || bytes instanceof Uint8Array ? computeVaultBinaryRevision(bytes) : undefined;
      const newParents = mutationState.reportedParentCount < mutationState.parents.length
        ? mutationState.parents.slice(mutationState.reportedParentCount)
        : undefined;
      mutationState.reportedParentCount = mutationState.parents.length;
      await context.prepareMutation!({ method, path, source, next, revision, ...(newParents ? { parents: newParents } : {}) });
    } : undefined,
    attempt: phase === "forward" ? (method, args) => {
      const path = mutationPathFromCall(method, args, undefined);
      if (path) mutationState.forwardPaths.add(path);
    } : undefined,
    markMutation: async (_label, method, args, result) => {
      mutationState.didMutate = true;
      const path = mutationPathFromCall(method, args, result);
      if (!path) return;
      const revision = await textRevision(path);
      const target = mutationState.targetByPath.get(path);
      if (target) { if (revision) target.revision = revision; else delete target.revision; }
      else {
        const entry: OperationMutationTarget = { path, ...(revision ? { revision } : {}) };
        mutationState.targetByPath.set(path, entry);
        mutationState.targets.push(entry);
      }
    },
  };
  // Bridge executions always carry an explicit write intent. Keep the proxy
  // active for the normal write branch so successful mutations can be
  // observed for provenance; legacy direct UI calls without that field keep
  // the raw app object for compatibility.
  if ((!guard.beforeWrite && !guard.blockWrites && !context?.writeIntent)
    || app == null
    || typeof app !== "object") return app;
  const rawApp = app as Record<string, unknown>;
  const rawVault = rawApp.vault;
  if (rawVault == null || typeof rawVault !== "object") return app;
  readVault = rawVault;

  const rawAdapter = (rawVault as Record<string, unknown>)["adapter"];
  // A rollback writes through the vault only.
  const adapterGuard: OperationMutationGuard = phase === "forward" ? guard : {
    ...guard,
    inspect: async (method) => {
      throw new Error(`The rollback vault only undoes its import's own writes; it refused vault adapter ${method}.`);
    },
  };
  const guardedAdapter = rawAdapter && typeof rawAdapter === "object"
    ? guardedObject(rawAdapter, "vault adapter", GUARDED_ADAPTER_WRITE_METHODS, adapterGuard)
    : rawAdapter;
  const guardedVault = guardedObject(
    rawVault,
    "vault",
    GUARDED_VAULT_WRITE_METHODS,
    guard,
    new Map<string, unknown>([["adapter", guardedAdapter], [String(Symbol.for("molbio.atomic-text-write-guard")), {
      beforeWrite: async (file: { path: string }, source: string, next: string) => {
        if (guard.blockWrites) throw new OperationPreviewWriteError("vault.process");
        const change: unknown[] = [file, () => next];
        await guard.inspect?.("process", change);
        (change[1] as (current: string) => string)(source);
        await guard.beforeWrite?.();
        const newParents = mutationState.reportedParentCount < mutationState.parents.length
          ? mutationState.parents.slice(mutationState.reportedParentCount)
          : undefined;
        mutationState.reportedParentCount = mutationState.parents.length;
        await context?.prepareMutation?.({ method: "process", path: file.path, source, next, ...(newParents ? { parents: newParents } : {}) });
        await guard.beforeWrite?.();
        guard.attempt?.("process", [file]);
      },
      afterWrite: async (file: { path: string }, next: string) => {
        mutationState.didMutate = true;
        const target = mutationState.targetByPath.get(file.path);
        const revision = computeVaultRevision(next);
        if (target) target.revision = revision;
        else {
          const entry: OperationMutationTarget = { path: file.path, revision };
          mutationState.targetByPath.set(file.path, entry);
          mutationState.targets.push(entry);
        }
      },
    }]]),
  );
  const rawFileManager = rawApp.fileManager;
  const guardedFileManager = rawFileManager && typeof rawFileManager === "object"
    ? guardedObject(rawFileManager, "fileManager", GUARDED_FILE_MANAGER_WRITE_METHODS, guard)
    : rawFileManager;
  return guardedObject(
    rawApp,
    "app",
    new Set(),
    guard,
    new Map([
      ["vault", guardedVault],
      ["fileManager", guardedFileManager],
    ]),
  );
}

function artifactPathsFromValue(value: unknown, depth = 0): string[] {
  if (depth > 5 || value == null) return [];
  if (typeof value === "string") return [];
  if (Array.isArray(value)) {
    return value.flatMap((entry) => artifactPathsFromValue(entry, depth + 1));
  }
  if (typeof value !== "object") return [];

  const record = value as Record<string, unknown>;
  const found: string[] = [];
  for (const [key, entry] of Object.entries(record)) {
    const normalizedKey = key.toLowerCase();
    const isPathKey =
      normalizedKey === "path" ||
      normalizedKey.endsWith("path") ||
      normalizedKey === "artifacts" ||
      normalizedKey === "artifactpaths" ||
      normalizedKey === "writtenpaths";
    if (isPathKey && typeof entry === "string" && entry.trim()) {
      found.push(entry.trim());
      continue;
    }
    if (
      isPathKey &&
      Array.isArray(entry)
    ) {
      for (const item of entry) {
        if (typeof item === "string" && item.trim()) found.push(item.trim());
        else found.push(...artifactPathsFromValue(item, depth + 1));
      }
      continue;
    }
    if (
      normalizedKey === "materialized" ||
      normalizedKey === "outputs" ||
      normalizedKey === "result"
    ) {
      found.push(...artifactPathsFromValue(entry, depth + 1));
    }
  }
  return [...new Set(found)];
}

function failureArtifacts(error: unknown): string[] {
  const structured = artifactPathsFromValue(error);
  if (structured.length > 0) return structured;
  const message = error instanceof Error ? error.message : String(error);
  const written = message.match(/Written paths:\s*([^.]*)/i)?.[1];
  if (!written || written.trim().toLowerCase() === "none") return [];
  return written.split(",").map((path) => path.trim()).filter(Boolean);
}

function structuredFailure(error: unknown): Record<string, unknown> | undefined {
  if (!error || typeof error !== "object") return undefined;
  const failure = (error as { failure?: unknown }).failure;
  if (!failure || typeof failure !== "object" || Array.isArray(failure)) return undefined;
  return { ...(failure as Record<string, unknown>) };
}

function emitOperationEvent(event: OperationSuccessEvent): void {
  for (const hook of [successHook, ...successListeners]) {
    if (!hook) continue;
    try {
      hook(event);
    } catch {
      // Consumers must never alter operation behavior.
    }
  }
}

export interface OperationInputValidationIssue {
  path: string;
  message: string;
}

function schemaTypes(raw: unknown): string[] {
  if (typeof raw === "string") return [raw];
  if (Array.isArray(raw)) return raw.filter((value): value is string => typeof value === "string");
  return [];
}

function matchesSchemaType(value: unknown, type: string): boolean {
  if (type === "null") return value === null;
  if (type === "array") return Array.isArray(value);
  if (type === "object") return value != null && typeof value === "object" && !Array.isArray(value);
  // JSON Schema's `integer` is an exact mathematical integer. JavaScript
  // numbers above MAX_SAFE_INTEGER are only rounded approximations, so
  // accepting them here lets an apparently valid coordinate/count reach an
  // operation with a different value than the caller supplied. Reject those
  // unsafe integers at the shared boundary instead of relying on each
  // operation to remember the same check.
  if (type === "integer") return typeof value === "number" && Number.isSafeInteger(value);
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  return typeof value === type;
}

/**
 * Validate the practical JSON-Schema subset used by registered operations.
 * This intentionally stays dependency-free because the registry is bundled
 * into both Obsidian and test harnesses.
 *
 * The issue, node, and depth caps are part of the bridge's abuse boundary.
 * A syntactically small schema can otherwise amplify a bounded JSON request
 * into hundreds of thousands of issue objects or recursive branch walks.
 */
export const OPERATION_VALIDATION_MAX_ISSUES = 50;
export const OPERATION_VALIDATION_MAX_NODES = 10_000;
export const OPERATION_VALIDATION_MAX_DEPTH = 32;

interface OperationValidationBudget {
  maxNodes: number;
  remainingNodes: number;
  complexityReported: boolean;
  /**
   * Shared across speculative anyOf/oneOf/not branches. Branch-local issue
   * arrays are intentionally discarded when a branch does not match, but a
   * resource/depth ceiling is a validator failure rather than a branch
   * mismatch and must survive that discard.
   */
  limitExceeded: boolean;
}

interface OperationValidationContext {
  issues: OperationInputValidationIssue[];
  budget: OperationValidationBudget;
}

function pushValidationIssue(
  context: OperationValidationContext,
  path: string,
  message: string,
): void {
  if (context.issues.length >= OPERATION_VALIDATION_MAX_ISSUES) return;
  context.issues.push({ path, message });
}

function consumeValidationNode(
  context: OperationValidationContext,
  path: string,
  depth: number,
): boolean {
  if (context.issues.length >= OPERATION_VALIDATION_MAX_ISSUES) return false;
  if (depth > OPERATION_VALIDATION_MAX_DEPTH) {
    context.budget.limitExceeded = true;
    pushValidationIssue(
      context,
      path,
      `exceeds maximum validation depth ${OPERATION_VALIDATION_MAX_DEPTH}`,
    );
    return false;
  }
  context.budget.remainingNodes--;
  if (context.budget.remainingNodes >= 0) return true;
  if (!context.budget.complexityReported) {
    context.budget.complexityReported = true;
    context.budget.limitExceeded = true;
    pushValidationIssue(
      context,
      path,
      `exceeds validation complexity limit ${context.budget.maxNodes}`,
    );
  }
  return false;
}

function validateOperationInputInto(
  schema: Record<string, unknown>,
  value: unknown,
  path: string,
  context: OperationValidationContext,
  depth: number,
): void {
  if (!consumeValidationNode(context, path, depth)) return;

  const branchMatches = (branch: Record<string, unknown>): boolean => {
    const branchContext: OperationValidationContext = {
      issues: [],
      budget: context.budget,
    };
    validateOperationInputInto(branch, value, path, branchContext, depth + 1);
    return branchContext.issues.length === 0;
  };

  const enumValues = Array.isArray(schema.enum) ? schema.enum : null;
  if (enumValues && !enumValues.some((candidate) => Object.is(candidate, value))) {
    pushValidationIssue(
      context,
      path,
      `must be one of ${enumValues.map((entry) => JSON.stringify(entry)).join(", ")}`,
    );
    return;
  }
  if ("const" in schema && !Object.is(schema.const, value)) {
    pushValidationIssue(context, path, `must equal ${JSON.stringify(schema.const)}`);
    return;
  }

  const types = schemaTypes(schema.type);
  if (types.length > 0 && !types.some((type) => matchesSchemaType(value, type))) {
    pushValidationIssue(context, path, `must be ${types.join(" or ")}`);
    return;
  }

  const validateBranches = (keyword: "anyOf" | "oneOf"): void => {
    const branches = Array.isArray(schema[keyword])
      ? schema[keyword].filter((entry): entry is Record<string, unknown> =>
        entry != null && typeof entry === "object" && !Array.isArray(entry))
      : [];
    if (branches.length === 0) return;
    let matches = 0;
    for (const branch of branches) {
      if (branchMatches(branch)) matches++;
      if (
        (keyword === "anyOf" && matches >= 1)
        || context.budget.remainingNodes < 0
      ) {
        break;
      }
    }
    const valid = keyword === "anyOf" ? matches >= 1 : matches === 1;
    if (!valid) {
      pushValidationIssue(
        context,
        path,
        `must match ${keyword === "anyOf" ? "at least one" : "exactly one"} allowed schema`,
      );
    }
  };
  validateBranches("anyOf");
  validateBranches("oneOf");
  if (
    schema.not != null
    && typeof schema.not === "object"
    && !Array.isArray(schema.not)
    && branchMatches(schema.not as Record<string, unknown>)
  ) {
    pushValidationIssue(context, path, "must not match the excluded schema");
  }
  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      if (branch != null && typeof branch === "object" && !Array.isArray(branch)) {
        validateOperationInputInto(
          branch as Record<string, unknown>,
          value,
          path,
          context,
          depth + 1,
        );
      }
      if (context.issues.length >= OPERATION_VALIDATION_MAX_ISSUES) break;
    }
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      pushValidationIssue(context, path, `must contain at least ${schema.minLength} characters`);
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      pushValidationIssue(context, path, `must contain at most ${schema.maxLength} characters`);
    }
    if (typeof schema.pattern === "string") {
      try {
        if (!new RegExp(schema.pattern).test(value)) {
          pushValidationIssue(context, path, `must match ${schema.pattern}`);
        }
      } catch {
        // A malformed schema is a registration defect, not invalid user input.
      }
    }
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      pushValidationIssue(context, path, `must be at least ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      pushValidationIssue(context, path, `must be at most ${schema.maximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      pushValidationIssue(context, path, `must contain at least ${schema.minItems} items`);
    }
    let exceedsMaxItems = false;
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      exceedsMaxItems = true;
      pushValidationIssue(context, path, `must contain at most ${schema.maxItems} items`);
    }
    const itemSchema = schema.items;
    // Once maxItems is violated, visiting every member cannot make the input
    // valid and only creates a CPU/memory amplification path.
    if (
      !exceedsMaxItems
      && itemSchema != null
      && typeof itemSchema === "object"
      && !Array.isArray(itemSchema)
    ) {
      for (let index = 0; index < value.length; index++) {
        validateOperationInputInto(
          itemSchema as Record<string, unknown>,
          value[index],
          `${path}[${index}]`,
          context,
          depth + 1,
        );
        if (
          context.issues.length >= OPERATION_VALIDATION_MAX_ISSUES
          || context.budget.remainingNodes < 0
        ) {
          break;
        }
      }
    }
  }

  if (value != null && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const required = Array.isArray(schema.required)
      ? schema.required.filter((entry): entry is string => typeof entry === "string")
      : [];
    for (const key of required) {
      // JSON request objects have Object.prototype in their prototype chain.
      // `in` therefore let inherited names such as `constructor` and
      // `toString` satisfy a required property that the caller never sent.
      if (!Object.prototype.hasOwnProperty.call(record, key)) {
        pushValidationIssue(context, `${path}.${key}`, "is required");
      }
      if (context.issues.length >= OPERATION_VALIDATION_MAX_ISSUES) break;
    }
    const properties = schema.properties != null && typeof schema.properties === "object" && !Array.isArray(schema.properties)
      ? schema.properties as Record<string, unknown>
      : {};
    for (const [key, entry] of Object.entries(record)) {
      // Like required-field checks, schema-property membership must be own.
      // Otherwise a JSON `__proto__`/`constructor` field is treated as though
      // Object.prototype were its declared schema and bypasses
      // additionalProperties:false.
      const propertySchema = Object.prototype.hasOwnProperty.call(properties, key)
        ? properties[key]
        : undefined;
      if (propertySchema != null && typeof propertySchema === "object" && !Array.isArray(propertySchema)) {
        validateOperationInputInto(
          propertySchema as Record<string, unknown>,
          entry,
          `${path}.${key}`,
          context,
          depth + 1,
        );
      } else if (schema.additionalProperties === false) {
        pushValidationIssue(context, `${path}.${key}`, "is not allowed");
      } else if (
        schema.additionalProperties != null
        && typeof schema.additionalProperties === "object"
        && !Array.isArray(schema.additionalProperties)
      ) {
        validateOperationInputInto(
          schema.additionalProperties as Record<string, unknown>,
          entry,
          `${path}.${key}`,
          context,
          depth + 1,
        );
      }
      if (
        context.issues.length >= OPERATION_VALIDATION_MAX_ISSUES
        || context.budget.remainingNodes < 0
      ) {
        break;
      }
    }
  }
}

export function validateOperationInput(
  schema: Record<string, unknown>,
  value: unknown,
  path = "$",
  options?: { maxNodes?: number },
): OperationInputValidationIssue[] {
  const maxNodes = typeof options?.maxNodes === "number" && Number.isFinite(options.maxNodes) && options.maxNodes > 0
    ? Math.floor(options.maxNodes)
    : OPERATION_VALIDATION_MAX_NODES;
  const context: OperationValidationContext = {
    issues: [],
    budget: {
      maxNodes,
      remainingNodes: maxNodes,
      complexityReported: false,
      limitExceeded: false,
    },
  };
  validateOperationInputInto(schema, value, path, context, 0);
  // A limit may be reached only inside a speculative `not`/union branch. Its
  // branch-local issues are discarded by design, so make the shared failure
  // explicit on the root context before returning.
  if (
    context.budget.limitExceeded
    && !context.issues.some((issue) =>
      issue.message.includes("maximum validation depth")
      || issue.message.includes("validation complexity limit"))
  ) {
    pushValidationIssue(
      context,
      path,
      `exceeds validation complexity or depth limits`,
    );
  }
  return context.issues;
}

/**
 * Register a new bio operation. Existing extension names require explicit
 * replacement; built-in names are always protected.
 *
 * The provided `execute` is wrapped so listeners receive its outcome.
 * The wrapper is a no-op when nobody subscribes, and never changes the original
 * return value.
 */
export function registerOperation<TInput, TResult>(
  op: RegisterableOperation<TInput, TResult>,
  options: { replace?: boolean } = {},
): () => void {
  if (typeof op.name !== "string" || !op.name.trim()) {
    throw new Error("Operation name must be a non-empty string.");
  }
  if (builtInOperationNames.has(op.name)) {
    throw new Error(`Cannot replace built-in operation "${op.name}".`);
  }
  if (registry.has(op.name) && !options.replace) {
    throw new Error(`Operation "${op.name}" is already registered; pass { replace: true } to replace it.`);
  }
  const revisionPolicy = getOperationRevisionPolicy(op);
  const wrapped: BioOperation<TInput, TResult> = {
    name: op.name,
    description: op.description,
    httpMethod: op.httpMethod,
    requiresWrites: op.requiresWrites,
    writeIntentPolicy: op.writeIntentPolicy,
    revisionPolicy,
    outputRevisionPolicy: op.outputRevisionPolicy,
    inputSchema: op.inputSchema,
    ...(op.validationMaxNodes !== undefined ? { validationMaxNodes: op.validationMaxNodes } : {}),
    execute: async (
      input: TInput,
      app: unknown,
      context?: OperationExecutionContext,
    ) => {
      const mutationState: OperationMutationState = {
        didMutate: false,
        targets: [],
        parents: [],
        targetByPath: new Map(),
        parentPaths: new Set(),
        reportedParentCount: 0,
        forwardPaths: new Set(),
        settled: false,
      };
      try {
        assertOperationNotAborted(context?.signal);
        if (op.requiresWrites && op.name.startsWith("inventory_") && inventoryRecoveryGate) {
          await inventoryRecoveryGate();
        }
        const guardedApp = appWithWriteGuard(app, context, mutationState);
        const executionContext: OperationExecutionContext | undefined = context
          ? {
            ...context,
            // Only the importer can request this facade, and only after a guarded
            // write. Keep source checks, protected paths and ledger accounting
            // active even if the client disconnects midway through recovery.
            // Because it outlives the disconnect, it only undoes this run's
            // writes, and only while the run lasts (see limitToRollback).
            inventoryRollbackVault: op.name === "inventory_bulk_import" && context.signal
              && (context.writeIntent ?? operationWriteIntent(op, input)) === "write"
              ? () => {
                if (!mutationState.didMutate || mutationState.settled) return undefined;
                const recovery = appWithWriteGuard(app, context, mutationState, "inventory-rollback");
                return (recovery as { vault?: unknown })?.vault;
              }
              : undefined,
            confirmRollbackComplete: () => {
              mutationState.didMutate = false;
              mutationState.targets = [];
              mutationState.parents = [];
              mutationState.targetByPath.clear();
              mutationState.parentPaths.clear();
              mutationState.reportedParentCount = 0;
              mutationState.forwardPaths.clear();
            },
          }
          : undefined;
        let result: TResult;
        try {
          result = await op.execute(input, guardedApp, executionContext);
        } finally {
          mutationState.settled = true;
        }
        const clientDisconnectedAfterCommit =
          mutationState.didMutate && context?.signal?.aborted === true;
        context?.reportMutationState?.({
          didMutate: mutationState.didMutate,
          clientDisconnectedAfterCommit,
          ...(mutationState.targets.length > 0 ? { targets: mutationState.targets } : {}),
          ...(mutationState.parents.length > 0 ? { parents: mutationState.parents } : {}),
        });
        // Once a guarded write resolves, a later transport disconnect cannot
        // make that durable mutation become a cancellation.  Before the first
        // commit, however, abort remains a normal fail-closed cancellation.
        if (!mutationState.didMutate) assertOperationNotAborted(context?.signal);
        let summary: string | undefined;
        if (op.summarize) {
          try {
            summary = op.summarize({ input, result });
          } catch {
            summary = undefined;
          }
        }
        const artifacts = artifactPathsFromValue(result);
        emitOperationEvent({
          operationName: op.name,
          timestamp: Date.now(),
          status: "success",
          requiresWrites: op.requiresWrites,
          summary,
          actor: context?.actor,
          contextPath: context?.contextPath,
          requestId: context?.requestId,
          ...(context?.writeIntent
            ? {
              canWrite: op.requiresWrites,
              writeIntent: context.writeIntent,
              didMutate: mutationState.didMutate,
              ...(clientDisconnectedAfterCommit ? { clientDisconnectedAfterCommit: true } : {}),
            }
            : {}),
          ...(artifacts.length > 0 ? { artifacts } : {}),
        });
        return result;
      } catch (error) {
        const partialCommit = error instanceof CreatedOutputPartialCommitError;
        const clientDisconnectedAfterCommit =
          mutationState.didMutate && context?.signal?.aborted === true;
        context?.reportMutationState?.({
          didMutate: mutationState.didMutate,
          clientDisconnectedAfterCommit,
          ...(mutationState.targets.length > 0 ? { targets: mutationState.targets } : {}),
          ...(mutationState.parents.length > 0 ? { parents: mutationState.parents } : {}),
        });
        const artifacts = partialCommit ? error.targets.map((target) => target.path) : failureArtifacts(error);
        const errorMessage = safeErrorMessage(error);
        const failure = structuredFailure(error);
        const completed = mutationState.didMutate && !partialCommit;
        emitOperationEvent({
          operationName: op.name,
          timestamp: Date.now(),
          status: completed ? "success" : "failure",
          requiresWrites: op.requiresWrites,
          summary: completed
            ? `Operation committed; post-processing failed: ${errorMessage}`
            : partialCommit ? errorMessage : `Operation failed: ${errorMessage}`,
          error: errorMessage,
          ...(failure ? { failure } : {}),
          actor: context?.actor,
          contextPath: context?.contextPath,
          requestId: context?.requestId,
          ...(context?.writeIntent
            ? {
              canWrite: op.requiresWrites,
              writeIntent: context.writeIntent,
              didMutate: mutationState.didMutate,
              ...(clientDisconnectedAfterCommit ? { clientDisconnectedAfterCommit: true } : {}),
            }
            : {}),
          ...(artifacts.length > 0 ? { artifacts } : {}),
        });
        // Compensation deliberately retained edited outputs: preserve the
        // partial-save outcome rather than claiming the operation completed.
        if (partialCommit) throw error;
        if (mutationState.didMutate) {
          throw new OperationCommittedWithPostprocessingError(op.name, error, mutationState.targets);
        }
        throw error;
      }
    },
  };
  registry.set(wrapped.name, wrapped as BioOperation);
  return () => {
    if (registry.get(wrapped.name) === wrapped) unregisterOperation(wrapped.name);
  };
}

/** Remove one extension operation. Built-in entries cannot be removed. */
export function unregisterOperation(name: string): boolean {
  if (builtInOperationNames.has(name)) {
    throw new Error(`Cannot unregister built-in operation "${name}".`);
  }
  return registry.delete(name);
}

/** Return all registered operations (for listing endpoints). */
export function getRegisteredOperations(): BioOperation[] {
  return [...registry.values()];
}

/** Look up a single operation by name. */
export function findOperation(name: string): BioOperation | undefined {
  return registry.get(name);
}

/** Remove all operations (useful for testing). */
export function clearOperations(): void {
  registry.clear();
  builtInOperationNames.clear();
  builtInsSealed = false;
}
