import { setIcon } from "obsidian";
import { formatFeatureTypeLabel } from "../plasmid/feature-types";
import type { FeatureShape } from "../plasmid/types";
import { featureShapeLabel, resolveFeatureShape } from "../plasmid/feature-shapes";

export type FeatureFormStrand = "+" | "-" | "0";

export interface FeatureWorkbenchFormState {
  name: string;
  start: string;
  end: string;
  strand: FeatureFormStrand;
  type: string;
  shape?: FeatureShape;
  colorOverride?: string;
}

export interface FeatureWorkbenchFormHandle {
  nameInput: HTMLInputElement;
  startInput: HTMLInputElement;
  endInput: HTMLInputElement;
  appearanceDetails?: HTMLDetailsElement;
  refreshPreview: () => void;
  /** After a refused save: says of each coordinate whether it is good, not only of the one the message names. */
  markBadCoordinates: () => void;
}

const FEATURE_TYPES = [
  "CDS",
  "promoter",
  "terminator",
  "RBS",
  "rep_origin",
  "primer_bind",
  "protein_bind",
  "source",
  "regulatory",
  "polyA_signal",
  "enhancer",
  "gene",
  "misc_feature",
];

const FEATURE_SHAPE_OPTIONS: FeatureShape[] = [
  "auto",
  "block",
  "arrow",
  "promoter",
  "terminator",
  "primer",
  "origin",
];

const COLOR_PRESETS = [
  "#4f8cff",
  "#2fb344",
  "#f59e0b",
  "#ef4444",
  "#a855f7",
  "#06b6d4",
  "#64748b",
];
/** A screen reader announces the colour name, not only its hex code. */
const COLOR_NAMES = ["blue", "green", "amber", "red", "purple", "cyan", "slate"];

export function renderFeatureWorkbenchForm(
  contentEl: HTMLElement,
  state: FeatureWorkbenchFormState,
  opts: {
    plasmidLength: number;
    hint: string;
    titleIdPrefix: string;
    allowCircularWrapEnd?: boolean;
    /** Keep the Appearance and Preview descriptions for screen readers only. */
    quietDescriptions?: boolean;
    compact?: boolean;
    appearanceOpen?: boolean;
    onAppearanceToggle?: (open: boolean) => void;
  },
): FeatureWorkbenchFormHandle {
  contentEl.createEl("p", {
    text: opts.hint,
    cls: "molbio-modal-hint molbio-feature-workbench-hint",
  });

  const shell = contentEl.createDiv({ cls: "molbio-feature-workbench-form" });
  shell.toggleClass("molbio-feature-workbench-form--compact", opts.compact === true);

  const descCls = opts.quietDescriptions ? "molbio-sr-only" : "";
  const basics = createSection(shell, "Basics");
  const nameInput = createLabeledInput(basics, {
    id: `${opts.titleIdPrefix}-name`,
    label: "Name",
    value: state.name,
    placeholder: "e.g. sfGFP",
    required: true,
    onInput: (value) => {
      state.name = value;
      refreshPreview();
    },
  });
  const typeOptions = FEATURE_TYPES.map((type) => ({ value: type, label: formatFeatureTypeLabel(type) }));
  if (state.type && !FEATURE_TYPES.includes(state.type)) {
    typeOptions.push({ value: state.type, label: `${formatFeatureTypeLabel(state.type)} (Custom)` });
  }
  const typeSelect = createLabeledSelect(basics, {
    id: `${opts.titleIdPrefix}-type`,
    label: "Type",
    value: state.type,
    options: typeOptions,
    onChange: (value) => {
      state.type = value;
      if (!state.shape || state.shape === "auto") state.shape = "auto";
      refreshPreview();
    },
  });
  typeSelect.name = "feature-type";

  const position = createSection(
    shell,
    "Position",
    opts.allowCircularWrapEnd
      ? "Coordinates are 1-based inclusive. End can exceed length to wrap across the origin, up to Start + length − 1."
      : "Coordinates are 1-based inclusive.",
  );
  const coordGrid = position.createDiv({ cls: "molbio-feature-workbench-coords" });
  // Surface coordinate validity to assistive tech via aria-invalid.
  // The host modal (add-feature / create-feature) does its own canonical
  // validation on submit; this just gives screen-reader users live feedback per keystroke.
  const validateCoord = (raw: string, fieldMax: number | undefined): boolean => {
    const trimmed = raw.trim();
    if (!trimmed) return false;
    const n = Number(trimmed);
    if (!Number.isFinite(n) || !Number.isInteger(n)) return false;
    if (n < 1) return false;
    if (fieldMax !== undefined && n > fieldMax) return false;
    return true;
  };
  const startMax = opts.plasmidLength;
  // End can pass the length only from a Start inside the sequence.
  const endMax = () => opts.allowCircularWrapEnd && validateCoord(startInput.value, startMax)
    ? Number(startInput.value) + opts.plasmidLength - 1
    : opts.plasmidLength;
  // A field nobody has filled in yet is not wrong yet: it is marked once it
  // holds a bad value or has been typed in. Submitting marks it too.
  const markCoord = (input: HTMLInputElement, raw: string, fieldMax: number, edited: boolean) => {
    const invalid = (edited || raw.trim() !== "") && !validateCoord(raw, fieldMax);
    input.setAttribute("aria-invalid", invalid ? "true" : "false");
  };
  // Words, not a bare number, so an empty field cannot pass for a filled one.
  const coordHint = (fieldMax: number) => `1 to ${fieldMax}`;
  const refreshEndRange = () => {
    endInput.max = String(endMax());
    endInput.placeholder = coordHint(endMax());
  };
  let endEdited = false;
  const startInput = createLabeledInput(coordGrid, {
    id: `${opts.titleIdPrefix}-start`,
    label: "Start (bp)",
    value: state.start,
    placeholder: coordHint(startMax),
    type: "number",
    min: "1",
    max: String(opts.plasmidLength),
    required: true,
    onInput: (value) => {
      state.start = value;
      refreshEndRange();
      if (endEdited || state.end.trim()) markCoord(endInput, state.end, endMax(), endEdited);
      markCoord(startInput, value, startMax, true);
      refreshPreview();
    },
  });
  markCoord(startInput, state.start, startMax, false);
  const endInput = createLabeledInput(coordGrid, {
    id: `${opts.titleIdPrefix}-end`,
    label: "End (bp)",
    value: state.end,
    placeholder: coordHint(endMax()),
    type: "number",
    min: "1",
    max: String(endMax()),
    required: true,
    onInput: (value) => {
      state.end = value;
      endEdited = true;
      markCoord(endInput, value, endMax(), true);
      refreshPreview();
    },
  });
  markCoord(endInput, state.end, endMax(), false);

  const strandGroup = position.createDiv({ cls: "molbio-feature-workbench-field" });
  strandGroup.createDiv({ text: "Orientation", cls: "molbio-feature-workbench-label" });
  const strandButtons = strandGroup.createDiv({ cls: "molbio-feature-segmented", attr: { role: "group", "aria-label": "Feature orientation" } });
  const setStrandActive = () => {
    strandButtons.querySelectorAll<HTMLButtonElement>("button[data-strand]").forEach((btn) => {
      const active = btn.dataset.strand === state.strand;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", String(active));
    });
  };
  for (const item of [
    { value: "+", label: "Forward", icon: "arrow-right" },
    { value: "-", label: "Reverse", icon: "arrow-left" },
    { value: "0", label: "Unstranded", icon: "minus" },
  ] as const) {
    const btn = strandButtons.createEl("button", {
      cls: "molbio-feature-segment",
      attr: { type: "button", "data-strand": item.value, "aria-pressed": "false" },
    });
    setIcon(btn.createSpan({ cls: "molbio-feature-segment-icon" }), item.icon);
    btn.createSpan({ cls: "molbio-feature-segment-label", text: item.label });
    btn.addEventListener("click", () => {
      state.strand = item.value;
      setStrandActive();
      refreshPreview();
    });
  }
  setStrandActive();

  let appearance: HTMLElement;
  let appearanceDetails: HTMLDetailsElement | undefined;
  let appearanceSummaryDetail: HTMLElement | null = null;
  if (opts.compact) {
    appearanceDetails = shell.createEl("details", {
      cls: "molbio-feature-workbench-section molbio-feature-workbench-appearance-disclosure",
    });
    appearanceDetails.open = opts.appearanceOpen
      ?? Boolean(state.colorOverride || (state.shape && state.shape !== "auto"));
    const summary = appearanceDetails.createEl("summary", {
      cls: "molbio-feature-workbench-appearance-summary",
    });
    summary.createSpan({ cls: "molbio-feature-workbench-title", text: "Appearance" });
    appearanceSummaryDetail = summary.createSpan({
      cls: "molbio-feature-workbench-appearance-summary-detail",
      text: state.colorOverride || (state.shape && state.shape !== "auto") ? "Custom" : "Automatic",
    });
    setIcon(summary.createSpan({
      cls: "molbio-feature-workbench-appearance-chevron",
      attr: { "aria-hidden": "true" },
    }), "chevron-right");
    appearance = appearanceDetails.createDiv({ cls: "molbio-feature-workbench-appearance-body" });
    appearanceDetails.addEventListener("toggle", () => {
      opts.onAppearanceToggle?.(appearanceDetails!.open);
    });
  } else {
    appearance = createSection(shell, "Appearance", "Use Auto for the standard glyph, or override shape and color.", descCls);
  }
  createLabeledSelect(appearance, {
    id: `${opts.titleIdPrefix}-shape`,
    label: "Shape",
    value: state.shape ?? "auto",
    options: FEATURE_SHAPE_OPTIONS.map((shape) => ({
      value: shape,
      label: featureShapeLabel(shape),
    })),
    onChange: (value) => {
      state.shape = value as FeatureShape;
      refreshPreview();
    },
  }).name = "feature-shape";

  const colorField = appearance.createDiv({ cls: "molbio-feature-workbench-field" });
  colorField.createDiv({ text: "Color", cls: "molbio-feature-workbench-label" });
  const swatches = colorField.createDiv({ cls: "molbio-feature-swatch-grid" });
  const colorButtons: Array<{ button: HTMLButtonElement; color?: string }> = [];
  const typeBtn = swatches.createEl("button", {
    text: "Type color",
    cls: "molbio-feature-swatch-reset",
    attr: {
      type: "button",
      "aria-pressed": String(!state.colorOverride),
      "aria-description": "Use the default color for this feature type",
    },
  });
  colorButtons.push({ button: typeBtn });
  typeBtn.addEventListener("click", () => {
    state.colorOverride = undefined;
    customInput.value = COLOR_PRESETS[0];
    syncColorSelection();
    refreshPreview();
  });
  for (const [i, color] of COLOR_PRESETS.entries()) {
    const colorLabelId = `${opts.titleIdPrefix}-color-${color.slice(1).toLowerCase()}`;
    const btn = swatches.createEl("button", {
      cls: "molbio-feature-color-swatch",
      attr: {
        type: "button",
        "aria-labelledby": colorLabelId,
        "aria-pressed": String(state.colorOverride === color),
        "data-full-text": `Use feature color ${COLOR_NAMES[i]} ${color}`,
      },
    });
    btn.createSpan({
      cls: "molbio-sr-only",
      text: `Use feature color ${COLOR_NAMES[i]} ${color}`,
      attr: { id: colorLabelId },
    });
    btn.style.backgroundColor = color;
    colorButtons.push({ button: btn, color });
    btn.addEventListener("click", () => {
      state.colorOverride = color;
      customInput.value = color;
      syncColorSelection();
      refreshPreview();
    });
  }
  const customWrap = colorField.createDiv({ cls: "molbio-feature-custom-color" });
  const customLabel = customWrap.createEl("label", {
    text: "Custom",
    attr: { for: `${opts.titleIdPrefix}-color` },
  });
  customLabel.addClass("molbio-feature-workbench-label-inline");
  // The visible <label for=...> above already provides the accessible name —
  // adding aria-label would duplicate it and silently override the label.
  const customInput = customWrap.createEl("input", {
    attr: {
      id: `${opts.titleIdPrefix}-color`,
      type: "color",
      value: state.colorOverride ?? COLOR_PRESETS[0],
    },
  });
  customInput.addEventListener("input", () => {
    state.colorOverride = customInput.value;
    syncColorSelection();
    refreshPreview();
  });

  const previewSection = opts.compact
    ? appearance.createDiv({ cls: "molbio-feature-workbench-compact-preview" })
    : createSection(shell, "Preview", "Shape, orientation, and color before saving.", descCls);
  const preview = previewSection.createDiv({ cls: "molbio-feature-preview" });
  const previewGlyph = preview.createDiv({ cls: "molbio-feature-preview-glyph" });
  previewGlyph.setAttribute("aria-hidden", "true");
  const previewText = preview.createDiv({ cls: "molbio-feature-preview-copy" });
  previewText.createDiv({ cls: "molbio-feature-preview-name" });
  previewText.createDiv({ cls: "molbio-feature-preview-meta" });

  function syncColorSelection(): void {
    for (const entry of colorButtons) {
      const active = entry.color
        ? state.colorOverride?.toLowerCase() === entry.color.toLowerCase()
        : !state.colorOverride;
      entry.button.toggleClass("is-active", active);
      entry.button.setAttribute("aria-pressed", String(active));
    }
  }

  function refreshPreview(): void {
    const effective = resolveFeatureShape({
      name: state.name || "Feature",
      start: Number(state.start) || 1,
      end: Number(state.end) || 1,
      strand: state.strand === "-" ? -1 : state.strand === "0" ? 0 : 1,
      type: state.type,
      shape: state.shape,
      color: state.colorOverride,
    });
    previewGlyph.className = `molbio-feature-preview-glyph molbio-feature-preview-glyph--${effective}`;
    previewGlyph.dataset.strand = state.strand;
    previewGlyph.style.setProperty("--molbio-feature-preview-color", state.colorOverride ?? `var(--molbio-color-${state.type}, var(--interactive-accent))`);
    previewText.querySelector<HTMLElement>(".molbio-feature-preview-name")?.setText(state.name.trim() || "Untitled feature");
    previewText.querySelector<HTMLElement>(".molbio-feature-preview-meta")?.setText(
      `${formatFeatureTypeLabel(state.type)} · ${featureShapeLabel(state.shape ?? "auto")} · ${state.strand === "-" ? "Reverse" : state.strand === "0" ? "Unstranded" : "Forward"}`,
    );
    appearanceSummaryDetail?.setText(
      state.colorOverride || (state.shape && state.shape !== "auto") ? "Custom" : "Automatic",
    );
    syncColorSelection();
  }

  refreshPreview();

  const markBadCoordinates = () => {
    refreshEndRange();
    const start = startInput.value;
    markCoord(startInput, start, startMax, true);
    markCoord(endInput, endInput.value, endMax(), true);
    if (!opts.allowCircularWrapEnd && validateCoord(start, startMax) && Number(endInput.value) < Number(start)) {
      endInput.setAttribute("aria-invalid", "true");
    }
  };
  return { nameInput, startInput, endInput, appearanceDetails, refreshPreview, markBadCoordinates };
}

function createSection(parent: HTMLElement, title: string, desc?: string, descCls = ""): HTMLElement {
  const section = parent.createDiv({
    cls: `molbio-feature-workbench-section molbio-feature-workbench-section--${title.toLowerCase()}`,
  });
  section.createEl("h3", { text: title, cls: "molbio-feature-workbench-title" });
  if (desc) section.createEl("p", { text: desc, cls: `molbio-feature-workbench-desc ${descCls}`.trim() });
  return section;
}

function createLabeledInput(
  parent: HTMLElement,
  opts: {
    id: string;
    label: string;
    value: string;
    placeholder: string;
    type?: string;
    min?: string;
    max?: string;
    required?: boolean;
    onInput: (value: string) => void;
  },
): HTMLInputElement {
  const field = parent.createDiv({ cls: "molbio-feature-workbench-field" });
  field.createEl("label", {
    text: opts.label,
    cls: "molbio-feature-workbench-label",
    attr: { for: opts.id },
  });
  const input = field.createEl("input", {
    attr: {
      id: opts.id,
      name: opts.id,
      type: opts.type ?? "text",
      value: opts.value,
      placeholder: opts.placeholder,
      autocomplete: "off",
      ...(opts.type === "number" ? { inputmode: "numeric" } : {}),
      ...(opts.min ? { min: opts.min } : {}),
      ...(opts.max ? { max: opts.max } : {}),
      ...(opts.required ? { "aria-required": "true" } : {}),
    },
  });
  input.addEventListener("input", () => opts.onInput(input.value));
  return input;
}

function createLabeledSelect(
  parent: HTMLElement,
  opts: {
    id: string;
    label: string;
    value: string;
    options: Array<{ value: string; label: string }>;
    onChange: (value: string) => void;
  },
): HTMLSelectElement {
  const field = parent.createDiv({ cls: "molbio-feature-workbench-field" });
  field.createEl("label", {
    text: opts.label,
    cls: "molbio-feature-workbench-label",
    attr: { for: opts.id },
  });
  const select = field.createEl("select", {
    attr: {
      id: opts.id,
      name: opts.id,
      autocomplete: "off",
    },
  });
  for (const option of opts.options) {
    select.createEl("option", {
      text: option.label,
      attr: { value: option.value },
    });
  }
  select.value = opts.value;
  select.addEventListener("change", () => opts.onChange(select.value));
  return select;
}

export { FEATURE_TYPES };
