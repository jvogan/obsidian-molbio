import type { App } from "obsidian";
import { MolBioModal } from "./molbio-modal";
import { renderModalFooter } from "./modal-footer-actions";
import {
  calculateDsDna, calculateLigation, calculateDilution, calculateOligo, formatCalcValue,
  DSDNA_CONVENTION, OLIGO_CONVENTION, DILUTION_LABELS,
  type CalcResult, type ConcentrationUnit, type VolumeUnit, type LigationUnknown, type DilutionUnknown,
} from "../molecular-calculators";

export interface CalculatorLength { label: string; lengthBp: number }
const CONCENTRATIONS = ["M", "mM", "uM", "nM"];
const VOLUMES = ["L", "mL", "uL"];
let nextId = 0;
/** Display only: a person reads µL, µM and µg; the values the arithmetic takes stay uL, uM and ug. */
const micro = (text: string): string => text.replace(/\bu(?=[LMg]\b)/g, "µ");
/** Molecules in one picomole (Avogadro's number x 1e-12). */
const AVOGADRO_PER_PMOL = 6.02214076e11;

/** Small local tool: no vault writes, persisted state or external requests. */
export class CalculatorsModal extends MolBioModal {
  /** A small fixed form: no resize grip. */
  static FIXED_SIZE = true;
  private copyTimers = new Map<HTMLButtonElement, number>();

  constructor(app: App, private readonly lengths: CalculatorLength[] = []) {
    super(app, { title: "Calculators", size: "sm" });
  }

  onOpen(): void {
    super.onOpen();
    this.containerEl.addClass("molbio-modal-container--anchor-top");
    this.contentEl.empty();
    this.contentEl.addClass("molbio-calculators");
    const tabs = this.contentEl.createDiv({ cls: "molbio-calc-tabs", attr: { role: "tablist", "aria-label": "Calculator" } });
    const id = `molbio-calc-${++nextId}`;
    const names = ["DNA mass & moles", "Insert : vector", "Dilution", "Oligo stock"];
    const panels: HTMLElement[] = [];
    const buttons = names.map((name, index) => {
      const button = tabs.createEl("button", { text: name, cls: "molbio-calc-tab", attr: {
        type: "button", role: "tab", id: `${id}-tab-${index}`, "aria-controls": `${id}-panel-${index}`,
      } });
      const panel = this.contentEl.createDiv({ attr: { role: "tabpanel", id: `${id}-panel-${index}`, "aria-labelledby": button.id } });
      panels.push(panel);
      button.addEventListener("click", () => activate(index));
      button.addEventListener("keydown", event => {
        const next = event.key === "Home" ? 0 : event.key === "End" ? 3
          : event.key === "ArrowRight" ? (index + 1) % 4 : event.key === "ArrowLeft" ? (index + 3) % 4 : -1;
        if (next < 0) return;
        event.preventDefault(); activate(next); buttons[next].focus();
      });
      return button;
    });
    const activate = (index: number) => buttons.forEach((button, i) => {
      button.setAttribute("aria-selected", String(i === index));
      button.tabIndex = i === index ? 0 : -1;
      button.classList.toggle("is-active", i === index);
      panels[i].hidden = i !== index;
    });
    this.dna(panels[0]); this.ligation(panels[1]); this.dilution(panels[2]); this.oligo(panels[3]);
    activate(0);
    renderModalFooter(this.contentEl, this, {});
  }

  onClose(): void {
    for (const timer of this.copyTimers.values()) window.clearTimeout(timer);
    this.copyTimers.clear();
    super.onClose(); this.contentEl.empty();
  }

  /** `placeholder` is a unit or an example ("e.g. 500"), never a value that could pass for one typed. */
  private field(parent: HTMLElement, name: string, key: string, initial = "", wide = false, placeholder = ""): HTMLInputElement {
    const row = parent.createDiv({ cls: wide ? "molbio-calc-field molbio-calc-field--wide" : "molbio-calc-field" });
    const id = `molbio-calc-field-${++nextId}`;
    row.createEl("label", { text: name, attr: { for: id } });
    const input = row.createEl("input", { attr: { id, type: "number", step: "any", min: "0", "data-field": key } });
    if (placeholder) input.placeholder = placeholder;
    input.value = initial;
    return input;
  }

  /** The range a field takes, muted, directly under it. */
  private hint(input: HTMLInputElement, text: string): void {
    const hint = input.closest(".molbio-calc-field")!.createEl("p", { cls: "molbio-calc-field-hint", text, attr: { id: `${input.id}-hint` } });
    input.setAttribute("aria-describedby", hint.id);
  }

  private select(parent: HTMLElement, name: string, options: string[], initial: string, wide = false): HTMLSelectElement {
    const row = parent.createDiv({ cls: wide ? "molbio-calc-field molbio-calc-field--wide" : "molbio-calc-field" });
    const id = `molbio-calc-field-${++nextId}`;
    row.createEl("label", { text: name, attr: { for: id } });
    const select = row.createEl("select", { attr: { id } });
    options.forEach(option => select.createEl("option", { text: micro(option), attr: { value: option } }));
    select.value = initial;
    return select;
  }

  private quantity(parent: HTMLElement, name: string, key: string, unitLabel: string, options: string[], initial: string, placeholder = ""): [HTMLInputElement, HTMLSelectElement] {
    const input = this.field(parent, name, key, "", false, placeholder);
    const controls = input.parentElement!.createDiv({ cls: "molbio-calc-quantity" });
    controls.appendChild(input);
    const unit = this.select(controls, unitLabel, options, initial);
    unit.labels![0].addClass("molbio-sr-only");
    return [input, unit];
  }

  private useLength(input: HTMLInputElement): void {
    const sources = this.lengths.filter(source => Number.isInteger(source.lengthBp) && source.lengthBp > 0);
    if (!sources.length) return;
    // The presets sit on the row of the field they fill, which then takes the whole width.
    input.parentElement!.addClass("molbio-calc-field--wide");
    const row = input.parentElement!.createDiv({ cls: "molbio-calc-presets" });
    row.appendChild(input);
    for (const source of sources) {
      const button = row.createEl("button", { text: source.label, attr: { type: "button" } });
      button.addEventListener("click", () => {
        input.value = String(source.lengthBp);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.focus();
      });
    }
  }

  /** One result row: the label, then the value, in two columns. The hidden ": " keeps the row's text (what a screen reader reads) "Label: value". */
  private resultText(output: HTMLElement, label: string, value: string): void {
    output.createSpan({ cls: "molbio-calc-result-label", text: label });
    output.createSpan({ cls: "molbio-sr-only", text: ": " });
    output.createSpan({ cls: "molbio-calc-result-value", text: value });
  }

  /** The results card under the inputs: one row per value. It keeps the room of all its rows from the start, so nothing moves when an answer arrives; until then one muted line, no rows of dashes. A message goes on the line under the card. */
  private result(parent: HTMLElement, labels: () => string[]): (result: CalcResult<object>, rows: Array<[string, number, string]>, note?: string) => void {
    const output = parent.createDiv({ cls: "molbio-calc-output", attr: { "aria-live": "polite", "aria-atomic": "true" } });
    const box = output.createDiv({ cls: "molbio-calc-result" });
    const status = output.createEl("p", { cls: "molbio-modal-hint molbio-calc-result-status" });
    // An untouched form shows no error; the ranges sit under their fields. The first edit turns messages on.
    let touched = false;
    parent.addEventListener("input", () => { touched = true; }, { capture: true });
    parent.addEventListener("change", () => { touched = true; }, { capture: true });
    return (result, rows, note) => {
      box.empty();
      status.textContent = result.ok ? note ?? "" : touched ? micro(result.error) : "";
      const names = labels();
      // 34 px rows with a 1 px rule between them, 2 px padding and a 1 px border at each end.
      box.style.minHeight = `${35 * names.length + 5}px`;
      const answers = result.ok ? names.flatMap(label => rows.filter(([name]) => name === label)) : [];
      if (!answers.length) box.createEl("p", { cls: "molbio-calc-result-empty", text: "The result appears here as you type." });
      for (const [label, value, unit] of answers) {
        const formatted = `${formatCalcValue(value)} ${unit}`.trim();
        const text = `${label}: ${formatted}`;
        const row = box.createDiv({ cls: "molbio-calc-result-row" });
        this.resultText(row.createEl("output"), label, micro(formatted));
        const copy = row.createEl("button", { text: "Copy", attr: { type: "button", "aria-label": `Copy ${label.toLowerCase()}` } });
        copy.addEventListener("click", () => {
          const session = this.captureModalSession();
          void (async () => {
            try {
              await navigator.clipboard.writeText(text);
              if (this.isModalSessionCurrent(session) && copy.isConnected) {
                this.announce("Copied result.");
                copy.textContent = "Copied";
                window.clearTimeout(this.copyTimers.get(copy));
                this.copyTimers.set(copy, window.setTimeout(() => {
                  this.copyTimers.delete(copy);
                  if (this.isModalSessionCurrent(session)) copy.textContent = "Copy";
                }, 1500));
              }
            } catch {
              if (this.isModalSessionCurrent(session)) this.announce("Could not copy. Select the result and copy it.");
            }
          })();
        });
      }
    };
  }

  /** The solved-for field reads blank; it gets back what it held (a typed value or the default) when another field is solved for. */
  private solveFor(solve: HTMLSelectElement, fields: HTMLInputElement[]): void {
    const held: string[] = [];
    let current = solve.selectedIndex;
    solve.addEventListener("change", () => {
      const next = solve.selectedIndex;
      if (next === current) return;
      held[next] = fields[next].value;
      fields[current].value = held[current] ?? "";
      fields[next].value = "";
      current = next;
    });
  }

  private watch(form: HTMLElement, update: () => void): void {
    form.addEventListener("input", update); form.addEventListener("change", update); update();
  }

  private dna(panel: HTMLElement): void {
    const form = panel.createDiv({ cls: "molbio-calc-fields" });
    const bp = this.field(form, "DNA length (bp)", "lengthBp", "", true, "bp"); this.useLength(bp);
    this.hint(bp, "Whole number, 1 to 1,000,000,000 bp");
    const [amount, unit] = this.quantity(form, "DNA amount", "amount", "Amount unit", ["ng", "ug", "pmol", "nM"], "ng", "e.g. 500");
    const [volume, volumeUnit] = this.quantity(form, "Sample volume", "volume", "Volume unit", VOLUMES, "uL", "e.g. 50");
    panel.createEl("p", { text: DSDNA_CONVENTION, cls: "molbio-modal-hint" });
    const render = this.result(panel, () => ["Mass", "Moles", "Molecules", "Concentration"]);
    this.watch(form, () => {
      // A blank volume only costs the concentration; an amount in nM needs it for mass and moles too.
      const blank = Number.isNaN(volume.valueAsNumber) && unit.value !== "nM";
      const result = calculateDsDna({ lengthBp: bp.valueAsNumber, amount: amount.valueAsNumber,
        amountUnit: unit.value as "ng" | "ug" | "pmol" | "nM",
        volume: blank ? undefined : { value: volume.valueAsNumber, unit: volumeUnit.value as VolumeUnit } });
      const v = result.ok ? result.value : null;
      const rows: Array<[string, number, string]> = v ? [["Mass", v.massNg, "ng"], ["Moles", v.amountPmol, "pmol"], ["Molecules", v.amountPmol * AVOGADRO_PER_PMOL, ""]] : [];
      if (v && v.concentrationNm !== undefined) rows.push(["Concentration", v.concentrationNm, "nM"]);
      render(result, rows, v && v.concentrationNm === undefined ? "Concentration needs a sample volume." : undefined);
    });
  }

  private ligation(panel: HTMLElement): void {
    const form = panel.createDiv({ cls: "molbio-calc-fields" });
    const solve = this.select(form, "Calculate", ["Insert mass", "Vector mass", "Molar ratio"], "Insert mass");
    const ratio = this.field(form, "Molar ratio (insert : vector)", "ratio", "3");
    const insertBp = this.field(form, "Insert length (bp)", "insertBp", "", false, "bp"); this.useLength(insertBp);
    const vectorBp = this.field(form, "Vector length (bp)", "vectorBp", "", false, "bp"); this.useLength(vectorBp);
    const insertNg = this.field(form, "Insert mass (ng)", "insertNg", "", false, "ng");
    const vectorNg = this.field(form, "Vector mass (ng)", "vectorNg", "", false, "ng");
    panel.createEl("p", { text: "Insert ng = ratio × vector ng × insert bp / vector bp.", cls: "molbio-modal-hint" });
    const render = this.result(panel, () => [solve.value]);
    const keys: LigationUnknown[] = ["insertNg", "vectorNg", "ratio"];
    const fields = [insertNg, vectorNg, ratio];
    this.solveFor(solve, fields);
    this.watch(form, () => {
      fields.forEach((field, i) => { field.disabled = i === solve.selectedIndex; });
      const result = calculateLigation({ solveFor: keys[solve.selectedIndex], insertBp: insertBp.valueAsNumber, vectorBp: vectorBp.valueAsNumber,
        insertNg: insertNg.valueAsNumber, vectorNg: vectorNg.valueAsNumber, ratio: ratio.valueAsNumber });
      render(result, result.ok ? [[solve.value, result.value[keys[solve.selectedIndex]], solve.selectedIndex === 2 ? ": 1" : "ng"]] : []);
    });
  }

  private dilution(panel: HTMLElement): void {
    const form = panel.createDiv({ cls: "molbio-calc-fields" });
    const keys: DilutionUnknown[] = ["c1", "v1", "c2", "v2"];
    const labels = keys.map(key => DILUTION_LABELS[key]);
    const solve = this.select(form, "Calculate", labels, labels[1], true);
    const quantities = labels.map((label, i) => this.quantity(form, label, keys[i], `${keys[i].toUpperCase()} unit`, i % 2 ? VOLUMES : CONCENTRATIONS, i % 2 ? "uL" : "uM"));
    panel.createEl("p", { text: "C1 × V1 = C2 × V2. V1 is stock volume; V2 is total final volume.", cls: "molbio-modal-hint" });
    const render = this.result(panel, () => [solve.value, "Add diluent"]);
    const fields = quantities.map(([input]) => input);
    const units = quantities.map(([, unit]) => unit);
    this.solveFor(solve, fields);
    this.watch(form, () => {
      fields.forEach((field, i) => { field.disabled = i === solve.selectedIndex; });
      const c = (i: number) => ({ value: fields[i].valueAsNumber, unit: units[i].value as ConcentrationUnit });
      const v = (i: number) => ({ value: fields[i].valueAsNumber, unit: units[i].value as VolumeUnit });
      const result = calculateDilution({ solveFor: keys[solve.selectedIndex], c1: c(0), v1: v(1), c2: c(2), v2: v(3) });
      render(result, result.ok ? [[solve.value, result.value[keys[solve.selectedIndex]], units[solve.selectedIndex].value],
        ["Add diluent", result.value.diluent.value, result.value.diluent.unit]] : []);
    });
  }

  private oligo(panel: HTMLElement): void {
    const form = panel.createDiv({ cls: "molbio-calc-fields" });
    const mode = this.select(form, "Oligo input", ["Sequence", "Base counts"], "Sequence", true);
    // The sequence and the base counts share one place of one size, so switching moves nothing below.
    const sequenceLabel = form.createEl("label", { cls: "molbio-calc-field molbio-calc-source", text: "DNA sequence (A, C, G, T)" });
    const sequence = sequenceLabel.createEl("textarea", { attr: { rows: "2", "data-field": "sequence", spellcheck: "false" } });
    const counts = form.createDiv({ cls: "molbio-calc-fields molbio-calc-source" });
    const nt = this.field(counts, "Oligo length (nt)", "lengthNt", "", true, "nt"); this.useLength(nt);
    const bases = ["a", "c", "g", "t"] as const;
    const inputs = bases.map(base => this.field(counts, `${base.toUpperCase()} count`, base));
    const [amount, unit] = this.quantity(form, "Oligo amount", "amount", "Amount unit", ["nmol", "ug"], "nmol");
    const [stock, stockUnit] = this.quantity(form, "Stock concentration", "stock", "Concentration unit", CONCENTRATIONS, "uM");
    panel.createEl("p", { text: OLIGO_CONVENTION, cls: "molbio-modal-hint" });
    const render = this.result(panel, () => ["Moles", "Mass", "Add solvent to dry oligo"]);
    this.watch(form, () => {
      const useCounts = mode.value === "Base counts";
      counts.hidden = !useCounts; sequenceLabel.hidden = useCounts;
      const result = calculateOligo({ ...(useCounts
        ? { lengthNt: nt.valueAsNumber, composition: { a: inputs[0].valueAsNumber, c: inputs[1].valueAsNumber, g: inputs[2].valueAsNumber, t: inputs[3].valueAsNumber } }
        : { sequence: sequence.value }), amount: amount.valueAsNumber, amountUnit: unit.value as "nmol" | "ug",
        stock: { value: stock.valueAsNumber, unit: stockUnit.value as ConcentrationUnit } });
      const v = result.ok ? result.value : null;
      render(result, v ? [["Moles", v.amountNmol, "nmol"], ["Mass", v.massUg, "ug"], ["Add solvent to dry oligo", v.stockVolumeUl, "uL"]] : []);
    });
  }
}
