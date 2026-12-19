#!/usr/bin/env node

import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import * as yaml from "js-yaml";
import {
  MOLBIO_GBRAIN_PACK_NAME,
  buildGBrainProjection,
  withGBrainPublicSequenceWhitelist,
  buildGBrainSetupPlan,
  isManagedExportPath,
  shellQuote,
} from "../src/projection.mjs";
import {
  GBRAIN_PROJECTION_MANIFEST,
  assertSeparateTrees,
  atomicWrite,
  canonicalOutputPath,
  confinedOutputPath,
  writeProjection,
  inspectProjection,
  verifyProjection,
  recoverProjection,
  revokeProjection,
  planProjectionWrite,
  isProjectionRecoveryArtifactName,
} from "../src/projection-writer.mjs";
import { checkIngestionReadiness } from "../src/remote-verification.mjs";
import { setupLocalGBrain } from "../src/local-setup.mjs";
import { inspectNativePublication, registerNativeGBrainSource, syncNativeGBrainProjection, queryNativeGBrainSource, verifyNativeGBrainProjection, revokeNativeGBrainSource, inspectNativeGBrainConnection, assertNativeGBrainRuntimeConfig } from "../src/native-gbrain.mjs";

const helperPath = fileURLToPath(import.meta.url);
const addonRoot = resolve(dirname(helperPath), "..");
const packPath = join(addonRoot, "schema-pack", "pack.yaml");
const installedPackRelativePath = `schema-packs/${MOLBIO_GBRAIN_PACK_NAME}/pack.yaml`;
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === helperPath) {
  const argv = process.argv.slice(2);
  const command = argv.shift() ?? "help";
  try {
    const flags = parseFlags(argv, command);
    if (command === "project") await runProject(flags);
    else if (command === "setup-local") {
      const result = await setupLocalGBrain({
        output: flags.output, workDir: flags["work-dir"], runtimeSource: flags["runtime-source"],
        bunPath: flags.bun, apply: flags.apply === true,
      });
      console.log(JSON.stringify(result, null, 2));
    } else if (command === "plan") runPlan(flags);
    else if (command === "install-pack") await runInstallPack(flags);
    else if (command === "doctor") runDoctor(flags);
    else if (["status", "verify", "recover", "revoke"].includes(command)) await runPublicationCommand(command, flags);
    else if (["native-status", "native-connect", "native-sync", "native-query", "native-verify", "native-revoke"].includes(command)) await runNativeCommand(command, flags);
    else if (command === "help" || command === "--help" || command === "-h") printHelp();
    else throw new Error(`Unknown command: ${command}`);
  } catch (error) {
    const usage = error?.usage === true;
    console.error(`${usage ? "Usage error: " : ""}${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = usage ? 2 : 1;
  }
}

async function runProject(options) {
  const requestedVault = requirePath(options.vault, "--vault");
  if (!existsSync(requestedVault)) throw new Error(`Vault folder not found: ${requestedVault}`);
  if (!lstatSync(requestedVault).isDirectory()) throw new Error(`Not a folder: ${requestedVault}`);
  const vault = realpathSync(requestedVault);
  if (existsSync(join(vault, "_molbio", "team-inventory.json"))) {
    throw new Error("Raw CLI projection of a shared inventory vault is refused. Publish through the authority's accepted inventory snapshot API or the Team memory UI, which verifies accepted-head receipts; a synced Markdown file is not an accepted stock state.");
  }
  const output = canonicalOutputPath(requirePath(options.output, "--output"));
  assertSeparateTrees(vault, output);
  const parseWarnings = [];
  const vaultPaths = [];
  const records = readVaultRecords(vault, parseWarnings, vaultPaths);
  const scopePaths = options["scope-file"] === undefined ? undefined
    : [...new Set(readFileSync(requirePath(options["scope-file"], "--scope-file"), "utf8")
      .replace(/^\uFEFF/, "").split(/\r?\n/).filter((path) => path !== ""))];
  if (scopePaths) {
    const knownPaths = new Set(records.map((record) => record.sourcePath));
    for (const path of scopePaths) {
      if (!knownPaths.has(path)) throw new Error(`Scope path not found in vault records: ${JSON.stringify(path)}. Use exact vault-relative paths, including .md.`);
    }
  }
  const projection = buildGBrainProjection(withGBrainPublicSequenceWhitelist(records, undefined, scopePaths), {
    profile: options.profile ?? "coordination",
    visibility: options.visibility ?? "team",
    includeUnclassified: options["include-all-notes"] === true,
    includeExports: options["include-exports"] === true,
    includeSequences: options["include-sequences"] === true,
    scopePaths,
    vaultPaths,
    vaultRoots: [requestedVault, vault],
  });
  const report = {
    mode: options.apply === true ? "apply" : "dry-run",
    vault,
    output,
    scopePaths,
    ...(scopePaths?.length === 0 ? { message: "No notes selected. Nothing will be written." } : {}),
    ...projection.stats,
    publicationPlan: scopePaths?.length === 0 ? null : publicationPreview(output, projection),
    warnings: [...parseWarnings, ...projection.warnings],
    skipped: projection.skipped,
    privacy: {
      noteBodies: projection.profile === "coordination" ? "withheld" : "redacted",
      sequences: projection.profile === "knowledge" && options["include-sequences"] === true ? "included" : "withheld",
      privateNotesExcluded: projection.skipped.filter((item) => item.reason === "private note").length,
      exportCopiesExcluded: projection.skipped.filter((item) => item.reason === "managed export copy").length,
      privateNameSkips: projection.stats.privateNameSkips,
      privateContentSkips: projection.stats.privateContentSkips,
    },
  };
  if (options.apply === true && scopePaths?.length !== 0) report.publication = await writeProjection(output, projection, { expectedGeneration: options.generation });
  if (options.human === true) {
    if (report.message) console.log(report.message);
    console.log(`Projected pages: ${report.projectedPages}`);
    console.log(`Note bodies: ${report.privacy.noteBodies}`);
    console.log(`Sequences: ${report.privacy.sequences}`);
    console.log(`Private notes excluded: ${report.privacy.privateNotesExcluded}`);
    console.log(`Export copies excluded: ${report.privacy.exportCopiesExcluded}`);
    console.log(`Private-name pages skipped: ${report.privacy.privateNameSkips}`);
    console.log(`Private-content pages skipped: ${report.privacy.privateContentSkips}`);
    console.log(`Warnings: ${report.warnings.length}`);
  } else console.log(JSON.stringify(report, null, 2));
}

function runPlan(options) {
  const projectionPath = requirePath(options.output ?? options.projection, "--output");
  if (!existsSync(join(projectionPath, GBRAIN_PROJECTION_MANIFEST))) {
    throw new Error(`Projection output not found: ${projectionPath}. Create it with project --vault <path> --output ${projectionPath} --apply.`);
  }
  const connectionPath = options.connection === undefined ? undefined : requirePath(options.connection, "--connection");
  const sourceId = connectionPath ? readSetupConnection(connectionPath).sourceId : options.source;
  if (connectionPath && options.source !== undefined && options.source !== sourceId) {
    throw new Error("--source must match sourceId in the connection file.");
  }
  const publication = verifyProjection(projectionPath);
  const plan = buildGBrainSetupPlan({
    sourceId,
    projectionPath,
    packName: options.pack ?? MOLBIO_GBRAIN_PACK_NAME,
    displayName: options.name,
    federated: options.federated !== "false",
    helperPath,
    connectionPath,
    exampleQuery: firstPublishedPageTitle(publication),
  });
  plan.publication = publication;
  plan.notes.push("After indexing, run native-verify to check source access, citations and deletions. Local publishReady checks the exported pages only.");
  console.log(JSON.stringify(plan, null, 2));
}

function firstPublishedPageTitle(publication) {
  const entry = publication.manifest.entries[0];
  if (!entry) return undefined;
  const page = readFileSync(confinedOutputPath(publication.output, entry.relativePath));
  if (createHash("sha256").update(page).digest("hex") !== entry.sha256) {
    throw new Error(`Published content hash mismatch: ${entry.relativePath}`);
  }
  const { frontmatter } = parseMarkdown(page.toString("utf8"));
  return typeof frontmatter.title === "string" ? frontmatter.title : undefined;
}

async function runPublicationCommand(command, options) {
  const output = canonicalOutputPath(requirePath(options.output, "--output"));
  let report;
  if (command === "recover") {
    report = options.apply === true ? await recoverProjection(output)
      : { mode: "dry-run", ...inspectProjection(output), next: "Review pending output, then recover --output <path> --apply." };
    if (options.apply === true && !report.publishReady) process.exitCode = 2;
  } else if (command === "revoke") {
    const plan = planProjectionWrite(output, { schemaVersion: "molbio.gbrain-projection.v1", packName: MOLBIO_GBRAIN_PACK_NAME, profile: "coordination", pages: [] });
    report = options.apply === true ? await revokeProjection(output, { expectedGeneration: options.generation })
      : { mode: "dry-run", output, reviewedGeneration: plan.previousGeneration,
        pagesToRemove: plan.stalePaths.length, remoteDeletion: "unverified",
        next: "Revoke only the reviewed generation with --generation <reviewedGeneration> --apply. This removes local projected pages; remote deletion requires separate verification." };
  } else {
    report = inspectProjection(output);
    if (options.evidence !== undefined) {
      const evidence = JSON.parse(readFileSync(requirePath(options.evidence, "--evidence"), "utf8"));
      report = { ...report, remote: checkIngestionReadiness(output, evidence, options.source) };
      report.ingestionReady = report.remote.ingestionReady;
    }
    if (command === "verify" && (!report.publishReady || (options["require-ingestion"] === true && !report.ingestionReady))) process.exitCode = 2;
  }
  console.log(JSON.stringify(report, null, 2));
}

function publicationPreview(output, projection) {
  try { return planProjectionWrite(output, projection); }
  catch (error) {
    if (existsSync(output) && readdirSync(output).some(isProjectionRecoveryArtifactName)) return { recoveryRequired: true, message: error.message };
    throw error;
  }
}

async function runNativeCommand(command, flags) {
  const connectionPath = requirePath(flags.connection, "--connection");
  const connection = readSetupConnection(connectionPath);
  const options = { ...connection, ...(flags.output ? { output: requirePath(flags.output, "--output") } : {}) };
  if (flags.policy) {
    try { options.policy = JSON.parse(readFileSync(requirePath(flags.policy, "--policy"), "utf8")); }
    catch (error) {
      if (error instanceof SyntaxError) throw new Error("The policy file must contain valid JSON.");
      throw error;
    }
  }
  let result;
  if (command === "native-status") result = inspectNativeGBrainConnection(options);
  else if (command === "native-query") result = await queryNativeGBrainSource({ ...options, credentialsFile: options.allowedCredentials, query: flags.query });
  else if (command === "native-verify") result = await verifyNativeGBrainProjection(options);
  else if (flags.apply !== true) {
    checkSetupRuntime(connectionPath);
    const { local, removalPaths } = inspectNativePublication(options, command);
    const policy = options.policy;
    result = { mode: "dry-run", command, sourceId: options.sourceId, output: local.output, snapshot: options.snapshot,
      reviewedGeneration: local.manifest.generation, profile: local.manifest.profile, pages: local.manifest.entries.length,
      removalPaths, policyApproved: policy?.approved === true,
      policyMatchesPublication: policy?.expectedGeneration === local.manifest.generation
        && policy?.profile === local.manifest.profile && policy?.sourceId === options.sourceId,
      accessVerified: false,
      providers: "disabled: local keyword-only PGLite; no embeddings, extraction, or models",
      requirements: ["Dedicated initialized keyless runtime and committed source snapshot", "Distinct allowed and denied OAuth readers verified before publication", "Current reviewed source/profile/visibility/privacy policy", "Generation-bound scope-removal review"] };
  } else if (command === "native-connect") result = await registerNativeGBrainSource(options);
  else if (command === "native-sync") result = await syncNativeGBrainProjection(options);
  else result = await revokeNativeGBrainSource({ ...options, expectedGeneration: flags.generation });
  console.log(JSON.stringify(result, null, 2));
}

async function runInstallPack(options) {
  if (options.apply && !options.connection && !options["config-dir"] && !process.env.GBRAIN_HOME) {
    throw new Error("Choose a dedicated GBrain home with --connection or --config-dir before installing the pack.");
  }
  const target = options.connection === undefined
    ? join(resolveGBrainConfigDir(options["config-dir"]), installedPackRelativePath)
    : checkSetupRuntime(requirePath(options.connection, "--connection")).installedPack;
  const source = readFileSync(packPath, "utf8");
  if (existsSync(target)) {
    checkSetupFile(target, "Installed schema pack");
    const current = readFileSync(target, "utf8");
    if (current !== source && options.force !== true) {
      throw new Error(`Refusing to replace a different pack at ${target}; review it, then rerun with --force --apply.`);
    }
  }
  if (options.apply === true) await atomicWrite(target, source);
  console.log(JSON.stringify({ mode: options.apply === true ? "apply" : "dry-run", source: packPath, target }, null, 2));
}

function runDoctor(options) {
  if (options.connection !== undefined) {
    const connectionPath = requirePath(options.connection, "--connection");
    const report = checkDoctorConnection(connectionPath);
    console.log(JSON.stringify(report, null, 2));
    if (!report.configurationReady) process.exitCode = 2;
    return;
  }

  const configDir = resolveGBrainConfigDir(options["config-dir"]);
  const pack = inspectInstalledPack(join(configDir, installedPackRelativePath));
  const next = [`Check a dedicated runtime: ${setupCommand("doctor", "--connection", "<connection.json>")}`];
  if (!options["config-dir"] && !process.env.GBRAIN_HOME) {
    next.unshift("For a new local index, follow the setup-local instructions. Keep your personal GBrain home separate.");
  } else if (!pack.packInstalled) next.unshift(`Install the pack: ${setupCommand("install-pack", "--config-dir", configDir, "--apply")}`);
  else if (!pack.packMatches) next.unshift("Review the installed pack before replacing it.");
  console.log(JSON.stringify({ mode: "pack-check", ...pack, next }, null, 2));
  if (!pack.packMatches) process.exitCode = 2;
}

function checkDoctorConnection(connectionPath) {
  const next = `Check the runtime and source: ${setupCommand("native-status", "--connection", connectionPath)}`;
  const report = {
    mode: "connection-check",
    connectionPath,
  };
  try {
    const { runtime, sourceId, installedPack } = checkSetupRuntime(connectionPath);
    const pack = inspectInstalledPack(installedPack);
    const configurationReady = !pack.packInstalled || pack.packMatches;
    return {
      ...report,
      sourceId,
      runtimeHome: runtime.home,
      configurationReady,
      ...pack,
      next: configurationReady
        ? [next, ...(!pack.packInstalled ? ["Native connect installs the checked-in pack."] : [])]
        : ["Review the installed pack before connecting."],
    };
  } catch (error) {
    return {
      ...report,
      configurationReady: false,
      problem: error.message,
      next: [`Check the connection and dedicated runtime, then rerun: ${setupCommand("doctor", "--connection", connectionPath)}`],
    };
  }
}

function checkSetupRuntime(connectionPath) {
  const { runtime, sourceId } = readSetupConnection(connectionPath);
  if (typeof runtime?.home !== "string" || !isAbsolute(runtime.home)) {
    throw new Error("Set runtime.home to the absolute path of the dedicated GBrain home.");
  }
  const configPath = join(runtime.home, ".gbrain", "config.json");
  checkSetupFile(configPath, "Dedicated GBrain config");
  checkSetupFile(runtime.bunPath, "runtime.bunPath", constants.X_OK);
  checkSetupFile(runtime.cliPath, "runtime.cliPath");
  try {
    assertNativeGBrainRuntimeConfig(runtime);
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(`Dedicated GBrain config must contain valid JSON: ${configPath}`);
    throw error;
  }
  const installedPack = confinedOutputPath(runtime.home, `.gbrain/${installedPackRelativePath}`);
  return { runtime, sourceId, installedPack };
}

function inspectInstalledPack(installedPack) {
  if (!existsSync(installedPack)) return { installedPack, packInstalled: false, packMatches: false };
  checkSetupFile(installedPack, "Installed schema pack");
  const packMatches = readFileSync(installedPack).equals(readFileSync(packPath));
  return { installedPack, packInstalled: true, packMatches };
}

function checkSetupFile(path, label, mode = constants.R_OK) {
  if (typeof path !== "string" || !isAbsolute(path)) throw new Error(`Set ${label} to an absolute file path.`);
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) throw new Error(`${label} is missing: ${path}`);
  try { accessSync(path, mode); }
  catch { throw new Error(`${label} is not ${mode === constants.X_OK ? "executable" : "readable"}: ${path}`); }
}

function readSetupConnection(path) {
  checkSetupFile(path, "Connection file");
  let connection;
  try { connection = JSON.parse(readFileSync(path, "utf8")); }
  catch (error) {
    if (error instanceof SyntaxError) throw new Error(`Connection file must contain valid JSON: ${path}`);
    throw error;
  }
  if (typeof connection?.sourceId !== "string" || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(connection.sourceId)) {
    throw new Error("Set sourceId to the native source ID in the connection file.");
  }
  return connection;
}

function setupCommand(...args) {
  return ["node", helperPath, ...args].map(shellQuote).join(" ");
}

function readVaultRecords(vault, warnings, vaultPaths = []) {
  const records = [];
  for (const { absolute, managedExport } of walkMarkdown(vault, vaultPaths)) {
    const sourcePath = relative(vault, absolute).split(sep).join("/");
    try {
      const raw = readFileSync(absolute, "utf8");
      const parsed = parseMarkdown(raw);
      if (parsed.unreadableFrontmatter) warnings.push(`${sourcePath}: YAML frontmatter could not be read; note kept private.`);
      records.push({ sourcePath, frontmatter: parsed.frontmatter, body: parsed.body, sourceText: raw, unreadableFrontmatter: parsed.unreadableFrontmatter, managedExport });
    } catch (error) {
      warnings.push(`${sourcePath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return records;
}

// Every file goes into allPaths, so the projection can tell a missing artifact
// from an attachment that exists (as the plugin does with the vault's file list).
function* walkMarkdown(root, allPaths = []) {
  const stack = [{ directory: root, managedExport: false }];
  const ignored = new Set([".git", ".obsidian", ".trash", "node_modules"]);
  while (stack.length > 0) {
    const { directory, managedExport } = stack.pop();
    const entries = readdirSync(directory, { withFileTypes: true });
    const exportFolder = managedExport || isManagedExportPath(relative(root, directory).split(sep).join("/"))
      || entries.some((entry) => entry.isFile() && entry.name.toLowerCase() === "ro-crate-metadata.json");
    for (const entry of entries) {
      if (ignored.has(entry.name) || entry.name.startsWith(".")) continue;
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) stack.push({ directory: path, managedExport: exportFolder });
      else if (entry.isFile()) {
        allPaths.push(relative(root, path).split(sep).join("/"));
        if (entry.name.toLowerCase().endsWith(".md")) yield { absolute: path, managedExport: exportFolder };
      }
    }
  }
}

function parseMarkdown(raw) {
  const opening = /^\uFEFF?---[ \t]*\r?\n/.exec(raw);
  if (!opening) return { frontmatter: {}, body: raw };
  const rest = raw.slice(opening[0].length);
  // Obsidian closes front matter only with ---; a ... line is body text there.
  const closing = /^---[ \t]*(?:\r?\n|$)/m.exec(rest);
  if (!closing) {
    // Match the app's distinction between a truncated metadata block and a
    // Markdown thematic break: only metadata-like content fails closed.
    let metadata = false;
    for (const line of rest.split(/\r?\n/).slice(0, 32).map(line => line.trim())) {
      if (!line || line.startsWith("#")) continue;
      if (/^(?:[-+*]|\d+[.)])\s+[^:#\s][^:]*:\s*/.test(line)) { metadata = true; break; }
      if (/^(?:[-+*]\s|\d+[.)]\s|#{1,6}(?:\s|$)|>|```|~~~|\[|!\[|<)/.test(line)) continue;
      metadata = /^(?:[A-Za-z_][A-Za-z0-9_.-]*|['"][^'"]+['"]|[^:#\s][^:]*?)\s*:\s*/.test(line);
      break;
    }
    if (!metadata) return { frontmatter: {}, body: raw };
  }
  const body = closing ? rest.slice(closing.index + closing[0].length) : raw;
  try {
    if (!closing) throw new Error("Unterminated metadata fence");
    const metadata = rest.slice(0, closing.index);
    const documents = yaml.loadAll(metadata);
    const value = documents[0];
    if (documents.length > 1 || (value == null ? metadata.trim().length > 0 : typeof value !== "object" || Array.isArray(value))) throw new Error("Expected a metadata mapping");
    return { frontmatter: value ?? {}, body };
  } catch {
    // Retain failed parses as private records, including their exact source.
    // Dropping them would let copied private values leave via another note.
    return { frontmatter: { "molbio-private": true }, body, unreadableFrontmatter: true };
  }
}

function resolveGBrainConfigDir(value) {
  if (value) return resolve(String(value));
  if (process.env.GBRAIN_HOME) return join(resolve(process.env.GBRAIN_HOME), ".gbrain");
  return join(homedir(), ".gbrain");
}

function requirePath(value, flag) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${flag} is required`);
  return resolve(value.trim());
}

function parseFlags(args, command) {
  const valueFlags = {
    project: ["vault", "output", "profile", "visibility", "scope-file", "generation"],
    plan: ["output", "projection", "source", "pack", "name", "federated", "connection"],
    "setup-local": ["output", "work-dir", "runtime-source", "bun"],
    "install-pack": ["config-dir", "connection"],
    doctor: ["config-dir", "connection"],
    status: ["output", "source", "evidence"],
    verify: ["output", "source", "evidence"],
    recover: ["output"],
    revoke: ["output", "generation"],
    "native-connect": ["connection", "output"],
    "native-status": ["connection"],
    "native-sync": ["connection", "output", "policy"],
    "native-query": ["connection", "query"],
    "native-verify": ["connection", "output"],
    "native-revoke": ["connection", "output", "policy", "generation"],
  }[command] ?? [];
  const booleanFlags = {
    project: ["include-all-notes", "include-exports", "include-sequences", "human", "apply"],
    "setup-local": ["apply"],
    "install-pack": ["apply", "force"],
    verify: ["require-ingestion"],
    recover: ["apply"],
    revoke: ["apply"],
    "native-connect": ["apply"],
    "native-sync": ["apply"],
    "native-revoke": ["apply"],
  }[command] ?? [];
  const fail = (message) => {
    const error = new Error(`${message}. Use help for command usage.`);
    error.usage = true;
    throw error;
  };
  const out = {};
  for (let index = 0; index < args.length; index++) {
    const item = args[index];
    if (!item.startsWith("--")) {
      fail(`Unexpected argument: ${item}`);
    }
    const key = item.slice(2);
    if (!valueFlags.includes(key) && !booleanFlags.includes(key)) fail(`Unknown flag for ${command}: ${item}`);
    if (booleanFlags.includes(key)) { out[key] = true; continue; }
    const next = args[index + 1];
    if (next && !next.startsWith("--")) {
      out[key] = next;
      index++;
    } else {
      fail(`${item} requires a value`);
    }
  }
  if ((command === "doctor" || command === "install-pack") && out.connection !== undefined && out["config-dir"] !== undefined) {
    fail(`Choose either --connection or --config-dir for ${command}`);
  }
  return out;
}

function printHelp() {
  console.log(`MolBio GBrain add-on (dry-run first)

Commands:
  project --vault <path> --output <path> [--scope-file <path>] [--profile coordination|knowledge] [--visibility <value>] [--include-all-notes] [--include-exports] [--include-sequences] [--human] [--generation <reviewed-generation>] [--apply]
  setup-local --output <pages> --work-dir <new-folder> --runtime-source <gbrain-checkout> --bun <bun-path> [--apply]
  install-pack [--connection <path> | --config-dir <path>] [--apply] [--force]
  plan --output <projection-path> [--connection <path>] [--source molbio-team] [--name <name>] [--federated true|false] [--pack <name>]
  doctor [--connection <path> | --config-dir <path>]
  status --output <projection-path> [--source <id> --evidence <receipt.json>]
  verify --output <projection-path> [--source <id> --evidence <receipt.json> --require-ingestion]
  recover --output <projection-path> [--apply]
  revoke --output <projection-path> [--generation <reviewed-generation> --apply]
  native-connect --connection <reviewed-local-connection.json> [--output <path>] [--apply]
  native-status --connection <reviewed-local-connection.json>
  native-sync --connection <reviewed-local-connection.json> [--output <path>] [--policy <reviewed-policy.json>] [--apply]
  native-query --connection <reviewed-local-connection.json> --query <keywords>
  native-verify --connection <reviewed-local-connection.json> [--output <path>]
  native-revoke --connection <reviewed-local-connection.json> [--output <path>] [--policy <reviewed-policy.json>] [--generation <reviewed-generation> --apply]

The default coordination projection omits note bodies, sequence fields, and
credential-like fields. Knowledge mode includes redacted note bodies and withholds sequences by default.
Use --include-sequences with knowledge to include sequence text. project,
plan, install-pack, and the publication commands never run GBrain. The
setup-local command creates a separate local index only with --apply and
leaves page sync unapproved. The native commands use this keyless PGLite runtime.
Doctor checks local files. Use native-status to query the runtime.`);
}
