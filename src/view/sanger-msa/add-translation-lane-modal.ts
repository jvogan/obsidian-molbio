/**
 * add-translation-lane-modal.ts
 *
 * Modal dialog that opens after the user click-drags a region on a source row
 * in the Sanger MSA viewer. Collects:
 *   - Source (selectable, defaults to the row that was clicked)
 *   - Range start/end bp (editable number inputs)
 *   - Frame (+1 / +2 / +3 / -1 / -2 / -3 dropdown, default 1)
 *   - Label (optional text input; autofills "Translation <source> <start>–<end>")
 *
 * On Add: builds a fresh CustomTranslationLane (with a stable id) and hands
 * it back to the caller via `onAdd`. The caller is responsible for:
 *   1. Splicing the lane into `doc.options.customTranslations`
 *   2. Triggering a viewer rebuild (`__rebuildCustomTranslations`)
 *   3. Persisting to the codeblock YAML (`__persistCustomTranslations`)
 *
 * Why a separate file: keeps the modal isolated from the large index.ts
 * and lets us unit-test the validation logic without bundling the renderer.
 */

import { App } from "obsidian";
import { MolBioModal } from "../molbio-modal";
import type { CustomTranslationLane } from "../../plasmid/sanger-msa";
type CustomTranslationFrame = NonNullable<CustomTranslationLane["frame"]>;

/** Source description passed in by the caller — already resolved + display-ready. */
export interface AddTranslationLaneSource {
  /** Where the bases come from. */
  sourceKind: "template" | "consensus" | "read";
  /** Index into `doc.reads`, only when `sourceKind === "read"`. */
  sourceIndex?: number;
  sourceReadId?: string;
  /** Human-readable source name shown in the Source selector
   *  (e.g. "Template (pUC19)", "Consensus", "Read 3: clone-4-forward"). */
  displayName: string;
}

export interface AddTranslationLaneModalOptions {
  app: App;
  /** Source pre-filled from the row the user dragged on. */
  source: AddTranslationLaneSource;
  sources?: AddTranslationLaneSource[];
  /** Initial start bp (1-based, inclusive). */
  defaultStartBp: number;
  /** Initial end bp (1-based, inclusive). */
  defaultEndBp: number;
  /** Inclusive maximum bp the user is allowed to enter (= template length). */
  maxBp: number;
  /** Initial frame, default 1. */
  defaultFrame?: CustomTranslationFrame;
  /** Existing lane ids — used to avoid id collisions when generating a fresh id. */
  existingLaneIds: ReadonlySet<string>;
  /** Called when the user clicks Add and validation passes. */
  onAdd: (lane: CustomTranslationLane) => void;
  /** Called whenever the modal closes, including Cancel and Escape. */
  onDismiss?: () => void;
}

/**
 * Pure helper exported for tests: build a default label of the form
 *   "Translation <displayName> <start>–<end>"
 */
export function buildDefaultLabel(
  source: AddTranslationLaneSource,
  startBp: number,
  endBp: number,
): string {
  return `Translation ${source.displayName} ${startBp}–${endBp}`;
}

/**
 * Pure helper exported for tests: generate a fresh lane id that doesn't
 * collide with any existing lane in `existingIds`. Format mirrors the
 * auto-id format used by `parseCustomTranslationsField`:
 *   `<sourceKind>-<sourceIndex|0>-<start>-<end>-<frame>` with a numeric
 * suffix appended only on collision.
 */
export function generateLaneId(
  source: AddTranslationLaneSource,
  startBp: number,
  endBp: number,
  frame: CustomTranslationFrame,
  existingIds: ReadonlySet<string>,
): string {
  const srcIdx = source.sourceReadId ? "id-" + encodeURIComponent(source.sourceReadId) : source.sourceIndex ?? 0;
  const base = `${source.sourceKind}-${srcIdx}-${startBp}-${endBp}-${frame}`;
  if (!existingIds.has(base)) return base;
  // Collision — append `-2`, `-3`, ...  until a fresh id is found.
  for (let n = 2; n < 1000; n++) {
    const candidate = `${base}-${n}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  // Astronomically unlikely fallback — use a random suffix.
  return `${base}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Pure helper exported for tests: validate start/end/frame inputs and return
 * either a normalized lane payload (without `id` — that's the caller's job)
 * or an error message keyed to which field is at fault.
 */
export function validateLaneInputs(opts: {
  startBp: string;
  endBp: string;
  frame: string;
  maxBp: number;
}): { ok: true; startBp: number; endBp: number; frame: CustomTranslationFrame }
  | { ok: false; error: string; field: "startBp" | "endBp" | "frame" } {
  const start = Number(opts.startBp);
  const end   = Number(opts.endBp);
  const frameN = Number(opts.frame);
  if (!Number.isInteger(start) || start < 1 || start > opts.maxBp) {
    return { ok: false, error: `Start must be an integer in [1..${opts.maxBp}].`, field: "startBp" };
  }
  if (!Number.isInteger(end) || end < 1 || end > opts.maxBp) {
    return { ok: false, error: `End must be an integer in [1..${opts.maxBp}].`, field: "endBp" };
  }
  if (end < start) {
    return { ok: false, error: "End must be ≥ start.", field: "endBp" };
  }
  if (![1, 2, 3, -1, -2, -3].includes(frameN)) {
    return { ok: false, error: "Choose frame +1, +2, +3, -1, -2, or -3.", field: "frame" };
  }
  return { ok: true, startBp: start, endBp: end, frame: frameN as CustomTranslationFrame };
}

let laneFormId = 0;

export class AddTranslationLaneModal extends MolBioModal {
  private readonly sources: AddTranslationLaneSource[];
  private source: AddTranslationLaneSource;
  private readonly maxBp: number;
  private readonly existingIds: ReadonlySet<string>;
  private readonly onAdd: (lane: CustomTranslationLane) => void;
  private readonly onDismiss?: () => void;

  private startBp: string;
  private endBp: string;
  private frame: string;
  private label: string;
  private labelTouched = false;

  private startInput: HTMLInputElement | null = null;
  private endInput:   HTMLInputElement | null = null;
  private frameSelect: HTMLSelectElement | null = null;
  private labelInput: HTMLInputElement | null = null;
  private statusEl: HTMLElement | null = null;
  private addBtn: HTMLButtonElement | null = null;

  constructor(opts: AddTranslationLaneModalOptions) {
    super(opts.app, { title: "Add translation lane" });
    this.source       = opts.source;
    this.sources = opts.sources ?? [opts.source];
    this.maxBp        = opts.maxBp;
    this.existingIds  = opts.existingLaneIds;
    this.onAdd        = opts.onAdd;
    this.onDismiss    = opts.onDismiss;
    this.startBp      = String(opts.defaultStartBp);
    this.endBp        = String(opts.defaultEndBp);
    this.frame        = String(opts.defaultFrame ?? 1);
    this.label        = buildDefaultLabel(opts.source, opts.defaultStartBp, opts.defaultEndBp);
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-smsa-add-translation-modal");

    const prefix = `molbio-smsa-lane-${++laneFormId}`;
    const sourceRow = contentEl.createDiv({ cls: "molbio-smsa-add-translation-row" });
    sourceRow.createEl("label", { text: "Source", cls: "molbio-smsa-add-translation-label", attr: { for: prefix + "-source" } });
    const sourceField = sourceRow.createEl("select", { cls: "molbio-smsa-add-translation-source", attr: { id: prefix + "-source" } });
    this.sources.forEach((source, i) => {
      const option = sourceField.createEl("option", { text: source.displayName, attr: { value: String(i) } });
      option.selected = source.sourceKind === this.source.sourceKind
        && (this.source.sourceReadId ? source.sourceReadId === this.source.sourceReadId : source.sourceIndex === this.source.sourceIndex);
    });
    sourceField.onchange = () => {
      this.source = this.sources[Number(sourceField.value)];
      syncLabelFromRange();
    };

    // Range row — start + end side-by-side
    const rangeRow = contentEl.createDiv({ cls: "molbio-smsa-add-translation-row molbio-smsa-add-translation-range" });
    rangeRow.createEl("label", { text: "Range (bp)", cls: "molbio-smsa-add-translation-label", attr: { for: prefix + "-start" } });
    const rangeWrap = rangeRow.createDiv({ cls: "molbio-smsa-add-translation-range-wrap" });
    this.startInput = rangeWrap.createEl("input", {
      cls: "molbio-smsa-add-translation-input is-start",
      attr: {
        type: "number",
        min: "1",
        max: String(this.maxBp),
        step: "1",
        value: this.startBp,
        id: prefix + "-start",
        "aria-label": "Start base position",
      },
    });
    rangeWrap.createEl("label", { text: "to", attr: { for: prefix + "-end" } });
    this.endInput = rangeWrap.createEl("input", {
      cls: "molbio-smsa-add-translation-input is-end",
      attr: {
        type: "number",
        min: "1",
        max: String(this.maxBp),
        step: "1",
        value: this.endBp,
        id: prefix + "-end",
        "aria-label": "End base position",
      },
    });

    // Frame dropdown
    const frameRow = contentEl.createDiv({ cls: "molbio-smsa-add-translation-row" });
    frameRow.createEl("label", { text: "Frame", cls: "molbio-smsa-add-translation-label", attr: { for: prefix + "-frame" } });
    this.frameSelect = frameRow.createEl("select", {
      cls: "molbio-smsa-add-translation-select",
      attr: { id: prefix + "-frame", "aria-label": "Reading frame" },
    });
    for (const f of ["1", "2", "3", "-1", "-2", "-3"] as const) {
      const opt = this.frameSelect.createEl("option", { text: Number(f) > 0 ? `+${f}` : f, attr: { value: f } });
      if (f === this.frame) opt.selected = true;
    }

    // Label (optional)
    const labelRow = contentEl.createDiv({ cls: "molbio-smsa-add-translation-row" });
    labelRow.createEl("label", { text: "Label (optional)", cls: "molbio-smsa-add-translation-label", attr: { for: prefix + "-label" } });
    this.labelInput = labelRow.createEl("input", {
      cls: "molbio-smsa-add-translation-input is-label",
      attr: {
        type: "text",
        value: this.label,
        placeholder: this.label,
        id: prefix + "-label",
        "aria-label": "Lane label",
      },
    });

    // Sync state → autofill label from start/end/source unless user has edited
    const syncLabelFromRange = () => {
      if (this.labelTouched) return;
      if (!this.labelInput) return;
      const s = Number(this.startInput?.value);
      const e = Number(this.endInput?.value);
      if (Number.isFinite(s) && Number.isFinite(e)) {
        this.label = buildDefaultLabel(this.source, s, e);
        this.labelInput.value = this.label;
      }
    };

    this.startInput.addEventListener("input", () => {
      this.startBp = this.startInput!.value;
      syncLabelFromRange();
    });
    this.endInput.addEventListener("input", () => {
      this.endBp = this.endInput!.value;
      syncLabelFromRange();
    });
    this.frameSelect.addEventListener("change", () => {
      this.frame = this.frameSelect!.value;
    });
    this.labelInput.addEventListener("input", () => {
      this.labelTouched = true;
      this.label = this.labelInput!.value;
    });

    // Status row (validation errors land here)
    this.statusEl = contentEl.createDiv({ cls: "molbio-smsa-add-translation-status", attr: { role: "alert" } });
    const clearError = (): void => { this.statusEl!.textContent = ""; this.statusEl!.classList.remove("is-error"); };
    contentEl.addEventListener("input", clearError);
    contentEl.addEventListener("change", clearError);

    // Footer — Cancel + Add
    const footer = contentEl.createDiv({ cls: "molbio-smsa-add-translation-footer" });
    const cancelBtn = footer.createEl("button", {
      text: "Cancel",
      cls: "molbio-smsa-add-translation-cancel",
      attr: { type: "button" },
    });
    cancelBtn.addEventListener("click", () => this.close());
    this.addBtn = footer.createEl("button", {
      text: "Add",
      cls: "molbio-smsa-add-translation-add mod-cta",
      attr: { type: "button" },
    });
    this.addBtn.addEventListener("click", () => this.handleAdd());

    // Keyboard: Cmd/Ctrl+Enter to submit, Esc to close (Esc is built-in)
    this.scope.register(["Mod"], "Enter", () => {
      this.handleAdd();
      return false;
    });
    const submitOnEnter = (ev: KeyboardEvent) => {
      if (ev.key !== "Enter" || ev.metaKey || ev.ctrlKey || ev.altKey || ev.shiftKey || ev.isComposing) return;
      const target = ev.target as HTMLElement | null;
      if (!(target instanceof HTMLInputElement)) return;
      ev.preventDefault();
      ev.stopPropagation();
      this.handleAdd();
    };
    contentEl.addEventListener("keydown", submitOnEnter);

    // Focus the start field for keyboard-first users
    setTimeout(() => this.startInput?.focus(), 30);
  }

  onClose(): void {
    this.contentEl.empty();
    super.onClose();
    this.onDismiss?.();
  }

  /** Read inputs, validate, and call onAdd (or surface validation error). */
  private handleAdd(): void {
    const result = validateLaneInputs({
      startBp: this.startBp,
      endBp:   this.endBp,
      frame:   this.frame,
      maxBp:   this.maxBp,
    });
    if (!result.ok) {
      if (this.statusEl) {
        this.statusEl.textContent = result.error;
        this.statusEl.classList.add("is-error");
      }
      const inputs: Record<string, HTMLElement | null> = {
        startBp: this.startInput,
        endBp:   this.endInput,
        frame:   this.frameSelect,
      };
      const el = inputs[result.field];
      if (el && typeof (el as HTMLInputElement).focus === "function") {
        (el as HTMLInputElement).focus();
      }
      return;
    }

    const id = generateLaneId(this.source, result.startBp, result.endBp, result.frame, this.existingIds);
    const lane: CustomTranslationLane = {
      id,
      sourceKind: this.source.sourceKind,
      startBp:    result.startBp,
      endBp:      result.endBp,
      frame:      result.frame,
    };
    if (this.source.sourceKind === "read" && this.source.sourceReadId) lane.sourceReadId = this.source.sourceReadId;
    if (this.source.sourceKind === "read" && this.source.sourceIndex !== undefined) {
      lane.sourceIndex = this.source.sourceIndex;
    }
    const trimmedLabel = this.label.trim();
    if (trimmedLabel.length > 0 && trimmedLabel !== buildDefaultLabel(this.source, result.startBp, result.endBp)) {
      // Only persist a label if the user customized it — otherwise the
      // resolver's generated tag does the job and we keep the YAML lean.
      lane.label = trimmedLabel;
    }

    try {
      this.onAdd(lane);
    } finally {
      this.close();
    }
  }
}
