import {
  CANVAS_RENDERER_DEFAULT_MIGRATED_KEY,
  disableExecutableModuleConfigs,
  isStoredModuleDefinition,
  LEGACY_PLUGIN_DATA_MIGRATED_AT_KEY,
  PRIVILEGED_SETTINGS_KEYS,
  settingsRecord,
} from "./settings-persistence";
import { sanitizeLibraryFeatures } from "./plasmid/feature-library";
import { inspectCustomRestrictionEnzymes } from "./plasmid/custom-restriction-enzymes";
import { sanitizeSavedEnzymeSets } from "./plasmid/saved-enzyme-sets";

export const MOLBIO_SETTINGS_BUNDLE_KIND = "molbio.settings-bundle";
export const MOLBIO_SETTINGS_BUNDLE_VERSION = 1;
export const PORTABLE_LOCAL_STORAGE_BASE_KEYS = [
  "molbio-structure-viewer-engine",
  "molbio-strategy-canvas-no-restore",
] as const;

// Share display and workflow preferences and the user's curated libraries.
// History, integration settings, consent and unreviewed raw data stay local.
// New settings remain local until deliberately included here.
const NUMBER_KEYS = new Set([
  "msaFontSize",
  "sequenceFontSize",
  "alignmentChunkSize",
  "annotationPanelWidth",
  "defaultGibsonOverlapBp",
  "defaultSangerTrimQ",
]);
const TEXT_KEYS = new Set([
  "workflowDockMode",
  "molbioTheme",
  "defaultHostMethylation",
  "defaultCodonOrganism",
  "defaultPolymerasePreset",
]);
const LIBRARY_KEYS = new Set(["savedEnzymeSets", "customRestrictionEnzymes", "customFeatures"]);
const PORTABLE_SETTINGS_KEYS = new Set([
  ...NUMBER_KEYS,
  ...TEXT_KEYS,
  ...LIBRARY_KEYS,
  "layout",
  "showFeatureHeatmap",
  "highContrastMode",
  "showAdvancedRibbonIcons",
  "showAdvancedCommands",
  "wideDataViz",
  "showSourceFeature",
  "keepPlasmidsInLivePreview",
  "openPlasmidsInOneWorkbenchTab",
  "showStatusDiagnostics",
  "useWasmRestriction",
  "useWasmOrfFinder",
  "useWorkerLayout",
  "useCanvasRenderer",
  // Required to distinguish an explicit opt-out from the former default.
  CANVAS_RENDERER_DEFAULT_MIGRATED_KEY,
  "useAutoAnnotateWorker",
  "useParserWorker",
]);

const DROPPED_IMPORT_KEYS = [
  LEGACY_PLUGIN_DATA_MIGRATED_AT_KEY,
  "useMonotoneTheme",
] as const;

export const FORCE_DISABLED_ON_IMPORT = PRIVILEGED_SETTINGS_KEYS;

const IMPORTABLE_SETTINGS_KEYS = new Set([
  ...PORTABLE_SETTINGS_KEYS,
  ...FORCE_DISABLED_ON_IMPORT,
  "moduleConfigs", // Older bundles and raw data.json can supply disabled definitions.
]);

export interface MolBioSettingsBundleMetadata {
  exportedAt?: string;
  pluginVersion?: string;
  localStorageEntries?: unknown;
}

export interface MolBioSettingsBundleLocalStorageEntry {
  baseKey: typeof PORTABLE_LOCAL_STORAGE_BASE_KEYS[number];
  value: string;
}

export interface MolBioSettingsBundle {
  kind: typeof MOLBIO_SETTINGS_BUNDLE_KIND;
  schemaVersion: typeof MOLBIO_SETTINGS_BUNDLE_VERSION;
  exportedAt: string;
  pluginVersion?: string;
  settings: Record<string, unknown>;
  localStorage: {
    entries: MolBioSettingsBundleLocalStorageEntry[];
  };
  safety: {
    droppedKeys: string[];
    forcedDisabledOnImport: string[];
    localStorageIncluded: boolean;
    localStorageKeys: string[];
  };
}

export interface ParsedSettingsImport {
  settings: Record<string, unknown>;
  localStorageEntries: MolBioSettingsBundleLocalStorageEntry[];
  source: "bundle-v1" | "raw-data-json";
  warnings: string[];
}

export interface SettingsImportOptions {
  allowedKeys?: Iterable<string>;
  /** Check the running plugin's bounds and enumerations before replacing anything. */
  normalize?: (record: Record<string, unknown>) => { settings: object };
}

export function buildMolBioSettingsBundle(
  rawSettings: unknown,
  metadata: MolBioSettingsBundleMetadata = {},
): MolBioSettingsBundle {
  const localStorageEntries = normalizePortableLocalStorageEntries(metadata.localStorageEntries);
  return {
    kind: MOLBIO_SETTINGS_BUNDLE_KIND,
    schemaVersion: MOLBIO_SETTINGS_BUNDLE_VERSION,
    exportedAt: metadata.exportedAt ?? new Date().toISOString(),
    pluginVersion: metadata.pluginVersion,
    settings: normalizeSettingsForExport(rawSettings),
    localStorage: {
      entries: localStorageEntries,
    },
    safety: {
      droppedKeys: [...DROPPED_IMPORT_KEYS],
      forcedDisabledOnImport: [...FORCE_DISABLED_ON_IMPORT],
      localStorageIncluded: localStorageEntries.length > 0,
      localStorageKeys: [...PORTABLE_LOCAL_STORAGE_BASE_KEYS],
    },
  };
}

function requireImportableSettings(settings: Record<string, unknown>): void {
  const hasModules = Array.isArray(settings.moduleConfigs) && settings.moduleConfigs.length > 0;
  if (!hasModules && !Object.keys(settings).some(key => PORTABLE_SETTINGS_KEYS.has(key))) {
    throw new Error("No portable MolBio settings or libraries were found.");
  }
}

function nonemptyStrings(value: unknown): boolean {
  return Array.isArray(value) && value.every(item => typeof item === "string" && item.trim());
}

/** A file must not replace a library with entries the next load would drop. */
function validLibrary(key: string, entries: unknown[]): boolean {
  if (key === "customFeatures") return sanitizeLibraryFeatures(entries).length === entries.length;
  if (key === "customRestrictionEnzymes") return inspectCustomRestrictionEnzymes(entries).rejected.length === 0;
  return entries.every(entry => nonemptyStrings(settingsRecord(entry).enzymes))
    && sanitizeSavedEnzymeSets(entries).length === entries.length;
}

function validLayout(value: unknown): boolean {
  const groups = Object.entries(settingsRecord(value));
  return groups.length > 0 && groups.every(([key, prefs]) => {
    const { order, hidden } = settingsRecord(prefs);
    return ["notebookTabs", "workbenchTabs", "homeSections", "rightRailPanels"].includes(key)
      && nonemptyStrings(order) && nonemptyStrings(hidden);
  });
}

function checkPortableValues(settings: Record<string, unknown>, options: SettingsImportOptions): void {
  const normalized = options.normalize && settingsRecord(options.normalize(settings).settings);
  for (const [key, value] of Object.entries(settings)) {
    if (!PORTABLE_SETTINGS_KEYS.has(key)) continue;
    if (LIBRARY_KEYS.has(key)) {
      if (!Array.isArray(value)) throw new Error(`Invalid library: ${key} must be a list.`);
      if (!validLibrary(key, value)) throw new Error(`Invalid entry in ${key}. Check the library before importing.`);
      continue;
    }
    if (key === "layout") {
      if (!validLayout(value)) throw new Error("Invalid layout. Each group needs order and hidden lists.");
      continue;
    }
    const valid = NUMBER_KEYS.has(key) ? Number.isSafeInteger(value)
      : TEXT_KEYS.has(key) ? typeof value === "string" && value.trim()
      : typeof value === "boolean";
    if (!valid || (normalized && normalized[key] !== value)) throw new Error(`Invalid value for ${key}.`);
  }
}

export function parseMolBioSettingsImportText(
  text: string,
  options: SettingsImportOptions = {},
): ParsedSettingsImport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Settings import root must be a JSON object.");
  }
  const root = settingsRecord(parsed);
  if (root.kind === MOLBIO_SETTINGS_BUNDLE_KIND) {
    if (root.schemaVersion !== MOLBIO_SETTINGS_BUNDLE_VERSION) {
      throw new Error(`Unsupported MolBio settings bundle version: ${String(root.schemaVersion)}`);
    }
    if (!root.settings || typeof root.settings !== "object" || Array.isArray(root.settings)) {
      throw new Error("MolBio settings bundle settings must be a JSON object.");
    }
    const result = normalizeSettingsForImport(root.settings, options);
    requireImportableSettings(result.settings);
    return {
      settings: result.settings,
      localStorageEntries: normalizePortableLocalStorageEntries(
        settingsRecord(root.localStorage).entries,
      ),
      source: "bundle-v1",
      warnings: result.warnings,
    };
  }

  if ("settings" in root || "kind" in root) {
    throw new Error("Unsupported settings bundle format.");
  }

  const result = normalizeSettingsForImport(root, options);
  requireImportableSettings(result.settings);
  return {
    settings: result.settings,
    localStorageEntries: [],
    source: "raw-data-json",
    warnings: [
      "Imported a raw plugin data.json file.",
      ...result.warnings,
    ],
  };
}

export function normalizePortableLocalStorageEntries(rawEntries: unknown): MolBioSettingsBundleLocalStorageEntry[] {
  if (!Array.isArray(rawEntries)) return [];
  const out: MolBioSettingsBundleLocalStorageEntry[] = [];
  const seen = new Set<string>();
  for (const raw of rawEntries) {
    const entry = settingsRecord(raw);
    const baseKey = typeof entry.baseKey === "string" ? entry.baseKey : "";
    const value = typeof entry.value === "string" ? entry.value : "";
    if (!isPortableLocalStorageBaseKey(baseKey) || value.length > 10_000) continue;
    if (baseKey === "molbio-structure-viewer-engine" && value !== "3dmol" && value !== "molstar") continue;
    if (baseKey === "molbio-strategy-canvas-no-restore" && value !== "1") continue;
    if (seen.has(baseKey)) continue;
    seen.add(baseKey);
    out.push({ baseKey, value });
  }
  return out;
}

export function isPortableLocalStorageBaseKey(
  key: string,
): key is typeof PORTABLE_LOCAL_STORAGE_BASE_KEYS[number] {
  return (PORTABLE_LOCAL_STORAGE_BASE_KEYS as readonly string[]).includes(key);
}

export function normalizeSettingsForExport(rawSettings: unknown): Record<string, unknown> {
  const raw = settingsRecord(rawSettings);
  const portable: Record<string, unknown> = {};
  for (const key of PORTABLE_SETTINGS_KEYS) {
    if (Object.hasOwn(raw, key)) portable[key] = raw[key];
  }
  return cloneJsonRecord(portable);
}

/** A partial import replaces only the preferences or libraries it supplies. */
export function retainedLocalSettingsForImport(
  current: unknown,
  imported: Record<string, unknown>,
): Record<string, unknown> {
  const retained = { ...settingsRecord(current) };
  for (const key of PORTABLE_SETTINGS_KEYS) {
    if (!Object.hasOwn(imported, key)) continue;
    if (key === "layout") {
      retained.layout = { ...settingsRecord(retained.layout), ...settingsRecord(imported.layout) };
    } else {
      delete retained[key];
    }
  }
  for (const key of DROPPED_IMPORT_KEYS) delete retained[key];
  for (const key of FORCE_DISABLED_ON_IMPORT) retained[key] = false;
  // These preferences are read separately from device storage on load.
  delete retained.externalAlignerBinary;
  delete retained.externalAlignerType;
  delete retained.blastSkipPrivacyPrompt;
  if (Array.isArray(imported.moduleConfigs) && imported.moduleConfigs.length > 0) {
    delete retained.moduleConfigs;
    delete retained.preferredMsaBackendId;
  }
  return retained;
}

export function normalizeSettingsForImport(
  rawSettings: unknown,
  options: SettingsImportOptions = {},
): {
  settings: Record<string, unknown>;
  warnings: string[];
} {
  const rawRecord = cloneJsonRecord(settingsRecord(rawSettings));
  const warnings: string[] = [];
  const allowed = options.allowedKeys ? new Set([...options.allowedKeys]) : null;
  const settings: Record<string, unknown> = {};

  let unknownCount = 0;
  for (const [key, value] of Object.entries(rawRecord)) {
    if (!IMPORTABLE_SETTINGS_KEYS.has(key) || (allowed && !allowed.has(key))) {
      unknownCount += 1;
      continue;
    }
    settings[key] = value;
  }
  if (unknownCount > 0) {
    warnings.push(`Ignored ${unknownCount} non-portable or unknown setting key(s).`);
  }

  for (const key of FORCE_DISABLED_ON_IMPORT) {
    if (Object.prototype.hasOwnProperty.call(settings, key) && settings[key] !== false) {
      settings[key] = false;
      warnings.push(`Disabled "${key}" on import for safety.`);
    }
  }
  checkPortableValues(settings, options);
  if (Object.hasOwn(settings, "moduleConfigs") && !Array.isArray(settings.moduleConfigs)) {
    throw new Error("Invalid moduleConfigs. Expected a list.");
  }
  if (Array.isArray(settings.moduleConfigs)) {
    const definitions = settings.moduleConfigs.filter(isStoredModuleDefinition);
    const skipped = settings.moduleConfigs.length - definitions.length;
    if (skipped) {
      if (!definitions.length) throw new Error("No valid module definitions in moduleConfigs.");
      warnings.push(`Skipped ${skipped} invalid local module definition(s).`);
    }
    settings.moduleConfigs = definitions;
    settings.moduleConfigs = disableExecutableModuleConfigs(settings.moduleConfigs);
    warnings.push("Disabled imported local modules for safety.");
  }

  return { settings, warnings };
}

function cloneJsonRecord(record: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(record)) as Record<string, unknown>;
}
