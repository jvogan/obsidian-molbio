import { viewAction } from "./view-action";
import type { App } from "obsidian";
import { colorVarForType, normalizeFeatureColor } from "../plasmid/colors";
import type { MsaSequenceInput } from "../plasmid/msa-input-preparation";
import { sourceRangeForMsaColumns, type MsaRowFeature, type MsaRowFrame } from "../plasmid/msa-row-annotations";
import { notify } from "../util/notify";
import { MsaAnnotationSource } from "./msa-annotation-source";
import { localMsaTranslations } from "./msa-local-translations";
import type { TranslatedCodon } from "./sanger-msa/sanger-msa-document";

interface PinnedLane {
  row: number;
  frame: MsaRowFrame;
  codons: TranslatedCodon[];
  description: string;
  remove(): void | Promise<void>;
}

interface RowSpan { row: number; start: number; end: number }

export interface MsaAnnotationControls {
  display: HTMLElement;
  scope: HTMLElement;
  report: string;
  block: number;
  finishPin(): void;
}

/** Live source tracks belong to their row. Only the preview follows the selection. */
export function createMsaAnnotationTracks(
  app: App, controls: MsaAnnotationControls, rows: readonly MsaSequenceInput[], consensus: string,
  revisions: unknown, actions: HTMLElement, redraw: () => void, select: (range: RowSpan) => void,
) {
  const toggle = (label: string, cls: string) => {
    const control = controls.display.createEl("label", { cls: "molbio-msa-dots-toggle" });
    const checkbox = control.createEl("input", { cls, attr: { type: "checkbox" } });
    checkbox.checked = true;
    control.createSpan({ text: label });
    checkbox.addEventListener("change", redraw);
    return checkbox;
  };
  const features = toggle("Features", "molbio-msa-show-features");
  const translations = toggle("Pinned translations", "molbio-msa-show-pins");
  const source = new MsaAnnotationSource(app, rows, revisions, redraw);
  const local = localMsaTranslations(app, controls.report, controls.block, rows, consensus, redraw);
  const add = actions.createEl("button", {
    cls: "molbio-msa-tab-button molbio-msa-add-feature", text: "Add feature", attr: { type: "button" },
  });
  const pin = controls.scope.createEl("button", {
    cls: "molbio-msa-pin-translation", text: "Pin translation", attr: { type: "button" },
  });
  let selection: RowSpan | null = null;
  let preview: (RowSpan & { frames: MsaRowFrame[] }) | null = null;
  let disposed = false;
  add.addEventListener("click", () => {
    if (!selection || add.disabled) return;
    const { row, start, end } = selection;
    add.disabled = true;
    void source.addFeature(row, start, end, () => {
      if (features.checked) return;
      features.checked = true;
      redraw();
    }).catch(error => notify.error("Add feature", error)).finally(() => { add.disabled = false; });
  });
  let saving = false;
  pin.addEventListener("click", viewAction("Pin annotation", async () => {
    const target = preview;
    if (saving || !target?.frames.length) return;
    const { row, start, end, frames } = target;
    const reviewed = source.binding(row);
    saving = pin.disabled = true;
    try {
      await source.ready;
      if (disposed) return;
      const binding = source.binding(row);
      if (reviewed && binding?.source !== reviewed.source) {
        throw new Error("The alignment source changed. Review the source note and selection again.");
      }
      if (binding) await source.pin(row, start, end, frames);
      else local.add(frames.map(frame => ({ row, start, end, frame })));
      if (disposed) return;
      translations.checked = true;
      // A newer preview may have replaced the one whose save just finished.
      if (preview === target) controls.finishPin();
      else redraw();
      notify.ok(binding ? "Pinned to " + binding.path : "Pinned to this alignment on this device");
    } catch (error) {
      notify.error("Pin translation", error);
    } finally {
      saving = false;
      pin.disabled = !preview?.frames.length;
    }
  }));
  const featureRows: HTMLElement[] = [];
  const clearFeatures = () => {
    for (const el of featureRows.splice(0)) el.remove();
  };

  return {
    add,
    binding: (row: number) => source.binding(row),
    setSelection(span: RowSpan | null) {
      selection = span;
      const binding = span && source.binding(span.row);
      add.hidden = !binding || !span;
      if (!binding || !span) return;
      const range = sourceRangeForMsaColumns(binding, span.start, span.end);
      add.disabled = !range;
      add.title = range ? "Add feature to " + binding.path + " at " + range.start + "–" + range.end
        : "Select at least one base in this row";
    },
    setPreview(span: RowSpan, frames: MsaRowFrame[]) {
      if (preview?.row !== span.row || preview.start !== span.start || preview.end !== span.end ||
          preview.frames.join() !== frames.join()) preview = { ...span, frames };
      pin.hidden = frames.length === 0;
      pin.disabled = saving || pin.hidden;
      const binding = source.binding(span.row);
      pin.textContent = frames.length > 1 ? "Pin " + frames.length + " frames" : "Pin translation";
      pin.title = binding ? "Pin to " + binding.path + " and show in Workbench" : "Keep in this alignment on this device";
    },
    pinnedLanes(): PinnedLane[] {
      const lanes: PinnedLane[] = [];
      if (!translations.checked) return lanes;
      for (const { pin, frame, codons } of local.entries()) {
        if (codons.length) lanes.push({ row: pin.row, frame, codons, description: "Columns " + pin.start + "–" + pin.end,
          remove: () => local.remove(pin) });
      }
      rows.forEach((_, row) => {
        const binding = source.binding(row);
        if (!binding) return;
        for (const { pin, frame, codons } of source.annotations(row).translations) {
          lanes.push({ row, frame, codons, description: binding.path + " · " + pin.start + "–" + pin.end,
            remove: () => source.unpin(row, pin) });
        }
      });
      return lanes;
    },
    rebuildFeatures(rowAligned: number[], railRows: HTMLElement[], lines: HTMLElement[]) {
      clearFeatures();
      if (!features.checked) return;
      rowAligned.forEach((row, index) => {
        if (row < 0) return;
        const items = source.annotations(row).features;
        if (!items.length) return;
        // Greedy interval partitioning keeps non-overlapping bars on the same track.
        const tracks: MsaRowFeature[][] = [];
        for (const item of [...items].sort((a, b) => a.start - b.start || b.end - a.end)) {
          const track = tracks.find(list => list[list.length - 1].end < item.start);
          if (track) track.push(item);
          else tracks.push([item]);
        }
        let previousRail = railRows[index], previousLine = lines[index];
        tracks.forEach((track, level) => {
          const doc = previousRail.ownerDocument;
          const rail = doc.createElement("div");
          rail.className = "molbio-msa-tab-rail-row is-ruler is-feature";
          rail.textContent = level === 0 ? "Features" : "";
          const line = doc.createElement("div");
          line.className = "molbio-msa-tab-line is-ruler is-feature";
          line.setAttribute("role", "group");
          line.setAttribute("aria-labelledby", railRows[index].id);
          for (const { start, end, strand, feature } of track) {
            const label = feature.name + " · " + feature.type + " · " + feature.start + "–" + feature.end;
            const bar = line.createEl("button", { cls: "molbio-msa-feature", attr: { type: "button", title: label } });
            bar.style.left = "calc(" + (start - 1) + " * var(--molbio-msa-tab-cell))";
            bar.style.width = "calc(" + (end - start + 1) + " * var(--molbio-msa-tab-cell))";
            bar.style.setProperty("--msa-feature-color", normalizeFeatureColor(feature.color) ??
              "var(" + colorVarForType(feature.type) + ")");
            bar.dataset.strand = String(strand);
            bar.createSpan({ text: feature.name });
            bar.addEventListener("click", () => select({ row, start, end }));
          }
          previousRail.after(rail);
          previousLine.after(line);
          previousRail = rail;
          previousLine = line;
          featureRows.push(rail, line);
        });
      });
    },
    dispose() {
      disposed = true;
      local.dispose();
      source.dispose();
      clearFeatures();
    },
  };
}
