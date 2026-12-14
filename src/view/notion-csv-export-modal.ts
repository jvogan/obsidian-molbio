import { prepareStandaloneExport, type StandaloneExportPrivacy } from "../standalone-export-privacy";
import { parseCsv } from "../notebook-inventory-import";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDateTimeStamp } from "../util/local-date.ts";
import { App, Setting } from "obsidian";
import { collectNotionCsvExports, type NotionCsvExports } from "../notion-csv-export";
import { notify } from "../util/notify";
import { computeVaultBinaryRevision, computeVaultRevision, type VaultRevision } from "../vault-revision";
import { MolBioModal } from "./molbio-modal";
import { renderModalFooter } from "./modal-footer-actions";
import { writeVaultTextWithCollisionPromptBuilt } from "./modal-utils";
import { setButtonDisabledReason } from "./ui-utils";
import { generatedFolder } from "../molbio-folders";

type CsvTable = "plasmids" | "experiments" | "inventory" | "reviewQueue";
/** The tables in the order of their toggles, with the field that says whether each is chosen. */
const CSV_TABLES: Record<CsvTable, "includePlasmids" | "includeExperiments" | "includeInventory" | "includeReviewQueue"> = {
  plasmids: "includePlasmids", experiments: "includeExperiments", inventory: "includeInventory", reviewQueue: "includeReviewQueue",
};
const TABLES = Object.keys(CSV_TABLES) as CsvTable[];
const BATCH_KEY = "molbio-notion-csv-batch-v1";
interface CsvBatch {
  folder: string;
  stamp: string;
  revision: VaultRevision;
  tables: CsvTable[];
  files: Partial<Record<CsvTable, { path: string; hash: VaultRevision }>>;
}

const plural = (count: number, one: string, many: string): string => `${count.toLocaleString()} ${count === 1 ? one : many}`;

export class NotionCsvExportModal extends MolBioModal {
  private folder = `${generatedFolder(this.app, "Exports")}/Notion/`;
  private includeInventory = true;
  private includeReviewQueue = true;
  private includePlasmids = true;
  private includeExperiments = true;
  private preview: NotionCsvExports | null = null;
  private previewRevision: VaultRevision | null = null;
  private previewError: string | null = null;
  private countsEl: HTMLElement | null = null;
  /** No6: each table's row count sits under its own toggle. */
  private countEls: Partial<Record<CsvTable, HTMLElement>> = {};
  private exportButton: HTMLButtonElement | null = null;
  private busy = false;
  private partial: CsvBatch | null = null;
  private privacy: StandaloneExportPrivacy | null = null;

  private saveBatch(batch: CsvBatch | null): void {
    this.app.saveLocalStorage(BATCH_KEY, batch);
    this.partial = batch;
    if (!batch) this.privacy = null;
  }

  private batchChanged(): boolean {
    const batch = this.partial;
    return !!batch && (this.folder.trim().replace(/\/+$/, "") !== batch.folder || batch.revision !== this.previewRevision
      || TABLES.some(table => this[CSV_TABLES[table]] !== batch.tables.includes(table)));
  }

  constructor(app: App) {
    super(app, { title: "Export for Notion (CSV)", size: "sm" });
  }

  onOpen(): void {
    super.onOpen();
    this.privacy = null;
    this.partial = this.app.loadLocalStorage(BATCH_KEY) as CsvBatch | null;
    if (this.partial) {
      this.folder = this.partial.folder;
      for (const table of TABLES) this[CSV_TABLES[table]] = this.partial.tables.includes(table);
    }
    this.contentEl.empty();
    // No7: the class the plugin's dialogs carry, so the shared field-edge rule (3:1) reaches the folder field.
    this.contentEl.addClass("molbio-notion-csv-modal");
    // No lede over the toggles; what is left out sits under each toggle, the rest in the one line above the footer.

    this.countEls = {};
    this.countEls.plasmids = new Setting(this.contentEl)
      .setName("Plasmids")
      .addToggle((toggle) => toggle.setValue(this.includePlasmids).onChange((value) => {
        this.includePlasmids = value;
        this.renderCounts();
      })).descEl;
    this.countEls.experiments = new Setting(this.contentEl)
      .setName("Experiments")
      .addToggle((toggle) => toggle.setValue(this.includeExperiments).onChange((value) => {
        this.includeExperiments = value;
        this.renderCounts();
      })).descEl;

    this.countEls.inventory = new Setting(this.contentEl)
      .setName("Inventory")
      .addToggle((toggle) => toggle.setValue(this.includeInventory).onChange((value) => {
        this.includeInventory = value;
        this.renderCounts();
      })).descEl;
    this.countEls.reviewQueue = new Setting(this.contentEl)
      .setName("Review queue")
      .addToggle((toggle) => toggle.setValue(this.includeReviewQueue).onChange((value) => {
        this.includeReviewQueue = value;
        this.renderCounts();
      })).descEl;
    new Setting(this.contentEl)
      .setName("Vault folder")
      .addText((text) => text.setValue(this.folder).onChange((value) => { this.folder = value; this.renderCounts(); }));

    // A muted note, like the lines under the toggles, not body text.
    this.countsEl = this.contentEl.createDiv({ cls: "molbio-modal-hint", attr: { "aria-live": "polite" } });
    // No6: the shared footer bar, docked across the dialog: Close, then Export CSV at the right.
    const footer = renderModalFooter(this.contentEl, this, { actions: [{ label: "Export CSV", primary: true, onClick: () => this.export() }] });
    this.dockFooterToFrame(footer.actionsEl);
    this.exportButton = footer.actionsEl.querySelector<HTMLButtonElement>('[data-footer-slot="primary"]');
    this.renderCounts();
    void this.refreshPreview();
  }

  private async collect(): Promise<NotionCsvExports> {
    return collectNotionCsvExports({
      files: this.app.vault.getMarkdownFiles(),
      read: (file) => this.app.vault.read(file),
      vaultPaths: this.app.vault.getFiles().map((file) => file.path),
    });
  }

  private async refreshPreview(): Promise<void> {
    this.busy = true;
    this.preview = null;
    this.previewError = null;
    this.renderCounts();
    try {
      const current = await this.collect();
      this.previewRevision = computeVaultRevision(JSON.stringify(current));
      this.preview = current;
    } catch (error) {
      this.previewError = error instanceof Error ? error.message : String(error);
      notify.error("Preview Notion CSV", error);
    } finally {
      this.busy = false;
      this.renderCounts();
    }
  }

  private renderCounts(): void {
    if (!this.countsEl) return;
    this.countsEl.empty();
    if (!this.preview) {
      this.countsEl.createDiv({ text: this.busy ? "Counting rows…" : this.previewError ? `Preview unavailable: ${this.previewError}` : "Preview unavailable." });
      if (this.previewError && !this.busy) {
        this.countsEl.createEl("button", { text: "Retry preview", attr: { type: "button" } })
          .addEventListener("click", () => void this.refreshPreview());
      }
    } else {
      const chosen = TABLES.filter(key => this[CSV_TABLES[key]]);
      const rows = chosen.reduce((sum, key) => sum + this.preview![key].rowCount, 0);
      // Fx8c: these are the preview's counts; the privacy pass at export time can drop rows the preview counted.
      // Fx9: with no rows at all Export CSV still writes one header-only file per chosen table, and the line says so.
      // The totals repeated the counts under the toggles; the line keeps only where files go and the privacy caveat.
      const summary = !chosen.length ? "Choose a table."
        : !rows ? `No rows. Export writes ${plural(chosen.length, "file", "files")} with headers only.`
          : "Files stay in this vault. The privacy check can leave out rows.";
      this.countsEl.createDiv({ text: summary });
      if (this.preview.skippedPaths.length) {
        this.countsEl.createDiv({ text: `Skipped: ${this.preview.skippedPaths.length} notes with unreadable frontmatter` });
        const details = this.countsEl.createEl("details");
        details.createEl("summary", { text: "Show skipped paths" });
        const list = details.createEl("ul");
        for (const path of this.preview.skippedPaths) list.createEl("li", { text: path });
      }
    }
    if (!this.busy) this.exportButton?.setText(this.partial ? "Resume export" : "Export CSV");
    if (this.partial) {
      const saved = Object.values(this.partial.files).map(file => file.path);
      if (saved.length) this.countsEl.createDiv({ text: `Previously saved: ${saved.join(", ")}` });
      if (!this.busy) this.countsEl.createEl("button", { text: "Start a new export", attr: { type: "button" } })
        .addEventListener("click", () => { this.saveBatch(null); this.renderCounts(); });
    }
    for (const key of TABLES) this.countEls[key]?.setText(this.preview ? this.countLine(this.preview[key]) : this.busy ? "Counting…" : "");
    // Fx8c: native `disabled` and `aria-disabled` move together. The shared footer refuses a click
    // or Mod+Enter while `aria-disabled` is set, so a preview that recovers after a failed write must clear both.
    const changed = this.batchChanged();
    const blocked = this.busy ? "Counting rows." : !this.preview ? "No preview to export." : !this.hasSelection() ? "Choose a table." : changed ? "Start a new export after changing the folder, tables, or source data." : "";
    setButtonDisabledReason(this.exportButton, blocked !== "", blocked);
  }

  private hasSelection(): boolean {
    return this.includeInventory || this.includeReviewQueue || this.includePlasmids || this.includeExperiments;
  }

  /** One table's line under its toggle: its rows, then only what is left out. */
  private countLine(table: NotionCsvExports["inventory"]): string {
    return [plural(table.rowCount, "row", "rows"),
      ...(table.excludedPrivate ? [`${table.excludedPrivate.toLocaleString()} private left out`] : []),
      ...(table.excludedExports ? [`${plural(table.excludedExports, "export copy", "export copies")} left out`] : []),
      ...(table.excludedQuarantined ? [`${table.excludedQuarantined.toLocaleString()} unready left out`] : [])].join(" · ");
  }

  private async export(): Promise<void> {
    if (this.busy || !this.preview || !this.hasSelection()) return;
    const folder = this.folder.trim().replace(/\/+$/, "");
    if (!folder) {
      notify.warn("Choose a vault folder.");
      return;
    }
    this.busy = true;
    this.renderCounts();
    try {
      const current = await this.collect();
      const revision = computeVaultRevision(JSON.stringify(current));
      if (revision !== this.previewRevision) {
        this.preview = current;
        this.previewRevision = revision;
        notify.warn("Vault data changed. Review the updated row counts, then export again.");
        return;
      }
      if (this.batchChanged()) {
        notify.warn("The export changed. Start a new export or restore the previous selection.");
        return;
      }
      const privacy = this.privacy ?? await prepareStandaloneExport(this.app);
      await privacy.assertCurrent();
      this.privacy = privacy;
      const batch = this.partial ?? { folder, stamp: localDateTimeStamp(), revision,
        tables: TABLES.filter(table => this[CSV_TABLES[table]]), files: {} };
      if (!this.partial) this.saveBatch(batch);
      let count = 0;
      for (const [table, filename] of [["inventory", "inventory"], ["reviewQueue", "review-queue"], ["plasmids", "plasmids"], ["experiments", "experiments"]] as const) {
        if (!batch.tables.includes(table)) continue;
        const saved = batch.files[table];
        if (saved) {
          const file = this.app.vault.getFileByPath(saved.path);
          const bytes = file && await this.app.vault.readBinary(file).catch(() => null);
          if (this.batchChanged()) return;
          if (bytes && computeVaultBinaryRevision(bytes) === saved.hash) {
            count++;
            continue;
          }
        }
        if (this.batchChanged()) return;
        let written = "";
        const path = await writeVaultTextWithCollisionPromptBuilt(this.app, saved?.path ?? `${batch.folder}/${filename}-${batch.stamp}.csv`, async () => {
          const content = current[table].csv;
          const parsed = parseCsv(content);
          const rows = privacy.records(parsed.rows, row => Object.values(row.raw).join("\n"));
          const cell = (value: string) => `"${value.replace(/"/g, '\"\"')}"`;
          const projected = rows.length === parsed.rows.length ? content
            : [parsed.headers, ...rows.map(row => parsed.headers.map(header => row.raw[header] ?? ""))].map(row => row.map(cell).join(",")).join("\r\n");
          await privacy.assertCurrent();
          written = privacy.text(projected);
          return written;
        }, { privacy });
        if (path === null) return;
        batch.files[table] = { path, hash: computeVaultRevision(written) };
        this.saveBatch(batch);
        count++;
        if (this.batchChanged()) return;
      }
      this.saveBatch(null);
      // The folder and a count, not four full paths; the Notion step stays.
      notify.ok(`Exported ${plural(count, "CSV", "CSVs")} to ${batch.folder}. In Notion: Import → CSV.`);
      this.close();
    } catch (error) {
      this.preview = null;
      this.previewError = error instanceof Error ? error.message : String(error);
      notify.error("Export Notion CSV", error);
    } finally {
      this.busy = false;
      this.renderCounts();
    }
  }
}
