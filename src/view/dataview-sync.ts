import type { App, TFile } from "obsidian";
import type { Plasmid } from "../plasmid/types";
import { isWholeRecordSourceFeature, plasmidFeatureCount } from "../plasmid/display-features";
import { gcContent } from "../plasmid/bio";
import { findRestrictionSites, COMMON_ENZYMES } from "../plasmid/restrict";
import { createMolBioId, ensurePlasmidFeatureIds } from "../plasmid/identity";
import { readMolBioFrontmatterRecord } from "../vault-metadata";
import { SafeProcessConflictError } from "../util/frontmatter-safe";
import { computeVaultRevision, type VaultRevision } from "../vault-revision";
import { parseSourceFrontmatter } from "../util/source-frontmatter";
import { generatedPropertyUpdate } from "../util/generated-property-values";
import { extractPlasmidBlockBody } from "../plasmid/feature-yaml";
import { parsePlasmidBlock } from "../plasmid/parse";
import {
  applyCloningNoteMetadataUpdates,
  migrateMachineNoteProperties,
  readCloningNoteMetadata,
  readStoredCloningNoteMetadata,
} from "../cloning-note-metadata";

/** Refresh only marked counts in the same vault transaction as a feature edit. */
export function refreshGeneratedFeatureCount(source: string): string {
  let migratedSource: string;
  try {
    migratedSource = migrateMachineNoteProperties(source).source;
  } catch {
    return source;
  }
  const parsedFrontmatter = parseSourceFrontmatter(migratedSource);
  if (parsedFrontmatter.frontmatter === null) return source;
  const block = parsePlasmidBlock(extractPlasmidBlockBody(migratedSource));
  if (!block.ok) return source;
  const frontmatter = parsedFrontmatter.frontmatter ?? {};
  const update = generatedPropertyUpdate(
    frontmatter,
    "feature-count",
    plasmidFeatureCount(block.plasmid),
    readStoredCloningNoteMetadata(migratedSource),
  );
  if (!update) return migratedSource;
  return applyCloningNoteMetadataUpdates(migratedSource, update);
}

export interface SyncPlasmidMetadataOptions {
  /** Include computed Dataview/index fields. Default false for generated notes. */
  includeComputed?: boolean;
  /** Strong revision of the exact note bytes used to derive `plasmid`. */
  expectedSourceRevision?: VaultRevision;
  /** The exact fill/update plan shown in the user's confirmation preview. */
  plan?: PlasmidMetadataSyncPlan;
}

export interface PlasmidMetadataSyncPlan {
  patch: Record<string, unknown>;
  computedAt: string;
  preview: { fills: string[]; updates: string[]; kept: string[] };
}

/**
 * Calculate absent indexes and refresh values that still match MolBio's last
 * generated value. Unmarked or changed values are user-owned overrides.
 */
export function buildPlasmidMetadataSyncPlan(
  plasmid: Plasmid,
  sourceFrontmatter: Record<string, unknown> | null | undefined,
  options: { includeComputed?: boolean; computedAt?: string; internalMetadata?: Record<string, unknown> | null } = {},
): PlasmidMetadataSyncPlan {
  const frontmatter = sourceFrontmatter ?? {};
  const normalized = ensurePlasmidFeatureIds({
    ...plasmid,
    id: plasmid.id ?? createMolBioId("mbp"),
  }, { rejectDuplicates: true });
  const includeComputed = options.includeComputed === true;
  const computedAt = options.computedAt ?? new Date().toISOString();
  const internalMetadata = options.internalMetadata ?? {};
  const patch: Record<string, unknown> = {};
  const preview = { fills: [] as string[], updates: [] as string[], kept: [] as string[] };
  const generatedState = { ...frontmatter };
  for (const [key, value] of Object.entries(internalMetadata)) {
    if (!Object.prototype.hasOwnProperty.call(generatedState, key)) generatedState[key] = value;
  }
  const index = (key: string, value: unknown): void => {
    const hadValue = Object.prototype.hasOwnProperty.call(frontmatter, key);
    const hadInternalValue = Object.prototype.hasOwnProperty.call(internalMetadata, key);
    const update = generatedPropertyUpdate(frontmatter, key, value, generatedState);
    if (update) {
      Object.assign(patch, update);
      Object.assign(generatedState, update);
      if (Object.prototype.hasOwnProperty.call(update, key)) {
        const hadPriorValue = hadValue || hadInternalValue;
        (hadPriorValue ? preview.updates : preview.fills).push(hadPriorValue
          ? `${key}: ${formatMetadataValue(hadValue ? frontmatter[key] : internalMetadata[key])} → ${formatMetadataValue(value)}`
          : `${key}: ${formatMetadataValue(value)}`);
      } else if (hadValue) {
        preview.kept.push(`${key}: keeping ${formatMetadataValue(frontmatter[key])} (calculated ${formatMetadataValue(value)})`);
      } else {
        preview.kept.push(`${key}: keeping deleted field (calculated ${formatMetadataValue(value)})`);
      }
    } else if (hadValue && !sameMetadataValue(frontmatter[key], value)) {
      preview.kept.push(`${key}: keeping ${formatMetadataValue(frontmatter[key])} (calculated ${formatMetadataValue(value)})`);
    }
  };

  const existingId = readMolBioFrontmatterRecord(frontmatter).molbioId;
  if (!existingId) index("molbio_id", normalized.id ?? createMolBioId("mbp"));
  if (!Object.prototype.hasOwnProperty.call(frontmatter, "molbio-kind")) {
    patch["molbio-kind"] = "plasmid";
    preview.fills.push("molbio-kind: plasmid");
  } else if (!sameMetadataValue(frontmatter["molbio-kind"], "plasmid")) {
    preview.kept.push(`molbio-kind: keeping ${formatMetadataValue(frontmatter["molbio-kind"])} (calculated plasmid)`);
  }
  if (!includeComputed) return { patch, computedAt, preview };

  // The whole-record GenBank source is record metadata, not an annotation.
  const featureCount = plasmidFeatureCount(normalized);
  const featureTypes = [...new Set(
    normalized.features
      .filter((feature) => !isWholeRecordSourceFeature(feature, normalized.length, normalized.topology))
      .map((feature) => feature.type?.trim())
      .filter((type): type is string => !!type),
  )].sort((a, b) => a.localeCompare(b));
  const hasSequence = !!normalized.sequence;
  index(metadataKey(frontmatter, ["length", "molbio-length"], "length"), normalized.length);
  index(metadataKey(frontmatter, ["topology", "molbio-topology"], "topology"), normalized.topology);
  index(metadataKey(frontmatter, ["feature-types", "molbio-feature-types"], "feature-types"), featureTypes);
  if (normalized.sequence) {
    index(metadataKey(frontmatter, ["gc-percent", "gc_percent", "gc", "molbio-gc"], "gc-percent"),
      Math.round(gcContent(normalized.sequence) * 10) / 10);
  }
  const legacyFeatureCount = frontmatter["molbio-features"];
  const generatedValues = generatedState["molbio-generated-property-values"];
  const legacyCountWasGenerated = generatedValues !== null
    && typeof generatedValues === "object"
    && !Array.isArray(generatedValues)
    && Object.prototype.hasOwnProperty.call(generatedValues, "molbio-features")
    && JSON.stringify(legacyFeatureCount) === JSON.stringify((generatedValues as Record<string, unknown>)["molbio-features"]);
  if (legacyCountWasGenerated) index("molbio-features", featureCount);
  else if (Object.prototype.hasOwnProperty.call(frontmatter, "molbio-features")
    && !sameMetadataValue(legacyFeatureCount, featureCount)) {
    preview.kept.push(`molbio-features: keeping ${formatMetadataValue(legacyFeatureCount)} (calculated ${featureCount})`);
  }
  const featureCountKey = metadataKey(frontmatter, [
    "feature-count", "features-count", "molbio-feature-count", "molbio-features",
  ], "feature-count");
  if (Object.prototype.hasOwnProperty.call(frontmatter, "feature-count")
    || Object.prototype.hasOwnProperty.call(frontmatter, "features-count")
    || Object.prototype.hasOwnProperty.call(frontmatter, "molbio-feature-count")
    || (!Object.prototype.hasOwnProperty.call(frontmatter, "molbio-features") && !legacyCountWasGenerated)) {
    index(featureCountKey, featureCount);
  }
  index(metadataKey(frontmatter, ["has-sequence", "molbio-has-sequence"], "has-sequence"), hasSequence);
  if (normalized.sequence) {
    const sites = findRestrictionSites(normalized.sequence, COMMON_ENZYMES, normalized.topology);
    const enzymeCounts = new Map<string, number>();
    for (const site of sites) enzymeCounts.set(site.enzyme.name, (enzymeCounts.get(site.enzyme.name) ?? 0) + 1);
    index(metadataKey(frontmatter, ["unique-cutters", "molbio-unique-cutters"], "unique-cutters"), [...enzymeCounts.values()].filter((count) => count === 1).length);
  } else {
    // Only clear existing values; the ownership helper preserves user overrides.
    // A generated null remains refreshable if the sequence is restored later.
    for (const key of ["gc-percent", "gc_percent", "gc", "molbio-gc", "unique-cutters", "molbio-unique-cutters"]) {
      if (Object.prototype.hasOwnProperty.call(frontmatter, key)
        || Object.prototype.hasOwnProperty.call(internalMetadata, key)) index(key, null);
    }
  }
  // A timestamp records a real sync; it must never create work by itself.
  // Keep it out of the value counts and disclosure rows.
  if (Object.keys(patch).length > 0) {
    const stamp = generatedPropertyUpdate(frontmatter, "molbio-last-sync", computedAt, generatedState);
    if (stamp) Object.assign(patch, stamp);
  }
  return { patch, computedAt, preview };
}

export function formatPlasmidMetadataSyncChanges(path: string, plan: PlasmidMetadataSyncPlan): string[] {
  return [...plan.preview.fills, ...plan.preview.updates, ...plan.preview.kept]
    .filter((change) => !/^molbio-(?:generated-property-values|feature-types|has-sequence|last-sync|unique-cutters):/.test(change))
    .map((change) => `${path} — ${change}`);
}

export interface PlasmidMetadataSyncChangeGroup {
  action: "Adds" | "Updates" | "Keeps";
  property: string;
  noteCount: number;
  rows: string[];
}

/** Group the reviewed preview by user-facing property, retaining each note row for disclosure. */
export function groupPlasmidMetadataSyncChanges(rows: readonly string[]): PlasmidMetadataSyncChangeGroup[] {
  const groups = new Map<string, PlasmidMetadataSyncChangeGroup>();
  for (const row of rows) {
    const separator = row.lastIndexOf(" — ");
    const change = separator >= 0 ? row.slice(separator + 3) : row;
    const colon = change.indexOf(":");
    if (colon < 1) continue;
    const rawProperty = change.slice(0, colon);
    const property = metadataPropertyLabel(rawProperty);
    const action = change.includes("keeping ")
      ? "Keeps"
      : change.includes(" → ") ? "Updates" : "Adds";
    const key = `${action}\0${property}`;
    let group = groups.get(key);
    if (!group) {
      group = { action, property, noteCount: 0, rows: [] };
      groups.set(key, group);
    }
    group.noteCount++;
    group.rows.push(row);
  }
  return [...groups.values()].sort((left, right) =>
    left.property.localeCompare(right.property) || left.action.localeCompare(right.action));
}

export function summarizePlasmidMetadataSyncChanges(rows: readonly string[]): string {
  const groups = groupPlasmidMetadataSyncChanges(rows);
  if (groups.length === 0) return "Refreshes hidden index values for the selected note.";
  return groups.map((group) => {
    const target = group.noteCount === 1 ? "1 note" : `${group.noteCount.toLocaleString()} notes`;
    if (group.action === "Adds") return `Adds ${group.property} to ${target}`;
    if (group.action === "Updates") return `Updates ${group.property} on ${target}`;
    return `Keeps the existing ${group.property} value on ${target}`;
  }).join("\n");
}

function metadataPropertyLabel(key: string): string {
  const labels: Record<string, string> = {
    length: "Length",
    "molbio-length": "Length",
    topology: "Topology",
    "molbio-topology": "Topology",
    "gc-percent": "GC%",
    gc_percent: "GC%",
    gc: "GC%",
    "molbio-gc": "GC%",
    "feature-count": "Feature count",
    "features-count": "Feature count",
    "molbio-feature-count": "Feature count",
    "molbio-features": "Feature count",
    "molbio-kind": "Kind",
    molbio_id: "MolBio ID",
  };
  return labels[key] ?? key.replace(/^molbio-/, "").replace(/[-_]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function metadataKey(
  frontmatter: Record<string, unknown>,
  aliases: readonly string[],
  fallback: string,
): string {
  return aliases.find((key) => Object.prototype.hasOwnProperty.call(frontmatter, key)) ?? fallback;
}

/**
 * Fill missing plasmid metadata to note frontmatter for Dataview queries.
 * Uses a full-source `vault.process` compare-and-swap so the same bytes drive
 * both derived values and the committed frontmatter.
 */
export async function syncPlasmidMetadata(
  app: App,
  file: TFile,
  plasmid: Plasmid,
  opts: SyncPlasmidMetadataOptions = {},
): Promise<void> {
  const hasExpectedSourceRevision = opts.expectedSourceRevision !== undefined;
  // Keep mtime for conflict diagnostics; the actual guard is the strong
  // full-source revision checked inside `vault.process` below.
  const expectedMtime = file.stat.mtime;
  const authoritativeSource = await app.vault.read(file);
  const authoritativeRevision = computeVaultRevision(authoritativeSource);
  if (hasExpectedSourceRevision) {
    if (authoritativeRevision !== opts.expectedSourceRevision) {
      throw new Error(
        `Metadata preview is stale for ${file.path}: the note changed after review. Reopen the preview and confirm the current values.`,
      );
    }
  }
  const parsedFrontmatter = parseSourceFrontmatter(authoritativeSource);
  if (parsedFrontmatter.present && parsedFrontmatter.frontmatter === null) {
    throw new Error(`Cannot sync metadata for ${file.path}: YAML frontmatter is malformed.`);
  }
  const sourceFrontmatter = parsedFrontmatter.frontmatter ?? {};
  const internalMetadata = readCloningNoteMetadata(authoritativeSource, sourceFrontmatter);
  const includeComputed = opts.includeComputed === true;
  const normalized = ensurePlasmidFeatureIds({
    ...plasmid,
    id: plasmid.id ?? createMolBioId("mbp"),
  }, { rejectDuplicates: true });
  const plan = opts.plan ?? buildPlasmidMetadataSyncPlan(normalized, sourceFrontmatter, {
    includeComputed,
    internalMetadata,
  });
  if (Object.keys(plan.patch).length === 0) return;
  // Wrap the atomic source mutation so a downstream
  // failure (file deleted mid-flight, locked by another process, malformed
  // YAML the metadata cache previously parsed but can no longer write)
  // bubbles up with the file path + plasmid name attached instead of a
  // bare "EBUSY"/"ENOENT" Notice.
  try {
    await app.vault.process(file, (liveSource) => {
      // Full-source CAS is performed inside the same vault transaction that
      // writes the derived frontmatter. This catches same-mtime replacement
      // and closes the check-then-process gap left by an external writer.
      if (computeVaultRevision(liveSource) !== authoritativeRevision) {
        const conflict = new SafeProcessConflictError(file, expectedMtime, file.stat.mtime);
        conflict.message = `Metadata source changed after review for ${file.path}.`;
        throw conflict;
      }
      return applyCloningNoteMetadataUpdates(liveSource, plan.patch);
    });
  } catch (err) {
    if (err instanceof SafeProcessConflictError) {
      // Re-wrap with the action prefix callers expect, but keep the
      // SafeProcessConflictError shape so interactive callers can match
      // on the name. Background sync callers (e.g. auto-refresh)
      // typically log + skip on conflict — they don't lose data
      // because the foreign edit they detected IS the user's intent.
      const wrapped = new SafeProcessConflictError(file, err.expectedMtime, err.actualMtime);
      wrapped.message = `syncPlasmidMetadata("${plasmid.name}" @ ${file.path}): ${err.message}`;
      throw wrapped;
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`syncPlasmidMetadata("${plasmid.name}" @ ${file.path}): ${msg}`);
  }
}

function formatMetadataValue(value: unknown): string {
  if (value == null) return "empty";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

function sameMetadataValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
}
