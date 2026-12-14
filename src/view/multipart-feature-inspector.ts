import { Modal, type App } from "obsidian";
import type { Plasmid } from "../plasmid/types";
import { multipartFasta, translateMultipartFeature } from "../plasmid/multipart";
import { copyStandaloneExport } from "../standalone-export-privacy";
import { notify } from "../util/notify";

export function renderMultipartFeatureInspector(parent: HTMLElement, plasmid: Plasmid, id: string, context?: { app: App; sourcePaths?: readonly string[] }): void {
  const feature = plasmid.multipart?.features.find(f => f.id === id);
  if (!feature) return;
  parent.createEl("h2", { text: feature.name });
  parent.createEl("p", { text: `${feature.key} · ${feature.partStrands?.some(s => s !== feature.partStrands![0]) ? "Mixed" : (feature.strand * (feature.partStrands?.[0] ?? 1)) === -1 ? "Reverse" : "Forward"} strand · ${feature.parts.length} parts · ${feature.parts.reduce((n, [a, b]) => n + b - a + 1, 0)} bp · Read-only` });
  parent.createEl("p", { text: feature.parts.map(([a, b], i) => `${a}..${b} (${feature.strand * (feature.partStrands?.[i] ?? 1) === -1 ? "−" : "+"})`).join(", ") });
  if (plasmid.multipart?.status !== "active") {
    parent.createEl("p", { text: plasmid.multipart?.explanation ?? "Multipart annotations are inactive." }); return;
  }
  parent.createEl("p", { text: "Maps show individual parts; sequence residue tracks exclude multipart annotations. An edit outside the joined span shifts its parts; an edit inside the span drops the annotation to the original import, with a notice. Export the original or remove the multipart annotations before cloning." });
  const actions = parent.createDiv({ cls: "molbio-modal-actions" });
  const copy = actions.createEl("button", { text: "Copy DNA FASTA", attr: { type: "button" } });
  const copyText = (text: string) => {
    if (!context) { notify.warn("Reopen this feature in MolBio to check export privacy."); return; }
    void copyStandaloneExport(context.app, text, context.sourcePaths)
      .then(() => notify.copied("feature"))
      .catch(error => notify.error("Copy feature", error));
  };
  copy.addEventListener("click", () => copyText(multipartFasta(plasmid, feature)));
  const translation = translateMultipartFeature(plasmid, feature);
  if (translation.ok) {
    const protein = actions.createEl("button", { text: "Copy translation", attr: { type: "button" } });
    protein.addEventListener("click", () => copyText(translation.protein));
    parent.createEl("p", { text: translation.rules });
    parent.createEl("pre", { text: translation.protein });
  } else parent.createEl("p", { text: translation.message });
  const details = parent.createEl("details"); details.createEl("summary", { text: "GenBank qualifiers" });
  details.createEl("pre", { text: feature.qualifiers.map(([key, value, kind]) => kind === "flag" ? `/${key}` : `/${key}=${value}`).join("\n") });
}
export function openMultipartFeatureInspector(app: App, plasmid: Plasmid, id: string, sourcePath?: string): void {
  const modal = new Modal(app);
  modal.containerEl?.classList?.add("molbio-dialog-layer");
  const sourcePaths = sourcePath ? [sourcePath] : [];
  modal.onOpen = () => renderMultipartFeatureInspector(modal.contentEl, plasmid, id, { app, sourcePaths });
  modal.open();
}
