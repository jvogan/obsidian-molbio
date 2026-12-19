import { maskFencedCode, fencedCodeRanges } from "../addons/gbrain/src/genbank-archive-privacy.mjs";
import type { App, TFile } from "obsidian";
import { directVerificationNeedsReview } from "./notebook-bases-metadata";
import { localDateTime } from "./util/local-date";
import { mutateSourceFrontmatter, parseSourceFrontmatter, sourceFrontmatterInlineCommentKeys } from "./util/source-frontmatter";

/** Versioned MolBio machine metadata, kept out of Obsidian's Properties panel. */
export const CLONING_PROVENANCE_KEYS = [
  "molbio-source-revisions", "molbio-input-sources", "molbio-input-fragments",
  "molbio-detached-inputs", "molbio-operation-warnings", "molbio-native-operation",
  "molbio-native-operation-state", "molbio-native-run-id", "molbio-native-run-witness",
  "molbio-native-content-fingerprint",
  "molbio-digest-fragment",
  // Assembly provenance: ordered part records, junction records, and domestication mutations.
  "assembly-parts", "assembly-junctions", "domestication-mutations",
  // Structured, generated, or internal values that should not appear as
  // raw JSON or implementation details in Properties.
  "molbio-pcr-products", "molbio-generated-property-values", "molbio-node-role", "molbio-role",
  "molbio-review-badges", "molbio-graph-role", "molbio-node-state", "molbio-last-activity",
  "molbio-activity-count", "molbio-feature-types", "molbio-has-sequence",
  "molbio-evidence-count", "molbio-lineage-depth", "molbio-curation-state",
  "molbio-last-sync", "molbio-unique-cutters", "molbio-length",
  "molbio-topology", "molbio-gc", "molbio-feature-count", "molbio-features",
  "molbio-property-migration-conflicts",
  "molbio-inventory-timestamp-displays",
  // Inventory timestamps retain their exact value (ISO or fractional epoch).
  // Visible Properties use local time when Date can represent the value.
  "createdAt", "updatedAt",
] as const;

const INVENTORY_TIMESTAMP_KEYS = ["createdAt", "updatedAt"] as const;
const INVENTORY_TIMESTAMP_DISPLAYS_KEY = "molbio-inventory-timestamp-displays";
const HIDDEN_KEYS = new Set<string>(CLONING_PROVENANCE_KEYS);
const ROLE_PROPERTY_KEYS = new Set(["molbio-graph-role", "molbio-role", "molbio-node-role"]);
const USER_PROPERTY_ALIASES: Readonly<Record<string, string>> = {
  "molbio-length": "length",
  "molbio-topology": "topology",
  "molbio-gc": "gc-percent",
  "molbio-feature-count": "feature-count",
  "molbio-features": "feature-count",
  "molbio-has-sequence": "has-sequence",
  "molbio-unique-cutters": "unique-cutters",
  "molbio-last-activity": "last-activity",
  "molbio-node-state": "state",
  "molbio-node-role": "role",
  "molbio-role": "role",
  "molbio-graph-role": "role",
  "molbio-review-badges": "review-badges",
  "molbio-evidence-count": "evidence-count",
  "molbio-lineage-depth": "lineage-depth",
};
const CANONICAL_READ_ALIASES: Readonly<Record<string, string>> = {
  "length": "molbio-length",
  "topology": "molbio-topology",
  "gc-percent": "molbio-gc",
  "feature-count": "molbio-feature-count",
  "has-sequence": "molbio-has-sequence",
  "unique-cutters": "molbio-unique-cutters",
  "last-activity": "molbio-last-activity",
  "state": "molbio-node-state",
  "review-badges": "molbio-review-badges",
  "evidence-count": "molbio-evidence-count",
  "lineage-depth": "molbio-lineage-depth",
};
const USER_LOCAL_TIME_KEYS = new Set(["molbio-last-activity", ...INVENTORY_TIMESTAMP_KEYS]);
const MIGRATION_CONFLICTS_KEY = "molbio-property-migration-conflicts";

const START = "<!-- molbio:cloning-provenance:start -->";
const END = "<!-- molbio:cloning-provenance:end -->";

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
}

function cloningBlock(source: string, masked?: string): { start: number; end: number; section: string } | null {
  if (!source.includes(START)) return null;
  const markers = masked ?? maskFencedCode(source);
  const start = markers.indexOf(START);
  if (start < 0) return null;
  const endMarker = markers.indexOf(END, start + START.length);
  if (
    endMarker < 0 || (start > 0 && source[start - 1] !== "\n") ||
    !/^\r?\n/.test(source.slice(start + START.length)) ||
    source[endMarker - 1] !== "\n" ||
    !/^(?:\r?\n|$)/.test(source.slice(endMarker + END.length))
  ) return null;
  const end = endMarker + END.length;
  return { start, end, section: source.slice(start, end) };
}

interface StoredCloningBlock {
  present: boolean;
  valid: boolean;
  metadata: Record<string, unknown>;
  reason?: string;
  jsonRange?: { start: number; end: number };
}

function parseStoredCloningBlock(source: string): StoredCloningBlock {
  if (!source.includes(START) && !source.includes(END)) return { present: false, valid: true, metadata: {} };
  const markers = maskFencedCode(source);
  const hasStart = markers.includes(START);
  const hasEnd = markers.includes(END);
  if (!hasStart && !hasEnd) return { present: false, valid: true, metadata: {} };
  const block = cloningBlock(source, markers);
  if (!block || markers.indexOf(START, block.start + START.length) >= 0
    || markers.indexOf(END) < block.start || markers.indexOf(END, block.end) >= 0) {
    return { present: true, valid: false, metadata: {}, reason: "MolBio hidden metadata markers are incomplete or duplicated." };
  }
  const match = block.section.match(
    /^(<!-- molbio:cloning-provenance:start -->\r?\n%%\r?\n## Cloning provenance\r?\n\r?\n(`{3,})molbio-cloning\r?\n)([\s\S]*?)\r?\n\2\r?\n%%\r?\n<!-- molbio:cloning-provenance:end -->$/,
  );
  if (!match) return { present: true, valid: false, metadata: {}, reason: "MolBio hidden metadata block has no closed molbio-cloning JSON fence." };
  try {
    const parsed: unknown = JSON.parse(match[3]);
    if (!record(parsed) || parsed.version !== 1 || !record(parsed.metadata)) {
      return { present: true, valid: false, metadata: {}, reason: "MolBio hidden metadata block is not a valid version 1 record." };
    }
    // Versioned readers keep forward-compatible keys instead of dropping
    // fields written by a newer MolBio release.
    const start = block.start + match[1].length;
    return {
      present: true, valid: true, metadata: Object.fromEntries(Object.entries(parsed.metadata)),
      jsonRange: { start, end: start + match[3].length },
    };
  } catch {
    return { present: true, valid: false, metadata: {}, reason: "MolBio hidden metadata JSON cannot be parsed." };
  }
}

/** Range of the validated hidden record, for edits to individual JSON values. */
export function storedCloningMetadataJsonRange(source: string): { start: number; end: number } | undefined {
  const block = parseStoredCloningBlock(source);
  if (!block.valid) throw new Error("The note's saved record fields could not be read.");
  return block.jsonRange;
}

/** Read only the hidden, versioned metadata block. */
export function readStoredCloningNoteMetadata(source: string): Record<string, unknown> {
  // An ordinary note cannot contain stored metadata without its opening marker.
  if (!source.includes(START)) return {};
  const block = parseStoredCloningBlock(source);
  return block.valid ? block.metadata : {};
}

/** Return the exact local display string generated for a hidden inventory timestamp. */
export function readStoredInventoryTimestampDisplay(
  source: string | Readonly<Record<string, unknown>>,
  key: typeof INVENTORY_TIMESTAMP_KEYS[number],
): string | undefined {
  const stored = typeof source === "string" ? readStoredCloningNoteMetadata(source) : source;
  const displays = stored[INVENTORY_TIMESTAMP_DISPLAYS_KEY];
  if (!record(displays)) return undefined;
  const value = displays[key];
  return typeof value === "string" ? value : undefined;
}

/** Explicit Properties win when an older tool has written a newer value. */
export function readCloningNoteMetadata(
  source: string,
  frontmatter: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const merged = { ...readStoredCloningNoteMetadata(source), ...frontmatter };
  for (const [alias, key] of Object.entries(CANONICAL_READ_ALIASES)) {
    if (!frontmatter || frontmatter[alias] == null
      || Object.prototype.hasOwnProperty.call(frontmatter, key)) continue;
    // With stale direct evidence, a visible state is a status fallback. The
    // hidden copy from migration must not promote it to an explicit state.
    if (alias === "state" && directVerificationNeedsReview(merged)) {
      delete merged[key];
      continue;
    }
    const value = frontmatter[alias];
    merged[key] = key === "molbio-last-activity"
      ? timestampIso(value, key) ?? value
      : value;
  }
  return merged;
}

export function writeCloningNoteMetadata(
  source: string,
  metadata: Record<string, unknown>,
): string {
  const json = JSON.stringify({ version: 1, metadata }, null, 2)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    // Obsidian closes a multiline %% comment at the next literal pair.
    // Escaping percent signs keeps arbitrary user strings lossless in JSON
    // without letting metadata terminate its own hidden block.
    .replace(/%/g, "\\u0025");
  const fence = "`".repeat(Math.max(3, ...[...json.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const section = [START, "%%", "## Cloning provenance", "", `${fence}molbio-cloning`, json, fence, "%%", END]
    .join("\n").replace(/\n/g, newline);
  const storedBlock = parseStoredCloningBlock(source);
  if (storedBlock.present && !storedBlock.valid) {
    throw new Error(storedBlock.reason ?? "MolBio internal metadata block is invalid.");
  }
  const block = cloningBlock(source);
  if (block) return source.slice(0, block.start) + section + source.slice(block.end);
  if ((source.includes("```") || source.includes("~~~")) && fencedCodeRanges(source).some((range) => !range.closed && range.containerDepth === 0 && range.end === source.length)) {
    throw new Error("Close the unfinished Markdown fence before updating MolBio metadata.");
  }
  const separator = !source ? "" : source.endsWith("\n") ? newline : newline + newline;
  return source + separator + section + newline;
}

/**
 * Apply one source mutation while keeping managed machine values in the
 * hidden note block. Ordinary user-facing values remain in frontmatter.
 */
export function applyCloningNoteMetadataUpdates(
  source: string,
  updates: Record<string, unknown>,
): string {
  const touchesHiddenMetadata = Object.keys(updates).some((key) => HIDDEN_KEYS.has(key));
  const originalFrontmatter = parseSourceFrontmatter(source).frontmatter ?? {};
  let next = touchesHiddenMetadata ? migrateMachineNoteProperties(source).source : source;
  const stored = readStoredCloningNoteMetadata(next);
  const generated = record(stored["molbio-generated-property-values"])
    ? stored["molbio-generated-property-values"]
    : {};
  const hiddenUpdates: Record<string, unknown> = {};
  const visibleUpdates: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(updates)) {
    if (!HIDDEN_KEYS.has(key)) {
      visibleUpdates[key] = value;
      continue;
    }
    hiddenUpdates[key] = value;
    const alias = USER_PROPERTY_ALIASES[key];
    const aliasHasValue = alias && Object.prototype.hasOwnProperty.call(originalFrontmatter, alias);
    const generatedMarker = alias ? generated[alias] ?? generated[key] : undefined;
    const aliasStillGenerated = aliasHasValue && generatedMarker !== undefined
      && !(record(generatedMarker) && generatedMarker.__molbioUserOwned === true)
      && sameValue(originalFrontmatter[alias], generatedMarker);
    if (alias && (!aliasHasValue || aliasStillGenerated)) {
      visibleUpdates[alias] = key === "molbio-last-activity"
        ? localTimestamp(value) ?? value
        : value;
    }
  }

  const timestampDisplays = record(stored[INVENTORY_TIMESTAMP_DISPLAYS_KEY])
    ? { ...stored[INVENTORY_TIMESTAMP_DISPLAYS_KEY] }
    : {};
  let timestampDisplaysChanged = false;
  for (const key of INVENTORY_TIMESTAMP_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(hiddenUpdates, key)) continue;
    const display = localTimestamp(hiddenUpdates[key]);
    if (display === null) {
      delete timestampDisplays[key];
      timestampDisplaysChanged = true;
    } else {
      timestampDisplays[key] = display;
      timestampDisplaysChanged = true;
    }
  }
  if (timestampDisplaysChanged) hiddenUpdates[INVENTORY_TIMESTAMP_DISPLAYS_KEY] = timestampDisplays;

  const generatedUpdates = hiddenUpdates["molbio-generated-property-values"];
  if (record(generatedUpdates)) {
    const normalizedGenerated = { ...generatedUpdates };
    for (const [key, value] of Object.entries(hiddenUpdates)) {
      const alias = USER_PROPERTY_ALIASES[key];
      if (!alias || !Object.prototype.hasOwnProperty.call(normalizedGenerated, key)) continue;
      const marker = normalizedGenerated[key];
      normalizedGenerated[alias] = record(marker) && marker.__molbioUserOwned === true
        ? marker
        : key === "molbio-last-activity" ? localTimestamp(value) ?? value : value;
    }
    hiddenUpdates["molbio-generated-property-values"] = normalizedGenerated;
  }

  if (Object.keys(visibleUpdates).length > 0) {
    next = mutateSourceFrontmatter(next, (frontmatter) => {
      for (const [key, value] of Object.entries(visibleUpdates)) {
        if (value === undefined) delete frontmatter[key];
        else frontmatter[key] = value;
      }
    });
  }
  if (Object.keys(hiddenUpdates).length === 0) return next;

  for (const [key, value] of Object.entries(hiddenUpdates)) {
    if (value === undefined) {
      delete stored[key];
    } else if (key === "molbio-generated-property-values" && record(stored[key]) && record(value)) {
      stored[key] = { ...stored[key], ...value };
    } else {
      stored[key] = value;
    }
  }
  return writeCloningNoteMetadata(next, stored);
}

export interface HiddenPropertyMigrationResult {
  source: string;
  migratedKeys: string[];
}

export interface MachinePropertyTidyIssue {
  path: string;
  key?: string;
  reason: string;
}

export interface MachinePropertyTidyInspection {
  source: string;
  migratedKeys: string[];
  skipped: Array<Omit<MachinePropertyTidyIssue, "path">>;
  blockedReason?: string;
}

/** Preview one note's migration without changing its source bytes. */
export function inspectMachineNotePropertyMigration(source: string): MachinePropertyTidyInspection {
  const parsed = parseSourceFrontmatter(source);
  if (parsed.present && parsed.frontmatter === null) {
    const reason = "Malformed YAML frontmatter; the note was left unchanged.";
    return { source, migratedKeys: [], skipped: [{ reason }], blockedReason: reason };
  }
  const block = parseStoredCloningBlock(source);
  if (!block.valid) {
    const reason = `${block.reason ?? "Invalid MolBio hidden metadata block."} The note was left unchanged.`;
    return { source, migratedKeys: [], skipped: [{ reason }], blockedReason: reason };
  }
  const frontmatter = parsed.frontmatter ?? {};
  const inventoryKind = String(frontmatter["molbio-kind"] ?? frontmatter.type ?? "").trim().toLowerCase() === "inventory";
  const stored = block.metadata;
  const migratedKeys: string[] = [];
  const visibleUpdates: Record<string, unknown> = {};
  const skipped: MachinePropertyTidyInspection["skipped"] = [];
  const inlineCommentKeys = sourceFrontmatterInlineCommentKeys(source);
  const storedGeneratedMarkers = record(stored["molbio-generated-property-values"])
    ? stored["molbio-generated-property-values"]
    : {};
  const visibleGeneratedMarkers = record(frontmatter["molbio-generated-property-values"])
    ? frontmatter["molbio-generated-property-values"]
    : {};
  const generated = { ...storedGeneratedMarkers, ...visibleGeneratedMarkers };
  const storedTimestampDisplays = record(stored[INVENTORY_TIMESTAMP_DISPLAYS_KEY])
    ? { ...stored[INVENTORY_TIMESTAMP_DISPLAYS_KEY] }
    : {};
  const migrationConflicts = Array.isArray(stored[MIGRATION_CONFLICTS_KEY])
    ? [...stored[MIGRATION_CONFLICTS_KEY] as unknown[]]
    : [];
  const candidates = inventoryKind
    ? CLONING_PROVENANCE_KEYS
    : CLONING_PROVENANCE_KEYS.filter((key) => !(INVENTORY_TIMESTAMP_KEYS as readonly string[]).includes(key));
  const roleAliasSourceKey = frontmatter.role != null
    ? undefined
    : ["molbio-graph-role", "molbio-role", "molbio-node-role"]
      .find((key) => Object.prototype.hasOwnProperty.call(frontmatter, key));

  for (const key of candidates) {
    if (!Object.prototype.hasOwnProperty.call(frontmatter, key)) continue;
    const visibleValue = frontmatter[key];
    // Date cannot represent fractional milliseconds; preserve the original YAML.
    if (inventoryKind && (INVENTORY_TIMESTAMP_KEYS as readonly string[]).includes(key)
      && typeof visibleValue === "number" && !Number.isInteger(visibleValue)) continue;
    if (inlineCommentKeys.has(key)) {
      skipped.push({ key, reason: "Inline YAML comment attached; the property stays in Properties." });
      continue;
    }
    if (inventoryKind && (INVENTORY_TIMESTAMP_KEYS as readonly string[]).includes(key)
      && timestampIso(visibleValue, key) === null) {
      skipped.push({ key, reason: "Invalid inventory timestamp; the property stays in Properties." });
      continue;
    }

    const alias = USER_PROPERTY_ALIASES[key];
    const markerKey = Object.prototype.hasOwnProperty.call(generated, key)
      ? key
      : alias && Object.prototype.hasOwnProperty.call(generated, alias) ? alias : undefined;
    const hasMarker = markerKey !== undefined;
    const markerValue = markerKey === undefined ? undefined : generated[markerKey];
    const markerIsUserOwned = record(markerValue) && markerValue.__molbioUserOwned === true;
    const markerMatches = hasMarker && !markerIsUserOwned && sameValue(visibleValue, markerValue);
    if (hasMarker && !markerMatches) {
      skipped.push({ key, reason: markerIsUserOwned
        ? "MolBio recorded this property as user-owned; it stays in Properties."
        : "Value differs from MolBio's last generated value; it stays in Properties." });
      continue;
    }

    const storedValue = stored[key];
    const hasStoredValue = Object.prototype.hasOwnProperty.call(stored, key);
    const storedDisplay = (INVENTORY_TIMESTAMP_KEYS as readonly string[]).includes(key)
      && typeof storedTimestampDisplays[key] === "string"
      ? storedTimestampDisplays[key]
      : undefined;
    const equivalentLocalTime = hasStoredValue && USER_LOCAL_TIME_KEYS.has(key)
      && (storedDisplay !== undefined ? storedDisplay === visibleValue : localTimestamp(storedValue) === visibleValue);
    if (hasStoredValue && (sameValue(storedValue, visibleValue) || equivalentLocalTime)) {
      // Inventory timestamps remain visible for human use. Their exact ISO
      // value is already stored, so a later tidy pass is a true no-op.
      if ((INVENTORY_TIMESTAMP_KEYS as readonly string[]).includes(key)) {
        // Upgrade timestamp witnesses written before the display string was
        // stored. This is safe only while the visible value still matches the
        // old reader's local-time ownership check.
        if (storedDisplay === undefined && typeof visibleValue === "string") {
          storedTimestampDisplays[key] = visibleValue;
          stored[INVENTORY_TIMESTAMP_DISPLAYS_KEY] = storedTimestampDisplays;
          migratedKeys.push(key);
        }
        continue;
      }
    } else if (hasStoredValue && !markerMatches) {
      skipped.push({ key, reason: "Value differs from the existing hidden value; it stays in Properties." });
      continue;
    } else if (hasStoredValue) {
      const equivalentLocalTime = USER_LOCAL_TIME_KEYS.has(key)
        && localTimestamp(storedValue) === visibleValue;
      if (!sameValue(storedValue, visibleValue) && !equivalentLocalTime) {
        migrationConflicts.push({ key, value: storedValue });
        stored[key] = timestampIso(visibleValue, key) ?? visibleValue;
      }
    } else {
      stored[key] = timestampIso(visibleValue, key) ?? visibleValue;
    }

    if (alias) {
      const aliasPending = Object.prototype.hasOwnProperty.call(visibleUpdates, alias);
      const mayCreateAlias = !ROLE_PROPERTY_KEYS.has(key) || key === roleAliasSourceKey;
      if (mayCreateAlias && frontmatter[alias] == null && !aliasPending) {
        const displayValue = USER_LOCAL_TIME_KEYS.has(key) ? localTimestamp(visibleValue) : visibleValue;
        if (displayValue !== null && displayValue !== undefined) visibleUpdates[alias] = displayValue;
      }
      visibleUpdates[key] = undefined;
    } else if (inventoryKind && (INVENTORY_TIMESTAMP_KEYS as readonly string[]).includes(key)) {
      const displayValue = localTimestamp(stored[key]);
      if (displayValue === null) continue;
      visibleUpdates[key] = displayValue;
      storedTimestampDisplays[key] = displayValue;
      stored[INVENTORY_TIMESTAMP_DISPLAYS_KEY] = storedTimestampDisplays;
    } else {
      visibleUpdates[key] = undefined;
    }
    migratedKeys.push(key);
  }

  const storedGenerated = stored["molbio-generated-property-values"];
  if (record(storedGenerated)) {
    const migratedGenerated = { ...storedGenerated };
    for (const [legacyKey, commonKey] of Object.entries(USER_PROPERTY_ALIASES)) {
      if (ROLE_PROPERTY_KEYS.has(legacyKey)) continue;
      if (Object.prototype.hasOwnProperty.call(migratedGenerated, legacyKey)
        && !Object.prototype.hasOwnProperty.call(migratedGenerated, commonKey)) {
        const generatedValue = migratedGenerated[legacyKey];
        migratedGenerated[commonKey] = legacyKey === "molbio-last-activity"
          ? localTimestamp(generatedValue) ?? generatedValue
          : generatedValue;
      }
    }
    stored["molbio-generated-property-values"] = migratedGenerated;
  }
  if (migrationConflicts.length > 0) stored[MIGRATION_CONFLICTS_KEY] = migrationConflicts;

  if (migratedKeys.length === 0) return { source, migratedKeys, skipped };
  const next = mutateSourceFrontmatter(source, (nextFrontmatter) => {
    for (const [key, value] of Object.entries(visibleUpdates)) {
      if (value === undefined) delete nextFrontmatter[key];
      else nextFrontmatter[key] = value;
    }
  });
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const json = JSON.stringify({ version: 1, metadata: stored }, null, 2)
    .replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/%/g, "\\u0025");
  const fence = "`".repeat(Math.max(3, ...[...json.matchAll(/`+/g)].map((match) => match[0].length + 1)));
  const section = [START, "%%", "## Cloning provenance", "", `${fence}molbio-cloning`, json, fence, "%%", END]
    .join("\n").replace(/\n/g, newline);
  const blockToReplace = cloningBlock(next);
  const nextWithMetadata = blockToReplace
    ? next.slice(0, blockToReplace.start) + section + next.slice(blockToReplace.end)
    : next + (!next ? "" : next.endsWith("\n") ? newline : newline + newline) + section + newline;
  return { source: nextWithMetadata, migratedKeys, skipped };
}

/** Move legacy machine properties into the hidden block without dropping values. */
export function migrateMachineNoteProperties(source: string): HiddenPropertyMigrationResult {
  const result = inspectMachineNotePropertyMigration(source);
  if (result.blockedReason) throw new Error(result.blockedReason);
  return { source: result.source, migratedKeys: result.migratedKeys };
}

function localTimestamp(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return localDateTime(date);
}

function timestampIso(value: unknown, key: string): string | null {
  if (!USER_LOCAL_TIME_KEYS.has(key) || (typeof value !== "string" && typeof value !== "number")) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export interface MachinePropertyTidyCandidate {
  file: TFile;
  path: string;
  beforeSource: string;
  afterSource: string;
  movedKeys: string[];
}

export interface MachinePropertyTidyPlan {
  scannedNotes: number;
  candidates: MachinePropertyTidyCandidate[];
  movedProperties: number;
  skipped: MachinePropertyTidyIssue[];
  failed: MachinePropertyTidyIssue[];
}

export interface MachinePropertyTidyProgress {
  phase: "preview" | "apply";
  completed: number;
  total: number;
  path?: string;
}

export interface MachinePropertyTidyOptions {
  onProgress?: (progress: MachinePropertyTidyProgress) => void;
  yieldToUi?: () => Promise<void>;
  signal?: AbortSignal;
}

function yieldToUiTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Build a read-only, byte-exact preview for an explicit tidy command. */
export async function previewMachineNotePropertyTidy(
  app: App,
  options: MachinePropertyTidyOptions = {},
): Promise<MachinePropertyTidyPlan> {
  const files = app.vault.getMarkdownFiles();
  const candidates: MachinePropertyTidyCandidate[] = [];
  const skipped: MachinePropertyTidyIssue[] = [];
  const failed: MachinePropertyTidyIssue[] = [];
  let scannedNotes = 0;
  const yieldToUi = options.yieldToUi ?? yieldToUiTask;
  for (let index = 0; index < files.length; index++) {
    const file = files[index];
    try {
      const source = await app.vault.cachedRead(file);
      const inspected = inspectMachineNotePropertyMigration(source);
      for (const issue of inspected.skipped) skipped.push({ path: file.path, ...issue });
      if (inspected.migratedKeys.length > 0 && inspected.source !== source) {
        candidates.push({
          file,
          path: file.path,
          beforeSource: source,
          afterSource: inspected.source,
          movedKeys: inspected.migratedKeys,
        });
      }
    } catch (error) {
      failed.push({ path: file.path, reason: error instanceof Error ? error.message : String(error) });
    }
    scannedNotes++;
    options.onProgress?.({ phase: "preview", completed: scannedNotes, total: files.length, path: file.path });
    if (index > 0 && index % 8 === 7) await yieldToUi();
  }
  return {
    scannedNotes,
    candidates,
    movedProperties: candidates.reduce((count, item) => count + item.movedKeys.length, 0),
    skipped,
    failed,
  };
}

export interface MachinePropertyTidyResult {
  movedNotes: number;
  movedProperties: number;
  moved: Array<{ path: string; keys: string[] }>;
  skipped: MachinePropertyTidyIssue[];
  failed: MachinePropertyTidyIssue[];
  cancelledAfter?: { completed: number; total: number };
}

/** Apply only the byte-exact note changes shown by a prior preview. */
export async function applyMachineNotePropertyTidy(
  app: App,
  plan: MachinePropertyTidyPlan,
  options: MachinePropertyTidyOptions = {},
): Promise<MachinePropertyTidyResult> {
  const result: MachinePropertyTidyResult = {
    movedNotes: 0,
    movedProperties: 0,
    moved: [],
    skipped: [...plan.skipped],
    failed: [...plan.failed],
  };
  const yieldToUi = options.yieldToUi ?? yieldToUiTask;
  options.onProgress?.({ phase: "apply", completed: 0, total: plan.candidates.length });
  for (let index = 0; index < plan.candidates.length; index++) {
    if (options.signal?.aborted) {
      result.cancelledAfter = { completed: index, total: plan.candidates.length };
      break;
    }
    const candidate = plan.candidates[index];
    const outcome: { value: "moved" | "stale" | "not-applied" } = { value: "not-applied" };
    try {
      await app.vault.process(candidate.file, (currentSource) => {
        if (currentSource !== candidate.beforeSource) {
          outcome.value = "stale";
          return currentSource;
        }
        outcome.value = "moved";
        return candidate.afterSource;
      });
      if (outcome.value === "moved") {
        result.movedNotes++;
        result.movedProperties += candidate.movedKeys.length;
        result.moved.push({ path: candidate.path, keys: candidate.movedKeys });
      } else {
        result.skipped.push({
          path: candidate.path,
          reason: outcome.value === "stale"
            ? "The note changed after preview; refresh the preview before applying."
            : "The vault did not provide source bytes to the tidy operation.",
        });
      }
    } catch (error) {
      result.failed.push({ path: candidate.path, reason: error instanceof Error ? error.message : String(error) });
    }
    options.onProgress?.({ phase: "apply", completed: index + 1, total: plan.candidates.length, path: candidate.path });
    // One note per task keeps progress and input responsive even for large
    // vaults. The note transform itself uses the exact source captured above.
    await yieldToUi();
  }
  return result;
}
