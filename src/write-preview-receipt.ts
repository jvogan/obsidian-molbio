// @ts-expect-error TS5097 -- Node's focused test runner imports this helper directly.
import { computeVaultRevision, normalizeVaultRevision, type VaultRevision } from "./vault-revision.ts";
// @ts-expect-error TS5097 -- Node's focused test runner imports this helper directly.
import { vaultPathLockIdentity } from "./vault-write-lock.ts";

/**
 * Preview -> receipt -> commit for bridge/MCP writes.
 *
 * The receipt fingerprint is a public hash of the reviewed request, its
 * source revisions, and its output target, so on its own it proves nothing:
 * an agent can compute it without calling preview. Each preview therefore
 * also issues an unguessable token that only this vault's in-memory registry
 * knows. A commit must present a token that this registry issued for the same
 * kind and fingerprint, that has not expired, and whose binding still matches
 * the current request and sources. The commit consumes the token under its
 * write lock, so a receipt works once.
 */

/** Receipts expire ten minutes after preview. */
export const WRITE_PREVIEW_RECEIPT_TTL_MS = 10 * 60 * 1000;
/** Outstanding receipts kept per vault; the oldest are dropped first. */
export const WRITE_PREVIEW_RECEIPT_MAX_ENTRIES = 256;

export interface WritePreviewReceipt {
  version: 1;
  kind: string;
  /** Opaque single-use token issued by this vault's preview. */
  token: string;
  fingerprint: VaultRevision;
  /** ISO time after which a commit refuses this receipt. */
  expiresAt: string;
  details?: Record<string, unknown>;
}

type WritePreviewReceiptErrorCode = "PREVIEW_RECEIPT_REQUIRED" | "PREVIEW_RECEIPT_STALE" | "PREVIEW_ACK_REQUIRED";

export class WritePreviewReceiptError extends Error {
  readonly status = 409;
  readonly code: WritePreviewReceiptErrorCode;

  constructor(code: WritePreviewReceiptErrorCode, message: string) {
    super(message);
    this.name = "WritePreviewReceiptError";
    this.code = code;
  }
}

function canonicalJson(value: unknown): string {
  const normalize = (entry: unknown): unknown => {
    if (entry === null || typeof entry === "string" || typeof entry === "boolean") return entry;
    if (typeof entry === "number") return Number.isFinite(entry) ? entry : null;
    if (Array.isArray(entry)) return entry.map(normalize);
    if (typeof entry === "object") {
      const record = entry as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(record)
          .filter((key) => record[key] !== undefined)
          .sort()
          .map((key) => [key, normalize(record[key])]),
      );
    }
    return undefined;
  };
  return JSON.stringify(normalize(value)) ?? "null";
}

/** Public hash of a reviewed binding. It identifies a request; it does not authorize one. */
export function writePreviewReceiptFingerprint(
  kind: string,
  binding: unknown,
  details?: Record<string, unknown>,
): VaultRevision {
  return computeVaultRevision(canonicalJson({ version: 1, kind, binding, details }));
}

function randomReceiptToken(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

interface IssuedWritePreviewReceipt {
  kind: string;
  fingerprint: VaultRevision;
  details?: Record<string, unknown>;
  expiresAt: number;
}

export class WritePreviewReceiptRegistry {
  /** Clock in epoch ms. Tests may replace it. */
  now: () => number = () => Date.now();
  private readonly issued = new Map<string, IssuedWritePreviewReceipt>();

  /** Issue a receipt for a preview the caller just showed. */
  issue(kind: string, binding: unknown, details?: Record<string, unknown>): WritePreviewReceipt {
    const now = this.now();
    this.prune(now);
    while (this.issued.size >= WRITE_PREVIEW_RECEIPT_MAX_ENTRIES) {
      const oldest = this.issued.keys().next().value;
      if (oldest === undefined) break;
      this.issued.delete(oldest);
    }
    const token = randomReceiptToken();
    const fingerprint = writePreviewReceiptFingerprint(kind, binding, details);
    const expiresAt = now + WRITE_PREVIEW_RECEIPT_TTL_MS;
    this.issued.set(token, { kind, fingerprint, ...(details ? { details } : {}), expiresAt });
    return {
      version: 1,
      kind,
      token,
      fingerprint,
      expiresAt: new Date(expiresAt).toISOString(),
      ...(details ? { details } : {}),
    };
  }

  /**
   * Validate without consuming, for an early refusal before the commit takes
   * its write lock. The commit must still call `consume` under that lock.
   */
  check(received: unknown, kind: string, binding: unknown, label: string): WritePreviewReceipt {
    return this.validate(received, kind, binding, label).receipt;
  }

  /**
   * Validate and consume. Call this inside the commit's write lock, right
   * before the first write. The receipt is spent once it validates, even if
   * the write then fails; the caller must preview again before retrying.
   */
  consume(received: unknown, kind: string, binding: unknown, label: string): WritePreviewReceipt {
    const { receipt, token } = this.validate(received, kind, binding, label);
    this.issued.delete(token);
    return receipt;
  }

  /** Number of outstanding, unexpired receipts. */
  get size(): number {
    this.prune(this.now());
    return this.issued.size;
  }

  private prune(now: number): void {
    for (const [token, entry] of this.issued) {
      if (entry.expiresAt <= now) this.issued.delete(token);
    }
  }

  private validate(
    received: unknown,
    kind: string,
    binding: unknown,
    label: string,
  ): { receipt: WritePreviewReceipt; token: string } {
    if (!received || typeof received !== "object" || Array.isArray(received)) {
      throw new WritePreviewReceiptError(
        "PREVIEW_RECEIPT_REQUIRED",
        `${label} requires a preview receipt. Preview the current request, then retry with its receipt.`,
      );
    }
    const receipt = received as Partial<WritePreviewReceipt>;
    const supplied = normalizeVaultRevision(receipt.fingerprint);
    if (receipt.version !== 1 || receipt.kind !== kind || !supplied) {
      throw new WritePreviewReceiptError(
        "PREVIEW_RECEIPT_STALE",
        `${label} preview receipt is invalid or for a different request. Preview again, review the result, and retry.`,
      );
    }
    const token = typeof receipt.token === "string" ? receipt.token : "";
    const entry = token ? this.issued.get(token) : undefined;
    if (!entry) {
      throw new WritePreviewReceiptError(
        "PREVIEW_RECEIPT_STALE",
        `${label} preview receipt was not issued by this vault's preview, was already used, or has expired. Preview again, review the result, and retry.`,
      );
    }
    if (entry.expiresAt <= this.now()) {
      this.issued.delete(token);
      throw new WritePreviewReceiptError(
        "PREVIEW_RECEIPT_STALE",
        `${label} preview receipt expired. Preview again, review the result, and retry.`,
      );
    }
    const suppliedDetails = receipt.details && typeof receipt.details === "object" && !Array.isArray(receipt.details)
      ? receipt.details
      : undefined;
    if (
      entry.kind !== kind
      || entry.fingerprint !== supplied
      || canonicalJson(suppliedDetails ?? null) !== canonicalJson(entry.details ?? null)
    ) {
      throw new WritePreviewReceiptError(
        "PREVIEW_RECEIPT_STALE",
        `${label} preview receipt is invalid or for a different request. Preview again, review the result, and retry.`,
      );
    }
    if (writePreviewReceiptFingerprint(kind, binding, entry.details) !== entry.fingerprint) {
      throw new WritePreviewReceiptError(
        "PREVIEW_RECEIPT_STALE",
        `${label} inputs or source changed after preview. Preview again, review the result, and retry.`,
      );
    }
    return { receipt: receipt as WritePreviewReceipt, token };
  }
}

const registries = new WeakMap<object, WritePreviewReceiptRegistry>();
const detachedOwner = {};

/**
 * The receipt registry for one vault. Guarded operation proxies resolve to
 * their raw vault, so the bridge and its operations share one registry.
 */
export function writePreviewReceiptRegistryFor(owner: unknown): WritePreviewReceiptRegistry {
  const identity = owner && typeof owner === "object" ? vaultPathLockIdentity(owner) : detachedOwner;
  let registry = registries.get(identity);
  if (!registry) {
    registry = new WritePreviewReceiptRegistry();
    registries.set(identity, registry);
  }
  return registry;
}

/** The registry for an app-like object's vault; falls back to the object itself. */
export function writePreviewReceiptRegistryForApp(app: unknown): WritePreviewReceiptRegistry {
  const vault = app && typeof app === "object" ? (app as { vault?: unknown }).vault : undefined;
  return writePreviewReceiptRegistryFor(vault && typeof vault === "object" ? vault : app);
}
