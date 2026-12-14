/** Review generic sequence tables before passing validated records to the FASTA note writer. */
import type { App } from "obsidian";
import { fastaRecordToPlasmid, type FastaRecord } from "../plasmid/fasta";
import { parseDelimitedTable, type DelimitedTable } from "../util/delimited-records";
import { MAX_TABULAR_FILE_BYTES, readTabularFile, worksheetColumnView, type TabularWorksheet } from "../util/tabular-import";
import { MolBioModal } from "./molbio-modal";
import { createActionButton } from "./ui-utils";

export interface ReviewedSequenceTableRow {
  record: FastaRecord;
  rowNumber: number;
  topology: "linear" | "circular";
}
export interface ReviewedSequenceTable { sheet?: string; rows: ReviewedSequenceTableRow[] }

type TableSource = { name?: string; load: () => Promise<TabularWorksheet> };
type Mapping = "name" | "sequence" | "topology";
const aliases: Record<Mapping, readonly string[]> = {
  name: ["name", "sequence name", "sequence id", "id"],
  sequence: ["sequence", "nucleotide sequence", "dna sequence", "dna", "bases"],
  topology: ["topology"],
};
const normalizeHeader = (name: string) => name.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");

class SequenceTableReviewModal extends MolBioModal {
  private readonly sources: TableSource[];
  private readonly filename: string;
  private readonly resolveReview: (result: ReviewedSequenceTable | null) => void;
  private settled = false;
  private loadGeneration = 0;
  private sourceIndex = -1;
  private worksheet: TabularWorksheet | null = null;
  private originalWorksheet: TabularWorksheet | null = null;
  private headerIndex = 0;
  private mapping: Record<Mapping, string> = { name: "", sequence: "", topology: "none" };
  private sheetSelect!: HTMLSelectElement;
  private headerSelect!: HTMLSelectElement;
  private headerNumber!: HTMLInputElement;
  private rowScope!: HTMLSelectElement;
  private columnScope!: HTMLSelectElement;
  private hiddenColumnsDisclosure!: HTMLElement;
  private headerDisclosure!: HTMLElement;
  private hiddenDisclosure!: HTMLElement;
  private selectors!: Record<Mapping, HTMLSelectElement>;
  private status!: HTMLElement;
  private submit!: HTMLButtonElement;
  private staged: ReviewedSequenceTableRow[] = [];

  constructor(app: App, filename: string, sources: TableSource[], resolve: (result: ReviewedSequenceTable | null) => void) {
    super(app, { title: "Review sequence table", size: "lg" });
    this.filename = filename; this.sources = sources; this.resolveReview = resolve;
  }

  onOpen(): void {
    super.onOpen();
    const content = this.contentEl;
    content.empty();
    content.createEl("p", { text: `Review ${this.filename}. No notes are created until you import.` });
    const field = (label: string, aria: string) => {
      const group = content.createDiv({ cls: "molbio-edit-feature-field" });
      group.createEl("label", { text: label });
      return group.createEl("select", { cls: "molbio-edit-feature-select", attr: { "aria-label": aria } });
    };
    this.sheetSelect = field("Worksheet", "Sequence worksheet");
    this.sheetSelect.createEl("option", { value: "", text: "Choose a worksheet" });
    this.sources.forEach((source, index) => this.sheetSelect.createEl("option", { value: String(index), text: source.name ?? "Delimited file" }));
    this.headerSelect = field("Header row", "Sequence table header row");
    this.headerNumber = content.createEl("input", { type: "number", attr: { "aria-label": "Sequence table header row number", min: "1", placeholder: "Worksheet row number" } });
    this.headerNumber.hidden = true;
    this.headerDisclosure = content.createEl("p");
    this.rowScope = field("Worksheet rows", "Sequence worksheet rows");
    this.rowScope.parentElement!.hidden = true;
    this.hiddenDisclosure = content.createEl("p");
    this.rowScope.createEl("option", { value: "visible", text: "Visible rows only" });
    this.rowScope.createEl("option", { value: "all", text: "All rows, including hidden" });
    this.columnScope = field("Worksheet columns", "Sequence worksheet columns");
    this.columnScope.parentElement!.hidden = true;
    this.columnScope.createEl("option", { value: "visible", text: "Visible columns only" });
    this.columnScope.createEl("option", { value: "all", text: "All columns, including hidden" });
    this.hiddenColumnsDisclosure = content.createEl("p");
    this.selectors = {
      name: field("Name column", "Sequence name column"),
      sequence: field("Nucleotide sequence column", "Nucleotide sequence column"),
      topology: field("Topology column", "Sequence topology column"),
    };
    this.status = content.createDiv();
    this.status.setAttribute("role", "status");
    this.status.setAttribute("aria-live", "polite");
    const footer = content.createDiv({ cls: "molbio-edit-feature-footer" });
    createActionButton(footer, { text: "Cancel", onClick: () => this.close() });
    this.submit = createActionButton(footer, { text: "Import", cta: true, onClick: () => {
      if (!this.staged.length || this.submit.disabled || this.sourceIndex < 0) return;
      this.settled = true;
      this.resolveReview({ sheet: this.sources[this.sourceIndex].name, rows: this.staged });
      this.closeNow();
    } });
    this.submit.disabled = true;
    this.sheetSelect.addEventListener("change", () => { void this.loadSheet(this.sheetSelect.value); });
    this.headerSelect.addEventListener("change", () => {
      this.headerIndex = Number(this.headerSelect.value);
      this.headerNumber.value = String(this.worksheet?.rows[this.headerIndex]?.rowNumber ?? "");
      this.buildColumnSelectors();
    });
    const chooseHeaderNumber = () => {
      const index = this.worksheet?.rows.findIndex(row => row.rowNumber === Number(this.headerNumber.value)) ?? -1;
      if (index < 0) { this.staged = []; this.submit.disabled = true; this.rowScope.parentElement!.hidden = true; this.headerDisclosure.textContent = ""; this.hiddenDisclosure.textContent = ""; this.status.textContent = "Choose a populated worksheet row for the header."; return; }
      this.headerIndex = index;
      this.headerSelect.value = String(index);
      this.buildColumnSelectors();
    };
    this.headerNumber.addEventListener("input", chooseHeaderNumber);
    this.headerNumber.addEventListener("change", chooseHeaderNumber);
    this.rowScope.addEventListener("change", () => this.updateReview());
    this.columnScope.addEventListener("change", () => {
      if (!this.originalWorksheet) return;
      this.worksheet = worksheetColumnView(this.originalWorksheet, this.columnScope.value === "all");
      this.populateHeaderOptions();
      this.buildColumnSelectors();
    });
    for (const key of ["name", "sequence", "topology"] as const) {
      this.selectors[key].addEventListener("change", () => { this.mapping[key] = this.selectors[key].value; this.updateReview(); });
    }
    if (this.sources.length === 1) { this.sheetSelect.value = "0"; void this.loadSheet("0"); }
    else this.status.textContent = `${this.sources.length} visible worksheets. Choose one to review.`;
  }

  private async loadSheet(value: string): Promise<void> {
    const generation = ++this.loadGeneration;
    this.sourceIndex = value === "" ? -1 : Number(value);
    this.worksheet = null; this.originalWorksheet = null; this.staged = []; this.submit.disabled = true;
    this.headerNumber.hidden = true;
    this.rowScope.parentElement!.hidden = true;
    this.columnScope.parentElement!.hidden = true;
    this.hiddenColumnsDisclosure.textContent = "";
    this.headerDisclosure.textContent = "";
    this.hiddenDisclosure.textContent = "";
    this.headerSelect.empty();
    for (const select of Object.values(this.selectors)) select.empty();
    if (this.sourceIndex < 0 || !this.sources[this.sourceIndex]) { this.status.textContent = "Choose a worksheet."; return; }
    this.status.textContent = "Reading worksheet…";
    try {
      const sheet = await this.sources[this.sourceIndex].load();
      if (generation !== this.loadGeneration || this.settled) return;
      if (sheet.rows.length < 2) throw new Error("The table needs a header row and at least one data row.");
      this.originalWorksheet = sheet;
      this.columnScope.value = "visible";
      this.columnScope.parentElement!.hidden = !sheet.hiddenColumns?.length;
      const hiddenColumns = sheet.hiddenColumns?.length ?? 0;
      this.hiddenColumnsDisclosure.textContent = hiddenColumns ? `${hiddenColumns} hidden column${hiddenColumns === 1 ? "" : "s"} in this worksheet.` : "";
      this.worksheet = worksheetColumnView(sheet, false);
      this.headerIndex = 0;
      this.populateHeaderOptions();
      this.headerNumber.value = String(sheet.rows[0].rowNumber);
      this.headerNumber.hidden = false;
      this.rowScope.value = "visible";
      this.buildColumnSelectors();
    } catch (error) {
      if (generation === this.loadGeneration && !this.settled) this.status.textContent = error instanceof Error ? error.message : String(error);
    }
  }

  private populateHeaderOptions(): void {
    this.headerSelect.empty();
    this.worksheet?.rows.slice(0, 500).forEach((row, index) => this.headerSelect.createEl("option", {
      value: String(index), text: `Row ${row.rowNumber}${row.hidden ? " (hidden)" : ""}: ${row.cells.slice(0, 5).join(" | ").slice(0, 150)}`,
    }));
    this.headerSelect.value = String(this.headerIndex);
  }

  private buildColumnSelectors(): void {
    const header = this.worksheet?.rows[this.headerIndex];
    if (!header) return;
    for (const key of ["name", "sequence", "topology"] as const) {
      const select = this.selectors[key]; select.empty();
      select.createEl("option", { value: "", text: "Choose a column" });
      if (key === "topology") select.createEl("option", { value: "none", text: "No topology column (linear)" });
      header.cells.forEach((name, index) => select.createEl("option", { value: String(index), text: `Column ${(this.worksheet?.sourceColumns?.[index] ?? index) + 1}: ${name.trim() || "(blank header)"}` }));
      const matches = header.cells.map((name, index) => aliases[key].includes(normalizeHeader(name)) ? String(index) : null).filter((index): index is string => index !== null);
      this.mapping[key] = matches.length === 1 ? matches[0] : key === "topology" && !matches.length ? "none" : "";
      select.value = this.mapping[key];
    }
    this.updateReview();
  }

  private updateReview(): void {
    const sheet = this.worksheet, header = sheet?.rows[this.headerIndex];
    this.staged = []; this.submit.disabled = true;
    if (!sheet || !header) return;
    const hiddenRows = sheet.rows.slice(this.headerIndex + 1).filter(row => row.hidden).length;
    this.rowScope.parentElement!.hidden = hiddenRows === 0;
    this.hiddenDisclosure.textContent = hiddenRows ? `${hiddenRows} hidden data row${hiddenRows === 1 ? "" : "s"}; ${this.rowScope.value === "all" ? "all rows included" : "visible rows only"}.` : "";
    this.headerDisclosure.textContent = header.hidden ? "The selected header row is hidden; it is used as the header." : "";
    if (Number(this.headerNumber.value) !== header.rowNumber) { this.status.textContent = "Choose a populated worksheet row for the header."; return; }
    const { name, sequence, topology } = this.mapping;
    if (!name || !sequence || !topology) { this.status.textContent = "Choose each required column. Ambiguous headers need an explicit selection."; return; }
    if (name === sequence || (topology !== "none" && (topology === name || topology === sequence))) {
      this.status.textContent = "Choose a different column for each field."; return;
    }
    const indexes = [Number(name), Number(sequence), topology === "none" ? -1 : Number(topology)];
    if (indexes.some(index => !Number.isInteger(index) || index >= header.cells.length || index < -1)) { this.status.textContent = "Choose valid columns."; return; }
    const errors: string[] = [], rows: ReviewedSequenceTableRow[] = [];
    for (const error of header.errors ?? []) errors.push(`Worksheet cell ${error.address} contains Excel error ${error.value}.`);
    let blankTopology = 0;
    for (const row of sheet.rows.slice(this.headerIndex + 1)) {
      if (row.hidden && this.rowScope.value !== "all") continue;
      const cellErrors = (row.errors ?? []).filter(error => indexes.includes(error.column));
      if (cellErrors.length) { for (const error of cellErrors) errors.push(`Worksheet cell ${error.address} contains Excel error ${error.value}.`); continue; }
      if (row.cells.every(cell => !cell.trim())) continue;
      if (row.cells.length > header.cells.length) { errors.push(`Row ${row.rowNumber}: more cells than header columns.`); continue; }
      const recordName = (row.cells[indexes[0]] ?? "").trim();
      const bases = (row.cells[indexes[1]] ?? "").replace(/\s+/g, "").toUpperCase();
      const rawTopology = indexes[2] < 0 ? "" : (row.cells[indexes[2]] ?? "").trim().toLowerCase();
      if (rawTopology && rawTopology !== "linear" && rawTopology !== "circular") { errors.push(`Row ${row.rowNumber}: topology must be linear or circular.`); continue; }
      if (!rawTopology) blankTopology++;
      const rowTopology = rawTopology === "circular" ? "circular" : "linear";
      const record: FastaRecord = { name: recordName, header: recordName, description: "", sequence: bases };
      try { fastaRecordToPlasmid(record, rowTopology); }
      catch (error) { errors.push(`Row ${row.rowNumber}: ${error instanceof Error ? error.message : String(error)}`); continue; }
      rows.push({ record, topology: rowTopology, rowNumber: row.rowNumber });
    }
    const ignored = header.cells.map((label, index) => ({ label, index })).filter(({ index }) => !indexes.includes(index));
    const messages = [`${rows.length} valid row${rows.length === 1 ? "" : "s"}; ${errors.length} error${errors.length === 1 ? "" : "s"}.`,
      ...sheet.warnings.filter(warning => !/cells contain Excel error values/i.test(warning)).map(warning => `Workbook: ${warning}`),
      ignored.length ? `Ignored columns: ${ignored.map(({ label, index }) => `Column ${(sheet.sourceColumns?.[index] ?? index) + 1}: ${label.trim() || "(blank header)"}`).join(", ")}.` : "No columns ignored.",
      ...(blankTopology ? [`${blankTopology} ${blankTopology === 1 ? "row uses" : "rows use"} linear topology.`] : []),
      ...rows.slice(0, 5).map(row => `Row ${row.rowNumber}: ${row.record.name} — ${row.topology}, ${row.record.sequence.length} bp.`),
      ...errors.slice(0, 30), ...(errors.length > 30 ? [`${errors.length - 30} more errors.`] : []),
      ...(sheet.rows.length > 500 ? ["Enter a worksheet row number to select a header beyond the list."] : []),
    ];
    this.status.empty();
    for (const message of messages) this.status.createEl("p", { text: message });
    if (!errors.length && rows.length) { this.staged = rows; this.submit.disabled = false; }
  }

  onClose(): void {
    this.loadGeneration++;
    if (!this.settled) { this.settled = true; this.resolveReview(null); }
    super.onClose();
  }
}

function delimitedTableSource(parsed: DelimitedTable, encodingNotice?: string): TableSource {
  const bad = parsed.rows.find(row => row.endedInQuotes);
  if (bad) throw new Error(`Row ${bad.rowNumber}: opening quote is not closed.`);
  const malformed = parsed.rows.find(row => row.textAfterQuote);
  if (malformed) throw new Error(`Row ${malformed.rowNumber}: unexpected text after a closing quote.`);
  return { load: async () => ({ rows: parsed.rows, warnings: encodingNotice ? [encodingNotice] : [] }) };
}

function openTableReview(app: App, filename: string, sources: TableSource[]): Promise<ReviewedSequenceTable | null> {
  return new Promise(resolve => { new SequenceTableReviewModal(app, filename, sources, resolve).open(); });
}

/** A plain-text file uses table review only if its tab-delimited header identifies both fields. */
export async function reviewPlainTextSequenceTable(app: App, file: File, text: string): Promise<ReviewedSequenceTable | null | undefined> {
  if (!text.includes("\t")) return undefined;
  const header = parseDelimitedTable(text, "tsv", 1).rows[0];
  if (!header || header.endedInQuotes) return undefined;
  const labels = header.cells.map(normalizeHeader);
  if (labels.filter(label => aliases.name.includes(label)).length !== 1
    || labels.filter(label => aliases.sequence.includes(label)).length !== 1) return undefined;
  if (file.size > MAX_TABULAR_FILE_BYTES) throw new Error("Table file exceeds 8 MB. Split it into smaller files.");
  return openTableReview(app, file.name, [delimitedTableSource(parseDelimitedTable(text, "tsv"))]);
}

export async function reviewSequenceTable(app: App, file: File): Promise<ReviewedSequenceTable | null> {
  const input = await readTabularFile(file);
  let sources: TableSource[];
  if (input.kind === "workbook") {
    const workbook = input.workbook;
    sources = workbook.sheets.flatMap((sheet, index) => sheet.hidden ? [] : [{ name: sheet.name, load: () => workbook.readSheet(index) }]);
    if (!sources.length) throw new Error("The workbook has no visible worksheets.");
  } else {
    sources = [delimitedTableSource(parseDelimitedTable(input.text), input.encodingNotice)];
  }
  return openTableReview(app, file.name, sources);
}
