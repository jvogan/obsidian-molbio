/**
 * local-modules.ts - Settings-backed local module contracts and runner.
 *
 * The module system is intentionally conservative: user modules are trusted
 * local commands launched through a platform process-containment wrapper with
 * `spawn(..., { shell: false })`, never shell strings. They produce
 * analysis/report output; any durable note mutation stays in app-controlled
 * preview/save flows.
 */

import { execFile, spawn, spawnSync } from "child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "crypto";
import { readDevicePreference, writeDevicePreference } from "../device-preferences";
import { isVaultProgramPath } from "../vault-program-path";
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { constants as fsConstants } from "fs";
import { open as openFileAsync, realpath as realpathAsync, stat as statAsync } from "fs/promises";
import { tmpdir } from "os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from "path";
import { StringDecoder } from "string_decoder";
import {
  builtinModuleRecipeConfigs,
  buildModuleAgentPrompt,
  mergeMissingModuleRecipeDrafts,
  moduleRecipeCatalog,
  moduleRecipeIds,
} from "./module-recipes";

export const LOCAL_MODULE_KINDS = ["msa", "analysis", "report", "export", "importer", "literature", "inventory", "eln-export"] as const;
export const LOCAL_MODULE_TOOL_CLASSES = ["msa", "motif-scan", "sequence-analysis", "qc", "report", "export", "artifact-import", "literature", "citation", "inventory", "eln-export", "ro-crate", "generic"] as const;
export const LOCAL_MODULE_FORMATS = ["fasta", "aligned-fasta", "clustal", "stockholm", "json", "tsv", "csv", "text"] as const;
export const LOCAL_MODULE_INPUT_MODES = ["file", "stdin", "argument"] as const;
export const LOCAL_MODULE_OUTPUT_MODES = ["stdout", "file"] as const;
export const GUIDESCAN_INDEX_COMPONENTS = ["forward", "reverse", "gs"] as const;
const STALE_FIXTURE_EVIDENCE = "The tested reference files changed or lack bound identity evidence. Select the reference again, then probe and test it.";

export type LocalModuleKind = typeof LOCAL_MODULE_KINDS[number];
export type LocalModuleToolClass = typeof LOCAL_MODULE_TOOL_CLASSES[number];
export type LocalModuleFormat = typeof LOCAL_MODULE_FORMATS[number];
export type LocalModuleInputMode = typeof LOCAL_MODULE_INPUT_MODES[number];
export type LocalModuleOutputMode = typeof LOCAL_MODULE_OUTPUT_MODES[number];
export type LocalModuleSecurityStatus = "safe" | "invalid" | "missing" | "disabled";
export type LocalModuleRunStatus = "succeeded" | "failed" | "timeout" | "cancelled" | "disabled";
export type LocalModuleAgentDraftStatus = "pending" | "approved" | "rejected" | "changed-since-approval";

export interface LocalModuleAgentDraftRecord {
  draftId: string;
  status: Exclude<LocalModuleAgentDraftStatus, "changed-since-approval">;
  /**
   * Rises on every review decision or edit (submit, edit, reject, approve).
   * Probe and fixture evidence written during a review keep it. A person's
   * approval applies only to the generation they started it on.
   */
  reviewGeneration: number;
  submittedAt: string;
  submittedConfigSha256: string;
  approvedConfigSha256?: string;
  validationErrors: string[];
  probeResult?: {
    ok: boolean;
    status: LocalModuleSecurityStatus;
    checkedAt: string;
    message: string;
    version?: string;
    command?: string;
    durationMs?: number;
    errorCode?: string;
  };
  fixtureTestResult?: {
    ok: boolean;
    completedAt: string;
    message: string;
    errorCode?: string;
  };
  rejectedAt?: string;
}

export interface LocalModuleInputBinding {
  mode: LocalModuleInputMode;
  filename?: string;
}

export interface LocalModuleOutputBinding {
  mode: LocalModuleOutputMode;
  filename?: string;
}

export interface LocalModuleConfig {
  schemaVersion?: 2;
  id: string;
  label: string;
  description: string;
  kind: LocalModuleKind;
  toolClass?: LocalModuleToolClass;
  enabled: boolean;
  commandPath: string;
  args: string[];
  inputFormat: LocalModuleFormat;
  outputFormat: LocalModuleFormat;
  inputBinding?: LocalModuleInputBinding;
  outputBinding?: LocalModuleOutputBinding;
  /** Header names required when a TSV/CSV fixture is checked. */
  requiredOutputHeaders?: string[];
  acceptedArtifactTypes?: string[];
  outputArtifactTypes?: string[];
  permissions?: string[];
  /** Names only. Values are inherited at run time and are never persisted. */
  environmentAllowlist?: string[];
  probeArgs?: string[];
  capabilities?: string[];
  reportKind?: string;
  timeoutMs: number;
  agentEnabled: boolean;
  createdBy?: string;
  updatedAt?: string;
  lastHealthCheck?: LocalModuleHealthCheck;
  lastRun?: LocalModuleRunSummary;
  /** Cryptographic evidence for this exact execution contract and executable. */
  approval?: LocalModuleApprovalRecord;
  /** Review state for a draft submitted by an external MCP agent. */
  agentDraft?: LocalModuleAgentDraftRecord;
}

export type LocalModuleFilesystemEntryType = "file" | "symlink";

export interface LocalModuleExecutableIdentity {
  requestedPath: string;
  lstatType: LocalModuleFilesystemEntryType;
  realpath: string;
  size: number;
  mtimeMs: number;
  sha256: string;
  /** Best-effort macOS signing identity. Absence means unsigned/unavailable. */
  codeSigningIdentity?: string;
}

export type LocalModuleExecutionClosureRole =
  | "command"
  | "interpreter"
  | "script"
  | "probe-script"
  | "argument-file"
  | "containment-launcher";

export interface LocalModuleExecutionClosureEntry extends LocalModuleExecutableIdentity {
  role: LocalModuleExecutionClosureRole;
  /** Present for a fixed config argument whose runtime path is pinned to realpath. */
  argumentIndex?: number;
  argumentPrefix?: string;
  /** Reviewed bytes are copied to the private run directory before execution. */
  stagedCopy?: boolean;
}

export interface LocalModuleExecutionManifest {
  schemaVersion: 1;
  containmentPolicyVersion: string;
  containmentPolicy: string;
  fixedPath: string;
  /** Names only. Values remain runtime-only and are never attested or persisted. */
  environmentNames: string[];
  /** Explicit trusted-computing-base boundary; runtime/OS libraries are not individually hashed. */
  dependencyBoundary: "configured-files-and-launchers";
  closure: LocalModuleExecutionClosureEntry[];
}

export interface LocalModuleAttestation {
  configSha256: string;
  executable: LocalModuleExecutableIdentity;
  executionManifestSha256: string;
  executionManifest: LocalModuleExecutionManifest;
}

export interface LocalModuleReportAttestation {
  configSha256: string;
  executionManifestSha256: string;
  executableSha256: string;
  closure: Array<{ role: string; path: string; sha256: string }>;
}

export function localModuleReportAttestation(attestation: LocalModuleAttestation | undefined): LocalModuleReportAttestation | null {
  if (!attestation) return null;
  return {
    configSha256: attestation.configSha256,
    executionManifestSha256: attestation.executionManifestSha256,
    executableSha256: attestation.executable.sha256,
    closure: attestation.executionManifest.closure.map((entry) => ({
      role: entry.role,
      path: entry.requestedPath,
      sha256: entry.sha256,
    })),
  };
}

export interface LocalModuleApprovalRecord extends LocalModuleAttestation {
  deviceSeals?: string[];
  probedAt?: string;
  fixtureTestedAt?: string;
  localApprovedAt?: string;
  agentApprovedAt?: string;
  /** External bytes whose identity was established by the fixture test. */
  fixtureEvidence?: LocalModuleFixtureEvidence;
}

export interface LocalModuleFixtureFileEvidence {
  requestedPath: string;
  realPath: string;
  dev: string;
  ino: string;
  size: string;
  mtimeNs: string;
  ctimeNs: string;
  sha256: string;
}

/**
 * Evidence for large, user-supplied reference files. Full hashes are bound to
 * the approval; cheap inode/size/time checks invalidate the UI immediately,
 * and the workflow compares the hashes again before executing.
 */
export interface LocalModuleFixtureEvidence {
  kind: "guidescan2-index";
  indexPrefix: string;
  files: LocalModuleFixtureFileEvidence[];
}

export interface LocalModuleApprovalReadiness {
  configured: boolean;
  validated: boolean;
  attestationCurrent: boolean;
  probed: boolean;
  fixtureTested: boolean;
  localApproved: boolean;
  agentApproved: boolean;
  errors: string[];
  currentAttestation?: LocalModuleAttestation;
}

export interface LocalModuleHealthCheck {
  ok: boolean;
  status: LocalModuleSecurityStatus;
  checkedAt: string;
  message: string;
  version?: string;
  command?: string;
  durationMs?: number;
  stdout?: string;
  stderr?: string;
  errorCode?: string;
  attestation?: LocalModuleAttestation;
}

export interface LocalModuleValidationOptions {
  /** Active Obsidian vault root used to reject configured code inside the vault. */
  vaultRoot?: string;
}

export interface LocalModuleRunSummary {
  status: LocalModuleRunStatus;
  ranAt: string;
  durationMs: number;
  message: string;
  errorCode?: string;
  attestation?: LocalModuleAttestation;
}

export interface LocalModuleValidationResult {
  ok: boolean;
  normalized?: LocalModuleConfig;
  errors: string[];
  warnings: string[];
  securityStatus: LocalModuleSecurityStatus;
}

export interface LocalModuleRunInput {
  text: string;
  filename?: string;
  /** Alignment mode chosen in the MSA dialog. Other FASTA callers use auto-detection. */
  msaAlphabet?: "dna" | "protein";
}

const MAX_LOCAL_MODULE_DIAGNOSTIC_CHARS = 8_000;

/**
 * Child-process diagnostics are untrusted vendor text.  Preserve concise,
 * actionable messages while removing the common credential and biological
 * payload shapes that SDKs/proxies interpolate into exceptions.
 */
export function sanitizeLocalModuleDiagnostic(raw: unknown): string {
  const source = String(raw ?? "");
  if (!source) return "";
  if (/\bTraceback \(most recent call last\):/i.test(source)) {
    return "Module adapter failed unexpectedly; raw traceback omitted.";
  }
  // Bound before regex processing as well as after it. Overflow failures can
  // carry tens of megabytes of captured output, and running global patterns
  // over that diagnostic would make the safety path itself expensive.
  const boundedSource = source.length <= MAX_LOCAL_MODULE_DIAGNOSTIC_CHARS * 2
    ? source
    : `${source.slice(0, MAX_LOCAL_MODULE_DIAGNOSTIC_CHARS)}\n[diagnostic truncated]\n${source.slice(-MAX_LOCAL_MODULE_DIAGNOSTIC_CHARS)}`;
  const sanitized = boundedSource
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(
      /\b(authorization\s*[:=]\s*(?:bearer\s+)?|api[_-]?key\s*[:=]\s*|access[_-]?token\s*[:=]\s*|token\s*[:=]\s*)[^\s,;]+/gi,
      "$1[redacted]",
    )
    .replace(/\bhttps?:\/\/[^\s/@]+:[^\s/@]+@/gi, "https://[credentials-redacted]@")
    .replace(/([?&](?:token|key|api_key|access_token|signature)=)[^&#\s]+/gi, "$1[redacted]")
    // Long nucleotide/amino-acid runs in an error stream are almost always
    // an echoed prompt rather than an actionable diagnostic.
    .replace(/\b[ACGTUNRYSWKMBDHV]{32,}\b/gi, "[biological-sequence-redacted]")
    .replace(/\b[ACDEFGHIKLMNPQRSTVWYX]{64,}\b/gi, "[biological-sequence-redacted]");
  return sanitized.length <= MAX_LOCAL_MODULE_DIAGNOSTIC_CHARS
    ? sanitized
    : `${sanitized.slice(0, MAX_LOCAL_MODULE_DIAGNOSTIC_CHARS)}…`;
}

/** Options shared by bridge-owned and UI-owned local module executions. */
export interface LocalModuleRunOptions {
  /** Cancels the child process and every descendant before the result settles. */
  signal?: AbortSignal;
  /** Optional lifecycle scope; bridge/plugin teardown cancels its scope. */
  scope?: LocalModuleRunScope;
  /** Require the complete cryptographic agent-approval chain before spawn. */
  requireAgentApproval?: boolean;
  /** Require configured/validated/probed/tested/local-approved state. */
  requireLocalApproval?: boolean;
  /** Recheck the live settings entry immediately before spawn. */
  readCurrentConfig?: () => LocalModuleConfig | undefined;
  /** Fixture tests use production containment but do not require local approval. */
  purpose?: "run" | "fixture-test";
  /** Active Obsidian vault root used for the no-script-from-vault rule. */
  vaultRoot?: string;
}

interface TrackedLocalModuleRun {
  controller: AbortController;
  promise: Promise<unknown>;
}

/**
 * Lifecycle boundary for local commands. A scope owns the process-tree
 * cancellation handles for runs started through it, so a bridge or plugin can
 * stop without leaving a child process or its temporary input files behind.
 */
export interface LocalModuleRunScope {
  run<T>(task: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T>;
  cancelAll(timeoutMs?: number): Promise<void>;
  activeCount(): number;
}

class LocalModuleRunScopeImpl implements LocalModuleRunScope {
  private readonly active = new Set<TrackedLocalModuleRun>();
  private cancellationDepth = 0;

  run<T>(task: (signal: AbortSignal) => Promise<T>, externalSignal?: AbortSignal): Promise<T> {
    const controller = new AbortController();
    const abortFromCaller = (): void => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener("abort", abortFromCaller, { once: true });
    }

    // Defer the task by one microtask so the run is registered before a
    // synchronous teardown can race a spawn. spawnBounded also checks an
    // already-aborted signal before creating a child.
    if (this.cancellationDepth > 0) controller.abort();
    const promise = Promise.resolve().then(() => task(controller.signal));
    const tracked: TrackedLocalModuleRun = { controller, promise };
    this.active.add(tracked);
    const cleanup = (): void => {
      this.active.delete(tracked);
      externalSignal?.removeEventListener("abort", abortFromCaller);
    };
    void promise.then(cleanup, cleanup);
    return promise;
  }

  async cancelAll(timeoutMs = PROCESS_KILL_GRACE_MS + 5_000): Promise<void> {
    // Teardown can race a run that was registered while the first batch was
    // aborting. Drain in bounded waves so a late registration cannot escape
    // merely because it missed the initial snapshot. The deadline remains a
    // hard upper bound for arbitrary tasks that ignore their signal.
    this.cancellationDepth += 1;
    try {
      const deadline = Date.now() + Math.max(0, timeoutMs);
      while (this.active.size > 0) {
        const pending = [...this.active];
        for (const run of pending) run.controller.abort();
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) return;
        const settled = Promise.allSettled(pending.map((run) => run.promise)).then(() => undefined);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, remainingMs);
        });
        await Promise.race([settled, timeout]);
        if (timer) clearTimeout(timer);
      }
    } finally {
      this.cancellationDepth = Math.max(0, this.cancellationDepth - 1);
    }
  }

  activeCount(): number {
    return this.active.size;
  }
}

export function createLocalModuleRunScope(): LocalModuleRunScope {
  return new LocalModuleRunScopeImpl();
}

// Unscoped UI callers still participate in plugin-level teardown. Bridge
// callers pass a dedicated scope so disabling the bridge does not cancel a
// separate foreground UI run.
const defaultLocalModuleRunScope = createLocalModuleRunScope();

export function cancelAllLocalModuleRuns(timeoutMs?: number): Promise<void> {
  return defaultLocalModuleRunScope.cancelAll(timeoutMs);
}

export interface LocalModuleRunResult {
  ok: boolean;
  status: LocalModuleRunStatus;
  moduleId: string;
  label: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  stdout: string;
  stderr: string;
  outputText: string;
  warnings: string[];
  errors: string[];
  errorCode?: string;
  attestation?: LocalModuleAttestation;
  inputBinding?: LocalModuleInputBinding;
  outputBinding?: LocalModuleOutputBinding;
}

export interface MsaBackendProfile {
  id: string;
  label: string;
  description: string;
  type: "builtin" | "mafft" | "muscle" | "clustalo" | "custom";
  moduleId?: string;
  enabled: boolean;
  agentEnabled: boolean;
  commandPath?: string;
  args?: string[];
  toolClass?: LocalModuleToolClass;
  capabilities?: string[];
  reportKind?: string;
  inputBinding?: LocalModuleInputBinding;
  outputBinding?: LocalModuleOutputBinding;
  outputFormat: "aligned-fasta" | "clustal" | "stockholm";
  timeoutMs: number;
}

const MODULE_ID_RE = /^[a-z][a-z0-9-]{1,62}$/;
const SAFE_ARG_RE = /^[^\0\r\n]*$/;
const ILLEGAL_PATH_CHARS_RE = /[;&|`$(){}[\]!#~]/;
const ENVIRONMENT_VARIABLE_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const MAX_ENVIRONMENT_ALLOWLIST = 32;
const FORBIDDEN_ENVIRONMENT_VARIABLES = new Set([
  "BASH_ENV",
  "CDPATH",
  "ENV",
  "GIT_CONFIG_PARAMETERS",
  "HOME",
  "LANG",
  "LC_ALL",
  "NODE_OPTIONS",
  "PATH",
  "PERL5OPT",
  "PYTHONHOME",
  "PYTHONPATH",
  "RUBYOPT",
  "SHELLOPTS",
  "TEMP",
  "TMP",
  "TMPDIR",
]);
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 5 * 60_000;
const MAX_OUTPUT_BYTES = 25 * 1024 * 1024;
const PROCESS_KILL_GRACE_MS = 1000;
const WINDOWS_TASKKILL_TIMEOUT_MS = 2000;
export const LOCAL_MODULE_CONTAINMENT_POLICY_VERSION = "molbio-local-module-containment-v2";
const MACOS_CONTAINMENT_POLICY = "(version 1)(allow default)(deny process-fork)";

/**
 * Deliberately fixed rather than inherited from the Obsidian process. Any
 * executable reached through a reviewed shebang is resolved from this exact
 * list and becomes part of the approval manifest.
 */
export function localModuleReviewedPath(): string {
  if (process.platform === "darwin") return "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";
  if (process.platform === "linux") return "/usr/local/bin:/usr/bin:/bin";
  if (process.platform === "win32") return "C:\\Windows\\System32";
  return "/usr/local/bin:/usr/bin:/bin";
}
/**
 * Poll output-file size while a module is running instead of waiting for exit.
 * This bounds what MolBio reads/returns; trusted commands retain normal OS
 * permissions and can complete a one-shot filesystem write between polls.
 */
export const LOCAL_MODULE_OUTPUT_FILE_SCAN_MS = 100;
/** Conservative cross-platform ceiling for payloads intentionally passed in argv. */
export const MAX_ARGUMENT_INPUT_BYTES = 16 * 1024;

/**
 * Accept native absolute paths and Windows drive/UNC/device paths when configs
 * are reviewed on another platform. Runtime existence checks still decide
 * whether an enabled adapter can execute on the current machine.
 */
export function isAbsoluteModuleCommandPath(candidate: string): boolean {
  return isAbsolute(candidate) || win32.isAbsolute(candidate);
}

/** Read Obsidian's desktop vault root without depending on its platform-specific adapter type. */
export function getLocalModuleVaultRoot(adapter: unknown): string | undefined {
  if (!adapter || typeof adapter !== "object") return undefined;
  const getBasePath = (adapter as { getBasePath?: unknown }).getBasePath;
  if (typeof getBasePath !== "function") {
    const root = (adapter as { basePath?: unknown }).basePath;
    return typeof root === "string" && root.length > 0 ? root : undefined;
  }
  try {
    const root = getBasePath.call(adapter);
    return typeof root === "string" && root.length > 0 ? root : undefined;
  } catch {
    return undefined;
  }
}

export const BUILTIN_MSA_BACKEND: MsaBackendProfile = {
  id: "builtin",
  label: "Built-in progressive MSA",
  description: "Offline progressive alignment with guide tree, consensus, and conservation.",
  type: "builtin",
  enabled: true,
  agentEnabled: true,
  outputFormat: "aligned-fasta",
  timeoutMs: DEFAULT_TIMEOUT_MS,
};

function safeScalarText(value: unknown): string {
  if (value == null) return "";
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return "";
  try {
    return String(value);
  } catch {
    return "";
  }
}

function normalizeLocalModuleAgentDraftRecord(value: unknown): LocalModuleAgentDraftRecord | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const draft = value as Record<string, unknown>;
  const draftId = safeScalarText(draft.draftId).trim();
  const submittedAt = safeScalarText(draft.submittedAt).trim();
  const submittedConfigSha256 = safeScalarText(draft.submittedConfigSha256).trim();
  if (!draftId || !submittedAt || !submittedConfigSha256) return undefined;
  const status = draft.status === "approved" || draft.status === "rejected" ? draft.status : "pending";
  const rawProbe = draft.probeResult && typeof draft.probeResult === "object" && !Array.isArray(draft.probeResult)
    ? draft.probeResult as Record<string, unknown>
    : undefined;
  const rawFixture = draft.fixtureTestResult && typeof draft.fixtureTestResult === "object" && !Array.isArray(draft.fixtureTestResult)
    ? draft.fixtureTestResult as Record<string, unknown>
    : undefined;
  return {
    draftId,
    status,
    reviewGeneration: typeof draft.reviewGeneration === "number"
      && Number.isSafeInteger(draft.reviewGeneration)
      && draft.reviewGeneration >= 0
      ? draft.reviewGeneration
      : 0,
    submittedAt,
    submittedConfigSha256,
    ...(safeScalarText(draft.approvedConfigSha256).trim()
      ? { approvedConfigSha256: safeScalarText(draft.approvedConfigSha256).trim() }
      : {}),
    validationErrors: Array.isArray(draft.validationErrors)
      ? draft.validationErrors.map(safeScalarText).filter(Boolean).slice(0, 32)
      : [],
    ...(rawProbe && typeof rawProbe.ok === "boolean" ? {
      probeResult: {
        ok: rawProbe.ok,
        status: rawProbe.status === "safe" || rawProbe.status === "missing" || rawProbe.status === "invalid" || rawProbe.status === "disabled"
          ? rawProbe.status
          : "invalid",
        checkedAt: safeScalarText(rawProbe.checkedAt),
        message: safeScalarText(rawProbe.message),
        ...(safeScalarText(rawProbe.version) ? { version: safeScalarText(rawProbe.version) } : {}),
        ...(safeScalarText(rawProbe.command) ? { command: safeScalarText(rawProbe.command) } : {}),
        ...(typeof rawProbe.durationMs === "number" && Number.isFinite(rawProbe.durationMs) ? { durationMs: rawProbe.durationMs } : {}),
        ...(safeScalarText(rawProbe.errorCode) ? { errorCode: safeScalarText(rawProbe.errorCode) } : {}),
      },
    } : {}),
    ...(rawFixture && typeof rawFixture.ok === "boolean" ? {
      fixtureTestResult: {
        ok: rawFixture.ok,
        completedAt: safeScalarText(rawFixture.completedAt),
        message: safeScalarText(rawFixture.message),
        ...(safeScalarText(rawFixture.errorCode) ? { errorCode: safeScalarText(rawFixture.errorCode) } : {}),
      },
    } : {}),
    ...(safeScalarText(draft.rejectedAt).trim() ? { rejectedAt: safeScalarText(draft.rejectedAt).trim() } : {}),
  };
}

function moduleArgumentPaths(argument: string, cwd?: string): string[] {
  const value = argument.split("{{input}}").join("").split("{{output}}").join("").trim();
  const candidates = [value];
  const equals = value.indexOf("=");
  if (equals >= 0) candidates.push(value.slice(equals + 1).trim());
  return candidates.filter((candidate, index) =>
    candidate.length > 0 && candidates.indexOf(candidate) === index
      && (isAbsoluteModuleCommandPath(candidate) || !!cwd && !candidate.startsWith("-")))
    .map(candidate => cwd ? resolve(cwd, candidate) : candidate);
}

function localModuleVaultPathErrors(config: LocalModuleConfig, vaultRoot: string, cwd?: string): string[] {
  const candidates: Array<{ role: string; path: string }> = [];
  if (config.commandPath && isAbsoluteModuleCommandPath(config.commandPath)) {
    candidates.push({ role: "Command", path: config.commandPath });
    try {
      const realCommand = realpathSync(config.commandPath);
      for (const shebangPart of readExecutableShebang(realCommand)) {
        if (isAbsoluteModuleCommandPath(shebangPart)) candidates.push({ role: "Interpreter", path: shebangPart });
      }
    } catch {
      // The regular command-path validator reports missing/invalid executables.
    }
  }
  for (const argument of config.args) {
    for (const path of moduleArgumentPaths(argument, cwd)) candidates.push({ role: "Argument/helper", path });
  }
  for (const argument of config.probeArgs ?? []) {
    for (const path of moduleArgumentPaths(argument, cwd)) candidates.push({ role: "Probe script/helper", path });
  }
  // A folder outside the vault must not load code from inside it.
  for (const { role, path } of [...candidates]) {
    const files: LocalModuleExecutionPlanEntry[] = [];
    try { if (statSync(path).isDirectory() && !isVaultProgramPath(path, vaultRoot)) planModuleFolderFiles(files, path, "argument-file"); } catch { /* missing */ }
    for (const file of files) candidates.push({ role, path: file.path });
  }

  const errors: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    let resolvedPath: string;
    try {
      resolvedPath = realpathSync(candidate.path);
    } catch {
      resolvedPath = resolve(candidate.path);
    }
    if (!isVaultProgramPath(candidate.path, vaultRoot)) continue;
    const key = `${candidate.role}\0${resolvedPath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    errors.push(`${candidate.role} path resolves inside the active vault and cannot be used by a local module: ${resolvedPath}`);
  }
  return errors;
}

export function normalizeModuleId(value: unknown): string {
  return safeScalarText(value)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
}

export function normalizeLocalModuleConfig(input: Partial<LocalModuleConfig>): LocalModuleConfig {
  const rawId = safeScalarText(input.id) || safeScalarText(input.label) || "custom-module";
  const rawLabel = safeScalarText(input.label);
  const rawDescription = safeScalarText(input.description);
  const rawCommandPath = safeScalarText(input.commandPath);
  const id = normalizeModuleId(rawId);
  const kind = isModuleKind(input.kind) ? input.kind : "analysis";
  const toolClass = isModuleToolClass(input.toolClass) ? input.toolClass : inferToolClass(kind, `${rawId} ${rawLabel}`);
  const rawInputFormat = safeScalarText(input.inputFormat).trim();
  const rawOutputFormat = safeScalarText(input.outputFormat).trim();
  // Preserve an unknown declared value until validation can report it. Falling
  // back to "text" here made unsupported formats appear valid after the first
  // normalization pass.
  const inputFormat = isModuleFormat(input.inputFormat) ? input.inputFormat : rawInputFormat ? rawInputFormat as LocalModuleFormat : "text";
  const outputFormat = isModuleFormat(input.outputFormat) ? input.outputFormat : rawOutputFormat ? rawOutputFormat as LocalModuleFormat : "text";
  const timeoutMs = clampTimeout(input.timeoutMs, id === "crisprscore-crisprater" ? 600_000 : MAX_TIMEOUT_MS);
  const args = Array.isArray(input.args) ? input.args.map((arg) => String(arg)) : [];
  const inputBinding = normalizeInputBinding(input.inputBinding, inputFormat);
  const outputBinding = normalizeOutputBinding(input.outputBinding, args, outputFormat);
  return {
    schemaVersion: input.schemaVersion === 2 ? 2 : undefined,
    id,
    label: rawLabel.trim() || idToLabel(id),
    description: rawDescription.trim() || "Local MolBio module.",
    kind,
    toolClass,
    enabled: input.enabled === true,
    commandPath: rawCommandPath.trim(),
    args,
    inputFormat,
    outputFormat,
    inputBinding,
    outputBinding,
    requiredOutputHeaders: normalizeStringList(input.requiredOutputHeaders),
    acceptedArtifactTypes: normalizeArtifactTypeList(input.acceptedArtifactTypes),
    outputArtifactTypes: normalizeArtifactTypeList(input.outputArtifactTypes),
    permissions: normalizeStringList(input.permissions),
    environmentAllowlist: normalizeEnvironmentAllowlist(input.environmentAllowlist),
    probeArgs: normalizeProbeArgs(input.probeArgs),
    capabilities: normalizeStringList(input.capabilities),
    reportKind: normalizeIdentifier(input.reportKind) || toolClass,
    timeoutMs,
    agentEnabled: input.agentEnabled === true,
    createdBy: input.createdBy,
    updatedAt: input.updatedAt,
    lastHealthCheck: input.lastHealthCheck,
    lastRun: input.lastRun,
    approval: normalizeLocalModuleApprovalRecord(input.approval),
    agentDraft: normalizeLocalModuleAgentDraftRecord(input.agentDraft),
  };
}

/**
 * Stage an adapter definition received from outside the settings UI.
 *
 * Imported command definitions are unapproved records. Keep the complete
 * normalized contract for review, but clear the two execution gates and any
 * health/execution evidence supplied by the sender.  The user must probe/test the
 * staged draft and explicitly enable it before it can execute or appear to an
 * agent.
 */
export function stageImportedLocalModuleConfig(
  input: Partial<LocalModuleConfig>,
  options: { createdBy?: string; updatedAt?: string } = {},
): LocalModuleConfig {
  const normalized = normalizeLocalModuleConfig(input);
  return {
    ...normalized,
    enabled: false,
    agentEnabled: false,
    createdBy: normalized.createdBy ?? options.createdBy ?? "agent-import",
    updatedAt: options.updatedAt ?? new Date().toISOString(),
    lastHealthCheck: undefined,
    lastRun: undefined,
    approval: undefined,
    agentDraft: undefined,
  };
}

/** Stage an MCP-submitted module without probing or running its command. */
export function stageLocalModuleAgentDraft(
  input: Partial<LocalModuleConfig>,
  options: LocalModuleValidationOptions & { submittedAt?: string; draftId?: string } = {},
): LocalModuleConfig {
  const validation = validateLocalModuleConfig(input, options);
  const staged = stageImportedLocalModuleConfig(input, {
    createdBy: "agent-mcp",
    updatedAt: options.submittedAt,
  });
  const agentStaged = { ...staged, createdBy: "agent-mcp" };
  const submittedAt = options.submittedAt ?? new Date().toISOString();
  return {
    ...agentStaged,
    agentDraft: {
      draftId: options.draftId ?? randomUUID(),
      status: "pending",
      reviewGeneration: 1,
      submittedAt,
      submittedConfigSha256: localModuleConfigSecurityDigest(agentStaged),
      validationErrors: validation.errors,
    },
  };
}

/** The pending draft a person is reviewing: its id, review generation and config. */
export interface LocalModuleAgentDraftReviewTicket {
  draftId: string;
  reviewGeneration: number;
  configSha256: string;
}

export function localModuleAgentDraftReviewTicket(
  configInput: Partial<LocalModuleConfig>,
): LocalModuleAgentDraftReviewTicket | null {
  const config = normalizeLocalModuleConfig(configInput);
  if (!config.agentDraft || config.agentDraft.status !== "pending") return null;
  return {
    draftId: config.agentDraft.draftId,
    reviewGeneration: config.agentDraft.reviewGeneration,
    configSha256: localModuleConfigSecurityDigest(config),
  };
}

/**
 * The current record for a review ticket, or null once the draft is no longer
 * that pending draft: rejected, edited, resubmitted, deleted, or approved.
 */
export function findCurrentLocalModuleAgentDraft(
  configs: ReadonlyArray<Partial<LocalModuleConfig>>,
  ticket: LocalModuleAgentDraftReviewTicket,
): LocalModuleConfig | null {
  const match = configs.find((config) => config.agentDraft?.draftId === ticket.draftId);
  if (!match) return null;
  const config = normalizeLocalModuleConfig(match);
  const draft = config.agentDraft;
  if (!draft || draft.status !== "pending" || draft.reviewGeneration !== ticket.reviewGeneration) return null;
  return localModuleConfigSecurityDigest(config) === ticket.configSha256 ? config : null;
}

/**
 * Compare-and-set for one draft review. Returns the module list with the
 * ticket's draft replaced by `update(current)`, or null without calling
 * `update` when the draft is no longer that pending draft. Callers assign the
 * result before yielding, so nothing can change the draft between the check
 * and the write.
 */
export function replaceCurrentLocalModuleAgentDraft(
  configs: ReadonlyArray<Partial<LocalModuleConfig>>,
  ticket: LocalModuleAgentDraftReviewTicket,
  update: (current: LocalModuleConfig) => LocalModuleConfig,
): LocalModuleConfig[] | null {
  const match = configs.find((config) => config.agentDraft?.draftId === ticket.draftId);
  const current = match ? findCurrentLocalModuleAgentDraft([match], ticket) : null;
  if (!current) return null;
  const replacement = update(current);
  return configs.map((config) => config === match ? replacement : normalizeLocalModuleConfig(config));
}

export function getLocalModuleAgentDraftReview(
  configInput: Partial<LocalModuleConfig>,
  options: LocalModuleValidationOptions = {},
): {
  draftId: string;
  status: LocalModuleAgentDraftStatus;
  submittedAt: string;
  config: LocalModuleConfig;
  validationErrors: string[];
  probeResult?: LocalModuleAgentDraftRecord["probeResult"];
  fixtureTestResult?: LocalModuleAgentDraftRecord["fixtureTestResult"];
} | null {
  const config = normalizeLocalModuleConfig(configInput);
  const draft = config.agentDraft;
  if (!draft) return null;
  const currentDigest = localModuleConfigSecurityDigest(config);
  const status: LocalModuleAgentDraftStatus = draft.status === "approved"
    && draft.approvedConfigSha256 !== currentDigest
    ? "changed-since-approval"
    : draft.status;
  const validation = validateLocalModuleConfig(config, options);
  const persistedErrors = draft.submittedConfigSha256 === currentDigest ? draft.validationErrors : [];
  return {
    draftId: draft.draftId,
    status,
    submittedAt: draft.submittedAt,
    config,
    validationErrors: Array.from(new Set([...validation.errors, ...persistedErrors])),
    probeResult: draft.probeResult,
    fixtureTestResult: draft.fixtureTestResult,
  };
}

export function validateLocalModuleConfig(
  input: Partial<LocalModuleConfig>,
  options: LocalModuleValidationOptions = {},
): LocalModuleValidationResult {
  const normalized = normalizeLocalModuleConfig(input);
  const errors: string[] = [];
  const warnings: string[] = [];

  if (input.inputFormat !== undefined && !isModuleFormat(input.inputFormat)) {
    errors.push(`Unsupported input format "${safeScalarText(input.inputFormat)}". Accepted formats: ${LOCAL_MODULE_FORMATS.join(", ")}.`);
  }
  if (input.outputFormat !== undefined && !isModuleFormat(input.outputFormat)) {
    errors.push(`Unsupported output format "${safeScalarText(input.outputFormat)}". Accepted formats: ${LOCAL_MODULE_FORMATS.join(", ")}.`);
  }

  if (!MODULE_ID_RE.test(normalized.id)) {
    errors.push("Module id must be kebab-case, start with a letter, and be 2-63 characters.");
  }
  if (!normalized.commandPath) {
    if (normalized.enabled) {
      errors.push("Command path is required for enabled local modules.");
    } else {
      warnings.push("Command path is not set yet.");
    }
  }
  if (normalized.commandPath && ILLEGAL_PATH_CHARS_RE.test(normalized.commandPath)) {
    errors.push("Command path contains shell metacharacters. Use an absolute binary/script path.");
  }
  if (options.vaultRoot) {
    errors.push(...localModuleVaultPathErrors(normalized, options.vaultRoot));
  }
  if (normalized.commandPath && !isAbsoluteModuleCommandPath(normalized.commandPath)) {
    if (normalized.enabled && normalized.agentEnabled) {
      errors.push("Agent-visible modules require an absolute command path for reliable MCP execution.");
    } else {
      warnings.push("Command path should be absolute for reliable agent and MCP execution.");
    }
  }
  for (const arg of normalized.args) {
    if (arg === "{{msaType}}" && normalized.kind === "msa" && normalized.inputFormat === "fasta") continue;
    const safetyArg = arg.split("{{input}}").join("").split("{{output}}").join("");
    if (!SAFE_ARG_RE.test(arg) || ILLEGAL_PATH_CHARS_RE.test(safetyArg)) {
      errors.push(`Unsafe argument rejected: ${arg}`);
    }
  }
  for (const arg of normalized.probeArgs ?? []) {
    if (!SAFE_ARG_RE.test(arg) || ILLEGAL_PATH_CHARS_RE.test(arg)) {
      errors.push(`Unsafe probe argument rejected: ${arg}`);
    }
  }
  for (const variable of normalized.environmentAllowlist ?? []) {
    if (!ENVIRONMENT_VARIABLE_RE.test(variable)) {
      errors.push(`Invalid environment variable name: ${variable}`);
      continue;
    }
    if (isForbiddenEnvironmentVariable(variable)) {
      errors.push(`Environment variable cannot be inherited by local modules: ${variable}`);
    }
  }
  if ((normalized.kind === "msa" || normalized.toolClass === "msa")
    && normalized.outputFormat !== "aligned-fasta"
    && normalized.outputFormat !== "clustal"
    && normalized.outputFormat !== "stockholm") {
    errors.push("MSA adapters must output aligned FASTA, Clustal ALN, or Stockholm.");
  }
  const argumentInputPlaceholderCount = normalized.args.reduce(
    (total, arg) => total + arg.split("{{input}}").length - 1,
    0,
  );
  if (normalized.inputBinding?.mode === "argument" && argumentInputPlaceholderCount !== 1) {
    errors.push("Argument input mode requires exactly one {{input}} placeholder across all args.");
  }
  if (normalized.inputBinding?.mode === "file" && !normalized.args.some((arg) => arg.includes("{{input}}"))) {
    warnings.push("File input mode usually needs an {{input}} placeholder in args.");
  }
  if (normalized.outputBinding?.mode === "file" && !normalized.args.some((arg) => arg.includes("{{output}}"))) {
    errors.push("File output mode requires an {{output}} placeholder in args.");
  }
  if (normalized.agentEnabled && !normalized.enabled) {
    warnings.push("Agent exposure is inactive until the module is enabled.");
  }
  if (normalized.agentEnabled && process.platform === "win32") {
    errors.push(
      "Agent-visible local modules are disabled on Windows because MolBio cannot guarantee that a module's child processes stay contained there; keep agentEnabled false or run the reviewed command on macOS or Linux.",
    );
  }
  if (!normalized.enabled) {
    warnings.push("Module is disabled until explicitly enabled.");
  }

  const missing = !!normalized.commandPath
    && isAbsoluteModuleCommandPath(normalized.commandPath)
    && !existsSync(normalized.commandPath);
  let commandPathIsRegularFile = true;
  if (normalized.commandPath && existsSync(normalized.commandPath)) {
    try {
      commandPathIsRegularFile = statSync(normalized.commandPath).isFile();
    } catch {
      commandPathIsRegularFile = false;
    }
    if (!commandPathIsRegularFile) {
      errors.push(`Command path is not a regular file: ${normalized.commandPath}`);
    }
  }
  if (missing) {
    if (normalized.enabled) {
      errors.push(`Command does not exist: ${normalized.commandPath}`);
    } else {
      warnings.push(`Command does not exist yet: ${normalized.commandPath}`);
    }
  }

  const securityStatus: LocalModuleSecurityStatus = !normalized.enabled
    ? "disabled"
    : errors.length > 0
      ? missing ? "missing" : "invalid"
      : "safe";

  return {
    ok: errors.length === 0,
    normalized,
    errors,
    warnings,
    securityStatus,
  };
}

export function buildModuleHealthCheck(
  config: Partial<LocalModuleConfig>,
  checkedAt = new Date().toISOString(),
  options: LocalModuleValidationOptions = {},
): LocalModuleHealthCheck {
  const validation = validateLocalModuleConfig(config, options);
  if (!validation.normalized?.enabled) {
    return {
      ok: false,
      status: "disabled",
      checkedAt,
      message: "Module is disabled. Enable it after reviewing the command path and output format.",
    };
  }
  return {
    ok: validation.ok,
    status: validation.securityStatus,
    checkedAt,
    message: validation.ok
      ? `Ready: ${basename(validation.normalized.commandPath)}`
      : validation.errors.join("; "),
  };
}

export async function probeLocalModuleCommand(
  configInput: Partial<LocalModuleConfig>,
  checkedAt = new Date().toISOString(),
  options: LocalModuleRunOptions = {},
): Promise<LocalModuleHealthCheck> {
  const validation = validateLocalModuleConfig(configInput, options);
  const config = validation.normalized ?? normalizeLocalModuleConfig(configInput);
  const base = buildModuleHealthCheck(config, checkedAt, options);
  if (!config.commandPath) return base;
  if (validation.errors.length > 0) return base;
  if (isAbsoluteModuleCommandPath(config.commandPath) && !existsSync(config.commandPath)) {
    return {
      ...base,
      ok: false,
      status: "missing",
      message: `Command does not exist: ${config.commandPath}`,
    };
  }

  const probeArgs = config.probeArgs && config.probeArgs.length > 0 ? config.probeArgs : ["--version"];
  const timeoutMs = Math.min(Math.max(1000, Math.floor(config.timeoutMs / 3)), 10_000);
  const started = Date.now();
  const command = [basename(config.commandPath), ...probeArgs].join(" ");
  const probeDir = mkdtempSync(join(tmpdir(), "molbio-module-probe-"));
  try {
    const before = attestLocalModuleConfig(config);
    if (options.requireAgentApproval
      && (!isLocalModuleAgentExposed(config, options)
        || !config.approval
        || !localModuleAttestationsEqual(before, config.approval))) {
      throw moduleTrustError("MODULE_AGENT_APPROVAL_REQUIRED", "The exact module config and executable are not approved for agent execution.");
    }
    const pathErrors = options.vaultRoot ? localModuleVaultPathErrors(config, options.vaultRoot, probeDir) : [];
    if (pathErrors.length) throw moduleTrustError("MODULE_CONFIG_INVALID", pathErrors.join("; "));
    const invocation = prepareAttestedInvocation(config, probeArgs, before, "probe", probeDir);
    const result = await (options.scope ?? defaultLocalModuleRunScope).run(
      (signal) => spawnBounded(
        invocation.commandPath,
        invocation.args,
        null,
        timeoutMs,
        128 * 1024,
        signal,
        undefined,
        buildLocalModuleEnvironment(config, probeDir),
        invocation.assertCurrent,
      ),
      options.signal,
    );
    assertAttestedExecutionStillCurrent(config, before);
    const after = before;
    const stdout = truncateProbeOutput(sanitizeLocalModuleDiagnostic(result.stdout ?? ""));
    const stderr = truncateProbeOutput(sanitizeLocalModuleDiagnostic(result.stderr ?? ""));
    const version = extractProbeVersion(`${stdout}\n${stderr}`);
    return {
      ok: true,
      status: validation.securityStatus,
      checkedAt,
      message: version
        ? `Probe OK: ${basename(config.commandPath)} ${version}`
        : `Probe OK: ${basename(config.commandPath)}`,
      version,
      command,
      durationMs: Date.now() - started,
      stdout,
      stderr,
      attestation: after,
    };
  } catch (err) {
    const execErr = err as { stdout?: string; stderr?: string; message?: string; name?: string; code?: string };
    const cancelled = execErr.code === "LOCAL_MODULE_CANCELLED";
    const timeout = execErr.name === "AbortError" && !cancelled;
    return {
      ok: false,
      status: timeout ? "invalid" : validation.securityStatus === "disabled" ? "disabled" : "invalid",
      checkedAt,
      message: cancelled
        ? "Probe cancelled."
        : timeout
          ? `Probe timed out after ${timeoutMs} ms.`
        : execErr.code === "MODULE_CHILD_PROCESS_DENIED"
          ? "Probe failed: the containment policy denied a child process required by this adapter."
        : `Probe failed: ${sanitizeLocalModuleDiagnostic(execErr.message ?? String(err))}`,
      command,
      durationMs: Date.now() - started,
      stdout: truncateProbeOutput(sanitizeLocalModuleDiagnostic(execErr.stdout ?? "")),
      stderr: truncateProbeOutput(sanitizeLocalModuleDiagnostic(execErr.stderr ?? "")),
      errorCode: execErr.code,
    };
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
}

/**
 * Fast non-security fingerprint for UI invalidation only. Never use this as
 * approval evidence or provenance; use localModuleConfigSecurityDigest().
 */
export function localModuleConfigHash(configInput: Partial<LocalModuleConfig>): string {
  const stable = canonicalLocalModuleExecutionConfig(configInput);
  let hash = 2166136261;
  for (let i = 0; i < stable.length; i++) {
    hash ^= stable.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `fnv1a-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

/** SHA-256 over the exact canonical execution contract. */
export function localModuleConfigSecurityDigest(configInput: Partial<LocalModuleConfig>): string {
  return `sha256:${createHash("sha256").update(canonicalLocalModuleExecutionConfig(configInput), "utf8").digest("hex")}`;
}

let approvalSecret = randomBytes(32).toString("hex");
function localModuleApprovalDigest(approval: LocalModuleApprovalRecord): string {
  // Stage flags survive timestamp changes when another device approves the same contract.
  const data: unknown[] = [approval.configSha256, approval.executionManifestSha256,
    !!approval.probedAt, !!approval.fixtureTestedAt, !!approval.localApprovedAt, !!approval.agentApprovedAt];
  // Preserve existing non-reference approvals byte-for-byte. New reference
  // evidence is sealed so settings sync cannot swap the approved index hashes.
  if (approval.fixtureEvidence) data.push(approval.fixtureEvidence);
  return `sha256:${createHmac("sha256", approvalSecret).update(JSON.stringify(data)).digest("hex")}`;
}
function deviceApproved(approval: LocalModuleApprovalRecord): boolean {
  return approval.deviceSeals?.includes(localModuleApprovalDigest(approval)) === true;
}

/** Load this computer's secret; synced approvals are never adopted. */
export function initializeLocalModuleDeviceApprovals(
  app: Parameters<typeof readDevicePreference>[0], _configs: LocalModuleConfig[],
): boolean {
  const held = readDevicePreference(app, "module-approval-secret");
  if (held && /^[a-f0-9]{64}$/.test(held)) { approvalSecret = held; return false; }
  approvalSecret = randomBytes(32).toString("hex");
  writeDevicePreference(app, "module-approval-secret", approvalSecret);
  return false;
}

function canonicalLocalModuleExecutionConfig(configInput: Partial<LocalModuleConfig>): string {
  const config = normalizeLocalModuleConfig(configInput);
  // enabled/agentEnabled are authorization gates, not executable behavior.
  // Keeping them outside this digest lets the user approve the already-probed
  // contract without invalidating that evidence. Every field capable of
  // changing execution, input disclosure, output interpretation, or identity
  // is included. Volatile health/run timestamps and approval evidence are not.
  return JSON.stringify({
    schemaVersion: config.schemaVersion ?? null,
    id: config.id,
    label: config.label,
    description: config.description,
    kind: config.kind,
    toolClass: config.toolClass ?? null,
    commandPath: config.commandPath,
    args: config.args,
    inputFormat: config.inputFormat,
    outputFormat: config.outputFormat,
    inputBinding: config.inputBinding ?? null,
    outputBinding: config.outputBinding ?? null,
    requiredOutputHeaders: config.requiredOutputHeaders ?? [],
    acceptedArtifactTypes: config.acceptedArtifactTypes ?? [],
    outputArtifactTypes: config.outputArtifactTypes ?? [],
    permissions: config.permissions ?? [],
    environmentAllowlist: config.environmentAllowlist ?? [],
    probeArgs: config.probeArgs ?? [],
    capabilities: config.capabilities ?? [],
    reportKind: config.reportKind ?? null,
    timeoutMs: config.timeoutMs,
    createdBy: config.createdBy ?? null,
  });
}

function localModuleContainmentPolicy(): string {
  if (process.platform === "darwin") return MACOS_CONTAINMENT_POLICY;
  if (process.platform === "linux") {
    return "unshare --user --map-root-user --pid --fork --kill-child=SIGKILL";
  }
  if (process.platform === "win32") return "windows-agent-execution-denied-no-job-object";
  return `unsupported-platform:${process.platform}`;
}

function containmentLauncherPath(): string | undefined {
  if (process.platform === "darwin") return "/usr/bin/sandbox-exec";
  if (process.platform === "linux") {
    if (existsSync("/usr/bin/unshare")) return "/usr/bin/unshare";
    if (existsSync("/bin/unshare")) return "/bin/unshare";
  }
  return undefined;
}

type LocalModuleExecutableStat = Omit<LocalModuleExecutableIdentity, "sha256" | "codeSigningIdentity">;

/**
 * One planned closure member. Planning reads filesystem metadata, script
 * headers, and package.json for fixed folder arguments. Hashing and signature
 * reads happen afterwards, synchronously for execution checks and
 * asynchronously for display status.
 */
interface LocalModuleExecutionPlanEntry {
  path: string;
  role: LocalModuleExecutionClosureRole;
  argumentIndex?: number;
  argumentPrefix?: string;
  stagedCopy?: boolean;
  /**
   * Fixed argument/probe files whose identity cannot be read are skipped:
   * the configured path is still covered by configSha256 and the run fails
   * closed rather than falling back to PATH lookup.
   */
  optional?: boolean;
}

interface LocalModuleIdentityReader {
  hash(path: string): string;
  codeSigningIdentity(path: string): string | undefined;
}

const SYNC_IDENTITY_READER: LocalModuleIdentityReader = {
  hash: (path) => hashFileSha256(path),
  codeSigningIdentity: (path) => readMacCodeSigningIdentity(path),
};

function statLocalModuleExecutable(requestedPathInput: string): LocalModuleExecutableStat {
  const requestedPath = requestedPathInput.trim();
  if (!requestedPath || !isAbsoluteModuleCommandPath(requestedPath)) {
    throw moduleTrustError("MODULE_EXECUTABLE_IDENTITY_UNAVAILABLE", "An absolute command path is required for executable approval.");
  }
  const entry = lstatSync(requestedPath);
  const lstatType: LocalModuleFilesystemEntryType = entry.isSymbolicLink()
    ? "symlink"
    : entry.isFile()
      ? "file"
      : (() => { throw moduleTrustError("MODULE_EXECUTABLE_IDENTITY_UNAVAILABLE", "The command path is not a file or symbolic link."); })();
  const resolvedPath = realpathSync(requestedPath);
  const target = statSync(resolvedPath);
  if (!target.isFile()) {
    throw moduleTrustError("MODULE_EXECUTABLE_IDENTITY_UNAVAILABLE", "The resolved command path is not a regular file.");
  }
  return {
    requestedPath,
    lstatType,
    realpath: resolvedPath,
    size: target.size,
    mtimeMs: target.mtimeMs,
  };
}

/** Key order is part of the attestation contract: comparisons use JSON text. */
function completeLocalModuleExecutableIdentity(
  stat: LocalModuleExecutableStat,
  sha256: string,
  codeSigningIdentity: string | undefined,
): LocalModuleExecutableIdentity {
  return {
    requestedPath: stat.requestedPath,
    lstatType: stat.lstatType,
    realpath: stat.realpath,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    sha256,
    codeSigningIdentity,
  };
}

function closureEntry(
  identity: LocalModuleExecutableIdentity,
  plan: LocalModuleExecutionPlanEntry,
): LocalModuleExecutionClosureEntry {
  return {
    ...identity,
    role: plan.role,
    ...(plan.argumentIndex === undefined ? {} : { argumentIndex: plan.argumentIndex }),
    ...(plan.argumentPrefix ? { argumentPrefix: plan.argumentPrefix } : {}),
    ...(plan.stagedCopy ? { stagedCopy: true } : {}),
  };
}

function resolveReviewedExecutable(name: string): string | undefined {
  if (!name || name.includes("/") || name.includes("\\")) return undefined;
  for (const directory of localModuleReviewedPath().split(process.platform === "win32" ? ";" : ":")) {
    const candidate = join(directory, name);
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Continue through the fixed reviewed search path.
    }
  }
  return undefined;
}

function readExecutableShebang(path: string): string[] {
  try {
    const descriptor = openSync(path, "r");
    try {
      const bytes = Buffer.alloc(4096);
      const count = readSync(descriptor, bytes, 0, bytes.length, 0);
      const line = bytes.subarray(0, count).toString("utf8").split(/\r?\n/, 1)[0] ?? "";
      if (!line.startsWith("#!")) return [];
      return line.slice(2).trim().split(/\s+/).filter(Boolean);
    } finally {
      closeSync(descriptor);
    }
  } catch {
    return [];
  }
}

function planModuleFolderFiles(
  plan: LocalModuleExecutionPlanEntry[],
  folder: string,
  role: LocalModuleExecutionClosureRole,
): void {
  const addFile = (path: string): boolean => {
    try {
      if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return false;
    } catch {
      return false;
    }
    // Not optional: a load target found here that cannot be hashed fails the check.
    plan.push({ path, role });
    return true;
  };

  // JSON runs no code, so data folders' .json files stay out; package.json is read for its main.
  const extensions = [".js", ".node"];
  for (const extension of extensions) addFile(folder + extension);
  const packagePath = join(folder, "package.json");
  if (addFile(packagePath)) {
    let main: unknown;
    try {
      main = JSON.parse(readFileSync(packagePath, "utf8"))?.main;
    } catch {
      // The package file itself is still part of the manifest.
    }
    if (typeof main === "string" && main) {
      const target = resolve(folder, main);
      if (!target.endsWith(".json")) addFile(target);
      for (const extension of extensions) addFile(target + extension);
      for (const extension of extensions) addFile(join(target, "index" + extension));
    }
  }
  for (const extension of extensions) addFile(join(folder, "index" + extension));
}

function planLocalModuleExecutionManifest(config: LocalModuleConfig): LocalModuleExecutionPlanEntry[] {
  const plan: LocalModuleExecutionPlanEntry[] = [];
  const command = statLocalModuleExecutable(config.commandPath);
  const commandShebang = readExecutableShebang(command.realpath);
  plan.push({ path: config.commandPath, role: "command", ...(commandShebang.length > 0 ? { stagedCopy: true } : {}) });
  if (basename(command.realpath) === "env") {
    const selectedInterpreter = config.args[0];
    if (!selectedInterpreter || selectedInterpreter.startsWith("-") || selectedInterpreter.includes("{{")) {
      throw moduleTrustError(
        "MODULE_INTERPRETER_IDENTITY_UNAVAILABLE",
        "Modules that run through /usr/bin/env must name one fixed interpreter as args[0].",
      );
    }
    const resolvedInterpreter = resolveReviewedExecutable(selectedInterpreter);
    if (!resolvedInterpreter) {
      throw moduleTrustError(
        "MODULE_INTERPRETER_IDENTITY_UNAVAILABLE",
        `Interpreter ${selectedInterpreter} was not found on MolBio's fixed reviewed PATH.`,
      );
    }
    plan.push({ path: resolvedInterpreter, role: "interpreter", argumentIndex: 0 });
  }
  const shebang = commandShebang;
  if (shebang.length > 0) {
    const shebangCommand = shebang[0];
    if (!isAbsoluteModuleCommandPath(shebangCommand)) {
      throw moduleTrustError(
        "MODULE_INTERPRETER_IDENTITY_UNAVAILABLE",
        "Executable shebang must name an absolute interpreter path.",
      );
    }
    plan.push({ path: shebangCommand, role: "interpreter" });
    if (basename(shebangCommand) === "env" && shebang[1]) {
      const resolved = resolveReviewedExecutable(shebang[1]);
      if (!resolved) {
        throw moduleTrustError(
          "MODULE_INTERPRETER_IDENTITY_UNAVAILABLE",
          `Shebang interpreter ${shebang[1]} was not found on MolBio's fixed reviewed PATH.`,
        );
      }
      plan.push({ path: resolved, role: "interpreter" });
    }
  }

  for (const [args, probe] of [[config.args, false], [config.probeArgs ?? [], true]] as const) {
    for (const [argumentIndex, argument] of args.entries()) {
      if (argument.includes("{{input}}") || argument.includes("{{output}}")) continue;
      let offset = 0;
      if (argument.startsWith("-")) {
        do { offset = argument.indexOf("=", offset) + 1; }
        while (offset && !isAbsoluteModuleCommandPath(argument.slice(offset)));
        if (!offset && /^-[a-z0-9]/i.test(argument)) offset = 2;
      }
      const argumentPrefix = argument.slice(0, offset);
      const path = argument.slice(offset);
      if (!isAbsoluteModuleCommandPath(path)) continue;
      try {
        const target = statSync(path);
        if (target.isDirectory()) planModuleFolderFiles(plan, path, probe ? "probe-script" : "argument-file");
        if (!target.isFile()) continue;
      } catch {
        // Missing fixed paths remain covered by configSha256.
        continue;
      }
      // Keep legacy staging; new option forms stay at their reviewed realpath.
      const legacyEnvScript = basename(command.realpath) === "env" && argumentIndex === 1;
      plan.push({
        path,
        role: probe ? "probe-script" : argumentIndex === 0 || legacyEnvScript ? "script" : "argument-file",
        argumentIndex,
        ...(argumentPrefix ? { argumentPrefix } : {}),
        ...(!argumentPrefix || /^-[^=]*=$/.test(argumentPrefix) ? { stagedCopy: true } : {}),
        optional: true,
      });
    }
  }

  const launcher = containmentLauncherPath();
  if (launcher) plan.push({ path: launcher, role: "containment-launcher" });
  return plan;
}

function localModuleExecutionManifestFromClosure(
  config: LocalModuleConfig,
  entries: LocalModuleExecutionClosureEntry[],
): LocalModuleExecutionManifest {
  const closure: LocalModuleExecutionClosureEntry[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const key = `${entry.role}\0${entry.argumentIndex ?? ""}\0${entry.requestedPath}\0${entry.realpath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    closure.push(entry);
  }
  return {
    schemaVersion: 1,
    containmentPolicyVersion: LOCAL_MODULE_CONTAINMENT_POLICY_VERSION,
    containmentPolicy: localModuleContainmentPolicy(),
    fixedPath: localModuleReviewedPath(),
    environmentNames: [
      "PATH",
      "HOME",
      "TMPDIR",
      "TMP",
      "TEMP",
      "LANG",
      "LC_ALL",
      ...(config.environmentAllowlist ?? []),
    ].sort(),
    dependencyBoundary: "configured-files-and-launchers",
    closure,
  };
}

function captureLocalModuleExecutionManifest(
  configInput: Partial<LocalModuleConfig>,
  reader: LocalModuleIdentityReader = SYNC_IDENTITY_READER,
): LocalModuleExecutionManifest {
  const config = normalizeLocalModuleConfig(configInput);
  const entries: LocalModuleExecutionClosureEntry[] = [];
  for (const planned of planLocalModuleExecutionManifest(config)) {
    try {
      const stat = statLocalModuleExecutable(planned.path);
      entries.push(closureEntry(
        completeLocalModuleExecutableIdentity(stat, reader.hash(stat.realpath), reader.codeSigningIdentity(stat.realpath)),
        planned,
      ));
    } catch (error) {
      if (!planned.optional) throw error;
    }
  }
  return localModuleExecutionManifestFromClosure(config, entries);
}

async function captureLocalModuleExecutionManifestAsync(
  configInput: Partial<LocalModuleConfig>,
): Promise<LocalModuleExecutionManifest> {
  const config = normalizeLocalModuleConfig(configInput);
  // Yield before any filesystem work so a caller on the render path only
  // schedules this check.
  await Promise.resolve();
  const entries: LocalModuleExecutionClosureEntry[] = [];
  for (const planned of planLocalModuleExecutionManifest(config)) {
    try {
      const stat = statLocalModuleExecutable(planned.path);
      const sha256 = await hashFileSha256Async(stat.realpath);
      const codeSigningIdentity = await readMacCodeSigningIdentityAsync(stat.realpath);
      entries.push(closureEntry(completeLocalModuleExecutableIdentity(stat, sha256, codeSigningIdentity), planned));
    } catch (error) {
      if (!planned.optional) throw error;
    }
  }
  return localModuleExecutionManifestFromClosure(config, entries);
}

export function captureLocalModuleExecutableIdentity(
  configOrPath: Partial<LocalModuleConfig> | string,
): LocalModuleExecutableIdentity {
  const requestedPath = typeof configOrPath === "string"
    ? configOrPath.trim()
    : normalizeLocalModuleConfig(configOrPath).commandPath;
  const stat = statLocalModuleExecutable(requestedPath);
  return completeLocalModuleExecutableIdentity(
    stat,
    hashFileSha256(stat.realpath),
    readMacCodeSigningIdentity(stat.realpath),
  );
}

export function attestLocalModuleConfig(configInput: Partial<LocalModuleConfig>): LocalModuleAttestation {
  const executionManifest = captureLocalModuleExecutionManifest(configInput);
  return {
    configSha256: localModuleConfigSecurityDigest(configInput),
    executable: captureLocalModuleExecutableIdentity(configInput),
    executionManifestSha256: `sha256:${createHash("sha256").update(JSON.stringify(executionManifest), "utf8").digest("hex")}`,
    executionManifest,
  };
}

/**
 * Display-only twin of {@link attestLocalModuleConfig}. It produces the same
 * attestation without blocking the renderer on file hashing or a codesign
 * subprocess. Execution never relies on it: probe, fixture test and run
 * re-attest synchronously immediately before spawn and again after the run.
 */
export async function attestLocalModuleConfigAsync(configInput: Partial<LocalModuleConfig>): Promise<LocalModuleAttestation> {
  const executionManifest = await captureLocalModuleExecutionManifestAsync(configInput);
  const command = executionManifest.closure.find((entry) => entry.role === "command");
  if (!command) {
    throw moduleTrustError("MODULE_EXECUTABLE_IDENTITY_UNAVAILABLE", "Execution manifest has no command entry.");
  }
  return {
    configSha256: localModuleConfigSecurityDigest(configInput),
    executable: completeLocalModuleExecutableIdentity(command, command.sha256, command.codeSigningIdentity),
    executionManifestSha256: `sha256:${createHash("sha256").update(JSON.stringify(executionManifest), "utf8").digest("hex")}`,
    executionManifest,
  };
}

function prepareAttestedInvocation(
  config: LocalModuleConfig,
  args: string[],
  expected: LocalModuleAttestation,
  purpose: "run" | "probe",
  stagingDirectory: string,
): { commandPath: string; args: string[]; assertCurrent: () => void } {
  const assertCurrent = (): void => {
    const current = attestLocalModuleConfig(config);
    if (!localModuleAttestationsEqual(current, expected)) {
      throw moduleTrustError(
        "MODULE_EXECUTABLE_DRIFT",
        "The module execution manifest changed immediately before spawn.",
      );
    }
  };
  assertCurrent();
  const command = expected.executionManifest.closure.find((entry) => entry.role === "command");
  if (!command) {
    throw moduleTrustError("MODULE_EXECUTABLE_IDENTITY_UNAVAILABLE", "Approved execution manifest has no command entry.");
  }
  const pinnedArgs = [...args];
  let pinnedCommand = command.realpath;
  if (command.stagedCopy) {
    pinnedCommand = stageVerifiedManifestFile(command, stagingDirectory, "command");
  }
  for (const entry of expected.executionManifest.closure) {
    const mapsRunArgument = purpose === "run"
      && (entry.role === "script" || entry.role === "argument-file" || entry.role === "interpreter");
    const mapsProbeArgument = purpose === "probe" && entry.role === "probe-script";
    if ((!mapsRunArgument && !mapsProbeArgument) || entry.argumentIndex === undefined) continue;
    if (entry.argumentIndex >= pinnedArgs.length) {
      throw moduleTrustError("MODULE_EXECUTABLE_DRIFT", "Approved argument-file index is no longer present.");
    }
    // Stage copied entries; pin the others to their reviewed realpath.
    pinnedArgs[entry.argumentIndex] = (entry.argumentPrefix ?? "") + (entry.stagedCopy
      ? stageVerifiedManifestFile(entry, stagingDirectory, `${purpose}-${entry.argumentIndex}`)
      : entry.realpath);
  }
  return { commandPath: pinnedCommand, args: pinnedArgs, assertCurrent };
}

function assertAttestedExecutionStillCurrent(
  config: LocalModuleConfig,
  expected: LocalModuleAttestation,
): void {
  if (localModuleConfigSecurityDigest(config) !== expected.configSha256) {
    throw moduleTrustError("MODULE_EXECUTABLE_DRIFT", "The module config changed while the command was running.");
  }
  for (const reviewed of expected.executionManifest.closure) {
    let current: LocalModuleExecutableIdentity;
    try {
      current = captureLocalModuleExecutableIdentity(reviewed.requestedPath);
    } catch {
      throw moduleTrustError("MODULE_EXECUTABLE_DRIFT", "A reviewed execution-manifest file disappeared while the command was running.");
    }
    if (JSON.stringify(current) !== JSON.stringify({
      requestedPath: reviewed.requestedPath,
      lstatType: reviewed.lstatType,
      realpath: reviewed.realpath,
      size: reviewed.size,
      mtimeMs: reviewed.mtimeMs,
      sha256: reviewed.sha256,
      codeSigningIdentity: reviewed.codeSigningIdentity,
    })) {
      throw moduleTrustError("MODULE_EXECUTABLE_DRIFT", "A reviewed execution-manifest file changed while the command was running.");
    }
  }
}

function stageVerifiedManifestFile(
  entry: LocalModuleExecutionClosureEntry,
  stagingDirectory: string,
  label: string,
): string {
  const safeLabel = label.replace(/[^A-Za-z0-9._-]/g, "_");
  const destination = join(stagingDirectory, `.molbio-reviewed-${safeLabel}-${basename(entry.realpath)}`);
  let sourceDescriptor: number | undefined;
  let destinationDescriptor: number | undefined;
  try {
    sourceDescriptor = openSync(
      entry.realpath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
    );
    const sourceStat = fstatSync(sourceDescriptor);
    if (!sourceStat.isFile()) {
      throw moduleTrustError("MODULE_EXECUTABLE_DRIFT", "A reviewed script/helper is no longer a regular file.");
    }
    const bytes = readFileSync(sourceDescriptor);
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    if (sourceStat.size !== entry.size || digest !== entry.sha256) {
      throw moduleTrustError("MODULE_EXECUTABLE_DRIFT", "A reviewed script/helper changed before it could be staged.");
    }
    destinationDescriptor = openSync(
      destination,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      0o500,
    );
    writeFileSync(destinationDescriptor, bytes);
    fsyncSync(destinationDescriptor);
    closeSync(destinationDescriptor);
    destinationDescriptor = undefined;
    chmodSync(destination, 0o500);
    if (hashFileSha256(destination) !== entry.sha256) {
      throw moduleTrustError("MODULE_EXECUTABLE_DRIFT", "The private reviewed script copy failed verification.");
    }
    return destination;
  } catch (error) {
    try { unlinkSync(destination); } catch { /* No staged file to remove. */ }
    throw error;
  } finally {
    if (sourceDescriptor !== undefined) closeSync(sourceDescriptor);
    if (destinationDescriptor !== undefined) closeSync(destinationDescriptor);
  }
}

export function localModuleApprovalReadiness(
  configInput: Partial<LocalModuleConfig>,
  options: LocalModuleValidationOptions = {},
): LocalModuleApprovalReadiness {
  const config = normalizeLocalModuleConfig(configInput);
  const validation = validateLocalModuleConfig(config, options);
  const configured = localModuleCommandConfigured(config);
  let currentAttestation: LocalModuleAttestation | undefined;
  let attestationFailed = false;
  try {
    if (configured && validation.ok) currentAttestation = attestLocalModuleConfig(config);
  } catch {
    attestationFailed = true;
  }
  return localModuleReadinessFromAttestation(
    config, validation, configured, currentAttestation, attestationFailed,
    localModuleFixtureEvidenceCurrent(config),
  );
}

/**
 * Display-status twin of {@link localModuleApprovalReadiness}: identical
 * stages, with hashing and code-signature reads off the calling task. Use it
 * to render status; every authorization boundary (approve, probe, test, run,
 * agent exposure) still calls the synchronous predicate at the moment it acts.
 */
export async function localModuleApprovalReadinessAsync(
  configInput: Partial<LocalModuleConfig>,
  options: LocalModuleValidationOptions = {},
): Promise<LocalModuleApprovalReadiness> {
  const config = normalizeLocalModuleConfig(configInput);
  await Promise.resolve();
  const validation = validateLocalModuleConfig(config, options);
  const configured = localModuleCommandConfigured(config);
  let currentAttestation: LocalModuleAttestation | undefined;
  let attestationFailed = false;
  try {
    if (configured && validation.ok) currentAttestation = await attestLocalModuleConfigAsync(config);
  } catch {
    attestationFailed = true;
  }
  return localModuleReadinessFromAttestation(
    config, validation, configured, currentAttestation, attestationFailed,
    await localModuleFixtureEvidenceCurrentAsync(config),
  );
}

function localModuleCommandConfigured(config: LocalModuleConfig): boolean {
  return !!config.commandPath
    && isAbsoluteModuleCommandPath(config.commandPath)
    && existsSync(config.commandPath);
}

function localModuleReadinessFromAttestation(
  config: LocalModuleConfig,
  validation: LocalModuleValidationResult,
  configured: boolean,
  currentAttestation: LocalModuleAttestation | undefined,
  attestationFailed: boolean,
  fixtureEvidenceCurrent: boolean,
): LocalModuleApprovalReadiness {
  const errors: string[] = [];
  if (attestationFailed) errors.push("Executable identity could not be verified.");
  const attestationCurrent = !!currentAttestation
    && !!config.approval
    && deviceApproved(config.approval)
    && localModuleAttestationsEqual(currentAttestation, config.approval);
  if (!configured) errors.push("An existing absolute command path is required.");
  if (!validation.ok) errors.push(...validation.errors);
  if (config.approval && !attestationCurrent) {
    errors.push("Approval is stale because the module config or executable identity changed.");
  }
  const probed = attestationCurrent && !!config.approval?.probedAt;
  const fixtureTested = probed && fixtureEvidenceCurrent && !!config.approval?.fixtureTestedAt;
  if (probed && !!config.approval?.fixtureTestedAt && !fixtureEvidenceCurrent) {
    errors.push(STALE_FIXTURE_EVIDENCE);
  }
  const localApproved = fixtureTested && !!config.approval?.localApprovedAt;
  const agentApproved = localApproved && !!config.approval?.agentApprovedAt;
  return {
    configured,
    validated: validation.ok,
    attestationCurrent,
    probed,
    fixtureTested,
    localApproved,
    agentApproved,
    errors,
    currentAttestation,
  };
}

export type LocalModuleApprovalStage = "probe" | "fixture-test" | "local-approve" | "agent-approve";

/**
 * Record one approval stage only after re-checking the exact executable and
 * canonical config. A supplied run attestation is also compared so replacement
 * during/after an async probe or fixture test fails closed.
 */
export function recordLocalModuleApprovalEvidence(
  configInput: Partial<LocalModuleConfig>,
  stage: LocalModuleApprovalStage,
  at = new Date().toISOString(),
  observedAttestation?: LocalModuleAttestation,
  options: LocalModuleValidationOptions & { fixtureEvidence?: LocalModuleFixtureEvidence } = {},
): LocalModuleConfig {
  const config = normalizeLocalModuleConfig(configInput);
  const validation = validateLocalModuleConfig(config, options);
  if (!validation.ok) {
    throw moduleTrustError("MODULE_CONFIG_INVALID", validation.errors.join("; "));
  }
  const current = attestLocalModuleConfig(config);
  if (observedAttestation && !localModuleAttestationsEqual(current, observedAttestation)) {
    throw moduleTrustError("MODULE_EXECUTABLE_DRIFT", "The module config or executable changed while evidence was being collected.");
  }
  const unchanged = config.approval && localModuleAttestationsEqual(current, config.approval) ? config.approval : undefined;
  const existing = unchanged && deviceApproved(unchanged)
    ? unchanged
    : undefined;
  const approval: LocalModuleApprovalRecord = {
    ...current,
    probedAt: existing?.probedAt,
    fixtureTestedAt: existing?.fixtureTestedAt,
    localApprovedAt: existing?.localApprovedAt,
    agentApprovedAt: existing?.agentApprovedAt,
    fixtureEvidence: existing?.fixtureEvidence,
  };
  if (stage === "probe") approval.probedAt = at;
  if (stage === "fixture-test") {
    if (!approval.probedAt) throw moduleTrustError("MODULE_PROBE_REQUIRED", "Probe this exact adapter before fixture testing it.");
    if (requiresBoundFixtureEvidence(config) && !options.fixtureEvidence) {
      throw moduleTrustError("MODULE_FIXTURE_EVIDENCE_REQUIRED", "GuideScan2 must bind its fixture test to the current index files.");
    }
    approval.fixtureEvidence = options.fixtureEvidence
      ? normalizeLocalModuleFixtureEvidence(options.fixtureEvidence)
      : undefined;
    if (options.fixtureEvidence && !approval.fixtureEvidence) {
      throw moduleTrustError("MODULE_FIXTURE_EVIDENCE_INVALID", "The fixture file identity evidence is invalid.");
    }
    approval.fixtureTestedAt = at;
  }
  if (stage === "local-approve") {
    if (!approval.probedAt || !approval.fixtureTestedAt) {
      throw moduleTrustError("MODULE_FIXTURE_TEST_REQUIRED", "Probe and fixture-test this exact adapter before local approval.");
    }
    approval.localApprovedAt = at;
  }
  if (stage === "agent-approve") {
    if (!approval.probedAt || !approval.fixtureTestedAt || !approval.localApprovedAt) {
      throw moduleTrustError("MODULE_LOCAL_APPROVAL_REQUIRED", "Complete local approval before approving this adapter for agents.");
    }
    approval.agentApprovedAt = at;
  }
  if (stage !== "probe" && !localModuleFixtureEvidenceCurrent({ ...config, approval })) {
    throw moduleTrustError("MODULE_FIXTURE_TEST_REQUIRED", STALE_FIXTURE_EVIDENCE);
  }
  approval.deviceSeals = [localModuleApprovalDigest(approval)];
  return { ...config, approval };
}

/** Finalize an MCP draft after a human initiated and reviewed its probe/test. */
export function approveLocalModuleAgentDraft(
  configInput: Partial<LocalModuleConfig>,
  evidence: {
    probe: LocalModuleHealthCheck;
    fixtureTest: Pick<LocalModuleRunResult, "ok" | "completedAt" | "attestation" | "errorCode"> & {
      fixtureEvidence?: LocalModuleFixtureEvidence;
    };
    fixtureSummary: string;
  },
  options: LocalModuleValidationOptions = {},
): LocalModuleConfig {
  const config = normalizeLocalModuleConfig(configInput);
  if (!config.agentDraft || config.agentDraft.status !== "pending") {
    throw moduleTrustError("MODULE_DRAFT_NOT_PENDING", "Only a pending agent-submitted draft can be approved.");
  }
  const submittedConfigSha256 = localModuleConfigSecurityDigest(config);
  if (config.agentDraft.submittedConfigSha256 !== submittedConfigSha256
    || config.agentDraft.validationErrors.length > 0) {
    throw moduleTrustError("MODULE_DRAFT_CHANGED", "The submitted config changed or has validation errors. Review the current draft before approving it.");
  }
  if (!evidence.probe.ok || !evidence.probe.attestation) {
    throw moduleTrustError("MODULE_PROBE_REQUIRED", "A successful probe of this exact module draft is required before approval.");
  }
  if (!evidence.fixtureTest.ok || !evidence.fixtureTest.attestation) {
    throw moduleTrustError("MODULE_FIXTURE_TEST_REQUIRED", "A successful fixture test of this exact module draft is required before approval.");
  }
  const candidate = { ...config, enabled: true, agentEnabled: true };
  const validation = validateLocalModuleConfig(candidate, options);
  if (!validation.ok) {
    throw moduleTrustError("MODULE_CONFIG_INVALID", validation.errors.join("; "));
  }
  const probed = recordLocalModuleApprovalEvidence(
    candidate,
    "probe",
    evidence.probe.checkedAt,
    evidence.probe.attestation,
    options,
  );
  const fixtureTested = recordLocalModuleApprovalEvidence(
    probed,
    "fixture-test",
    evidence.fixtureTest.completedAt,
    evidence.fixtureTest.attestation,
    { ...options, fixtureEvidence: evidence.fixtureTest.fixtureEvidence },
  );
  const locallyApproved = recordLocalModuleApprovalEvidence(fixtureTested, "local-approve", undefined, undefined, options);
  const agentApproved = recordLocalModuleApprovalEvidence(locallyApproved, "agent-approve", undefined, undefined, options);
  const approvedConfigSha256 = localModuleConfigSecurityDigest(agentApproved);
  return {
    ...agentApproved,
    enabled: true,
    agentEnabled: true,
    agentDraft: {
      ...config.agentDraft,
      status: "approved",
      reviewGeneration: config.agentDraft.reviewGeneration + 1,
      submittedConfigSha256: approvedConfigSha256,
      approvedConfigSha256,
      validationErrors: [],
      probeResult: {
        ok: evidence.probe.ok,
        status: evidence.probe.status,
        checkedAt: evidence.probe.checkedAt,
        message: evidence.probe.message,
        ...(evidence.probe.version ? { version: evidence.probe.version } : {}),
        ...(evidence.probe.command ? { command: evidence.probe.command } : {}),
        ...(evidence.probe.durationMs === undefined ? {} : { durationMs: evidence.probe.durationMs }),
      },
      fixtureTestResult: {
        ok: evidence.fixtureTest.ok,
        completedAt: evidence.fixtureTest.completedAt,
        message: evidence.fixtureSummary,
      },
    },
  };
}

export function clearLocalModuleAgentApproval(configInput: Partial<LocalModuleConfig>): LocalModuleConfig {
  const config = normalizeLocalModuleConfig(configInput);
  if (config.approval) {
    const approved = deviceApproved(config.approval);
    config.approval = { ...config.approval, agentApprovedAt: undefined };
    if (approved) config.approval.deviceSeals = [localModuleApprovalDigest(config.approval)];
  }
  return config;
}

/** Disable execution and revoke approvals while retaining probe/test evidence. */
export function revokeLocalModuleExecutionApproval(configInput: Partial<LocalModuleConfig>): LocalModuleConfig {
  const config = normalizeLocalModuleConfig(configInput);
  const approval = config.approval
    ? { ...config.approval, localApprovedAt: undefined, agentApprovedAt: undefined, deviceSeals: undefined }
    : undefined;
  return { ...config, enabled: false, agentEnabled: false, approval };
}

function hashFileSha256(path: string): string {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const descriptor = openSync(path, "r");
  try {
    let bytesRead = 0;
    do {
      bytesRead = readSync(descriptor, buffer, 0, buffer.byteLength, null);
      if (bytesRead > 0) hash.update(buffer.subarray(0, bytesRead));
    } while (bytesRead > 0);
  } finally {
    closeSync(descriptor);
  }
  return `sha256:${hash.digest("hex")}`;
}

async function hashFileSha256Async(path: string): Promise<string> {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const handle = await openFileAsync(path, "r");
  try {
    let bytesRead = 0;
    do {
      ({ bytesRead } = await handle.read(buffer, 0, buffer.byteLength, null));
      if (bytesRead > 0) hash.update(buffer.subarray(0, bytesRead));
    } while (bytesRead > 0);
  } finally {
    await handle.close();
  }
  return `sha256:${hash.digest("hex")}`;
}

function readBoundedDescriptorText(descriptor: number, maxBytes: number): string {
  const chunks: Buffer[] = [];
  const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1));
  let totalBytes = 0;
  for (;;) {
    // Read one byte beyond the advertised cap so a file that grows after the
    // fstat check cannot turn result collection into an unbounded allocation.
    const remaining = maxBytes + 1 - totalBytes;
    if (remaining <= 0) {
      throw new Error(`Module output file exceeded ${maxBytes} bytes.`);
    }
    const bytesRead = readSync(descriptor, buffer, 0, Math.min(buffer.byteLength, remaining), null);
    if (bytesRead === 0) break;
    totalBytes += bytesRead;
    if (totalBytes > maxBytes) {
      throw new Error(`Module output file exceeded ${maxBytes} bytes.`);
    }
    chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
  }
  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

function readMacCodeSigningIdentity(path: string): string | undefined {
  if (process.platform !== "darwin" || !existsSync("/usr/bin/codesign")) return undefined;
  const result = spawnSync("/usr/bin/codesign", ["-d", "--verbose=4", path], {
    encoding: "utf8",
    timeout: 1500,
    maxBuffer: 64 * 1024,
    env: { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" },
    windowsHide: true,
  });
  if (result.status !== 0) return undefined;
  return parseMacCodeSigningIdentity(`${result.stdout ?? ""}\n${result.stderr ?? ""}`);
}

function readMacCodeSigningIdentityAsync(path: string): Promise<string | undefined> {
  if (process.platform !== "darwin" || !existsSync("/usr/bin/codesign")) return Promise.resolve(undefined);
  return new Promise((resolveIdentity) => {
    execFile("/usr/bin/codesign", ["-d", "--verbose=4", path], {
      encoding: "utf8",
      timeout: 1500,
      maxBuffer: 64 * 1024,
      env: { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" },
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error) {
        resolveIdentity(undefined);
        return;
      }
      resolveIdentity(parseMacCodeSigningIdentity(`${stdout ?? ""}\n${stderr ?? ""}`));
    });
  });
}

function parseMacCodeSigningIdentity(output: string): string | undefined {
  const identifier = output.match(/^Identifier=(.+)$/m)?.[1]?.trim();
  const team = output.match(/^TeamIdentifier=(.+)$/m)?.[1]?.trim();
  const authority = output.match(/^Authority=(.+)$/m)?.[1]?.trim();
  const parts = [identifier && `identifier=${identifier}`, team && `team=${team}`, authority && `authority=${authority}`].filter(Boolean);
  return parts.length > 0 ? parts.join(";") : undefined;
}

function localModuleAttestationsEqual(
  left: LocalModuleAttestation,
  right: LocalModuleAttestation,
): boolean {
  return left.configSha256 === right.configSha256
    && left.executionManifestSha256 === right.executionManifestSha256
    && JSON.stringify(left.executable) === JSON.stringify(right.executable)
    && JSON.stringify(left.executionManifest) === JSON.stringify(right.executionManifest);
}

function moduleTrustError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

/**
 * Identity of the editable adapter state that an async probe/test ran against.
 * Prior health/run evidence and display-only update timestamps are excluded so
 * the result can append its own evidence, while any replacement/configuration
 * change (including enable and agent-exposure gates) invalidates the result.
 */
export function localModuleConfigSnapshotKey(configInput: Partial<LocalModuleConfig>): string {
  const config = normalizeLocalModuleConfig(configInput);
  return JSON.stringify({
    configSha256: localModuleConfigSecurityDigest(config),
    enabled: config.enabled,
    agentEnabled: config.agentEnabled,
    approval: config.approval ?? null,
  });
}

/** Exact exposure predicate shared by Module Manager and the HTTP bridge. */
export function isLocalModuleAgentExposed(
  configInput: Partial<LocalModuleConfig>,
  options: LocalModuleValidationOptions = {},
): boolean {
  const config = normalizeLocalModuleConfig(configInput);
  if (!config.enabled || !config.agentEnabled) return false;
  const readiness = localModuleApprovalReadiness(config, options);
  return readiness.configured
    && readiness.validated
    && readiness.attestationCurrent
    && readiness.probed
    && readiness.fixtureTested
    && readiness.localApproved
    && readiness.agentApproved;
}

export function isLocalModuleLocallyApproved(
  configInput: Partial<LocalModuleConfig>,
  options: LocalModuleValidationOptions = {},
): boolean {
  const config = normalizeLocalModuleConfig(configInput);
  if (!config.enabled) return false;
  const readiness = localModuleApprovalReadiness(config, options);
  return readiness.configured
    && readiness.validated
    && readiness.attestationCurrent
    && readiness.probed
    && readiness.fixtureTested
    && readiness.localApproved;
}

function truncateProbeOutput(value: string): string {
  const text = String(value ?? "").trim();
  return text.length <= 2000 ? text : `${text.slice(0, 2000)}...`;
}

function extractProbeVersion(text: string): string | undefined {
  const match = text.match(/\b(?:v(?:ersion)?\s*)?(\d+(?:\.\d+){1,3}(?:[-+._a-z0-9]*)?)\b/i);
  return match?.[1];
}

export function buildMsaBackendProfiles(
  configs: LocalModuleConfig[],
  options: LocalModuleValidationOptions = {},
): MsaBackendProfile[] {
  const msaModules = configs
    .map((config) => normalizeLocalModuleConfig(config))
    .filter((config) => config.kind === "msa" || config.toolClass === "msa");
  const profiles: MsaBackendProfile[] = [BUILTIN_MSA_BACKEND];
  for (const config of msaModules) {
    profiles.push({
      id: `module:${config.id}`,
      label: config.label,
      description: config.description,
      type: inferMsaBackendType(config),
      moduleId: config.id,
      enabled: isLocalModuleLocallyApproved(config, options),
      agentEnabled: isLocalModuleAgentExposed(config, options),
      commandPath: config.commandPath,
      args: config.args,
      toolClass: config.toolClass,
      capabilities: config.capabilities,
      reportKind: config.reportKind,
      inputBinding: config.inputBinding,
      outputBinding: config.outputBinding,
      outputFormat: config.outputFormat === "clustal" || config.outputFormat === "stockholm" ? config.outputFormat : "aligned-fasta",
      timeoutMs: config.timeoutMs,
    });
  }
  return profiles;
}

export {
  builtinModuleRecipeConfigs,
  buildModuleAgentPrompt,
  mergeMissingModuleRecipeDrafts,
  moduleRecipeCatalog,
  moduleRecipeIds,
};
export type { ModuleRecipe } from "./module-recipes";

export function builtinMsaModuleConfigs(now = new Date().toISOString()): LocalModuleConfig[] {
  const order = ["mafft", "muscle", "clustal-omega", "kalign", "aries-protein"];
  return builtinModuleRecipeConfigs(now).filter((config) => config.kind === "msa")
    .sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
}

/**
 * Build the complete child environment. It intentionally does not spread
 * process.env: adapters receive a constrained home/temp directory, a usable
 * executable search path, locale, and only names the reviewed config requests.
 */
export function buildLocalModuleEnvironment(
  configInput: Partial<LocalModuleConfig>,
  constrainedDirectory: string,
): NodeJS.ProcessEnv {
  const config = normalizeLocalModuleConfig(configInput);
  const env: NodeJS.ProcessEnv = {
    PATH: localModuleReviewedPath(),
    HOME: constrainedDirectory,
    TMPDIR: constrainedDirectory,
    TMP: constrainedDirectory,
    TEMP: constrainedDirectory,
    LANG: process.env.LANG || "C.UTF-8",
    LC_ALL: process.env.LC_ALL || process.env.LANG || "C.UTF-8",
  };
  for (const name of config.environmentAllowlist ?? []) {
    if (!ENVIRONMENT_VARIABLE_RE.test(name) || isForbiddenEnvironmentVariable(name)) continue;
    const value = process.env[name];
    if (value != null) env[name] = value;
  }
  return env;
}

export async function runLocalModuleCommand(
  configInput: Partial<LocalModuleConfig>,
  input: LocalModuleRunInput,
  options: LocalModuleRunOptions = {},
): Promise<LocalModuleRunResult> {
  const validation = validateLocalModuleConfig(configInput, options);
  const config = validation.normalized ?? normalizeLocalModuleConfig(configInput);
  const startedAt = new Date().toISOString();
  const start = Date.now();
  if (!config.enabled && options.purpose !== "fixture-test") {
    return localModuleFailure(config, startedAt, start, "disabled", ["Module is disabled."]);
  }
  if (!validation.ok) {
    return localModuleFailure(config, startedAt, start, "failed", validation.errors);
  }
  let runAttestation: LocalModuleAttestation | undefined;
  if (options.requireLocalApproval && !options.requireAgentApproval) {
    const readiness = localModuleApprovalReadiness(config, options);
    if (!isLocalModuleLocallyApproved(config, options) || !readiness.currentAttestation) {
      return localModuleFailure(
        config,
        startedAt,
        start,
        "failed",
        readiness.errors.length > 0
          ? readiness.errors
          : ["The module is not approved for local execution."],
        "MODULE_LOCAL_APPROVAL_REQUIRED",
      );
    }
    runAttestation = readiness.currentAttestation;
  }
  if (options.requireAgentApproval) {
    const readiness = localModuleApprovalReadiness(config, options);
    if (!isLocalModuleAgentExposed(config, options) || !readiness.currentAttestation) {
      return localModuleFailure(
        config,
        startedAt,
        start,
        "failed",
        readiness.errors.length > 0
          ? readiness.errors
          : ["The module is not approved for agent execution."],
        "MODULE_AGENT_APPROVAL_REQUIRED",
      );
    }
    runAttestation = readiness.currentAttestation;
  }
  if (options.purpose === "fixture-test") {
    const readiness = localModuleApprovalReadiness(config, options);
    if (!readiness.probed || !readiness.currentAttestation) {
      return localModuleFailure(config, startedAt, start, "failed", [
        "Probe this exact adapter before running its fixture test.",
      ], "MODULE_PROBE_REQUIRED");
    }
    runAttestation = readiness.currentAttestation;
  }
  if (!runAttestation) {
    try {
      runAttestation = attestLocalModuleConfig(config);
    } catch (error) {
      const trustError = error as { code?: string; message?: string };
      return localModuleFailure(
        config,
        startedAt,
        start,
        "failed",
        [sanitizeLocalModuleDiagnostic(trustError.message ?? String(error))],
        trustError.code ?? "MODULE_EXECUTION_MANIFEST_UNAVAILABLE",
      );
    }
  }
  if (config.inputBinding?.mode === "argument"
    && Buffer.byteLength(input.text, "utf8") > MAX_ARGUMENT_INPUT_BYTES) {
    return localModuleFailure(config, startedAt, start, "failed", [
      `Argument input is ${Buffer.byteLength(input.text, "utf8")} bytes; the safe limit is ${MAX_ARGUMENT_INPUT_BYTES}. Use file or stdin input mode for larger or sensitive sequence payloads.`,
    ]);
  }

  if (config.id === "blast-local" && /[^ACGTURYKMSWBDHVN\s]/i.test(input.text.replace(/^>.*$/gm, ""))) {
    return localModuleFailure(config, startedAt, start, "failed", [
      "The query is not DNA. BLAST+ (local database) searches with DNA sequences only.",
    ]);
  }

  const tmpDir = mkdtempSync(join(tmpdir(), "molbio-module-"));
  try {
    const inputPath = containedTempPath(tmpDir, config.inputBinding?.filename ?? input.filename ?? inputFilenameForFormat(config.inputFormat));
    const outputPath = containedTempPath(tmpDir, config.outputBinding?.filename ?? outputFilenameForFormat(config.outputFormat));
    writeFileSync(inputPath, input.text, "utf8");

    const inputPlaceholder = config.inputBinding?.mode === "argument" ? input.text : inputPath;
    // Kalign defaults to RNA scoring for nucleotides. Resolve only an explicitly
    // reviewed type argument, leaving other adapters and existing commands intact.
    let msaType: "dna" | "rna" | "protein" | undefined;
    if (config.args.includes("{{msaType}}")) {
      const { resolveMsaConfiguration, formatMsaAlphabetLabel } = await import("../plasmid/msa");
      const rows = [{ name: "input", sequence: input.text.replace(/^[ \t]*[>;].*$/gm, "") }];
      const { alphabet } = resolveMsaConfiguration(rows, input.msaAlphabet);
      msaType = alphabet === "protein" ? "protein" : formatMsaAlphabetLabel(rows, alphabet) === "RNA" ? "rna" : "dna";
    }
    const args = config.args.map((arg) => arg === "{{msaType}}" && msaType ? msaType : arg
      .split("{{input}}").join(inputPlaceholder)
      .split("{{output}}").join(outputPath));
    // blastn reads a database path with a space only inside double quotes. Quote it when that database
    // exists and its first word is not a database, so a space-separated list of names still reaches blastn as typed.
    const dbAt = config.id === "blast-local" && /^(?:blastn|tblast[nx])(?:\.exe)?$/.test(basename(config.commandPath))
      ? config.args.indexOf("-db") + 1 : 0;
    const dbArg = args[dbAt] ?? "";
    const isDb = (prefix: string) => [".nin", ".nal"].some((end) => existsSync(prefix + end));
    if (dbAt > 0 && isAbsolute(dbArg) && /\s/.test(dbArg) && isDb(dbArg) && !isDb(dbArg.split(/\s/)[0])) {
      args[dbAt] = `"${dbArg}"`;
    }
    const pathErrors = options.vaultRoot ? localModuleVaultPathErrors(config, options.vaultRoot, tmpDir) : [];
    if (pathErrors.length) throw moduleTrustError("MODULE_CONFIG_INVALID", pathErrors.join("; "));
    const invocation = prepareAttestedInvocation(config, args, runAttestation, "run", tmpDir);
    const result = await (options.scope ?? defaultLocalModuleRunScope).run(
      (signal) => spawnBounded(
        invocation.commandPath,
        invocation.args,
        config.inputBinding?.mode === "stdin" ? input.text : null,
        config.timeoutMs,
        MAX_OUTPUT_BYTES,
        signal,
        config.outputBinding?.mode === "file" ? outputPath : undefined,
        buildLocalModuleEnvironment(config, tmpDir),
        () => {
          invocation.assertCurrent();
          if (options.readCurrentConfig) {
            const current = options.readCurrentConfig();
            if (!current?.enabled
              || localModuleConfigSecurityDigest(current) !== runAttestation.configSha256
              || !current.approval?.localApprovedAt
              || !deviceApproved(current.approval)
              || !localModuleAttestationsEqual(current.approval, runAttestation)) {
              throw moduleTrustError("MODULE_LOCAL_APPROVAL_REQUIRED", "Module is disabled.");
            }
          }
        },
      ),
      options.signal,
    );
    const stdout = result.stdout ?? "";
    const stderr = sanitizeLocalModuleDiagnostic(result.stderr ?? "");
    const expectsOutputFile = config.outputBinding?.mode === "file";
    if (expectsOutputFile && !existsSync(outputPath)) {
      const diagnosticStdout = sanitizeLocalModuleDiagnostic(stdout);
      return {
        ok: false,
        status: "failed",
        moduleId: config.id,
        label: config.label,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: Date.now() - start,
        stdout: diagnosticStdout,
        stderr,
        outputText: diagnosticStdout,
        warnings: validation.warnings,
        errors: [`Module completed but did not create expected output file: ${basename(outputPath)}`],
        inputBinding: config.inputBinding,
        outputBinding: config.outputBinding,
      };
    }
    let outputText = stdout;
    if (expectsOutputFile) {
      const outputEntry = lstatSync(outputPath);
      if (!outputEntry.isFile() || outputEntry.isSymbolicLink()) {
        const diagnosticStdout = sanitizeLocalModuleDiagnostic(stdout);
        return {
          ok: false,
          status: "failed",
          moduleId: config.id,
          label: config.label,
          startedAt,
          completedAt: new Date().toISOString(),
          durationMs: Date.now() - start,
          stdout: diagnosticStdout,
          stderr,
          outputText: diagnosticStdout,
          warnings: validation.warnings,
          errors: [`Module output path is not a regular non-symbolic file: ${basename(outputPath)}`],
          inputBinding: config.inputBinding,
          outputBinding: config.outputBinding,
        };
      }
      const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
      const outputDescriptor = openSync(outputPath, fsConstants.O_RDONLY | noFollow);
      try {
        const outputStat = fstatSync(outputDescriptor);
        if (!outputStat.isFile()) {
          throw new Error(`Module output path is not a regular file: ${basename(outputPath)}`);
        }
        if (outputEntry.dev !== outputStat.dev || outputEntry.ino !== outputStat.ino) {
          throw new Error(`Module output path changed before it could be collected: ${basename(outputPath)}`);
        }
        if (outputStat.size > MAX_OUTPUT_BYTES) {
          const diagnosticStdout = sanitizeLocalModuleDiagnostic(stdout);
          return {
            ok: false,
            status: "failed",
            moduleId: config.id,
            label: config.label,
            startedAt,
            completedAt: new Date().toISOString(),
            durationMs: Date.now() - start,
            stdout: diagnosticStdout,
            stderr,
            outputText: diagnosticStdout,
            warnings: validation.warnings,
            errors: [`Module output file exceeded ${MAX_OUTPUT_BYTES} bytes.`],
            inputBinding: config.inputBinding,
            outputBinding: config.outputBinding,
          };
        }
        // Read from the already-verified descriptor so the adapter cannot swap
        // the path to a symlink between validation and result collection. The
        // descriptor reader enforces the same cap again in case a detached
        // descendant keeps appending after the command itself exits.
        outputText = readBoundedDescriptorText(outputDescriptor, MAX_OUTPUT_BYTES);
      } finally {
        closeSync(outputDescriptor);
      }
    }
    try {
      assertAttestedExecutionStillCurrent(config, runAttestation);
    } catch {
      return localModuleFailure(
        config,
        startedAt,
        start,
        "failed",
        ["The module config or configured execution-manifest file changed while the command was running."],
        "MODULE_EXECUTABLE_DRIFT",
      );
    }
    const afterAttestation = runAttestation;
    return {
      ok: true,
      status: "succeeded",
      moduleId: config.id,
      label: config.label,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: Date.now() - start,
      stdout,
      stderr,
      outputText,
      warnings: validation.warnings,
      errors: [],
      inputBinding: config.inputBinding,
      outputBinding: config.outputBinding,
      attestation: afterAttestation,
    };
  } catch (err) {
    const execErr = err as { stdout?: string; stderr?: string; message?: string; name?: string; code?: string };
    const dbIndex = config.args.indexOf("-db");
    const db = config.args[dbIndex + 1];
    if (config.id === "blast-local" && dbIndex >= 0 && db
      && /No alias or index file found for nucleotide database/.test(execErr.stderr ?? "")) {
      // makeblastdb refuses an -out path with a space, so such a database is built from inside its folder.
      const folder = dirname(db);
      const name = basename(db).replace(/\s+/g, "-");
      const build = /\s/.test(db) ? `in its folder with cd "${folder}" && makeblastdb -in sequences.fasta -dbtype nucl -out ${name}` : `with makeblastdb -in sequences.fasta -dbtype nucl -out ${db}`;
      const next = name === basename(db) ? "or put your database" : `then put ${join(folder, name)}`;
      const note = /\s/.test(folder)
        ? ' In that folder, makeblastdb may print "No alias or index file found" and end with an error status, although it has built the database.'
        : "";
      execErr.message = `BLAST+ found no nucleotide database at ${db}. Build one ${build}, ${next} after -db in Edit command and arguments.${note}`;
      try {
        if (statSync(db).isFile()) execErr.message = `${db} is a file, not a database name. Build the database under a name of its own (makeblastdb -in sequences.fasta -dbtype nucl -out mydb) and put the full path of that name after -db in Edit command and arguments.`;
      } catch { /* Keep the missing-database hint. */ }
    }
    return {
      ok: false,
      status: execErr.code === "LOCAL_MODULE_CANCELLED"
        ? "cancelled"
        : execErr.name === "AbortError" ? "timeout" : "failed",
      moduleId: config.id,
      label: config.label,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: Date.now() - start,
      stdout: sanitizeLocalModuleDiagnostic(execErr.stdout ?? ""),
      stderr: sanitizeLocalModuleDiagnostic(execErr.stderr ?? ""),
      outputText: sanitizeLocalModuleDiagnostic(execErr.stdout ?? ""),
      warnings: validation.warnings,
      errors: [execErr.code === "LOCAL_MODULE_CANCELLED"
        ? "Cancelled."
        : execErr.name === "AbortError"
        ? `Module timed out after ${config.timeoutMs} ms.`
        : sanitizeLocalModuleDiagnostic(execErr.message ?? String(err))],
      errorCode: execErr.code,
      inputBinding: config.inputBinding,
      outputBinding: config.outputBinding,
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function localModuleFailure(
  config: LocalModuleConfig,
  startedAt: string,
  startMs: number,
  status: LocalModuleRunStatus,
  errors: string[],
  errorCode?: string,
): LocalModuleRunResult {
  return {
    ok: false,
    status,
    moduleId: config.id,
    label: config.label,
    startedAt,
    completedAt: new Date().toISOString(),
    durationMs: Date.now() - startMs,
    stdout: "",
    stderr: "",
    outputText: "",
    warnings: [],
    errors,
    errorCode,
  };
}

function containedTempPath(tmpDir: string, filename: string): string {
  const resolvedDir = resolve(tmpDir);
  const resolvedPath = resolve(resolvedDir, filename);
  const rel = relative(resolvedDir, resolvedPath);
  if (rel === "" || rel.startsWith("..") || rel.includes(`..${sep}`) || rel.startsWith(sep)) {
    throw new Error(`Module temp filename escapes the run directory: ${filename}`);
  }
  return resolvedPath;
}

function isModuleKind(value: unknown): value is LocalModuleKind {
  return (LOCAL_MODULE_KINDS as readonly unknown[]).includes(value);
}

function isModuleToolClass(value: unknown): value is LocalModuleToolClass {
  return (LOCAL_MODULE_TOOL_CLASSES as readonly unknown[]).includes(value);
}

function isModuleFormat(value: unknown): value is LocalModuleFormat {
  return (LOCAL_MODULE_FORMATS as readonly unknown[]).includes(value);
}

function clampTimeout(value: unknown, maximum = MAX_TIMEOUT_MS): number {
  const numeric = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : DEFAULT_TIMEOUT_MS;
  return Math.max(1000, Math.min(maximum, numeric));
}

function idToLabel(id: string): string {
  return id.split("-").filter(Boolean).map((part) => part[0].toUpperCase() + part.slice(1)).join(" ") || "Custom Module";
}

function inferMsaBackendType(config: LocalModuleConfig): MsaBackendProfile["type"] {
  const source = `${config.id} ${config.label} ${config.commandPath}`.toLowerCase();
  if (source.includes("mafft")) return "mafft";
  if (source.includes("muscle")) return "muscle";
  if (source.includes("clustal") || source.includes("clustalo")) return "clustalo";
  return "custom";
}

function inferToolClass(kind: LocalModuleKind, source: string): LocalModuleToolClass {
  const lower = source.toLowerCase();
  if (kind === "msa" || lower.includes("msa") || lower.includes("align")) return "msa";
  if (kind === "importer") return "artifact-import";
  if (kind === "literature") return lower.includes("citation") || lower.includes("doi") || lower.includes("crossref") ? "citation" : "literature";
  if (kind === "inventory") return "inventory";
  if (kind === "eln-export") return lower.includes("ro-crate") || lower.includes("rocrate") ? "ro-crate" : "eln-export";
  if (kind === "export") return "export";
  if (kind === "report") return "report";
  if (lower.includes("ro-crate") || lower.includes("rocrate")) return "ro-crate";
  if (lower.includes("elabftw") || lower.includes("eln")) return "eln-export";
  if (lower.includes("citation") || lower.includes("doi") || lower.includes("crossref")) return "citation";
  if (lower.includes("paper") || lower.includes("literature")) return "literature";
  if (lower.includes("inventory") || lower.includes("sample")) return "inventory";
  if (lower.includes("artifact") || lower.includes("import")) return "artifact-import";
  if (lower.includes("motif") || lower.includes("fimo") || lower.includes("scanner")) return "motif-scan";
  if (lower.includes("qc") || lower.includes("quality")) return "qc";
  return "sequence-analysis";
}

function normalizeInputBinding(input: unknown, format: LocalModuleFormat): LocalModuleInputBinding {
  const obj = typeof input === "object" && input !== null && !Array.isArray(input)
    ? input as Partial<LocalModuleInputBinding>
    : {};
  const mode = (LOCAL_MODULE_INPUT_MODES as readonly unknown[]).includes(obj.mode) ? obj.mode as LocalModuleInputMode : "file";
  const filename = normalizeFilename(obj.filename) || inputFilenameForFormat(format);
  return { mode, filename };
}

function normalizeOutputBinding(input: unknown, args: string[], format: LocalModuleFormat): LocalModuleOutputBinding {
  const obj = typeof input === "object" && input !== null && !Array.isArray(input)
    ? input as Partial<LocalModuleOutputBinding>
    : {};
  const inferredMode: LocalModuleOutputMode = args.some((arg) => arg.includes("{{output}}")) ? "file" : "stdout";
  const mode = (LOCAL_MODULE_OUTPUT_MODES as readonly unknown[]).includes(obj.mode) ? obj.mode as LocalModuleOutputMode : inferredMode;
  const filename = normalizeFilename(obj.filename) || outputFilenameForFormat(format);
  return { mode, filename };
}

function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    const normalized = normalizeIdentifier(String(item));
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
}

function normalizeEnvironmentAllowlist(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    const name = safeScalarText(item).trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    result.push(name.slice(0, 128));
    if (result.length >= MAX_ENVIRONMENT_ALLOWLIST) break;
  }
  return result;
}

function isForbiddenEnvironmentVariable(name: string): boolean {
  const upper = name.toUpperCase();
  return FORBIDDEN_ENVIRONMENT_VARIABLES.has(upper)
    || upper.startsWith("DYLD_")
    || upper.startsWith("LD_");
}

function normalizeLocalModuleApprovalRecord(value: unknown): LocalModuleApprovalRecord | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Partial<LocalModuleApprovalRecord>;
  const executable = normalizeLocalModuleExecutableIdentity(record.executable);
  const configSha256 = safeScalarText(record.configSha256).trim();
  const executionManifestSha256 = safeScalarText(record.executionManifestSha256).trim();
  const executionManifest = normalizeLocalModuleExecutionManifest(record.executionManifest);
  if (!/^sha256:[a-f0-9]{64}$/.test(configSha256)
    || !executable
    || !/^sha256:[a-f0-9]{64}$/.test(executionManifestSha256)
    || !executionManifest
    || `sha256:${createHash("sha256").update(JSON.stringify(executionManifest), "utf8").digest("hex")}` !== executionManifestSha256) {
    return undefined;
  }
  return {
    configSha256,
    deviceSeals: Array.isArray(record.deviceSeals) ? record.deviceSeals.filter(seal => typeof seal === "string" && /^sha256:[a-f0-9]{64}$/.test(seal)) : undefined,
    executable,
    executionManifestSha256,
    executionManifest,
    probedAt: normalizeIsoEvidenceTime(record.probedAt),
    fixtureTestedAt: normalizeIsoEvidenceTime(record.fixtureTestedAt),
    localApprovedAt: normalizeIsoEvidenceTime(record.localApprovedAt),
    agentApprovedAt: normalizeIsoEvidenceTime(record.agentApprovedAt),
    fixtureEvidence: normalizeLocalModuleFixtureEvidence(record.fixtureEvidence),
  };
}

function normalizeLocalModuleFixtureEvidence(value: unknown): LocalModuleFixtureEvidence | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Partial<LocalModuleFixtureEvidence>;
  // Path whitespace is part of the file identity bound to the approval.
  const indexPrefix = safeScalarText(record.indexPrefix);
  if (record.kind !== "guidescan2-index" || !isAbsolute(indexPrefix) || !Array.isArray(record.files)
    || record.files.length !== GUIDESCAN_INDEX_COMPONENTS.length) return undefined;
  const files: LocalModuleFixtureFileEvidence[] = [];
  for (const raw of record.files) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const file = raw as Partial<LocalModuleFixtureFileEvidence>;
    const requestedPath = safeScalarText(file.requestedPath);
    const realPath = safeScalarText(file.realPath);
    const values = [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].map((entry) => safeScalarText(entry).trim());
    const sha256 = safeScalarText(file.sha256).trim();
    if (!isAbsolute(requestedPath) || !isAbsolute(realPath) || values.some((entry) => !/^\d+$/.test(entry))
      || !/^sha256:[a-f0-9]{64}$/.test(sha256)) return undefined;
    files.push({ requestedPath, realPath, dev: values[0], ino: values[1], size: values[2], mtimeNs: values[3], ctimeNs: values[4], sha256 });
  }
  if (new Set(files.map((file) => file.requestedPath)).size !== files.length) return undefined;
  return { kind: "guidescan2-index", indexPrefix, files };
}

function requiresBoundFixtureEvidence(config: LocalModuleConfig): boolean {
  return config.capabilities?.includes("guidescan2") === true
    && config.capabilities.some((capability) => /^reference-assembly[-:]/i.test(capability));
}

function fixtureFileStateMatches(file: LocalModuleFixtureFileEvidence, realPath: string, stats: import("fs").BigIntStats): boolean {
  return stats.isFile() && realPath === file.realPath
    && stats.dev.toString() === file.dev && stats.ino.toString() === file.ino
    && stats.size.toString() === file.size && stats.mtimeNs.toString() === file.mtimeNs
    && stats.ctimeNs.toString() === file.ctimeNs;
}

function boundGuideScanFixtureEvidence(config: LocalModuleConfig): LocalModuleFixtureEvidence | undefined {
  const evidence = config.approval?.fixtureEvidence;
  const indexPrefix = config.args[1];
  if (!evidence || config.args[0] !== "enumerate" || evidence.indexPrefix !== indexPrefix) return undefined;
  return GUIDESCAN_INDEX_COMPONENTS.every((component) =>
    evidence.files.some((file) => file.requestedPath === `${indexPrefix}.${component}`)) ? evidence : undefined;
}

function localModuleFixtureEvidenceCurrent(config: LocalModuleConfig): boolean {
  if (!requiresBoundFixtureEvidence(config)) return true;
  const evidence = boundGuideScanFixtureEvidence(config);
  if (!evidence) return false;
  try {
    return evidence.files.every((file) => fixtureFileStateMatches(
      file,
      realpathSync(file.requestedPath),
      statSync(file.requestedPath, { bigint: true }),
    ));
  } catch {
    return false;
  }
}

async function localModuleFixtureEvidenceCurrentAsync(config: LocalModuleConfig): Promise<boolean> {
  if (!requiresBoundFixtureEvidence(config)) return true;
  const evidence = boundGuideScanFixtureEvidence(config);
  if (!evidence) return false;
  try {
    const current = await Promise.all(evidence.files.map(async (file) => ({
      file,
      realPath: await realpathAsync(file.requestedPath),
      stats: await statAsync(file.requestedPath, { bigint: true }),
    })));
    return current.every(({ file, realPath, stats }) => fixtureFileStateMatches(file, realPath, stats));
  } catch {
    return false;
  }
}

function normalizeLocalModuleExecutionManifest(value: unknown): LocalModuleExecutionManifest | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const manifest = value as Partial<LocalModuleExecutionManifest>;
  if (manifest.schemaVersion !== 1
    || safeScalarText(manifest.containmentPolicyVersion) !== LOCAL_MODULE_CONTAINMENT_POLICY_VERSION
    || !safeScalarText(manifest.containmentPolicy)
    || !safeScalarText(manifest.fixedPath)
    || manifest.dependencyBoundary !== "configured-files-and-launchers"
    || !Array.isArray(manifest.environmentNames)
    || !Array.isArray(manifest.closure)) return undefined;
  const environmentNames = manifest.environmentNames
    .map((entry) => safeScalarText(entry).trim())
    .filter((entry) => ENVIRONMENT_VARIABLE_RE.test(entry));
  if (environmentNames.length !== manifest.environmentNames.length) return undefined;
  const closure: LocalModuleExecutionClosureEntry[] = [];
  for (const raw of manifest.closure) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const record = raw as Partial<LocalModuleExecutionClosureEntry>;
    const identity = normalizeLocalModuleExecutableIdentity(record);
    if (!identity || !["command", "interpreter", "script", "probe-script", "argument-file", "containment-launcher"].includes(String(record.role))) {
      return undefined;
    }
    const argumentIndex = record.argumentIndex === undefined
      ? undefined
      : Number.isSafeInteger(record.argumentIndex) && (record.argumentIndex) >= 0
        ? record.argumentIndex
        : null;
    if (argumentIndex === null) return undefined;
    closure.push({
      ...identity,
      role: record.role as LocalModuleExecutionClosureRole,
      ...(argumentIndex === undefined ? {} : { argumentIndex }),
      ...(typeof record.argumentPrefix === "string" && /^-[^/\\]*$/.test(record.argumentPrefix)
        ? { argumentPrefix: record.argumentPrefix } : {}),
      ...(record.stagedCopy === true ? { stagedCopy: true } : {}),
    });
  }
  if (closure.length === 0 || closure[0]?.role !== "command") return undefined;
  return {
    schemaVersion: 1,
    containmentPolicyVersion: LOCAL_MODULE_CONTAINMENT_POLICY_VERSION,
    containmentPolicy: safeScalarText(manifest.containmentPolicy),
    fixedPath: safeScalarText(manifest.fixedPath),
    environmentNames,
    dependencyBoundary: "configured-files-and-launchers",
    closure,
  };
}

function normalizeLocalModuleExecutableIdentity(value: unknown): LocalModuleExecutableIdentity | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const identity = value as Partial<LocalModuleExecutableIdentity>;
  const requestedPath = safeScalarText(identity.requestedPath).trim();
  const realpath = safeScalarText(identity.realpath).trim();
  const lstatType = identity.lstatType === "file" || identity.lstatType === "symlink"
    ? identity.lstatType
    : undefined;
  const size = typeof identity.size === "number" && Number.isSafeInteger(identity.size) && identity.size >= 0
    ? identity.size
    : undefined;
  const mtimeMs = typeof identity.mtimeMs === "number" && Number.isFinite(identity.mtimeMs) && identity.mtimeMs >= 0
    ? identity.mtimeMs
    : undefined;
  const sha256 = safeScalarText(identity.sha256).trim();
  if (!requestedPath || !realpath || !lstatType || size == null || mtimeMs == null || !/^sha256:[a-f0-9]{64}$/.test(sha256)) {
    return undefined;
  }
  const codeSigningIdentity = safeScalarText(identity.codeSigningIdentity).trim() || undefined;
  return { requestedPath, lstatType, realpath, size, mtimeMs, sha256, codeSigningIdentity };
}

function normalizeIsoEvidenceTime(value: unknown): string | undefined {
  const text = safeScalarText(value).trim();
  return text && Number.isFinite(Date.parse(text)) ? text : undefined;
}

function normalizeArtifactTypeList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    const normalized = normalizeArtifactType(item);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
}

function normalizeArtifactType(value: unknown): string {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9._:+/-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);
}

function normalizeProbeArgs(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => String(item).trim())
    .filter(Boolean)
    .slice(0, 40);
}

function normalizeIdentifier(value: unknown): string {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

function normalizeFilename(value: unknown): string {
  const filename = String(value ?? "").trim();
  if (!filename || filename === "." || filename === ".." || filename.includes("/") || filename.includes("\\") || filename.includes("\0")) return "";
  return filename.slice(0, 120);
}

function inputFilenameForFormat(format: LocalModuleFormat): string {
  if (format === "json") return "input.json";
  if (format === "tsv") return "input.tsv";
  if (format === "csv") return "input.csv";
  if (format === "fasta" || format === "aligned-fasta") return "input.fasta";
  if (format === "clustal") return "input.aln";
  if (format === "stockholm") return "input.sto";
  return "input.txt";
}

function outputFilenameForFormat(format: LocalModuleFormat): string {
  if (format === "json") return "output.json";
  if (format === "tsv") return "output.tsv";
  if (format === "csv") return "output.csv";
  if (format === "fasta" || format === "aligned-fasta") return "output.fasta";
  if (format === "clustal") return "output.aln";
  if (format === "stockholm") return "output.sto";
  return "output.txt";
}

function posixContainedCommand(commandPath: string, args: string[]): { path: string; args: string[] } {
  if (process.platform === "win32") return { path: commandPath, args };
  if (process.platform === "darwin") {
    const sandboxExec = "/usr/bin/sandbox-exec";
    if (!existsSync(sandboxExec)) {
      throw new Error("Local module refused: macOS process containment is unavailable.");
    }
    // macOS has no dependency-free cgroup/PID-namespace equivalent. Denying
    // fork is the only fail-closed boundary that prevents an adapter from
    // setsid/reparenting, clearing its environment, and escaping cleanup.
    return {
      path: sandboxExec,
      args: ["-p", MACOS_CONTAINMENT_POLICY, commandPath, ...args],
    };
  }
  if (process.platform === "linux") {
    const unshare = existsSync("/usr/bin/unshare") ? "/usr/bin/unshare" : "/bin/unshare";
    if (!existsSync(unshare)) {
      throw new Error("Local module refused: Linux PID-namespace containment is unavailable.");
    }
    // The target is PID 1 in a private namespace. When it exits, the kernel
    // terminates every remaining member, including setsid/reparented children.
    // Unprivileged-user-namespace failures are reported by unshare and fail the
    // module closed before the configured command starts.
    return {
      path: unshare,
      args: ["--user", "--map-root-user", "--pid", "--fork", "--kill-child=SIGKILL", "--", commandPath, ...args],
    };
  }
  throw new Error(`Local module refused: ${process.platform} process containment is unavailable.`);
}

/** Run a device-configured tool without exposing its diagnostic streams to callers. */
export async function runContainedLocalTool(
  command: string,
  args: string[],
  options: { directory: string; timeoutMs: number; signal?: AbortSignal; scope?: LocalModuleRunScope; outputPath?: string },
): Promise<string> {
  const { directory, timeoutMs, scope, outputPath } = options;
  return (scope ?? defaultLocalModuleRunScope).run(async (signal) => {
    const result = await spawnBounded(command, args, null, timeoutMs, MAX_OUTPUT_BYTES,
      signal, outputPath, buildLocalModuleEnvironment({}, directory));
    if (!outputPath) return result.stdout;

    const entry = lstatSync(outputPath);
    if (!entry.isFile()) throw new Error("Tool output must be a regular file.");
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    const descriptor = openSync(outputPath, flags);
    try {
      const stat = fstatSync(descriptor);
      if (!stat.isFile() || entry.dev !== stat.dev || entry.ino !== stat.ino) {
        throw new Error("Tool output changed before collection.");
      }
      return readBoundedDescriptorText(descriptor, MAX_OUTPUT_BYTES);
    } finally {
      closeSync(descriptor);
    }
  }, options.signal);
}

function spawnBounded(
  commandPath: string,
  args: string[],
  stdinText: string | null,
  timeoutMs: number,
  maxOutputBytes: number,
  signal?: AbortSignal,
  monitoredOutputPath?: string,
  environment?: NodeJS.ProcessEnv,
  beforeSpawn?: () => void,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const error = new Error("Cancelled.") as Error & { code?: string; name?: string };
      error.name = "AbortError";
      error.code = "LOCAL_MODULE_CANCELLED";
      reject(error);
      return;
    }
    // Re-hash the configured execution manifest at the last synchronous boundary
    // before spawn. Passing reviewed realpaths closes symlink retargeting; a
    // same-inode replacement in the few instructions before exec remains an
    // unavoidable OS-level residual and is checked again after the run.
    beforeSpawn?.();
    const containedCommand = posixContainedCommand(commandPath, args);
    beforeSpawn?.();
    const child = spawn(containedCommand.path, containedCommand.args, {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      // Keep language runtimes from resolving imports/helpers out of the
      // Obsidian process working directory. Reviewed scripts run from staged
      // bytes and the run directory is the only implicit local search root.
      ...(typeof environment?.HOME === "string" ? { cwd: environment.HOME } : {}),
      // A separate POSIX process group lets timeout cleanup reach descendants.
      detached: process.platform !== "win32",
      env: environment ?? {
        PATH: localModuleReviewedPath(),
        LANG: process.env.LANG || "C.UTF-8",
        LC_ALL: process.env.LC_ALL || process.env.LANG || "C.UTF-8",
      },
    });
    let stdout = "";
    let stderr = "";
    // The cap applies to the complete diagnostic stream, not independently to
    // stdout and stderr.  A module can otherwise emit MAX_OUTPUT_BYTES on
    // each descriptor and make the result/pipe lifetime twice as large as the
    // advertised bound.
    let totalOutputBytes = 0;
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let terminationReason: "timeout" | "output" | "output-file" | "cancelled" | null = null;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let outputFileScanTimer: ReturnType<typeof setInterval> | null = null;
    const terminationTasks: Promise<void>[] = [];
    const queueProcessTreeTermination = (target: typeof child, signal: NodeJS.Signals): void => {
      terminationTasks.push(terminateProcessTree(target, signal));
    };
    const terminateChild = (target: typeof child, signal: NodeJS.Signals, force = false) => {
      queueProcessTreeTermination(target, signal);
      if (signal === "SIGKILL") return;
      if (force) {
        if (killTimer) clearTimeout(killTimer);
        killTimer = null;
        queueProcessTreeTermination(target, "SIGKILL");
      } else if (!killTimer) {
        killTimer = setTimeout(() => {
          queueProcessTreeTermination(target, "SIGKILL");
        }, PROCESS_KILL_GRACE_MS);
      }
    };

    const checkOutputFileLimit = (): void => {
      if (!monitoredOutputPath || terminationReason) return;
      try {
        if (statSync(monitoredOutputPath).size <= maxOutputBytes) return;
      } catch {
        // Missing files are normal until an output-file adapter creates one.
        return;
      }
      terminationReason = "output-file";
      terminateChild(child, "SIGTERM");
    };
    if (monitoredOutputPath) {
      outputFileScanTimer = setInterval(checkOutputFileLimit, LOCAL_MODULE_OUTPUT_FILE_SCAN_MS);
      outputFileScanTimer.unref?.();
    }

    const timer = setTimeout(() => {
      terminationReason ??= "timeout";
      terminateChild(child, "SIGTERM");
    }, timeoutMs);
    const onAbort = (): void => {
      terminationReason ??= "cancelled";
      terminateChild(child, "SIGTERM");
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const cleanup = (): void => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (outputFileScanTimer) clearInterval(outputFileScanTimer);
      outputFileScanTimer = null;
      signal?.removeEventListener("abort", onAbort);
    };

    child.stdout.on("data", (chunk: Buffer) => {
      if (terminationReason) return;
      totalOutputBytes += chunk.byteLength;
      if (totalOutputBytes > maxOutputBytes) {
        terminationReason = "output";
        terminateChild(child, "SIGTERM");
        return;
      }
      stdout += stdoutDecoder.write(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (terminationReason) return;
      totalOutputBytes += chunk.byteLength;
      if (totalOutputBytes > maxOutputBytes) {
        terminationReason = "output";
        terminateChild(child, "SIGTERM");
        return;
      }
      stderr += stderrDecoder.write(chunk);
    });
    child.stdin.on("error", () => {
      // The child can exit before stdin is fully written; close/error handles the run result.
    });
    let completionStarted = false;
    const complete = async (outcome: { error: Error } | { code: number | null; exitSignal: NodeJS.Signals | null }) => {
      if (completionStarted) return;
      completionStarted = true;
      if ("code" in outcome) {
        clearTimeout(timer);
        checkOutputFileLimit();
      }
      terminateChild(child, "SIGTERM", true);
      cleanup();
      await Promise.allSettled(terminationTasks);
      if ("error" in outcome) {
        reject(Object.assign(outcome.error, { stdout, stderr }));
        return;
      }
      const { code, exitSignal } = outcome;
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
      if (terminationReason === "cancelled") {
        reject(Object.assign(new Error("Cancelled."), {
          name: "AbortError",
          code: "LOCAL_MODULE_CANCELLED",
          stdout,
          stderr,
        }));
        return;
      }
      if (terminationReason === "timeout") {
        reject(Object.assign(new Error(`Module timed out after ${timeoutMs} ms.`), {
          name: "AbortError",
          code: "LOCAL_MODULE_TIMEOUT",
          stdout,
          stderr,
        }));
        return;
      }
      if (terminationReason === "output") {
        reject(Object.assign(new Error(`Module output exceeded ${maxOutputBytes} bytes.`), { code: "LOCAL_MODULE_OUTPUT_LIMIT", stdout, stderr }));
        return;
      }
      if (terminationReason === "output-file") {
        reject(Object.assign(new Error(`Module output file exceeded ${maxOutputBytes} bytes.`), { code: "LOCAL_MODULE_OUTPUT_LIMIT", stdout, stderr }));
        return;
      }
      if (code !== 0) {
        if (isChildProcessContainmentDenial(stderr)) {
          reject(Object.assign(
            new Error("The containment policy denied a child process required by this adapter."),
            { code: "MODULE_CHILD_PROCESS_DENIED", stdout, stderr },
          ));
          return;
        }
        if (code === null) {
          reject(Object.assign(
            new Error(`Module was terminated by ${exitSignal ?? "an unknown signal"}.`),
            { code: "LOCAL_MODULE_SIGNAL_EXIT", stdout, stderr },
          ));
          return;
        }
        reject(Object.assign(new Error(`Module exited with code ${code}.`), { stdout, stderr }));
        return;
      }
      resolve({ stdout, stderr });
    };
    child.on("error", (error) => { void complete({ error }).catch(reject); });
    child.on("close", (code, exitSignal) => { void complete({ code, exitSignal }).catch(reject); });
    if (stdinText == null) child.stdin.end();
    else child.stdin.end(stdinText, "utf8");
  });
}

function isChildProcessContainmentDenial(stderr: string): boolean {
  const diagnostic = String(stderr ?? "");
  return /(?:sandbox(?:-exec)?:.*deny|deny\(1\).*process-fork|operation not permitted|not permitted.*(?:spawn|fork)|spawn\s+eperm|fork\s+eperm)/i.test(diagnostic);
}

async function terminateProcessTree(
  child: ReturnType<typeof spawn>,
  signal: NodeJS.Signals,
): Promise<void> {
  if (!child.pid) return;
  if (process.platform === "win32") {
    // taskkill /T reaches descendants; /F is reserved for the escalation pass.
    const args = ["/PID", String(child.pid), "/T"];
    if (signal === "SIGKILL") args.push("/F");
    try {
      const killer = spawn("taskkill", args, { stdio: "ignore", windowsHide: true });
      const taskkillSucceeded = await new Promise<boolean>((resolveTaskkill) => {
        let finished = false;
        const finish = (succeeded: boolean): void => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          resolveTaskkill(succeeded);
        };
        const timer = setTimeout(() => {
          try {
            killer.kill();
          } catch {
            // The helper may already have exited between the timeout and kill.
          }
          finish(false);
        }, WINDOWS_TASKKILL_TIMEOUT_MS);
        killer.once("error", () => finish(false));
        killer.once("close", (code) => finish(code === 0));
      });
      if (taskkillSucceeded) return;
    } catch {
      // Fall through to the direct-child signal if taskkill is unavailable.
    }
  } else {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // The group may already be gone; fall through to the direct child.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Process may already have exited.
  }
}
