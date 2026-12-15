import type { IncomingHttpHeaders } from "http";
import { createHash, randomBytes, timingSafeEqual } from "crypto";
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  type Stats,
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

interface TokenFile { path: string; stat: Stats }
const activeFiles = new Map<string, { file: TokenFile; marker?: TokenFile }>();
const credentialBytes = 44; // 43 base64url characters followed by LF.

function privateOwned(stat: Stats): boolean {
  return process.platform === "win32" || ((stat.mode & 0o077) === 0 && (typeof process.getuid !== "function" || stat.uid === process.getuid()));
}
function safeFile(stat: Stats): boolean {
  return stat.isFile() && stat.nlink === 1 && privateOwned(stat);
}
function sameFile(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}
function unchanged(file: TokenFile): boolean {
  const current = lstatSync(file.path, { throwIfNoEntry: false });
  return !!current && safeFile(current) && sameFile(current, file.stat)
    && current.ctimeMs === file.stat.ctimeMs && current.size === file.stat.size;
}
function removeIfUnchanged(file?: TokenFile): void {
  try { if (file && unchanged(file)) unlinkSync(file.path); }
  catch { /* Already removed, replaced, or inaccessible. */ }
}

function readCredential(file: TokenFile): string | null {
  if (!safeFile(file.stat) || file.stat.size !== credentialBytes) return null;
  const fd = openSync(file.path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!safeFile(opened) || !sameFile(opened, file.stat)) return null;
    const bytes = Buffer.alloc(credentialBytes + 1);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== credentialBytes || bytes[credentialBytes - 1] !== 10) return null;
    const token = bytes.toString("utf8", 0, credentialBytes - 1);
    return isValidBridgeBearerToken(token) ? token : null;
  } finally { closeSync(fd); }
}

/** An empty companion file identifies a custom handoff after an unclean shutdown.
 * Bind its name to this path, inode, and credential, without storing a second secret. */
function markerPath(tokenPath: string, stat: Stats, token: string): string {
  const digest = createHash("sha256").update(JSON.stringify([tokenPath, stat.dev, stat.ino, token])).digest("hex");
  return join(dirname(tokenPath), `.molbio-bridge-${digest}.owner`);
}
function existingMarker(file: TokenFile): TokenFile {
  const credential = readCredential(file);
  if (credential) {
    const path = markerPath(file.path, file.stat, credential);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && safeFile(stat) && stat.size === 0) return { path, stat };
  }
  throw new Error("The custom MolBio bridge token path is occupied. Choose an unused file path.");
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
  const usesExplicitPath = Boolean(env[BRIDGE_TOKEN_FILE_ENV]?.trim());
  mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
  const dirStat = lstatSync(tokenDir);
  if (!dirStat.isDirectory() || (!usesExplicitPath && !privateOwned(dirStat))) {
    throw new Error("MolBio needs a real, private bridge token directory.");
  }
  const stat = lstatSync(tokenPath, { throwIfNoEntry: false });
  if (stat && !safeFile(stat)) throw new Error("MolBio needs a private bridge token file without links.");
  const prior = stat && { path: tokenPath, stat };
  const priorMarker = prior && usesExplicitPath ? existingMarker(prior) : undefined;

  // Stage in the same directory. Neither creation nor rotation truncates a configured path in place.
  const temporaryPath = join(tokenDir, `.molbio-${randomBytes(16).toString("hex")}.tmp`);
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(temporaryPath, flags, 0o600);
  let marker: TokenFile | undefined;
  let staged: TokenFile | undefined;
  let published = false;
  try {
    try {
      if (process.platform !== "win32") fchmodSync(fd, 0o600);
      writeFileSync(fd, `${token}\n`, "utf8");
      fsyncSync(fd);
    } finally {
      try { staged = { path: temporaryPath, stat: fstatSync(fd) }; }
      finally { closeSync(fd); }
    }
    if (usesExplicitPath) {
      const path = markerPath(tokenPath, staged.stat, token);
      const owner = openSync(path, "wx", 0o600);
      try { marker = { path, stat: fstatSync(owner) }; }
      finally { closeSync(owner); }
    }
    if (!sameFile(dirStat, lstatSync(tokenDir)) || !unchanged(staged)
      || (marker && !unchanged(marker)) || (priorMarker && !unchanged(priorMarker))) {
      throw new Error("MolBio bridge token files changed during setup.");
    }
    if (usesExplicitPath && !prior) {
      // Publish only if the path is still free. A file created during setup wins.
      linkSync(temporaryPath, tokenPath);
      published = true;
      unlinkSync(temporaryPath);
    } else {
      if (prior && !unchanged(prior)) throw new Error("MolBio bridge token file changed during rotation.");
      renameSync(temporaryPath, tokenPath);
      published = true;
      removeIfUnchanged(priorMarker);
    }
    const saved = lstatSync(tokenPath);
    if (!safeFile(saved) || !sameFile(saved, staged.stat)) throw new Error("MolBio bridge token file changed during setup.");
    activeFiles.set(tokenPath, { file: { path: tokenPath, stat: saved }, marker });
  } catch (error) {
    if (!published) {
      removeIfUnchanged(staged);
      removeIfUnchanged(marker);
    } else if (staged && usesExplicitPath && !prior) {
      // Keep the published credential's marker for the next rotation. Retry only the staging link we created.
      try {
        const temporary = lstatSync(temporaryPath);
        if (sameFile(temporary, staged.stat) && sameFile(temporary, lstatSync(tokenPath))) unlinkSync(temporaryPath);
      } catch { /* The staging link may already be gone. */ }
    }
    throw error;
  }
  return tokenPath;
}

/** Remove only the file that still contains this bridge instance's token. */
export function removeBridgeTokenFile(tokenPath: string | null, token: string | null): void {
  if (!tokenPath || !token) return;
  const active = activeFiles.get(tokenPath);
  if (!active) return;
  try {
    if (unchanged(active.file)) {
      const current = readCredential(active.file);
      if (!current || !bridgeBearerTokenMatches(current, token)) return;
      if (!unchanged(active.file)) return;
      unlinkSync(active.file.path);
    }
    removeIfUnchanged(active.marker);
    activeFiles.delete(tokenPath);
  } catch {
    // Already removed, rotated by another instance, or inaccessible.
  }
}
