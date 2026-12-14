/**
 * module-helpers.ts - Install MolBio's bundled module helpers.
 *
 * A Community Plugins install contains only main.js, manifest.json and
 * styles.css, so helper programs ship as strings inside the bundle. Guided
 * setup writes them, versioned, into a per-user folder outside every vault:
 * the module runner refuses commands and helper files inside the active
 * vault, and a vault can be synced or shared. The folder is user-writable,
 * so installing a helper never needs administrator rights or a repository
 * checkout. Executing an installed helper still goes through the normal
 * probe → fixture test → approval chain, which attests its exact bytes.
 */

import { createHash } from "crypto";
import { constants as fsConstants } from "fs";
import { access, chmod, mkdir, readFile, rename, writeFile } from "fs/promises";
import { homedir } from "os";
import { dirname, join } from "path";
import { MODULE_HELPER_SOURCES, type ModuleHelperSource } from "./module-helper-sources";

export type ModuleHelperId = ModuleHelperSource["id"];

export interface ModuleHelperStatus {
  id: ModuleHelperId;
  version: string;
  /** Absolute path of this version's helper file. */
  path: string;
  /** The file exists and matches the bundled bytes for this version. */
  installed: boolean;
  /** A file exists at the path but differs from the bundled bytes. */
  modified: boolean;
  interpreter: string;
  interpreterPresent: boolean;
  sha256: string;
}

export interface ModuleHelperManifestEntry {
  id: ModuleHelperId;
  version: string;
  sha256: string;
  path: string;
  installedAt: string;
}

const HELPER_MANIFEST_FILENAME = "installed-helpers.json";

/**
 * Per-user helper folder: macOS Application Support, the XDG data folder on
 * Linux, Roaming AppData on Windows. Never inside a vault.
 */
export function defaultModuleHelperRoot(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): string {
  if (platform === "darwin") return join(home, "Library", "Application Support", "obsidian-molbio", "module-helpers");
  if (platform === "win32") return join(env.APPDATA || join(home, "AppData", "Roaming"), "obsidian-molbio", "module-helpers");
  return join(env.XDG_DATA_HOME || join(home, ".local", "share"), "obsidian-molbio", "module-helpers");
}

export function moduleHelperDefinition(id: ModuleHelperId): ModuleHelperSource {
  const helper = MODULE_HELPER_SOURCES.find((entry) => entry.id === id);
  if (!helper) throw new Error(`Unknown MolBio helper: ${id}`);
  return helper;
}

/** `<root>/<id>/<version>/<filename>`: each version keeps its own immutable path. */
export function moduleHelperPath(id: ModuleHelperId, root = defaultModuleHelperRoot()): string {
  const helper = moduleHelperDefinition(id);
  return join(root, helper.id, helper.version, helper.filename);
}

export function moduleHelperSha256(id: ModuleHelperId): string {
  return `sha256:${createHash("sha256").update(moduleHelperDefinition(id).source, "utf8").digest("hex")}`;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function inspectModuleHelper(id: ModuleHelperId, root = defaultModuleHelperRoot()): Promise<ModuleHelperStatus> {
  const helper = moduleHelperDefinition(id);
  const path = moduleHelperPath(id, root);
  const sha256 = moduleHelperSha256(id);
  let installed = false;
  let modified = false;
  try {
    const bytes = await readFile(path);
    const current = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    installed = current === sha256;
    modified = !installed;
  } catch {
    // Not installed yet.
  }
  return {
    id: helper.id,
    version: helper.version,
    path,
    installed,
    modified,
    interpreter: helper.interpreter,
    interpreterPresent: await fileExists(helper.interpreter),
    sha256,
  };
}

/**
 * Write one helper version and record it in the folder's manifest. The file
 * is written beside its destination and renamed into place, so a reader sees
 * either the old bytes or the complete new ones. Re-installing restores a
 * modified file to the bundled bytes.
 */
export async function installModuleHelper(
  id: ModuleHelperId,
  root = defaultModuleHelperRoot(),
  now = new Date().toISOString(),
): Promise<ModuleHelperStatus> {
  const helper = moduleHelperDefinition(id);
  const path = moduleHelperPath(id, root);
  await mkdir(dirname(path), { recursive: true, mode: 0o755 });
  const staging = `${path}.${process.pid}.${Date.now()}.partial`;
  await writeFile(staging, helper.source, { encoding: "utf8", mode: 0o644 });
  await chmod(staging, 0o644);
  await rename(staging, path);
  const status = await inspectModuleHelper(id, root);
  if (!status.installed) throw new Error(`The ${helper.id} helper could not be written to ${path}.`);
  await recordInstalledHelper(root, {
    id: helper.id,
    version: helper.version,
    sha256: status.sha256,
    path,
    installedAt: now,
  });
  return status;
}

export async function readInstalledModuleHelpers(root = defaultModuleHelperRoot()): Promise<ModuleHelperManifestEntry[]> {
  try {
    const parsed = JSON.parse(await readFile(join(root, HELPER_MANIFEST_FILENAME), "utf8")) as { helpers?: unknown };
    return Array.isArray(parsed.helpers)
      ? parsed.helpers.filter((entry): entry is ModuleHelperManifestEntry =>
        !!entry && typeof entry === "object"
        && typeof (entry as ModuleHelperManifestEntry).id === "string"
        && typeof (entry as ModuleHelperManifestEntry).version === "string")
      : [];
  } catch {
    return [];
  }
}

async function recordInstalledHelper(root: string, entry: ModuleHelperManifestEntry): Promise<void> {
  const existing = await readInstalledModuleHelpers(root);
  const helpers = [
    ...existing.filter((item) => !(item.id === entry.id && item.version === entry.version)),
    entry,
  ].sort((left, right) => left.id.localeCompare(right.id) || left.version.localeCompare(right.version));
  const manifestPath = join(root, HELPER_MANIFEST_FILENAME);
  const staging = `${manifestPath}.${process.pid}.${Date.now()}.partial`;
  await writeFile(staging, `${JSON.stringify({ schemaVersion: 1, helpers }, null, 2)}\n`, { encoding: "utf8", mode: 0o644 });
  await rename(staging, manifestPath);
}
