/**
 * import-fasta-modal.ts — Modal that turns a FASTA file into a plasmid note
 * in the active vault.
 *
 * Three input paths:
 *   1. File picker — user clicks "Choose file" and selects a .fa / .fasta
 *      file from disk. We read it via FileReader.
 *   2. From vault — select an existing FASTA file by its path.
 *   3. Paste area — user pastes FASTA content directly into a textarea.
 *
 * After content lands in the modal, we parse it live and show a preview:
 * record name, sequence length, first 50 bases. Multi-record FASTA shows a
 * dropdown to select which record to import. A circular header label sets
 * topology unless the caller or user chooses explicitly; otherwise imports
 * are linear. The target filename defaults to the record name.
 *
 * On save we build a workbench note with a sequence block plus a readable
 * sequence-backed plasmid block, then create the note in the vault.
 */

import { readDiskSequenceText, readVaultSequenceText } from "./genbank-file";
import { FASTA_IMPORT_EXTENSIONS } from "./sequence-file-formats";
import { App, ButtonComponent, DropdownComponent, Setting, TFile } from "obsidian";
import { notify } from "../util/notify";
import { DEFAULT_FASTA_IMPORT_TOPOLOGY, parseFasta, fastaRecordToPlasmid, fastaPreviewHeaderTopology, fastaMolbioDisplayName } from "../plasmid/fasta";
import type { FastaRecord } from "../plasmid/fasta";
import { logActivity } from "./activity-log";
import { syncPlasmidMetadata } from "./dataview-sync";
import type { Topology } from "../plasmid/types";
import type { ParserWorkerClient } from "../parser-worker-client";
import {
  buildWorkbenchPlasmidNote,
  canonicalizeWorkbenchPlasmidSequence,
  canonicalizeWorkbenchSequence,
  formatSequenceImportWarnings,
} from "../plasmid/workbench-note";
import { setButtonDisabledReason, renderFilePickerTrigger } from "./ui-utils";
import { showDisabledReason } from "./disabled-reason-line";
import { withBusyButton, writeVaultTextWithCollisionPromptBuilt } from "./modal-utils";
import { importNotePath, ensureGeneratedOutputFolder } from "../vault-names";
import { plasmidAliasFrontmatter } from "./plasmid-note-aliases";
import { MolBioModal } from "./molbio-modal";
import {
  attemptPostCommitNavigation,
  openMolecularWorkbenchFile,
} from "./molecular-workbench-navigation";
import { importFileSizeError } from "./import-file-size";
import { anchorModalTop } from "./modal-layout-stability";
import { VaultSequenceFilePicker } from "./sequence-vault-file-picker";
import {
  assertSequenceFileCurrent, captureVaultSequencePrivacy, fastaFileNoteName, fastaRecordOrigin, findSequenceFileNote,
  sequenceFileNoteFrontmatter, sequenceFileSourceLabel, withSequenceFileWrite, type SequenceFileNoteMatch, type SequenceFileOrigin,
} from "./sequence-file-note";

export interface ImportFastaModalOptions {
  app: App;
  fromEntry?: boolean;
  /** Called after a successful import with the newly created TFile. */
  onImported?: (file: TFile) => void | Promise<void>;
  /** Optional worker client for off-main-thread parsing. */
  parserClient?: ParserWorkerClient;
  /** Explicit topology chosen by the Start hub; takes precedence over header hints. */
  initialTopology?: Topology;
}

export interface ImportFastaCreationSummaryInput {
  recordName: string;
  topology: Topology;
  targetPath: string;
  sequenceLength: number;
  recordCount: number;
  selectedRecordIndex: number;
  valid: boolean;
  warnings?: string[];
  targetExists?: boolean;
}

export interface ImportFastaCreationSummary {
  title: string;
  targetPath: string;
  lengthLabel: string;
  /** What stops the import; null when nothing does. */
  dataState: string | null;
  selectedRecordLabel: string;
  warnings: string[];
}

function formatPreviewBp(length: number): string {
  return `${Math.max(0, Math.floor(length))} bp`;
}

export function buildImportFastaCreationSummary(
  input: ImportFastaCreationSummaryInput,
): ImportFastaCreationSummary {
  return {
    title: input.valid
      ? `Ready: ${input.recordName || "selected FASTA"} · ${input.topology}`
      : "FASTA import summary",
    targetPath: input.targetPath,
    lengthLabel: input.sequenceLength > 0 ? formatPreviewBp(input.sequenceLength) : "Waiting for sequence",
    dataState: input.targetExists
      ? "Choose a different note name before importing."
      : input.valid
        ? null
        : "Paste or choose a FASTA record to preview the created note.",
    selectedRecordLabel: input.recordCount > 1
      ? `Record ${input.selectedRecordIndex + 1} of ${input.recordCount}`
      : "Single record",
    warnings: input.warnings ?? [],
  };
}

export class ImportFastaModal extends MolBioModal {
  private readonly onImported?: (file: TFile) => void | Promise<void>;
  private readonly fromEntry: boolean;
  private readonly parserClient?: ParserWorkerClient;

  private rawContent = "";
  private records: FastaRecord[] = [];
  private parseWarnings: string[] = [];
  private parseErrors: string[] = [];
  private selectedRecordIndex = 0;
  private topology: Topology = DEFAULT_FASTA_IMPORT_TOPOLOGY;
  private topologyExplicit = false;
  private targetFilename = "";
  private userEditedFilename = false;
  private sourceLabel = "FASTA import";
  private fileOrigin?: SequenceFileOrigin;
  private checkSourcePrivacy?: () => Promise<boolean>;
  private existingNote: SequenceFileNoteMatch | null = null;
  private recordLookupGeneration = 0;
  private parseToken = 0;

  // UI refs
  private previewEl!: HTMLElement;
  private summaryEl!: HTMLElement;
  private filenameInput: HTMLInputElement | null = null;
  private createBtn: HTMLButtonElement | null = null;
  private copyBtn: HTMLButtonElement | null = null;
  private recordSelectSetting: Setting | null = null;
  private recordDropdown: DropdownComponent | null = null;
  private topologySetting: Setting | null = null;
  private circularBtn: ButtonComponent | null = null;
  private linearBtn: ButtonComponent | null = null;

  constructor(opts: ImportFastaModalOptions) {
    super(opts.app, { title: "Import FASTA" });
    this.onImported = opts.onImported;
    this.fromEntry = opts.fromEntry === true;
    this.parserClient = opts.parserClient;
    this.topology = opts.initialTopology ?? DEFAULT_FASTA_IMPORT_TOPOLOGY;
    this.topologyExplicit = opts.initialTopology !== undefined;
  }

  open(): void {
    super.open();
    // Obsidian focuses its first control after onOpen, which here is the file
    // chooser: Enter would open a system dialog. Finish on the paste field.
    this.contentEl.querySelector<HTMLTextAreaElement>("textarea")?.focus({ preventScroll: true });
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-import-fasta-modal");
    if (this.fromEntry) contentEl.createEl("p", { cls: "molbio-modal-hint", text: "The new note will be linked to this entry." });

    contentEl.createEl("p", {
      cls: "molbio-modal-hint",
      text: "Paste FASTA or choose a file.",
    });

    // ── File picker ──────────────────────────────────────────────────────
    const fileRow = contentEl.createDiv({ cls: "molbio-import-file-row" });
    const fileInput = fileRow.createEl("input", {
      attr: { type: "file", name: "fasta-file", accept: FASTA_IMPORT_EXTENSIONS.map(ext => "." + ext).join(","), "aria-label": "Choose FASTA file" },
    });
    // Visually hide the native file input behind a plugin-family
    // trigger button + filename readout (shared with the GenBank/AB1
    // import modals — see ui-utils.ts renderFilePickerTrigger).
    const filenameEl = renderFilePickerTrigger(fileRow, fileInput);
    const vaultButton = fileRow.createEl("button", {
      cls: "molbio-file-picker-trigger",
      text: "From vault…",
      attr: { type: "button" },
    });
    fileRow.insertBefore(vaultButton, filenameEl);
    fileInput.addEventListener("change", () => {
      const file = fileInput.files?.[0];
      if (file) void this.loadFile(file, textarea);
    });
    vaultButton.addEventListener("click", () => {
      new VaultSequenceFilePicker(this.app, "FASTA", (file) => {
        if (!textarea.isConnected) return;
        fileInput.value = "";
        filenameEl.setText(file.name);
        void this.loadFile(file, textarea);
      }).open();
    });

    // ── Paste textarea ────────────────────────────────────────────────────
    const textarea = contentEl.createEl("textarea", {
      cls: "molbio-import-textarea",
      attr: {
        "aria-label": "Paste FASTA content",
        name: "fasta-content",
        autocomplete: "off",
        placeholder: ">plasmid-name description\nATGCATGCATGCATGC…",
        rows: "10",
        spellcheck: "false",
        autocorrect: "off",
        autocapitalize: "off",
      },
    });
    textarea.addEventListener("input", () => {
      fileInput.value = "";
      filenameEl.setText("No file chosen");
      this.fileOrigin = undefined;
      this.sourceLabel = "Pasted FASTA";
      this.rawContent = textarea.value;
      void this.reparse();
    });

    // ── Record selector (shown only for multi-record FASTA) ──────────────
    // Rendered here as a placeholder; populated in reparse().
    const recordSelectorContainer = contentEl.createDiv({
      cls: "molbio-import-record-selector",
    });
    recordSelectorContainer.hide();
    this.recordSelectSetting = new Setting(recordSelectorContainer)
      .setName("Record")
      .addDropdown((dd) => {
        dd.onChange((v) => {
          this.selectedRecordIndex = parseInt(v, 10);
          void this.refreshRecord();
        });
        // Store the dropdown component for later population.
        this.recordDropdown = dd;
      });

    // ── Topology toggle ──────────────────────────────────────────────────
    this.topologySetting = new Setting(contentEl)
      .setName("Topology")
      .addButton((btn) => {
        this.circularBtn = btn;
        btn
          .setButtonText("Circular")
          .onClick(() => {
            this.topologyExplicit = true;
            this.topology = "circular";
            this.updateTopologyButtons();
            this.updatePreview();
          });
        btn.buttonEl.addClass("molbio-topology-toggle");
      })
      .addButton((btn) => {
        this.linearBtn = btn;
        btn
          .setButtonText("Linear")
          .onClick(() => {
            this.topologyExplicit = true;
            this.topology = "linear";
            this.updateTopologyButtons();
            this.updatePreview();
          });
        btn.buttonEl.addClass("molbio-topology-toggle");
      });
    this.updateTopologyButtons();

    // ── Preview pane ──────────────────────────────────────────────────────
    this.previewEl = contentEl.createDiv({ cls: "molbio-import-preview" });
    this.previewEl.addClass("is-empty");

    this.summaryEl = contentEl.createDiv({
      cls: "molbio-import-summary",
      attr: { "aria-live": "polite" },
    });
    this.renderImportSummary(null, false);

    // Keep the filename and actions together below the scrolling preview.
    const footer = contentEl.createDiv({ cls: "molbio-sequence-import-footer" });
    new Setting(footer)
      .setName("Save as")
      .addText((text) => {
	        text.setPlaceholder("plasmid-name");
	        text.inputEl.setAttribute("aria-label", "Imported FASTA note filename");
	        text.inputEl.setAttribute("name", "fasta-note-filename");
	        text.inputEl.setAttribute("autocomplete", "off");
        text.onChange((v) => {
          this.targetFilename = v;
          // If cleared completely, allow auto-fill to re-engage.
          this.userEditedFilename = v.trim().length > 0;
          this.updatePreview();
          this.updateCreateButtonState();
        });
        this.filenameInput = text.inputEl;
      });

    // ── Save / cancel ─────────────────────────────────────────────────────
    const actionSetting = new Setting(footer)
      .addButton((btn) =>
        btn.setButtonText("Cancel").onClick(() => this.close()),
      )
      .addButton((btn) => {
        this.copyBtn = btn.setButtonText("New copy").onClick(() => { void this.submit(true); }).buttonEl;
        this.copyBtn.hidden = true;
      })
      .addButton((btn) => {
        this.createBtn = btn
          .setButtonText("Create")
          .setCta()
          .onClick(() => { void this.submit(); }).buttonEl;
        setButtonDisabledReason(
          this.createBtn,
          true,
          "Paste FASTA content or choose a FASTA file before creating a note.",
          this.previewEl,
        );
      });
    actionSetting.settingEl.addClass("molbio-import-primary-actions");
    if (this.createBtn && actionSetting.infoEl) showDisabledReason(this.createBtn, actionSetting.infoEl);
    this.dockFooterToFrame(footer);

    // Cmd/Ctrl+Enter to submit from anywhere.
    this.scope.register(["Mod"], "Enter", () => {
      // Short-circuit while a create is in flight so Mod+Enter can't
      // double-fire and race the first vault.create.
      void this.submit();
      return false;
    });
    this.focusInitialControl(textarea);
    // Keep the top edge still when a file loads and the summary appears;
    // the dialog grows downward and its body scrolls.
    anchorModalTop(this, { reset: true });
  }

  onClose(): void {
    // Invalidate any worker response that arrives after the modal is gone.
    this.parseToken += 1;
    this.rawContent = "";
    this.records = [];
    this.existingNote = null;
    this.parseWarnings = [];
    this.parseErrors = [];
    this.selectedRecordIndex = 0;
    this.targetFilename = "";
    this.userEditedFilename = false;
    this.sourceLabel = "FASTA import";
    this.fileOrigin = undefined;
    this.checkSourcePrivacy = undefined;
    this.filenameInput = null;
    this.createBtn = null;
    this.recordSelectSetting = null;
    this.recordDropdown = null;
    this.topologySetting = null;
    this.circularBtn = null;
    this.linearBtn = null;
    this.modalEl?.querySelector?.(":scope > .molbio-sequence-import-footer")?.remove();
    this.contentEl.empty();
    super.onClose();
  }

  private async loadFile(file: File | TFile, textarea: HTMLTextAreaElement): Promise<void> {
    const readToken = ++this.parseToken;
    const size = file instanceof TFile ? file.stat.size : file.size;
    this.fileOrigin = { filename: file.name, path: file instanceof TFile ? file.path : undefined };
    this.rawContent = "";
    this.records = [];
    this.existingNote = null;
    this.applyHeaderTopology();
    this.parseErrors = [];
    this.parseWarnings = [];
    this.selectedRecordIndex = 0;
    this.hideRecordSelector();

    const sizeError = importFileSizeError(file.name, size, "fasta");
    if (sizeError) {
      this.parseErrors = [sizeError];
      this.showPreviewPlaceholder(sizeError);
      setButtonDisabledReason(this.createBtn, true, sizeError, this.previewEl);
      this.renderImportSummary(null, false, this.parseErrors);
      notify.warn(sizeError);
      return;
    }

    const reading = `Reading ${file.name}…`;
    this.showPreviewPlaceholder(reading);
    setButtonDisabledReason(this.createBtn, true, "Wait for the selected FASTA file to finish loading.", this.previewEl);
    this.renderImportSummary(null, false, [reading]);
    try {
      const text = file instanceof TFile ? await readVaultSequenceText(this.app.vault, file) : await readDiskSequenceText(file);
      if (readToken !== this.parseToken) return;
      this.checkSourcePrivacy = captureVaultSequencePrivacy(this.app, file, text);
      this.rawContent = text;
      textarea.value = text;
    } catch (error) {
      if (readToken !== this.parseToken) return;
      const message = error instanceof Error ? error.message : String(error);
      this.showPreviewPlaceholder(`Could not read ${file.name}: ${message}`);
      setButtonDisabledReason(this.createBtn, true, "Choose another file or paste FASTA content.", this.previewEl);
      this.renderImportSummary(null, false, [message]);
      notify.error(`Read ${file.name}`, message);
      return;
    }
    await this.reparse();
  }

  private applyHeaderTopology(): void {
    if (!this.topologyExplicit) this.topology = this.headerTopology ?? DEFAULT_FASTA_IMPORT_TOPOLOGY;
    this.updateTopologyButtons();
  }

  private get headerTopology(): Topology | undefined {
    const record = this.records[this.selectedRecordIndex];
    return record ? fastaPreviewHeaderTopology(record) : undefined;
  }

  private get previewTopology(): Topology {
    return this.existingNote?.topology ?? this.topology;
  }

  private updateTopologyButtons(lookingUp = false): void {
    const circularActive = this.previewTopology === "circular";
    const disabled = lookingUp || this.existingNote !== null;
    const description = this.existingNote ? "Uses the topology saved in the plasmid note."
      : this.topologyExplicit ? `Topology: ${this.topology}, selected.`
      : this.headerTopology ? `Topology: ${this.topology}, from the header`
      : "Defaults to linear.";
    this.topologySetting?.setDesc(description);
    if (this.circularBtn) this.circularBtn.buttonEl.disabled = disabled;
    if (this.linearBtn) this.linearBtn.buttonEl.disabled = disabled;
    this.circularBtn?.buttonEl.toggleClass("is-active", circularActive);
    this.linearBtn?.buttonEl.toggleClass("is-active", !circularActive);
    this.circularBtn?.buttonEl.setAttribute("aria-pressed", String(circularActive));
    this.linearBtn?.buttonEl.setAttribute("aria-pressed", String(!circularActive));
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Parse + preview
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Re-parse the current raw content. Updates records list, shows/hides the
   * record selector for multi-record files, and refreshes the preview.
   */
  private async reparse(): Promise<void> {
    const parseToken = ++this.parseToken;
    this.previewEl.empty();
    // A new parse invalidates the previous preview immediately. In
    // particular, a worker timeout/rejection must not leave stale records
    // available to the Create handler.
    this.records = [];
    this.existingNote = null;
    this.applyHeaderTopology();
    this.parseErrors = [];
    this.parseWarnings = [];
    setButtonDisabledReason(
      this.createBtn,
      true,
      "Wait for the FASTA parser to finish before creating a note.",
      this.previewEl,
    );

    if (!this.rawContent.trim()) {
      this.previewEl.empty();
      this.previewEl.addClass("is-empty");
      this.records = [];
      this.renderImportSummary(null, false);
      setButtonDisabledReason(
        this.createBtn,
        true,
        "Paste FASTA content or choose a FASTA file before creating a note.",
        this.previewEl,
      );
      this.hideRecordSelector();
      return;
    }

    this.showPreviewPlaceholder("Parsing FASTA…");

    let res: ReturnType<typeof parseFasta>;
    try {
      res = this.parserClient
        ? await this.parserClient.parse("fasta", this.rawContent)
        : parseFasta(this.rawContent);
    } catch (err) {
      if (parseToken !== this.parseToken || !this.previewEl.isConnected) return;
      const message = err instanceof Error ? err.message : String(err);
      this.parseErrors = [message];
      this.previewEl.empty();
      this.previewEl.removeClass("is-empty");
      this.previewEl.createDiv({
        cls: "molbio-import-error",
        text: `FASTA parser failed: ${message}`,
      });
      this.renderImportSummary(null, false, this.parseErrors);
      setButtonDisabledReason(
        this.createBtn,
        true,
        "Retry the FASTA parse before creating a note.",
        this.previewEl,
      );
      this.hideRecordSelector();
      return;
    }
    if (parseToken !== this.parseToken || !this.previewEl.isConnected) return;
    this.previewEl.empty();
    this.previewEl.removeClass("is-empty");

    this.parseErrors = res.errors;
    this.parseWarnings = res.warnings;

    if (!res.ok || res.records.length === 0) {
      this.records = [];
      // Preserve gcc-style line/column caret formatting.
      // The previous join("; ") flattened multi-line `Line N, column M:
      // <source>\n^` pointers onto a single line, destroying the caret
      // alignment that makes the message actionable. We mirror the
      // GenBank importer's `\n\n` join + `pre-wrap` styling so
      // each error renders as its own readable block with its caret intact.
      const errorEl = this.previewEl.createDiv({
        cls: "molbio-import-error molbio-pre-wrap",
      });
      errorEl.setText(`Parse error: ${res.errors.join("\n\n")}`);
      this.renderImportSummary(null, false, res.errors);
      setButtonDisabledReason(
        this.createBtn,
        true,
        "Fix the FASTA parse error before creating a note.",
        this.previewEl,
      );
      this.hideRecordSelector();
      return;
    }

    this.records = res.records;

    // Clamp selected index in case content changed.
    if (this.selectedRecordIndex >= this.records.length) {
      this.selectedRecordIndex = 0;
    }

    // Multi-record: show the dropdown.
    if (this.records.length > 1) {
      this.showRecordSelector();
    } else {
      this.hideRecordSelector();
      this.selectedRecordIndex = 0;
    }

    await this.refreshRecord();
  }

  private async refreshRecord(): Promise<void> {
    const lookup = ++this.recordLookupGeneration;
    const parseToken = this.parseToken;
    this.existingNote = null;
    this.updateFilenameFromRecord();
    this.applyHeaderTopology();

    const record = this.records[this.selectedRecordIndex];
    if (record && this.fileOrigin) {
      const origin = fastaRecordOrigin(this.fileOrigin, this.selectedRecordIndex, this.records);
      const sequence = canonicalizeWorkbenchSequence(record.sequence);
      if (sequence.sequence && sequence.invalidChars.length === 0) {
        this.updateTopologyButtons(true);
        setButtonDisabledReason(this.createBtn, true, "Checking for an existing plasmid note.", this.previewEl);
        const existing = await findSequenceFileNote(this.app, origin, {
          name: record.name, topology: this.topology, sequence: sequence.sequence,
          length: sequence.sequence.length, features: [],
        }, undefined, false, { several: false });
        if (parseToken !== this.parseToken || lookup !== this.recordLookupGeneration) return;
        this.existingNote = existing;
      }
    }
    this.updateTopologyButtons();
    this.updatePreview();
  }

  /**
   * Render the preview card for the currently selected record.
   * Called whenever record selection or topology changes.
   */
  private updatePreview(): void {
    this.previewEl.empty();
    this.previewEl.removeClass("is-empty");

    const record = this.records[this.selectedRecordIndex];
    if (!record) return;

    const card = this.previewEl.createDiv({ cls: "molbio-import-card" });
    card.createDiv({
      cls: "molbio-import-card-title",
      text: record.name,
    });

    if (this.existingNote?.originChanged) card.createDiv({ text: "This note’s current sequence differs from the imported FASTA record." });

    if (record.description) {
      card.createDiv({
        cls: "molbio-import-card-desc",
        text: record.description,
      });
    }

    const meta = card.createDiv({ cls: "molbio-import-card-meta" });
    meta.setText(
      `${record.sequence.length.toLocaleString()} bp · ${this.previewTopology} · no features`,
    );

    const sequenceResult = canonicalizeWorkbenchSequence(record.sequence);

    // First 50 bases preview.
    const preview50 = sequenceResult.sequence.slice(0, 50);
    const hasMore = sequenceResult.sequence.length > 50;
    card.createDiv({
      cls: "molbio-import-card-seq",
      text: `5' ${preview50}${hasMore ? "…" : ""} 3'`,
    });

    if (this.records.length > 1) {
      card.createDiv({
        cls: "molbio-import-card-meta",
        text: `Record ${this.selectedRecordIndex + 1} of ${this.records.length}`,
      });
    }

    // Show parse errors (skipped records) as warnings in the partial-success case.
    const sequenceMessages = [
      ...(sequenceResult.invalidChars.length > 0
        ? [`Record "${record.name}" contains unsupported non-IUPAC characters: ${sequenceResult.invalidChars.join(", ")}.`]
        : []),
      ...(sequenceResult.warning ? [`Record "${record.name}": ${sequenceResult.warning}`] : []),
    ];
    const parserWarnings = this.parseWarnings.filter((w) => !w.includes("non-IUPAC"));
    const allWarnings = [...this.parseErrors, ...parserWarnings, ...sequenceMessages];
    if (allWarnings.length > 0) {
      const warn = card.createDiv({ cls: "molbio-import-warnings" });
      warn.setText(`⚠ ${allWarnings.length} warning${allWarnings.length === 1 ? "" : "s"}:`);
      const ul = warn.createEl("ul");
      for (const w of allWarnings.slice(0, 5)) {
        ul.createEl("li", { text: w });
      }
      if (allWarnings.length > 5) {
        ul.createEl("li", { text: `…and ${allWarnings.length - 5} more` });
      }
    }

    this.renderImportSummary(record, sequenceResult.invalidChars.length === 0 && sequenceResult.sequence.length > 0, allWarnings);
    this.updateCreateButtonState();
  }

  private renderImportSummary(
    record: FastaRecord | null,
    valid: boolean,
    warnings: string[] = [],
  ): void {
    if (!this.summaryEl) return;
    const rawName = (this.targetFilename || record?.name || "imported-fasta").trim();
    const { path: targetPath } = importNotePath(this.app, rawName, "imported-fasta");
    const targetExists = !this.existingNote && !!this.app.vault.getAbstractFileByPath(targetPath);
    const summary = buildImportFastaCreationSummary({
      recordName: record?.name ?? "",
      topology: this.previewTopology,
      targetPath,
      sequenceLength: record ? canonicalizeWorkbenchSequence(record.sequence).sequence.length : 0,
      recordCount: this.records.length,
      selectedRecordIndex: this.selectedRecordIndex,
      valid: valid && !targetExists,
      warnings,
      targetExists,
    });
    this.summaryEl.empty();
    const isReady = valid && !targetExists;
    this.summaryEl.toggleClass("is-ready", isReady);
    this.summaryEl.toggleClass("is-empty", !record);
    // Hidden until a record parses: the line above the file picker already
    // says to paste FASTA or choose a file.
    if (!record) return;
    this.summaryEl.createDiv({ cls: "molbio-import-summary-title", text: summary.title });
    const grid = this.summaryEl.createDiv({ cls: "molbio-import-summary-grid" });
    // Creates and Path already say what the import writes; Data shows only a problem.
    const items: Array<readonly [string, string]> = [
      ["Record", record.name],
      ["Selected", summary.selectedRecordLabel],
      this.existingNote ? ["Opens", this.existingNote.file.path] : ["Creates", `${summary.lengthLabel} ${this.topology} map`],
    ];
    if (!this.existingNote) items.push(["Path", summary.targetPath]);
    if (summary.dataState) items.push(["Data", summary.dataState]);
    for (const item of items) {
      const cell = grid.createDiv({
        cls: item[0] === "Path" || item[0] === "Opens"
          ? "molbio-import-summary-item molbio-import-summary-path"
          : "molbio-import-summary-item",
      });
      cell.createSpan({ cls: "molbio-import-summary-label", text: item[0] });
      cell.createSpan({
        cls: "molbio-import-summary-value",
        text: item[1],
        attr: { "data-full-text": item[1] },
      });
    }
    if (summary.warnings.length) {
      const warningBox = this.summaryEl.createDiv({ cls: "molbio-import-summary-warnings" });
      for (const warning of summary.warnings.slice(0, 4)) warningBox.createDiv({ text: warning });
    }
  }

  /** Populate and reveal the record-selector dropdown. */
  private showRecordSelector(): void {
    if (!this.recordDropdown || !this.recordSelectSetting) return;

    // Rebuild options.
    const select = this.recordDropdown.selectEl;
    select.empty();
    this.records.forEach((r, i) => {
      const opt = select.createEl("option", {
        text: `${i + 1}: ${r.name}${r.description ? " — " + r.description.slice(0, 40) : ""}`,
        attr: { value: String(i) },
      });
      if (i === this.selectedRecordIndex) opt.selected = true;
    });

    const container = this.recordSelectSetting.settingEl.closest<HTMLElement>(".molbio-import-record-selector");
    if (container) container.style.removeProperty("display");
  }

  /** Hide the record-selector dropdown. */
  private hideRecordSelector(): void {
    if (!this.recordSelectSetting?.settingEl) return;
    const container = this.recordSelectSetting.settingEl.closest<HTMLElement>(".molbio-import-record-selector");
    if (container) container.hide();
  }

  /** Update the filename input to match the currently selected record. */
  private updateFilenameFromRecord(): void {
    if (this.userEditedFilename) return; // respect manual edits
    const record = this.records[this.selectedRecordIndex];
    if (!record) return;
    const safe = this.fileOrigin ? fastaFileNoteName(record.name, this.fileOrigin.filename) : record.name.replace(/[\s/\\:*?"<>|]+/g, "_");
    this.targetFilename = safe;
    if (this.filenameInput) this.filenameInput.value = safe;
  }

  private updateCreateButtonState(): void {
    if (!this.createBtn) return;
    if (this.copyBtn) this.copyBtn.hidden = this.existingNote === null;
    if (this.filenameInput) this.filenameInput.readOnly = false;
    const setCollisionState = (hasCollision: boolean): void => {
      if (!this.createBtn) return;
      if (!this.createBtn.hasAttribute("aria-busy")) {
        this.createBtn.setText(this.existingNote ? "Open plasmid note" : hasCollision ? "Resolve & create" : "Create");
      }
      this.createBtn.toggleClass("is-collision-warning", hasCollision);
      if (hasCollision) {
        this.createBtn.setAttribute(
          "aria-description",
          "A note with this filename exists. Continue to choose a new name or cancel.",
        );
      }
    };
    const record = this.records[this.selectedRecordIndex];
    if (!record) {
      setCollisionState(false);
      setButtonDisabledReason(
        this.createBtn,
        true,
        "Choose a FASTA record before creating a note.",
        this.previewEl,
      );
      return;
    }
    const sequenceResult = canonicalizeWorkbenchSequence(record.sequence);
    if (sequenceResult.sequence.length === 0 || sequenceResult.invalidChars.length > 0) {
      setCollisionState(false);
      setButtonDisabledReason(
        this.createBtn,
        true,
        sequenceResult.sequence.length === 0
          ? "Choose a FASTA record with sequence before creating a note."
          : "Remove unsupported non-IUPAC characters before creating a note.",
        this.previewEl,
      );
    } else {
      const { path: targetPath } = importNotePath(this.app, (this.targetFilename || record.name).trim(), "imported-fasta");
      const hasCollision = !this.existingNote && !!this.app.vault.getAbstractFileByPath(targetPath);
      setButtonDisabledReason(this.createBtn, false, "", this.previewEl);
      setCollisionState(hasCollision);
    }
  }

  private showPreviewPlaceholder(message: string): void {
    if (!this.previewEl) return;
    this.previewEl.empty();
    this.previewEl.removeClass("is-empty");
    this.previewEl.createDiv({
      cls: "molbio-import-placeholder",
      text: message,
      attr: { role: "status", "aria-live": "polite" },
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Create handler
  // ──────────────────────────────────────────────────────────────────────────

  private async submit(forceCopy = false): Promise<void> {
    const button = this.createBtn;
    if (!button || button.disabled || button.hasAttribute("aria-busy")) return;
    await withBusyButton(button, this.existingNote ? "Opening…" : "Creating…", async () => {
      await this.handleCreate(forceCopy);
    });
    if (this.createBtn === button && !button.disabled) this.updateCreateButtonState();
  }

  private async handleCreate(forceCopy = false): Promise<TFile | null> {
    const record = this.records[this.selectedRecordIndex];
    if (!record) {
      notify.warn("Paste or choose a FASTA file first.");
      return null;
    }

    const parseToken = this.parseToken;
    const selection = this.recordLookupGeneration;
    const session = this.captureModalSession();
    const isSelected = () => parseToken === this.parseToken && selection === this.recordLookupGeneration
      && this.isModalSessionCurrent(session);
    const topology = this.topology;
    const origin = this.fileOrigin && fastaRecordOrigin(this.fileOrigin, this.selectedRecordIndex, this.records);
    const checkSourcePrivacy = this.checkSourcePrivacy;
    const sourceLabel = origin ? sequenceFileSourceLabel(origin) : this.sourceLabel;
    const sourceText = this.rawContent;
    const opening = !forceCopy && this.existingNote !== null;
    const raw = (this.targetFilename || record.name).trim();
    const manualName = this.userEditedFilename;
    const preserveDisplayName = !manualName && fastaMolbioDisplayName(record.header) !== undefined;
    const importName = !preserveDisplayName && (manualName || origin) ? raw.slice(raw.lastIndexOf("/") + 1) || record.name : record.name;
    const { safe, folder, path: requestedTarget } = importNotePath(this.app, raw, "imported-fasta");
    if (!safe) {
      notify.warn("Filename required.");
      return null;
    }
    let canonicalized: ReturnType<typeof canonicalizeWorkbenchPlasmidSequence>;
    try {
      canonicalized = canonicalizeWorkbenchPlasmidSequence(
        fastaRecordToPlasmid({ ...record, name: importName }, topology),
        `Record "${record.name}"`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      notify.warn(`Cannot import "${record.name || "(unnamed)"}": ${message}`);
      return null;
    }
    if (canonicalized.errors.length > 0) {
      notify.warn(`Cannot import "${record.name}": ${canonicalized.errors.join(" ")}`);
      return null;
    }

    const plasmid = canonicalized.plasmid;
    let committedPlasmid = plasmid;
    try {
      const result = await withSequenceFileWrite(this.app, origin, async () => {
        if (!isSelected()) return {};
        const tie = { several: false, unreadable: false };
        let existing = origin && !forceCopy ? (await findSequenceFileNote(this.app, origin, plasmid, undefined, false, tie))?.file : null;
        // An activity entry may finish while the newly imported note is read. Retry once on an unstable snapshot.
        if (tie.unreadable && origin && !forceCopy) {
          tie.unreadable = false;
          existing = (await findSequenceFileNote(this.app, origin, plasmid, undefined, false, tie))?.file;
        }
        if (tie.unreadable) throw new Error("Could not check all existing notes. Try again before opening a matching note.");
        if (!isSelected()) return {};
        if (existing && origin) {
          await assertSequenceFileCurrent(this.app, origin, sourceText);
          return { existing };
        }
        if (opening) throw new Error("The plasmid note is no longer available. Choose the sequence file again.");
        await ensureGeneratedOutputFolder(this.app, folder);
        if (!isSelected()) return {};
        const target = await writeVaultTextWithCollisionPromptBuilt(this.app, requestedTarget, async (resolvedPath) => {
          if (!isSelected()) throw new Error();
          const isPrivate = checkSourcePrivacy ? await checkSourcePrivacy() : false;
          if (origin) await assertSequenceFileCurrent(this.app, origin, sourceText);
          if (!isSelected()) throw new Error();
          if (origin && !manualName && !preserveDisplayName) {
            committedPlasmid = { ...plasmid, name: resolvedPath.split("/").at(-1)!.replace(/\.md$/i, "") };
          }
          return buildWorkbenchPlasmidNote(committedPlasmid, {
            source: sourceLabel,
            sourceNoteName: origin?.path,
            mode: "imported",
            sequenceWarnings: canonicalized.warnings,
            // Keep the original record name findable after a Save as edit.
            extraFrontmatter: { ...plasmidAliasFrontmatter(this.app, resolvedPath, record.name), ...sequenceFileNoteFrontmatter(origin, isPrivate) },
          });
        }, undefined, { createOnly: true });
        return { target };
      });
      if (result.existing) return isSelected() ? await this.openImportedNote(result.existing) : null;
      const target = result.target ?? null;
      if (target === null) return null;
      const created = this.app.vault.getAbstractFileByPath(target);
      if (!(created instanceof TFile)) {
        throw new Error(`Imported note is not available at ${target}.`);
      }
      notify.ok(`Imported "${record.name}" → ${target}`);
      const warningSummary = formatSequenceImportWarnings(canonicalized.warnings);
      if (warningSummary) {
        notify.warn(warningSummary);
      }

      // Seed the new note's activity log.
      const seqText = ` with ${plasmid.sequence!.length.toLocaleString()} bp sequence`;
      await logActivity(
        this.app,
        created,
        "import-fasta",
        `${record.name} — ${plasmid.length.toLocaleString()} bp, ${topology}${seqText}`,
        "user",
        {
          operationId: "import-fasta",
          outputNotePath: target,
          resultStatus: "succeeded",
        },
      );

      // Sync Dataview metadata if available.
      try {
        await syncPlasmidMetadata(this.app, created, committedPlasmid);
      } catch {
        // Non-fatal: Dataview sync failure should not block the import.
      }

      return isSelected() ? await this.openImportedNote(created) : created;
    } catch (err) {
      if (isSelected()) notify.error("Create note", err);
      return null;
    }
  }

  private async openImportedNote(file: TFile): Promise<TFile> {
    this.closeNow();
    const navigation = await attemptPostCommitNavigation(() =>
      this.onImported
        ? this.onImported(file)
        : openMolecularWorkbenchFile(this.app, file, "sequence"),
    );
    if (!navigation.ok) {
      console.warn(`MolBio: imported ${file.path} but could not open Molecular Workbench`, navigation.error);
      notify.warn(`Imported ${file.basename}.md, but Molecular Workbench could not be opened automatically`);
    }
    return file;
  }
}
