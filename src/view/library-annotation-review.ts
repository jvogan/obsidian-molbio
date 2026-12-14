import type { App, TFile } from "obsidian";
import type { Feature, Plasmid } from "../plasmid/types";
import { findLibraryAnnotationUpdates } from "../plasmid/library-annotation-updates";
import { previewLibraryAnnotationRepair, applyLibraryAnnotationRepair, type LibraryAnnotationRepairPreview } from "../plasmid/library-annotation-repair";
import { resolveFeatureForMutation } from "../plasmid/feature-mutation";
import { formatBpRange } from "../plasmid/format-range";
import { confirmDialog } from "./modal-utils";
import { logActivity } from "./activity-log";
import { notify } from "../util/notify";
import { getMolBioPlugin } from "../plugin-id";
import type { FeatureUndoStack } from "../undo-stack";
import { extractPlasmidBlockBody } from "../plasmid/feature-yaml";

function describe(feature: Feature): string {
  return `${feature.name} · ${feature.type} · ${formatBpRange(feature.start, feature.end)} · ${feature.strand === -1 ? "reverse" : "forward"}`;
}

/** One shared review action for Notebook Health, Checks and feature details. */
export async function reviewLibraryAnnotationRepair(
  app: App, file: TFile, feature: Feature, yamlIndex: number, undoStack?: FeatureUndoStack | null,
): Promise<LibraryAnnotationRepairPreview | null> {
  const source = await app.vault.read(file);
  const resolved = resolveFeatureForMutation(source, {
    fallbackYamlIndex: yamlIndex, expectedFeature: feature, expectedFeatureId: feature.id,
  });
  const preview = previewLibraryAnnotationRepair(source, resolved.yamlIndex);
  const accepted = await confirmDialog(app, {
    title: "Re-annotate from the current library",
    message: `Replace this annotation in ${file.path}? The DNA stays unchanged.`,
    confirmText: "Apply replacement",
    content: (el) => {
      el.createEl("p", { text: `Before: ${describe(preview.before)}` });
      el.createEl("p", { text: `After: ${describe(preview.replacement)}` });
      el.createEl("pre", { text: preview.replacement.notes ?? "" });
    },
  });
  if (!accepted) return null;
  await app.vault.process(file, (live) => applyLibraryAnnotationRepair(live, preview));
  const stack = undoStack ?? getMolBioPlugin<{ featureUndoStack?: FeatureUndoStack }>((app as any).plugins?.plugins)?.featureUndoStack;
  stack?.push(file.path, {
    description: "Re-annotate feature", annotationRepair: true,
    snapshot: preview.previousBody, expectedSnapshot: extractPlasmidBlockBody(preview.nextSource),
    timestamp: new Date().toISOString(),
  });
  await logActivity(app, file, "edit-feature", `Re-annotated ${describe(preview.before)} → ${describe(preview.replacement)}`, "user");
  return preview;
}

export function renderLibraryAnnotationReview(
  parent: HTMLElement,
  options: {
    app: App; file: TFile; plasmid: Plasmid; yamlIndex?: number;
    undoStack?: FeatureUndoStack | null;
    onApplied?: (preview: LibraryAnnotationRepairPreview) => void | Promise<void>;
  },
): void {
  for (const update of findLibraryAnnotationUpdates(options.plasmid)) {
    if (options.yamlIndex !== undefined && update.yamlIndex !== options.yamlIndex) continue;
    const row = parent.createDiv({ cls: "molbio-library-annotation-review", attr: { role: "group", "aria-label": "Annotation review" } });
    row.createEl("p", { text: update.message });
    const button = row.createEl("button", { text: "Re-annotate", cls: "molbio-action-btn", attr: { type: "button" } });
    button.addEventListener("click", () => {
      button.disabled = true;
      void reviewLibraryAnnotationRepair(options.app, options.file, options.plasmid.features[update.yamlIndex], update.yamlIndex, options.undoStack)
        .then(async (preview) => {
          if (!preview) return;
          row.remove();
          await options.onApplied?.(preview);
        })
        .catch((error) => notify.error("Re-annotate", error))
        .finally(() => { button.disabled = false; });
    });
  }
}
