import { viewAction } from "./view-action";
import { prepareStandaloneExport, StandaloneExportCancelled } from "../standalone-export-privacy";
/**
 * linear-restriction-map-modal.ts — Modal wrapper for the linear restriction map.
 *
 * Layout (top to bottom):
 *   1. Enzyme chip picker — chip grid, quick-select buttons.
 *   2. Rail display       — renderLinearRestrictionMap() output.
 *   3. Footer             — "Copy as SVG" + "Close".
 *
 * CSS class prefix: molbio-linear-rmap-*
 */

import { mergeRestrictionEnzymes, sanitizeCustomRestrictionEnzymes } from "../plasmid/custom-restriction-enzymes";
import { getMolBioPlugin } from "../plugin-id";
import { renderModalFooter } from "./modal-footer-actions";
import { App, TFile } from "obsidian";
import { notify } from "../util/notify";
import {
  ALL_ENZYMES,
  COMMON_ENZYMES,
  findRestrictionSites,
  type Enzyme,
} from "../plasmid/restrict";
import type { Plasmid } from "../plasmid/types";
import {
  renderLinearRestrictionMap,
  serializeLinearRestrictionMapToSvg,
} from "../plasmid/linear-map-render";
import { MolBioModal } from "./molbio-modal";

// ─────────────────────────────────────────────────────────────────────────────
// Public options
// ─────────────────────────────────────────────────────────────────────────────

export interface LinearRestrictionMapModalOptions {
  app: App;
  plasmid: Plasmid;
  sourcePath?: string;
  /**
   * Pre-selected enzyme names. If omitted, defaults to all COMMON_ENZYMES
   * that have at least one site on the plasmid.
   */
  initialEnzymes?: string[];
}

// ─────────────────────────────────────────────────────────────────────────────
// Modal
// ─────────────────────────────────────────────────────────────────────────────

export class LinearRestrictionMapModal extends MolBioModal {
  private readonly enzymes: Enzyme[];
  private readonly plasmid: Plasmid;
  private readonly sourcePath?: string;
  private readonly initialEnzymeNames: string[] | undefined;

  /** Currently selected enzyme names. */
  private selectedEnzymes: Set<string> = new Set();

  /** Pre-computed site count per enzyme name (for chip coloring). */
  private siteCount: Map<string, number> = new Map();

  /** Chip elements keyed by enzyme name for toggling CSS. */
  private chipElements: Map<string, HTMLElement> = new Map();

  /** Container into which the map SVG is rendered. */
  private mapContainer!: HTMLElement;
  /** Explains recognition-only display for methylation-dependent enzymes. */
  private methylationNotice!: HTMLParagraphElement;

  /** Re-fits the map to the (resizable) modal width; cleared on close. */
  private mapResizeObserver: ResizeObserver | null = null;
  private lastRenderedMapWidth = 0;

  constructor(opts: LinearRestrictionMapModalOptions) {
    super(opts.app, { title: `Linear restriction map \u2014 ${opts.plasmid.name}` });
    const plugin = getMolBioPlugin<{ settings?: { customRestrictionEnzymes?: unknown[] } }>((opts.app as any).plugins?.plugins);
    this.enzymes = mergeRestrictionEnzymes(ALL_ENZYMES, sanitizeCustomRestrictionEnzymes(plugin?.settings?.customRestrictionEnzymes));
    this.plasmid = opts.plasmid;
    this.sourcePath = opts.sourcePath;
    this.initialEnzymeNames = opts.initialEnzymes;
  }

  onOpen(): void {
    super.onOpen();
    // Viz-with-canvas preset. A linear map is intrinsically wide;
    // the default modal width forced horizontal scrolling on every plasmid.
    // Wide and tall enough that the whole map of a typical plasmid shows under the enzyme chips (the map's own
    // box scrolled before) and the cut-site names fan out over a wider rail.
    this.setVizCanvasSize({ maxW: 960, maxH: 760, vwFrac: 0.62, vhFrac: 0.8 });
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-linear-rmap-modal");

    if (!this.plasmid.sequence) {
      this.renderEmptyState(contentEl);
      return;
    }

    // Pre-compute site counts via a single bulk scan.
    this.precomputeSiteCounts();

    // Apply initial selection.
    this.applyInitialSelection();

    // Build picker.
    this.buildChipPicker(contentEl);

    this.methylationNotice = contentEl.createEl("p", {
      cls: "molbio-batch-hint",
      attr: { role: "status" },
    });

    if (this.sourcePath) {
      const path = this.sourcePath;
      contentEl.createEl("button", { text: "Simulate digest…", attr: { type: "button" } }).addEventListener("click", viewAction("Open digest", async () => {
        const file = this.app.vault.getAbstractFileByPath(path);
        if (!(file instanceof TFile)) { notify.warn("The source note is unavailable."); return; }
        const session = this.captureModalSession();
        const { DigestModal } = await import("./digest-modal");
        if (!this.isModalSessionCurrent(session)) return;
        new DigestModal({ app: this.app, file, plasmid: this.plasmid, preselectedEnzymes: [...this.selectedEnzymes] }).open();
        this.closeNow();
      }));
    }

    // Map container.
    this.mapContainer = contentEl.createDiv({ cls: "molbio-linear-rmap-display" });

    // Footer.
    const footer = contentEl.createDiv({ cls: "molbio-linear-rmap-footer" });
    renderModalFooter(footer, this, { actions: [
      { label: "Copy as SVG", primary: true, onClick: () => this.copyAsSvg() },
    ] });
    this.dockFooterToFrame(footer);

    // Initial render, then keep the map fitted to the (resizable) modal width.
    this.rerender();
    this.observeMapResize();
  }

  onClose(): void {
    this.mapResizeObserver?.disconnect();
    this.mapResizeObserver = null;
    this.contentEl.empty();
    super.onClose();
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Empty state
  // ─────────────────────────────────────────────────────────────────────────

  private renderEmptyState(parent: HTMLElement): void {
    const wrap = parent.createDiv({ cls: "molbio-modal-empty-state" });
    wrap.createEl("h4", {
      text: `No sequence attached to "${this.plasmid.name}".`,
      cls: "molbio-modal-empty-state-title",
    });
    wrap.createEl("p", {
      text: "Add DNA to this plasmid, then reopen the restriction map.",
      cls: "molbio-modal-empty-state-desc",
    });
    const btnRow = parent.createDiv({ cls: "molbio-linear-rmap-footer" });
    renderModalFooter(btnRow, this, {});
    this.dockFooterToFrame(btnRow);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Site count pre-computation
  // ─────────────────────────────────────────────────────────────────────────

  private precomputeSiteCounts(): void {
    const seq = this.plasmid.sequence ?? "";
    if (!seq) return;
    const enzymes = this.enzymes ?? ALL_ENZYMES;
    for (const enz of enzymes) {
      this.siteCount.set(enz.name, 0);
    }
    const all = findRestrictionSites(seq, enzymes, this.plasmid.topology);
    for (const site of all) {
      const n = site.enzyme.name;
      this.siteCount.set(n, (this.siteCount.get(n) ?? 0) + 1);
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Initial enzyme selection
  // ─────────────────────────────────────────────────────────────────────────

  private applyInitialSelection(): void {
    if (this.initialEnzymeNames && this.initialEnzymeNames.length > 0) {
      for (const name of this.initialEnzymeNames) {
        if ((this.siteCount.get(name) ?? 0) > 0) {
          this.selectedEnzymes.add(name);
        }
      }
    } else {
      // Default: all COMMON_ENZYMES that have at least one site.
      for (const enz of COMMON_ENZYMES) {
        if ((this.siteCount.get(enz.name) ?? 0) > 0) {
          this.selectedEnzymes.add(enz.name);
        }
      }
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Chip picker
  // ─────────────────────────────────────────────────────────────────────────

  private buildChipPicker(parent: HTMLElement): void {
    const section = parent.createDiv({ cls: "molbio-linear-rmap-picker" });
    section.createEl("h4", { text: "Enzymes", cls: "molbio-linear-rmap-picker-title" });

    // Quick-select row.
    const quickRow = section.createDiv({ cls: "molbio-linear-rmap-quick-row" });

    quickRow.createEl("button", {
      text: "Unique",
      attr: {
        type: "button",
        "aria-label": "Unique: Select all enzymes with one recognition site",
      },
    }).addEventListener("click", () => {
      this.selectedEnzymes.clear();
      for (const enz of this.enzymes) {
        if (this.siteCount.get(enz.name) === 1) {
          this.selectedEnzymes.add(enz.name);
        }
      }
      this.syncChipStates();
      this.rerender();
    });

    quickRow.createEl("button", {
      text: "Common",
      attr: {
        type: "button",
        "aria-label": "Common: Select common enzymes with sites",
      },
    }).addEventListener("click", () => {
      this.selectedEnzymes.clear();
      for (const enz of COMMON_ENZYMES) {
        if ((this.siteCount.get(enz.name) ?? 0) > 0) {
          this.selectedEnzymes.add(enz.name);
        }
      }
      this.syncChipStates();
      this.rerender();
    });

    quickRow.createEl("button", {
      text: "Clear",
      attr: {
        type: "button",
        "aria-label": "Clear enzyme selection",
      },
    }).addEventListener("click", () => {
      this.selectedEnzymes.clear();
      this.syncChipStates();
      this.rerender();
    });

    this.chipElements.clear();

    // Common enzymes grid.
    section.createEl("p", { text: "Common", cls: "molbio-linear-rmap-tier-label" });
    const commonGrid = section.createDiv({ cls: "molbio-linear-rmap-chip-grid" });
    this.buildChipGrid(commonGrid, COMMON_ENZYMES);

    // Extended enzymes (collapsible).
    const extSection = section.createDiv({ cls: "molbio-linear-rmap-ext-section" });
    const extHeader = extSection.createEl("button", {
      cls: "molbio-linear-rmap-ext-header",
      attr: { type: "button", "aria-expanded": "false" },
    });
    extHeader.createSpan({ text: "More enzymes", cls: "molbio-linear-rmap-tier-label" });
    const indicator = extHeader.createSpan({ text: " \u25b6" });

    const extBody = extSection.createDiv({
      cls: "molbio-linear-rmap-ext-body molbio-linear-rmap-is-collapsed",
    });

    const filterInput = extBody.createEl("input", {
      type: "text",
      placeholder: "Filter enzymes\u2026",
      cls: "molbio-linear-rmap-filter-input",
      attr: { "aria-label": "Filter enzymes by name" },
    });
    const extGrid = extBody.createDiv({ cls: "molbio-linear-rmap-chip-grid" });

    extHeader.addEventListener("click", () => {
      const collapsed = extBody.hasClass("molbio-linear-rmap-is-collapsed");
      extBody.toggleClass("molbio-linear-rmap-is-collapsed", !collapsed);
      indicator.setText(collapsed ? " \u25bc" : " \u25b6");
      extHeader.setAttribute("aria-expanded", collapsed ? "true" : "false");
      if (collapsed && filterInput.value === "") {
        this.refreshExtGrid(extGrid, "");
      }
    });

    filterInput.addEventListener("input", () => {
      this.refreshExtGrid(extGrid, filterInput.value);
    });
  }

  private refreshExtGrid(grid: HTMLElement, query: string): void {
    grid.empty();
    const commonNames = new Set(COMMON_ENZYMES.map((e) => e.name));
    const q = query.trim().toLowerCase();
    const filtered = this.enzymes.filter(
      (e) => !commonNames.has(e.name) && (q === "" || e.name.toLowerCase().includes(q)),
    );
    this.buildChipGrid(grid, filtered);
  }

  private buildChipGrid(grid: HTMLElement, enzymes: Enzyme[]): void {
    for (const enz of enzymes) {
      const count = this.siteCount.get(enz.name) ?? 0;
      const selected = this.selectedEnzymes.has(enz.name);
      const chip = grid.createDiv({ cls: "molbio-linear-rmap-chip" });

      if (count === 0) chip.addClass("is-nocut");
      else if (count === 1) chip.addClass("is-unique");
      if (selected) chip.addClass("is-selected");

      // Keyboard accessibility: make each chip a focusable checkbox-like
      // element. Disabled chips (count===0) are marked aria-disabled and
      // excluded from the tab order.
      chip.setAttribute("role", "checkbox");
      chip.setAttribute("aria-checked", selected ? "true" : "false");
      if (count === 0) {
        chip.setAttribute("aria-disabled", "true");
      } else {
        chip.setAttribute("tabindex", "0");
      }
      chip.setAttribute("aria-label", `${enz.name} (${count} site${count === 1 ? "" : "s"})${enz.digestUnavailableReason ? `; recognition only; ${enz.digestUnavailableReason}` : ""}`);

      chip.createSpan({ cls: "molbio-linear-rmap-chip-name", text: enz.name });
      chip.createSpan({
        cls: "molbio-linear-rmap-chip-count",
        text: String(count),
      });

      if (count > 0) {
        const toggle = () => {
          if (this.selectedEnzymes.has(enz.name)) {
            this.selectedEnzymes.delete(enz.name);
          } else {
            this.selectedEnzymes.add(enz.name);
          }
          const nowSelected = this.selectedEnzymes.has(enz.name);
          chip.toggleClass("is-selected", nowSelected);
          chip.setAttribute("aria-checked", nowSelected ? "true" : "false");
          this.rerender();
        };
        chip.addEventListener("click", toggle);
        chip.addEventListener("keydown", (ev) => {
          if (ev.key === " " || ev.key === "Enter") {
            ev.preventDefault();
            toggle();
          }
        });
      }

      this.chipElements.set(enz.name, chip);
    }
  }

  private syncChipStates(): void {
    for (const [name, chip] of this.chipElements) {
      chip.toggleClass("is-selected", this.selectedEnzymes.has(name));
      chip.setAttribute("aria-checked", String(this.selectedEnzymes.has(name)));
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Map re-render
  // ─────────────────────────────────────────────────────────────────────────

  private rerender(): void {
    const enzymes = this.enzymes.filter((e) => this.selectedEnzymes.has(e.name));
    const seq = this.plasmid.sequence ?? "";
    const methylationDependent = enzymes.filter((enzyme) => enzyme.methylationRequirement);
    this.methylationNotice.hidden = methylationDependent.length === 0;
    this.methylationNotice.setText(
      methylationDependent.length === 0
        ? ""
        : `Recognition sites are shown for ${methylationDependent.map((enzyme) => enzyme.name).join(", ")}. ` +
          "Actual cleavage depends on the DNA substrate's dam methylation state; use Digest to choose that context.",
    );

    const sites =
      enzymes.length > 0 && seq
        ? findRestrictionSites(seq, enzymes, this.plasmid.topology)
        : [];

    const width = this.measureMapWidth();
    this.lastRenderedMapWidth = width;
    renderLinearRestrictionMap(this.mapContainer, {
      plasmid: this.plasmid,
      enzymes,
      sites,
      width,
    });
  }

  /**
   * Fit the map to the modal's content width so it never horizontal-scrolls
   * (the modal is bounded but the SVG would otherwise stay a fixed 900px). A floor keeps
   * a very narrow modal from over-compressing the bp axis; if the container is
   * not laid out yet (clientWidth 0) fall back to the viz-canvas width and let
   * the ResizeObserver re-render at the true width.
   */
  private measureMapWidth(): number {
    const avail = this.mapContainer?.clientWidth ?? 0;
    if (avail <= 0) return 700;
    return Math.max(360, Math.round(avail));
  }

  private observeMapResize(): void {
    if (typeof ResizeObserver === "undefined") return;
    this.mapResizeObserver = new ResizeObserver(() => {
      const w = Math.max(360, Math.round(this.mapContainer.clientWidth));
      // Re-render only on a real WIDTH change — the re-render alters height, not
      // width, so this cannot loop.
      if (w > 0 && Math.abs(w - this.lastRenderedMapWidth) >= 4) this.rerender();
    });
    this.mapResizeObserver.observe(this.mapContainer);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Copy as SVG
  // ─────────────────────────────────────────────────────────────────────────

  private async copyAsSvg(): Promise<void> {
    const enzymes = this.enzymes.filter((e) => this.selectedEnzymes.has(e.name));
    const seq = this.plasmid.sequence ?? "";

    const sites =
      enzymes.length > 0 && seq
        ? findRestrictionSites(seq, enzymes, this.plasmid.topology)
        : [];

    try {
      const privacy = await prepareStandaloneExport(this.app, this.sourcePath ? [this.sourcePath] : []);
      const plasmid = { ...this.plasmid, name: privacy.label(this.plasmid.name),
        features: privacy.records(this.plasmid.features, feature => JSON.stringify(feature)) };
      const svgString = serializeLinearRestrictionMapToSvg({
        plasmid,
        enzymes,
        sites,
      });
      const svg = new window.DOMParser().parseFromString(svgString, "text/html").querySelector("svg")!;
      privacy.svg(svg);

      await privacy.assertCurrent();
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard
          .writeText(svg.outerHTML)
          .then(() => notify.ok("Linear restriction map copied as SVG."))
          .catch(() => notify.copyFailed("manual"));
      } else {
        notify.copyFailed("no-api");
      }
    } catch (error) {
      if (!(error instanceof StandaloneExportCancelled)) throw error;
    }
  }
}
