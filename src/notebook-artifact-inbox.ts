/**
 * notebook-artifact-inbox.ts - Pure artifact inbox helpers for research notes.
 *
 * This module intentionally avoids Obsidian APIs. Callers provide lightweight
 * file facts plus any known artifact paths/checksums from their own index.
 */

import { assertNonInventoryOutputTarget } from "./inventory-stock-constraints";
import {
  classifyArtifact,
  buildResearchObjectNote,
  type ResearchArtifact,
  type ResearchArtifactClassification,
  type ResearchArtifactKind,
  type ResearchIdentifier,
  type ResearchNoteBuildResult,
  type ResearchObject,
  type ResearchSensitivity,
} from "./notebook-research";
import { portableSourcePathReason, sanitizePortablePathSegment } from "./portable-path";
import { sha256HexFromBytes } from "./notebook-checksum";
import { computeVaultRevision, normalizeVaultRevision, type VaultRevision } from "./vault-revision";
import { vaultPathLockKey, withVaultPathLocks } from "./vault-write-lock";
import { isManagedExportPath } from "./notebook-export-root";
import { asError } from "./util/safe-error";
import { generatedFolder } from "./molbio-folders";
import { attestAbifArtifact, sanitizeAbifForTransfer, type AbifArtifactAttestation } from "./plasmid/ab1-attest";

export interface ArtifactFileFact {
  path: string;
  name?: string;
  extension?: string;
  sizeBytes?: number;
  modifiedTime?: string | number | Date;
  checksum?: string;
  /** Complete eligible-file text used for content-based secret blocking.
   * Callers should never pass this back to an export result or log it. */
  content?: string;
  /** True only when `content` covers the complete eligible file. An explicit
   * false value fails closed instead of claiming that a prefix/suffix sample
   * was safe. */
  contentComplete?: boolean;
  /** Optional bounded preflight sample. Never use this as registration evidence. */
  contentSample?: string;
  /** Optional result from a complete byte-backed preflight scan. */
  scanStatus?: ArtifactScanState;
  scanReason?: string;
  scanEvidence?: ArtifactScanEvidence;
}

export type ArtifactInboxStatus = "new" | "registered" | "ignored" | "large";

/** A completed byte scan changes security evidence, not discovery policy.
 * Generated/temporary files and already-registered sources must not become
 * new candidates merely because their bytes were safe. */
export function artifactInboxStatusAfterFullScan(status: ArtifactInboxStatus): ArtifactInboxStatus {
  return status === "registered" || status === "ignored" ? status : "new";
}

export interface ArtifactInboxItem {
  path: string;
  name: string;
  extension: string;
  sizeBytes?: number;
  modifiedTime?: string;
  checksum?: string;
  kind: ResearchArtifactKind;
  classification: ResearchArtifactClassification;
  status: ArtifactInboxStatus;
  reason?: string;
  artifact: ResearchArtifact;
  fact: ArtifactFileFact;
  /** Set when the file is too large for a complete preflight content scan. */
  largeFile?: boolean;
  scanState?: "complete" | "not-scanned" | "blocked";
  /** Explicit tri-state scan contract. `scanState` is retained above as a
   * legacy display alias for older callers. */
  scanStatus?: ArtifactScanState;
  scanReason?: string;
  /** True only when an explicit authoritative scanner found a blocked source;
   * generated/temporary policy exclusions remain hidden from the inbox. */
  securityBlocked?: boolean;
  scanEvidence?: ArtifactScanEvidence;
}

export interface ArtifactInboxOptions {
  existingArtifacts?: ResearchArtifact[];
  existingPaths?: Iterable<string>;
  existingChecksums?: Iterable<string>;
  includeIgnored?: boolean;
  /** Files above this size are surfaced as `large`, not silently discarded. */
  largeFileThresholdBytes?: number;
}

export interface ArtifactScanEvidence {
  schemaVersion: "molbio.artifact-scan.v3";
  policyVersion: 3;
  path: string;
  revision: string;
  checksum: string;
  sizeBytes: number;
  bytesScanned: number;
  candidatesInspected: number;
  candidatesSkipped: number;
  budgetExhausted: boolean;
  complete: boolean;
  /** Compatibility alias for v1/v2 readers. It is never true when complete
   * is false. */
  scanComplete: boolean;
  state: ArtifactScanState;
  secretScan: {
    complete: boolean;
    blocked: boolean;
    reason?: string;
  };
}

export type ArtifactScanState = "safe" | "blocked" | "indeterminate";

/** A fail-closed scan error retains the evidence the UI needs without ever
 * treating a partial scan as a successful registration. */
export class ArtifactScanError extends Error {
  readonly state: ArtifactScanState;
  readonly evidence?: ArtifactScanEvidence;

  constructor(message: string, state: ArtifactScanState, evidence?: ArtifactScanEvidence) {
    super(message);
    this.name = "ArtifactScanError";
    this.state = state;
    this.evidence = evidence;
  }
}

export interface AuthoritativeArtifactBytes {
  path: string;
  bytes: ArrayBuffer | Uint8Array;
  /** Strong revision captured while resolving the same file bytes. */
  revision?: string;
  name?: string;
  extension?: string;
  mimeType?: string;
  signal?: AbortSignal;
}

export interface AuthoritativeArtifactRegistration {
  artifact: ResearchArtifact;
  evidence: ArtifactScanEvidence;
  classification: ResearchArtifactClassification;
}

export interface ArtifactScanInspection {
  state: ArtifactScanState;
  evidence?: ArtifactScanEvidence;
  registration?: AuthoritativeArtifactRegistration;
  reason?: string;
  /** Present only when inspecting a package transfer projection. */
  transferBytes?: ArrayBuffer | Uint8Array;
}

/** Minimal Obsidian-vault surface used by the Inbox registration service. */
export interface AuthoritativeArtifactVaultApp {
  vault?: {
    configDir?: string;
    getAbstractFileByPath?: (path: string) => unknown;
    readBinary?: (
      file: unknown,
      options?: { signal?: AbortSignal },
    ) => Promise<ArrayBuffer | Uint8Array>;
    read?: (file: unknown) => Promise<string>;
    cachedRead?: (file: unknown) => Promise<string>;
    create?: (path: string, content: string) => Promise<unknown>;
    delete?: (file: unknown, force?: boolean) => Promise<unknown>;
    trash?: (file: unknown, system?: boolean) => Promise<unknown>;
    process?: (file: unknown, processor: (source: string) => string | Promise<string>) => Promise<unknown>;
  };
}

export interface AuthoritativeArtifactRecordInput {
  artifact: ResearchArtifact;
  title?: string;
  summary?: string;
  source?: string;
  createdAt?: string;
  tags?: string[];
  doi?: string;
  identifiers?: ResearchIdentifier[];
  sensitivity?: ResearchSensitivity;
  private?: boolean;
  /** Optional strong source revision captured before this registration call. */
  expectedSourceRevision?: string;
  /** Abort an in-flight authoritative read/scan when its owner closes. */
  signal?: AbortSignal;
}

export interface AuthoritativeArtifactRecord {
  object: ResearchObject;
  note: ResearchNoteBuildResult;
  registration: AuthoritativeArtifactRegistration;
  sourceRevision: VaultRevision;
}

export interface AuthoritativeArtifactRecordWriteOptions {
  path: string;
  /** Existing-target writes must be explicit and CAS guarded. */
  overwrite?: boolean;
  expectedRevision?: string;
}

export type AuthoritativeArtifactRecordWriteResult =
  | { action: "created"; path: string }
  | { action: "overwritten"; path: string };

export interface ArtifactScanBatchOptions {
  concurrency?: number;
  /** Only controls text decoding for secret checks; hashing always reads all bytes. */
  maxTextScanBytes?: number;
  requireRevision?: boolean;
  /** Abort queued and in-flight scans when their owning modal closes. */
  signal?: AbortSignal;
}

export interface ResearchObjectDraftOptions {
  title?: string;
  summary?: string;
  status?: string;
  project?: string;
  source?: string;
  createdAt?: string;
  tags?: string[];
  metadata?: ResearchObject["metadata"];
  body?: string;
  sensitivity?: ResearchSensitivity;
  private?: boolean;
}

const STATUS_RANK: Record<ArtifactInboxStatus, number> = {
  new: 0,
  registered: 1,
  ignored: 2,
  large: 3,
};

const DEFAULT_LARGE_FILE_THRESHOLD_BYTES = 512 * 1024;
/**
 * Complete authoritative scans are deliberately bounded. The scanner below
 * visits the whole input in small overlapping windows, so binary and text
 * sources receive the same content policy without constructing one giant
 * renderer string. Inputs above this cap fail closed before hashing/decoding.
 */
export const MAX_AUTHORITATIVE_ARTIFACT_BYTES = 64 * 1024 * 1024;
export const AUTHORITATIVE_ARTIFACT_READ_TIMEOUT_MS = 10_000;
const AUTHORITATIVE_SECRET_SCAN_CHUNK_BYTES = 64 * 1024;
const AUTHORITATIVE_SECRET_SCAN_OVERLAP_BYTES = 4 * 1024;
const SECRET_SCAN_INDETERMINATE = "secret-like content could not be fully scanned";
const MAX_BASE64_CANDIDATE_CHARS = 16 * 1024;
const MAX_BASE64_DECODED_BYTES = 12 * 1024;
const MAX_BASE64_CANDIDATES_PER_SCAN = 64;
// Once the ordinary candidate budget is exhausted, keep a small bounded
// credential-probe window.  A later credential must still be able to win over
// an earlier indeterminate budget result (for example candidate 65), while a
// hostile free-text file cannot force an unbounded decode pass.
const MAX_POST_BUDGET_CREDENTIAL_PROBES = 128;
const MAX_BASE64_NESTING_DEPTH = 2;

type AuthoritativeBinaryReader = (
  file: unknown,
  options?: { signal?: AbortSignal },
) => Promise<ArrayBuffer | Uint8Array>;

/**
 * Bound an adapter-backed binary read without assuming that every adapter
 * implements cancellation. Adapters that accept the optional signal can stop
 * their underlying work; adapters that ignore it still release the caller
 * after the same deterministic timeout error.
 */
export async function readVaultBinaryWithTimeout(
  readBinary: AuthoritativeBinaryReader,
  file: unknown,
  path: string,
  timeoutMs = AUTHORITATIVE_ARTIFACT_READ_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<ArrayBuffer | Uint8Array> {
  if (typeof readBinary !== "function") throw new Error("An authoritative artifact reader is required.");
  if (signal?.aborted) throw createAbortError();
  const boundedTimeout = Number.isFinite(timeoutMs) && timeoutMs >= 0
    ? timeoutMs
    : AUTHORITATIVE_ARTIFACT_READ_TIMEOUT_MS;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let cancelled = false;
  let rejectPending: ((reason?: unknown) => void) | undefined;
  const onAbort = (): void => {
    cancelled = true;
    try {
      controller.abort();
    } catch {
      // Preserve the stable cancellation error below.
    }
    rejectPending?.(createAbortError());
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const readPromise = Promise.resolve().then(() => readBinary(file, { signal: controller.signal }));
  try {
    return await new Promise<ArrayBuffer | Uint8Array>((resolve, reject) => {
      rejectPending = reject;
      if (cancelled || signal?.aborted) {
        reject(createAbortError());
        return;
      }
      timer = setTimeout(() => {
        timedOut = true;
        // Reject first so an adapter that synchronously rejects from its abort
        // listener cannot replace the stable timeout contract.
        reject(new Error(`Cannot register artifact: authoritative read timed out for ${path}.`));
        try {
          controller.abort();
        } catch {
          // Some third-party abort listeners throw; the timeout remains the
          // public result while the adapter receives the cancellation signal.
        }
      }, boundedTimeout);
      readPromise.then(
        (value) => cancelled || signal?.aborted ? reject(createAbortError()) : resolve(value),
        (error: unknown) => reject(cancelled || signal?.aborted ? createAbortError() : asError(error, "Artifact read failed.")),
      );
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    rejectPending = undefined;
    signal?.removeEventListener("abort", onAbort);
    if (timedOut && !controller.signal.aborted) {
      try {
        controller.abort();
      } catch {
        // Preserve the already-settled timeout error.
      }
    }
  }
}

/**
 * The source is deliberately scanned as bytes first.  A UTF-8-only decoder
 * turns a UTF-16 credential into a string containing NULs between every
 * character, which makes the ordinary secret expressions miss it.  Scan both
 * UTF-16 byte orders as well as UTF-8 so BOM-less exports receive the same
 * fail-closed treatment as BOM-marked text.  The scanner is security-only;
 * false positives are preferable to allowing a secret-bearing binary file to
 * enter a research record.
 */
const AUTHORITATIVE_SECRET_SCAN_ENCODINGS = ["utf-8", "utf-16le", "utf-16be"] as const;
type AuthoritativeSecretScanEncoding = typeof AUTHORITATIVE_SECRET_SCAN_ENCODINGS[number];

/**
 * Sequence and structure formats contain long, perfectly ordinary strings
 * made only from the Base64 alphabet.  They are still security-scanned, but
 * generic Base64 decoding is restricted to their metadata and comment text.
 * Free-form text keeps the format-agnostic candidate policy.
 */
type AuthoritativeSecretScanFormat =
  | "generic"
  | "fasta"
  | "fastq"
  | "genbank"
  | "alignment"
  | "structure"
  | "tree"
  | "trace";

interface AuthoritativeSecretScanHint {
  path: string;
  name?: string;
  extension?: string;
  mimeType?: string;
}

const KIND_RANK: Record<ResearchArtifactKind, number> = {
  pdf: 0,
  "sequencing-trace": 1,
  genbank: 2,
  fasta: 3,
  alignment: 4,
  tree: 5,
  snapgene: 6,
  structure: 7,
  table: 8,
  spreadsheet: 9,
  image: 10,
  notebook: 11,
  text: 12,
  data: 13,
  archive: 14,
  other: 15,
};

// Offline file lists can contain settings copied from a different vault.
// Keep the default directory excluded even when the active vault uses a custom one.
const GENERATED_DIR_SEGMENTS = new Set([
  ".git",
  ".obsidian",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".cache",
  "__macosx",
]);

export function isArtifactConfigPath(path: string, configDir?: string): boolean {
  const directory = normalizePath(configDir ?? "").normalize("NFC").toLowerCase();
  if (!directory) return false;
  const candidate = normalizePath(path).normalize("NFC").toLowerCase();
  return candidate === directory || candidate.startsWith(`${directory}/`);
}

function assertOutsideArtifactConfig(path: string, configDir?: string): void {
  if (isArtifactConfigPath(path, configDir)) {
    throw new Error("Choose a file outside the vault configuration directory.");
  }
}

const GENERATED_FILE_NAMES = new Set([
  ".ds_store",
  "thumbs.db",
  "desktop.ini",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
]);

const GENERATED_EXTENSIONS = new Set([
  ".bak",
  ".crdownload",
  ".d.ts",
  ".log",
  ".map",
  ".part",
  ".swp",
  ".tmp",
]);

const SENSITIVE_FILE_PATTERNS: readonly RegExp[] = [
  /^\.env(?:\..+)?$/i,
  /^\.npmrc$/i,
  /^\.pypirc$/i,
  /^\.netrc$/i,
  /^credentials?(?:[._-].*)?$/i,
  /^secrets?(?:[._-].*)?$/i,
  /^.*\.(?:pem|key|p12|pfx)$/i,
  /^id_rsa(?:[._-].*)?$/i,
  /^id_ed25519(?:[._-].*)?$/i,
];

const SECRET_CONTENT_PATTERNS: readonly [RegExp, string][] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i, "private-key material"],
  [/(?:^|\b)(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})(?:\b|$)/, "GitHub token"],
  [/(?:^|\b)(?:xox[baprs]-[A-Za-z0-9-]{16,}|sk-[A-Za-z0-9_-]{20,})(?:\b|$)/, "API token"],
  [/(?:^|\b)AKIA[0-9A-Z]{16}(?:\b|$)/, "cloud access key"],
  [/(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?):\/\/[^\s"']{8,}/i, "database URL"],
  [/(?:api[_-]?key|access[_-]?token|auth[_-]?token|password|passwd|secret|private[_-]?key)\s*[:=]\s*["']?[A-Za-z0-9_./+=:-]{16,}["']?/i, "credential assignment"],
];

export function buildArtifactInbox(facts: ArtifactFileFact[], options: ArtifactInboxOptions = {}): ArtifactInboxItem[] {
  const existingPaths = normalizedPathSet(options.existingPaths);
  const existingChecksums = normalizedStringSet(options.existingChecksums);
  for (const artifact of options.existingArtifacts ?? []) {
    if (artifact.path) existingPaths.add(normalizePath(artifact.path));
    if (artifact.filename) existingPaths.add(normalizePath(artifact.filename));
    if (artifact.checksum) existingChecksums.add(normalizeToken(artifact.checksum));
  }

  const includeIgnored = options.includeIgnored ?? true;
  const largeFileThresholdBytes = finiteNonNegative(options.largeFileThresholdBytes) ?? DEFAULT_LARGE_FILE_THRESHOLD_BYTES;
  const items: ArtifactInboxItem[] = [];
  for (const fact of facts) {
    const item = buildArtifactInboxItem(fact, existingPaths, existingChecksums, { largeFileThresholdBytes });
    if (includeIgnored || item.status !== "ignored") {
      items.push(item);
    }
  }
  return items.sort(compareArtifactInboxItems);
}

export function buildArtifactInboxItem(
  fact: ArtifactFileFact,
  existingPaths: Iterable<string> = [],
  existingChecksums: Iterable<string> = [],
  options: { largeFileThresholdBytes?: number } = {},
): ArtifactInboxItem {
  const path = cleanPath(fact.path);
  const name = cleanName(fact.name) || baseName(path) || "Untitled artifact";
  const extension = normalizeExtension(fact.extension) || fileExtension(name) || fileExtension(path);
  const checksum = cleanText(fact.checksum);
  const modifiedTime = normalizeModifiedTime(fact.modifiedTime);
  const filenameForClassification = extension && !name.toLowerCase().endsWith(extension)
    ? `${name}${extension}`
    : name;
  const classification = classifyArtifact(filenameForClassification);
  const explicitScanStatus = fact.scanStatus;
  const securityBlocked = explicitScanStatus === "blocked";
  const largeFile = (finiteNumber(fact.sizeBytes) ?? 0) > (finiteNonNegative(options.largeFileThresholdBytes) ?? DEFAULT_LARGE_FILE_THRESHOLD_BYTES)
    || fact.contentComplete === false && finiteNumber(fact.sizeBytes) != null;
  const unsafePathReason = artifactSourcePathReason(fact.path);
  const ignoredReason = unsafePathReason
    ? unsafePathReason
    : ignoredArtifactReason({
      path,
      name,
      extension,
      content: fact.content,
      // A known-large file is not necessarily unsafe; it needs an authoritative
      // full-byte scan before registration. Preserve path/secret/generated
      // policy while surfacing that state explicitly below.
      contentComplete: largeFile || fact.scanStatus ? undefined : fact.contentComplete,
    });
  const pathSet = normalizedPathSet(existingPaths);
  const checksumSet = normalizedStringSet(existingChecksums);
  // Basename is not an identity: `Experiment-A/results.csv` and
  // `Experiment-B/results.csv` are distinct artifacts. An exact basename
  // still matches when the incoming fact itself has no directory, preserving
  // compatibility with simple callers without collapsing folders.
  const registeredByPath = pathSet.has(normalizePath(path));
  const registeredByChecksum = checksum ? checksumSet.has(normalizeToken(checksum)) : false;
  const status: ArtifactInboxStatus = ignoredReason || explicitScanStatus === "blocked"
    ? "ignored"
    : registeredByPath || registeredByChecksum
      ? "registered"
      : largeFile || explicitScanStatus === "indeterminate"
        ? "large"
        : "new";
  const artifact: ResearchArtifact = dropUndefined({
    name,
    path,
    filename: name,
    kind: classification.kind,
    sizeBytes: finiteNumber(fact.sizeBytes),
    checksum,
    description: defaultArtifactDescription(classification.kind, status),
  });

  return {
    path,
    name,
    extension,
    sizeBytes: finiteNumber(fact.sizeBytes),
    modifiedTime,
    checksum,
    kind: classification.kind,
    classification,
    status,
    reason: ignoredReason
      ?? fact.scanReason
      ?? (largeFile
        ? "large file requires a complete authoritative byte scan"
        : registeredByPath
          ? "already registered path"
          : registeredByChecksum
            ? "already registered checksum"
            : undefined),
    artifact,
    // Do not echo a secret-bearing content sample into the returned inbox
    // model, where it could be rendered, logged, or sent over the bridge.
    fact: {
      ...fact,
      content: undefined,
      contentSample: undefined,
    },
    largeFile,
    scanState: explicitScanStatus === "blocked" || ignoredReason ? "blocked" : explicitScanStatus === "safe" || fact.contentComplete === true ? "complete" : largeFile || explicitScanStatus === "indeterminate" ? "not-scanned" : "not-scanned",
    scanStatus: explicitScanStatus ?? (ignoredReason ? "blocked" : fact.contentComplete === true ? "safe" : "indeterminate"),
    scanReason: fact.scanReason
      ?? ignoredReason
      ?? (largeFile ? "complete authoritative scan required before registration" : fact.contentComplete === true ? undefined : "authoritative content scan is incomplete"),
    securityBlocked,
    scanEvidence: fact.scanEvidence,
  };
}

/** Share and agent packages scan the exact sanitized transfer bytes. Source
 * revisions are checked separately, before this projection changes any bytes. */
export function prepareNotebookExportArtifactTransfer(input: AuthoritativeArtifactBytes, sampleName?: string): {
  bytes: ArrayBuffer | Uint8Array;
  registration: AuthoritativeArtifactRegistration;
} {
  let bytes = input.bytes;
  if (/\.(?:ab1|abi)$/i.test(input.path)) {
    if (input.revision !== undefined) normalizeStrongRevision(input.revision, sha256HexFromBytes(bytes));
    const sanitized = sanitizeAbifForTransfer(bytes, sampleName ?? input.path.split("/").at(-1)!.replace(/\.[^.]+$/, ""));
    if (!sanitized.ok) throw new Error(`Cannot sanitize ABIF artifact: ${sanitized.reason}`);
    bytes = sanitized.bytes;
  }
  return { bytes, registration: scanAuthoritativeArtifactBytes({ ...input, bytes, revision: bytes === input.bytes ? input.revision : undefined }) };
}

/**
 * Resolve and scan one authoritative file snapshot.  The returned checksum,
 * revision, and complete secret-scan result are derived from the same bytes;
 * caller-provided samples are intentionally not accepted on this boundary.
 */
export function scanAuthoritativeArtifactBytes(input: AuthoritativeArtifactBytes): AuthoritativeArtifactRegistration {
  if (!input || typeof input !== "object") throw new Error("Authoritative artifact bytes are required.");
  const rawPath = cleanText(input.path);
  if (!rawPath) throw new Error("Cannot scan artifact: a vault-relative path is required.");
  const pathReason = artifactSourcePathReason(rawPath);
  if (pathReason) throw new Error(`Cannot scan artifact: ${pathReason}.`);
  const path = cleanPath(rawPath);
  if (!(input.bytes instanceof Uint8Array) && !(input.bytes instanceof ArrayBuffer)) {
    throw new Error("Cannot scan artifact: authoritative bytes are required.");
  }
  const bytes = input.bytes instanceof Uint8Array ? input.bytes : new Uint8Array(input.bytes);
  if (input.signal?.aborted) {
    const checksum = sha256HexFromBytes(bytes);
    const evidence = buildArtifactScanEvidence({
      path,
      revision: `sha256:${checksum}`,
      checksum,
      sizeBytes: bytes.byteLength,
      bytesScanned: 0,
      candidatesInspected: 0,
      candidatesSkipped: 1,
      budgetExhausted: false,
      complete: false,
      state: "indeterminate",
      reason: "scan cancelled",
    });
    throw new ArtifactScanError("Cannot register artifact: authoritative scan was cancelled before it started.", "indeterminate", evidence);
  }
  if (bytes.byteLength > MAX_AUTHORITATIVE_ARTIFACT_BYTES) {
    const checksum = sha256HexFromBytes(bytes);
    const evidence = buildArtifactScanEvidence({
      path,
      revision: `sha256:${checksum}`,
      checksum,
      sizeBytes: bytes.byteLength,
      bytesScanned: 0,
      candidatesInspected: 0,
      candidatesSkipped: 1,
      budgetExhausted: true,
      complete: false,
      state: "indeterminate",
      reason: `complete content security scan exceeds ${MAX_AUTHORITATIVE_ARTIFACT_BYTES} bytes; use a bounded streaming scan path`,
    });
    throw new ArtifactScanError(
      `Cannot register artifact: ${evidence.secretScan.reason}.`,
      "indeterminate",
      evidence,
    );
  }
  const checksum = sha256HexFromBytes(bytes);
  const revision = normalizeStrongRevision(input.revision, checksum);
  const name = cleanName(input.name) || baseName(path) || "Untitled artifact";
  const extension = normalizeExtension(input.extension) || fileExtension(name) || fileExtension(path);
  const filename = extension && !name.toLowerCase().endsWith(extension) ? `${name}${extension}` : name;
  const classification = classifyArtifact(filename, cleanText(input.mimeType));
  const pathAndNameReason = secretArtifactReason({
    path,
    name,
    filename,
  });
  const contentScan = scanAuthoritativeArtifactContent(bytes, input.signal, {
    path,
    name,
    extension,
    mimeType: input.mimeType,
  });
  if (input.signal?.aborted || contentScan.state === "indeterminate" && contentScan.reason === "scan cancelled") {
    const evidence = buildArtifactScanEvidence({
      path,
      revision,
      checksum,
      sizeBytes: bytes.byteLength,
      ...contentScan,
      state: "indeterminate",
    });
    throw new ArtifactScanError(
      `Cannot register artifact: authoritative security scan is indeterminate (${evidence.secretScan.reason ?? "scan cancelled"}); retry a complete scan.`,
      "indeterminate",
      evidence,
    );
  }
  const definiteReason = pathAndNameReason
    ?? (contentScan.state === "blocked" && contentScan.reason
      ? `secret-like content blocked (${contentScan.reason})`
      : undefined);
  const state: ArtifactScanState = definiteReason ? "blocked" : contentScan.state;
  const evidence = buildArtifactScanEvidence({
    path,
    revision,
    checksum,
    sizeBytes: bytes.byteLength,
    ...contentScan,
    state,
    reason: definiteReason ?? contentScan.reason,
  });
  if (state === "blocked") {
    throw new ArtifactScanError(`Cannot register secret-like artifact: ${definiteReason}.`, "blocked", evidence);
  }
  if (state !== "safe" || !evidence.complete) {
    throw new ArtifactScanError(
      `Cannot register artifact: authoritative security scan is indeterminate (${evidence.secretScan.reason ?? "scan did not complete"}); retry a complete scan.`,
      "indeterminate",
      evidence,
    );
  }
  return {
    artifact: dropUndefined({
      name,
      path,
      filename,
      kind: classification.kind,
      mimeType: cleanText(input.mimeType) || undefined,
      sizeBytes: bytes.byteLength,
      checksum,
    }),
    evidence,
    classification,
  };
}

/** Non-throwing tri-state inspection for discovery UIs. Registration and
 * export callers should continue using `scanAuthoritativeArtifactBytes`,
 * whose fail-closed throw makes an indeterminate result impossible to ignore. */
export function inspectAuthoritativeArtifactBytes(input: AuthoritativeArtifactBytes, transferCopy = false): ArtifactScanInspection {
  try {
    const transfer = transferCopy ? prepareNotebookExportArtifactTransfer(input) : undefined;
    const registration = transfer?.registration ?? scanAuthoritativeArtifactBytes(input);
    return { state: "safe", evidence: registration.evidence, registration,
      ...(transfer ? { transferBytes: transfer.bytes } : {}) };
  } catch (error) {
    if (error instanceof ArtifactScanError) {
      return { state: error.state, evidence: error.evidence, reason: error.message };
    }
    return {
      state: "indeterminate",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Build one artifact research record from the exact bytes currently in the
 * vault.  This is the shared Inbox/service contract: caller metadata may
 * provide display hints, but path, filename, kind, MIME type, size, checksum,
 * revision, and scan evidence are all re-derived from the same binary read.
 */
export async function buildAuthoritativeArtifactRecord(
  app: unknown,
  input: AuthoritativeArtifactRecordInput,
): Promise<AuthoritativeArtifactRecord> {
  if (!input || typeof input !== "object" || !input.artifact || typeof input.artifact !== "object") {
    throw new Error("Artifact registration input is required.");
  }
  const artifactHint = input.artifact;
  const sourcePath = cleanText(artifactHint.path) || cleanText(artifactHint.filename);
  if (!sourcePath) throw new Error("Cannot register artifact: a vault-relative source path is required.");
  const sourcePathReason = artifactSourcePathReason(sourcePath);
  if (sourcePathReason) throw new Error(`Cannot register artifact: ${sourcePathReason}.`);
  const normalizedPath = normalizeArtifactSourcePath(sourcePath);
  const vault = (app as AuthoritativeArtifactVaultApp | undefined)?.vault;
  if (!vault || typeof vault.getAbstractFileByPath !== "function") {
    throw new Error("Cannot register artifact: vault resolution APIs are unavailable.");
  }
  assertOutsideArtifactConfig(normalizedPath, vault.configDir);
  const file = vault.getAbstractFileByPath(normalizedPath);
  if (!file || isArtifactVaultFolderLike(file)) {
    throw new Error(`Cannot register artifact: source file was not found in the vault: ${normalizedPath}.`);
  }
  const statSize = (file as { stat?: { size?: unknown } } | null | undefined)?.stat?.size;
  if (typeof statSize === "number" && Number.isFinite(statSize) && statSize > MAX_AUTHORITATIVE_ARTIFACT_BYTES) {
    throw new Error(
      `Cannot register artifact: complete content security scan exceeds ${MAX_AUTHORITATIVE_ARTIFACT_BYTES} bytes; use a bounded streaming scan path.`,
    );
  }
  if (typeof vault.readBinary !== "function") {
    throw new Error("Cannot register artifact: authoritative binary reads are unavailable.");
  }
  if (input.signal?.aborted) {
    throw new ArtifactScanError("Cannot register artifact: authoritative source scan was cancelled.", "indeterminate");
  }
  let bytes: ArrayBuffer | Uint8Array;
  try {
    bytes = await readVaultBinaryWithTimeout(
      (target, options) => vault.readBinary!(target, options),
      file,
      normalizedPath,
      undefined,
      input.signal,
    );
  } catch (error) {
    if (isArtifactAbortError(error)) {
      throw new ArtifactScanError("Cannot register artifact: authoritative source scan was cancelled.", "indeterminate");
    }
    throw new ArtifactScanError(
      `Cannot register artifact: authoritative source read was incomplete for ${normalizedPath}; retry the full scan (${error instanceof Error ? error.message : String(error)}).`,
      "indeterminate",
    );
  }
  if (!(bytes instanceof ArrayBuffer) && !(bytes instanceof Uint8Array)) {
    throw new Error(`Cannot register artifact: vault returned invalid bytes for ${normalizedPath}.`);
  }
  if (typeof statSize === "number" && Number.isFinite(statSize) && statSize !== bytes.byteLength) {
    throw new ArtifactScanError(
      `Cannot register artifact: authoritative read was incomplete for ${normalizedPath} (expected ${statSize} bytes, received ${bytes.byteLength}); retry the full scan.`,
      "indeterminate",
    );
  }
  const expectedSourceRevision = input.expectedSourceRevision
    ? normalizeStrongRevision(input.expectedSourceRevision, undefined)
    : undefined;
  const registration = scanAuthoritativeArtifactBytes({
    path: normalizedPath,
    bytes,
    revision: expectedSourceRevision,
    name: cleanText(artifactHint.name) || undefined,
    extension: cleanText(artifactHint.filename)
      ? fileExtension(artifactHint.filename ?? "")
      : undefined,
    mimeType: cleanText(artifactHint.mimeType) || undefined,
    signal: input.signal,
  });
  if (artifactHint.checksum !== undefined) {
    const suppliedChecksum = normalizeStrongChecksum(artifactHint.checksum);
    if (!suppliedChecksum) throw new Error("Cannot register artifact: supplied checksum must be a SHA-256 checksum.");
    if (suppliedChecksum !== registration.artifact.checksum) {
      throw new Error(`Cannot register artifact: supplied checksum does not match authoritative source bytes for ${normalizedPath}.`);
    }
  }
  const persistedArtifact: ResearchArtifact = {
    ...artifactHint,
    ...registration.artifact,
    name: cleanText(artifactHint.name) || registration.artifact.name,
    path: normalizedPath,
    scanEvidence: registration.evidence as unknown as Record<string, unknown>,
  };
  const createdAt = cleanText(input.createdAt) || new Date().toISOString();
  const object: ResearchObject = {
    kind: "artifact",
    title: cleanText(input.title) || persistedArtifact.name || titleFromArtifactName(persistedArtifact.filename ?? normalizedPath),
    summary: cleanText(input.summary) || `Registered artifact ${normalizedPath}.`,
    status: "registered",
    createdAt,
    updatedAt: createdAt,
    source: cleanText(input.source) || normalizedPath,
    tags: uniqueStrings(["artifact", registration.classification.kind, ...(input.tags ?? [])]),
    sensitivity: input.sensitivity,
    private: input.private === true || input.sensitivity != null && input.sensitivity !== "public" ? true : undefined,
    doi: cleanText(input.doi) || undefined,
    identifiers: input.identifiers,
    artifacts: [persistedArtifact],
  };
  const note = buildResearchObjectNote(object, { folder: generatedFolder(app as never, "Research") });
  return {
    object,
    note,
    registration,
    sourceRevision: registration.evidence.revision as VaultRevision,
  };
}

/**
 * Write a record returned by `buildAuthoritativeArtifactRecord` with the same
 * output CAS discipline used by bridge operations.  Existing targets are
 * never modified through `modify()`; `process()` rechecks the complete target
 * note revision in its atomic callback before replacing it.
 */
export async function writeAuthoritativeArtifactRecord(
  app: unknown,
  record: AuthoritativeArtifactRecord,
  options: AuthoritativeArtifactRecordWriteOptions,
): Promise<AuthoritativeArtifactRecordWriteResult> {
  const artifact = record.registration?.artifact ?? record.object?.artifacts?.[0];
  const sourcePath = cleanText(artifact?.path) || cleanText(artifact?.filename);
  if (!sourcePath || artifactSourcePathReason(sourcePath)) {
    throw new Error("Cannot write artifact record: scanned source path must be vault-relative.");
  }
  const rawPath = cleanText(options.path);
  if (!rawPath || artifactSourcePathReason(rawPath)) throw new Error("Artifact record path must be vault-relative.");
  const source = normalizeArtifactSourcePath(sourcePath);
  const path = normalizeArtifactSourcePath(rawPath);
  assertArtifactSourcePathDiffersFromRecordPath(source, path);
  const vault = (app as AuthoritativeArtifactVaultApp | undefined)?.vault;
  if (!vault || typeof vault.getAbstractFileByPath !== "function") {
    throw new Error("Cannot write artifact record: vault APIs are unavailable.");
  }

  assertOutsideArtifactConfig(path, vault.configDir);
  return withVaultPathLocks(
    vault as object,
    [vaultPathLockKey(source), vaultPathLockKey(path)],
    async () => {
      await verifyAuthoritativeArtifactRecordSource(app, record);
      const existing = vault.getAbstractFileByPath!(path);
      if (!existing) {
        if (options.overwrite === true) throw new Error(`Cannot overwrite missing artifact record: ${path}.`);
        if (typeof vault.create !== "function") throw new Error("Cannot write artifact record: vault create API is unavailable.");
        if (
          (typeof vault.delete !== "function" && typeof vault.trash !== "function")
          || typeof (vault.read ?? vault.cachedRead) !== "function"
        ) {
          throw new Error("Cannot write artifact record safely: create rollback API is unavailable.");
        }
        const created = await vault.create(path, record.note.markdown) ?? vault.getAbstractFileByPath!(path);
        const ownsRecord = captureArtifactRecordOwner(vault, path, created);
        try {
          await verifyAuthoritativeArtifactRecordSource(app, record);
        } catch (error) {
          try {
            await removeCreatedArtifactRecord(vault, path, created, record.note.markdown, ownsRecord);
          } catch (rollbackError) {
            const rollbackMessage = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
            throw new Error(`${error instanceof Error ? error.message : String(error)} Destination cleanup failed for ${path}: ${rollbackMessage}`);
          }
          throw error;
        }
        return { action: "created", path };
      }
      if (isArtifactVaultFolderLike(existing)) throw new Error(`Cannot overwrite artifact record: destination is a folder: ${path}.`);
      if (options.overwrite !== true) throw new Error(`Artifact record already exists: ${path}.`);
      if (typeof vault.process !== "function") {
        throw new Error("Cannot safely overwrite the artifact record: this vault does not support safe note updates.");
      }
      // The caller must capture this revision before any user confirmation dialog.
      // Re-reading here would turn a stale overwrite approval into permission to
      // replace a newer note that changed while the dialog was open.
      const expected = options.expectedRevision
        ? normalizeVaultRevision(options.expectedRevision)
        : null;
      if (!expected) throw new Error("Artifact record overwrite requires a strong sha256 revision.");
      let previousContent: string | null = null;
      await vault.process(existing, (sourceText) => {
        const actual = computeVaultRevision(sourceText);
        if (actual !== expected) {
          throw new Error(`Artifact record changed during mutation (expected ${expected}, found ${actual}).`);
        }
        assertNonInventoryOutputTarget(vault, path, sourceText);
        previousContent = sourceText;
        return record.note.markdown;
      });
      try {
        await verifyAuthoritativeArtifactRecordSource(app, record);
      } catch (error) {
        if (previousContent !== null) {
          try {
            const writtenRevision = computeVaultRevision(record.note.markdown);
            await vault.process(existing, (currentContent) => {
              const currentRevision = computeVaultRevision(currentContent);
              if (currentRevision !== writtenRevision) {
                throw new Error("destination changed during rollback; refusing to overwrite a newer edit");
              }
              return previousContent!;
            });
          } catch (rollbackError) {
            const rollbackMessage = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
            throw new Error(`${error instanceof Error ? error.message : String(error)} Destination rollback failed: ${rollbackMessage}`);
          }
        }
        throw error;
      }
      return { action: "overwritten", path };
    },
  );
}

/** Capture a destination note revision before collision confirmation. */
export async function readAuthoritativeArtifactRecordRevision(
  app: unknown,
  rawPath: string,
): Promise<VaultRevision> {
  const path = cleanText(rawPath);
  if (!path || artifactSourcePathReason(path)) throw new Error("Artifact record path must be vault-relative.");
  const vault = (app as AuthoritativeArtifactVaultApp | undefined)?.vault;
  if (!vault || typeof vault.getAbstractFileByPath !== "function") {
    throw new Error("Cannot read artifact record revision: vault APIs are unavailable.");
  }
  assertOutsideArtifactConfig(path, vault.configDir);
  const file = vault.getAbstractFileByPath(normalizeArtifactSourcePath(path));
  if (!file || isArtifactVaultFolderLike(file)) throw new Error(`Cannot read artifact record revision: note was not found: ${path}.`);
  return readVaultTextRevision(vault, file, path);
}

/** Re-read the source immediately before a note mutation.  The registration
 * note is valid only for the exact byte revision that produced its evidence;
 * a changed source must leave the destination untouched. */
async function verifyAuthoritativeArtifactRecordSource(
  app: unknown,
  record: AuthoritativeArtifactRecord,
): Promise<void> {
  const artifact = record.registration?.artifact ?? record.object?.artifacts?.[0];
  const sourcePath = cleanText(artifact?.path) || cleanText(artifact?.filename);
  if (!sourcePath) throw new Error("Cannot write artifact record: scanned source path is missing.");
  const pathReason = artifactSourcePathReason(sourcePath);
  if (pathReason) throw new Error(`Cannot write artifact record: ${pathReason}.`);
  const path = normalizeArtifactSourcePath(sourcePath);
  const vault = (app as AuthoritativeArtifactVaultApp | undefined)?.vault;
  if (!vault || typeof vault.getAbstractFileByPath !== "function" || typeof vault.readBinary !== "function") {
    throw new Error("Cannot write artifact record: authoritative source read APIs are unavailable.");
  }
  assertOutsideArtifactConfig(path, vault.configDir);
  const file = vault.getAbstractFileByPath(path);
  if (!file || isArtifactVaultFolderLike(file)) {
    throw new Error(`Cannot write artifact record: source file was not found in the vault: ${path}.`);
  }
  const statSize = (file as { stat?: { size?: unknown } } | null | undefined)?.stat?.size;
  if (typeof statSize === "number" && Number.isFinite(statSize) && statSize > MAX_AUTHORITATIVE_ARTIFACT_BYTES) {
    throw new Error(
      `Cannot write artifact record: complete content security scan exceeds ${MAX_AUTHORITATIVE_ARTIFACT_BYTES} bytes; use a bounded streaming scan path.`,
    );
  }
  const bytes = await readVaultBinaryWithTimeout(
    (target, options) => vault.readBinary!(target, options),
    file,
    path,
  );
  if (!(bytes instanceof ArrayBuffer) && !(bytes instanceof Uint8Array)) {
    throw new Error(`Cannot write artifact record: vault returned invalid bytes for ${path}.`);
  }
  if (typeof statSize === "number" && Number.isFinite(statSize) && statSize !== bytes.byteLength) {
    throw new ArtifactScanError(
      `Cannot write artifact record: authoritative read was incomplete for ${path} (expected ${statSize} bytes, received ${bytes.byteLength}); retry the full scan.`,
      "indeterminate",
    );
  }
  const registration = scanAuthoritativeArtifactBytes({
    path,
    bytes,
    revision: record.sourceRevision,
    name: artifact?.name,
    extension: artifact?.filename ? fileExtension(artifact.filename) : undefined,
    mimeType: artifact?.mimeType,
  });
  const expectedChecksum = normalizeStrongChecksum(artifact?.checksum ?? "");
  if (!expectedChecksum || registration.artifact.checksum !== expectedChecksum) {
    throw new Error(`Cannot write artifact record: authoritative source checksum changed for ${path}.`);
  }
}

async function readVaultTextRevision(
  vault: NonNullable<AuthoritativeArtifactVaultApp["vault"]>,
  file: unknown,
  path: string,
): Promise<VaultRevision> {
  // Obsidian Vault methods depend on their receiver (`this.adapter`). Do not
  // detach read/cachedRead into a bare function or collision arbitration will
  // fail only in the real app while arrow-function test doubles keep passing.
  if (typeof vault.read === "function") {
    return computeVaultRevision(await vault.read.call(vault, file));
  }
  if (typeof vault.cachedRead === "function") {
    return computeVaultRevision(await vault.cachedRead.call(vault, file));
  }
  throw new Error(`Cannot safely update artifact record ${path}: this vault cannot read note text.`);
}

function normalizeArtifactSourcePath(path: string): string {
  return cleanPath(path)
    .replace(/\/+/g, "/")
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".")
    .reduce<string[]>((segments, segment) => {
      if (segment === "..") segments.pop();
      else segments.push(segment);
      return segments;
    }, [])
    .join("/");
}

/** Capture ownership before checking the source again. A replacement can have
 * identical content, and an original file can move while a read is pending. */
function captureArtifactRecordOwner(
  vault: NonNullable<AuthoritativeArtifactVaultApp["vault"]>,
  path: string,
  created: unknown,
): () => boolean {
  if (!created || typeof created !== "object" || isArtifactVaultFolderLike(created)) return () => false;
  const file = created as { path?: string; stat?: { size?: number; mtime?: number; ctime?: number } };
  const { size, mtime, ctime } = file.stat ?? {};
  return () => file.path === path && vault.getAbstractFileByPath?.(path) === created
    && !isArtifactVaultFolderLike(file)
    && file.stat?.size === size && file.stat?.mtime === mtime && file.stat?.ctime === ctime;
}

async function removeCreatedArtifactRecord(
  vault: NonNullable<AuthoritativeArtifactVaultApp["vault"]>,
  path: string,
  created: unknown,
  expectedContent: string,
  ownsRecord: () => boolean,
): Promise<void> {
  const read = vault.read ?? vault.cachedRead;
  if (typeof read !== "function") throw new Error("destination cleanup read API is unavailable");
  if (!ownsRecord() || await read.call(vault, created) !== expectedContent || !ownsRecord()
    || await read.call(vault, created) !== expectedContent || !ownsRecord()) {
    throw new Error("destination changed during cleanup; refusing to delete a newer edit");
  }
  const cleanupErrors: string[] = [];
  if (typeof vault.delete === "function") {
    try {
      // Roll back only the unchanged artifact record just created above.
      await vault.delete(created, true);
    } catch (error) {
      cleanupErrors.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (vault.getAbstractFileByPath?.(path)) {
    if (typeof vault.trash === "function") {
      try {
        // A failed delete may yield to another writer. Re-read through the
        // vault receiver and recheck ownership before the fallback.
        if (!ownsRecord() || await read.call(vault, created) !== expectedContent || !ownsRecord()) {
          throw new Error("destination changed during cleanup; refusing to trash a newer edit");
        }
        await vault.trash(created, true);
      } catch (error) {
        cleanupErrors.push(error instanceof Error ? error.message : String(error));
      }
    }
  }
  if (vault.getAbstractFileByPath?.(path)) {
    const detail = cleanupErrors.length > 0 ? ` (${cleanupErrors.join("; ")})` : "";
    throw new Error(`created destination remains after cleanup${detail}`);
  }
}

/** Reject a record path that would overwrite the source artifact itself. */
export function assertArtifactSourcePathDiffersFromRecordPath(
  sourcePath: string,
  recordPath: string,
): void {
  const source = normalizeArtifactSourcePath(sourcePath);
  const record = normalizeArtifactSourcePath(recordPath);
  const sourceAlias = source.normalize("NFC").toLocaleLowerCase("en-US");
  const recordAlias = record.normalize("NFC").toLocaleLowerCase("en-US");
  if (sourceAlias && recordAlias && sourceAlias === recordAlias) {
    throw new Error(`Cannot register artifact: source path and record path must differ (${source}).`);
  }
}

function normalizeStrongChecksum(value: string): string | undefined {
  const clean = cleanText(value).replace(/^sha-?256[:=]\s*/i, "").toLowerCase();
  return /^[0-9a-f]{64}$/.test(clean) ? clean : undefined;
}

function isArtifactVaultFolderLike(value: unknown): boolean {
  return Boolean(value && typeof value === "object" && Array.isArray((value as { children?: unknown }).children));
}

interface ArtifactContentScanResult {
  state: ArtifactScanState;
  reason?: string;
  bytesScanned: number;
  candidatesInspected: number;
  candidatesSkipped: number;
  budgetExhausted: boolean;
  complete: boolean;
}

interface ArtifactTextScanResult {
  state: ArtifactScanState;
  reason?: string;
  candidatesInspected: number;
  candidatesSkipped: number;
  budgetExhausted: boolean;
  complete: boolean;
}

interface ArtifactCandidateScanState {
  inspected: number;
  skipped: number;
  budgetExhausted: boolean;
  postBudgetProbes: number;
  observations: Map<string, ArtifactCandidateObservation>;
}

interface ArtifactCandidateObservation {
  /** Longest authoritative end byte observed for this candidate start. */
  longestEnd: number;
  /** True once a later overlapping window observes a terminating boundary. */
  terminationBoundaryObserved: boolean;
}

interface ArtifactTextScanOptions {
  candidateState?: ArtifactCandidateScanState;
  /** Absolute byte offset of `content` in the authoritative source. */
  byteOffset?: number;
  encoding?: AuthoritativeSecretScanEncoding;
  dataOffset?: number;
  keyPrefix?: string;
}

type OpaqueArtifactPolicyResult = {
  reason: string;
  bytesInspected: number;
} | { abif: Extract<AbifArtifactAttestation, { ok: true }> };

const OPAQUE_POLICY_INSPECTION_BYTES = 128 * 1024;

/**
 * Recognized compressed/document containers are not plain byte streams. A
 * credential can be encrypted or compressed inside them while the outer bytes
 * look harmless. Without a vetted parser enforcing entry-count,
 * decompressed-byte, nesting, timeout, and encryption limits, fail closed.
 * Signature checks prevent a misleading extension from bypassing the policy;
 * extension/MIME checks prevent a truncated or malformed container from being
 * treated as ordinary text.
 */
function opaqueArtifactPolicy(
  bytes: Uint8Array,
  hint?: AuthoritativeSecretScanHint,
): OpaqueArtifactPolicyResult | undefined {
  const descriptor = [hint?.extension, hint?.name, hint?.path]
    .filter((value): value is string => typeof value === "string")
    .join(" ")
    .toLowerCase();
  const mime = hint?.mimeType?.trim().toLowerCase() ?? "";
  const zipSignature = hasBytePrefix(bytes, [0x50, 0x4b, 0x03, 0x04])
    || hasBytePrefix(bytes, [0x50, 0x4b, 0x05, 0x06])
    || hasBytePrefix(bytes, [0x50, 0x4b, 0x07, 0x08]);
  const officeOpenXml = /(?:^|[.\\/])(?:docx|docm|dotx|dotm|xlsx|xlsm|xltx|xltm|pptx|pptm|potx|potm)(?:$|[?/# ])/u.test(descriptor)
    || /vnd\.openxmlformats-officedocument|vnd\.ms-(?:word|excel|powerpoint)/u.test(mime);
  const zipNamed = /(?:^|[.\\/])(?:zip|jar|apk|epub|whl|kmz|vsdx|odt|ods|odp)(?:$|[?/# ])/u.test(descriptor)
    || /(?:application|model)\/(?:zip|x-zip-compressed)|\+zip\b/u.test(mime);
  if (zipSignature || officeOpenXml || zipNamed) {
    const encrypted = zipSignature && bytes.byteLength >= 8 && ((bytes[6] | bytes[7] << 8) & 0x0001) !== 0;
    const compressedSize = zipSignature && bytes.byteLength >= 26 ? readUint32Le(bytes, 18) : 0;
    const uncompressedSize = zipSignature && bytes.byteLength >= 26 ? readUint32Le(bytes, 22) : 0;
    const suspiciousExpansion = uncompressedSize > 0
      && (compressedSize === 0 || uncompressedSize > 100 * compressedSize || uncompressedSize > 256 * 1024 * 1024);
    const boundedText = boundedOpaqueAscii(bytes);
    const nestedName = /\.(?:zip|gz|tgz|7z|rar|bz2|xz|zst|docx|xlsx|pptx)(?:\x00|\s|$)/iu.test(boundedText);
    const signals = [
      encrypted ? "encrypted-entry flag detected" : "encryption status unverified",
      nestedName ? "nested-container name detected" : "nested archives unverified",
      suspiciousExpansion ? "suspicious expansion ratio detected" : "decompressed sizes unverified",
    ];
    return {
      reason: `opaque ${officeOpenXml ? "OOXML ZIP" : "ZIP"} container is not parsed by the bounded artifact policy (${signals.join("; ")}); archive-bomb safety cannot be attested`,
      bytesInspected: Math.min(bytes.byteLength, OPAQUE_POLICY_INSPECTION_BYTES * 2),
    };
  }

  const gzip = hasBytePrefix(bytes, [0x1f, 0x8b])
    || /(?:^|[.\\/])(?:gz|gzip|tgz)(?:$|[?/# ])/u.test(descriptor)
    || /application\/(?:gzip|x-gzip)/u.test(mime);
  const otherArchive = hasBytePrefix(bytes, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07])
    || hasBytePrefix(bytes, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])
    || hasBytePrefix(bytes, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])
    || hasBytePrefix(bytes, [0x42, 0x5a, 0x68])
    || hasBytePrefix(bytes, [0x28, 0xb5, 0x2f, 0xfd])
    || hasAsciiAt(bytes, 257, "ustar")
    || /(?:^|[.\\/])(?:tar|rar|7z|bz2|xz|zst)(?:$|[?/# ])/u.test(descriptor)
    || /application\/(?:x-tar|x-7z-compressed|vnd\.rar|x-rar-compressed|x-bzip2|x-xz|zstd)/u.test(mime);
  if (gzip || otherArchive) {
    return {
      reason: `opaque ${gzip ? "gzip" : "compressed archive"} payload is not parsed by the bounded artifact policy; encryption, nested members, decompressed size, and archive-bomb expansion cannot be attested`,
      bytesInspected: Math.min(bytes.byteLength, gzip ? 10 : 262),
    };
  }

  const pdf = hasBytePrefix(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])
    || /(?:^|[.\\/])pdf(?:$|[?/# ])/u.test(descriptor)
    || mime === "application/pdf";
  if (pdf) {
    const encrypted = /\/Encrypt\b/u.test(boundedOpaqueAscii(bytes));
    return {
      reason: `opaque ${encrypted ? "encrypted " : ""}PDF is not parsed by the bounded artifact policy; object streams, embedded files, encryption, and decompression bounds cannot be attested`,
      bytesInspected: Math.min(bytes.byteLength, OPAQUE_POLICY_INSPECTION_BYTES * 2),
    };
  }

  const compoundOffice = hasBytePrefix(bytes, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
    || /(?:^|[.\\/])(?:doc|xls|ppt)(?:$|[?/# ])/u.test(descriptor);
  if (compoundOffice) {
    return {
      reason: "opaque compound Office document is not parsed by the bounded artifact policy; embedded streams, encryption, and expansion bounds cannot be attested",
      bytesInspected: Math.min(bytes.byteLength, 8),
    };
  }

  const snapGene = /(?:^|[.\\/])(?:dna|xdna)(?:$|[?/# ])/u.test(descriptor)
    || /snapgene/u.test(mime)
    || boundedOpaqueAscii(bytes.subarray(0, Math.min(bytes.byteLength, 256))).includes("SnapGene");
  if (snapGene) {
    return {
      reason: "opaque SnapGene binary is not parsed by the bounded artifact policy; packet contents and embedded metadata cannot be attested",
      bytesInspected: Math.min(bytes.byteLength, 256),
    };
  }

  const sequencingTrace = hasBytePrefix(bytes, [0x41, 0x42, 0x49, 0x46])
    || /(?:^|[.\\/])(?:ab1|abi)(?:$|[?/# ])/u.test(descriptor)
    || /sequencing|abif/u.test(mime);
  if (sequencingTrace) {
    const attestation = attestAbifArtifact(bytes);
    if (attestation.ok) return { abif: attestation };
    return {
      reason: `opaque sequencing-trace binary cannot be attested: ${attestation.reason}`,
      bytesInspected: bytes.byteLength,
    };
  }

  const binaryImage = isOpaqueImage(bytes, descriptor, mime);
  if (binaryImage) {
    return {
      reason: `opaque ${binaryImage} image is not logically parsed by the artifact security policy; compressed pixels, profiles, and embedded metadata cannot be attested`,
      bytesInspected: Math.min(bytes.byteLength, 16),
    };
  }

  const binaryData = opaqueScientificDataLabel(bytes, descriptor, mime);
  if (binaryData) {
    return {
      reason: `opaque ${binaryData} data/notebook binary is not logically parsed by the artifact security policy; internal records and embedded metadata cannot be attested`,
      bytesInspected: Math.min(bytes.byteLength, 32),
    };
  }
  return undefined;
}

function hasBytePrefix(bytes: Uint8Array, prefix: readonly number[]): boolean {
  return bytes.byteLength >= prefix.length && prefix.every((byte, index) => bytes[index] === byte);
}

function hasAsciiAt(bytes: Uint8Array, offset: number, value: string): boolean {
  return bytes.byteLength >= offset + value.length
    && [...value].every((character, index) => bytes[offset + index] === character.charCodeAt(0));
}

function isOpaqueImage(bytes: Uint8Array, descriptor: string, mime: string): string | undefined {
  if (hasBytePrefix(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "PNG";
  if (hasBytePrefix(bytes, [0xff, 0xd8, 0xff])) return "JPEG";
  if (hasBytePrefix(bytes, [0x47, 0x49, 0x46, 0x38])) return "GIF";
  if (hasBytePrefix(bytes, [0x42, 0x4d])) return "BMP";
  if (hasBytePrefix(bytes, [0x49, 0x49, 0x2a, 0x00]) || hasBytePrefix(bytes, [0x4d, 0x4d, 0x00, 0x2a])) return "TIFF";
  if (hasAsciiAt(bytes, 0, "RIFF") && hasAsciiAt(bytes, 8, "WEBP")) return "WebP";
  if (hasAsciiAt(bytes, 4, "ftyp") && /(?:avif|heic|heif|mif1)/u.test(boundedOpaqueAscii(bytes.subarray(0, Math.min(bytes.byteLength, 32))))) return "HEIF/AVIF";
  const extension = descriptor.match(/(?:^|[.\\/])(png|jpe?g|gif|webp|bmp|tiff?|ico|heic|heif|avif)(?:$|[?/# ])/u)?.[1];
  if (extension) return extension.toUpperCase();
  if (mime.startsWith("image/") && mime !== "image/svg+xml") return mime.slice("image/".length).toUpperCase();
  return undefined;
}

function opaqueScientificDataLabel(bytes: Uint8Array, descriptor: string, mime: string): string | undefined {
  if (hasBytePrefix(bytes, [0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a])) return "HDF5";
  if (hasBytePrefix(bytes, [0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59])) return "NumPy";
  if (hasBytePrefix(bytes, [0x43, 0x44, 0x46, 0x01])
    || hasBytePrefix(bytes, [0x43, 0x44, 0x46, 0x02])
    || hasBytePrefix(bytes, [0x43, 0x44, 0x46, 0x05])) return "NetCDF";
  if (hasAsciiAt(bytes, 0, "PAR1")) return "Parquet";
  if (hasAsciiAt(bytes, 0, "ARROW1")) return "Arrow";
  if (hasAsciiAt(bytes, 0, "SQLite format 3\u0000")) return "SQLite";
  if (hasAsciiAt(bytes, 0, "CRAM")) return "CRAM";
  if (hasAsciiAt(bytes, 0, "BCF")) return "BCF";
  if (hasAsciiAt(bytes, 0, "MATLAB 5.0 MAT-file")) return "MATLAB";
  if (hasAsciiAt(bytes, 128, "DICM")) return "DICOM";
  if (hasAsciiAt(bytes, 0, "SIMPLE  =")) return "FITS";
  const extension = descriptor.match(/(?:^|[.\\/])(npy|npz|h5|hdf5|h5ad|loom|fast5|pod5|mat|nc|cdf|parquet|arrow|feather|sqlite|sqlite3|db3|duckdb|rds|sav|sas7bdat|dta|pkl|pickle|joblib|cram|bcf|bam|2bit|bigwig|bigbed|bw|bb|hic|cool|mcool|sra|bcl|sff|scf|dcd|xtc|trr|nii|dcm|fits?|edf|mrc|ccp4|map|nd2|czi|lif|svs|dm3|dm4|wiff|mz5|one)(?:$|[?/# ])/u)?.[1];
  if (extension) return extension.toUpperCase();
  if (/application\/(?:x-hdf5|vnd\.apache\.parquet|x-numpy|x-netcdf|x-sqlite3|x-sas-data|x-stata|x-pickle|dicom)/u.test(mime)) return "scientific";
  if (mime.startsWith("audio/") || mime.startsWith("video/")) return "media";
  return undefined;
}

function readUint32Le(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]
    + bytes[offset + 1] * 0x100
    + bytes[offset + 2] * 0x1_0000
    + bytes[offset + 3] * 0x1_000000) >>> 0;
}

function boundedOpaqueAscii(bytes: Uint8Array): string {
  const headEnd = Math.min(bytes.byteLength, OPAQUE_POLICY_INSPECTION_BYTES);
  const tailStart = Math.max(headEnd, bytes.byteLength - OPAQUE_POLICY_INSPECTION_BYTES);
  const decoder = new TextDecoder("latin1");
  const head = decoder.decode(bytes.subarray(0, headEnd));
  const tail = tailStart < bytes.byteLength ? decoder.decode(bytes.subarray(tailStart)) : "";
  return `${head}\n${tail}`;
}

function unsupportedLogicalTextReason(bytes: Uint8Array): string | undefined {
  const encoding = hasBytePrefix(bytes, [0xff, 0xfe])
    ? "utf-16le"
    : hasBytePrefix(bytes, [0xfe, 0xff])
      ? "utf-16be"
      : "utf-8";
  const decoder = new TextDecoder(encoding, { fatal: true });
  const validateDecodedText = (text: string): boolean => {
    for (const character of text) {
      const code = character.codePointAt(0) ?? 0;
      if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0c && code !== 0x0d)
        || code === 0x7f
        || code >= 0x80 && code <= 0x9f) {
        return false;
      }
    }
    return true;
  };
  try {
    // Validate in bounded chunks. The authoritative input itself is capped,
    // but constructing a second full-file string just to decide whether the
    // bytes are plain text would still create an avoidable memory spike.
    for (let offset = 0; offset < bytes.byteLength; offset += AUTHORITATIVE_SECRET_SCAN_CHUNK_BYTES) {
      const end = Math.min(bytes.byteLength, offset + AUTHORITATIVE_SECRET_SCAN_CHUNK_BYTES);
      const decoded = decoder.decode(bytes.subarray(offset, end), { stream: end < bytes.byteLength });
      if (!validateDecodedText(decoded)) {
        return "opaque or unsupported binary payload has no complete logical-content parser";
      }
    }
    if (!validateDecodedText(decoder.decode())) {
      return "opaque or unsupported binary payload has no complete logical-content parser";
    }
  } catch {
    return "opaque or unsupported binary payload has no complete logical-content parser";
  }
  return undefined;
}

/**
 * Scan every authoritative byte in bounded overlapping windows. The overlap
 * catches tokens split at a chunk boundary; a suspicious unbounded candidate
 * that still reaches the end of a window fails closed rather than being
 * silently attested as safe. Sequence/structure bodies are masked before
 * generic Base64 candidate decoding, while metadata and comment text and ordinary
 * free-text remain fully covered by the same credential expressions.
 */
function scanAuthoritativeArtifactContent(
  bytes: Uint8Array,
  signal?: AbortSignal,
  hint?: AuthoritativeSecretScanHint,
): ArtifactContentScanResult {
  const unsupportedBom = bytes.byteLength >= 4 && (
    bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0xfe && bytes[3] === 0xff
    || bytes[0] === 0xff && bytes[1] === 0xfe && bytes[2] === 0x00 && bytes[3] === 0x00
  );
  if (unsupportedBom) {
    return {
      state: "indeterminate",
      reason: "unsupported UTF-32 text encoding",
      bytesScanned: 4,
      candidatesInspected: 0,
      candidatesSkipped: 1,
      budgetExhausted: false,
      complete: false,
    };
  }
  const opaquePolicy = opaqueArtifactPolicy(bytes, hint);
  if (opaquePolicy && "reason" in opaquePolicy) {
    return {
      state: "indeterminate",
      reason: opaquePolicy.reason,
      bytesScanned: opaquePolicy.bytesInspected,
      candidatesInspected: 0,
      candidatesSkipped: 1,
      budgetExhausted: false,
      complete: false,
    };
  }
  if (opaquePolicy && "abif" in opaquePolicy) {
    // Scan the complete logical metadata, including XML and inline strings.
    // Only validated DNA bases are excluded from credential/Base64 heuristics.
    // Never interpret fluorescence, numeric bytes or string framing as text.
    const metadata = opaquePolicy.abif.textFields
      .filter((field) => field.tagName !== "PBAS")
      .map((field) => field.text)
      .join("\n");
    const scan = scanAuthoritativeArtifactText(new TextEncoder().encode(metadata), signal, undefined, "generic");
    return { ...scan, bytesScanned: signal?.aborted ? 0 : bytes.byteLength };
  }
  return scanAuthoritativeArtifactText(bytes, signal, hint);
}

/** Shared complete text scan after container-specific structural inspection. */
function scanAuthoritativeArtifactText(
  bytes: Uint8Array,
  signal?: AbortSignal,
  hint?: AuthoritativeSecretScanHint,
  formatOverride?: AuthoritativeSecretScanFormat,
): ArtifactContentScanResult {
  const bomEncoding = bytes.byteLength >= 2
    ? bytes[0] === 0xff && bytes[1] === 0xfe
      ? "utf-16le"
      : bytes[0] === 0xfe && bytes[1] === 0xff
        ? "utf-16be"
        : undefined
    : undefined;
  // Always include both BOM-less UTF-16 interpretations. A file producer is
  // allowed to omit a BOM, and decoding only the parity suggested by a short
  // heuristic can miss a secret in a binary container or a short text file.
  const format = formatOverride ?? inferAuthoritativeSecretScanFormat(hint, bytes);
  // Only strictly decoded plain content can receive a complete safe result.
  // Known opaque types returned above are rejected immediately; an unknown
  // byte stream is still scanned for definite credentials, but remains
  // indeterminate if it cannot truthfully be interpreted as plain text.
  const unsupportedLogicalContent = unsupportedLogicalTextReason(bytes);
  // FASTQ has an exact four-line record grammar. Validate and mask its
  // sequence and quality lines at the byte boundary before any credential
  // expression runs. This avoids both protein/DNA false positives and the
  // generic Base64 candidate budget while leaving headers fully scannable.
  const fastqMask = format === "fastq" ? maskSingleLineFastqBytes(bytes) : undefined;
  if (fastqMask?.reason) {
    return {
      state: "indeterminate",
      reason: fastqMask.reason,
      bytesScanned: bytes.byteLength,
      candidatesInspected: 0,
      candidatesSkipped: 1,
      budgetExhausted: false,
      complete: false,
    };
  }
  const scanBytes = fastqMask?.bytes ?? bytes;
  const encodings: readonly AuthoritativeSecretScanEncoding[] = format === "fastq"
    ? ["utf-8"]
    : bomEncoding
    ? ["utf-8", bomEncoding]
    : AUTHORITATIVE_SECRET_SCAN_ENCODINGS;
  const candidateState: ArtifactCandidateScanState = {
    inspected: 0,
    skipped: 0,
    budgetExhausted: false,
    postBudgetProbes: 0,
    observations: new Map<string, ArtifactCandidateObservation>(),
  };
  let blockedReason: string | undefined;
  let indeterminateReason: string | undefined = unsupportedLogicalContent;
  let bytesScanned = 0;
  for (let offset = 0; offset < bytes.byteLength; offset += AUTHORITATIVE_SECRET_SCAN_CHUNK_BYTES) {
    if (signal?.aborted) {
      return {
        state: "indeterminate",
        reason: "scan cancelled",
        bytesScanned,
        candidatesInspected: candidateState.inspected,
        candidatesSkipped: candidateState.skipped,
        budgetExhausted: candidateState.budgetExhausted,
        complete: false,
      };
    }
    const rawWindowStart = Math.max(0, offset - AUTHORITATIVE_SECRET_SCAN_OVERLAP_BYTES);
    const rawWindowEnd = Math.min(
      bytes.byteLength,
      offset + AUTHORITATIVE_SECRET_SCAN_CHUNK_BYTES,
    );
    const isFinalWindow = rawWindowEnd >= bytes.byteLength;
    for (const encoding of encodings) {
      const { start, end } = alignAuthoritativeSecretWindow(
        rawWindowStart,
        rawWindowEnd,
        bytes.byteLength,
        encoding,
        bomEncoding ? 2 : 0,
      );
      let text: string;
      try {
        text = decodeAuthoritativeSecretWindow(scanBytes, start, end, encoding);
      } catch {
        indeterminateReason ||= `decoder/resource limit for ${encoding}`;
        candidateState.skipped += 1;
        continue;
      }

      // Known biological formats expose only metadata and comment text to direct
      // credential expressions. Running AKIA-style expressions over sequence
      // rows makes valid proteins indistinguishable from AWS identifiers.
      // FASTQ bytes were already masked above so byte offsets remain
      // authoritative across overlapping windows.
      const scanText = format === "fastq" ? text : formatAwareSecretText(text, format);
      const textScan = scanArtifactTextForSecretDetailed(
        scanText,
        isFinalWindow,
        MAX_BASE64_CANDIDATES_PER_SCAN,
        0,
        {
          candidateState,
          byteOffset: start,
          encoding,
          // A BOM is consumed only when this window starts at byte zero. An
          // overlapping later window starts in the middle of the payload, so
          // adding the BOM offset there would defeat byte-range deduplication.
          dataOffset: bomEncoding && start === 0 ? 2 : 0,
          keyPrefix: format,
        },
      );
      if (textScan.state === "blocked" && !blockedReason) blockedReason = textScan.reason;
      if (textScan.state === "indeterminate" && !indeterminateReason) {
        indeterminateReason = textScan.reason;
      }
      const unresolved = unresolvedSecretCandidateAtWindowEnd(scanText, isFinalWindow);
      if (unresolved) {
        indeterminateReason ||= unresolved;
        candidateState.skipped += 1;
      }
    }
    bytesScanned = Math.max(bytesScanned, rawWindowEnd);
  }
  if ([...candidateState.observations.values()].some((observation) => !observation.terminationBoundaryObserved)) {
    indeterminateReason ||= "encoded credential candidate crosses a scan chunk boundary";
  }
  // A definite secret dominates every earlier budget/decode/boundary
  // uncertainty. This is especially important when an encoded credential is
  // the first candidate after the 64-item generic budget.
  const state: ArtifactScanState = blockedReason
    ? "blocked"
    : indeterminateReason || candidateState.budgetExhausted
      ? "indeterminate"
      : "safe";
  return {
    state,
    reason: blockedReason ?? indeterminateReason,
    bytesScanned,
    candidatesInspected: candidateState.inspected,
    candidatesSkipped: candidateState.skipped,
    budgetExhausted: candidateState.budgetExhausted,
    complete: state === "safe" || state === "blocked",
  };
}

function inferAuthoritativeSecretScanFormat(
  hint: AuthoritativeSecretScanHint | undefined,
  bytes: Uint8Array,
): AuthoritativeSecretScanFormat {
  const rawName = [hint?.extension, hint?.name, hint?.path]
    .filter((value): value is string => typeof value === "string")
    .join(" ")
    .toLowerCase();
  const mime = hint?.mimeType?.trim().toLowerCase() ?? "";
  if (/(?:^|[.\\/])(?:fastq|fq)(?:$|[?/# ])/.test(rawName) || /fastq/.test(mime)) return "fastq";
  if (/(?:^|[.\\/])(?:fa|fasta|fas|fna|ffn|faa|frn)(?:$|[?/# ])/.test(rawName) || /fasta/.test(mime)) return "fasta";
  if (/(?:^|[.\\/])(?:gb|gbk|gbff|genbank)(?:$|[?/# ])/.test(rawName) || /genbank/.test(mime)) return "genbank";
  if (/(?:^|[.\\/])(?:aln|clustal|clustalw|msa|sto|stockholm)(?:$|[?/# ])/.test(rawName) || /stockholm|clustal|alignment/.test(mime)) return "alignment";
  if (/(?:^|[.\\/])(?:pdb|ent|cif|mmcif)(?:$|[?/# ])/.test(rawName) || /pdb|mmcif|cif/.test(mime)) return "structure";
  if (/(?:^|[.\\/])(?:nwk|newick|tree|tre)(?:$|[?/# ])/.test(rawName) || /newick|phylogen/.test(mime)) return "tree";
  if (/(?:^|[.\\/])(?:ab1|abi)(?:$|[?/# ])/.test(rawName) || /sequencing|abif/.test(mime)) return "trace";
  // ABIF files have a stable magic prefix even when an adapter omits the
  // extension. Keep this check after the textual format hints so a mislabeled
  // text export is still scanned as text.
  if (bytes.byteLength >= 4 && bytes[0] === 0x41 && bytes[1] === 0x42 && bytes[2] === 0x49 && bytes[3] === 0x46) return "trace";
  return "generic";
}

/**
 * Preserve line length/offsets while blanking sequence or coordinate rows.
 * Generic Base64 matching then sees the same byte ranges in every overlapping
 * window, which lets the candidate state deduplicate both overlap and
 * UTF-8/UTF-16 interpretations without changing direct-secret matching.
 */
function formatAwareSecretText(text: string, format: AuthoritativeSecretScanFormat): string {
  if (format === "generic") return text;
  const lines = text.split(/(\r?\n)/);
  let inGenbankOrigin = false;
  return lines.map((line) => {
    if (line === "\n" || line === "\r\n") return line;
    const trimmed = line.trim();
    const upper = trimmed.toUpperCase();
    if (format === "fasta") {
      // FASTA headers and comment lines are metadata. Sequence rows are
      // intentionally excluded from generic Base64 decoding. Non-sequence
      // lines stay visible so a free-text annotation after a record cannot
      // become an accidental privacy blind spot.
      return trimmed.startsWith(">") || trimmed.startsWith(";") || trimmed.startsWith("#")
        || !looksLikeFastaSequenceLine(trimmed)
        ? line
        : maskLineContent(line);
    }
    if (format === "genbank") {
      if (/^ORIGIN\b/i.test(trimmed)) {
        inGenbankOrigin = true;
        return line;
      }
      // The per-window decoder may begin in the middle of ORIGIN, so also
      // recognize canonical numbered sequence rows without relying on state
      // from an earlier window.
      if ((inGenbankOrigin || /^\d+\s+[A-Za-z*?\s]+$/.test(trimmed)) && trimmed !== "//") return maskLineContent(line);
      // A later overlap window can begin after the row number. Long residue
      // suffixes remain sequence data; punctuation-bearing metadata (including
      // `base64:` comments) is intentionally left live for credential scans.
      if (trimmed.length >= 32 && /^[A-Za-z*?\s]+$/.test(trimmed) && !/^(?:COMMENT|DEFINITION|ACCESSION|VERSION|KEYWORDS|SOURCE|REFERENCE)\b/i.test(trimmed)) {
        return maskLineContent(line);
      }
      if (trimmed === "//") inGenbankOrigin = false;
      return line;
    }
    if (format === "alignment") {
      if (!trimmed || trimmed.startsWith("#") || /^(?:CLUSTAL|MUSCLE|MAFFT|PROBCONS)\b/i.test(trimmed) || trimmed === "//") return line;
      // Keep a sequence identifier as metadata, but never decode the aligned
      // residue run as generic Base64. If the second token is not a plausible
      // long residue run, retain the entire line as free-text metadata.
      const split = line.search(/\s/);
      if (split < 0) {
        return trimmed.length >= 32 && /^[A-Za-z*?.-]+$/.test(trimmed)
          ? maskLineContent(line)
          : line;
      }
      const residue = line.slice(split).trim().split(/\s+/, 1)[0] ?? "";
      return residue.length >= 32 && /^[A-Za-z*?.-]+$/.test(residue)
        ? line.slice(0, split) + maskLineContent(line.slice(split))
        : line;
    }
    if (format === "structure") {
      // PDB coordinate records and mmCIF loop values contain many long
      // alphabetic tokens. Metadata records, tags, and comments remain live.
      if (trimmed.startsWith("#") || trimmed.startsWith("_") || /^(?:data_|save_|loop_|stop_)/i.test(trimmed)) return line;
      if (/^(?:ATOM|HETATM|ANISOU|MODEL|ENDMDL|TER|CONECT|MASTER|END)\b/i.test(trimmed)) return maskLineContent(line);
      if (/^[0-9-]+\s/.test(trimmed) || /^[A-Z0-9]{1,6}\s+[A-Z0-9]{1,6}\s+[-+0-9.]/.test(trimmed)) return maskLineContent(line);
      if (/^(?:HEADER|TITLE|COMPND|SOURCE|KEYWDS|EXPDTA|AUTHOR|REVDAT|JRNL|REMARK|DBREF|SEQADV|SEQRES|HET|HELIX|SHEET|SSBOND|CRYST1|ORIGX|SCALE|MTRIX|MODEL|NUMMDL|MDLTYP|CISPEP)\b/i.test(trimmed)) return line;
      // mmCIF loop values may use a long atom/label token before numeric
      // coordinates; keep that body row out of the Base64 candidate scan as
      // well, even when the first token is longer than a PDB field.
      if (/^\S+\s+[-+]?\d+(?:\.\d+)?(?:\s|$)/.test(trimmed)) return maskLineContent(line);
      // Unknown text is retained as free-text metadata. The coordinate and
      // loop-value rows above are the only structure rows masked.
      return line;
    }
    if (format === "tree") {
      // Newick labels/topology are data, while bracket annotations are the
      // format's metadata and comment text.
      return maskNewickOutsideComments(line);
    }
    // ABIF has no line-level grammar here. Keep printable runs only when they
    // look like metadata/credential material; ordinary binary/base calls do
    // not get to consume generic Base64 budget.
    if (format === "trace") {
      return /(?:base64|b64|encoded|api[_-]?key|access[_-]?token|password|passwd|secret|private[_-]?key|token)/i.test(line)
        ? line
        : maskTraceLinePreservingCredentialCandidates(line);
    }
    return line;
  }).join("");
}

function looksLikeFastaSequenceLine(trimmed: string): boolean {
  // Short protein rows can still match fixed-length credential expressions
  // (notably AKIA + 16 AWS-key characters), so every unwrapped biological
  // residue row is sequence data. Free-form prose normally contains whitespace
  // or punctuation and remains available to the metadata scan.
  return trimmed.length > 0 && /^[A-Za-z*?.-]+$/.test(trimmed);
}

/**
 * Validate ordinary single-line FASTQ and return a same-length byte mask.
 * Headers and optional `+` annotations remain visible to the secret scanner;
 * sequence and quality bytes become spaces. Multiline FASTQ is intentionally
 * rejected as an unsupported variant instead of falling through to generic
 * text/Base64 handling.
 */
function maskSingleLineFastqBytes(bytes: Uint8Array): { bytes?: Uint8Array; reason?: string } {
  try {
    // FASTQ is an ASCII-compatible text format. A malformed UTF-8 header must
    // not gain a credential-scan blind spot merely because sequence/quality
    // fields are otherwise structurally valid.
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { reason: "unsupported FASTQ text encoding" };
  }
  const lines: Array<{ start: number; end: number }> = [];
  let start = 0;
  for (let index = 0; index <= bytes.byteLength; index += 1) {
    if (index < bytes.byteLength && bytes[index] !== 0x0a) continue;
    let end = index;
    if (end > start && bytes[end - 1] === 0x0d) end -= 1;
    lines.push({ start, end });
    start = index + 1;
  }
  if (lines.length > 0 && lines[lines.length - 1].start === bytes.byteLength) lines.pop();
  if (lines.length === 0 || lines.length % 4 !== 0) {
    return { reason: "unsupported multiline or incomplete FASTQ record" };
  }
  const masked = new Uint8Array(bytes);
  const firstContentByte = bytes.byteLength >= 3
    && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
    ? 3
    : 0;
  for (let record = 0; record < lines.length; record += 4) {
    const header = lines[record];
    const sequence = lines[record + 1];
    const separator = lines[record + 2];
    const quality = lines[record + 3];
    const headerStart = record === 0 ? Math.max(header.start, firstContentByte) : header.start;
    if (headerStart >= header.end || bytes[headerStart] !== 0x40
      || separator.start >= separator.end || bytes[separator.start] !== 0x2b) {
      return { reason: "unsupported multiline or malformed FASTQ record" };
    }
    const sequenceLength = sequence.end - sequence.start;
    const qualityLength = quality.end - quality.start;
    if (sequenceLength <= 0 || sequenceLength !== qualityLength) {
      return { reason: "unsupported multiline or malformed FASTQ record" };
    }
    for (let index = sequence.start; index < sequence.end; index += 1) {
      const byte = bytes[index];
      const biological = byte >= 0x41 && byte <= 0x5a
        || byte >= 0x61 && byte <= 0x7a
        || byte === 0x2a || byte === 0x2e || byte === 0x2d;
      if (!biological) return { reason: "unsupported multiline or malformed FASTQ record" };
      masked[index] = 0x20;
    }
    for (let index = quality.start; index < quality.end; index += 1) {
      if (bytes[index] < 0x21 || bytes[index] > 0x7e) {
        return { reason: "unsupported multiline or malformed FASTQ record" };
      }
      masked[index] = 0x20;
    }
  }
  return { bytes: masked };
}

function maskLineContent(line: string): string {
  return line.replace(/[^\r\n]/g, " ");
}

/**
 * ABIF binary and base-call data must not flood the generic Base64 budget, but
 * an unlabelled encoded credential in a printable trace field is still
 * private data. Preserve only bounded candidates that decode to direct or
 * nested credential-shaped text (plus oversized candidates that must fail
 * closed); the normal scanner below then records the candidate evidence.
 */
function maskTraceLinePreservingCredentialCandidates(line: string): string {
  const masked = maskLineContent(line).split("");
  const candidates = /(?:^|[\s"'([{])([A-Za-z0-9+/_-]{32,}={0,2})(?=$|[\s"')\]},.;])/gm;
  let match: RegExpExecArray | null;
  while ((match = candidates.exec(line)) !== null) {
    const candidate = match[1] ?? "";
    const decoded = decodeBoundedBase64CandidateDetailed(candidate);
    const credentialShaped = decoded.value !== null && (
      Boolean(scanPlainArtifactContentForSecret(decoded.value))
      || containsBase64Candidate(decoded.value)
    );
    if (!credentialShaped && decoded.reason !== "oversized") continue;
    const start = match.index + Math.max(0, match[0].lastIndexOf(candidate));
    for (let index = start; index < start + candidate.length; index += 1) {
      masked[index] = line[index];
    }
  }
  return masked.join("");
}

function maskNewickOutsideComments(line: string): string {
  let inComment = false;
  let out = "";
  for (const character of line) {
    if (character === "[") inComment = true;
    if (inComment) out += character;
    else out += character === "\r" || character === "\n" ? character : " ";
    if (character === "]") inComment = false;
  }
  return out;
}

/** Keep UTF-16 code units intact when a byte window starts at an odd offset. */
function alignAuthoritativeSecretWindow(
  rawStart: number,
  rawEnd: number,
  byteLength: number,
  encoding: AuthoritativeSecretScanEncoding,
  dataOffset: number,
): { start: number; end: number } {
  if (encoding === "utf-8") return { start: rawStart, end: rawEnd };
  let start = rawStart;
  let end = rawEnd;
  if (start > dataOffset && (start - dataOffset) % 2 !== 0) start -= 1;
  if (end < byteLength && (end - dataOffset) % 2 !== 0) end += 1;
  return { start: Math.max(0, start), end: Math.min(byteLength, end) };
}

function decodeAuthoritativeSecretWindow(
  bytes: Uint8Array,
  start: number,
  end: number,
  encoding: AuthoritativeSecretScanEncoding,
): string {
  // TextDecoder is available in Obsidian's Chromium runtime and in the Node
  // test runtime.  Keep replacement decoding enabled: a malformed byte in an
  // otherwise scannable binary container must not abort the complete scan.
  return new TextDecoder(encoding).decode(bytes.subarray(start, end));
}

function buildArtifactScanEvidence(input: {
  path: string;
  revision: string;
  checksum: string;
  sizeBytes: number;
  bytesScanned: number;
  candidatesInspected: number;
  candidatesSkipped: number;
  budgetExhausted: boolean;
  complete: boolean;
  state: ArtifactScanState;
  reason?: string;
}): ArtifactScanEvidence {
  const complete = input.complete && input.bytesScanned >= input.sizeBytes && !input.budgetExhausted;
  return {
    schemaVersion: "molbio.artifact-scan.v3",
    policyVersion: 3,
    path: input.path,
    revision: input.revision,
    checksum: input.checksum,
    sizeBytes: input.sizeBytes,
    bytesScanned: Math.max(0, Math.min(input.sizeBytes, input.bytesScanned)),
    candidatesInspected: Math.max(0, input.candidatesInspected),
    candidatesSkipped: Math.max(0, input.candidatesSkipped),
    budgetExhausted: input.budgetExhausted,
    complete,
    scanComplete: complete,
    state: input.state,
    secretScan: {
      complete,
      blocked: input.state === "blocked",
      reason: input.reason,
    },
  };
}

/**
 * The normal patterns require a terminating boundary. If a candidate starts
 * well before the overlap and runs to the current window's end, its boundary
 * may be in a later chunk. Refusing that case preserves the complete-scan
 * contract without retaining an arbitrarily large candidate string.
 */
function unresolvedSecretCandidateAtWindowEnd(text: string, isFinalWindow = false): string | undefined {
  const candidatePatterns: readonly RegExp[] = [
    /-----BEGIN [A-Z0-9 ]*$/i,
    /(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})[A-Za-z0-9_]*$/i,
    /(?:xox[baprs]-[A-Za-z0-9-]{16,}|sk-[A-Za-z0-9_-]{20,})[A-Za-z0-9_-]*$/,
    /(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?):\/\/[^\s"']*$/i,
    /(?:api[_-]?key|access[_-]?token|auth[_-]?token|password|passwd|secret|private[_-]?key)\s*[:=]\s*["']?[A-Za-z0-9_./+=:-]*$/i,
  ];
  const minimumSafeStart = Math.max(0, text.length - AUTHORITATIVE_SECRET_SCAN_OVERLAP_BYTES);
  for (const pattern of candidatePatterns) {
    const match = pattern.exec(text);
    if (match && (isFinalWindow || match.index < minimumSafeStart)) return SECRET_SCAN_INDETERMINATE;
    // Candidates that begin inside the overlap are left for the next window,
    // where their normal terminating boundary can be observed.
  }
  return undefined;
}

/** Assert that a resolved source still has the revision captured at preflight. */
export function assertArtifactRevisionSafe(expectedRevision: string, bytes: ArrayBuffer | Uint8Array): string {
  const checksum = sha256HexFromBytes(bytes);
  const actualRevision = `sha256:${checksum}`;
  const expected = normalizeStrongRevision(expectedRevision, undefined);
  if (expected !== actualRevision) {
    throw new Error(`Artifact source revision changed: expected ${expected}, got ${actualRevision}.`);
  }
  return actualRevision;
}

/**
 * Scan resolved files with deterministic result ordering and bounded active
 * reads. The reader must resolve bytes and a revision for the same snapshot;
 * a preflight `contentSample` is never promoted into scan evidence.
 */
export async function scanArtifactFilesWithBoundedConcurrency(
  facts: readonly ArtifactFileFact[],
  read: (fact: ArtifactFileFact) => Promise<AuthoritativeArtifactBytes>,
  options: ArtifactScanBatchOptions = {},
): Promise<AuthoritativeArtifactRegistration[]> {
  if (!Array.isArray(facts)) throw new Error("Artifact facts must be an array.");
  if (typeof read !== "function") throw new Error("An authoritative artifact reader is required.");
  const requestedConcurrency = typeof options.concurrency === "number" && Number.isFinite(options.concurrency) && options.concurrency > 0
    ? Math.floor(options.concurrency)
    : 4;
  const concurrency = Math.max(1, Math.min(facts.length || 1, requestedConcurrency));
  const out = new Array<AuthoritativeArtifactRegistration>(facts.length);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      if (options.signal?.aborted) throw createAbortError();
      const index = cursor++;
      if (index >= facts.length) return;
      const resolved = await read(facts[index]);
      if (options.signal?.aborted) throw createAbortError();
      if (options.requireRevision !== false && !resolved.revision) {
        throw new Error(`Authoritative artifact reader did not return a revision for ${facts[index].path}.`);
      }
      out[index] = scanAuthoritativeArtifactBytes(resolved);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return out;
}

export const scanAuthoritativeArtifacts = scanArtifactFilesWithBoundedConcurrency;
export const buildAuthoritativeArtifactRegistration = scanAuthoritativeArtifactBytes;

export function buildResearchObjectDraftForArtifact(
  item: ArtifactInboxItem,
  options: ResearchObjectDraftOptions = {},
): ResearchObject {
  const createdAt = options.createdAt ?? new Date().toISOString();
  const tags = ["artifact", item.kind, ...(options.tags ?? [])];
  return {
    kind: item.kind === "pdf" ? "article" : "artifact",
    title: cleanText(options.title) || titleFromArtifactName(item.name),
    summary: cleanText(options.summary) || `Research artifact imported from ${item.path}.`,
    createdAt,
    updatedAt: createdAt,
    status: options.status ?? (item.status === "registered" ? "registered" : "draft"),
    sensitivity: options.sensitivity ?? (options.private === true ? "private" : undefined),
    private: options.private === true || options.sensitivity != null && options.sensitivity !== "public" ? true : undefined,
    project: cleanText(options.project) || undefined,
    source: cleanText(options.source) || "artifact inbox",
    tags: uniqueStrings(tags),
    artifacts: [item.artifact],
    metadata: options.metadata,
    body: cleanText(options.body) || artifactDraftBody(item),
  };
}

export function ignoredArtifactReason(input: {
  path: string;
  name?: string;
  extension?: string;
  content?: string;
  contentComplete?: boolean;
}): string | undefined {
  const path = cleanPath(input.path);
  const name = cleanName(input.name) || baseName(path);
  const lowerName = name.toLowerCase();
  const extension = normalizeExtension(input.extension) || fileExtension(name) || fileExtension(path);
  const segments = path.split(/[\\/]+/).map((segment) => segment.toLowerCase()).filter(Boolean);

  if (!path) return "missing path";
  if (isManagedExportPath(path)) return "managed export artifact";
  if (lowerName.startsWith("~$") || lowerName.endsWith("~")) return "temporary file";
  if (lowerName.startsWith(".")) return "hidden file";
  const secretReason = secretArtifactReason(input);
  if (secretReason) return secretReason;
  if (GENERATED_FILE_NAMES.has(lowerName)) return "generated file";
  if (GENERATED_EXTENSIONS.has(extension)) return "temporary or generated extension";
  if (segments.some((segment) => GENERATED_DIR_SEGMENTS.has(segment))) return "generated directory";
  if (/^chunk-[a-z0-9_-]+\.(?:js|mjs|css)$/i.test(lowerName)) return "generated bundle chunk";
  if (/\.(?:min|bundle)\.(?:js|css)$/i.test(lowerName)) return "generated bundle asset";
  return undefined;
}

export function compareArtifactInboxItems(a: ArtifactInboxItem, b: ArtifactInboxItem): number {
  return (
    STATUS_RANK[a.status] - STATUS_RANK[b.status]
    || KIND_RANK[a.kind] - KIND_RANK[b.kind]
    || a.name.localeCompare(b.name, undefined, { sensitivity: "base" })
    || a.path.localeCompare(b.path, undefined, { sensitivity: "base" })
  );
}

function defaultArtifactDescription(kind: ResearchArtifactKind, status: ArtifactInboxStatus): string {
  if (status === "registered") return "Already registered research artifact.";
  if (status === "ignored") return "Ignored generated or temporary file.";
  if (status === "large") return "Large artifact requires a complete authoritative byte scan before registration.";
  return `${kindLabel(kind)} queued for research-object registration.`;
}

function artifactDraftBody(item: ArtifactInboxItem): string {
  const lines = [
    `Artifact path: ${item.path}`,
    `Artifact kind: ${item.kind}`,
    item.sizeBytes == null ? "" : `Size: ${item.sizeBytes} bytes`,
    item.checksum ? `Checksum: ${item.checksum}` : "",
    item.modifiedTime ? `Modified: ${item.modifiedTime}` : "",
  ].filter((line) => line.length > 0);
  return lines.join("\n");
}

function kindLabel(kind: ResearchArtifactKind): string {
  return kind.split("-").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" ");
}

function titleFromArtifactName(name: string): string {
  const withoutExtension = name.replace(/\.[^.]+$/, "");
  return withoutExtension
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    || name;
}

function normalizedPathSet(values: Iterable<string> | undefined): Set<string> {
  const set = new Set<string>();
  for (const value of values ?? []) {
    const normalized = normalizePath(value);
    if (normalized) set.add(normalized);
  }
  return set;
}

function normalizedStringSet(values: Iterable<string> | undefined): Set<string> {
  const set = new Set<string>();
  for (const value of values ?? []) {
    const normalized = normalizeToken(value);
    if (normalized) set.add(normalized);
  }
  return set;
}

export function scanArtifactContentForSecret(content: string | undefined): string | undefined {
  if (typeof content !== "string" || content.length === 0) return undefined;
  const result = scanArtifactTextForSecretDetailed(content, true);
  return result.reason;
}

function scanPlainArtifactContentForSecret(content: string): string | undefined {
  for (const [pattern, label] of SECRET_CONTENT_PATTERNS) {
    if (pattern.test(content)) return label;
  }
  return undefined;
}

/**
 * Decode only bounded, credential-shaped Base64 candidates. Generic Base64 is
 * common in sequence/data files, so a candidate is blocked only when its
 * decoded UTF-8 text matches the same credential patterns as ordinary text.
 * Explicitly labelled over-budget candidates fail closed without allocating
 * an unbounded decode buffer; unlabeled candidates are ignored at the cap to
 * avoid turning ordinary binary/data payloads into false positives.
 */
function scanArtifactTextForSecretDetailed(
  content: string,
  isFinalWindow: boolean,
  candidateBudget = MAX_BASE64_CANDIDATES_PER_SCAN,
  nestingDepth = 0,
  options: ArtifactTextScanOptions = {},
): ArtifactTextScanResult {
  const directReason = scanPlainArtifactContentForSecret(content);
  if (directReason) {
    return {
      state: "blocked",
      reason: directReason,
      candidatesInspected: 0,
      candidatesSkipped: 0,
      budgetExhausted: false,
      complete: true,
    };
  }
  if (nestingDepth >= MAX_BASE64_NESTING_DEPTH && containsBase64Candidate(content)) {
    return {
      state: "indeterminate",
      reason: "nested encoded content exceeds the bounded decoding depth",
      candidatesInspected: 0,
      candidatesSkipped: 1,
      budgetExhausted: true,
      complete: false,
    };
  }
  return scanBase64ArtifactContentForSecretDetailed(
    content,
    isFinalWindow,
    candidateBudget,
    nestingDepth,
    options,
  );
}

function scanBase64ArtifactContentForSecret(content: string): string | undefined {
  return scanBase64ArtifactContentForSecretDetailed(content, true).reason;
}

function scanBase64ArtifactContentForSecretDetailed(
  content: string,
  isFinalWindow: boolean,
  candidateBudget = MAX_BASE64_CANDIDATES_PER_SCAN,
  nestingDepth = 0,
  options: ArtifactTextScanOptions = {},
): ArtifactTextScanResult {
  const candidateState = options.candidateState ?? {
    inspected: 0,
    skipped: 0,
    budgetExhausted: false,
    postBudgetProbes: 0,
    observations: new Map<string, ArtifactCandidateObservation>(),
  };
  let localReason: string | undefined;
  let blockedReason: string | undefined;
  const labelled = /(?:base64(?:url)?|b64|encoded(?:[-_ ]?(?:content|value|text))?)\s*[:=]\s*/gi;
  let match: RegExpExecArray | null;
  while ((match = labelled.exec(content)) !== null) {
    const remainder = content.slice(match.index + match[0].length);
    const parsed = readBase64CandidateDetailed(remainder);
    if (!parsed) continue;
    const candidate = parsed.candidate;
    const candidateStart = match.index + match[0].length;
    const terminated = isFinalWindow || !candidateEndsAtWindowBoundary(remainder, candidate);
    const registration = registerSecretCandidate(
      candidateState,
      candidate,
      content,
      candidateStart,
      candidateStart + parsed.rawLength,
      options,
      "labelled",
      terminated,
    );
    if (registration === "duplicate") continue;
    if (registration === "skip") {
      localReason ||= "secret scan candidate budget exhausted (more than 64 encoded candidates)";
      continue;
    }
    const decoded = decodeBoundedBase64CandidateDetailed(candidate);
    if (decoded.value === null) {
      if (decoded.reason === "oversized") {
        localReason ||= "encoded credential candidate exceeds bounded decoder budget";
        candidateState.budgetExhausted = true;
      }
      // A prefix cut by the current window is not a permanent scan failure:
      // the overlapping window can upgrade it to a complete observation.
      if (terminated) localReason ||= "labelled encoded candidate could not be decoded completely";
      continue;
    }
    const reason = scanPlainArtifactContentForSecret(decoded.value);
    if (reason) {
      blockedReason ||= `encoded credential-like content (${reason})`;
      continue;
    }
    const nested = scanArtifactTextForSecretDetailed(
      decoded.value,
      true,
      candidateBudget,
      nestingDepth + 1,
      {
        ...options,
        byteOffset: undefined,
        keyPrefix: `${options.keyPrefix ?? "text"}:nested:${candidateStart}`,
      },
    );
    if (nested.state === "blocked") blockedReason ||= `nested encoded credential-like content (${nested.reason ?? "secret-like content"})`;
    else if (nested.state === "indeterminate") localReason ||= nested.reason;
  }

  // Also inspect unlabelled, token-shaped candidates. This catches a pasted
  // encoded token while keeping the candidate and decode budgets strict.
  const generic = /(?:^|[\s"'([{])([A-Za-z0-9+/_-]{32,}={0,2})(?=$|[\s"')\]},.;])/gm;
  while ((match = generic.exec(content)) !== null) {
    const candidate = match[1] ?? "";
    const candidateStart = match.index + Math.max(0, match[0].lastIndexOf(candidate));
    const terminated = isFinalWindow || match.index + match[0].length < content.length;
    const registration = registerSecretCandidate(
      candidateState,
      candidate,
      content,
      candidateStart,
      candidateStart + candidate.length,
      options,
      "generic",
      terminated,
    );
    if (registration === "duplicate") continue;
    if (registration === "skip") {
      localReason ||= "secret scan candidate budget exhausted (more than 64 encoded candidates)";
      continue;
    }
    const decoded = decodeBoundedBase64CandidateDetailed(candidate);
    if (decoded.value === null) {
      if (decoded.reason === "oversized") {
        localReason ||= "encoded credential candidate exceeds bounded decoder budget";
        candidateState.budgetExhausted = true;
      }
      continue;
    }
    const reason = scanPlainArtifactContentForSecret(decoded.value);
    if (reason) {
      blockedReason ||= `encoded credential-like content (${reason})`;
      continue;
    }
    const nested = scanArtifactTextForSecretDetailed(
      decoded.value,
      true,
      candidateBudget,
      nestingDepth + 1,
      {
        ...options,
        byteOffset: undefined,
        keyPrefix: `${options.keyPrefix ?? "text"}:nested:${candidateStart}`,
      },
    );
    if (nested.state === "blocked") blockedReason ||= `nested encoded credential-like content (${nested.reason ?? "secret-like content"})`;
    else if (nested.state === "indeterminate") localReason ||= nested.reason;
  }
  const state: ArtifactScanState = blockedReason
    ? "blocked"
    : localReason || candidateState.budgetExhausted
      ? "indeterminate"
      : "safe";
  return {
    state,
    reason: blockedReason ?? localReason,
    candidatesInspected: candidateState.inspected,
    candidatesSkipped: candidateState.skipped,
    budgetExhausted: candidateState.budgetExhausted,
    complete: state === "safe" || state === "blocked",
  };
}

type CandidateRegistration = "new" | "upgrade" | "duplicate" | "skip";

function registerSecretCandidate(
  state: ArtifactCandidateScanState,
  candidate: string,
  content: string,
  start: number,
  end: number,
  options: ArtifactTextScanOptions,
  kind: "labelled" | "generic",
  terminationBoundaryObserved: boolean,
): CandidateRegistration {
  const coordinates = secretCandidateCoordinates(candidate, content, start, end, options, kind);
  const existing = state.observations.get(coordinates.key);
  if (existing) {
    const longer = coordinates.end > existing.longestEnd;
    const newlyTerminated = terminationBoundaryObserved && !existing.terminationBoundaryObserved;
    existing.longestEnd = Math.max(existing.longestEnd, coordinates.end);
    existing.terminationBoundaryObserved ||= terminationBoundaryObserved;
    // Overlap windows are allowed to upgrade the same authoritative start
    // from a truncated prefix to a longer/terminated observation. It must not
    // consume a second candidate slot, but it must be decoded again so an
    // encoded secret can become a definite block.
    return longer || newlyTerminated ? "upgrade" : "duplicate";
  }
  state.observations.set(coordinates.key, {
    longestEnd: coordinates.end,
    terminationBoundaryObserved,
  });
  if (state.inspected < MAX_BASE64_CANDIDATES_PER_SCAN) {
    state.inspected += 1;
    return "new";
  }
  state.budgetExhausted = true;
  state.skipped += 1;
  if (state.postBudgetProbes >= MAX_POST_BUDGET_CREDENTIAL_PROBES) return "skip";
  state.postBudgetProbes += 1;
  return "new";
}

function secretCandidateCoordinates(
  candidate: string,
  content: string,
  start: number,
  end: number,
  options: ArtifactTextScanOptions,
  kind: "labelled" | "generic",
): { key: string; end: number } {
  const byteOffset = options.byteOffset ?? 0;
  const dataOffset = options.dataOffset ?? 0;
  const encoding = options.encoding;
  const startBytes = textIndexByteOffset(content, start, encoding, dataOffset);
  // The authoritative start byte is the identity. A candidate that ends at a
  // window boundary is necessarily a truncated view of the same source range
  // seen in the next overlap window, so using the end byte would double-count
  // it. Encoding is intentionally omitted: UTF-8/UTF-16 interpretations of
  // one source range share one candidate budget entry.
  const endBytes = textIndexByteOffset(content, end, encoding, dataOffset);
  if (options.byteOffset === undefined) {
    return { key: `${options.keyPrefix ?? kind}:${candidate}`, end: endBytes };
  }
  return { key: `${byteOffset + startBytes}`, end: byteOffset + endBytes };
}

function textIndexByteOffset(
  text: string,
  index: number,
  encoding: AuthoritativeSecretScanEncoding | undefined,
  dataOffset: number,
): number {
  if (encoding === "utf-16le" || encoding === "utf-16be") return dataOffset + index * 2;
  // Candidate strings are ASCII, but prefixes can contain Unicode metadata;
  // TextEncoder keeps the absolute byte range correct in that case.
  return new TextEncoder().encode(text.slice(0, index)).byteLength;
}

function containsBase64Candidate(content: string): boolean {
  return /(?:base64(?:url)?|b64|encoded(?:[-_ ]?(?:content|value|text))?)\s*[:=]\s*/i.test(content)
    || /(?:^|[\s"'([{])[A-Za-z0-9+/_-]{32,}={0,2}(?=$|[\s"')\]},.;])/m.test(content);
}

function readBase64Candidate(value: string): string | undefined {
  return readBase64CandidateDetailed(value)?.candidate;
}

function readBase64CandidateDetailed(value: string): { candidate: string; rawLength: number } | undefined {
  // Allow JSON/YAML nesting, quoted values, and line wrapping in an
  // explicitly labelled value, but only treat indented continuation lines as
  // wrapping. A format record such as GenBank's `ORIGIN` starts at column zero
  // and must terminate the candidate instead of being swallowed as more
  // Base64 alphabet characters.
  const lines = value.split(/\r?\n/);
  let raw = lines[0] ?? "";
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.trim();
    if (!/^\s+/.test(line) || !trimmed || !/^[A-Za-z0-9+/_=-]+$/.test(trimmed)) break;
    raw += `\n${line}`;
  }
  const unwrapped = raw.replace(/^[\s[({<]*["'`]?\s*/, "");
  const candidateRaw = unwrapped.slice(0, MAX_BASE64_CANDIDATE_CHARS + 256).match(/^[A-Za-z0-9+/_=\-\s]+/)?.[0];
  if (!candidateRaw) return undefined;
  const compact = candidateRaw.replace(/\s+/g, "");
  return compact ? { candidate: compact, rawLength: candidateRaw.length } : undefined;
}

function decodeBoundedBase64Candidate(candidate: string): string | null {
  return decodeBoundedBase64CandidateDetailed(candidate).value;
}

function decodeBoundedBase64CandidateDetailed(candidate: string): { value: string | null; reason?: "oversized" } {
  if (!candidate) return { value: null };
  if (candidate.length > MAX_BASE64_CANDIDATE_CHARS) return { value: null, reason: "oversized" };
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(candidate)) return { value: null };
  const firstPadding = candidate.indexOf("=");
  if (firstPadding >= 0 && firstPadding < candidate.length - (candidate.endsWith("==") ? 2 : 1)) return { value: null };
  const unpadded = candidate.replace(/=+$/, "");
  if (unpadded.length < 24 || unpadded.length % 4 === 1) return { value: null };
  const decodedLength = Math.floor(unpadded.length * 3 / 4);
  if (decodedLength > MAX_BASE64_DECODED_BYTES) return { value: null, reason: "oversized" };
  const normalized = unpadded.replace(/-/g, "+").replace(/_/g, "/")
    + "=".repeat((4 - (unpadded.length % 4)) % 4);
  try {
    const binary = typeof atob === "function"
      ? atob(normalized)
      : decodeBase64Binary(normalized);
    if (binary.length > MAX_BASE64_DECODED_BYTES) return { value: null, reason: "oversized" };
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    return { value: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
  } catch {
    return { value: null };
  }
}

function candidateEndsAtWindowBoundary(value: string, candidate: string): boolean {
  const unwrapped = value.replace(/^[\s[({<]*["'`]?\s*/, "");
  const windowValue = unwrapped.slice(0, MAX_BASE64_CANDIDATE_CHARS + 256);
  const raw = windowValue.match(/^[A-Za-z0-9+/_=\-\s]+/)?.[0] ?? "";
  return raw.length === windowValue.length && raw.replace(/\s+/g, "").endsWith(candidate);
}

function decodeBase64Binary(value: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let bits = 0;
  let bitCount = 0;
  let output = "";
  for (const character of value) {
    if (character === "=") break;
    const sixBits = alphabet.indexOf(character);
    if (sixBits < 0) throw new Error("invalid Base64");
    bits = (bits << 6) | sixBits;
    bitCount += 6;
    if (bitCount >= 8) {
      bitCount -= 8;
      output += String.fromCharCode((bits >> bitCount) & 0xff);
    }
  }
  return output;
}

/**
 * Security-only artifact policy shared by inbox registration and export.
 * Generated/temporary files may be omitted from an inbox, while a
 * secret-like artifact must also be denied when a legacy research note tries
 * to export it later.
 */
export function secretArtifactReason(input: {
  path: string;
  name?: string;
  filename?: string;
  content?: string;
  contentComplete?: boolean;
}): string | undefined {
  const path = cleanPath(input.path);
  const names = [cleanName(input.name), cleanName(input.filename), baseName(path)]
    .filter((name, index, all) => name.length > 0 && all.indexOf(name) === index);
  // Windows removes trailing dots/spaces while resolving a filename. Scan
  // both the literal and the portable spelling so `.env.` cannot become a
  // package `.env` after the security check has already passed.
  const portableNames = names.map((name) => sanitizePortablePathSegment(name));
  if ([...names, ...portableNames].some((name) => SENSITIVE_FILE_PATTERNS.some((pattern) => pattern.test(name)))) {
    return "secret-like file blocked";
  }
  if (input.contentComplete === false) return "secret-like content could not be fully scanned";
  const secretReason = scanArtifactContentForSecret(input.content);
  return secretReason ? `secret-like content blocked (${secretReason})` : undefined;
}

/** Source paths stored in a vault note must be vault-relative. Rejecting
 * absolute/traversal paths at registration prevents local usernames and
 * machine roots from entering research metadata in the first place. */
export function artifactSourcePathReason(path: string | undefined): string | undefined {
  const raw = typeof path === "string" ? path.trim().replace(/\\/g, "/") : "";
  if (!raw) return undefined;
  const sourceReason = portableSourcePathReason(raw);
  if (sourceReason) {
    return "artifact path must be vault-relative";
  }
  return undefined;
}

function normalizePath(value: string): string {
  const segments = cleanPath(value)
    .replace(/\/+/g, "/")
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".");
  const normalized: string[] = [];
  for (const segment of segments) {
    if (segment === "..") {
      normalized.pop();
      continue;
    }
    normalized.push(segment);
  }
  return normalized.join("/");
}

function normalizeToken(value: string): string {
  return cleanText(value).toLowerCase();
}

function cleanPath(value: string): string {
  return cleanText(value).replace(/\\/g, "/");
}

function cleanName(value: string | undefined): string {
  return cleanText(value).replace(/[\\/]+/g, "");
}

function cleanText(value: string | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

function isArtifactAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { name?: unknown }).name === "AbortError");
}

function baseName(path: string): string {
  return path.split(/[\\/]+/).filter(Boolean).pop() ?? "";
}

function fileExtension(path: string): string {
  const name = baseName(path).toLowerCase();
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot) : "";
}

function normalizeExtension(value: string | undefined): string {
  const clean = cleanText(value).toLowerCase();
  if (!clean) return "";
  return clean.startsWith(".") ? clean : `.${clean}`;
}

function normalizeModifiedTime(value: ArtifactFileFact["modifiedTime"]): string | undefined {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : undefined;
  if (typeof value === "number") {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
  }
  return cleanText(value) || undefined;
}

function finiteNumber(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function finiteNonNegative(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function normalizeStrongRevision(value: string | undefined, derivedChecksum: string | undefined): string {
  const clean = cleanText(value).replace(/^sha-?256[:=]\s*/i, "").toLowerCase();
  if (clean && !/^[0-9a-f]{64}$/.test(clean)) throw new Error("Artifact revision must be a sha256:<64-hex> revision.");
  if (derivedChecksum && clean && clean !== derivedChecksum.toLowerCase()) {
    throw new Error(`Artifact revision does not match authoritative bytes: expected sha256:${clean}, got sha256:${derivedChecksum}.`);
  }
  if (!clean) {
    if (derivedChecksum) return `sha256:${derivedChecksum.toLowerCase()}`;
    throw new Error("Artifact revision is required.");
  }
  return `sha256:${clean}`;
}

function uniqueStrings(values: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const clean = cleanText(value);
    const key = clean.toLowerCase();
    if (clean && !seen.has(key)) {
      seen.add(key);
      out.push(clean);
    }
  }
  return out;
}

function dropUndefined<T extends Record<string, unknown>>(input: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined && value !== "") Object.defineProperty(out, key, { value, writable: true, enumerable: true, configurable: true });
  }
  return out as T;
}

function createAbortError(): Error {
  const error = new Error("Artifact scan cancelled.");
  error.name = "AbortError";
  return error;
}
