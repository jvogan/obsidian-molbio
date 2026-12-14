/** Versioned, bundled wrappers; installing bytes does not authorize execution. */
import { createHash } from "crypto";
import { mkdir, readFile } from "fs/promises";
import { homedir } from "os";
import { basename, dirname, join, relative } from "path";
import { defaultModuleHelperRoot } from "./module-helpers";
import { checkModuleInstallFolder, moduleInstallRealPath, saveModuleInstallFile } from "./module-install-path";
import { MODULE_PRESET_SOURCES } from "./module-preset-sources.generated";

export type ModulePresetHelperId = typeof MODULE_PRESET_SOURCES[number]["id"];

function definition(id: ModulePresetHelperId) {
  const helper = MODULE_PRESET_SOURCES.find((entry) => entry.id === id);
  if (!helper) throw new Error(`Unknown preset wrapper: ${id}`);
  return helper;
}

export function modulePresetHelperPath(id: ModulePresetHelperId, root = defaultModuleHelperRoot()): string {
  const helper = definition(id);
  return join(root, helper.id, helper.version, helper.filename);
}

export async function inspectModulePresetHelper(id: ModulePresetHelperId, root = defaultModuleHelperRoot()) {
  const helper = definition(id);
  const path = modulePresetHelperPath(id, root);
  const sha256 = createHash("sha256").update(helper.source).digest("hex");
  let installed = false;
  let modified = false;
  try {
    const bytes = await readFile(path);
    installed = createHash("sha256").update(bytes).digest("hex") === sha256;
    modified = !installed;
  } catch { /* Not installed yet. */ }
  return { id, path, sha256, installed, modified };
}

export async function installModulePresetHelper(id: ModulePresetHelperId, root?: string) {
  const helper = definition(id);
  const base = root ?? defaultModuleHelperRoot();
  const path = modulePresetHelperPath(id, base);
  const expected = join(await moduleInstallRealPath(dirname(base), root ? undefined : homedir()), basename(base));
  const check = () => checkModuleInstallFolder(dirname(path), join(expected, relative(base, dirname(path))));
  await check();
  const current = await inspectModulePresetHelper(id, root);
  if (current.installed || current.modified) return { ...current, changed: false };
  await check();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await check();
  const changed = await saveModuleInstallFile(path, helper.source, 0o600);
  const status = await inspectModulePresetHelper(id, root);
  if (changed && !status.installed) throw new Error(`Could not verify the ${id} wrapper after installation.`);
  return { ...status, changed };
}
