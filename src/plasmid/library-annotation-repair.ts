/** Exact before/after annotation preview, committed against the reviewed note. */
import type { Feature } from "./types";
import { createMolBioId } from "./identity";
import { BUILT_IN_FEATURES } from "./feature-library";
import { replacementForLibraryAnnotation } from "./library-annotation-updates";
import { extractPlasmidBlockBody, serializeFeatureLine } from "./feature-yaml";
import { parsePlasmidBlock } from "./parse";
import { replaceFeatureLineForMutation } from "./feature-mutation";
import { computeVaultRevision, type VaultRevision } from "../vault-revision";

export interface LibraryAnnotationRepairPreview {
  revision: VaultRevision;
  before: Feature;
  replacement: Feature;
  previousBody: string;
  nextSource: string;
}

export function previewLibraryAnnotationRepair(source: string, yamlIndex: number): LibraryAnnotationRepairPreview {
  const body = extractPlasmidBlockBody(source);
  const parsed = parsePlasmidBlock(body);
  if (!parsed.ok) throw new Error("The plasmid could not be parsed; repair the note before re-annotating.");
  const before = parsed.plasmid.features[yamlIndex];
  const replacement = replacementForLibraryAnnotation(parsed.plasmid, yamlIndex, BUILT_IN_FEATURES);
  replacement.id ??= createMolBioId("mbf");
  const nextSource = replaceFeatureLineForMutation(source, {
    fallbackYamlIndex: yamlIndex, expectedFeature: before, expectedFeatureId: before.id,
    newLine: serializeFeatureLine(replacement),
  });
  return Object.freeze({ revision: computeVaultRevision(source), before: Object.freeze(before), replacement: Object.freeze(replacement), previousBody: body, nextSource });
}

/** Call inside vault.process: an unrelated note edit also invalidates review. */
export function applyLibraryAnnotationRepair(source: string, preview: LibraryAnnotationRepairPreview): string {
  if (computeVaultRevision(source) !== preview.revision) {
    throw new Error("This note changed after preview; re-annotate again to review the current replacement.");
  }
  return preview.nextSource;
}
