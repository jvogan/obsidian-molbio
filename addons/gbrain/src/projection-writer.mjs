/**
 * Filesystem writer for a MolBio -> GBrain projection.
 *
 * The CLI and the Obsidian plugin share this module so both apply the same
 * output rules: the output folder lives outside the vault, every generated
 * path stays inside the output folder without crossing a symlink, and a
 * manifest records the generated pages so a later run removes pages whose
 * source note became private. The whole write/delete plan is validated before
 * any file changes.
 *
 * Node builtins use bare specifiers ("fs", "path") so the plugin bundle
 * resolves them as externals.
 */

import { createHash, randomUUID } from "crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "fs";
import { mkdir, open, rename, unlink } from "fs/promises";
import { hostname } from "os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "path";
import { MOLBIO_GBRAIN_PACK_NAME, MOLBIO_GBRAIN_SCHEMA_VERSION } from "./projection.mjs";

export const GBRAIN_PROJECTION_MANIFEST = ".molbio-gbrain-manifest.json";
export const GBRAIN_PROJECTION_JOURNAL = ".molbio-gbrain-transaction.json";
export const GBRAIN_PROJECTION_STALE = ".molbio-gbrain-stale.json";
export const GBRAIN_PROJECTION_LOCK = ".molbio-gbrain-writer";
const INTERNAL_FILES = new Set([GBRAIN_PROJECTION_MANIFEST, GBRAIN_PROJECTION_JOURNAL, GBRAIN_PROJECTION_STALE]);
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const HOST_ID = sha256(hostname()).slice(0, 16);
const LOCK_PATTERN = /^\.molbio-gbrain-writer-([a-f0-9]{16})-([1-9][0-9]*)-([a-f0-9-]{36})\.json$/;
const isWriterLock = (name) => LOCK_PATTERN.test(name);

/** Recognize a reserved recovery artifact without trusting its contents. */
export function isProjectionRecoveryArtifactName(name) {
  return name === GBRAIN_PROJECTION_JOURNAL || name === GBRAIN_PROJECTION_STALE || isWriterLock(name)
    || (name.startsWith(`${GBRAIN_PROJECTION_JOURNAL}.tmp-`) && /\.tmp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(name));
}

// Operating systems add these to a folder that a file browser has shown.
// They do not make an output folder "used".
const SYSTEM_FILES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);

/**
 * @typedef {{ relativePath: string, markdown: string, contentHash: string, sourcePath?: string, sourceId?: string }} ProjectionPageLike
 * @typedef {{ schemaVersion: string, packName: string, profile: string, pages: ProjectionPageLike[] }} ProjectionLike
 * @typedef {{ written: number, total: number }} ProjectionWriteProgress
 * @typedef {{ output: string, written: number, removed: number, manifestPath: string, publishReady: boolean, ingestionReady: boolean, generation: string, receiptHash: string, remoteDeletion: string }} ProjectionWriteResult
 * @typedef {{ relativePath: string, sourcePath: string|null, sourceId: string|null, sha256: string, contentHash: string }} PublicationEntry
 * @typedef {{ generatedPaths?: string[], schemaVersion?: string, packName?: string, profile?: string, generation?: string, generatedAt?: string, state?: string, formatVersion?: number, entries?: PublicationEntry[], tombstones?: object[], hashes?: Record<string,string>, readmeHash?: string, receiptHash?: string, remoteDeletion?: string }} PublicationManifest
 * @typedef {{ onProgress?: (progress: ProjectionWriteProgress) => void, checkpoint?: (name: string) => void|Promise<void>, expectedGeneration?: string, revoke?: boolean }} PublicationOptions
 */

/**
 * Resolve the existing ancestor so a new output under an SSD/folder alias
 * receives the same separation checks as an existing output directory.
 * @param {string} path
 * @returns {string}
 */
export function canonicalOutputPath(path) {
  const missing = [];
  let current = path;
  for (;;) {
    try {
      lstatSync(current);
      return resolve(realpathSync(current), ...missing.reverse());
    } catch (error) {
      if (error?.code !== "ENOENT" || dirname(current) === current) throw error;
      // A dangling symlink is not a missing directory we can create safely.
      try {
        if (lstatSync(current).isSymbolicLink()) throw new Error(`Output path contains a dangling symlink: ${current}`);
      } catch (statError) {
        if (statError?.code !== "ENOENT") throw statError;
      }
      missing.push(basename(current));
      current = dirname(current);
    }
  }
}

/**
 * How an output folder overlaps the vault, if at all.
 * @param {string} vault
 * @param {string} output
 * @returns {"same" | "inside-vault" | "contains-vault" | null}
 */
export function outputVaultOverlap(vault, output) {
  const source = resolve(vault);
  const target = resolve(output);
  const contains = (parent, child) => {
    const path = relative(parent, child);
    return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
  };
  if (source === target) return "same";
  if (contains(source, target)) return "inside-vault";
  if (contains(target, source)) return "contains-vault";
  return null;
}

/**
 * @param {string} vault
 * @param {string} output
 * @param {string} [label]
 */
export function assertSeparateTrees(vault, output, label = "--output") {
  if (outputVaultOverlap(vault, output)) {
    throw new Error(`${label} must be outside the Obsidian vault, and must not contain the vault`);
  }
}

/**
 * @param {string} output
 * @param {string} relativePath
 * @returns {string}
 */
export function confinedOutputPath(output, relativePath) {
  if (typeof relativePath !== "string" || !relativePath || isAbsolute(relativePath) || relativePath.split(/[\\/]/).includes("..")) {
    throw new Error(`Unsafe generated path: ${relativePath}`);
  }
  const root = resolve(output);
  const target = resolve(root, relativePath);
  const inside = relative(root, target);
  if (!inside || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw new Error(`Generated path escapes output: ${relativePath}`);
  let current = target;
  while (current !== root) {
    try {
      if (lstatSync(current).isSymbolicLink()) throw new Error(`Generated path contains a symlink: ${relativePath}`);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    current = dirname(current);
  }
  return target;
}

/**
 * @param {string} path
 * @returns {PublicationManifest}
 */
export function readProjectionManifest(path) {
  if (!existsSync(path)) {
    if (existsSync(dirname(path)) && readdirSync(dirname(path)).some((name) => !SYSTEM_FILES.has(name.toLowerCase()) && !isWriterLock(name))) {
      throw new Error(`Missing projection manifest at ${path}. Restore it or regenerate into an empty output folder before syncing GBrain.`);
    }
    return {};
  }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
      || parsed.schemaVersion !== MOLBIO_GBRAIN_SCHEMA_VERSION
      || parsed.packName !== MOLBIO_GBRAIN_PACK_NAME
      || !Array.isArray(parsed.generatedPaths)
      || parsed.generatedPaths.some((value) => typeof value !== "string" || !value)) {
      throw new Error("Unsupported or incomplete manifest");
    }
    return parsed;
  } catch {
    throw new Error(`Cannot read the projection manifest at ${path}. Restore it or regenerate into an empty output folder before syncing GBrain.`);
  }
}

/**
 * @param {string} output
 * @param {Set<string>} knownPaths
 */
export function assertNoUntrackedPages(output, knownPaths) {
  const directories = [output];
  while (directories.length) {
    const directory = directories.pop();
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const local = relative(output, path).split(sep).join("/");
      if (entry.isSymbolicLink()) throw new Error(`Projection output contains a symlink: ${local}`);
      if (entry.isDirectory()) directories.push(path);
      else if (/\.md$/i.test(entry.name) && !knownPaths.has(local)) {
        throw new Error(`Untracked projection page: ${local}. Regenerate into an empty output folder before syncing GBrain.`);
      }
    }
  }
}

/**
 * Validate the entire write/delete plan before changing the output tree.
 * @param {string} output
 * @param {ProjectionLike} projection
 * @returns {{ manifestPath: string, stalePaths: string[], nextPaths: string[], previousGeneration: string|null }}
 */
export function planProjectionWrite(output, projection) {
  const manifestPath = confinedOutputPath(output, GBRAIN_PROJECTION_MANIFEST);
  const previous = readProjectionManifest(manifestPath);
  const previousPaths = previous.generatedPaths ?? [];
  const nextPaths = new Set(projection.pages.map((page) => page.relativePath));
  const knownPaths = new Set(["README.md", ...previousPaths]);
  // An interrupted run may have published a page before updating its manifest.
  // Do not report a successful refresh while an untracked old page remains.
  if (existsSync(output)) assertNoUntrackedPages(output, knownPaths);
  for (const path of ["README.md", ...nextPaths, ...previousPaths]) {
    confinedOutputPath(output, path);
  }
  validateProjection(projection);
  if (existsSync(output)) assertTrackedTree(output, knownPaths);
  for (const entry of previous.entries ?? []) {
    const path = confinedOutputPath(output, entry.relativePath);
    if (existsSync(path) && sha256(readFileSync(path)) !== entry.sha256) throw new Error(`Tracked projection page was edited outside publishing: ${entry.relativePath}. Preserve and review those bytes before regenerating.`);
  }
  if (previous.readmeHash && existsSync(join(output, "README.md")) && sha256(readFileSync(join(output, "README.md"))) !== previous.readmeHash) throw new Error("Projection README was edited outside publishing; preserve and review it before regenerating.");
  return {
    manifestPath,
    stalePaths: previousPaths.filter((path) => !nextPaths.has(path)),
    nextPaths: [...nextPaths].sort(),
    previousGeneration: previous.generation ?? (existsSync(manifestPath) ? sha256(readFileSync(manifestPath)) : null),
  };
}

/**
 * Publish a validated durable intent, then replace tracked pages and commit a
 * hash-bound receipt. Interrupted intents remain ineligible until recovery.
 * @param {string} output
 * @param {ProjectionLike} projection
 * @param {PublicationOptions} [options]
 * @returns {Promise<ProjectionWriteResult>}
 */
export async function writeProjection(output, projection, options = {}) {
  output = canonicalOutputPath(resolve(output));
  return withWriterLock(output, async () => {
    // A durable intent owns only its explicitly listed pages. Finish that
    // intent before computing the next scope, including a narrower retry.
    await recoverLocked(output);
    const plan = planProjectionWrite(output, projection);
    if (plan.stalePaths.length && options.expectedGeneration !== plan.previousGeneration) {
      await atomicWrite(confinedOutputPath(output, GBRAIN_PROJECTION_STALE), JSON.stringify({ generation: plan.previousGeneration,
        reason: "Scope removal requires a reviewed generation", at: new Date().toISOString() }));
      throw new Error("Scope removal requires the reviewed expectedGeneration. Publication marked stale; review the removal plan before retrying.");
    }
    if (options.expectedGeneration !== undefined) {
      if (plan.previousGeneration !== options.expectedGeneration) throw new Error("Projection generation changed; review again before publishing.");
    }
    const previous = readProjectionManifest(plan.manifestPath);
    const generatedAt = new Date().toISOString();
    const generation = randomUUID();
    const entries = projection.pages.map(page => ({
      relativePath: page.relativePath,
      sourcePath: page.sourcePath ?? null,
      sourceId: page.markdown.match(/^molbio_id:\s*"([^"\n]+)"\s*$/m)?.[1] ?? page.sourceId ?? null,
      sha256: sha256(page.markdown),
      contentHash: page.contentHash,
    })).sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    const gone = (previous.entries ?? previous.generatedPaths?.map(relativePath => ({ relativePath, sourcePath: null, sourceId: null, sha256: null, contentHash: previous.hashes?.[relativePath] ?? null })) ?? [])
      .filter(entry => !plan.nextPaths.includes(entry.relativePath));
    const tombstones = [...(previous.tombstones ?? []), ...gone.map(entry => ({ ...entry, removedAt: generatedAt, removedInGeneration: generation, remoteDeletion: "unverified" }))];
    const manifest = {
      schemaVersion: projection.schemaVersion, packName: projection.packName, profile: projection.profile,
      formatVersion: 2, generation, generatedAt, state: options.revoke === true ? "revoked" : "published",
      generatedPaths: plan.nextPaths, hashes: Object.fromEntries(entries.map(page => [page.relativePath, page.contentHash])),
      entries, tombstones, remoteDeletion: "unverified",
    };
    const readme = `# MolBio GBrain projection\n\nDerived search content; read critical stock values again from MolBio.\n\nProfile: ${projection.profile}\nSchema: ${projection.schemaVersion}\n\nPublication generation and freshness are recorded in .molbio-gbrain-manifest.json.\nOnly a verified publication may be ingested. A local revoke does not establish remote deletion.\n`;
    manifest.readmeHash = sha256(readme);
    manifest.receiptHash = receiptHash(manifest);
    const ownedPaths = [...new Set(["README.md", ...(previous.generatedPaths ?? []), ...plan.nextPaths])];
    const preimages = Object.fromEntries(ownedPaths.map(local => {
      const path = confinedOutputPath(output, local);
      return [local, existsSync(path) ? sha256(readFileSync(path)) : null];
    }));
    const journal = { formatVersion: 1, generation, manifest, preimages, previousPaths: previous.generatedPaths ?? [], stalePaths: plan.stalePaths,
      files: [...projection.pages.map(page => ({ relativePath: page.relativePath, content: page.markdown, sha256: sha256(page.markdown) })), { relativePath: "README.md", content: readme, sha256: sha256(readme) }] };
    journal.journalHash = journalHash(journal);
    validateJournal(output, journal);
    await atomicWrite(confinedOutputPath(output, GBRAIN_PROJECTION_JOURNAL), JSON.stringify(journal));
    await options.checkpoint?.("journal");
    return completeJournal(output, journal, options);
  });
}

/** Explicit revoke requires the generation the caller actually reviewed.
 * @param {string} output
 * @param {{expectedGeneration?: string, checkpoint?: (name: string) => void|Promise<void>}} [options]
 */
export async function revokeProjection(output, options = {}) {
  if (typeof options.expectedGeneration !== "string" || !options.expectedGeneration) throw new Error("Revoke requires the reviewed expectedGeneration.");
  return writeProjection(output, { schemaVersion: MOLBIO_GBRAIN_SCHEMA_VERSION, packName: MOLBIO_GBRAIN_PACK_NAME, profile: "coordination", pages: [] }, { ...options, revoke: true });
}

/** Replay only a validated, durable intent. This never scans a vault or calls a provider. */
export async function recoverProjection(output) {
  output = canonicalOutputPath(resolve(output));
  return withWriterLock(output, async () => {
    const result = await recoverLocked(output);
    return { recovered: result !== null, ...inspectProjection(output, { ignoreLock: true }) };
  });
}

async function recoverLocked(output) {
  const path = confinedOutputPath(output, GBRAIN_PROJECTION_JOURNAL);
  if (!existsSync(path)) {
    const pending = readdirSync(output).filter(name => name.startsWith(`${GBRAIN_PROJECTION_JOURNAL}.tmp-`) && isAtomicTemp(name));
    if (pending.length > 1) throw new Error("Multiple staged transaction intents require review; no output changed.");
    if (pending.length === 1) {
      const temp = confinedOutputPath(output, pending[0]);
      let staged;
      try { const candidate = JSON.parse(readFileSync(temp, "utf8")); validateJournal(output, candidate); staged = candidate; }
      catch {
        // An interrupted write before journal rename has no published intent.
        // Preserve the incomplete bytes outside the ingest tree for review.
        await quarantineTemps(output, new Set([GBRAIN_PROJECTION_JOURNAL]));
      }
      if (staged) { await rename(temp, path); await syncDirectory(output); }
    }
    if (!existsSync(path)) {
      const previous = existsSync(join(output, GBRAIN_PROJECTION_MANIFEST)) ? readProjectionManifest(join(output, GBRAIN_PROJECTION_MANIFEST)) : {};
      await quarantineTemps(output, new Set([GBRAIN_PROJECTION_MANIFEST, "README.md", ...(previous.generatedPaths ?? [])]));
      return null;
    }
  }
  let journal;
  try { journal = JSON.parse(readFileSync(path, "utf8")); }
  catch { throw new Error("Projection transaction journal is unreadable; preserve it for review."); }
  validateJournal(output, journal);
  await quarantineTemps(output, new Set([GBRAIN_PROJECTION_JOURNAL, GBRAIN_PROJECTION_MANIFEST, ...journal.files.map(file => file.relativePath)]));
  return completeJournal(output, journal);
}

async function completeJournal(output, journal, options = {}) {
  validateJournal(output, journal);
  const known = new Set(["README.md", ...journal.previousPaths, ...journal.manifest.generatedPaths]);
  assertNoUntrackedPages(output, known);
  assertTrackedTree(output, known);
  // Validate every destination before deleting any old generated page.
  for (const local of [...known, ...journal.stalePaths]) confinedOutputPath(output, local);
  const postimages = new Map(journal.files.map(file => [file.relativePath, file.sha256]));
  for (const local of known) {
    const target = confinedOutputPath(output, local);
    if (!existsSync(target)) continue;
    const current = sha256(readFileSync(target));
    if (current !== journal.preimages[local] && current !== postimages.get(local)) throw new Error(`Projection file changed outside its pending transaction: ${local}. Preserve and review it before recovery.`);
  }
  let removed = 0;
  for (const stale of journal.stalePaths) {
    const target = confinedOutputPath(output, stale);
    if (existsSync(target)) { await unlink(target); await syncDirectory(dirname(target)); removed++; }
    await options.checkpoint?.("remove");
  }
  let written = 0;
  const total = journal.files.length - 1;
  options.onProgress?.({ written, total });
  for (const file of journal.files) {
    await atomicWrite(confinedOutputPath(output, file.relativePath), file.content);
    if (file.relativePath !== "README.md") {
      written++; options.onProgress?.({ written, total });
      await options.checkpoint?.("page");
    }
  }
  validatePublishedFiles(output, journal.manifest);
  await options.checkpoint?.("validated");
  const manifestPath = confinedOutputPath(output, GBRAIN_PROJECTION_MANIFEST);
  await atomicWrite(manifestPath, `${JSON.stringify(journal.manifest, null, 2)}\n`);
  await options.checkpoint?.("manifest");
  const recorded = readProjectionManifest(manifestPath);
  validatePublishedFiles(output, recorded);
  if (recorded.receiptHash !== journal.manifest.receiptHash) throw new Error("Published receipt changed during commit.");
  // A journal, even beside a complete manifest, means publication is pending.
  await unlink(confinedOutputPath(output, GBRAIN_PROJECTION_JOURNAL));
  const staleMarker = confinedOutputPath(output, GBRAIN_PROJECTION_STALE);
  if (existsSync(staleMarker)) await unlink(staleMarker);
  await syncDirectory(output);
  return { output, written, removed, manifestPath, publishReady: true, ingestionReady: false,
    generation: journal.generation, receiptHash: journal.manifest.receiptHash, remoteDeletion: "unverified" };
}

function validateProjection(projection) {
  if (projection?.schemaVersion !== MOLBIO_GBRAIN_SCHEMA_VERSION || projection.packName !== MOLBIO_GBRAIN_PACK_NAME || !Array.isArray(projection.pages)) throw new Error("Unsupported projection schema.");
  const paths = new Set();
  for (const page of projection.pages) {
    const local = page.relativePath;
    if (typeof local !== "string" || !/^[^\\\0]+\.md$/.test(local) || local === "README.md" || local.startsWith(".") || local.includes("//") || local.split("/").some(part => !part || part === "." || part === ".." || part.startsWith(".")) || paths.has(local.toLowerCase())) throw new Error(`Unsafe or duplicate generated path: ${local}`);
    if (typeof page.markdown !== "string" || typeof page.contentHash !== "string" || !page.contentHash) throw new Error(`Incomplete generated page: ${local}`);
    paths.add(local.toLowerCase());
  }
}

function receiptHash(manifest) {
  const { receiptHash: ignored, ...body } = manifest;
  return sha256(JSON.stringify(body));
}

function journalHash(journal) {
  const { journalHash: ignored, ...body } = journal;
  return sha256(JSON.stringify(body));
}

function validateManifestV2(manifest) {
  if (!manifest || manifest.formatVersion !== 2 || typeof manifest.generation !== "string" || !Number.isFinite(Date.parse(manifest.generatedAt)) || !["published", "revoked"].includes(manifest.state)
    || !Array.isArray(manifest.entries) || !Array.isArray(manifest.generatedPaths) || !Array.isArray(manifest.tombstones) || manifest.receiptHash !== receiptHash(manifest)) throw new Error("Publication receipt is missing or invalid; regenerate before ingesting.");
  if (manifest.schemaVersion !== MOLBIO_GBRAIN_SCHEMA_VERSION || manifest.packName !== MOLBIO_GBRAIN_PACK_NAME) throw new Error("Unsupported publication schema.");
  if (manifest.entries.some(entry => !entry || typeof entry.relativePath !== "string" || typeof entry.contentHash !== "string" || typeof entry.sha256 !== "string")
    || manifest.generatedPaths.some(path => typeof path !== "string")
    || manifest.tombstones.some(entry => !entry || typeof entry.relativePath !== "string" || typeof entry.removedInGeneration !== "string")) throw new Error("Malformed publication entries or tombstones.");
  const paths = manifest.entries.map(entry => entry.relativePath);
  if (new Set(paths.map(path => path.toLowerCase())).size !== paths.length || JSON.stringify([...paths].sort()) !== JSON.stringify([...manifest.generatedPaths].sort())
    || manifest.entries.some(entry => !/^[a-f0-9]{64}$/.test(entry.sha256)) || !/^[a-f0-9]{64}$/.test(manifest.readmeHash)) throw new Error("Incomplete publication entries.");
  validateProjection({ ...manifest, pages: manifest.entries.map(entry => ({ ...entry, markdown: "" })) });
}

function validateJournal(output, journal) {
  if (!journal || journal.formatVersion !== 1 || journal.journalHash !== journalHash(journal) || journal.generation !== journal.manifest?.generation || !journal.preimages || typeof journal.preimages !== "object" || !Array.isArray(journal.files) || !Array.isArray(journal.previousPaths) || !Array.isArray(journal.stalePaths)) throw new Error("Invalid projection transaction journal.");
  validateManifestV2(journal.manifest);
  const allowed = new Map([...journal.manifest.entries.map(entry => [entry.relativePath, entry.sha256]), ["README.md", journal.manifest.readmeHash]]);
  if (allowed.size !== journal.files.length || journal.files.some(file => typeof file.content !== "string" || allowed.get(file.relativePath) !== sha256(file.content) || file.sha256 !== sha256(file.content))) throw new Error("Projection staged content does not match its receipt.");
  if (new Set(journal.files.map(file => file.relativePath)).size !== journal.files.length) throw new Error("Duplicate staged path.");
  const owned = [...new Set([...allowed.keys(), ...journal.previousPaths])].sort();
  if (JSON.stringify(Object.keys(journal.preimages).sort()) !== JSON.stringify(owned)
    || Object.values(journal.preimages).some(value => value !== null && (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)))) throw new Error("Invalid transaction preimage coverage.");
  for (const path of [...allowed.keys(), ...journal.previousPaths, ...journal.stalePaths]) {
    if (path !== "README.md" && (typeof path !== "string" || !path.endsWith(".md") || path.startsWith("."))) throw new Error("Invalid transaction path.");
    confinedOutputPath(output, path);
  }
  if (journal.stalePaths.some(path => !journal.previousPaths.includes(path) || allowed.has(path))) throw new Error("Invalid transaction deletion scope.");
}

function validatePublishedFiles(output, manifest) {
  validateManifestV2(manifest);
  const known = new Set(["README.md", ...manifest.generatedPaths]);
  assertTrackedTree(output, known);
  for (const [local, hash] of [...manifest.entries.map(entry => [entry.relativePath, entry.sha256]), ["README.md", manifest.readmeHash]]) {
    const path = confinedOutputPath(output, local);
    if (!existsSync(path) || !lstatSync(path).isFile() || sha256(readFileSync(path)) !== hash) throw new Error(`Published content hash mismatch: ${local}`);
  }
}

function assertTrackedTree(output, known) {
  const directories = [output];
  while (directories.length) {
    const directory = directories.pop();
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const local = relative(output, path).split(sep).join("/");
      if (entry.isSymbolicLink()) throw new Error(`Projection output contains a symlink: ${local}`);
      if (entry.isDirectory()) directories.push(path);
      else if (!known.has(local) && !INTERNAL_FILES.has(local) && !isWriterLock(local) && !SYSTEM_FILES.has(local.toLowerCase())) throw new Error(`Untracked projection file: ${local}; preserved, but this tree is not eligible for ingestion.`);
    }
  }
}

/** Local status is deliberately distinct from source access/citation/deletion acceptance. */
export function inspectProjection(output, options = {}) {
  try {
    output = canonicalOutputPath(resolve(output));
    assertOutputRoot(output);
    if (existsSync(confinedOutputPath(output, GBRAIN_PROJECTION_STALE))) throw new Error("Publication marked stale: review and publish the current scope before ingestion.");
    if (existsSync(confinedOutputPath(output, GBRAIN_PROJECTION_JOURNAL))) throw new Error("Interrupted publication: recover before ingestion.");
    if (!options.ignoreLock && existsSync(output) && readdirSync(output).some(isWriterLock)) throw new Error("Projection writer is active or requires recovery.");
    const manifest = readProjectionManifest(confinedOutputPath(output, GBRAIN_PROJECTION_MANIFEST));
    validatePublishedFiles(output, manifest);
    return { output, publishReady: true, ingestionReady: false, remoteVerification: "unverified", manifest,
      message: "Local publication verified. Source-level access, citations, and remote deletion require independent read-only verification." };
  } catch (error) {
    return { output, publishReady: false, ingestionReady: false, remoteVerification: "unverified", message: error instanceof Error ? error.message : String(error) };
  }
}

export function verifyProjection(output) {
  const status = inspectProjection(output);
  if (!status.publishReady) throw new Error(status.message);
  return status;
}

function assertOutputRoot(output) {
  let current = resolve(output);
  for (;;) {
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) throw new Error(`Projection root contains a symlink: ${current}`);
    if (dirname(current) === current) break;
    current = dirname(current);
  }
  if (existsSync(output) && !lstatSync(output).isDirectory()) throw new Error("Projection output must be a directory.");
}

async function withWriterLock(output, fn) {
  assertOutputRoot(output);
  await mkdir(output, { recursive: true });
  const token = randomUUID();
  // Every contender first publishes its own uniquely named claim, then checks
  // for other live claims. A later contender always observes the current
  // writer; simultaneous contenders may both refuse, which is safe to retry.
  // Dead claims have unique names, so stale cleanup cannot unlink a new
  // writer's lock (the usual shared-lock-file stale-reclaim race).
  const name = `${GBRAIN_PROJECTION_LOCK}-${HOST_ID}-${process.pid}-${token}.json`;
  const path = confinedOutputPath(output, name);
  let handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify({ host: hostname(), pid: process.pid, token }));
    await handle.sync(); await handle.close(); handle = null;
    await syncDirectory(output);
    for (const other of readdirSync(output).filter(value => value !== name && isWriterLock(value))) {
      const [, host, pid] = other.match(LOCK_PATTERN);
      if (host !== HOST_ID) throw new Error("Projection writer is active or requires recovery on its originating host.");
      let alive = true;
      try { process.kill(Number(pid), 0); } catch (error) { if (error?.code === "ESRCH") alive = false; }
      if (alive) throw new Error("Projection writer is active; retry after it completes.");
      try { await unlink(confinedOutputPath(output, other)); } catch (error) { if (error?.code !== "ENOENT") throw error; }
    }
    return await fn();
  } finally {
    await handle?.close();
    if (existsSync(path)) { await unlink(path); await syncDirectory(output); }
  }
}

/** Shared local mutex for an integration's dedicated state directory. */
export async function withProjectionFilesystemLock(directory, fn) {
  return withWriterLock(canonicalOutputPath(resolve(directory)), fn);
}

const isAtomicTemp = (name) => /\.tmp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(name);

async function quarantineTemps(output, known) {
  // Preserve interrupted temporary bytes outside the ingest tree. Only exact
  // known generated/control destinations qualify; user/untracked files stay.
  let recovery;
  const directories = [output];
  while (directories.length) {
    const directory = directories.pop();
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error(`Projection output contains a symlink: ${entry.name}`);
      const path = join(directory, entry.name);
      if (entry.isDirectory()) directories.push(path);
      else if (isAtomicTemp(entry.name)) {
        const local = relative(output, path).split(sep).join("/");
        const original = local.replace(/\.tmp-[a-f0-9-]{36}$/, "");
        if (!known.has(original)) continue;
        if (!recovery) {
          recovery = join(dirname(output), `.${basename(output)}.molbio-recovery-${randomUUID()}`);
          await mkdir(recovery, { mode: 0o700 });
        }
        const target = confinedOutputPath(recovery, local);
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await rename(confinedOutputPath(output, local), target);
        await syncDirectory(dirname(path)); await syncDirectory(dirname(target));
      }
    }
  }
}

async function syncDirectory(path) {
  const handle = await open(path, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

/**
 * @param {string} path
 * @param {string} content
 */
export async function atomicWrite(path, content) {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${randomUUID()}`;
  // Exclusive creation must not follow an existing temporary-file symlink.
  const handle = await open(temp, "wx", 0o600);
  try {
    await handle.writeFile(content);
    await handle.sync();
    await handle.close();
    await rename(temp, path);
    await syncDirectory(dirname(path));
  } finally {
    await handle.close().catch(() => {});
    if (existsSync(temp)) await unlink(temp);
  }
}
