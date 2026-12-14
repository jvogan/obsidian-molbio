import { App, TFile, setIcon, type EventRef, type TAbstractFile } from "obsidian";
import { MolBioModal } from "./molbio-modal";
import { buildBarcodeLabelSvg, buildFreezerMap, type FreezerMapCell, type FreezerMapItem } from "../barcode-freezer";
import { normalizeInventoryWell, normalizeInventoryIdentity, parseInventoryAmount, parseInventoryItemMarkdown, type InventoryItem, type InventoryLocation } from "../notebook-inventory";
import { buildBarcodeLabelPayload, buildFreezerMapRecordPayload } from "../record-materializers";
import { withBusyButton, writeVaultTextWithCollisionPrompt } from "./modal-utils";
import { collectInventoryIndexAsync } from "./inventory-modal-bootstrap";
import { listBoxMoveJournals, moveInventoryBox } from "../inventory-box-move";
import { reportPendingBoxMoves } from "./freezer-box-recovery-modal";
import { notify } from "../util/notify";
import { setSvgAccessibleLabel } from "../util/svg-accessible-label";
import { createWellGrid, renderWellLegend, wireWellGrid } from "./well-grid";
import { activatePersistentPageView } from "./page-view-navigation";

/** VIEW_TYPE_INVENTORY in page-scale-views.ts, which this modal does not load. */
const INVENTORY_VIEW_TYPE = "molbio-inventory-view";

/** A status mark in the well, so a low or used-up tube does not look full. */
const STATUS_MARKS: Record<string, { icon: string; label: string }> = {
  low: { icon: "alert-triangle", label: "Low" },
  depleted: { icon: "x", label: "Depleted" },
  lost: { icon: "help-circle", label: "Lost" },
  archived: { icon: "archive", label: "Archived" },
};

export interface FreezerMapOptions {
  /** The box to show first; with a well, that well's stock opens. */
  location?: Partial<Pick<InventoryLocation, "freezer" | "shelf" | "box" | "well">>;
  /** Record a use of the stock. By default the Inventory page's Use dialog opens. */
  onUse?: (item: InventoryItem) => void;
  /** Exact stock requested from an inventory row, including a released well. */
  stockPath?: string;
  onHealth?: () => void;
}

/**
 * Short well labels: drop the trailing words every name in the box shares
 * ("miniprep 2", "glycerol"), so each well shows the part that tells it apart.
 * One word always stays.
 */
export function freezerWellLabels(names: readonly string[]): string[] {
  const words = names.map((name) => name.trim().split(/\s+/).filter(Boolean));
  let shared = 0;
  if (words.length > 1) {
    const shortest = Math.min(...words.map((w) => w.length));
    const wordFromEnd = (w: string[], k: number) => (w[w.length - 1 - k] ?? "").toLowerCase();
    while (shared < shortest - 1 && words.every((w) => wordFromEnd(w, shared) === wordFromEnd(words[0], shared))) shared++;
  }
  return words.map((w) => w.slice(0, w.length - shared).join(" "));
}

export function freezerMapItemsFromInventory(items: readonly InventoryItem[]): FreezerMapItem[] {
  return items.map((item) => ({
    id: item.id,
    path: item.path,
    name: item.name,
    freezer: item.location.freezer,
    shelf: item.location.shelf,
    box: item.location.box,
    well: item.location.well,
    barcode: item.barcode,
    status: item.status,
  }));
}

export class FreezerMapModal extends MolBioModal {
  private inventoryItems: FreezerMapItem[] = [];
  private inventoryRecords: InventoryItem[] = [];
  private freezer = "";
  private shelf = "";
  private box = "";
  private selectedWell = "";
  private selectedStockPath = "";
  private selectedStockId = "";
  private quarantineCount = 0;
  private loadGeneration = 0;
  private readonly locationInputs = new Map<string, HTMLInputElement>();
  private loadingInventory = true;
  private loadError: string | null = null;
  private resultEl!: HTMLElement;
  private recoveryEl!: HTMLElement;
  /**
   * Coalesce render() calls fired by rapid typing into the
   * freezer/shelf/box inputs. Each render rebuilds the freezer-cell grid + barcode SVG preview — a
   * full pass per keystroke chewed ~5-15ms on a 10x10 box.
   */
  private renderTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly RENDER_DEBOUNCE_MS = 60;
  private reloadTimer: ReturnType<typeof setTimeout> | null = null;
  private vaultRefs: EventRef[] = [];
  private focusWellOnLoad = "";

  constructor(app: App, private readonly options: FreezerMapOptions = {}) {
    super(app, { title: "Freezer map", size: "md" });
    const at = options.location;
    this.freezer = at?.freezer ?? "";
    this.shelf = at?.shelf ?? "";
    this.box = at?.box ?? "";
    this.selectedWell = normalizeInventoryWell(at?.well) ?? "";
    this.selectedStockPath = options.stockPath ?? "";
    this.focusWellOnLoad = this.selectedWell;
  }

  /** Debounced render wrapper used by all input listeners. */
  private scheduleRender(): void {
    if (this.renderTimer !== null) clearTimeout(this.renderTimer);
    this.renderTimer = setTimeout(() => {
      this.renderTimer = null;
      this.render();
    }, this.RENDER_DEBOUNCE_MS);
  }

  onClose(): void {
    // Clear any in-flight debounce so a still-pending render
    // can't fire on a detached resultEl after close.
    if (this.renderTimer !== null) {
      clearTimeout(this.renderTimer);
      this.renderTimer = null;
    }
    if (this.reloadTimer !== null) clearTimeout(this.reloadTimer);
    this.reloadTimer = null;
    for (const ref of this.vaultRefs) this.app.vault.offref(ref);
    this.vaultRefs = [];
    this.loadGeneration++;
    super.onClose();
  }

  onOpen(): void {
    super.onOpen();
    this.contentEl.empty();
    this.contentEl.addClass("molbio-freezer-map-modal");

    const controls = this.contentEl.createDiv({ cls: "molbio-wellmap-controls" });
    for (const [label, getter, setter] of [
      ["Freezer", () => this.freezer, (v: string) => { this.freezer = v; }],
      ["Shelf", () => this.shelf, (v: string) => { this.shelf = v; }],
      ["Box", () => this.box, (v: string) => { this.box = v; }],
    ] as const) {
      const wrap = controls.createEl("label");
      wrap.createSpan({ text: label });
      const input = wrap.createEl("input", {
        attr: {
          type: "text",
          autocomplete: "off",
          autocorrect: "off",
          autocapitalize: "off",
          spellcheck: "false",
        },
      });
      input.value = getter();
      input.setAttribute("aria-label", label);
      this.locationInputs.set(label, input);
      input.addEventListener("input", () => {
        this.selectedStockPath = "";
        setter(input.value);
        // Debounce rapid input changes so we don't rebuild
        // the freezer-cell grid on every keystroke.
        this.scheduleRender();
      });
    }


    const actions = this.contentEl.createDiv({ cls: "molbio-wellmap-actions" });
    const boxActions = actions.createDiv({ cls: "molbio-wellmap-action-group" });
    const refreshBtn = boxActions.createEl("button", { text: "Refresh inventory", attr: { type: "button" } });
    refreshBtn.addEventListener("click", () => void this.loadInventory());
    const noteBtn = boxActions.createEl("button", { text: "Create freezer note", attr: { type: "button" } });
    noteBtn.setAttribute("aria-label", "Create freezer note in the vault");
    noteBtn.addEventListener("click", () => void this.writeFreezerNote(noteBtn));

    const moveBtn = boxActions.createEl("button", { text: "Move this box…", attr: { type: "button" } });
    moveBtn.addEventListener("click", () => this.openBoxMove());

    this.recoveryEl = boxActions.createSpan();
    this.refreshRecoveryEntry();

    // The label buttons are a group of their own, said so: a word, then the two buttons.
    const labelActions = actions.createDiv({ cls: "molbio-wellmap-action-group", attr: { role: "group", "aria-label": "Labels" } });
    labelActions.createSpan({ cls: "molbio-wellmap-action-caption", text: "Labels" });
    const labelBtn = labelActions.createEl("button", { text: "Create selected label", attr: { type: "button" } });
    labelBtn.addEventListener("click", () => void this.writeLabels(labelBtn, false));
    const allLabelsBtn = labelActions.createEl("button", { text: "Create all occupied labels", attr: { type: "button" } });
    allLabelsBtn.addEventListener("click", () => void this.writeLabels(allLabelsBtn, true));

    this.resultEl = this.contentEl.createDiv();
    this.resultEl.setAttribute("aria-live", "polite");
    this.render();
    void this.loadInventory();
    // A use recorded from a well, or any edit to a mapped stock, redraws the box.
    if (typeof this.app.vault?.on === "function") {
      const changed = (file: TAbstractFile, oldPath?: string) => {
        if (oldPath && (this.selectedStockPath === oldPath || this.selectedStockPath.startsWith(oldPath + "/"))) {
          this.selectedStockPath = file.path + this.selectedStockPath.slice(oldPath.length);
        }
        if (!file.path.endsWith(".md") && !oldPath && file instanceof TFile) return;
        if (this.reloadTimer !== null) clearTimeout(this.reloadTimer);
        this.reloadTimer = setTimeout(() => {
          this.reloadTimer = null;
          void this.loadInventory(true);
        }, 100);
      };
      this.vaultRefs = [this.app.vault.on("modify", changed), this.app.vault.on("rename", changed),
        this.app.vault.on("create", changed), this.app.vault.on("delete", changed)];
    }
  }

  private refreshRecoveryEntry(): void {
    if (!this.recoveryEl) return;
    this.recoveryEl.empty();
    if (typeof this.app.vault?.getFiles !== "function" || listBoxMoveJournals(this.app).length === 0) return;
    const button = this.recoveryEl.createEl("button", { text: "Move recovery", cls: "mod-warning", attr: { type: "button" } });
    button.addEventListener("click", () => {
      void reportPendingBoxMoves(this.app, true, () => this.loadInventory())
        .catch((error) => notify.error("Move recovery", error))
        .finally(() => this.refreshRecoveryEntry());
    });
  }

  private items(): FreezerMapItem[] {
    return this.inventoryItems;
  }

  private async loadInventory(quiet = false): Promise<void> {
    const session = this.captureModalSession();
    const generation = ++this.loadGeneration;
    this.refreshRecoveryEntry();
    if (!quiet) {
      this.loadingInventory = true;
      this.loadError = null;
      this.render();
    }
    try {
      const index = await collectInventoryIndexAsync(this.app);
      if (!this.isModalSessionCurrent(session) || generation !== this.loadGeneration) return;
      this.inventoryItems = freezerMapItemsFromInventory(index.items);
      this.inventoryRecords = index.items;
      this.quarantineCount = index.quarantined?.length ?? 0;
      if (this.selectedStockPath) {
        const stock = index.items.find((item) => item.path === this.selectedStockPath);
        if (stock && (!this.selectedStockId || stock.id === this.selectedStockId)) {
          this.selectedStockId = stock.id;
          this.selectedWell = normalizeInventoryWell(stock.location.well) ?? "";
          this.freezer = stock.location.freezer ?? "";
          this.shelf = stock.location.shelf ?? "";
          this.box = stock.location.box ?? "";
          for (const [label, value] of [["Freezer", this.freezer], ["Shelf", this.shelf], ["Box", this.box]]) {
            const input = this.locationInputs.get(label);
            if (input) input.value = value;
          }
        } else {
          this.selectedStockPath = "";
          this.selectedStockId = "";
          this.selectedWell = "";
          this.focusWellOnLoad = "";
        }
      }
      if (!this.freezer && !this.box) {
        const first = this.inventoryItems.find((item) => item.freezer && item.box && item.well);
        if (first) {
          this.freezer = first.freezer ?? "";
          this.shelf = first.shelf ?? "";
          this.box = first.box ?? "";
          for (const [label, value] of [["Freezer", this.freezer], ["Shelf", this.shelf], ["Box", this.box]]) {
            const input = this.locationInputs.get(label);
            if (input) input.value = value;
          }
        }
      }
    } catch (err) {
      if (!this.isModalSessionCurrent(session) || generation !== this.loadGeneration) return;
      this.loadError = err instanceof Error ? err.message : String(err);
    } finally {
      if (this.isModalSessionCurrent(session) && generation === this.loadGeneration) {
        this.loadingInventory = false;
        this.render();
        // Opened from a stock's location: start on that stock's well.
        const well = this.focusWellOnLoad;
        this.focusWellOnLoad = "";
        if (well && !this.loadError) this.openWell(well, true);
      }
    }
  }

  private map() {
    return buildFreezerMap({ items: this.items(), freezer: this.freezer, shelf: this.shelf, box: this.box });
  }

  private render(): void {
    this.resultEl.empty();
    if (this.loadingInventory || this.loadError) {
      this.resultEl.createEl("p", { text: this.loadError ?? "Loading inventory…" });
      return;
    }
    if (this.quarantineCount) {
      this.resultEl.createEl("p", { text: `${countLabel(this.quarantineCount, "inventory record")} quarantined; review Health to repair their identities.` });
      const health = this.resultEl.createEl("button", { text: "Review Health", attr: { type: "button" } });
      health.addEventListener("click", () => {
        if (this.options.onHealth) this.options.onHealth();
        else void import("./inventory-modal").then(async ({ InventoryModal }) => {
          const inventory = new InventoryModal(this.app, await collectInventoryIndexAsync(this.app), null);
          inventory.open();
          await inventory.reviewInventoryHealth();
        }).catch((error) => notify.error("Inventory health", error));
      });
    }
    if (!this.inventoryItems.length) {
      if (this.quarantineCount) return;
      this.resultEl.createEl("p", { text: "No inventory items yet. Register an item to map its location." });
      return;
    }
    try {
      const map = this.map();
      const filled = map.cells.filter((cell) => cell.item).length;
      const head = this.resultEl.createDiv({ cls: "molbio-wellmap-map-head" });
      const summary = head.createDiv({ cls: "molbio-wellmap-summary" });
      summary.createSpan({ text: `${map.rows} × ${map.columns} box` });
      summary.createSpan({ text: `${filled} of ${map.cells.length} wells filled` });
      if (map.duplicateWells.length) {
        summary.createSpan({ cls: "is-warning", text: countLabel(map.duplicateWells.length, "shared well") });
      }
      if (map.duplicateBarcodes.length) {
        summary.createSpan({ cls: "is-warning", text: countLabel(map.duplicateBarcodes.length, "duplicate barcode") });
      }
      const occupied = map.cells.filter((cell) => cell.item);
      const picker = head.createEl("select", { attr: { "aria-label": "Choose well for label" } });
      picker.createEl("option", { text: "Choose a well…", attr: { value: "" } });
      for (const cell of occupied) {
        picker.createEl("option", { text: `${cell.well} · ${cell.item!.name || cell.item!.id}`, attr: { value: cell.well } });
      }
      if (!occupied.some((cell) => cell.well === this.selectedWell)) this.selectedWell = "";
      picker.value = this.selectedWell;
      picker.addEventListener("change", () => {
        this.selectedWell = picker.value;
        this.selectedStockPath = "";
        this.renderKeepingBoxScroll();
      });
      const legend = renderWellLegend(head, [
        { swatch: "is-filled", label: "Filled" },
        { swatch: "is-empty", label: "Empty" },
        ...(map.duplicateWells.length ? [{ swatch: "has-conflict" as const, label: "Shared well" }] : []),
      ]);
      const statuses = new Set(occupied.map((cell) => cell.item!.status ?? ""));
      for (const [status, mark] of Object.entries(STATUS_MARKS)) {
        if (!statuses.has(status)) continue;
        const entry = legend.createSpan({ cls: "molbio-wellmap-legend-item" });
        setIcon(entry.createSpan({ cls: "molbio-freezer-cell-mark" }), mark.icon);
        entry.createSpan({ text: mark.label });
      }
      const labels = freezerWellLabels(occupied.map((cell) => cell.item!.name || cell.item!.id));
      const labelOf = new Map(occupied.map((cell, i) => [cell.well, labels[i]]));

      // A narrow dialog scrolls the box sideways rather than cut every name.
      const gridScroll = this.resultEl.createDiv({ cls: "molbio-freezer-grid-scroll" });
      const frame = createWellGrid(gridScroll, {
        cls: "molbio-freezer-grid",
        columns: map.columns,
        ariaLabel: `Freezer box ${this.box || ""} layout, ${map.rows} by ${map.columns}`,
      });
      let row: HTMLElement | null = null;
      let rowIndex = 0;
      for (const cell of map.cells) {
        if (cell.column === 1) row = frame.addRow(rowIndex++);
        const el = (row ?? frame.grid).createDiv({ cls: `molbio-freezer-cell${cell.item ? " is-filled" : ""}${cell.conflicts.length ? " has-conflict" : ""}` });
        el.setAttribute("role", "gridcell");
        el.dataset.well = cell.well;
        el.createSpan({ cls: "molbio-sr-only", text: cell.well });
        if (cell.item) {
          const shared = cell.conflicts.map((other) => `also ${other.name || other.id}`);
          const tip = [cell.item.id, cell.item.name, cell.item.barcode, cell.item.status, ...shared].filter(Boolean).join(" | ");
          el.dataset.freezerDetail = `${cell.well}: ${tip}`;
          const status = cell.item.status ?? "";
          if (status) el.dataset.status = status;
          if (cell.well === this.selectedWell) el.addClass("is-selected");
          el.setAttribute("aria-selected", String(cell.well === this.selectedWell));
          const mark = STATUS_MARKS[status];
          if (mark) {
            el.addClass(`is-status-${status}`);
            setIcon(el.createSpan({ cls: "molbio-freezer-cell-mark", attr: { "aria-hidden": "true" } }), mark.icon);
          }
          // The visible name is a short copy of the detail below; screen
          // readers get the full detail once.
          el.createSpan({ cls: "molbio-freezer-cell-name", text: labelOf.get(cell.well) ?? cell.item.name ?? cell.item.id, attr: { "aria-hidden": "true" } });
          // A name the well cannot show in full is read from the hover label (the app's own tooltip); the label also
          // carries what the well's text announced: the stock's ID, its barcode and any stock sharing the well.
          const statusWord = status === "in-stock" ? "In stock" : status.charAt(0).toUpperCase() + status.slice(1);
          el.setAttribute("aria-label", [
            cell.item.name || cell.item.id,
            cell.well,
            statusWord,
            cell.item.id && cell.item.id !== cell.item.name ? `ID ${cell.item.id}` : "",
            cell.item.barcode ? `barcode ${cell.item.barcode}` : "",
            ...cell.conflicts.map((other) => `also ${other.name || other.id}`),
          ].filter(Boolean).join(" · "));
          el.createSpan({ cls: "molbio-sr-only", text: ` ${tip}` });
        } else {
          el.createSpan({ cls: "molbio-sr-only", text: " empty" });
        }
      }
      const readout = this.resultEl.createDiv({ cls: "molbio-wellmap-readout" });
      wireWellGrid(
        frame.grid,
        readout,
        (el) => el.dataset.freezerDetail ?? `${el.dataset.well}: empty`,
        "Hover over or focus a well to see its item.",
      );
      // A filled well opens its stock: click, Enter or Space.
      const openFrom = (target: EventTarget | null): boolean => {
        const el = (target as Element | null)?.closest?.<HTMLElement>('[role="gridcell"].is-filled');
        if (!el?.dataset.well) return false;
        this.openWell(el.dataset.well);
        return true;
      };
      frame.grid.addEventListener("click", (event) => { openFrom(event.target); });
      frame.grid.addEventListener("keydown", (event) => {
        if ((event.key === "Enter" || event.key === " ") && openFrom(event.target)) event.preventDefault();
      });
      // The stock and its label preview sit in one region that keeps its height with or without a well open, so
      // opening a well never changes the dialog's size.
      const detail = this.resultEl.createDiv({ cls: "molbio-freezer-detail" });
      this.renderStock(map.cells.find((cell) => cell.well === this.selectedWell), detail);
      if (map.warnings.length) {
        const warnings = this.resultEl.createEl("ul", { cls: "molbio-wellmap-warnings" });
        warnings.setAttribute("aria-label", "Items without a well in this box");
        for (const warning of map.warnings) warnings.createEl("li", { text: warning });
      }

      const selectedCell = map.cells.find((cell) => cell.well === this.selectedWell);
      const first = selectedCell?.occupants?.find((item) => item.path === this.selectedStockPath) ?? selectedCell?.item;
      if (!first) detail.createDiv({ cls: "molbio-freezer-detail-hint", text: "Select a filled well to see its stock and label preview." });
      if (first) {
        const labelBox = detail.createDiv({ cls: "molbio-freezer-detail-label" });
        labelBox.createEl("h3", { text: "Selected label preview" });
        const preview = labelBox.createDiv({ cls: "molbio-label-preview" });
        const labelText = first.name || first.id;
        // buildBarcodeLabelSvg internally XML-escapes user content (see
        // src/barcode-freezer.ts escapeXml), but rather than relying on
        // innerHTML at all we parse the SVG in a detached XML document and
        // adopt the resulting <svg> element. No user content ever touches the
        // live DOM via innerHTML.
        // A barcode the label cannot encode says so inside the preview, so the detail region keeps its size.
        let svgEl: SVGElement | null = null;
        let previewError = "";
        try {
          svgEl = parseSvg(buildBarcodeLabelSvg(first.barcode || first.id, labelText));
        } catch (err) {
          previewError = err instanceof Error ? err.message : String(err);
        }
        if (svgEl) {
          svgEl.setAttribute("role", "img");
          // An aria-label on an SVG node makes Obsidian's tooltip handler throw on hover (the svg-aria-label guard).
          setSvgAccessibleLabel(svgEl, `Barcode for ${labelText}`, svgEl);
          preview.appendChild(svgEl);
        } else {
          preview.setText(previewError || "Could not render barcode preview.");
          if (previewError) preview.setAttribute("role", "alert");
        }
      }
    } catch (err) {
      const errBox = this.resultEl.createDiv({ cls: "molbio-wellmap-error" });
      errBox.setAttribute("role", "alert");
      errBox.setText(err instanceof Error ? err.message : String(err));
    }
  }

  /** A redraw for the same box (a well opened, a stock picked in a shared well) leaves a scrolled box where it was. */
  private renderKeepingBoxScroll(): void {
    const scrolled = this.resultEl.querySelector<HTMLElement>(".molbio-freezer-grid-scroll");
    const offsets = scrolled ? { top: scrolled.scrollTop, left: scrolled.scrollLeft } : null;
    this.render();
    const redrawn = this.resultEl.querySelector<HTMLElement>(".molbio-freezer-grid-scroll");
    if (redrawn && offsets) { redrawn.scrollTop = offsets.top; redrawn.scrollLeft = offsets.left; }
  }

  /**
   * The box scrolls in its own frame, so a well opened from Inventory (the first open) can sit below or beside the
   * visible part. Move the frame's own offsets the least that puts the well inside it; nothing else scrolls, the dialog
   * included (`scrollIntoView` would also move the dialog).
   */
  private revealWellInFrame(cell: HTMLElement): void {
    const frame = cell.closest<HTMLElement>(".molbio-freezer-grid-scroll");
    if (!frame) return;
    const outer = frame.getBoundingClientRect();
    // The part of the frame a well can show in is its padding box less any classic scrollbar (the system's "always
    // show scroll bars" setting makes one of 15 px or so under and beside the box). The border box would leave the
    // revealed well half under the bar. A frame that reports no client size (no layout) falls back to the border box.
    const hasClient = frame.clientHeight > 0 && frame.clientWidth > 0;
    const area = hasClient
      ? { top: outer.top + frame.clientTop, left: outer.left + frame.clientLeft, bottom: outer.top + frame.clientTop + frame.clientHeight, right: outer.left + frame.clientLeft + frame.clientWidth }
      : outer;
    const box = cell.getBoundingClientRect();
    if (box.top < area.top) frame.scrollTop += box.top - area.top;
    else if (box.bottom > area.bottom) frame.scrollTop += box.bottom - area.bottom;
    if (box.left < area.left) frame.scrollLeft += box.left - area.left;
    else if (box.right > area.right) frame.scrollLeft += box.right - area.right;
  }

  /** Open a well's stock below the grid and keep focus on that well. `reveal` is the first open from a stock's location. */
  private openWell(well: string, reveal = false): void {
    const normalized = normalizeInventoryWell(well) ?? "";
    if (normalized !== this.selectedWell) this.selectedStockPath = "";
    this.selectedWell = normalized;
    this.renderKeepingBoxScroll();
    const cell = this.resultEl.querySelector<HTMLElement>(`[role="gridcell"][data-well="${this.selectedWell}"]`);
    if (!cell) return;
    this.resultEl.querySelectorAll<HTMLElement>('[role="gridcell"]').forEach((other) => { other.tabIndex = other === cell ? 0 : -1; });
    cell.focus({ preventScroll: true });
    if (reveal) this.revealWellInFrame(cell);
  }

  private recordFor(cell: FreezerMapCell): InventoryItem | undefined {
    const item = this.selectedStockPath
      ? cell.occupants?.find((candidate) => candidate.path === this.selectedStockPath)
      : cell.item;
    return item?.path ? this.inventoryRecords.find((record) => record.path === item.path && record.id === item.id) : undefined;
  }

  /** Read the current note before an action: a reused path must never open or consume another stock. */
  /** Edits to other notes never cancel the action; a new selection, or a change to this stock's file or bytes, does. */
  private async currentStock(record: InventoryItem, action: (current: InventoryItem, check: () => Promise<void>) => void | Promise<void>): Promise<void> {
    const session = this.captureModalSession();
    const file = this.app.vault.getAbstractFileByPath(record.path);
    if (!(file instanceof TFile)) throw new Error("The stock note moved or was deleted; refresh the map.");
    const source = await this.app.vault.read(file);
    const current = parseInventoryItemMarkdown(source, file.path);
    const check = async () => {
      if (!this.isModalSessionCurrent(session)) throw new Error("The freezer map closed.");
      if (current.id !== record.id) throw new Error("The stock note was replaced; refresh the map.");
      const changed = () => this.selectedStockPath !== record.path || this.selectedStockId !== record.id
        || file.path !== record.path || this.app.vault.getAbstractFileByPath(record.path) !== file;
      if (changed() || await this.app.vault.read(file) !== source || changed() || !this.isModalSessionCurrent(session)) {
        throw new Error("The selected stock changed; select it again in the map.");
      }
    };
    await check();
    await action(current, check);
  }

  private renderStock(cell: FreezerMapCell | undefined, parent: HTMLElement = this.resultEl): void {
    const record = cell ? this.recordFor(cell) : undefined;
    if (!cell || !record) return;
    this.selectedStockPath = record.path;
    this.selectedStockId = record.id;
    const panel = parent.createDiv({ cls: "molbio-freezer-stock", attr: { role: "group", "aria-label": `Stock in ${cell.well}` } });
    if ((cell.occupants?.length ?? 0) > 1) {
      const picker = panel.createEl("select", { attr: { "aria-label": `Choose stock in ${cell.well}` } });
      for (const stock of cell.occupants ?? []) {
        picker.createEl("option", { text: `${stock.name || stock.id} · ${stock.status ?? ""} · ${stock.path}`, attr: { value: stock.path ?? "" } });
      }
      picker.value = record.path;
      picker.addEventListener("change", () => { this.selectedStockPath = picker.value; this.selectedStockId = ""; this.renderKeepingBoxScroll(); });
    }
    panel.createDiv({ cls: "molbio-freezer-stock-name", text: record.name || record.id });
    const status = record.status === "in-stock" ? "In stock" : record.status.charAt(0).toUpperCase() + record.status.slice(1);
    panel.createDiv({ cls: "molbio-freezer-stock-meta", text: [cell.well, status, record.amount].filter(Boolean).join(" · ") });
    const actions = panel.createDiv({ cls: "molbio-freezer-stock-actions" });
    const open = actions.createEl("button", { text: "Open note", attr: { type: "button" } });
    open.addEventListener("click", () => {
      void this.currentStock(record, (current) => {
        this.close();
        return this.app.workspace.openLinkText(current.path, "", false);
      }).catch((error) => notify.error("Open stock", error));
    });
    const usable = !["lost", "archived", "depleted"].includes(record.status)
      && (parseInventoryAmount(record.amount ?? "")?.value ?? 0) > 0;
    if (!usable) return;
    const use = actions.createEl("button", { text: "Use…", cls: "mod-cta", attr: { type: "button" } });
    use.addEventListener("click", () => {
      void this.currentStock(record, async (current, check) => {
        if (["lost", "archived", "depleted"].includes(current.status)) throw new Error("This stock is no longer available; refresh the map.");
        if (this.options.onUse) this.options.onUse(current);
        else {
          const leaf = await activatePersistentPageView(this.app.workspace, INVENTORY_VIEW_TYPE);
          await check();
          (leaf as { view?: { useStock?: (path: string, expectedId?: string) => void } }).view?.useStock?.(current.path, current.id);
        }
      }).catch((error) => notify.error("Use stock", error));
    });
  }

  private async writeFreezerNote(button: HTMLButtonElement): Promise<void> {
    try {
      await keepButtonWidth(button, () => withBusyButton(button, "Creating note…", async () => {
        const payload = buildFreezerMapRecordPayload({ map: this.map() });
        const writtenPath = await writeVaultTextWithCollisionPrompt(this.app, payload.path, payload.content);
        if (writtenPath === null) return; // user cancelled
        notify.createdNote(`${this.freezer} · ${this.box}`, writtenPath);
      }));
    } catch (err) {
      notify.error("Create freezer note", err);
    }
  }

  private openBoxMove(): void {
    const from = { freezer: this.freezer, shelf: this.shelf, box: this.box };
    const sameName = (a: string | undefined, b: string | undefined) => normalizeInventoryIdentity(a ?? "") === normalizeInventoryIdentity(b ?? "");
    const affected = this.inventoryRecords.filter((item) =>
      sameName(item.location.freezer, from.freezer) && sameName(item.location.shelf, from.shelf) && sameName(item.location.box, from.box),
    );
    if (!from.freezer || !from.box || affected.length === 0) {
      notify.warn("Choose a box with registered items first.");
      return;
    }
    new FreezerBoxMoveModal(this.app, affected, from, async (to, actor) => {
      try {
        await this.moveBox(affected, from, to, actor);
        this.freezer = to.freezer;
        this.shelf = to.shelf;
        this.box = to.box;
        for (const [label, value] of [["Freezer", to.freezer], ["Shelf", to.shelf], ["Box", to.box]]) {
          const input = this.locationInputs.get(label);
          if (input) input.value = value;
        }
      } finally {
        // A paused move may already have changed some notes.
        await this.loadInventory();
      }
    }).open();
  }

  private async moveBox(
    affected: InventoryItem[],
    from: Pick<InventoryLocation, "freezer" | "shelf" | "box">,
    to: { freezer: string; shelf: string; box: string },
    actor: string,
  ): Promise<void> {
    await moveInventoryBox(this.app, affected, from, to, actor);
    notify.ok(`Moved ${countLabel(affected.length, "item")} to ${[to.freezer, to.shelf, to.box].filter(Boolean).join(" / ")}`);
  }

  private async writeLabels(button: HTMLButtonElement, all: boolean): Promise<void> {
    try {
      await keepButtonWidth(button, () => withBusyButton(button, "Creating labels…", async () => {
        const cells = this.map().cells.filter((cell) => cell.item && (all || cell.well === this.selectedWell));
        if (cells.length === 0) throw new Error(all ? "No occupied wells in this box." : "Choose an occupied well first.");
        // A value the label format cannot encode skips that label; the others are still made.
        const skipped: string[] = [];
        for (const cell of cells) {
          const item = !all ? cell.occupants?.find((candidate) => candidate.path === this.selectedStockPath) ?? cell.item! : cell.item!;
          let svg: string;
          try { svg = buildBarcodeLabelSvg(item.barcode || item.id, item.name || item.id); }
          catch (err) {
            skipped.push(`${item.name || item.id} (${err instanceof Error ? err.message : String(err)})`);
            continue;
          }
          const payload = buildBarcodeLabelPayload({ value: item.barcode || item.id, label: item.name || item.id, svg }, this.app);
          const writtenPath = await writeVaultTextWithCollisionPrompt(this.app, payload.path, payload.content);
          if (writtenPath === null) return;
          notify.createdNote(item.name || item.id, writtenPath);
        }
        if (skipped.length) notify.warn(`Skipped ${countLabel(skipped.length, "label")}: ${skipped.join("; ")}`);
      }));
    } catch (err) {
      notify.error("Create label", err);
    }
  }
}

/** The busy label is shorter than the button's own: the button keeps its width, so nothing beside or below it moves or re-wraps. */
async function keepButtonWidth(button: HTMLButtonElement, run: () => Promise<void>): Promise<void> {
  if (button.disabled || button.getAttribute("aria-disabled") === "true") return;
  const width = button.offsetWidth;
  if (width) button.style.minWidth = `${width}px`;
  try { await run(); } finally { button.style.removeProperty("min-width"); }
}

function countLabel(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

class FreezerBoxMoveModal extends MolBioModal {
  constructor(
    app: App,
    private readonly affected: InventoryItem[],
    private readonly from: Pick<InventoryLocation, "freezer" | "shelf" | "box">,
    private readonly onMove: (to: { freezer: string; shelf: string; box: string }, actor: string) => Promise<void>,
  ) {
    super(app, { title: "Move this box", size: "md" });
  }

  onOpen(): void {
    super.onOpen();
    this.contentEl.empty();
    this.contentEl.addClass("molbio-freezer-map-modal", "molbio-freezer-box-move-modal");
    this.contentEl.createEl("p", { text: `${countLabel(this.affected.length, "item")} will move. Their wells stay the same.` });
    const list = this.contentEl.createEl("ul", { attr: { "aria-label": "Affected inventory items" } });
    for (const item of this.affected) list.createEl("li", { text: `${item.location.well ?? "No well"} · ${item.name}` });
    const form = this.contentEl.createEl("form", { cls: "molbio-wellmap-controls" });
    const field = (label: string, value: string): HTMLInputElement => {
      const wrap = form.createEl("label");
      wrap.createSpan({ text: label });
      const input = wrap.createEl("input", { attr: { type: "text", required: "true" } }) as HTMLInputElement;
      input.value = value;
      return input;
    };
    const freezer = field("New freezer", this.from.freezer ?? "");
    const shelf = field("New shelf", this.from.shelf ?? "");
    const box = field("New box", this.from.box ?? "");
    const actorLabel = form.createEl("label");
    actorLabel.createSpan({ text: "Actor" });
    const actor = actorLabel.createEl("input", { attr: { type: "text", placeholder: "Name or initials" } }) as HTMLInputElement;
    const error = this.contentEl.createEl("p", { cls: "molbio-wellmap-error is-hidden", attr: { role: "alert" } });
    const actions = this.contentEl.createDiv({ cls: "molbio-inventory-form-actions" });
    const cancel = actions.createEl("button", { text: "Cancel", attr: { type: "button" } });
    cancel.addEventListener("click", () => this.close());
    const submit = actions.createEl("button", { text: `Move ${countLabel(this.affected.length, "item")}`, cls: "mod-cta", attr: { type: "button" } }) as HTMLButtonElement;
    submit.addEventListener("click", () => {
      if (!freezer.value.trim() || !box.value.trim()) {
        error.setText("Enter a freezer and box.");
        error.removeClass("is-hidden");
        return;
      }
      submit.disabled = true;
      void this.onMove({ freezer: freezer.value.trim(), shelf: shelf.value.trim(), box: box.value.trim() }, actor.value.trim()).then(
        () => this.close(),
        (failure) => {
          submit.disabled = listBoxMoveJournals(this.app).length > 0;
          error.setText(failure instanceof Error ? failure.message : String(failure));
          error.removeClass("is-hidden");
        },
      );
    });
    queueMicrotask(() => freezer.focus());
  }
}

/**
 * Parse SVG markup into a detached SVG element without touching the live DOM
 * via innerHTML. The barcode builder already XML-escapes user content; this
 * adds an extra layer of separation so the live document never sees a
 * partially-parsed string.
 */
function parseSvg(markup: string): SVGElement | null {
  try {
    const doc = new DOMParser().parseFromString(markup, "image/svg+xml");
    const root = doc.documentElement;
    if (!root || root.nodeName === "parsererror") return null;
    return document.importNode(root, true) as unknown as SVGElement;
  } catch {
    return null;
  }
}
