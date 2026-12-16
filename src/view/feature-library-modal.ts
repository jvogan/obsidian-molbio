import { reportViewFailure, viewAction } from "./view-action";
import { prepareStandaloneExport } from "../standalone-export-privacy";
import { inspectFeatureLibraryTable, isFeatureLibraryColumn, serializeFeatureLibraryCsv } from "../plasmid/feature-library-table";
import { readTabularFile, worksheetColumnView, worksheetToCsv } from "../util/tabular-import";
/**
 * feature-library-modal.ts — CRUD interface for the user's custom feature
 * library (plugin.settings.customFeatures: LibraryFeature[]).
 *
 * Exports:
 *   - FeatureLibraryModal  — main list/manage modal
 *   - EditFeatureModal     — add/edit sub-dialog opened from the main modal
 *
 * Deliberately self-contained: does NOT import from main.ts or
 * auto-annotate-modal.ts.  Wire-up of plugin.settings.customFeatures happens
 * in a separate step.
 */

import { App, setIcon } from "obsidian";
import type { LibraryFeature } from "../plasmid/feature-library";
import { BUILT_IN_FEATURES, ensureFeatureUuids, sanitizeLibraryFeatures } from "../plasmid/feature-library";
import {
  PALETTE_TYPES,
  canonicalType,
  colorVarForType,
  normalizeFeatureColor,
} from "../plasmid/colors";
import { createActionButton, setupAccessibleTablist, type AccessibleTablistController } from "./ui-utils";
import { MolBioModal } from "./molbio-modal";
import { notify } from "../util/notify";
import { resolveDuplicateName } from "../util/feature-dups";
import { confirmDialog, selectDialog } from "./modal-utils";

// ── Mode dispatch ──────────────────────────────────────────────────────────

/**
 * The feature-library viewer needs to be able to surface
 * built-in features (auto-annotate scans against them) AND custom features
 * (user-defined). `"custom"` preserves the historical CRUD-only behavior so
 * existing callers (settings tab, command palette) keep their narrow scope.
 * Auto-annotate opens with `"both"` so users can inspect what the scanner is
 * actually checking against.
 */
export type FeatureLibraryMode = "builtin" | "custom" | "both";

export interface FeatureLibraryModalOptions {
  /** Which library surface(s) to show. Defaults to "custom" for back-compat. */
  mode?: FeatureLibraryMode;
}

export interface FeatureLibraryModeConfig {
  title: string;
  /** When true, the built-in library list is rendered. */
  showBuiltIn: boolean;
  /** When true, the custom library CRUD surface is rendered. */
  showCustom: boolean;
  /** When true, both surfaces are mounted side-by-side under a tab UI. */
  showTabs: boolean;
  /** The tab that should be active on open. */
  defaultTab: "builtin" | "custom";
}

/**
 * Pure dispatcher for FeatureLibraryModal mode. Exposed (and exported) so
 * the mode mapping can be unit-tested without spinning up an Obsidian Modal.
 */
export function resolveFeatureLibraryModeConfig(
  mode: FeatureLibraryMode | undefined,
): FeatureLibraryModeConfig {
  // An undefined mode means a pre-existing caller that
  // hasn't been migrated; fall back to "custom" to keep their UI stable.
  const resolved: FeatureLibraryMode = mode ?? "custom";
  return {
    title:
      resolved === "builtin"
        ? "Built-in annotations"
        : resolved === "both"
          ? "Annotation library"
          : "Custom annotations",
    showBuiltIn: resolved === "builtin" || resolved === "both",
    showCustom: resolved === "custom" || resolved === "both",
    showTabs: resolved === "both",
    // When the user explicitly opens *only* customs, keep them on customs.
    // Otherwise default to the built-in tab — opening from auto-annotate
    // ("what is the scanner checking against?") is the dominant use case.
    defaultTab: resolved === "custom" ? "custom" : "builtin",
  };
}

// ── Sequence validation ────────────────────────────────────────────────────

export function validateFeatureLibrarySequence(seq: string): { ok: true } | { ok: false; reason: string } {
  const trimmed = seq.trim().toUpperCase().replace(/\s+/g, "");
  if (trimmed.length === 0) return { ok: false, reason: "Sequence is empty" };
  if (trimmed.length < 18)
    return {
      ok: false,
      // one short line, so the error fits under the field without moving the dialog.
      reason: `Too short (${trimmed.length} nt); 18 nt minimum`,
    };
  if (!/^[ACGT]+$/.test(trimmed))
    return { ok: false, reason: "Sequence must contain only A, C, G, T" };
  return { ok: true };
}

function normalizeFeatureLibrarySequence(seq: string): string {
  return seq.trim().toUpperCase().replace(/\s+/g, "");
}

function normalizeFeatureLibraryType(rawType: string, label: string): string {
  const trimmed = rawType.trim();
  const normalized = canonicalType(trimmed);
  if (normalized !== "misc_feature") return normalized;

  const lower = trimmed.toLowerCase();
  if (lower === "misc_feature" || lower === "misc" || lower === "feature") {
    return "misc_feature";
  }
  throw new Error(`${label}: type must be one of ${PALETTE_TYPES.join(", ")}`);
}

function normalizeFeatureLibraryColor(rawColor: unknown, label: string): string | undefined {
  if (rawColor === undefined || rawColor === null) return undefined;
  if (typeof rawColor !== "string") {
    throw new Error(`${label}: color must be a string`);
  }
  if (!rawColor.trim()) return undefined;
  const normalized = normalizeFeatureColor(rawColor);
  if (!normalized) {
    throw new Error(`${label}: color must be a safe hex color or CSS color name`);
  }
  return normalized;
}

export function normalizeImportedLibraryFeature(item: unknown, index = 0): LibraryFeature {
  const label = `Entry ${index + 1}`;
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw new Error(`${label}: expected an object`);
  }
  const raw = item as Record<string, unknown>;
  if (typeof raw.name !== "string" || raw.name.trim().length === 0) {
    throw new Error(`${label}: name is required`);
  }
  if (typeof raw.type !== "string" || raw.type.trim().length === 0) {
    throw new Error(`${label}: type is required`);
  }
  if (typeof raw.sequence !== "string") {
    throw new Error(`${label}: sequence is required`);
  }

  const sequenceCheck = validateFeatureLibrarySequence(raw.sequence);
  if (!sequenceCheck.ok) {
    throw new Error(`${label} "${raw.name.trim()}": ${sequenceCheck.reason}`);
  }

  const type = normalizeFeatureLibraryType(raw.type, label);
  const description =
    typeof raw.description === "string" && raw.description.trim()
      ? raw.description.trim()
      : undefined;
  const color = normalizeFeatureLibraryColor(raw.color, label);
  const uuid =
    typeof raw.uuid === "string" && raw.uuid.trim()
      ? raw.uuid.trim()
      : undefined;
  if (raw.partial !== undefined && typeof raw.partial !== "boolean") {
    throw new Error(`${label}: partial must be a boolean`);
  }
  if (raw.variantSearch !== undefined && typeof raw.variantSearch !== "boolean") {
    throw new Error(`${label}: variantSearch must be a boolean`);
  }

  return {
    name: raw.name.trim(),
    type,
    sequence: normalizeFeatureLibrarySequence(raw.sequence),
    ...(description ? { description } : {}),
    ...(color ? { color } : {}),
    ...(uuid ? { uuid } : {}),
    ...(raw.partial === true ? { partial: true as const } : {}),
    ...(raw.variantSearch === false ? { variantSearch: false as const } : {}),
  };
}

// ── Helpers ────────────────────────────────────────────────────────────────

/** Resolve a type-based CSS variable to an actual color for inline swatches. */
function swatchColor(feature: LibraryFeature): string {
  if (feature.color) return feature.color;
  // Resolve the CSS variable against the document root.
  const cssVar = colorVarForType(feature.type);
  if (typeof window !== "undefined") {
    const resolved = getComputedStyle(document.documentElement)
      .getPropertyValue(cssVar)
      .trim();
    if (resolved) return resolved;
  }
  return "#888888"; // fallback if no CSS variable found
}

/**
 * Pull `customFeatures` defensively, always returning an array.
 *
 * also ensures every entry has a stable `uuid`. The mutation
 * is in-place so subsequent reads see the same uuids. The first read that
 * triggers a migration is responsible for persisting via `saveSettings()`
 * — callers in `FeatureLibraryModal.ensureFeatureUuidsMigrated` do this on
 * modal-open so the migration becomes durable as soon as the user touches
 * the library UI.
 */
function getCustomFeatures(plugin: any): LibraryFeature[] {
  const raw = plugin?.settings?.customFeatures;
  const list = Array.isArray(raw) ? raw as LibraryFeature[] : [];
  // ensureFeatureUuids returns true if anything was migrated — but we don't
  // save here (read accessor must be side-effect-free w.r.t. disk I/O).
  // FeatureLibraryModal.onOpen is responsible for the persist trigger.
  ensureFeatureUuids(list);
  return list;
}

/** A record's contents in any key order. Delete compares it with the row's copy. */
const featureRecordKey = (feature: LibraryFeature): string =>
  JSON.stringify(feature, Object.keys(feature).sort());

let featureLibraryControlId = 0;

/** Capacity guard for user-selected JSON before FileReader allocates it. */
const MAX_FEATURE_LIBRARY_IMPORT_BYTES = 4_000_000;

function nextFeatureLibraryControlId(prefix: string): string {
  featureLibraryControlId += 1;
  return `molbio-feature-library-${prefix}-${featureLibraryControlId}`;
}

// ── EditFeatureModal ───────────────────────────────────────────────────────

export class EditFeatureModal extends MolBioModal {
  private readonly plugin: any;
  private readonly initial: LibraryFeature | null;
  private readonly onSave: (feature: LibraryFeature) => Promise<boolean>;

  // Form state
  private name = "";
  private type = "misc_feature";
  private color = "";
  private sequence = "";
  private description = "";

  // Elements we need to update
  private seqErrorEl: HTMLElement | null = null;
  private saveBtn: HTMLButtonElement | null = null;
  private nameInput: HTMLInputElement | null = null;
  private saveInProgress = false;

  constructor(
    app: App,
    plugin: any,
    initial: LibraryFeature | null,
    onSave: (feature: LibraryFeature) => Promise<boolean>,
  ) {
    // "Add" (not "New") for collection-item append; "New"
    // would imply a top-level object. Edit-vs-add distinction remains.
    super(app, { title: initial ? "Edit annotation" : "Add annotation", size: "sm" });
    this.plugin = plugin;
    this.initial = initial;
    this.onSave = onSave;

    if (initial) {
      this.name = initial.name;
      this.type = initial.type;
      this.color = initial.color ?? "";
      this.sequence = initial.sequence;
      this.description = initial.description ?? "";
    }
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-edit-feature-modal");

    const form = contentEl.createEl("form");
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      this.attemptSave().catch(error => reportViewFailure("Save annotation", error));
    });

    // ── Name ──────────────────────────────────────────────────────────────
    const nameGroup = form.createDiv({ cls: "molbio-edit-feature-field" });
    const nameId = nextFeatureLibraryControlId("name");
    nameGroup.createEl("label", {
      text: "Name",
      cls: "molbio-edit-feature-label",
      attr: { for: nameId },
    });
    const nameInput = nameGroup.createEl("input", {
      type: "text",
      placeholder: "e.g., T7 promoter variant…",
      cls: "molbio-edit-feature-input",
      attr: {
        id: nameId,
        name: "feature-library-name",
        autocomplete: "off",
        required: "true",
        minlength: "1",
      },
    });
    nameInput.value = this.name;
    this.nameInput = nameInput;
    nameInput.addEventListener("input", () => {
      this.name = nameInput.value;
      this.updateSaveBtn();
    });

    // ── Type ──────────────────────────────────────────────────────────────
    const typeGroup = form.createDiv({ cls: "molbio-edit-feature-field" });
    const typeId = nextFeatureLibraryControlId("type");
    typeGroup.createEl("label", {
      text: "Type",
      cls: "molbio-edit-feature-label",
      attr: { for: typeId },
    });
    const typeSelect = typeGroup.createEl("select", {
      cls: "molbio-edit-feature-select",
      attr: { id: typeId, name: "feature-library-type" },
    });
    for (const pt of PALETTE_TYPES) {
      const opt = typeSelect.createEl("option", { text: pt, value: pt });
      if (pt === this.type) opt.selected = true;
    }
    typeSelect.addEventListener("change", () => {
      this.type = typeSelect.value;
    });

    // ── Color ─────────────────────────────────────────────────────────────
    const colorGroup = form.createDiv({ cls: "molbio-edit-feature-field molbio-edit-feature-field--inline" });
    const colorId = nextFeatureLibraryControlId("color");
    colorGroup.createEl("label", {
      text: "Color (optional)",
      cls: "molbio-edit-feature-label",
      attr: { for: colorId },
    });
    const colorInput = colorGroup.createEl("input", {
      type: "color",
      cls: "molbio-edit-feature-color-picker",
      attr: { id: colorId, name: "feature-library-color" },
    });
    // An empty color means the type's color. The picker still needs a value,
    // so it holds white, and `is-unset` draws it as an empty dashed swatch.
    colorInput.value = this.color || "#ffffff";
    const colorClearBtn = colorGroup.createEl("button", {
      text: "Reset",
      cls: "molbio-edit-feature-color-clear",
      // createEl ignores `type` on a button, so set the attribute: inside this
      // form a default (submit) button would save the annotation.
      attr: { type: "button", "aria-label": "Reset color" },
    });
    const syncColorState = () => {
      colorInput.toggleClass("is-unset", !this.color);
      // no hover tooltip in this dialog; a screen reader still hears what an empty swatch means.
      if (this.color) colorInput.removeAttribute("aria-description");
      else colorInput.setAttribute("aria-description", "Type's color");
      // visibility, not display: the row keeps Reset's 30px, so it doesn't grow.
      colorClearBtn.style.visibility = this.color ? "" : "hidden";
    };
    syncColorState();
    colorClearBtn.addEventListener("click", () => {
      this.color = "";
      colorInput.value = "#ffffff";
      // Move focus to the swatch before the button hides.
      colorInput.focus();
      syncColorState();
    });
    colorInput.addEventListener("input", () => {
      this.color = colorInput.value;
      syncColorState();
    });

    // ── Sequence ──────────────────────────────────────────────────────────
    const seqGroup = form.createDiv({ cls: "molbio-edit-feature-field" });
    const seqId = nextFeatureLibraryControlId("sequence");
    const seqErrorId = nextFeatureLibraryControlId("sequence-error");
    seqGroup.createEl("label", {
      text: "Sequence",
      cls: "molbio-edit-feature-label",
      attr: { for: seqId },
    });
    const seqArea = seqGroup.createEl("textarea", {
      cls: "molbio-edit-feature-textarea molbio-edit-feature-sequence",
      attr: {
        id: seqId,
        name: "feature-library-sequence",
        autocomplete: "off",
        spellcheck: "false",
        autocorrect: "off",
        autocapitalize: "off",
        rows: "3",
        required: "true",
        "aria-describedby": seqErrorId,
        "aria-invalid": "false",
      },
    });
    seqArea.value = this.sequence;
    seqArea.placeholder = "ACGT, at least 18 nt";

    const seqError = seqGroup.createDiv({ cls: "molbio-edit-feature-seq-error" });
    seqError.id = seqErrorId;
    seqError.setAttribute("role", "alert");
    seqError.hide();
    this.seqErrorEl = seqError;

    const validateAndUpdateSeq = () => {
      const raw = seqArea.value;
      this.sequence = normalizeFeatureLibrarySequence(raw);
      const result = validateFeatureLibrarySequence(raw);
      if (!result.ok) {
        seqError.textContent = result.reason;
        seqError.style.removeProperty("display");
        seqArea.classList.add("is-invalid");
        seqArea.setAttribute("aria-invalid", "true");
      } else {
        seqError.textContent = "";
        seqError.hide();
        seqArea.classList.remove("is-invalid");
        seqArea.setAttribute("aria-invalid", "false");
      }
      this.updateSaveBtn();
    };

    seqArea.addEventListener("input", validateAndUpdateSeq);
    // Run initial validation if editing an existing feature
    if (this.sequence) {
      const result = validateFeatureLibrarySequence(this.sequence);
      if (!result.ok) {
        seqError.textContent = result.reason;
        seqError.style.removeProperty("display");
        seqArea.classList.add("is-invalid");
        seqArea.setAttribute("aria-invalid", "true");
      }
    }

    // ── Description ───────────────────────────────────────────────────────
    const descGroup = form.createDiv({ cls: "molbio-edit-feature-field" });
    const descId = nextFeatureLibraryControlId("description");
    descGroup.createEl("label", {
      text: "Description (optional)",
      cls: "molbio-edit-feature-label",
      attr: { for: descId },
    });
    const descArea = descGroup.createEl("textarea", {
      cls: "molbio-edit-feature-textarea",
      attr: {
        id: descId,
        name: "feature-library-description",
        autocomplete: "off",
        rows: "2",
        spellcheck: "true",
      },
    });
    descArea.value = this.description;
    descArea.placeholder = "Brief description of this feature's function…";
    descArea.addEventListener("input", () => {
      this.description = descArea.value;
    });

    // ── Footer ────────────────────────────────────────────────────────────
    const footer = contentEl.createDiv({ cls: "molbio-edit-feature-footer" });

    const cancelBtn = createActionButton(footer, {
      text: "Cancel",
      onClick: () => this.close(),
    });
    cancelBtn.type = "button";

    const saveBtn = createActionButton(footer, {
      text: "Save",
      cta: true,
      onClick: () => { void this.attemptSave().catch(error => reportViewFailure("Save annotation", error)); },
    });
    saveBtn.type = "submit";
    this.saveBtn = saveBtn;
    this.updateSaveBtn();

    // Start at the first editable field, but do not steal focus if the user
    // already clicked another control during the modal's opening frame.
    this.focusInitialControl(nameInput);
  }

  private isFormValid(): boolean {
    const nameOk = this.name.trim().length >= 1;
    const seqOk = validateFeatureLibrarySequence(this.sequence).ok;
    return nameOk && seqOk;
  }

  private updateSaveBtn(): void {
    if (this.saveBtn) {
      this.saveBtn.disabled = !this.isFormValid();
    }
  }

  private async attemptSave(): Promise<void> {
    if (!this.isFormValid()) return;
    if (this.saveInProgress) return;
    this.saveInProgress = true;

    const feature: LibraryFeature = {
      name: this.name.trim(),
      type: this.type,
      sequence: normalizeFeatureLibrarySequence(this.sequence),
      description: this.description.trim() || undefined,
      color: this.color || undefined,
      // preserve the original entry's uuid through the
      // edit so the modal's save callback can address the slot by id.
      // For "add new" (this.initial === null), the uuid stays undefined
      // and the caller (openAddDialog → ensureFeatureUuids on push)
      // assigns a fresh one.
      ...(this.initial?.uuid ? { uuid: this.initial.uuid } : {}),
      // These expert flags are not editable in this compact form, but they
      // still drive annotation output and must survive an ordinary edit.
      ...(this.initial?.partial === true ? { partial: true as const } : {}),
      ...(this.initial?.variantSearch === false ? { variantSearch: false as const } : {}),
    };

    if (this.saveBtn) {
      this.saveBtn.disabled = true;
      this.saveBtn.setAttribute("aria-busy", "true");
      this.saveBtn.setText("Saving…");
    }

    try {
      const committed = await this.onSave(feature);
      if (committed) this.close();
    } catch (err) {
      notify.error("Save annotation", err);
    } finally {
      this.saveInProgress = false;
      if (this.saveBtn?.isConnected) {
        this.saveBtn.removeAttribute("aria-busy");
        this.saveBtn.setText("Save");
        this.updateSaveBtn();
        this.saveBtn.focus({ preventScroll: true });
      }
    }
  }

  onClose(): void {
    this.contentEl.empty();
    super.onClose();
  }
}

// ── FeatureLibraryModal ────────────────────────────────────────────────────

export class FeatureLibraryModal extends MolBioModal {
  private readonly plugin: any;
  private readonly modeConfig: FeatureLibraryModeConfig;
  private activeTab: "builtin" | "custom";
  private tableBody: HTMLTableSectionElement | null = null;
  private subtitleEl: HTMLElement | null = null;
  private customPaneEl: HTMLElement | null = null;
  private builtinPaneEl: HTMLElement | null = null;
  private exportBtns: HTMLButtonElement[] = [];
  private importGeneration = 0;
  private activeFileReaders = new Set<FileReader>();
  private dropCleanup?: () => void;

  constructor(app: App, plugin: any, options: FeatureLibraryModalOptions = {}) {
    const modeConfig = resolveFeatureLibraryModeConfig(options.mode);
    super(app, { title: modeConfig.title, size: "lg" });
    this.plugin = plugin;
    this.modeConfig = modeConfig;
    this.activeTab = modeConfig.defaultTab;
  }

  onOpen(): void {
    super.onOpen();

    // migrate legacy customFeatures entries that lack a
    // stable `uuid` field BEFORE building any row. If any entries were
    // migrated, schedule a `saveSettings()` so the new uuids become
    // durable on disk. Without this, every modal-open would re-migrate
    // (idempotent but wasteful) AND any concurrent FeatureLibrary modal
    // open in another window would generate DIFFERENT uuids for the same
    // entries — divergence.
    void this.ensureFeatureUuidsMigrated();

    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-feature-library-modal");
    if (this.modeConfig.showTabs) {
      contentEl.addClass("molbio-feature-library-modal--tabbed");
    }

    // ── Subtitle ──────────────────────────────────────────────────────────
    // The modal title already provides the heading, so there is no second
    // same-weight heading directly below it. Italic WHY-lead voice
    // (workflow-cue class) so the subtitle slot matches the canonical
    // action-modal pattern across the suite.
    const subtitle = contentEl.createEl("p", {
      cls: "molbio-feature-library-subtitle molbio-modal-workflow-cue",
    });
    this.subtitleEl = subtitle;
    this.updateSubtitle();

    // ── Tab bar (only when mode === "both") ────────────────────────────────
    if (this.modeConfig.showTabs) {
      this.buildTabBar(contentEl);
      this.buildBuiltInPane(contentEl);
      this.buildCustomPane(contentEl);
      this.linkTabPanels(contentEl);
      this.applyActiveTab();
      return;
    }

    // Single-mode paths preserve the original layout: the custom path builds
    // the original toolbar + table; the (rare) built-in-only path renders a
    // read-only list with no toolbar.
    if (this.modeConfig.showBuiltIn && !this.modeConfig.showCustom) {
      this.buildBuiltInPane(contentEl);
      return;
    }

    // mode === "custom" (default / back-compat)
    this.buildCustomPane(contentEl);
  }

  // ── Tab bar ──────────────────────────────────────────────────────────────

  private buildTabBar(parent: HTMLElement): void {
    const tabLabelId = nextFeatureLibraryControlId("tabs-label");
    parent.createSpan({
      cls: "molbio-sr-only",
      text: "Feature library section",
      attr: { id: tabLabelId },
    });
    const tabBar = parent.createDiv({
      cls: "molbio-feature-library-tab-bar molbio-batch-tab-bar",
    });
    const builtinBtn = tabBar.createEl("button", {
      text: `Built-in (${BUILT_IN_FEATURES.length})`,
      cls: "molbio-batch-tab-btn",
      attr: { type: "button" },
    });
    const customBtn = tabBar.createEl("button", {
      text: "Custom",
      cls: "molbio-batch-tab-btn",
      attr: { type: "button" },
    });

    let tabController: AccessibleTablistController<"builtin" | "custom"> | null = null;
    tabController = setupAccessibleTablist<"builtin" | "custom">(
      tabBar,
      [
        { id: "builtin", button: builtinBtn },
        { id: "custom", button: customBtn },
      ],
      {
        activeId: this.activeTab,
        ariaLabel: "Feature library section",
        hiddenClass: "is-hidden",
        onSelect: (id) => {
          this.activeTab = id;
          tabController?.setActive(id);
          this.applyActiveTab();
          // Another window may have changed the library while Built-in was shown.
          if (id === "custom") this.refresh();
        },
      },
    );
    tabBar.removeAttribute("aria-label");
    tabBar.setAttribute("aria-labelledby", tabLabelId);
  }

  private applyActiveTab(): void {
    if (!this.modeConfig.showTabs) return;
    const showBuiltIn = this.activeTab === "builtin";
    if (this.builtinPaneEl) {
      this.builtinPaneEl.toggleClass("is-hidden", !showBuiltIn);
      this.builtinPaneEl.hidden = !showBuiltIn;
    }
    if (this.customPaneEl) {
      this.customPaneEl.toggleClass("is-hidden", showBuiltIn);
      this.customPaneEl.hidden = showBuiltIn;
    }
  }

  /**
   * The tab buttons are created before their panes so the visual order stays
   * title -> tabs -> content. Link the completed panes afterwards to retain
   * the full ARIA tab contract (`aria-controls` / `aria-labelledby`) that the
   * shared tab helper normally applies when panels already exist.
   */
  private linkTabPanels(parent: HTMLElement): void {
    const tabs = parent.querySelectorAll<HTMLButtonElement>(
      ".molbio-feature-library-tab-bar [role='tab']",
    );
    const builtinTab = tabs.item(0);
    const customTab = tabs.item(1);
    if (!builtinTab || !customTab || !this.builtinPaneEl || !this.customPaneEl) return;

    const link = (tab: HTMLButtonElement, pane: HTMLElement, suffix: string): void => {
      const panelId = pane.id || nextFeatureLibraryControlId(`${suffix}-panel`);
      pane.id = panelId;
      pane.setAttribute("role", "tabpanel");
      pane.setAttribute("aria-labelledby", tab.id);
      tab.setAttribute("aria-controls", panelId);
    };
    link(builtinTab, this.builtinPaneEl, "builtin");
    link(customTab, this.customPaneEl, "custom");
  }

  // ── Built-in (read-only) pane ───────────────────────────────────────────

  private buildBuiltInPane(parent: HTMLElement): void {
    const pane = parent.createDiv({
      cls: "molbio-feature-library-pane molbio-feature-library-pane--builtin",
    });
    this.builtinPaneEl = pane;

    pane.createEl("p", {
      cls: "molbio-feature-library-builtin-hint molbio-modal-hint",
      text: `Auto-annotate scans against these ${BUILT_IN_FEATURES.length} built-in signatures. They ship with MolBio and cannot be edited; add your own under the Custom tab.`,
    });

    const bodyContainer = pane.createDiv({
      cls: "molbio-feature-library-body molbio-feature-library-body--builtin",
    });
    this.buildBuiltInTable(bodyContainer);
  }

  private buildBuiltInTable(container: HTMLElement): void {
    container.empty();
    const table = container.createEl("table", {
      cls: "molbio-feature-library-table molbio-feature-library-table--builtin",
    });
    const thead = table.createEl("thead");
    const headerRow = thead.createEl("tr");
    // the fixed layout takes column widths from this row, so the swatch column is sized here.
    headerRow.createEl("th", { cls: "molbio-feature-library-swatch-cell" });
    headerRow.createEl("th", { text: "Name", cls: "molbio-feature-library-name" });
    headerRow.createEl("th", { text: "Type", cls: "molbio-feature-library-type" });
    headerRow.createEl("th", { text: "Length", cls: "molbio-feature-library-length" });
    headerRow.createEl("th", { text: "Sequence", cls: "molbio-feature-library-seq--builtin" });
    headerRow.createEl("th", { text: "Description", cls: "molbio-feature-library-desc" });

    const tbody = table.createEl("tbody");
    for (const feature of BUILT_IN_FEATURES) {
      this.buildBuiltInRow(tbody, feature);
    }
  }

  private buildBuiltInRow(
    tbody: HTMLTableSectionElement,
    feature: LibraryFeature,
  ): void {
    const tr = tbody.createEl("tr", { cls: "molbio-feature-library-row" });

    // Color swatch
    const swatchTd = tr.createEl("td", {
      cls: "molbio-feature-library-swatch-cell",
    });
    const swatch = swatchTd.createDiv({ cls: "molbio-feature-library-swatch" });
    swatch.style.backgroundColor = swatchColor(feature);
    const swatchLabel = feature.color ? feature.color : `type: ${feature.type}`;
    swatch.setAttribute("aria-description", swatchLabel);
    swatch.dataset.molbioSwatchLabel = swatchLabel;

    tr.createEl("td", {
      text: feature.name,
      cls: "molbio-feature-library-name",
      attr: { "aria-description": feature.name, "data-full-text": feature.name },
    });
    tr.createEl("td", {
      text: feature.type,
      cls: "molbio-feature-library-type",
      attr: { "aria-description": feature.type, "data-full-text": feature.type },
    });
    tr.createEl("td", {
      text: `${feature.sequence.length} bp`,
      cls: "molbio-feature-library-length",
    });

    // Sequence is truncated visually without a native hover tooltip.
    const seqTd = tr.createEl("td", {
      cls: "molbio-feature-library-seq molbio-feature-library-seq--builtin",
    });
    const fullSeq = feature.sequence;
    const truncated = fullSeq.length > 24 ? fullSeq.slice(0, 21) + "…" : fullSeq;
    seqTd.textContent = truncated;
    seqTd.dataset.fullSequence = fullSeq;
    seqTd.setAttribute("aria-description", `${feature.name} sequence, ${fullSeq.length} bp`);

    const descTd = tr.createEl("td", { cls: "molbio-feature-library-desc" });
    const descText = feature.description ?? "";
    descTd.textContent =
      descText.length > 60 ? descText.slice(0, 57) + "…" : descText;
    if (descText) {
      descTd.dataset.fullText = descText;
      descTd.setAttribute("aria-description", descText);
    }
  }

  // ── Custom (CRUD) pane ──────────────────────────────────────────────────

  private buildCustomPane(parent: HTMLElement): void {
    const pane = parent.createDiv({
      cls: "molbio-feature-library-pane molbio-feature-library-pane--custom",
    });
    this.customPaneEl = pane;

    // ── Header toolbar ─────────────────────────────────────────────────────
    const toolbar = pane.createDiv({ cls: "molbio-feature-library-toolbar" });

    // Vocabulary. Canonical verbs:
    //   Add = append to a collection (this case: append feature to library).
    //   New = create a top-level object (plasmid, note).
    // "Add new" overlapped both buckets; "Add" is the cleaner verb here.
    createActionButton(toolbar, {
      text: "Add",
      cta: true,
      onClick: () => this.openAddDialog(),
    });

    const importContent = async (raw: string, format: "json" | "csv" | "tsv" | "auto", generation: number, session: number, reviewedExtras = false) => {
      try {
        let entries: unknown;
        if (format === "json") {
          const parsed: unknown = JSON.parse(raw);
          entries = Array.isArray(parsed) ? parsed
            : parsed && typeof parsed === "object" && "features" in parsed ? parsed.features : undefined;
        } else {
          const table = inspectFeatureLibraryTable(raw, format);
          entries = table.entries;
          if (table.ignoredColumns.length && !reviewedExtras) {
            const choice = await selectDialog(this.app, { title: "Review ignored columns", message: `The import will ignore: ${table.ignoredColumns.join(", ")}.`, choices: ["Import and ignore these columns"], submitText: "Import", cancelText: "Cancel" });
            if (choice === null || generation !== this.importGeneration || !this.isModalSessionCurrent(session)) return;
          }
        }
          if (!Array.isArray(entries)) throw new Error("Expected a JSON array of features");
          const valid = entries.map((item, index) =>
            normalizeImportedLibraryFeature(item, index),
          );
          const normalizedValid = sanitizeLibraryFeatures(valid);
          if (normalizedValid.length !== valid.length) {
            throw new Error("One or more normalized feature entries did not pass persistence validation");
          }
          if (valid.length === 0)
            throw new Error("No valid feature entries found in file");

          if (!(this.plugin)?.settings) return;
          // Resolve duplicate decisions against a private snapshot. Mutating
          // live settings one entry at a time while awaiting conflict dialogs
          // would leave a partially applied, unsaved library in memory if the
          // modal closed or a later step failed.
          const baseline = getCustomFeatures(this.plugin);
          const baselineFingerprint = JSON.stringify(baseline);
          const lib = baseline.map((entry) => ({ ...entry }));

          // Walk each imported entry through the shared
          // `resolveDuplicateName` helper so users can choose per-entry
          // whether to use-existing, replace, rename, or skip. Silently appended
          // duplicates would confuse the auto-annotate engine (multiple library
          // entries with the same name).
          let added = 0;
          let replaced = 0;
          let renamed = 0;
          let skipped = 0;
          for (const entry of normalizedValid) {
            const resolution = await resolveDuplicateName(this.app, entry.name, lib, {
              contextLabel: "the feature library",
            });
            if (
              generation !== this.importGeneration
              || !this.isModalSessionCurrent(session)
            ) return;
            if (resolution.action === "cancel") {
              notify.ok("Import cancelled. No annotations were saved.");
              return;
            }
            if (resolution.action === "use-existing") {
              skipped += 1;
              continue;
            }
            if (resolution.action === "replace") {
              const lower = entry.name.trim().toLowerCase();
              const matchIdx = lib.findIndex(
                (e) => e.name.trim().toLowerCase() === lower,
              );
              if (matchIdx >= 0) {
                // carry the existing uuid through the
                // replace so the slot's identity is preserved across the
                // swap (otherwise a stale uuid in any in-flight open
                // EditFeatureModal would orphan).
                const existingUuid = lib[matchIdx].uuid;
                lib[matchIdx] = { ...entry, uuid: existingUuid };
                replaced += 1;
              } else {
                lib.push(entry);
                added += 1;
              }
              continue;
            }
            // rename — possibly auto-suffixed
            const wasRenamed = resolution.newName !== entry.name.trim();
            lib.push({ ...entry, name: resolution.newName });
            if (wasRenamed) renamed += 1;
            else added += 1;
          }
          // assign uuids to any imported entries that
          // arrived without one (most JSON exports won't carry uuids).
          const committedLibrary = sanitizeLibraryFeatures(lib);
          if (committedLibrary.length !== lib.length) {
            throw new Error("One or more imported entries failed final persistence validation");
          }
          if (
            generation !== this.importGeneration
            || !this.isModalSessionCurrent(session)
          ) return;

          // CAS against the library observed before the first conflict
          // dialog. A concurrent add/edit/delete must not be overwritten by
          // this import's older snapshot.
          const current = getCustomFeatures(this.plugin);
          if (JSON.stringify(current) !== baselineFingerprint) {
            notify.warn("The annotation library changed during import. No imported entries were saved; review the latest library and try again.");
            return;
          }

          (this.plugin).settings.customFeatures = committedLibrary;
          try {
            await (this.plugin).saveSettings();
          } catch (err) {
            // Roll back only while our staged array is still authoritative;
            // never overwrite a newer operation that replaced it meanwhile.
            if ((this.plugin).settings.customFeatures === committedLibrary) {
              (this.plugin).settings.customFeatures = current;
              // A tab switch or an earlier import may have drawn the unsaved records.
              if (this.isModalSessionCurrent(session)) this.refresh();
            }
            throw err;
          }
          // Saved: report it and show it even if a newer import started meanwhile.
          if (!this.isModalSessionCurrent(session)) return;

          const summaryParts: string[] = [];
          if (added) summaryParts.push(`${added} added`);
          if (renamed) summaryParts.push(`${renamed} renamed`);
          if (replaced) summaryParts.push(`${replaced} replaced`);
          if (skipped) summaryParts.push(`${skipped} skipped`);
          notify.ok(`Imported ${valid.length} feature${valid.length === 1 ? "" : "s"}: ${summaryParts.join(", ")}.`);
          this.refresh();
      } catch (err: unknown) {
        if (generation === this.importGeneration && this.isModalSessionCurrent(session)) notify.error("Import annotation library", err);
      }
    };
    const tableImport = pane.createEl("details", { cls: "molbio-feature-library-paste-details" });
    tableImport.createEl("summary", { text: "Paste or drop an annotation table" });
    const sheetChooser = tableImport.createDiv();
    const importFile = async (file: File) => {
      const session = this.captureModalSession();
      const generation = ++this.importGeneration;
      sheetChooser.empty();
      if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_FEATURE_LIBRARY_IMPORT_BYTES) {
        notify.warn(`${file.name} is too large or invalid (limit ${MAX_FEATURE_LIBRARY_IMPORT_BYTES.toLocaleString()} bytes).`);
        return;
      }
      const extension = file.name.toLowerCase().match(/\.([^.]+)$/)?.[1];
      if (!extension || !["json", "csv", "tsv", "txt", "xlsx"].includes(extension)) {
        notify.warn("Unsupported annotation library file. Choose JSON, CSV, TSV, TXT, or XLSX.");
        return;
      }
      try {
        if (extension !== "json") {
          const result = await readTabularFile(file);
          if (generation !== this.importGeneration || !this.isModalSessionCurrent(session)) return;
          if (result.kind === "text") {
            if (generation !== this.importGeneration || !this.isModalSessionCurrent(session)) return;
            await importContent(result.text, extension === "txt" ? "auto" : extension as "csv" | "tsv", generation, session);
            return;
          }
          const workbook = result.workbook;
          const visible = workbook.sheets.map((sheet, index) => ({ sheet, index })).filter(({ sheet }) => !sheet.hidden);
          if (!visible.length) throw new Error("The workbook has no visible sheets.");
          const loadSheet = async (index: number) => {
            try {
              const sheet = await workbook.readSheet(index);
              if (generation !== this.importGeneration || !this.isModalSessionCurrent(session)) return;
              if (!sheet.rows.length) throw new Error("The selected worksheet is empty.");
              tableImport.open = true;
              sheetChooser.empty();
              sheetChooser.createEl("p", { text: `Sheet "${workbook.sheets[index].name}": choose the header row, then review the import.` });
              let view = worksheetColumnView(sheet, false);
              const header = sheetChooser.createEl("select", { attr: { "aria-label": "Annotation worksheet header row" } });
              const populateHeaders = (selected?: string) => {
                header.empty();
                for (const row of view.rows.slice(0, 500)) header.createEl("option", { value: String(row.rowNumber), text: `Row ${row.rowNumber}${row.hidden ? " (hidden)" : ""}: ${row.cells.slice(0, 5).join(" | ").slice(0, 150)}` });
                if (selected !== undefined) header.value = selected;
              };
              populateHeaders();
              const headerNumber = sheetChooser.createEl("input", { type: "number", attr: { "aria-label": "Annotation worksheet header row number", min: "1", placeholder: "Worksheet row number" } });
              headerNumber.value = header.value;
              const headerDisclosure = sheetChooser.createEl("p");
              const rowScope = sheetChooser.createEl("select", { attr: { "aria-label": "Annotation worksheet rows" } });
              rowScope.hidden = true;
              const hiddenDisclosure = sheetChooser.createEl("p");
              rowScope.createEl("option", { value: "visible", text: "Visible rows only" });
              rowScope.createEl("option", { value: "all", text: "All rows, including hidden" });
              const columnScope = sheetChooser.createEl("select", { attr: { "aria-label": "Annotation worksheet columns" } });
              columnScope.hidden = !sheet.hiddenColumns?.length;
              const hiddenColumns = sheet.hiddenColumns?.length ?? 0;
              if (hiddenColumns) sheetChooser.createEl("p", { text: `${hiddenColumns} hidden column${hiddenColumns === 1 ? "" : "s"} in this worksheet.` });
              columnScope.createEl("option", { value: "visible", text: "Visible columns only" });
              columnScope.createEl("option", { value: "all", text: `All columns, including ${sheet.hiddenColumns?.length ?? 0} hidden` });
              const selectedHeader = () => {
                const row = Number(headerNumber.value);
                if (!view.rows.some(item => item.rowNumber === row)) throw new Error("Choose a populated worksheet row for the header.");
                return row;
              };
              const checkCells = (rowNumber: number) => {
                const head = view.rows.find(row => row.rowNumber === rowNumber)!;
                for (const row of view.rows) {
                  if (row.rowNumber < rowNumber || (row.rowNumber > rowNumber && row.hidden && rowScope.value !== "all")) continue;
                  for (const error of row.errors ?? []) {
                    if (row === head || isFeatureLibraryColumn(head.cells[error.column] ?? "")) throw new Error(`Worksheet cell ${error.address} contains Excel error ${error.value}.`);
                  }
                }
              };
              const summary = sheetChooser.createDiv({ attr: { role: "status", "aria-live": "polite" } });
              const confirm = createActionButton(sheetChooser, { text: "Import worksheet rows", onClick: () => {
                try {
                  const rowNumber = selectedHeader();
                  checkCells(rowNumber);
                  const csv = worksheetToCsv(view, rowNumber, rowScope.value === "all");
                  const table = inspectFeatureLibraryTable(csv, "csv");
                  table.entries.forEach((row, i) => normalizeImportedLibraryFeature(row, i));
                  if (!table.entries.length) throw new Error("No annotation rows found in the selected worksheet.");
                  confirm.disabled = true;
                  void importContent(csv, "csv", generation, session, true).finally(() => {
                    if (generation === this.importGeneration && this.isModalSessionCurrent(session)) sheetChooser.empty();
                  });
                } catch (err) { notify.error("Import worksheet", err); }
              } });
              const updateSummary = () => {
                try {
                  const rowNumber = selectedHeader();
                  const hidden = view.rows.filter(row => row.rowNumber > rowNumber && row.hidden).length;
                  rowScope.hidden = hidden === 0;
                  hiddenDisclosure.textContent = hidden ? `${hidden} hidden data row${hidden === 1 ? "" : "s"}; ${rowScope.value === "all" ? "all rows included" : "visible rows only"}.` : "";
                  headerDisclosure.textContent = view.rows.find(row => row.rowNumber === rowNumber)?.hidden ? "The selected header row is hidden; it is used as the header." : "";
                  checkCells(rowNumber);
                  const table = inspectFeatureLibraryTable(worksheetToCsv(view, rowNumber, rowScope.value === "all"), "csv");
                  table.entries.forEach((row, i) => normalizeImportedLibraryFeature(row, i));
                  if (!table.entries.length) throw new Error("No annotation rows found in the selected worksheet.");
                  summary.setText(`${table.entries.length} annotation row${table.entries.length === 1 ? "" : "s"} ready. ${table.ignoredColumns.length ? `Import will ignore columns: ${table.ignoredColumns.join(", ")}. ` : "No columns ignored. "}${sheet.warnings.filter(warning => !/cells contain Excel error values/i.test(warning)).join(" ")}`);
                  confirm.disabled = false;
                } catch (err) {
                  if (!sheet.rows.some(row => row.rowNumber === Number(headerNumber.value))) { rowScope.hidden = true; headerDisclosure.textContent = ""; hiddenDisclosure.textContent = ""; }
                  summary.setText(err instanceof Error ? err.message : String(err));
                  confirm.disabled = true;
                }
              };
              header.addEventListener("change", () => { headerNumber.value = header.value; updateSummary(); });
              const chooseHeaderNumber = () => { header.value = headerNumber.value; updateSummary(); };
              headerNumber.addEventListener("input", chooseHeaderNumber);
              headerNumber.addEventListener("change", chooseHeaderNumber);
              rowScope.addEventListener("change", updateSummary);
              columnScope.addEventListener("change", () => {
                view = worksheetColumnView(sheet, columnScope.value === "all");
                populateHeaders(headerNumber.value);
                updateSummary();
              });
              updateSummary();
              createActionButton(sheetChooser, { text: "Cancel", onClick: () => { if (generation === this.importGeneration) { this.importGeneration++; sheetChooser.empty(); } } });
            } catch (err) {
              if (generation === this.importGeneration && this.isModalSessionCurrent(session)) notify.error(`Read ${file.name}`, err);
            }
          };
          if (visible.length === 1) {
            await loadSheet(visible[0].index);
          } else {
            tableImport.open = true;
            sheetChooser.createEl("p", { text: `${visible.length} visible sheets in ${file.name}. Choose the sheet containing annotations.` });
            const select = sheetChooser.createEl("select", { attr: { "aria-label": "Annotation worksheet" } });
            select.createEl("option", { value: "", text: "Choose a sheet" });
            for (const { sheet, index } of visible) select.createEl("option", { value: String(index), text: sheet.name });
            const chooseSheet = createActionButton(sheetChooser, { text: "Import selected sheet", onClick: () => {
              if (!select.value) { notify.warn("Choose a worksheet first."); return; }
              chooseSheet.disabled = true;
              void loadSheet(Number(select.value)).finally(() => { chooseSheet.disabled = false; });
            } });
            createActionButton(sheetChooser, { text: "Cancel", onClick: () => { if (generation === this.importGeneration) { this.importGeneration++; sheetChooser.empty(); } } });
          }
          return;
        }
        const reader = new FileReader();
        this.activeFileReaders.add(reader);
        reader.onloadend = () => { this.activeFileReaders.delete(reader); };
        reader.onload = () => {
          if (generation !== this.importGeneration || !this.isModalSessionCurrent(session)) return;
          if (typeof reader.result !== "string") { notify.warn("File did not contain readable text."); return; }
          void importContent(reader.result, "json", generation, session);
        };
        reader.onerror = () => {
          if (generation === this.importGeneration && this.isModalSessionCurrent(session)) notify.error(`Read ${file.name}`, reader.error ?? new Error("unknown error"));
        };
        reader.readAsText(file);
      } catch (err) {
        if (generation === this.importGeneration && this.isModalSessionCurrent(session)) notify.error(`Read ${file.name}`, err);
      }
    };
    const fileInput = toolbar.createEl("input", {
      type: "file", attr: { accept: ".json,.csv,.tsv,.txt,.xlsx", style: "display:none", "aria-hidden": "true" },
    });
    fileInput.addEventListener("change", () => {
      const file = fileInput.files?.[0];
      fileInput.value = "";
      if (file) void importFile(file);
    });
    const importBtn = createActionButton(toolbar, { text: "Import", onClick: () => fileInput.click() });
    importBtn.setAttribute("aria-description", "Import annotations from JSON, CSV, TSV, TXT, or XLSX");
    importBtn.dataset.fullText = "Import annotations from JSON, CSV, TSV, TXT, or XLSX";
    tableImport.createDiv({ text: "Drop one JSON, CSV, TSV, TXT, or XLSX file here" });
    const dropHost = this.contentEl;
    const dragover = (event: DragEvent) => {
      if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
    };
    const drop = (event: DragEvent) => {
      const files = event.dataTransfer?.files;
      if (!files?.length) return;
      event.preventDefault();
      event.stopPropagation();
      if (files.length === 1) void importFile(files[0]);
      else notify.warn("Drop one annotation library file at a time.");
    };
    this.dropCleanup?.();
    dropHost.addEventListener("dragover", dragover);
    dropHost.addEventListener("drop", drop);
    this.dropCleanup = () => { dropHost.removeEventListener("dragover", dragover); dropHost.removeEventListener("drop", drop); };
    const paste = tableImport.createEl("textarea", { attr: { "aria-label": "Paste annotation table", placeholder: "Paste a CSV or spreadsheet table with headers" } });
    createActionButton(tableImport, { text: "Import pasted table", onClick: () => {
      sheetChooser.empty();
      const session = this.captureModalSession();
      const generation = ++this.importGeneration;
      void importContent(paste.value, "auto", generation, session);
    } });

    // buildTable sets their disabled state on each render.
    this.exportBtns = [
      createActionButton(toolbar, { text: "Export JSON", onClick: viewAction("Export JSON", () => this.exportJson()) }),
      createActionButton(toolbar, { text: "Export CSV", onClick: viewAction("Export CSV", () => this.exportCsv()) }),
    ];

    // ── Table / empty state ────────────────────────────────────────────────
    const bodyContainer = pane.createDiv({
      cls: "molbio-feature-library-body molbio-feature-library-body--custom",
    });
    this.buildTable(bodyContainer);
  }

  // ── Table rendering ──────────────────────────────────────────────────────

  private buildTable(container: HTMLElement): void {
    container.empty();
    const features = getCustomFeatures(this.plugin);
    // Every change re-renders the table, so the exports follow the record count.
    for (const btn of this.exportBtns) btn.disabled = !features.length;

    if (features.length === 0) {
      const empty = container.createDiv({ cls: "molbio-modal-empty-state" });
      const iconEl = empty.createDiv({ cls: "molbio-library-empty-icon" });
      setIcon(iconEl, "dna");
      empty.createEl("p", {
        text: "No custom annotations.",
        cls: "molbio-modal-empty-state-title",
      });
      empty.createEl("p", {
        text: "Use Add to create one.",
        cls: "molbio-modal-empty-state-desc",
      });
      // The toolbar "Add new" button is the single primary action for this modal,
      // so the empty state carries no duplicate "+ Add feature" CTA (two competing
      // primary CTAs at different visual weights for the same operation).
      this.tableBody = null;
      return;
    }

    const table = container.createEl("table", { cls: "molbio-feature-library-table" });

    const thead = table.createEl("thead");
    const headerRow = thead.createEl("tr");
    // the fixed layout takes column widths from this row, so the swatch column is sized here.
    headerRow.createEl("th", { cls: "molbio-feature-library-swatch-cell" });
    headerRow.createEl("th", { text: "Name", cls: "molbio-feature-library-name" });
    headerRow.createEl("th", { text: "Type", cls: "molbio-feature-library-type" });
    headerRow.createEl("th", { text: "Length", cls: "molbio-feature-library-length" });
    headerRow.createEl("th", { text: "Description", cls: "molbio-feature-library-desc" });
    headerRow.createEl("th", { text: "" }); // actions

    const tbody = table.createEl("tbody");
    this.tableBody = tbody;
    this.populateRows(tbody, features);
  }

  private populateRows(tbody: HTMLTableSectionElement, features: LibraryFeature[]): void {
    tbody.empty();
    // Rows are keyed by feature.uuid for stable
    // edit/delete addressing. `getCustomFeatures` already lazily ensures
    // every entry has a uuid, but we double-check here so a malformed
    // (uuid-less) entry never silently routes to index 0.
    for (const feature of features) {
      this.buildRow(tbody, feature);
    }
  }

  private buildRow(
    tbody: HTMLTableSectionElement,
    feature: LibraryFeature,
  ): void {
    const tr = tbody.createEl("tr", { cls: "molbio-feature-library-row" });

    // Color swatch
    const swatchTd = tr.createEl("td", { cls: "molbio-feature-library-swatch-cell" });
    const swatch = swatchTd.createDiv({ cls: "molbio-feature-library-swatch" });
    swatch.style.backgroundColor = swatchColor(feature);
    const swatchLabel = feature.color ? feature.color : `type: ${feature.type}`;
    swatch.setAttribute("aria-description", swatchLabel);
    swatch.dataset.molbioSwatchLabel = swatchLabel;

    // Name
    tr.createEl("td", {
      text: feature.name,
      cls: "molbio-feature-library-name",
      attr: { "aria-description": feature.name, "data-full-text": feature.name },
    });

    // Type
    tr.createEl("td", { text: feature.type, cls: "molbio-feature-library-type" });

    // Length
    tr.createEl("td", {
      text: `${feature.sequence.length} bp`,
      cls: "molbio-feature-library-length",
    });

    // Description (truncated)
    const descTd = tr.createEl("td", { cls: "molbio-feature-library-desc" });
    const descText = feature.description ?? "";
    descTd.textContent = descText.length > 60 ? descText.slice(0, 57) + "…" : descText;
    if (descText) {
      descTd.dataset.fullText = descText;
      descTd.setAttribute("aria-description", descText);
    }

    // Action buttons
    const actionTd = tr.createEl("td", { cls: "molbio-feature-library-actions" });

    // capture the uuid in the click handler closure. If
    // `feature.uuid` is somehow missing (unmigrated entry that slipped past
    // getCustomFeatures), the click silently no-ops with a notice rather
    // than mutating by index.
    const featureUuid = feature.uuid;
    const featureNameAtRender = feature.name;
    const featureAtRender = featureRecordKey(feature);

    const editBtn = createActionButton(actionTd, {
      // Lucide glyph (matches the rest of the surface) instead of
      // an emoji text node — emoji render inconsistently across platforms and
      // ignore the icon-color token. setIcon mounts an <svg> below.
      text: "",
      cls: "molbio-feature-library-edit-btn",
      onClick: () => {
        if (!featureUuid) {
          notify.warn("Cannot edit this feature — it is missing a stable identifier. Please re-open the modal.");
          return;
        }
        this.openEditDialog(featureUuid);
      },
    });
    setIcon(editBtn, "pencil");
    const editLabelId = nextFeatureLibraryControlId("edit-label");
    editBtn.setAttribute("aria-labelledby", editLabelId);
    editBtn.createSpan({
      cls: "molbio-sr-only",
      text: `Edit ${feature.name}`,
      attr: { id: editLabelId },
    });

    const deleteBtn = createActionButton(actionTd, {
      // Lucide glyph instead of an emoji text node (see editBtn).
      text: "",
      cls: "molbio-feature-library-delete-btn",
      danger: true,
      onClick: () => {
        if (!featureUuid) {
          notify.warn("Cannot delete this feature — it is missing a stable identifier. Please re-open the modal.");
          return;
        }
        if (!deleteArmed) {
          deleteArmed = true;
          deleteBtn.classList.add("is-armed");
          deleteLabel.setText(`Confirm delete ${featureNameAtRender}`);
          notify.warn(`Click delete again to confirm removal of "${featureNameAtRender}".`);
          if (typeof window !== "undefined") {
            deleteArmTimer = window.setTimeout(() => {
              if (!deleteBtn.isConnected) return;
              deleteArmed = false;
              deleteBtn.classList.remove("is-armed");
              deleteLabel.setText(`Delete ${featureNameAtRender}`);
            }, 4_000);
          }
          return;
        }

        if (deleteArmTimer !== null && typeof window !== "undefined") {
          window.clearTimeout(deleteArmTimer);
          deleteArmTimer = null;
        }
        deleteBtn.disabled = true;
        deleteBtn.setAttribute("aria-busy", "true");
        void this.deleteFeature(featureUuid, featureNameAtRender, featureAtRender).then((deleted) => {
          if (deleted || !deleteBtn.isConnected) return;
          deleteArmed = false;
          deleteBtn.disabled = false;
          deleteBtn.removeAttribute("aria-busy");
          deleteBtn.classList.remove("is-armed");
          deleteLabel.setText(`Delete ${featureNameAtRender}`);
          deleteBtn.focus({ preventScroll: true });
        });
      },
    });
    let deleteArmed = false;
    let deleteArmTimer: number | null = null;
    setIcon(deleteBtn, "trash-2");
    const deleteLabelId = nextFeatureLibraryControlId("delete-label");
    deleteBtn.setAttribute("aria-labelledby", deleteLabelId);
    const deleteLabel = deleteBtn.createSpan({
      cls: "molbio-sr-only",
      text: `Delete ${feature.name}`,
      attr: { id: deleteLabelId },
    });
  }

  // ── Refresh helpers ──────────────────────────────────────────────────────

  private refresh(): void {
    this.updateSubtitle();
    // Re-build the body in-place
    const bodyContainer = this.customPaneEl?.querySelector(
      ".molbio-feature-library-body--custom",
    ) as HTMLElement | null;
    if (bodyContainer) this.buildTable(bodyContainer);
  }

  private updateSubtitle(): void {
    if (!this.subtitleEl) return;
    const customCount = getCustomFeatures(this.plugin).length;
    const builtinCount = BUILT_IN_FEATURES.length;
    // Canonical subtitle pattern: italic WHY copy that leads with rationale,
    // not a period-mashed WHY+STAT. The stat moves to a separate count span
    // with a middle-dot separator (matches the rest of the modal surface).
    this.subtitleEl.empty();

    if (this.modeConfig.showTabs) {
      // When both tabs are present, the subtitle has to
      // narrate the WHY for *both* surfaces without leaning on either one
      // (the user can flip between them at will).
      this.subtitleEl.createSpan({
        // No period before the middle-dot stat —
        // matches the "not a period-mashed WHY+STAT" pattern documented above.
        text: "Built-in and custom auto-annotate signatures",
      });
      this.subtitleEl.createSpan({
        cls: "molbio-feature-library-subtitle-count",
        text: ` · ${builtinCount} built-in · ${customCount} custom`,
      });
      return;
    }

    if (this.modeConfig.showBuiltIn && !this.modeConfig.showCustom) {
      this.subtitleEl.createSpan({
        // See canonical-pattern comment above.
        text: "Built-in auto-annotate signatures",
      });
      this.subtitleEl.createSpan({
        cls: "molbio-feature-library-subtitle-count",
        text: ` · ${builtinCount} built-in annotation${builtinCount === 1 ? "" : "s"}`,
      });
      return;
    }

    // mode === "custom" (default)
    // "Define" is one of the retired verbs (overlaps Add/New).
    // The canonical phrasing for "add to the library" uses Add.
    this.subtitleEl.createSpan({
      // See canonical-pattern comment above.
      text: "Custom auto-annotate signatures",
    });
    this.subtitleEl.createSpan({
      cls: "molbio-feature-library-subtitle-count",
      text: ` · ${customCount} custom annotation${customCount === 1 ? "" : "s"}`,
    });
  }

  // ── CRUD actions ─────────────────────────────────────────────────────────

  /**
   * one-shot migration trigger. `getCustomFeatures` already
   * lazily assigns uuids on read (in-memory only). This method ensures the
   * uuids reach disk by saving settings if any migration happened. Idempotent
   * — subsequent calls are a no-op because every entry already has a uuid.
   *
   * Best-effort; failure to save logs but does not block UI. The next
   * mutation (add/edit/delete/import/export) will save again anyway.
   */
  private async ensureFeatureUuidsMigrated(): Promise<void> {
    if (!(this.plugin)?.settings) return;
    const lib = ((this.plugin).settings.customFeatures as LibraryFeature[] | undefined) ?? [];
    if (lib.length === 0) return;
    const migrated = ensureFeatureUuids(lib);
    if (migrated) {
      try {
        await (this.plugin).saveSettings();
      } catch (err) {
        // Don't block the UI on this; log the failure.
        console.warn("[molbio] could not save custom feature ids:", err);
      }
    }
  }

  private openAddDialog(): void {
    new EditFeatureModal(this.app, this.plugin, null, async (feature) => {
      if (!(this.plugin)?.settings) return false;
      if (!(this.plugin).settings.customFeatures)
        (this.plugin).settings.customFeatures = [];
      const lib = (this.plugin).settings.customFeatures as LibraryFeature[];

      // Block silent duplicate-name additions. Routes
      // through the shared `resolveDuplicateName` helper so this modal,
      // create-feature-modal, and add-feature-modal share the conflict UX.
      const resolution = await resolveDuplicateName(this.app, feature.name, lib, {
        contextLabel: "the feature library",
      });
      if (resolution.action === "cancel") return false;

      if (resolution.action === "use-existing") {
        this.refresh();
        return true;
      }

      const before = lib.map((entry) => ({ ...entry }));

      try {
        if (resolution.action === "replace") {
          const lower = feature.name.trim().toLowerCase();
          const matchIdx = lib.findIndex(
            (e) => e.name.trim().toLowerCase() === lower,
          );
          if (matchIdx >= 0) {
            // carry the existing uuid through the replace so
            // edit/delete addressing stays stable across the swap.
            const existingUuid = lib[matchIdx].uuid;
            lib[matchIdx] = { ...feature, uuid: existingUuid };
          } else {
            // Defensive: shouldn't happen because `replace` only fires after
            // a collision, but fall through to append rather than swallow.
            lib.push(feature);
          }
        } else {
          // resolution.action === "rename" — apply the (possibly auto-suffixed)
          // name and append.
          lib.push({ ...feature, name: resolution.newName });
        }

        // Make sure every entry (including the new one)
        // has a stable uuid before persisting.
        ensureFeatureUuids(lib);
        await (this.plugin).saveSettings();
        this.refresh();
        return true;
      } catch (err) {
        (this.plugin).settings.customFeatures = before;
        throw err;
      }
    }).open();
  }

  /**
   * Edit a feature by stable uuid, not by array index.
   *
   * Capturing the array index at row-render time and mutating `current[index]`
   * on save would target the wrong row if another open FeatureLibraryModal
   * (different window) reordered the array, or a JSON import added/removed
   * entries.
   *
   * Instead, re-look-up by uuid inside the EditFeatureModal save callback.
   * If the entry was removed by a concurrent edit, surface a Notice and
   * refuse to commit (don't append the orphan back into the array).
   */
  private openEditDialog(uuid: string): void {
    const features = getCustomFeatures(this.plugin);
    const existing = features.find((f) => f.uuid === uuid);
    if (!existing) {
      // The row's uuid no longer exists — concurrent delete or migration
      // edge case. Refresh the table so it matches reality.
      notify.warn("Feature was removed elsewhere.");
      this.refresh();
      return;
    }

    const opened = { ...existing };
    const editableFields = ["name", "type", "sequence", "description", "color"] as const;
    type Field = typeof editableFields[number];
    const formValue = (feature: LibraryFeature, field: Field) => {
      const value = feature[field] ?? "";
      return field === "sequence" ? normalizeFeatureLibrarySequence(value) : value.trim();
    };
    const save = async (updated: LibraryFeature, approved?: Partial<Record<Field, string>>): Promise<boolean> => {
      const current = getCustomFeatures(this.plugin);
      const idx = current.findIndex((f) => f.uuid === uuid);
      if (idx === -1) {
        notify.warn(`Feature "${opened.name}" was removed elsewhere — edit not saved.`);
        this.refresh();
        return false;
      }
      const previous = current[idx];
      const merged = { ...previous };
      const conflicts: Field[] = [];
      for (const field of editableFields) {
        const draft = formValue(updated, field);
        const original = formValue(opened, field);
        const latest = formValue(previous, field);
        if (draft === original || draft === latest) continue;
        if (latest !== original && latest !== approved?.[field]) conflicts.push(field);
        Object.assign(merged, { [field]: updated[field] });
      }
      if (conflicts.length) {
        if (approved) {
          notify.warn("The annotation changed again. Review the latest values before saving.");
          return false;
        }
        const latestValues = Object.fromEntries(conflicts.map(field => [field, formValue(previous, field)]));
        const apply = await confirmDialog(this.app, {
          title: "Review conflicting annotation edits",
          message: "These fields changed after you opened the editor.",
          cancelText: "Keep editing",
          confirmText: "Apply my changes",
          content: el => {
            const list = el.createEl("dl");
            for (const field of conflicts) {
              list.createEl("dt", { text: field });
              list.createEl("dd", { text: `Saved: ${latestValues[field] || "(empty)"}` });
              list.createEl("dd", { text: `Your edit: ${formValue(updated, field) || "(empty)"}` });
            }
          },
        });
        if (!apply || !editor.contentEl.isConnected) return false;
        return save(updated, latestValues);
      }
      const duplicate = current.find((feature) =>
        feature.uuid !== uuid && feature.name.trim().toLowerCase() === merged.name.trim().toLowerCase(),
      );
      if (duplicate) {
        notify.warn(`An annotation named "${duplicate.name}" already exists. Choose a different name.`);
        return false;
      }
      current[idx] = merged;
      try {
        await (this.plugin).saveSettings();
        this.refresh();
        return true;
      } catch (err) {
        const library = getCustomFeatures(this.plugin);
        const slot = library.indexOf(merged);
        if (slot !== -1) library[slot] = previous;
        throw err;
      }
    };
    const editor = new EditFeatureModal(this.app, this.plugin, opened, save);
    editor.open();
  }

  /**
   * Delete a feature by stable uuid, not by array index.
   *
   * An index captured at row-render time would shift the
   * intended target out from under a concurrent reorder. We look up by uuid;
   * a concurrent delete silently no-ops with a Notice so the user knows what
   * happened. A record edited since its row was drawn is shown again and
   * needs a fresh confirmation.
   */
  private async deleteFeature(uuid: string, name: string, rendered: string): Promise<boolean> {
    const features = getCustomFeatures(this.plugin);
    const idx = features.findIndex((f) => f.uuid === uuid);
    if (idx === -1) {
      notify.warn(`"${name}" was already removed.`);
      this.refresh();
      return true;
    }
    if (featureRecordKey(features[idx]) !== rendered) {
      const changed = `The annotation changed. Nothing was deleted. Review "${features[idx].name}" before trying again.`;
      notify.warn(changed);
      this.announce(changed);
      this.refresh();
      // The refresh removed the focused button: focus moves to the same row's new Delete.
      this.tableBody?.rows[idx]?.querySelector<HTMLElement>(".molbio-feature-library-delete-btn")?.focus();
      return false;
    }
    const [removed] = features.splice(idx, 1);
    (this.plugin).settings.customFeatures = features;
    try {
      await (this.plugin).saveSettings();
      this.refresh();
      return true;
    } catch (err) {
      features.splice(idx, 0, removed);
      (this.plugin).settings.customFeatures = features;
      notify.error("Delete annotation", err);
      this.refresh();
      return false;
    }
  }

  private async exportCsv(): Promise<void> {
    try {
      const privacy = await prepareStandaloneExport(this.app);
      const features = privacy.records(getCustomFeatures(this.plugin), feature => JSON.stringify(feature));
      const csv = serializeFeatureLibraryCsv(features);
      await privacy.assertCurrent();
      const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = "feature-library.csv";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      notify.ok(`Exported ${features.length} annotation${features.length === 1 ? "" : "s"} to feature-library.csv.`);
      if (privacy.notices.size) notify.warn([...privacy.notices].join(" "));
    } catch (error) { notify.error("Export feature library CSV", error); }
  }

  private async exportJson(): Promise<void> {
    try {
      const privacy = await prepareStandaloneExport(this.app);
      const features = privacy.records(getCustomFeatures(this.plugin), feature => JSON.stringify(feature));
      const json = JSON.stringify(privacy.notices.size ? { features, leftOut: [...privacy.notices] } : features, null, 2);
      await privacy.assertCurrent();
      const blob = new Blob([json], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "feature-library.json";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      notify.ok(`Exported ${features.length} feature${features.length === 1 ? "" : "s"} to feature-library.json.`);
    } catch (error) { notify.error("Export feature library", error); }
  }

  onClose(): void {
    this.importGeneration++;
    this.dropCleanup?.();
    this.dropCleanup = undefined;
    for (const reader of this.activeFileReaders) {
      if (reader.readyState === FileReader.LOADING) reader.abort();
    }
    this.activeFileReaders.clear();
    this.tableBody = null;
    this.subtitleEl = null;
    this.customPaneEl = null;
    this.builtinPaneEl = null;
    this.exportBtns = [];
    this.contentEl.empty();
    super.onClose();
  }
}
