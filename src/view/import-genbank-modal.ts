import { GENBANK_IMPORT_EXTENSIONS } from "./sequence-file-formats";
import { prepareImportedPlasmidIdentity, withImportedPlasmidWrite } from "../vault-utils";
import type { GenBankArchive } from "../plasmid/genbank-archive";
/**
 * import-genbank-modal.ts — Modal that turns a GenBank flat-file into a
 * plasmid note in the active vault.
 *
 * Accepts a file from disk or the vault, or pasted GenBank text.
 *
 * After content lands in the modal, we parse it live and show a preview:
 * plasmid name, length, topology, feature count, sequence length. The user
 * can edit the target filename before hitting
 * "Create note". On save we create a workbench note and open its canonical
 * Workbench Sequence facet.
 */

import { App, Setting, TFile } from "obsidian";
import { notify } from "../util/notify";
import { parseGenBank } from "../plasmid/genbank";
import type { Plasmid } from "../plasmid/types";
import { logActivity } from "./activity-log";
import type { ParserWorkerClient } from "../parser-worker-client";
import {
  buildWorkbenchPlasmidNote,
  formatSequenceImportWarnings,
} from "../plasmid/workbench-note";
import { setButtonDisabledReason, renderFilePickerTrigger } from "./ui-utils";
import { showDisabledReason } from "./disabled-reason-line";
import { syncPlasmidMetadata } from "./dataview-sync";
import { withBusyButton, writeVaultTextWithCollisionPromptBuilt } from "./modal-utils";
import { plasmidAliasFrontmatter } from "./plasmid-note-aliases";
import { MolBioModal } from "./molbio-modal";
import {
  attemptPostCommitNavigation,
  openMolecularWorkbenchFile,
} from "./molecular-workbench-navigation";
import { readDiskGenBank, readVaultGenBank } from "./genbank-file";
import { genBankImportAliases, genBankImportDisclosures, genBankImportFeatureCount, genBankImportName, genBankImportWarningLines, prepareGenBankImport } from "./genbank-import";
import { importFileSizeError } from "./import-file-size";
import { anchorModalTop } from "./modal-layout-stability";
import { importNotePath, ensureGeneratedOutputFolder, sanitizeVaultSegment } from "../vault-names";

import { VaultSequenceFilePicker } from "./sequence-vault-file-picker";
import {
  assertSequenceFileCurrent, captureVaultSequencePrivacy, findSequenceFileNote, genBankFileNoteName,
  sequenceFileNoteFrontmatter, sequenceFileSourceLabel, withSequenceFileWrite, type SequenceFileLookupTie, type SequenceFileOrigin,
} from "./sequence-file-note";

export interface ImportGenBankOptions {
  app: App;
  fromEntry?: boolean;
  /** Called after a successful import with the newly created TFile. */
  onImported?: (file: TFile) => void | Promise<void>;
  /** Optional worker client for off-main-thread parsing. */
  parserClient?: ParserWorkerClient;
}

export class ImportGenBankModal extends MolBioModal {
  private readonly onImported?: (file: TFile) => void | Promise<void>;
  private readonly fromEntry: boolean;
  private readonly parserClient?: ParserWorkerClient;

  private rawContent = "";
  private parsed: Plasmid | null = null;
  private constructName = "";
  private parseWarnings: string[] = [];
  private archive?: GenBankArchive;
  private disclosures: string[] = [];
  private sequenceWarnings: string[] = [];
  private sequenceErrors: string[] = [];
  private targetFilename = "";
  private userEditedFilename = false;
  private fileOrigin?: SequenceFileOrigin;
  private checkSourcePrivacy?: () => Promise<boolean>;
  private existingNote: TFile | null = null;
  /** Notes the lookup read for this dialog: the review and the save do not read one twice. */
  private readonly lookupSources: NonNullable<SequenceFileLookupTie["sources"]> = new Map();
  private sourceLabel = "GenBank import";
  private parseToken = 0;

  // UI refs
  private previewEl!: HTMLElement;
  private summaryEl!: HTMLElement;
  private filenameInput: HTMLInputElement | null = null;
  private createBtn: HTMLButtonElement | null = null;
  private copyBtn: HTMLButtonElement | null = null;

  constructor(opts: ImportGenBankOptions) {
    super(opts.app, { title: "Import GenBank" });
    this.onImported = opts.onImported;
    this.fromEntry = opts.fromEntry === true;
    this.parserClient = opts.parserClient;
  }

  open(): void {
    super.open();
    // Obsidian focuses its first control after onOpen; finish on the paste field.
    this.contentEl.querySelector<HTMLTextAreaElement>("textarea")?.focus({ preventScroll: true });
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-import-genbank-modal");
    if (this.fromEntry) contentEl.createEl("p", { cls: "molbio-modal-hint", text: "The new note will be linked to this entry." });

    contentEl.createEl("p", { cls: "molbio-modal-hint", text: "Paste GenBank or choose a file." });

    // ── File picker ──────────────────────────────────────────────────────
    const fileRow = contentEl.createDiv({ cls: "molbio-import-file-row" });
    const fileInput = fileRow.createEl("input", {
      attr: { type: "file", name: "genbank-file", accept: GENBANK_IMPORT_EXTENSIONS.map(ext => "." + ext).join(","), "aria-label": "Choose GenBank file" },
    });
    // The native "Choose File | No file chosen" control is unstyled
    // browser chrome. Keep the input for its file-picking behavior; render
    // a plugin-family trigger button + filename readout beside it instead.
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
      new VaultSequenceFilePicker(this.app, "GenBank", (file) => {
        if (!textarea.isConnected) return;
        fileInput.value = "";
        filenameEl.setText(file.name);
        void this.loadFile(file, textarea);
      }).open();
    });

    // ── Paste textarea ────────────────────────────────────────────────────
    const pasteLabel = contentEl.createEl("label");
    pasteLabel.createSpan({ cls: "molbio-sr-only", text: "Paste GenBank content" });
    const textarea = pasteLabel.createEl("textarea", {
      cls: "molbio-import-textarea",
      attr: {
        name: "genbank-content",
        autocomplete: "off",
        placeholder:
          "LOCUS       plasmid-name             5369 bp    DNA     circular …\nFEATURES            Location/Qualifiers\n     source          1..5369\n     …\nORIGIN\n        1 atcgatcg …\n//",
        rows: "10",
        wrap: "off",
        spellcheck: "false",
        autocorrect: "off",
        autocapitalize: "off",
      },
    });
    textarea.addEventListener("input", () => {
      fileInput.value = "";
      filenameEl.setText("No file chosen");
      this.fileOrigin = undefined;
      this.sourceLabel = "Pasted GenBank";
      this.rawContent = textarea.value;
      void this.reparse();
    });

    // ── Preview pane ──────────────────────────────────────────────────────
    this.previewEl = contentEl.createDiv({ cls: "molbio-import-preview" });
    this.previewEl.addClass("is-empty");

    // ── Summary ──────────────────────────────────────────────────────────
    // Hidden until a record parses; Create note opens the Workbench, which
    // carries the follow-up actions (add a feature, annotate, export).
    this.summaryEl = contentEl.createDiv({
      cls: "molbio-import-summary",
      attr: { "aria-live": "polite" },
    });
    this.renderImportSummary();

    // Keep the filename and actions together below the scrolling preview.
    const footer = contentEl.createDiv({ cls: "molbio-sequence-import-footer" });
    new Setting(footer)
      .setName("Save as")
      .addText((text) => {
	        text.setPlaceholder("plasmid-name");
	        text.inputEl.setAttribute("aria-label", "Imported GenBank note filename");
	        text.inputEl.setAttribute("name", "genbank-note-filename");
	        text.inputEl.setAttribute("autocomplete", "off");
        text.onChange((v) => {
          this.targetFilename = v;
          this.userEditedFilename = v.trim().length > 0;
          this.renderImportSummary();
        });
        this.filenameInput = text.inputEl;
      });

    // ── Save / cancel ─────────────────────────────────────────────────────
    const actionSetting = new Setting(footer)
      .addButton((btn) =>
        btn.setButtonText("Cancel").onClick(() => this.close()),
      )
      .addButton((btn) => {
        this.copyBtn = btn.setButtonText("New copy").onClick(() => {
          if (!this.createBtn || this.createBtn.disabled) return;
          void withBusyButton(this.createBtn, "Creating…", async () => { await this.handleCreate(true); });
        }).buttonEl;
        this.copyBtn.hidden = true;
      })
      .addButton((btn) => {
        this.createBtn = btn
          .setButtonText("Create")
          .setCta()
          .onClick(() => {
            if (this.createBtn?.disabled) return;
            void withBusyButton(this.createBtn!, this.existingNote ? "Opening…" : "Creating…", async () => {
              await this.handleCreate();
            });
          }).buttonEl;
        setButtonDisabledReason(
          this.createBtn,
          true,
          "Paste GenBank content or choose a GenBank file before creating a note.",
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
      if (this.createBtn?.disabled) return false;
      void withBusyButton(this.createBtn!, this.existingNote ? "Opening…" : "Creating…", async () => {
        await this.handleCreate();
      });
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
    this.parsed = null;
    this.existingNote = null;
    this.archive = undefined;
    this.disclosures = [];
    this.parseWarnings = [];
    this.sequenceWarnings = [];
    this.sequenceErrors = [];
    this.targetFilename = "";
    this.userEditedFilename = false;
    this.fileOrigin = undefined;
    this.checkSourcePrivacy = undefined;
    this.sourceLabel = "GenBank import";
    this.filenameInput = null;
    this.createBtn = null;
    this.modalEl?.querySelector?.(":scope > .molbio-sequence-import-footer")?.remove();
    this.contentEl.empty();
    super.onClose();
  }

  private async loadFile(file: File | TFile, textarea: HTMLTextAreaElement): Promise<void> {
    const readToken = ++this.parseToken;
    this.fileOrigin = { filename: file.name, path: file instanceof TFile ? file.path : undefined };
    this.rawContent = "";
    this.parsed = null;
    this.existingNote = null;
    this.archive = undefined;
    this.disclosures = [];
    this.parseWarnings = [];
    this.sequenceWarnings = [];
    this.sequenceErrors = [];
    this.previewEl.empty();
    this.previewEl.removeClass("is-empty");
    this.renderImportSummary();

    const size = file instanceof TFile ? file.stat.size : file.size;
    const sizeError = importFileSizeError(file.name, size, "genbank");
    if (sizeError) {
      this.sequenceErrors = [sizeError];
      this.previewEl.createDiv({ cls: "molbio-import-error", text: sizeError });
      setButtonDisabledReason(this.createBtn, true, sizeError, this.previewEl);
      notify.warn(sizeError);
      return;
    }

    this.previewEl.createDiv({
      cls: "molbio-import-placeholder",
      text: `Reading ${file.name}…`,
      attr: { role: "status", "aria-live": "polite" },
    });
    setButtonDisabledReason(this.createBtn, true, "Wait for the selected GenBank file to finish loading.", this.previewEl);
    let text: string;
    try {
      text = file instanceof TFile ? await readVaultGenBank(this.app.vault, file) : await readDiskGenBank(file);
    } catch (err) {
      if (readToken !== this.parseToken) return;
      const message = err instanceof Error ? err.message : String(err);
      this.previewEl.empty();
      this.previewEl.createDiv({ cls: "molbio-import-error", text: message });
      setButtonDisabledReason(this.createBtn, true, "Choose another file or paste GenBank content.", this.previewEl);
      notify.error(`Read ${file.name}`, message);
      return;
    }
    if (readToken !== this.parseToken) return;
    this.checkSourcePrivacy = captureVaultSequencePrivacy(this.app, file, text);
    this.rawContent = text;
    textarea.value = text;
    await this.reparse();
  }

  /**
   * Re-parse the current raw content and update the preview pane. Sets
   * `this.parsed` for the create handler. Disables/enables the Create
   * button based on parse success.
   */
  private async reparse(): Promise<void> {
    const parseToken = ++this.parseToken;
    this.previewEl.empty();
    // The dialog's one status line, there from the start and empty until a parse begins: screen readers announce each
    // change to it, so they hear both that the parse began and why it failed.
    this.announce("");
    // Fail closed while the worker is in flight. A rejected or timed-out
    // parse must never leave the previous successfully parsed plasmid
    // available to the Create handler.
    this.parsed = null;
    this.existingNote = null;
    this.archive = undefined;
    this.disclosures = [];
    this.parseWarnings = [];
    this.sequenceWarnings = [];
    this.sequenceErrors = [];
    this.renderImportSummary();
    setButtonDisabledReason(
      this.createBtn,
      true,
      "Wait for the GenBank parser to finish before creating a note.",
      this.previewEl,
    );
    if (!this.rawContent.trim()) {
      this.previewEl.addClass("is-empty");
      this.parsed = null;
      this.archive = undefined;
      this.parseWarnings = [];
      this.sequenceWarnings = [];
      this.sequenceErrors = [];
      setButtonDisabledReason(
        this.createBtn,
        true,
        "Paste GenBank content or choose a GenBank file before creating a note.",
        this.previewEl,
      );
      this.renderImportSummary();
      return;
    }

    // A large record takes a moment: say so until the parser answers.
    this.previewEl.removeClass("is-empty");
    const parsing = this.previewEl.createDiv({
      cls: "molbio-import-placeholder",
      text: "Parsing GenBank…",
    });
    this.announce(parsing.textContent);
    // The record is parsed here, once the Parsing line has painted, when no background parser is on or when the
    // background parse fails or times out. Only up to a million characters, which parse here in well under a fifth of
    // a second; a larger record shows an error instead of stalling the window.
    const parseInPlace = async (err = new Error("Over 1,000,000 characters; turn on Use worker for file parsing")) => {
      if (this.rawContent.length > 1e6) throw err;
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (parseToken !== this.parseToken || !this.previewEl.isConnected) throw err;
      return parseGenBank(this.rawContent);
    };
    let res: ReturnType<typeof parseGenBank>;
    try {
      res = await (this.parserClient?.parse("genbank", this.rawContent).catch(parseInPlace) ?? parseInPlace());
    } catch (err) {
      if (parseToken !== this.parseToken || !this.previewEl.isConnected) return;
      this.previewEl.removeClass("is-empty");
      const message = err instanceof Error ? err.message : String(err);
      const text = `GenBank parser failed: ${message}`;
      this.announce(text);
      this.previewEl.createDiv({ cls: "molbio-import-error", text });
      setButtonDisabledReason(
        this.createBtn,
        true,
        "Retry the GenBank parse before creating a note.",
        this.previewEl,
      );
      this.renderImportSummary();
      return;
    } finally {
      parsing.remove();
    }
    if (parseToken !== this.parseToken || !this.previewEl.isConnected) return;
    this.announce("");
    this.previewEl.removeClass("is-empty");
    if (!res.ok || !res.plasmid) {
      this.parsed = null;
      this.archive = undefined;
      this.parseWarnings = res.warnings;
      this.sequenceWarnings = [];
      this.sequenceErrors = [];
      // GenBank parse errors now include a gcc-style "Line N, column M:"
      // pointer with a caret on the offending source line. Each error is its
      // own multi-line block separated by a blank line. The
      // `pre-wrap` class makes the newlines render visually so
      // the caret lines up with the source — without it the message would
      // collapse onto a single line and the pointer would be useless.
      const errorEl = this.previewEl.createDiv({
        cls: "molbio-import-error molbio-pre-wrap",
      });
      errorEl.setText(`Parse error: ${res.errors.join("\n\n")}`);
      this.announce(errorEl.textContent);
      setButtonDisabledReason(
        this.createBtn,
        true,
        "Fix the GenBank parse error before creating a note.",
        this.previewEl,
      );
      this.renderImportSummary();
      return;
    }

    const canonicalized = prepareGenBankImport(res.plasmid, res.warnings);
    this.parsed = canonicalized.plasmid;
    this.constructName = genBankImportName(this.rawContent, this.parsed);
    this.archive = res.archive;
    this.disclosures = genBankImportDisclosures(this.parsed, this.rawContent, canonicalized.importWarnings, this.archive);
    this.parseWarnings = canonicalized.importWarnings;
    this.sequenceWarnings = canonicalized.warnings;
    this.sequenceErrors = canonicalized.errors;

    if (!this.userEditedFilename) {
      const safe = this.fileOrigin
        ? genBankFileNoteName(this.rawContent, res.plasmid, this.fileOrigin.filename)
        : sanitizeVaultSegment(this.constructName, "imported-genbank");
      this.targetFilename = safe;
      if (this.filenameInput) this.filenameInput.value = safe;
    }

    const allWarnings = [...genBankImportWarningLines(this.parseWarnings, this.archive), ...this.sequenceWarnings, ...this.sequenceErrors];
    this.previewEl.toggleClass("is-empty", allWarnings.length === 0);
    if (allWarnings.length > 0) {
      const card = this.previewEl.createDiv({ cls: "molbio-import-card" });
      const warn = card.createDiv({ cls: "molbio-import-warnings" });
      warn.setText(`⚠ ${allWarnings.length} warning${allWarnings.length === 1 ? "" : "s"}:`);
      const ul = warn.createEl("ul");
      for (const w of allWarnings) {
        ul.createEl("li", { text: w });
      }
    }

    if (this.fileOrigin && this.sequenceErrors.length === 0) {
      setButtonDisabledReason(this.createBtn, true, "Checking for an existing plasmid note.", this.previewEl);
      const existing = await findSequenceFileNote(this.app, this.fileOrigin, canonicalized.plasmid, res.archive, true, { several: false, sources: this.lookupSources });
      if (parseToken !== this.parseToken || !this.previewEl.isConnected) return;
      this.existingNote = existing?.file ?? null;
    }
    if (this.sequenceErrors.length > 0) {
      setButtonDisabledReason(
        this.createBtn,
        true,
        "Fix unsupported GenBank sequence characters before creating a note.",
        this.previewEl,
      );
    } else {
      setButtonDisabledReason(this.createBtn, false, "", this.previewEl);
    }
    this.renderImportSummary();
  }

  /**
   * Render what Create note will write. Empty and hidden until a record
   * parses; the textarea placeholder already says what to paste.
   */
  private renderImportSummary(): void {
    if (!this.summaryEl) return;
    this.summaryEl.empty();
    if (this.copyBtn) this.copyBtn.hidden = this.existingNote === null;
    if (this.filenameInput) this.filenameInput.readOnly = false;
    if (this.createBtn && !this.createBtn.hasAttribute("aria-busy")) {
      this.createBtn.setText(this.existingNote ? "Open plasmid note" : "Create");
    }

    const parsed = this.parsed;
    const rawName = (this.targetFilename || parsed?.name || "imported-genbank").trim();
    const { safe, folder, path: targetPath } = importNotePath(this.app, rawName, "imported-genbank");
    const targetExists = !this.existingNote && !!this.app.vault.getAbstractFileByPath(targetPath);
    let suggestedName = safe;
    if (targetExists) {
      for (let suffix = 2; suffix < 10_000; suffix++) {
        const ending = ` ${suffix}`;
        const candidate = `${safe.slice(0, 64 - ending.length).trimEnd()}${ending}`;
        if (!this.app.vault.getAbstractFileByPath(`${folder ? `${folder}/` : ""}${candidate}.md`)) {
          suggestedName = candidate;
          break;
        }
      }
    }
    const hasSequenceError = this.sequenceErrors.length > 0;
    const isReady = !!parsed && !hasSequenceError && !targetExists;

    this.summaryEl.toggleClass("is-ready", isReady);
    this.summaryEl.toggleClass("is-empty", !parsed);
    if (!parsed) return;

    this.summaryEl.createDiv({
      cls: "molbio-import-summary-title", text: this.constructName, attr: { role: "heading", "aria-level": "3" },
    });

    for (const line of this.disclosures) this.summaryEl.createEl("p", { text: line });
    const grid = this.summaryEl.createDiv({ cls: "molbio-import-summary-grid" });
    const lengthLabel = `${parsed.length.toLocaleString()} bp`;
    const visibleFeatures = genBankImportFeatureCount(parsed);
    const featureLabel = `${visibleFeatures} feature${visibleFeatures === 1 ? "" : "s"}`;
    // Creates says what the import writes; Data shows only a problem.
    const dataState = targetExists
      ? `Name already exists. Try “${suggestedName}”.`
      : hasSequenceError
        ? "Fix unsupported GenBank sequence characters before importing."
        : null;
    const items: Array<readonly [string, string]> = [
      ["Topology", parsed.topology],
      this.existingNote ? ["Opens", this.existingNote.path] : ["Creates", `${lengthLabel} · ${featureLabel}`],
    ];
    const locus = parsed.genbank?.locus ?? parsed.name;
    if (locus !== this.constructName) items.unshift(["Locus", locus]);
    // Show the destination only when the file name differs from the name typed.
    if (!this.existingNote && safe !== rawName) items.push(["Path", targetPath]);
    if (dataState) items.push(["Data", dataState]);
    for (const item of items) {
      const cell = grid.createDiv({ cls: "molbio-import-summary-item" });
      cell.createSpan({ cls: "molbio-import-summary-label", text: item[0] });
      cell.createSpan({
        cls: "molbio-import-summary-value",
        text: item[1],
        attr: { "data-full-text": item[1] },
      });
    }

    if (targetExists) {
      const suggestion = this.summaryEl.createEl("button", {
        cls: "molbio-import-name-suggestion",
        text: `Use “${suggestedName}”`,
        attr: { type: "button" },
      });
      suggestion.addEventListener("click", () => {
        this.targetFilename = folder ? `${folder}/${suggestedName}` : suggestedName;
        this.userEditedFilename = true;
        if (this.filenameInput) this.filenameInput.value = this.targetFilename;
        this.renderImportSummary();
      });
    }
    if (this.createBtn) {
      setButtonDisabledReason(
        this.createBtn,
        !isReady,
        targetExists ? `A note at ${targetPath} already exists.` : hasSequenceError ? "Fix unsupported GenBank sequence characters before creating a note." : "Paste GenBank content or choose a GenBank file before creating a note.",
        this.previewEl,
      );
    }
  }

  private async handleCreate(forceCopy = false): Promise<TFile | null> {
    if (!this.parsed) {
      notify.warn("Paste or choose a GenBank file first.");
      return null;
    }
    if (this.sequenceErrors.length > 0) {
      notify.error("Import GenBank sequence", this.sequenceErrors.join(" "));
      return null;
    }
    // Snapshot every mutable input before the collision dialog yields. File
    // selection and parsing remain interactive while that dialog is open.
    const parsed = this.parsed;
    const origin = this.fileOrigin;
    const checkSourcePrivacy = this.checkSourcePrivacy;
    const opening = !forceCopy && this.existingNote !== null;
    const sourceLabel = origin ? sequenceFileSourceLabel(origin) : this.sourceLabel;
    const sourceText = this.rawContent;
    const sequenceWarnings = [...this.sequenceWarnings];
    const importWarnings = [...this.parseWarnings];
    const archive = this.archive;
    const raw = (this.targetFilename || parsed.name).trim();
    const importName = this.constructName;
    const { safe, folder, path: requestedTarget } = importNotePath(this.app, raw, "imported-genbank");
    if (!safe) {
      notify.warn("Filename required.");
      return null;
    }

    try {
      let committedPlasmid: Plasmid | null = null;
      let identityNotice = "";
      const tie: SequenceFileLookupTie = { several: false, sources: this.lookupSources };
      const result = await withSequenceFileWrite(this.app, origin, async () => {
        let existing = origin && !forceCopy ? (await findSequenceFileNote(this.app, origin, parsed, archive, true, tie))?.file : null;
        if (tie.unreadable && origin && !forceCopy) {
          tie.unreadable = false;
          existing = (await findSequenceFileNote(this.app, origin, parsed, archive, true, tie))?.file;
        }
        if (tie.unreadable) throw new Error("Could not check all existing notes. Try again before opening a matching note.");
        if (existing && origin) {
          await assertSequenceFileCurrent(this.app, origin, sourceText);
          return { existing };
        }
        if (opening) throw new Error("The plasmid note is no longer available. Choose the sequence file again.");
        await ensureGeneratedOutputFolder(this.app, folder);
        const target = await withImportedPlasmidWrite(this.app, parsed, async () => {
          return await writeVaultTextWithCollisionPromptBuilt(this.app, requestedTarget, async (resolvedPath) => {
            const imported = await prepareImportedPlasmidIdentity(this.app, parsed, resolvedPath);
            const isPrivate = checkSourcePrivacy ? await checkSourcePrivacy() : false;
            if (origin) await assertSequenceFileCurrent(this.app, origin, sourceText);
            identityNotice = imported.notice ?? "";
            committedPlasmid = { ...imported.plasmid, name: importName };
            return buildWorkbenchPlasmidNote(committedPlasmid, {
              source: sourceLabel,
              sourceNoteName: origin?.path,
              mode: "imported",
              sequenceWarnings,
              importWarnings,
              archive,
              extraFrontmatter: {
                ...plasmidAliasFrontmatter(this.app, resolvedPath, genBankImportAliases(parsed, importName)), ...imported.extraFrontmatter,
                ...sequenceFileNoteFrontmatter(origin, isPrivate),
              },
            });
          }, undefined, { createOnly: true });
        });
        return { target };
      });
      if (result.existing) return await this.openImportedNote(result.existing);
      if (!result.target) return null;
      const target = result.target;
      const created = this.app.vault.getAbstractFileByPath(target);
      if (!(created instanceof TFile)) {
        throw new Error(`Imported note is not available at ${target}.`);
      }
      notify.ok(`Imported "${created.basename}" → ${target}${identityNotice ? `. ${identityNotice}` : ""}${tie.several ? ". More than one existing note matches this GenBank record, so a new copy was created." : ""}`);
      const warningSummary = formatSequenceImportWarnings(sequenceWarnings);
      if (warningSummary) {
        notify.warn(warningSummary);
      }

      // Seed the new note's activity log with an import entry. Use the
      // parsed plasmid fields rather than re-reading the file so this
      // works even before the metadata cache catches up.
      const featureCount = genBankImportFeatureCount(parsed);
      const seqText = parsed.sequence ? "" : " (no sequence)";
      await logActivity(
        this.app,
        created,
        "import-genbank",
        `${created.basename} — ${parsed.length.toLocaleString()} bp, ${featureCount} feature${featureCount === 1 ? "" : "s"}${seqText}`,
        "user",
        {
          operationId: "import-genbank",
          outputNotePath: target,
          resultStatus: "succeeded",
        },
      );
      try {
        await syncPlasmidMetadata(this.app, created, committedPlasmid ?? parsed);
      } catch {
        // Non-fatal: keep the imported note even if metadata sync cannot run.
      }

      return await this.openImportedNote(created);
    } catch (err) {
      notify.error("Create note", err);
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
