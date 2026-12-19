/** Opt-in bootstrap for a new, dedicated, local-only GBrain index. */
import { spawnSync } from 'node:child_process';
import { accessSync, constants, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as yaml from 'js-yaml';
import { registerNativeGBrainSource } from './native-gbrain.mjs';
import { shellQuote } from './projection.mjs';
import { confinedOutputPath, outputVaultOverlap, verifyProjection } from './projection-writer.mjs';

const runtimeCommit = 'eb74799ee8d3debeea34cdd7cd2f30a3406e11af';
const sourceId = 'molbio-team';
const git = '/usr/bin/git';
const gitEnv = { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1' };

function absolute(path, flag) {
  if (typeof path !== 'string' || !isAbsolute(path) || /[\r\n\0]/.test(path)) throw new Error(`${flag} requires an absolute path.`);
  return resolve(path);
}

function executable(path, label) {
  try {
    const full = realpathSync(path);
    if (lstatSync(full).isFile()) {
      accessSync(full, constants.X_OK);
      return full;
    }
  } catch { /* Report the required tool, without subprocess diagnostics. */ }
  throw new Error(`${label} must point to an executable file.`);
}

function checkCheckout(root) {
  function inspect(...args) {
    const result = spawnSync(git, ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
      { cwd: root, env: gitEnv, encoding: 'utf8', timeout: 30_000 });
    if (result.status !== 0) throw new Error('Cannot verify the GBrain checkout. Use a dedicated clone of the official repository.');
    return result.stdout.trim();
  }
  if (inspect('rev-parse', '--verify', 'HEAD') !== runtimeCommit) throw new Error(`Use GBrain revision ${runtimeCommit} before continuing.`);
  if (inspect('status', '--porcelain', '--untracked-files=no')) throw new Error('The GBrain checkout has tracked changes. Use a clean checkout.');
}

function publicationVisibility({ output, manifest }) {
  if (manifest.state !== 'published') throw new Error('Write a current publication before setting up the local source.');
  let visibility;
  for (const entry of manifest.entries) {
    const page = readFileSync(confinedOutputPath(output, entry.relativePath), 'utf8');
    const header = page.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
    let metadata;
    try { if (header) metadata = yaml.load(header[1]); } catch { /* Never include page content in parser diagnostics. */ }
    if (!metadata || metadata.projection_profile !== manifest.profile || typeof metadata.visibility !== 'string'
        || !metadata.visibility.trim() || (visibility !== undefined && visibility !== metadata.visibility)) {
      throw new Error('Publish pages with one profile and visibility before setting up the local source.');
    }
    visibility = metadata.visibility;
  }
  return visibility ?? 'team';
}

// Native administration normally requires an initialized home. Only bootstrap
// and scoped reader registration run outside that command set.
function runSetup(runtime, args) {
  const result = spawnSync(runtime.bunPath, ['--no-env-file', runtime.cliPath, ...args], {
    cwd: runtime.home, encoding: 'utf8', timeout: 120_000, maxBuffer: 8 * 1024 * 1024,
    env: { ...gitEnv, PATH: `${dirname(runtime.bunPath)}:/usr/bin:/bin`, HOME: runtime.home, GBRAIN_HOME: runtime.home, GBRAIN_SWEEP: '0' },
  });
  if (result.status !== 0) throw new Error('Local GBrain command failed.');
  return result.stdout;
}

function privateFile(path, data) {
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx', flush: true });
}

function createReader(runtime, name, source, path) {
  const response = runSetup(runtime, ['auth', 'register-client', `molbio-${name}-reader`, '--grant-types', 'client_credentials',
    '--scopes', 'read', '--source', source, '--federated-read', source]);
  const clientId = response.match(/Client ID:[ \t]+(\S+)/)?.[1];
  const clientSecret = response.match(/Client Secret:[ \t]+(\S+)/)?.[1];
  if (!clientId || !clientSecret || clientId === clientSecret) throw new Error('Invalid reader credentials.');
  privateFile(path, { clientId, clientSecret });
  return clientId;
}

/** A preview inspects local files only. Apply verifies Git before creating any state. */
export async function setupLocalGBrain({ output, workDir, runtimeSource, bunPath, apply = false }) {
  const local = verifyProjection(absolute(output, '--output'));
  const visibility = publicationVisibility(local);
  runtimeSource = absolute(runtimeSource, '--runtime-source');
  if (!lstatSync(runtimeSource, { throwIfNoEntry: false })?.isDirectory()) throw new Error('--runtime-source must be a dedicated GBrain checkout.');
  runtimeSource = realpathSync(runtimeSource);
  const cliPath = confinedOutputPath(runtimeSource, 'src/cli.ts');
  if (!lstatSync(join(runtimeSource, '.git'), { throwIfNoEntry: false })?.isDirectory()
      || !lstatSync(cliPath, { throwIfNoEntry: false })?.isFile()) throw new Error('The GBrain checkout needs .git and src/cli.ts.');
  if (!lstatSync(join(runtimeSource, 'node_modules'), { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('Install GBrain dependencies in the runtime checkout with bun install --ignore-scripts --frozen-lockfile --production.');
  }
  bunPath = executable(absolute(bunPath, '--bun'), '--bun');
  executable(git, 'Git at /usr/bin/git');
  workDir = absolute(workDir, '--work-dir');
  if (lstatSync(workDir, { throwIfNoEntry: false })) throw new Error('--work-dir must be a new directory. Existing paths and symlinks are refused.');
  if (!lstatSync(dirname(workDir), { throwIfNoEntry: false })?.isDirectory()) throw new Error('--work-dir needs an existing parent directory. Use its real path instead of a symlink.');
  workDir = join(realpathSync(dirname(workDir)), basename(workDir));
  if (outputVaultOverlap(local.output, workDir) || outputVaultOverlap(runtimeSource, workDir) || outputVaultOverlap(local.output, runtimeSource)) {
    throw new Error('Keep the publication, GBrain checkout and new work directory separate.');
  }
  const connectionPath = join(workDir, 'connection.json');
  const { generation, profile, entries, receiptHash } = local.manifest;
  const summary = { output: local.output, workDir, runtimeSource, bunPath, runtimeCommit, sourceId, connectionPath,
    reviewedGeneration: generation, profile, visibility, pages: entries.length, ingestedPages: 0, approved: false };
  if (apply !== true) return { ...summary, mode: 'dry-run', revisionVerified: false, next: [
    'Review the paths and publication. Repeat with --apply to check the Git revision and create an empty local source and two read-only clients.',
  ] };

  checkCheckout(runtimeSource);
  const runtime = { bunPath, cliPath, home: join(workDir, 'state') };
  const connection = { runtime, sourceId, output: local.output, snapshot: join(workDir, 'snapshot'), ledgerPath: join(workDir, 'ledger.json'),
    managePersistence: true, allowedCredentials: join(workDir, 'allowed.json'), deniedCredentials: join(workDir, 'denied.json') };
  // Exclusive creation prevents reuse of a home or client files, including
  // when another setup has started since the path checks.
  mkdirSync(workDir, { mode: 0o700 });
  let phase = 'initializing the embedding-disabled PGLite home';
  try {
    mkdirSync(runtime.home, { mode: 0o700 });
    const init = JSON.parse(runSetup(runtime, ['init', '--pglite', '--no-embedding', '--db-only', '--path', join(runtime.home, 'brain.pglite'),
      '--search-mode', 'conservative', '--non-interactive', '--json']));
    if (init?.embedding_check?.skipped !== 'no_embedding') throw new Error('Unexpected embedding configuration.');
    phase = 'registering the empty source and schema pack';
    const registered = await registerNativeGBrainSource(connection);
    if (!registered.connected || registered.ingestedByConnect !== 0) throw new Error('Expected an empty local source.');
    phase = 'creating the private reader credentials';
    const allowedPrincipal = createReader(runtime, 'allowed', sourceId, connection.allowedCredentials);
    const deniedPrincipal = createReader(runtime, 'denied', 'default', connection.deniedCredentials);
    if (allowedPrincipal === deniedPrincipal) throw new Error('Expected distinct readers.');
    phase = 'checking the current publication and writing the draft connection';
    if (verifyProjection(local.output).manifest.receiptHash !== receiptHash) throw new Error('Publication changed.');
    privateFile(connectionPath, { ...connection, policy: { approved: false, sourceId, allowedPrincipal, deniedPrincipal,
      expectedGeneration: generation, profile, visibility, privacy: 'reviewed-redacted' } });
  } catch {
    // Registration output and parse errors may contain credentials. Preserve
    // private state for inspection and never echo the runtime's diagnostics.
    throw new Error(`Local setup stopped while ${phase}. Keep the partial work directory private. Review it and retry with a new --work-dir.`);
  }
  const helper = fileURLToPath(new URL('../bin/molbio-gbrain.mjs', import.meta.url));
  return { ...summary, mode: 'apply', revisionVerified: true, next: [
    'Review the pages and draft policy. Preview sync before setting policy.approved to true.',
    ['node', helper, 'native-sync', '--connection', connectionPath].map(shellQuote).join(' '),
  ] };
}
