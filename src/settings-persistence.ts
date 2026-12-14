/**
 * Pure settings persistence helpers.
 *
 * Keep these free of Obsidian imports so upgrade/load behavior can be tested
 * without instantiating the plugin runtime.
 */

export const LEGACY_PLUGIN_DATA_MIGRATED_AT_KEY = "legacyPluginDataMigratedAt";
export const CANVAS_RENDERER_DEFAULT_MIGRATED_KEY = "canvasRendererDefaultMigrated";
export const PRIVILEGED_SETTINGS_KEYS = [
  "httpBridgeEnabled",
  "httpBridgeAllowWrites",
  "httpBridgeAllowLocalModuleRuns",
  "httpBridgeAllowNetwork",
  "externalAlignerEnabled",
] as const;

const USER_DATA_ARRAY_KEYS = [
  "customFeatures",
  "customRestrictionEnzymes",
  "customRestrictionEnzymeReviewQueue",
  "savedEnzymeSets",
  "moduleConfigs",
] as const;

export function settingsRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {};
}

/** Move saved copies of the former false default to the new canvas default once. */
export function migrateCanvasRendererDefault(
  savedRaw: unknown,
  settings: { useCanvasRenderer: boolean; canvasRendererDefaultMigrated: boolean },
): boolean {
  const saved = settingsRecord(savedRaw);
  if (saved[CANVAS_RENDERER_DEFAULT_MIGRATED_KEY] === true || saved.useCanvasRenderer !== false) return false;
  settings.useCanvasRenderer = true;
  settings.canvasRendererDefaultMigrated = true;
  return true;
}

/**
 * Rebase one settings snapshot onto the latest successfully persisted
 * snapshot.  Obsidian's `saveData` writes the complete JSON object, so two
 * callers that both read an older settings object can otherwise lose each
 * other's unrelated key.  Only keys changed from `base` to `next` are
 * applied; keys that the caller did not touch remain from `latest`, including
 * unknown/user-authored keys.
 *
 * This helper is deliberately record-level and pure.  The plugin serializes
 * calls around it and updates its committed baseline only after a successful
 * write, so a failed write does not poison the next rebase.
 */
export function rebaseSettingsUpdate(
  baseRaw: unknown,
  nextRaw: unknown,
  latestRaw: unknown,
): Record<string, unknown> {
  const base = settingsRecord(baseRaw);
  const next = settingsRecord(nextRaw);
  const latest = settingsRecord(latestRaw);
  const rebased: Record<string, unknown> = cloneJsonRecord(latest);

  const keys = new Set([...Object.keys(base), ...Object.keys(next)]);
  for (const key of keys) {
    const baseHas = Object.prototype.hasOwnProperty.call(base, key);
    const nextHas = Object.prototype.hasOwnProperty.call(next, key);
    if (baseHas === nextHas && settingsValueEqual(base[key], next[key])) continue;
    if (nextHas) defineOwnSetting(rebased, key, cloneJsonValue(next[key]));
    else delete rebased[key];
  }
  return rebased;
}

function settingsValueEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function cloneJsonValue<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

function cloneJsonRecord(record: Record<string, unknown>): Record<string, unknown> {
  return cloneJsonValue(record) as Record<string, unknown>;
}

/** Define imported/user-authored keys without invoking Object.prototype setters. */
function defineOwnSetting(record: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(record, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

export function cloneSettingsDefaults<T extends Record<string, unknown>>(defaults: T): T {
  const cloned: Record<string, unknown> = {};
  for (const key of Object.keys(defaults)) {
    defineOwnSetting(cloned, key, cloneJsonValue(defaults[key]));
  }
  return cloned as T;
}

export function disableExecutableModuleConfigs(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw;
  return raw.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
    return {
      ...(entry as Record<string, unknown>),
      enabled: false,
      agentEnabled: false,
    };
  });
}

export interface LegacySettingsMergeResult {
  record: Record<string, unknown>;
  migrated: boolean;
}

/**
 * Merge old-plugin-id data into current settings exactly once.
 *
 * Current settings win by default. For user-curated array fields, an empty
 * current array is treated as "not established yet" so a populated legacy
 * array can be recovered after the plugin id changed from obsidian-molbio to
 * molbio. A migration marker prevents repeated resurrection after the user
 * intentionally edits or clears data in the new plugin id.
 */
export function mergeLegacySettingsData(
  currentRaw: unknown,
  legacyRaw: unknown,
): LegacySettingsMergeResult {
  const current = settingsRecord(currentRaw);
  const legacy = settingsRecord(legacyRaw);
  if (Object.keys(legacy).length === 0) return { record: current, migrated: false };
  if (typeof current[LEGACY_PLUGIN_DATA_MIGRATED_AT_KEY] === "string") {
    return { record: current, migrated: false };
  }

  const merged: Record<string, unknown> = { ...legacy, ...current };
  for (const key of USER_DATA_ARRAY_KEYS) {
    const currentValue = current[key];
    const legacyValue = legacy[key];
    if (
      Array.isArray(legacyValue) &&
      legacyValue.length > 0 &&
      (!Array.isArray(currentValue) || currentValue.length === 0)
    ) {
      merged[key] = legacyValue;
    }
  }
  const recoveredLegacyModules = Array.isArray(legacy.moduleConfigs) &&
    legacy.moduleConfigs.length > 0 &&
    (!Array.isArray(current.moduleConfigs) || current.moduleConfigs.length === 0);
  if (recoveredLegacyModules) {
    merged.moduleConfigs = disableExecutableModuleConfigs(legacy.moduleConfigs);
  }
  for (const key of PRIVILEGED_SETTINGS_KEYS) {
    if (merged[key] !== false) merged[key] = false;
  }
  merged[LEGACY_PLUGIN_DATA_MIGRATED_AT_KEY] = new Date().toISOString();
  return { record: merged, migrated: true };
}
