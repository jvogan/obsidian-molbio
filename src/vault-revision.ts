/**
 * Content-addressed revisions for vault notes.
 *
 * A revision is deliberately the hash of the complete UTF-8 note, rather than
 * an mtime/size pair.  Obsidian vaults can be synced, edited by another
 * process, or restored from history without producing a useful monotonic
 * counter; hashing the bytes gives bridge/MCP clients a portable compare and
 * swap token.
 */

import { createHash } from "crypto";

export const VAULT_REVISION_ALGORITHM = "sha256" as const;
export const VAULT_REVISION_HEX_LENGTH = 64;

export type VaultRevision = `sha256:${string}`;

const CANONICAL_REVISION_RE = /^sha256:[0-9a-f]{64}$/;
const REVISION_RE = /^sha256:([0-9a-f]{64})$/i;

/** The revision of a non-text file: the sha256 of its exact bytes, the token binary CAS compares. */
export function computeVaultBinaryRevision(bytes: ArrayBuffer | Uint8Array): VaultRevision {
  return `sha256:${createHash("sha256").update(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).digest("hex")}`;
}

/** Return the canonical lower-case revision for a complete note string. */
export function computeVaultRevision(source: string): VaultRevision {
  const digest = createHash("sha256").update(source, "utf8").digest("hex");
  return `sha256:${digest}`;
}

/**
 * Normalize a revision supplied as an If-Match/ETag value.
 *
 * HTTP clients commonly send the ETag returned by GET verbatim, including
 * quotes (`"sha256:..."`). Weak validators are intentionally rejected:
 * If-Match uses strong comparison and this bridge's content hash is a strong
 * validator. We accept exactly one strong sha256 validator and return the
 * canonical lower-case token. Wildcards, comma-separated lists, whitespace,
 * alternate algorithms, and malformed values fail closed rather than
 * weakening CAS.
 */
export function normalizeVaultRevision(raw: unknown): VaultRevision | null {
  if (typeof raw !== "string") return null;
  let value = raw;
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    value = value.slice(1, -1);
  }
  const match = value.match(REVISION_RE);
  if (!match) return null;
  return `sha256:${match[1].toLowerCase()}`;
}

/** Type guard for already-normalized revisions. */
export function isVaultRevision(value: unknown): value is VaultRevision {
  return typeof value === "string" && CANONICAL_REVISION_RE.test(value);
}

/** Return an RFC-compatible quoted ETag for a canonical revision. */
export function vaultRevisionEtag(revision: VaultRevision): string {
  return `"${revision}"`;
}
