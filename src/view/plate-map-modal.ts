import { App } from "obsidian";
import { isPlateMapFieldHeader, readPlateMapTable, type PlateMap, type PlateMapTable } from "../plate-map";
import { buildLabopProtocolExport, buildOpentronsProtocolExport } from "../protocol-export";
import { buildPlateMapRecordPayload } from "../lab-record-materializers";
import { readTabularFile, TABULAR_FILE_ACCEPT, worksheetColumnView, worksheetToCsvWithRows, type TabularWorkbook, type TabularWorksheet } from "../util/tabular-import";
import { withBusyButton, writeVaultTextWithCollisionPrompt } from "./modal-utils";
import { MolBioModal } from "./molbio-modal";
import { notify } from "../util/notify";
import { createWellGrid, renderWellLegend, wireWellGrid } from "./well-grid";

let nextSaveHintId = 0;

/** An opened workbook: only visible worksheets are offered, and none is read until one is chosen. */
interface WorkbookSource {
  fileName: string;
  workbook: TabularWorkbook;
  sheets: { index: number; name: string }[];
  hiddenCount: number;
  /** Workbook index of the worksheet now in the text box, or null while the user still has to choose. */
  sheetIndex: number | null;
  warnings: readonly string[];
  rawSheet?: TabularWorksheet;
  sheet?: TabularWorksheet;
  headerRow?: number;
  includeHiddenRows?: boolean;
  includeHiddenColumns?: boolean;
}

export class PlateMapModal extends MolBioModal {
  private plateId = "plate-1";
  private format: "96" | "384" = "96";
  private csv = "well,sampleId,inventoryId,constructPath,tracePath,status,barcode,notes\n";
  /** The untouched starter header is a placeholder: pasting a table over it replaces it. */
  private readonly starterCsv = this.csv;
  private resultEl!: HTMLElement;
  private sourceEl!: HTMLElement;
  private textarea!: HTMLTextAreaElement;
  private noteBtn!: HTMLButtonElement;
  private saveHintEl!: HTMLElement;
  /** The newest parse shown in the preview; the save button follows it. */
  private table: PlateMapTable | null = null;
  /**
   * Counts file reads and edits. A read keeps its number and may only write to
   * the dialog while the number is current, so a slow file cannot replace text
   * the user typed, a newer file, or a closed dialog.
   */
  private sourceGeneration = 0;
  private reading = false;
  private readingLabel = "";
  private sourceError = "";
  private statusText = "";
  private dragging = false;
  private restoreSheetFocus = false;
  private restoreHeaderFocus = false;
  private restoreColumnScopeFocus = false;
  /** A workbook with several visible worksheets, waiting for the user to pick one. */
  private pendingSource: WorkbookSource | null = null;
  /** The workbook whose worksheet is now in the text box. */
  private source: WorkbookSource | null = null;
  /** Text-box line number -> worksheet row, so messages name the row Excel shows. */
  private worksheetRows: ReadonlyMap<number, number> | null = null;
  /** Detaches the drop listeners of the last open, so a reopened dialog never doubles them. */
  private detachFileDrop: (() => void) | null = null;
  /**
   * Debounce rapid `input` events on the plateId/CSV fields.
   * Pre-fix each keystroke re-parsed the CSV, rebuilt up to 384 grid cells,
   * and recomputed Opentrons + LabOP protocol previews (sliced to 1200 chars
   * but still O(rows*cols*reagents)). At 384-well format on a slow box this
   * was a noticeable typing lag.
   */
  private renderTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly RENDER_DEBOUNCE_MS = 60;

  constructor(app: App) {
    super(app, { title: "Plate map", size: "lg" });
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
    // Drop any pending debounced render so it can't fire on
    // a detached resultEl after close.
    if (this.renderTimer !== null) {
      clearTimeout(this.renderTimer);
      this.renderTimer = null;
    }
    // A file still being read must not write to a closed dialog; the workbook
    // is released so a reopened dialog starts without it.
    this.sourceGeneration++;
    this.reading = false;
    this.source = null;
    this.pendingSource = null;
    this.worksheetRows = null;
    this.detachFileDrop?.();
    this.detachFileDrop = null;
    super.onClose();
  }

  onOpen(): void {
    super.onOpen();
    this.contentEl.empty();
    this.contentEl.addClass("molbio-plate-map-modal");

    const controls = this.contentEl.createDiv({ cls: "molbio-wellmap-controls" });
    const idLabel = controls.createEl("label");
    idLabel.createSpan({ text: "Plate ID" });
    const idInput = idLabel.createEl("input", {
      attr: {
        type: "text",
        autocomplete: "off",
        autocorrect: "off",
        autocapitalize: "off",
        spellcheck: "false",
      },
    });
    idInput.value = this.plateId;
    idInput.setAttribute("aria-label", "Plate ID");
    idInput.addEventListener("input", () => {
      this.plateId = idInput.value.trim() || "plate-1";
      // Debounce render — see field comment.
      this.scheduleRender();
    });

    const formatLabel = controls.createEl("label");
    formatLabel.createSpan({ text: "Format" });
    const select = formatLabel.createEl("select");
    select.setAttribute("aria-label", "Plate format (96 or 384 wells)");
    for (const value of ["96", "384"] as const) select.createEl("option", { text: `${value}-well`, value });
    select.value = this.format;
    select.addEventListener("change", () => {
      this.format = select.value === "384" ? "384" : "96";
      this.render();
    });

    // File intake: choose a file, drop one anywhere in the dialog, or paste a table below.
    this.reading = false;
    this.pendingSource = null;
    this.source = null;
    this.worksheetRows = null;
    this.sourceError = "";
    this.statusText = "";
    this.dragging = false;
    const sourceRow = this.contentEl.createDiv({ cls: "molbio-wellmap-actions" });
    // `hidden` keeps the native input out of sight; the shared hidden-input rule backs it up where a theme restyles inputs.
    const fileInput = sourceRow.createEl("input", {
      cls: "molbio-bulk-import-file-input-hidden",
      attr: { type: "file", accept: TABULAR_FILE_ACCEPT, hidden: "", "aria-hidden": "true", tabindex: "-1" },
    });
    fileInput.addEventListener("change", () => {
      const files = Array.from(fileInput.files ?? []);
      fileInput.value = ""; // so choosing the same file again fires change
      this.handleFiles(files);
    });
    const chooseBtn = sourceRow.createEl("button", { text: "Choose file…", attr: { type: "button" } });
    chooseBtn.setAttribute("aria-description", "Choose a CSV, TSV or XLSX plate map file");
    chooseBtn.addEventListener("click", () => fileInput.click());
    sourceRow.createSpan({
      cls: "molbio-modal-hint",
      text: "or drop a CSV, TSV or XLSX file here. A table copied from Excel can be pasted below.",
    });
    this.sourceEl = this.contentEl.createDiv();
    this.sourceEl.setAttribute("role", "status");
    this.sourceEl.setAttribute("aria-live", "polite");
    this.wireFileDrop(this.contentEl);

    const csvLabel = this.contentEl.createEl("label", { cls: "molbio-wellmap-stack" });
    csvLabel.createSpan({ text: "Plate table" });
    const textarea = csvLabel.createEl("textarea", { cls: "molbio-wellmap-textarea" });
    this.textarea = textarea;
    textarea.value = this.csv;
    textarea.setAttribute("aria-label", "Plate map table (well,sampleId,inventoryId,constructPath,tracePath,status,barcode,notes)");
    textarea.setAttribute("spellcheck", "false");
    textarea.setAttribute("autocorrect", "off");
    textarea.setAttribute("autocapitalize", "off");
    textarea.addEventListener("input", () => {
      // Bind state without re-rendering the textarea so partial input is kept
      // on screen when parsing fails.
      this.csv = textarea.value;
      this.supersedeSource();
      // Debounce — table re-parse + grid rebuild + protocol
      // previews per keystroke was a measurable lag at 384-well format.
      this.scheduleRender();
    });
    textarea.addEventListener("paste", (event) => {
      const pasted = event.clipboardData?.getData("text/plain") ?? "";
      if (this.csv.trim() !== this.starterCsv.trim() || !/[\t\r\n]/.test(pasted.trim())) return;
      // A table pasted over the untouched starter header brings its own header row.
      event.preventDefault();
      this.csv = pasted;
      textarea.value = pasted;
      this.supersedeSource();
      this.flushRender();
    });

    const actions = this.contentEl.createDiv({ cls: "molbio-wellmap-actions" });
    const noteBtn = actions.createEl("button", { text: "Create plate note", cls: "mod-cta", attr: { type: "button" } });
    noteBtn.setAttribute("aria-label", "Create plate note in the vault");
    noteBtn.addEventListener("click", () => void this.writePlateNote(noteBtn));
    this.noteBtn = noteBtn;
    this.saveHintEl = actions.createSpan({ cls: "molbio-modal-hint", attr: { id: `molbio-plate-map-save-hint-${nextSaveHintId++}` } });

    this.resultEl = this.contentEl.createDiv();
    this.resultEl.setAttribute("aria-live", "polite");
    this.renderSource();
    this.render();
  }

  private rowLabel(rowNumber: number): string {
    const worksheetRow = this.worksheetRows?.get(rowNumber);
    return worksheetRow === undefined ? `Row ${rowNumber}` : `Worksheet row ${worksheetRow}`;
  }

  private currentTable(): PlateMapTable {
    const table = readPlateMapTable(this.csv, {
      id: this.plateId,
      title: this.plateId,
      format: this.format,
      rowLabel: (rowNumber) => this.rowLabel(rowNumber),
    });
    const source = this.source;
    if (source?.sheet && source.headerRow !== undefined && this.worksheetRows) {
      const header = source.sheet.rows.find(row => row.rowNumber === source.headerRow);
      if (header) {
        for (const row of source.sheet.rows) {
          if (row.rowNumber < header.rowNumber || (row.rowNumber > header.rowNumber && row.hidden && !source.includeHiddenRows)) continue;
          for (const error of row.errors ?? []) {
            if (row === header || isPlateMapFieldHeader(header.cells[error.column] ?? "")) {
              table.errors.push(`Worksheet cell ${error.address} contains Excel error ${error.value}; correct it before saving.`);
            }
          }
        }
      }
    }
    return table;
  }

  private currentPlate(): PlateMap {
    const { plate, errors } = this.currentTable();
    if (errors.length) throw new Error(errors[0]);
    return plate;
  }

  /** Why saving is refused right now, or null when the plate can be saved. */
  private saveBlock(table: PlateMapTable | null): string | null {
    if (this.reading) return "A file is still loading. Wait for it, or cancel it.";
    if (this.pendingSource) return "Choose a worksheet before creating the note.";
    if (table?.errors.length) return "Fix the problems listed below before creating the note.";
    return null;
  }

  private updateSaveState(): void {
    if (!this.noteBtn) return;
    const reason = this.saveBlock(this.table);
    this.noteBtn.disabled = reason !== null;
    if (reason !== null) this.noteBtn.setAttribute("aria-describedby", this.saveHintEl.id);
    else this.noteBtn.removeAttribute("aria-describedby");
    this.saveHintEl.setText(reason ?? "");
  }

  private flushRender(): void {
    if (this.renderTimer !== null) {
      clearTimeout(this.renderTimer);
      this.renderTimer = null;
    }
    this.render();
  }

  /** The text box changed by hand: it, not any file still being read, is now the source. */
  private supersedeSource(): void {
    this.sourceGeneration++;
    const changed = this.reading || this.pendingSource !== null || this.source !== null || this.sourceError !== "" || this.statusText !== "" || this.worksheetRows !== null;
    this.reading = false;
    this.pendingSource = null;
    this.source = null;
    this.sourceError = "";
    this.statusText = "";
    this.worksheetRows = null; // typed text no longer lines up with the sheet's rows
    if (changed) {
      this.renderSource();
      this.updateSaveState();
    }
  }

  // ── file intake ──────────────────────────────────────────────────────────

  private wireFileDrop(host: HTMLElement): void {
    this.detachFileDrop?.();
    const carriesFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes("Files");
    let depth = 0;
    const listeners: [string, (event: DragEvent) => void][] = [
      ["dragenter", (event) => {
        if (!carriesFiles(event)) return;
        depth++;
        this.dragging = true;
        this.renderSource();
      }],
      ["dragover", (event) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      }],
      ["dragleave", (event) => {
        if (!carriesFiles(event)) return;
        depth = Math.max(0, depth - 1);
        if (depth > 0) return;
        this.dragging = false;
        this.renderSource();
      }],
      ["drop", (event) => {
        if (!carriesFiles(event)) return; // text dragged inside the box keeps its normal behaviour
        event.preventDefault();
        event.stopPropagation();
        depth = 0;
        this.dragging = false;
        this.handleFiles(Array.from(event.dataTransfer?.files ?? []));
      }],
    ];
    for (const [type, listener] of listeners) host.addEventListener(type, listener as EventListener);
    this.detachFileDrop = () => {
      for (const [type, listener] of listeners) host.removeEventListener(type, listener as EventListener);
    };
  }

  private handleFiles(files: File[]): void {
    if (files.length === 0) {
      this.renderSource();
      return;
    }
    if (files.length > 1) {
      this.cancelSourceLoad();
      this.sourceError = "Choose one table file at a time.";
      this.renderSource();
      return;
    }
    void this.loadFile(files[0]);
  }

  /** Start a read. The returned check is true only while nothing newer has taken over the dialog. */
  private beginSourceLoad(label: string): () => boolean {
    const session = this.captureModalSession();
    const generation = ++this.sourceGeneration;
    this.reading = true;
    this.readingLabel = label;
    this.sourceError = "";
    this.renderSource();
    this.updateSaveState();
    return () => generation === this.sourceGeneration && this.isModalSessionCurrent(session);
  }

  private cancelSourceLoad(): void {
    this.sourceGeneration++;
    this.reading = false;
    this.pendingSource = null;
    this.sourceError = "";
    this.renderSource();
    this.updateSaveState();
  }

  private failSourceLoad(error: unknown, fileName: string): void {
    this.reading = false;
    this.sourceError = `${fileName}: ${error instanceof Error ? error.message : String(error)}`;
    this.renderSource();
    this.updateSaveState();
  }

  private async loadFile(file: File): Promise<void> {
    const current = this.beginSourceLoad(`Reading ${file.name}…`);
    try {
      const input = await readTabularFile(file);
      if (!current()) return;
      if (input.kind === "text") {
        this.finishLoad(input.text, `Loaded ${file.name}.`, null, null);
        return;
      }
      const workbook = input.workbook;
      const sheets = workbook.sheets.flatMap((sheet, index) => (sheet.hidden ? [] : [{ index, name: sheet.name }]));
      if (!sheets.length) throw new Error("The workbook has no visible worksheets. Unhide one in Excel, or save the plate map as CSV.");
      const source: WorkbookSource = {
        fileName: file.name, workbook, sheets, hiddenCount: workbook.sheets.length - sheets.length, sheetIndex: null, warnings: [],
      };
      if (sheets.length === 1) {
        await this.loadSheet(source, sheets[0].index, current);
        return;
      }
      // Several worksheets: nothing is loaded until the user says which one holds the plate map.
      this.reading = false;
      this.pendingSource = source;
      this.restoreSheetFocus = true;
      this.renderSource();
      this.updateSaveState();
      this.announce(`${file.name} has ${sheets.length} visible worksheets. Choose one.`);
    } catch (error) {
      if (current()) this.failSourceLoad(error, file.name);
    }
  }

  private async chooseSheet(source: WorkbookSource, select: HTMLSelectElement): Promise<void> {
    if (!select.value) return;
    const index = Number(select.value);
    if (index === source.sheetIndex) return;
    const name = source.sheets.find((sheet) => sheet.index === index)?.name ?? "worksheet";
    this.restoreSheetFocus = true;
    const current = this.beginSourceLoad(`Reading worksheet "${name}"…`);
    try {
      await this.loadSheet(source, index, current);
    } catch (error) {
      if (current()) this.failSourceLoad(error, source.fileName);
    }
  }

  private async loadSheet(source: WorkbookSource, index: number, current: () => boolean): Promise<void> {
    const name = source.sheets.find((sheet) => sheet.index === index)?.name ?? "worksheet";
    const rawSheet = await source.workbook.readSheet(index);
    if (!current()) return;
    if (!rawSheet.rows.length) {
      throw new Error(`Worksheet "${name}" has no populated cells.${source.sheets.length > 1 ? " Choose another worksheet." : ""}`);
    }
    this.applyWorkbookSource({
      ...source, sheetIndex: index, rawSheet, headerRow: rawSheet.rows[0].rowNumber,
      includeHiddenRows: false, includeHiddenColumns: false,
    }, `Loaded worksheet "${name}" from ${source.fileName}.`);
  }

  private applyWorkbookSource(source: WorkbookSource, status = this.statusText): void {
    if (!source.rawSheet) return;
    // Preview and save consume the same column projection, including adjusted
    // column positions for Excel errors.
    const sheet = worksheetColumnView(source.rawSheet, source.includeHiddenColumns === true);
    const { text, worksheetRows } = worksheetToCsvWithRows(sheet, source.headerRow, source.includeHiddenRows);
    this.finishLoad(text, status, { ...source, warnings: sheet.warnings, sheet }, worksheetRows);
  }

  private chooseHeader(source: WorkbookSource, select: HTMLSelectElement): void {
    if (this.source !== source || this.pendingSource || this.reading || !source.sheet || !this.worksheetRows) return;
    const headerRow = Number(select.value);
    if (!source.sheet.rows.some(row => row.rowNumber === headerRow) || headerRow === source.headerRow) return;
    try {
      this.restoreHeaderFocus = true;
      this.applyWorkbookSource({ ...source, headerRow });
    } catch (error) {
      this.sourceError = error instanceof Error ? error.message : String(error);
      this.renderSource();
    }
  }

  private finishLoad(text: string, status: string, source: WorkbookSource | null, worksheetRows: ReadonlyMap<number, number> | null): void {
    this.reading = false;
    this.sourceError = "";
    this.statusText = status;
    this.source = source;
    this.pendingSource = null;
    this.worksheetRows = worksheetRows;
    this.csv = text;
    this.textarea.value = text;
    this.flushRender();
    this.renderSource();
    this.announce(status);
  }

  private renderSource(): void {
    const el = this.sourceEl;
    if (!el) return;
    el.empty();
    if (this.dragging) {
      el.createDiv({ cls: "molbio-modal-hint", text: "Drop a CSV, TSV or XLSX file to load it." });
      return;
    }
    if (this.sourceError) el.createDiv({ cls: "molbio-wellmap-error", text: this.sourceError }).setAttribute("role", "alert");
    if (this.reading) {
      const line = el.createDiv({ cls: "molbio-modal-hint" });
      line.createSpan({ text: `${this.readingLabel} ` });
      const cancel = line.createEl("button", { text: "Cancel", attr: { type: "button" } });
      cancel.addEventListener("click", () => this.cancelSourceLoad());
      return;
    }
    const source = this.pendingSource ?? this.source;
    if (source) {
      const line = el.createDiv({ cls: "molbio-modal-hint" });
      if (this.pendingSource) line.createSpan({ text: `${source.fileName} has ${source.sheets.length} visible worksheets. Choose the one that holds the plate map. ` });
      else if (this.statusText) line.createSpan({ text: `${this.statusText} ` });
      if (source.hiddenCount) line.createSpan({ text: `${source.hiddenCount} hidden worksheet${source.hiddenCount === 1 ? " is" : "s are"} not listed. ` });
      if (this.pendingSource || source.sheets.length > 1) {
        const sheetControlId = window.crypto.randomUUID();
        line.createEl("label", { text: "Worksheet ", attr: { for: sheetControlId } });
        const select = line.createEl("select", { attr: { id: sheetControlId, "aria-label": "Worksheet" } });
        if (source.sheetIndex === null) select.createEl("option", { text: "Choose a worksheet…", value: "" });
        for (const sheet of source.sheets) select.createEl("option", { text: sheet.name, value: String(sheet.index) });
        select.value = source.sheetIndex === null ? "" : String(source.sheetIndex);
        select.addEventListener("change", () => void this.chooseSheet(source, select));
        if (this.restoreSheetFocus) select.focus();
      }
      if (!this.pendingSource && source.sheet && source.rawSheet && source.headerRow !== undefined && this.worksheetRows) {
        const headerControlId = window.crypto.randomUUID();
        line.createEl("label", { text: " Header row ", attr: { for: headerControlId } });
        const header = line.createEl("select", { attr: { id: headerControlId, "aria-label": "Header row" } });
        for (const row of source.sheet.rows) {
          header.createEl("option", { value: String(row.rowNumber), text: `Row ${row.rowNumber}: ${row.cells.slice(0, 4).join(" | ").slice(0, 120)}` });
        }
        header.value = String(source.headerRow);
        header.addEventListener("change", () => this.chooseHeader(source, header));
        if (this.restoreHeaderFocus) header.focus();
        const hidden = source.rawSheet.rows.filter(row => row.rowNumber > source.headerRow! && row.hidden).length;
        if (source.rawSheet.rows.find(row => row.rowNumber === source.headerRow)?.hidden) line.createSpan({ text: " The selected hidden row is used as the header. " });
        if (hidden) {
          line.createSpan({ text: ` ${hidden} hidden data row${hidden === 1 ? "" : "s"}. ` });
          const scope = line.createEl("select", { attr: { "aria-label": "Plate worksheet rows" } });
          scope.createEl("option", { value: "visible", text: "Visible rows only" });
          scope.createEl("option", { value: "all", text: "All rows, including hidden" });
          scope.value = source.includeHiddenRows ? "all" : "visible";
          scope.addEventListener("change", () => {
            if (this.source !== source || this.pendingSource || this.reading || !source.sheet || source.headerRow === undefined) return;
            try {
              this.applyWorkbookSource({ ...source, includeHiddenRows: scope.value === "all" });
            } catch (error) {
              this.sourceError = error instanceof Error ? error.message : String(error);
              this.renderSource();
            }
          });
        }
        const hiddenColumns = source.rawSheet.hiddenColumns?.length ?? 0;
        if (hiddenColumns) {
          line.createSpan({ text: ` ${hiddenColumns} hidden column${hiddenColumns === 1 ? "" : "s"}. ` });
          const scope = line.createEl("select", { attr: { "aria-label": "Plate worksheet columns" } });
          scope.createEl("option", { value: "visible", text: "Visible columns only" });
          scope.createEl("option", { value: "all", text: "All columns, including hidden" });
          scope.value = source.includeHiddenColumns ? "all" : "visible";
          scope.addEventListener("change", () => {
            if (this.source !== source || this.pendingSource || this.reading) return;
            try {
              this.restoreColumnScopeFocus = true;
              this.applyWorkbookSource({ ...source, includeHiddenColumns: scope.value === "all" });
            } catch (error) {
              this.sourceError = error instanceof Error ? error.message : String(error);
              this.renderSource();
            }
          });
          if (this.restoreColumnScopeFocus) scope.focus();
        }
      }
      if (this.pendingSource) {
        const cancel = line.createEl("button", { text: "Cancel", attr: { type: "button" } });
        cancel.addEventListener("click", () => this.cancelSourceLoad());
      }
    } else if (this.statusText) {
      el.createDiv({ cls: "molbio-modal-hint", text: this.statusText });
    }
    this.restoreSheetFocus = false;
    this.restoreHeaderFocus = false;
    this.restoreColumnScopeFocus = false;
  }

  private render(): void {
    if (!this.resultEl) return;
    this.resultEl.empty();
    const table = this.currentTable();
    this.table = table;
    this.updateSaveState();
    if (table.errors.length) {
      const errBox = this.resultEl.createDiv({ cls: "molbio-wellmap-error" });
      errBox.setAttribute("role", "alert");
      errBox.setText(
        `Could not read this plate table, so nothing can be saved yet.\n` +
        `Expected columns: well,sampleId,inventoryId,constructPath,tracePath,status,barcode,notes\n` +
        table.errors.join("\n"),
      );
      return;
    }
    const plate = table.plate;
    // Notices that are not plate problems but change what gets imported.
    const notices = [
      ...(table.ignoredColumns.length
        ? [`Not imported (not plate map fields): ${table.ignoredColumns.join(", ")}.`]
        : []),
      ...(this.source?.warnings ?? []),
    ];
    const warningCount = plate.warnings.length + notices.length;

    const head = this.resultEl.createDiv({ cls: "molbio-wellmap-map-head" });
    const summary = head.createDiv({ cls: "molbio-wellmap-summary" });
    summary.createSpan({ text: `${plate.format}-well plate` });
    summary.createSpan({ text: `${plate.wells.length} of ${plate.rows * plate.columns} wells filled` });
    if (plate.conflicts.length) {
      summary.createSpan({ cls: "is-warning", text: countLabel(plate.conflicts.length, "duplicate well") });
    }
    if (warningCount) {
      summary.createSpan({ cls: "is-warning", text: countLabel(warningCount, "warning") });
    }
    const conflictWells = new Set(plate.conflicts.map((conflict) => conflict.well));
    renderWellLegend(head, [
      { swatch: "is-filled", label: "Filled" },
      { swatch: "is-empty", label: "Empty" },
      ...(conflictWells.size ? [{ swatch: "has-conflict" as const, label: "Duplicate well" }] : []),
    ]);
    if (!plate.wells.length) {
      this.resultEl.createEl("p", { cls: "molbio-modal-hint", text: "Add a row for each occupied well, or load a file, to preview this plate." });
    }

    const frame = createWellGrid(this.resultEl, {
      cls: `molbio-plate-grid molbio-plate-grid--${plate.format}`,
      columns: plate.columns,
      ariaLabel: `${plate.format}-well plate layout`,
    });
    const byWell = new Map(plate.wells.map((well) => [well.well, well]));
    for (let row = 0; row < plate.rows; row++) {
      const rowEl = frame.addRow(row);
      for (let col = 1; col <= plate.columns; col++) {
        const wellId = `${String.fromCharCode(65 + row)}${col}`;
        const well = byWell.get(wellId);
        const cell = rowEl.createDiv({ cls: `molbio-plate-cell${well ? " is-filled" : ""}${conflictWells.has(wellId) ? " has-conflict" : ""}` });
        cell.setAttribute("role", "gridcell");
        cell.dataset.well = wellId;
        cell.createSpan({ cls: "molbio-sr-only", text: wellId });
        if (well) {
          const tip = [well.sampleId, well.inventoryId, well.constructPath, well.status].filter(Boolean).join(" | ");
          cell.dataset.plateDetail = `${wellId}: ${tip}`;
          cell.dataset.status = well.status;
          cell.createSpan({ cls: "molbio-sr-only", text: ` ${tip}` });
        } else {
          cell.createSpan({ cls: "molbio-sr-only", text: " empty" });
        }
      }
    }
    const readout = this.resultEl.createDiv({ cls: "molbio-wellmap-readout" });
    wireWellGrid(
      frame.grid,
      readout,
      (cell) => cell.dataset.plateDetail ?? `${cell.dataset.well}: empty`,
      "Hover over or focus a well to see its sample.",
    );
    if (plate.conflicts.length || warningCount) {
      const warnings = this.resultEl.createEl("ul", { cls: "molbio-wellmap-warnings" });
      warnings.setAttribute("aria-label", "Plate map warnings and conflicts");
      for (const warning of [...plate.warnings, ...notices]) warnings.createEl("li", { text: warning });
      for (const conflict of plate.conflicts) {
        warnings.createEl("li", {
          text: conflict.reason === "duplicate-well"
            ? `${conflict.well}: listed more than once; the preview shows the first row.`
            : `${conflict.well}: ${conflict.reason}`,
        });
      }
    }

    const exports = this.resultEl.createDiv({ cls: "molbio-wellmap-export-previews" });
    const opentrons = buildOpentronsProtocolExport({ plate });
    const labop = buildLabopProtocolExport({ plate });
    exports.createEl("h3", { text: "Protocol exports" });
    exports.createEl("h4", { text: "Opentrons" });
    const opentronsPre = exports.createEl("pre", { text: opentrons.content.slice(0, 1200) });
    opentronsPre.setAttribute("aria-label", "Opentrons protocol preview");
    exports.createEl("h4", { text: "LabOP" });
    const labopPre = exports.createEl("pre", { text: labop.content.slice(0, 1200) });
    labopPre.setAttribute("aria-label", "LabOP protocol preview");
  }

  private async writePlateNote(button: HTMLButtonElement): Promise<void> {
    // Typing is debounced: parse the text as it is now, not as it was 60 ms ago.
    this.flushRender();
    const blocked = this.saveBlock(this.table);
    if (blocked !== null) {
      notify.warn(blocked);
      return;
    }
    try {
      await withBusyButton(button, "Creating note…", async () => {
        const payload = buildPlateMapRecordPayload({ plate: this.currentPlate() });
        const writtenPath = await writeVaultTextWithCollisionPrompt(this.app, payload.path, payload.content);
        if (writtenPath === null) return; // user cancelled
        notify.createdNote(this.plateId, writtenPath);
      });
    } catch (err) {
      notify.error("Create plate note", err);
    } finally {
      this.updateSaveState(); // the helper restores the button as it was; the table may have changed since
    }
  }
}

function countLabel(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}
