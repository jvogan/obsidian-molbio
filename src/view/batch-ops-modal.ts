/**
 * batch-ops-modal.ts — Batch cross-plasmid operations modal.
 *
 * Three tabbed operations:
 *   Tab 1: Compare Maps  — compare restriction maps across multiple plasmids.
 *   Tab 2: Batch Digest  — run a digest with the same enzymes on many plasmids.
 *   Tab 3: Find by Site  — find which plasmids contain a given enzyme's site.
 *
 * Plasmid list is built by scanning app.vault.getMarkdownFiles() for files
 * that contain a ```plasmid block. Enzyme selection follows the chip pattern
 * from digest-modal.ts.
 */

import { App } from "obsidian";
import {
  ALL_ENZYMES,
  COMMON_ENZYMES,
  findEnzyme,
  findRestrictionSites,
  type Enzyme,
} from "../plasmid/restrict";
import {
  compareRestrictionMaps,
  batchDigest,
  filterPlasmidsWithSite,
} from "../plasmid/batch";
import { loadVaultPlasmids, type VaultPlasmid } from "../vault-utils";
import { CreatePlasmidModal } from "./create-plasmid-modal";
import { createActionButton, setupAccessibleTablist, setupRovingListboxNavigation, showLoadingOverlay } from "./ui-utils";
import { MolBioModal } from "./molbio-modal";

// Form labels carry no trailing colon.

// ────────────────────────────────────────────────────────────────────────────
// BatchOpsModal
// ────────────────────────────────────────────────────────────────────────────

export class BatchOpsModal extends MolBioModal {
  /** All plasmid notes discovered in the vault (populated on open). */
  private availablePlasmids: VaultPlasmid[] = [];

  /** Loading state while vault scan is in progress. */
  private loading = true;

  /** Names that need a path suffix to stay distinct in this vault. */
  private duplicatePlasmidNames = new Set<string>();

  constructor(app: App) {
    super(app, { title: "Batch plasmid operations", size: "md" });
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-batch-modal");

    this.loadPlasmids(contentEl, this.captureModalSession());
  }

  private loadPlasmids(parent: HTMLElement, session: number): void {
    parent.empty();
    this.loading = true;

    // Canonical 150ms-debounced loading overlay, consistent across every
    // vault-scan modal in the plugin.
    const loader = showLoadingOverlay(parent, {
      text: "Scanning vault for plasmid notes…",
    });

    // Scan vault asynchronously then render.
    void loadVaultPlasmids(this.app).then(
      (plasmids) => {
        if (!this.isModalSessionCurrent(session)) return;
        this.availablePlasmids = plasmids;
        this.duplicatePlasmidNames = this.findDuplicatePlasmidNames(plasmids);
        loader.hide();
        this.loading = false;
        if (plasmids.length === 0) {
          this.buildEmptyState(parent);
        } else {
          this.buildTabs(parent);
        }
      },
      () => {
        if (!this.isModalSessionCurrent(session)) return;
        loader.hide();
        this.loading = false;
        parent.empty();
        this.buildScanFailureState(parent, () => this.loadPlasmids(parent, session));
      },
    );
  }

  onClose(): void {
    this.contentEl.empty();
    super.onClose();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Empty-state
  // ──────────────────────────────────────────────────────────────────────────

  private buildEmptyState(parent: HTMLElement): void {
    const emptyEl = parent.createDiv({ cls: "molbio-modal-empty-state" });
    emptyEl.createEl("h4", {
      text: "No plasmids in your vault.",
      cls: "molbio-modal-empty-state-title",
    });
    emptyEl.createEl("p", {
      text: "Batch operations require at least one plasmid note. Create a plasmid first by importing a GenBank or FASTA file, or by pasting a sequence directly.",
      cls: "molbio-modal-empty-state-desc",
    });
    const actionsEl = emptyEl.createDiv({ cls: "molbio-modal-empty-state-actions" });
    createActionButton(actionsEl, {
      text: "Create new plasmid…",
      cta: true,
      onClick: () => {
        this.close();
        new CreatePlasmidModal(this.app).open();
      },
    });
    const closeBtn = actionsEl.createEl("button", { text: "Close", attr: { type: "button" } });
    closeBtn.addEventListener("click", () => this.close());
  }

  private buildScanFailureState(parent: HTMLElement, retry: () => void): void {
    const failureEl = parent.createDiv({
      cls: "molbio-modal-empty-state",
      attr: { role: "alert" },
    });
    failureEl.createEl("h4", {
      text: "Unable to scan plasmid notes.",
      cls: "molbio-modal-empty-state-title",
    });
    failureEl.createEl("p", {
      text: "Check vault access, then try the scan again.",
      cls: "molbio-modal-empty-state-desc",
    });
    const actionsEl = failureEl.createDiv({ cls: "molbio-modal-empty-state-actions" });
    createActionButton(actionsEl, {
      text: "Try again",
      cta: true,
      onClick: retry,
    });
    const closeBtn = actionsEl.createEl("button", { text: "Close", attr: { type: "button" } });
    closeBtn.addEventListener("click", () => this.close());
  }

  private renderResultsPlaceholder(container: HTMLElement, text: string): void {
    container.empty();
    container.dataset.state = "empty";
    container.createDiv({
      cls: "molbio-batch-results-placeholder",
      text,
    });
  }

  private renderResultsWarning(container: HTMLElement, text: string): void {
    container.empty();
    container.dataset.state = "warning";
    container.createDiv({
      cls: "molbio-batch-results-warning",
      text,
      attr: { role: "alert" },
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Tab system
  // ──────────────────────────────────────────────────────────────────────────

  private buildTabs(parent: HTMLElement): void {
    const tabBar = parent.createDiv({ cls: "molbio-batch-tab-bar" });
    const tabContent = parent.createDiv({ cls: "molbio-batch-tab-content" });

    const tabs: { label: string; build: (el: HTMLElement) => void }[] = [
      { label: "Compare maps", build: (el) => this.buildCompareMapsTab(el) },
      { label: "Batch digest", build: (el) => this.buildBatchDigestTab(el) },
      { label: "Find by site", build: (el) => this.buildFindBySiteTab(el) },
    ];

    let activeIdx = 0;
    const panes: HTMLElement[] = [];
    const buttons: HTMLButtonElement[] = [];

    for (let i = 0; i < tabs.length; i++) {
      const btn = tabBar.createEl("button", { text: tabs[i].label, cls: "molbio-batch-tab-btn" }) as HTMLButtonElement;
      if (i === 0) btn.addClass("is-active");

      const pane = tabContent.createDiv({ cls: "molbio-batch-tab-pane" });
      if (i !== 0) pane.addClass("is-hidden");

      // Build each tab's content immediately (no lazy load needed — data is small).
      tabs[i].build(pane);

      buttons.push(btn);
      panes.push(pane);
    }
    let tabController: ReturnType<typeof setupAccessibleTablist<string>> | null = null;
    tabController = setupAccessibleTablist(
      tabBar,
      tabs.map((_, idx) => ({
        id: String(idx),
        button: buttons[idx],
        panel: panes[idx],
      })),
      {
        activeId: String(activeIdx),
        ariaLabel: "Batch operation type",
        hiddenClass: "is-hidden",
        onSelect: (id) => {
          activeIdx = Number(id);
          tabController?.setActive(id);
        },
      },
    );

    // Footer.
    const footer = parent.createDiv({ cls: "molbio-batch-footer" });
    footer.createEl("button", { text: "Close", attr: { type: "button" } }).addEventListener("click", () => this.close());
  }

  private findDuplicatePlasmidNames(plasmids: VaultPlasmid[]): Set<string> {
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const { name } of plasmids) {
      if (seen.has(name)) duplicates.add(name);
      seen.add(name);
    }
    return duplicates;
  }

  private plasmidLabel(plasmid: Pick<VaultPlasmid, "name" | "path">): string {
    return this.duplicatePlasmidNames.has(plasmid.name)
      ? `${plasmid.name} — ${plasmid.path}`
      : plasmid.name;
  }

  private addPlasmidFilter(parent: HTMLElement, rows: Array<{ plasmid: VaultPlasmid; row: HTMLElement }>): void {
    const filter = parent.createEl("input", {
      cls: "molbio-batch-plasmid-filter",
      attr: { type: "search", placeholder: "Filter plasmids", "aria-label": "Filter plasmids" },
    }) as HTMLInputElement;
    const count = parent.createDiv({ cls: "molbio-batch-hint", attr: { role: "status", "aria-live": "polite" } });
    const update = (): void => {
      const query = filter.value.trim().toLowerCase();
      let visible = 0;
      for (const { plasmid, row } of rows) {
        row.hidden = !`${plasmid.name} ${plasmid.path}`.toLowerCase().includes(query);
        row.style.display = row.hidden ? "none" : "";
        if (!row.hidden) visible++;
      }
      count.setText(`${visible} of ${rows.length} ${rows.length === 1 ? "plasmid" : "plasmids"}`);
    };
    filter.addEventListener("input", update);
    update();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Tab 1: Compare Maps
  // ──────────────────────────────────────────────────────────────────────────

  private buildCompareMapsTab(parent: HTMLElement): void {
    parent.createEl("p", {
      cls: "molbio-batch-hint",
      text: "Select two or more plasmids to compare their restriction maps.",
    });

    // Enzyme set selector.
    const setRow = parent.createDiv({ cls: "molbio-batch-enzyme-set-row" });
    setRow.createEl("span", { text: "Enzyme set" });
    const radioCommon = setRow.createEl("input", { type: "radio" }) as HTMLInputElement;
    radioCommon.id = "molbio-batch-compare-common";
    radioCommon.name = "compare-enzyme-set";
    radioCommon.value = "common";
    radioCommon.setAttribute("aria-label", `Common enzyme set (${COMMON_ENZYMES.length})`);
    radioCommon.checked = true;
    setRow.createEl("label", {
      text: `Common (${COMMON_ENZYMES.length})`,
      cls: "molbio-batch-radio-label",
      attr: { for: radioCommon.id },
    });
    const radioAll = setRow.createEl("input", { type: "radio" }) as HTMLInputElement;
    radioAll.id = "molbio-batch-compare-all";
    radioAll.name = "compare-enzyme-set";
    radioAll.value = "all";
    radioAll.setAttribute("aria-label", `All enzyme set (${ALL_ENZYMES.length})`);
    setRow.createEl("label", {
      text: `All (${ALL_ENZYMES.length})`,
      cls: "molbio-batch-radio-label",
      attr: { for: radioAll.id },
    });

    // Plasmid checklist — keyed by vault path to handle duplicate names.
    const selectedPaths = new Set<string>();
    const checkboxes = new Map<string, HTMLInputElement>();

    const filterHost = parent.createDiv({ cls: "molbio-batch-plasmid-filter-host" });
    const listWrap = parent.createDiv({ cls: "molbio-batch-plasmid-list" });
    const rows: Array<{ plasmid: VaultPlasmid; row: HTMLElement }> = [];
    if (this.availablePlasmids.length === 0) {
      listWrap.createEl("p", { text: "No plasmid notes found in vault.", cls: "molbio-batch-hint" });
    } else {
      for (const plasmid of this.availablePlasmids) {
        const { path } = plasmid;
        const row = listWrap.createDiv({ cls: "molbio-batch-plasmid-row" });
        const cb = row.createEl("input", { type: "checkbox" }) as HTMLInputElement;
        const cbId = `cmp-plasmid-${path}`;
        cb.id = cbId;
        row.createEl("label", { text: this.plasmidLabel(plasmid), attr: { for: cbId } });
        rows.push({ plasmid, row });
        checkboxes.set(path, cb);
        cb.addEventListener("change", () => {
          if (cb.checked) selectedPaths.add(path);
          else selectedPaths.delete(path);
        });
      }
    }
    this.addPlasmidFilter(filterHost, rows);

    // Run button + results area.
    const runBtn = parent.createEl("button", {
      text: "Compare",
      cls: "molbio-batch-run-btn mod-cta",
      attr: {
        type: "button",
        "aria-label": "Compare: Run compare maps",
      },
    });
    const resultsEl = parent.createDiv({
      cls: "molbio-batch-results",
      attr: { role: "status", "aria-live": "polite" },
    });
    // Compare needs two plasmids: it stays off until two are ticked, and the results box says why.
    const syncRunBtn = (): void => {
      const ready = selectedPaths.size >= 2;
      runBtn.disabled = !ready;
      if (resultsEl.dataset.state !== "empty" && resultsEl.childElementCount > 0) return;
      const text = ready
        ? "Results appear here after you press Compare."
        : "Compare turns on once two or more plasmids are ticked.";
      if (resultsEl.textContent !== text) this.renderResultsPlaceholder(resultsEl, text);
    };
    syncRunBtn();
    for (const cb of checkboxes.values()) cb.addEventListener("change", syncRunBtn);

    runBtn.addEventListener("click", () => {
      const chosen = this.availablePlasmids.filter(({ path }) => selectedPaths.has(path));
      if (chosen.length < 2) {
        this.renderResultsWarning(resultsEl, "Select at least two plasmids to compare restriction maps.");
        return;
      }
      const useAll = radioAll.checked;
      const enzymes = useAll ? ALL_ENZYMES : COMMON_ENZYMES;
      const cmp = compareRestrictionMaps(chosen, enzymes);
      this.renderCompareMapsResults(resultsEl, cmp, chosen.map((p) => p.name), chosen);
    });
  }

  private renderCompareMapsResults(
    container: HTMLElement,
    cmp: ReturnType<typeof compareRestrictionMaps>,
    plasmidNames: string[],
    chosenPlasmids?: VaultPlasmid[],
  ): void {
    container.empty();
    container.dataset.state = "ready";

    if (cmp.allFound.length === 0) {
      container.createEl("p", { text: "No restriction sites found in any of the selected plasmids.", cls: "molbio-batch-hint" });
      return;
    }

    // Summary.
    const summary = container.createDiv({ cls: "molbio-batch-compare-summary" });
    summary.createEl("p", {
      text: `${cmp.allFound.length} enzyme${cmp.allFound.length === 1 ? "" : "s"} found in at least one plasmid. ` +
        `${cmp.common.length} cut all plasmids.`,
    });

    // Common enzymes.
    if (cmp.common.length > 0) {
      container.createEl("h4", { text: "Cuts all selected plasmids" });
      const commonEl = container.createDiv({ cls: "molbio-batch-enzyme-list" });
      for (const e of cmp.common) {
        commonEl.createEl("span", { text: e, cls: "molbio-batch-enzyme-tag molbio-batch-enzyme-tag--common" });
      }
    }

    // Unique per plasmid — iterate the actual keys from the comparison result
    // (which may include suffixed keys like "pUC19 (2)" for duplicate names).
    const uniqueKeys = Object.keys(cmp.uniquePerPlasmid);
    const hasUnique = uniqueKeys.some((k) => cmp.uniquePerPlasmid[k].length > 0);
    if (hasUnique) {
      container.createEl("h4", { text: "Cuts only one plasmid" });
      for (const key of uniqueKeys) {
        const uniq = cmp.uniquePerPlasmid[key];
        if (uniq.length === 0) continue;
        const row = container.createDiv({ cls: "molbio-batch-unique-row" });
        row.createEl("span", { text: `${key}:`, cls: "molbio-batch-plasmid-label" });
        const tagWrap = row.createDiv({ cls: "molbio-batch-enzyme-list" });
        for (const e of uniq) {
          tagWrap.createEl("span", { text: e, cls: "molbio-batch-enzyme-tag molbio-batch-enzyme-tag--unique" });
        }
      }
    }

    // Full enzyme × plasmid table.
    container.createEl("h4", { text: "Enzyme × plasmid matrix" });
    const tableWrap = container.createDiv({ cls: "molbio-batch-table-wrap" });
    const table = tableWrap.createEl("table", { cls: "molbio-batch-matrix-table" });
    const thead = table.createEl("thead");
    const hrow = thead.createEl("tr");
    hrow.createEl("th", { text: "Enzyme" });
    for (const name of plasmidNames) {
      hrow.createEl("th", { text: name });
    }

    // Build a per-index lookup array aligned with plasmidNames.
    // Use chosenPlasmids (path-keyed) when available for unambiguous lookup.
    const plasmidLookup: (VaultPlasmid | undefined)[] = plasmidNames.map((name, idx) => {
      if (chosenPlasmids) return chosenPlasmids[idx];
      return this.availablePlasmids.find((p) => p.name === name);
    });

    const tbody = table.createEl("tbody");
    for (const e of cmp.allFound) {
      const tr = tbody.createEl("tr");
      tr.createEl("td", { text: e });
      for (let idx = 0; idx < plasmidNames.length; idx++) {
        // Check if this enzyme cuts this particular plasmid.
        const plasmidObj = plasmidLookup[idx];
        let cuts = false;
        if (plasmidObj?.plasmid.sequence) {
          const enz = findEnzyme(e);
          if (enz) {
            const sites = findRestrictionSitesForEnzyme(
              plasmidObj.plasmid.sequence,
              enz,
              plasmidObj.plasmid.topology,
            );
            cuts = sites > 0;
          }
        }
        const td = tr.createEl("td", { text: cuts ? "\u2713" : "\u2013" });
        td.addClass(cuts ? "molbio-batch-cell--yes" : "molbio-batch-cell--no");
      }
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Tab 2: Batch Digest
  // ──────────────────────────────────────────────────────────────────────────

  private buildBatchDigestTab(parent: HTMLElement): void {
    parent.createEl("p", {
      cls: "molbio-batch-hint",
      text: "Run the same digest on multiple plasmids. Select plasmids and enzymes, then click Digest.",
    });

    // Plasmid checklist — keyed by vault path to handle duplicate names.
    const selectedPaths = new Set<string>();
    const filterHost = parent.createDiv({ cls: "molbio-batch-plasmid-filter-host" });
    const listWrap = parent.createDiv({ cls: "molbio-batch-plasmid-list" });
    const rows: Array<{ plasmid: VaultPlasmid; row: HTMLElement }> = [];
    if (this.availablePlasmids.length === 0) {
      listWrap.createEl("p", { text: "No plasmid notes found in vault.", cls: "molbio-batch-hint" });
    } else {
      for (const plasmid of this.availablePlasmids) {
        const { path } = plasmid;
        const row = listWrap.createDiv({ cls: "molbio-batch-plasmid-row" });
        const cb = row.createEl("input", { type: "checkbox" }) as HTMLInputElement;
        const cbId = `dig-plasmid-${path}`;
        cb.id = cbId;
        row.createEl("label", { text: this.plasmidLabel(plasmid), attr: { for: cbId } });
        rows.push({ plasmid, row });
        cb.addEventListener("change", () => {
          if (cb.checked) selectedPaths.add(path);
          else selectedPaths.delete(path);
        });
      }
    }
    this.addPlasmidFilter(filterHost, rows);

    // Enzyme chip picker (common enzymes only for simplicity).
    parent.createEl("h4", { text: "Select enzymes" });
    const chipGrid = parent.createDiv({ cls: "molbio-digest-enzyme-grid" });
    chipGrid.setAttribute("role", "listbox");
    chipGrid.setAttribute("aria-label", "Restriction enzymes for batch digest");
    chipGrid.setAttribute("aria-multiselectable", "true");
    const selectedEnzymes = new Set<string>();
    const chipEls = new Map<string, HTMLElement>();

    for (const enz of COMMON_ENZYMES) {
      const chip = chipGrid.createDiv({ cls: "molbio-digest-enzyme-chip" });
      chip.setAttribute("role", "option");
      // Roving tabindex is wired below via
      // `setupRovingListboxNavigation`. Start every chip at -1 so the
      // helper can promote exactly one to "0"; initializing all chips to "0"
      // would briefly leak 200+ tab stops before the helper syncs.
      chip.setAttribute("tabindex", "-1");
      chip.setAttribute("aria-selected", "false");
      chip.createEl("span", { cls: "molbio-digest-chip-name", text: enz.name });
      chip.createEl("span", { cls: "molbio-digest-chip-reco", text: enz.recognition });
      const toggleChip = () => {
        if (selectedEnzymes.has(enz.name)) {
          selectedEnzymes.delete(enz.name);
          chip.removeClass("is-selected");
          chip.setAttribute("aria-selected", "false");
        } else {
          selectedEnzymes.add(enz.name);
          chip.addClass("is-selected");
          chip.setAttribute("aria-selected", "true");
        }
      };
      chip.addEventListener("click", toggleChip);
      chip.addEventListener("keydown", (ev: KeyboardEvent) => {
        if (ev.key !== "Enter" && ev.key !== " ") return;
        ev.preventDefault();
        toggleChip();
      });
      chipEls.set(enz.name, chip);
    }
    setupRovingListboxNavigation(chipGrid);

    const quickRow = parent.createDiv({ cls: "molbio-digest-quick-buttons" });
    quickRow.createEl("button", { text: "Clear all", attr: { type: "button" } }).addEventListener("click", () => {
      selectedEnzymes.clear();
      for (const c of chipEls.values()) {
        c.removeClass("is-selected");
        c.setAttribute("aria-selected", "false");
      }
    });

    // Run button + results.
    const runBtn = parent.createEl("button", {
      text: "Batch digest",
      cls: "molbio-batch-run-btn mod-cta",
      attr: {
        type: "button",
        "aria-label": "Batch digest: Run batch digest",
      },
    });
    const resultsEl = parent.createDiv({
      cls: "molbio-batch-results",
      attr: { role: "status", "aria-live": "polite" },
    });
    this.renderResultsPlaceholder(resultsEl, "Results appear here after you press Batch digest.");

    runBtn.addEventListener("click", () => {
      const chosen = this.availablePlasmids.filter(({ path }) => selectedPaths.has(path));
      if (chosen.length === 0) {
        this.renderResultsWarning(resultsEl, "Select at least one plasmid before running a batch digest.");
        return;
      }
      if (selectedEnzymes.size === 0) {
        this.renderResultsWarning(resultsEl, "Select at least one restriction enzyme before running a batch digest.");
        return;
      }
      const enzymes: Enzyme[] = [];
      for (const name of selectedEnzymes) {
        const e = findEnzyme(name);
        if (e) enzymes.push(e);
      }
      try {
        const results = batchDigest(chosen, enzymes);
        this.renderBatchDigestResults(resultsEl, results);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.renderResultsWarning(resultsEl, `Digest could not run: ${message}`);
      }
    });
  }

  private renderBatchDigestResults(
    container: HTMLElement,
    results: ReturnType<typeof batchDigest>,
  ): void {
    container.empty();
    container.dataset.state = "ready";
    if (results.length === 0) {
      container.createEl("p", { text: "No results for this batch operation.", cls: "molbio-batch-hint" });
      return;
    }

    const warnings = [...new Set(results.flatMap((result) => result.warnings))];
    if (warnings.length > 0) {
      container.createEl("p", {
        cls: "molbio-batch-hint",
        text: warnings.join(" "),
        attr: { role: "alert" },
      });
    }

    const tableWrap = container.createDiv({ cls: "molbio-batch-table-wrap" });
    const table = tableWrap.createEl("table", { cls: "molbio-batch-digest-table" });
    const thead = table.createEl("thead");
    const hrow = thead.createEl("tr");
    for (const h of ["Plasmid", "Cuts", "Fragments", "Sizes (bp)"]) {
      hrow.createEl("th", { text: h });
    }

    const tbody = table.createEl("tbody");
    for (const r of results) {
      const tr = tbody.createEl("tr");
      tr.createEl("td", { text: r.name });
      tr.createEl("td", { text: String(r.cutCount) });
      tr.createEl("td", { text: String(r.fragments.length) });
      const sizesText = r.fragments
        .slice(0, 8)
        .map((f) => (f.length >= 1000 ? `${(f.length / 1000).toFixed(1)}k` : String(f.length)))
        .join(", ");
      tr.createEl("td", { text: r.fragments.length > 8 ? `${sizesText}, …` : sizesText });
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Tab 3: Find by Site
  // ──────────────────────────────────────────────────────────────────────────

  private buildFindBySiteTab(parent: HTMLElement): void {
    parent.createEl("p", {
      cls: "molbio-batch-hint",
      text: "Type an enzyme name to find all plasmids in the vault that contain a recognition site for it.",
    });

    const inputRow = parent.createDiv({ cls: "molbio-batch-find-input-row" });
    const inputId = "molbio-batch-find-enzyme";
    const suggestId = "molbio-batch-find-suggestions";
    inputRow.createEl("label", {
      text: "Enzyme",
      cls: "molbio-batch-find-label",
      attr: { for: inputId },
    });
    const input = inputRow.createEl("input", {
      cls: "molbio-batch-enzyme-input",
      attr: {
        id: inputId,
        name: "batch-find-enzyme",
        type: "text",
        placeholder: "e.g. EcoRI, BamHI",
        autocomplete: "off",
        autocorrect: "off",
        autocapitalize: "off",
        spellcheck: "false",
        role: "combobox",
        "aria-autocomplete": "list",
        "aria-controls": suggestId,
        "aria-expanded": "false",
      },
    }) as HTMLInputElement;

    const suggestEl = parent.createDiv({ cls: "molbio-batch-suggestions is-hidden" });
    suggestEl.id = suggestId;
    suggestEl.setAttribute("role", "listbox");
    suggestEl.setAttribute("aria-label", "Enzyme suggestions");

    const allNames = ALL_ENZYMES.map((e) => e.name);

    const closeSuggestions = () => {
      suggestEl.addClass("is-hidden");
      suggestEl.empty();
      input.setAttribute("aria-expanded", "false");
      input.removeAttribute("aria-activedescendant");
    };

    let optionEls: HTMLElement[] = [];

    const renderSuggestions = (matches: string[]) => {
      suggestEl.empty();
      optionEls = [];
      if (matches.length === 0) {
        closeSuggestions();
        return;
      }
      matches.forEach((m, idx) => {
        const item = suggestEl.createDiv({
          cls: "molbio-batch-suggestion-item",
          text: m,
        });
        const optId = `${suggestId}-opt-${idx + 1}`;
        item.id = optId;
        item.setAttribute("role", "option");
        item.setAttribute("tabindex", "-1");
        item.setAttribute("aria-selected", "false");
        optionEls.push(item);

        const pick = (returnFocus = true) => {
          input.value = m;
          closeSuggestions();
          if (returnFocus) input.focus();
        };

        item.addEventListener("pointerdown", (e) => {
          e.preventDefault();
          pick(true);
        });

        item.addEventListener("click", () => {
          pick(false);
        });

        item.addEventListener("focus", () => {
          for (const candidate of optionEls) {
            if (candidate !== item) {
              candidate.setAttribute("tabindex", "-1");
              candidate.setAttribute("aria-selected", "false");
              candidate.removeClass("is-selected");
            }
          }
          item.setAttribute("tabindex", "0");
          item.setAttribute("aria-selected", "true");
          item.addClass("is-selected");
          input.setAttribute("aria-activedescendant", optId);
        });

        item.addEventListener("keydown", (e: KeyboardEvent) => {
          switch (e.key) {
            case "Enter":
            case " ":
              e.preventDefault();
              e.stopPropagation();
              pick(true);
              break;
            case "ArrowDown": {
              e.preventDefault();
              e.stopPropagation();
              const next = optionEls[Math.min(idx + 1, optionEls.length - 1)];
              next?.focus();
              break;
            }
            case "ArrowUp": {
              e.preventDefault();
              e.stopPropagation();
              if (idx === 0) {
                input.focus();
                input.removeAttribute("aria-activedescendant");
                item.setAttribute("tabindex", "-1");
                item.setAttribute("aria-selected", "false");
                item.removeClass("is-selected");
              } else {
                optionEls[idx - 1]?.focus();
              }
              break;
            }
            case "Home": {
              e.preventDefault();
              e.stopPropagation();
              optionEls[0]?.focus();
              break;
            }
            case "End": {
              e.preventDefault();
              e.stopPropagation();
              optionEls[optionEls.length - 1]?.focus();
              break;
            }
            case "Escape": {
              e.preventDefault();
              e.stopPropagation();
              closeSuggestions();
              input.focus();
              break;
            }
          }
        });
      });
      suggestEl.removeClass("is-hidden");
      input.setAttribute("aria-expanded", "true");
    };

    input.addEventListener("input", () => {
      const q = input.value.trim().toLowerCase();
      if (q.length < 2) {
        closeSuggestions();
        return;
      }
      const matches = allNames.filter((n) => n.toLowerCase().startsWith(q)).slice(0, 10);
      renderSuggestions(matches);
    });

    input.addEventListener("blur", () => {
      // Delay to allow click on suggestion items to fire first.
      setTimeout(() => {
        if (suggestEl.contains(document.activeElement)) return;
        closeSuggestions();
      }, 150);
    });

    suggestEl.addEventListener("focusout", () => {
      setTimeout(() => {
        if (document.activeElement === input || suggestEl.contains(document.activeElement)) return;
        closeSuggestions();
      }, 150);
    });

    const runBtn = inputRow.createEl("button", {
      text: "Find",
      cls: "molbio-batch-run-btn mod-cta",
      attr: {
        type: "button",
        "aria-label": "Find plasmids by restriction site",
      },
    });
    const resultsEl = parent.createDiv({
      cls: "molbio-batch-results",
      attr: { role: "status", "aria-live": "polite" },
    });
    this.renderResultsPlaceholder(
      resultsEl,
      "Enter an enzyme name, then run Find to list matching plasmids.",
    );

    const doFind = () => {
      closeSuggestions();
      const rawName = input.value.trim();
      if (!rawName) {
        this.renderResultsWarning(resultsEl, "Enter an enzyme name before searching plasmids.");
        return;
      }
      const enzyme = findEnzyme(rawName);
      if (!enzyme) {
        const shown = rawName.length > 40 ? `${rawName.slice(0, 40)}…` : rawName;
        this.renderResultsWarning(resultsEl, `Unknown enzyme: "${shown}". Check spelling or choose a suggestion.`);
        return;
      }
      const found = filterPlasmidsWithSite(this.availablePlasmids, enzyme);
      this.renderFindBySiteResults(resultsEl, enzyme.name, found);
    };

    runBtn.addEventListener("click", doFind);
    input.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.key === "Enter") {
        doFind();
      } else if (e.key === "ArrowDown") {
        if (!suggestEl.hasClass("is-hidden") && optionEls.length > 0) {
          e.preventDefault();
          optionEls[0]?.focus();
        }
      } else if (e.key === "Escape") {
        if (!suggestEl.hasClass("is-hidden")) {
          e.preventDefault();
          closeSuggestions();
        }
      }
    });
  }

  private renderFindBySiteResults(
    container: HTMLElement,
    enzymeName: string,
    found: VaultPlasmid[],
  ): void {
    container.empty();
    container.dataset.state = "ready";
    container.createEl("h4", { text: `Plasmids with ${enzymeName} site` });
    const enzyme = findEnzyme(enzymeName);
    if (enzyme?.digestUnavailableReason) container.createEl("p", { text: enzyme.digestUnavailableReason });

    if (found.length === 0) {
      container.createEl("p", {
        text: `No plasmids in the vault contain a ${enzymeName} recognition site.`,
        cls: "molbio-batch-hint",
      });
      return;
    }

    container.createEl("p", {
      text: `${found.length} plasmid${found.length === 1 ? "" : "s"} found:`,
    });

    const list = container.createEl("ul", { cls: "molbio-batch-site-list" });
    for (const plasmid of found) {
      list.createEl("li", { text: this.plasmidLabel(plasmid) });
    }
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Module-level helper
// ────────────────────────────────────────────────────────────────────────────

function findRestrictionSitesForEnzyme(
  sequence: string,
  enzyme: Enzyme,
  topology: "circular" | "linear",
): number {
  return findRestrictionSites(sequence, [enzyme], topology).length;
}
