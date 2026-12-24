/**
 * restriction-heatmap-modal.ts — Restriction enzyme × plasmid cut-count heatmap.
 *
 * Header (top to bottom):
 *   1. Plasmid set picker — multi-select dropdown / chip toggles for every
 *      sequence-bearing plasmid in the active vault.
 *   2. Enzyme set picker — chips for the 12 commercial enzymes that ship as
 *      `COMMON_ENZYMES` plus a "+ Add" search box that pulls from the full
 *      `ALL_ENZYMES` list (≈204 entries).
 *   3. "Build" CTA.
 *
 * Body:
 *   - HTML <table>: rows = plasmids, cols = enzymes. Cells display cut count
 *     and are coloured by intensity. Clicking a cell opens the plasmid note
 *     via app.workspace.openLinkText().
 *   - Legend with the 5-step colour ramp (0 → 10+).
 *
 * The pure engine lives in `src/plasmid/restriction-heatmap.ts` — this file
 * is the thin Obsidian wrapper.
 */
import { App, setIcon } from "obsidian";
import { MolBioModal } from "./molbio-modal";
import { CreatePlasmidModal } from "./create-plasmid-modal";
import { notify } from "../util/notify";
import {
  ALL_ENZYMES,
  COMMON_ENZYMES,
  findEnzyme,
  resolveEnzymeSelectionDetailed,
} from "../plasmid/restrict";
import {
  buildRestrictionHeatmap,
  type RestrictionHeatmapResult,
} from "../plasmid/restriction-heatmap";
import { createActionButton, rafDebounce, showLoadingOverlay } from "./ui-utils";
import type { PersistedModalPlugin } from "./persisted-modal-plugin";
import { withBusyButton } from "./modal-utils";

// ────────────────────────────────────────────────────────────────────────────
// Plugin contract for viewer-state persistence
// ────────────────────────────────────────────────────────────────────────────

/** Snapshot persisted across sessions. HTML table viewer — no positions; just
 *  the picked plasmid + enzyme sets. */
export interface PersistedRestrictionHeatmapViewerState {
  selectedPlasmids: string[];
  selectedEnzymes: string[];
  cacheKey?: string;
  version: 1;
  savedAt: number;
}

export type RestrictionHeatmapModalPlugin = PersistedModalPlugin<"restrictionHeatmapViewerState", PersistedRestrictionHeatmapViewerState>;

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export interface HeatmapPlasmidEntry {
  /** Display name (also used to build the file link target). */
  name: string;
  /** Vault path (preferred when opening the note). */
  path?: string;
  /** Raw DNA sequence; rows whose sequence is missing are filtered before
   *  the modal opens, so any entry passed in here is guaranteed sequenced. */
  sequence: string;
  /** Circular topology flag. */
  circular: boolean;
}

export interface RestrictionHeatmapModalOptions {
  app: App;
  /** All sequence-bearing plasmids the user can pick from. */
  available: readonly HeatmapPlasmidEntry[];
  /** Optional names to pre-tick on open. */
  preselectedPlasmids?: readonly string[];
  /** Optional enzyme names to pre-tick on open (in addition to COMMON). */
  preselectedEnzymes?: readonly string[];
  /** Close the modal when a cell is clicked? Default: true. */
  closeOnCellOpen?: boolean;
  /** Optional plugin reference for cross-session persistence. */
  plugin?: RestrictionHeatmapModalPlugin | null;
}

// ────────────────────────────────────────────────────────────────────────────
// Implementation
// ────────────────────────────────────────────────────────────────────────────

const COMMON_ENZYME_NAMES: readonly string[] = COMMON_ENZYMES.map((e) => e.name);

export class RestrictionHeatmapModal extends MolBioModal {
  // `available` / `selectedPlasmids` / `selectedEnzymes` are zeroed in onClose to
  // drop references to potentially-large plasmid entries (full sequences) and
  // selection state. They are not `readonly` so the teardown assignments
  // compile; they are private and only mutated from inside the class.
  private available: HeatmapPlasmidEntry[];
  private readonly availableByName: Map<string, HeatmapPlasmidEntry>;
  private readonly closeOnCellOpen: boolean;
  private readonly plugin: RestrictionHeatmapModalPlugin | null;
  private readonly initialUnknownEnzymeWarnings: string[] = [];

  /** Currently ticked plasmid names (insertion order preserved by Set). */
  private selectedPlasmids: Set<string> = new Set();
  /** Currently ticked enzyme names. */
  private selectedEnzymes: Set<string> = new Set();

  // ── DOM refs (populated in onOpen) ─────────────────────────────────────
  private plasmidPickerEl!: HTMLElement;
  private plasmidCountEl!: HTMLElement;
  private enzymePickerEl!: HTMLElement;
  private enzymeChipsEl!: HTMLElement;
  private enzymeAddSearchEl!: HTMLInputElement;
  private enzymeAddResultsEl!: HTMLElement;
  private buildButtonEl!: HTMLButtonElement;
  private resetButtonEl: HTMLButtonElement | null = null;
  private bodyEl!: HTMLElement;
  private warningsEl!: HTMLElement;

  /** Chip elements keyed by enzyme name. */
  private readonly enzymeChipElements: Map<string, HTMLElement> = new Map();
  /** Plasmid checkbox elements keyed by plasmid name. */
  private readonly plasmidCheckboxes: Map<string, HTMLInputElement> = new Map();

  constructor(opts: RestrictionHeatmapModalOptions) {
    super(opts.app, { title: "Restriction heatmap" });
    this.available = [...opts.available];
    this.availableByName = new Map(this.available.map((p) => [p.name, p]));
    this.closeOnCellOpen = opts.closeOnCellOpen ?? true;
    this.plugin = opts.plugin ?? null;

    // Pre-fill enzyme selection: caller-supplied names win; if absent, prefer
    // the saved snapshot; if neither is present, fall back to the common 12.
    const saved = this.loadSavedSnapshot();
    const callerEnzymes = opts.preselectedEnzymes ?? null;
    if (callerEnzymes && callerEnzymes.length > 0) {
      for (const name of COMMON_ENZYME_NAMES) this.selectedEnzymes.add(name);
      const resolved = resolveEnzymeSelectionDetailed(callerEnzymes, []);
      for (const enzyme of resolved.enzymes) this.selectedEnzymes.add(enzyme.name);
      this.initialUnknownEnzymeWarnings.push(...resolved.unknownNames);
    } else if (saved && Array.isArray(saved.selectedEnzymes) && saved.selectedEnzymes.length > 0) {
      const resolved = resolveEnzymeSelectionDetailed(saved.selectedEnzymes, []);
      for (const enzyme of resolved.enzymes) this.selectedEnzymes.add(enzyme.name);
      this.initialUnknownEnzymeWarnings.push(...resolved.unknownNames);
    } else {
      for (const name of COMMON_ENZYME_NAMES) this.selectedEnzymes.add(name);
    }

    // Pre-fill plasmid selection: caller wins, then saved snapshot, then small-
    // library auto-tick.
    if (opts.preselectedPlasmids && opts.preselectedPlasmids.length > 0) {
      for (const raw of opts.preselectedPlasmids) {
        if (this.availableByName.has(raw)) this.selectedPlasmids.add(raw);
      }
    } else if (saved && Array.isArray(saved.selectedPlasmids) && saved.selectedPlasmids.length > 0) {
      for (const raw of saved.selectedPlasmids) {
        if (this.availableByName.has(raw)) this.selectedPlasmids.add(raw);
      }
    } else if (this.available.length <= 8) {
      // Small libraries: tick everything by default for instant preview.
      for (const p of this.available) this.selectedPlasmids.add(p.name);
    }
  }

  /** Read + validate the persisted viewer state. Invalid enzyme names are
   * retained as visible warnings while only resolved names enter the scan. */
  private loadSavedSnapshot(): PersistedRestrictionHeatmapViewerState | null {
    const saved = this.plugin?.settings?.restrictionHeatmapViewerState;
    if (!saved || saved.version !== 1) return null;
    if (!Array.isArray(saved.selectedPlasmids)) return null;
    if (!Array.isArray(saved.selectedEnzymes)) return null;
    return saved;
  }

  // ──────────────────────────────────────────────────────────────────────
  // Lifecycle
  // ──────────────────────────────────────────────────────────────────────

  onOpen(): void {
    super.onOpen();
    // Viz-with-canvas preset. The enzyme × plasmid heatmap needs more horizontal
    // room than Obsidian's default modal (~520px). The table is 30 enzymes wide by
    // default: open wide enough to show it, and tall enough that the body, its
    // header and the docked Close fit. Nearly the window's height, so the matrix
    // gets the room below the controls; the stylesheet keeps it below the top margin.
    this.setVizCanvasSize({ maxW: 1280, maxH: 860, vwFrac: 0.8, vhFrac: 0.88 });
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-rxh-modal");

    if (this.available.length === 0) {
      const empty = contentEl.createDiv({ cls: "molbio-modal-empty-state" });
      const iconHost = empty.createDiv({ cls: "molbio-library-empty-icon" });
      setIcon(iconHost, "grid");
      empty.createEl("h3", {
        text: "No sequenced plasmids.",
        cls: "molbio-modal-empty-state-title",
      });
      empty.createEl("p", {
        text: "Add a sequence to a plasmid, then reopen.",
        cls: "molbio-modal-empty-state-desc",
      });
      // Surface a "Create new plasmid…" CTA so users have a concrete next step
      // instead of just Close. Matches the "Not enough plasmids" CTA in
      // alignment-modal.ts (CreatePlasmidModal).
      const actionsEl = empty.createDiv({ cls: "molbio-modal-empty-state-actions" });
      const createBtn = createActionButton(actionsEl, {
        text: "Create plasmid",
        cta: true,
        onClick: () => {
          this.closeNow();
          new CreatePlasmidModal(this.app).open();
        },
      });
      const footer = contentEl.createDiv({ cls: "molbio-rxh-footer" });
      const closeBtn = footer.createEl("button", { text: "Close" });
      closeBtn.addEventListener("click", () => this.close());
      // Focus the primary CTA so keyboard users land on the action that
      // actually moves them forward.
      setTimeout(() => createBtn.focus(), 0);
      return;
    }

    this.buildHeader(contentEl);

    this.warningsEl = contentEl.createDiv({ cls: "molbio-rxh-warnings" });
    this.warningsEl.hide();
    if (this.initialUnknownEnzymeWarnings.length > 0) {
      this.renderWarnings(this.initialUnknownEnzymeWarnings.map(
        (name) => `Unknown enzyme "${name}" — it was not selected.`,
      ));
    }

    this.bodyEl = contentEl.createDiv({ cls: "molbio-rxh-body" });
    this.renderEmptyBody();

    const footer = contentEl.createDiv({ cls: "molbio-rxh-footer" });
    footer.createEl("button", { text: "Close" }).addEventListener("click", () => this.close());
    // Dock Close to the modal frame, outside the scrolling body, so the end of
    // the scroll area never cuts it.
    this.dockFooterToFrame(footer);

    // Build on Cmd/Ctrl+Enter for keyboard users.
    this.scope.register(["Mod"], "Enter", () => {
      this.buildButtonEl.click();
    });

    // If selections are pre-populated and non-empty, render immediately so the
    // modal opens with content, not just the picker.
    if (this.selectedPlasmids.size > 0 && this.selectedEnzymes.size > 0) {
      this.renderHeatmap();
    }

    // Initial focus: first plasmid checkbox when nothing is preselected;
    // otherwise the Build CTA so Cmd/Enter rebuilds straight away.
    setTimeout(() => {
      if (this.selectedPlasmids.size === 0) {
        const firstCheckbox = this.plasmidCheckboxes.values().next().value;
        if (firstCheckbox) {
          firstCheckbox.focus();
          return;
        }
      }
      this.buildButtonEl?.focus();
    }, 0);
  }

  onClose(): void {
    super.onClose();
    void this.persistToSettings();
    this.contentEl.empty();
    // Drop refs to potentially-large plasmid entries (each holds a full sequence
    // string) and selection sets so the modal's working memory is reclaimable as
    // soon as the user closes it. The DOM ref maps (enzymeChipElements,
    // plasmidCheckboxes) are also cleared so detached <button> / <input> nodes can
    // be GC'd.
    this.available = [];
    this.selectedPlasmids = new Set();
    this.selectedEnzymes = new Set();
    this.availableByName.clear();
    this.enzymeChipElements.clear();
    this.plasmidCheckboxes.clear();
  }

  // ──────────────────────────────────────────────────────────────────────
  // Persistence
  // ──────────────────────────────────────────────────────────────────────

  private async persistToSettings(): Promise<void> {
    const plugin = this.plugin;
    if (!plugin || typeof plugin.saveSettings !== "function") return;
    try {
      const selectedPlasmids = [...this.selectedPlasmids].sort();
      const selectedEnzymes = [...this.selectedEnzymes].sort();
      // Don't overwrite a useful snapshot with an empty selection.
      if (selectedPlasmids.length === 0 && selectedEnzymes.length === 0) return;
      plugin.settings.restrictionHeatmapViewerState = {
        selectedPlasmids,
        selectedEnzymes,
        cacheKey: computeRestrictionHeatmapCacheKey(selectedPlasmids, selectedEnzymes),
        version: 1,
        savedAt: Date.now(),
      };
      await plugin.saveSettings();
    } catch (err) {
      console.warn("[molbio] failed to persist restriction-heatmap viewer state:", err);
    }
  }

  private resetState(): void {
    this.selectedPlasmids.clear();
    this.selectedEnzymes.clear();
    for (const name of COMMON_ENZYME_NAMES) this.selectedEnzymes.add(name);
    if (this.available.length <= 8) {
      for (const p of this.available) this.selectedPlasmids.add(p.name);
    }
    if (this.plugin?.settings && this.plugin.settings.restrictionHeatmapViewerState !== undefined) {
      this.plugin.settings.restrictionHeatmapViewerState = undefined;
      void (async () => {
        try {
          await this.plugin?.saveSettings();
        } catch (err) {
          console.warn("[molbio] failed to clear restriction-heatmap viewer state:", err);
        }
      })();
    }
    // Re-render checkboxes + chips to reflect cleared state.
    this.syncPlasmidCheckboxes();
    this.refreshPlasmidCount();
    this.rebuildEnzymeChips();
    this.renderEmptyBody();
    notify.ok("Restriction heatmap viewer reset.");
  }

  // ──────────────────────────────────────────────────────────────────────
  // Header (plasmid picker, enzyme picker, build CTA)
  // ──────────────────────────────────────────────────────────────────────

  private buildHeader(parent: HTMLElement): void {
    const header = parent.createDiv({ cls: "molbio-rxh-header" });

    // ── Plasmid picker ───────────────────────────────────────────────────
    const plasmidSection = header.createDiv({ cls: "molbio-rxh-section" });
    const plasmidLabel = plasmidSection.createDiv({ cls: "molbio-rxh-section-header" });
    plasmidLabel.createEl("h4", { text: "Plasmids", cls: "molbio-rxh-section-title" });
    this.plasmidCountEl = plasmidLabel.createSpan({ cls: "molbio-rxh-section-count" });

    const plasmidActions = plasmidSection.createDiv({ cls: "molbio-rxh-quick-buttons" });
    const allBtn = plasmidActions.createEl("button", { text: "Select all", attr: { type: "button" } });
    allBtn.addEventListener("click", () => {
      for (const p of this.available) this.selectedPlasmids.add(p.name);
      this.syncPlasmidCheckboxes();
      this.refreshPlasmidCount();
    });
    const noneBtn = plasmidActions.createEl("button", { text: "Clear", attr: { type: "button" } });
    noneBtn.addEventListener("click", () => {
      this.selectedPlasmids.clear();
      this.syncPlasmidCheckboxes();
      this.refreshPlasmidCount();
    });
    const filterInput = plasmidActions.createEl("input", {
      type: "text",
      placeholder: "Filter plasmids…",
      cls: "molbio-rxh-filter-input",
    });
    filterInput.setAttribute("aria-label", "Filter plasmid list");

    this.plasmidPickerEl = plasmidSection.createDiv({ cls: "molbio-rxh-plasmid-picker" });
    this.plasmidPickerEl.setAttribute("role", "listbox");
    this.plasmidPickerEl.setAttribute("aria-multiselectable", "true");
    this.plasmidPickerEl.setAttribute("aria-label", "Plasmid picker");

    for (const p of this.available) {
      const row = this.plasmidPickerEl.createEl("label", { cls: "molbio-rxh-plasmid-row" });
      row.setAttribute("role", "option");
      row.setAttribute("data-name", p.name.toLowerCase());

      const cb = row.createEl("input", {
        type: "checkbox",
        cls: "molbio-rxh-plasmid-checkbox",
      });
      cb.checked = this.selectedPlasmids.has(p.name);
      cb.addEventListener("change", () => {
        if (cb.checked) this.selectedPlasmids.add(p.name);
        else this.selectedPlasmids.delete(p.name);
        row.setAttribute("aria-selected", cb.checked ? "true" : "false");
        this.refreshPlasmidCount();
      });
      row.setAttribute("aria-selected", cb.checked ? "true" : "false");

      this.plasmidCheckboxes.set(p.name, cb);

      const main = row.createSpan({ cls: "molbio-rxh-plasmid-name" });
      main.setText(p.name);

      const meta = row.createSpan({ cls: "molbio-rxh-plasmid-meta" });
      const lenKb = p.sequence.length >= 1000
        ? `${(p.sequence.length / 1000).toFixed(1)} kb`
        : `${p.sequence.length} bp`;
      meta.setText(`${lenKb} · ${p.circular ? "circular" : "linear"}`);
    }

    const debouncedFilter = rafDebounce(() => {
      const q = filterInput.value.trim().toLowerCase();
      for (const row of Array.from(this.plasmidPickerEl.children) as HTMLElement[]) {
        const name = row.getAttribute("data-name") ?? "";
        row.style.display = q === "" || name.includes(q) ? "" : "none";
      }
    });
    filterInput.addEventListener("input", debouncedFilter);

    this.refreshPlasmidCount();

    // ── Enzyme picker ────────────────────────────────────────────────────
    const enzymeSection = header.createDiv({ cls: "molbio-rxh-section" });
    const enzymeLabel = enzymeSection.createDiv({ cls: "molbio-rxh-section-header" });
    enzymeLabel.createEl("h4", { text: "Enzymes", cls: "molbio-rxh-section-title" });
    const enzymeCountEl = enzymeLabel.createSpan({ cls: "molbio-rxh-section-count" });

    const enzymeActions = enzymeSection.createDiv({ cls: "molbio-rxh-quick-buttons" });
    const commonBtn = enzymeActions.createEl("button", {
      text: "Common",
      attr: { type: "button" },
    });
    commonBtn.setAttribute("aria-label", "Common enzymes: reset selection");
    commonBtn.setAttribute("aria-description", "Reset to common enzymes");
    commonBtn.addEventListener("click", () => {
      this.selectedEnzymes.clear();
      for (const name of COMMON_ENZYME_NAMES) this.selectedEnzymes.add(name);
      this.rebuildEnzymeChips();
      updateEnzymeCount();
    });
    const clearBtn = enzymeActions.createEl("button", {
      text: "Clear",
      attr: { type: "button" },
    });
    clearBtn.addEventListener("click", () => {
      this.selectedEnzymes.clear();
      this.rebuildEnzymeChips();
      updateEnzymeCount();
    });

    this.enzymePickerEl = enzymeSection;
    this.enzymeChipsEl = enzymeSection.createDiv({ cls: "molbio-rxh-enzyme-chips" });
    this.enzymeChipsEl.setAttribute("role", "listbox");
    this.enzymeChipsEl.setAttribute("aria-multiselectable", "true");
    this.enzymeChipsEl.setAttribute("aria-label", "Selected enzymes");

    // Search-and-add: pulls from ALL_ENZYMES.
    const addRow = enzymeSection.createDiv({ cls: "molbio-rxh-enzyme-add" });
    const addLabel = addRow.createSpan({
      text: "Add",
      cls: "molbio-rxh-enzyme-add-label",
    });
    addLabel.setAttribute("aria-hidden", "true");

    this.enzymeAddSearchEl = addRow.createEl("input", {
      type: "text",
      placeholder: "Search enzymes…",
      cls: "molbio-rxh-enzyme-add-input",
    });
    this.enzymeAddSearchEl.setAttribute("aria-label", "Search additional enzymes");

    this.enzymeAddResultsEl = addRow.createDiv({ cls: "molbio-rxh-enzyme-add-results" });
    this.enzymeAddResultsEl.setAttribute("role", "listbox");
    this.enzymeAddResultsEl.setAttribute("aria-label", "Search results");

    const debouncedSearch = rafDebounce(() => {
      this.refreshEnzymeAddResults(updateEnzymeCount);
    });
    this.enzymeAddSearchEl.addEventListener("input", debouncedSearch);

    const updateEnzymeCount = () => {
      const n = this.selectedEnzymes.size;
      enzymeCountEl.setText(`${n} selected`);
    };
    updateEnzymeCount();

    this.rebuildEnzymeChips(updateEnzymeCount);

    // ── Build button ─────────────────────────────────────────────────────
    const ctaRow = header.createDiv({ cls: "molbio-rxh-cta-row" });
    // Route through createActionButton so the helper layers `molbio-action-btn`
    // for the shared focus-ring + radius tokens.
    this.buildButtonEl = createActionButton(ctaRow, {
      text: "Build",
      cta: true,
      onClick: () => void this.handleBuildClick(),
    });
    this.buildButtonEl.type = "button";

    // Reset chip. Hidden when persistence isn't wired.
    if (this.plugin) {
      const resetBtn = ctaRow.createEl("button", {
        cls: "molbio-rxh-reset",
        attr: {
          type: "button",
          "aria-label": "Reset restriction heatmap viewer",
          "aria-description": "Discard saved plasmid and enzyme selection.",
        },
      });
      const icon = resetBtn.createSpan({ cls: "molbio-rxh-reset-icon" });
      setIcon(icon, "rotate-ccw");
      resetBtn.createSpan({ text: "Reset" });
      resetBtn.addEventListener("click", () => this.resetState());
      this.resetButtonEl = resetBtn;
    }

    const hint = ctaRow.createSpan({ cls: "molbio-rxh-cta-hint" });
    hint.setText("Click a cell to open its plasmid.");
  }

  private refreshPlasmidCount(): void {
    const sel = this.selectedPlasmids.size;
    this.plasmidCountEl.setText(`${sel} of ${this.available.length} selected`);
  }

  private syncPlasmidCheckboxes(): void {
    for (const [name, cb] of this.plasmidCheckboxes) {
      const want = this.selectedPlasmids.has(name);
      if (cb.checked !== want) cb.checked = want;
      const row = cb.closest(".molbio-rxh-plasmid-row");
      if (row) row.setAttribute("aria-selected", want ? "true" : "false");
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Enzyme chip management
  // ──────────────────────────────────────────────────────────────────────

  private rebuildEnzymeChips(onChange?: () => void): void {
    this.enzymeChipsEl.empty();
    this.enzymeChipElements.clear();

    // Show common enzymes first (in canonical order), then any extras the
    // user has already added via the search box.
    const seen = new Set<string>();
    const commonOrdered: string[] = [];
    const extraOrdered: string[] = [];
    for (const name of COMMON_ENZYME_NAMES) {
      commonOrdered.push(name);
      seen.add(name);
    }
    for (const name of this.selectedEnzymes) {
      if (!seen.has(name)) {
        extraOrdered.push(name);
        seen.add(name);
      }
    }
    const ordered = [...commonOrdered, ...extraOrdered];

    let renderedCommon = 0;
    for (const name of ordered) {
      const enzyme = findEnzyme(name);
      if (!enzyme) continue;

      // Insert a subtle separator + label between the canonical common-enzyme block
      // and any user-added enzymes from the search box.
      const isExtra = !COMMON_ENZYME_NAMES.includes(name);
      if (isExtra && renderedCommon > 0 && this.enzymeChipsEl.querySelector(
        ".molbio-rxh-enzyme-chip-separator-label",
      ) === null) {
        this.enzymeChipsEl.createSpan({
          cls: "molbio-rxh-enzyme-chip-separator",
          attr: { "aria-hidden": "true" },
        });
        this.enzymeChipsEl.createSpan({
          cls: "molbio-rxh-enzyme-chip-separator-label",
          text: "added",
        });
      }
      if (!isExtra) renderedCommon++;

      const chip = this.enzymeChipsEl.createDiv({ cls: "molbio-rxh-enzyme-chip" });
      if (isExtra) chip.addClass("molbio-rxh-enzyme-chip--extra");
      chip.setAttribute("role", "option");
      chip.setAttribute("tabindex", "0");
      const isSelected = this.selectedEnzymes.has(name);
      chip.toggleClass("is-selected", isSelected);
      chip.setAttribute("aria-selected", isSelected ? "true" : "false");
      chip.setAttribute("data-full-text", `${enzyme.name} · ${enzyme.recognition}`);
      chip.setAttribute("aria-label", `${enzyme.name}, ${enzyme.recognition}`);

      chip.createSpan({ cls: "molbio-rxh-chip-name", text: enzyme.name });

      const toggle = () => {
        if (this.selectedEnzymes.has(name)) {
          this.selectedEnzymes.delete(name);
        } else {
          this.selectedEnzymes.add(name);
        }
        const nowSelected = this.selectedEnzymes.has(name);
        chip.toggleClass("is-selected", nowSelected);
        chip.setAttribute("aria-selected", nowSelected ? "true" : "false");
        if (onChange) onChange();
      };

      chip.addEventListener("click", toggle);
      chip.addEventListener("keydown", (ev: KeyboardEvent) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          toggle();
        }
      });

      this.enzymeChipElements.set(name, chip);
    }
  }

  private refreshEnzymeAddResults(onChange: () => void): void {
    const q = this.enzymeAddSearchEl.value.trim().toLowerCase();
    this.enzymeAddResultsEl.empty();
    if (q.length === 0) {
      this.enzymeAddResultsEl.hide();
      return;
    }

    // Filter ALL_ENZYMES → name match, exclude already-shown chips.
    const matches = ALL_ENZYMES.filter((enz) => {
      if (this.enzymeChipElements.has(enz.name)) return false;
      return enz.name.toLowerCase().includes(q) || enz.recognition.toLowerCase().includes(q);
    }).slice(0, 24); // Cap so the modal stays compact.

    if (matches.length === 0) {
      this.enzymeAddResultsEl.style.removeProperty("display");
      const empty = this.enzymeAddResultsEl.createDiv({ cls: "molbio-rxh-enzyme-add-empty" });
      empty.createDiv({ cls: "molbio-modal-empty-state-title", text: "No matches." });
      empty.createDiv({ cls: "molbio-modal-empty-state-desc", text: "Try a different search term." });
      return;
    }

    this.enzymeAddResultsEl.style.removeProperty("display");
    for (const enz of matches) {
      const item = this.enzymeAddResultsEl.createEl("button", {
        cls: "molbio-rxh-enzyme-add-item",
        attr: { type: "button" },
      });
      item.setAttribute("role", "option");
      item.createSpan({ cls: "molbio-rxh-chip-name", text: enz.name });
      item.createSpan({ cls: "molbio-rxh-chip-reco", text: enz.recognition });
      item.addEventListener("click", () => {
        this.selectedEnzymes.add(enz.name);
        this.enzymeAddSearchEl.value = "";
        this.enzymeAddResultsEl.empty();
        this.enzymeAddResultsEl.hide();
        this.rebuildEnzymeChips(onChange);
        onChange();
      });
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Heatmap rendering
  // ──────────────────────────────────────────────────────────────────────

  private renderEmptyBody(): void {
    this.bodyEl.empty();
    const empty = this.bodyEl.createDiv({
      cls: "molbio-modal-empty-state molbio-rxh-body-empty",
    });
    const iconHost = empty.createDiv({ cls: "molbio-library-empty-icon" });
    setIcon(iconHost, "grid");
    empty.createEl("h3", {
      cls: "molbio-modal-empty-state-title",
      text: "Pick plasmids and enzymes",
    });
    empty.createEl("p", {
      cls: "molbio-modal-empty-state-desc",
      text: "Pick plasmids and enzymes, then build.",
    });
  }

  /**
   * Click entry point for the "Build" CTA. Routes through
   * `withBusyButton` so the button shows a busy label/aria-busy while the
   * (synchronous) compute + render runs. A microtask boundary is awaited so
   * the spinner gets a frame to paint before the table render stalls the
   * main thread for large matrices.
   */
  private async handleBuildClick(): Promise<void> {
    if (this.selectedPlasmids.size === 0) {
      notify.warn("Pick at least one plasmid.");
      this.renderEmptyBody();
      return;
    }
    if (this.selectedEnzymes.size === 0) {
      notify.warn("Pick at least one enzyme.");
      this.renderEmptyBody();
      return;
    }
    await withBusyButton(this.buildButtonEl, "Building heatmap…", async () => {
      // Yield so the busy label + overlay can paint before the synchronous
      // matrix compute blocks the main thread.
      await new Promise((r) => setTimeout(r, 0));
      this.renderHeatmap();
      // The table is drawn below the pickers, out of view in a short window. Focus stays where it is.
      this.bodyEl.querySelector(".molbio-rxh-table-wrap")?.scrollIntoView?.({ block: "nearest" });
    });
  }

  private renderHeatmap(): void {
    if (this.selectedPlasmids.size === 0) {
      notify.warn("Pick at least one plasmid.");
      this.renderEmptyBody();
      return;
    }
    if (this.selectedEnzymes.size === 0) {
      notify.warn("Pick at least one enzyme.");
      this.renderEmptyBody();
      return;
    }

    const plasmidInputs = [...this.selectedPlasmids]
      .map((name) => this.availableByName.get(name))
      .filter((p): p is HeatmapPlasmidEntry => p !== undefined)
      .map((p) => ({ name: p.name, sequence: p.sequence, circular: p.circular }));

    const enzymeInputs = [...this.selectedEnzymes];

    // Wipe the body so the previous heatmap doesn't ghost behind the spinner.
    // The compute is synchronous but for large libraries (e.g. 50 plasmids ×
    // 30 enzymes) the table render alone can stutter, so we paint a debounced
    // overlay that auto-suppresses for sub-150ms cached scans.
    this.bodyEl.empty();
    const loading = showLoadingOverlay(this.bodyEl, {
      text: `Computing ${plasmidInputs.length}×${enzymeInputs.length} matrix…`,
    });

    const result = buildRestrictionHeatmap({
      plasmids: plasmidInputs,
      enzymes: enzymeInputs,
    });

    loading.update("Rendering heatmap…");
    loading.hide();

    this.renderWarnings([
      ...this.initialUnknownEnzymeWarnings.map(
        (name) => `Unknown enzyme "${name}" — it was not selected.`,
      ),
      ...result.warnings,
    ]);
    this.renderTable(result);
    // Persist on successful build so the same selections come back next session.
    void this.persistToSettings();
  }

  private renderWarnings(warnings: readonly string[]): void {
    this.warningsEl.empty();
    if (warnings.length === 0) {
      this.warningsEl.hide();
      return;
    }
    this.warningsEl.style.removeProperty("display");
    for (const w of warnings) {
      this.warningsEl.createDiv({ cls: "molbio-rxh-warning", text: w });
    }
  }

  private renderTable(result: RestrictionHeatmapResult): void {
    this.bodyEl.empty();

    if (result.plasmids.length === 0 || result.enzymes.length === 0) {
      this.renderEmptyBody();
      return;
    }

    // Summary bar.
    const sum = this.bodyEl.createDiv({ cls: "molbio-rxh-summary" });
    const uniqueLabel = result.summary.enzymeUniqueCutters.length === 1
      ? "1 unique cutter"
      : `${result.summary.enzymeUniqueCutters.length} unique cutters`;
    sum.setText(
      `${result.plasmids.length} plasmid${result.plasmids.length === 1 ? "" : "s"} × ` +
      `${result.enzymes.length} enzyme${result.enzymes.length === 1 ? "" : "s"} · ` +
      `max ${result.summary.maxCount} cut${result.summary.maxCount === 1 ? "" : "s"} per cell · ` +
      `${uniqueLabel}`,
    );

    // Table.
    const wrap = this.bodyEl.createDiv({ cls: "molbio-rxh-table-wrap" });
    const table = wrap.createEl("table", { cls: "molbio-rxh-table" });
    table.setAttribute("role", "grid");

    // Header row.
    const thead = table.createEl("thead");
    const headerRow = thead.createEl("tr");
    headerRow.createEl("th", { cls: "molbio-rxh-th-corner", text: "Plasmid / enzyme" });
    for (const enzymeName of result.enzymes) {
      const th = headerRow.createEl("th", { cls: "molbio-rxh-th-enzyme" });
      th.setAttribute("scope", "col");
      const inner = th.createDiv({ cls: "molbio-rxh-th-enzyme-inner" });
      inner.setText(enzymeName);
    }

    // Body rows.
    const tbody = table.createEl("tbody");
    for (let r = 0; r < result.plasmids.length; r++) {
      const plasmid = result.plasmids[r];
      const tr = tbody.createEl("tr", { cls: "molbio-rxh-row" });
      const rowHeader = tr.createEl("th", { cls: "molbio-rxh-th-plasmid" });
      rowHeader.setAttribute("scope", "row");
      rowHeader.setAttribute("data-full-text", plasmid.name);
      rowHeader.setText(plasmid.name);

      for (let c = 0; c < result.enzymes.length; c++) {
        const enzymeName = result.enzymes[c];
        const count = result.matrix[r][c] ?? 0;
        const td = tr.createEl("td", { cls: "molbio-rxh-cell" });
        td.setAttribute("role", "gridcell");
        td.setAttribute("data-count", String(count));
        td.addClass(intensityClass(count));
        if (count === 1) td.addClass("is-unique");
        td.setText(String(count));

        const tooltipBase = `${plasmid.name} × ${enzymeName}: ${count} cut${count === 1 ? "" : "s"}`;
        const tooltip =
          count === 1
            ? `${tooltipBase} — unique cutter (good for cloning). Click to open ${plasmid.name}.`
            : count === 0
              ? `${tooltipBase} — enzyme does not cut. Click to open ${plasmid.name}.`
              : `${tooltipBase}. Click to open ${plasmid.name}.`;
        td.setAttribute("data-full-text", tooltip);
        td.setAttribute("aria-label", tooltip);
        td.setAttribute("tabindex", "0");

        const open = () => void this.openPlasmid(plasmid.name);
        td.addEventListener("click", open);
        td.addEventListener("keydown", (ev: KeyboardEvent) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            open();
          }
        });
      }
    }

    // Legend — discrete bucket swatches plus a continuous gradient bar so the
    // cut-count → colour mapping reads at a glance.
    const legend = this.bodyEl.createDiv({ cls: "molbio-rxh-legend" });
    legend.createSpan({ text: "Cuts", cls: "molbio-rxh-legend-label" });
    const buckets: Array<{ cls: string; label: string; tooltip: string }> = [
      { cls: "molbio-rxh-cell--zero", label: "0", tooltip: "Enzyme does not cut this plasmid" },
      { cls: "molbio-rxh-cell--one", label: "1", tooltip: "Unique cutter — ideal for cloning" },
      { cls: "molbio-rxh-cell--low", label: "2-4", tooltip: "Low frequency cutter" },
      { cls: "molbio-rxh-cell--mid", label: "5-9", tooltip: "Mid frequency" },
      { cls: "molbio-rxh-cell--high", label: "10+", tooltip: "Very frequent cutter" },
    ];
    for (const b of buckets) {
      const item = legend.createSpan({ cls: "molbio-rxh-legend-item" });
      item.setAttribute("aria-description", b.tooltip);
      item.setAttribute("data-full-text", b.tooltip);
      const sw = item.createSpan({ cls: `molbio-rxh-legend-swatch ${b.cls}` });
      sw.setAttribute("aria-hidden", "true");
      item.createSpan({ cls: "molbio-rxh-legend-text", text: b.label });
    }
    // Continuous gradient.
    const gradWrap = legend.createSpan({ cls: "molbio-rxh-legend-item" });
    gradWrap.setAttribute("aria-description", "Cell color intensifies with cut count");
    gradWrap.setAttribute("data-full-text", "Cell color intensifies with cut count");
    gradWrap.createSpan({
      cls: "molbio-rxh-legend-gradient",
      attr: { "aria-hidden": "true" },
    });
    gradWrap.createSpan({
      cls: "molbio-rxh-legend-text",
      text: "low → high",
    });
    // Unique-cutter call-out swatch.
    const uniqueItem = legend.createSpan({ cls: "molbio-rxh-legend-item" });
    uniqueItem.setAttribute(
      "aria-description",
      "Unique cutter, cell shows 1, distinguished by an accent ring on the heatmap",
    );
    uniqueItem.setAttribute(
      "data-full-text",
      "Unique cutter (cell shows a 1) - distinguished by an accent ring on the heatmap",
    );
    uniqueItem.createSpan({
      cls: "molbio-rxh-legend-unique-swatch",
      attr: { "aria-hidden": "true" },
    });
    uniqueItem.createSpan({
      cls: "molbio-rxh-legend-text",
      text: "unique cutter",
    });
  }

  private async openPlasmid(plasmidName: string): Promise<void> {
    const entry = this.availableByName.get(plasmidName);
    const target = entry?.path ?? `${plasmidName}.md`;
    try {
      await this.app.workspace.openLinkText(target, "", false);
      if (this.closeOnCellOpen) this.close();
    } catch (err) {
      notify.error(`Open "${plasmidName}"`, err);
    }
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────

function intensityClass(count: number): string {
  if (count <= 0) return "molbio-rxh-cell--zero";
  if (count === 1) return "molbio-rxh-cell--one";
  if (count <= 4) return "molbio-rxh-cell--low";
  if (count <= 9) return "molbio-rxh-cell--mid";
  return "molbio-rxh-cell--high";
}

/** Cheap stable hash over (sorted plasmids, sorted enzymes) → cache key. */
function computeRestrictionHeatmapCacheKey(
  selectedPlasmids: readonly string[],
  selectedEnzymes: readonly string[],
): string {
  const seed = `${selectedPlasmids.join(",")}|${selectedEnzymes.join(",")}`;
  let hash = 5381;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 33) ^ seed.charCodeAt(i);
  }
  return (hash >>> 0).toString(36);
}
