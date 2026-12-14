import { App, Setting, TFile } from "obsidian";
import { dropPinsForRewrite } from "./translation-pin-sync";
import { formatError, notify } from "../util/notify";
import { parseFasta } from "../plasmid/fasta";
import { parseGenBank } from "../plasmid/genbank";
import { parseSnapGeneDna } from "../plasmid/snapgene";
import { buildPlasmidBlockForNote, canonicalizeWorkbenchSequence } from "../plasmid/workbench-note";
import type { Plasmid, Topology } from "../plasmid/types";
import {
  insertPlasmidBlock,
  plasmidNoteNeedsSequence,
  plasmidNoteSetupName,
  plasmidNoteSetupTopology,
} from "../plasmid-note-setup";
import { extractFirstPlasmidBlock } from "../vault-utils";
import { plasmidBlockRanges } from "../plasmid/feature-yaml";
import { parsePlasmidBlock } from "../plasmid/parse";
import {
  applyPlasmidTransformToSource,
  featureChangesForPlasmidTransform,
} from "../plasmid/sequence-edit-source";
import { logActivity } from "./activity-log";
import { renderFilePickerTrigger, setButtonDisabledReason } from "./ui-utils";
import { MolBioModal } from "./molbio-modal";
import { dispatchCommand } from "./modal-footer-actions";
import { withBusyButton } from "./modal-utils";
import { importFileSizeError } from "./import-file-size";
import { readVaultGenBank } from "./genbank-file";
import { genBankImportFeatureCount } from "./genbank-import";
import { VaultSequenceFilePicker, type VaultSequenceFileFormat } from "./sequence-vault-file-picker";
import { AtomicVaultTextConflictError, atomicProcessVaultText } from "../util/source-frontmatter";
import { openEditorDiffers } from "./workbench-sequence-edit-guard";
import { computeVaultRevision, type VaultRevision } from "../vault-revision";

/** "length" is offered only when the note has no map yet: a map of a known length, bases later. */
type SequenceRecoverySource = "dna" | "fasta" | "genbank" | "snapgene" | "length";
const VAULT_PICK_FORMAT: Partial<Record<SequenceRecoverySource, VaultSequenceFileFormat>> = {
  fasta: "FASTA",
  genbank: "GenBank",
  snapgene: "SnapGene",
};
let sequenceRecoveryConfirmId = 0;
const NOTE_CHANGED = "The note changed while this dialog was open. Close Add sequence, review the note, then reopen Add sequence.";
const NOTE_UNSAVED = "The note has an edit that is not saved yet. Close Add sequence and reopen it after the edit is saved.";

interface ResolvedRecoverySequence {
  sequence: string;
  sourceLabel: string;
  recordName: string;
  warnings: string[];
  /** Starting topology for the new map when reading a GenBank record. */
  topology?: Topology;
  /** Record and sequence warnings relevant when adding only bases. */
  baseWarnings?: string[];
  sourceFeatureCount?: number;
  /** Length only: the map's length when there are no bases. */
  length?: number;
}

export interface SequenceRecoveryTarget {
  path: string;
  revision: VaultRevision;
  /** Opening line of the rendered map, or null for a note with no map yet. */
  openLine: number | null;
}

export interface SequenceRecoveryModalOptions {
  app: App;
  file: TFile;
  /** Source revision and position captured by the surface that opened the dialog. */
  target?: SequenceRecoveryTarget;
  onApplied?: () => void;
  /** Called only when the dialog closes without successfully applying bases. */
  onDismissed?: () => void;
}

export class SequenceRecoveryModal extends MolBioModal {
  private readonly file: TFile;
  private readonly target?: SequenceRecoveryTarget;
  private readonly onApplied?: () => void;
  private readonly onDismissed?: () => void;
  private applied = false;
  private closeOutcomeNotified = false;
  private applyCommitInFlight = false;
  private closedWhileApplyCommit = false;

  private sourceMode: SequenceRecoverySource = "dna";
  private rawText = "";
  private rawBuffer: ArrayBuffer | null = null;
  private sourceFilename = "";
  private currentLength = 0;
  private currentName = "";
  private currentFeatures: Array<{ name: string; start: number; end: number }> = [];
  private resolved: ResolvedRecoverySequence | null = null;
  private resolutionError = "";
  /** True when the note says it is a plasmid but has no map: Apply adds one. */
  private setupMode = false;
  private noteTopology: Topology = "circular";
  private chosenTopology?: Topology;
  private get setupTopology(): Topology {
    return this.chosenTopology ?? this.resolved?.topology ?? this.noteTopology;
  }
  private topologyButtons: HTMLButtonElement[] = [];
  private lengthRow: HTMLElement | null = null;
  private lengthInput: HTMLInputElement | null = null;
  /** The paste area's height: Length only keeps it, so the dialog does not change size. */
  private sourceBlockHeight = 0;
  /** The note as it was when the dialog opened: Apply refuses a note that changed since. */
  private openedSource: string | null = null;

  private summaryEl!: HTMLElement;
  private previewEl!: HTMLElement;
  private textareaEl: HTMLTextAreaElement | null = null;
  private applyBtn: HTMLButtonElement | null = null;
  private cancelBtn: HTMLButtonElement | null = null;
  private fileInput: HTMLInputElement | null = null;
  private vaultButton: HTMLButtonElement | null = null;
  private chosenFilenameEl: HTMLSpanElement | null = null;
  private footerEl: HTMLElement | null = null;
  private replacePrompt: { question: HTMLElement; replace: HTMLButtonElement } | null = null;
  /** Invalidates FileReader/parser continuations when the source changes. */
  private sourceRevision = 0;
  /** Lets parent-modal dismissal settle an open replacement confirmation. */
  private pendingReplaceConfirmation: ((confirmed: boolean) => void) | null = null;

  constructor(opts: SequenceRecoveryModalOptions) {
    super(opts.app, { title: "Add sequence" });
    this.file = opts.file;
    this.target = opts.target;
    this.onApplied = opts.onApplied;
    this.onDismissed = opts.onDismissed;
  }

  async onOpen(): Promise<void> {
    super.onOpen();
    const session = this.captureModalSession();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-import-fasta-modal", "molbio-sequence-recovery-modal");

    let state;
    try {
      const source = this.target ? await this.app.vault.read(this.file) : await this.app.vault.cachedRead(this.file);
      if (this.target && (this.file.path !== this.target.path || computeVaultRevision(source) !== this.target.revision)) {
        throw new Error(NOTE_CHANGED);
      }
      state = this.readCurrentState(source) ?? this.readSetupState(source);
      if (!state && this.target) throw new Error(NOTE_CHANGED);
    } catch (error) {
      if (!this.isModalSessionCurrent(session)) return;
      notify.warn(formatError(error));
      this.close();
      return;
    }
    if (!this.isModalSessionCurrent(session)) return;
    if (!state) {
      this.closeNow();
      const doc = contentEl.ownerDocument;
      const fragment = doc.createDocumentFragment();
      fragment.append(`${this.file.basename} has no usable plasmid map. To make a map, choose Start with a sequence. `);
      const start = doc.createElement("button");
      start.type = "button";
      start.textContent = "Start with a sequence";
      fragment.append(start);
      const notice = notify.actionable(fragment);
      start.addEventListener("click", () => {
        if (dispatchCommand(this.app, "new-plasmid", "Start with a sequence")) notice.hide();
      });
      return;
    }
    this.currentLength = state.length;
    this.currentName = state.name;
    this.currentFeatures = state.features;
    this.setupMode = "topology" in state;
    this.chosenTopology = undefined;
    if ("topology" in state) this.noteTopology = state.topology as Topology;

    contentEl.createEl("p", {
      cls: "molbio-modal-hint",
      text: this.setupMode
        ? `${this.currentName} has no sequence yet. Paste or load it here, and its map is added to this note. The rest of the note stays as it is.`
        : `Add or replace bases for ${this.currentName}. Features stay; features beyond the new end must be moved or removed first.`,
    });
    if (this.setupMode) this.renderTopologyRow(contentEl);

    const toggleRow = contentEl.createDiv({
      cls: "molbio-import-accession-toggle-row",
      attr: {
        role: "tablist",
        "aria-label": "Sequence source",
      },
    });
    this.renderSourceButtons(toggleRow);

    const fileRow = contentEl.createDiv({ cls: "molbio-import-file-row" });
    this.fileInput = fileRow.createEl("input", {
      attr: {
        type: "file",
        "aria-label": "Choose sequence source file",
        accept: this.acceptFor(this.sourceMode),
      },
    }) as HTMLInputElement;
    this.chosenFilenameEl = renderFilePickerTrigger(fileRow, this.fileInput);
    this.vaultButton = fileRow.createEl("button", {
      cls: "molbio-file-picker-trigger",
      text: "From vault…",
      attr: { type: "button" },
    });
    fileRow.insertBefore(this.vaultButton, this.chosenFilenameEl);
    this.vaultButton.hidden = !VAULT_PICK_FORMAT[this.sourceMode];
    this.vaultButton.addEventListener("click", () => this.openVaultPicker());
    this.fileInput.addEventListener("change", () => {
      const file = this.fileInput?.files?.[0];
      if (file) void this.handleFilePick(file);
    });
    if (this.setupMode) this.renderLengthRow(contentEl);

    this.textareaEl = contentEl.createEl("textarea", {
      cls: "molbio-import-textarea",
      attr: {
        "aria-label": "Paste sequence source",
        placeholder: this.placeholderFor(this.sourceMode),
        rows: "10",
        spellcheck: "false",
        autocorrect: "off",
        autocapitalize: "off",
      },
    }) as HTMLTextAreaElement;
    this.textareaEl.addEventListener("input", () => {
      this.rawText = this.textareaEl?.value ?? "";
      this.rawBuffer = null;
      // Once the user edits file-loaded text, the textarea is the source of
      // truth. Clear the stale filename so the preview does not imply
      // that the on-disk file still exactly matches the edited content.
      this.sourceFilename = "";
      if (this.fileInput) this.fileInput.value = "";
      this.chosenFilenameEl?.setText("No file chosen");
      void this.reparse();
    });

    this.summaryEl = contentEl.createDiv({
      cls: "molbio-import-summary",
      attr: { "aria-live": "polite" },
    });
    this.previewEl = contentEl.createDiv({ cls: "molbio-import-preview" });
    this.renderSummary();

    const actionSetting = new Setting(contentEl)
      .addButton((btn) => {
        this.cancelBtn = btn.setButtonText("Cancel").onClick(() => {
          if (this.pendingReplaceConfirmation) this.pendingReplaceConfirmation(false);
          else this.close();
        }).buttonEl;
      })
      .addButton((btn) => {
        this.applyBtn = btn
          .setButtonText("Apply")
          .setCta()
          .onClick(() => {
            this.runApply();
          }).buttonEl;
        setButtonDisabledReason(
          this.applyBtn,
          true,
          "Paste sequence data or choose a source file before applying the sequence.",
          this.summaryEl,
        );
      });
    actionSetting.settingEl.addClass(
      "molbio-import-primary-actions",
      "molbio-sequence-recovery-footer",
    );
    // Keep the commit controls in a reserved frame band. At short window
    // heights the form body can scroll independently while Cancel / Apply
    // remain visible; unlike an in-body sticky row, this never paints over
    // the preview or final input at the end of the scroll range.
    this.footerEl = actionSetting.settingEl;
    if ("existingBp" in state && state.existingBp) this.reserveReplaceConfirmation(actionSetting, state.existingBp);
    this.dockFooterToFrame(actionSetting.settingEl);

    this.scope.register(["Mod"], "Enter", () => {
      this.runApply();
      return false;
    });
    this.textareaEl.focus();
    if (this.setupMode) {
      requestAnimationFrame(() => {
        const top = this.fileInput?.parentElement?.getBoundingClientRect().top ?? 0;
        const bottom = this.textareaEl?.getBoundingClientRect().bottom ?? 0;
        this.sourceBlockHeight = Math.max(0, Math.round(bottom - top));
      });
    }
  }

  onClose(): void {
    this.sourceRevision += 1;
    this.pendingReplaceConfirmation?.(false);
    this.pendingReplaceConfirmation = null;
    const notifyDismissed = !this.applied && !this.closeOutcomeNotified && !this.applyCommitInFlight;
    if (this.applyCommitInFlight) this.closedWhileApplyCommit = true;
    this.footerEl?.remove();
    this.footerEl = null;
    this.replacePrompt = null;
    this.applyBtn = null;
    this.cancelBtn = null;
    this.rawText = "";
    this.rawBuffer = null;
    this.resolved = null;
    this.resolutionError = "";
    this.sourceFilename = "";
    this.sourceMode = "dna";
    this.contentEl.empty();
    super.onClose();
    // Run handoff callbacks only after the old dialog has finished its inert /
    // focus teardown. This lets callers reopen a preserved parent workflow
    // without briefly stacking two active modals.
    if (notifyDismissed) this.notifyDismissedOnce();
  }

  private renderSourceButtons(container: HTMLElement): void {
    const choices: Array<{ id: SequenceRecoverySource; label: string }> = [
      { id: "dna", label: "DNA" },
      { id: "fasta", label: "FASTA" },
      { id: "genbank", label: "GenBank" },
      { id: "snapgene", label: "SnapGene" },
      ...(this.setupMode ? [{ id: "length" as const, label: "Length only" }] : []),
    ];
    // Tablist with roving tabindex. We track button refs in declaration
    // order so arrow-key navigation lands on the correct neighbor regardless
    // of DOM mutation order, and so aria-selected / tabindex stay in sync on
    // every activation (mouse click OR arrow-key).
    const buttons: HTMLButtonElement[] = [];
    const ids: SequenceRecoverySource[] = [];

    const updateTabState = (id: SequenceRecoverySource): void => {
      for (let i = 0; i < buttons.length; i++) {
        const isActive = ids[i] === id;
        const btn = buttons[i];
        if (isActive) btn.addClass("is-active");
        else btn.removeClass("is-active");
        btn.setAttribute("aria-selected", isActive ? "true" : "false");
        // Roving tabindex: only the active tab is tab-stoppable; the others
        // are reachable via Left/Right and are removed from the Tab order.
        btn.setAttribute("tabindex", isActive ? "0" : "-1");
      }
    };

    const activate = (id: SequenceRecoverySource, opts?: { focus?: boolean }) => {
      // Re-activating the selected tab is a no-op. A repeated click or Enter
      // must never erase source data that is already ready to apply.
      if (id === this.sourceMode) {
        updateTabState(id);
        if (opts?.focus) {
          const idx = ids.indexOf(id);
          if (idx >= 0) buttons[idx].focus();
        }
        return;
      }

      this.sourceMode = id;
      this.sourceRevision += 1;
      // A format correction is a reinterpretation of the same pasted text,
      // not a destructive reset. Binary .dna data cannot be reinterpreted
      // as text, so clear only the binary buffer and stale file identity.
      this.rawBuffer = null;
      this.sourceFilename = "";
      this.resolved = null;
      this.resolutionError = "";
      updateTabState(id);
      if (this.fileInput) {
        this.fileInput.value = "";
        this.fileInput.setAttribute("accept", this.acceptFor(id));
      }
      this.chosenFilenameEl?.setText("No file chosen");
      if (this.vaultButton) this.vaultButton.hidden = !VAULT_PICK_FORMAT[id];
      if (this.textareaEl) {
        this.textareaEl.value = this.rawText;
        this.textareaEl.placeholder = this.placeholderFor(id);
        this.textareaEl.style.display = id === "snapgene" || id === "length" ? "none" : "";
      }
      this.syncLengthRow(id);
      if (id === "length" ? !!this.lengthInput?.value : id !== "snapgene" && this.rawText.trim().length > 0) {
        void this.reparse();
      } else {
        this.renderSummary();
      }
      if (opts?.focus) {
        const idx = ids.indexOf(id);
        if (idx >= 0) buttons[idx].focus();
      }
    };

    for (const choice of choices) {
      const isActive = choice.id === this.sourceMode;
      const btn = container.createEl("button", {
        cls: "molbio-import-accession-toggle-btn",
        text: choice.label,
        attr: {
          type: "button",
          "data-source": choice.id,
          role: "tab",
          "aria-selected": isActive ? "true" : "false",
          tabindex: isActive ? "0" : "-1",
        },
      });
      if (isActive) btn.addClass("is-active");
      btn.addEventListener("click", () => activate(choice.id));
      buttons.push(btn);
      ids.push(choice.id);
    }

    // Roving-tabindex arrow keys. Left/Right move between tabs and
    // activate on the way (WAI-ARIA APG "automatic activation" pattern,
    // matching native macOS/Windows behavior for inline tabbars). Home/End
    // jump to first/last; Space/Enter on a tab are already activation via
    // the click listener (browser dispatches click on Enter for buttons).
    container.addEventListener("keydown", (ev) => {
      const target = ev.target as HTMLElement | null;
      if (!target || target.getAttribute("role") !== "tab") return;
      const currentIdx = buttons.indexOf(target as HTMLButtonElement);
      if (currentIdx < 0) return;
      let nextIdx = -1;
      if (ev.key === "ArrowRight") nextIdx = (currentIdx + 1) % buttons.length;
      else if (ev.key === "ArrowLeft") nextIdx = (currentIdx - 1 + buttons.length) % buttons.length;
      else if (ev.key === "Home") nextIdx = 0;
      else if (ev.key === "End") nextIdx = buttons.length - 1;
      if (nextIdx < 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      activate(ids[nextIdx], { focus: true });
    });
  }

  private acceptFor(mode: SequenceRecoverySource): string {
    switch (mode) {
      case "fasta":
        return ".fa,.fasta,.fna,.ffn,.txt";
      case "genbank":
        return ".gb,.gbk,.genbank,.txt";
      case "snapgene":
        return ".dna";
      default:
        return ".txt,.fa,.fasta,.gb,.gbk,.dna";
    }
  }

  private placeholderFor(mode: SequenceRecoverySource): string {
    switch (mode) {
      case "fasta":
        return ">record-name\nATGCGT…";
      case "genbank":
        return "LOCUS       plasmid-name …\nFEATURES …\nORIGIN\n        1 ATGC…\n//";
      case "snapgene":
        return "";
      default:
        return "Paste DNA bases here…";
    }
  }

  private openVaultPicker(): void {
    const format = VAULT_PICK_FORMAT[this.sourceMode];
    if (!format) return;
    const sourceRevision = this.sourceRevision;
    const session = this.captureModalSession();
    new VaultSequenceFilePicker(this.app, format, (file) => {
      if (sourceRevision !== this.sourceRevision || !this.isModalSessionCurrent(session)) return;
      if (this.fileInput) this.fileInput.value = "";
      this.chosenFilenameEl?.setText(file.name);
      void this.handleFilePick(file);
    }).open();
  }

  private async handleFilePick(file: File | TFile): Promise<void> {
    const sourceRevision = ++this.sourceRevision;
    const session = this.captureModalSession();
    const mode = this.sourceMode;

    if (mode === "fasta" || mode === "genbank" || mode === "snapgene") {
      const sizeError = importFileSizeError(file.name, file instanceof TFile ? file.stat.size : file.size, mode);
      if (sizeError) {
        this.sourceFilename = "";
        this.rawText = "";
        this.rawBuffer = null;
        this.resolved = null;
        this.resolutionError = sizeError;
        this.renderSummary();
        notify.warn(sizeError);
        return;
      }
    }

    this.sourceFilename = file.name;
    // Until the new file is read, Apply must not use the previous file's bases.
    this.resolved = null;
    this.resolutionError = "";
    this.renderSummary();
    try {
      let data: string | ArrayBuffer;
      if (file instanceof TFile) {
        if (mode === "snapgene") data = await this.app.vault.readBinary(file);
        else if (mode === "genbank") data = await readVaultGenBank(this.app.vault, file);
        else data = await this.app.vault.read(file);
      } else {
        data = await new Promise<string | ArrayBuffer>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => reader.result === null ? reject(new Error("The file is empty.")) : resolve(reader.result);
          reader.onerror = () => reject(reader.error ?? new Error("Unknown error"));
          if (mode === "snapgene") reader.readAsArrayBuffer(file);
          else reader.readAsText(file);
        });
      }
      if (sourceRevision !== this.sourceRevision || !this.isModalSessionCurrent(session)) return;
      if (typeof data === "string") {
        this.rawText = data;
        this.rawBuffer = null;
        if (this.textareaEl) this.textareaEl.value = data;
      } else {
        this.rawBuffer = data;
      }
      void this.reparse();
    } catch (error) {
      if (sourceRevision !== this.sourceRevision || !this.isModalSessionCurrent(session)) return;
      this.resolutionError = `Could not read ${file.name}: ${formatError(error)}`;
      this.resolved = null;
      this.renderSummary();
    }
  }

  private async reparse(): Promise<void> {
    const sourceRevision = ++this.sourceRevision;
    const session = this.captureModalSession();
    this.resolved = null;
    this.resolutionError = "";
    try {
      const resolved = await this.resolveSource();
      if (sourceRevision !== this.sourceRevision || !this.isModalSessionCurrent(session)) return;
      this.resolved = resolved;
    } catch (err) {
      if (sourceRevision !== this.sourceRevision || !this.isModalSessionCurrent(session)) return;
      this.resolutionError = err instanceof Error ? err.message : String(err);
    }
    if (sourceRevision !== this.sourceRevision || !this.isModalSessionCurrent(session)) return;
    this.renderSummary();
  }

  private async resolveSource(): Promise<ResolvedRecoverySequence> {
    if (this.sourceMode === "length") {
      const raw = (this.lengthInput?.value ?? "").replace(/[,\s]/g, "");
      const length = Number(raw);
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(length) || length < 1) {
        throw new Error("Enter the map length in base pairs, a whole number above 0.");
      }
      return { sequence: "", length, sourceLabel: "Length only", recordName: this.currentName, warnings: [] };
    }
    if (this.sourceMode === "snapgene") {
      if (!this.rawBuffer) throw new Error("Choose a SnapGene .dna file first.");
      const parsed = await parseSnapGeneDna(this.rawBuffer, { defaultName: this.sourceFilename.replace(/\.dna$/i, "") || this.currentName });
      if (!parsed.ok || !parsed.plasmid.sequence) throw new Error(parsed.ok ? "SnapGene file does not contain sequence data." : parsed.error);
      return {
        sequence: parsed.plasmid.sequence,
        sourceLabel: this.sourceFilename || parsed.plasmid.name,
        recordName: parsed.plasmid.name,
        warnings: parsed.warnings,
        baseWarnings: [],
        sourceFeatureCount: parsed.plasmid.features.length,
      };
    }

    const raw = this.rawText.trim();
    if (!raw) throw new Error("Paste sequence data or choose a source file first.");

    if (this.sourceMode === "dna") {
      const canonical = canonicalizeWorkbenchSequence(raw);
      if (canonical.invalidChars.length > 0) {
        throw new Error(`Unsupported characters: ${canonical.invalidChars.join(", ")}`);
      }
      return {
        sequence: canonical.sequence,
        sourceLabel: this.sourceFilename || "Pasted DNA",
        recordName: this.currentName,
        warnings: canonical.warning ? [canonical.warning] : [],
      };
    }

    if (this.sourceMode === "fasta") {
      const parsed = parseFasta(raw);
      if (!parsed.ok || parsed.records.length === 0) throw new Error(parsed.errors.join("; ") || "No FASTA records found.");
      const record = parsed.records[0];
      const canonical = canonicalizeWorkbenchSequence(record.sequence);
      if (canonical.invalidChars.length > 0) {
        throw new Error(`FASTA sequence contains unsupported characters: ${canonical.invalidChars.join(", ")}`);
      }
      return {
        sequence: canonical.sequence,
        sourceLabel: this.sourceFilename || "FASTA",
        recordName: record.name,
        warnings: [...parsed.warnings, ...(canonical.warning ? [canonical.warning] : []), ...(parsed.records.length > 1 ? ["Multiple FASTA records were detected; only the first record was used for this recovery flow."] : [])],
      };
    }

    const parsed = parseGenBank(raw);
    if (!parsed.ok || !parsed.plasmid?.sequence) throw new Error(parsed.errors.join("; ") || "No GenBank sequence found.");
    const canonical = canonicalizeWorkbenchSequence(parsed.plasmid.sequence);
    if (canonical.invalidChars.length > 0) {
      throw new Error(`GenBank sequence contains unsupported characters: ${canonical.invalidChars.join(", ")}`);
    }
    const recordName = parsed.plasmid.name;
    const warnings = parsed.warnings.map((warning) => warning.includes("multiple GenBank records")
      ? `${warning} The bases come from “${recordName}”.` : warning);
    const baseWarnings = warnings.filter((warning) => warning.includes("multiple GenBank records") || warning.startsWith("LOCUS "));
    if (canonical.warning) {
      warnings.push(canonical.warning);
      baseWarnings.push(canonical.warning);
    }
    return {
      sequence: canonical.sequence,
      sourceLabel: this.sourceFilename || "GenBank",
      recordName,
      warnings,
      topology: parsed.plasmid.topology,
      baseWarnings,
      sourceFeatureCount: genBankImportFeatureCount(parsed.plasmid),
    };
  }

  private renderSummary(): void {
    this.summaryEl.empty();
    this.previewEl.empty();
    if (this.setupMode) {
      this.renderSetupSummary();
      return;
    }

    const summaryCard = this.summaryEl.createDiv({ cls: "molbio-import-card" });
    summaryCard.createEl("div", {
      cls: "molbio-import-card-title",
      text: `${this.currentName || this.file.basename} · map is ${this.currentLength.toLocaleString()} bp`,
    });

    if (this.resolutionError) {
      summaryCard.createEl("div", {
        cls: "molbio-import-error",
        text: this.resolutionError,
      });
      setButtonDisabledReason(this.applyBtn, true, this.resolutionError, this.summaryEl);
      return;
    }

    if (!this.resolved) {
      summaryCard.createEl("div", {
        cls: "molbio-import-card-meta",
        text: "Choose a source to preview.",
      });
      setButtonDisabledReason(
        this.applyBtn,
        true,
        "Paste sequence data or choose a source file before applying the sequence.",
        this.summaryEl,
      );
      return;
    }

    const length = this.resolved.sequence.length;
    const featureError = this.featureEndError(this.currentFeatures, length);
    summaryCard.createEl("div", {
      cls: "molbio-import-card-meta",
      text: `${length.toLocaleString()} bp; map is ${this.currentLength.toLocaleString()} bp. Apply sets ${length.toLocaleString()} bp.`,
    });
    this.renderSourceFeatureSummary(summaryCard, this.resolved);
    if (featureError) summaryCard.createEl("div", { cls: "molbio-import-error", text: featureError });
    this.previewEl.createEl("pre", {
      cls: "molbio-export-preview",
      text: `${this.resolved.sequence.slice(0, 120)}${this.resolved.sequence.length > 120 ? "…" : ""}`,
    });
    if (this.resolved.warnings.length > 0) {
      const warn = this.previewEl.createEl("div", { cls: "molbio-import-warnings" });
      warn.setText(`${this.resolved.warnings.length} warning${this.resolved.warnings.length === 1 ? "" : "s"}:`);
      const list = warn.createEl("ul");
      for (const entry of this.resolved.warnings.slice(0, 5)) list.createEl("li", { text: entry });
    }
    setButtonDisabledReason(
      this.applyBtn,
      !!featureError,
      featureError,
      this.summaryEl,
    );
  }

  private renderSourceFeatureSummary(card: HTMLElement, resolved: ResolvedRecoverySequence): void {
    const count = resolved.sourceFeatureCount;
    if (!count) return;
    const features = `${count.toLocaleString()} ${count === 1 ? "feature" : "features"}`;
    const omitted = this.sourceMode === "genbank"
      ? `the ${features} in this ${this.sourceFilename ? "file" : "record"}`
      : `the source's ${features}`;
    const countSentence = this.setupMode
      ? `Add sequence leaves out ${omitted}.`
      : `Add sequence keeps this map's features and leaves out ${omitted}.`;
    const route = this.sourceMode === "snapgene"
      ? "To keep the features, open the .dna file from your vault and click Create plasmid note."
      : "To keep the record's features in a new note, choose Start with a sequence → GenBank from Home.";
    card.createEl("div", {
      cls: "molbio-import-card-meta",
      text: `${countSentence} ${route}`,
    });
  }

  private async applySequence(): Promise<void> {
    const session = this.captureModalSession();
    const revision = this.sourceRevision;
    this.clearApplyFailure();
    const resolved = this.resolved;
    if (!resolved) {
      notify.warn("No sequence is ready to apply yet.");
      return;
    }

    let currentSource: string;
    try {
      currentSource = await this.app.vault.read(this.file);
      if (!this.isModalSessionCurrent(session)) return;
      this.assertApplySourceCurrent(session, revision);
      if (currentSource !== this.openedSource || (this.target && this.file.path !== this.target.path)) throw new Error(NOTE_CHANGED);
      if (openEditorDiffers(this.app, this.file, currentSource)) throw new Error(NOTE_UNSAVED);
    } catch (error) {
      if (!this.isModalSessionCurrent(session)) return;
      this.reportApplyFailure(
        `Could not verify ${this.file.basename} before applying the sequence`,
        error,
      );
      return;
    }
    if (!this.isModalSessionCurrent(session)) return;
    const range = this.findTargetBlock(currentSource);
    const block = range && currentSource.slice(range.bodyStart, range.bodyEnd);
    if (!block) {
      notify.warn(`${this.file.basename} no longer contains a plasmid block.`);
      return;
    }
    const parsed = parsePlasmidBlock(block);
    if (!parsed.ok) {
      notify.error(`Parse ${this.file.basename}`, parsed.errors.map((error) => error.message).join("; "));
      return;
    }
    const featureError = this.featureEndError(parsed.plasmid.features, resolved.sequence.length);
    if (featureError) {
      notify.warn(featureError);
      return;
    }

    // Confirm before overwriting an existing non-empty sequence. The hint copy
    // says "added or replaced", so Apply asks first rather than going straight to
    // vault.process with no diff/undo path. An inline alertdialog (not
    // window.confirm) lets screen-reader users hear the replace warning and makes
    // the destructive button the explicit choice.
    const existingSequence = parsed.plasmid.sequence ?? "";
    if (existingSequence.length > 0) {
      const ok = await this.confirmReplaceExisting();
      if (!this.isModalSessionCurrent(session)) return;
      if (!ok) {
        // User chose Cancel — abort cleanly, leave the modal open so the user
        // can review the preview or pick a different source.
        notify.warn("Sequence replacement cancelled.");
        return;
      }
    }

    const recoveredSequence = resolved.sequence;

    this.applyCommitInFlight = true;
    try {
      this.assertApplySourceCurrent(session, revision);
      await atomicProcessVaultText(this.app, this.file, (source) => {
        if (!range || source !== currentSource || (this.target && this.file.path !== this.target.path)) throw new Error(NOTE_CHANGED);
        if (openEditorDiffers(this.app, this.file, source)) throw new Error(NOTE_UNSAVED);
        // The atomic source guard pins the range and the parsed map above.
        const liveNext = { ...parsed.plasmid, length: recoveredSequence.length, sequence: recoveredSequence };
        const featureChanges = featureChangesForPlasmidTransform(
          parsed.plasmid.features,
          liveNext.features,
        );
        const map = source.slice(range.start, range.end);
        return source.slice(0, range.start) + applyPlasmidTransformToSource(map, liveNext, featureChanges) + source.slice(range.end);
      }, { beforeCommit: () => {
        this.assertApplySourceCurrent(session, revision);
        if (this.target && this.file.path !== this.target.path) throw new Error(NOTE_CHANGED);
        if (openEditorDiffers(this.app, this.file, currentSource)) throw new Error(NOTE_UNSAVED);
      } });
    } catch (error) {
      this.applyCommitInFlight = false;
      if (this.closedWhileApplyCommit) {
        this.notifyDismissedOnce();
        return;
      }
      if (!this.isModalSessionCurrent(session)) return;
      this.reportApplyFailure(
        `Could not write the sequence to ${this.file.basename}`,
        error instanceof AtomicVaultTextConflictError ? new Error(NOTE_CHANGED) : error,
      );
      return;
    }
    this.applyCommitInFlight = false;
    this.applied = true;
    dropPinsForRewrite(this.app, this.file.path, parsed.plasmid.features);
    const activitySaved = await logActivity(
      this.app,
      this.file,
      "import-sequence",
      `${parsed.plasmid.name} \u2190 ${resolved.sourceLabel} (${recoveredSequence.length.toLocaleString()} bp)`,
      "user",
      {
        operationId: "sequence-recovery",
        resultStatus: "succeeded",
      },
      undefined,
      { appendixOnly: true, canAppend: (source) => !openEditorDiffers(this.app, this.file, source) },
    ).catch(() => false);
    if (activitySaved) notify.ok(`Added sequence to ${this.file.basename}.`);
    else notify.warn(`Sequence saved to ${this.file.basename}. The Activity entry was skipped.`);
    // Complete this handoff before the caller opens the resumed workflow.
    // Leaving the recovery dialog alive for the exit animation briefly stacks
    // two active modals and can send focus back into the closing one.
    if (this.isModalSessionCurrent(session)) this.closeNow();
    this.onApplied?.();
  }

  private notifyDismissedOnce(): void {
    if (this.closeOutcomeNotified || this.applied) return;
    this.closeOutcomeNotified = true;
    this.onDismissed?.();
  }

  private runApply(): void {
    if (!this.applyBtn) return;
    void withBusyButton(this.applyBtn, "Applying…", () => (this.setupMode ? this.applySetup() : this.applySequence())).catch(
      (error) => {
        if (!this.applied) {
          this.reportApplyFailure("Could not apply the sequence", error);
        } else {
          notify.error("Resume the calling workflow", error);
        }
      },
    );
  }

  private clearApplyFailure(): void {
    this.summaryEl
      .querySelector(".molbio-sequence-recovery-apply-error")
      ?.remove();
  }

  private assertApplySourceCurrent(session: number, revision: number): void {
    if (!this.isModalSessionCurrent(session) || revision !== this.sourceRevision) {
      throw new Error("The source changed. Review the preview and click Apply again.");
    }
  }

  private reportApplyFailure(action: string, error: unknown): void {
    const reason = formatError(error).trim() || "Unknown error";
    this.clearApplyFailure();
    const errorEl = this.summaryEl.createDiv({
      cls: "molbio-import-error molbio-sequence-recovery-apply-error",
      text: `${action}: ${reason}`,
      attr: { role: "alert" },
    });
    // The summary sits below the source editor. In a short modal the new
    // persistent error would otherwise be created beneath the fold, leaving
    // only the transient Notice visible. Reveal it without moving keyboard
    // focus away from Apply so retry remains predictable.
    errorEl.scrollIntoView({ block: "nearest" });
    notify.errorAction(
      `Add sequence to ${this.file.basename}`,
      error,
      this.setupMode ? undefined : "Your source data is still available; retry or cancel.",
    );
  }

  private featureEndError(features: readonly { name: string; start: number; end: number }[], length: number): string {
    const outside = features.filter((feature) => feature.start > length || feature.end > length);
    return outside.length
      ? `Move or remove features beyond ${length.toLocaleString()} bp before applying: ${outside.map((feature) => feature.name).join(", ")}.`
      : "";
  }

  private findTargetBlock(source: string) {
    const line = this.target?.openLine;
    if (line === null) return undefined;
    for (const range of plasmidBlockRanges(source)) {
      if (line === undefined || range.openLine === line) return range;
    }
    return undefined;
  }

  private readCurrentState(source: string): { name: string; length: number; features: Array<{ name: string; start: number; end: number }>; existingBp: number } | null {
    const range = this.findTargetBlock(source);
    const block = range && source.slice(range.bodyStart, range.bodyEnd);
    if (!block) return null;
    const parsed = parsePlasmidBlock(block);
    if (!parsed.ok) return null;
    this.openedSource = source;
    return { name: parsed.plasmid.name, length: parsed.plasmid.length, features: parsed.plasmid.features, existingBp: parsed.plasmid.sequence?.length ?? 0 };
  }

  /**
   * A note that says it is a plasmid but has no `plasmid` block yet: the
   * dialog adds its first map instead of closing. A malformed block, or an
   * ordinary note, still gets the refusal above.
   */
  private readSetupState(source: string): { name: string; length: number; features: []; topology: Topology } | null {
    if (this.target && this.target.openLine !== null) return null;
    if (!plasmidNoteNeedsSequence(source)) return null;
    this.openedSource = source;
    return {
      name: plasmidNoteSetupName(source, this.file.basename),
      length: 0,
      features: [],
      topology: plasmidNoteSetupTopology(source) ?? "circular",
    };
  }

  private renderTopologyRow(parent: HTMLElement): void {
    const row = parent.createDiv({
      cls: "molbio-import-accession-toggle-row molbio-sequence-setup-topology",
      attr: { role: "radiogroup", "aria-label": "Topology" },
    });
    this.topologyButtons = (["circular", "linear"] as const).map((topology) => {
      const btn = row.createEl("button", {
        cls: "molbio-import-accession-toggle-btn",
        text: topology === "circular" ? "Circular" : "Linear",
        attr: { type: "button", role: "radio", "data-topology": topology },
      });
      btn.addEventListener("click", () => {
        if (this.applyCommitInFlight && this.setupTopology !== topology) this.sourceRevision += 1;
        this.chosenTopology = topology;
        this.renderSummary();
      });
      return btn;
    });
  }

  private renderLengthRow(parent: HTMLElement): void {
    this.lengthRow = parent.createDiv({ cls: "molbio-import-file-row molbio-sequence-setup-length" });
    this.lengthRow.hide();
    this.lengthInput = this.lengthRow.createEl("input", {
      attr: { type: "number", min: "1", step: "1", inputmode: "numeric", "aria-label": "Map length in base pairs", placeholder: "Length" },
    }) as HTMLInputElement;
    this.lengthRow.createSpan({ text: "bp" });
    this.lengthInput.addEventListener("input", () => {
      if (this.sourceMode === "length") void this.reparse();
    });
  }

  private syncLengthRow(mode: SequenceRecoverySource): void {
    const length = mode === "length";
    if (this.lengthRow && this.sourceBlockHeight) this.lengthRow.style.minHeight = `${this.sourceBlockHeight}px`;
    if (this.lengthRow) this.lengthRow.style.display = length ? "" : "none";
    const fileRow = this.fileInput?.parentElement;
    if (fileRow) fileRow.style.display = length ? "none" : "";
    if (length) this.lengthInput?.focus();
  }

  private renderSetupSummary(): void {
    for (const btn of this.topologyButtons) {
      const on = btn.dataset.topology === this.setupTopology;
      btn.toggleClass("is-active", on);
      btn.setAttribute("aria-checked", on ? "true" : "false");
    }
    const card = this.summaryEl.createDiv({ cls: "molbio-import-card" });
    card.createEl("div", { cls: "molbio-import-card-title", text: `${this.currentName} · no map yet` });
    const error = this.resolutionError;
    if (error || !this.resolved) {
      card.createEl("div", {
        cls: error ? "molbio-import-error" : "molbio-import-card-meta",
        text: error || (this.sourceMode === "length" ? "Enter a length to preview." : "Choose a source to preview."),
      });
      setButtonDisabledReason(
        this.applyBtn,
        true,
        error || "Paste sequence data, choose a source file, or enter a length before applying.",
        this.summaryEl,
      );
      return;
    }
    const resolved = this.resolved;
    const bp = (resolved.length ?? resolved.sequence.length).toLocaleString();
    if (!resolved.sequence && this.sourceMode !== "length") {
      card.createEl("div", { cls: "molbio-import-error", text: "No DNA bases found in this source." });
      setButtonDisabledReason(this.applyBtn, true, "No DNA bases found in this source.", this.summaryEl);
      return;
    }
    const record = this.sourceMode === "genbank" || this.sourceMode === "snapgene";
    card.createEl("div", {
      cls: "molbio-import-card-meta",
      text: resolved.sequence
        ? `Adds a ${bp} bp ${this.setupTopology} map with its sequence.`
        : `Adds a ${bp} bp ${this.setupTopology} map with no sequence yet. Add the bases later.`,
    });
    this.renderSourceFeatureSummary(card, resolved);
    if (resolved.sequence) {
      this.previewEl.createEl("pre", {
        cls: "molbio-export-preview",
        text: `${resolved.sequence.slice(0, 120)}${resolved.sequence.length > 120 ? "…" : ""}`,
      });
    }
    const warnings = record ? resolved.baseWarnings ?? [] : resolved.warnings;
    if (warnings.length > 0) {
      const warn = this.previewEl.createEl("div", { cls: "molbio-import-warnings" });
      warn.setText(`${warnings.length} warning${warnings.length === 1 ? "" : "s"}:`);
      const list = warn.createEl("ul");
      for (const entry of warnings.slice(0, 5)) list.createEl("li", { text: entry });
    }
    setButtonDisabledReason(this.applyBtn, false, "", this.summaryEl);
  }

  /**
   * Adds the note's first `plasmid` block, built by the same writer as a new
   * note's, in one atomic write. Front matter, prose and links stay byte for
   * byte; a note that changed while the dialog was open is refused.
   */
  private async applySetup(): Promise<void> {
    const session = this.captureModalSession();
    const revision = this.sourceRevision;
    this.clearApplyFailure();
    const resolved = this.resolved;
    if (!resolved) {
      notify.warn("No sequence is ready to apply yet.");
      return;
    }
    const openedSource = this.openedSource;
    const length = resolved.length ?? resolved.sequence.length;
    if (openedSource === null || length < 1 || (!resolved.sequence && this.sourceMode !== "length")) {
      notify.warn("No sequence is ready to apply yet.");
      return;
    }
    const plasmid: Plasmid = {
      name: this.currentName,
      length,
      topology: this.setupTopology,
      features: [],
      ...(resolved.sequence ? { sequence: resolved.sequence } : {}),
    };
    const block = buildPlasmidBlockForNote(plasmid);
    // The finished block must be one the parser reads, or nothing is written.
    const check = parsePlasmidBlock(extractFirstPlasmidBlock(block) ?? "");
    if (!check.ok) {
      this.reportApplyFailure(`Could not add the sequence to ${this.file.basename}`, new Error(check.errors.map((e) => e.message).join("; ")));
      return;
    }
    this.applyCommitInFlight = true;
    try {
      await atomicProcessVaultText(this.app, this.file, (source) => {
        if (source !== openedSource || (this.target && this.file.path !== this.target.path) || !plasmidNoteNeedsSequence(source)) {
          throw new Error(NOTE_CHANGED);
        }
        if (openEditorDiffers(this.app, this.file, source)) throw new Error(NOTE_UNSAVED);
        return insertPlasmidBlock(source, block);
      }, {
        // Checked again at the final replacement, after the write's own preparation.
        beforeCommit: () => {
          this.assertApplySourceCurrent(session, revision);
          if (this.target && this.file.path !== this.target.path) throw new Error(NOTE_CHANGED);
          if (openEditorDiffers(this.app, this.file, openedSource)) throw new Error(NOTE_UNSAVED);
        },
      });
    } catch (error) {
      this.applyCommitInFlight = false;
      if (this.closedWhileApplyCommit) {
        this.notifyDismissedOnce();
        return;
      }
      if (!this.isModalSessionCurrent(session)) return;
      this.reportApplyFailure(`Could not add the sequence to ${this.file.basename}`,
        error instanceof AtomicVaultTextConflictError ? new Error(NOTE_CHANGED) : error);
      return;
    }
    this.applyCommitInFlight = false;
    this.applied = true;
    // One write: the note gains its block and nothing else (no activity entry).
    notify.ok(resolved.sequence ? `Added sequence to ${this.file.basename}.` : `Added a ${length.toLocaleString()} bp map to ${this.file.basename}.`);
    if (this.isModalSessionCurrent(session)) this.closeNow();
    this.onApplied?.();
  }

  private reserveReplaceConfirmation(setting: Setting, existingBp: number): void {
    const { settingEl: footer, controlEl: controls } = setting;
    footer.addClass("molbio-sequence-recovery-footer-reserved");
    const question = footer.createDiv({ cls: "molbio-sequence-recovery-confirm-question", attr: {
      id: `molbio-seqrec-confirm-msg-${++sequenceRecoveryConfirmId}`, "aria-hidden": "true",
    } });
    footer.insertBefore(question, controls);
    question.createEl("div", { text: `This note already has a ${existingBp.toLocaleString()} bp sequence. Replace it?` });
    question.createEl("div", {
      cls: "molbio-sequence-recovery-confirm-hint",
      text: "Replacement is not undoable. Cancel to keep the existing sequence.",
    });
    const replace = controls.createEl("button", { text: "Replace", cls: "mod-warning", attr: { type: "button", "aria-hidden": "true" } });
    replace.disabled = true;
    this.replacePrompt = { question, replace };
  }

  private confirmReplaceExisting(): Promise<boolean> {
    const footer = this.footerEl;
    const apply = this.applyBtn;
    const cancel = this.cancelBtn;
    if (!footer || !apply || !cancel || !this.replacePrompt) return Promise.resolve(false);
    const { question, replace } = this.replacePrompt;

    return new Promise((resolve) => {
      footer.setAttribute("role", "alertdialog");
      footer.setAttribute("aria-modal", "true");
      footer.setAttribute("aria-label", "Confirm sequence replacement");
      footer.setAttribute("aria-describedby", question.id);
      question.removeAttribute("aria-hidden");
      replace.removeAttribute("aria-hidden");
      replace.disabled = false;
      const wasInert = this.contentEl.inert;
      this.contentEl.inert = true;
      apply.disabled = true;
      apply.removeAttribute("aria-busy");
      apply.setText("Apply");

      const onKey = (event: KeyboardEvent) => {
        if (event.key === "Escape") finish(false);
        else if (event.key === "Tab") {
          (footer.ownerDocument.activeElement === cancel ? replace : cancel).focus();
        } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          // Keep the modal's Apply shortcut from answering the question.
        } else return;
        event.preventDefault();
        event.stopPropagation();
      };
      const finish = (confirmed: boolean) => {
        if (this.pendingReplaceConfirmation !== finish) return;
        this.pendingReplaceConfirmation = null;
        footer.removeEventListener("keydown", onKey, true);
        for (const name of ["role", "aria-modal", "aria-label", "aria-describedby"]) footer.removeAttribute(name);
        this.contentEl.inert = wasInert;
        question.setAttribute("aria-hidden", "true");
        replace.setAttribute("aria-hidden", "true");
        replace.disabled = true;
        replace.removeEventListener("click", onReplace);
        apply.disabled = false;
        if (confirmed) {
          apply.setText("Applying…");
          apply.setAttribute("aria-busy", "true");
          cancel.focus();
        } else if (apply.isConnected) {
          apply.focus();
        }
        resolve(confirmed);
      };
      const onReplace = () => finish(true);
      replace.addEventListener("click", onReplace);
      footer.addEventListener("keydown", onKey, true);
      this.pendingReplaceConfirmation = finish;
      cancel.focus();
    });
  }
}
