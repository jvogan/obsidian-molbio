import { featureMatchesForMutation } from "./feature-display-identity";
export { featureMatchesForMutation } from "./feature-display-identity";
import { parsePlasmidBlock } from "./parse";
import { formatFeatureTypeLabel } from "./feature-types";
import type { Feature, Plasmid } from "./types";
import { findDuplicateFeatureIds, type DuplicateFeatureIdGroup } from "./identity";
import {
  extractPlasmidBlockBody,
  insertFeatureLine,
  removeFeatureLine,
  replaceFeatureLine,
  patchFeatureScalarFields,
  sanitizeGenBankQualifiersInSource,
  serializeFeatureLine,
  type FeatureScalarPatch,
} from "./feature-yaml";

export class FeatureMutationConflictError extends Error {
  readonly code: "FEATURE_CONFLICT" | "DUPLICATE_FEATURE_ID";
  readonly duplicateGroups?: DuplicateFeatureIdGroup[];

  constructor(
    message = "This feature changed before the save completed. Reload the plasmid and try again.",
    opts: { code?: "FEATURE_CONFLICT" | "DUPLICATE_FEATURE_ID"; duplicateGroups?: DuplicateFeatureIdGroup[] } = {},
  ) {
    super(message);
    this.name = "FeatureMutationConflictError";
    this.code = opts.code ?? "FEATURE_CONFLICT";
    this.duplicateGroups = opts.duplicateGroups?.map((group) => ({
      id: group.id,
      indices: [...group.indices],
    }));
  }
}

export class FeatureMutationParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FeatureMutationParseError";
  }
}

export interface ResolveFeatureForMutationArgs {
  filePath?: string;
  fallbackYamlIndex: number;
  expectedFeature?: Feature | null;
  expectedFeatureId?: string | null;
}

export interface ResolvedFeatureForMutation {
  plasmid: Plasmid;
  yamlIndex: number;
  feature: Feature;
}

export function resolveFeatureForMutation(
  source: string,
  args: ResolveFeatureForMutationArgs,
): ResolvedFeatureForMutation {
  const block = extractFirstPlasmidBlockForMutation(source);
  if (!block) {
    throw new FeatureMutationParseError("No plasmid block found in this note.");
  }
  const parsed = parsePlasmidBlock(block);
  if (!parsed.ok) {
    const suffix = args.filePath ? ` in ${args.filePath}` : "";
    throw new FeatureMutationParseError(
      `Could not parse the live plasmid block${suffix}: ${parsed.errors.map((e) => e.message).join("; ")}`,
    );
  }

  const plasmid = parsed.plasmid;
  const duplicateGroups = findDuplicateFeatureIds(plasmid.features);
  const expectedId =
    normalizeFeatureId(args.expectedFeatureId)
    ?? normalizeFeatureId(args.expectedFeature?.id);
  if (expectedId) {
    const matches = plasmid.features
      .map((feature, yamlIndex) => ({ feature, yamlIndex }))
      .filter(({ feature }) => feature.id === expectedId);
    if (matches.length === 0) {
      throw new FeatureMutationConflictError(`Feature ${expectedId} changed or disappeared before the save completed.`);
    }
    if (args.expectedFeature) {
      const exactMatches = matches.filter(({ feature }) => featureMatchesForMutation(feature, args.expectedFeature!));
      if (exactMatches.length === 1) {
        return { plasmid, yamlIndex: exactMatches[0].yamlIndex, feature: exactMatches[0].feature };
      }
      if (matches.length === 1) {
        throw new FeatureMutationConflictError(`Feature ${expectedId} changed before the save completed. Reload and try again.`);
      }
      throw duplicateFeatureIdConflict(
        `Feature id ${expectedId} is duplicated in the live plasmid, and the expected feature does not match exactly one of them. ` +
        DUPLICATE_FEATURE_ID_RECOVERY,
        duplicateGroups,
      );
    }
    if (matches.length === 1) {
      return { plasmid, yamlIndex: matches[0].yamlIndex, feature: matches[0].feature };
    }
    throw duplicateFeatureIdConflict(
      `Feature id ${expectedId} is duplicated in the live plasmid. ` + DUPLICATE_FEATURE_ID_RECOVERY,
      duplicateGroups,
    );
  }

  if (args.expectedFeature) {
    const matches = plasmid.features
      .map((feature, yamlIndex) => ({ feature, yamlIndex }))
      .filter(({ feature }) => !feature.id && featureMatchesForMutation(feature, args.expectedFeature!));
    if (matches.length === 1) {
      return { plasmid, yamlIndex: matches[0].yamlIndex, feature: matches[0].feature };
    }
    if (matches.length > 1) {
      throw new FeatureMutationConflictError(
        `Feature "${args.expectedFeature.name}" is ambiguous in the live plasmid. Reload and try again.`,
      );
    }
    throw new FeatureMutationConflictError(
      `Feature "${args.expectedFeature.name}" changed or disappeared before the save completed.`,
    );
  }

  const fallbackYamlIndex = args.fallbackYamlIndex;
  if (
    !Number.isInteger(fallbackYamlIndex)
    || fallbackYamlIndex < 0
    || fallbackYamlIndex >= plasmid.features.length
  ) {
    throw new FeatureMutationConflictError(
      `Feature index ${fallbackYamlIndex} no longer exists in the live plasmid.`,
    );
  }
  return {
    plasmid,
    yamlIndex: fallbackYamlIndex,
    feature: plasmid.features[fallbackYamlIndex],
  };
}

export function replaceFeatureLineForMutation(
  source: string,
  args: ResolveFeatureForMutationArgs & ({ newLine: string } | { fields: FeatureScalarPatch }),
): string {
  const resolved = resolveFeatureForMutation(source, args);
  if ("fields" in args) {
    return sanitizeGenBankQualifiersInSource(patchFeatureScalarFields(source, resolved.yamlIndex, args.fields), {
      previousSource: source, rows: [resolved.yamlIndex],
    });
  }
  return replaceFeatureLine(source, resolved.yamlIndex, args.newLine);
}

export function removeFeatureLineForMutation(
  source: string,
  args: ResolveFeatureForMutationArgs,
): string {
  const resolved = resolveFeatureForMutation(source, args);
  return removeFeatureLine(source, resolved.yamlIndex);
}

export function duplicateFeatureLineForMutation(
  source: string,
  args: ResolveFeatureForMutationArgs & {
    newId: string;
    nameSuffix?: string;
    fallbackName?: string;
  },
): { source: string; duplicated: Feature } {
  const resolved = resolveFeatureForMutation(source, args);
  const nameSuffix = args.nameSuffix ?? "_copy";
  const baseName = resolved.feature.name || args.fallbackName || "feature";
  const duplicated: Feature = {
    ...resolved.feature,
    id: args.newId,
    name: `${baseName}${nameSuffix}`,
  };
  return {
    source: insertFeatureLine(source, serializeFeatureLine(duplicated)),
    duplicated,
  };
}

function normalizeFeatureId(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

const DUPLICATE_FEATURE_ID_RECOVERY =
  "Read the full feature again and pass every field of it (name, type, coordinates, strand, color, shape, " +
  "UniProt ID, source and notes) as the expected feature, or run Maintenance: Repair duplicate feature IDs, then retry.";

function duplicateFeatureIdConflict(
  message: string,
  groups: readonly DuplicateFeatureIdGroup[],
): FeatureMutationConflictError {
  return new FeatureMutationConflictError(message, {
    code: "DUPLICATE_FEATURE_ID",
    duplicateGroups: groups.map((group) => ({ id: group.id, indices: [...group.indices] })),
  });
}

function extractFirstPlasmidBlockForMutation(markdown: string): string | null {
  try {
    return extractPlasmidBlockBody(markdown);
  } catch {
    return null;
  }
}

/** Describe the fields changed by a feature editor, including appearance-only edits. */
export function featureEditActivityDetail(previous: Feature, next: Pick<Feature, "name" | "start" | "end" | "strand" | "type" | "shape" | "color">): string {
  const changes: string[] = [];
  for (const key of ["name", "start", "end", "strand", "type", "shape", "color"] as const) {
    const before = previous[key] ?? (key === "shape" ? "auto" : key === "color" ? "automatic" : "");
    const after = next[key] ?? (key === "shape" ? "auto" : key === "color" ? "automatic" : "");
    if (before !== after) {
      const label = (value: string | number) => key === "type" ? formatFeatureTypeLabel(String(value))
        : key === "strand" ? value === -1 ? "−" : value === 1 ? "+" : "·" : value;
      changes.push(`${key} ${label(before)} → ${label(after)}`);
    }
  }
  return changes.length ? `${previous.name}: ${changes.join(", ")}` : "";
}
