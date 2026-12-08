import {
  disableExecutableModuleConfigs,
  LEGACY_PLUGIN_DATA_MIGRATED_AT_KEY,
  PRIVILEGED_SETTINGS_KEYS,
  settingsRecord,
} from "./settings-persistence";

export const MOLBIO_SETTINGS_BUNDLE_KIND = "molbio.settings-bundle";
export const MOLBIO_SETTINGS_BUNDLE_VERSION = 1;
export const PORTABLE_LOCAL_STORAGE_BASE_KEYS = [
  "molbio-structure-viewer-engine",
  "molbio-strategy-canvas-no-restore",
] as const;

const DROPPED_IMPORT_KEYS = [
  LEGACY_PLUGIN_DATA_MIGRATED_AT_KEY,
  "useMonotoneTheme",
] as const;

export const FORCE_DISABLED_ON_IMPORT = PRIVILEGED_SETTINGS_KEYS;

export interface MolBioSettingsBundleMetadata {
  exportedAt?: string;
  pluginVersion?: string;
  vaultName?: string;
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
  vaultName?: string;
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
    vaultName: metadata.vaultName,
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
    return {
      settings: result.settings,
      localStorageEntries: normalizePortableLocalStorageEntries(
        settingsRecord(root.localStorage).entries,
      ),
      source: "bundle-v1",
      warnings: result.warnings,
    };
  }

  if ("settings" in root && typeof root.settings === "object") {
    throw new Error("Unsupported settings bundle format.");
  }

  const result = normalizeSettingsForImport(root, options);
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
  const cloned = cloneJsonRecord(settingsRecord(rawSettings));
  for (const key of DROPPED_IMPORT_KEYS) {
    delete cloned[key];
  }
  return cloned;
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
    if (allowed && !allowed.has(key)) {
      unknownCount += 1;
      continue;
    }
    defineOwnSetting(settings, key, value);
  }
  if (unknownCount > 0) {
    warnings.push(`Ignored ${unknownCount} unknown setting key(s).`);
  }

  for (const key of DROPPED_IMPORT_KEYS) {
    if (Object.prototype.hasOwnProperty.call(settings, key)) {
      delete settings[key];
      warnings.push(`Dropped non-portable setting "${key}".`);
    }
  }

  for (const key of FORCE_DISABLED_ON_IMPORT) {
    if (Object.prototype.hasOwnProperty.call(settings, key) && settings[key] !== false) {
      settings[key] = false;
      warnings.push(`Disabled "${key}" on import for safety.`);
    }
  }
  if (Array.isArray(settings.moduleConfigs)) {
    settings.moduleConfigs = disableExecutableModuleConfigs(settings.moduleConfigs);
    warnings.push("Disabled imported local modules for safety.");
  }

  return { settings, warnings };
}

function cloneJsonRecord(record: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(record)) as Record<string, unknown>;
}

/** Preserve hostile-looking JSON keys as inert data rather than prototype setters. */
function defineOwnSetting(record: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(record, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}
