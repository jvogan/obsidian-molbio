import type { IncomingHttpHeaders } from "http";
import { createHash, randomBytes, timingSafeEqual } from "crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, isAbsolute, join, resolve } from "path";

export const BRIDGE_BEARER_TOKEN_BYTES = 32;
export const BRIDGE_TOKEN_FILE_ENV = "MOLBIO_BRIDGE_TOKEN_FILE";
const BRIDGE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export type BridgeAuthenticationResult =
  | { ok: true }
  | {
    ok: false;
    status: 401;
    code: "AUTH_REQUIRED";
    message: string;
  };

/** The MCP config an agent pastes: bridge URL, token file and, when known, this vault's id and name. */
export function buildMcpConfigSnippet(mcpServerPath: string, serverKey: string, port: number, tokenFilePath?: string | null,
  vault?: { id?: string; name: string }): string {
  return JSON.stringify({ mcpServers: { [serverKey]: {
    command: "node", args: [mcpServerPath], env: {
      MOLBIO_BRIDGE_URL: `http://127.0.0.1:${port}`,
      MOLBIO_BRIDGE_TOKEN_FILE: tokenFilePath ?? bridgeTokenFilePath(port),
      // The bridge refuses requests from an agent set up for a different vault.
      ...(vault?.id ? { MOLBIO_VAULT_ID: vault.id, MOLBIO_VAULT_NAME: vault.name } : {}),
    },
  } } }, null, 2);
}

/** Obsidian's stable id for this vault, which agent setups carry so a write cannot reach another vault. */
export function bridgeVaultId(app: unknown): string | undefined {
  const id = (app as { appId?: unknown } | null)?.appId;
  return typeof id === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(id) ? id : undefined;
}

export function firstHeaderValue(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return typeof value === "string" ? value : null;
}

export function hasRestrictedBrowserFetchMetadata(headers: IncomingHttpHeaders): boolean {
  const site = firstHeaderValue(headers["sec-fetch-site"]);
  const dest = firstHeaderValue(headers["sec-fetch-dest"]);
  const user = firstHeaderValue(headers["sec-fetch-user"]);
  const mode = firstHeaderValue(headers["sec-fetch-mode"]);

  if (site != null || dest != null || user != null) return true;

  // Node/undici fetch currently sends a lone `Sec-Fetch-Mode: cors` header.
  // Treat that as local-client compatible; real browser requests include
  // Origin and/or the fuller fetch-metadata tuple.
  return mode != null && mode.toLowerCase() !== "cors";
}

export function isRestrictedBridgeBrowserRequest(headers: IncomingHttpHeaders): boolean {
  const origin = firstHeaderValue(headers.origin);
  if (origin === "app://obsidian.md") return false;
  if (origin != null) return true;
  return hasRestrictedBrowserFetchMetadata(headers);
}

/** Generate the per-start bridge credential. Base64url encodes exactly 256 bits. */
export function generateBridgeBearerToken(): string {
  return randomBytes(BRIDGE_BEARER_TOKEN_BYTES).toString("base64url");
}

export function isValidBridgeBearerToken(token: string): boolean {
  return BRIDGE_TOKEN_PATTERN.test(token);
}

/**
 * Compare bearer credentials without leaking their length or a useful prefix
 * through comparison timing. Hashing first gives timingSafeEqual fixed-size
 * inputs even for a malformed attacker-controlled header.
 */
export function bridgeBearerTokenMatches(candidate: string, expected: string): boolean {
  const candidateDigest = createHash("sha256").update(candidate, "utf8").digest();
  const expectedDigest = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(candidateDigest, expectedDigest);
}

export function authenticateBridgeRequest(
  headers: IncomingHttpHeaders,
  expectedToken: string | null,
): BridgeAuthenticationResult {
  const authorization = firstHeaderValue(headers.authorization);
  const match = /^Bearer[ \t]+([^ \t]+)$/i.exec(authorization ?? "");
  if (
    expectedToken &&
    isValidBridgeBearerToken(expectedToken) &&
    match &&
    bridgeBearerTokenMatches(match[1], expectedToken)
  ) {
    return { ok: true };
  }
  return {
    ok: false,
    status: 401,
    code: "AUTH_REQUIRED",
    message: "A valid MolBio bridge bearer token is required.",
  };
}

/**
 * Provenance is assigned only after bearer authentication. The client label is
 * still treated as display metadata, so it is namespaced and tightly sanitized
 * rather than being allowed to impersonate plugin/user actors.
 */
export function authenticatedBridgeActor(headers: IncomingHttpHeaders): string {
  const claimed = firstHeaderValue(headers["x-molbio-client"])?.trim();
  return claimed && /^[A-Za-z0-9._:-]{1,64}$/.test(claimed)
    ? `http-bridge:${claimed}`
    : "http-bridge:authenticated";
}

export function bridgeTokenFilePath(
  port: number,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicit = env[BRIDGE_TOKEN_FILE_ENV]?.trim();
  if (explicit) {
    if (!isAbsolute(explicit)) {
      throw new Error(`${BRIDGE_TOKEN_FILE_ENV} must be an absolute path.`);
    }
    return resolve(explicit);
  }
  const userSuffix = typeof process.getuid === "function"
    ? String(process.getuid())
    : "user";
  return join(tmpdir(), `obsidian-molbio-${userSuffix}`, `bridge-${port}.token`);
}

/** Write the rotating credential to a private runtime file for MCP handoff. */
export function writeBridgeTokenFile(
  port: number,
  token: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (!isValidBridgeBearerToken(token)) {
    throw new Error("Refusing to write an invalid MolBio bridge bearer token.");
  }
  const tokenPath = bridgeTokenFilePath(port, env);
  const tokenDir = dirname(tokenPath);
  const tokenDirAlreadyExisted = existsSync(tokenDir);
  const usesExplicitPath = Boolean(env[BRIDGE_TOKEN_FILE_ENV]?.trim());
  mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
  const dirStat = lstatSync(tokenDir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error("MolBio bridge token directory must be a real directory, not a symlink.");
  }
  // The default directory belongs exclusively to MolBio. For an explicit
  // token-file location, never chmod an existing user-selected parent such as
  // /tmp or ~/.config; the token file itself is still forced to mode 0600.
  if (!usesExplicitPath || !tokenDirAlreadyExisted) chmodSync(tokenDir, 0o700);
  if (existsSync(tokenPath) && lstatSync(tokenPath).isSymbolicLink()) {
    throw new Error("MolBio bridge token file must not be a symlink.");
  }

  // Never truncate the configured path in place. In a user-selected shared
  // parent an attacker could swap a checked regular file for a hard link
  // between lstat() and open(O_TRUNC), causing an unrelated file to be
  // destroyed. Build a private same-directory inode and atomically replace
  // the directory entry instead; rename never follows the prior target.
  const temporaryPath = join(
    tokenDir,
    `.${tokenPath.slice(tokenDir.length + 1)}.${randomBytes(16).toString("hex")}.tmp`,
  );
  const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  const fd = openSync(
    temporaryPath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow,
    0o600,
  );
  try {
    try {
      if (process.platform !== "win32") fchmodSync(fd, 0o600);
      writeFileSync(fd, `${token}\n`, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporaryPath, tokenPath);
  } catch (error) {
    try { unlinkSync(temporaryPath); } catch { /* Already moved or unavailable. */ }
    throw error;
  }
  return tokenPath;
}

/** Remove only the file that still contains this bridge instance's token. */
export function removeBridgeTokenFile(tokenPath: string | null, token: string | null): void {
  if (!tokenPath || !token) return;
  try {
    const stat = lstatSync(tokenPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 128) return;
    const current = readFileSync(tokenPath, "utf8").trim();
    if (bridgeBearerTokenMatches(current, token)) unlinkSync(tokenPath);
  } catch {
    // Already removed, rotated by another instance, or inaccessible.
  }
}
