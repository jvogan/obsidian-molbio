#!/usr/bin/env node
/**
 * MolBio MCP Server
 * Wraps the obsidian-molbio HTTP bridge at 127.0.0.1:7474 so that MCP clients
 * get plasmid CRUD operations as first-class MCP tool calls.
 *
 * Usage: node molbio-mcp.js
 * Env:   MOLBIO_BRIDGE_URL=http://127.0.0.1:7474  (optional, default shown)
 *        MOLBIO_BRIDGE_TOKEN_FILE=/absolute/runtime/path (optional)
 *        MOLBIO_VAULT_ID, MOLBIO_VAULT_NAME (optional, from the setup snippet;
 *        the bridge refuses every request when another vault holds the port)
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { compactModuleRunResult } from './module-run-result.mjs';
// Keep fresh-clone startup actionable instead of exposing Node's module stack.
let Server, StdioServerTransport, CallToolRequestSchema, ListToolsRequestSchema, ModuleAgent, moduleFetch;
try {
  [{ Server }, { StdioServerTransport }, { CallToolRequestSchema, ListToolsRequestSchema }] = await Promise.all([
    import('@modelcontextprotocol/sdk/server/index.js'),
    import('@modelcontextprotocol/sdk/server/stdio.js'),
    import('@modelcontextprotocol/sdk/types.js'),
  ]);
  if (process.env.MOLBIO_MCP_SCHEMA_ONLY !== '1') {
    // Schema inspection and in-memory proxy tests use their existing fetch.
    const requireRuntimeDependency = createRequire(import.meta.url);
    ({ Agent: ModuleAgent, fetch: moduleFetch } = requireRuntimeDependency('undici'));
  }
} catch (error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND' && error?.code !== 'MODULE_NOT_FOUND') throw error;
  if (process.env.MOLBIO_MCP_SCHEMA_ONLY === '1') {
    // Schema inspection needs no transport or SDK. Tests with an SDK stub still
    // register their handlers above, so they exercise the real proxy code.
    Server = class { setRequestHandler() {} };
  } else {
    console.error('Missing MCP dependencies. Run: cd mcp-server && npm ci');
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function normalizeBridgeUrl(rawUrl) {
  const candidate = rawUrl || 'http://127.0.0.1:7474';
  let url;
  try {
    url = new URL(candidate);
  } catch {
    throw new Error(`Invalid MOLBIO_BRIDGE_URL: ${candidate}`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const isLoopback = isLoopbackBridgeHost(host);
  const allowRemote = process.env.MOLBIO_ALLOW_REMOTE_BRIDGE === '1';
  if (isLoopback) {
    if (url.protocol !== 'http:') {
      throw new Error('MOLBIO_BRIDGE_URL must use http:// for a loopback bridge.');
    }
  } else {
    if (!allowRemote) {
      throw new Error('MOLBIO_BRIDGE_URL must point at localhost, 127.0.0.1, or ::1 unless MOLBIO_ALLOW_REMOTE_BRIDGE=1 is set.');
    }
    if (url.protocol !== 'https:') {
      throw new Error('MOLBIO_BRIDGE_URL must use https:// for a non-loopback bridge when MOLBIO_ALLOW_REMOTE_BRIDGE=1 is set.');
    }
  }
  if (url.username || url.password || (url.pathname && url.pathname !== '/') || url.search || url.hash) {
    throw new Error('MOLBIO_BRIDGE_URL must be an origin only, for example http://127.0.0.1:7474.');
  }
  return url.origin.replace(/\/$/, '');
}

function isLoopbackBridgeHost(hostname) {
  const host = String(hostname).replace(/^\[|\]$/g, '').toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function isLoopbackBridgeUrl(bridgeUrl) {
  return isLoopbackBridgeHost(new URL(bridgeUrl).hostname);
}

function normalizeClientId(raw) {
  const value = String(raw || 'mcp-server').trim();
  if (!/^[A-Za-z0-9._:-]{1,64}$/.test(value)) {
    throw new Error('MOLBIO_CLIENT_ID must contain 1-64 ASCII letters, digits, dots, underscores, colons, or hyphens.');
  }
  return value;
}

const BRIDGE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function defaultBridgeTokenFilePath(bridgeUrl) {
  const url = new URL(bridgeUrl);
  // The bridge token is scoped by the effective origin port.  Using port 80
  // for an implicit HTTPS port could make a remote HTTPS client accidentally
  // pick up a loopback HTTP token with the same host-independent filename.
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  const userSuffix = typeof process.getuid === 'function'
    ? String(process.getuid())
    : 'user';
  return join(tmpdir(), `obsidian-molbio-${userSuffix}`, `bridge-${port}.token`);
}

function configuredBridgeTokenFilePath(bridgeUrl) {
  const explicit = process.env.MOLBIO_BRIDGE_TOKEN_FILE?.trim();
  if (!explicit) return defaultBridgeTokenFilePath(bridgeUrl);
  if (!isAbsolute(explicit)) {
    throw new Error('MOLBIO_BRIDGE_TOKEN_FILE must be an absolute path.');
  }
  return resolve(explicit);
}

function loadBridgeBearerToken() {
  const explicit = process.env.MOLBIO_BRIDGE_TOKEN?.trim();
  if (explicit) {
    if (!BRIDGE_TOKEN_PATTERN.test(explicit)) {
      throw new BridgeConnectionError('MOLBIO_BRIDGE_TOKEN is not a valid 256-bit MolBio bridge token.', 'BRIDGE_TOKEN_INVALID');
    }
    return explicit;
  }

  const explicitTokenFile = process.env.MOLBIO_BRIDGE_TOKEN_FILE?.trim();
  if (!isLoopbackBridgeUrl(BRIDGE_URL) && !explicitTokenFile) {
    throw new Error(
      'Non-loopback MolBio bridges require MOLBIO_BRIDGE_TOKEN or an explicit absolute MOLBIO_BRIDGE_TOKEN_FILE; ' +
      'the loopback default token file is never used for remote origins.',
    );
  }
  const tokenPath = configuredBridgeTokenFilePath(BRIDGE_URL);
  let stat;
  let openedStat;
  let token;
  let descriptor;
  try {
    stat = lstatSync(tokenPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 128) {
      throw new Error('unsafe token file');
    }
    descriptor = openSync(
      tokenPath,
      fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0),
    );
    const opened = fstatSync(descriptor);
    openedStat = opened;
    if (
      !opened.isFile()
      || opened.size > 128
      || opened.dev !== stat.dev
      || opened.ino !== stat.ino
    ) {
      throw new Error('token file changed while opening');
    }
    // Read from the descriptor we just verified. Reading the path again would
    // reopen a replacement that landed after lstat(), defeating the symlink
    // and mode checks above.
    token = readFileSync(descriptor, 'utf8').trim();
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new BridgeConnectionError(
        `The bridge token file was not found at ${tokenPath}; turn on the HTTP bridge in MolBio settings, or set MOLBIO_BRIDGE_TOKEN_FILE.`,
        'BRIDGE_TOKEN_FILE_NOT_FOUND',
      );
    }
    throw new BridgeConnectionError(
      `Cannot read the MolBio bridge token file at ${tokenPath}. ` +
      'Start the bridge in Obsidian, or set MOLBIO_BRIDGE_TOKEN_FILE to its protected runtime token file.',
      'BRIDGE_TOKEN_FILE_UNREADABLE',
    );
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
  if (process.platform !== 'win32' && (openedStat.mode & 0o077) !== 0) {
    throw new BridgeConnectionError("MolBio bridge token file permissions are too broad; set mode 0600.", "BRIDGE_TOKEN_FILE_PERMISSIONS");
  }
  if (!BRIDGE_TOKEN_PATTERN.test(token)) {
    throw new BridgeConnectionError("The MolBio bridge token file is invalid or incomplete; restart the bridge and copy its authentication path again.", "BRIDGE_TOKEN_FILE_INVALID");
  }
  return token;
}

function loadTeamToken() {
  const path=process.env.MOLBIO_TEAM_TOKEN_FILE?.trim();
  if(!path)return undefined;
  if(!isAbsolute(path))throw new BridgeConnectionError('MOLBIO_TEAM_TOKEN_FILE must be an absolute private file path.','TEAM_TOKEN_INVALID');
  let fd;
  try {
    const before=lstatSync(path);
    if(!before.isFile() || before.isSymbolicLink() || before.size>128)throw Error('unsafe');
    fd=openSync(path,fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));const after=fstatSync(fd);
    if(!after.isFile() || after.dev!==before.dev || after.ino!==before.ino || after.size>128 || process.platform!=='win32' && ((after.mode & 0o077)!==0 || typeof process.getuid==='function' && after.uid!==process.getuid()))throw Error('unsafe');
    const token=readFileSync(fd,'utf8').trim();if(!/^[A-Za-z0-9_-]{43}$/.test(token))throw Error('invalid');return token;
  } catch {throw new BridgeConnectionError('Cannot read a private team token. Use the credential issued from Team inventory and set mode 0600.','TEAM_TOKEN_INVALID');}
  finally{if(fd!==undefined)closeSync(fd);}
}

let BRIDGE_URL;
let MCP_CLIENT_ID;
let VAULT_ID;
try {
  BRIDGE_URL = normalizeBridgeUrl(process.env.MOLBIO_BRIDGE_URL);
  MCP_CLIENT_ID = normalizeClientId(process.env.MOLBIO_CLIENT_ID);
  VAULT_ID = process.env.MOLBIO_VAULT_ID?.trim() || undefined;
  if (VAULT_ID && !/^[A-Za-z0-9._:-]{1,128}$/.test(VAULT_ID)) throw new Error('MOLBIO_VAULT_ID must be the vault id from the setup snippet.');
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
const CONN_ERROR_HINT =
  'Cannot reach Obsidian plugin — make sure Obsidian is running with the MolBio plugin enabled, ' +
  'and the HTTP bridge is enabled in Settings → MolBio (default port 7474).';
const MAX_GOLDEN_GATE_OPERATION_PARTS = 100;
const MAX_GOLDEN_GATE_OPERATION_PART_BASES = 50000;
const MAX_GOLDEN_GATE_OPERATION_TOTAL_BASES = 200000;
const MAX_GOLDEN_GATE_OPERATION_FEATURES = 1000;
const MAX_GOLDEN_GATE_DOMESTICATE_ENZYMES = 16;
const toolCallContext = new AsyncLocalStorage();

// ---------------------------------------------------------------------------
// HTTP helper
// ---------------------------------------------------------------------------

// Per-route timeout buckets (ms). The default 15 s is fine for in-vault CRUD
// but legitimate long-running endpoints (external aligners, codon optimisers,
// ChimeraX handshake, AlphaFold/PDB upstream fetches, module runs) can exceed
// it. We keep the bucket map narrow and explicit so a tool author cannot
// accidentally extend timeouts everywhere.
const DEFAULT_TIMEOUT_MS = 15_000;
// The runner caps configured module timeouts at 300 s, or 600 s for the
// CRISPRater recipe. Leave a bounded window for process cleanup and reporting.
const MODULE_RUN_TIMEOUT_MS = 600_000 + DEFAULT_TIMEOUT_MS;
let moduleDispatcher;
// Bound decoded bridge response bytes before JSON parsing or MCP framing. This
// is intentionally larger than the bridge's normal request-body ceiling while
// still preventing a buggy/local endpoint from making the stdio proxy retain
// an unbounded response in memory.
const MAX_BRIDGE_RESPONSE_BYTES = 8 * 1024 * 1024;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_BRIDGE_REDIRECTS = 3;
const TIMEOUT_OVERRIDES_MS = {
  '/msa/external': 120_000,
  '/protein/open-chimerax': 60_000,
  '/protein/alphafold/': 60_000, // prefix match below
  '/protein/pdb/': 60_000,       // prefix match
  '/protein/lookup': 30_000,
  '/optimize-codons': 60_000,
  '/gibson-assembly': 60_000,
  '/simulate-pcr': 60_000,
  '/align': 60_000,
  '/msa': 600_000, // bounded whole-plasmid MSA; cancellation still closes the request
  '/sanger/align': 60_000,
  '/operations/inventory_bulk_import': 180_000,
  '/operations/inventory_bulk_import_dry_run': 120_000,
  '/operations/': 60_000,        // prefix — any registered operation
  '/modules/': 120_000,          // prefix — module runs can be slow
  '/team-inventory/action': 180_000, // a Notion queue sync applies each row in turn, about 2 s a row
};
function timeoutForPath(path) {
  if (/^\/(?:modules\/[^/]+\/run|operations\/module-[^/]+|plasmids\/[^/]+\/model-sequence-proposal\/run-module-preview)$/.test(path)) {
    return MODULE_RUN_TIMEOUT_MS;
  }
  // Exact match wins; otherwise longest matching prefix.
  if (Object.prototype.hasOwnProperty.call(TIMEOUT_OVERRIDES_MS, path)) {
    return TIMEOUT_OVERRIDES_MS[path];
  }
  let best = DEFAULT_TIMEOUT_MS;
  let bestLen = -1;
  for (const key of Object.keys(TIMEOUT_OVERRIDES_MS)) {
    if (key.endsWith('/') && path.startsWith(key) && key.length > bestLen) {
      best = TIMEOUT_OVERRIDES_MS[key];
      bestLen = key.length;
    }
  }
  return best;
}

function validateBridgeRedirect(currentUrl, location, method = 'GET') {
  const requestMethod = String(method).toUpperCase();
  if (requestMethod !== 'GET' && requestMethod !== 'HEAD') {
    throw new BridgeConnectionError(
      'Mutation redirects are rejected; retry the mutation against the original bridge origin.',
      'BRIDGE_REDIRECT_MUTATION',
    );
  }
  let nextUrl;
  try {
    nextUrl = new URL(location, currentUrl);
  } catch {
    throw new BridgeConnectionError('Bridge returned an invalid redirect location.', 'BRIDGE_REDIRECT_INVALID');
  }
  if (nextUrl.username || nextUrl.password) {
    throw new BridgeConnectionError(
      'Bridge redirect embedded URL credentials; refusing to follow it.',
      'BRIDGE_REDIRECT_CREDENTIALS',
    );
  }
  if (nextUrl.protocol !== currentUrl.protocol) {
    throw new BridgeConnectionError(
      'Bridge redirect changed transport protocol; refusing to forward credentials.',
      nextUrl.protocol === 'http:' && currentUrl.protocol === 'https:'
        ? 'BRIDGE_REDIRECT_DOWNGRADE'
        : 'BRIDGE_REDIRECT_PROTOCOL',
    );
  }
  if (nextUrl.origin !== currentUrl.origin) {
    throw new BridgeConnectionError(
      'Bridge redirect changed origin; refusing to forward credentials.',
      'BRIDGE_REDIRECT_ORIGIN',
    );
  }
  return nextUrl;
}

async function readBoundedResponseText(response, maxBytes = MAX_BRIDGE_RESPONSE_BYTES) {
  const rawContentLength = response.headers.get('content-length');
  if (rawContentLength && /^\d+$/.test(rawContentLength)) {
    const declaredBytes = Number(rawContentLength);
    if (Number.isSafeInteger(declaredBytes) && declaredBytes > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new BridgeConnectionError(
        `Bridge response exceeded the ${maxBytes} byte limit.`,
        'BRIDGE_RESPONSE_TOO_LARGE',
      );
    }
  }

  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new BridgeConnectionError(
          `Bridge response exceeded the ${maxBytes} byte limit.`,
          'BRIDGE_RESPONSE_TOO_LARGE',
        );
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes).toString('utf8');
}

/**
 * Make an HTTP request to the bridge.
 * Returns { ok: boolean, status: number, body: any, rawText: string,
 * revision?: string }. The revision mirrors X-MolBio-Revision so MCP callers
 * can participate in collection CAS without direct access to HTTP headers.
 */
async function httpRequest(method, path, body, options = {}) {
  let currentUrl = new URL(`${BRIDGE_URL}${path}`);
  const bearerToken = loadBridgeBearerToken();
  // Strip query string for bucket lookup so per-endpoint policy is stable.
  const bucketPath = path.split('?')[0];
  const timeoutMs = timeoutForPath(bucketPath);
  const moduleRun = timeoutMs === MODULE_RUN_TIMEOUT_MS && moduleFetch !== undefined;
  const bridgeFetch = moduleRun ? moduleFetch : fetch;
  const callerSignal = options.signal || toolCallContext.getStore()?.signal;
  const mutationMayHaveCommitted =
    options.mutation === true || toolCallContext.getStore()?.mutationIntent === true;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const opts = {
    method,
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${bearerToken}`,
      'X-MolBio-Client': MCP_CLIENT_ID,
      ...(VAULT_ID ? { 'X-MolBio-Vault-Id': VAULT_ID, 'X-MolBio-Vault-Name': encodeURIComponent(process.env.MOLBIO_VAULT_NAME?.trim() || '') } : {}),
    },
    signal: callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal,
    // Never let fetch decide whether an Authorization header is safe to
    // forward. Redirects are followed below only after an exact-origin and
    // protocol check.
    redirect: 'manual',
  };
  if (moduleRun) {
    // Node's default dispatcher can time out after 300 s even with a longer
    // AbortSignal. Keep this dispatcher on module runs and retain caller aborts.
    moduleDispatcher ??= new ModuleAgent({ headersTimeout: timeoutMs, bodyTimeout: timeoutMs });
    opts.dispatcher = moduleDispatcher;
  }
  if(path.startsWith('/team-inventory/')) {const token=loadTeamToken();if(token)opts.headers['X-MolBio-Team-Token']=token;}
  let requestBody = body;
  const bodyIdempotencyKey =
    options.extractTransportFields !== false &&
    body && typeof body === 'object' && !Array.isArray(body) && typeof body.idempotencyKey === 'string'
      ? body.idempotencyKey
      : undefined;
  const bodyExpectedRevision =
    options.extractTransportFields !== false &&
    body && typeof body === 'object' && !Array.isArray(body) && typeof body.expectedRevision === 'string'
      ? body.expectedRevision
      : undefined;
  const idempotencyKey =
    options.idempotencyKey ||
    bodyIdempotencyKey ||
    toolCallContext.getStore()?.idempotencyKey;
  const expectedRevision =
    options.expectedRevision ||
    bodyExpectedRevision ||
    toolCallContext.getStore()?.expectedRevision;
  if (idempotencyKey) {
    opts.headers['Idempotency-Key'] = idempotencyKey;
  }
  if (expectedRevision) {
    opts.headers['If-Match'] = expectedRevision;
  }
  if (bodyIdempotencyKey || bodyExpectedRevision) {
    requestBody = { ...body };
    if (bodyIdempotencyKey) delete requestBody.idempotencyKey;
    if (bodyExpectedRevision) delete requestBody.expectedRevision;
  }
  if (requestBody !== undefined) {
    opts.body = JSON.stringify(requestBody);
  }

  let response;
  let rawText;
  try {
    for (let redirectCount = 0; ; redirectCount++) {
      response = await bridgeFetch(currentUrl, opts);
      if (!REDIRECT_STATUSES.has(response.status)) break;
      let nextUrl;
      try {
        const location = response.headers.get('location');
        if (!location) {
          throw new BridgeConnectionError('Bridge returned a redirect without a location.', 'BRIDGE_REDIRECT_INVALID');
        }
        if (redirectCount >= MAX_BRIDGE_REDIRECTS) {
          throw new BridgeConnectionError('Bridge returned too many redirects.', 'BRIDGE_REDIRECT_LIMIT');
        }
        nextUrl = validateBridgeRedirect(currentUrl, location, method);
      } finally {
        // Rejected redirects are just as important to drain as accepted ones.
        // validateBridgeRedirect can throw before a second request is opened;
        // always cancel this response body so a malicious or broken bridge
        // cannot retain a socket by streaming an otherwise-rejected body.
        await response.body?.cancel().catch(() => undefined);
      }
      currentUrl = nextUrl;
    }
    // Keep body consumption inside the same transport boundary as header
    // receipt. AbortSignal timeouts and prematurely closed bridge responses
    // can reject here even though fetch() itself already resolved.
    rawText = await readBoundedResponseText(response);
  } catch (err) {
    if (err instanceof BridgeConnectionError) {
      if (
        mutationMayHaveCommitted
        && (err.code === 'BRIDGE_RESPONSE_TOO_LARGE' || err.code.startsWith('BRIDGE_REDIRECT_'))
      ) {
        throw new BridgeConnectionError(
          err.code.startsWith('BRIDGE_REDIRECT_')
            ? 'The bridge redirected a mutation request. The redirect was not followed, but the original request commit state is unknown; inspect current vault state or retry with the same idempotency key.'
            : 'The mutation response exceeded the MCP transport limit. The commit state is unknown; inspect current vault state or retry with the same idempotency key.',
          'COMMIT_STATE_UNKNOWN',
          { outcome: 'COMMIT_STATE_UNKNOWN', idempotencyKey },
        );
      }
      throw err;
    }
    // Network-level error (ECONNREFUSED, timeout, etc.). Node's undici wraps
    // the underlying socket error so the code typically lives on err.cause —
    // err.code is rarely populated. We string-match as a last-resort safety
    // net for older runtimes.
    const causeCode = err && err.cause && err.cause.code;
    const isConnRefused =
      causeCode === 'ECONNREFUSED' ||
      err.code === 'ECONNREFUSED' ||
      String(err).includes('ECONNREFUSED');
    const wasCancelled = callerSignal?.aborted === true;
    const isTimeout =
      err.name === 'TimeoutError' ||
      err.name === 'AbortError' ||
      causeCode === 'UND_ERR_HEADERS_TIMEOUT' ||
      causeCode === 'UND_ERR_BODY_TIMEOUT';
    if (wasCancelled) {
      if (!mutationMayHaveCommitted) {
        throw new BridgeConnectionError(
          'The MCP request was cancelled before a durable mutation could commit.',
          'REQUEST_CANCELLED',
          { outcome: 'CANCELLED_BEFORE_COMMIT' },
        );
      }
      throw new BridgeConnectionError(
        'The MCP client disconnected before receiving a completion receipt. The bridge commit state is unknown; inspect current vault state or retry with the same idempotency key.',
        'COMMIT_STATE_UNKNOWN',
        {
          outcome: 'COMMIT_STATE_UNKNOWN',
          idempotencyKey,
        },
      );
    }
    if (mutationMayHaveCommitted && (isTimeout || !isConnRefused)) {
      throw new BridgeConnectionError(
        isTimeout
          ? `Bridge call ${method} ${bucketPath} timed out after ${timeoutMs} ms after the mutation request began. The commit state is unknown; inspect current vault state or retry with the same idempotency key.`
          : 'The bridge connection failed after the mutation request began. The commit state is unknown; inspect current vault state or retry with the same idempotency key.',
        'COMMIT_STATE_UNKNOWN',
        {
          outcome: 'COMMIT_STATE_UNKNOWN',
          idempotencyKey,
        },
      );
    }
    if (isTimeout) {
      throw new BridgeConnectionError(
        `Bridge call ${method} ${bucketPath} timed out after ${timeoutMs} ms. ` +
        'Increase the timeout or check whether the operation is still progressing in Obsidian.',
      );
    }
    if (isConnRefused) {
      throw new BridgeConnectionError(CONN_ERROR_HINT);
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new BridgeConnectionError(`Network error reaching bridge: ${message}`);
  }

  const context = toolCallContext.getStore();
  const vaultHeader = response.headers.get('x-molbio-vault');
  if (context && vaultHeader) {
    try { context.bridgeVault = decodeURIComponent(vaultHeader); } catch { context.bridgeVault = vaultHeader; }
  }
  let parsed = null;
  if (options.expectJson !== false || !response.ok) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      if (mutationMayHaveCommitted) {
        throw new BridgeConnectionError(
          'The bridge returned an unreadable mutation receipt. The commit state is unknown; inspect current vault state or retry with the same idempotency key.',
          'COMMIT_STATE_UNKNOWN',
          { outcome: 'COMMIT_STATE_UNKNOWN', idempotencyKey },
        );
      }
      throw new BridgeConnectionError(
        'Bridge returned a malformed JSON response.',
        'BRIDGE_INVALID_JSON',
      );
    }
  }

  return {
    ok: response.ok,
    status: response.status,
    body: parsed,
    rawText,
    revision: response.headers.get('x-molbio-revision') || undefined,
    genbankDisclosure: response.headers.get('x-molbio-genbank-disclosure') || undefined,
    primerLibrary: response.headers.get('x-molbio-primer-library') || undefined,
  };
}

class BridgeConnectionError extends Error {
  constructor(msg, code = 'BRIDGE_CONNECTION_ERROR', details = undefined) {
    super(msg);
    this.name = 'BridgeConnectionError';
    this.code = code;
    this.details = details;
  }
}

// ---------------------------------------------------------------------------
// Tool result helpers
// ---------------------------------------------------------------------------

function textResult(text) {
  return { content: [{ type: 'text', text }] };
}

function jsonResult(data) {
  return textResult(JSON.stringify(data, null, 2));
}

function jsonResultWithRevision(response) {
  if (!response.revision || !response.body || typeof response.body !== 'object' || Array.isArray(response.body)) {
    return jsonResult(response.body);
  }
  return jsonResult({ ...response.body, revision: response.revision });
}

function errorResult(message, structuredContent) {
  const result = {
    content: [{
      type: 'text',
      text: boundedSafeText(message, MAX_MCP_ERROR_TEXT_LENGTH) || 'The MCP request failed.',
    }],
    isError: true,
  };
  if (structuredContent && typeof structuredContent === 'object') {
    result.structuredContent = structuredContent;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Bridge error formatting
// ---------------------------------------------------------------------------
//
// The HTTP bridge usually returns `{ error: "...", code: "..." }` for
// non-2xx responses. `bridgeError(toolName, response, extraHint?)` keeps the
// friendly verb context ("fetch plasmid" vs. "create feature") while
// preserving a small, allowlisted structured error payload for MCP clients.
//
//   1. Looks up a natural-language verb for the tool via VERB_FOR_TOOL.
//   2. Tries response.body.error / .message / .detail / .details (in that
//      order — these are the shapes the molbio HTTP bridge actually emits).
//   3. For REVISION_CONFLICT, retains only bounded revision/source/target
//      fields. Arbitrary body fields and raw response text are never echoed;
//      this keeps bridge auth/token material out of MCP results.
//   4. Composes a single sentence routed through errorResult(), with the
//      structured fields in CallToolResult.structuredContent.
//
// Auth (401/403), timeout, and abort branches keep their existing friendly
// messages (those originate in httpRequest / BridgeConnectionError), but all
// bridge responses still pass through the same bounded formatter here.

const VERB_FOR_TOOL = new Map([
  // Read ops
  ['molbio_health', 'check bridge health'],
  ['molbio_agent_context', 'fetch live agent context'],
  ['molbio_list_plasmids', 'list plasmids'],
  ['molbio_read_plasmid', 'fetch plasmid'],
  ['molbio_read_plasmid_raw', 'fetch raw plasmid note'],
  ['molbio_repair_duplicate_feature_ids', 'repair duplicate feature ids'],
  // Write ops
  ['molbio_create_plasmid', 'create plasmid'],
  ['molbio_rename_plasmid', 'rename plasmid'],
  ['molbio_delete_plasmid', 'delete plasmid'],
  ['molbio_add_feature', 'add feature'],
  ['molbio_edit_feature', 'edit feature'],
  ['molbio_preview_feature_edit', 'preview feature edit'],
  ['molbio_delete_feature', 'delete feature'],
  ['molbio_list_restriction_enzymes', 'list restriction enzymes'],
  ['molbio_save_custom_restriction_enzyme', 'save custom restriction enzyme'],
  ['molbio_delete_custom_restriction_enzyme', 'delete custom restriction enzyme'],
  ['molbio_list_enzyme_sets', 'list restriction enzyme sets'],
  ['molbio_save_enzyme_set', 'save restriction enzyme set'],
  ['molbio_delete_enzyme_set', 'delete restriction enzyme set'],
  // Bio-operation read/write
  ['molbio_restriction_sites', 'compute restriction sites'],
  ['molbio_digest', 'simulate digest'],
  ['molbio_translate', 'translate region'],
  ['molbio_translate_feature', 'translate feature'],
  ['molbio_extract_feature_fasta', 'extract feature FASTA'],
  ['molbio_gc_content', 'compute GC content'],
  ['molbio_find_orfs', 'find ORFs'],
  ['molbio_export_genbank', 'export GenBank'],
  ['molbio_create_canvas', 'create cloning canvas'],
  ['molbio_import_fasta', 'import FASTA'],
  ['molbio_import_genbank', 'import GenBank'],
  ['molbio_snapshot', 'snapshot plasmid'],
  ['molbio_align', 'align sequences'],
  ['molbio_compare_maps', 'compare plasmid maps'],
  ['molbio_batch_digest', 'run batch digest'],
  ['molbio_find_plasmids_with_site', 'find plasmids with site'],
  ['molbio_lookup_protein', 'look up protein'],
  ['molbio_open_in_chimerax', 'open structure in ChimeraX'],
  ['molbio_fetch_alphafold', 'fetch AlphaFold structure'],
  ['molbio_fetch_pdb', 'fetch PDB structure'],
  ['molbio_ligate', 'ligate fragments'],
  ['molbio_gibson_assembly', 'run Gibson assembly'],
  ['molbio_simulate_pcr', 'simulate PCR'],
  ['molbio_site_directed_mutagenesis', 'design and create an SDM mutant'],
  ['molbio_gateway_reaction', 'run Gateway reaction'],
  ['molbio_list_codon_optimizers', 'list codon optimizer options'],
  ['molbio_optimize_codons', 'optimize codons'],
  ['molbio_msa', 'run multiple sequence alignment'],
  ['molbio_rotate_origin', 'rotate plasmid origin'],
  ['molbio_sequence_edit', 'edit plasmid sequence'],
  ['molbio_preview_model_sequence_proposal', 'preview model sequence proposal'],
  ['molbio_run_model_sequence_proposal', 'run model sequence proposal module'],
  ['molbio_run_external_msa', 'run external MSA'],
  ['molbio_parse_sanger_trace', 'parse Sanger trace'],
  ['molbio_list_sanger_traces', 'list Sanger traces'],
  ['molbio_align_sanger_trace', 'align Sanger trace'],
  // Operations / modules
  ['molbio_list_operations', 'list operations'],
  ['molbio_run_operation', 'run operation'],
  ['molbio_list_modules', 'list modules'],
  ['molbio_probe_module', 'probe module'],
  ['molbio_run_module', 'run module'],
  // Primers
  ['molbio_list_primers', 'list primers'],
  ['molbio_add_primer', 'add primer'],
  ['molbio_delete_primer', 'delete primer'],
  // Feature touch-ups
  ['molbio_nudge_feature', 'nudge feature coordinate'],
  ['molbio_reverse_feature_strand', 'reverse feature strand'],
  ['molbio_duplicate_feature', 'duplicate feature'],
]);

const MAX_BRIDGE_ERROR_MESSAGE_LENGTH = 240;
const MAX_BRIDGE_ERROR_FIELD_LENGTH = 160;
// Composed conflict messages include two revisions and target context. Keep
// the final MCP text bounded without truncating the retry-critical hint.
const MAX_MCP_ERROR_TEXT_LENGTH = 1024;
const SAFE_BRIDGE_ERROR_CODE = /^[A-Z][A-Z0-9_.:-]{0,63}$/;
const SAFE_BRIDGE_SOURCE = /^[A-Za-z0-9_.:-]{1,48}$/;
const SAFE_VAULT_REVISION = /^"?sha256:[0-9a-f]{64}"?$/;

function redactSensitiveText(value) {
  return String(value)
    .replace(/\bBearer\s+[A-Za-z0-9._~+\-/=]+/gi, 'Bearer [redacted]')
    // Match both shell-style `token=...` and JSON-style `"token":"..."`
    // fields. Error text may be a serialized adapter/bridge response, so
    // checking only unquoted keys is not sufficient to keep credentials out
    // of MCP results.
    .replace(
      /(["']?)(authorization|[a-z0-9_-]{0,64}(?:token|api[_-]?key|password|secret))\1\s*([:=])\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^,\s;}\]]+)/gi,
      (_match, quote, key, separator) => `${quote}${key}${quote}${separator}[redacted]`,
    );
}

function boundedSafeText(value, maxLength = MAX_BRIDGE_ERROR_FIELD_LENGTH) {
  if (typeof value !== 'string') return undefined;
  const clean = redactSensitiveText(value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim();
  if (!clean) return undefined;
  return clean.length > maxLength ? `${clean.slice(0, maxLength)}…` : clean;
}

function boundedErrorCode(value) {
  if (typeof value !== 'string') return undefined;
  const code = value.trim();
  return SAFE_BRIDGE_ERROR_CODE.test(code) ? code : undefined;
}

function boundedRevision(value) {
  if (typeof value !== 'string') return undefined;
  const revision = value.trim();
  return SAFE_VAULT_REVISION.test(revision) ? revision : undefined;
}

function boundedConflictTarget(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const target = {};
  for (const key of ['id', 'name', 'path']) {
    const safe = boundedSafeText(value[key]);
    if (safe) target[key] = safe;
  }
  return Object.keys(target).length > 0 ? target : undefined;
}

function boundedConflictMetadata(body, status) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const code = boundedErrorCode(body.code);
  if (!['REVISION_CONFLICT', 'REVISION_REQUIRED', 'SOURCE_CHANGED', 'OP_SOURCE_CHANGED', 'OUTPUT_CHANGED', 'STALE_PRODUCT'].includes(code)) return undefined;

  const structured = { ok: false, code, status, detail: code === 'STALE_PRODUCT' ? 'stale cloning product retained' : 'revision precondition failed' };
  const expectedRevision = boundedRevision(body.expectedRevision);
  const currentRevision = boundedRevision(body.currentRevision);
  const source = boundedSafeText(body.source, 48);
  const target = boundedConflictTarget(body.target);
  const completedOutputs = Array.isArray(body.completedOutputs)
    ? body.completedOutputs.slice(0, 100).map(boundedConflictTarget).filter(Boolean)
    : [];
  const sourcePath = boundedSafeText(body.sourcePath);
  if (sourcePath) structured.sourcePath = sourcePath;
  const productPath = boundedSafeText(body.productPath);
  if (productPath) structured.productPath = productPath;
  if (typeof body.staleFlagged === 'boolean') structured.staleFlagged = body.staleFlagged;
  if (expectedRevision) structured.expectedRevision = expectedRevision;
  if (currentRevision) structured.currentRevision = currentRevision;
  if (source && SAFE_BRIDGE_SOURCE.test(source)) structured.source = source;
  if (target) structured.target = target;
  if (completedOutputs.length > 0) structured.completedOutputs = completedOutputs;
  return structured;
}

function boundedFailureMetadata(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const failure = {};
  const rawCode = typeof value.code === 'string' ? value.code.trim() : '';
  const code = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/.test(rawCode) ? rawCode : undefined;
  if (code) failure.code = code;
  for (const [key, maxLength] of [
    ['reason', 64],
    ['message', MAX_BRIDGE_ERROR_MESSAGE_LENGTH],
    ['target', MAX_BRIDGE_ERROR_FIELD_LENGTH],
    ['path', MAX_BRIDGE_ERROR_FIELD_LENGTH],
    ['kind', 64],
  ]) {
    const safe = boundedSafeText(value[key], maxLength);
    if (safe) failure[key] = safe;
  }
  return Object.keys(failure).length > 0 ? failure : undefined;
}

function bridgeError(toolName, response, extraHint) {
  const verb = verbForTool(toolName);
  const status = response && typeof response.status === 'number' ? response.status : 0;

  // Prefer a parsed error from the JSON body — these are the keys the
  // molbio bridge actually uses. body may be null when the response was
  // not valid JSON; in that case do not echo rawText because it is not an
  // allowlisted, secret-safe error channel.
  let parsedMsg = '';
  const body = response && response.body;
  if (body && typeof body === 'object') {
    parsedMsg =
      (typeof body.error === 'string' && body.error) ||
      (typeof body.message === 'string' && body.message) ||
      (typeof body.detail === 'string' && body.detail) ||
      (typeof body.details === 'string' && body.details) ||
      '';
  }

  const detail = status === 401 ? 'The bridge token is wrong or expired' : (boundedSafeText(parsedMsg, MAX_BRIDGE_ERROR_MESSAGE_LENGTH) || 'bridge returned an error').replace(/[.!?]+$/, '');
  const code = boundedErrorCode(body?.code);
  const conflict = boundedConflictMetadata(body, status);
  const failure = boundedFailureMetadata(body?.failure);
  const structured = conflict
    ? {
      ...conflict,
      ...(failure ? { failure } : {}),
    }
    : {
      ok: false,
      status,
      ...(code ? { code } : {}),
      detail,
      ...(failure ? { failure } : {}),
    };

  const hint = boundedSafeText(extraHint, MAX_BRIDGE_ERROR_FIELD_LENGTH);
  const codeLabel = code ? ` [${code}]` : '';
  const conflictHint = conflict
    ? [
      conflict.source ? `source: ${conflict.source}` : '',
      conflict.target?.path ? `target: ${conflict.target.path}` : '',
      conflict.expectedRevision ? `expected revision: ${conflict.expectedRevision}` : '',
      conflict.currentRevision ? `current revision: ${conflict.currentRevision}` : '',
    ].filter(Boolean).join('; ')
    : '';
  const detailSuffix = conflictHint ? ` ${conflictHint}.` : '';
  const hasRecoveryHint = /\b(?:retry|re-?read|read\b[^.!?]*\bagain|pass\b[^.!?]*\b(?:revision|If-Match)|preview\b[^.!?]*\bagain)\b/i.test(`${detail} ${hint ?? ''}`);
  return errorResult(
    `${toolName === 'molbio_team_inventory' ? 'The MolBio bridge refused team inventory' : `Couldn't ${verb} via the MolBio bridge`} (HTTP ${status})${codeLabel}: ${detail}.${detailSuffix}${hint ? ` ${hint}` : ''}` +
      (hasRecoveryHint || ![401, 403].includes(status) ? '' : ' Check Settings → MolBio.'),
    structured,
  );
}

function verbForTool(toolName) {
  const explicit = VERB_FOR_TOOL.get(toolName);
  if (explicit) return explicit;
  if (typeof toolName === 'string' && toolName.startsWith('molbio_')) {
    const alias = toolName.slice('molbio_'.length).replace(/_/g, ' ').trim();
    if (alias) return alias;
  }
  return 'call the bridge';
}

function addPlasmidTargetParams(params, args) {
  if (args.path) params.set('path', args.path);
  if (args.id) params.set('id', args.id);
}

function plasmidQuery(args) {
  const params = new URLSearchParams();
  addPlasmidTargetParams(params, args);
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

function featureQuery(args) {
  const params = new URLSearchParams();
  addPlasmidTargetParams(params, args);
  if (args.featureId) params.set('featureId', args.featureId);
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

function modelProposalQuery(args, { idField = 'id' } = {}) {
  const params = new URLSearchParams();
  if (args.path) params.set('path', args.path);
  const stableId = args[idField] || args.plasmidId;
  if (stableId) params.set('id', stableId);
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

const EXACT_PLASMID_TARGET_PROPERTIES = {
  path: {
    type: 'string',
    description: 'Optional exact vault path. Preferred when duplicate plasmid names exist.',
  },
  id: {
    type: 'string',
    description: 'Optional stable molbio plasmid id.',
  },
};

const EXACT_PLASMID_SELECTOR_SCHEMA = {
  oneOf: [
    {
      type: 'string',
      minLength: 1,
      description: 'Unique plasmid name or basename.',
    },
    {
      type: 'object',
      properties: EXACT_PLASMID_TARGET_PROPERTIES,
      anyOf: [{ required: ['path'] }, { required: ['id'] }],
      additionalProperties: false,
      description: 'Exact selector. If both path and id are supplied, they must resolve to the same note.',
    },
  ],
};

const IDEMPOTENCY_KEY_PROPERTY = {
  idempotencyKey: {
    type: 'string',
    minLength: 1,
    maxLength: 128,
    pattern: '^[A-Za-z0-9._:-]+$',
    description:
      'Optional retry key. Reuse the same value only when retrying the same mutation; the bridge replays the first response.',
  },
};

const EXPECTED_REVISION_PROPERTY = {
  expectedRevision: {
    type: 'string',
    minLength: 1,
    maxLength: 80,
    description:
      'Required for direct writes to existing notes/settings: the revision (ETag) from a MolBio detail or list response for the plasmid note, Primers.md, or plugin settings. ' +
      'Pass it unchanged when changing the same target; a revision that no longer matches fails with REVISION_CONFLICT. ' +
      'Quoted ETag form is accepted, but weak W/ validators are rejected.',
  },
};

const WRITE_PREVIEW_RECEIPT_PROPERTY = {
  previewReceipt: {
    type: 'object',
    additionalProperties: false,
    properties: {
      version: { type: 'integer', const: 1 },
      kind: { type: 'string' },
      token: { type: 'string', pattern: '^[0-9a-f]{64}$', description: 'Single-use token issued by the preview.' },
      fingerprint: { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' },
      expiresAt: { type: 'string', description: 'ISO time when the receipt expires.' },
      details: { type: 'object', additionalProperties: true },
    },
    required: ['version', 'kind', 'fingerprint'],
    description: 'Receipt returned by the matching preview. Pass it unchanged, including its token. It works for one commit and expires 10 minutes after preview; a used, expired, stale, or self-made receipt fails with a 409-style preview-again error.',
  },
};

const INVENTORY_IMPORT_PREVIEW_RECEIPT_PROPERTY = {
  previewReceipt: {
    ...WRITE_PREVIEW_RECEIPT_PROPERTY.previewReceipt,
    properties: {
      ...WRITE_PREVIEW_RECEIPT_PROPERTY.previewReceipt.properties,
      details: {
        type: 'object',
        additionalProperties: true,
        properties: { now: { type: 'integer', minimum: 0 } },
      },
    },
  },
};

const INVENTORY_ITEM_KINDS = [
  'tube',
  'strain',
  'oligo',
  'plasmid-stock',
  'cell-line',
  'antibody',
  'chemical',
  'enzyme',
  'kit',
  'other',
];

const INVENTORY_SCOPE_KINDS = ['all', ...INVENTORY_ITEM_KINDS];

const INVENTORY_STATUSES = [
  'in-stock',
  'low',
  'depleted',
  'archived',
  'lost',
  'needs-review',
];

const INVENTORY_SCOPE_STATUSES = ['all', ...INVENTORY_STATUSES];

const INVENTORY_FILTER_OPERATORS = [
  'contains',
  'equals',
  'is-empty',
  'is-populated',
  'gt',
  'lt',
  'before',
  'after',
];

const INVENTORY_CUSTOM_PROPERTY_VALUE_SCHEMA = {
  anyOf: [
    { type: 'string' },
    { type: 'number' },
    { type: 'boolean' },
    { type: 'array', items: { type: 'string' } },
  ],
};

const INVENTORY_CUSTOM_PROPERTY_PATCH_VALUE_SCHEMA = {
  anyOf: [
    { type: 'string' },
    { type: 'number' },
    { type: 'boolean' },
    { type: 'array', items: { type: 'string' } },
    { type: 'null' },
  ],
};

const INVENTORY_CUSTOM_IMPORT_COLUMN_SCHEMA = {
  type: 'object',
  properties: {
    header: { type: 'string', minLength: 1, description: 'Spreadsheet column header name.' },
    propertyKey: { type: 'string', minLength: 1, description: 'Target custom frontmatter property key.' },
    type: {
      type: 'string',
      enum: ['text', 'number', 'boolean', 'date', 'list'],
      description: 'Cell coercion type. Defaults to text.',
    },
  },
  required: ['header', 'propertyKey'],
};

const INVENTORY_FILTER_PILL_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'Optional filter pill identifier.' },
    field: { type: 'string', minLength: 1, description: 'Built-in field id (such as amount, expiry, freezer) or custom property id prop:<key>.' },
    operator: { type: 'string', enum: INVENTORY_FILTER_OPERATORS, description: 'Structured comparison operator.' },
    value: { type: 'string', description: 'Target value (omitted for is-empty and is-populated).' },
  },
  required: ['field', 'operator'],
};

const INVENTORY_COLUMN_CONFIG_SCHEMA = {
  type: 'object',
  properties: {
    hiddenBuiltIns: { type: 'array', items: { type: 'string' } },
    visibleOptionalBuiltIns: { type: 'array', items: { type: 'string' } },
    visibleCustomKeys: { type: 'array', items: { type: 'string' } },
    customLabels: { type: 'object', additionalProperties: { type: 'string' } },
    columnOrder: { type: 'array', items: { type: 'string' } },
    columnWidths: { type: 'object', additionalProperties: { type: 'number' } },
    pinnedColumns: { type: 'array', items: { type: 'string' } },
  },
};

const OPERATION_EXPECTED_REVISION_PROPERTY = {
  expectedRevision: {
    type: 'string',
    minLength: 1,
    maxLength: 80,
    description:
      'Optional revision for the registered operation. ' +
      'The operation may accept it when it protects an existing vault target; ' +
      'operations that do not check revisions reject it explicitly instead of silently ignoring it.',
  },
};

const EXACT_FEATURE_TARGET_PROPERTIES = {
  ...EXACT_PLASMID_TARGET_PROPERTIES,
  featureId: {
    type: 'string',
    description: 'Optional stable feature id. Overrides yamlIndex when provided.',
  },
};

const FEATURE_STRAND_SCHEMA = {
  anyOf: [
    { type: 'integer', enum: [1, -1, 0] },
    { type: 'string', enum: ['+', '-', '0'] },
  ],
  description: 'Forward (1 or "+"), reverse (-1 or "-"), or unstranded (0 or "0").',
};

const GOLDEN_GATE_PART_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'Stable part identifier.' },
    partId: { type: 'string', description: 'Alias for id.' },
    name: { type: 'string', description: 'Part label.' },
    sequence: { type: 'string', maxLength: MAX_GOLDEN_GATE_OPERATION_PART_BASES, description: 'Core part sequence without Golden Gate overhang flanks.' },
    coreSequence: { type: 'string', maxLength: MAX_GOLDEN_GATE_OPERATION_PART_BASES, description: 'Alias for sequence.' },
    sourcePath: { type: 'string', description: 'Exact source plasmid note path. create_construct reads this note and extracts sourceRange (default whole note); any supplied core must match. Omit for unverified supplied input.' },
    sourceNoteName: { type: 'string', description: 'Optional source note display name for graph lineage.' },
    sourceRange: {
      type: 'object',
      properties: {
        start: { type: 'integer', minimum: 1 },
        end: { type: 'integer', minimum: 1 },
        strand: {
          type: 'integer',
          enum: [1, -1],
          description: 'Source orientation. -1 means the supplied core is the reverse complement of this coordinate range.',
        },
      },
      description: 'Optional 1-based source range used for this part. start > end records an origin-wrapping circular range.',
    },
    fivePrime: { type: 'string', description: "User-facing 5prime overhang, 5' to 3'." },
    fivePrimeOverhang: { type: 'string', description: 'Alias for fivePrime.' },
    threePrime: { type: 'string', description: "User-facing 3prime overhang, 5' to 3'." },
    threePrimeOverhang: { type: 'string', description: 'Alias for threePrime.' },
    fusionSiteOwnership: {
      type: 'string',
      enum: ['junction', 'embedded'],
      description: 'Explicit incoming fusion-site ownership. role=backbone requires embedded ownership.',
    },
    fusionSiteOverlapLength: { type: 'number', description: 'Explicit incoming fusion-site/core overlap length.' },
    fusionSiteRepair: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['trim-core-prefix'], description: 'Explicit overlap-review action kind.' },
        fusionSite: { type: 'string', description: 'Incoming fusion site; AATG for the canonical GoldenBraid CDS boundary.' },
        corePrefix: { type: 'string', description: 'Reviewed overlapping source prefix; ATG for canonical CDS.' },
        trimCorePrefixBases: { type: 'number', description: 'Number of prefix bases omitted from primer annealing; 3 for canonical CDS.' },
        sourceSequenceHash: { type: 'string', description: 'fnv1a64:<16 lowercase hex> over the normalized complete core sequence.' },
      },
      required: ['kind', 'fusionSite', 'corePrefix', 'trimCorePrefixBases', 'sourceSequenceHash'],
      description: 'Required explicit provenance when a GoldenBraid role core already starts with its incoming fusion-site suffix.',
    },
    preparedDigest: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['type-iis-retained-fragment'] },
        enzyme: { type: 'string', description: 'Type IIS enzyme that prepared the retained backbone.' },
        fivePrimeOverhang: { type: 'string', description: 'Observed incoming sticky end.' },
        threePrimeOverhang: { type: 'string', description: 'Observed outgoing sticky end.' },
        sourceSequenceHash: { type: 'string', description: 'fnv1a64 hash of the exact prepared backbone core.' },
      },
      required: ['kind', 'enzyme', 'fivePrimeOverhang', 'threePrimeOverhang', 'sourceSequenceHash'],
      description: 'Required for role=backbone with embedded full-overhang ownership. Omitted or stale proof fails closed.',
    },
    role: { type: 'string', description: 'Optional GoldenBraid role key: backbone, promoter, 5utr, cds, 3utr, or terminator.' },
    level: { type: 'string', description: 'Optional Golden Gate or GoldenBraid level label for this part.' },
    features: { type: 'array', maxItems: MAX_GOLDEN_GATE_OPERATION_FEATURES, items: { type: 'object' }, description: 'Optional feature array relative to the core sequence.' },
  },
};

const GOLDEN_GATE_FRAGMENT_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string', description: 'Fragment label.' },
    sequence: { type: 'string', maxLength: MAX_GOLDEN_GATE_OPERATION_PART_BASES, description: 'Preview-ready Golden Gate fragment sequence.' },
    fivePrime: { type: 'string', description: "User-facing 5prime overhang, 5' to 3'." },
    fivePrimeOverhang: { type: 'string', description: 'Alias for fivePrime.' },
    threePrime: { type: 'string', description: "User-facing 3prime overhang, 5' to 3'." },
    threePrimeOverhang: { type: 'string', description: 'Alias for threePrime.' },
    fusionSiteOwnership: { type: 'string', enum: ['junction', 'embedded'] },
    fusionSiteOverlapLength: { type: 'number' },
    fusionSiteRepair: { type: 'object' },
    preparedDigest: { type: 'object', description: 'Sequence-bound prepared-digest proof required for role=backbone.' },
    role: { type: 'string' },
    level: { type: 'string' },
    features: { type: 'array', maxItems: MAX_GOLDEN_GATE_OPERATION_FEATURES, items: { type: 'object' }, description: 'Optional feature array relative to the fragment sequence.' },
  },
  required: ['sequence'],
};

const GOLDEN_GATE_COMMON_INPUT_SCHEMA = {
  enzyme: { type: 'string', description: 'Type IIS enzyme name. Defaults to BsaI.' },
  overhangLength: { type: 'number', description: 'Optional overhang length assertion. Must match selected enzyme metadata.' },
  circular: { type: 'boolean', description: 'Validate the final part back to the first. Defaults to true.' },
};

const CLONING_WRITE_PROPERTIES = {
  write: { type: 'boolean', description: 'Default false: preview. Commit with true and the unchanged server-issued previewReceipt.' },
  outputName: { type: 'string', description: 'Product name; preview binds the exact generated output path.' },
  ...WRITE_PREVIEW_RECEIPT_PROPERTY,
};

const MSA_INPUT_PROPERTIES = {
  sequences: {
    type: 'array', minItems: 2,
    description: 'Array of at least two sequence objects with unique names.',
    items: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Sequence label.' },
        sequence: { type: 'string', description: 'DNA or protein sequence string.' },
        circular: { type: 'boolean', description: 'Source is circular: permits an origin-crossing region, and whole circular DNA has its origin improved against the reference when supported. Default false.' },
        region: {
          type: 'object', description: 'Inclusive 1-based source coordinates; start > end wraps only when circular is true.',
          properties: { start: { type: 'integer', minimum: 1 }, end: { type: 'integer', minimum: 1 } },
          required: ['start', 'end'],
        },
        orientation: { type: 'string', enum: ['auto', 'forward', 'reverse-complement'], description: 'DNA strand relative to the reference. Auto uses decisive shared 20-mers; forward disables auto-orientation.' },
      },
      required: ['name', 'sequence'],
    },
  },
  alphabet: { type: 'string', enum: ['dna', 'protein'], description: 'Biological alphabet; auto-detected when omitted.' },
  reference: { type: 'string', description: 'Name of the sequence to align as row 1; strand and origin are prepared against it. Default: the first sequence.' },
  noReference: { type: 'boolean', description: 'Align without a reference row. Results preserve input row order and compare each row to the consensus (comparedWith: "consensus"). Omit reference when noReference is true.' },
};

const MODEL_MOTIF_CONSTRAINTS_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      label: { type: 'string' },
      kind: { type: 'string', enum: ['protein-prosite', 'dna-iupac', 'dna-prosite-like'] },
      pattern: { type: 'string', minLength: 1 },
      mode: { type: 'string', enum: ['require', 'preserve', 'avoid'] },
      scope: { type: 'string', enum: ['selection', 'whole-plasmid', 'coding-feature', 'selected-codons', 'protein-window'] },
      strand: { type: 'string', enum: ['top', 'bottom', 'both'] },
      severity: { type: 'string', enum: ['error', 'warning'] },
    },
    required: ['kind', 'pattern', 'mode'],
  },
};

const AGENT_OVERWRITE_RULE = 'An agent overwrite replaces only a file the same route wrote and nobody changed since; anything else gets OVERWRITE_REFUSED.';

export const NATIVE_WORKFLOW_OPERATION_TOOLS = [
  {
    operationName: 'notebook_relationship_canvas',
    name: 'molbio_notebook_relationship_canvas',
    description:
      'Build an Obsidian JSON Canvas relationship map for Notebook Home rows. ' +
      'Returns canvas JSON, graph summary, and warnings without writing files.',
    inputSchema: {
      type: 'object',
      properties: {
        notes: { type: 'array', items: { type: 'object' }, description: 'Notebook note facts with path, role/state, and relationship arrays.' },
        selectedPath: { type: 'string', description: 'Optional selected note path for focused component export.' },
        scope: { type: 'string', enum: ['all', 'connected-component'], description: 'Canvas scope. Defaults to all.' },
        includeGroupHeaders: { type: 'boolean', description: 'Include role group header text nodes.' },
      },
      required: ['notes'],
    },
  },
  {
    operationName: 'lineage_canvas',
    name: 'molbio_lineage_canvas',
    description:
      'Build an Obsidian JSON Canvas plasmid lineage map from note paths, parent metadata, and markdown-derived links.',
    inputSchema: {
      type: 'object',
      properties: {
        notes: { type: 'array', items: { type: 'object' }, description: 'Lineage note facts with path, name, parents, frontmatter, or content.' },
        includeOrphans: { type: 'boolean', description: 'Include notes without parents or children. Defaults to true.' },
      },
      required: ['notes'],
    },
  },
  {
    operationName: 'bases_create_or_update',
    name: 'molbio_bases_create_or_update',
    description:
      'Create or plan starter Obsidian .base files for MolBio constructs, review queues, imports/exports, evidence/materials, and lineage repair. Returns each planned or written path and action. Calls preview by default; pass write:true to write (no receipt needed). For overwrite=true, pass expectedRevisions for existing files.',
    inputSchema: {
      type: 'object',
      properties: {
        folder: { type: 'string', description: 'Vault-relative folder for .base files. Defaults to MolBio Bases.' },
        write: { type: 'boolean', description: 'Write files to the vault. Defaults to false: the call previews.' },
        overwrite: { type: 'boolean', description: AGENT_OVERWRITE_RULE + ' Defaults to false; when false, collisions auto-suffix and the response reports the requested path.' },
        expectedRevisions: { type: 'object', additionalProperties: { type: 'string' }, description: 'Optional path → sha256 revision map required when overwriting generated Base files.' },
      },
    },
  },
  {
    operationName: 'artifact_register',
    name: 'molbio_artifact_register',
    description:
      'Create or plan a MolBio artifact research-object note with path, kind, MIME type, checksum, and source provenance. A missing source returns 422 INVALID_INPUT with its path. Returns the artifact note, target path, action, and checksum. Calls preview by default; pass write:true to write (no receipt is required for a first write). For overwrite=true, pass expectedOutputRevision.',
    inputSchema: {
      type: 'object',
      properties: {
        artifact: { type: 'object', description: 'Artifact metadata with name/path/kind/mimeType/checksum.' },
        notePath: { type: 'string', description: 'Optional vault path for the artifact note.' },
        write: { type: 'boolean', description: 'Write the note to the vault. Defaults to false: the call previews.' },
        overwrite: { type: 'boolean', description: AGENT_OVERWRITE_RULE + ' Defaults to false; when false, a collision is auto-suffixed and the response reports the requested path.' },
        expectedOutputRevision: { type: 'string', description: 'Strong sha256 revision of notePath required when overwrite=true and the note exists.' },
        createdAt: { type: 'string', description: 'Optional ISO timestamp for the note.' },
        source: { type: 'string', description: 'Optional provenance source label.' },
        summary: { type: 'string', description: 'Optional artifact summary.' },
      },
      required: ['artifact'],
    },
  },
  {
    operationName: 'operation_report_create',
    name: 'molbio_operation_report_create',
    description:
      'Create or plan a durable MolBio operation report note with structured artifact provenance and review metadata. Invalid report fields return 422 INVALID_INPUT with a readable reason. Returns the report note, target path, and action. Calls preview by default; pass write:true to write (no receipt is required for a first write). For overwrite=true, pass expectedOutputRevision.',
    inputSchema: {
      type: 'object',
      properties: {
        report: { type: 'object', description: 'Operation report payload. You may also pass report fields at top level.' },
        path: { type: 'string', description: 'Optional vault path to write the report note.' },
        write: { type: 'boolean', description: 'Write the report to the vault. Defaults to false: the call previews.' },
        overwrite: { type: 'boolean', description: AGENT_OVERWRITE_RULE + ' Defaults to false; when false, a collision is auto-suffixed and the response reports the requested path.' },
        expectedOutputRevision: { type: 'string', description: 'Strong sha256 revision of path required when overwrite=true and the report exists.' },
      },
    },
  },
  {
    operationName: 'export_package_materialize',
    name: 'molbio_export_package_materialize',
    description:
      'Preview or write an RO-Crate package. Existing target files are listed in preview warnings before replacement. Public privacy refusals return 422 EXPORT_PRIVACY_REFUSED with error, reason, sourcePath and optional target. A write creates metadata, manifest, and source-copy files in the vault, then returns the plan, verified materialized paths, and pendingCopyEntries: []. Commit with the previewReceipt returned by write:false; it binds the root, source revisions, included private paths, package options, and warnings. includePrivate:true requires its own matching privacy-scoped receipt. A receipt works once and expires 10 minutes after preview.',
    inputSchema: {
      type: 'object',
      properties: {
        root: { description: 'Root research object or note path/title/id.' },
        notes: { type: 'array', items: { type: 'object' }, description: 'Research-object and operation-report note facts.' },
        files: { type: 'array', items: { type: 'object' }, description: 'Artifact file facts.' },
        baseId: { type: 'string', description: 'Optional base path/id for generated crate entity IDs.' },
        datePublished: { type: 'string', description: 'Optional ISO timestamp for crate publication metadata.' },
        metadataPath: { type: 'string', description: 'Optional RO-Crate metadata path.' },
        includePrivate: { type: 'boolean', description: 'Include note/file facts marked private; the vault-wide agent ledger is always excluded.' },
        packageFolder: { type: 'string', description: 'Optional package folder for generated output paths.' },
        write: { type: 'boolean', description: 'Write generated metadata and manifest files. Defaults to false: the call previews and returns a previewReceipt.' },
        ...WRITE_PREVIEW_RECEIPT_PROPERTY,
        overwrite: { type: 'boolean', description: AGENT_OVERWRITE_RULE + ' Defaults to false; when false, collisions are auto-suffixed and returned with their requested paths.' },
        expectedRevisions: { type: 'object', additionalProperties: { type: 'string' }, description: 'Optional path → sha256 revision map required for existing generated files when overwrite=true.' },
        pandocFriendly: { type: 'boolean', description: 'Emit Pandoc/Zotero passthrough sidecars and post-process note copies.' },
        cslLibrary: { type: 'object', description: 'Optional citekey to CSL JSON entry map seeded into references.json.' },
        pandocDefaults: { type: 'object', description: 'Optional overrides merged into generated Pandoc defaults.' },
        noteContents: { type: 'object', description: 'Optional note path to markdown body map for post-processing and citation scanning.' },
      },
      required: ['root', 'notes'],
    },
  },
  {
    operationName: 'ppi_network',
    name: 'molbio_ppi_network',
    description:
      'STRING-DB protein-protein interaction network helper. Pure: no network calls inside the bridge. ' +
      "mode='url' builds the canonical /api/json/network URL for a query; mode='parse' (default when json " +
      'is supplied) converts a pre-fetched STRING JSON payload into a typed PpiNetwork (nodes, edges, ' +
      'score breakdowns, warnings).',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['url', 'parse'], description: "Operation mode. Defaults to 'parse' when json is supplied, otherwise 'url'." },
        query: {
          type: 'object',
          description: 'STRING query: identifier, optional species, requiredScore (0-1000), limit, networkType.',
          properties: {
            identifier: { type: 'string', minLength: 1 },
            species: { type: 'integer', minimum: 1 },
            requiredScore: { type: 'integer', minimum: 0, maximum: 1000 },
            limit: { type: 'integer', minimum: 0 },
            networkType: { type: 'string', enum: ['functional', 'physical'] },
          },
          required: ['identifier'],
        },
        json: { description: "Pre-fetched STRING JSON payload. Required for mode='parse'." },
      },
      required: ['query'],
    },
  },
  {
    operationName: 'go_dag_slice',
    name: 'molbio_go_dag_slice',
    description:
      'Gene Ontology DAG slice helper. Pure: no network calls inside the bridge. ' +
      "Modes: 'terms-url' / 'ancestors-url' build QuickGO REST URLs for a list of GO IDs; " +
      "'parse-terms' parses a /terms response into typed GoTerm[]; 'parse-ancestors' parses a " +
      '/terms/{ids}/ancestors response into a map of id → ancestor list.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['terms-url', 'ancestors-url', 'parse-terms', 'parse-ancestors'], description: 'Operation mode.' },
        ids: { type: 'array', items: { type: 'string', pattern: '^(?:[Gg][Oo]:)?[0-9]{7}$' }, description: "GO term IDs (e.g. ['GO:0006468']). Required for URL modes." },
        json: { description: 'Pre-fetched QuickGO JSON payload. Required for parse modes.' },
      },
      required: ['mode'],
    },
  },
  {
    operationName: 'taxonomy_tree',
    name: 'molbio_taxonomy_tree',
    description:
      'NCBI taxonomy tree helper. Pure: no network calls inside the bridge. ' +
      "Modes: 'esearch-url' / 'efetch-url' build E-utility URLs; 'parse-esearch' returns tax ids " +
      "from an esearch XML payload; 'parse-efetch' returns TaxonRecord[] from an efetch XML payload; " +
      "'build-tree' assembles records into a TaxonomyTree, optionally compacted.",
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['esearch-url', 'efetch-url', 'parse-esearch', 'parse-efetch', 'build-tree'],
          description: 'Operation mode.',
        },
        name: { type: 'string', description: "Organism name. Required for mode='esearch-url'." },
        ids: { type: 'array', items: { type: 'integer', minimum: 1 }, description: "Positive integer Tax IDs. Required for mode='efetch-url'." },
        xml: { type: 'string', description: 'Pre-fetched E-utility XML. Required for parse modes.' },
        records: { type: 'array', items: { type: 'object' }, description: "TaxonRecord[]. Required for mode='build-tree'." },
        compact: { type: 'boolean', description: "Collapse linear chains in build-tree mode. Defaults to false." },
        compactOptions: { type: 'object', description: 'Optional compaction options (preserveInputTaxa, preserveRoot, preserveRanks).' },
      },
      required: ['mode'],
    },
  },
  {
    operationName: 'construct_deps_graph',
    name: 'molbio_construct_deps_graph',
    description:
      'Build a typed construct dependency DAG rooted at a target note. Pure (no network, no vault writes). ' +
      'Walks backwards through parent plasmids, cloning operation reports, primers, parts, and external sources ' +
      'with cycle detection and a configurable depth cap.',
    inputSchema: {
      type: 'object',
      properties: {
        targetPath: { type: 'string', description: 'Vault path of the construct note to root the graph at.' },
        notes: { type: 'array', items: { type: 'object' }, description: 'ConstructDepNote facts (path, title, kind, parents, primersUsed, operationKind, operationInputs, operationOutput, sources).' },
        maxDepth: { type: 'number', description: 'Maximum BFS depth (clamped to 0..100). Defaults to 10.' },
      },
      required: ['targetPath', 'notes'],
    },
  },
  {
    operationName: 'similarity_graph',
    name: 'molbio_similarity_graph',
    description:
      'Build a k-mer Jaccard similarity graph for a list of DNA or protein sequences. Pure (no network). ' +
      'Returns nodes (one per input), edges where Jaccard >= threshold, and validation warnings. ' +
      'Defaults: k=6 for DNA, k=4 for protein; threshold is unitless 0..1.',
    inputSchema: {
      type: 'object',
      properties: {
        sequences: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              name: { type: 'string' },
              sequence: { type: 'string' },
            },
            required: ['id', 'name', 'sequence'],
          },
          description: 'Sequences to compare. Each entry contributes one node.',
        },
        type: { type: 'string', enum: ['dna', 'protein'], description: 'Alphabet hint.' },
        threshold: { type: 'number', description: 'Minimum Jaccard similarity to emit an edge (0..1).' },
        kmerSize: { type: 'number', description: 'Override k-mer size. Default: 6 for DNA, 4 for protein. Clamped to 2..12.' },
      },
      required: ['sequences', 'type', 'threshold'],
    },
  },
  {
    operationName: 'codon_cluster_build',
    name: 'molbio_codon_cluster_build',
    description:
      'Cluster a set of coding sequences by codon-bias cosine distance using UPGMA. Pure (no network). ' +
      'Returns a dendrogram (root + nested children), pairwise distance matrix, per-sequence codon frequency vectors, and warnings. ' +
      'Stop codons and ambiguous codons are excluded; pseudocount stabilises near-zero vectors.',
    inputSchema: {
      type: 'object',
      properties: {
        sequences: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              name: { type: 'string' },
              cds: { type: 'string' },
            },
            required: ['id', 'name', 'cds'],
          },
          description: 'Coding sequences to cluster. Each entry contributes one leaf in the dendrogram.',
        },
        pseudocount: {
          type: 'number',
          description: 'Per-codon pseudocount applied before cosine similarity. Defaults to 0.001. Must be >= 0.',
        },
      },
      required: ['sequences'],
    },
  },
  {
    operationName: 'restriction_heatmap_build',
    name: 'molbio_restriction_heatmap_build',
    description:
      'Build a restriction-enzyme x plasmid cut-count heatmap for a set of plasmids. Pure (no network). ' +
      'Returns the count matrix, resolved enzyme/plasmid lists, summary statistics (max counts, unique cutters), and warnings. ' +
      'Unknown enzyme names are skipped with a warning; plasmids without sequences are dropped.',
    inputSchema: {
      type: 'object',
      properties: {
        plasmids: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              sequence: { type: 'string' },
              circular: { type: 'boolean' },
            },
            required: ['name', 'sequence'],
          },
          description: 'Plasmids to scan. circular defaults to true when omitted.',
        },
        enzymes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Restriction enzyme names. Matched case-insensitively against the bundled enzyme catalog.',
        },
      },
      required: ['plasmids', 'enzymes'],
    },
  },
  {
    operationName: 'provenance_timeline_build',
    name: 'molbio_provenance_timeline_build',
    description:
      'Build a temporal provenance DAG from a list of ProvenanceEvent records, optionally filtered to a target note path. ' +
      'Pure (no network, no vault writes). Returns lane-assigned nodes, kind histogram, and warnings (orphan parentChecksums, ' +
      'malformed timestamps, etc.).',
    inputSchema: {
      type: 'object',
      properties: {
        events: {
          type: 'array',
          items: { type: 'object' },
          description: 'ProvenanceEvent records (id, timestamp, kind, notePath, optional checksum/parentChecksum/actor/summary/artifacts/dateOnly/source).',
        },
        targetPath: {
          type: 'string',
          description: 'Optional vault path of the target note. When set, the result is restricted to ancestors and descendants of events on that path.',
        },
      },
      required: ['events'],
    },
  },
  {
    operationName: 'feature_inventory_build',
    name: 'molbio_feature_inventory_build',
    description:
      'Build a flat queryable feature inventory across plasmid notes. Pure (no network, no vault writes). ' +
      'Returns one entry per feature (plasmidPath, plasmidName, featureIndex, name, type, start, end, strand, length, color, label) ' +
      'plus aggregate counts (countsByPlasmid, countsByType, countsByName) and warnings ' +
      '(plasmids with no annotated features, malformed entries, etc.).',
    inputSchema: {
      type: 'object',
      properties: {
        plasmids: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Vault-relative plasmid note path.' },
              plasmid: {
                type: 'object',
                description: 'Parsed plasmid block (name, length, optional features array).',
                properties: {
                  name: { type: 'string' },
                  length: { type: 'number' },
                  features: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        name: { type: 'string' },
                        type: { type: 'string' },
                        start: { type: 'number' },
                        end: { type: 'number' },
                        strand: { type: 'number', enum: [-1, 0, 1] },
                        color: { type: 'string' },
                        label: { type: 'string' },
                      },
                      required: ['start', 'end'],
                    },
                  },
                },
                required: ['name', 'length'],
              },
            },
            required: ['path', 'plasmid'],
          },
          description: 'Plasmid notes to scan. Each entry contributes zero or more inventory rows.',
        },
      },
      required: ['plasmids'],
    },
  },
  {
    operationName: 'notebook_connections_build',
    name: 'molbio_notebook_connections_build',
    description:
      'Build a unified connections graph for a target construct, combining lineage, construct deps, ' +
      'notebook relationships, similarity, and provenance into one view with per-lens slices. ' +
      'Pure (no network, no vault writes). Each input sub-graph is optional; populated lenses contribute ' +
      'deduplicated nodes (path-keyed) and faithfully-preserved edges, with BFS depth computed from the target.',
    inputSchema: {
      type: 'object',
      properties: {
        targetPath: {
          type: 'string',
          description: 'Vault path of the construct note that anchors the connections neighborhood.',
        },
        notebookGraph: {
          type: 'object',
          description: 'Optional pre-built NotebookGraph (notes, relations, warnings).',
        },
        lineageNotes: {
          type: 'array',
          items: { type: 'object' },
          description: 'Optional pre-built LineageCanvasNote[] (plasmid genealogy facts).',
        },
        constructDeps: {
          type: 'object',
          description: 'Optional pre-built ConstructDepGraph rooted at targetPath.',
        },
        similarity: {
          type: 'object',
          description: 'Optional pre-built SimilarityGraph (sequence-level Jaccard).',
        },
        provenance: {
          type: 'object',
          description: 'Optional pre-built ProvenanceTimeline.',
        },
        maxDepth: {
          type: 'number',
          description: 'Maximum BFS depth across the combined edge set. Defaults to 3.',
        },
      },
      required: ['targetPath'],
    },
  },
  {
    operationName: 'connections_center_build',
    name: 'molbio_connections_center_build',
    description:
      'Vault-backed companion to molbio_notebook_connections_build. Takes only a targetPath; runs all four ' +
      'collectors against the live vault (notebook graph, lineage, construct deps, provenance) and feeds the ' +
      'result through the same builder. Returns a deduplicated NotebookConnectionsView with per-lens slices ' +
      'and BFS depth from the target. Use this when you only have a target path; use molbio_notebook_connections_build ' +
      'when you want pure-function semantics with caller-supplied sub-graphs.',
    inputSchema: {
      type: 'object',
      properties: {
        targetPath: {
          type: 'string',
          description: 'Vault path of the construct note that anchors the connections neighborhood.',
        },
        maxDepth: {
          type: 'number',
          description: 'Maximum BFS depth across the combined edge set. Defaults to 3.',
        },
        includeSimilarity: {
          type: 'boolean',
          description:
            'Whether to thread the structural-similarity slice into the Similarity lens. '
            + 'Defaults to true so MCP/HTTP responses match '
            + 'the Connections Center modal output. Set to false as a latency escape hatch.',
        },
      },
      required: ['targetPath'],
    },
  },
  {
    operationName: 'graph_neighbors',
    name: 'molbio_graph_neighbors',
    description:
      'Return the local neighborhood around a vault note as JSON nodes + edges + a citations array. Each ' +
      'citation carries the source file and frontmatter key that produced the edge, so an LLM can ground ' +
      'answers in concrete vault references. Built on connections_center_build with depth filtering.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Vault path of the focal note.' },
        depth: { type: 'number', description: 'Max BFS hops from the focal note. Defaults to 2.' },
        includeSimilarity: {
          type: 'boolean',
          description:
            'Whether to thread the structural-similarity slice into the Similarity lens. '
            + 'Defaults to true. Set to false as a latency escape hatch.',
        },
      },
      required: ['path'],
    },
  },
  {
    operationName: 'shortest_path',
    name: 'molbio_shortest_path',
    description:
      'Unweighted BFS over the unified MolBio connections graph. Returns the shortest path between two ' +
      'vault notes plus the chained edges (with their evidence). Useful for "how is X linked to Y?" queries.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Vault path of the start note.' },
        to: { type: 'string', description: 'Vault path of the end note.' },
        includeSimilarity: {
          type: 'boolean',
          description:
            'Whether to thread the structural-similarity slice into the unified graph. '
            + 'Defaults to true. Set to false to restrict to structural edges only.',
        },
      },
      required: ['from', 'to'],
    },
  },
  {
    operationName: 'context_pack',
    name: 'molbio_context_pack',
    description:
      'Build a consolidated context pack for a vault note: depth-N neighbors, frontmatter projection, every ' +
      'evidence citation, and inventory linkages. Designed for agents that want to ground LLM answers in ' +
      'concrete vault data without re-querying the bridge. Private focal notes are refused; private neighbors are omitted and counted.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Vault path of the focal note.' },
        depth: { type: 'number', description: 'BFS depth for neighbor inclusion. Defaults to 2.' },
        includeSimilarity: {
          type: 'boolean',
          description:
            'Whether to thread the structural-similarity slice into the neighbors graph. '
            + 'Defaults to true. Set to false as a latency escape hatch.',
        },
      },
      required: ['path'],
    },
  },
  {
    operationName: 'find_conflicts',
    name: 'molbio_find_conflicts',
    description:
      'Vault-wide conflict scan. Detects: (a) parent references in molbio-parent-notes that do ' +
      'not resolve to a vault file, (b) inventory-stocks ids on plasmid notes that reference missing ' +
      'inventory, (c) primer notes whose sequence does not bind on the linked plasmid (forward or reverse complement), ' +
      "(d) features whose start/end falls outside the plasmid's declared length (surfaces stale features after sequence edits). " +
      'JSON-only output for agent triage.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    operationName: 'inventory_index_build',
    name: 'molbio_inventory_index_build',
    description:
      'Build a queryable inventory index from molbio-kind: inventory note candidates. Pure (no network, no vault writes). ' +
      'Returns parsed InventoryItem[] (id, name, kind, status, location, concentration/amount/expiry, derivativeOf, plasmidPath, tags) ' +
      'plus countsByKind, countsByStatus, needsRestock (low/depleted), expired (past today), and warnings.',
    inputSchema: {
      type: 'object',
      properties: {
        candidates: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Vault-relative inventory note path.' },
              frontmatter: {
                type: 'object',
                description: 'Parsed frontmatter (loose typing — id/name/kind/status/location/etc).',
              },
            },
            required: ['path'],
          },
          description: 'Inventory note candidates filtered to molbio-kind: inventory.',
        },
        now: {
          type: 'number',
          description: 'Optional reference epoch (ms) used to determine expiry. Defaults to Date.now().',
        },
      },
      required: ['candidates'],
    },
  },
  {
    operationName: 'inventory_item_register',
    name: 'molbio_inventory_item_register',
    description:
      'Build the markdown body for a new inventory item note (does NOT write to the vault — caller writes via Obsidian APIs). ' +
      'Checks current vault barcode and well claims. Returns the parsed InventoryItem, suggested vault path, validation result ' +
      '(errors / warnings), and markdown. Save through inventory_bulk_import to check claims again at commit.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Stable identifier (typically the basename without .md).' },
        name: { type: 'string', description: 'Human-readable display name.' },
        kind: {
          type: 'string',
          enum: [
            'tube',
            'strain',
            'oligo',
            'plasmid-stock',
            'cell-line',
            'antibody',
            'chemical',
            'enzyme',
            'kit',
            'other',
          ],
          description: 'Inventory item kind. Defaults to other.',
        },
        status: {
          type: 'string',
          enum: ['in-stock', 'low', 'depleted', 'archived', 'lost', 'needs-review'],
          description: 'Inventory status. Defaults to in-stock.',
        },
        location: { type: 'object', description: 'Structured location (freezer/shelf/box/well/notes); every supplied value must be text.' },
        concentration: { type: 'string', description: 'e.g., "100 ng/uL".' },
        sequence: { type: 'string', description: 'Oligo or stored material sequence.' },
        barcode: { type: 'string', description: 'Barcode printed on this tube; checked against current stock.' },
        amount: { type: 'string', description: 'Volume or amount remaining.' },
        expiry: { type: 'string', description: 'Expiry date (YYYY-MM-DD).' },
        vendor: { type: 'string', description: 'Supplier or vendor name.' },
        catalog: { type: 'string', description: 'Vendor catalog or SKU number.' },
        lot: { type: 'string', description: 'Manufacturer or in-house lot number.' },
        owner: { type: 'string', description: 'Responsible person or custodian.' },
        biosafety: { type: 'string', description: 'Biosafety level or hazard classification.' },
        storageTemp: { type: 'string', description: 'Storage temperature (e.g., "-80°C").' },
        receivedAt: { type: 'string', description: 'Date received (YYYY-MM-DD).' },
        openedAt: { type: 'string', description: 'Date opened (YYYY-MM-DD).' },
        freezeThawCount: { type: 'integer', minimum: 0, description: 'Recorded freeze-thaw cycle count.' },
        initialAmount: { type: 'string', description: 'Baseline initial amount for low-stock policy checks.' },
        reorderThresholdAmount: { type: 'string', description: 'Absolute amount threshold for low-stock status.' },
        reorderThresholdPercent: { type: 'number', minimum: 0, maximum: 1, description: 'Fraction (0..1) of initialAmount for low-stock threshold.' },
        reorderTargetAmount: { type: 'string', description: 'Target restock amount.' },
        notes: { type: 'string', description: 'Free-form notes / source / lot / supplier.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Tags for search.' },
        plasmidPath: { type: 'string', description: 'Vault path of the linked plasmid (kind plasmid-stock only).' },
        derivativeOf: { type: 'string', description: 'Parent item id or path.' },
        customProperties: {
          type: 'object',
          additionalProperties: INVENTORY_CUSTOM_PROPERTY_VALUE_SCHEMA,
          description: 'Optional user-defined frontmatter properties (string, number, boolean, or string list). Reserved, managed, prototype, and privacy keys are rejected.',
        },
        path: { type: 'string', description: 'Optional vault path; defaults to Inventory/{id}.md, with a stable digest suffix when the id requires filename sanitization.' },
        createdAt: { type: 'integer', minimum: 0, description: 'Optional non-negative createdAt epoch ms; defaults to now.' },
      },
      required: ['id', 'name'],
    },
  },
  {
    operationName: 'inventory_item_update',
    name: 'molbio_inventory_item_update',
    description:
      'Build a preservation-aware update for an existing inventory source note. Requires complete source markdown and a ' +
      'strong expectedRevision, then edits only managed fields while preserving unknown frontmatter/comments/body. ' +
      'Checks current vault barcode and well claims; save through inventory_bulk_import to check again at commit. Use inventory_item_register for a new draft. ' +
      'createdAt is always preserved.',
    inputSchema: {
      type: 'object',
      properties: {
        existing: { type: 'object', description: 'Existing parsed InventoryItem.' },
        patch: { type: 'object', description: 'Partial InventoryItem patch (any fields, plus optional customProperties); text location fields, null clears a field and location:null clears the location.' },
        customProperties: {
          type: 'object',
          additionalProperties: INVENTORY_CUSTOM_PROPERTY_PATCH_VALUE_SCHEMA,
          description: 'Optional custom frontmatter property updates (set a key to null to remove it). Reserved, managed, prototype, and privacy keys are rejected.',
        },
        now: { type: 'integer', minimum: 0, description: 'Optional override epoch (ms) for updatedAt. Defaults to Date.now().' },
        source: { type: 'string', description: 'Required complete current markdown source; unknown frontmatter/comments/body are preserved.' },
        expectedRevision: { type: 'string', description: 'Required strong sha256 revision for the complete source note.' },
      },
      required: ['existing', 'patch', 'source', 'expectedRevision'],
    },
  },
  {
    operationName: 'inventory_item_lookup',
    name: 'molbio_inventory_item_lookup',
    description:
      'Filter a list of InventoryItem records by id, name (case-insensitive substring), kind, status, location substring, or tag. ' +
      'Pure (no network, no vault writes). Returns the matched subset and matchCount.',
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: { type: 'object' },
          description: 'Inventory items previously produced by inventory_index_build.',
        },
        query: {
          type: 'object',
          description: 'Lookup query (id / nameContains / kind / locationContains / tag / status).',
        },
      },
      required: ['items', 'query'],
    },
  },
  {
    operationName: 'inventory_plasmid_links_build',
    name: 'molbio_inventory_plasmid_links_build',
    description:
      'Group inventory items by plasmidPath to surface which plasmid notes have which physical stocks. ' +
      'Pure (no network, no vault writes). Returns PlasmidStockLink[] (one per linked plasmid path) plus ' +
      'linkCount and stockCount aggregates. Items without plasmidPath are skipped.',
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: { type: 'object' },
          description: 'Inventory items previously produced by inventory_index_build.',
        },
      },
      required: ['items'],
    },
  },
  {
    operationName: 'inventory_drift_report_build',
    name: 'molbio_inventory_drift_report_build',
    description:
      'Build a three-way drift report between inventory items and plasmid notes. Pure (no network, no vault writes). ' +
      'Returns brokenPlasmidLinks (items pointing at unknown plasmid paths), orphanedPlasmidStocks (kind=plasmid-stock ' +
      'items missing plasmidPath), unmatchedFrontmatterStocks (plasmid notes whose inventory-stocks frontmatter ' +
      'references unknown item ids), and missingReverseLinks (valid forward links absent from the target backlink list), ' +
      'plus per-bucket counts.',
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: { type: 'object' },
          description: 'Inventory items previously produced by inventory_index_build.',
        },
        plasmidNotes: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Vault-relative plasmid note path.' },
              frontmatter: {
                type: 'object',
                description: 'Parsed frontmatter (loose typing — engine reads inventory-stocks / inventoryStocks / inventory_stocks).',
              },
            },
            required: ['path'],
          },
          description: 'Plasmid note candidates (path + parsed frontmatter).',
        },
      },
      required: ['items', 'plasmidNotes'],
    },
  },
  {
    operationName: 'inventory_bulk_import',
    name: 'molbio_inventory_bulk_import',
    description:
      'Preview or import CSV/TSV inventory rows. A commit creates or updates one InventoryItem note per accepted row and returns BulkImportReport (total, created[], skipped[], errors[], dryRun, commitStatus, and recoveryManifest when rollback runs; inspect commitStatus and recoveryManifest before retrying an atomic import). Commit only with previewReceipt from dryRun:true; the receipt binds exact input, options, generated time, and inventory source revisions. It works once and expires 10 minutes after preview.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'CSV or TSV text. Header row required.' },
        mapping: {
          type: 'object',
          description:
            'Optional explicit column mapping (header names) overriding auto-detection. Keys: kind, name, id, status, amount, unit, concentration, sequence, freezer, shelf, box, well, locationNotes, expiry, notes, tags, links, vendor, catalog, lot, barcode, receivedAt, openedAt, owner, biosafety, storageTemp, freezeThawCount, plasmidPath, derivativeOf, initialAmount, reorderThresholdAmount, reorderThresholdPercent, reorderTargetAmount.',
        },
        customColumns: {
          type: 'array',
          maxItems: 100,
          items: INVENTORY_CUSTOM_IMPORT_COLUMN_SCHEMA,
          description: 'Optional spreadsheet columns mapped to custom frontmatter properties. Explicit type defaults to text. Bound to the preview receipt.',
        },
        savedMappingId: {
          type: 'string',
          minLength: 1,
          description: 'Optional saved import mapping preset ID from plugin settings; applied as defaults before explicit mapping and customColumns overrides.',
        },
        dryRun: { type: 'boolean', description: 'Preview without writing. Defaults to false.' },
        overwrite: { type: 'boolean', description: 'Update only the inventory note for the same stock id, keeping its prose; otherwise save beside it. Defaults to false (collisions skipped).' },
        folder: { type: 'string', description: 'Folder for new inventory notes. Defaults to "Inventory".' },
        now: { type: 'integer', minimum: 0, description: 'Optional reference epoch (ms) for createdAt. Defaults to Date.now().' },
        csvLoadedAt: { type: 'integer', minimum: 0, description: 'Epoch-ms timestamp captured when the CSV was loaded; used to detect external edits before overwrite.' },
        onConflict: { type: 'string', enum: ['skip', 'overwrite', 'merge'], description: 'Policy when an existing target changed after csvLoadedAt: skip (default), overwrite, or merge. merge behaves the same as skip.' },
        clearFieldsByRow: { type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } }, description: 'Explicit clears for blank mapped cells, keyed by CSV row number starting at 2; pass the transaction draft value for a single-row save. Bound to the preview receipt.' },
        transactionsByRow: { type: 'object', additionalProperties: { type: 'object' }, description: 'Transaction drafts keyed by CSV row number starting at 2; pass the transaction builder value unchanged in preview and commit to save its exact kind, actor and time in lot history.' },
        expectedRevisions: { type: 'object', additionalProperties: { type: 'string' }, description: 'Optional path → sha256 revision map required when overwrite=true targets existing inventory notes.' },
        expectedRevision: { type: 'string', description: 'Optional strong sha256 revision applied to an existing target when no path-specific revision is supplied.' },
        approvedInputSha256: { type: 'string', description: 'Strong SHA-256 revision returned by dry-run; commit is refused if input bytes differ.' },
        ...INVENTORY_IMPORT_PREVIEW_RECEIPT_PROPERTY,
        commitMode: { type: 'string', enum: ['atomic', 'best-effort'], description: 'Atomic requires every row and conflict to pass preflight checks, then commits the batch and attempts rollback on failure (returning commitStatus "rolled-back" or "partially-rolled-back" if recovery cannot safely undo a newly created or externally modified file); inspect commitStatus and recoveryManifest before retrying. Best-effort commits each valid row independently.' },
      },
      required: ['text'],
    },
  },
  {
    operationName: 'inventory_bulk_import_dry_run',
    name: 'molbio_inventory_bulk_import_dry_run',
    description:
      'Preview a CSV/TSV inventory import without writing. Returns the same BulkImportReport as ' +
      'inventory_bulk_import (total/created/skipped/errors/dryRun) but never touches the vault.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'CSV or TSV text. Header row required.' },
        mapping: {
          type: 'object',
          description:
            'Optional explicit column mapping (header names) overriding auto-detection. Keys: kind, name, id, status, amount, unit, concentration, sequence, freezer, shelf, box, well, locationNotes, expiry, notes, tags, links, vendor, catalog, lot, barcode, receivedAt, openedAt, owner, biosafety, storageTemp, freezeThawCount, plasmidPath, derivativeOf, initialAmount, reorderThresholdAmount, reorderThresholdPercent, reorderTargetAmount.',
        },
        customColumns: {
          type: 'array',
          maxItems: 100,
          items: INVENTORY_CUSTOM_IMPORT_COLUMN_SCHEMA,
          description: 'Optional spreadsheet columns mapped to custom frontmatter properties. Explicit type defaults to text.',
        },
        savedMappingId: {
          type: 'string',
          minLength: 1,
          description: 'Optional saved import mapping preset ID from plugin settings; applied as defaults before explicit mapping and customColumns overrides.',
        },
        folder: { type: 'string', description: 'Folder used for the preview path. Defaults to "Inventory".' },
        now: { type: 'integer', minimum: 0, description: 'Optional reference epoch (ms) for createdAt. Defaults to Date.now().' },
      },
      required: ['text'],
    },
  },
  {
    operationName: 'schema_registry_list',
    name: 'molbio_schema_registry_list',
    description: 'List the versioned MolBio metadata schema registry used for Obsidian Properties/Bases, graph extraction, ELN records, and agent repair suggestions.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    operationName: 'schema_projection_build',
    name: 'molbio_schema_projection_build',
    description: 'Build canonical MolBio schema/Bases projection fields for a note frontmatter object. Pure and read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        frontmatter: { type: 'object' },
        profile: { type: 'string', enum: ['minimal', 'bases', 'eln', 'agent'] },
      },
      required: ['frontmatter'],
    },
  },
  {
    operationName: 'schema_repair_report',
    name: 'molbio_schema_repair_report',
    description: 'Inspect note frontmatter against the MolBio schema registry and return missing fields, alias canonicalization suggestions, stale schema versions, and deterministic patches.',
    inputSchema: { type: 'object', properties: { notes: { type: 'array', items: { type: 'object' } } }, required: ['notes'] },
  },
  {
    operationName: 'audit_event_build',
    name: 'molbio_audit_event_build',
    description: 'Build an append-only MolBio audit ledger JSONL event with actor/client/tool envelope, input/output IDs, hashes, and provenance-timeline projection.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string' },
        timestamp: { type: 'string' },
        targetPath: { type: 'string' },
        actor: { type: 'object' },
        summary: { type: 'string' },
        inputIds: { type: 'array', items: { type: 'string' } },
        outputIds: { type: 'array', items: { type: 'string' } },
        artifacts: { type: 'array', items: { type: 'string' } },
        parameters: { type: 'object' },
        before: { type: 'object' },
        after: { type: 'object' },
        requestId: { type: 'string' },
        approvalState: { type: 'string', enum: ['not-required', 'proposed', 'approved', 'rejected', 'applied'] },
      },
      required: ['action'],
    },
  },
  {
    operationName: 'audit_ledger_append_plan',
    name: 'molbio_audit_ledger_append_plan',
    description: 'Append-plan a MolBio audit event onto JSONL ledger text, adding ledgerSequence and previousEventHash for tamper-evident local audit chains.',
    inputSchema: {
      type: 'object',
      properties: {
        ledgerText: { type: 'string', description: 'Existing audit JSONL text. Empty string starts a new ledger.' },
        event: { type: 'object', description: 'Audit event input accepted by audit_event_build.' },
        strict: { type: 'boolean', description: 'Has no effect: append is always rejected when the existing ledger has parse or hash warnings.' },
      },
      required: ['event'],
    },
  },
  {
    operationName: 'inventory_transaction_build',
    name: 'molbio_inventory_transaction_build',
    description: 'Draft an inventory transaction and return the updated item plus transaction-note markdown after checking current vault barcode and well claims. Read the source stock first and supply expectedRevision. Save through inventory_bulk_import with the returned expectedRevisions, clearFieldsByRow and transactionsByRow to refuse stale drafts, preserve explicit clears and record the exact lot history at commit.',
    inputSchema: {
      type: 'object',
      properties: {
        item: { type: 'object' },
        expectedRevision: { type: 'string', description: 'Full-note revision from reading the source stock; stale or missing revisions refuse. Pass returned expectedRevisions unchanged when saving through inventory_bulk_import.' },
        transaction: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: ['created', 'restocked', 'adjusted', 'reconciled', 'merged', 'freeze-cycle', 'transferred', 'moved', 'reserved', 'released', 'aliquoted', 'used', 'depleted', 'disposed', 'thawed', 'status-change', 'note'] },
            timestamp: { type: 'string' },
            actor: { type: 'string' },
            amountDelta: { type: 'string' },
            remainingAmount: { type: 'string' },
            fromLocation: { type: 'object' },
            toLocation: { type: 'object' },
            status: { type: 'string', enum: ['in-stock', 'low', 'depleted', 'archived', 'lost', 'needs-review'] },
            sourceItemIds: { type: 'array', items: { type: 'string' } },
            sourcePaths: { type: 'array', items: { type: 'string' } },
            outputItemId: { type: 'string' },
            outputPath: { type: 'string' },
            reason: { type: 'string' },
            note: { type: 'string' },
            protocolRun: { type: 'string' },
            lot: { type: 'string' },
            barcode: { type: 'string' },
          },
          required: ['kind'],
        },
        now: { type: 'string' },
      },
      required: ['item', 'transaction', 'expectedRevision'],
    },
  },
  {
    operationName: 'protocol_run_record_build',
    name: 'molbio_protocol_run_record_build',
    description: 'Build version-pinned protocol and optional protocol-run notebook records with protocol hash, materials, inputs, outputs, parameters, observations, and result sections.',
    inputSchema: {
      type: 'object',
      properties: {
        protocol: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            title: { type: 'string' },
            version: { type: 'string' },
            body: { type: 'string' },
            source: { type: 'string' },
            authors: { type: 'array', items: { type: 'string' } },
            materials: { type: 'array', items: { type: 'string' } },
            parameters: { type: 'object' },
            createdAt: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } },
          },
          required: ['id', 'title', 'version', 'body'],
        },
        run: {
          type: 'object',
          properties: {
            runId: { type: 'string' },
            title: { type: 'string' },
            status: { type: 'string', enum: ['planned', 'running', 'complete', 'failed', 'review'] },
            date: { type: 'string' },
            actor: { type: 'string' },
            materials: { type: 'array', items: { type: 'string' } },
            inputs: { type: 'array', items: { type: 'string' } },
            outputs: { type: 'array', items: { type: 'string' } },
            parameters: { type: 'object' },
            observations: { type: 'string' },
            result: { type: 'string' },
            deviations: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } },
          },
        },
      },
      required: ['protocol'],
    },
  },
  {
    operationName: 'notebook_cell_build',
    name: 'molbio_notebook_cell_build',
    description: 'Build a typed MolBio notebook cell: markdown, plasmid, sequence, operation, table, warning, or code, or an ELN record cell: sample, material, inventory-transaction, protocol-step, citation, artifact, verification, dataset, or result.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['markdown', 'plasmid', 'sequence', 'operation', 'table', 'warning', 'code', 'sample', 'material', 'inventory-transaction', 'protocol-step', 'citation', 'artifact', 'verification', 'dataset', 'result'],
        },
        title: { type: 'string' },
        payload: { description: 'String body or JSON payload for the cell.' },
        language: { type: 'string' },
        metadata: { type: 'object' },
      },
      required: ['kind', 'payload'],
    },
  },
  {
    operationName: 'notebook_export_profile_plan',
    name: 'molbio_notebook_export_profile_plan',
    description: 'Build explicit RO-Crate/.eln/ISA/BioCompute export profile artifacts from an existing notebook export plan.',
    inputSchema: {
      type: 'object',
      properties: {
        plan: { type: 'object', description: 'NotebookExportPlan returned by build-notebook-export-plan.' },
        profiles: { type: 'array', items: { type: 'string', enum: ['ro-crate', 'eln', 'isa-json', 'isa-tab', 'biocompute'] } },
        packageFolder: { type: 'string' },
        generatedAt: { type: 'string' },
        biocomputeRuns: { type: 'array', items: { type: 'object' } },
      },
      required: ['plan'],
    },
  },
  {
    operationName: 'eln_connector_dry_run',
    name: 'molbio_eln_connector_dry_run',
    description: 'Build a dry-run plan for handing MolBio objects/export profiles to eLabFTW, openBIS, protocols.io, Notion, or RSpace. No network calls.',
    inputSchema: {
      type: 'object',
      properties: {
        provider: { type: 'string', enum: ['elabftw', 'openbis', 'protocols.io', 'notion', 'rspace'] },
        mode: { type: 'string', enum: ['export', 'import', 'sync'] },
        objects: { type: 'array', items: { type: 'object' } },
        exportProfilePlan: { type: 'object' },
        remoteBaseUrl: { type: 'string' },
        actor: { type: 'string' },
        requestedAt: { type: 'string' },
      },
      required: ['provider'],
    },
  },
  {
    operationName: 'graph_repair_plan',
    name: 'molbio_graph_repair_plan',
    description: 'Build a reviewable graph/schema repair plan from schema repair issues, missing graph links, and non-canonical relation keys.',
    inputSchema: {
      type: 'object',
      properties: {
        notes: { type: 'array', items: { type: 'object' } },
        schemaReport: { type: 'object' },
        missingLinks: { type: 'array', items: { type: 'object' } },
        relationDrifts: { type: 'array', items: { type: 'object' } },
      },
    },
  },
  {
    operationName: 'excalidraw_emit_plasmid',
    name: 'molbio_excalidraw_emit_plasmid',
    description:
      'Emit an Excalidraw scene for a plasmid construct as either an Obsidian-Excalidraw .excalidraw.md ' +
      'note (default; participates in graph view + search) or a vanilla .excalidraw JSON file. Caller ' +
      'supplies the parsed plasmid (name/length/topology/features); the engine renders the backbone + ' +
      'each feature with biology-aware colouring. Returns the written path, action, and scene size. ' +
      'There is no separate preview receipt; pass expectedOutputRevision when overwriting an existing file.',
    inputSchema: {
      type: 'object',
      properties: {
        plasmid: {
          type: 'object',
          description: "Parsed plasmid: { name, length, topology?: 'circular'|'linear', features?: [{name, type, start, end, strand?}] }.",
          properties: {
            name: { type: 'string' },
            length: { type: 'number' },
            topology: { type: 'string', enum: ['circular', 'linear'] },
            features: { type: 'array', items: { type: 'object' } },
          },
          required: ['name', 'length'],
        },
        output: {
          type: 'string',
          enum: ['obsidian', 'raw'],
          description: "'obsidian' (default) writes a .excalidraw.md note; 'raw' writes a vanilla .excalidraw JSON file.",
        },
        outputPath: { type: 'string', description: "Optional explicit vault path. Defaults to '<safe-name>.excalidraw.md' (or .excalidraw)." },
        folder: { type: 'string', description: 'Optional folder for the default-path emission (ignored when outputPath is set).' },
        write: { type: 'boolean', description: 'Write the scene to the vault. Defaults to false: the call previews and returns action="preview".' },
        overwrite: { type: 'boolean', description: AGENT_OVERWRITE_RULE + " Defaults to false; collisions auto-suffix and return action='renamed' with the requested path. Set true for action='overwritten'." },
        expectedOutputRevision: { type: 'string', description: 'Strong sha256 revision of outputPath required when overwrite=true and the scene exists.' },
      },
      required: ['plasmid'],
    },
  },
  {
    operationName: 'excalidraw_emit_graph',
    name: 'molbio_excalidraw_emit_graph',
    description:
      'Emit a node-link graph as an Excalidraw scene. Pure layout (circular layout when nodes lack x/y; ' +
      'honours explicit coordinates when present). Edges become bound arrows with optional labels. Use ' +
      'this for agent-built ad-hoc scenes where the four shape-specific emitters do not fit. Returns the ' +
      'written path, action, and scene size. There is no separate preview receipt; pass expectedOutputRevision when overwriting an existing file.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Optional title rendered above the graph.' },
        nodes: {
          type: 'array',
          items: { type: 'object', properties: { id: { type: 'string' }, label: { type: 'string' } }, required: ['id'] },
          description: 'Graph nodes: [{ id, label?, kind?, x?, y? }].',
        },
        edges: {
          type: 'array',
          items: { type: 'object', properties: { source: { type: 'string' }, target: { type: 'string' } }, required: ['source', 'target'] },
          description: 'Graph edges: [{ source, target, label?, weight? }]. Defaults to [].',
        },
        output: { type: 'string', enum: ['obsidian', 'raw'], description: "Output format: 'obsidian' (default, .excalidraw.md) or 'raw' (.excalidraw JSON)." },
        outputPath: { type: 'string', description: "Optional vault path for the emitted scene. Defaults to '<title>.excalidraw.md' (or 'graph.excalidraw.md' when no title), or '.excalidraw' when output is 'raw'." },
        folder: { type: 'string', description: 'Optional folder for the default-path emission (ignored when outputPath is set).' },
        write: { type: 'boolean', description: 'Write the scene to the vault. Defaults to false: the call previews and returns action="preview".' },
        overwrite: { type: 'boolean', description: AGENT_OVERWRITE_RULE + " Defaults to false; collisions auto-suffix and return action='renamed' with the requested path. Set true for action='overwritten'." },
        expectedOutputRevision: { type: 'string', description: 'Strong sha256 revision of outputPath required when overwrite=true and the scene exists.' },
      },
      required: ['nodes'],
    },
  },
  {
    operationName: 'excalidraw_emit_connections',
    name: 'molbio_excalidraw_emit_connections',
    description:
      'Emit a Connections-Center-shaped scene as Excalidraw. Caller supplies a center note name plus a ' +
      'set of nodes tagged with their originating lens (lineage/construction/notebook/similarity/provenance) ' +
      'and lens-tagged edges. Engine paints lens sectors around the center node using the same palette as ' +
      'the in-app Connections Center modal so exported scenes are visually consistent. Returns the written ' +
      'path, action, and scene size. There is no separate preview receipt; pass expectedOutputRevision when overwriting an existing file.',
    inputSchema: {
      type: 'object',
      properties: {
        centerNoteName: { type: 'string', description: "Display label for the center node (typically the active note's basename)." },
        lenses: {
          type: 'array',
          items: { type: 'string', enum: ['lineage', 'construction', 'notebook', 'similarity', 'provenance'] },
          description: 'Optional ordered list of lenses to render. Defaults to the standard 5-lens layout.',
        },
        nodes: {
          type: 'array',
          items: {
            type: 'object',
            properties: { id: { type: 'string' }, label: { type: 'string' }, lens: { type: 'string' }, isCenter: { type: 'boolean' } },
            required: ['id', 'lens'],
          },
          description: 'Nodes tagged with their originating lens. Mark exactly one with isCenter=true to anchor the layout.',
        },
        edges: {
          type: 'array',
          items: { type: 'object', properties: { source: { type: 'string' }, target: { type: 'string' }, lens: { type: 'string' } }, required: ['source', 'target', 'lens'] },
          description: 'Edges tagged with their originating lens. Used for stroke colouring + arrow direction.',
        },
        output: { type: 'string', enum: ['obsidian', 'raw'], description: "Output format: 'obsidian' (default, .excalidraw.md) or 'raw' (.excalidraw JSON)." },
        outputPath: { type: 'string', description: "Optional vault path. Defaults to 'Connections — <centerNoteName>.excalidraw.md', or '.excalidraw' when output is 'raw'." },
        folder: { type: 'string', description: 'Optional folder for the default-path emission (ignored when outputPath is set).' },
        write: { type: 'boolean', description: 'Write the scene to the vault. Defaults to false: the call previews and returns action="preview".' },
        overwrite: { type: 'boolean', description: AGENT_OVERWRITE_RULE + " Defaults to false; collisions auto-suffix and return action='renamed' with the requested path. Set true for action='overwritten'." },
        expectedOutputRevision: { type: 'string', description: 'Strong sha256 revision of outputPath required when overwrite=true and the scene exists.' },
      },
      required: ['centerNoteName', 'nodes'],
    },
  },
  {
    operationName: 'excalidraw_emit_inventory',
    name: 'molbio_excalidraw_emit_inventory',
    description:
      'Emit an Excalidraw scene showing inventory items on the left, plasmids on the right, and arrows ' +
      'between each item and its linked plasmid(s). Mirrors the shape used by inventory_plasmid_links_build ' +
      'so a paired call can render the linkage as a sketchable diagram. Returns the written path, action, and ' +
      'scene size. There is no separate preview receipt; pass expectedOutputRevision when overwriting an existing file.',
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, kind: { type: 'string' }, linkedPlasmids: { type: 'array', items: { type: 'string' } } }, required: ['id'] },
          description: 'Inventory items. Each may carry a linkedPlasmids[] list referencing plasmid ids in the same payload.',
        },
        plasmids: {
          type: 'array',
          items: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } }, required: ['id'] },
          description: 'Plasmids referenced by the inventory items.',
        },
        title: { type: 'string', description: "Optional title used for the default file name (defaults to 'Inventory — Plasmids')." },
        output: { type: 'string', enum: ['obsidian', 'raw'], description: "Output format: 'obsidian' (default, .excalidraw.md) or 'raw' (.excalidraw JSON)." },
        outputPath: { type: 'string', description: "Optional vault path. Defaults to '<title>.excalidraw.md', or '.excalidraw' when output is 'raw'." },
        folder: { type: 'string', description: 'Optional folder for the default-path emission (ignored when outputPath is set).' },
        write: { type: 'boolean', description: 'Write the scene to the vault. Defaults to false: the call previews and returns action="preview".' },
        overwrite: { type: 'boolean', description: AGENT_OVERWRITE_RULE + " Defaults to false; collisions auto-suffix and return action='renamed' with the requested path. Set true for action='overwritten'." },
        expectedOutputRevision: { type: 'string', description: 'Strong sha256 revision of outputPath required when overwrite=true and the scene exists.' },
      },
      required: ['items', 'plasmids'],
    },
  },
  {
    operationName: 'sankey_operations_build',
    name: 'molbio_sankey_operations_build',
    description:
      'Build an operation-flow Sankey diagram from a list of operation events. Each event ' +
      'contributes input → operation → output edges; the engine layers the resulting DAG by ' +
      'BFS column assignment and aggregates link weights by frequency. Optional filters cover ' +
      'ISO date range, operation-kind allowlist, minimum link weight, and a root artifact id ' +
      "(restricts to that artifact's lineage — both ancestors and descendants). " +
      'Pure (no network, no vault writes).',
    inputSchema: {
      type: 'object',
      properties: {
        events: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              timestamp: { type: 'string', description: 'ISO-8601 timestamp.' },
              operation: { type: 'string', description: "Operation name (e.g., 'ligation', 'digest')." },
              kind: { type: 'string', description: 'Optional operation kind (cloning / analyze / annotate / …).' },
              inputs: { type: 'array', items: { type: 'string' }, description: 'Input artifact ids.' },
              outputs: { type: 'array', items: { type: 'string' }, description: 'Output artifact ids.' },
              notePath: { type: 'string', description: 'Optional note path (informational).' },
            },
            required: ['timestamp', 'operation', 'inputs', 'outputs'],
          },
          description: 'SankeyEvent records harvested from the operation registry feed or activity logs.',
        },
        fromDate: { type: 'string', description: 'Optional ISO date — events earlier than this are filtered out (inclusive).' },
        toDate: { type: 'string', description: 'Optional ISO date — events later than this are filtered out (inclusive).' },
        kinds: { type: 'array', items: { type: 'string' }, description: 'Optional operation-kind allowlist. Empty array = no filter.' },
        minWeight: { type: 'number', description: 'Optional min link weight. Links with value < minWeight are dropped (nodes preserved).' },
        rootArtifactId: { type: 'string', description: "Optional artifact id. When set, restricts the result to that artifact's lineage (ancestors + descendants)." },
      },
      required: ['events'],
    },
  },
  {
    // Wires the canvas-strategy emitter so agents can request a JSON Canvas
    // without round-tripping through the HTTP bridge.
    operationName: 'canvas_strategy_emit',
    name: 'molbio_canvas_strategy_emit',
    description:
      'Emit an Obsidian JSON Canvas (.canvas) representing a cloning workflow. Resolves the target ' +
      'plasmid note (parses its ```plasmid block) and any primer notes you list, then lays out ' +
      'backbone + insert + primers + digest/PCR + assembly + QC + final plasmid cards on a left-to-' +
      'right grid. Returns the written canvas path, node count, warnings, and action. There is no separate ' +
      'preview receipt; pass expectedRevision for the source plasmid when you need to guard the reviewed input.',
    inputSchema: {
      type: 'object',
      properties: {
        targetPlasmidPath: {
          type: 'string',
          description: 'Vault path to the plasmid markdown note containing a ```plasmid``` block.',
        },
        insertName: {
          type: 'string',
          description: "Display name of the insert payload. Defaults to 'Insert'.",
        },
        primerPaths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of primer-note vault paths. Each becomes a file-card in column 0.',
        },
        digestEnzymes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Restriction enzymes used for the digest step (drives the Digest card).',
        },
        assemblyMethod: {
          type: 'string',
          enum: ['Gibson', 'Ligation', 'PCR', 'Golden Gate'],
          description: "Assembly chemistry. Defaults to 'Gibson'.",
        },
        outputPath: {
          type: 'string',
          description:
            'Optional explicit vault path for the emitted .canvas file. ' +
            "Defaults to '<plasmid-folder>/<plasmid-name>-strategy.canvas'.",
        },
        overwrite: {
          type: 'boolean',
          description: AGENT_OVERWRITE_RULE + " Defaults to false; collisions auto-suffix and return action='renamed' with the requested path. Set true for action='overwritten'.",
        },
        expectedOutputRevision: {
          type: 'string',
          description: 'Strong sha256 revision of outputPath required when overwrite=true and the canvas exists (If-Match remains the source-plasmid revision).',
        },
      },
      required: ['targetPlasmidPath'],
    },
  },
  {
    operationName: 'golden_gate_catalog',
    name: 'molbio_golden_gate_catalog',
    description:
      'List the in-app Golden Gate Type IIS enzyme catalog, Golden Braid template, and default overhang pool. Read-only.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    operationName: 'golden_gate_validate',
    name: 'molbio_golden_gate_validate',
    description:
      'Validate Golden Gate part overhangs using the same in-app rules: shape, uniqueness, junction compatibility, palindromes, and internal Type IIS sites. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        parts: { type: 'array', maxItems: MAX_GOLDEN_GATE_OPERATION_PARTS, items: GOLDEN_GATE_PART_INPUT_SCHEMA, description: 'Ordered Golden Gate parts.' },
        ...GOLDEN_GATE_COMMON_INPUT_SCHEMA,
      },
      required: ['parts'],
    },
  },
  {
    operationName: 'golden_gate_assemble',
    name: 'molbio_golden_gate_assemble',
    description:
      'Assemble a Golden Gate construct preview from ordered parts or preview-ready fragments. Returns plasmid and junction diagnostics without writing files.',
    inputSchema: {
      type: 'object',
      properties: {
        parts: { type: 'array', maxItems: MAX_GOLDEN_GATE_OPERATION_PARTS, items: GOLDEN_GATE_PART_INPUT_SCHEMA, description: 'Ordered Golden Gate parts with core sequence and overhangs.' },
        fragments: { type: 'array', maxItems: MAX_GOLDEN_GATE_OPERATION_PARTS, items: GOLDEN_GATE_FRAGMENT_INPUT_SCHEMA, description: 'Preview-ready Golden Gate fragments.' },
        level: { type: 'string', description: 'Optional shared level label for parts or preview fragments that do not carry their own level. Custom labels are preserved.' },
        ...GOLDEN_GATE_COMMON_INPUT_SCHEMA,
      },
    },
  },
  {
    operationName: 'golden_gate_plan_overview',
    name: 'molbio_golden_gate_plan_overview',
    description:
      'Build a read-only Golden Gate assembly plan overview with part, junction, primer, domestication, and graph summaries. No vault writes. ' +
      'Note: each primer pair\'s quality.gc is a fraction (0-1), not a percentage.',
    inputSchema: {
      type: 'object',
      properties: {
        parts: { type: 'array', maxItems: MAX_GOLDEN_GATE_OPERATION_PARTS, items: GOLDEN_GATE_PART_INPUT_SCHEMA, description: 'Ordered parts to plan. Missing overhangs are assigned with the in-app design rules.' },
        enzyme: GOLDEN_GATE_COMMON_INPUT_SCHEMA.enzyme,
        mode: { type: 'string', enum: ['default', 'golden-braid'], description: 'Overhang assignment mode. Defaults to default.' },
        circular: GOLDEN_GATE_COMMON_INPUT_SCHEMA.circular,
        preserveExisting: { type: 'boolean', description: 'Keep caller-provided overhangs when present. Defaults to true.' },
        constructName: { type: 'string', description: 'Predicted construct display name.' },
        level: { type: 'string', description: 'Assembly level label for graph/part metadata. Defaults to custom or alpha for Golden Braid mode.' },
        topology: { type: 'string', enum: ['circular', 'linear'], description: 'Predicted construct topology override. Defaults from circular.' },
        detectDomestication: { type: 'boolean', description: 'Has no effect: construct previews always scan parts and fusion junctions for Type IIS sites.' },
        primerAnnealLength: { type: 'number', description: 'Primer annealing length override for generated primer summaries.' },
        primerSpacer: { type: 'string', description: 'Spacer bases to include before Type IIS recognition sequence in primer summaries.' },
      },
      required: ['parts'],
    },
  },
  {
    operationName: 'golden_gate_create_construct',
    name: 'molbio_golden_gate_create_construct',
    description:
      'Preview or create one plasmid workbench note from a Golden Gate assembly. Returns exact parent paths, IDs and revisions with the target path, plasmid summary, junctions, order, enzyme, validation, warnings, and previewReceipt. First call with write:false, then commit with that receipt; set acknowledgedWarnings:true after reviewing any warnings. A receipt works once and expires 10 minutes after preview.',
    inputSchema: {
      type: 'object',
      properties: {
        parts: { type: 'array', minItems: 1, maxItems: MAX_GOLDEN_GATE_OPERATION_PARTS, items: GOLDEN_GATE_PART_INPUT_SCHEMA, description: 'Ordered Golden Gate parts with core sequence and overhangs.' },
        outputName: { type: 'string', description: 'Output plasmid display name.' },
        outputPath: { type: 'string', description: 'Explicit vault path for the output note.' },
        folder: { type: 'string', description: 'Output folder when outputPath is omitted.' },
        overwrite: { type: 'boolean', description: AGENT_OVERWRITE_RULE + ' Set true to replace an existing note at the output path when collision is omitted; an explicit collision policy takes precedence over overwrite.' },
        collision: { type: 'string', enum: ['skip', 'overwrite', 'auto-suffix'], description: AGENT_OVERWRITE_RULE + ' Takes precedence over overwrite when set. Defaults to auto-suffix (or overwrite when omitted and overwrite is true).' },
        expectedOutputRevision: { type: 'string', description: 'Strong sha256 revision of outputPath required when replacing an existing note (collision="overwrite", or overwrite=true with collision omitted).' },
        write: { type: 'boolean', description: 'Set false to preview without writing. Defaults to true.' },
        ...WRITE_PREVIEW_RECEIPT_PROPERTY,
        acknowledgedWarnings: { type: 'boolean', description: 'Set true after reviewing warnings returned by this preview receipt.' },
        returnNote: { type: 'boolean', description: 'Include generated markdown in the response. Defaults to false.' },
        level: { type: 'string', description: 'Optional shared level label to record on parts that do not carry their own level. Custom labels are preserved.' },
        ...GOLDEN_GATE_COMMON_INPUT_SCHEMA,
      },
      required: ['parts'],
    },
  },
  {
    operationName: 'golden_gate_design',
    name: 'molbio_golden_gate_design',
    description:
      'Assign or preserve Golden Gate overhangs for ordered parts and optionally return preview-ready assembly fragments. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        parts: { type: 'array', maxItems: MAX_GOLDEN_GATE_OPERATION_PARTS, items: GOLDEN_GATE_PART_INPUT_SCHEMA, description: 'Ordered parts to design.' },
        enzyme: GOLDEN_GATE_COMMON_INPUT_SCHEMA.enzyme,
        mode: { type: 'string', enum: ['default', 'golden-braid'], description: 'Overhang assignment mode. Defaults to default.' },
        level: { type: 'string', description: 'Optional shared level label to apply to parts that do not carry their own level. Custom labels are preserved.' },
        circular: GOLDEN_GATE_COMMON_INPUT_SCHEMA.circular,
        preserveExisting: { type: 'boolean', description: 'Keep caller-provided overhangs when present. Defaults to true.' },
        includeAssemblyFragments: { type: 'boolean', description: 'Return preview-ready fragments for the in-app assembly engine.' },
      },
      required: ['parts'],
    },
  },
  {
    operationName: 'golden_gate_domesticate',
    name: 'molbio_golden_gate_domesticate',
    description:
      'Scan sequences for internal Type IIS sites that must be domesticated before Golden Gate assembly. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        enzyme: { type: 'string', description: 'Single Type IIS enzyme. Defaults to BsaI.' },
        enzymes: { type: 'array', maxItems: MAX_GOLDEN_GATE_DOMESTICATE_ENZYMES, items: { type: 'string' }, description: `Optional list of Type IIS enzymes to scan. Max ${MAX_GOLDEN_GATE_DOMESTICATE_ENZYMES}.` },
        sequence: { type: 'string', maxLength: MAX_GOLDEN_GATE_OPERATION_TOTAL_BASES, description: `Single DNA sequence to scan. Max ${MAX_GOLDEN_GATE_OPERATION_TOTAL_BASES} bp.` },
        features: GOLDEN_GATE_PART_INPUT_SCHEMA.properties.features,
        includeMutatedSequences: {
          type: 'boolean',
          description: 'Return full mutatedSequence strings in proposals. Defaults to false so large scans return compact summaries.',
        },
        sequences: {
          type: 'array',
          maxItems: MAX_GOLDEN_GATE_OPERATION_PARTS,
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              features: GOLDEN_GATE_PART_INPUT_SCHEMA.properties.features,
              sequence: { type: 'string', maxLength: MAX_GOLDEN_GATE_OPERATION_PART_BASES },
            },
            required: ['sequence'],
          },
          description: `Named DNA sequences to scan. Max ${MAX_GOLDEN_GATE_OPERATION_PARTS} sequences, ${MAX_GOLDEN_GATE_OPERATION_PART_BASES} bp each, ${MAX_GOLDEN_GATE_OPERATION_TOTAL_BASES} bp total.`,
        },
      },
    },
  },
  {
    operationName: 'golden_gate_splitset',
    name: 'molbio_golden_gate_splitset',
    description:
      'Build an ordered Golden Gate split set by assigning compatible overhangs, including optional Golden Braid labels. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        parts: { type: 'array', maxItems: MAX_GOLDEN_GATE_OPERATION_PARTS, items: GOLDEN_GATE_PART_INPUT_SCHEMA, description: 'Ordered parts to assign.' },
        sequence: { type: 'string', maxLength: MAX_GOLDEN_GATE_OPERATION_TOTAL_BASES, description: `Sequence to split into a Golden Gate-compatible SplitSet. Max ${MAX_GOLDEN_GATE_OPERATION_TOTAL_BASES} bp.` },
        fragmentCount: { type: 'number', minimum: 1, maximum: MAX_GOLDEN_GATE_OPERATION_PARTS, description: 'Number of fragments to design when sequence is provided.' },
        maxFragments: { type: 'number', minimum: 1, maximum: MAX_GOLDEN_GATE_OPERATION_PARTS, description: 'Maximum allowed SplitSet fragment count. Engine default is 20; operation ceiling is 100.' },
        enzyme: GOLDEN_GATE_COMMON_INPUT_SCHEMA.enzyme,
        mode: { type: 'string', enum: ['default', 'golden-braid'], description: 'Overhang assignment mode. Defaults to default.' },
        level: { type: 'string', description: 'Optional shared level label to apply to designed parts or sequence-derived SplitSet fragments. Custom labels are preserved.' },
        circular: GOLDEN_GATE_COMMON_INPUT_SCHEMA.circular,
        preserveExisting: { type: 'boolean', description: 'Keep caller-provided overhangs when present. Defaults to true.' },
      },
    },
  },
  {
    // GraphRAG-lite. One operation, five retrieval modes (local /
    // lineage / workflow / global / conflicts). Designed as the context
    // pack for a calling agent's own LLM — no model is bundled.
    operationName: 'graph_rag_lite',
    name: 'molbio_graph_rag_lite',
    description:
      'Retrieve structured graph facts in one of five modes — local | lineage | workflow | global | conflicts. ' +
      'Returns mode-specific `facts` + `citations` an agent can ground answers on. No LLM bundled; pure retrieval. ' +
      'Repeat calls reuse cached graph and conflict indexes.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['local', 'lineage', 'workflow', 'global', 'conflicts'],
          description:
            "Retrieval mode. 'local' = focal note frontmatter + depth-1 typed edges; " +
            "'lineage' = ancestor chain via molbio-parent-notes; " +
            "'workflow' = provenance events on the note; " +
            "'global' = vault-wide aggregates; " +
            "'conflicts' = find_conflicts result sliced by `path`.",
        },
        path: {
          type: 'string',
          description: 'Vault path of the focal note. Required for local/lineage/workflow/conflicts; optional for global.',
        },
        depth: {
          type: 'number',
          description: 'Max ancestor hops (lineage mode). Defaults to 5; clamped to [1, 20].',
        },
        limit: {
          type: 'number',
          description: 'Max items per facet (events, conflicts, neighbors). Defaults to 20; clamped to [1, 200].',
        },
      },
      required: ['mode'],
    },
  },
  {
    operationName: 'inventory_query',
    name: 'molbio_inventory_query',
    description:
      'Query live vault inventory items with optional Saved View resolution, full-text search, scoped kind/status/location/restock filters, ' +
      'typed multi-pill filters, custom-column sorting, pagination, and JSON or CSV output. Private and unreadable stock notes are excluded before filtering or counting.',
    inputSchema: {
      type: 'object',
      properties: {
        viewId: { type: 'string', minLength: 1, description: 'Saved inventory view ID to apply as query defaults.' },
        viewName: { type: 'string', minLength: 1, description: 'Saved inventory view name (case-insensitive) to apply as query defaults.' },
        search: { type: 'string', description: 'Free-text search across name, id, location, tags, notes, and active custom keys.' },
        kind: { type: 'string', enum: INVENTORY_SCOPE_KINDS, description: "Kind scope (or 'all')." },
        status: { type: 'string', enum: INVENTORY_SCOPE_STATUSES, description: "Status filter (or 'all')." },
        location: { type: 'string', description: 'Location substring filter across freezer, shelf, box, well, and location notes.' },
        restockOnly: { type: 'boolean', description: 'When true, restrict results to low, depleted, or lost items.' },
        filters: {
          type: 'array',
          maxItems: 32,
          items: INVENTORY_FILTER_PILL_SCHEMA,
          description: 'Structured filter pills combined with logical AND.',
        },
        sortKey: { type: 'string', description: 'Sort column id (such as name, amount, expiry, or prop:<key>).' },
        sortDirection: { type: 'string', enum: ['asc', 'desc'], description: 'Sort direction. Defaults to asc.' },
        includeCustomProperties: {
          anyOf: [
            { type: 'boolean' },
            { type: 'array', items: { type: 'string', minLength: 1 } },
          ],
          description: 'Include readable custom frontmatter properties on each returned item (true by default, false to omit, or an explicit list of keys).',
        },
        includeRevision: { type: 'boolean', description: "When true, include each returned item's sha256 note revision. Defaults to false." },
        page: { type: 'integer', minimum: 1, description: '1-based page number. Defaults to 1.' },
        pageSize: { type: 'integer', minimum: 1, maximum: 1000, description: 'Page size (1..1000). Defaults to 200.' },
        format: { type: 'string', enum: ['json', 'csv'], description: 'Output format. Defaults to json.' },
        csvMode: { type: 'string', enum: ['current-view', 'round-trip'], description: "CSV column mode when format='csv'. Defaults to current-view." },
      },
    },
  },
  {
    operationName: 'inventory_properties_discover',
    name: 'molbio_inventory_properties_discover',
    description:
      'Profile built-in and custom frontmatter properties across live vault inventory items, returning completeness coverage, detected types, ' +
      'sample values, and top values for low-cardinality fields. Private and unreadable stock notes are excluded before counting or profiling.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: INVENTORY_SCOPE_KINDS, description: "Optional kind scope (or 'all')." },
        status: { type: 'string', enum: INVENTORY_SCOPE_STATUSES, description: "Optional status filter (or 'all')." },
        location: { type: 'string', description: 'Optional location substring filter.' },
        search: { type: 'string', description: 'Optional free-text search filter.' },
        filters: {
          type: 'array',
          maxItems: 32,
          items: INVENTORY_FILTER_PILL_SCHEMA,
          description: 'Optional structured filter pills to scope property discovery.',
        },
        includeBuiltIns: { type: 'boolean', description: 'Include built-in inventory fields in the response. Defaults to true.' },
        topValuesLimit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum top distinct values per low-cardinality field (1..50). Defaults to 10.' },
      },
    },
  },
  {
    operationName: 'inventory_views_list',
    name: 'molbio_inventory_views_list',
    description:
      'List local saved inventory views and saved bulk-import mapping presets from MolBio plugin settings, returning views, importMappings, ' +
      'and the current settingsRevision required by inventory_view_save and inventory_view_delete.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    operationName: 'inventory_view_save',
    name: 'molbio_inventory_view_save',
    description:
      "Create, update, or rename a saved inventory view (or a saved bulk-import mapping preset when target='import-mapping') in MolBio plugin settings. " +
      'Returns the saved entry, updated collection, created flag, and new settingsRevision. There is no separate preview receipt; ' +
      'pass expectedSettingsRevision from inventory_views_list (missing returns 428, stale returns 409).',
    inputSchema: {
      type: 'object',
      properties: {
        expectedSettingsRevision: { type: 'string', minLength: 1, description: 'Strong sha256 settingsRevision returned by inventory_views_list.' },
        target: { type: 'string', enum: ['view', 'import-mapping'], description: "Collection to update: 'view' (default) or 'import-mapping'." },
        view: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Existing view id to update or rename, or an optional custom id for a new view.' },
            name: { type: 'string', minLength: 1, description: 'Display name for the saved view (1..80 characters).' },
            search: { type: 'string' },
            kind: { type: 'string', enum: INVENTORY_SCOPE_KINDS },
            status: { type: 'string', enum: INVENTORY_SCOPE_STATUSES },
            location: { type: 'string' },
            restockOnly: { type: 'boolean' },
            filters: { type: 'array', maxItems: 32, items: INVENTORY_FILTER_PILL_SCHEMA },
            sortKey: { type: 'string' },
            sortDirection: { type: 'string', enum: ['asc', 'desc'] },
            columnConfig: INVENTORY_COLUMN_CONFIG_SCHEMA,
          },
          required: ['name'],
          description: "Saved view definition when target is 'view' (default).",
        },
        renameOnly: { type: 'boolean', description: "When true with target='view' and view.id, rename the view without changing its filters or columns." },
        importMapping: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Existing mapping preset id to update, or an optional custom id for a new preset.' },
            name: { type: 'string', minLength: 1, description: 'Display name for the mapping preset (1..80 characters).' },
            mapping: { type: 'object', additionalProperties: { type: 'string' }, description: 'Built-in field-to-header mapping overrides.' },
            customColumns: { type: 'array', maxItems: 100, items: INVENTORY_CUSTOM_IMPORT_COLUMN_SCHEMA },
            unknownKindsAsOther: { type: 'boolean' },
          },
          required: ['name'],
          description: "Saved import mapping preset definition when target is 'import-mapping'.",
        },
      },
    },
  },
  {
    operationName: 'inventory_view_delete',
    name: 'molbio_inventory_view_delete',
    description:
      "Delete a saved inventory view (or a saved bulk-import mapping preset when target='import-mapping') by id or name, or clear all visible entries with resetAll:true. " +
      'Returns deletedId, deletedName, remainingCount, and new settingsRevision. There is no separate preview receipt; ' +
      'pass expectedSettingsRevision from inventory_views_list (missing returns 428, stale returns 409).',
    inputSchema: {
      type: 'object',
      properties: {
        expectedSettingsRevision: { type: 'string', minLength: 1, description: 'Strong sha256 settingsRevision returned by inventory_views_list.' },
        target: { type: 'string', enum: ['view', 'import-mapping'], description: "Collection to update: 'view' (default) or 'import-mapping'." },
        id: { type: 'string', minLength: 1, description: 'Saved view or import mapping id to delete.' },
        name: { type: 'string', minLength: 1, description: 'Saved view or import mapping name (case-insensitive) to delete.' },
        resetAll: { type: 'boolean', description: 'When true, remove all visible entries in the selected collection.' },
      },
    },
  },
];

const NATIVE_WORKFLOW_OPERATION_BY_TOOL = new Map(
  NATIVE_WORKFLOW_OPERATION_TOOLS.map((tool) => [tool.name, tool.operationName]),
);

const TOOLS = [
  {
    name:'molbio_team_inventory',
    description:'Read team status or submit, preview, apply and recover shared stock requests through the designated inventory authority. Uses a personal credential from MOLBIO_TEAM_TOKEN_FILE; actor and role in payloads never grant access. Notion actions include connected-host nonce attestation, publish previews, request intake and receipt acknowledgement. Edit, register, adopt and revert requests apply only with the token from a reviewed preview.',
    inputSchema:{type:'object',properties:{action:{type:'string',enum:['status','list','submit','preview','apply','decline','recover','compare','resolve','acknowledge-fork','fork-resolutions','accepted-snapshot','issue-principal','revoke-principal','set-notion-queue','enrollment-review','enrollment-resolve','persistence','memory','notion-challenge','notion','list-join-requests','approve-device','refuse-device','remove-device']},input:{type:'object',description:'Action payload. For approve-device and refuse-device (admin): deviceId and the fingerprint (the join code) compared with the member; for remove-device (admin): deviceId. For submit: requestId and command. For preview/apply: requestId and reviewed token. For decline (team hub, operator or admin): requestId and a reason of at most 300 characters. For notion: action and input; operator Notion actions on the team hub include sync-requests (a preview writes nothing), rewrite-acknowledgement {requestId, acknowledgeChanged: true}, abandon-acknowledgement {requestId, acknowledgeUncertain: true} and retire-published-reference {molbioId, pageId, acknowledgeUnknown: true, reason?}. Queue selection and credential management require an admin; credential issuance returns a private file path, never a token value.'}},required:['action']},
  },
  {
    name: 'molbio_health',
    description:
      'Check whether the Obsidian MolBio plugin HTTP bridge is reachable and healthy. ' +
      'Returns vault name and plugin version.',
    inputSchema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'molbio_agent_context',
    description:
      'Return live MolBio launch context for local agents: active vault/note/plasmid, Workbench selection, ' +
      'bridge gates, MCP path, registered operations, agent-visible modules, and model connection policy.',
    inputSchema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'molbio_list_plasmids',
    description:
      'List all plasmid notes in the vault. Returns an array of objects with name, path, ' +
      'length (bp), topology (circular/linear), featureCount, and hasSequence. ' +
      'Identity collisions are returned as identityConflict or featureIdentityConflict diagnostics.',
    inputSchema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'molbio_read_plasmid',
    description:
      'Read structured metadata and features for a single plasmid by name (case-insensitive). ' +
      'Returns name, length, topology, hasSequence, a full features array, and any construct/feature identity diagnostics.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Plasmid name, e.g. "pUC19" or "pET-28a(+)". Case-insensitive.',
        },
        path: {
          type: 'string',
          description: 'Optional exact vault path. Use this when duplicate plasmid names exist.',
        },
        id: {
          type: 'string',
          description: 'Optional stable molbio plasmid id.',
        },
      },
      required: ['name'],
    },
  },
  {
    name: 'molbio_repair_duplicate_feature_ids',
    description:
      'Explicitly repair repeated feature ids in one plasmid note. Read molbio_read_plasmid or molbio_list_plasmids first, ' +
      'then pass its strong revision as expectedRevision. It returns the repaired feature ids and updated note summary. ' +
      'This repair needs the fresh expectedRevision; it has no separate preview receipt and fails closed on stale data.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Plasmid name or basename (case-insensitive).',
        },
        path: {
          type: 'string',
          description: 'Optional exact vault path; preferred when duplicate names exist.',
        },
        id: {
          type: 'string',
          description: 'Optional stable construct id. An ambiguous id is rejected by the bridge.',
        },
      },
      required: ['name', 'expectedRevision'],
    },
  },
  {
    name: 'molbio_read_plasmid_raw',
    description:
      'Fetch the raw Markdown/YAML source of a plasmid note — useful when you need to ' +
      'inspect frontmatter, annotations, or the full sequence block verbatim.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Plasmid name, e.g. "pUC19". Case-insensitive.',
        },
        path: {
          type: 'string',
          description: 'Optional exact vault path. Use this when duplicate plasmid names exist.',
        },
        id: {
          type: 'string',
          description: 'Optional stable molbio plasmid id.',
        },
      },
      required: ['name'],
    },
  },
  {
    name: 'molbio_create_plasmid',
    description:
      'Create a new plasmid note in the vault. Returns the created target path and a plasmid summary. This direct create tool has no separate preview receipt; choose and review the note fields before calling.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Unique plasmid name (becomes the note filename).',
        },
        length: {
          type: 'number',
          description: 'Total length of the plasmid in base pairs.',
        },
        topology: {
          type: 'string',
          enum: ['circular', 'linear'],
          description: 'Plasmid topology. Defaults to "circular" if omitted.',
        },
        features: {
          type: 'array',
          description: 'Optional array of feature objects to pre-populate.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              id: { type: 'string' },
              start: { type: 'number' },
              end: { type: 'number' },
              strand: { type: 'number', enum: [1, -1, 0] },
              type: { type: 'string' },
              color: { type: 'string' },
              uniprot: { type: 'string' },
              notes: { type: 'string' },
            },
            required: ['name', 'start', 'end', 'strand', 'type'],
          },
        },
        sequence: {
          type: 'string',
          description: 'Optional nucleotide sequence string.',
        },
        ...IDEMPOTENCY_KEY_PROPERTY,
      },
      required: ['name', 'length'],
    },
  },
  {
    name: 'molbio_rename_plasmid',
    description:
      'Rename a plasmid and its Markdown note through Obsidian so wikilinks are updated safely. ' +
      'The plasmid block name and an exact matching H1 are updated too. Returns the renamed target path and summary. ' +
      'There is no separate preview receipt; require expectedRevision from molbio_read_plasmid to reject stale rename requests.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Current plasmid name or note basename.' },
        ...EXACT_PLASMID_TARGET_PROPERTIES,
        newName: { type: 'string', description: 'New plasmid display name and note basename.' },
        ...IDEMPOTENCY_KEY_PROPERTY,
      },
      required: ['name', 'newName'],
    },
  },
  {
    name: 'molbio_delete_plasmid',
    description:
      'Move a plasmid note to Obsidian trash and return the deleted target. The deletion is recoverable according to the configured Obsidian trash policy. ' +
      'There is no separate preview receipt; require expectedRevision from molbio_read_plasmid to guard the target.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Plasmid name or note basename.' },
        ...EXACT_PLASMID_TARGET_PROPERTIES,
        ...IDEMPOTENCY_KEY_PROPERTY,
      },
      required: ['name'],
    },
  },
  {
    name: 'molbio_add_feature',
    description:
      'Add a coordinate feature to an existing plasmid note and return its yamlIndex and updated summary. Pass the note strong expectedRevision from molbio_read_plasmid; stale coordinates fail with a 409-style revision conflict.',
    inputSchema: {
      type: 'object',
      properties: {
        plasmid: {
          type: 'string',
          description: 'Target plasmid name (case-insensitive).',
        },
        path: {
          type: 'string',
          description: 'Optional exact vault path. Preferred when duplicate plasmid names exist.',
        },
        id: {
          type: 'string',
          description: 'Optional stable molbio plasmid id.',
        },
        name: {
          type: 'string',
          description: 'Feature label, e.g. "AmpR promoter".',
        },
        start: {
          type: 'number',
          description: 'Start position (1-based, inclusive).',
        },
        end: {
          type: 'number',
          description: 'End position (1-based, inclusive).',
        },
        strand: FEATURE_STRAND_SCHEMA,
        type: {
          type: 'string',
          description:
            'Feature type, e.g. "CDS", "promoter", "primer_bind", "misc_feature".',
        },
        color: {
          type: 'string',
          description: 'Optional CSS color override for the feature.',
        },
        ...IDEMPOTENCY_KEY_PROPERTY,
      },
      required: ['plasmid', 'name', 'start', 'end', 'strand', 'type'],
    },
  },
  {
    name: 'molbio_preview_feature_edit',
    description: 'Preview a feature edit without writing. Returns before and after, the source revision, and a single-use receipt for molbio_edit_feature. Keep the request unchanged when applying.',
    // The edit schema is copied below, before revision and selector controls are added.
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'molbio_edit_feature',
    description:
      'Patch only the supplied fields of an existing feature; omitted fields keep their values. Use mode:"replace" with name, start, end, strand and type for an explicit replacement of editable fields in a plasmid note, identified by yamlIndex or featureId; returns the updated feature and summary. First call molbio_preview_feature_edit and pass its single-use previewReceipt, or pass the strong expectedRevision from molbio_read_plasmid; stale inputs refuse without writing.',
    inputSchema: {
      type: 'object',
      properties: {
        plasmid: {
          type: 'string',
          description: 'Target plasmid name (case-insensitive).',
        },
        path: {
          type: 'string',
          description: 'Optional exact vault path. Preferred when duplicate plasmid names exist.',
        },
        id: {
          type: 'string',
          description: 'Optional stable molbio plasmid id.',
        },
        yamlIndex: {
          type: 'number',
          description: 'Zero-based index of the feature in the YAML features array.',
        },
        featureId: {
          type: 'string',
          description: 'Optional stable feature id. Overrides yamlIndex when provided.',
        },
        mode: { type: 'string', enum: ['patch', 'replace'], default: 'patch', description: 'Patch supplied fields, or explicitly replace all editable fields.' },
        name: { type: 'string', description: 'New feature label.' },
        start: { type: 'number', description: 'New start position (1-based, inclusive).' },
        end: { type: 'number', description: 'New end position (1-based, inclusive).' },
        strand: FEATURE_STRAND_SCHEMA,
        type: { type: 'string', description: 'New feature type. An empty value keeps the current type.' },
        color: { type: 'string', description: "CSS color override (e.g. '#ff6600'). Omit to keep the current color; pass an empty string to remove it." },
        shape: { type: 'string', description: 'Feature shape; an empty string removes the override.' },
        source: { type: 'string', description: 'Feature source; an empty string removes it.' },
        notes: { type: 'string', description: 'Feature notes; an empty string removes them.' },
        uniprot: { type: 'string', description: 'UniProt accession; an empty string removes it.' },
        ...WRITE_PREVIEW_RECEIPT_PROPERTY,
        ...IDEMPOTENCY_KEY_PROPERTY,
      },
      required: [],
    },
  },
  {
    name: 'molbio_delete_feature',
    description:
      'Delete a feature and its coordinates from a plasmid note by yamlIndex or featureId; returns the updated summary. Pass the note strong expectedRevision from molbio_read_plasmid; stale coordinates fail with a 409-style revision conflict.',
    inputSchema: {
      type: 'object',
      properties: {
        plasmid: {
          type: 'string',
          description: 'Target plasmid name (case-insensitive).',
        },
        path: {
          type: 'string',
          description: 'Optional exact vault path. Preferred when duplicate plasmid names exist.',
        },
        id: {
          type: 'string',
          description: 'Optional stable molbio plasmid id.',
        },
        yamlIndex: {
          type: 'number',
          description: 'Zero-based index of the feature to delete.',
        },
        featureId: {
          type: 'string',
          description: 'Optional stable feature id. Overrides yamlIndex when provided.',
        },
        ...IDEMPOTENCY_KEY_PROPERTY,
      },
      required: ['plasmid', 'yamlIndex'],
    },
  },
  {
    name: 'molbio_list_restriction_enzymes',
    description:
      'List built-in and custom restriction enzyme definitions plus the settings revision to pass when changing them.',
    inputSchema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'molbio_save_custom_restriction_enzyme',
    description:
      'Create a custom restriction enzyme definition in MolBio plugin settings and return the saved definition plus settings revision. ' +
      'There is no separate preview receipt; pass the current settings expectedRevision for every update from molbio_list_restriction_enzymes.revision. Bridge writes must be enabled.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          minLength: 1,
          maxLength: 48,
          pattern: '^[A-Za-z][A-Za-z0-9_.-]{0,47}$',
          description: 'Custom enzyme name. Must not collide with a built-in enzyme.',
        },
        recognition: {
          type: 'string',
          minLength: 2,
          maxLength: 32,
          pattern: '^[ACGTRYSWKMBDHVNUacgtryswkmbdhvnu]+$',
          description: 'IUPAC DNA recognition motif, e.g. "GGTCTC" or "ACGNNNNNCGT". U is normalized to T.',
        },
        overhang: {
          type: 'integer',
          minimum: -12,
          maximum: 12,
          description: 'Signed overhang length: positive for 5 prime sticky, negative for 3 prime sticky, 0 for blunt.',
        },
        topCutOffset: {
          type: 'integer',
          minimum: 0,
          maximum: 32,
          description: 'Ordinary-enzyme top-strand nick boundary from the recognition motif start. Required with bottomCutOffset when typeIIs is omitted.',
        },
        bottomCutOffset: {
          type: 'integer',
          minimum: 0,
          maximum: 32,
          description: 'Ordinary-enzyme bottom-strand nick boundary from the recognition motif start. Required with topCutOffset when typeIIs is omitted.',
        },
        typeIIs: {
          type: 'object',
          properties: {
            cutOffset: { type: 'integer', minimum: -64, maximum: 64, description: 'Top-strand cut offset from the recognition motif end; positive is downstream. Same as topCutOffset.' },
            topCutOffset: { type: 'integer', minimum: -64, maximum: 64, description: 'Explicit top-strand nick offset from the recognition motif end; positive is downstream.' },
            bottomCutOffset: { type: 'integer', minimum: -64, maximum: 64, description: 'Explicit bottom-strand nick offset from the recognition motif end; positive is downstream.' },
            overhangLength: { type: 'integer', minimum: 1, maximum: 12, description: 'Type IIS overhang length in bp.' },
            overhangSide: { type: 'string', enum: ['5prime', '3prime'] },
          },
          required: ['overhangLength', 'overhangSide'],
          description: 'Optional Type IIS metadata for enzymes that cut outside their recognition motif.',
        },
      },
      required: ['name', 'recognition', 'overhang'],
      anyOf: [
        { required: ['topCutOffset', 'bottomCutOffset'] },
        { required: ['typeIIs'] },
      ],
    },
  },
  {
    name: 'molbio_delete_custom_restriction_enzyme',
    description:
      'Delete a custom restriction enzyme definition from MolBio plugin settings and return the removed name plus settings revision. ' +
      'There is no separate preview receipt; pass the current settings expectedRevision for every change from the matching list tool revision. Bridge writes must be enabled.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Custom enzyme name to delete.',
        },
      },
      required: ['name'],
    },
  },
  {
    name: 'molbio_list_enzyme_sets',
    description:
      'List built-in and user-saved restriction enzyme sets, unresolved-set issues, and the settings revision to pass when changing them.',
    inputSchema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'molbio_save_enzyme_set',
    description:
      'Create or replace a user-saved restriction enzyme set in MolBio plugin settings and return the set plus settings revision. ' +
      'There is no separate preview receipt; pass the current settings expectedRevision for every replacement from molbio_list_enzyme_sets.revision. Bridge writes must be enabled.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Saved set name. "common" and "all" are reserved built-in set names.',
        },
        enzymes: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'Restriction enzyme names to save, e.g. ["EcoRI", "BamHI"]. Names are canonicalized and deduped by the bridge.',
        },
      },
      required: ['name', 'enzymes'],
    },
  },
  {
    name: 'molbio_delete_enzyme_set',
    description:
      'Delete a user-saved restriction enzyme set from MolBio plugin settings and return the removed name plus settings revision. ' +
      'There is no separate preview receipt; pass the current settings expectedRevision for every change from the matching list tool revision. Bridge writes must be enabled.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Saved enzyme-set name to delete.',
        },
      },
      required: ['name'],
    },
  },
  {
    name: 'molbio_restriction_sites',
    description:
      'Find restriction enzyme recognition sites in a plasmid\'s sequence. Returns an array of ' +
      'site objects with enzyme name, recognition sequence, 1-based position, strand, and any ' +
      'methylation requirement. Recognition does not by itself imply cleavage. ' +
      'Pass an optional comma-separated list of enzyme names, savedEnzymeSet, or enzymeSet="common"/"all"; defaults to common enzymes.',
    inputSchema: {
      type: 'object',
      properties: {
        plasmid: {
          type: 'string',
          description: 'Plasmid name (case-insensitive). Ambiguous names return 409 with candidates [{id,name,path}]; retry with an exact path or id.',
        },
        ...EXACT_PLASMID_TARGET_PROPERTIES,
        enzymes: {
          type: 'string',
          description: 'Optional comma-separated enzyme names, e.g. "EcoRI,BamHI". Defaults to all common enzymes.',
        },
        savedEnzymeSet: {
          type: 'string',
          minLength: 1,
          description: 'Optional user-saved enzyme set name from molbio_list_enzyme_sets. Do not combine with enzymes.',
        },
        includeSelection: {
          type: 'boolean',
          description: 'When true, wrap the response as { sites, enzymeSelection } so agents can confirm the enzyme source.',
        },
        enzymeSet: {
          type: 'string',
          enum: ['common', 'all'],
          description: 'Optional built-in enzyme set. Do not combine with enzymes or savedEnzymeSet.',
        },
      },
      required: ['plasmid'],
    },
  },
  {
    name: 'molbio_digest',
    description:
      'Simulate a restriction digest of a plasmid with one or more enzymes. Returns fragment ' +
      'objects (start, end, length, sequence, endEnzymes), the total cut count, plasmid length, ' +
      'and methylation warnings/excludedEnzymes. Default previews return a source-bound previewReceipt; ' +
      'save the same request with write:true and that receipt to create the UI digest report and gel PNG. Receipts expire after 10 minutes and work once.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        plasmid: {
          type: 'string',
          description: 'Plasmid name (case-insensitive). Ambiguous names return 409 with candidates [{id,name,path}]; retry with an exact path or id.',
        },
        ...EXACT_PLASMID_TARGET_PROPERTIES,
        enzymes: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'Array of enzyme names to cut with, e.g. ["EcoRI", "BamHI"].',
        },
        savedEnzymeSet: {
          type: 'string',
          minLength: 1,
          description: 'Optional user-saved enzyme set name from molbio_list_enzyme_sets. Do not combine with enzymes.',
        },
        write: { type: 'boolean', description: 'Default false: preview; true saves the reviewed report and gel.' },
        outputName: { type: 'string', minLength: 1, description: 'Optional name for the saved digest report files.' },
        ...WRITE_PREVIEW_RECEIPT_PROPERTY,
        hostMethylation: {
          type: 'object', additionalProperties: false, required: ['dam', 'dcm'],
          properties: { dam: { type: 'boolean' }, dcm: { type: 'boolean' } },
          description: 'Host substrate: none (false/false), dam, dcm, or dam + dcm. Must agree with any explicit dam context.',
        },
        methylationContext: {
          type: 'string',
          enum: ['unknown', 'dam-methylated', 'dam-unmethylated'],
          description:
            'DNA substrate dam-methylation state. Defaults to unknown, which conservatively excludes methylation-dependent cutters.',
        },
      },
      required: ['plasmid'],
      oneOf: [
        { required: ['enzymes'], not: { required: ['savedEnzymeSet'] } },
        { required: ['savedEnzymeSet'], not: { required: ['enzymes'] } },
      ],
    },
  },
  {
    name: 'molbio_translate_feature',
    description:
      'Translate an annotated feature by stable featureId or yamlIndex using the same rules as the UI. ' +
      'CDS translation honors codon_start, transl_table, partial starts and table-specific initiator Met; ' +
      'non-CDS features use plain standard-code translation. Returns protein (terminal stop retained), ' +
      'rules and appliedRules (codonStart, translTable, initiatorRule, initiatorApplied, partial5, partial3), ' +
      'plus the source revision. Multipart joins use their stable featureId, spliced bases and one codon_start; inactive bindings refuse. ' +
      'CDSs with transl_except or exception="RNA editing" return INVALID_CDS instead of a raw-genomic protein; conflicting qualifiers also refuse.',
    inputSchema: {
      type: 'object',
      properties: {
        plasmid: { type: 'string', description: 'Plasmid name (case-insensitive).' },
        ...EXACT_FEATURE_TARGET_PROPERTIES,
        featureId: { ...EXACT_FEATURE_TARGET_PROPERTIES.featureId, minLength: 1 },
        yamlIndex: { type: 'integer', minimum: 0, description: '0-based YAML feature index; featureId overrides it.' },
      },
      required: ['plasmid'],
      anyOf: [{ required: ['featureId'] }, { required: ['yamlIndex'] }],
    },
  },
  {
    name: 'molbio_extract_feature_fasta',
    description: 'Read DNA FASTA for a feature by stable featureId or yamlIndex. Multipart features require their stable ID and concatenate parts in genomic order, then reverse-complement the whole join for minus strand. Returns sequence, FASTA and source revision; inactive multipart bindings refuse.',
    inputSchema: {
      type: 'object',
      properties: { plasmid: { type: 'string' }, ...EXACT_FEATURE_TARGET_PROPERTIES,
        featureId: { ...EXACT_FEATURE_TARGET_PROPERTIES.featureId, minLength: 1 },
        yamlIndex: { type: 'integer', minimum: 0 } },
      required: ['plasmid'], anyOf: [{ required: ['featureId'] }, { required: ['yamlIndex'] }],
    },
  },
  {
    name: 'molbio_translate',
    description:
      'Translate a region of a plasmid\'s sequence into a protein. Specify start/end (1-based ' +
      'inclusive) and strand (1 = forward, -1 = reverse). Returns the protein string and length.',
    inputSchema: {
      type: 'object',
      properties: {
        plasmid: {
          type: 'string',
          description: 'Plasmid name (case-insensitive). Ambiguous names return 409 with candidates [{id,name,path}]; retry with an exact path or id.',
        },
        ...EXACT_PLASMID_TARGET_PROPERTIES,
        start: {
          type: 'number',
          description: 'Start position, 1-based inclusive.',
        },
        end: {
          type: 'number',
          description: 'End position, 1-based inclusive.',
        },
        strand: {
          type: 'number',
          enum: [1, -1],
          description: '1 for forward strand, -1 for reverse strand.',
        },
      },
      required: ['plasmid', 'start', 'end', 'strand'],
    },
  },
  {
    name: 'molbio_gc_content',
    description:
      'Calculate the GC fraction (0.0–1.0) of a plasmid\'s sequence or a sub-range. ' +
      'Returns gc fraction, length, and the effective start/end used. ' +
      'Note: the generic gc-content operation (run via molbio_run_operation) returns a percentage (0-100) instead.',
    inputSchema: {
      type: 'object',
      properties: {
        plasmid: {
          type: 'string',
          description: 'Plasmid name (case-insensitive). Ambiguous names return 409 with candidates [{id,name,path}]; retry with an exact path or id.',
        },
        ...EXACT_PLASMID_TARGET_PROPERTIES,
        start: {
          type: 'number',
          description: 'Optional start position (1-based inclusive). Defaults to 1.',
        },
        end: {
          type: 'number',
          description: 'Optional end position (1-based inclusive). Defaults to full length.',
        },
      },
      required: ['plasmid'],
    },
  },
  {
    name: 'molbio_find_orfs',
    description:
      'Find open reading frames in all 6 frames using the selected genetic code and initiator rules. ' +
      'Returns {minLengthAa, geneticCode, allowAlternativeStarts, orfs}: the values used and the ORF objects with start, end, strand, frame, lengthAa, and protein sequence. ' +
      'For circular plasmids, ORFs that span the origin are included. Inline output is bounded to 2,000 results and 400,000 protein aa; 422 RESULT_TOO_LARGE includes a verified suggestedMinLengthAa and minLength retry instruction.',
    inputSchema: {
      type: 'object',
      properties: {
        plasmid: {
          type: 'string',
          description: 'Plasmid name (case-insensitive). Ambiguous names return 409 with candidates [{id,name,path}]; retry with an exact path or id.',
        },
        ...EXACT_PLASMID_TARGET_PROPERTIES,
        geneticCode: { type: 'integer', enum: [1, 2, 4, 11], description: 'NCBI genetic code table. Defaults as in the ORF finder: 11 for a bacterial plasmid or vector (a table-11 CDS, a bacterial or vector source, or a circular pUC, pET or pBR), otherwise 1.' },
        allowAlternativeStarts: { type: 'boolean', description: 'Use the selected table’s alternative initiators (default false).' },
        minLength: {
          type: 'number',
          description: 'Minimum ORF length in amino acids (excluding stop). Default 50, as in the ORF finder.',
        },
      },
      required: ['plasmid'],
    },
  },
  {
    name: 'molbio_export_genbank',
    description:
      'Export a plasmid as a GenBank flat-file string (.gb format). Suitable for import into ' +
      'any GenBank-compatible tool.',
    inputSchema: {
      type: 'object',
      properties: {
        plasmid: {
          type: 'string',
          description: 'Plasmid name (case-insensitive). Ambiguous names return 409 with candidates [{id,name,path}]; retry with an exact path or id.',
        },
        ...EXACT_PLASMID_TARGET_PROPERTIES,
        representation: {
          type: 'string', enum: ['current', 'original'], default: 'current',
          description: 'Original returns the unchanged import, excluding later edits; current exports modeled annotations only.',
        },
      },
      required: ['plasmid'],
    },
  },
  {
    name: 'molbio_create_canvas',
    description:
      'Create an Obsidian Canvas (.canvas) file that visualizes a cloning strategy workflow. ' +
      'Supports three workflow types: "digest" (source → digest step → fragments), ' +
      '"subclone" (source → digest → insert → ligate → destination → result), and ' +
      '"overview" (plasmids placed side-by-side). Returns the canvas file path, node count, and edge count. ' +
      'There is no separate preview receipt; review the source selectors and workflow type before writing.',
    inputSchema: {
      type: 'object',
      properties: {
        source: {
          type: 'string',
          description: 'Source plasmid name (case-insensitive). Must exist as a plasmid note in the vault.',
        },
        sourcePath: {
          type: 'string',
          description: 'Optional exact vault path for the source plasmid.',
        },
        sourceId: {
          type: 'string',
          description: 'Optional stable id for the source plasmid.',
        },
        destination: {
          type: 'string',
          description: 'Destination vector name (case-insensitive). Optional — required for "subclone" and "overview" workflows.',
        },
        destinationPath: {
          type: 'string',
          description: 'Optional exact vault path for the destination plasmid.',
        },
        destinationId: {
          type: 'string',
          description: 'Optional stable id for the destination plasmid.',
        },
        overviewPlasmids: {
          type: 'array',
          description: 'Additional overview targets as names or {name,path,id} objects.',
          items: {
            anyOf: [
              { type: 'string' },
              {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  ...EXACT_PLASMID_TARGET_PROPERTIES,
                },
              },
            ],
          },
        },
        workflow: {
          type: 'string',
          enum: ['digest', 'subclone', 'overview'],
          description: 'Workflow type. "digest" = restriction digest layout (default), "subclone" = full cloning workflow, "overview" = plasmids side-by-side.',
        },
        enzymes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of restriction enzyme names to annotate on the digest step, e.g. ["EcoRI", "BamHI"].',
        },
        canvasName: {
          type: 'string',
          description: 'Canvas filename without extension. Defaults to "{source}-cloning-strategy".',
        },
        ...IDEMPOTENCY_KEY_PROPERTY,
      },
      anyOf: [
        { required: ['source'] },
        { required: ['sourcePath'] },
        { required: ['sourceId'] },
      ],
    },
  },
  {
    name: 'molbio_import_fasta',
    description:
      'Import a FASTA-formatted sequence as a new plasmid note in the Obsidian vault. ' +
      'FASTA records carry sequence only (no features). An explicit topology argument wins; otherwise ' +
      'a [topology=circular|linear] header tag is used, then topology defaults to linear. ' +
      'Returns the created note path and plasmid summary. There is no separate preview receipt; review the FASTA record and topology before calling.',
    inputSchema: {
      type: 'object',
      properties: {
        content: {
          type: 'string',
          description: 'FASTA-formatted text (>header line followed by sequence lines).',
        },
        filename: {
          type: 'string',
          description: 'Optional filename for the note (without .md). Defaults to the FASTA record name.',
        },
        topology: {
          type: 'string',
          enum: ['circular', 'linear'],
          description: 'Explicit topology override. If omitted, use a [topology=circular|linear] header tag, otherwise linear; the result names the topology used.',
        },
        recordIndex: {
          type: 'integer',
          minimum: 0,
          description: 'Zero-based FASTA record index to import. Required when content has multiple records.',
        },
      },
      required: ['content'],
    },
  },
  {
    name: 'molbio_import_genbank',
    description:
      'Import a GenBank flat-file (.gb/.gbk) as a new plasmid note in the Obsidian vault. ' +
      'Features and ORIGIN sequence are parsed, sequence warnings are preserved in the note, ' +
      'and the created note receives MolBio metadata for Bases/Dataview views. Returns the created path and import summary. ' +
      'There is no separate preview receipt; review the source record before calling.',
    inputSchema: {
      type: 'object',
      properties: {
        content: {
          type: 'string',
          description: 'GenBank flat-file text beginning with LOCUS and ending with //.',
        },
        filename: {
          type: 'string',
          description: 'Optional note filename/display name. Defaults to the GenBank LOCUS name.',
        },
        source: {
          type: 'string',
          description: 'Optional source label stored in provenance metadata, e.g. original .gb filename.',
        },
      },
      required: ['content'],
    },
  },
  {
    name: 'molbio_snapshot',
    description:
      'Render and save a plasmid circular map as a PNG file in the Obsidian vault. ' +
      'Returns the vault-relative path of the saved PNG and its file size in bytes. There is no separate preview receipt; choose the target plasmid and output path before calling.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Plasmid name (case-insensitive). Ambiguous names return 409 with candidates [{id,name,path}]; retry with an exact path or id.',
        },
        ...EXACT_PLASMID_TARGET_PROPERTIES,
        filename: {
          type: 'string',
          description: 'Optional output filename (with .png extension). Defaults to "{name}-map.png".',
        },
        ...IDEMPOTENCY_KEY_PROPERTY,
      },
      required: ['name'],
    },
  },
  {
    name: 'molbio_align',
    description:
      'Align two DNA sequences using Needleman-Wunsch (global) or Smith-Waterman (local) algorithm. ' +
      'seqA and seqB can be raw DNA, unique plasmid names, or exact {path,id} selectors, up to 20,000 bp each. ' +
      'Uses the dialog’s exact alignment kernels and circular-origin score check; disconnecting cancels the analysis. ' +
      'Returns alignedA, alignedB, score, identity (0–1), gaps, and alignmentLength. Local searches flag ambiguousPlacement and report alternativePlacement when tied.',
    inputSchema: {
      type: 'object',
      properties: {
        seqA: EXACT_PLASMID_SELECTOR_SCHEMA,
        seqB: EXACT_PLASMID_SELECTOR_SCHEMA,
        mode: {
          type: 'string',
          enum: ['global', 'local'],
          description: 'Alignment mode. "global" = Needleman-Wunsch (default), "local" = Smith-Waterman.',
        },
      },
      required: ['seqA', 'seqB'],
    },
  },
  {
    name: 'molbio_compare_maps',
    description:
      'Compare restriction maps across multiple plasmids. Returns which enzymes cut all plasmids ' +
      '(common), which enzymes are unique to each plasmid, and the full list of enzymes found. ' +
      'Pass enzymeSet="all" to use all 212 built-in enzymes instead of the 30 common ones. Partial results include complete:false, unreadablePaths and parse messages in errors; do not treat their common cutters as a complete comparison.',
    inputSchema: {
      type: 'object',
      properties: {
        plasmids: {
          type: 'array',
          items: EXACT_PLASMID_SELECTOR_SCHEMA,
          description: 'Unique names or exact {path,id} selectors. At least 2 recommended.',
        },
        enzymeSet: {
          type: 'string',
          enum: ['common', 'all'],
          description: 'Enzyme set to use: "common" (30 enzymes, default) or "all" (212 built-in enzymes).',
        },
        savedEnzymeSet: {
          type: 'string',
          description: 'Optional user-saved enzyme set name from molbio_list_enzyme_sets. Do not combine with enzymeSet.',
        },
      },
      required: ['plasmids'],
    },
  },
  {
    name: 'molbio_batch_digest',
    description:
      'Run a restriction digest with the same enzyme set on multiple plasmids. Returns fragment ' +
      'counts, cut counts, fragment sizes, and conservative methylation exclusions/warnings for each plasmid. Includes complete, unreadablePaths and errors; omitted unreadable sources carry their parse reason.',
    inputSchema: {
      type: 'object',
      properties: {
        plasmids: {
          type: 'array',
          items: EXACT_PLASMID_SELECTOR_SCHEMA,
          description: 'Unique names or exact {path,id} selectors.',
        },
        enzymes: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'Array of enzyme names to cut with, e.g. ["EcoRI", "BamHI"].',
        },
        savedEnzymeSet: {
          type: 'string',
          minLength: 1,
          description: 'Optional user-saved enzyme set name from molbio_list_enzyme_sets. Do not combine with enzymes.',
        },
        hostMethylation: {
          type: 'object', additionalProperties: false, required: ['dam', 'dcm'],
          properties: { dam: { type: 'boolean' }, dcm: { type: 'boolean' } },
          description: 'Host substrate for every plasmid: none (false/false), dam, dcm, or dam + dcm. Must agree with any explicit dam context.',
        },
        methylationContext: {
          type: 'string',
          enum: ['unknown', 'dam-methylated', 'dam-unmethylated'],
          description:
            'DNA substrate dam-methylation state. Defaults to unknown, which conservatively excludes methylation-dependent cutters.',
        },
      },
      required: ['plasmids'],
      oneOf: [
        { required: ['enzymes'], not: { required: ['savedEnzymeSet'] } },
        { required: ['savedEnzymeSet'], not: { required: ['enzymes'] } },
      ],
    },
  },
  {
    name: 'molbio_find_plasmids_with_site',
    description:
      'Search all plasmid notes in the vault for those containing at least one recognition site ' +
      'for a given restriction enzyme. Returns the list of matching plasmid names plus complete, unreadablePaths and parse messages in errors for omitted sources.',
    inputSchema: {
      type: 'object',
      properties: {
        enzyme: {
          type: 'string',
          description: 'Enzyme name to search for, e.g. "EcoRI". Case-insensitive.',
        },
      },
      required: ['enzyme'],
    },
  },
  {
    name: 'molbio_lookup_protein',
    description:
      'Search UniProt for protein entries matching a gene name and optional organism taxonomy ID. ' +
      'Returns up to 5 UniProtEntry objects with accession, gene names, organism, PDB cross-references, and description. ' +
      'Default organism: E. coli K-12 (taxId 83333). Omit taxId to search all organisms.',
    inputSchema: {
      type: 'object',
      properties: {
        gene: {
          type: 'string',
          description: 'Gene name to search for, e.g. "lacZ", "gfp", "p53".',
        },
        taxId: {
          type: 'number',
          description: 'Optional NCBI taxonomy ID. E.g. 83333 for E. coli K-12, 9606 for human, 10090 for mouse.',
        },
      },
      required: ['gene'],
    },
  },
  {
    name: 'molbio_open_in_chimerax',
    description:
      'Open a protein structure in ChimeraX using the ChimeraX REST server (localhost). ' +
      'ChimeraX must be running with Tools → Utilities → REST Server enabled, and the MolBio plugin uses its configured ChimeraX port. ' +
      'Provide an HTTPS CIF or PDB URL from AlphaFold or RCSB. ' +
      'This privileged action requires both Allow write access via HTTP bridge and Allow outbound network fetches via HTTP bridge to be enabled.',
    inputSchema: {
      type: 'object',
      properties: {
        cifUrl: {
          type: 'string',
          description: 'URL of the CIF or PDB file to open, e.g. "https://alphafold.ebi.ac.uk/files/AF-P42212-F1-model_v4.cif".',
        },
        isAlphaFold: {
          type: 'boolean',
          description: 'When true, applies AlphaFold pLDDT confidence colouring. Default: false.',
        },
      },
      required: ['cifUrl'],
    },
  },
  {
    name: 'molbio_fetch_alphafold',
    description:
      'Fetch AlphaFold structure prediction metadata for a UniProt accession. ' +
      'Returns the AlphaFoldPrediction object including CIF URL, pLDDT confidence, and model version. ' +
      'Use this to get the cifUrl needed by molbio_open_in_chimerax.',
    inputSchema: {
      type: 'object',
      properties: {
        accession: {
          type: 'string',
          description: 'UniProt accession, e.g. "P42212" (GFP), "P0A9Q9" (LacI).',
        },
      },
      required: ['accession'],
    },
  },
  {
    name: 'molbio_fetch_pdb',
    description:
      'Download PDB-format text for an RCSB PDB entry. ' +
      'Returns the raw PDB file as text. Useful for parsing atom coordinates or feeding to structure viewers.',
    inputSchema: {
      type: 'object',
      properties: {
        pdbId: {
          type: 'string',
          description: 'RCSB PDB entry ID, e.g. "1GFL" (GFP), "1LBG" (LacI).',
        },
      },
      required: ['pdbId'],
    },
  },
  {
    name: 'molbio_gibson_assembly',
    description:
      'Perform an in-silico Gibson Assembly or Golden Gate assembly from multiple DNA fragments. ' +
      'Detects overlapping homology regions or overhangs and assembles them into a single circular construct. ' +
      'Every fragment is its top strand, 5\'→3\', in assembly order. In goldengate mode, a fragment\'s last ' +
      'overhangLength bases must equal the next fragment\'s first overhangLength bases; the product keeps that ' +
      'fusion site once. Do not reverse-complement the downstream site. ' +
      'Returns the assembled plasmid, junction details and exact parent targets. ' +
      'Use path + region for revision-checked source fragments; supplied sequences are unverified input. ' +
      'Set reverseComplement:true on a fragment to reverse its bases and features before checking overlaps. ' +
      'A Gibson product is numbered from its backbone, as in the dialog: the one circular source, or fragments[backboneIndex], read forward; otherwise fragment 1 starts it. ' +
      'The preview lists competingJoins when a mix can make more than one product. ' +
      'Default previews; write:true commits the exact reviewed product with previewReceipt.',
    inputSchema: {
      type: 'object',
      properties: {
        ...CLONING_WRITE_PROPERTIES,
        fragments: {
          type: 'array',
          description: 'Ordered source fragments (path and optional inclusive 1-based region) or unverified supplied sequence fragments.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Optional fragment label.' },
              reverseComplement: { type: 'boolean', description: 'Reverse-complement the selected fragment and flip its features before assembly (after region.strand, when supplied). Default false.' },
              path: { type: 'string', description: 'Exact source note path. Do not combine with sequence/features.' },
              region: { type: 'object', properties: { start: { type: 'integer' }, end: { type: 'integer' }, strand: { type: 'integer', enum: [1, -1] } }, required: ['start', 'end'] },
              sequence: { type: 'string', description: 'DNA sequence of the fragment: top strand, 5\'→3\', in assembly order. In goldengate mode it includes the fusion-site bases at both ends.' },
              features: { type: 'array', description: 'Optional features array.' },
            },
            oneOf: [{ required: ['path'] }, { required: ['sequence'] }],
          },
        },
        mode: {
          type: 'string',
          enum: ['gibson', 'goldengate'],
          description: 'Assembly method. "gibson" (default) uses overlapping homology; "goldengate" joins fragments whose shared fusion site ends one fragment and starts the next, on the same top strand.',
        },
        minOverlap: {
          type: 'number',
          description: 'Minimum overlap length in bp for Gibson assembly. Default: 15.',
        },
        maxOverlap: {
          type: 'number',
          description: 'Maximum overlap length in bp for Gibson assembly. Default: 40.',
        },
        overhangLength: {
          type: 'number',
          description: 'Fusion-site length for Golden Gate assembly. Default: 4.',
        },
        backboneIndex: {
          type: 'integer',
          minimum: 0,
          description: 'Gibson only: index in fragments of the backbone, the dialog\'s Backbone role. Default: the one circular source.',
        },
      },
      required: ['fragments'],
    },
  },
  {
    name: 'molbio_site_directed_mutagenesis',
    description:
      'Preview site-directed mutagenesis on an exact template path or id with expectedRevision from molbio_read_plasmid. ' +
      "Returns the dialog's overlapping mutagenic primers, Tm, warnings, changed coordinates and mutant with remapped features. " +
      "Uses the dialog's fixed flank lengths and 78 °C warning threshold. " +
      'Default previews; write:true commits the exact reviewed product with the unchanged single-use previewReceipt (10 minutes).',
    inputSchema: {
      type: 'object',
      properties: {
        ...CLONING_WRITE_PROPERTIES,
        ...EXACT_PLASMID_TARGET_PROPERTIES,
        ...EXPECTED_REVISION_PROPERTY,
        mutation: {
          description: 'One edit, with inclusive 1-based template coordinates. Insert after position. A/C/G/T only; insertions and deletions are limited to 20 bp.',
          oneOf: [
            { type: 'object', properties: { kind: { const: 'point' }, position: { type: 'integer', minimum: 1 }, newBase: { type: 'string', pattern: '^[ACGTacgt]$' } }, required: ['kind', 'position', 'newBase'], additionalProperties: false },
            { type: 'object', properties: { kind: { const: 'replace' }, position: { type: 'integer', minimum: 1 }, newCodon: { type: 'string', pattern: '^[ACGTacgt]{3}$' } }, required: ['kind', 'position', 'newCodon'], additionalProperties: false },
            { type: 'object', properties: { kind: { const: 'insert' }, position: { type: 'integer', minimum: 1 }, insertion: { type: 'string', pattern: '^[ACGTacgt]{1,20}$' } }, required: ['kind', 'position', 'insertion'], additionalProperties: false },
            { type: 'object', properties: { kind: { const: 'delete' }, start: { type: 'integer', minimum: 1 }, end: { type: 'integer', minimum: 1 } }, required: ['kind', 'start', 'end'], additionalProperties: false },
          ],
        },
      },
      required: ['expectedRevision', 'mutation'],
      anyOf: [{ required: ['path'] }, { required: ['id'] }],
    },
  },
  {
    name: 'molbio_simulate_pcr',
    description:
      'Simulate PCR amplification on a template plasmid using forward and reverse primers. ' +
      'Returns the expected PCR product(s) including sequence, length, and primer binding positions. ' +
      'The template must be a plasmid note in the vault with an attached sequence. Returns exact parent path/id/revision. ' +
      'Default previews; write:true saves productIndex with the previewReceipt.',
    inputSchema: {
      type: 'object',
      properties: {
        ...CLONING_WRITE_PROPERTIES,
        productIndex: { type: 'integer', minimum: 0, description: 'PCR product to save; default 0.' },
        templatePath: { type: 'string', description: 'Exact template note path (alias of path).' },
        templateId: { type: 'string', description: 'Template construct ID (alias of id).' },
        template: {
          type: 'string',
          description: 'Plasmid name to use as template (case-insensitive). Must have a sequence attached.',
        },
        ...EXACT_PLASMID_TARGET_PROPERTIES,
        forwardPrimer: {
          type: 'string',
          description: 'Forward primer sequence (5\' → 3\').',
        },
        reversePrimer: {
          type: 'string',
          description: 'Reverse primer sequence (5\' → 3\'). The bridge automatically takes the reverse complement for binding.',
        },
        maxMismatches: {
          type: 'number',
          description: 'Maximum allowed mismatches for primer binding. Default: 0 (exact match).',
        },
      },
      required: ['forwardPrimer', 'reversePrimer'],
      anyOf: [
        { required: ['template'] },
        { required: ['templatePath'] },
        { required: ['templateId'] },
        { required: ['path'] },
        { required: ['id'] },
      ],
    },
  },
  {
    name: 'molbio_gateway_reaction',
    description: 'Preview a Gateway BP or LR reaction from exact donor/entry and destination/expression note paths. Returns products and exact parent IDs/revisions. Commit with write:true and the unchanged previewReceipt; stale parents return a typed 409.',
    inputSchema: {
      type: 'object',
      properties: {
        ...CLONING_WRITE_PROPERTIES,
        reaction: { type: 'string', enum: ['BP', 'LR'] },
        donorPath: { type: 'string', description: 'BP attB donor or LR attL entry clone note path.' },
        destinationPath: { type: 'string', description: 'BP attP destination or LR attR expression vector note path.' },
      },
      required: ['reaction', 'donorPath', 'destinationPath'],
    },
  },
  {
    name: 'molbio_list_codon_optimizers',
    description:
      'List available codon optimizer presets and codon-usage organism/table ids. ' +
      'Use this before optimize_codons when selecting organisms, built-in presets, or custom registered options.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'molbio_optimize_codons',
    description:
      'Optimize a DNA coding sequence for expression in a target organism using codon usage tables. ' +
      'Provide EITHER "sequence" (raw DNA) OR "plasmid"+"featureIndex" (vault CDS feature) — at least one source is required. ' +
      'Returns the optimized sequence, codon adaptation index (CAI), per-codon substitution details, and ranked candidates when an optimizer/candidate option is supplied.',
    inputSchema: {
      type: 'object',
      properties: {
        sequence: {
          type: 'string',
          description: 'Raw DNA coding sequence to optimize. Provide this OR plasmid+featureIndex.',
        },
        plasmid: {
          type: 'string',
          description: 'Plasmid name (case-insensitive). Use with featureIndex to optimize a specific CDS feature.',
        },
        ...EXACT_PLASMID_TARGET_PROPERTIES,
        featureIndex: {
          type: 'number',
          description: 'Zero-based index of the CDS feature in the plasmid\'s features array.',
        },
        organism: {
          type: 'string',
          description: 'Target organism or codon usage table id. Built-in aliases: "ecoli", "human", "yeast", "mouse", "drosophila"; explicit ids include "ecoli-k12" and "s288c-yeast".',
        },
        avoidRare: {
          type: 'boolean',
          description: 'When true, avoid rare codons (<10% usage frequency). Default: true.',
        },
        optimizer: {
          type: 'string',
          description: 'Optional optimizer id. Built-ins: "classic-best", "synthesis-balanced", "harmonized-usage", "balanced-gc", "low-repeat", "balanced-sampling".',
        },
        preset: {
          type: 'string',
          description: 'Alias for optimizer.',
        },
        candidateCount: {
          type: 'number',
          description: 'Optional ranked candidate count (1-512). Supplying this enables ranked-candidate output.',
        },
        seed: {
          type: 'string',
          description: 'Optional deterministic seed for stochastic optimizers.',
        },
        candidates: {
          type: 'array',
          description: 'Optional externally generated synonymous CDS candidates. MolBio validates, scores, and ranks them with built-in candidates.',
          maxItems: 512,
          items: { type: 'string' },
        },
      },
      required: ['organism'],
      oneOf: [
        {
          required: ['sequence'],
          not: {
            anyOf: [
              { required: ['plasmid'] },
              { required: ['path'] },
              { required: ['id'] },
              { required: ['featureIndex'] },
            ],
          },
        },
        {
          required: ['featureIndex'],
          anyOf: [
            { required: ['plasmid'] },
            { required: ['path'] },
            { required: ['id'] },
          ],
          not: { required: ['sequence'] },
        },
      ],
    },
  },
  {
    name: 'molbio_msa',
    description:
      'Perform a multiple sequence alignment (MSA) of two or more DNA or protein sequences using progressive alignment. ' +
      'Returns aligned sequences, consensus, conservation scores, DNA strand and origin adjustments, and row statistics against row 1 or the consensus with noReference. Row identity compares definite residue pairs and is null if none can be compared. identityWithGaps also counts definite residues opposite gaps. identityWithGapsComparedPositions gives its denominator, which is 0 when the numeric value is a fallback. Top-level identity is the fully conserved fraction, excluding ambiguous columns.',
    inputSchema: {
      type: 'object',
      properties: {
        ...MSA_INPUT_PROPERTIES,
        alphabet: { ...MSA_INPUT_PROPERTIES.alphabet, description: 'Biological alphabet; auto-detected when omitted. Protein uses the UI scoring preset.' },
        options: {
          type: 'object',
          description: 'Optional scoring parameters.',
          properties: {
            matchScore: { type: 'integer', minimum: -10000, maximum: 10000, description: 'Signed score for a match. Default: 2.' },
            mismatchPenalty: { type: 'integer', minimum: -10000, maximum: 10000, description: 'Signed mismatch score (normally non-positive). Default: -1.' },
            gapOpen: { type: 'integer', minimum: -10000, maximum: 0, description: 'Non-positive signed gap-open penalty. Default: -5.' },
            gapExtend: { type: 'integer', minimum: -10000, maximum: 0, description: 'Non-positive signed gap-extension penalty. Default: -1.' },
          },
        },
      },
      required: ['sequences'],
    },
  },
  {
    name: 'molbio_rotate_origin',
    description:
      'Rotate a circular plasmid note so a new position becomes origin 1, shifting the sequence and every feature coordinate; returns the updated summary. Pass expectedRevision from the current note read; stale coordinates fail with a 409-style revision conflict.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Plasmid name (case-insensitive). Ambiguous names return 409 with candidates [{id,name,path}]; retry with an exact path or id.',
        },
        ...EXACT_PLASMID_TARGET_PROPERTIES,
        newOrigin: {
          type: 'number',
          description: 'New origin position (1-based). The sequence will be rotated so that this position becomes position 1.',
        },
      },
      required: ['name', 'newOrigin'],
    },
  },
  {
    name: 'molbio_sequence_edit',
    description:
      'Commit a replace, insert-before, insert-after, or delete in a plasmid sequence note; coordinates are 1-based inclusive and affected features are remapped. Returns the updated note summary and revision. First call molbio_preview_sequence_edit and pass its previewReceipt, or pass expectedRevision from a fresh molbio_read_plasmid; a receipt works once and expires 10 minutes after preview; a used, expired, or stale receipt/revision returns 409 and asks you to preview again.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Plasmid name (case-insensitive). Ambiguous names return 409 with candidates [{id,name,path}]; retry with an exact path or id.',
        },
        ...EXACT_PLASMID_TARGET_PROPERTIES,
        intent: {
          type: 'string',
          enum: ['replace', 'insert-before', 'insert-after', 'delete'],
          description: 'Edit operation to perform.',
        },
        absStart: {
          type: 'number',
          description: '1-based inclusive start position of the affected region.',
        },
        absEnd: {
          type: 'number',
          description: '1-based inclusive end position of the affected region.',
        },
        replacement: {
          type: 'string',
          description: 'New bases (required for replace / insert-before / insert-after; ignored for delete).',
        },
        ...WRITE_PREVIEW_RECEIPT_PROPERTY,
      },
      required: ['name', 'intent', 'absStart', 'absEnd'],
    },
  },
  {
    name: 'molbio_preview_sequence_edit',
    description:
      'Preview a sequence replace, insert-before, insert-after, or delete without changing the note. Returns the affected feature summary, strong source revision, and previewReceipt required by molbio_sequence_edit unless committing with expectedRevision. The receipt works for one commit within 10 minutes.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Plasmid note name.' },
        ...EXACT_PLASMID_TARGET_PROPERTIES,
        intent: { type: 'string', enum: ['replace', 'insert-before', 'insert-after', 'delete'], description: 'Edit operation to preview.' },
        absStart: { type: 'number', description: '1-based inclusive start position.' },
        absEnd: { type: 'number', description: '1-based inclusive end position.' },
        replacement: { type: 'string', description: 'New bases for replace/insert intents.' },
      },
      required: ['name', 'intent', 'absStart', 'absEnd'],
    },
  },
  {
    name: 'molbio_preview_model_sequence_proposal',
    description:
      'Validate and preview local model sequence proposals without mutating the vault. ' +
      'Pass the JSON object emitted by a reviewed model adapter with kind="model-sequence-proposal"; ' +
      'MolBio normalizes each proposal into a sequence-edit request and reports affected feature changes. ' +
      'Apply an accepted proposal with molbio_apply_model_sequence_proposal and write access enabled.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Plasmid name (case-insensitive). Use path/id when duplicate names may exist.',
        },
        path: {
          type: 'string',
          description: 'Optional exact vault path for the target plasmid note.',
        },
        id: {
          type: 'string',
          description: 'Optional stable plasmid id for exact target resolution.',
        },
        proposal: {
          type: 'object',
          description: 'Model adapter JSON output with kind="model-sequence-proposal" and a proposals array.',
        },
      },
      required: ['name', 'proposal'],
    },
  },
  {
    name: 'molbio_apply_model_sequence_proposal',
    description:
      'Apply one reviewed model sequence proposal to a plasmid. ' +
      'The proposal is validated, normalized to a sequence-edit request, and applied atomically through MolBio sequence-edit remapping. ' +
      'Returns the applied proposal summary, updated source revision, and decision report status and path when saved. First preview with molbio_preview_model_sequence_proposal and choose one result. All proposal intents require expectedRevision from molbio_read_plasmid in addition to their source-range precondition. This tool has no portable preview receipt. Bridge writes must be enabled.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Plasmid name (case-insensitive). Use path/id when duplicate names may exist.',
        },
        path: {
          type: 'string',
          description: 'Optional exact vault path for the target plasmid note.',
        },
        id: {
          type: 'string',
          description: 'Optional stable plasmid id for exact target resolution.',
        },
        proposal: {
          type: 'object',
          description: 'Model adapter JSON output with kind="model-sequence-proposal" and a proposals array.',
        },
        index: {
          type: 'number',
          description: 'Zero-based proposal index to apply. Defaults to 0.',
        },
      },
      required: ['name', 'proposal'],
    },
  },
  {
    name: 'molbio_run_model_sequence_proposal',
    description:
      'Run an enabled, agent-visible local module that emits model sequence proposal JSON, then preview the proposals without mutating the vault. ' +
      'Use this for reviewed local adapters such as evo2-sequence-model, carbon-3b-sequence-model, esm-c-protein-model, or esm3-protein-model. ' +
      'The bridge requires local module execution enabled and a module contract with outputArtifactTypes including "model-sequence-proposal".',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Plasmid name (case-insensitive). Use path/id when duplicate names may exist.',
        },
        path: {
          type: 'string',
          description: 'Optional exact vault path for the target plasmid note.',
        },
        plasmidId: {
          type: 'string',
          description: 'Optional stable plasmid id alias for exact target resolution. Sent to the bridge as the id query parameter.',
        },
        id: {
          type: 'string',
          description: 'Stable plasmid id when moduleId is also provided. If moduleId is omitted, this value is used as the module id.',
        },
        moduleId: {
          type: 'string',
          description: 'Module id returned by molbio_list_modules.',
        },
        input: {
          type: 'string',
          description: 'Optional raw adapter input. If omitted for JSON adapters, MolBio builds a plasmid-context JSON request.',
        },
        sequences: {
          type: 'array',
          description: 'Optional sequence objects converted to FASTA before module execution.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              sequence: { type: 'string' },
            },
            required: ['name', 'sequence'],
          },
        },
        json: {
          type: 'object',
          description: 'Optional JSON adapter input. If omitted for JSON adapters, MolBio sends plasmid context, optional task/range, and instructions.',
        },
        task: {
          type: 'string',
          description: 'Optional model task such as fill-sequence, change-sequence, or modify-sequence for default JSON input.',
        },
        range: {
          type: 'object',
          description: 'Optional 1-based inclusive target range for default JSON input.',
          properties: {
            start: { type: 'integer', minimum: 1 },
            end: { type: 'integer', minimum: 1 },
            featureId: { type: 'string', minLength: 1, description: 'Stable feature ID for coding context within the selected range.' },
          },
        },
        featureId: {
          type: 'string', minLength: 1,
          description: 'Alias for range.featureId when range is supplied. A feature ID inside range takes precedence.',
        },
        motifConstraints: {
          ...MODEL_MOTIF_CONSTRAINTS_SCHEMA,
          description: 'Optional motif constraints for the default JSON request and proposal review.',
        },
        constraints: {
          ...MODEL_MOTIF_CONSTRAINTS_SCHEMA,
          description: 'Alias for motifConstraints when motifConstraints is omitted.',
        },
        instructions: {
          type: 'string',
          description: 'Optional adapter instructions for default JSON input.',
        },
        parameters: {
          type: 'object',
          description: 'Optional adapter parameters for default JSON input.',
        },
      },
      required: ['name'],
    },
  },
  {
    name: 'molbio_ligate',
    description:
      'Perform an in-silico restriction ligation of two digest fragments to create a new ' +
      'circular construct. Digests both plasmids with the specified enzymes, selects fragments ' +
      'by index (0-based, sorted by length descending — matching digest output), checks overhang ' +
      'compatibility at both junctions, assembles the combined sequence and remaps features. ' +
      'Returns the planned plasmid, junction info and exact parent targets. Both plasmids must have sequences attached. ' +
      'insertOrientation selects auto (default), forward, or reverse; auto tries reverse only if forward fails. The result reports the placed orientation. ' +
      'Each backbone/insert object requires the source note expectedRevision from molbio_read_plasmid. ' +
      'Default previews; write:true commits the exact reviewed product with previewReceipt.',
    inputSchema: {
      type: 'object',
      properties: {
        backbone: {
          type: 'object',
          description: 'Backbone fragment specification.',
          properties: {
            plasmid: {
              type: 'string',
              description: 'Backbone plasmid name (case-insensitive), e.g. "pUC19".',
            },
            ...EXACT_PLASMID_TARGET_PROPERTIES,
            enzymes: {
              type: 'array',
              items: { type: 'string' },
              description: 'Enzyme names to cut the backbone with, e.g. ["EcoRI", "BamHI"].',
            },
            endEnzymes: { type: 'object', properties: { fivePrime: { type: 'string' }, threePrime: { type: 'string' } }, required: ['fivePrime', 'threePrime'], additionalProperties: false },
            fragmentIndex: {
              type: 'number',
              description: '0-based index of the desired fragment (fragments are sorted by length desc).',
            },
            methylationContext: {
              type: 'string',
              enum: ['unknown', 'dam-methylated', 'dam-unmethylated'],
              description:
                'Backbone DNA dam-methylation state. Defaults to unknown; methylation-dependent cutters require an explicit compatible state.',
            },
            expectedRevision: {
              type: 'string',
              minLength: 1,
              maxLength: 80,
              description:
                'Required revision of this exact backbone note. Read it from molbio_read_plasmid.revision; a revision that no longer matches rejects the ligation before preview.',
            },
          },
          required: ['enzymes', 'expectedRevision'],
          allOf: [{ anyOf: [{ required: ['fragmentIndex'] }, { required: ['endEnzymes'] }] }],
          anyOf: [
            { required: ['plasmid'] },
            { required: ['path'] },
            { required: ['id'] },
          ],
        },
        insert: {
          type: 'object',
          description: 'Insert fragment specification.',
          properties: {
            plasmid: {
              type: 'string',
              description: 'Insert plasmid name (case-insensitive), e.g. "pET-28a".',
            },
            ...EXACT_PLASMID_TARGET_PROPERTIES,
            enzymes: {
              type: 'array',
              items: { type: 'string' },
              description: 'Enzyme names to cut the insert with, e.g. ["EcoRI", "BamHI"].',
            },
            endEnzymes: { type: 'object', properties: { fivePrime: { type: 'string' }, threePrime: { type: 'string' } }, required: ['fivePrime', 'threePrime'], additionalProperties: false },
            fragmentIndex: {
              type: 'number',
              description: '0-based index of the desired fragment (fragments are sorted by length desc).',
            },
            methylationContext: {
              type: 'string',
              enum: ['unknown', 'dam-methylated', 'dam-unmethylated'],
              description:
                'Insert DNA dam-methylation state. Defaults to unknown; methylation-dependent cutters require an explicit compatible state.',
            },
            expectedRevision: {
              type: 'string',
              minLength: 1,
              maxLength: 80,
              description:
                'Required revision of this exact insert note. Read it from molbio_read_plasmid.revision; a revision that no longer matches rejects the ligation before preview.',
            },
          },
          required: ['enzymes', 'expectedRevision'],
          allOf: [{ anyOf: [{ required: ['fragmentIndex'] }, { required: ['endEnzymes'] }] }],
          anyOf: [
            { required: ['plasmid'] },
            { required: ['path'] },
            { required: ['id'] },
          ],
        },
        insertOrientation: {
          type: 'string', enum: ['auto', 'forward', 'reverse'], default: 'auto',
          description: 'Place the insert forward or reverse, or try forward then reverse (auto). Preview and save must use the same choice.',
        },
        ...CLONING_WRITE_PROPERTIES,
        outputName: {
          type: 'string',
          description: 'Name for the new construct note (becomes the filename). E.g. "pUC19-GFP-ligation". Preview binds the exact generated output path.',
        },
        ...IDEMPOTENCY_KEY_PROPERTY,
      },
      required: ['backbone', 'insert', 'outputName'],
    },
  },
  {
    name: 'molbio_run_external_msa',
    description:
      'Align DNA or protein sequences with the external aligner configured in MolBio. ' +
      'Returns aligned sequences, consensus, strand and origin adjustments for DNA, and row statistics against the reference or consensus. This privileged action requires bridge write access.',
    inputSchema: {
      type: 'object',
      properties: MSA_INPUT_PROPERTIES,
      required: ['sequences'],
    },
  },
  {
    name: 'molbio_parse_sanger_trace',
    description:
      'Parse a Sanger sequencing trace from base64-encoded .ab1 binary data. ' +
      'Returns sample name, base calls (with quality scores and peak positions), ' +
      'fluorescence channel data, trace length and the untrusted flag for damaged traces.',
    inputSchema: {
      type: 'object',
      properties: {
        ab1Base64: {
          type: 'string',
          description: 'Base64-encoded content of an .ab1 or .abi Sanger trace file.',
        },
      },
      required: ['ab1Base64'],
    },
  },
  {
    name: 'molbio_list_sanger_traces',
    description:
      'List all Sanger trace files (.ab1 / .abi) in the vault. ' +
      'Returns an array of objects with name, path, and extension.',
    inputSchema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'molbio_align_sanger_trace',
    description:
      'Align the base calls from a Sanger trace against a reference plasmid sequence using Smith-Waterman local alignment. ' +
      'Both the trace file and the reference plasmid must exist in the vault. ' +
      'Searches the whole reference, up to 20,000 bp each for the selected read and reference; larger inputs are rejected without truncation. ' +
      'Returns alignedA, alignedB, score, identity, gaps, alignmentLength, placement (status, reason and competing locus when available), verification and verificationReport. startA/endA and placement.alternative.readStart/readEnd are 1-based inclusive raw trace coordinates on either strand. A circular reviewedSpan can cross the origin.',
    inputSchema: {
      type: 'object',
      properties: {
        traceName: {
          type: 'string',
          description: 'Vault path, file name, or basename (without extension) of the .ab1 or .abi trace, e.g. "sample-01" or "Traces/sample-01.ab1".',
        },
        referencePlasmid: {
          type: 'string',
          description: 'Plasmid name to align against (case-insensitive), e.g. "pUC19".',
        },
        referencePath: {
          type: 'string',
          description: 'Optional exact vault path for the reference plasmid.',
        },
        referenceId: {
          type: 'string',
          description: 'Optional stable id for the reference plasmid.',
        },
        region: {
          type: 'string',
          description: 'Optional base call range to align (1-based inclusive), e.g. "100:600".',
        },
        qualityTrim: {
          type: 'number', minimum: 0, maximum: 99,
          description: 'Phred threshold for trimming low-quality ends before alignment, as the Sanger viewer does. Default 20, or 0 with a region; 0 keeps every base call. The response\'s qualityTrim gives the threshold and the raw trace bases aligned.',
        },
        reviewedSpan: {
          type: 'string',
          description: 'Optional reference bases the verdict covers, e.g. "516..972". On a circular reference "32..11" crosses the origin. Default: the one feature named as an insert, else the whole reference. verification.reviewedSpan reports the span used.',
        },
        decisions: {
          type: 'array',
          description: 'Optional calls on differences from verification.differences. Accept planned clone changes or reject them. A read error needs a second read that calls the reference base, so record it in a Sanger alignment review; this one-read route refuses read-error. Unresolved or rejected differences inside the span keep "Differences found"; the verdict names the verified span and any differences outside it.',
          items: {
            type: 'object',
            properties: {
              difference: { type: 'string', description: 'Difference key, e.g. "716:T>A", "716:T>-" (deletion), or a complete insertion allele such as "715:->G" or "715:->AA" after 715.' },
              decision: { type: 'string', enum: ['accepted', 'rejected'] },
              reason: { type: 'string', description: 'Optional reason, e.g. "planned point mutation".' },
            },
            required: ['difference', 'decision'],
          },
        },
      },
      required: ['traceName'],
      anyOf: [
        { required: ['referencePlasmid'] },
        { required: ['referencePath'] },
        { required: ['referenceId'] },
      ],
    },
  },
  {
    name: "molbio_list_operations",
    description:
      "List all registered bio operations. These are pluggable operations that can be " +
      "added without modifying the core codebase. Returns operation name, description, " +
      "HTTP method, path, and input schema.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "molbio_run_operation",
    description:
      "Run a registered bio operation by name. Use molbio_list_operations first to " +
      "discover available operations and their input schemas. The selected operation defines " +
      "what it changes and returns; follow its previewReceipt, dryRun, write:false, and expectedRevision " +
      "fields when present. This wrapper adds no separate preview receipt.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Operation name (as returned by molbio_list_operations)",
        },
        input: {
          type: "object",
          description: "Input payload matching the operation's inputSchema",
        },
        ...IDEMPOTENCY_KEY_PROPERTY,
      },
      required: ["name"],
    },
  },
  ...NATIVE_WORKFLOW_OPERATION_TOOLS.map(({ operationName: _operationName, ...tool }) => tool),
  {
    name: 'molbio_submit_module_draft',
    description:
      'Changes MolBio plugin settings by staging a local module config as a disabled draft. Returns a draft id, validation state, and next step; approval happens only in MolBio after the user clicks Review. If a connection failure leaves the commit state unknown, retry the same request with the returned idempotencyKey.',
    inputSchema: {
      type: 'object',
      properties: {
        config: {
          type: 'object',
          description: 'Complete schemaVersion 2 local module config. Keep enabled and agentEnabled false.',
          additionalProperties: true,
        },
      },
      required: ['config'],
    },
  },
  {
    name: 'molbio_get_module_draft',
    description:
      'Changes nothing. Reads a submitted MolBio module draft and returns its current review state, exact config, validation errors, probe result, and fixture result; approval happens only in MolBio Module Manager.',
    inputSchema: {
      type: 'object',
      properties: {
        draftId: { type: 'string', description: 'Draft id returned by molbio_submit_module_draft.' },
      },
      required: ['draftId'],
    },
  },
  {
    name: "molbio_list_modules",
    description:
      "List approved, enabled local MolBio adapters available to agents. This changes nothing and returns their execution contracts; module approval happens in MolBio Module Manager.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "molbio_probe_module",
    description:
      "Probe an already approved, enabled local MolBio adapter. Runs its configured probe command and returns current health, security status, contract, errors, and warnings; approval happens in MolBio.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Module id returned by molbio_list_modules." },
      },
      required: ["id"],
    },
  },
  {
    name: "molbio_run_module",
    description:
      "Run an approved, agent-visible local adapter and return its status and bounded output. Provide source with a note path, strong revision, and inclusive range to read current bases in MolBio, or supply raw text, sequences, or JSON. outputPreview identifies complete, truncated, or aliased text fields, with up to 32 KiB of main output. Use report.path when saved to read the complete module output. Reports are requested by default when bridge writes are enabled and support up to 1 MiB of module output. Set saveReport=false for a preview. Approval happens in MolBio.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Module id returned by molbio_list_modules." },
        input: { type: "string", description: "Raw input text for the module." },
        sequences: {
          type: "array",
          description: "Optional sequence objects converted to FASTA before execution.",
          items: {
            type: "object",
            properties: {
              name: { type: "string", minLength: 1, pattern: "\\S" },
              sequence: { type: "string", minLength: 1, pattern: "\\S" },
            },
            required: ["name", "sequence"],
          },
        },
        json: { type: "object", description: "Optional JSON payload converted to input JSON text." },
        source: {
          type: "object",
          description: "Source-bound run. MolBio reads the note and rejects a stale revision before executing.",
          properties: {
            path: { type: "string", description: "Vault-relative source note path." },
            revision: { type: "string", description: "Strong sha256 revision returned by MolBio when the note was read." },
            start: { type: "integer", description: "1-based inclusive first base." },
            end: { type: "integer", description: "1-based inclusive last base; smaller than start crosses a circular origin." },
          },
          required: ["path", "revision", "start", "end"],
        },
        saveLocation: { type: "string", enum: ["beside", "inside"], description: "Save beside the source note or append inside it. Defaults to beside." },
        saveReport: {
          type: "boolean",
          description: "Persist the module run as an operation report when bridge writes are enabled. Defaults to true.",
        },
        write: {
          type: "boolean",
          description: "Alias for saveReport. Set false for an analysis-only preview.",
        },
      },
      required: ["id"],
      oneOf: [
        { required: ["input"] },
        { required: ["sequences"] },
        { required: ["json"] },
        { required: ["source"] },
      ],
    },
  },
  {
    name: 'molbio_design_primers',
    description: 'Preview ranked primer pairs using the primer dialog engine and defaults. Select a plasmid by path or ID and a featureId or 1-based range. Returns Tm, GC, product sizes, warnings, saveRequests and the full-note revision. Save one saveRequest with molbio_add_primer and expectedRevision from this preview.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' }, id: { type: 'string' }, featureId: { type: 'string' },
        range: { type: 'object', properties: { start: { type: 'integer' }, end: { type: 'integer' } }, required: ['start', 'end'] },
        options: { type: 'object', additionalProperties: false, properties: {
          targetTm: { type: 'number', default: 60 }, tmTolerance: { type: 'number', default: 3 },
          minProductSize: { type: 'integer', default: 100 }, maxProductSize: { type: 'integer', default: 3000 },
          lengthRange: { type: 'array', items: { type: 'integer' }, minItems: 2, maxItems: 2, default: [18, 27] },
          primersAtRegionEnds: { type: 'boolean', default: false },
        } },
      },
      allOf: [{ anyOf: [{ required: ['path'] }, { required: ['id'] }] },
        { oneOf: [{ required: ['featureId'] }, { required: ['range'] }] }],
    },
  },
  {
    name: 'molbio_import_trace',
    description: AGENT_OVERWRITE_RULE + ' Import an AB1/ABI trace from a vault path or ab1Base64 with fileName. Preview first (write:false, default), review the companion note and destinations, then repeat with write:true and the unchanged single-use previewReceipt. Keeps raw trace bytes and records Activity. collision defaults to cancel; rename keeps both; overwrite updates importer-owned note fields and requires safe binary overwrite support. referencePath is optional; null clears a prior reference.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' }, ab1Base64: { type: 'string' }, fileName: { type: 'string' },
        name: { type: 'string', description: 'Save as, without extension.' },
        referencePath: { type: ['string', 'null'] },
        collision: { type: 'string', enum: ['cancel', 'rename', 'overwrite'], default: 'cancel' },
        write: { type: 'boolean', default: false }, previewReceipt: { type: 'object' },
        ...IDEMPOTENCY_KEY_PROPERTY,
      },
      oneOf: [{ required: ['path'] }, { required: ['ab1Base64', 'fileName'] }],
    },
  },
  {
    name: 'molbio_list_primers',
    description:
      "List user primers. If no user library exists, the response says how many read-only sample primers are available. Pass library:samples to read them explicitly, or includeRevision:true for a user-library revision envelope.",
    inputSchema: {
      type: 'object',
      properties: {
        library: { type: 'string', enum: ['user', 'samples'], description: 'User primers by default; samples explicitly returns the read-only bundled library.' },
        includeRevision: {
          type: 'boolean',
          description: 'Return a revision envelope to pass to later add or delete calls.',
        },
      },
      required: [],
    },
  },
  {
    name: 'molbio_add_primer',
    description: "Save a designed pair to its plasmid map using {path/id, pair} and expectedRevision from molbio_design_primers, or add a primer to the vault's Primers.md library, computing Tm and GC automatically. Returns the saved primer and library revision. There is no separate preview receipt; use molbio_list_primers with includeRevision:true and pass expectedRevision for an existing library update; omit it only to create a missing library.",
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Designed pair source plasmid path.' },
        id: { type: 'string', description: 'Designed pair source plasmid ID.' },
        pair: { type: 'object', description: 'Unchanged pair from molbio_design_primers.' },
        name: { type: 'string', description: 'Primer label' },
        sequence: { type: 'string', description: "5' to 3' DNA sequence with IUPAC codes" },
        purpose: {
          type: 'string',
          enum: ['forward', 'reverse', 'sequencing', 'cloning', 'other'],
          description: 'Primer purpose (default: forward)',
        },
        note: { type: 'string', description: 'Optional note' },
        ...IDEMPOTENCY_KEY_PROPERTY,
      },
      anyOf: [{ required: ['name', 'sequence'] }, { required: ['path', 'pair', 'expectedRevision'] }, { required: ['id', 'pair', 'expectedRevision'] }],
    },
  },
  {
    name: 'molbio_delete_primer',
    description: "Delete a primer from the vault's Primers.md library by name and return the removed primer plus library revision. There is no separate preview receipt; use molbio_list_primers with includeRevision:true and pass its required expectedRevision to guard deletion.",
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Name of the primer to delete' },
        ...IDEMPOTENCY_KEY_PROPERTY,
      },
      required: ['name'],
    },
  },
  {
    name: 'molbio_nudge_feature',
    description:
      "Shift one feature coordinate on a plasmid note and return the updated feature summary. Pass the current note expectedRevision; stale coordinates fail with a 409-style revision conflict.",
    inputSchema: {
      type: 'object',
      properties: {
        plasmid: { type: 'string', description: 'Plasmid note name' },
        ...EXACT_FEATURE_TARGET_PROPERTIES,
        yamlIndex: { type: 'number', description: '0-based feature index in the YAML block' },
        which: { type: 'string', enum: ['start', 'end'], description: 'Which coordinate to nudge' },
        delta: { type: 'number', description: 'Integer bp offset (e.g. 1, -1, 5)' },
        ...IDEMPOTENCY_KEY_PROPERTY,
      },
      required: ['plasmid', 'yamlIndex', 'which', 'delta'],
    },
  },
  {
    name: 'molbio_reverse_feature_strand',
    description: "Flip a feature's strand in the plasmid note and return its updated summary. Pass the current note expectedRevision; stale source revisions fail with a 409-style conflict.",
    inputSchema: {
      type: 'object',
      properties: {
        plasmid: { type: 'string', description: 'Plasmid note name' },
        ...EXACT_FEATURE_TARGET_PROPERTIES,
        yamlIndex: { type: 'number', description: '0-based feature index' },
        ...IDEMPOTENCY_KEY_PROPERTY,
      },
      required: ['plasmid', 'yamlIndex'],
    },
  },
  {
    name: 'molbio_duplicate_feature',
    description: "Add a copy of a feature, including its coordinates, to the same plasmid note and return the new feature summary. Default name suffix is ' copy' — override via nameSuffix. Pass the current note expectedRevision; stale coordinates fail with a 409-style revision conflict.",
    inputSchema: {
      type: 'object',
      properties: {
        plasmid: { type: 'string', description: 'Plasmid note name' },
        ...EXACT_FEATURE_TARGET_PROPERTIES,
        yamlIndex: { type: 'number', description: '0-based feature index' },
        nameSuffix: { type: 'string', description: "Suffix appended to the duplicated feature's name. Default: ' copy'." },
        ...IDEMPOTENCY_KEY_PROPERTY,
      },
      required: ['plasmid', 'yamlIndex'],
    },
  },
];

// ---------------------------------------------------------------------------
// Tool handlers
// ---------------------------------------------------------------------------

// Shared forwarding path; an injected transport lets handler tests exercise
// MCP -> HTTP parity without binding a local socket.
export async function callAgentWorkflowTool(name, args, request = httpRequest) {
  const routes = { molbio_design_primers: '/primers/design', molbio_import_trace: '/sanger/import' };
  const { idempotencyKey, ...body } = args;
  const r = await request('POST', routes[name], body, { idempotencyKey });
  if (!r.ok) return bridgeError(name, r);
  return jsonResult(r.body);
}

export async function callCloningRouteTool(name, args, request = httpRequest) {
  const routes = {
    molbio_gibson_assembly: '/gibson-assembly',
    molbio_simulate_pcr: '/simulate-pcr',
    molbio_site_directed_mutagenesis: '/site-directed-mutagenesis',
    molbio_gateway_reaction: '/gateway-reaction',
  };
  const { idempotencyKey, ...body } = args;
  const r = await request('POST', routes[name], body, { idempotencyKey, ...(name === 'molbio_site_directed_mutagenesis' ? { extractTransportFields: false } : {}) });
  if (!r.ok) return bridgeError(name, r);
  return jsonResult(r.body);
}

// Injectable transport keeps feature addressing and response/error parity testable without a socket.
export async function callFeatureTranslationTool(args, request = httpRequest, fasta = false) {
  const hasId = typeof args.featureId === 'string' && args.featureId.length > 0;
  const hasIndex = Number.isSafeInteger(args.yamlIndex) && args.yamlIndex >= 0;
  if ((!hasId && !hasIndex) || (args.featureId !== undefined && !hasId)) {
    return errorResult('Pass a non-empty featureId or a non-negative integer yamlIndex.', { code: 'INVALID_INPUT' });
  }
  const r = await request('GET',
    // With both selectors, the yamlIndex picks one row of a duplicated featureId.
    `/plasmids/${encodeURIComponent(args.plasmid ?? '_')}/features/${hasId && !hasIndex ? 'by-id' : args.yamlIndex}/${fasta ? 'fasta' : 'translate'}${featureQuery(args)}`);
  if (!r.ok) return bridgeError(fasta ? 'molbio_extract_feature_fasta' : 'molbio_translate_feature', r);
  return jsonResult(r.body);
}

export function multipartMutationRefusal(name, args) {
  if (!['molbio_create_plasmid', 'molbio_add_feature', 'molbio_edit_feature', 'molbio_delete_feature'].includes(name)) return null;
  const multipart = value => value && typeof value === 'object' && ('multipart' in value || 'parts' in value
    || (typeof value.featureId === 'string' && value.featureId.startsWith('mbj_'))
    || (typeof value.id === 'string' && value.id.startsWith('mbj_'))
    || (Array.isArray(value.features) && value.features.some(multipart)));
  return multipart(args) ? errorResult('Multipart annotations are read-only; export the original or remove the multipart annotations first.', { code: 'READ_ONLY_MULTIPART' }) : null;
}

// The bridge's four team answer classes, said in words beside the HTTP status and code.
const TEAM_INVENTORY_ERROR_HINTS = {
  TEAM_INVENTORY_BAD_REQUEST: 'Bad request: fix the action or its input. Nothing was written.',
  TEAM_INVENTORY_FORBIDDEN: 'Forbidden: the team credential in MOLBIO_TEAM_TOKEN_FILE is missing, unknown or revoked, or its role cannot run this action.',
  TEAM_INVENTORY_REVIEW_REQUIRED: 'Review required: a person must review this in Team inventory before it can go on.',
  TEAM_INVENTORY_INTERNAL: 'Internal error: the authority hit an unexpected error. Its developer console has the detail.',
};

async function handleTool(name, args) {
  if (name === 'molbio_team_inventory') {
    const status = args.action === 'status';
    const response = await httpRequest(status ? 'GET' : 'POST', status ? '/team-inventory/status' : '/team-inventory/action',
      status ? undefined : { action: args.action, input: args.input });
    if (response.ok) return jsonResult(response.body);
    const code = response.body && typeof response.body === 'object' ? response.body.code : undefined;
    return bridgeError(name, response, Object.hasOwn(TEAM_INVENTORY_ERROR_HINTS, code) ? TEAM_INVENTORY_ERROR_HINTS[code] : undefined);
  }
  const multipartRefusal = multipartMutationRefusal(name, args);
  if (multipartRefusal) return multipartRefusal;
  const nativeWorkflowOperation = NATIVE_WORKFLOW_OPERATION_BY_TOOL.get(name);
  if (nativeWorkflowOperation) {
    const payloadRevision = PAYLOAD_REVISION_TOOL_NAMES.has(name);
    const body = payloadRevision && args && typeof args === 'object'
      ? (() => {
        const copy = { ...args };
        delete copy.idempotencyKey;
        return copy;
      })()
      : (args || {});
    const r = await httpRequest(
      "POST",
      `/operations/${encodeURIComponent(nativeWorkflowOperation)}`,
      body,
      payloadRevision
        ? { idempotencyKey: args?.idempotencyKey, extractTransportFields: false }
        : {},
    );
    if (!r.ok) return bridgeError(name, r, `(operation "${nativeWorkflowOperation}")`);
    return jsonResult(r.body);
  }

  switch (name) {
    // --- Read ops ---

    case 'molbio_health': {
      const r = await httpRequest('GET', '/health');
      if (!r.ok) return bridgeError('molbio_health', r);
      return jsonResult(r.body);
    }

    case 'molbio_agent_context': {
      const r = await httpRequest('GET', '/agent-context');
      if (!r.ok) return bridgeError('molbio_agent_context', r);
      return jsonResult(r.body);
    }

    case 'molbio_list_plasmids': {
      const r = await httpRequest('GET', `/plasmids${plasmidQuery(args)}`);
      if (!r.ok) return bridgeError('molbio_list_plasmids', r);
      return jsonResult(r.body);
    }

    case 'molbio_read_plasmid': {
      const { name: pName } = args;
      const r = await httpRequest('GET', `/plasmids/${encodeURIComponent(pName ?? '_')}${plasmidQuery(args)}`);
      if (!r.ok) return bridgeError('molbio_read_plasmid', r);
      return jsonResult(r.body);
    }

    case 'molbio_repair_duplicate_feature_ids': {
      const { name: pName } = args;
      const r = await httpRequest(
        'POST',
        `/plasmids/${encodeURIComponent(pName ?? '_')}/identity/repair${plasmidQuery(args)}`,
        {},
        { idempotencyKey: args.idempotencyKey },
      );
      if (!r.ok) return bridgeError('molbio_repair_duplicate_feature_ids', r);
      return jsonResult(r.body);
    }

    case 'molbio_read_plasmid_raw': {
      const { name: pName } = args;
      const r = await httpRequest(
        'GET',
        `/plasmids/${encodeURIComponent(pName ?? '_')}/raw${plasmidQuery(args)}`,
        undefined,
        { expectJson: false },
      );
      if (!r.ok) return bridgeError('molbio_read_plasmid_raw', r);
      return textResult(r.rawText);
    }

    // --- Write ops ---

    case 'molbio_create_plasmid': {
      const { name: pName, length, topology, features, sequence } = args;
      const body = { name: pName, length };
      if (topology !== undefined) body.topology = topology;
      if (features !== undefined) body.features = features;
      if (sequence !== undefined) body.sequence = sequence;
      if (!body.topology) body.topology = "circular";
      const r = await httpRequest('POST', '/plasmids', body, { idempotencyKey: args.idempotencyKey });
      if (!r.ok) return bridgeError('molbio_create_plasmid', r);
      return jsonResult(r.body);
    }

    case 'molbio_rename_plasmid': {
      const { name: pName, newName } = args;
      const r = await httpRequest(
        'PUT',
        `/plasmids/${encodeURIComponent(pName ?? '_')}${plasmidQuery(args)}`,
        { newName },
        { idempotencyKey: args.idempotencyKey },
      );
      if (!r.ok) return bridgeError('molbio_rename_plasmid', r);
      return jsonResult(r.body);
    }

    case 'molbio_delete_plasmid': {
      const { name: pName } = args;
      const r = await httpRequest(
        'DELETE',
        `/plasmids/${encodeURIComponent(pName ?? '_')}${plasmidQuery(args)}`,
        undefined,
        { idempotencyKey: args.idempotencyKey },
      );
      if (!r.ok) return bridgeError('molbio_delete_plasmid', r);
      return jsonResult(r.body);
    }

    case 'molbio_add_feature': {
      const { plasmid, name: fName, start, end, strand, type } = args;
      const body = { name: fName, start, end, strand, type };
      // Convert numeric strand (1/-1/0) to the string form the HTTP bridge expects.
      if ([1, -1, 0].includes(body.strand)) {
        body.strand = body.strand === -1 ? '-' : body.strand === 0 ? '0' : '+';
      }
      if (args.color !== undefined) body.color = args.color;
      const r = await httpRequest(
        'POST',
        `/plasmids/${encodeURIComponent(plasmid ?? '_')}/features${plasmidQuery(args)}`,
        body,
        { idempotencyKey: args.idempotencyKey },
      );
      if (!r.ok) return bridgeError('molbio_add_feature', r);
      return jsonResult(r.body);
    }

    case 'molbio_preview_feature_edit':
    case 'molbio_edit_feature': {
      const { plasmid, yamlIndex, name: fName, start, end, strand, type } = args;
      const body = { name: fName, start, end, strand, type, mode: args.mode, previewReceipt: args.previewReceipt };
      // Convert numeric strand (1/-1/0) to the string form the HTTP bridge expects.
      if ([1, -1, 0].includes(body.strand)) {
        body.strand = body.strand === -1 ? '-' : body.strand === 0 ? '0' : '+';
      }
      for (const key of ['color', 'shape', 'source', 'notes', 'uniprot']) if (args[key] !== undefined) body[key] = args[key];
      const r = await httpRequest(
        name === 'molbio_preview_feature_edit' ? 'POST' : 'PUT',
        `/plasmids/${encodeURIComponent(plasmid ?? '_')}/features/${yamlIndex ?? 'by-id'}${name === 'molbio_preview_feature_edit' ? '/preview' : ''}${featureQuery(args)}`,
        body,
        { idempotencyKey: args.idempotencyKey },
      );
      if (!r.ok) return bridgeError(name, r);
      return jsonResult(r.body);
    }

    case 'molbio_delete_feature': {
      const { plasmid, yamlIndex } = args;
      const r = await httpRequest(
        'DELETE',
        `/plasmids/${encodeURIComponent(plasmid ?? '_')}/features/${yamlIndex ?? 'by-id'}${featureQuery(args)}`,
        undefined,
        { idempotencyKey: args.idempotencyKey },
      );
      if (!r.ok) return bridgeError('molbio_delete_feature', r);
      return jsonResult(r.body ?? { ok: true, deleted: yamlIndex });
    }

    // --- Bio-operation read ops ---

    case 'molbio_list_restriction_enzymes': {
      const r = await httpRequest('GET', '/restriction/enzymes');
      if (!r.ok) return bridgeError('molbio_list_restriction_enzymes', r);
      return jsonResultWithRevision(r);
    }

    case 'molbio_save_custom_restriction_enzyme': {
      const { name, recognition, overhang, topCutOffset, bottomCutOffset, typeIIs } = args;
      const body = {
        name,
        recognition,
        overhang,
        ...(topCutOffset !== undefined ? { topCutOffset } : {}),
        ...(bottomCutOffset !== undefined ? { bottomCutOffset } : {}),
        ...(typeIIs ? { typeIIs } : {}),
      };
      const r = await httpRequest('POST', '/restriction/enzymes', body);
      if (!r.ok) return bridgeError('molbio_save_custom_restriction_enzyme', r);
      return jsonResultWithRevision(r);
    }

    case 'molbio_delete_custom_restriction_enzyme': {
      const { name } = args;
      const r = await httpRequest('DELETE', `/restriction/enzymes/${encodeURIComponent(name)}`);
      if (!r.ok) return bridgeError('molbio_delete_custom_restriction_enzyme', r);
      return jsonResultWithRevision(r);
    }

    case 'molbio_list_enzyme_sets': {
      const r = await httpRequest('GET', '/restriction/enzyme-sets');
      if (!r.ok) return bridgeError('molbio_list_enzyme_sets', r);
      return jsonResultWithRevision(r);
    }

    case 'molbio_save_enzyme_set': {
      const { name, enzymes } = args;
      const r = await httpRequest('POST', '/restriction/enzyme-sets', { name, enzymes });
      if (!r.ok) return bridgeError('molbio_save_enzyme_set', r);
      return jsonResultWithRevision(r);
    }

    case 'molbio_delete_enzyme_set': {
      const { name } = args;
      const r = await httpRequest('DELETE', `/restriction/enzyme-sets/${encodeURIComponent(name)}`);
      if (!r.ok) return bridgeError('molbio_delete_enzyme_set', r);
      return jsonResultWithRevision(r);
    }

    case 'molbio_restriction_sites': {
      const { plasmid, enzymes, savedEnzymeSet, enzymeSet, includeSelection } = args;
      let path = `/plasmids/${encodeURIComponent(plasmid ?? '_')}/restriction-sites`;
      const params = new URLSearchParams();
      if (enzymes !== undefined) params.set('enzymes', enzymes);
      if (savedEnzymeSet !== undefined) params.set('savedEnzymeSet', savedEnzymeSet);
      if (enzymeSet !== undefined) params.set('enzymeSet', enzymeSet);
      if (includeSelection === true || savedEnzymeSet !== undefined || enzymeSet !== undefined) {
        params.set('includeSelection', 'true');
      }
      addPlasmidTargetParams(params, args);
      const qs = params.toString();
      if (qs) path += `?${qs}`;
      const r = await httpRequest('GET', path);
      if (!r.ok) return bridgeError('molbio_restriction_sites', r);
      return jsonResult(r.body);
    }

    case 'molbio_digest': {
      // Transport-only target/idempotency fields stay outside the strict body.
      const { plasmid, path, id, idempotencyKey, ...body } = args;
      const r = await httpRequest('POST', `/plasmids/${encodeURIComponent(plasmid ?? '_')}/digest${plasmidQuery(args)}`, body);
      if (!r.ok) return bridgeError('molbio_digest', r);
      return jsonResult(r.body);
    }

    case 'molbio_translate_feature':
      return callFeatureTranslationTool(args);
    case 'molbio_extract_feature_fasta':
      return callFeatureTranslationTool(args, httpRequest, true);

    case 'molbio_translate': {
      const { plasmid, start, end, strand } = args;
      const r = await httpRequest(
        'POST',
        `/plasmids/${encodeURIComponent(plasmid ?? '_')}/translate${plasmidQuery(args)}`,
        { start, end, strand },
      );
      if (!r.ok) return bridgeError('molbio_translate', r);
      return jsonResult(r.body);
    }

    case 'molbio_gc_content': {
      const { plasmid, start, end } = args;
      const params = new URLSearchParams();
      if (start !== undefined) params.set('start', String(start));
      if (end !== undefined) params.set('end', String(end));
      addPlasmidTargetParams(params, args);
      const qs = params.toString();
      const path = `/plasmids/${encodeURIComponent(plasmid ?? '_')}/gc${qs ? '?' + qs : ''}`;
      const r = await httpRequest('GET', path);
      if (!r.ok) return bridgeError('molbio_gc_content', r);
      return jsonResult(r.body);
    }

    case 'molbio_find_orfs': {
      const { plasmid, minLength, geneticCode, allowAlternativeStarts } = args;
      const params = new URLSearchParams();
      if (minLength !== undefined) params.set('minLength', String(minLength));
      if (geneticCode !== undefined) params.set('geneticCode', String(geneticCode));
      if (allowAlternativeStarts !== undefined) params.set('allowAlternativeStarts', String(allowAlternativeStarts));
      addPlasmidTargetParams(params, args);
      const qs = params.toString();
      const path = `/plasmids/${encodeURIComponent(plasmid ?? '_')}/orfs${qs ? '?' + qs : ''}`;
      const r = await httpRequest('GET', path);
      if (!r.ok) return bridgeError('molbio_find_orfs', r);
      return jsonResult(r.body);
    }

    case 'molbio_export_genbank': {
      const { plasmid } = args;
      const params = new URLSearchParams();
      addPlasmidTargetParams(params, args);
      if (args.representation) params.set('representation', args.representation);
      const query = params.toString();
      const r = await httpRequest(
        'GET',
        `/plasmids/${encodeURIComponent(plasmid ?? '_')}/genbank${query ? `?${query}` : ''}`,
        undefined,
        { expectJson: false },
      );
      if (!r.ok) return bridgeError('molbio_export_genbank', r);
      const result = textResult(r.rawText);
      if (r.genbankDisclosure) result.content.push({ type: 'text', text: r.genbankDisclosure });
      return result;
    }

    case 'molbio_create_canvas': {
      const {
        source,
        sourcePath,
        sourceId,
        destination,
        destinationPath,
        destinationId,
        overviewPlasmids,
        workflow,
        enzymes,
        canvasName,
      } = args;
      const body = {};
      if (source !== undefined) body.source = source;
      if (sourcePath !== undefined) body.sourcePath = sourcePath;
      if (sourceId !== undefined) body.sourceId = sourceId;
      if (destination !== undefined) body.destination = destination;
      if (destinationPath !== undefined) body.destinationPath = destinationPath;
      if (destinationId !== undefined) body.destinationId = destinationId;
      if (overviewPlasmids !== undefined) body.overviewPlasmids = overviewPlasmids;
      if (workflow !== undefined) body.workflow = workflow;
      if (enzymes !== undefined) body.enzymes = enzymes;
      if (canvasName !== undefined) body.canvasName = canvasName;
      const r = await httpRequest(
        'POST',
        '/canvas/cloning-strategy',
        body,
        { idempotencyKey: args.idempotencyKey },
      );
      if (!r.ok) return bridgeError('molbio_create_canvas', r);
      return jsonResult(r.body);
    }

    case 'molbio_import_fasta': {
      const { content, filename, topology, recordIndex } = args;
      const body = { content };
      if (filename !== undefined) body.filename = filename;
      if (topology !== undefined) body.topology = topology;
      if (recordIndex !== undefined) body.recordIndex = recordIndex;
      const r = await httpRequest('POST', '/import/fasta', body);
      if (!r.ok) return bridgeError('molbio_import_fasta', r);
      return jsonResult(r.body);
    }

    case 'molbio_import_genbank': {
      const { content, filename, source } = args;
      const body = { content };
      if (filename !== undefined) body.filename = filename;
      if (source !== undefined) body.source = source;
      const r = await httpRequest('POST', '/import/genbank', body);
      if (!r.ok) return bridgeError('molbio_import_genbank', r);
      return jsonResult(r.body);
    }

    case 'molbio_snapshot': {
      const { name: pName, filename } = args;
      const body = {};
      if (filename !== undefined) body.filename = filename;
      const r = await httpRequest(
        'POST',
        `/plasmids/${encodeURIComponent(pName ?? '_')}/snapshot${plasmidQuery(args)}`,
        Object.keys(body).length > 0 ? body : undefined,
        { idempotencyKey: args.idempotencyKey },
      );
      if (!r.ok) return bridgeError('molbio_snapshot', r);
      return jsonResult(r.body);
    }

    case 'molbio_align': {
      const { seqA, seqB, mode } = args;
      const body = { seqA, seqB };
      if (mode !== undefined) body.mode = mode;
      const r = await httpRequest('POST', '/align', body);
      if (!r.ok) return bridgeError('molbio_align', r);
      return jsonResult(r.body);
    }

    case 'molbio_compare_maps': {
      const { plasmids, enzymeSet, savedEnzymeSet } = args;
      const body = { plasmids };
      if (enzymeSet !== undefined) body.enzymeSet = enzymeSet;
      if (savedEnzymeSet !== undefined) body.savedEnzymeSet = savedEnzymeSet;
      const r = await httpRequest('POST', '/batch/compare-maps', body);
      if (!r.ok) return bridgeError('molbio_compare_maps', r);
      return jsonResult(r.body);
    }

    case 'molbio_batch_digest': {
      const { plasmids, enzymes, savedEnzymeSet, methylationContext, hostMethylation } = args;
      const body = { plasmids };
      if (enzymes !== undefined) body.enzymes = enzymes;
      if (savedEnzymeSet !== undefined) body.savedEnzymeSet = savedEnzymeSet;
      if (methylationContext !== undefined) body.methylationContext = methylationContext;
      if (hostMethylation !== undefined) body.hostMethylation = hostMethylation;
      const r = await httpRequest('POST', '/batch/digest', body);
      if (!r.ok) return bridgeError('molbio_batch_digest', r);
      return jsonResult(r.body);
    }

    case 'molbio_find_plasmids_with_site': {
      const { enzyme } = args;
      const r = await httpRequest('POST', '/batch/find-site', { enzyme });
      if (!r.ok) return bridgeError('molbio_find_plasmids_with_site', r);
      return jsonResult(r.body);
    }

    case 'molbio_lookup_protein': {
      const { gene, taxId } = args;
      const params = new URLSearchParams();
      params.set('gene', gene);
      if (taxId !== undefined) params.set('taxId', String(taxId));
      const r = await httpRequest('GET', `/protein/lookup?${params.toString()}`);
      if (!r.ok) return bridgeError('molbio_lookup_protein', r);
      return jsonResult(r.body);
    }

    case 'molbio_open_in_chimerax': {
      const { cifUrl, isAlphaFold } = args;
      if (typeof cifUrl !== 'string' || cifUrl.trim().length === 0) {
        return errorResult('cifUrl is required and must be a non-empty string.');
      }
      // Bridge's canonicalizer also vets this, but we surface a clearer error
      // to MCP callers and avoid wasting a privileged round-trip on bad input.
      try {
        const parsed = new URL(cifUrl);
        if (parsed.protocol !== 'https:') {
          return errorResult(`cifUrl must use https: (got ${parsed.protocol}).`);
        }
      } catch {
        // Do not echo malformed URLs: they may contain credentials, query
        // tokens, or other caller-controlled sensitive material.
        return errorResult('cifUrl is not a valid URL.');
      }
      const body = { cifUrl };
      if (isAlphaFold !== undefined) body.isAlphaFold = isAlphaFold;
      const r = await httpRequest('POST', '/protein/open-chimerax', body);
      if (!r.ok) return bridgeError('molbio_open_in_chimerax', r);
      return jsonResult(r.body);
    }

    case 'molbio_fetch_alphafold': {
      const { accession } = args;
      const r = await httpRequest('GET', `/protein/alphafold/${encodeURIComponent(accession)}`);
      if (!r.ok) return bridgeError('molbio_fetch_alphafold', r);
      return jsonResult(r.body);
    }

    case 'molbio_fetch_pdb': {
      const { pdbId } = args;
      const r = await httpRequest(
        'GET',
        `/protein/pdb/${encodeURIComponent(pdbId)}`,
        undefined,
        { expectJson: false },
      );
      if (!r.ok) return bridgeError('molbio_fetch_pdb', r);
      return { content: [{ type: 'text', text: r.rawText }] };
    }

    case 'molbio_ligate': {
      const { backbone, insert, outputName, insertOrientation, write, previewReceipt } = args;
      // Ligation is a two-source mutation. Keep each expectedRevision nested
      // with its source; the CallTool handler rejects a top-level validator
      // before /ligate can receive an ambiguous If-Match header.
      const body = { backbone, insert, outputName, ...(write !== undefined ? { write } : {}),
        ...(insertOrientation !== undefined ? { insertOrientation } : {}),
        ...(previewReceipt !== undefined ? { previewReceipt } : {}) };
      const r = await httpRequest('POST', '/ligate', body, { idempotencyKey: args.idempotencyKey });
      if (!r.ok) return bridgeError('molbio_ligate', r);
      return jsonResult(r.body);
    }

    case 'molbio_design_primers':
    case 'molbio_import_trace':
      return callAgentWorkflowTool(name, args);

    case 'molbio_gibson_assembly':
    case 'molbio_simulate_pcr':
    case 'molbio_site_directed_mutagenesis':
    case 'molbio_gateway_reaction': {
      return callCloningRouteTool(name, args);
    }

    case 'molbio_list_codon_optimizers': {
      const r = await httpRequest('GET', '/codon-optimization');
      if (!r.ok) return bridgeError('molbio_list_codon_optimizers', r);
      return jsonResult(r.body);
    }

    case 'molbio_optimize_codons': {
      const { sequence, plasmid: pName, path, id, featureIndex, organism, avoidRare, optimizer, preset, candidateCount, seed, candidates } = args;
      const hasSequence = sequence !== undefined;
      const hasPlasmidName = pName !== undefined || path !== undefined || id !== undefined;
      const hasFeatureIndex = featureIndex !== undefined;
      const hasAnyPlasmidSource = hasPlasmidName || hasFeatureIndex;
      const hasFullPlasmidSource = hasPlasmidName && hasFeatureIndex;
      if ((hasSequence && hasAnyPlasmidSource) || (!hasSequence && !hasFullPlasmidSource)) {
        return errorResult('Provide either "sequence" or "plasmid"+"featureIndex", not both.');
      }
      const body = { organism };
      if (sequence !== undefined) body.sequence = sequence;
      if (pName !== undefined) body.plasmid = pName;
      if (path !== undefined) body.path = path;
      if (id !== undefined) body.id = id;
      if (featureIndex !== undefined) body.featureIndex = featureIndex;
      if (avoidRare !== undefined) body.avoidRare = avoidRare;
      if (optimizer !== undefined) body.optimizer = optimizer;
      if (preset !== undefined) body.preset = preset;
      if (candidateCount !== undefined) body.candidateCount = candidateCount;
      if (seed !== undefined) body.seed = seed;
      if (candidates !== undefined) body.candidates = candidates;
      const r = await httpRequest('POST', '/optimize-codons', body);
      if (!r.ok) return bridgeError('molbio_optimize_codons', r);
      return jsonResult(r.body);
    }

    case 'molbio_msa': {
      const { sequences, options, alphabet, reference, noReference } = args;
      const body = { sequences };
      if (alphabet !== undefined) body.alphabet = alphabet;
      if (reference !== undefined) body.reference = reference;
      if (noReference !== undefined) body.noReference = noReference;
      if (options !== undefined) body.options = options;
      const r = await httpRequest('POST', '/msa', body);
      if (!r.ok) return bridgeError('molbio_msa', r);
      return jsonResult(r.body);
    }

    case 'molbio_rotate_origin': {
      const { name: pName, newOrigin } = args;
      const body = { newOrigin };
      const r = await httpRequest('POST', `/plasmids/${encodeURIComponent(pName ?? '_')}/rotate${plasmidQuery(args)}`, body);
      if (!r.ok) return bridgeError('molbio_rotate_origin', r);
      return jsonResult(r.body);
    }

    case 'molbio_sequence_edit': {
      const { name: pName, intent, absStart, absEnd, replacement } = args;
      const body = { intent, absStart, absEnd };
      if (intent !== 'delete' && replacement !== undefined) body.replacement = replacement;
      if (args.previewReceipt !== undefined) body.previewReceipt = args.previewReceipt;
      const r = await httpRequest('POST', `/plasmids/${encodeURIComponent(pName ?? '_')}/sequence-edit${plasmidQuery(args)}`, body);
      if (!r.ok) return bridgeError('molbio_sequence_edit', r);
      return jsonResult(r.body);
    }

    case 'molbio_preview_sequence_edit': {
      const { name: pName, intent, absStart, absEnd, replacement } = args;
      const body = { intent, absStart, absEnd };
      if (intent !== 'delete' && replacement !== undefined) body.replacement = replacement;
      const r = await httpRequest('POST', `/plasmids/${encodeURIComponent(pName ?? '_')}/sequence-edit/preview${plasmidQuery(args)}`, body);
      if (!r.ok) return bridgeError('molbio_preview_sequence_edit', r);
      return jsonResultWithRevision(r);
    }

    case 'molbio_preview_model_sequence_proposal': {
      const { name: pName, proposal } = args;
      const r = await httpRequest('POST', `/plasmids/${encodeURIComponent(pName ?? '_')}/model-sequence-proposal/preview${modelProposalQuery(args)}`, proposal);
      if (!r.ok) return bridgeError('molbio_preview_model_sequence_proposal', r);
      return jsonResult(r.body);
    }

    case 'molbio_apply_model_sequence_proposal': {
      const { name: pName, proposal, index } = args;
      const body = { proposal };
      if (index !== undefined) body.index = index;
      const r = await httpRequest('POST', `/plasmids/${encodeURIComponent(pName ?? '_')}/model-sequence-proposal/apply${modelProposalQuery(args)}`, body);
      if (!r.ok) return bridgeError('molbio_apply_model_sequence_proposal', r);
      return jsonResult(r.body);
    }

    case 'molbio_run_model_sequence_proposal': {
      const {
        name: pName, id, moduleId, input, sequences, json, task, range, featureId,
        motifConstraints, constraints, instructions, parameters,
      } = args;
      const selectedModuleId = moduleId || id;
      if (!selectedModuleId) return errorResult('Pass moduleId for the reviewed model adapter.', { code: 'INVALID_INPUT', status: 400 });
      const body = {
        moduleId: selectedModuleId, input, sequences, json, task, range, featureId,
        motifConstraints, constraints, instructions, parameters,
      };
      const targetQuery = modelProposalQuery({
        path: args.path,
        id: moduleId ? id : undefined,
        plasmidId: args.plasmidId,
      });
      const r = await httpRequest('POST', `/plasmids/${encodeURIComponent(pName ?? '_')}/model-sequence-proposal/run-module-preview${targetQuery}`, body);
      if (!r.ok) return bridgeError('molbio_run_model_sequence_proposal', r, `(module "${selectedModuleId}")`);
      return jsonResult(r.body);
    }

    case 'molbio_run_external_msa': {
      const { sequences, alphabet, reference, noReference } = args;
      const r = await httpRequest('POST', '/msa/external', { sequences, alphabet, reference, noReference });
      if (!r.ok) return bridgeError('molbio_run_external_msa', r);
      return jsonResult(r.body);
    }

    case 'molbio_parse_sanger_trace': {
      const { ab1Base64 } = args;
      const r = await httpRequest('POST', '/sanger/parse', { ab1Base64 });
      if (!r.ok) return bridgeError('molbio_parse_sanger_trace', r);
      return jsonResult(r.body);
    }

    case 'molbio_list_sanger_traces': {
      const r = await httpRequest('GET', '/sanger');
      if (!r.ok) return bridgeError('molbio_list_sanger_traces', r);
      return jsonResult(r.body);
    }

    case 'molbio_align_sanger_trace': {
      const { traceName, referencePlasmid, referencePath, referenceId, region, qualityTrim, reviewedSpan, decisions } = args;
      const r = await httpRequest('POST', '/sanger/align', {
        traceName, referencePlasmid, referencePath, referenceId, region, qualityTrim, reviewedSpan, decisions,
      });
      if (!r.ok) return bridgeError('molbio_align_sanger_trace', r);
      return jsonResult(r.body);
    }

    case "molbio_list_operations": {
      const r = await httpRequest("GET", "/operations");
      if (!r.ok) return bridgeError('molbio_list_operations', r);
      return { content: [{ type: "text", text: JSON.stringify(r.body, null, 2) }] };
    }

    case "molbio_run_operation": {
      const { name, input, idempotencyKey } = args;
      if (!name) throw new Error("name is required");
      const r = await httpRequest(
        "POST",
        `/operations/${encodeURIComponent(name)}`,
        input || {},
        // `input` is an operation payload, not the top-level MCP envelope.
        // Do not reinterpret fields inside it as transport metadata.
        { idempotencyKey, extractTransportFields: false },
      );
      if (!r.ok) return bridgeError('molbio_run_operation', r, `(operation "${name}")`);
      return { content: [{ type: "text", text: JSON.stringify(r.body, null, 2) }] };
    }

    case "molbio_submit_module_draft": {
      const { config } = args;
      if (!config || typeof config !== 'object' || Array.isArray(config)) {
        throw new Error('config must be a module config object');
      }
      const r = await httpRequest('POST', '/modules/drafts', { config });
      if (!r.ok) return bridgeError('molbio_submit_module_draft', r);
      return jsonResult(r.body);
    }

    case "molbio_get_module_draft": {
      const { draftId } = args;
      if (!draftId) throw new Error('draftId is required');
      const r = await httpRequest('GET', `/modules/drafts/${encodeURIComponent(draftId)}`);
      if (!r.ok) return bridgeError('molbio_get_module_draft', r, `(draft "${draftId}")`);
      return jsonResult(r.body);
    }

    case "molbio_list_modules": {
      const r = await httpRequest("GET", "/modules");
      if (!r.ok) return bridgeError('molbio_list_modules', r);
      return jsonResult(r.body);
    }

    case "molbio_probe_module": {
      const { id } = args;
      if (!id) throw new Error("id is required");
      const r = await httpRequest("POST", `/modules/${encodeURIComponent(id)}/probe`, {});
      if (!r.ok) return bridgeError('molbio_probe_module', r, `(module "${id}")`);
      return jsonResult(r.body);
    }

    case "molbio_run_module": {
      const { id, input, sequences, json, source, saveLocation, saveReport, write } = args;
      if (!id) throw new Error("id is required");
      const body = { input, sequences, json, source, saveLocation, saveReport, write };
      const r = await httpRequest("POST", `/modules/${encodeURIComponent(id)}/run?response=compact`, body);
      if (!r.ok) return bridgeError('molbio_run_module', r, `(module "${id}")`);
      // Older bridges return the full result if it fits their transport limit.
      return jsonResult(compactModuleRunResult(r.body));
    }

    case 'molbio_list_primers': {
      const r = await httpRequest('GET', '/primers' + (args.library !== undefined ? '?library=' + encodeURIComponent(args.library) : ''));
      if (!r.ok) return bridgeError('molbio_list_primers', r);
      if (args.library === 'samples') return jsonResult(r.body);
      if (r.primerLibrary) return jsonResult({ primers: r.body, count: Array.isArray(r.body) ? r.body.length : 0, library: 'user', message: r.primerLibrary, ...(r.revision ? { revision: r.revision } : {}) });
      if (args.includeRevision === true) {
        return jsonResult({
          primers: Array.isArray(r.body) ? r.body : [],
          count: Array.isArray(r.body) ? r.body.length : 0,
          ...(r.revision ? { revision: r.revision } : {}),
        });
      }
      return jsonResult(r.body);
    }

    case 'molbio_add_primer': {
      const { expectedRevision, idempotencyKey, ...body } = args;
      const r = await httpRequest('POST', '/primers', body, { idempotencyKey: args.idempotencyKey });
      if (!r.ok) return bridgeError('molbio_add_primer', r);
      return jsonResultWithRevision(r);
    }

    case 'molbio_delete_primer': {
      const { name } = args;
      const r = await httpRequest(
        'DELETE',
        `/primers/${encodeURIComponent(name)}`,
        undefined,
        { idempotencyKey: args.idempotencyKey },
      );
      if (!r.ok) return bridgeError('molbio_delete_primer', r);
      return jsonResultWithRevision(r);
    }

    case 'molbio_nudge_feature': {
      const { plasmid, yamlIndex, which, delta } = args;
      const r = await httpRequest(
        'POST',
        `/plasmids/${encodeURIComponent(plasmid ?? '_')}/features/${yamlIndex ?? 'by-id'}/nudge${featureQuery(args)}`,
        { which, delta },
        { idempotencyKey: args.idempotencyKey },
      );
      if (!r.ok) return bridgeError('molbio_nudge_feature', r);
      return jsonResult(r.body);
    }

    case 'molbio_reverse_feature_strand': {
      const { plasmid, yamlIndex } = args;
      const r = await httpRequest(
        'POST',
        `/plasmids/${encodeURIComponent(plasmid ?? '_')}/features/${yamlIndex ?? 'by-id'}/reverse-strand${featureQuery(args)}`,
        {},
        { idempotencyKey: args.idempotencyKey },
      );
      if (!r.ok) return bridgeError('molbio_reverse_feature_strand', r);
      return jsonResult(r.body);
    }

    case 'molbio_duplicate_feature': {
      const { plasmid, yamlIndex, nameSuffix } = args;
      const body = {};
      if (nameSuffix !== undefined) body.nameSuffix = nameSuffix;
      const r = await httpRequest(
        'POST',
        `/plasmids/${encodeURIComponent(plasmid ?? '_')}/features/${yamlIndex ?? 'by-id'}/duplicate${featureQuery(args)}`,
        body,
        { idempotencyKey: args.idempotencyKey },
      );
      if (!r.ok) return bridgeError('molbio_duplicate_feature', r);
      return jsonResult(r.body);
    }

    default:
      return errorResult(`Unknown tool: ${name}`);
  }
}

// ---------------------------------------------------------------------------
// Server bootstrap
// ---------------------------------------------------------------------------

const server = new Server(
  { name: 'obsidian-molbio', version: '1.0.0' },
  { capabilities: { tools: {} } },
);

// Every tool accepts the same retry-correlation field. Read-only bridge calls
// ignore it; mutating routes receive it automatically through AsyncLocalStorage
// in httpRequest(). Compare-and-swap is deliberately narrower: only routes
// with one explicit target revision (plasmid notes, Primers.md, or plugin
// restriction settings) advertise the transport field. Registered operation
// aliases are a separate capability because the operation endpoint may accept
// or explicitly reject CAS based on the operation's target contract.
const NOTE_REVISION_TOOL_NAMES = new Set([
  'molbio_snapshot',
  'molbio_create_canvas',
  'molbio_rename_plasmid',
  'molbio_delete_plasmid',
  'molbio_preview_sequence_edit',
  'molbio_preview_feature_edit',
  'molbio_add_feature',
  'molbio_edit_feature',
  'molbio_delete_feature',
  'molbio_rotate_origin',
  'molbio_sequence_edit',
  'molbio_apply_model_sequence_proposal',
  'molbio_nudge_feature',
  'molbio_reverse_feature_strand',
  'molbio_duplicate_feature',
  'molbio_repair_duplicate_feature_ids',
  'molbio_add_primer',
  'molbio_delete_primer',
  'molbio_save_custom_restriction_enzyme',
  'molbio_delete_custom_restriction_enzyme',
  'molbio_save_enzyme_set',
  'molbio_delete_enzyme_set',
]);
const OPERATION_REVISION_TOOL_NAMES = new Set([
  'molbio_run_operation',
  // Keep this list aligned with registered operations that declare a source
  // CAS policy. The generic runner remains available for newly registered
  // operations; the bridge explicitly rejects unsupported validators.
  'molbio_canvas_strategy_emit',
  'molbio_artifact_register',
  'molbio_operation_report_create',
  'molbio_excalidraw_emit_plasmid',
  'molbio_excalidraw_emit_graph',
  'molbio_excalidraw_emit_connections',
  'molbio_excalidraw_emit_inventory',
  'molbio_golden_gate_create_construct',
]);
// These operations validate a revision against source bytes carried in the
// operation payload itself. Their `expectedRevision` is not an HTTP If-Match
// validator and must remain in the JSON body.
const PAYLOAD_REVISION_TOOL_NAMES = new Set([
  'molbio_site_directed_mutagenesis',
  'molbio_inventory_item_update',
  // Bulk import validates the complete approved input and may carry a
  // path-specific expectedRevision map. Keep that CAS payload in the
  // operation body; promoting it to HTTP If-Match would lose the map and
  // change the operation contract.
  'molbio_inventory_bulk_import',
  'molbio_inventory_view_save',
  'molbio_inventory_view_delete',
]);
const REVISION_TOOL_NAMES = new Set([
  ...NOTE_REVISION_TOOL_NAMES,
  ...OPERATION_REVISION_TOOL_NAMES,
  ...PAYLOAD_REVISION_TOOL_NAMES,
]);

// Cancellation after a write-capable bridge call begins cannot be reported as
// an ordinary cancelled read: the response may have been lost after the vault
// mutation committed. Keep this inventory explicit and independent of HTTP
// verbs because many analysis-only tools use POST as a bounded request
// envelope. Mirror the registered writeIntentPolicy for known operations so
// callers receive the same retry behavior from aliases and the generic runner.
const NATIVE_WORKFLOW_WRITE_POLICIES = new Map([
  ['bases_create_or_update', 'preview-default'],
  ['artifact_register', 'preview-default'],
  ['operation_report_create', 'preview-default'],
  ['export_package_materialize', 'preview-default'],
  ['inventory_bulk_import', 'dry-run-previewable'],
  ['excalidraw_emit_plasmid', 'preview-default'],
  ['excalidraw_emit_graph', 'preview-default'],
  ['excalidraw_emit_connections', 'preview-default'],
  ['excalidraw_emit_inventory', 'preview-default'],
  ['canvas_strategy_emit', 'always'],
  ['golden_gate_create_construct', 'previewable'],
  ['inventory_view_save', 'always'],
  ['inventory_view_delete', 'always'],
]);

const MUTATION_TOOL_NAMES = new Set([
  'molbio_repair_duplicate_feature_ids',
  'molbio_create_plasmid',
  'molbio_rename_plasmid',
  'molbio_delete_plasmid',
  'molbio_add_feature',
  'molbio_edit_feature',
  'molbio_delete_feature',
  'molbio_save_custom_restriction_enzyme',
  'molbio_delete_custom_restriction_enzyme',
  'molbio_save_enzyme_set',
  'molbio_delete_enzyme_set',
  'molbio_create_canvas',
  'molbio_import_fasta',
  'molbio_import_genbank',
  'molbio_snapshot',
  'molbio_rotate_origin',
  'molbio_sequence_edit',
  'molbio_apply_model_sequence_proposal',
  'molbio_submit_module_draft',
  'molbio_add_primer',
  'molbio_delete_primer',
  'molbio_nudge_feature',
  'molbio_reverse_feature_strand',
  'molbio_duplicate_feature',
]);

function nativeOperationMutationIntent(name, input) {
  switch (NATIVE_WORKFLOW_WRITE_POLICIES.get(name)) {
    case 'preview-default': return input?.write === true;
    case 'previewable': return input?.write !== false;
    case 'dry-run-previewable': return input?.dryRun !== true;
    case 'always': return true;
    default: return false;
  }
}

function moduleMutationIntent(args) {
  // Mirror the bridge's fail-closed alias handling: only one or two
  // agreeing false controls declare a preview. Conflicts stay write-capable
  // so they receive retry protection before the bridge rejects the input.
  const saveReport = args?.saveReport;
  const write = args?.write;
  if (saveReport !== undefined && typeof saveReport !== 'boolean') return true;
  if (write !== undefined && typeof write !== 'boolean') return true;
  if (saveReport !== undefined && write !== undefined && saveReport !== write) return true;
  return !(saveReport === false || write === false);
}

function hasMutationIntent(name, args) {
  if (name === 'molbio_run_operation') {
    const operation = args?.name;
    if (typeof operation === 'string' && operation.startsWith('module-')) return moduleMutationIntent(args.input);
    if (NATIVE_WORKFLOW_OPERATION_TOOLS.some((tool) => tool.operationName === operation)) {
      return nativeOperationMutationIntent(operation, args.input);
    }
    // Newly registered operations may write until their contract is known.
    return true;
  }
  const operation = NATIVE_WORKFLOW_OPERATION_BY_TOOL.get(name);
  if (operation) return nativeOperationMutationIntent(operation, args);
  if (name === 'molbio_run_module') return moduleMutationIntent(args);
  if (name === 'molbio_team_inventory') {
    return !['status', 'list', 'preview', 'compare', 'fork-resolutions', 'accepted-snapshot', 'list-join-requests'].includes(args?.action);
  }
  if (['molbio_import_trace', 'molbio_digest', 'molbio_gibson_assembly', 'molbio_simulate_pcr', 'molbio_site_directed_mutagenesis', 'molbio_gateway_reaction', 'molbio_ligate'].includes(name)) {
    return args?.write === true;
  }
  return MUTATION_TOOL_NAMES.has(name);
}

const DIRECT_REVISION_REQUIRED_TOOL_NAMES = new Set([
  'molbio_repair_duplicate_feature_ids',
  'molbio_rename_plasmid',
  'molbio_delete_plasmid',
  'molbio_delete_primer',
  'molbio_apply_model_sequence_proposal',
  'molbio_save_custom_restriction_enzyme',
  'molbio_delete_custom_restriction_enzyme',
  'molbio_save_enzyme_set',
  'molbio_delete_enzyme_set',
  'molbio_snapshot',
  'molbio_create_canvas',
  'molbio_canvas_strategy_emit',
  'molbio_add_feature',
  'molbio_delete_feature',
  'molbio_rotate_origin',
  'molbio_nudge_feature',
  'molbio_reverse_feature_strand',
  'molbio_duplicate_feature',
]);

function revisionReadForTool(name) {
  if (name.includes('primer') && !name.includes('feature')) return 'molbio_list_primers with includeRevision:true';
  if (name.includes('enzyme')) return 'molbio_list_restriction_enzymes or molbio_list_enzyme_sets';
  return 'molbio_read_plasmid for the source note';
}

function revisionPropertyForTool(name) {
  if (NOTE_REVISION_TOOL_NAMES.has(name)) return EXPECTED_REVISION_PROPERTY;
  if (OPERATION_REVISION_TOOL_NAMES.has(name)) return OPERATION_EXPECTED_REVISION_PROPERTY;
  return {};
}

function unsupportedRevisionResult(name) {
  return errorResult(
    `expectedRevision is not supported by ${name}; this MCP call was rejected before contacting the bridge. ` +
      'Use a mutation with a declared single-target revision, or pass source-specific revisions inside molbio_ligate.',
    {
      ok: false,
      code: 'UNSUPPORTED_REVISION',
      tool: name,
    },
  );
}

const featureEditTool = TOOLS.find((tool) => tool.name === 'molbio_edit_feature');
const { previewReceipt: _applyReceipt, ...previewFeatureProperties } = featureEditTool.inputSchema.properties;
TOOLS.find((tool) => tool.name === 'molbio_preview_feature_edit').inputSchema = {
  ...featureEditTool.inputSchema, properties: previewFeatureProperties,
};

export const EXPOSED_TOOLS = TOOLS.map((tool) => ({
  ...tool,
  description: DIRECT_REVISION_REQUIRED_TOOL_NAMES.has(tool.name)
    ? `${tool.description} Required: pass expectedRevision from ${revisionReadForTool(tool.name)}. Missing revisions return REVISION_REQUIRED (HTTP 428); stale revisions return 409.`
    : tool.description,
  inputSchema: {
    ...tool.inputSchema,
    properties: {
      ...(tool.inputSchema?.properties || {}),
      ...IDEMPOTENCY_KEY_PROPERTY,
      ...(["molbio_list_restriction_enzymes", "molbio_list_enzyme_sets"].includes(tool.name) ? { includeRevision: { type: "boolean" } } : {}),
      ...revisionPropertyForTool(tool.name),
      ...(tool.name === 'molbio_add_primer' ? {
        expectedRevision: { ...EXPECTED_REVISION_PROPERTY.expectedRevision,
          description: 'For pair map saves, pass the plasmid revision from molbio_design_primers. Required when Primers.md exists: pass revision from molbio_list_primers with includeRevision:true. Omit only when creating a missing library.' },
      } : {}),
    },
    ...(['molbio_sequence_edit', 'molbio_edit_feature'].includes(tool.name) ? {
      anyOf: [{ required: ['expectedRevision'] }, { required: ['previewReceipt'] }],
    } : {}),
    required: [...new Set([
      ...(tool.inputSchema?.required || []),
      ...(DIRECT_REVISION_REQUIRED_TOOL_NAMES.has(tool.name) ? ['expectedRevision'] : []),
    ])],
  },
}));

const FEATURE_EDIT_SELECTOR_TOOLS = new Set([
  'molbio_preview_feature_edit', 'molbio_edit_feature', 'molbio_delete_feature',
  'molbio_nudge_feature', 'molbio_reverse_feature_strand', 'molbio_duplicate_feature',
]);
for (const tool of EXPOSED_TOOLS) {
  if (!FEATURE_EDIT_SELECTOR_TOOLS.has(tool.name)) continue;
  const schema = tool.inputSchema;
  schema.required = schema.required.filter((key) => key !== 'yamlIndex');
  schema.properties.yamlIndex = { ...schema.properties.yamlIndex, type: 'integer', minimum: 0 };
  schema.properties.featureId = { ...schema.properties.featureId, minLength: 1, description: 'Stable feature ID. If duplicated, also pass a matching yamlIndex.' };
  schema.allOf = [...(schema.allOf ?? []),
    { anyOf: [{ required: ['featureId'] }, { required: ['yamlIndex'] }] }];
}

// These tools have a distinct feature name or no alternate plasmid name field.
const EXACT_TARGET_NAME_FIELDS = new Map([
  ['molbio_add_feature', 'plasmid'],
  ['molbio_preview_feature_edit', 'plasmid'],
  ['molbio_edit_feature', 'plasmid'],
  ['molbio_snapshot', 'name'],
  ['molbio_rotate_origin', 'name'],
  ['molbio_preview_model_sequence_proposal', 'name'],
  ['molbio_apply_model_sequence_proposal', 'name'],
  ['molbio_run_model_sequence_proposal', 'name'],
]);
const plasmidAliases = new Map();
const plasmidSelectors = new Map();
for (const tool of EXPOSED_TOOLS) {
  const schema = tool.inputSchema;
  const props = schema.properties;
  const aliasBase = props.plasmid?.type === 'string' && !props.name ? 'plasmid'
    : props.name?.type === 'string' && !props.plasmid && /plasmid|sequence_edit|feature_ids/.test(tool.name) && tool.name !== 'molbio_create_plasmid' ? 'name' : null;
  const canonical = aliasBase ?? EXACT_TARGET_NAME_FIELDS.get(tool.name);
  if (!canonical) continue;
  const nameChoices = [[canonical]];
  if (aliasBase) {
    const alias = canonical === 'name' ? 'plasmid' : 'name';
    plasmidAliases.set(tool.name, { canonical, alias });
    props[alias] = { ...props[canonical], description: `Alias for ${canonical}.` };
    nameChoices.push([alias]);
  }
  if (!schema.required.includes(canonical) && !FEATURE_EDIT_SELECTOR_TOOLS.has(tool.name)) continue;
  const choices = [...nameChoices];
  if (props.path?.type === 'string' && props.id?.type === 'string') {
    choices.push(['path']);
    if (tool.name === 'molbio_run_model_sequence_proposal') {
      // An `id` without `moduleId` names the adapter, not the note.
      choices.push(['moduleId', 'id'], ['plasmidId']);
      schema.allOf = [...(schema.allOf ?? []), { anyOf: [{ required: ['moduleId'] }, { required: ['id'] }] }];
    } else choices.push(['id']);
    for (const field of new Set(choices.flat())) props[field] = { ...props[field], pattern: '\\S' };
    plasmidSelectors.set(tool.name, choices);
  }
  schema.required = schema.required.filter((key) => key !== canonical);
  schema.allOf = [...(schema.allOf ?? []), { anyOf: choices.map((required) => ({ required })) }];
}
let announcedVault;

// List tools
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return { tools: EXPOSED_TOOLS };
});

// Call tool
server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  const { name } = request.params;
  let args = request.params.arguments ?? {};
  let effectiveIdempotencyKey;
  try {
    const mutationIntent = hasMutationIntent(name, args);
    const hasExpectedRevision = Object.prototype.hasOwnProperty.call(args, 'expectedRevision');
    if ((DIRECT_REVISION_REQUIRED_TOOL_NAMES.has(name)
      || (['molbio_sequence_edit', 'molbio_edit_feature'].includes(name) && args.previewReceipt === undefined)) && !hasExpectedRevision) {
      return errorResult(`This write requires expectedRevision from ${revisionReadForTool(name)}${['molbio_sequence_edit', 'molbio_edit_feature'].includes(name) ? " or a previewReceipt from the corresponding preview tool" : ""}.`,
        { ok: false, code: 'REVISION_REQUIRED', tool: name, status: 428 });
    }
    if (hasExpectedRevision && !REVISION_TOOL_NAMES.has(name)) {
      return unsupportedRevisionResult(name);
    }
    if (hasExpectedRevision && (typeof args.expectedRevision !== 'string' || args.expectedRevision.length === 0)) {
      return errorResult(
        'expectedRevision must be a non-empty string when provided; re-read the plasmid and pass its revision unchanged.',
        { ok: false, code: 'INVALID_REVISION', tool: name },
      );
    }
    const schema = EXPOSED_TOOLS.find((tool) => tool.name === name)?.inputSchema;
    if (schema) {
      const unknown = Object.keys(args).find((key) => !Object.hasOwn(schema.properties ?? {}, key));
      if (unknown) return errorResult(`Unknown field "${unknown}" for ${name}.`, { ok: false, code: 'INVALID_FIELD', status: 400 });
      const alias = plasmidAliases.get(name);
      if (alias && args[alias.alias] !== undefined) {
        if (args[alias.canonical] !== undefined && args[alias.canonical] !== args[alias.alias]) return errorResult(`Fields ${alias.canonical} and ${alias.alias} must name the same plasmid.`, { ok: false, code: 'INVALID_FIELD', status: 400 });
        args = { ...args, [alias.canonical]: args[alias.alias] }; delete args[alias.alias];
      }
    }
    const selectors = plasmidSelectors.get(name);
    if (selectors) {
      const isNonEmptyString = (field) => typeof args[field] === 'string' && args[field].trim().length > 0;
      if (selectors.flat().some((field) => args[field] !== undefined && !isNonEmptyString(field))
        || !selectors.some((choice) => choice.every(isNonEmptyString))) {
        return errorResult('Pass a non-empty plasmid name, exact path, or stable plasmid ID.',
          { ok: false, code: 'INVALID_INPUT', status: 400, tool: name });
      }
    }
    if (args.yamlIndex != null
      && !(Number.isSafeInteger(args.yamlIndex) && args.yamlIndex >= 0)
      && !(typeof args.yamlIndex === 'string' && /^\d+$/.test(args.yamlIndex))) {
      return errorResult('Pass a non-empty featureId or a non-negative integer yamlIndex.',
        { ok: false, code: 'INVALID_INPUT', status: 400, tool: name });
    }
    effectiveIdempotencyKey =
      typeof args.idempotencyKey === 'string' && args.idempotencyKey.length > 0
        ? args.idempotencyKey
        : mutationIntent
          ? `mcp-${randomUUID()}`
          : undefined;
    const expectedRevision =
      typeof args.expectedRevision === 'string' && args.expectedRevision.length > 0
        ? args.expectedRevision
        : undefined;
    const context = {
        idempotencyKey: effectiveIdempotencyKey,
        mutationIntent,
        expectedRevision: PAYLOAD_REVISION_TOOL_NAMES.has(name) ? undefined : expectedRevision,
        signal: extra.signal,
      };
    const result = await toolCallContext.run(context, () => handleTool(name, args));
    if (context.bridgeVault) {
      result._meta = { ...(result._meta ?? {}), vault: context.bridgeVault, bridgeUrl: BRIDGE_URL };
      if (announcedVault !== context.bridgeVault) {
        result.content.push({ type: 'text', text: `Connected to vault "${context.bridgeVault}" at ${BRIDGE_URL}.` });
        announcedVault = context.bridgeVault;
      }
    }
    return result;
  } catch (err) {
    if (err instanceof BridgeConnectionError) {
      return errorResult(err.message, {
        ok: false,
        code: err.code,
        ...(err.details && typeof err.details === 'object' ? err.details : {}),
        ...(err.code === 'COMMIT_STATE_UNKNOWN' && effectiveIdempotencyKey
          ? { idempotencyKey: effectiveIdempotencyKey }
          : {}),
      });
    }
    // Unexpected failures are not an allowlisted error channel. Do not echo
    // the exception or its stack to stderr/result: either may contain local
    // paths, request payloads, or adapter details. The stable code is enough
    // for clients to classify the failure without exposing internals.
    const safeToolName = typeof name === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(name)
      ? name
      : 'unknown';
    console.error(`[molbio-mcp] Unexpected internal error in tool ${safeToolName}.`);
    return errorResult('Unexpected internal MCP error.', {
      ok: false,
      code: 'INTERNAL_ERROR',
      tool: safeToolName,
    });
  }
});

// Tests may import the native schema declarations without opening stdio. The
// normal executable path is unchanged when this internal-only flag is absent.
if (process.env.MOLBIO_MCP_SCHEMA_ONLY !== '1') {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[molbio-mcp] Server running — bridge at ${BRIDGE_URL}`);

  // Graceful shutdown — release the stdio transport and exit cleanly so that
  // MCP clients see a clean disconnect rather than a half-open pipe. SIGPIPE
  // covers the common case where stdin closes (parent client exits).
  let shuttingDown = false;
  function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`[molbio-mcp] Received ${signal}, shutting down.`);
    // Close stdio and abort any long-running requests before exiting.
    Promise.allSettled([
      Promise.resolve().then(() => server.close?.()),
      Promise.resolve().then(() => moduleDispatcher?.destroy()),
    ])
      .finally(() => {
        // Give pending stdout flushes a tick to drain before exit.
        setImmediate(() => process.exit(0));
      });
  }
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => shutdown(sig));
  }
  process.stdin.on('close', () => shutdown('stdin-close'));
}

// Small named exports keep transport policy executable in focused tests
// without exposing the MCP server's mutable runtime state as an API.
export {
  defaultBridgeTokenFilePath,
  httpRequest,
  loadBridgeBearerToken,
  normalizeBridgeUrl,
  timeoutForPath,
  validateBridgeRedirect,
};
