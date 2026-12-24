/** Native keyless GBrain integration. All provider credentials are removed from
 * child environments; only a separately initialized embedding-disabled PGLite
 * home is accepted. Ingestion uses a dedicated Git snapshot, never the vault.
 */
import { createHash, randomUUID } from 'crypto';
import { spawn, spawnSync } from 'child_process';
import { once } from 'events';
import { existsSync, readFileSync, readdirSync, lstatSync, realpathSync } from 'fs';
import { mkdir, unlink } from 'fs/promises';
import net from 'net';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import * as yaml from 'js-yaml';
import { atomicWrite, canonicalOutputPath, confinedOutputPath, outputVaultOverlap, verifyProjection, revokeProjection, withProjectionFilesystemLock } from './projection-writer.mjs';
import { verifyRemoteProjection } from './remote-verification.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const SNAPSHOT_ANCHOR = '.molbio-source-anchor';
const ANCHOR_TEXT = 'MolBio approved-page snapshot. This non-Markdown anchor contains no source content.\n';
const requireThat = (test, message) => { if (!test) throw new Error(message); };
const canonical = value => value && typeof value === 'object' && !Array.isArray(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
  : Array.isArray(value) ? value.map(canonical) : value;
const isTagList = value => Array.isArray(value) && value.every(tag => typeof tag === 'string');
function projectedTags(value) {
  if (value === undefined) return [];
  const tags = typeof value === 'string' ? value.split(',').map(tag => tag.trim()).filter(Boolean) : value;
  requireThat(isTagList(tags), 'Projected tags must be a comma-separated string or a list of strings.');
  // The native index stores a single row per distinct tag on a page.
  return [...new Set(tags)];
}
function semanticHash(page) {
  // GBrain lifts Markdown tags out of frontmatter and returns them in database order.
  // Keep their values in the comparison without changing hashes for untagged pages.
  const frontmatter = { ...page.frontmatter };
  requireThat(!Object.hasOwn(frontmatter, 'tags'), 'Native page has ambiguous tags in frontmatter.');
  if (page.tags !== undefined) {
    requireThat(isTagList(page.tags), 'Native page has malformed tags.');
    if (page.tags.length) frontmatter.tags = [...page.tags].sort();
  }
  return hash(JSON.stringify(canonical({ type: page.type, title: page.title, frontmatter, body: page.compiled_truth.trim(), timeline: page.timeline?.trim() ?? '' })));
}
function expectedSemantic(markdown) {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  requireThat(match, 'Projected Markdown lacks a complete metadata block.');
  const { type, title, tags, ...frontmatter } = yaml.load(match[1]);
  return semanticHash({ type, title, tags: projectedTags(tags), frontmatter, compiled_truth: match[2], timeline: '' });
}

export function assertNativeGBrainRuntimeConfig(runtime) {
  for (const key of ['bunPath', 'cliPath', 'home']) requireThat(typeof runtime?.[key] === 'string' && isAbsolute(runtime[key]), `Native runtime ${key} must be an absolute path.`);
  const config = JSON.parse(readFileSync(join(runtime.home, '.gbrain', 'config.json'), 'utf8'));
  requireThat(config?.engine === 'pglite' && config.embedding_disabled === true, 'Native integration requires a dedicated keyless PGLite home with embedding_disabled=true.');
}

function runtimeEnvironment(runtime) {
  assertNativeGBrainRuntimeConfig(runtime);
  return { PATH: `${dirname(runtime.bunPath)}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: runtime.home, GBRAIN_HOME: runtime.home, GBRAIN_SWEEP: '0',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
}
function withNativeSourceLock(runtime, sourceId, fn) {
  requireThat(typeof sourceId === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(sourceId), 'Invalid native source ID.');
  runtimeEnvironment(runtime);
  return withProjectionFilesystemLock(join(runtime.home, '.molbio-source-locks', sourceId), fn);
}
export function runNativeGBrain(runtime, args, json = false, reviewedRemoval = false, missingPageAllowed = false) {
  requireThat(['--version', 'get', 'list', 'sync', 'sources', 'config', 'schema', 'delete'].includes(args[0]), 'Native integration refuses model-backed or unrelated runtime commands.');
  if (args[0] === 'schema') requireThat(['validate', 'active'].includes(args[1]), 'Native integration refuses schema discovery or model-backed authoring.');
  if (args[0] === 'config') requireThat(args[1] === 'set' && /^schema_pack\.source\.[a-z0-9-]+$/.test(args[2]) && args[3] === 'molbio-team', 'Native integration config changes are limited to its reviewed MolBio schema binding.');
  if (args[0] === 'sources') requireThat(args[1] === 'list'
    || (args[1] === 'add' && args.includes('--path') && !args.includes('--url') && !args.includes('--kind') && !args.includes('--force'))
    || (args[1] === 'writer' && ['status', 'claim', 'activate'].includes(args[2])), 'Native integration refuses unrelated source or ownership operations.');
  if (args[0] === 'sync') requireThat(args.includes('--no-embed') && args.includes('--no-extract') && args.includes('--no-pull') && args.includes('--source') && !args.includes('--all'), 'Native sync must be source-scoped and keyless.');
  if (args[0] === 'delete') requireThat(reviewedRemoval && args.includes('--purge') && args.includes('--expected-revision') && args.includes('--request-id') && args.includes('--source-id') && !args.includes('--force'), 'Native purge requires reviewed scope and exact revision/request ID.');
  const result = spawnSync(runtime.bunPath, ['--no-env-file', runtime.cliPath, ...args], { cwd: runtime.home,
    env: { ...runtimeEnvironment(runtime), ...(reviewedRemoval ? { GBRAIN_ALLOW_MASS_RECONCILE: '1' } : {}) }, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120_000 });
  if (result.status !== 0 && missingPageAllowed && args[0] === 'get') {
    let error; try { error = JSON.parse(result.stdout); } catch {}
    if (['page_not_found', 'not_found'].includes(error?.code)) return { notFound: true };
  }
  requireThat(result.status === 0, `Native GBrain ${args[0]} refused (${result.status ?? result.error?.code}): ${(result.stderr || '').slice(-3000)}`);
  if (!json) return result.stdout;
  try { return JSON.parse(result.stdout); } catch { throw new Error(`Native GBrain ${args[0]} returned invalid JSON; no success receipt recorded.`); }
}

/** Test/read listeners are temporary, literal loopback, and always stopped. */
export async function withNativeGBrainServer(runtime, fn) {
  const port = await new Promise((done, reject) => { const socket = net.createServer(); socket.once('error', reject);
    socket.listen(0, '127.0.0.1', () => { const port = socket.address().port; socket.close(() => done(port)); }); });
  const child = spawn(runtime.bunPath, ['--no-env-file', runtime.cliPath, 'serve', '--http', '--port', String(port), '--bind', '127.0.0.1', '--suppress-bootstrap-token'],
    { cwd: runtime.home, env: runtimeEnvironment(runtime), stdio: ['ignore', 'pipe', 'pipe'] });
  let diagnostics = ''; child.stdout.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-6000); }); child.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-6000); });
  const url = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let i = 0; i < 300; i++) {
      if (child.exitCode !== null) throw new Error(`Native GBrain server exited: ${diagnostics}`);
      try { const response = await fetch(`${url}/health`); ready = response.ok; } catch {}
      if (ready) break;
      await new Promise(done => setTimeout(done, 100));
    }
    requireThat(ready, 'Native GBrain loopback server did not become ready.');
    return await fn(url);
  } finally {
    if (child.exitCode === null) {
      const stopped = once(child, 'exit'); child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      try { await stopped; } finally { clearTimeout(timer); }
    }
  }
}

const READ_TOOLS = new Set(['whoami', 'sources_status', 'list_pages', 'get_page', 'search', 'fetch', 'get_versions', 'get_raw_data', 'get_chunks']);
/** Only source-scoped reads and keyword search are callable through this seam. */
export async function createNativeGBrainReader(url, credentialsFile) {
  const endpoint = new URL(url);
  requireThat(endpoint.protocol === 'http:' && endpoint.hostname === '127.0.0.1', 'Native reader accepts literal loopback HTTP only.');
  requireThat(lstatSync(credentialsFile).isFile() && !lstatSync(credentialsFile).isSymbolicLink() && (lstatSync(credentialsFile).mode & 0o077) === 0, 'Native client credentials must be a private regular file.');
  const credentials = JSON.parse(readFileSync(credentialsFile, 'utf8'));
  requireThat(typeof credentials.clientId === 'string' && credentials.clientId && typeof credentials.clientSecret === 'string' && credentials.clientSecret, 'Native credentials need clientId and clientSecret.');
  const response = await fetch(`${url}/token`, { method: 'POST', signal: AbortSignal.timeout(30_000), body: new URLSearchParams({ grant_type: 'client_credentials', client_id: credentials.clientId, client_secret: credentials.clientSecret, scope: 'read' }) });
  requireThat(response.ok, `Native reader authentication refused (${response.status}).`);
  const token = (await response.json()).access_token;
  requireThat(typeof token === 'string', 'Native reader authentication returned no access token.');
  let session; let id = 0;
  async function rpc(method, params) {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` };
    if (session) headers['Mcp-Session-Id'] = session;
    const response = await fetch(`${url}/mcp`, { method: 'POST', signal: AbortSignal.timeout(30_000), headers, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
    session = response.headers.get('mcp-session-id') ?? session;
    const raw = await response.text(); let body;
    try { body = JSON.parse(raw); } catch { const data = raw.split('\n').find(line => line.startsWith('data:')); if (data) body = JSON.parse(data.slice(5)); }
    requireThat(response.ok && body && !body.error, `Native MCP transport refused (${response.status}).`);
    return body.result;
  }
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'molbio-native-source-reader', version: '1' } });
  async function call(name, args = {}) {
    requireThat(READ_TOOLS.has(name), 'Native read adapter refuses mutating or model-backed tools.');
    if (name === 'search') args = { ...args, match: 'keyword' };
    const result = await rpc('tools/call', { name, arguments: args });
    const text = result.content?.find(item => item.type === 'text')?.text;
    let data; try { data = JSON.parse(text); } catch { throw new Error('Native MCP returned unreadable tool data.'); }
    return { data, isError: result.isError === true, meta: result._meta ?? {} };
  }
  const identity = await call('whoami');
  requireThat(!identity.isError && identity.data.transport === 'oauth' && identity.data.client_id === credentials.clientId, 'Native reader identity is unverified.');
  return { call, principal: identity.data.client_id, identity: identity.data };
}

async function listAll(reader, sourceId) {
  const pages = []; let cursor = {};
  for (;;) {
    const result = await reader.call('list_pages', { source_id: sourceId, limit: 100, sort: 'updated_asc', ...cursor });
    if (result.isError) return result;
    requireThat(Array.isArray(result.data), 'Native page enumeration is incomplete.');
    pages.push(...result.data);
    if (result.meta.pagination?.truncated === false || result.data.length < 100) return { ...result, data: pages };
    const last = result.data.at(-1);
    requireThat(last?.updated_at_iso && last?.slug && !(last.updated_at_iso === cursor.updated_after && last.slug === cursor.updated_after_slug), 'Native pagination cannot advance completely.');
    cursor = { updated_after: last.updated_at_iso, updated_after_slug: last.slug };
  }
}

/** Must pass before source bytes are published; policy approval is caller-reviewed. */
export async function verifyNativePreSyncAccess(sourceId, allowed, denied, policy, manifest) {
  requireThat(policy?.approved === true && policy.sourceId === sourceId && policy.expectedGeneration === manifest.generation && policy.profile === manifest.profile
    && typeof policy.visibility === 'string' && policy.privacy === 'reviewed-redacted', 'Native sync requires a current reviewed source/profile/privacy policy.');
  requireThat(allowed.principal !== denied.principal, 'Independent authenticated source readers are required.');
  requireThat(policy.allowedPrincipal === allowed.principal && policy.deniedPrincipal === denied.principal, 'Reviewed reader identities do not match the authenticated native clients.');
  const source = await allowed.call('sources_status', { id: sourceId });
  requireThat(!source.isError && source.data.id === sourceId, 'Allowed principal cannot inspect the intended source.');
  for (const tool of ['list_pages', 'search']) {
    const blocked = await denied.call(tool, { source_id: sourceId, ...(tool === 'search' ? { query: '__molbio_access_probe__', match: 'keyword' } : { limit: 1 }) });
    requireThat(blocked.isError && ['permission_denied', 'not_found'].includes(blocked.data.code ?? blocked.data.error), 'Denied principal can reach the intended source before sync.');
  }
  return { sourceId, allowedPrincipal: allowed.principal, deniedPrincipal: denied.principal, verifiedAt: new Date().toISOString(), source: source.data, sourceAccessEnforced: true };
}

const DELETION_SURFACES = ['get_page', 'get_page(include_deleted)', 'get_versions(include_body)', 'get_raw_data', 'get_chunks', 'keyword_search'];
const isNativeDenial = result => result.isError && ['permission_denied', 'not_found', 'page_not_found'].includes(result.data?.code ?? result.data?.error);
const isEmptyList = result => !result.isError && Array.isArray(result.data) && result.data.length === 0;

/** The denied reader is checked on the routes the removal check reads. A response
 * that lacks the field a check reads counts as not denied. */
async function deniedReaderSeesNothing(reader, sourceId, entries) {
  for (const entry of entries) {
    const slug = entry.slug;
    if (!isNativeDenial(await reader.call('get_page', { slug, source_id: sourceId }))) return false;
    if (!isNativeDenial(await reader.call('get_page', { slug, source_id: sourceId, include_deleted: true }))) return false;
    for (const name of ['get_versions', 'get_raw_data', 'get_chunks']) {
      const result = await reader.call(name, { slug, ...(name === 'get_versions' ? { include_body: true } : {}) });
      if (!isNativeDenial(result) && !isEmptyList(result)) return false;
    }
    const search = await reader.call('search', { query: entry.sourceId || slug, source_id: sourceId, match: 'keyword', limit: 100 });
    if (!isNativeDenial(search) && !(isEmptyList(search) && search.meta?.retrieval?.truncated === false)) return false;
  }
  return true;
}

export function createNativeReadAdapter(ledger, allowed, denied) {
  requireThat(ledger?.state === 'ingested' || ledger?.state === 'accepted', 'Native ingestion ledger is incomplete.');
  const readerFor = principal => { requireThat(principal === allowed.principal || principal === denied.principal, 'Unknown authenticated principal.'); return principal === allowed.principal ? allowed : denied; };
  return {
    readOnly: true,
    deletionSurfaces: DELETION_SURFACES,
    async inspectSource({ sourceId }) {
      const result = await allowed.call('sources_status', { id: sourceId });
      const actual = result.data;
      requireThat(!result.isError && sourceId === ledger.sourceId && actual.id === sourceId
        && realpathSync(actual.local_path) === realpathSync(ledger.snapshot)
        && actual.last_commit === ledger.commit && actual.watermark?.indexed_through?.commit === ledger.commit
        && (actual.watermark?.pending?.held_files ?? 0) === 0 && (actual.watermark?.pending?.deletes_withheld ?? 0) === 0, 'Native source watermark does not match the observed ingestion ledger.');
      return { complete: true, sourceId, projectionPath: ledger.output, generation: ledger.generation, receiptHash: ledger.receiptHash, sourceAccessEnforced: true };
    },
    async readAs({ sourceId, principal, tombstones = [] }) {
      const reader = readerFor(principal); const response = await listAll(reader, sourceId);
      if (response.isError) {
        const listDenied = ['permission_denied', 'not_found'].includes(response.data.code ?? response.data.error);
        if (!listDenied || principal !== denied.principal) return { complete: true, sourceId, principal, accessDenied: listDenied, documents: [] };
        const probes = [...ledger.entries, ...tombstones.map(entry => ({
          slug: entry.relativePath.replace(/\.md$/, ''), sourceId: entry.sourceId,
        }))];
        if (!probes.length) probes.push({ slug: 'molbio/access-probe' });
        const routesDenied = await deniedReaderSeesNothing(reader, sourceId, probes);
        return { complete: true, sourceId, principal, accessDenied: routesDenied, deniedRoutes: routesDenied ? ['list_pages', ...DELETION_SURFACES] : [], documents: [] };
      }
      const documents = [];
      for (const item of response.data) {
        const result = await reader.call('get_page', { slug: item.slug, source_id: sourceId, include_content: true });
        requireThat(!result.isError, 'Native citation read failed.');
        const page = result.data; const entry = ledger.entries.find(entry => entry.slug === item.slug);
        requireThat(entry && page.source_id === sourceId && page.content_hash === entry.nativeContentHash
          && page.revision === entry.nativeRevision && semanticHash(page) === entry.semanticHash, 'Native document differs from its actual ingestion readback.');
        documents.push({ relativePath: entry.relativePath, sourcePath: page.frontmatter.source_path, sourceId: page.frontmatter.molbio_id,
          sha256: entry.sha256, generation: ledger.generation });
      }
      return { complete: true, sourceId, principal, documents };
    },
    async findDeletedAs({ sourceId, principal, tombstones }) {
      const reader = readerFor(principal); const remainingDocuments = []; const checkedPaths = [];
      for (const item of tombstones) {
        if (checkedPaths.includes(item.relativePath)) continue;
        const slug = item.relativePath.replace(/\.md$/, '');
        const direct = await reader.call('get_page', { slug, source_id: sourceId });
        requireThat(direct.isError && ['page_not_found', 'not_found'].includes(direct.data.code ?? direct.data.error), 'Deleted native document is still directly retrievable.');
        const recovery = await reader.call('get_page', { slug, source_id: sourceId, include_deleted: true });
        requireThat(recovery.isError && ['page_not_found', 'not_found'].includes(recovery.data.code ?? recovery.data.error), 'Withdrawn native content remains accessible through the soft-delete recovery API.');
        const surfaces = ['get_versions', 'get_raw_data', 'get_chunks'];
        for (const name of surfaces) {
          const result = await reader.call(name, { slug, ...(name === 'get_versions' ? { include_body: true } : {}) });
          requireThat((!result.isError && Array.isArray(result.data) && result.data.length === 0)
            || (result.isError && ['page_not_found', 'not_found'].includes(result.data.code ?? result.data.error)), `Withdrawn native content remains accessible or unverified through ${name}.`);
        }
        const search = await reader.call('search', { query: item.sourceId || slug, source_id: sourceId, match: 'keyword', limit: 100 });
        requireThat(!search.isError && Array.isArray(search.data) && search.meta?.retrieval?.truncated === false, 'Native deletion search is incomplete or unverified.');
        remainingDocuments.push(...search.data.filter(hit => hit.slug === slug)); checkedPaths.push(item.relativePath);
        ledger.withdrawalReads ??= {};
        ledger.withdrawalReads[item.relativePath] = { checkedAt: new Date().toISOString(), principal, surfaces: ['get_page', 'include_deleted', ...surfaces, 'keyword_search'], accessibleRows: 0 };
      }
      return { complete: true, sourceId, principal, checkedPaths, remainingDocuments };
    },
  };
}

function git(snapshot, args, input) {
  const result = spawnSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], { cwd: snapshot,
    env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }, input, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  requireThat(result.status === 0, `Native snapshot Git refused: ${result.stderr}`);
  return result.stdout.trim();
}

function nativeSources(runtime) {
  const result = runNativeGBrain(runtime, ['sources', 'list', '--json'], true);
  const sources = Array.isArray(result) ? result : result.sources;
  requireThat(Array.isArray(sources), 'Native source census is incomplete.');
  return sources;
}

function captureNativeOwner(snapshot) {
  const path = join(snapshot, '.gbrain-owner.json');
  if (!existsSync(path)) return {};
  const metadata = lstatSync(path);
  requireThat(metadata.isFile() && !metadata.isSymbolicLink(), 'Native owner metadata is not a regular file.');
  const owner = JSON.parse(readFileSync(path, 'utf8'));
  requireThat(typeof owner.root === 'string' && realpathSync(owner.root) === realpathSync(snapshot)
    && typeof owner.token === 'string' && typeof owner.brainId === 'string' && typeof owner.worktreeId === 'string', 'Native owner metadata does not bind this snapshot.');
  return { '.gbrain-owner.json': hash(readFileSync(path)) };
}

/** Read-only local checks. No Git, runtime, credential or network access. */
export function inspectNativePublication(options, command) {
  const { local, removalPaths } = nativePublicationState(options, command);
  return { local, removalPaths };
}

function nativePublicationState({ sourceId, output, snapshot, ledgerPath }, command, replacePendingForRevoke = false) {
  requireThat(['native-connect', 'native-sync', 'native-revoke'].includes(command), 'Unknown native publication operation.');
  requireThat(typeof sourceId === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(sourceId), 'Invalid native source ID.');
  requireThat([output, snapshot, ledgerPath].every(path => typeof path === 'string' && isAbsolute(path)), 'Native output, snapshot and ledgerPath must be absolute paths.');
  // Resolve even the existing ancestors of a new snapshot or ledger. An alias
  // must not place the ledger inside a tree whose file list it certifies.
  const root = canonicalOutputPath(resolve(output));
  const snapshotRoot = canonicalOutputPath(resolve(snapshot));
  const ledger = canonicalOutputPath(resolve(ledgerPath));
  requireThat(!outputVaultOverlap(root, snapshotRoot), 'Native snapshot and projection must be separate folders.');
  requireThat(!outputVaultOverlap(root, ledger) && !outputVaultOverlap(snapshotRoot, ledger), 'Native ledger must be outside the projection and snapshot.');
  const local = verifyProjection(root);
  const manifest = local.manifest;
  const file = lstatSync(ledgerPath, { throwIfNoEntry: false });
  requireThat(!file || file.isFile(), 'Native ledger must be a regular file.');
  requireThat(file || command !== 'native-revoke', 'Native revoke requires the original ingestion ledger.');
  const previous = file ? JSON.parse(readFileSync(ledgerPath, 'utf8')) : null;
  if (file) {
    requireThat(previous?.sourceId === sourceId && previous.snapshot === snapshot && previous.output === local.output, 'Native ledger belongs to another reviewed source.');
    requireThat(previous.formatVersion === 1 && ['registered', 'pending', 'ingested', 'accepted'].includes(previous.state)
      && Array.isArray(previous.entries) && (previous.state !== 'pending' || Array.isArray(previous.previousEntries)), 'Native ingestion ledger is incomplete.');
  }
  const recovering = previous?.state === 'pending';
  // A revoke replaces a pending ingestion of another generation. It first records
  // every path that attempt may have indexed (revokeEntries), so its removal list is complete.
  const replacing = recovering && replacePendingForRevoke && manifest.state === 'revoked'
    && Array.isArray(previous.revokeEntries) && previous.generation !== manifest.generation;
  if (command === 'native-sync' && recovering && !replacing) {
    requireThat(previous.generation === manifest.generation && previous.receiptHash === manifest.receiptHash,
      Array.isArray(previous.revokeEntries) ? 'An interrupted withdrawal remains pending. Preview native-revoke again before retrying.'
        : 'A different native ingestion remains pending. Restore its publication and finish native-sync on that generation before continuing.');
  }
  const beforeEntries = command === 'native-revoke' ? revokeRemovalEntries(local, previous)
    : replacing ? previous.revokeEntries : recovering ? previous.previousEntries : previous?.entries ?? [];
  const beforePaths = [...new Set(beforeEntries.map(entry => entry.relativePath))];
  const removalPaths = command === 'native-connect' ? [] : beforePaths.filter(path => command === 'native-revoke' || !manifest.generatedPaths.includes(path)).sort();
  return { local, previous, recovering, beforeEntries, beforePaths, removalPaths };
}

function checkNativeSnapshot(snapshot, { local, previous, recovering, beforeEntries, beforePaths }, controlFiles = previous?.nativeControlFiles) {
  requireThat(lstatSync(join(snapshot, '.git'), { throwIfNoEntry: false })?.isDirectory(), 'Register a dedicated empty committed native Git source before syncing.');
  requireThat(realpathSync(git(snapshot, ['rev-parse', '--show-toplevel'])) === realpathSync(snapshot), 'Native snapshot must be its own Git root.');
  requireThat(git(snapshot, ['remote']).length === 0, 'Native snapshot must have no remote; this helper never pushes source data.');
  const tracked = git(snapshot, ['ls-files', '-z']).split('\0').filter(path => path && path !== SNAPSHOT_ANCHOR).sort();
  if (!recovering) {
    requireThat(git(snapshot, ['status', '--porcelain']).length === 0, 'Native snapshot contains intervening edits; preserve and reconcile them.');
    requireThat(JSON.stringify(tracked) === JSON.stringify([...beforePaths].sort()), 'Native snapshot includes untracked publication scope; no bytes sent.');
  }
  // Only an interrupted sync can have already copied pages of the new generation.
  const knownEntries = recovering ? [...beforeEntries, ...local.manifest.entries] : beforeEntries;
  const directories = [snapshot];
  while (directories.length) {
    const directory = directories.pop();
    for (const item of readdirSync(directory, { withFileTypes: true })) {
      if (directory === snapshot && item.name === '.git') continue;
      const target = join(directory, item.name);
      requireThat(!item.isSymbolicLink(), 'Native snapshot contains a symlink; no bytes sent.');
      if (item.isDirectory()) directories.push(target);
      else {
        requireThat(item.isFile(), 'Native snapshot contains an unsupported file; no bytes sent.');
        const path = relative(snapshot, target).split(sep).join('/');
        const actual = hash(readFileSync(target));
        if (path === SNAPSHOT_ANCHOR) { requireThat(actual === hash(ANCHOR_TEXT), 'Native snapshot anchor was changed outside the integration.'); continue; }
        if (path === '.gbrain-owner.json' && controlFiles?.[path] === actual) continue;
        requireThat(knownEntries.some(entry => entry.relativePath === path && entry.sha256 === actual), 'Native snapshot has untracked or intervening bytes; preserve and reconcile them.');
      }
    }
  }
}

/** Publish only approved files into an existing dedicated native Git source. */
export async function syncNativeGBrainProjection(options) {
  return withNativeSourceLock(options.runtime, options.sourceId, () => syncNativeLocked(options));
}

async function syncNativeLocked(options, replacePendingForRevoke = false) {
  const { runtime, sourceId, snapshot, ledgerPath, allowedCredentials, deniedCredentials, policy } = options;
  const state = nativePublicationState(options, 'native-sync', replacePendingForRevoke);
  const { local, previous, recovering, beforeEntries, beforePaths, removalPaths } = state;
  const manifest = local.manifest;
  if (removalPaths.length) requireThat(policy?.allowScopeRemoval === true && Array.isArray(policy.removalPaths)
    && JSON.stringify([...policy.removalPaths].sort()) === JSON.stringify(removalPaths), 'Native source removals require the exact reviewed removal paths.');
  if (removalPaths.length) {
    requireThat(policy.purgeWithdrawnIndexRows === true, 'Review purgeWithdrawnIndexRows before removing indexed pages.');
    const covered = new Set(manifest.tombstones.map(entry => entry.relativePath));
    requireThat(removalPaths.every(path => covered.has(path)), 'Withdrawal evidence is missing for an indexed page. Restore the reviewed publication before syncing.');
  }
  checkNativeSnapshot(snapshot, state);
  for (const entry of manifest.entries) {
    const markdown = readFileSync(confinedOutputPath(local.output, entry.relativePath), 'utf8');
    const metadata = yaml.load(markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? '');
    requireThat(metadata.visibility === policy?.visibility, 'Reviewed visibility differs from projected metadata.');
    projectedTags(metadata.tags);
  }
  requireThat(previous, 'Register the source with native-connect and use its original ingestion ledger before syncing.');
  const access = await withNativeGBrainServer(runtime, async url => {
    const allowed = await createNativeGBrainReader(url, allowedCredentials), denied = await createNativeGBrainReader(url, deniedCredentials);
    const result = await verifyNativePreSyncAccess(sourceId, allowed, denied, policy, manifest);
    requireThat(realpathSync(result.source.local_path) === realpathSync(snapshot), 'Native registration points at another source snapshot.');
    requireThat(result.source.last_commit === previous.commit || (recovering && [previous.previousCommit, git(snapshot, ['rev-parse', 'HEAD'])].includes(result.source.last_commit)), 'Native source advanced outside this ingestion ledger.');
    return result;
  });
  const ledger = { formatVersion: 1, state: 'pending', sourceId, snapshot, output: local.output, generation: manifest.generation,
    receiptHash: manifest.receiptHash, publicationGeneratedAt: manifest.generatedAt, approvedPolicy: policy, access, entries: [], previousEntries: beforeEntries,
    previousCommit: recovering ? previous.previousCommit : previous.commit ?? null, nativeControlFiles: previous.nativeControlFiles ?? {},
    purgeRequests: recovering ? previous.purgeRequests ?? {} : {}, attemptedAt: new Date().toISOString() };
  await atomicWrite(ledgerPath, JSON.stringify(ledger, null, 2));
  const nextPaths = manifest.generatedPaths;
  for (const path of beforePaths.filter(path => !nextPaths.includes(path))) {
    try { await unlink(confinedOutputPath(snapshot, path)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  for (const entry of manifest.entries) {
    const markdown = readFileSync(confinedOutputPath(local.output, entry.relativePath), 'utf8');
    requireThat(hash(markdown) === entry.sha256, 'Publication changed before copying the approved page to the native snapshot.');
    await atomicWrite(confinedOutputPath(snapshot, entry.relativePath), markdown);
  }
  const changed = git(snapshot, ['status', '--porcelain']).length > 0;
  if (changed) {
    // A prior attempt may have committed some deletions. Keep those pages in
    // the purge and verification scope, but Git cannot stage them twice.
    const tracked = new Set(git(snapshot, ['ls-files', '-z']).split('\0'));
    const stage = new Set([...nextPaths, ...beforePaths.filter(path => tracked.has(path))]);
    if (stage.size) git(snapshot, ['--literal-pathspecs', 'add', '--all', '--pathspec-from-file=-', '--pathspec-file-nul'],
      [...stage].join('\0') + '\0');
    requireThat(git(snapshot, ['diff', '--name-only', '-z']).length === 0, 'Native snapshot changed during staging.');
    git(snapshot, ['-c', 'user.name=MolBio projection', '-c', 'user.email=molbio-projection@example.invalid', 'commit', '-m', `Approved MolBio projection ${manifest.generation}`]);
  }
  ledger.commit = git(snapshot, ['rev-parse', 'HEAD']);
  requireThat(verifyProjection(local.output).manifest.receiptHash === manifest.receiptHash, 'Publication changed before native sync; no bytes sent.');
  const sync = runNativeGBrain(runtime, ['sync', '--source', sourceId, '--no-embed', '--no-extract', '--no-pull', '--json'], true, removalPaths.length > 0);
  requireThat(sync.embedded === 0 && sync.watermark?.indexed_through?.commit === ledger.commit
    && (sync.watermark?.pending?.deletes_withheld ?? 0) === 0, 'Native sync is incomplete or withheld deletions; no acceptance receipt recorded.');
  ledger.sync = sync;
  const withdrawn = manifest.tombstones.filter(entry => !manifest.generatedPaths.includes(entry.relativePath));
  for (const entry of withdrawn) {
    const slug = entry.relativePath.replace(/\.md$/, '');
    const row = runNativeGBrain(runtime, ['get', slug, '--source-id', sourceId, '--include-deleted', '--json'], true, false, true);
    if (row.notFound) continue;
    requireThat(policy.purgeWithdrawnIndexRows === true, 'Withdrawn content remains in native recovery/history APIs. Review purgeWithdrawnIndexRows before source acceptance; Git history/backups remain separate.');
    requireThat(row.deleted_at && row.source_id === sourceId && row.source_path === entry.relativePath && row.frontmatter?.molbio_id === entry.sourceId, 'Native purge target is not the exact withdrawn source object.');
    const intent = ledger.purgeRequests[entry.relativePath] ?? { requestId: randomUUID(), expectedRevision: row.revision };
    requireThat(intent.expectedRevision === row.revision, 'Native withdrawn row changed since its purge intent; reconcile before retrying.');
    ledger.purgeRequests[entry.relativePath] = intent;
    await atomicWrite(ledgerPath, JSON.stringify(ledger, null, 2));
    const receipt = runNativeGBrain(runtime, ['delete', slug, '--source-id', sourceId, '--expected-revision', intent.expectedRevision, '--request-id', intent.requestId, '--purge', '--json'], true, true);
    requireThat(receipt.status === 'purged' && receipt.source_id === sourceId && receipt.slug === slug, 'Native purge was not confirmed; recovery remains pending.');
    intent.receipt = receipt;
    // Never persist the native owner token outside its runtime-managed,
    // Git-ignored metadata file; retain only its observed file digest.
    Object.assign(ledger.nativeControlFiles, captureNativeOwner(snapshot));
    await atomicWrite(ledgerPath, JSON.stringify(ledger, null, 2));
  }
  const pages = []; let cursor = [];
  for (;;) {
    const batch = runNativeGBrain(runtime, ['list', '--source-id', sourceId, '--limit', '100', '--sort', 'updated_asc', ...cursor, '--json'], true);
    requireThat(Array.isArray(batch), 'Native page census is unreadable.'); pages.push(...batch);
    if (batch.length < 100) break;
    const last = batch.at(-1); requireThat(last?.updated_at_iso && last?.slug, 'Native page census cannot advance completely.');
    cursor = ['--updated-after', last.updated_at_iso, '--updated-after-slug', last.slug];
  }
  requireThat(Array.isArray(pages) && pages.length === manifest.entries.length, 'Native page census does not match approved scope.');
  for (const entry of manifest.entries) {
    const slug = entry.relativePath.replace(/\.md$/, '');
    const page = runNativeGBrain(runtime, ['get', slug, '--source-id', sourceId, '--include-content', '--json'], true);
    const expected = expectedSemantic(readFileSync(confinedOutputPath(local.output, entry.relativePath), 'utf8'));
    requireThat(page.source_id === sourceId && page.frontmatter?.molbio_id === entry.sourceId && page.frontmatter?.source_path === entry.sourcePath
      && semanticHash(page) === expected, 'Native page readback differs from approved projected content.');
    ledger.entries.push({ ...entry, slug, nativeContentHash: page.content_hash, nativeRevision: page.revision, semanticHash: expected });
  }
  ledger.state = 'ingested'; ledger.ingestedAt = new Date().toISOString();
  await atomicWrite(ledgerPath, JSON.stringify(ledger, null, 2));
  const evidence = await withNativeGBrainServer(runtime, async url => {
    const allowed = await createNativeGBrainReader(url, allowedCredentials), denied = await createNativeGBrainReader(url, deniedCredentials);
    return verifyRemoteProjection(local.output, createNativeReadAdapter(ledger, allowed, denied), { sourceId, allowedPrincipal: allowed.principal, deniedPrincipal: denied.principal });
  });
  ledger.state = 'accepted'; ledger.acceptance = evidence;
  await atomicWrite(ledgerPath, JSON.stringify(ledger, null, 2));
  return { sourceId, generation: manifest.generation, commit: ledger.commit, ingestedPages: ledger.entries.length, ledgerPath, evidence,
    limitation: 'Local runtime and two OAuth client principals verified. This does not prove external deployment behavior, backups/log erasure, or real teammates on separate devices.' };
}

/** Bind a completed native sync response to semantic readback, then perform
 * independently authenticated post-sync acceptance. Useful after interruption
 * between native sync and local ledger finalization; never substitutes local
 * generation values for an actual source commit and current page revisions.
 */
export async function verifyNativeGBrainProjection(options) {
  return withNativeSourceLock(options.runtime, options.sourceId, () => verifyNativeLocked(options));
}
async function verifyNativeLocked(options) {
  const { runtime, sourceId, snapshot, ledgerPath, allowedCredentials, deniedCredentials } = options;
  const local = verifyProjection(options.output);
  const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  requireThat(ledger.sourceId === sourceId && ledger.snapshot === snapshot && ledger.output === local.output
    && ledger.generation === local.manifest.generation && ledger.receiptHash === local.manifest.receiptHash,
    'Native ledger does not bind this source and current publication.');
  const evidence = await withNativeGBrainServer(runtime, async url => {
    const allowed = await createNativeGBrainReader(url, allowedCredentials), denied = await createNativeGBrainReader(url, deniedCredentials);
    await verifyNativePreSyncAccess(sourceId, allowed, denied, ledger.approvedPolicy, local.manifest);
    return verifyRemoteProjection(local.output, createNativeReadAdapter(ledger, allowed, denied), { sourceId, allowedPrincipal: allowed.principal, deniedPrincipal: denied.principal });
  });
  ledger.state = 'accepted'; ledger.acceptance = evidence;
  await atomicWrite(ledgerPath, JSON.stringify(ledger, null, 2));
  return evidence;
}

export async function queryNativeGBrainSource({ runtime, sourceId, credentialsFile, query, ledgerPath }) {
  requireThat(typeof query === 'string' && query.trim(), 'Keyword query is required.');
  return withNativeSourceLock(runtime, sourceId, () => withNativeGBrainServer(runtime, async url => {
    const reader = await createNativeGBrainReader(url, credentialsFile);
    const result = await reader.call('search', { source_id: sourceId, query, match: 'keyword', limit: 100 });
    requireThat(!result.isError, 'Native keyword query was refused.');
    const ledger = ledgerPath && existsSync(ledgerPath) ? JSON.parse(readFileSync(ledgerPath, 'utf8')) : null;
    const status = await reader.call('sources_status', { id: sourceId });
    const current = ledger?.state === 'accepted' && ledger.sourceId === sourceId && !status.isError && status.data.last_commit === ledger.commit;
    const citations = [];
    for (const hit of result.data) {
      const entry = ledger?.entries?.find(entry => entry.slug === hit.slug);
      if (!current || !entry) { citations.push({ sourceId, slug: hit.slug, verified: false }); continue; }
      const page = await reader.call('get_page', { slug: hit.slug, source_id: sourceId, include_content: true });
      const verified = !page.isError && page.data.content_hash === entry.nativeContentHash && page.data.revision === entry.nativeRevision && semanticHash(page.data) === entry.semanticHash;
      citations.push({ sourceId, slug: hit.slug, verified, molbioId: entry.sourceId, sourcePath: entry.sourcePath, sha256: entry.sha256 });
    }
    return { sourceId, principal: reader.principal, match: 'keyword', results: result.data, citations, retrieval: result.meta.retrieval,
      freshness: current ? { state: 'matches-ingestion-ledger', generation: ledger.generation, publicationGeneratedAt: ledger.publicationGeneratedAt, ingestedAt: ledger.ingestedAt, commit: ledger.commit } : { state: 'unverified' },
      authoritativeReadRequired: 'Read current quantity and location again from MolBio before acting; search never writes inventory.' };
  }));
}

/** Register only an empty dedicated snapshot; granting reader access is a
 * separate operator action completed before sync can send projected bytes. */
export async function registerNativeGBrainSource(options) {
  const { runtime, sourceId, snapshot, ledgerPath, managePersistence } = options;
  requireThat(managePersistence === true, 'Native connect requires explicit managePersistence:true for its dedicated runtime; claimed sources must not be left in classic mode.');
  return withNativeSourceLock(runtime, sourceId, async () => {
    const state = nativePublicationState(options, 'native-connect');
    const target = confinedOutputPath(runtime.home, '.gbrain/schema-packs/molbio-team/pack.yaml');
    const pack = readFileSync(new URL('../schema-pack/pack.yaml', import.meta.url), 'utf8');
    if (existsSync(target)) requireThat(readFileSync(target, 'utf8') === pack, 'Installed MolBio pack differs; review the pack change before replacing it.');
    if (state.previous || lstatSync(join(snapshot, '.git'), { throwIfNoEntry: false })) {
      // A claim can have completed just before an interrupted first ledger write.
      checkNativeSnapshot(snapshot, state, state.previous ? undefined : captureNativeOwner(snapshot));
    } else if (existsSync(snapshot)) {
      requireThat(readdirSync(snapshot).length === 0, 'Native snapshot folder must be new or empty.');
    }
    const sources = nativeSources(runtime);
    requireThat(sources.every(source => source.id === sourceId || (!source.local_path && source.page_count === 0)), 'Native connect may activate only a dedicated runtime without unrelated filesystem sources or private pages.');
    const existing = sources.find(source => source.id === sourceId);
    if (existing) requireThat(existing.local_path && existsSync(snapshot) && realpathSync(existing.local_path) === realpathSync(snapshot), 'Native source ID is already registered to another path.');
    if (!existsSync(snapshot)) await mkdir(snapshot, { recursive: true, mode: 0o700 });
    if (!existsSync(join(snapshot, '.git'))) {
      requireThat(readdirSync(snapshot).length === 0, 'Native snapshot folder must be new or empty.');
      git(snapshot, ['init', '--quiet']);
    }
    if (!existsSync(join(snapshot, SNAPSHOT_ANCHOR)) && !state.previous) {
      requireThat(git(snapshot, ['ls-files']) === '', 'A new native source may not adopt existing tracked content.');
      await atomicWrite(confinedOutputPath(snapshot, SNAPSHOT_ANCHOR), ANCHOR_TEXT);
      git(snapshot, ['add', '--', SNAPSHOT_ANCHOR]);
      git(snapshot, ['-c', 'user.name=MolBio projection', '-c', 'user.email=molbio-projection@example.invalid', 'commit', '-m', 'Initialize empty reviewed MolBio source anchor']);
    }
    requireThat(!lstatSync(join(snapshot, '.git')).isSymbolicLink() && git(snapshot, ['remote']) === '' && git(snapshot, ['status', '--porcelain']) === '', 'Native snapshot must be a clean private Git root with no remote.');
    if (!existing) runNativeGBrain(runtime, ['sources', 'add', sourceId, '--path', snapshot, '--name', 'MolBio approved projection', '--no-federated', '--json'], true);
    if (!existsSync(target)) await atomicWrite(target, pack);
    runNativeGBrain(runtime, ['schema', 'validate', 'molbio-team']);
    runNativeGBrain(runtime, ['config', 'set', `schema_pack.source.${sourceId}`, 'molbio-team', '--force']);
    const active = runNativeGBrain(runtime, ['schema', 'active', '--source', sourceId, '--json'], true);
    requireThat(active.pack === 'molbio-team' && active.resolved_from === 'per-source-db', 'Native schema binding did not read back.');
    let writer = runNativeGBrain(runtime, ['sources', 'writer', 'status', sourceId, '--json'], true);
    const bound = writer.bindings?.find(binding => binding.source_id === sourceId && binding.state === 'active');
    if (!bound) {
      runNativeGBrain(runtime, ['sources', 'writer', 'claim', sourceId, '--path', snapshot, '--admin-intent', 'writer_claim', '--expected-state', writer.admin_state, '--json'], true);
      writer = runNativeGBrain(runtime, ['sources', 'writer', 'status', sourceId, '--json'], true);
    } else requireThat(realpathSync(bound.local_path) === realpathSync(snapshot), 'Native source owner points at another canonical root.');
    if (writer.enabled !== true) {
      runNativeGBrain(runtime, ['sources', 'writer', 'activate', '--confirm-quiesced', '--admin-intent', 'writer_activate', '--expected-state', writer.admin_state, '--json'], true);
      writer = runNativeGBrain(runtime, ['sources', 'writer', 'status', sourceId, '--json'], true);
    }
    requireThat(writer.enabled === true, 'Native source persistence did not activate.');
    if (!state.previous) await atomicWrite(ledgerPath, JSON.stringify({ formatVersion: 1, state: 'registered', sourceId, snapshot,
      output: state.local.output, entries: [], commit: null, nativeControlFiles: captureNativeOwner(snapshot), registeredAt: new Date().toISOString(), managed: true }, null, 2));
    return { sourceId, snapshot, connected: true, schemaPack: active.pack, ingestedByConnect: 0, managedPersistence: true,
      next: 'Provision distinct source-allowed and source-denied read OAuth clients into private credential files; review source/profile/privacy policy before native-sync --apply.' };
  });
}

export async function revokeNativeGBrainSource(options) {
  requireThat(typeof options.expectedGeneration === 'string' && options.expectedGeneration, 'Native revoke requires the reviewed publication generation.');
  return withNativeSourceLock(options.runtime, options.sourceId, async () => {
    const state = nativePublicationState(options, 'native-revoke');
    const { previous, beforeEntries, removalPaths, recovering } = state;
    requireThat(options.expectedGeneration === state.local.manifest.generation, 'Projection generation changed; review again before revoking.');
    checkNativeSnapshot(options.snapshot, state);
    if (recovering) await atomicWrite(options.ledgerPath, JSON.stringify({ ...previous, revokeEntries: beforeEntries }, null, 2));
    // Nothing is revoked locally until the removal list is complete.
    const revoked = await revokeProjection(options.output, { expectedGeneration: options.expectedGeneration });
    const local = verifyProjection(options.output);
    requireThat(local.manifest.state === 'revoked' && local.manifest.generation === revoked.generation, 'Publication changed after local revoke; native withdrawal remains pending.');
    const policy = {
      ...options.policy,
      approved: true,
      expectedGeneration: local.manifest.generation,
      profile: local.manifest.profile,
      allowScopeRemoval: true,
      purgeWithdrawnIndexRows: true,
      removalPaths,
    };
    try {
      return await syncNativeLocked({ ...options, policy }, recovering);
    } catch (error) {
      throw new Error(`Local projection revoked; native source refresh remains pending (run native-revoke again to finish it): ${error.message}`);
    }
  });
}

/** Every page the native source may hold. A pending ingestion adds the pages it
 * may have indexed, recorded in the ledger before anything is revoked. */
function revokeRemovalEntries(local, prior) {
  if (prior.state !== 'pending') return prior.entries;
  const sameGeneration = prior.generation === local.manifest.generation && prior.receiptHash === local.manifest.receiptHash;
  requireThat(sameGeneration || Array.isArray(prior.revokeEntries),
    `Native ingestion of generation ${prior.generation} remains pending, and the current projection no longer lists its pages. `
    + 'Nothing was revoked: restore that publication and finish it with native-sync first.');
  const candidates = [
    ...(prior.previousEntries ?? []),
    ...(prior.revokeEntries ?? []),
    ...(sameGeneration ? local.manifest.entries : []),
  ];
  const seen = new Set();
  return candidates.filter(entry => {
    const key = `${entry.relativePath}\0${entry.sha256}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function inspectNativeGBrainConnection({ runtime, sourceId }) {
  requireThat(typeof sourceId === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(sourceId), 'Invalid native source ID.');
  const version = runNativeGBrain(runtime, ['--version']).trim();
  const sources = nativeSources(runtime);
  const source = sources.find(item => item.id === sourceId) ?? null;
  const schema = source ? runNativeGBrain(runtime, ['schema', 'active', '--source', sourceId, '--json'], true) : null;
  return { version, sourceId, source, schema, providers: 'disabled', mode: 'local-keyword',
    readyForAccessReview: Boolean(source && schema?.pack === 'molbio-team' && schema?.resolved_from === 'per-source-db') };
}
