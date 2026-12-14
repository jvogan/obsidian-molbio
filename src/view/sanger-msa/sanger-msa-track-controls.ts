import type { SangerTemplateFeature } from "../../plasmid/sanger-msa";

/**
 * Session-only visibility for the Sanger review canvas. These controls do not
 * alter sequence, trace, or annotation data; they only change which review
 * layers are painted.
 */
export interface SangerMsaTrackVisibility {
  showFeatures: boolean;
  showDnaRows: boolean;
  showSequenceAxis: boolean;
  showAlignmentAxis: boolean;
  showPrimers: boolean;
}

/** Canonical and legacy spellings seen in GenBank/plasmid feature imports. */
export function isPrimerTemplateFeature(feature: Pick<SangerTemplateFeature, "kind">): boolean {
  const kind = feature.kind.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return kind === "primer" || kind === "primer_bind" || kind === "primer_binding";
}

export function partitionSangerTemplateFeatures(
  features: readonly SangerTemplateFeature[],
): { annotations: SangerTemplateFeature[]; primers: SangerTemplateFeature[] } {
  const annotations: SangerTemplateFeature[] = [];
  const primers: SangerTemplateFeature[] = [];
  for (const feature of features) {
    (isPrimerTemplateFeature(feature) ? primers : annotations).push(feature);
  }
  return { annotations, primers };
}

/**
 * Keep the visibility contract on the root so DOM and Canvas lanes follow one
 * CSS-controlled source of truth after an in-place read rebuild.
 */
export function applySangerMsaTrackVisibility(
  root: HTMLElement,
  visibility: SangerMsaTrackVisibility,
): void {
  root.dataset.showAnnotations = String(visibility.showFeatures);
  root.dataset.showDnaRows = String(visibility.showDnaRows);
  root.dataset.showSequenceAxis = String(visibility.showSequenceAxis);
  root.dataset.showAlignmentAxis = String(visibility.showAlignmentAxis);
  root.dataset.showPrimers = String(visibility.showPrimers);
}
