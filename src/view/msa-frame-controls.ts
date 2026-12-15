import { buildMsaFrameChipStrip, type MsaTranslationFrame } from "./msa-translation-overlay";
import type { MsaCoordinateGrid, MsaCoordinateGridOptions, MsaDisplayRange } from "./molecular-workbench-msa";

export function msaFrameControls(
  el: HTMLElement,
  result: { aligned: readonly { name: string }[] },
  grid: () => MsaCoordinateGrid | null,
  disclosure: (prepare: () => void) => { panel: HTMLElement; open(): void; close(): void },
  display: HTMLElement, report: string, block: number,
): Pick<MsaCoordinateGridOptions, "onShowTranslation" | "onSelectionChange" | "annotationControls"> {
  const { panel, open, close } = disclosure(() => {
    if (frame !== "off") return;
    const active = grid()?.rowSelection();
    if (!active) { resetRange(); return; }
    row.value = String(active.row);
    range = active.range;
    update();
  });
  panel.classList.add("molbio-msa-tab-translation-controls");
  let frame: MsaTranslationFrame = "off";
  let range: MsaDisplayRange | undefined;
  const label = panel.createEl("label", { cls: "molbio-msa-color-mode-label" });
  label.createSpan({ text: "Row" });
  const row = label.createEl("select", {
    cls: "molbio-msa-color-mode-select",
    attr: { "aria-label": "Sequence to translate" },
  });
  row.createEl("option", { attr: { value: "-1" }, text: "Consensus" });
  result.aligned.forEach((item, idx) => row.createEl("option", { attr: { value: String(idx) }, text: item.name }));
  const strip = buildMsaFrameChipStrip(el.ownerDocument, frame, next => {
    frame = next;
    update();
  });
  strip.querySelector(".molbio-msa-translation-frame-label")?.setText("Frame");
  panel.appendChild(strip);
  const scope = panel.createDiv({ cls: "molbio-msa-tab-scope" });
  const caption = scope.createSpan();
  caption.dataset.passiveHint = "The frame stays relative to the whole row. Only complete codons within the selection are shown.";
  const whole = scope.createEl("button", { text: "Show full row", attr: { type: "button" } });
  const update = () => {
    grid()?.setTranslation(frame, Number(row.value), range);
    whole.hidden = !range;
    caption.textContent = range
      ? `Columns ${range.start + 1}–${range.end + 1}`
      : "Whole row";
  };
  const resetRange = () => { range = undefined; update(); };
  row.addEventListener("change", update);
  // A fresh gesture owns the range, even when the controls are collapsed.
  // Keep a whole-row display until a row is explicitly selected again.
  const onSelectionChange: NonNullable<MsaCoordinateGridOptions["onSelectionChange"]> = (index, selection) => {
    if (!selection || index === null) {
      if (!range) return;
      range = undefined;
      if (frame !== "off") strip.querySelector<HTMLButtonElement>('[data-frame="off"]')?.click();
      else update();
      return;
    }
    if (frame === "off" && panel.hidden) return;
    row.value = String(index);
    range = selection;
    update();
  };
  whole.addEventListener("click", () => {
    resetRange();
    row.focus({ preventScroll: true });
  });
  const onShowTranslation: NonNullable<MsaCoordinateGridOptions["onShowTranslation"]> = (index, selection) => {
    if (frame !== "off" && Number(row.value) === index && range?.start === selection.start && range.end === selection.end) {
      strip.querySelector<HTMLButtonElement>('[data-frame="off"]')?.click();
      if (!panel.hidden) close();
      grid()?.viewport.focus({ preventScroll: true });
      return;
    }
    range = selection;
    row.value = String(index);
    open();
    if (frame === "off") strip.querySelector<HTMLButtonElement>('[data-frame="1"]')?.click();
    else update();
    panel.scrollIntoView?.({ block: "nearest" });
  };
  update();
  return {
    onSelectionChange, onShowTranslation,
    annotationControls: {
      display, scope, report, block,
      finishPin() {
        strip.querySelector<HTMLButtonElement>('[data-frame="off"]')?.click();
        grid()?.viewport.focus({ preventScroll: true });
      },
    },
  };
}
