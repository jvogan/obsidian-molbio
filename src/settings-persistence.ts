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
  "savedInventoryViews",
  "savedInventoryImportMappings",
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
 * This record-level helper is for isolated three-way merges. The live write
 * queue must also track pending edits, including a return to the base value.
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

type SettingsRecord = Record<string, unknown>;
type SettingsEdit = { key: string; group?: string; value: unknown };

function ownSetting(record: SettingsRecord, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** Layout groups can be imported and edited independently. Other objects and arrays are single values. */
function settingsEdits(before: SettingsRecord, after: SettingsRecord): SettingsEdit[] {
  const edits: SettingsEdit[] = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const previous = ownSetting(before, key);
    const value = ownSetting(after, key);
    if (settingsValueEqual(previous, value)) continue;
    if (key === "layout" && previous && value) {
      const a = settingsRecord(previous);
      const b = settingsRecord(value);
      for (const group of new Set([...Object.keys(a), ...Object.keys(b)])) {
        const next = ownSetting(b, group);
        if (!settingsValueEqual(ownSetting(a, group), next)) edits.push({ key, group, value: next });
      }
    } else {
      edits.push({ key, value });
    }
  }
  return edits;
}

function editTarget(record: SettingsRecord, edit: SettingsEdit): SettingsRecord {
  return edit.group === undefined ? record : settingsRecord(record[edit.key]);
}

function applyEdit(record: SettingsRecord, edit: SettingsEdit): void {
  const target = editTarget(record, edit);
  const key = edit.group ?? edit.key;
  if (edit.value === undefined) delete target[key];
  else defineOwnSetting(target, key, cloneJsonValue(edit.value));
}

/**
 * Ordinary callers mutate a shared settings object before asking for a save.
 * Compare consecutive requests so even an edit back to an earlier value counts.
 * Begin each write in queue order. Ordinary edits remain intent on failure,
 * while changes made only to the returned draft take effect at commit.
 */
export class SettingsWriteState {
  private observed: SettingsRecord;
  private intent: SettingsRecord;
  private readonly pending = new Map<string, SettingsEdit>();

  constructor(initial: SettingsRecord) {
    this.observed = cloneJsonRecord(initial);
    this.intent = cloneJsonRecord(initial);
  }

  capture(snapshot: SettingsRecord): () => SettingsRecord {
    const next = cloneJsonRecord(snapshot);
    const edits = settingsEdits(this.observed, next);
    this.observed = next;
    for (const edit of edits) this.pending.set(this.id(edit), edit);
    return () => {
      for (const edit of edits) {
        applyEdit(this.intent, edit);
        const id = this.id(edit);
        if (this.pending.get(id) === edit) this.pending.delete(id);
      }
      return cloneJsonRecord(this.intent);
    };
  }

  commit(written: SettingsRecord, live: SettingsRecord): void {
    for (const edit of settingsEdits(this.intent, written)) {
      // A pending save can have changed a field twice. Also leave an unsaved
      // change alone, e.g. a slider that has not reached its debounce yet.
      if (this.pending.has(this.id(edit))) continue;
      const key = edit.group ?? edit.key;
      if (settingsValueEqual(ownSetting(editTarget(live, edit), key), ownSetting(editTarget(this.observed, edit), key))) {
        applyEdit(live, edit);
      }
      // Even if an unqueued edit is visible, compare its eventual save to
      // the new value, including when it returns to the pre-import value.
      applyEdit(this.observed, edit);
    }
    this.intent = written;
  }

  private id(edit: SettingsEdit): string {
    return JSON.stringify([edit.key, edit.group]);
  }
}

export function cloneSettingsDefaults<T extends Record<string, unknown>>(defaults: T): T {
  const cloned: Record<string, unknown> = {};
  for (const key of Object.keys(defaults)) {
    defineOwnSetting(cloned, key, cloneJsonValue(defaults[key]));
  }
  return cloned as T;
}

/** A draft may have no executable yet, but must identify a module. Never
 * coerce a damaged argument or list item into a different command. */
export function isStoredModuleDefinition(raw: unknown): raw is Record<string, unknown> {
  const record = settingsRecord(raw);
  if (![record.id, record.label].some(name => typeof name === "string" && name.trim())) return false;
  for (const key of ["id", "label", "commandPath", "reportKind", "createdBy", "updatedAt"]) {
    if (Object.hasOwn(record, key) && typeof record[key] !== "string") return false;
  }
  for (const key of ["args", "probeArgs", "requiredOutputHeaders", "acceptedArtifactTypes",
    "outputArtifactTypes", "permissions", "environmentAllowlist", "capabilities"]) {
    const list = record[key];
    if (list !== undefined && (!Array.isArray(list) || !list.every(item => typeof item === "string"))) return false;
  }
  for (const key of ["inputBinding", "outputBinding"]) {
    const binding = record[key];
    if (binding === undefined) continue;
    if (!binding || typeof binding !== "object" || Array.isArray(binding)) return false;
    const { mode, filename } = binding as Record<string, unknown>;
    if ((mode !== undefined && typeof mode !== "string")
      || (filename !== undefined && typeof filename !== "string")) return false;
  }
  return true;
}

export function disableExecutableModuleConfigs(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw;
  return raw.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
    // Neither an import nor a migration can attest a command on this device.
    const definition = { ...settingsRecord(entry) };
    delete definition.approval;
    delete definition.agentDraft;
    delete definition.lastHealthCheck;
    delete definition.lastRun;
    return {
      ...definition,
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
