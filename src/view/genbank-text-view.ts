import { viewAction } from "./view-action";
import { FASTA_FILE_EXTENSIONS, GENBANK_FILE_EXTENSIONS, MAX_MSA_IMPORT_FILE_BYTES, registerAvailableFileExtensions } from "./sequence-file-formats";
import { prepareImportedPlasmidIdentity, withImportedPlasmidWrite } from "../vault-utils";
import type { GenBankArchive } from "../plasmid/genbank-archive";
import { FileView, type Plugin, TFile, WorkspaceLeaf } from "obsidian";
import { openCreatedPlasmidNote } from "./molbio-note-navigation";
import { notify } from "../util/notify";
import { parseGenBank } from "../plasmid/genbank";
import { DEFAULT_FASTA_IMPORT_TOPOLOGY, fastaPreviewHeaderTopology, fastaRecordToPlasmid, parseFasta } from "../plasmid/fasta";
import { ensureGeneratedOutputFolder, configuredImportFolder, sanitizeVaultSegment } from "../vault-names";
import {
  assertSequenceFileCurrent,
  fastaFileNoteName,
  fastaRecordOrigin,
  findSequenceFileNote,
  genBankFileNoteName,
  sequenceFileIsPrivate,
  sequenceFileNoteFrontmatter,
  sequenceFileSourceLabel,
  withSequenceFileWrite,
  type SequenceFileOrigin,
} from "./sequence-file-note";
import type { Plasmid, Topology } from "../plasmid/types";
import { buildWorkbenchPlasmidNote } from "../plasmid/workbench-note";
import { plasmidAliasFrontmatter } from "./plasmid-note-aliases";
import { logActivity } from "./activity-log";
import { syncPlasmidMetadata } from "./dataview-sync";
import { writeVaultTextWithCollisionPromptBuilt } from "./modal-utils";
import { renderCodeblockError } from "../plasmid/render";
import { renderReadOnlyPlasmidMap } from "./plasmid-embed-figure";
import { readVaultSequenceText } from "./genbank-file";
import { genBankImportAliases, genBankImportDisclosures, genBankImportFeatureCount, genBankImportName, genBankImportWarningLines, prepareGenBankImport } from "./genbank-import";
import { importFileSizeError } from "./import-file-size";

export const VIEW_TYPE_GENBANK = "molbio-genbank-text-view";
export const VIEW_TYPE_FASTA = "molbio-fasta-file-view";

export function registerGenBankFileView(plugin: Plugin, openAlignment?: (file: TFile) => void): void {
  plugin.registerView(VIEW_TYPE_GENBANK, (leaf) => new GenBankTextView(leaf));
  registerAvailableFileExtensions(plugin, GENBANK_FILE_EXTENSIONS, VIEW_TYPE_GENBANK);
  plugin.registerView(VIEW_TYPE_FASTA, (leaf) => new GenBankTextView(leaf, "FASTA", openAlignment));
  registerAvailableFileExtensions(plugin, FASTA_FILE_EXTENSIONS, VIEW_TYPE_FASTA);
}

interface FilePreviewRecord {
  plasmid: Plasmid;
  noteName: string;
  origin: SequenceFileOrigin;
  warnings: string[];
  sequenceWarnings?: string[];
  archive?: GenBankArchive;
  headerTopology?: Topology;
}

interface FilePreview {
  record: (index: number) => FilePreviewRecord;
  names: string[];
  skippedRecordErrors?: string[];
}

export class GenBankTextView extends FileView {
  private contentEl_!: HTMLElement;
  private currentFile: TFile | null = null;
  private loadToken = 0;

  constructor(
    leaf: WorkspaceLeaf,
    private readonly format: "GenBank" | "FASTA" = "GenBank",
    private readonly openAlignment?: (file: TFile) => void,
  ) {
    super(leaf);
  }

  getViewType(): string {
    return this.format === "FASTA" ? VIEW_TYPE_FASTA : VIEW_TYPE_GENBANK;
  }

  getDisplayText(): string {
    return this.currentFile?.name ?? this.file?.name ?? (this.format === "FASTA" ? "FASTA" : "GenBank");
  }

  getIcon(): string {
    return "dna";
  }

  override onload(): void {
    super.onload();
    this.contentEl_ = this.contentEl;
    this.contentEl_.addClass("molbio-genbank-view");
  }

  async onLoadFile(file: TFile): Promise<void> {
    const loadToken = ++this.loadToken;
    this.currentFile = file;
    this.showLoading(`Reading ${file.name}…`);

    const sizeError = importFileSizeError(file.name, file.stat.size, this.format === "FASTA" ? "fasta" : "genbank");
    if (sizeError) {
      this.showError(sizeError);
      return;
    }

    let text: string;
    try {
      text = await readVaultSequenceText(this.app.vault, file);
    } catch (err) {
      if (!this.isCurrentLoad(file, loadToken)) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.showError(`Failed to read "${file.name}": ${msg}`);
      return;
    }
    if (!this.isCurrentLoad(file, loadToken)) return;

    this.showLoading(this.format === "FASTA" ? "Parsing FASTA…" : "Parsing GenBank flat-file…");
    const openAlignment = this.openAlignment;
    if (this.format === "FASTA" && openAlignment && file.stat.size <= MAX_MSA_IMPORT_FILE_BYTES
      && /^[ \t]*[A-Za-z*.-]*[.-]/m.test(text)) {
      const { parseAlignedFasta } = await import("../plasmid/msa");
      if (!this.isCurrentLoad(file, loadToken)) return;
      const aligned = parseAlignedFasta(text);
      if (aligned.ok && aligned.aligned.some(row => /[.-]/.test(row.sequence))) {
        this.contentEl_.empty();
        this.contentEl_.createEl("button", { text: "Open alignment", attr: { type: "button" } })
          .addEventListener("click", () => { if (this.isCurrentLoad(file, loadToken)) openAlignment(file); });
        return;
      }
    }
    const preview = this.parseFile(file, text);
    if (typeof preview === "string") {
      this.showError(preview);
      return;
    }
    if (!this.isCurrentLoad(file, loadToken)) return;

    this.contentEl_.empty();
    const records = preview.names;
    const recordPicker = records.length > 1
      ? this.contentEl_.createEl("select", { cls: "molbio-sequence-file-record-picker", attr: { "aria-label": `Choose a record from ${records.length} FASTA records` } })
      : null;
    if (recordPicker) {
      records.forEach((name, index) => recordPicker.createEl("option", {
        text: `Record ${index + 1} of ${records.length} · ${name}`,
        attr: { value: String(index) },
      }));
    }
    if (preview.skippedRecordErrors?.length) {
      const errors = this.contentEl_.createEl("details", { attr: { open: "" } });
      const count = records.length;
      errors.createEl("summary", { text: `${count} FASTA record${count === 1 ? "" : "s"} shown. Some records were skipped.` });
      errors.createDiv({ cls: "molbio-import-error molbio-pre-wrap molbio-wrap-anywhere", text: preview.skippedRecordErrors.join("\n\n") });
    }
    const details = this.contentEl_.createDiv();
    let recordGeneration = 0;
    const showRecord = async (index: number): Promise<void> => {
      const generation = ++recordGeneration;
      const isSelected = () => this.isCurrentLoad(file, loadToken) && generation === recordGeneration;
      try {
        await this.renderRecord(details, file, loadToken, preview.record(index), isSelected, text);
      } catch (error) {
        if (!isSelected()) return;
        details.empty();
        details.createDiv({ cls: "molbio-import-error", text: error instanceof Error ? error.message : String(error), attr: { role: "alert" } });
      }
    };
    recordPicker?.addEventListener("change", () => { void showRecord(recordPicker.selectedIndex); });
    await showRecord(0);
  }

  private parseFile(file: TFile, text: string): FilePreview | string {
    if (this.format === "FASTA") {
      const result = parseFasta(text);
      const skippedRecordErrors = [...result.errors];
      const records = result.records.flatMap((record, sourceIndex) => {
        try {
          const headerTopology = fastaPreviewHeaderTopology(record);
          return [{ record, sourceIndex, headerTopology, plasmid: fastaRecordToPlasmid(record, headerTopology ?? DEFAULT_FASTA_IMPORT_TOPOLOGY) }];
        } catch (error) {
          skippedRecordErrors.push(error instanceof Error ? error.message : String(error));
          return [];
        }
      });
      if (!records.length) return `Parse error: ${(skippedRecordErrors[0] ?? "No FASTA records found.").split("\n")[0]}`;
      return {
        names: records.map(({ record }) => record.name),
        skippedRecordErrors,
        record: (recordIndex) => {
          const { record, sourceIndex, plasmid, headerTopology } = records[recordIndex];
          const noteName = fastaFileNoteName(record.name, file.name);
          return {
            plasmid, noteName, headerTopology, origin: fastaRecordOrigin({ filename: file.name, path: file.path }, sourceIndex, result.records),
            // The parser's warnings are for non-IUPAC bases in skipped records.
            warnings: [],
          };
        },
      };
    }

    const result = parseGenBank(text);
    if (!result.ok || !result.plasmid) return `Parse error: ${(result.errors[0] ?? "Parse failed").split("\n")[0]}`;
    const { plasmid, importWarnings, warnings, errors } = prepareGenBankImport(result.plasmid, result.warnings);
    if (errors.length) return errors.join(" ");
    return {
      names: [plasmid.name],
      record: () => ({
        plasmid, noteName: genBankFileNoteName(text, plasmid, file.name), origin: { filename: file.name, path: file.path },
        warnings: importWarnings, sequenceWarnings: warnings, archive: result.archive,
      }),
    };
  }

  private async renderRecord(
    details: HTMLElement, file: TFile, loadToken: number, record: FilePreviewRecord, isSelected: () => boolean, sourceText: string,
  ): Promise<void> {
    const { plasmid } = record;
    const constructName = this.format === "GenBank" ? genBankImportName(sourceText, plasmid) : record.noteName;
    details.empty();
    // Metadata card
    const card = details.createDiv({ cls: "molbio-genbank-card" });
    card.createEl("h2", {
      cls: "molbio-genbank-name",
      text: constructName,
    });

    const overview = card.createDiv({ cls: "molbio-sequence-file-overview" });
    const map = overview.createDiv({ cls: "molbio-plasmid-figure-map" });

    const meta = overview.createDiv({ cls: "molbio-genbank-meta" });
    const featureCount = genBankImportFeatureCount(plasmid);
    const rows: Array<[string, string]> = [
      ["Length", `${plasmid.length.toLocaleString()} bp`],
      ["Topology", plasmid.topology],
      ["Features", `${featureCount} feature${featureCount === 1 ? "" : "s"}`],
      ["Sequence", plasmid.sequence ? `${plasmid.sequence.length.toLocaleString()} bp` : "none (features-only)"],
      ["Note filename", `${record.noteName}.md`],
    ];
    let topologyValue: HTMLElement | undefined;
    let filenameValue: HTMLElement | undefined;
    for (const [label, value] of (this.format === "FASTA" ? rows.slice(0, 2) : rows)) {
      const row = meta.createDiv({ cls: "molbio-genbank-meta-row" });
      row.createSpan({ cls: "molbio-genbank-meta-label", text: label });
      const cell = row.createSpan({ cls: "molbio-genbank-meta-value", text: value });
      if (label === "Topology") topologyValue = cell;
      if (label === "Note filename") filenameValue = cell;
    }

    if (this.format === "GenBank") {
      for (const line of genBankImportDisclosures(plasmid, sourceText, record.warnings, record.archive)) {
        card.createEl("p", { text: line });
      }
    }
    const warnings = [...genBankImportWarningLines(record.warnings, record.archive), ...(record.sequenceWarnings ?? [])];
    if (warnings.length > 0) {
      const warnBox = card.createDiv({ cls: "molbio-genbank-warnings" });
      warnBox.createEl("p", {
        text: `${warnings.length} warning${warnings.length === 1 ? "" : "s"} during parse:`,
      });
      const ul = warnBox.createEl("ul");
      for (const w of warnings) {
        ul.createEl("li", { text: w });
      }
    }

    const btnRow = meta.createDiv({ cls: "molbio-genbank-btn-row" });
    const convertBtn = btnRow.createEl("button", {
      cls: "mod-cta molbio-genbank-convert-btn",
      text: "Open or create plasmid note",
    });
    const matchingNote = findSequenceFileNote(this.app, record.origin, plasmid, record.archive, this.format === "GenBank", { several: false });
    let lookupEnded = false;
    let topology = plasmid.topology;
    convertBtn.addEventListener("click", viewAction("Open plasmid note", async () => {
      if (convertBtn.disabled) return;
      const early = !lookupEnded;
      convertBtn.disabled = true;
      try {
        const sourceNote = (await matchingNote)?.file;
        if (!isSelected() || !details.contains(convertBtn)) return;
        // The preview is advisory: check uniqueness again inside the serialized save.
        if (early) await new Promise((resolve) => window.setTimeout(resolve, 0));
        if (!isSelected() || !details.contains(convertBtn)) return;
        await this.handleConvert(file, { ...plasmid, topology }, loadToken, record.warnings, record.archive, record, isSelected, sourceText, Boolean(sourceNote));
      } catch (err) {
        notify.error("Open plasmid note", err);
      } finally {
        convertBtn.disabled = false;
      }
    }));
    if (this.format === "GenBank") renderReadOnlyPlasmidMap(map, { ...plasmid, name: constructName });
    const sourceNote = await matchingNote;
    lookupEnded = true;
    if (!isSelected() || !details.contains(convertBtn)) return;
    if (sourceNote) filenameValue?.setText(sourceNote.file.name);
    if (sourceNote?.originChanged) card.createEl("p", { text: "This note’s current sequence differs from the imported FASTA record." });
    if (this.format === "FASTA") {
      topology = sourceNote?.topology ?? plasmid.topology;
      const drawMap = () => {
        map.empty();
        map.toggleClass("is-linear", topology === "linear");
        renderReadOnlyPlasmidMap(map, { ...plasmid, name: record.noteName, topology });
      };
      if (sourceNote || !topologyValue) {
        topologyValue?.setText(topology);
      } else {
        topologyValue.empty();
        const group = topologyValue.createSpan({
          cls: "molbio-sequence-file-topology",
          attr: { role: "group", "aria-label": "Topology" },
        });
        const choices = ["circular", "linear"] as const;
        const buttons = choices.map(choice => group.createEl("button", {
          cls: "molbio-topology-toggle",
          text: choice === "circular" ? "Circular" : "Linear",
          attr: { type: "button", "aria-pressed": String(topology === choice) },
        }));
        const hint = topologyValue.createSpan({
          cls: "molbio-genbank-meta-label",
          text: record.headerTopology ? `Topology: ${topology}, from the header` : "Defaults to linear.",
        });
        buttons.forEach((button, index) => button.addEventListener("click", () => {
          if (!isSelected() || convertBtn.disabled) return;
          const choice = choices[index];
          if (topology === choice) return;
          topology = choice;
          buttons.forEach(other => other.setAttribute("aria-pressed", String(other === button)));
          hint.setText(`Topology: ${topology}, selected.`);
          drawMap();
        }));
      }
      drawMap();
    }
    convertBtn.textContent = sourceNote ? "Open plasmid note" : "Create plasmid note";
    if (sourceNote) {
      const copyBtn = btnRow.createEl("button", { text: "New copy", attr: { type: "button" } });
      copyBtn.addEventListener("click", viewAction("Make a copy", async () => {
        if (copyBtn.disabled || convertBtn.disabled || !isSelected()) return;
        copyBtn.disabled = true;
        convertBtn.disabled = true;
        try {
          await this.handleConvert(file, { ...plasmid, topology }, loadToken, record.warnings, record.archive, record, isSelected, sourceText, false, true);
        } finally {
          copyBtn.disabled = false;
          convertBtn.disabled = false;
        }
      }));
    }
  }

  async onUnloadFile(file: TFile): Promise<void> {
    if (this.currentFile !== file && this.currentFile !== null) return;
    this.loadToken += 1;
    this.currentFile = null;
    this.contentEl_.empty();
  }

  private async handleConvert(
    sourceFile: TFile, plasmid: Plasmid, loadToken: number, importWarnings: string[] = [], archive?: GenBankArchive,
    record?: FilePreviewRecord, isSelected = () => this.isCurrentLoad(sourceFile, loadToken), sourceText?: string,
    opening = false, forceCopy = false,
  ): Promise<void> {
    if (!isSelected()) return;
    const safe = record?.noteName ?? sanitizeVaultSegment(plasmid.name, sourceFile.basename);
    const folder = configuredImportFolder(this.app) || sourceFile.path.split("/").slice(0, -1).join("/");
    const desiredPath = folder ? `${folder}/${safe}.md` : `${safe}.md`;
    const sourceChanged = new Error("Conversion source changed.");

    const origin = record?.origin ?? { filename: sourceFile.name, path: sourceFile.path };
    const format = origin.recordIndex === undefined ? "genbank" : "fasta";
    const operation = `import-${format}`;
    let committedPlasmid = plasmid;
    let identityNotice = "";
    try {
      const result = await withSequenceFileWrite(this.app, record?.origin, async () => {
        const tie = { several: false, unreadable: false };
        const existing = record && !forceCopy ? (await findSequenceFileNote(this.app, origin, plasmid, archive, format === "genbank", tie))?.file : null;
        if (tie.unreadable) throw new Error("Could not check all existing notes. Try the import again.");
        if (existing && sourceText !== undefined && isSelected()) await assertSequenceFileCurrent(this.app, origin, sourceText, sourceFile);
        if (!isSelected() || existing) return { existing };
        if (opening) throw new Error("The matching notes changed. Open the sequence file again.");
        await ensureGeneratedOutputFolder(this.app, folder);
        const target = await withImportedPlasmidWrite(this.app, plasmid, async () => {
          return await writeVaultTextWithCollisionPromptBuilt(this.app, desiredPath, async (resolvedPath) => {
            if (!isSelected()) throw sourceChanged;
            const imported = await prepareImportedPlasmidIdentity(this.app, plasmid, resolvedPath);
            const isPrivate = sourceText !== undefined && await sequenceFileIsPrivate(this.app, sourceFile, sourceText);
            if (sourceText !== undefined) await assertSequenceFileCurrent(this.app, origin, sourceText, sourceFile);
            if (!isSelected()) throw sourceChanged;
            const name = format === "genbank" && sourceText !== undefined
              ? genBankImportName(sourceText, plasmid)
              : record ? resolvedPath.split("/").at(-1)!.replace(/\.md$/i, "") : imported.plasmid.name;
            const aliases = format === "genbank" ? genBankImportAliases(plasmid, name) : [plasmid.name, name];
            committedPlasmid = { ...imported.plasmid, name };
            identityNotice = imported.notice ?? "";
            return buildWorkbenchPlasmidNote(committedPlasmid, {
              source: sequenceFileSourceLabel(origin),
              mode: "imported",
              sourceNoteName: sourceFile.path,
              sequenceWarnings: record?.sequenceWarnings,
              importWarnings: format === "genbank" ? importWarnings : undefined,
              archive,
              extraFrontmatter: {
                ...plasmidAliasFrontmatter(this.app, resolvedPath, aliases), ...imported.extraFrontmatter,
                ...sequenceFileNoteFrontmatter(origin, isPrivate),
              },
            });
          }, undefined, { createOnly: true });
        });
        return { target };
      });
      if (result.existing && isSelected()) await openCreatedPlasmidNote(this.app, result.existing);
      const target = result.target;
      if (!target) return;
      const created = this.app.vault.getAbstractFileByPath(target);
      if (!(created instanceof TFile)) throw new Error(`Created note "${target}" could not be found.`);
      await logActivity(
        this.app,
        created,
        operation,
        `${sourceFile.path} → ${target}`,
        "user",
        {
          operationId: operation,
          outputNotePath: target,
          resultStatus: "succeeded",
        },
      );
      try {
        await syncPlasmidMetadata(this.app, created, committedPlasmid);
      } catch {
        // Keep the converted note even if metadata sync fails.
      }
      notify.ok(`Created "${target}".${identityNotice ? ` ${identityNotice}` : ""}`);
      if (isSelected()) await openCreatedPlasmidNote(this.app, created);
    } catch (err) {
      if (err === sourceChanged || !isSelected()) return;
      notify.error("Create note", err);
    }
  }

  private showError(msg: string): void {
    if (this.format === "GenBank") {
      renderCodeblockError(this.contentEl_, "GenBank flat-file", msg);
      return;
    }
    this.contentEl_.empty();
    this.contentEl_.createDiv({ cls: "molbio-import-error", text: msg, attr: { role: "alert" } });
  }

  private showLoading(msg: string): void {
    this.contentEl_.empty();
    this.contentEl_.createDiv({
      cls: "molbio-import-placeholder molbio-genbank-loading",
      text: msg,
      attr: { role: "status", "aria-live": "polite" },
    });
  }

  private isCurrentLoad(file: TFile, loadToken: number): boolean {
    return this.loadToken === loadToken && this.currentFile === file;
  }
}
