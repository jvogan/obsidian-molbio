/**
 * module-setup.ts - Guided setup for local modules.
 *
 * A scientist picks what they want to do (align, look up papers, report,
 * share). This file finds the tool in common install folders and named conda
 * environments, lists the commands that install it outside Obsidian, installs
 * a bundled helper when the recipe needs one, and builds the disabled module
 * configuration that the normal probe → fixture test → approval chain then
 * checks. Nothing here installs a program, approves or runs a module.
 */

import { constants as fsConstants } from "fs";
import { access, readdir, readFile, stat } from "fs/promises";
import { homedir } from "os";
import { basename, isAbsolute, join } from "path";
import type { LocalModuleConfig } from "./local-modules";
import {
  guidedModuleRecipes,
  moduleInstallCommandsFor,
  type ModuleInstallCommand,
  type ModuleRecipe,
  type ModuleRecipeSetup,
  type ModuleSetupCapability,
  type ModuleSetupPlatform,
} from "./module-recipes";
import {
  defaultModuleHelperRoot,
  inspectModuleHelper,
  installModuleHelper,
  type ModuleHelperStatus,
} from "./module-helpers";

export type GuidedModuleRecipe = ModuleRecipe & { setup: ModuleRecipeSetup };

export interface ModuleSetupOptions {
  /** Folder for installed helpers. Default: the per-user MolBio helper folder. */
  helperRoot?: string;
  /** Folders searched for tools. Default: common install folders for this platform. */
  searchDirectories?: string[];
  platform?: NodeJS.Platform;
  home?: string;
}

export interface ModuleSetupCapabilityInfo {
  id: ModuleSetupCapability;
  title: string;
  summary: string;
  icon: string;
}

export const MODULE_SETUP_CAPABILITIES: readonly ModuleSetupCapabilityInfo[] = [
  {
    id: "alignment",
    title: "Align sequences",
    summary: "Use Clustal Omega, MUSCLE, MAFFT or Kalign in Multiple-sequence alignment (MSA).",
    icon: "align-center",
  },
  {
    id: "crispr",
    title: "Score CRISPR guides",
    summary: "Score on-target activity or check specificity against a genome index.",
    icon: "scissors",
  },
  {
    id: "literature",
    title: "Look up papers by DOI",
    summary: "Fetch title, authors and journal from Crossref and save a literature note.",
    icon: "book-open",
  },
  {
    id: "report",
    title: "GC-skew report",
    summary: "Report GC content and GC skew along a plasmid.",
    icon: "file-text",
  },
  {
    id: "sharing",
    title: "Package for sharing",
    summary: "Save a plasmid note with a description other tools can read (RO-Crate).",
    icon: "package",
  },
  {
    id: "search",
    title: "Search a local BLAST database",
    summary: "Search your own nucleotide database with BLAST+. Nothing leaves this computer.",
    icon: "search",
  },
];

export interface ModuleToolCandidate {
  path: string;
}

export function moduleSetupPlatform(platform: NodeJS.Platform = process.platform): ModuleSetupPlatform {
  if (platform === "darwin" || platform === "win32") return platform;
  return "linux";
}

/** Where people usually end up with command-line tools on this platform. */
export function moduleSetupSearchDirectories(
  platform: NodeJS.Platform = process.platform,
  home = homedir(),
): string[] {
  const conda = ["miniconda3", "anaconda3", "miniforge3", "mambaforge", "micromamba", "opt/miniconda3", "opt/anaconda3"]
    .map((folder) => join(home, folder, "bin"));
  if (platform === "darwin") {
    return [
      "/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin", "/usr/bin", "/bin", ...conda,
      "/opt/homebrew/Caskroom/miniforge/base/bin", "/usr/local/Caskroom/miniforge/base/bin",
      "/opt/homebrew/Caskroom/miniconda/base/bin", "/usr/local/Caskroom/miniconda/base/bin",
      join(home, ".local", "bin"), join(home, "bin"),
    ];
  }
  if (platform === "win32") return [];
  return [
    "/usr/local/bin", "/usr/bin", "/bin", "/opt/conda/bin", ...conda,
    join(home, ".local", "bin"), join(home, "bin"), "/snap/bin", "/home/linuxbrew/.linuxbrew/bin",
  ];
}

/** Conda and mamba installs that keep named environments in `<root>/envs`. */
export function moduleSetupCondaRoots(
  platform: NodeJS.Platform = process.platform,
  home = homedir(),
): string[] {
  if (platform === "win32") return [];
  const roots = ["miniforge3", "mambaforge", "miniconda3", "anaconda3", "micromamba", "opt/miniconda3", "opt/anaconda3", ".conda", ".local/share/mamba"]
    .map((folder) => join(home, folder));
  return platform === "darwin"
    ? [...roots, ...["miniforge", "miniconda"].flatMap((cask) => [`/opt/homebrew/Caskroom/${cask}/base`, `/usr/local/Caskroom/${cask}/base`])]
    : [...roots, "/opt/conda", "/opt/miniforge3", "/opt/miniconda3"];
}

const MAX_CONDA_ENVIRONMENTS = 200;

/**
 * The `bin` folders of named conda environments: the `envs` folders of the
 * usual conda roots, then the environments conda lists in
 * `~/.conda/environments.txt`. Reads folder listings and that file; runs no
 * package manager.
 */
export async function moduleSetupCondaEnvironmentDirectories(
  platform: NodeJS.Platform = process.platform,
  home = homedir(),
): Promise<string[]> {
  if (platform === "win32") return [];
  const prefixes: string[] = [];
  for (const root of moduleSetupCondaRoots(platform, home)) {
    const envs = join(root, "envs");
    try {
      const entries = await readdir(envs, { withFileTypes: true });
      const names = entries
        .filter((entry) => (entry.isDirectory() || entry.isSymbolicLink()) && !entry.name.startsWith("."))
        .map((entry) => entry.name)
        .sort();
      prefixes.push(...names.map((name) => join(envs, name)));
    } catch {
      // No envs folder under this root.
    }
  }
  try {
    const listed = await readFile(join(home, ".conda", "environments.txt"), "utf8");
    for (const line of listed.split(/\r?\n/).slice(0, MAX_CONDA_ENVIRONMENTS)) {
      const prefix = line.trim();
      if (isAbsolute(prefix)) prefixes.push(join(prefix));
    }
  } catch {
    // Conda has not recorded any environments.
  }
  return [...new Set(prefixes)].slice(0, MAX_CONDA_ENVIRONMENTS).map((prefix) => join(prefix, "bin"));
}

export function guidedRecipesForCapability(
  capability: ModuleSetupCapability,
  options: ModuleSetupOptions = {},
): GuidedModuleRecipe[] {
  return guidedModuleRecipes(undefined, { helperRoot: options.helperRoot ?? defaultModuleHelperRoot() })
    .filter((recipe) => recipe.setup.capability === capability)
    .sort((left, right) => guidedRecipeRank(left, options) - guidedRecipeRank(right, options));
}

/** Supported tools first; within those, the catalog's alignment preference. */
function guidedRecipeRank(recipe: GuidedModuleRecipe, options: ModuleSetupOptions): number {
  const preference = ["clustal-omega", "muscle", "kalign", "mafft", "aries-protein"].indexOf(recipe.id);
  const base = preference < 0 ? 10 : preference;
  return moduleSetupUnsupportedReason(recipe.setup, options.platform) ? 100 + base : base;
}

export function moduleSetupUnsupportedReason(
  setup: ModuleRecipeSetup,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  return setup.unsupported?.[moduleSetupPlatform(platform)];
}

export function moduleSetupInstallHint(
  setup: ModuleRecipeSetup,
  platform: NodeJS.Platform = process.platform,
): string {
  return setup.installHint[moduleSetupPlatform(platform)] ?? `Install ${setup.toolName}, then try again.`;
}

export type { ModuleInstallCommand };

/** The Homebrew, conda or apt commands that install the tool outside Obsidian on this platform. */
export function moduleSetupInstallCommands(
  setup: ModuleRecipeSetup,
  platform: NodeJS.Platform = process.platform,
): ModuleInstallCommand[] {
  return moduleInstallCommandsFor(setup, platform);
}

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return false;
    await access(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Look for the recipe's tool in its fixed system paths, then in common
 * install folders and named conda environments. Uses file checks only; it
 * never runs the tool or a package manager.
 */
export async function findModuleTool(
  setup: ModuleRecipeSetup,
  options: ModuleSetupOptions = {},
): Promise<ModuleToolCandidate[]> {
  const home = options.home ?? homedir();
  const directories = options.searchDirectories ?? [
    ...moduleSetupSearchDirectories(options.platform, home),
    ...await moduleSetupCondaEnvironmentDirectories(options.platform, home),
  ];
  const candidates: string[] = [];
  if (!options.searchDirectories) candidates.push(...(setup.knownPaths ?? []));
  for (const directory of directories) {
    for (const name of setup.executableNames) candidates.push(join(directory, name));
  }
  const found: ModuleToolCandidate[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (await isExecutableFile(candidate)) found.push({ path: candidate });
  }
  return found;
}

/** Checks a path the person typed or picked. Returns a plain reason when it cannot be used. */
export async function checkChosenModuleTool(path: string): Promise<string | null> {
  const trimmed = path.trim();
  if (!trimmed) return "Choose the program file, or paste its full path.";
  if (!isAbsolute(trimmed)) return "Use the full path, starting with /.";
  try {
    const info = await stat(trimmed);
    if (!info.isFile()) return `${trimmed} is a folder, not a program.`;
  } catch {
    return `Nothing exists at ${trimmed}.`;
  }
  try {
    await access(trimmed, fsConstants.X_OK);
  } catch {
    return `${trimmed} is not a program this computer can run.`;
  }
  return null;
}

export function moduleSetupHelperRoot(options: ModuleSetupOptions = {}): string {
  return options.helperRoot ?? defaultModuleHelperRoot(options.platform, process.env, options.home ?? homedir());
}

export async function inspectRecipeHelper(
  recipe: GuidedModuleRecipe,
  options: ModuleSetupOptions = {},
): Promise<ModuleHelperStatus | null> {
  if (!recipe.setup.helperId) return null;
  return inspectModuleHelper(recipe.setup.helperId, moduleSetupHelperRoot(options));
}

export async function installRecipeHelper(
  recipe: GuidedModuleRecipe,
  options: ModuleSetupOptions = {},
): Promise<ModuleHelperStatus | null> {
  if (!recipe.setup.helperId) return null;
  return installModuleHelper(recipe.setup.helperId, moduleSetupHelperRoot(options));
}

/**
 * The disabled module configuration guided setup saves for a chosen tool.
 * An existing configuration keeps its own edits (arguments, timeout,
 * environment names) and only takes the new command path. A helper recipe
 * always takes the recipe's helper arguments, so re-running setup moves it to
 * the helper version this release ships. GuideScan2 setup uses the native CLI
 * contract even if the old adapter template was previously configured. Any
 * change makes earlier approval evidence stale.
 */
export function guidedModuleConfig(
  recipe: GuidedModuleRecipe,
  commandPath: string,
  existing?: LocalModuleConfig,
  now = new Date().toISOString(),
): LocalModuleConfig {
  const legacyGuideScan = recipe.setup.workflow === "crispr-genome" && existing?.createdBy === "molbio-template"
    && (existing.commandPath.endsWith("/guidescan2") || recipe.setup.executableNames.includes(basename(commandPath)))
    && existing.inputFormat === "fasta" && existing.outputFormat === "tsv"
    && existing.inputBinding?.mode === "file" && existing.outputBinding?.mode === "file"
    && existing.reportKind === "crispr-specificity"
    && JSON.stringify(existing.args) === JSON.stringify(["--input", "{{input}}", "--output", "{{output}}"]);
  const base: LocalModuleConfig = existing && !legacyGuideScan
    ? {
      ...existing,
      ...((recipe.setup.helperId || recipe.setup.presetHelperId) ? { args: [...recipe.config.args], probeArgs: [...(recipe.config.probeArgs ?? [])] } : {}),
    }
    : { ...recipe.config, createdBy: "molbio-guided-setup" };
  // A replacement program cannot inherit earlier probe/test summaries.
  return clearChangedProgramHistory({
    ...base,
    commandPath,
    enabled: false,
    agentEnabled: false,
    updatedAt: now,
  }, existing);
}

/** Keep history for label-only edits; reset it for changed execution inputs. */
export function clearChangedProgramHistory(next: LocalModuleConfig, previous?: LocalModuleConfig): LocalModuleConfig {
  const program = (c: LocalModuleConfig) => JSON.stringify([c.commandPath, c.args, c.probeArgs]);
  if (previous && program(next) !== program(previous)) {
    delete next.lastHealthCheck;
    delete next.lastRun;
  }
  return next;
}
